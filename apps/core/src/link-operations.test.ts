import {
  buildPicoIdentityKeyRecordSignatureInput,
  buildPicoMemoryKeyExportSignatureInput,
  buildPicoMemoryKeyImportSignatureInput,
  maxPicoMemoryKeyStatementSkewMs,
  picoIdentitySuite,
  picoMemoryKeyImportEntry,
  type PicoIdentityKeyRecordSignatureInput,
} from '@pico/protocol';
import { bytesToHex } from '@pico/protocol/canonical-bytes';
import sodium from 'libsodium-wrappers-sumo';
import { beforeAll, describe, expect, it } from 'vitest';
import { decidePicoAction, type PicoActionFactType } from './action-path.js';
import { createPicoLinkMemoryOperations } from './link-memory-operations.js';
import { createPicoLinkModelOperations } from './link-model-operations.js';
import { createPicoLinkReaderCustodyOperations } from './link-reader-custody-operations.js';
import { createPicoLinkSupplyOperations } from './link-supply-operations.js';
import { PicoPendingActions } from './pending-action.js';

/**
 * Wer gefragt hat, entscheidet (Befund B291).
 *
 * Beim Umzug der Verteilstelle blieben Pflanzungen gruen, die genau das
 * wegnahmen: eine fremde Antwort behalten, einen Schluesselsatz fuer ein
 * anderes Home einloesen oder einen alten noch einmal. Die Regeln standen im
 * Code und in keinem Test des Kerns. Der Store ist hier nachgestellt, weil
 * nicht er gefragt ist, sondern was vor ihm geschieht.
 */
beforeAll(async () => {
  await sodium.ready;
});

const principalOf = (picoIdentityFingerprintHex: string) => ({
  picoIdentityFingerprintHex,
  deviceSigningKeyFingerprintHex: 'b'.repeat(64),
  deviceKeyAgreementKeyFingerprintHex: 'c'.repeat(64),
  delegationId: 'delegation_1',
});
const ada = 'a'.repeat(64);
const bea = 'd'.repeat(64);
const never = () => {
  throw new Error('not_expected_here');
};
const answeredJob = {
  picoIdentityFingerprintHex: ada,
  outcome: 'answered',
  privacyDomain: 'private',
  memoryItemIds: ['mem_1'],
  values: [{ name: 'answer', value: 'x' }],
};

describe('an answer belongs to the person who asked', () => {
  it('does not keep somebody else\'s recall, and says no more than for one that is not there', async () => {
    const operations = createPicoLinkMemoryOperations({
      store: {
        picoModelJobQueue: () => ({
          recallKeptView: (jobId: string) => (jobId === 'job_ada' ? answeredJob : undefined),
        }),
        memory: never,
      },
    } as never);
    const foreign = await operations('home.recall.keep', { jobId: 'job_ada' }, principalOf(bea));
    expect(foreign).toEqual({ outcome: 'invalid_arguments', result: { refusal: 'not_found' } });
    expect(await operations('home.recall.keep', { jobId: 'job_none' }, principalOf(bea)))
      .toEqual(foreign);
  });

  it('does not keep somebody else\'s library read either', async () => {
    const operations = createPicoLinkModelOperations({
      store: {
        picoModelJobQueue: () => ({
          keptView: (jobId: string) => (jobId === 'job_ada' ? answeredJob : undefined),
        }),
        picoPresenceRegistry: never,
      },
    } as never);
    const foreign = await operations('home.model.read.keep', { jobId: 'job_ada' }, principalOf(bea));
    expect(foreign).toEqual({ outcome: 'invalid_arguments', result: { refusal: 'not_found' } });
    expect(await operations('home.model.read.keep', { jobId: 'job_none' }, principalOf(bea)))
      .toEqual(foreign);
  });
});

describe('reader custody asks as the sender', () => {
  it('names the sender as reader and as owner, never what the arguments could say', async () => {
    const asked: unknown[] = [];
    const operations = createPicoLinkReaderCustodyOperations({
      readerCustody: {
        readingBundleFor: (input: unknown) => void asked.push(input),
        rotationBundleFor: (input: unknown) => void asked.push(input),
      } as never,
    });
    const args = { domainAuthorityId: 'domain_1' };
    expect((await operations('home.reader_custody.read', args, principalOf(ada))).result)
      .toEqual({ refusal: 'not_a_reader' });
    expect((await operations('home.reader_custody.rotation.read', args, principalOf(ada))).result)
      .toEqual({ refusal: 'not_the_owner' });
    expect(asked).toEqual([
      { domainAuthorityId: 'domain_1', readerIdentityKeyFingerprintHex: ada },
      { domainAuthorityId: 'domain_1', ownerIdentityKeyFingerprintHex: ada },
    ]);
  });
});

describe('ADR 0158 - the statement that moves memory keys', () => {
  function person() {
    const pair = sodium.crypto_sign_keypair();
    const keyRecord: PicoIdentityKeyRecordSignatureInput = {
      suite: picoIdentitySuite,
      keyRole: 'pico_identity',
      publicKeyHex: bytesToHex(pair.publicKey),
    };
    const fingerprint = bytesToHex(sodium.crypto_generichash(
      32, buildPicoIdentityKeyRecordSignatureInput(keyRecord), null,
    ));
    return { pair, keyRecord, fingerprint };
  }
  const kek = Buffer.alloc(32, 7);
  function home(readable: readonly string[]) {
    const events: Array<{ type: string; payload: unknown }> = [];
    const imported: string[] = [];
    const operations = createPicoLinkMemoryOperations({
      store: {
        picoHomeFoundingRecord: () => ({ founding: { homeId: 'home_here' } }),
        picoRetiredKeyDigests: () => new Set(),
      },
      keyStore: {
        listDomains: () => ['mine', 'theirs'],
        listVersions: (domain: string) => (domain === 'mine' || domain === 'theirs' ? [1] : []),
        loadKeyVersion: () => Buffer.from(kek),
        importKeyVersion: (domain: string, version: number) => imported.push(`${domain}:${version}`),
      },
      readership: { mayRead: (_principal: unknown, domain: string) => readable.includes(domain) },
      appendServerEvent: (type: string, payload: unknown) => events.push({ type, payload }),
    } as never);
    return { operations, events, imported };
  }
  const statementOf = (fingerprint: string, over: Record<string, unknown> = {}) => ({
    suite: picoIdentitySuite,
    requestId: 'key_request_1',
    homeId: 'home_here',
    identityKeyFingerprintHex: fingerprint,
    requestedAt: new Date().toISOString(),
    ...over,
  });
  const exportWith = async (
    over: Record<string, unknown> = {},
    signer?: ReturnType<typeof person>,
  ) => {
    const one = person();
    const { operations, events } = home(['mine']);
    const statement = statementOf(one.fingerprint, over);
    const answer = await operations('home.memory.keys.export.submit', {
      statement,
      identityKeyRecord: one.keyRecord,
      signatureHex: bytesToHex(sodium.crypto_sign_detached(
        buildPicoMemoryKeyExportSignatureInput(statement as never),
        (signer ?? one).pair.privateKey,
      )),
    }, principalOf(one.fingerprint));
    return { answer, events };
  };

  it('hands out the keys of the domains this person reads, and records that it did', async () => {
    const { answer, events } = await exportWith();
    expect(answer.outcome).toBe('ok');
    expect((answer.result.keks as Array<{ domainId: string }>).map((entry) => entry.domainId))
      .toEqual(['mine']);
    expect(events.map((event) => event.type)).toEqual(['memory.keys_exported']);
  });

  it.each([
    ['signed for another Home', { homeId: 'home_elsewhere' }],
    ['older than the window', {
      requestedAt: () => new Date(Date.now() - maxPicoMemoryKeyStatementSkewMs - 5_000).toISOString(),
    }],
    ['dated beyond the window', {
      requestedAt: () => new Date(Date.now() + maxPicoMemoryKeyStatementSkewMs + 5_000).toISOString(),
    }],
    ['about another identity', { identityKeyFingerprintHex: bea }],
  ])('refuses a statement %s, although its signature holds', async (_name, over) => {
    const resolved = Object.fromEntries(Object.entries(over)
      .map(([key, value]) => [key, typeof value === 'function' ? value() : value]));
    const { answer, events } = await exportWith(resolved);
    expect(answer).toEqual({
      outcome: 'invalid_arguments', result: { refusal: 'invalid_memory_key_statement' },
    });
    expect(events).toEqual([]);
  });

  it('refuses a statement somebody else signed', async () => {
    expect((await exportWith({}, person())).answer.result)
      .toEqual({ refusal: 'invalid_memory_key_statement' });
  });

  it('brings a key back only into a domain this person reads', async () => {
    const one = person();
    const { operations, events, imported } = home(['restored']);
    const digestHex = bytesToHex(sodium.crypto_generichash(32, kek, null));
    const domains = ['foreign', 'restored'];
    const statement = {
      ...statementOf(one.fingerprint, { exportedAt: '2026-12-01T08:00:00.000Z' }),
      entries: domains.map((domain) => picoMemoryKeyImportEntry(domain, 1, digestHex)),
    };
    const answer = await operations('home.memory.keys.import.submit', {
      statement,
      identityKeyRecord: one.keyRecord,
      signatureHex: bytesToHex(sodium.crypto_sign_detached(
        buildPicoMemoryKeyImportSignatureInput(statement as never), one.pair.privateKey,
      )),
      keks: domains.map((domainId) => ({ domainId, version: 1, kekHex: kek.toString('hex') })),
    }, principalOf(one.fingerprint));
    expect(answer).toEqual({
      outcome: 'ok',
      result: {
        domains: [
          { domainId: 'foreign', outcome: 'refused_not_readable', restoredVersions: 0 },
          { domainId: 'restored', outcome: 'restored', restoredVersions: 1 },
        ],
      },
    });
    expect(imported).toEqual(['restored:1']);
    expect(events[0]).toMatchObject({
      type: 'memory.keys_imported', payload: { restored: 1, refused: 1 },
    });
  });
});

describe('home.action.approval.resolve', () => {
  it('runs the effects of an asked action and records every fact of it', async () => {
    const facts: PicoActionFactType[] = [];
    const emit = (type: PicoActionFactType) => {
      facts.push(type);
      return `evt_${facts.length}`;
    };
    const endsAtMs = Date.now() + 60_000;
    const decided = decidePicoAction({
      requested: {
        effectName: 'calendar.raise-entry',
        arguments: [{ name: 'memory_item_id', value: 'item_1' }],
      },
      argumentSources: { memory_item_id: ['own_pico'] },
      declaredEffectNames: ['calendar.raise-entry'],
      consentedEffects: [{
        name: 'calendar.raise-entry', description: 'x', risk: 'external_write',
      }],
      privacyDomain: 'private',
      personPresent: false,
      instance: null,
      reachesOutside: false,
      reachPermitted: false,
      approvalWindow: {
        presenceSessionId: 'session_a',
        endsAtMs,
        startedAtMs: performance.now(),
        durationMs: 60_000,
      },
      emit,
    } as never);
    const pendingActions = new PicoPendingActions();
    pendingActions.add({
      decided, presenceSessionId: 'session_a', endsAtMs, prompt: 'x', risk: 'external_write',
    });
    const ran: boolean[] = [];
    const operations = createPicoLinkSupplyOperations({
      pendingActions,
      moduleEffectsFor: (asked: boolean) => ({ 'calendar.raise-entry': () => ran.push(asked) }),
      emitActionFact: emit,
    } as never);
    facts.length = 0;
    const requestedEventId = decided.pending!.requestedEventId;
    expect((await operations('home.action.approval.resolve', {
      requestedEventId, presenceSessionId: 'session_b', approved: true,
    }, principalOf(ada))).result).toEqual({ refusal: 'not_found' });
    expect(await operations('home.action.approval.resolve', {
      requestedEventId, presenceSessionId: 'session_a', approved: true,
    }, principalOf(ada))).toEqual({
      outcome: 'ok', result: { outcome: 'approved', ran: true, succeeded: true },
    });
    expect(ran).toEqual([true]);
    expect(facts).toEqual([
      'approval.resolved', 'action_runner.action_started', 'action_runner.action_completed',
    ]);
  });
});
