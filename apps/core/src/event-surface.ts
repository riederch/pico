import { isPicoPrivacyDomain } from '@pico/protocol/privacy-domain';
import { randomUUID } from 'node:crypto';
import {
  type MemoryRecordedPayload,
  type MemoryTombstonePayload,
  type PicoAuditCoverage,
  type PicoEvent,
  type PicoEventCreateResponse,
  type PicoEventListResponse,
  type PicoEventOriginClass,
} from '@pico/protocol';
import type { FastifyInstance } from 'fastify';
import type { EventFactory } from './event-factory.js';
import {
  validateIncomingEvent,
  validateMemoryRecordedRequest,
  type IncomingEventBody,
} from './event-intake.js';
import type { EventCursor, EventStore } from './event-store.js';
import { sendNoStore } from './foundation-response.js';
import type { MemoryStore } from './memory-store.js';
import { isRecord, parseLimit } from './request-fields.js';

/**
 * Das Ereignisprotokoll lesen und beschreiben (ADR 0069, ADR 0116, ADR 0121;
 * Reviewpaket P8, Befund B297).
 *
 * Die Herkunft eines Eintrags folgt aus der Befugnis des Schreibers und nie aus
 * dem, was er schickt. Inhalt einer Erinnerung geht in den Speicher, ins
 * Protokoll nur der Verweis darauf. Woertlich aus `app.ts` umgezogen.
 */
export function registerEventRoutes(app: FastifyInstance, {
  store,
  factory,
  memoryEncrypted,
  auditCoverage,
  resolveAuthority,
  broadcast,
}: {
  store: EventStore;
  factory: EventFactory;
  memoryEncrypted: boolean;
  auditCoverage: () => PicoAuditCoverage;
  resolveAuthority: (authorizationHeader: string | string[] | undefined) => { kind: string };
  broadcast: (event: PicoEvent) => void;
}): void {
  app.get('/api/events', async (request, reply) => {
    const query = request.query as { limit?: string; after?: string };
    const limitResult = parseLimit(query.limit);

    if (!limitResult.ok) {
      return sendNoStore(reply.code(400), { error: limitResult.error });
    }

    const cursorResult = parseEventCursor(query.after);

    if (!cursorResult.ok) {
      return sendNoStore(reply.code(400), { error: cursorResult.error });
    }

    const page = store.listPage({
      limit: limitResult.limit,
      after: cursorResult.cursor,
    });

    const response: PicoEventListResponse = {
      events: resolveReferenceEvents(page.events, store.memory()),
      nextCursor: page.nextCursor === null ? null : encodeEventCursor(page.nextCursor),
      hasMore: page.hasMore,
      // ADR 0121 J4. This is the surface that reads audit records today, so it
      // is the one that has to say what its integrity covers. Reading the rows
      // without the coverage beside them is how a green mark that means
      // "nobody checked" gets invented downstream.
      auditCoverage: auditCoverage(),
    };

    return sendNoStore(reply, response);
  });

  app.get('/api/events/tail', async (request, reply) => {
    const query = request.query as { limit?: string };
    const limitResult = parseLimit(query.limit);

    if (!limitResult.ok) {
      return sendNoStore(reply.code(400), { error: limitResult.error });
    }

    const page = store.listTail(limitResult.limit);
    const response: PicoEventListResponse = {
      events: resolveReferenceEvents(page.events, store.memory()),
      nextCursor: null,
      hasMore: page.hasMore,
    };

    return sendNoStore(reply, response);
  });

  app.post('/api/events', async (request, reply) => {
    const body = request.body as IncomingEventBody | undefined;

    // ADR 0116 W1: origin is assigned by the server from the write authority
    // and is never client-assertable - a client that tries is refused loudly
    // rather than silently corrected.
    if (isRecord(body) && body.origin !== undefined) {
      return sendNoStore(reply.code(400), { error: 'origin is assigned by the server and cannot be written.' });
    }

    // W1's durable label: a row written under the static token - or on the
    // pre-claim trusted-local path with no credential at all - is
    // `unattributed`.
    //
    // W2 assigns the two W1 left open, and both take the lower of the readings
    // available:
    //
    // - an authenticated Pico identity is `home_member`, not `person_present`.
    //   The higher class would require proving the writer is the subject person
    //   of what they are writing, and the write path carries `owner` only as a
    //   free string. `home_member` is what is actually proven, and a later
    //   milestone that can prove more may raise it deliberately.
    // - a Foundation operator is `unattributed`, the vocabulary's own "every-
    //   thing else". There is no host-administration class, and inventing one
    //   is an ADR change rather than an implementation detail; ADR 0087 keeps
    //   host infrastructure separate from Home governance, so administration is
    //   emphatically not a voice that may instruct.
    const authority = resolveAuthority(request.headers.authorization);
    const origin: PicoEventOriginClass =
      authority.kind === 'pico-identity' ? 'home_member' : 'unattributed';

    // memory.recorded is content-splitting and server-derived (ADR 0069): the
    // request carries content, the server stores it and records a reference-only
    // event that never holds the content. It cannot use the generic event path.
    if (isRecord(body) && body.type === 'memory.recorded') {
      const memoryRequest = validateMemoryRecordedRequest(body);
      if (!memoryRequest.ok) {
        return sendNoStore(reply.code(400), { error: memoryRequest.error });
      }

      const request_ = memoryRequest.request;

      // A domain_encrypted item's privacy domain becomes a per-domain KEK file
      // name, so it must satisfy the key-store domain charset (ADR 0072) on
      // top of the AD charset. Reject at write time (ADR 0073).
      //
      // Befund B143. Die Zeichenmenge stand hier ausgeschrieben und war die
      // einzige, die das Produkt wirklich anwandte - das Protokoll sagte
      // dreimal etwas Engeres, das niemand fuhr. Seit dem 2026-09-11 ist sie
      // die Regel und steht in `@pico/protocol/privacy-domain`; hier wird sie
      // nur noch gefragt.
      if (memoryEncrypted && !isPicoPrivacyDomain(request_.privacyDomain)) {
        return sendNoStore(reply.code(400), {
          error: 'privacyDomain must match [a-zA-Z0-9_-]{1,128} when memory encryption is enabled.',
        });
      }

      // An unknown policy reference would be kept forever by the sweep's
      // fail-safe rule (ADR 0074), which is safe but silent. Reject a typo here
      // instead of letting the writer believe expiry was configured.
      if (request_.retentionPolicyRef !== undefined && store.retentionPolicies().get(request_.retentionPolicyRef) === undefined) {
        return sendNoStore(reply.code(400), { error: 'retentionPolicyRef does not match a known retention policy.' });
      }

      // ADR 0118 O1. An optional instant turns this into a time-bound entry.
      const dueAt = request_.dueAt;

      const memoryItemId = `mem_${randomUUID()}`;
      const owner = request_.owner ?? request_.deviceId;
      store.memory().create({
        memoryItemId,
        privacyDomain: request_.privacyDomain,
        owner,
        controller: request_.controller ?? owner,
        contentType: request_.contentType,
        content: request_.content,
        ...(request_.retentionPolicyRef === undefined ? {} : { retentionPolicyRef: request_.retentionPolicyRef }),
        ...(!memoryEncrypted ? {} : { contentPosture: 'domain_encrypted' as const }),
        // ADR 0116 W2: the item carries the same server-assigned class as the
        // reference event it produces. The store is what retrieval reads, so
        // labeling only the event would leave the retrieved copy unlabeled.
        origin,
      });
      if (typeof dueAt === 'string') {
        store.setPicoTimeBoundEntryDue({ memoryItemId, dueAt });
      }
      // ADR 0129 SR3. A place is a core column, set the same way a due
      // instant is: the item exists first, and the capability is attached to
      // it rather than being a second kind of item.
      if (request_.place !== undefined) {
        store.setPicoMemoryItemPlace({ memoryItemId, place: request_.place });
      }

      const recordedPayload: MemoryRecordedPayload = {
        memoryItemId,
        privacyDomain: request_.privacyDomain,
        contentType: request_.contentType,
        ...(request_.summary === undefined ? {} : { summary: request_.summary }),
        ...(typeof dueAt === 'string' ? { dueAt } : {}),
      } as MemoryRecordedPayload;

      const recordedEvent = {
        ...factory.create({
          deviceId: request_.deviceId,
          sessionId: request_.sessionId,
          // The event names what was recorded. A commitment with an instant is
          // a different thing from a note, and a reader should not have to
          // inspect the payload to find that out.
          type: typeof dueAt === 'string'
            ? 'memory.time_bound_entry_recorded'
            : 'memory.recorded',
          stream: request_.stream,
          payload: recordedPayload,
          remoteLamport: request_.lamport,
          payloadPosture: 'reference_only',
        }),
        origin,
      };

      const recordedAppend = store.append(recordedEvent);
      if (recordedAppend === 'inserted') {
        broadcast(recordedEvent);
      }

      const recordedResponse: PicoEventCreateResponse = { event: recordedEvent, appendResult: recordedAppend };
      return sendNoStore(reply.code(201), recordedResponse);
    }

    const validation = validateIncomingEvent(body);

    if (!validation.ok) {
      return sendNoStore(reply.code(400), { error: validation.error });
    }

    const event = {
      ...factory.create({
        deviceId: validation.body.deviceId,
        sessionId: validation.body.sessionId,
        type: validation.body.type,
        stream: validation.body.stream,
        payload: validation.body.payload,
        remoteLamport: validation.body.lamport,
        payloadPosture: validation.body.payloadPosture,
      }),
      origin,
    };

    const appendResult = store.append(event);

    if (appendResult === 'duplicate_conflict') {
      return sendNoStore(reply.code(409), { error: 'Event id already exists with different payload.' });
    }

    if (appendResult === 'inserted') {
      broadcast(event);

      if (event.type === 'memory.tombstone') {
        // Best-effort projection: the event log is the source of truth, so a
        // tombstone for a missing or not-yet-deleted item still records.
        const tombstone = event.payload as MemoryTombstonePayload;
        store.memory().tombstone(tombstone.memoryItemId, tombstone.privacyDomain);
      }
    }

    const response: PicoEventCreateResponse = { event, appendResult };
    return sendNoStore(reply.code(201), response);
  });
}

function parseEventCursor(rawCursor: string | undefined): { ok: true; cursor: EventCursor | null } | { ok: false; error: string } {
  if (rawCursor === undefined) {
    return { ok: true, cursor: null };
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    return { ok: false, error: 'after cursor is invalid.' };
  }

  if (!isEventCursor(parsed)) {
    return { ok: false, error: 'after cursor is invalid.' };
  }

  return { ok: true, cursor: parsed };
}

function encodeEventCursor(cursor: EventCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function isEventCursor(value: unknown): value is EventCursor {
  return isRecord(value)
    && typeof value.eventId === 'string'
    && value.eventId.trim() !== ''
    && typeof value.wallTime === 'string'
    && value.wallTime.trim() !== ''
    && typeof value.lamport === 'number'
    && Number.isSafeInteger(value.lamport)
    && value.lamport >= 0;
}

// Read-time reference resolution (ADR 0069): enrich reference_only
// memory.recorded events with the current resolutionState of their reference
// target. This is a read projection; the stored event is unchanged.
function resolveReferenceEvents(events: PicoEvent[], memory: MemoryStore): PicoEvent[] {
  return events.map((event) => {
    // ADR 0118 O1. A time-bound entry is a memory item like any other, so it
    // gets the same read-time resolution; leaving it out would make a reminder
    // the one reference whose target could vanish unnoticed.
    if (event.type !== 'memory.recorded'
      && event.type !== 'memory.time_bound_entry_recorded') {
      return event;
    }

    const payload = event.payload as MemoryRecordedPayload;
    const resolutionState = memory.resolutionState(payload.memoryItemId, payload.privacyDomain);
    if (event.type !== 'memory.time_bound_entry_recorded') {
      return { ...event, payload: { ...payload, resolutionState } };
    }
    // ADR 0118 O1. Whether an entry has been raised changes after the event
    // was written, so the event cannot carry it - a surface reading only
    // events would show every reminder as forever pending. Projected here for
    // the same reason `resolutionState` is, and the stored event is unchanged.
    const raisedAt = memory.raisedAt(payload.memoryItemId);
    return {
      ...event,
      payload: {
        ...payload,
        resolutionState,
        ...(raisedAt === undefined ? {} : { raisedAt }),
      },
    };
  });
}
