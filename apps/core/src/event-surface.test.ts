import type { PicoEvent } from '@pico/protocol';
import { LamportClock } from '@pico/sync';
import Fastify from 'fastify';
import sodium from 'libsodium-wrappers-sumo';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EventFactory } from './event-factory.js';
import { EventStore } from './event-store.js';
import { registerEventRoutes } from './event-surface.js';
import { KeyStore } from './key-store.js';
import { MemoryContentCrypto } from './memory-content-crypto.js';

/**
 * Das Ereignisprotokoll als Flaeche fuer sich (Befund B297). Wer hereindarf,
 * entscheidet `app.ts` und prueft `app.test.ts`; der Store ist echt.
 */
beforeAll(async () => {
  await sodium.ready;
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function openSurface({ memoryEncrypted = false, writer = 'operator' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pico-event-surface-'));
  const store = new EventStore(join(directory, 'pico.sqlite'), memoryEncrypted
    ? { memoryCrypto: new MemoryContentCrypto(sodium, new KeyStore(join(directory, 'keys'))) }
    : {});
  const app = Fastify();
  const live: PicoEvent[] = [];
  const asked: unknown[] = [];
  registerEventRoutes(app, {
    store,
    factory: new EventFactory(new LamportClock(0)),
    memoryEncrypted,
    auditCoverage: () => ({ chained: 7, signed: false, writers: [] }) as never,
    resolveAuthority: (header) => {
      asked.push(header);
      return { kind: writer };
    },
    broadcast: (event) => live.push(event),
  });
  cleanups.push(async () => {
    await app.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const call = async (method: 'GET' | 'POST', path = '', payload?: object) => {
    const response = await app.inject({
      method,
      url: `/api/events${path}`,
      ...(payload === undefined ? {} : { payload, headers: { authorization: 'Bearer somebody' } }),
    });
    expect(response.headers['cache-control']).toBe('no-store');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.statusCode, body: response.json() as any };
  };
  const say = (text: string) => call('POST', '', {
    deviceId: 'device-1', type: 'message.created', payload: { role: 'user', text },
  });
  const remember = (fields: object = {}) => call('POST', '', {
    deviceId: 'device-1',
    type: 'memory.recorded',
    payload: { privacyDomain: 'journal', contentType: 'text/plain', content: 'Das Geheimnis', ...fields },
  });
  return { store, live, asked, call, say, remember };
}

describe('writing an event', () => {
  it('stores it, answers with it and tells whoever is listening', async () => {
    const { say, call, live } = openSurface();
    const written = await say('eins');
    expect(written).toMatchObject({ status: 201, body: { appendResult: 'inserted', event: { payload: { text: 'eins' } } } });
    expect(live).toEqual([written.body.event]);
    expect((await call('GET')).body.events).toEqual([written.body.event]);
  });

  it('assigns the origin from who is writing and refuses one that is claimed', async () => {
    const member = openSurface({ writer: 'pico-identity' });
    expect((await member.say('x')).body.event.origin).toBe('home_member');
    const remembered = await member.remember();
    expect(remembered.body.event.origin).toBe('home_member');
    expect(member.store.memory().getInDomain(remembered.body.event.payload.memoryItemId, 'journal')?.origin)
      .toBe('home_member');
    expect(member.asked).toEqual(['Bearer somebody', 'Bearer somebody']);

    for (const writer of ['operator', 'static-token', 'none']) {
      expect((await openSurface({ writer }).say('x')).body.event.origin, writer).toBe('unattributed');
    }

    expect(await member.call('POST', '', {
      deviceId: 'device-1', type: 'message.created', payload: { role: 'user', text: 'x' }, origin: 'person_present',
    })).toEqual({ status: 400, body: { error: 'origin is assigned by the server and cannot be written.' } });
    expect(member.live).toHaveLength(2);
  });

  it('refuses what the intake refuses and keeps nothing of it', async () => {
    const { call, remember, live } = openSurface();
    expect((await call('POST', '', { deviceId: 'device-1' })).status).toBe(400);
    expect((await remember({ content: '' })).status).toBe(400);
    expect((await call('GET')).body.events).toEqual([]);
    expect(live).toEqual([]);
  });

  it('answers a contradicting repetition with 409 and does not announce it', async () => {
    const { say, live, store } = openSurface();
    store.append = () => 'duplicate_conflict';
    expect(await say('x')).toEqual({
      status: 409, body: { error: 'Event id already exists with different payload.' },
    });
    store.append = () => 'duplicate_same' as never;
    expect((await say('x')).status).toBe(201);
    expect(live).toEqual([]);
  });

  it('carries a tombstone through to the item it names', async () => {
    const { store, remember, call } = openSurface();
    const { memoryItemId } = (await remember()).body.event.payload;
    const bury = () => call('POST', '', {
      deviceId: 'device-1', type: 'memory.tombstone', payload: { memoryItemId, privacyDomain: 'journal', reason: 'weg' },
    });
    // The log takes it either way; only a deleted item is marked by it.
    expect((await bury()).status).toBe(201);
    expect(store.memory().getInDomain(memoryItemId, 'journal')?.deletionState).toBe('active');
    store.memory().deleteInDomain(memoryItemId, 'journal');
    expect((await bury()).status).toBe(201);
    expect(store.memory().getInDomain(memoryItemId, 'journal')?.deletionState).toBe('tombstoned');
  });
});

describe('recording a memory', () => {
  it('keeps the content in the store and only a reference in the log', async () => {
    const { store, remember, call, live } = openSurface();
    const recorded = await remember({ summary: 'kurz' });
    const { event } = recorded.body;
    expect(recorded.status).toBe(201);
    expect(event).toMatchObject({ type: 'memory.recorded', payloadPosture: 'reference_only' });
    expect(event.payload).toEqual({
      memoryItemId: expect.stringMatching(/^mem_/u), privacyDomain: 'journal', contentType: 'text/plain', summary: 'kurz',
    });
    expect(JSON.stringify([(await call('GET')).body, live])).not.toContain('Geheimnis');
    expect(live).toEqual([event]);
    expect(store.memory().getInDomain(event.payload.memoryItemId, 'journal'))
      .toMatchObject({ content: 'Das Geheimnis', owner: 'device-1', controller: 'device-1' });

    const owned = await remember({ owner: 'anna' });
    expect(store.memory().getInDomain(owned.body.event.payload.memoryItemId, 'journal'))
      .toMatchObject({ owner: 'anna', controller: 'anna' });
  });

  it('turns a due instant into a time-bound entry', async () => {
    const { store, remember } = openSurface();
    const dueAt = '2026-12-25T12:00:00.000Z';
    const { event } = (await remember({ dueAt })).body;
    expect(event).toMatchObject({ type: 'memory.time_bound_entry_recorded', payload: { dueAt } });
    expect(store.picoTimeBoundEntries())
      .toMatchObject([{ memoryItemId: event.payload.memoryItemId, dueAt }]);
  });

  it('keeps the place it was given, and none where none was (B298)', async () => {
    const { store, remember } = openSurface();
    const place = { latitudeDeg: 48.2, longitudeDeg: 16.37, accuracyM: 12 };
    const parked = (await remember({ place })).body.event;
    expect(store.picoMemoryItemPlace(parked.payload.memoryItemId)).toEqual(place);
    // Where somebody was is content: the log refers to it and does not say it.
    expect(JSON.stringify(parked)).not.toContain('48.2');
    const note = (await remember()).body.event;
    expect(store.picoMemoryItemPlace(note.payload.memoryItemId)).toBeUndefined();
  });

  it('names a policy it does not know instead of keeping the item forever', async () => {
    const { store, remember } = openSurface();
    expect(await remember({ retentionPolicyRef: 'kurz' })).toEqual({
      status: 400, body: { error: 'retentionPolicyRef does not match a known retention policy.' },
    });
    store.retentionPolicies().create({ retentionPolicyId: 'kurz', displayName: 'Kurz', mode: 'keep_until_deleted' });
    const recorded = await remember({ retentionPolicyRef: 'kurz' });
    expect(store.memory().getInDomain(recorded.body.event.payload.memoryItemId, 'journal')?.retentionPolicyRef).toBe('kurz');
  });

  it('holds the domain to a key file name only where there are keys', async () => {
    expect((await openSurface().remember({ privacyDomain: 'mein tagebuch' })).status).toBe(201);
    const encrypted = openSurface({ memoryEncrypted: true });
    expect(await encrypted.remember({ privacyDomain: 'mein tagebuch' })).toEqual({
      status: 400,
      body: { error: 'privacyDomain must match [a-zA-Z0-9_-]{1,128} when memory encryption is enabled.' },
    });
    const { memoryItemId } = (await encrypted.remember()).body.event.payload;
    expect(encrypted.store.memory().getInDomain(memoryItemId, 'journal'))
      .toMatchObject({ contentPosture: 'domain_encrypted', content: 'Das Geheimnis' });
  });
});

describe('reading events', () => {
  it('pages forward by cursor and says what its audit covers', async () => {
    const { say, call } = openSurface();
    for (const text of ['eins', 'zwei', 'drei']) {
      await say(text);
    }
    const texts = (body: { events: { payload: { text: string } }[] }) => body.events.map(({ payload }) => payload.text);
    const first = await call('GET', '?limit=2');
    expect(texts(first.body)).toEqual(['eins', 'zwei']);
    expect(first.body).toMatchObject({ hasMore: true, auditCoverage: { chained: 7, signed: false } });
    const second = await call('GET', `?limit=2&after=${first.body.nextCursor as string}`);
    expect(texts(second.body)).toEqual(['drei']);
    expect(second.body.hasMore).toBe(false);

    const tail = await call('GET', '/tail?limit=2');
    expect(texts(tail.body)).toEqual(['zwei', 'drei']);
    expect(tail.body).toMatchObject({ nextCursor: null, hasMore: true });
    expect(tail.body).not.toHaveProperty('auditCoverage');
  });

  it('refuses a limit or a cursor it cannot read', async () => {
    const { call } = openSurface();
    for (const path of ['', '/tail']) {
      expect(await call('GET', `${path}?limit=0`))
        .toEqual({ status: 400, body: { error: 'limit must be a positive integer.' } });
    }
    const cursor = { eventId: 'e', wallTime: '2026-12-25T12:00:00.000Z', lamport: 1 };
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    expect((await call('GET', `?after=${encode(cursor)}`)).status).toBe(200);
    for (const after of [
      'kein-json', encode(null), encode({ ...cursor, eventId: ' ' }), encode({ ...cursor, wallTime: '' }),
      encode({ ...cursor, lamport: -1 }), encode({ ...cursor, lamport: 1.5 }), encode({ ...cursor, lamport: '1' }),
    ]) {
      expect(await call('GET', `?after=${after}`), after)
        .toEqual({ status: 400, body: { error: 'after cursor is invalid.' } });
    }
  });

  it('says of every reference whether its target still answers', async () => {
    const { store, remember, say, call } = openSurface();
    await say('ohne Verweis');
    const note = (await remember()).body.event.payload.memoryItemId as string;
    const due = (await remember({ dueAt: '2026-12-25T12:00:00.000Z' })).body.event.payload.memoryItemId as string;
    const payloads = async (path = '') =>
      ((await call('GET', path)).body.events as { payload: Record<string, unknown> }[]).map(({ payload }) => payload);

    const before = await payloads();
    expect(before[0]).not.toHaveProperty('resolutionState');
    expect(before[1]).toMatchObject({ memoryItemId: note, resolutionState: 'resolvable' });
    expect(before[2]).toMatchObject({ memoryItemId: due, resolutionState: 'resolvable' });
    expect(before[2]).not.toHaveProperty('raisedAt');

    store.memory().deleteInDomain(note, 'journal');
    const raisedAt = '2026-12-25T12:00:01.000Z';
    store.markPicoTimeBoundEntryRaised({ memoryItemId: due, raisedAt });
    expect(await payloads('/tail')).toMatchObject([{}, { resolutionState: 'deleted' }, { raisedAt }]);
  });
});
