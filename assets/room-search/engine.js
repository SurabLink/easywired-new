// Such-Engine: baut eine Warteschlange aus Habbos (Start-Habbo, Freunde,
// optional Freunde von Freunden), prüft deren Räume Stück für Stück gegen die
// Suchanfrage und kann nach jedem Stück pausiert, gespeichert und fortgesetzt
// werden. Die Engine kennt weder DOM noch Netzwerk-Details (Client wird injiziert).

import { DEFAULT_HOTEL, HOTELS, LIMITS, NETWORK } from './config.js';
import { HabboApiError, THROTTLE_KINDS } from './habbo-client.js';
import { isUniqueId, normalizeRoom } from './model.js';
import { matchesRoom, parseQuery } from './query.js';

export const STATE_VERSION = 1;

function clampInt(value, { min, max, fallback }) {
  const number = Number.parseInt(String(value).replace(/[^\d-]/g, ''), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/**
 * Prüft und normalisiert Formulareingaben.
 * @returns {{config: object, errors: Record<string,string>}}
 */
export function sanitizeConfig(raw = {}) {
  const errors = {};
  const hotel = Object.hasOwn(HOTELS, raw.hotel) ? raw.hotel : DEFAULT_HOTEL;

  // eslint-disable-next-line no-control-regex
  const startName = String(raw.startName ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!startName) errors.startName = 'Bitte einen Habbo-Namen eingeben.';
  else if (startName.length > LIMITS.nameLength) {
    errors.startName = `Der Name darf höchstens ${LIMITS.nameLength} Zeichen lang sein.`;
  }

  const query = String(raw.query ?? '').trim();
  if (query.length > LIMITS.queryLength) {
    errors.query = `Das Suchwort darf höchstens ${LIMITS.queryLength} Zeichen lang sein.`;
  }

  const config = {
    hotel,
    startName,
    query: query.slice(0, LIMITS.queryLength),
    includeSelf: Boolean(raw.includeSelf),
    useFriends: Boolean(raw.useFriends),
    useFriendsOfFriends: Boolean(raw.useFriends) && Boolean(raw.useFriendsOfFriends),
    maxRooms: clampInt(raw.maxRooms, LIMITS.maxRooms),
    batchSize: clampInt(raw.batchSize, LIMITS.batchSize),
  };
  config.batchSize = Math.min(config.batchSize, config.maxRooms);

  if (!config.includeSelf && !config.useFriends) {
    errors.scope = 'Wähle mindestens „Freunde durchsuchen“ oder „Eigene Räume“.';
  }
  return { config, errors };
}

const defaultYield = () => new Promise((resolve) => setTimeout(resolve, 0));

export class SearchEngine {
  #client;
  #yield;
  #seen = new Set();
  #foundRoomIds = new Set();
  #cache = new Map();
  #run = null;
  #listener = () => {};
  state;

  constructor({ client, state, yieldFn = defaultYield }) {
    this.#client = client;
    this.#yield = yieldFn;
    this.state = state;
    this.#rebuildIndexes();
  }

  static create({ client, config, yieldFn }) {
    return new SearchEngine({
      client,
      yieldFn,
      state: {
        version: STATE_VERSION,
        config,
        startUser: null,
        queue: [],
        qi: 0,
        roomOffset: 0,
        scannedRooms: 0,
        usersDone: 0,
        skippedUsers: 0,
        privateUsers: 0,
        truncated: false,
        friendsHidden: false,
        attempts: {},
        results: [],
      },
    });
  }

  /** Stellt einen gespeicherten Zustand wieder her; alles wird erneut validiert. */
  static restore({ client, snapshot, yieldFn }) {
    const state = validateSnapshot(snapshot);
    return state ? new SearchEngine({ client, state, yieldFn }) : null;
  }

  onEvent(listener) {
    this.#listener = listener ?? (() => {});
  }

  #emit(event) {
    try {
      this.#listener(event);
    } catch {
      // Ein fehlerhafter Listener darf die Suche nicht beenden.
    }
  }

  #rebuildIndexes() {
    this.#seen = new Set(this.state.queue.map((user) => user.id));
    if (this.state.startUser) this.#seen.add(this.state.startUser.id);
    this.#foundRoomIds = new Set(this.state.results.map((room) => room.id));
  }

  get progress() {
    const { state } = this;
    const finished = state.qi >= state.queue.length || state.scannedRooms >= state.config.maxRooms;
    return {
      scannedRooms: state.scannedRooms,
      maxRooms: state.config.maxRooms,
      usersDone: state.usersDone,
      usersTotal: state.queue.length,
      matches: state.results.length,
      skippedUsers: state.skippedUsers,
      privateUsers: state.privateUsers,
      truncated: state.truncated,
      finished,
      hasMore: !finished,
      prepared: state.startUser !== null,
    };
  }

  get snapshot() {
    return structuredClone(this.state);
  }

  /** Löst das Start-Habbo auf und füllt die Warteschlange. */
  async prepare({ signal } = {}) {
    const { state } = this;
    const { config } = state;

    this.#emit({ type: 'status', message: `Suche Habbo „${config.startName}“ …` });
    const start = await this.#client.getUserByName(config.startName, { signal });
    state.startUser = { id: start.uniqueId, name: start.name };

    if (config.includeSelf) this.#enqueue({ id: start.uniqueId, name: start.name }, 0, '');
    // Das Start-Habbo soll auch als Freund von Freunden nicht doppelt auftauchen.
    this.#seen.add(start.uniqueId);

    let friendCount = 0;
    if (config.useFriends) {
      this.#emit({ type: 'status', message: `Lade Freundesliste von ${start.name} …` });
      try {
        const friends = await this.#client.getFriends(start.uniqueId, { signal });
        friendCount = friends.length;
        for (const friend of friends) this.#enqueue({ id: friend.uniqueId, name: friend.name }, 1, '');
      } catch (error) {
        if (!(error instanceof HabboApiError) || error.kind !== 'not-found') throw error;
        state.friendsHidden = true;
      }
    }

    if (state.queue.length === 0) {
      const reason = state.friendsHidden
        ? `${start.name} hat die Freundesliste nicht öffentlich. Aktiviere „Eigene Räume“ oder wähle ein anderes Start-Habbo.`
        : `${start.name} hat keine Freunde in der öffentlichen Liste.`;
      throw new HabboApiError('not-found', reason);
    }
    return { startName: start.name, friendCount, friendsHidden: state.friendsHidden };
  }

  #enqueue(user, depth, via) {
    if (!isUniqueId(user.id) || this.#seen.has(user.id)) return false;
    if (this.state.queue.length >= LIMITS.maxQueue) {
      this.state.truncated = true;
      return false;
    }
    this.#seen.add(user.id);
    this.state.queue.push({ id: user.id, name: user.name, depth, via });
    return true;
  }

  /**
   * Verarbeitet höchstens `batchSize` Räume und stoppt an einer konsistenten Stelle.
   * Alle Anfragen eines Laufs (auch das Vorladen) hängen an einem eigenen Controller,
   * der beim Ende des Laufs abgebrochen wird – so laufen nie Anfragen im Hintergrund weiter.
   */
  async runBatch({ signal, profileLimit = Infinity } = {}) {
    const run = new AbortController();
    const onAbort = () => run.abort();
    if (signal?.aborted) run.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    this.#run?.abort();
    this.#run = run;
    this.#discardUnusable();
    try {
      return await this.#loop(run.signal, profileLimit);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      run.abort();
      if (this.#run === run) this.#run = null;
    }
  }

  /** Bricht laufende Anfragen ab und verwirft den Zwischenspeicher (z. B. bei neuer Suche). */
  dispose() {
    this.#run?.abort();
    this.#run = null;
    this.#cache.clear();
    this.#listener = () => {};
  }

  /** Behält nur erfolgreich geladene Daten; Laufendes/Fehlgeschlagenes wird neu angefragt. */
  #discardUnusable() {
    for (const [id, entry] of this.#cache) {
      if (entry.state.rooms !== 'ok') entry.rooms = null;
      if (entry.state.friends !== 'ok') entry.friends = null;
      if (!entry.rooms && !entry.friends) this.#cache.delete(id);
    }
  }

  async #loop(signal, profileLimit) {
    const { state } = this;
    const { config } = state;
    let batchScanned = 0;
    let iterations = 0;
    const profileEnd = state.qi + profileLimit;

    try {
      while (true) {
        if (signal.aborted) return this.#finish('aborted');
        if (state.scannedRooms >= config.maxRooms) return this.#finish('max-rooms');
        if (state.qi >= state.queue.length) return this.#finish('done');
        if (batchScanned >= config.batchSize) return this.#finish('batch');
        if (state.qi >= profileEnd) return this.#finish('preview');

        this.#prefetch(signal, profileEnd);
        const user = state.queue[state.qi];

        let rooms;
        try {
          rooms = await this.#roomsOf(user, signal);
        } catch (error) {
          if (error instanceof HabboApiError && error.kind === 'not-found') {
            // Privates oder gelöschtes Profil: keine sichtbaren Räume, aber die
            // Freundesliste kann trotzdem für „Freunde von Freunden“ nutzbar sein.
            state.privateUsers += 1;
            rooms = [];
          } else {
            const outcome = this.#handleFailure(user, error);
            if (outcome === 'aborted') return this.#finish('aborted');
            if (outcome === 'paused') return this.#finish('paused', { error, user });
            continue; // übersprungen
          }
        }

        const remaining = Math.min(config.batchSize - batchScanned, config.maxRooms - state.scannedRooms);
        const slice = rooms.slice(state.roomOffset, state.roomOffset + remaining);
        for (const room of slice) this.#consider(room, user);
        state.scannedRooms += slice.length;
        batchScanned += slice.length;
        state.roomOffset += slice.length;

        if (state.roomOffset >= rooms.length) {
          const pause = await this.#completeUser(user, signal);
          if (pause) return this.#finish('paused', { error: pause, user });
        }
        this.#emit({ type: 'progress', progress: this.progress, current: user.name });

        iterations += 1;
        if (iterations % 20 === 0) await this.#yield();
      }
    } catch (error) {
      if (error instanceof HabboApiError && error.kind === 'aborted') return this.#finish('aborted');
      throw error;
    }
  }

  #finish(reason, extra = {}) {
    return { reason, progress: this.progress, ...extra };
  }

  #consider(room, user) {
    const { state } = this;
    if (this.#foundRoomIds.has(room.id)) return;
    if (!this.#queryCache || this.#queryCache.source !== state.config.query) {
      this.#queryCache = { source: state.config.query, parsed: parseQuery(state.config.query) };
    }
    const candidate = { ...room, ownerName: room.ownerName || user.name };
    if (!matchesRoom(candidate, this.#queryCache.parsed)) return;
    if (state.results.length >= LIMITS.maxResults) {
      state.truncated = true;
      return;
    }
    candidate.depth = user.depth;
    candidate.via = user.via;
    this.#foundRoomIds.add(candidate.id);
    state.results.push(candidate);
    this.#emit({ type: 'match', room: candidate });
  }

  #queryCache = null;

  #handleFailure(user, error) {
    const { state } = this;
    this.#cache.delete(user.id);
    if (!(error instanceof HabboApiError)) throw error;
    if (error.kind === 'aborted') return 'aborted';
    // Drosselung/Netzwerk liegt nicht am einzelnen Habbo: nie überspringen, nur pausieren.
    if (THROTTLE_KINDS.has(error.kind)) return 'paused';
    const attempts = (state.attempts[user.id] ?? 0) + 1;
    state.attempts[user.id] = attempts;
    if (attempts >= 2) {
      state.skippedUsers += 1;
      this.#emit({ type: 'log', level: 'warn', message: `${user.name} übersprungen: ${error.message}` });
      this.#advance();
      return 'skipped';
    }
    return 'paused';
  }

  #advance() {
    this.state.qi += 1;
    this.state.roomOffset = 0;
    this.state.usersDone += 1;
  }

  /** Schließt einen Habbo ab. Gibt einen Fehler zurück, wenn pausiert werden muss. */
  async #completeUser(user, signal) {
    const { state } = this;
    if (state.config.useFriendsOfFriends && user.depth === 1 && !state.truncated) {
      try {
        const friends = await this.#friendsOf(user, signal);
        for (const friend of friends) this.#enqueue({ id: friend.uniqueId, name: friend.name }, 2, user.name);
      } catch (error) {
        if (error instanceof HabboApiError && error.kind === 'aborted') throw error;
        if (error instanceof HabboApiError && THROTTLE_KINDS.has(error.kind)) {
          // Nicht weiterschalten, sonst fehlen dauerhaft Freunde: beim Fortsetzen erneut versuchen.
          const entry = this.#cache.get(user.id);
          if (entry) entry.friends = null;
          return error;
        }
        if (!(error instanceof HabboApiError && error.kind === 'not-found')) {
          this.#emit({ type: 'log', level: 'warn', message: `Freunde von ${user.name} nicht ladbar: ${error.message}` });
        }
      }
    }
    this.#cache.delete(user.id);
    delete state.attempts[user.id];
    this.#advance();
    return null;
  }

  #entry(user, signal) {
    let entry = this.#cache.get(user.id);
    if (!entry) {
      entry = { rooms: null, friends: null, state: { rooms: '', friends: '' } };
      this.#cache.set(user.id, entry);
    }
    if (!entry.rooms) entry.rooms = this.#track(entry, 'rooms', this.#client.getRooms(user.id, { signal }));
    return entry;
  }

  #loadFriends(entry, user, signal) {
    if (!entry.friends) entry.friends = this.#track(entry, 'friends', this.#client.getFriends(user.id, { signal }));
    return entry.friends;
  }

  /** Merkt sich, ob eine Anfrage erfolgreich war, damit nur brauchbare Daten wiederverwendet werden. */
  #track(entry, key, promise) {
    entry.state[key] = 'pending';
    promise.then(
      () => {
        if (entry[key] === promise) entry.state[key] = 'ok';
      },
      () => {
        if (entry[key] === promise) entry.state[key] = 'failed';
      },
    );
    return promise;
  }

  #roomsOf(user, signal) {
    return this.#entry(user, signal).rooms;
  }

  #friendsOf(user, signal) {
    return this.#loadFriends(this.#entry(user, signal), user, signal);
  }

  /** Startet Anfragen für die nächsten Habbos vor, damit das Netzwerk nie leerläuft. */
  #prefetch(signal, profileEnd) {
    const { state } = this;
    const end = Math.min(profileEnd, state.queue.length, state.qi + NETWORK.lookahead);
    for (let index = state.qi; index < end; index += 1) {
      const user = state.queue[index];
      const entry = this.#entry(user, signal);
      if (state.config.useFriendsOfFriends && user.depth === 1 && !state.truncated) {
        this.#loadFriends(entry, user, signal);
      }
    }
  }
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.version !== STATE_VERSION) return null;
  const { config, errors } = sanitizeConfig(snapshot.config);
  if (Object.keys(errors).length) return null;

  const queue = [];
  for (const item of Array.isArray(snapshot.queue) ? snapshot.queue.slice(0, LIMITS.maxQueue) : []) {
    if (!item || !isUniqueId(item.id) || typeof item.name !== 'string') continue;
    queue.push({
      id: item.id,
      name: item.name.slice(0, 60),
      depth: item.depth === 0 || item.depth === 2 ? item.depth : 1,
      via: typeof item.via === 'string' ? item.via.slice(0, 60) : '',
    });
  }

  const results = [];
  for (const item of Array.isArray(snapshot.results) ? snapshot.results.slice(0, LIMITS.maxResults) : []) {
    const room = normalizeRoom(item);
    if (!room) continue;
    results.push({
      ...room,
      depth: item.depth === 0 || item.depth === 2 ? item.depth : 1,
      via: typeof item.via === 'string' ? item.via.slice(0, 60) : '',
    });
  }

  const counter = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const qi = Math.min(counter(snapshot.qi), queue.length);
  const start = snapshot.startUser;
  return {
    version: STATE_VERSION,
    config,
    startUser: start && isUniqueId(start.id) ? { id: start.id, name: String(start.name ?? '').slice(0, 60) } : null,
    queue,
    qi,
    roomOffset: counter(snapshot.roomOffset),
    scannedRooms: counter(snapshot.scannedRooms),
    usersDone: counter(snapshot.usersDone),
    skippedUsers: counter(snapshot.skippedUsers),
    privateUsers: counter(snapshot.privateUsers),
    truncated: snapshot.truncated === true,
    friendsHidden: snapshot.friendsHidden === true,
    attempts: {},
    results,
  };
}
