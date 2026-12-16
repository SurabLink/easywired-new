import { HabboApiError } from '../../assets/room-search/habbo-client.js';

export const uid = (n) => `hhde-${n.toString(16).padStart(32, '0')}`;

export function room(id, name, extra = {}) {
  return { id: String(id), name, description: '', ownerName: '', tags: [], categories: [], rating: 0, creationTime: '', thumbnailUrl: '', ...extra };
}

/** Fake-Client mit Datenbank { userId: { name, friends: [ids], rooms: [room] } }. */
export function fakeClient(db, { failures = {}, friendFailures = {}, delay = 0 } = {}) {
  const calls = { rooms: [], friends: [] };
  const apiError = (kind) => new HabboApiError(kind, kind);
  // Wartet `delay` ms, bricht aber sofort ab, wenn das Signal ausgelöst wird (wie der echte Client).
  const wait = (signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(apiError('aborted'));
      if (!delay) return resolve();
      const timer = setTimeout(resolve, delay);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(apiError('aborted'));
        },
        { once: true },
      );
    });
  return {
    calls,
    async getUserByName(name) {
      const entry = Object.entries(db).find(([, value]) => value.name.toLowerCase() === name.toLowerCase());
      if (!entry) throw apiError('not-found');
      return { uniqueId: entry[0], name: entry[1].name };
    },
    async getFriends(id, { signal } = {}) {
      calls.friends.push(id);
      await wait(signal);
      if (friendFailures[id]?.length) throw apiError(friendFailures[id].shift());
      const entry = db[id];
      if (!entry || entry.friends === null) throw apiError('not-found');
      return entry.friends.map((friendId) => ({ uniqueId: friendId, name: db[friendId]?.name ?? 'x' }));
    },
    async getRooms(id, { signal } = {}) {
      calls.rooms.push(id);
      await wait(signal);
      if (failures[id]?.length) throw apiError(failures[id].shift());
      const entry = db[id];
      if (!entry || entry.rooms === null) throw apiError('not-found');
      return entry.rooms;
    },
  };
}
