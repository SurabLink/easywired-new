// Suchsyntax und Sortierung.
//
//   wired lab            → alle Wörter müssen vorkommen (UND)
//   "wired labor"        → exakte Wortfolge
//   -test                → Treffer ausschließen, die „test“ enthalten
//   owner:surab          → nur im Besitzernamen suchen
//   name: desc: tag: id: cat:  (auch deutsch: besitzer:, beschreibung:, kategorie:)
//
// Groß-/Kleinschreibung und Akzente (ä/a, ß/ss) werden ignoriert.

const FIELD_ALIASES = {
  name: 'name',
  raum: 'name',
  desc: 'desc',
  beschreibung: 'desc',
  owner: 'owner',
  besitzer: 'owner',
  tag: 'tag',
  tags: 'tag',
  id: 'id',
  cat: 'cat',
  kategorie: 'cat',
};

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ß/g, 'ss');
}

const TOKEN = /(-?)(?:([\p{L}]+):)?(?:"([^"]*)"|(\S+))/gu;

export function parseQuery(input) {
  const terms = [];
  const source = String(input ?? '');
  for (const match of source.matchAll(TOKEN)) {
    const [, minus, rawField, phrase, word] = match;
    let field = null;
    let value = phrase ?? word ?? '';
    if (rawField) {
      field = FIELD_ALIASES[normalizeText(rawField)] ?? null;
      // Unbekanntes Präfix („foo:bar“) ist normaler Suchtext.
      if (!field) value = `${rawField}:${value}`;
    }
    const normalized = normalizeText(value).trim();
    if (!normalized || normalized === '-') continue;
    terms.push({ field, text: normalized, negate: minus === '-' });
  }
  return { terms, isEmpty: terms.length === 0 };
}

const haystackCache = new WeakMap();

function haystacks(room) {
  let cached = haystackCache.get(room);
  if (!cached) {
    const fields = {
      name: normalizeText(room.name),
      desc: normalizeText(room.description),
      owner: normalizeText(room.ownerName),
      tag: normalizeText((room.tags ?? []).join(' ')),
      id: normalizeText(room.id),
      cat: normalizeText((room.categories ?? []).join(' ')),
    };
    fields.any = `${fields.name}\n${fields.desc}\n${fields.owner}\n${fields.tag}\n${fields.id}\n${fields.cat}`;
    cached = fields;
    haystackCache.set(room, cached);
  }
  return cached;
}

export function matchesRoom(room, query) {
  const parsed = typeof query === 'string' ? parseQuery(query) : query;
  if (parsed.isEmpty) return true;
  const fields = haystacks(room);
  for (const term of parsed.terms) {
    const found = fields[term.field ?? 'any'].includes(term.text);
    if (found === term.negate) return false;
  }
  return true;
}

export const SORT_MODES = Object.freeze({
  found: 'Fund-Reihenfolge',
  name: 'Raumname A–Z',
  owner: 'Besitzer A–Z',
  rating: 'Beliebteste zuerst',
  newest: 'Neueste zuerst',
  oldest: 'Älteste zuerst',
});

const collator = new Intl.Collator('de', { sensitivity: 'base', numeric: true });

export function sortRooms(rooms, mode) {
  const list = rooms.slice();
  const byTime = (room) => Date.parse(room.creationTime) || 0;
  switch (mode) {
    case 'name':
      return list.sort((a, b) => collator.compare(a.name, b.name));
    case 'owner':
      return list.sort((a, b) => collator.compare(a.ownerName, b.ownerName) || collator.compare(a.name, b.name));
    case 'rating':
      return list.sort((a, b) => b.rating - a.rating || collator.compare(a.name, b.name));
    case 'newest':
      return list.sort((a, b) => byTime(b) - byTime(a));
    case 'oldest':
      return list.sort((a, b) => byTime(a) - byTime(b));
    default:
      return list;
  }
}
