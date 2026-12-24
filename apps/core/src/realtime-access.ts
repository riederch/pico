import { createHash, randomBytes } from 'node:crypto';
import { hasPicoExposureWindowElapsed } from '@pico/protocol';
import { isBearerTokenAuthorized, readBearerCredential } from './bearer-credential.js';
import type { SessionStore } from './session-store.js';

/**
 * Wer den Live-Kanal oeffnen darf (ADR 0038, ADR 0039, ADR 0076).
 *
 * Eine Vertrauensgrenze, ein Modul (Reviewpaket P8, Befund B287): der Ursprung
 * der Anfrage, das Kreditiv und das kurzlebige Einmalticket fuer Browser, die
 * bei einem Handshake keinen Kopf setzen koennen. Woertlich aus `app.ts`
 * umgezogen; dort bleibt, was verdrahtet.
 */
const REALTIME_TICKET_TTL_MS = 30_000;
const MAX_OUTSTANDING_REALTIME_TICKETS = 128;

/**
 * What the realtime handshake resolved to. A ticket carries the session it was
 * minted under, so the connection inherits that binding rather than losing it
 * when the single-use ticket is consumed.
 */
type RealtimeAuthorization =
  | { authorized: false }
  | { authorized: true; sessionDigest?: string };

export interface RealtimeTicketRecord {
  expiresAtMs: number;
  /**
   * ADR 0120 N1. A ticket is an exposure window - it exists to bound a
   * handoff - so it expires at the earliest instant either clock allows, and
   * a wall clock wound backward cannot give a spent handoff a second life.
   */
  startedAtMonotonicMs: number;
  // Set when the ticket was minted under an operator session: revoking that
  // session invalidates its outstanding tickets (ADR 0076).
  sessionDigest?: string;
}

/**
 * Der Ursprung einer Aufstiegsanfrage - und warum ein fehlender einer ist, den
 * diese Funktion durchlaesst (Befund B122).
 *
 * Die erste Zeile einer Sicherheitsentscheidung ist ein `return true`, und das
 * liest sich beim Pruefen wie ein offenes Tor. Es ist keines, aber der Grund
 * stand nirgends:
 *
 * **Ein Browser sendet bei einem WebSocket-Handshake immer einen `Origin`**
 * (RFC 6455 verlangt es von ihm). Fehlt er, ist der Anrufer kein Browser - und
 * dann ist die Frage, gegen die diese Pruefung schuetzt, gar nicht gestellt:
 * Cross-Site-WebSocket-Hijacking ist ein Angriff *ueber* eine fremde Seite im
 * Browser eines Menschen. Einen Ursprung zu verlangen, den nur Browser
 * schicken, sperrte den Begleiter und jedes Werkzeug aus und schuetzte
 * niemanden.
 *
 * **Und es ist nicht die einzige Schicht.** Der Aufrufer verlangt unmittelbar
 * danach ein Kreditiv, sobald irgendetwas diesen Host beansprucht - ein
 * konfiguriertes Token, eine Sitzung oder ein kurzlebiges Einmalticket
 * (ADR 0039). Diese Funktion entscheidet also nicht, *wer* hereindarf, sondern
 * nur, ob eine fremde Seite es im Namen eines Menschen versuchen darf.
 */
export function isWebSocketOriginAllowed(originHeader: string | string[] | undefined, hostHeader: string | string[] | undefined, allowedOrigins: readonly string[]): boolean {
  if (originHeader === undefined) {
    return true;
  }

  if (typeof originHeader !== 'string') {
    return false;
  }

  const origin = parseHttpOrigin(originHeader);

  if (origin === null) {
    return false;
  }

  if (allowedOrigins.includes(origin.origin)) {
    return true;
  }

  const requestHost = parseHostHeader(hostHeader);

  return requestHost !== null && origin.host === requestHost;
}

function parseHttpOrigin(rawOrigin: string): { origin: string; host: string } | null {
  let url: URL;

  try {
    url = new URL(rawOrigin);
  } catch {
    return null;
  }

  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return null;
  }

  return { origin: url.origin, host: url.host };
}

function parseHostHeader(hostHeader: string | string[] | undefined): string | null {
  if (typeof hostHeader !== 'string' || hostHeader.trim() === '') {
    return null;
  }

  let url: URL;

  try {
    url = new URL(`http://${hostHeader}`);
  } catch {
    return null;
  }

  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return null;
  }

  return url.host;
}

export function createRealtimeTicket(
  tickets: Map<string, RealtimeTicketRecord>,
  sessionDigest?: string,
): { value: string; expiresAtMs: number } {
  purgeExpiredRealtimeTickets(tickets);

  while (tickets.size >= MAX_OUTSTANDING_REALTIME_TICKETS) {
    const oldestDigest = tickets.keys().next().value as string | undefined;
    if (oldestDigest === undefined) {
      break;
    }

    tickets.delete(oldestDigest);
  }

  const value = randomBytes(32).toString('base64url');
  const expiresAtMs = Date.now() + REALTIME_TICKET_TTL_MS;
  tickets.set(secureDigest(value), {
    expiresAtMs,
    startedAtMonotonicMs: performance.now(),
    ...(sessionDigest === undefined ? {} : { sessionDigest }),
  });
  return { value, expiresAtMs };
}

// A ticket minted under a session dies with it (ADR 0076).
export function purgeSessionRealtimeTickets(tickets: Map<string, RealtimeTicketRecord>, sessionDigest: string): void {
  for (const [digest, record] of tickets) {
    if (record.sessionDigest === sessionDigest) {
      tickets.delete(digest);
    }
  }
}

export function purgeAllSessionRealtimeTickets(tickets: Map<string, RealtimeTicketRecord>): void {
  for (const [digest, record] of tickets) {
    if (record.sessionDigest !== undefined) {
      tickets.delete(digest);
    }
  }
}

export function authorizeRealtimeConnection(
  requestUrl: string,
  authorizationHeader: string | string[] | undefined,
  expectedToken: string | undefined,
  tickets: Map<string, RealtimeTicketRecord>,
  sessions: SessionStore,
): RealtimeAuthorization {
  if (expectedToken !== undefined && isBearerTokenAuthorized(authorizationHeader, expectedToken)) {
    return { authorized: true };
  }

  const credential = readBearerCredential(authorizationHeader);
  const touched = sessions.touch(credential);
  if (touched?.principal.kind === 'operator') {
    const sessionDigest = sessions.digestOf(credential);
    return { authorized: true, ...(sessionDigest === undefined ? {} : { sessionDigest }) };
  }

  const ticket = readRealtimeTicketQueryValue(requestUrl);
  if (ticket === null) {
    return { authorized: false };
  }

  return consumeRealtimeTicket(tickets, ticket);
}

function readRealtimeTicketQueryValue(requestUrl: string): string | null {
  let url: URL;

  try {
    url = new URL(requestUrl, 'http://pico.local');
  } catch {
    return null;
  }

  const ticket = url.searchParams.get('ticket');
  if (ticket === null || ticket.trim() === '') {
    return null;
  }

  return ticket;
}

function consumeRealtimeTicket(tickets: Map<string, RealtimeTicketRecord>, ticket: string): RealtimeAuthorization {
  purgeExpiredRealtimeTickets(tickets);

  const digest = secureDigest(ticket);
  const record = tickets.get(digest);
  if (record === undefined) {
    return { authorized: false };
  }

  tickets.delete(digest);
  if (hasRealtimeTicketElapsed(record, Date.now())) {
    return { authorized: false };
  }

  return {
    authorized: true,
    ...(record.sessionDigest === undefined ? {} : { sessionDigest: record.sessionDigest }),
  };
}

function purgeExpiredRealtimeTickets(tickets: Map<string, RealtimeTicketRecord>): void {
  const now = Date.now();

  for (const [digest, record] of tickets) {
    if (hasRealtimeTicketElapsed(record, now)) {
      tickets.delete(digest);
    }
  }
}

/** ADR 0120 N1 exposure evaluation for one ticket. */
function hasRealtimeTicketElapsed(
  record: RealtimeTicketRecord,
  nowMs: number,
): boolean {
  return hasPicoExposureWindowElapsed({
    endsAtMs: record.expiresAtMs,
    nowMs,
    monotonic: {
      startedAtMs: record.startedAtMonotonicMs,
      nowMs: performance.now(),
      durationMs: REALTIME_TICKET_TTL_MS,
    },
  });
}

function secureDigest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

export function redactTicketQueryValue(requestUrl: string | undefined): string | undefined {
  if (requestUrl === undefined || !requestUrl.includes('ticket=')) {
    return requestUrl;
  }

  let url: URL;

  try {
    url = new URL(requestUrl, 'http://pico.local');
  } catch {
    return requestUrl.replace(/([?&]ticket=)[^&]*/g, '$1[redacted]');
  }

  if (url.searchParams.has('ticket')) {
    url.searchParams.set('ticket', '[redacted]');
  }

  const path = `${url.pathname}${url.search}${url.hash}`;
  return path || requestUrl;
}
