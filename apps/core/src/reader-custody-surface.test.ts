import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReaderCustodyOperations, registerReaderCustodyRoutes } from './reader-custody-surface.js';
import type { ReaderCustodyStore } from './reader-custody.js';

const base = '/api/home/reader-custody';
const writes = [
  ['domains', 'recordDomain', 'domain'],
  ['reader-grants', 'recordReaderGrant', 'readerGrant'],
  ['reader-grant-lifecycle', 'recordReaderGrantLifecycle', 'readerGrant'],
  ['writer-grants', 'recordWriterGrant', 'writerGrant'],
  ['writer-grant-lifecycle', 'recordWriterGrantLifecycle', 'writerGrant'],
  ['kek-rotations', 'recordKekRotation', 'rotation'],
  ['items', 'recordItem', 'item'],
] as const;

function fakeCustody() {
  return {
    ...Object.fromEntries(writes.map(([, method]) => [method, vi.fn()])),
    discardDomain: vi.fn(),
    domains: vi.fn(() => ['domain']),
    readerGrants: vi.fn(() => ['reader grant']),
    writerGrants: vi.fn(() => ['writer grant']),
    kekRotations: vi.fn(() => ['rotation']),
    items: vi.fn(() => ['item']),
  } as Record<string, ReturnType<typeof vi.fn>>;
}

describe('the reader-custody doors', () => {
  let custody: ReturnType<typeof fakeCustody>;
  let appendServerEvent: ReturnType<typeof vi.fn>;
  let operations: ReturnType<typeof createReaderCustodyOperations>;
  let app: FastifyInstance;

  beforeEach(() => {
    custody = fakeCustody();
    appendServerEvent = vi.fn();
    const readerCustody = custody as unknown as ReaderCustodyStore;
    operations = createReaderCustodyOperations({ readerCustody, appendServerEvent });
    app = Fastify();
    registerReaderCustodyRoutes(app, { readerCustody, operations });
  });
  afterEach(async () => {
    await app.close();
  });

  it.each(writes)('POST %s hands the body to %s and tells new from known', async (path, method, field) => {
    const post = () => app.inject({ method: 'POST', url: `${base}/${path}`, payload: { signed: 'record' } });

    custody[method]!.mockReturnValueOnce({ ok: true, inserted: true, value: 'stored' });
    const first = await post();
    expect(custody[method]).toHaveBeenCalledWith({ signed: 'record' });
    expect([first.statusCode, first.json()]).toEqual([201, { [field]: 'stored' }]);
    expect(first.headers['cache-control']).toBe('no-store');

    custody[method]!.mockReturnValueOnce({ ok: true, inserted: false, value: 'stored' });
    expect((await post()).statusCode).toBe(200);
  });

  // 400: the record is wrong. 503: ask again later. 409: this Home cannot take it.
  it.each([
    ['invalid_record', 400], ['wrong_home', 400], ['freshness_unavailable', 503], ['unknown_domain', 409],
  ])('answers %s with %i at every write', async (reason, statusCode) => {
    for (const [path, method] of writes) {
      custody[method]!.mockReturnValue({ ok: false, reason });
      const response = await app.inject({ method: 'POST', url: `${base}/${path}`, payload: {} });
      expect([path, response.statusCode, response.json()]).toEqual([path, statusCode, { error: reason }]);
    }
  });

  it.each([
    ['domains', 'domains', 'domains'], ['reader-grants', 'readerGrants', 'readerGrants'],
    ['writer-grants', 'writerGrants', 'writerGrants'], ['kek-rotations', 'kekRotations', 'rotations'],
    ['items', 'items', 'items'],
  ])('GET %s reads %s and is never cached', async (path, method, field) => {
    const response = await app.inject({ url: `${base}/${path}` });
    expect(response.json()).toEqual({ [field]: custody[method]!.mock.results[0]!.value });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it.each([['kek-rotations', 'kekRotations'], ['items', 'items']])(
    'GET %s narrows to one authority only when exactly one is named', async (path, method) => {
      await app.inject({ url: `${base}/${path}?domainAuthorityId=a` });
      await app.inject({ url: `${base}/${path}?domainAuthorityId=a&domainAuthorityId=b` });
      expect(custody[method]!.mock.calls).toEqual([['a'], [undefined]]);
    },
  );

  it('discards a domain, records it, and says what it did not do', () => {
    const discarded = {
      domainAuthorityId: 'authority', privacyDomain: 'private', reasonCategory: 'user_request',
      discardedItems: 3, discardedReaderGrants: 2, discardedWriterGrants: 1, discardedRotations: 0,
    };
    custody.discardDomain!.mockReturnValue({ ok: true, inserted: true, value: discarded });

    const result = operations.discardReaderCustodyDomain({});
    expect(result).toMatchObject({ statusCode: 200, body: { discarded, hostLocal: true } });
    expect(result.body.note).toContain('a Home can only destroy what it holds');
    expect(appendServerEvent.mock.calls).toEqual([['memory.reader_custody_discarded', discarded]]);
  });

  it('records nothing when the discard is refused', () => {
    custody.discardDomain!.mockReturnValue({ ok: false, reason: 'unknown_domain' });
    expect(operations.discardReaderCustodyDomain({}))
      .toEqual({ statusCode: 409, body: { error: 'unknown_domain' } });
    expect(appendServerEvent).not.toHaveBeenCalled();
  });
});
