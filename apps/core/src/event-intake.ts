import { isPicoInstant } from '@pico/protocol/instant';
import { parsePicoPlace } from '@pico/protocol/place';
import {
  validateFoundationEventPayload,
  foundationEventTypes,
  serverSynthesizedFoundationEventTypes,
  payloadPostures,
  picoEventTypes,
  clientWritableMessageCreatedRoles,
  writablePayloadPostures,
  type FoundationEventPayload,
  type FoundationEventType,
  type MessageCreatedPayload,
  type PayloadPosture,
  type PicoEventType,
} from '@pico/protocol';
import { isNonEmptyString, isRecord } from './request-fields.js';

/**
 * Was jemand als Ereignis einreichen darf (ADR 0069, ADR 0116; Reviewpaket P8,
 * Befund B297).
 *
 * **Hier wird nur gelesen, nichts geschrieben.** Beide Leser geben zurueck, was
 * wohlgeformt ist; wer schreiben darf, entscheidet die Zugangsklasse, und die
 * Herkunft eines Ereignisses vergibt `event-surface.ts` und nie der Absender.
 * Woertlich aus `app.ts` umgezogen.
 */
const MAX_TEXT_LENGTH = 8_000;
/** One event's payload, and with it the bound of a Foundation request body. */
export const MAX_PAYLOAD_BYTES = 32 * 1024;
const MAX_INCOMING_LAMPORT = 1_000_000_000;

const serverOnlyEventTypes = new Set<FoundationEventType>(serverSynthesizedFoundationEventTypes);
const writableEventTypes = new Set<FoundationEventType>(
  foundationEventTypes.filter((type) => !serverOnlyEventTypes.has(type)),
);
const knownEventTypes = new Set<PicoEventType>(picoEventTypes);

export interface IncomingEventBody {
  deviceId?: unknown;
  sessionId?: unknown;
  type?: unknown;
  stream?: unknown;
  lamport?: unknown;
  payload?: unknown;
  payloadPosture?: unknown;
  // Never accepted; present so the refusal of a client-asserted origin
  // (ADR 0116 W1) reads the field instead of casting.
  origin?: unknown;
}

interface ValidatedIncomingEventBody {
  deviceId: string;
  sessionId?: string;
  type: FoundationEventType;
  stream?: string;
  lamport?: number;
  payload: FoundationEventPayload;
  payloadPosture?: PayloadPosture;
}

interface MemoryRecordedRequest {
  deviceId: string;
  sessionId?: string;
  stream?: string;
  lamport?: number;
  privacyDomain: string;
  contentType: string;
  content: string;
  summary?: string;
  owner?: string;
  controller?: string;
  retentionPolicyRef?: string;
  /** ADR 0118 O1. Present turns this into a time-bound entry. */
  dueAt?: string;
  /**
   * ADR 0129 SR3. Where this was, if it was anywhere.
   *
   * Optional, and all three of its parts or none - which is the manual path
   * issue #3 asks for: a person confirming where they left the car is
   * recording a place, and that must not need a sensor.
   */
  place?: { latitudeDeg: number; longitudeDeg: number; accuracyM: number };
}

export function validateIncomingEvent(body: IncomingEventBody | undefined): { ok: true; body: ValidatedIncomingEventBody } | { ok: false; error: string } {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be an object.' };
  }

  if (!isNonEmptyString(body.deviceId, 128) || !isKnownEventType(body.type) || body.payload === undefined) {
    return { ok: false, error: 'deviceId, type and payload are required.' };
  }

  if (!writableEventTypes.has(body.type as FoundationEventType)) {
    return { ok: false, error: 'This event type is reserved for a later Pico Rules, Action Runner or Pico Home API.' };
  }

  const type = body.type as FoundationEventType;

  if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) {
    return { ok: false, error: 'sessionId must be a non-empty string when provided.' };
  }

  if (body.stream !== undefined && !isNonEmptyString(body.stream, 256)) {
    return { ok: false, error: 'stream must be a non-empty string when provided.' };
  }

  if (body.lamport !== undefined) {
    if (typeof body.lamport !== 'number' || !Number.isInteger(body.lamport) || body.lamport < 0 || body.lamport > MAX_INCOMING_LAMPORT) {
      return { ok: false, error: 'lamport is outside the accepted range.' };
    }
  }

  const payloadSize = Buffer.byteLength(JSON.stringify(body.payload), 'utf8');
  if (payloadSize > MAX_PAYLOAD_BYTES) {
    return { ok: false, error: 'payload is too large.' };
  }

  const payloadResult = validateFoundationEventPayload(type, body.payload, {
    maxMessageTextLength: MAX_TEXT_LENGTH,
    maxAvatarMessageLength: 1_000,
  });

  if (!payloadResult.ok) {
    return { ok: false, error: payloadResult.error };
  }

  // ADR 0116 W1: `system` and `tool` are reserved exactly like the action
  // vocabulary. A role is earned at the write path, not asserted in the
  // payload; these two return once a write path exists whose authority
  // actually is the system or a completed tool run.
  if (type === 'message.created') {
    const role = (payloadResult.payload as MessageCreatedPayload).role;
    if (!(clientWritableMessageCreatedRoles as readonly string[]).includes(role)) {
      return { ok: false, error: 'This message.created role is reserved for a later system or tool write path.' };
    }
  }

  if (body.payloadPosture !== undefined) {
    if (typeof body.payloadPosture !== 'string' || !payloadPostures.includes(body.payloadPosture as PayloadPosture)) {
      return { ok: false, error: 'payloadPosture must be a known posture.' };
    }

    if (!writablePayloadPostures.includes(body.payloadPosture as (typeof writablePayloadPostures)[number])) {
      return { ok: false, error: 'This payloadPosture is reserved for future memory-referencing events and is not writable yet.' };
    }
  }

  return {
    ok: true,
    body: {
      deviceId: body.deviceId,
      sessionId: body.sessionId as string | undefined,
      type,
      stream: body.stream as string | undefined,
      lamport: body.lamport,
      payload: payloadResult.payload,
      payloadPosture: body.payloadPosture as PayloadPosture | undefined,
    },
  };
}

export function validateMemoryRecordedRequest(body: Record<string, unknown>): { ok: true; request: MemoryRecordedRequest } | { ok: false; error: string } {
  if (!isNonEmptyString(body.deviceId, 128)) {
    return { ok: false, error: 'deviceId is required.' };
  }

  if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 128)) {
    return { ok: false, error: 'sessionId must be a non-empty string when provided.' };
  }

  if (body.stream !== undefined && !isNonEmptyString(body.stream, 256)) {
    return { ok: false, error: 'stream must be a non-empty string when provided.' };
  }

  if (body.lamport !== undefined && (typeof body.lamport !== 'number' || !Number.isInteger(body.lamport) || body.lamport < 0 || body.lamport > MAX_INCOMING_LAMPORT)) {
    return { ok: false, error: 'lamport is outside the accepted range.' };
  }

  const payload = body.payload;
  if (!isRecord(payload)) {
    return { ok: false, error: 'memory.recorded payload must be an object.' };
  }

  for (const key of Object.keys(payload)) {
    if (!['privacyDomain', 'contentType', 'content', 'summary', 'owner', 'controller', 'retentionPolicyRef', 'dueAt', 'place'].includes(key)) {
      return { ok: false, error: `memory.recorded payload has unexpected field: ${key}.` };
    }
  }

  if (!isNonEmptyString(payload.privacyDomain, 256) || !isNonEmptyString(payload.contentType, 256) || typeof payload.content !== 'string' || payload.content.trim().length === 0) {
    return { ok: false, error: 'memory.recorded payload requires privacyDomain, contentType and content.' };
  }

  if (Buffer.byteLength(payload.content, 'utf8') > MAX_PAYLOAD_BYTES) {
    return { ok: false, error: 'memory.recorded content is too large.' };
  }

  if (payload.summary !== undefined && !isNonEmptyString(payload.summary, 1_000)) {
    return { ok: false, error: 'memory.recorded summary must be a non-empty string when provided.' };
  }

  if (payload.owner !== undefined && !isNonEmptyString(payload.owner, 256)) {
    return { ok: false, error: 'memory.recorded owner must be a non-empty string when provided.' };
  }

  if (payload.controller !== undefined && !isNonEmptyString(payload.controller, 256)) {
    return { ok: false, error: 'memory.recorded controller must be a non-empty string when provided.' };
  }

  if (payload.retentionPolicyRef !== undefined && !isNonEmptyString(payload.retentionPolicyRef, 256)) {
    return { ok: false, error: 'memory.recorded retentionPolicyRef must be a non-empty string when provided.' };
  }

  // ADR 0118 O1. Canonical, not merely parseable: two spellings of the same
  // instant sort apart, and this value decides when something reaches the
  // person.
  // Befund B52. Hier stand nur die Rundlaufhaelfte - und der Kommentar
  // darueber sagt selbst, dass dieser Wert entscheidet, wann etwas eine Person
  // erreicht. `+275760-…` kam durch und sortiert vor jedem gewoehnlichen Jahr.
  if (payload.dueAt !== undefined && !isPicoInstant(payload.dueAt)) {
    return { ok: false, error: 'dueAt must be a canonical ISO-8601 instant when provided.' };
  }

  // ADR 0129 SR3. All three parts or none, refused here so a caller that lost
  // one is told which rather than meeting a column constraint. The meaning of
  // the three values is the protocol's, so this cannot drift from what a
  // location fix considers usable.
  let place: MemoryRecordedRequest['place'];
  if (payload.place !== undefined) {
    try {
      place = parsePicoPlace(payload.place);
    } catch (error) {
      return {
        ok: false,
        error: `place is not a usable position (${error instanceof Error ? error.message : 'unknown'}).`,
      };
    }
  }

  return {
    ok: true,
    request: {
      deviceId: body.deviceId,
      sessionId: body.sessionId as string | undefined,
      stream: body.stream as string | undefined,
      lamport: body.lamport as number | undefined,
      privacyDomain: payload.privacyDomain,
      contentType: payload.contentType,
      content: payload.content,
      summary: payload.summary as string | undefined,
      owner: payload.owner as string | undefined,
      controller: payload.controller as string | undefined,
      retentionPolicyRef: payload.retentionPolicyRef as string | undefined,
      dueAt: payload.dueAt as string | undefined,
      // Befund B298: geprueft wurde er immer, weitergereicht nie.
      place,
    },
  };
}

function isKnownEventType(value: unknown): value is PicoEventType {
  return typeof value === 'string' && knownEventTypes.has(value as PicoEventType);
}
