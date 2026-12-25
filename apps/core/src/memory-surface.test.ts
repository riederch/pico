import Fastify from 'fastify';
import sodium from 'libsodium-wrappers-sumo';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventStore } from './event-store.js';
import { KeyStore } from './key-store.js';
import { registerMemoryAdministrationRoutes } from './memory-administration-surface.js';
import { MemoryContentCrypto } from './memory-content-crypto.js';
import { registerMemoryContentRoutes } from './memory-content-surface.js';
import { parseLimit } from './request-fields.js';

/**
 * Verwaltung und Lesen des Speichers, jede Flaeche fuer sich (Befund B293).
 * Wer hereindarf, entscheidet `app.ts` und prueft `app.test.ts`; hier steht,
 * was geschieht, wenn jemand herein durfte. Der Store ist echt.
 */
beforeAll(async () => {
  await sodium.ready;
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function openSurface(memoryEncrypted = true) {
  const directory = mkdtempSync(join(tmpdir(), 'pico-memory-surface-'));
  const store = new EventStore(join(directory, 'pico.sqlite'), memoryEncrypted
    ? { memoryCrypto: new MemoryContentCrypto(sodium, new KeyStore(join(directory, 'keys'))) }
    : {});
  const app = Fastify();
  // What happened after what, across the store and the two callbacks.
  const order: string[] = [];
  const audits: unknown[] = [];
  registerMemoryAdministrationRoutes(app, {
    store,
    memoryEncrypted,
    appendServerEvent: (type, payload) => {
      order.push(type);
      audits.push(payload);
    },
    reconcileShareEnvelopes: () => {
      order.push('reconcile');
    },
  });
  registerMemoryContentRoutes(app, { store });
  cleanups.push(async () => {
    await app.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const record = (memoryItemId: string, privacyDomain = 'journal') => store.memory().create({
    memoryItemId,
    privacyDomain,
    owner: 'pico:identity:somebody',
    controller: 'pico:identity:somebody',
    contentType: 'text/plain',
    content: `content of ${memoryItemId}`,
    ...(memoryEncrypted ? { contentPosture: 'domain_encrypted' as const } : {}),
  });
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: object) => {
    const response = await app.inject({
      method, url: `/api/memory/${path}`, ...(payload === undefined ? {} : { payload }),
    });
    return {
      statusCode: response.statusCode,
      cache: response.headers['cache-control'],
      body: response.body === '' ? undefined : response.json(),
    };
  };
  return { store, order, audits, record, call };
}

const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('the encryption decision', () => {
  it('tells what runs now from what was decided for the next start', async () => {
    const { call } = openSurface(false);
    expect((await call('GET', 'encryption')).body).toEqual({ enabled: false, decided: false });
    expect((await call('POST', 'encryption', { enabled: true })).body)
      .toEqual({ enabled: true, decided: true, appliesAtNextStart: true });
    expect((await call('GET', 'encryption')).body)
      .toEqual({ enabled: false, decided: true, decidedAt: expect.any(String) });
    expect((await call('POST', 'encryption', { enabled: false })).body.appliesAtNextStart).toBe(false);
  });

  it.each([{}, { enabled: 'true' }, { enabled: 1 }, { enabled: null }])(
    'decides nothing on %j', async (payload) => {
      const { call, store } = openSurface();
      expect(await call('POST', 'encryption', payload)).toMatchObject({
        statusCode: 400, body: { error: 'invalid_memory_encryption_decision' },
      });
      expect(store.picoMemoryEncryptionDecision()).toBeUndefined();
    },
  );
});

describe('retention policies', () => {
  const policy = { retentionPolicyId: 'short', displayName: 'Short', mode: 'delete_after_max_age', maxAgeDays: 30 };

  it.each([
    [{ ...policy, keepForever: true }, 'retention policy has unexpected field: keepForever.'],
    [{ ...policy, retentionPolicyId: undefined }, 'retentionPolicyId is required.'],
    [{ ...policy, retentionPolicyId: 'x'.repeat(257) }, 'retentionPolicyId is required.'],
    [{ ...policy, displayName: ' ' }, 'displayName is required.'],
    [{ ...policy, mode: undefined }, 'mode must be one of: keep_until_deleted, delete_after_max_age.'],
    [{ ...policy, maxAgeDays: 1.5 }, 'maxAgeDays must be a positive whole number of days when provided.'],
    [{ ...policy, maxAgeDays: '30' }, 'maxAgeDays must be a positive whole number of days when provided.'],
    [{ ...policy, maxAgeDays: null }, 'maxAgeDays must be a positive whole number of days when provided.'],
  ])('refuses to create %j', async (payload, error) => {
    const { call, store } = openSurface();
    expect(await call('POST', 'retention-policies', payload)).toMatchObject({ statusCode: 400, body: { error } });
    expect(store.retentionPolicies().list()).toEqual([]);
  });

  it('does not let a second policy take a name that is in use', async () => {
    const { call } = openSurface();
    expect((await call('POST', 'retention-policies', policy)).statusCode).toBe(201);
    expect((await call('POST', 'retention-policies', { ...policy, maxAgeDays: 1 })).statusCode).toBe(400);
    expect((await call('GET', 'retention-policies/short')).body.maxAgeDays).toBe(30);
  });

  it('refuses an edit it cannot read, and leaves the policy as it was', async () => {
    const { call } = openSurface();
    await call('POST', 'retention-policies', policy);
    const modes = 'mode must be one of: keep_until_deleted, delete_after_max_age.';
    const age = 'maxAgeDays must be a positive whole number of days when provided.';
    for (const [edit, error] of [
      [{ retentionPolicyId: 'other' }, 'retentionPolicyId cannot be changed.'],
      [{ retentionPolicyId: '' }, 'retentionPolicyId must be a non-empty string when provided.'],
      [{ displayName: '' }, 'displayName must be a non-empty string when provided.'],
      [{ mode: 'never' }, modes],
      [{ maxAgeDays: 0 }, age],
      [{ maxAgeDays: null }, age],
      [{ surprise: 1 }, 'retention policy has unexpected field: surprise.'],
      // Readable, and refused by the store: keeping has no age.
      [{ mode: 'keep_until_deleted', maxAgeDays: 5 }, 'Retention policy keep_until_deleted must not set maxAgeDays.'],
    ] as const) {
      expect(await call('PUT', 'retention-policies/short', edit)).toMatchObject({ statusCode: 400, body: { error } });
    }
    expect((await call('GET', 'retention-policies/short')).body).toMatchObject(policy);
  });

  it('drops the age with the mode that needed it', async () => {
    const { call } = openSurface();
    await call('POST', 'retention-policies', policy);
    const edited = await call('PUT', 'retention-policies/short', { mode: 'keep_until_deleted', displayName: 'Kept' });
    expect(edited.body).toMatchObject({ mode: 'keep_until_deleted', displayName: 'Kept' });
    expect(edited.body).not.toHaveProperty('maxAgeDays');
  });

  it('does not invent a policy that is not there', async () => {
    const { call, store } = openSurface();
    const missing = { statusCode: 404, body: { error: 'Retention policy not found.' } };
    expect(await call('GET', 'retention-policies/none')).toMatchObject(missing);
    expect(await call('PUT', 'retention-policies/none', { displayName: 'New' })).toMatchObject(missing);
    expect(await call('DELETE', 'retention-policies/none')).toMatchObject(missing);
    expect(store.retentionPolicies().list()).toEqual([]);
  });

  it('revokes the policy and keeps the memory', async () => {
    const { call, record } = openSurface();
    await call('POST', 'retention-policies', policy);
    record('mem_1');
    expect((await call('DELETE', 'retention-policies/short')).statusCode).toBe(204);
    expect((await call('GET', 'domains/journal/items/mem_1')).body.content).toBe('content of mem_1');
  });
});

describe('shredding a domain', () => {
  it('reaches everything the core holds for this domain, in order, and nothing of another', async () => {
    const { call, record, store, order, audits } = openSurface();
    record('mem_1');
    record('mem_2', 'work');
    const observations = vi.spyOn(store, 'deletePicoObservationsInDomain')
      .mockImplementation(() => order.push('observations'));
    const parking = vi.spyOn(store, 'forgetPicoParkingDecisions').mockImplementation(() => order.push('parking'));
    const recalls = vi.fn(() => order.push('recalls'));
    vi.spyOn(store, 'picoModelJobQueue').mockReturnValue({ forgetDomainRecalls: recalls } as never);

    expect(await call('POST', 'domains/journal/shred', { confirm: 'journal', reason: 'moved out' })).toEqual({
      statusCode: 200, cache: 'no-store', body: { privacyDomain: 'journal', removedKeyVersions: 1 },
    });
    expect(order).toEqual(['observations', 'recalls', 'parking', 'memory.domain_shredded', 'reconcile']);
    expect(observations).toHaveBeenCalledWith('journal');
    expect(parking).toHaveBeenCalledWith('journal');
    expect(recalls).toHaveBeenCalledWith({ privacyDomain: 'journal', at: expect.any(String) });
    expect(audits).toEqual([{
      privacyDomain: 'journal', removedKeyVersions: 1, reason: 'moved out',
      destroyedKeyDigests: [expect.stringMatching(/^[0-9a-f]{64}$/u)],
    }]);

    const gone = (await call('GET', 'domains/journal/items/mem_1')).body;
    expect(gone).toMatchObject({ contentUnavailable: 'key_shredded' });
    expect(gone).not.toHaveProperty('content');
    expect((await call('GET', 'domains/work/items/mem_2')).body.content).toBe('content of mem_2');
  });

  it.each([
    {}, { confirm: 'work' }, { confirm: 'Journal' }, { confirm: ['journal'] }, { confirm: true },
    { confirm: 'journal', reason: '' }, { confirm: 'journal', reason: 7 },
    { confirm: 'journal', reason: 'x'.repeat(1_001) },
  ])('destroys nothing on %j', async (payload) => {
    const { call, record, order } = openSurface();
    record('mem_1');
    expect((await call('POST', 'domains/journal/shred', payload)).statusCode).toBe(400);
    expect(order).toEqual([]);
    expect((await call('GET', 'domains/journal/items/mem_1')).body.content).toBe('content of mem_1');
  });

  it('claims nothing where there are no keys to destroy', async () => {
    const { call, record, order } = openSurface(false);
    record('mem_1');
    expect((await call('POST', 'domains/journal/shred', { confirm: 'journal' })).statusCode).toBe(409);
    expect(order).toEqual([]);
    expect((await call('GET', 'domains/journal/items/mem_1')).body.content).toBe('content of mem_1');
  });
});

describe('reading a domain', () => {
  it('answers alike for what was deleted, what is elsewhere and what never was', async () => {
    const { call, record, store } = openSurface();
    record('mem_1');
    record('mem_gone');
    record('mem_tombstoned');
    record('mem_work', 'work');
    store.memory().deleteInDomain('mem_gone', 'journal');
    store.memory().enforceTombstone('mem_tombstoned', 'journal');
    const answers = [];
    for (const memoryItemId of ['mem_gone', 'mem_tombstoned', 'mem_work', 'mem_never']) {
      answers.push(await call('GET', `domains/journal/items/${memoryItemId}`));
    }
    expect(answers).toEqual(Array(4).fill({ statusCode: 404, cache: 'no-store', body: { error: 'Not found.' } }));
    expect((await call('GET', 'domains/journal/items')).body.items
      .map((item: { memoryItemId: string }) => item.memoryItemId)).toEqual(['mem_1']);
  });

  it('leaves out who is said to own it and where its key is', async () => {
    const { call, record } = openSurface();
    record('mem_1');
    const { body } = await call('GET', 'domains/journal/items');
    expect(Object.keys(body.items[0]).sort()).toEqual([
      'content', 'contentPosture', 'contentType', 'createdAt', 'deletionState',
      'memoryItemId', 'privacyDomain', 'updatedAt',
    ]);
  });

  it('says where a memory came from and how far it may be trusted', async () => {
    const { call, store } = openSurface();
    const provenance = { origin: 'external_content', derivedFrom: { supplierIdentifier: 'a-library' } };
    const item = {
      memoryItemId: 'mem_1', privacyDomain: 'journal', contentType: 'text/plain',
      deletionState: 'active', retentionPolicyRef: 'short', ...provenance,
    };
    vi.spyOn(store, 'memory').mockReturnValue({ getInDomain: () => item } as never);
    expect((await call('GET', 'domains/journal/items/mem_1')).body)
      .toMatchObject({ ...provenance, retentionPolicyRef: 'short' });
  });

  it.each([
    'not-a-cursor', cursorOf(null), cursorOf([]), cursorOf({ createdAt: 'x' }),
    cursorOf({ memoryItemId: 'mem_1' }), cursorOf({ createdAt: 1, memoryItemId: 'mem_1' }),
  ])('refuses the cursor %s instead of starting over', async (cursor) => {
    const { call } = openSurface();
    expect(await call('GET', `domains/journal/items?after=${cursor}`)).toMatchObject({
      statusCode: 400, body: { error: 'after cursor is invalid.' },
    });
  });

  it('refuses a limit it cannot read, and pages by the one it can', async () => {
    const { call, record } = openSurface();
    record('mem_1');
    record('mem_2');
    expect(await call('GET', 'domains/journal/items?limit=0')).toMatchObject({ statusCode: 400, cache: 'no-store' });
    const first = (await call('GET', 'domains/journal/items?limit=1')).body;
    expect(first).toMatchObject({ hasMore: true, items: [{ memoryItemId: 'mem_1' }] });
    expect((await call('GET', `domains/journal/items?limit=1&after=${first.nextCursor}`)).body)
      .toMatchObject({ hasMore: false, items: [{ memoryItemId: 'mem_2' }] });
    expect((await call('GET', 'domains/empty/items')).body).toEqual({ items: [], nextCursor: null, hasMore: false });
  });

  it('bounds every page', () => {
    expect(parseLimit(undefined)).toEqual({ ok: true, limit: 100 });
    expect(parseLimit('500')).toEqual({ ok: true, limit: 500 });
    expect(parseLimit('501')).toEqual({ ok: true, limit: 500 });
    for (const raw of ['', '0', '-1', '1.5', '1e3', ' 5', '05']) {
      expect(parseLimit(raw).ok, raw).toBe(false);
    }
  });
});

it('lets nothing of it be cached', async () => {
  const { call, record } = openSurface();
  record('mem_1');
  const answers = [
    await call('GET', 'encryption'),
    await call('POST', 'encryption', { enabled: true }),
    await call('POST', 'retention-policies', { retentionPolicyId: 'k', displayName: 'K', mode: 'keep_until_deleted' }),
    await call('GET', 'retention-policies'),
    await call('GET', 'retention-policies/k'),
    await call('PUT', 'retention-policies/k', { displayName: 'L' }),
    await call('GET', 'domains/journal/items'),
    await call('GET', 'domains/journal/items/mem_1'),
  ];
  expect(answers.map((answer) => answer.cache)).toEqual(Array(answers.length).fill('no-store'));
});
