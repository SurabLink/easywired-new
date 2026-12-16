// CSV-Export mit Schutz vor Formel-Injektion (Excel/LibreOffice).

import { roomLinks } from './config.js';

const COLUMNS = [
  'Raum-ID',
  'Raumname',
  'Besitzer',
  'Beschreibung',
  'Erstellt',
  'Bewertung',
  'Kategorien',
  'Tags',
  'Hotel-Link',
  'Raumseite',
];

function cell(value) {
  let text = String(value ?? '').replace(/\r\n?/g, '\n');
  // Zellen, die mit Formelzeichen beginnen, werden entschärft.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function toCsv(rooms, hotel) {
  const lines = [COLUMNS.map(cell).join(';')];
  for (const room of rooms) {
    const links = roomLinks(hotel, room.id);
    lines.push(
      [
        room.id,
        room.name,
        room.ownerName,
        room.description,
        room.creationTime,
        room.rating,
        (room.categories ?? []).join(', '),
        (room.tags ?? []).join(', '),
        links?.hotel ?? '',
        links?.page ?? '',
      ]
        .map(cell)
        .join(';'),
    );
  }
  // BOM, damit Excel UTF-8 (Umlaute) korrekt erkennt.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
