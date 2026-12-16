import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { toCsv } from '../../assets/room-search/export.js';
import { normalizeRoom, normalizeUser, safeThumbnailUrl } from '../../assets/room-search/model.js';
import { matchesRoom, parseQuery, sortRooms } from '../../assets/room-search/query.js';
import { roomLinks } from '../../assets/room-search/config.js';

const room = (overrides = {}) => ({
  id: '1',
  name: 'Wired Labor',
  description: 'Hier lernst du Übungen',
  ownerName: 'Surab',
  tags: ['wired', 'lernen'],
  categories: ['HELP'],
  rating: 5,
  creationTime: '2020-01-01T00:00:00.000Z',
  ...overrides,
});

describe('Suchsyntax', () => {
  test('alle Wörter müssen vorkommen (UND)', () => {
    assert.equal(matchesRoom(room(), 'wired labor'), true);
    assert.equal(matchesRoom(room(), 'wired casino'), false);
  });

  test('Phrasen sind exakt', () => {
    assert.equal(matchesRoom(room(), '"wired labor"'), true);
    assert.equal(matchesRoom(room(), '"labor wired"'), false);
  });

  test('Negation schließt Treffer aus', () => {
    assert.equal(matchesRoom(room(), 'wired -labor'), false);
    assert.equal(matchesRoom(room(), 'wired -casino'), true);
  });

  test('Feldsuche (auch deutsche Aliase)', () => {
    assert.equal(matchesRoom(room(), 'owner:surab'), true);
    assert.equal(matchesRoom(room(), 'besitzer:surab'), true);
    assert.equal(matchesRoom(room(), 'owner:labor'), false);
    assert.equal(matchesRoom(room(), 'tag:lernen'), true);
    assert.equal(matchesRoom(room(), 'id:1'), true);
    assert.equal(matchesRoom(room(), 'cat:help'), true);
  });

  test('Akzente und Groß-/Kleinschreibung werden ignoriert', () => {
    assert.equal(matchesRoom(room(), 'UBUNGEN'), true);
    assert.equal(matchesRoom(room({ name: 'Straße' }), 'strasse'), true);
  });

  test('unbekanntes Präfix ist normaler Text', () => {
    assert.equal(matchesRoom(room({ description: 'siehe http://x' }), 'http://x'), true);
  });

  test('leere Anfrage trifft alles; einzelnes Minus wird ignoriert', () => {
    assert.equal(parseQuery('   ').isEmpty, true);
    assert.equal(parseQuery('-').isEmpty, true);
    assert.equal(matchesRoom(room(), ''), true);
  });
});

describe('Sortierung', () => {
  const rooms = [
    room({ id: '1', name: 'b', rating: 1, creationTime: '2020-01-01T00:00:00.000Z', ownerName: 'z' }),
    room({ id: '2', name: 'A', rating: 9, creationTime: '2022-01-01T00:00:00.000Z', ownerName: 'a' }),
    room({ id: '3', name: 'c', rating: 5, creationTime: '', ownerName: 'm' }),
  ];
  const ids = (mode) => sortRooms(rooms, mode).map((entry) => entry.id).join('');

  test('Modi', () => {
    assert.equal(ids('found'), '123');
    assert.equal(ids('name'), '213');
    assert.equal(ids('owner'), '231');
    assert.equal(ids('rating'), '231');
    assert.equal(ids('newest'), '213');
    assert.equal(ids('oldest'), '312');
  });

  test('verändert das Original nicht', () => {
    sortRooms(rooms, 'name');
    assert.equal(rooms[0].id, '1');
  });
});

describe('Normalisierung', () => {
  test('Raum mit ungültiger ID wird verworfen', () => {
    assert.equal(normalizeRoom({ id: '12abc', name: 'x' }), null);
    assert.equal(normalizeRoom({ id: '../../x' }), null);
    assert.equal(normalizeRoom(null), null);
  });

  test('Raum wird auf bekannte Felder reduziert', () => {
    const result = normalizeRoom({
      id: 26472322,
      name: 'Test\u0000',
      description: 'd',
      ownerName: 'o',
      tags: ['a', 5, 'b'],
      categories: ['navigator.flatcategory.global.HELP'],
      rating: '7',
      creationTime: '2018-12-08T19:32:26.000+00:00',
      thumbnailUrl: 'https://habbo-stories-content.s3.amazonaws.com/x.png',
      evil: '<script>',
    });
    assert.equal(result.id, '26472322');
    assert.equal(result.name, 'Test');
    assert.deepEqual(result.tags, ['a', 'b']);
    assert.deepEqual(result.categories, ['HELP']);
    assert.deepEqual(normalizeRoom({ id: 1, categories: ['navigator.flatcategory.global.null'] }).categories, []);
    assert.equal(result.rating, 7);
    assert.equal('evil' in result, false);
  });

  test('Thumbnails nur von erlaubten HTTPS-Hosts', () => {
    assert.equal(safeThumbnailUrl('http://habbo-stories-content.s3.amazonaws.com/x.png'), '');
    assert.equal(safeThumbnailUrl('https://evil.example/x.png'), '');
    assert.equal(safeThumbnailUrl('javascript:alert(1)'), '');
    assert.notEqual(safeThumbnailUrl('https://habbo-stories-content.s3.amazonaws.com/x.png'), '');
  });

  test('Benutzer brauchen eine gültige uniqueId', () => {
    assert.equal(normalizeUser({ uniqueId: 'x', name: 'a' }), null);
    assert.equal(normalizeUser({ uniqueId: `hhde-${'a'.repeat(32)}`, name: '' }), null);
    assert.equal(normalizeUser({ uniqueId: `hhde-${'a'.repeat(32)}`, name: 'a' }).name, 'a');
  });

  test('Links nur mit Whitelist-Hotel und numerischer ID', () => {
    assert.equal(roomLinks('de', '123').page, 'https://www.habbo.de/room/123');
    assert.equal(roomLinks('evil.com', '123'), null);
    assert.equal(roomLinks('de', '1/../2'), null);
  });
});

describe('CSV-Export', () => {
  test('entschärft Formeln, escaped Anführungszeichen, setzt BOM', () => {
    const csv = toCsv([room({ name: '=HYPERLINK("x")', description: 'a "b"' })], 'de');
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes('"\'=HYPERLINK(""x"")"'));
    assert.ok(csv.includes('"a ""b"""'));
    assert.ok(csv.includes('https://www.habbo.de/room/1'));
  });
});
