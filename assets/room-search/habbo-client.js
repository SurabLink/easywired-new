// Schlanker Client für die öffentliche Habbo-API (https://www.habbo.<tld>/api/public).
//
// - nur GET, nur Hosts aus der Hotel-Whitelist, keine Cookies (credentials: omit)
// - Tempo-Steuerung: Mindestabstand zwischen Anfragen + begrenzte Parallelität
// - Die API liegt hinter einem DDoS-Schutz: Überschreitungen werden mit 429
//   OHNE CORS-Header beantwortet. Der Browser meldet das als Netzwerkfehler.
//   Solche Fehler gelten daher als Drosselung → globale Pause (eskalierend) und
//   automatisch langsameres Tempo; echte Offline-Zustände brechen sofort ab.
// - Retry mit exponentiellem Backoff + Jitter für Serverfehler und Timeouts
// - Timeout pro Anfrage, Abbruch über AbortSignal
// - Antworten werden validiert und normalisiert (siehe model.js)

import { HOTELS, LIMITS, NETWORK } from './config.js';
import { isUniqueId, normalizeList, normalizeRoom, normalizeUser } from './model.js';

export class HabboApiError extends Error {
  /**
   * @param {'not-found'|'rate-limit'|'server'|'network'|'timeout'|'invalid'|'aborted'} kind
   */
  constructor(kind, message, { status = 0, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'HabboApiError';
    this.kind = kind;
    this.status = status;
  }
}

/** Fehlerarten, die auf Drosselung hindeuten (bzw. nicht dem einzelnen Habbo anzulasten sind). */
export const THROTTLE_KINDS = new Set(['rate-limit', 'network']);
const RETRYABLE = new Set(['rate-limit', 'server', 'network', 'timeout']);

function abortError() {
  return new HabboApiError('aborted', 'Anfrage abgebrochen.');
}

function parseRetryAfter(header, now) {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Verknüpft mehrere Signale (AbortSignal.any ist nicht überall verfügbar). */
function linkSignals(signals) {
  const controller = new AbortController();
  const cleanups = [];
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => signal.removeEventListener('abort', onAbort));
  }
  return { signal: controller.signal, dispose: () => cleanups.forEach((fn) => fn()) };
}

export class HabboClient {
  #base;
  #fetch;
  #sleep;
  #random;
  #now;
  #network;
  #isOffline;
  #onThrottle;
  #active = 0;
  #limit;
  #waiters = [];
  #blockedUntil = 0;
  #nextStart = 0;
  #interval;
  #throttleLevel = 0;
  #successStreak = 0;
  stats = { requests: 0, retries: 0, rateLimited: 0 };

  constructor({
    hotel = 'de',
    fetchImpl = globalThis.fetch?.bind(globalThis),
    sleep = defaultSleep,
    random = Math.random,
    now = Date.now,
    network = NETWORK,
    isOffline = () => globalThis.navigator?.onLine === false,
    onThrottle = () => {},
  } = {}) {
    const config = HOTELS[hotel];
    if (!config) throw new TypeError(`Unbekanntes Hotel: ${hotel}`);
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch ist nicht verfügbar.');
    this.hotel = hotel;
    this.#base = `https://${config.host}/api/public`;
    this.#fetch = fetchImpl;
    this.#sleep = sleep;
    this.#random = random;
    this.#now = now;
    this.#network = network;
    this.#isOffline = isOffline;
    this.#onThrottle = onThrottle;
    this.#limit = network.startConcurrency;
    this.#interval = network.startIntervalMs;
  }

  get concurrency() {
    return this.#limit;
  }

  /** Aktueller Mindestabstand zwischen zwei Anfragen in ms. */
  get intervalMs() {
    return this.#interval;
  }

  async getUserByName(name, { signal } = {}) {
    const data = await this.#get(`/users?name=${encodeURIComponent(name)}`, signal);
    const user = normalizeUser(data);
    if (!user) throw new HabboApiError('invalid', 'Unerwartete Antwort der Habbo-API (Benutzer).');
    return user;
  }

  async getFriends(uniqueId, { signal } = {}) {
    this.#assertId(uniqueId);
    const data = await this.#get(`/users/${uniqueId}/friends`, signal);
    return normalizeList(data, normalizeUser);
  }

  async getRooms(uniqueId, { signal } = {}) {
    this.#assertId(uniqueId);
    const data = await this.#get(`/users/${uniqueId}/rooms`, signal);
    return normalizeList(data, normalizeRoom);
  }

  #assertId(uniqueId) {
    if (!isUniqueId(uniqueId)) throw new HabboApiError('invalid', 'Ungültige Benutzer-ID.');
  }

  async #get(path, signal) {
    const network = this.#network;
    let lastError;

    for (let attempt = 0; attempt <= network.maxRetries; attempt += 1) {
      if (signal?.aborted) throw abortError();
      await this.#acquire(signal);
      let throttled = false;
      try {
        await this.#waitForGate(signal);
        await this.#pace(signal);
        this.stats.requests += 1;
        const data = await this.#attempt(path, signal);
        this.#onSuccess();
        return data;
      } catch (error) {
        if (!(error instanceof HabboApiError)) throw error;
        lastError = error;
        const offline = error.kind === 'network' && this.#isOffline();
        if (THROTTLE_KINDS.has(error.kind) && !offline) {
          throttled = true;
          this.#onThrottled(error.retryAfterMs);
        }
        if (!RETRYABLE.has(error.kind) || offline || attempt === network.maxRetries) throw error;
      } finally {
        this.#release();
      }
      this.stats.retries += 1;
      // Bei Drosselung übernimmt die globale Pause (#waitForGate) das Warten.
      if (!throttled) await this.#sleep(this.#backoff(attempt), signal);
    }
    throw lastError;
  }

  async #attempt(path, signal) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.#network.requestTimeoutMs);
    const linked = linkSignals([signal, timeout.signal]);
    let response;
    try {
      // Bewusst nur „einfache“ CORS-Anfragen (keine zusätzlichen Header, kein cache-Modus):
      // sonst sendet der Browser vorab einen Preflight (OPTIONS) und verdoppelt damit
      // die Anfragen, die gegen das Limit der Habbo-API zählen.
      response = await this.#fetch(`${this.#base}${path}`, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json' },
        signal: linked.signal,
      });
      return await this.#readBody(response);
    } catch (error) {
      if (error instanceof HabboApiError) throw error;
      if (signal?.aborted) throw abortError();
      if (timeout.signal.aborted) throw new HabboApiError('timeout', 'Zeitüberschreitung der Habbo-API.', { cause: error });
      throw new HabboApiError('network', 'Habbo-API nicht erreichbar oder drosselt die Anfragen.', { cause: error });
    } finally {
      clearTimeout(timer);
      linked.dispose();
    }
  }

  async #readBody(response) {
    const { status } = response;
    if (status === 404) throw new HabboApiError('not-found', 'Nicht gefunden.', { status });
    if (status === 429 || status === 503) {
      const error = new HabboApiError('rate-limit', 'Habbo-API begrenzt die Anfragen.', { status });
      error.retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'), this.#now());
      throw error;
    }
    if (status >= 500) throw new HabboApiError('server', `Habbo-API-Serverfehler (${status}).`, { status });
    if (status < 200 || status >= 300) {
      throw new HabboApiError('invalid', `Unerwartete Antwort der Habbo-API (${status}).`, { status });
    }
    const body = await response.text();
    if (body.length > LIMITS.maxResponseChars) {
      throw new HabboApiError('invalid', 'Antwort der Habbo-API ist zu groß.', { status });
    }
    try {
      return JSON.parse(body);
    } catch (cause) {
      throw new HabboApiError('invalid', 'Antwort der Habbo-API ist kein gültiges JSON.', { status, cause });
    }
  }

  #backoff(attempt) {
    const { baseBackoffMs, maxBackoffMs } = this.#network;
    const exponential = Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt);
    return Math.round(exponential / 2 + this.#random() * (exponential / 2));
  }

  #onSuccess() {
    this.#successStreak += 1;
    if (this.#successStreak >= 40) {
      this.#successStreak = 0;
      this.#throttleLevel = Math.max(0, this.#throttleLevel - 1);
      this.#interval = Math.max(this.#network.minIntervalMs, Math.round(this.#interval * 0.8));
      if (this.#limit < this.#network.maxConcurrency) this.#limit += 1;
    }
  }

  /** Beginnt eine Drosselungs-Episode (mehrere gleichzeitige Fehler zählen einmal). */
  #onThrottled(retryAfterMs = 0) {
    this.stats.rateLimited += 1;
    this.#successStreak = 0;
    const now = this.#now();
    if (now < this.#blockedUntil) return;

    const network = this.#network;
    this.#throttleLevel += 1;
    this.#limit = Math.max(network.minConcurrency, Math.floor(this.#limit / 2));
    this.#interval = Math.min(network.maxIntervalMs, this.#interval * 2);
    const escalated = network.throttleBasePauseMs * 2 ** (this.#throttleLevel - 1);
    const waitMs = Math.min(network.throttleMaxPauseMs, Math.max(escalated, retryAfterMs));
    this.#blockedUntil = now + waitMs;
    try {
      this.#onThrottle({ waitMs, level: this.#throttleLevel, intervalMs: this.#interval });
    } catch {
      // Listener-Fehler dürfen die Anfrage nicht beeinflussen.
    }
  }

  async #waitForGate(signal) {
    for (let wait = this.#blockedUntil - this.#now(); wait > 0; wait = this.#blockedUntil - this.#now()) {
      await this.#sleep(wait, signal);
    }
  }

  /** Reserviert einen Startzeitpunkt, damit zwischen Anfragen mindestens `interval` liegt. */
  async #pace(signal) {
    const now = this.#now();
    const start = Math.max(now, this.#nextStart);
    this.#nextStart = start + this.#interval;
    if (start > now) await this.#sleep(start - now, signal);
  }

  #acquire(signal) {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.#active < this.#limit) {
      this.#active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal };
      waiter.onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index !== -1) this.#waiters.splice(index, 1);
        reject(abortError());
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  #release() {
    this.#active -= 1;
    while (this.#waiters.length && this.#active < this.#limit) {
      const waiter = this.#waiters.shift();
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      this.#active += 1;
      waiter.resolve();
    }
  }
}
