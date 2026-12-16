// Oberfläche der Freundes-Raum-Suche. Baut das DOM ausschließlich mit
// createElement/textContent (kein innerHTML) und verbindet Formular, Engine,
// Speicherung und Export.

import { HOTELS, LIMITS, roomLinks } from './config.js';
import { SearchEngine, sanitizeConfig } from './engine.js';
import { toCsv } from './export.js';
import { HabboApiError, HabboClient } from './habbo-client.js';
import { matchesRoom, parseQuery, sortRooms } from './query.js';
import { SessionStore, sessionKey } from './storage.js';

const $ = (id) => document.getElementById(id);
const PREVIEW_PROFILE_LIMIT = 20;

function el(tag, { className, text, attrs, children } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (attrs) for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (children) node.append(...children);
  return node;
}

const dateFormat = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium' });
const numberFormat = new Intl.NumberFormat('de-DE');
const fmt = (value) => numberFormat.format(value);

function formatDate(iso) {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? '' : dateFormat.format(time);
}

function errorMessage(error, config) {
  if (!(error instanceof HabboApiError)) return `Unerwarteter Fehler: ${error?.message ?? error}`;
  const hotel = HOTELS[config.hotel]?.label ?? 'Habbo';
  switch (error.kind) {
    case 'not-found':
      return error.message === 'Nicht gefunden.'
        ? `„${config.startName}“ wurde auf ${hotel} nicht gefunden. Prüfe Schreibweise und Hotel.`
        : error.message;
    case 'rate-limit':
    case 'timeout':
    case 'network':
      return 'Die Habbo-API bremst gerade die Anfragen (Rate-Limit) oder ist nicht erreichbar. Warte ein bis zwei Minuten – dein Fortschritt bleibt erhalten.';
    case 'aborted':
      return 'Abgebrochen.';
    default:
      return error.message;
  }
}

export class RoomSearchApp {
  #engine = null;
  #client = null;
  #controller = null;
  #busy = false;
  #page = 0;
  #renderQueued = false;
  #lastSave = 0;
  #log = [];
  #throttleUntil = 0;
  #throttleTimer = 0;
  #store = new SessionStore();
  #refs;

  constructor() {
    this.#refs = {
      root: $('ew-friend-room-spider'),
      form: $('ewfrsForm'),
      hotel: $('ewfrsHotel'),
      startName: $('ewfrsStartName'),
      query: $('ewfrsQuery'),
      maxRooms: $('ewfrsMaxRooms'),
      batchSize: $('ewfrsBatchSize'),
      sort: $('ewfrsSort'),
      useFriends: $('ewfrsUseFriends'),
      useFoF: $('ewfrsUseFriendsOfFriends'),
      includeSelf: $('ewfrsIncludeSelf'),
      thumbs: $('ewfrsThumbs'),
      persist: $('ewfrsPersist'),
      pageSize: $('ewfrsPageSize'),
      start: $('ewfrsStartBtn'),
      next: $('ewfrsNextBtn'),
      stop: $('ewfrsStopBtn'),
      clear: $('ewfrsClearBtn'),
      status: $('ewfrsStatus'),
      progress: $('ewfrsProgress'),
      bar: $('ewfrsProgressBar'),
      counters: $('ewfrsCounters'),
      stats: $('ewfrsStats'),
      toolbar: $('ewfrsToolbar'),
      filter: $('ewfrsFilter'),
      exportBtn: $('ewfrsExportBtn'),
      results: $('ewfrsResults'),
      prevPage: $('ewfrsPrevPageBtn'),
      nextPage: $('ewfrsNextPageBtn'),
      pageInfo: $('ewfrsPageInfo'),
      debug: $('ewfrsDebug'),
    };
  }

  init() {
    const r = this.#refs;
    if (!r.root || !r.form) return;

    r.form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.#startNewSearch();
    });
    r.next.addEventListener('click', () => this.#continueSearch());
    r.stop.addEventListener('click', () => this.#controller?.abort());
    r.clear.addEventListener('click', () => this.#clear());
    r.exportBtn.addEventListener('click', () => this.#export());
    r.prevPage.addEventListener('click', () => this.#changePage(-1));
    r.nextPage.addEventListener('click', () => this.#changePage(1));

    r.sort.addEventListener('change', () => this.#renderResults(true));
    r.pageSize.addEventListener('change', () => this.#renderResults(true));
    r.thumbs.addEventListener('change', () => this.#renderResults());
    r.filter.addEventListener('input', () => this.#renderResults(true));
    r.batchSize.addEventListener('input', () => this.#updateNextLabel());
    r.useFriends.addEventListener('change', () => this.#syncScope());
    r.persist.addEventListener('change', () => this.#onPersistToggle());

    if (!this.#store.available) {
      r.persist.disabled = true;
      r.persist.parentElement.title = 'In diesem Browser nicht verfügbar.';
    }

    this.#syncScope();
    this.#updateNextLabel();
    this.#renderResults(true);
    this.#setState('idle');
  }

  /* ---------- Zustand & Steuerung ---------- */

  #setState(state) {
    const r = this.#refs;
    const busy = state === 'preparing' || state === 'running';
    this.#busy = busy;
    r.root.dataset.state = state;
    r.start.disabled = busy;
    r.clear.disabled = busy;
    r.stop.hidden = !busy;
    r.next.disabled = busy || !this.#engine?.progress.hasMore;
    for (const field of [r.hotel, r.startName, r.query, r.useFriends, r.includeSelf]) field.disabled = busy;
    r.useFoF.disabled = busy || !r.useFriends.checked;
    r.root.setAttribute('aria-busy', String(busy));
  }

  #syncScope() {
    const r = this.#refs;
    r.useFoF.disabled = this.#busy || !r.useFriends.checked;
    if (!r.useFriends.checked) r.useFoF.checked = false;
  }

  #updateNextLabel() {
    const { config } = sanitizeConfig({ ...this.#readForm(), startName: 'x' });
    this.#refs.next.textContent = `Weiter ${fmt(config.batchSize)} Räume laden`;
  }

  #readForm() {
    const r = this.#refs;
    return {
      hotel: r.hotel.value,
      startName: r.startName.value,
      query: r.query.value,
      includeSelf: r.includeSelf.checked,
      useFriends: r.useFriends.checked,
      useFriendsOfFriends: r.useFoF.checked,
      maxRooms: r.maxRooms.value,
      batchSize: r.batchSize.value,
    };
  }

  #showErrors(errors) {
    const map = { startName: 'ewfrsStartNameError', query: 'ewfrsQueryError', scope: 'ewfrsScopeError' };
    for (const [key, id] of Object.entries(map)) {
      const node = $(id);
      node.hidden = !errors[key];
      node.textContent = errors[key] ?? '';
    }
    this.#refs.startName.setAttribute('aria-invalid', String(Boolean(errors.startName)));
    this.#refs.query.setAttribute('aria-invalid', String(Boolean(errors.query)));
    const first = errors.startName ? this.#refs.startName : errors.query ? this.#refs.query : null;
    first?.focus();
  }

  #makeClient(hotel) {
    // Meldungen veralteter Clients (z. B. nach „Fortschritt löschen“) werden ignoriert.
    const client = new HabboClient({
      hotel,
      onThrottle: (info) => {
        if (client === this.#client) this.#onThrottle(info);
      },
    });
    return client;
  }

  /** Zeigt eine sichtbare Pause samt Countdown, statt still zu hängen. */
  #onThrottle({ waitMs, level }) {
    this.#throttleUntil = Date.now() + waitMs;
    this.#appendLog(`Drosselung erkannt (Stufe ${level}): Pause ${Math.round(waitMs / 1000)} s, Tempo wird reduziert.`);
    clearInterval(this.#throttleTimer);
    const tick = () => {
      const left = Math.ceil((this.#throttleUntil - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(this.#throttleTimer);
        return;
      }
      this.#setStatus(`Habbo-API bremst – automatische Pause, weiter in ${left} s …`, 'warn');
    };
    tick();
    this.#throttleTimer = setInterval(tick, 1000);
  }

  #clearThrottleCountdown() {
    clearInterval(this.#throttleTimer);
    this.#throttleUntil = 0;
  }

  async #startNewSearch() {
    if (this.#busy) return;
    const { config, errors } = sanitizeConfig(this.#readForm());
    this.#showErrors(errors);
    if (Object.keys(errors).length) {
      this.#setStatus('Bitte korrigiere die markierten Eingaben.', 'error');
      return;
    }

    this.#syncFormFromConfig(config);
    this.#engine?.dispose();
    this.#client = this.#makeClient(config.hotel);
    this.#engine = SearchEngine.create({ client: this.#client, config });
    this.#engine.onEvent((event) => this.#onEngineEvent(event));
    this.#page = 0;
    this.#refs.filter.value = '';
    this.#log = [];
    this.#renderResults(true);
    this.#updateProgress();

    this.#controller = new AbortController();
    this.#setState('preparing');
    this.#appendLog(`Neue Suche: ${config.startName} @ ${HOTELS[config.hotel].label}, Suchwort „${config.query}“`);

    try {
      const info = await this.#engine.prepare({ signal: this.#controller.signal });
      const parts = [];
      if (config.includeSelf) parts.push('eigene Räume');
      if (config.useFriends) {
        parts.push(info.friendsHidden ? 'Freundesliste nicht öffentlich' : `${fmt(info.friendCount)} Freunde`);
      }
      this.#appendLog(`Warteschlange: ${parts.join(', ')}`);
      await this.#run(PREVIEW_PROFILE_LIMIT);
    } catch (error) {
      this.#clearThrottleCountdown();
      this.#engine = null;
      this.#updateProgress();
      this.#setState('idle');
      this.#fail(error, config);
    }
  }

  async #continueSearch() {
    if (this.#busy || !this.#engine?.progress.hasMore) return;
    const form = sanitizeConfig({ ...this.#readForm(), startName: this.#engine.state.config.startName });
    // Limits dürfen zwischen den Klicks angepasst werden; alles andere gehört zur laufenden Suche.
    const config = this.#engine.state.config;
    config.maxRooms = form.config.maxRooms;
    config.batchSize = Math.min(form.config.batchSize, config.maxRooms);
    this.#controller = new AbortController();
    await this.#run();
  }

  async #run(profileLimit) {
    this.#setState('running');
    const signal = this.#controller.signal;
    try {
      const outcome = await this.#engine.runBatch({ signal, profileLimit });
      await this.#persist(true);
      this.#afterBatch(outcome);
    } catch (error) {
      this.#fail(error, this.#engine.state.config);
    } finally {
      this.#clearThrottleCountdown();
      this.#controller = null;
      this.#updateProgress();
      this.#renderResults();
      this.#setState('idle');
    }
  }

  #afterBatch({ reason, progress, error, user }) {
    const found = `${fmt(progress.matches)} Treffer in ${fmt(progress.scannedRooms)} geprüften Räumen`;
    const notes = [];
    if (progress.privateUsers) notes.push(`${fmt(progress.privateUsers)} Profile ohne sichtbare Räume`);
    if (progress.skippedUsers) notes.push(`${fmt(progress.skippedUsers)} wegen Fehlern übersprungen`);
    if (progress.truncated) notes.push('Limit der Warteschlange/Treffer erreicht');
    const suffix = notes.length ? ` (${notes.join(', ')})` : '';

    switch (reason) {
      case 'preview':
        this.#setStatus(`Erste ${fmt(PREVIEW_PROFILE_LIMIT)} Profile geprüft: ${found}${suffix}. Klicke „Weiter“, um weitere Profile zu durchsuchen.`, 'ok');
        break;
      case 'batch':
        this.#setStatus(`${found}${suffix}. Klicke „Weiter“ für die nächsten Räume.`, 'ok');
        break;
      case 'max-rooms':
        this.#setStatus(`Maximale Raumanzahl erreicht: ${found}${suffix}. Erhöhe „Max Räume“, um weiterzusuchen.`, 'ok');
        break;
      case 'done':
        this.#setStatus(`Fertig – alle Habbos geprüft: ${found}${suffix}.`, 'ok');
        break;
      case 'aborted':
        this.#setStatus(`Gestoppt: ${found}${suffix}. „Weiter“ setzt die Suche fort.`, 'warn');
        break;
      case 'paused':
        this.#setStatus(
          `Pause bei ${user?.name ?? 'einem Habbo'}: ${errorMessage(error, this.#engine.state.config)} Klicke „Weiter“, um es erneut zu versuchen.`,
          'warn',
        );
        break;
      default:
        break;
    }
    this.#appendLog(`Batch beendet: ${reason}`);
  }

  #fail(error, config) {
    if (error instanceof HabboApiError && error.kind === 'aborted') {
      this.#setStatus('Abgebrochen.', 'warn');
      return;
    }
    this.#setStatus(errorMessage(error, config), 'error');
    this.#appendLog(`Fehler: ${error?.kind ?? 'unbekannt'} – ${error?.message ?? error}`);
  }

  #syncFormFromConfig(config) {
    const r = this.#refs;
    r.hotel.value = config.hotel;
    r.startName.value = config.startName;
    r.query.value = config.query;
    r.maxRooms.value = String(config.maxRooms);
    r.batchSize.value = String(config.batchSize);
    r.useFriends.checked = config.useFriends;
    r.useFoF.checked = config.useFriendsOfFriends;
    r.includeSelf.checked = config.includeSelf;
    this.#syncScope();
    this.#updateNextLabel();
  }

  async #clear() {
    if (this.#busy) return;
    const config = this.#engine?.state.config ?? sanitizeConfig(this.#readForm()).config;
    if (this.#store.available && this.#refs.persist.checked && config.startName) {
      try {
        await this.#store.remove(sessionKey(config));
      } catch {
        // Nichts zu löschen oder Speicher gesperrt – für die Anzeige egal.
      }
    }
    this.#engine?.dispose();
    this.#engine = null;
    this.#client = null;
    this.#page = 0;
    this.#refs.filter.value = '';
    this.#log = [];
    this.#appendLog('Fortschritt gelöscht.');
    this.#showErrors({});
    this.#updateProgress();
    this.#renderResults(true);
    this.#setStatus('Fortschritt gelöscht. Bereit für eine neue Suche.', 'ok');
    this.#setState('idle');
  }

  /* ---------- Engine-Ereignisse ---------- */

  #onEngineEvent(event) {
    if (event.type === 'status') this.#setStatus(event.message, 'info');
    else if (event.type === 'match') this.#queueRender();
    else if (event.type === 'progress') {
      this.#updateProgress();
      this.#setStatus(`Prüfe Räume von ${event.current} …`, 'info');
      this.#queueRender();
      this.#persist(false);
    } else if (event.type === 'log') this.#appendLog(event.message);
  }

  #queueRender() {
    if (this.#renderQueued) return;
    this.#renderQueued = true;
    requestAnimationFrame(() => {
      this.#renderQueued = false;
      this.#renderResults();
    });
  }

  /* ---------- Speicherung (nur mit Zustimmung) ---------- */

  async #persist(force) {
    const r = this.#refs;
    if (!r.persist.checked || !this.#engine || !this.#store.available) return;
    const now = Date.now();
    if (!force && now - this.#lastSave < 3000) return;
    this.#lastSave = now;
    try {
      await this.#store.save(sessionKey(this.#engine.state.config), this.#engine.snapshot);
    } catch (error) {
      this.#appendLog(`Speichern fehlgeschlagen: ${error?.message ?? error}`);
    }
  }

  async #onPersistToggle() {
    const r = this.#refs;
    if (!r.persist.checked || this.#busy) return;
    const { config, errors } = sanitizeConfig(this.#readForm());
    if (Object.keys(errors).length) return;
    try {
      const snapshot = await this.#store.load(sessionKey(config));
      if (!snapshot) {
        this.#setStatus('Der Fortschritt wird ab der nächsten Suche lokal gespeichert.', 'info');
        return;
      }
      const client = this.#makeClient(config.hotel);
      const engine = SearchEngine.restore({ client, snapshot });
      if (!engine) {
        this.#setStatus('Gespeicherter Fortschritt ist ungültig und wird ignoriert.', 'warn');
        return;
      }
      this.#engine?.dispose();
      this.#client = client;
      this.#engine = engine;
      this.#engine.onEvent((event) => this.#onEngineEvent(event));
      this.#syncFormFromConfig(engine.state.config);
      this.#page = 0;
      this.#updateProgress();
      this.#renderResults(true);
      this.#setState('idle');
      const progress = engine.progress;
      this.#setStatus(
        `Gespeicherter Fortschritt geladen: ${fmt(progress.matches)} Treffer, ${fmt(progress.scannedRooms)} Räume geprüft.` +
          (progress.hasMore ? ' Klicke „Weiter“.' : ''),
        'ok',
      );
    } catch (error) {
      this.#setStatus(`Lokaler Speicher nicht nutzbar: ${error?.message ?? error}`, 'warn');
    }
  }

  /* ---------- Anzeige ---------- */

  #setStatus(message, kind = 'info') {
    const { status } = this.#refs;
    status.textContent = message;
    status.dataset.kind = kind;
  }

  #appendLog(message) {
    const time = new Date().toLocaleTimeString('de-DE');
    this.#log.push(`${time}  ${message}`);
    if (this.#log.length > 200) this.#log.splice(0, this.#log.length - 200);
    this.#renderLog();
  }

  #renderLog() {
    const stats = this.#client?.stats;
    const header = stats
      ? `API: ${stats.requests} Anfragen, ${stats.retries} Wiederholungen, ${stats.rateLimited}× Limit, Parallelität ${this.#client.concurrency}\n\n`
      : '';
    this.#refs.debug.textContent = header + (this.#log.length ? this.#log.join('\n') : 'Bereit.');
  }

  #updateProgress() {
    const r = this.#refs;
    const progress = this.#engine?.progress;
    const percent = progress && progress.maxRooms
      ? Math.min(100, Math.round(
          Math.max(progress.scannedRooms / progress.maxRooms, progress.usersTotal ? progress.usersDone / progress.usersTotal : 0) * 100,
        ))
      : 0;
    const shown = progress?.finished ? 100 : percent;
    r.bar.style.width = `${shown}%`;
    r.progress.setAttribute('aria-valuenow', String(shown));
    r.counters.textContent = progress
      ? `Räume ${fmt(progress.scannedRooms)} / ${fmt(progress.maxRooms)} · Habbos ${fmt(progress.usersDone)} / ${fmt(progress.usersTotal)} · Treffer ${fmt(progress.matches)}`
      : '';
    r.stats.textContent = `${fmt(progress?.matches ?? 0)} Treffer`;
    this.#renderLog();
  }

  #visibleResults() {
    const r = this.#refs;
    const all = this.#engine?.state.results ?? [];
    const filter = parseQuery(r.filter.value);
    const filtered = filter.isEmpty ? all : all.filter((room) => matchesRoom(room, filter));
    return sortRooms(filtered, r.sort.value);
  }

  #renderResults(resetPage = false) {
    const r = this.#refs;
    if (resetPage) this.#page = 0;
    const { config } = sanitizeConfig({ ...this.#readForm(), startName: 'x' });
    const pageSize = Math.min(
      LIMITS.pageSize.max,
      Math.max(LIMITS.pageSize.min, Number.parseInt(r.pageSize.value, 10) || LIMITS.pageSize.fallback),
    );
    const results = this.#visibleResults();
    const total = this.#engine?.state.results.length ?? 0;
    const pages = Math.max(1, Math.ceil(results.length / pageSize));
    this.#page = Math.min(this.#page, pages - 1);
    const slice = results.slice(this.#page * pageSize, (this.#page + 1) * pageSize);

    r.toolbar.hidden = total === 0;
    r.results.replaceChildren();
    if (slice.length === 0) {
      let message = 'Noch keine Treffer.';
      if (total > 0) message = 'Keine Treffer für diesen Filter.';
      else if (this.#engine?.progress.finished) message = 'Keine passenden Räume gefunden.';
      r.results.append(el('div', { className: 'ewfrs-empty', text: message }));
    } else {
      const hotel = this.#engine?.state.config.hotel ?? config.hotel;
      for (const room of slice) r.results.append(this.#roomCard(room, hotel));
    }

    r.prevPage.disabled = this.#page === 0;
    r.nextPage.disabled = this.#page >= pages - 1;
    r.pageInfo.textContent = results.length ? `Seite ${this.#page + 1} von ${pages} · ${fmt(results.length)} Treffer` : '';
    r.stats.textContent = results.length === total ? `${fmt(total)} Treffer` : `${fmt(results.length)} von ${fmt(total)} Treffern`;
  }

  #changePage(delta) {
    this.#page = Math.max(0, this.#page + delta);
    this.#renderResults();
    this.#refs.results.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  #roomCard(room, hotel) {
    const links = roomLinks(hotel, room.id);
    const showThumb = this.#refs.thumbs.checked && room.thumbnailUrl;

    const meta = el('div', { className: 'ewfrs-meta' });
    meta.append(
      pill(`Besitzer: ${room.ownerName || 'Unbekannt'}`),
      pill(`ID ${room.id}`, 'ewfrs-blue'),
    );
    if (room.rating) meta.append(pill(`★ ${fmt(room.rating)}`, 'ewfrs-yellow'));
    if (room.creationTime) meta.append(pill(`Erstellt ${formatDate(room.creationTime)}`));
    if (room.depth === 0) meta.append(pill('Eigener Raum'));
    else if (room.depth === 2) meta.append(pill(`Freund von ${room.via || 'Freund'}`));
    else meta.append(pill('Freund'));
    for (const category of room.categories.slice(0, 2)) meta.append(pill(category));
    for (const tag of room.tags.slice(0, 6)) meta.append(pill(`#${tag}`));

    const actions = el('div', { className: 'ewfrs-links' });
    if (links) {
      actions.append(
        linkButton(links.hotel, 'Im Hotel öffnen', room.name, 'ewfrs-link ewfrs-main'),
        linkButton(links.page, 'Raumseite', room.name, 'ewfrs-link'),
        copyButton(room.id, 'Raum-ID kopieren'),
        copyButton(`:roomid ${room.id}`, ':roomid kopieren'),
      );
    }

    const body = el('div', {
      className: 'ewfrs-card-body',
      children: [
        el('h4', { className: 'ewfrs-title', text: room.name }),
        el('p', { className: 'ewfrs-desc', text: room.description || 'Keine Raumbeschreibung vorhanden.' }),
        meta,
        actions,
      ],
    });

    const card = el('article', { className: 'ewfrs-card' });
    if (showThumb) {
      const image = el('img', {
        attrs: { src: room.thumbnailUrl, alt: '', width: '110', height: '110', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' },
      });
      image.addEventListener('error', () => image.closest('.ewfrs-thumb')?.remove(), { once: true });
      card.append(el('div', { className: 'ewfrs-thumb', children: [image] }));
    }
    card.append(body);
    return card;
  }

  #export() {
    const results = this.#visibleResults();
    if (!results.length || !this.#engine) return;
    const { config } = this.#engine.state;
    const csv = toCsv(results, config.hotel);
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = el('a', {
      attrs: {
        href: url,
        download: `easywired-raeume-${config.startName.replace(/[^\w.-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.csv`,
      },
    });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    this.#appendLog(`CSV exportiert (${results.length} Räume).`);
  }
}

function pill(text, extra = '') {
  return el('span', { className: `ewfrs-pill ${extra}`.trim(), text });
}

function linkButton(href, label, roomName, className) {
  const anchor = el('a', { className, attrs: { href, target: '_blank', rel: 'noopener noreferrer' } });
  anchor.append(label, el('span', { className: 'sr-only', text: `: ${roomName} (neuer Tab)` }));
  return anchor;
}

function copyButton(value, label) {
  const button = el('button', { className: 'ewfrs-copy', text: label, attrs: { type: 'button' } });
  button.addEventListener('click', async () => {
    const ok = await copyText(value);
    button.textContent = ok ? 'Kopiert ✓' : 'Kopieren nicht möglich';
    setTimeout(() => {
      button.textContent = label;
    }, 1600);
  });
  return button;
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const area = el('textarea', { attrs: { 'aria-hidden': 'true', readonly: '' } });
    area.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    area.value = value;
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}
