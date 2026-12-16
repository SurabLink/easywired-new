import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { SearchEngine, sanitizeConfig } from '../../assets/room-search/engine.js';
import { fakeClient, room, uid } from './helpers.mjs';

const noYield = async () => {};

function config(overrides = {}) {
  const { config: result, errors } = sanitizeConfig({
    hotel: 'de',
    startName: 'Start',
    query: 'wired',
    useFriends: true,
    maxRooms: 5000,
    batchSize: 100,
    ...overrides,
  });
  assert.deepEqual(errors, {});
  return result;
}

// Start (1) hat Freunde 2,3,4; 2 hat Freund 5 und 3 (3 ist schon Freund).
function world() {
  return {
    [uid(1)]: { name: 'Start', friends: [uid(2), uid(3), uid(4)], rooms: [room(100, 'Eigener Wired Raum')] },
    [uid(2)]: {
      name: 'Anna',
      friends: [uid(5), uid(3), uid(1)],
      rooms: [room(200, 'Wired Labor'), room(201, 'Casino'), room(202, 'Wired Spiel')],
    },
    [uid(3)]: { name: 'Ben', friends: [], rooms: [room(300, 'Garten')] },
    [uid(4)]: { name: 'Cleo', friends: null, rooms: null }, // privat
    [uid(5)]: { name: 'Dora', friends: [], rooms: [room(500, 'WIRED Arena')] },
  };
}

const make = (db, overrides, clientOptions) => {
  const client = fakeClient(db, clientOptions);
  const engine = SearchEngine.create({ client, config: config(overrides), yieldFn: noYield });
  return { client, engine };
};

describe('sanitizeConfig', () => {
  test('begrenzt Zahlen, kappt Batch auf Max und verlangt einen Bereich', () => {
    const { config: result, errors } = sanitizeConfig({
      startName: '  Name ',
      useFriends: true,
      useFriendsOfFriends: true,
      maxRooms: '99999999',
      batchSize: 'abc',
      hotel: 'evil',
    });
    assert.deepEqual(errors, {});
    assert.equal(result.startName, 'Name');
    assert.equal(result.maxRooms, 100000);
    assert.equal(result.batchSize, 100);
    assert.equal(result.hotel, 'de');
  });

  test('meldet Fehler', () => {
    const { errors } = sanitizeConfig({ startName: '', useFriends: false, includeSelf: false });
    assert.ok(errors.startName);
    assert.ok(errors.scope);
    assert.ok(sanitizeConfig({ startName: 'x'.repeat(31), useFriends: true }).errors.startName);
  });

  test('Freunde von Freunden setzt „Freunde“ voraus', () => {
    const { config: result } = sanitizeConfig({ startName: 'a', includeSelf: true, useFriendsOfFriends: true });
    assert.equal(result.useFriendsOfFriends, false);
  });
});

describe('SearchEngine', () => {
  test('Vorschau endet auch bei leeren Profilen und setzt beim nächsten Profil fort', async () => {
    const db = world();
    db[uid(2)].rooms = [];
    const { engine } = make(db, { query: '' });
    await engine.prepare();

    const preview = await engine.runBatch({ profileLimit: 1 });
    assert.equal(preview.reason, 'preview');
    assert.equal(preview.progress.scannedRooms, 0);
    assert.equal(engine.state.qi, 1);

    const rest = await engine.runBatch();
    assert.equal(rest.reason, 'done');
    assert.deepEqual(engine.state.results.map((entry) => entry.id), ['300']);
  });

  test('findet Treffer bei Freunden; private Profile werden gezählt', async () => {
    const { engine } = make(world());
    await engine.prepare();
    const outcome = await engine.runBatch();
    assert.equal(outcome.reason, 'done');
    assert.deepEqual(engine.state.results.map((entry) => entry.id), ['200', '202']);
    assert.equal(engine.progress.privateUsers, 1);
    assert.equal(engine.progress.scannedRooms, 4); // 3 (Anna) + 1 (Ben)
    assert.equal(engine.state.results[0].ownerName, 'Anna');
  });

  test('Eigene Räume optional; ohne Freunde nur Start-Habbo', async () => {
    const { engine } = make(world(), { useFriends: false, includeSelf: true });
    await engine.prepare();
    await engine.runBatch();
    assert.deepEqual(engine.state.results.map((entry) => entry.id), ['100']);
  });

  test('Batch-Limit gilt pro Raum und kann mitten in einem Habbo enden; Fortsetzung ohne Verlust', async () => {
    const { engine } = make(world(), { batchSize: 2, query: '' });
    await engine.prepare();

    let outcome = await engine.runBatch();
    assert.equal(outcome.reason, 'batch');
    assert.equal(engine.progress.scannedRooms, 2);
    assert.equal(engine.state.roomOffset, 2);

    outcome = await engine.runBatch();
    assert.equal(engine.progress.scannedRooms, 4);
    assert.equal(outcome.reason, 'batch'); // der private Habbo steht noch aus
    assert.equal((await engine.runBatch()).reason, 'done');
    assert.deepEqual(engine.state.results.map((entry) => entry.id), ['200', '201', '202', '300']);
  });

  test('Max Räume ist eine harte Grenze', async () => {
    const { engine } = make(world(), { maxRooms: 3, batchSize: 3, query: '' });
    await engine.prepare();
    const outcome = await engine.runBatch();
    assert.equal(outcome.reason, 'max-rooms');
    assert.equal(engine.progress.scannedRooms, 3);
    assert.equal(engine.progress.finished, true);
  });

  test('Freunde von Freunden: Tiefe 2, ohne Duplikate und ohne Rückkehr zum Start', async () => {
    const { engine } = make(world(), { useFriendsOfFriends: true });
    await engine.prepare();
    await engine.runBatch();
    const ids = engine.state.queue.map((user) => user.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(!ids.includes(uid(1)) || engine.state.config.includeSelf);
    assert.ok(ids.includes(uid(5)));
    assert.equal(engine.state.queue.find((user) => user.id === uid(5)).via, 'Anna');
    assert.ok(engine.state.results.some((entry) => entry.id === '500' && entry.depth === 2));
  });

  test('Start-Habbo nicht gefunden und versteckte Freundesliste', async () => {
    const { engine: missing } = make(world(), { startName: 'Nope' });
    await assert.rejects(missing.prepare(), { kind: 'not-found' });

    const db = world();
    db[uid(1)].friends = null;
    const { engine: hidden } = make(db);
    await assert.rejects(hidden.prepare(), /nicht öffentlich/);

    const { engine: hiddenWithSelf } = make(db, { includeSelf: true });
    const info = await hiddenWithSelf.prepare();
    assert.equal(info.friendsHidden, true);
    assert.equal(hiddenWithSelf.state.queue.length, 1);
  });

  test('Abbruch hinterlässt einen konsistenten, fortsetzbaren Zustand', async () => {
    const { engine } = make(world(), { query: '' }, { delay: 5 });
    await engine.prepare();
    const controller = new AbortController();
    const running = engine.runBatch({ signal: controller.signal });
    controller.abort();
    const outcome = await running;
    assert.equal(outcome.reason, 'aborted');

    const resumed = await engine.runBatch();
    assert.equal(resumed.reason, 'done');
    assert.deepEqual(engine.state.results.map((entry) => entry.id), ['200', '201', '202', '300']);
  });

  test('Temporärer Fehler pausiert, zweiter Fehler überspringt den Habbo', async () => {
    const { engine } = make(world(), { query: '' }, { failures: { [uid(2)]: ['server', 'server'] } });
    await engine.prepare();

    let outcome = await engine.runBatch();
    assert.equal(outcome.reason, 'paused');
    assert.equal(outcome.user.name, 'Anna');
    assert.equal(engine.progress.scannedRooms, 0);

    outcome = await engine.runBatch();
    assert.equal(outcome.reason, 'done');
    assert.equal(engine.progress.skippedUsers, 1);
    assert.deepEqual(engine.state.results.map((entry) => entry.id), ['300']);
  });

  test('Pause behebt sich, wenn der Fehler nicht erneut auftritt', async () => {
    const { engine } = make(world(), { query: '' }, { failures: { [uid(2)]: ['network'] } });
    await engine.prepare();
    assert.equal((await engine.runBatch()).reason, 'paused');
    assert.equal((await engine.runBatch()).reason, 'done');
    assert.equal(engine.progress.skippedUsers, 0);
    assert.equal(engine.state.results.length, 4);
  });

  test('Snapshot ist serialisierbar und stellt den Lauf exakt wieder her', async () => {
    const db = world();
    const { engine } = make(db, { batchSize: 2, query: '', useFriendsOfFriends: true });
    await engine.prepare();
    await engine.runBatch();

    const snapshot = JSON.parse(JSON.stringify(engine.snapshot));
    const restored = SearchEngine.restore({ client: fakeClient(db), snapshot, yieldFn: noYield });
    assert.ok(restored);
    assert.equal(restored.progress.scannedRooms, 2);
    await restored.runBatch();
    await restored.runBatch();
    await restored.runBatch();
    assert.equal(restored.progress.finished, true);
    assert.equal(restored.state.results.length, 5);
  });

  test('Restore verwirft manipulierte oder fremde Daten', () => {
    const client = fakeClient({});
    assert.equal(SearchEngine.restore({ client, snapshot: null }), null);
    assert.equal(SearchEngine.restore({ client, snapshot: { version: 99 } }), null);

    const bad = {
      version: 1,
      config: { hotel: 'evil', startName: 'x', query: 'a', useFriends: true, maxRooms: -5, batchSize: 'x' },
      queue: [{ id: '../x', name: 'a' }, { id: uid(7), name: 'ok' }],
      qi: 999,
      results: [{ id: 'abc' }, { id: 5, name: 'ok', thumbnailUrl: 'https://evil.example/x.png' }],
    };
    const engine = SearchEngine.restore({ client, snapshot: bad });
    assert.deepEqual(engine.state.queue.map((user) => user.id), [uid(7)]);
    assert.equal(engine.state.qi, 1);
    assert.equal(engine.state.config.hotel, 'de');
    assert.equal(engine.state.config.maxRooms, 1);
    assert.equal(engine.state.results.length, 1);
    assert.equal(engine.state.results[0].thumbnailUrl, '');
  });

  test('Stopp wirkt sofort, auch wenn Anfragen aus einem früheren Lauf vorgeladen wurden', async () => {
    const db = {};
    db[uid(1)] = { name: 'Start', friends: Array.from({ length: 12 }, (_, i) => uid(i + 2)), rooms: [] };
    for (let i = 2; i <= 13; i += 1) db[uid(i)] = { name: `F${i}`, friends: [], rooms: [room(i * 10, `Raum ${i}`)] };
    const { engine } = make(db, { batchSize: 2, query: '' }, { delay: 1500 });
    await engine.prepare();

    const first = engine.runBatch();
    await first;
    // Der erste Lauf ist beendet: ihm gehörende Anfragen dürfen nicht mehr laufen.
    const controller = new AbortController();
    const second = engine.runBatch({ signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    const startedAt = Date.now();
    const outcome = await second;
    assert.equal(outcome.reason, 'aborted');
    assert.ok(Date.now() - startedAt < 500, `Stopp dauerte ${Date.now() - startedAt} ms`);
  });

  test('nach Ende eines Laufs werden keine weiteren Anfragen gestartet', async () => {
    const { engine, client } = make(world(), { batchSize: 1, query: '' }, { delay: 5 });
    await engine.prepare();
    await engine.runBatch();
    const count = client.calls.rooms.length + client.calls.friends.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(client.calls.rooms.length + client.calls.friends.length, count);
  });

  test('fehlgeschlagene Vorab-Anfragen blockieren das Fortsetzen nicht mehrfach', async () => {
    const failures = { [uid(2)]: ['network'], [uid(3)]: ['network'], [uid(4)]: ['network'] };
    const { engine } = make(world(), { query: '' }, { failures });
    await engine.prepare();
    assert.equal((await engine.runBatch()).reason, 'paused');
    assert.equal((await engine.runBatch()).reason, 'done'); // nicht erst nach drei weiteren Klicks
    assert.equal(engine.progress.skippedUsers, 0);
    assert.equal(engine.state.results.length, 4);
  });

  test('Drosselung beim Laden der Freunde von Freunden pausiert statt Habbos zu überspringen', async () => {
    const { engine } = make(world(), { query: 'wired', useFriendsOfFriends: true }, { friendFailures: { [uid(2)]: ['network'] } });
    await engine.prepare();
    const first = await engine.runBatch();
    assert.equal(first.reason, 'paused');
    assert.equal(first.user.name, 'Anna');
    assert.equal(engine.state.qi, 0); // Anna wurde nicht abgeschlossen
    const second = await engine.runBatch();
    assert.equal(second.reason, 'done');
    assert.ok(engine.state.results.some((entry) => entry.id === '500' && entry.depth === 2));
    // Anna wurde nicht doppelt gezählt
    assert.equal(engine.state.results.filter((entry) => entry.id === '200').length, 1);
  });

  test('Räume nicht sichtbar, Freunde aber schon: Freunde von Freunden werden trotzdem geladen', async () => {
    const db = world();
    db[uid(3)].rooms = null;
    db[uid(3)].friends = [uid(6)];
    db[uid(6)] = { name: 'Eli', friends: [], rooms: [room(600, 'Wired Eli')] };
    const { engine } = make(db, { useFriendsOfFriends: true });
    await engine.prepare();
    await engine.runBatch();
    assert.ok(engine.state.results.some((entry) => entry.id === '600' && entry.depth === 2));
    assert.equal(engine.progress.privateUsers, 2); // Ben und Cleo
  });

  test('Räume werden nicht doppelt gezählt', async () => {
    const db = world();
    db[uid(3)].rooms = [room(200, 'Wired Labor')];
    const { engine } = make(db);
    await engine.prepare();
    await engine.runBatch();
    assert.equal(engine.state.results.filter((entry) => entry.id === '200').length, 1);
  });
});
