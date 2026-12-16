// Optionale lokale Speicherung des Suchfortschritts in IndexedDB.
// Wird nur nach ausdrücklicher Zustimmung der Nutzer:in verwendet; es werden
// keine Daten an Server übertragen.

const DB_NAME = 'easywired-room-search';
const STORE = 'sessions';

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class SessionStore {
  #factory;
  #db = null;

  constructor(factory = globalThis.indexedDB) {
    this.#factory = factory ?? null;
  }

  get available() {
    return this.#factory !== null;
  }

  async #open() {
    if (this.#db) return this.#db;
    this.#db = await new Promise((resolve, reject) => {
      const opening = this.#factory.open(DB_NAME, 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore(STORE);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
      opening.onblocked = () => reject(new Error('IndexedDB ist blockiert.'));
    });
    return this.#db;
  }

  async #run(mode, action) {
    const db = await this.#open();
    const transaction = db.transaction(STORE, mode);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('Transaktion abgebrochen.'));
    });
    const result = await request(action(transaction.objectStore(STORE)));
    await done;
    return result;
  }

  save(key, value) {
    return this.#run('readwrite', (store) => store.put(value, key));
  }

  load(key) {
    return this.#run('readonly', (store) => store.get(key));
  }

  remove(key) {
    return this.#run('readwrite', (store) => store.delete(key));
  }
}

export function sessionKey({ hotel, startName, query }) {
  return [hotel, startName.toLowerCase(), query.trim().toLowerCase()].join('|');
}
