// Zentrale Konfiguration der Freundes-Raum-Suche.
// Hosts werden ausschließlich aus dieser Whitelist gebildet – Nutzereingaben
// fließen niemals in Hostnamen ein.

export const HOTELS = Object.freeze({
  de: { host: 'www.habbo.de', label: 'Habbo.de' },
  com: { host: 'www.habbo.com', label: 'Habbo.com' },
  es: { host: 'www.habbo.es', label: 'Habbo.es' },
  fr: { host: 'www.habbo.fr', label: 'Habbo.fr' },
  it: { host: 'www.habbo.it', label: 'Habbo.it' },
  nl: { host: 'www.habbo.nl', label: 'Habbo.nl' },
  fi: { host: 'www.habbo.fi', label: 'Habbo.fi' },
  'com.br': { host: 'www.habbo.com.br', label: 'Habbo.com.br' },
  'com.tr': { host: 'www.habbo.com.tr', label: 'Habbo.com.tr' },
});

export const DEFAULT_HOTEL = 'de';

export const LIMITS = Object.freeze({
  maxRooms: { min: 1, max: 100000, fallback: 5000 },
  batchSize: { min: 1, max: 1000, fallback: 100 },
  pageSize: { min: 5, max: 200, fallback: 24 },
  nameLength: 30,
  queryLength: 120,
  maxQueue: 50000,
  maxResults: 20000,
  maxResponseChars: 30_000_000,
});

export const NETWORK = Object.freeze({
  requestTimeoutMs: 15000,
  maxRetries: 3,
  baseBackoffMs: 600,
  maxBackoffMs: 20000,
  // Die Habbo-API sitzt hinter einem DDoS-Schutz, der bei Überschreitung 429 ohne
  // CORS-Header liefert (der Browser meldet dann nur „Netzwerkfehler“). Deshalb
  // Tempo drosseln und bei Verdacht länger pausieren.
  // Gemessen (Dez. 2026): 2 Anfragen/s über 60 Requests bleiben unbeanstandet,
  // 3 Anfragen/s lösen nach ca. 45 Requests die Sperre aus.
  startIntervalMs: 600,
  minIntervalMs: 500,
  maxIntervalMs: 5000,
  throttleBasePauseMs: 10000,
  throttleMaxPauseMs: 120000,
  minConcurrency: 1,
  startConcurrency: 3,
  maxConcurrency: 4,
  lookahead: 8,
});

export const UNIQUE_ID_PATTERN = /^hh[a-z]{2}-[0-9a-f]{32}$/;
export const ROOM_ID_PATTERN = /^\d{1,12}$/;

/** Links werden nur aus Whitelist-Host und numerischer Raum-ID gebaut. */
export function roomLinks(hotel, roomId) {
  const config = HOTELS[hotel];
  if (!config || !ROOM_ID_PATTERN.test(String(roomId))) return null;
  const origin = `https://${config.host}`;
  return {
    hotel: `${origin}/hotel?room=${roomId}`,
    page: `${origin}/room/${roomId}`,
  };
}
