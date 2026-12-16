// Normalisierung und Validierung der Habbo-API-Antworten.
// Alles, was von außen kommt, wird hier auf bekannte Formen reduziert,
// bevor es in URLs, Zustand oder DOM gelangt.

import { HOTELS, ROOM_ID_PATTERN, UNIQUE_ID_PATTERN } from './config.js';

const THUMBNAIL_HOSTS = new Set([
  'habbo-stories-content.s3.amazonaws.com',
  'images.habbo.com',
  ...Object.values(HOTELS).map((hotel) => hotel.host),
]);

function text(value, maxLength) {
  if (typeof value !== 'string') return '';
  // Steuerzeichen entfernen, aber Zeilenumbrüche in Beschreibungen erhalten.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, maxLength);
}

function integer(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

function isoDate(value) {
  if (typeof value !== 'string') return '';
  const time = Date.parse(value);
  return Number.isNaN(time) ? '' : new Date(time).toISOString();
}

export function isUniqueId(value) {
  return typeof value === 'string' && UNIQUE_ID_PATTERN.test(value);
}

export function safeThumbnailUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !THUMBNAIL_HOSTS.has(url.hostname)) return '';
    return url.href;
  } catch {
    return '';
  }
}

export function normalizeUser(raw) {
  if (!raw || typeof raw !== 'object' || !isUniqueId(raw.uniqueId)) return null;
  const name = text(raw.name, 60).trim();
  if (!name) return null;
  return {
    uniqueId: raw.uniqueId,
    name,
    motto: text(raw.motto, 200),
    figureString: text(raw.figureString, 300),
    online: raw.online === true,
    profileVisible: raw.profileVisible !== false,
  };
}

export function normalizeRoom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '');
  if (!ROOM_ID_PATTERN.test(id)) return null;

  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((tag) => typeof tag === 'string').slice(0, 20).map((tag) => text(tag, 40))
    : [];
  const categories = Array.isArray(raw.categories)
    ? raw.categories
        .filter((category) => typeof category === 'string')
        .slice(0, 5)
        .map((category) => text(category.split('.').pop(), 40))
        // Die API liefert für nicht kategorisierte Räume den Text „null“.
        .filter((category) => category && category.toLowerCase() !== 'null')
    : [];

  return {
    id,
    name: text(raw.name, 200).trim() || 'Unbenannter Raum',
    description: text(raw.description, 2000),
    ownerName: text(raw.ownerName, 60),
    ownerUniqueId: isUniqueId(raw.ownerUniqueId) ? raw.ownerUniqueId : '',
    creationTime: isoDate(raw.creationTime),
    tags,
    categories,
    rating: integer(raw.rating),
    maximumVisitors: integer(raw.maximumVisitors),
    thumbnailUrl: safeThumbnailUrl(raw.thumbnailUrl),
  };
}

export function normalizeList(list, normalize) {
  if (!Array.isArray(list)) return [];
  const result = [];
  for (const item of list) {
    const normalized = normalize(item);
    if (normalized) result.push(normalized);
  }
  return result;
}
