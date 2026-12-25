import { serverSynthesizedFoundationEventTypes } from '@pico/protocol';
import { describe, expect, it } from 'vitest';
import {
  MAX_PAYLOAD_BYTES,
  validateIncomingEvent,
  validateMemoryRecordedRequest,
} from './event-intake.js';

/** Was als Ereignis eingereicht werden darf, ohne Home und ohne Store (Befund B297). */
const message = {
  deviceId: 'device-1', type: 'message.created', payload: { role: 'user', text: 'Hallo' },
};
const memoryPayload = { privacyDomain: 'journal', contentType: 'text/plain', content: 'Ein Eintrag' };
const memory = { deviceId: 'device-1', type: 'memory.recorded', payload: memoryPayload };
const refusalOf = (result: { ok: true } | { ok: false; error: string }) => (result.ok ? 'accepted' : result.error);

const LAMPORT = 'lamport is outside the accepted range.';
const SESSION = 'sessionId must be a non-empty string when provided.';
const STREAM = 'stream must be a non-empty string when provided.';

describe.each([
  ['an event', message, (body: object) => refusalOf(validateIncomingEvent(body))],
  ['a memory', memory, (body: object) => refusalOf(validateMemoryRecordedRequest(body as Record<string, unknown>))],
] as const)('the envelope of %s', (_name, valid, read) => {
  it.each([
    [{ sessionId: ' ' }, SESSION],
    [{ sessionId: 's'.repeat(129) }, SESSION],
    [{ stream: 7 }, STREAM],
    [{ stream: 's'.repeat(257) }, STREAM],
    [{ lamport: -1 }, LAMPORT],
    [{ lamport: 1.5 }, LAMPORT],
    [{ lamport: '1' }, LAMPORT],
    [{ lamport: 1_000_000_001 }, LAMPORT],
  ])('refuses %j', (fields, error) => {
    expect(read({ ...valid, ...fields })).toBe(error);
  });

  it('takes the largest of each', () => {
    expect(read({
      ...valid, deviceId: 'd'.repeat(128), sessionId: 's'.repeat(128), stream: 's'.repeat(256), lamport: 1_000_000_000,
    })).toBe('accepted');
    expect(read({ ...valid, deviceId: 'd'.repeat(129) })).toMatch(/^deviceId/u);
  });
});

describe('an incoming event', () => {
  it('hands on what it was given and nothing else', () => {
    expect(validateIncomingEvent({
      ...message, sessionId: 's', stream: 'chat', lamport: 3, payloadPosture: 'inline_test', extra: true,
    } as object)).toEqual({
      ok: true,
      body: { ...message, sessionId: 's', stream: 'chat', lamport: 3, payloadPosture: 'inline_test' },
    });
  });

  it('refuses what is no event', () => {
    expect(refusalOf(validateIncomingEvent(undefined))).toBe('Request body must be an object.');
    expect(refusalOf(validateIncomingEvent([] as never))).toBe('Request body must be an object.');
    for (const fields of [{ type: 'no.such.type' }, { type: 7 }, { payload: undefined }, { deviceId: '' }]) {
      expect(refusalOf(validateIncomingEvent({ ...message, ...fields })))
        .toBe('deviceId, type and payload are required.');
    }
  });

  it('keeps every type the server synthesizes for the server', () => {
    for (const type of serverSynthesizedFoundationEventTypes) {
      expect(refusalOf(validateIncomingEvent({ ...message, type })), type).toMatch(/reserved/u);
    }
  });

  it('measures a payload in bytes and says so before reading it', () => {
    // A two-byte letter: half as many characters as the bound has bytes.
    const text = 'ä'.repeat(MAX_PAYLOAD_BYTES / 2);
    expect(refusalOf(validateIncomingEvent({ ...message, payload: { role: 'user', text } })))
      .toBe('payload is too large.');
    expect(refusalOf(validateIncomingEvent({ ...message, payload: { role: 'user', text: 'a'.repeat(8_000) } })))
      .toBe('accepted');
    expect(refusalOf(validateIncomingEvent({ ...message, payload: { role: 'user', text: 'a'.repeat(8_001) } })))
      .not.toBe('accepted');
  });

  it('lets nobody speak as the system or a tool, or claim a posture that is not writable', () => {
    for (const role of ['system', 'tool']) {
      expect(refusalOf(validateIncomingEvent({ ...message, payload: { role, text: 'x' } })))
        .toBe('This message.created role is reserved for a later system or tool write path.');
    }
    expect(refusalOf(validateIncomingEvent({ ...message, payloadPosture: 'imagined' })))
      .toBe('payloadPosture must be a known posture.');
    expect(refusalOf(validateIncomingEvent({ ...message, payloadPosture: 'reference_only' })))
      .toMatch(/^This payloadPosture is reserved/u);
  });
});

describe('a memory to record', () => {
  const withPayload = (fields: object) =>
    validateMemoryRecordedRequest({ ...memory, payload: { ...memoryPayload, ...fields } });

  it('hands on every field it accepts', () => {
    const optional = {
      summary: 'kurz', owner: 'o', controller: 'c', retentionPolicyRef: 'r', dueAt: '2026-12-25T12:00:00.000Z',
      place: { latitudeDeg: 48.2, longitudeDeg: 16.37, accuracyM: 12 },
    };
    expect(validateMemoryRecordedRequest({
      ...memory, sessionId: 's', stream: 'chat', lamport: 3, payload: { ...memoryPayload, ...optional },
    })).toEqual({
      ok: true,
      request: { deviceId: 'device-1', sessionId: 's', stream: 'chat', lamport: 3, ...memoryPayload, ...optional },
    });
  });

  it.each([
    [{ surprise: 1 }, 'memory.recorded payload has unexpected field: surprise.'],
    [{ privacyDomain: '' }, 'memory.recorded payload requires privacyDomain, contentType and content.'],
    [{ contentType: 7 }, 'memory.recorded payload requires privacyDomain, contentType and content.'],
    [{ content: '  ' }, 'memory.recorded payload requires privacyDomain, contentType and content.'],
    [{ content: 'ä'.repeat(MAX_PAYLOAD_BYTES / 2 + 1) }, 'memory.recorded content is too large.'],
    [{ summary: '' }, 'memory.recorded summary must be a non-empty string when provided.'],
    [{ owner: '' }, 'memory.recorded owner must be a non-empty string when provided.'],
    [{ controller: '' }, 'memory.recorded controller must be a non-empty string when provided.'],
    [{ retentionPolicyRef: '' }, 'memory.recorded retentionPolicyRef must be a non-empty string when provided.'],
    [{ dueAt: '2026-12-25' }, 'dueAt must be a canonical ISO-8601 instant when provided.'],
    [{ dueAt: '+275760-01-01T00:00:00.000Z' }, 'dueAt must be a canonical ISO-8601 instant when provided.'],
  ])('refuses %o', (fields, error) => {
    expect(refusalOf(withPayload(fields))).toBe(error);
  });

  it('wants a payload, and all three parts of a place', () => {
    expect(refusalOf(validateMemoryRecordedRequest({ ...memory, payload: 'text' })))
      .toBe('memory.recorded payload must be an object.');
    expect(refusalOf(withPayload({ place: { latitudeDeg: 48.2, longitudeDeg: 16.37 } })))
      .toMatch(/^place is not a usable position \(/u);
  });
});
