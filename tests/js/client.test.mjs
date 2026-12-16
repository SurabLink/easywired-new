import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { NETWORK } from '../../assets/room-search/config.js';
import { HabboApiError, HabboClient } from '../../assets/room-search/habbo-client.js';
import { uid } from './helpers.mjs';

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const fastNetwork = {
  ...NETWORK,
  baseBackoffMs: 10,
  maxBackoffMs: 50,
  requestTimeoutMs: 50,
  startIntervalMs: 100,
  minIntervalMs: 50,
  maxIntervalMs: 800,
  throttleBasePauseMs: 1000,
  throttleMaxPauseMs: 8000,
};

/** Client mit simulierter Uhr: sleep() spult die Zeit vor, nichts wartet wirklich. */
function makeClient(fetchImpl, extra = {}) {
  const clock = { t: 1_000_000 };
  const sleeps = [];
  const throttles = [];
  const client = new HabboClient({
    hotel: 'de',
    fetchImpl,
    now: () => clock.t,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new HabboApiError('aborted', 'abort');
      sleeps.push(ms);
      const target = clock.t + ms;
      await new Promise((resolve) => setImmediate(resolve));
      clock.t = Math.max(clock.t, target);
    },
    random: () => 0.5,
    network: fastNetwork,
    isOffline: () => false,
    onThrottle: (info) => throttles.push(info),
    ...extra,
  });
  return { client, clock, sleeps, throttles };
}

describe('HabboClient', () => {
  test('baut Anfragen nur aus Whitelist-Host, ohne Cookies und ohne Referrer', async () => {
    const calls = [];
    const { client } = makeClient(async (url, options) => {
      calls.push({ url, options });
      return json({ uniqueId: uid(1), name: 'Surab' });
    });
    const user = await client.getUserByName('a b&c');
    assert.equal(user.name, 'Surab');
    assert.equal(calls[0].url, 'https://www.habbo.de/api/public/users?name=a%20b%26c');
    assert.equal(calls[0].options.credentials, 'omit');
    assert.equal(calls[0].options.referrerPolicy, 'no-referrer');
    assert.equal(calls[0].options.method, 'GET');
    // Nur einfache CORS-Anfragen: kein cache-Modus und nur der Accept-Header (kein Preflight).
    assert.equal('cache' in calls[0].options, false);
    assert.deepEqual(Object.keys(calls[0].options.headers), ['Accept']);
  });

  test('lehnt unbekannte Hotels und ungültige IDs ab', async () => {
    assert.throws(() => new HabboClient({ hotel: 'evil.com', fetchImpl: () => {} }), TypeError);
    let called = false;
    const { client } = makeClient(async () => {
      called = true;
      return json([]);
    });
    await assert.rejects(client.getRooms('../etc/passwd'), { kind: 'invalid' });
    assert.equal(called, false);
  });

  test('404 wird als not-found gemeldet und nicht wiederholt', async () => {
    let calls = 0;
    const { client } = makeClient(async () => {
      calls += 1;
      return json({ error: 'not-found' }, 404);
    });
    await assert.rejects(client.getRooms(uid(1)), { kind: 'not-found' });
    assert.equal(calls, 1);
  });

  test('5xx wird mit Backoff wiederholt, dann erfolgreich – ohne Drosselungs-Pause', async () => {
    let calls = 0;
    const { client, throttles } = makeClient(async () => {
      calls += 1;
      return calls < 3 ? new Response('x', { status: 502 }) : json([{ id: 5, name: 'R' }]);
    });
    const rooms = await client.getRooms(uid(1));
    assert.equal(rooms.length, 1);
    assert.equal(calls, 3);
    assert.equal(client.stats.retries, 2);
    assert.equal(throttles.length, 0);
  });

  test('gibt nach maxRetries auf', async () => {
    let calls = 0;
    const { client } = makeClient(async () => {
      calls += 1;
      return new Response('x', { status: 500 });
    });
    await assert.rejects(client.getRooms(uid(1)), { kind: 'server' });
    assert.equal(calls, NETWORK.maxRetries + 1);
  });

  test('429 mit Retry-After: Pause, halbe Parallelität, doppeltes Intervall, Benachrichtigung', async () => {
    let calls = 0;
    const { client, clock, throttles } = makeClient(async () => {
      calls += 1;
      return calls === 1 ? new Response('', { status: 429, headers: { 'retry-after': '3' } }) : json([]);
    });
    const start = clock.t;
    await client.getRooms(uid(1));
    assert.equal(throttles.length, 1);
    assert.equal(throttles[0].waitMs, 3000);
    assert.ok(clock.t - start >= 3000);
    assert.equal(client.concurrency, Math.floor(NETWORK.startConcurrency / 2));
    assert.equal(client.intervalMs, fastNetwork.startIntervalMs * 2);
    assert.equal(client.stats.rateLimited, 1);
  });

  test('Netzwerkfehler (429 ohne CORS) gilt als Drosselung: Pause statt Dauerfeuer', async () => {
    let calls = 0;
    const { client, throttles } = makeClient(async () => {
      calls += 1;
      if (calls <= 2) throw new TypeError('Failed to fetch');
      return json([]);
    });
    await client.getRooms(uid(1));
    assert.equal(calls, 3);
    assert.deepEqual(throttles.map((entry) => entry.waitMs), [1000, 2000]); // eskalierend
    assert.deepEqual(throttles.map((entry) => entry.level), [1, 2]);
  });

  test('gleichzeitige Fehler lösen nur eine Pause aus', async () => {
    const attempts = new Map();
    const { client, throttles } = makeClient(async (url) => {
      const count = (attempts.get(url) ?? 0) + 1;
      attempts.set(url, count);
      if (count === 1) throw new TypeError('Failed to fetch');
      return json([]);
    });
    await Promise.all([1, 2, 3].map((n) => client.getRooms(uid(n))));
    assert.equal(throttles.length, 1);
  });

  test('echtes Offline bricht sofort ab, ohne Pause', async () => {
    let calls = 0;
    const { client, throttles } = makeClient(
      async () => {
        calls += 1;
        throw new TypeError('Failed to fetch');
      },
      { isOffline: () => true },
    );
    await assert.rejects(client.getRooms(uid(1)), { kind: 'network' });
    assert.equal(calls, 1);
    assert.equal(throttles.length, 0);
  });

  test('Pause ist nach oben begrenzt', async () => {
    const { client, throttles } = makeClient(
      async () => {
        throw new TypeError('Failed to fetch');
      },
      { network: { ...fastNetwork, maxRetries: 6, throttleMaxPauseMs: 3000 } },
    );
    await assert.rejects(client.getRooms(uid(1)), { kind: 'network' });
    assert.ok(throttles.every((entry) => entry.waitMs <= 3000));
    assert.equal(Math.max(...throttles.map((entry) => entry.waitMs)), 3000);
  });

  test('Mindestabstand zwischen Anfragen wird eingehalten', async () => {
    const starts = [];
    let clockRef;
    const made = makeClient(async () => {
      starts.push(clockRef.t);
      return json([]);
    });
    clockRef = made.clock;
    await Promise.all([1, 2, 3, 4].map((n) => made.client.getRooms(uid(n))));
    for (let index = 1; index < starts.length; index += 1) {
      assert.ok(starts[index] - starts[index - 1] >= fastNetwork.startIntervalMs, `Abstand ${starts[index] - starts[index - 1]}`);
    }
  });

  test('Parallelität bleibt unter dem Limit', async () => {
    let active = 0;
    let peak = 0;
    const { client } = makeClient(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return json([]);
    });
    await Promise.all(Array.from({ length: 12 }, (_, index) => client.getRooms(uid(index + 1))));
    assert.ok(peak <= NETWORK.startConcurrency, `peak ${peak}`);
  });

  test('Timeout wird als timeout gemeldet und mit Backoff wiederholt', async () => {
    let calls = 0;
    const { client, throttles } = makeClient(
      (url, { signal }) =>
        new Promise((resolve, reject) => {
          calls += 1;
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
      { network: { ...fastNetwork, maxRetries: 1, requestTimeoutMs: 10 } },
    );
    await assert.rejects(client.getRooms(uid(1)), { kind: 'timeout' });
    assert.equal(calls, 2);
    assert.equal(throttles.length, 0);
  });

  test('Abbruch durch den Aufrufer wird als aborted gemeldet und nicht wiederholt', async () => {
    let calls = 0;
    const controller = new AbortController();
    const { client } = makeClient(
      (url, { signal }) =>
        new Promise((resolve, reject) => {
          calls += 1;
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );
    const pending = client.getRooms(uid(1), { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(pending, { kind: 'aborted' });
    assert.equal(calls, 1);
  });

  test('ungültiges JSON ist invalid und wird nicht wiederholt', async () => {
    let calls = 0;
    const { client } = makeClient(async () => {
      calls += 1;
      return new Response('<html>', { status: 200 });
    });
    await assert.rejects(client.getRooms(uid(1)), { kind: 'invalid' });
    assert.equal(calls, 1);
  });

  test('filtert ungültige Listeneinträge', async () => {
    const { client } = makeClient(async () => json([{ id: 1, name: 'ok' }, { id: 'x' }, null, 'str']));
    const rooms = await client.getRooms(uid(1));
    assert.deepEqual(rooms.map((room) => room.id), ['1']);
  });
});
