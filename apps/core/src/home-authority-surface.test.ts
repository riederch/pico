import { bytesToHex } from '@pico/protocol/canonical-bytes';
import {
  buildPicoHomeDomainReadGrantLifecycleSignatureInput,
  buildPicoHomeDomainReadGrantSignatureInput,
  buildPicoHomeMembershipLifecycleSignatureInput,
  buildPicoHomeMembershipSignatureInput,
  buildPicoIdentityKeyRecordSignatureInput,
  picoHomeClaimResponseRecordSchema,
  picoHomeDomainReadGrantLifecycleRecordSchema,
  picoHomeDomainReadGrantRecordSchema,
  picoHomeFoundingRecordSchema,
  picoHomeMembershipCredentialSchema,
  picoHomeMembershipLifecycleRecordSchema,
  picoIdentityReaderKeyFreshnessCheckpointSchema,
  picoIdentitySuite,
  picoTestValidityWindow,
  type PicoHomeDomainReadGrantLifecycleRecord,
  type PicoHomeDomainReadGrantRecord,
  type PicoHomeFoundingRecord,
  type PicoHomeMembershipLifecycleRecord,
  type PicoHomeMembershipSignatureInput,
} from '@pico/protocol';
import Fastify from 'fastify';
import sodium from 'libsodium-wrappers-sumo';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EventStore } from './event-store.js';
import {
  createHomeAuthorityOperations,
  registerHomeAuthorityRoutes,
} from './home-authority-surface.js';
import { HomeHostKeyStore, type HomeHostKeyPairSet } from './home-setup.js';
import { PicoIdentityReaderKeyFreshnessInbox } from './reader-key-freshness-inbox.js';
import { registerShareEnvelopeRoutes } from './share-envelope-surface.js';
import { createPicoTestFirstDeviceEvidence } from './test-first-device-evidence.js';

/**
 * Die Autoritaetsressourcen, jede Flaeche fuer sich (Befund B295). Wer
 * hereindarf, entscheidet `app.ts` und prueft `app.test.ts`; hier steht, was
 * mit einer Unterschrift geschieht, die herein durfte. Store, Host-Schluessel
 * und Ablage sind echt; nur die Leser-Verwahrung und der Aussteller der
 * Umschlaege, die eigene Tests haben, stehen als Stellvertreter da.
 */
const HOME_ID = 'home_authority_test';
const DOMAIN = 'domain-journal';
const RESIDENT = 'b'.repeat(64);

let hostPico: { publicKey: Uint8Array; privateKey: Uint8Array };
let stranger: { publicKey: Uint8Array; privateKey: Uint8Array };

beforeAll(async () => {
  await sodium.ready;
  hostPico = sodium.crypto_sign_keypair();
  stranger = sodium.crypto_sign_keypair();
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function openSurface({ founded = true, hostKeys = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pico-home-authority-'));
  const store = new EventStore(join(directory, 'pico.sqlite'));
  const homeHostKeyStore = new HomeHostKeyStore(join(directory, 'host-keys'));
  const keys = homeHostKeyStore.ensure(sodium);
  const hostKeyFingerprint = keys.publicBundle.signingKeyFingerprintHex;
  if (founded) {
    const record = foundingRecord(keys);
    store.claimPicoHome({
      homeId: HOME_ID,
      hostAdminPicoId: `pico:identity:${fingerprint(hostPico.publicKey)}`,
      hostSigningKeyFingerprintHex: hostKeyFingerprint,
      hostKeyAgreementKeyFingerprintHex: keys.publicBundle.keyAgreementKeyFingerprintHex,
      foundingRecord: record,
      claimedAt: record.founding.foundedAt,
      sodium,
    });
  }

  const freshnessInbox = new PicoIdentityReaderKeyFreshnessInbox();
  // What happened after what, across the audit trail and the reconciliation.
  const order: string[] = [];
  const audits: unknown[] = [];
  const custodyCalls: [string, unknown][] = [];
  const moveIn = { pending: false };
  const live: { keys: HomeHostKeyPairSet | undefined } = { keys: hostKeys ? keys : undefined };
  const appendServerEvent = (type: string, payload: Record<string, unknown>) => {
    order.push(type);
    audits.push(payload);
  };
  const reconcileShareEnvelopes = () => {
    order.push('reconcile');
  };
  const custody = (name: string) => (record: unknown) => {
    custodyCalls.push([name, record]);
    return { statusCode: 201, body: { by: name } };
  };
  const operations = createHomeAuthorityOperations({
    store,
    homeHostKeyStore,
    currentHomeHostKeys: () => live.keys,
    freshnessInbox,
    readerCustody: {
      domains: () => [{ domainId: 'custody-domain' }],
      readerGrants: () => [{ grantId: 'custody-grant' }],
    } as never,
    readerCustodyOperations: {
      recordReaderCustodyWriterGrant: custody('writer_grant'),
      recordReaderCustodyDomain: custody('domain'),
      recordReaderCustodyReaderGrant: async (record: unknown) => custody('reader_grant')(record),
      recordReaderCustodyReaderGrantLifecycle: custody('reader_grant_lifecycle'),
      discardReaderCustodyDomain: custody('domain_lifecycle'),
      recordReaderCustodyKekRotation: custody('kek_rotation'),
    } as never,
    moveInCodePending: () => moveIn.pending,
    appendServerEvent: appendServerEvent as never,
    reconcileShareEnvelopes,
  });
  const app = Fastify();
  registerHomeAuthorityRoutes(app, {
    store,
    operations,
    appendServerEvent: appendServerEvent as never,
    reconcileShareEnvelopes,
  });
  cleanups.push(async () => {
    await app.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const call = async (method: 'GET' | 'POST', path: string, payload?: object) => {
    const response = await app.inject({
      method, url: `/api/home/${path}`, ...(payload === undefined ? {} : { payload }),
    });
    expect(response.headers['cache-control']).toBe('no-store');
    return { status: response.statusCode, body: response.json() as Record<string, unknown> };
  };
  const holdDomain = () => store.memory().create({
    memoryItemId: 'memory_authority_test',
    privacyDomain: DOMAIN,
    owner: 'test',
    controller: 'test',
    contentType: 'text/plain',
    content: 'secret',
  });

  return {
    store, operations, freshnessInbox, order, audits, custodyCalls, moveIn, live, keys,
    hostKeyFingerprint, call, holdDomain,
  };
}

describe('Mitgliedschaft (ADR 0080)', () => {
  it('traegt ein, was der Home Host Pico unterschrieb, und zeichnet als Host gegen', async () => {
    const { call, store, hostKeyFingerprint, order, audits, keys } = openSurface();
    const statement = membershipStatement(hostKeyFingerprint);

    const recorded = await call('POST', 'memberships', statement);
    expect(recorded.status).toBe(201);
    expect(recorded.body.membership).toMatchObject({
      picoIdentityFingerprintHex: RESIDENT, role: 'home_member', status: 'active',
    });

    const stored = store.picoHomeMembershipCredential('member_authority_0001');
    expect(sodium.crypto_sign_verify_detached(
      sodium.from_hex(stored?.hostActivationSignatureHex ?? ''),
      buildPicoHomeMembershipSignatureInput(statement.membership),
      sodium.from_hex(keys.publicBundle.signingPublicKeyHex),
    )).toBe(true);
    expect(order).toEqual(['home.membership_recorded']);
    expect(audits).toEqual([{
      credentialId: 'member_authority_0001',
      subjectPicoIdentityFingerprintHex: RESIDENT,
      status: 'active',
    }]);

    const listed = await call('GET', 'memberships');
    expect((listed.body.memberships as { role: string }[]).map(({ role }) => role).sort())
      .toEqual(['home_host', 'home_member']);
  });

  it('sagt je Ablehnung, woran es liegt, und traegt dann nichts ein', async () => {
    const { call, store, hostKeyFingerprint, order } = openSurface();
    const good = membershipStatement(hostKeyFingerprint);

    expect(await call('POST', 'memberships', { schema: 'something else' })).toEqual({
      status: 400, body: { error: 'Pico Home membership credential is invalid.' },
    });
    expect(await call('POST', 'memberships', membershipStatement(hostKeyFingerprint, {}, stranger.privateKey)))
      .toEqual({ status: 401, body: { error: 'invalid_issuer_signature' } });
    expect(await call('POST', 'memberships', membershipStatement(hostKeyFingerprint, { homeId: 'home_other' })))
      .toEqual({ status: 400, body: { error: 'foreign_home' } });
    expect(store.picoHomeMembershipCredential('member_authority_0001')).toBeUndefined();
    expect(order).toEqual([]);

    expect((await call('POST', 'memberships', good)).status).toBe(201);
    expect(await call('POST', 'memberships', membershipStatement(hostKeyFingerprint, { scopes: ['host.use'] })))
      .toEqual({ status: 409, body: { error: 'conflicting_record' } });
    expect(order).toEqual(['home.membership_recorded']);
  });

  it('fragt nach den Host-Schluesseln und der Gruendung, bevor es die Aussage liest', async () => {
    const unfounded = openSurface({ founded: false });
    expect(await unfounded.call('POST', 'memberships', {}))
      .toEqual({ status: 409, body: { error: 'no_founding_record' } });

    const keyless = openSurface({ hostKeys: false });
    const statement = membershipStatement(keyless.hostKeyFingerprint);
    expect(await keyless.call('POST', 'memberships', statement))
      .toEqual({ status: 409, body: { error: 'Pico Home host keys are unavailable.' } });
    // The keys are asked for on every call: a claim or a reset changes them.
    keyless.live.keys = keyless.keys;
    expect((await keyless.call('POST', 'memberships', statement)).status).toBe(201);
  });

  it('beendet eine Mitgliedschaft und gleicht erst danach die Umschlaege ab', async () => {
    const { call, hostKeyFingerprint, order, audits } = openSurface();
    await call('POST', 'memberships', membershipStatement(hostKeyFingerprint));

    const kept = await call('POST', 'membership-lifecycle', membershipLifecycle({
      lifecycleId: 'memberlc_authority_0001', status: 'active', reasonCategory: 'invite_accepted',
      lifecycleOrder: 'seq:0000000000000002',
    }));
    expect(kept).toMatchObject({ status: 200, body: { membership: { status: 'active' } } });
    expect(order).toEqual(['home.membership_recorded', 'home.membership_changed']);

    const ended = await call('POST', 'membership-lifecycle', membershipLifecycle());
    expect(ended).toMatchObject({ status: 200, body: { membership: { status: 'evicted' } } });
    expect(order.slice(2)).toEqual(['home.membership_changed', 'reconcile']);
    expect(audits.at(-1)).toEqual({
      credentialId: 'member_authority_0001',
      lifecycleId: 'memberlc_authority_0002',
      subjectPicoIdentityFingerprintHex: RESIDENT,
      status: 'evicted',
    });
  });

  it('lehnt eine Lebenslauf-Aussage ab, die niemanden trifft oder nicht haelt', async () => {
    const { call, hostKeyFingerprint, order } = openSurface();
    expect(await call('POST', 'membership-lifecycle', membershipLifecycle()))
      .toEqual({ status: 409, body: { error: 'unknown_credential' } });
    await call('POST', 'memberships', membershipStatement(hostKeyFingerprint));
    expect(await call('POST', 'membership-lifecycle', membershipLifecycle({}, stranger.privateKey)))
      .toEqual({ status: 401, body: { error: 'invalid_issuer_signature' } });
    expect(order).toEqual(['home.membership_recorded']);
  });

  it('nennt einen formlosen Lebenslauf eine Ablehnung und keinen Serverfehler (B296)', async () => {
    const { call, operations, order } = openSurface();
    const refused = { error: 'Pico Home membership lifecycle record is invalid.' };
    for (const body of [undefined, {}, { ...membershipLifecycle(), lifecycle: null }]) {
      expect(await call('POST', 'membership-lifecycle', body)).toEqual({ status: 400, body: refused });
    }
    expect(await operations.executeHomeAuthoritySubmit({ resource: 'membership_lifecycle', record: {} }))
      .toEqual({ statusCode: 400, body: refused });
    expect(order).toEqual([]);
  });
});

describe('Leserechte auf eine Domaene (ADR 0082)', () => {
  it('erteilt, wiederholt folgenlos und widerruft mit Abgleich', async () => {
    const { call, hostKeyFingerprint, holdDomain, order, audits } = openSurface();
    holdDomain();
    await call('POST', 'memberships', membershipStatement(hostKeyFingerprint));
    order.length = 0;
    audits.length = 0;

    const grant = grantStatement(hostKeyFingerprint);
    expect(await call('POST', 'domain-read-grants', grant))
      .toMatchObject({ status: 201, body: { grant: { status: 'active' } } });
    expect((await call('POST', 'domain-read-grants', grant)).status).toBe(200);
    expect(order).toEqual(['home.domain_read_granted']);
    expect(audits).toEqual([{
      grantId: 'grant_authority_0001', privacyDomain: DOMAIN, readerPicoIdentityFingerprintHex: RESIDENT,
    }]);

    const revocation = grantLifecycle(hostKeyFingerprint);
    expect(await call('POST', 'domain-read-grant-lifecycle', revocation))
      .toMatchObject({ status: 201, body: { grant: { status: 'revoked' } } });
    expect((await call('POST', 'domain-read-grant-lifecycle', revocation)).status).toBe(200);
    expect(order.slice(1)).toEqual(['home.domain_read_revoked', 'reconcile']);
    expect(audits.at(-1)).toEqual({
      grantId: 'grant_authority_0001',
      lifecycleId: 'grantlc_authority_0001',
      privacyDomain: DOMAIN,
      readerPicoIdentityFingerprintHex: RESIDENT,
    });
    expect(await call('GET', 'domain-read-grants'))
      .toMatchObject({ status: 200, body: { grants: [{ grantId: 'grant_authority_0001', status: 'revoked' }] } });
  });

  it('nennt den Grund jeder Ablehnung mit seinem Status', async () => {
    const { call, hostKeyFingerprint, holdDomain, order } = openSurface();
    expect(await call('POST', 'domain-read-grants', {}))
      .toEqual({ status: 400, body: { error: 'Pico Home domain read grant is invalid.' } });
    expect(await call('POST', 'domain-read-grant-lifecycle', {}))
      .toEqual({ status: 400, body: { error: 'Pico Home domain read-grant lifecycle statement is invalid.' } });
    expect(await call('POST', 'domain-read-grants', grantStatement(hostKeyFingerprint, {}, stranger.privateKey)))
      .toEqual({ status: 401, body: { error: 'invalid_issuer_signature' } });
    expect(await call('POST', 'domain-read-grants', grantStatement(hostKeyFingerprint, { homeId: 'home_other' })))
      .toEqual({ status: 400, body: { error: 'foreign_home' } });
    expect(await call('POST', 'domain-read-grants', grantStatement(hostKeyFingerprint)))
      .toEqual({ status: 409, body: { error: 'reader_is_not_active_member' } });
    await call('POST', 'memberships', membershipStatement(hostKeyFingerprint));
    expect(await call('POST', 'domain-read-grants', grantStatement(hostKeyFingerprint)))
      .toEqual({ status: 409, body: { error: 'domain_is_not_host_custody' } });
    holdDomain();
    expect(await call('POST', 'domain-read-grant-lifecycle', grantLifecycle(hostKeyFingerprint)))
      .toEqual({ status: 409, body: { error: 'unknown_grant' } });
    expect((await call('POST', 'domain-read-grants', grantStatement(hostKeyFingerprint))).status).toBe(201);
    expect(await call('POST', 'domain-read-grants', grantStatement(hostKeyFingerprint, {
      lifecycleOrder: 'seq:0000000000000009',
    }))).toEqual({ status: 409, body: { error: 'conflicting_record' } });
    expect(order).toEqual(['home.membership_recorded', 'home.domain_read_granted']);

    const unfounded = openSurface({ founded: false });
    expect(await unfounded.call('POST', 'domain-read-grants', grantStatement(hostKeyFingerprint)))
      .toEqual({ status: 409, body: { error: 'no_founding_record' } });
  });
});

describe('Frische-Nachweis (ADR 0085, ADR 0089)', () => {
  it('legt ab, ohne zu urteilen, und lehnt nur ab, was keiner ist', async () => {
    const { call, freshnessInbox, order } = openSurface();
    const good = freshnessCheckpoint();

    for (const broken of [
      { ...good, schema: 'other' },
      { ...good, checkpoint: 'text' },
      { ...good, issuerIdentityKeyRecord: undefined },
      { ...good, issuerSignatureHex: 7 },
      { ...good, checkpoint: { ...good.checkpoint, deviceSigningKeyFingerprintHex: 'short' } },
    ]) {
      expect(await call('POST', 'reader-key-freshness-checkpoints', broken))
        .toEqual({ status: 400, body: { error: 'Invalid reader-key freshness checkpoint.' } });
    }
    const query = {
      homeId: HOME_ID,
      picoIdentityFingerprintHex: '1'.repeat(64),
      deviceSigningKeyFingerprintHex: '2'.repeat(64),
      deviceKeyAgreementKeyFingerprintHex: '3'.repeat(64),
      delegationId: 'delegation_0001',
    } as never;
    const signal = new AbortController().signal;
    expect((await freshnessInbox.lookup(query, { signal })).status).toBe('unavailable');

    // The signature is nonsense on purpose: judging it is the verifier's.
    expect(await call('POST', 'reader-key-freshness-checkpoints', good))
      .toEqual({ status: 202, body: { accepted: true } });
    expect(await freshnessInbox.lookup(query, { signal }))
      .toMatchObject({ status: 'checkpoint', record: good });
    expect(order).toEqual([]);
  });
});

describe('Die zwei Sammelrufe von Pico Link (ADR 0107, ADR 0130)', () => {
  it('reicht jede Ressource an genau ihren Vorgang', async () => {
    const { operations, custodyCalls, hostKeyFingerprint } = openSurface();
    const submit = (resource: string, record: object) =>
      operations.executeHomeAuthoritySubmit({ resource, record });

    expect((await submit('membership', membershipStatement(hostKeyFingerprint))).statusCode).toBe(201);
    expect(await submit('membership_lifecycle', membershipLifecycle()))
      .toMatchObject({ statusCode: 200, body: { membership: { status: 'evicted' } } });
    expect((await submit('reader_key_freshness_checkpoint', freshnessCheckpoint())).statusCode).toBe(202);
    expect(custodyCalls).toEqual([]);

    for (const name of [
      'domain', 'writer_grant', 'reader_grant', 'reader_grant_lifecycle', 'domain_lifecycle', 'kek_rotation',
    ]) {
      custodyCalls.length = 0;
      expect(await submit(`reader_custody_${name}`, { marker: name }))
        .toEqual({ statusCode: 201, body: { by: name } });
      expect(custodyCalls).toEqual([[name, { marker: name }]]);
    }
  });

  it('nimmt nur die genaue Form und nur bekannte Woerter', async () => {
    const { operations, custodyCalls } = openSurface();
    for (const args of [
      {},
      { resource: 7, record: {} },
      { resource: 'membership' },
      { resource: 'membership', record: 'text' },
      { resource: 'reader_custody_domain', record: {}, extra: true },
    ]) {
      expect(await operations.executeHomeAuthoritySubmit(args))
        .toEqual({ statusCode: 400, body: { error: 'invalid_authority_submit_arguments' } });
    }
    for (const args of [{}, { resource: 7 }, { resource: 'memberships', extra: true }]) {
      expect(operations.executeHomeAuthorityList(args))
        .toEqual({ statusCode: 400, body: { error: 'invalid_authority_list_arguments' } });
    }
    const unknown = { statusCode: 400, body: { error: 'unknown_authority_resource' } };
    expect(await operations.executeHomeAuthoritySubmit({ resource: 'memberships', record: {} })).toEqual(unknown);
    expect(operations.executeHomeAuthorityList({ resource: 'membership' })).toEqual(unknown);
    expect(custodyCalls).toEqual([]);
  });

  it('gibt heraus, wer hier wohnt, wer liest und wie es um den Einzug steht', () => {
    const { operations, moveIn, store } = openSurface();
    const list = (resource: string) => operations.executeHomeAuthorityList({ resource });

    expect(list('memberships')).toEqual({
      statusCode: 200, body: { memberships: store.picoHomeMemberships() },
    });
    expect(store.picoHomeMemberships()).toHaveLength(1);
    expect(list('reader_custody_domains'))
      .toEqual({ statusCode: 200, body: { domains: [{ domainId: 'custody-domain' }] } });
    expect(list('reader_custody_reader_grants'))
      .toEqual({ statusCode: 200, body: { readerGrants: [{ grantId: 'custody-grant' }] } });

    const claimState = (pending: boolean) => ({
      statusCode: 200,
      body: { claimState: { state: 'claimed', homeId: HOME_ID, setupMode: { moveInCodePending: pending } } },
    });
    expect(list('home_state')).toMatchObject(claimState(false));
    moveIn.pending = true;
    expect(list('home_state')).toMatchObject(claimState(true));
  });
});

describe('Freigabe-Umschlaege (ADR 0084)', () => {
  const stored = {
    issuanceId: 'issuance_0001',
    delegationId: 'delegation_not_for_readers',
    record: {
      envelope: {
        grantId: 'grant_0001', domainId: DOMAIN, readerKeyFingerprintHex: '3'.repeat(64), kekVersion: 2,
      },
    },
  };
  const openEnvelopes = (answer: { prepare?: unknown; finalize?: unknown }) => {
    const order: string[] = [];
    const audits: unknown[] = [];
    const received: unknown[] = [];
    const app = Fastify();
    registerShareEnvelopeRoutes(app, {
      store: {
        picoShareEnvelopes: () => {
          order.push('read');
          return [stored];
        },
      } as never,
      shareEnvelopeIssuer: {
        prepare: async (input: unknown) => {
          received.push(input);
          return answer.prepare;
        },
        finalize: async (...input: unknown[]) => {
          received.push(input);
          return answer.finalize;
        },
      } as never,
      appendServerEvent: ((type: string, payload: unknown) => {
        order.push(type);
        audits.push(payload);
      }) as never,
      reconcileShareEnvelopes: () => {
        order.push('reconcile');
      },
    });
    cleanups.push(() => app.close());
    const call = async (method: 'GET' | 'POST', path: string, payload?: object) => {
      const response = await app.inject({
        method, url: `/api/home/${path}`, ...(payload === undefined ? {} : { payload }),
      });
      expect(response.headers['cache-control']).toBe('no-store');
      return { status: response.statusCode, body: response.json() as unknown };
    };
    return { call, order, audits, received };
  };

  it('bereitet vor und stellt aus, und die Delegation bleibt drinnen', async () => {
    const { call, order, audits, received } = openEnvelopes({
      prepare: { ok: true, pending: { issuanceId: 'issuance_0001' } },
      finalize: { ok: true, inserted: true, envelope: stored },
    });
    expect(await call('POST', 'share-envelope-issuance', { grantId: 'grant_0001' }))
      .toEqual({ status: 201, body: { issuance: { issuanceId: 'issuance_0001' } } });
    expect(order).toEqual([]);

    expect(await call('POST', 'share-envelopes', { issuanceId: 'issuance_0001', issuerSignatureHex: 'ab' }))
      .toEqual({ status: 201, body: { envelope: { issuanceId: 'issuance_0001', record: stored.record } } });
    expect(received).toEqual([{ grantId: 'grant_0001' }, ['issuance_0001', 'ab']]);
    expect(order).toEqual(['home.share_envelope_issued']);
    expect(audits).toEqual([{
      grantId: 'grant_0001', privacyDomain: DOMAIN, readerKeyFingerprintHex: '3'.repeat(64), kekVersion: 2,
    }]);
  });

  it('meldet eine Wiederholung ohne zweites Ereignis und reicht Unfug leer weiter', async () => {
    const { call, order, received } = openEnvelopes({
      finalize: { ok: true, inserted: false, envelope: stored },
    });
    expect((await call('POST', 'share-envelopes', { issuanceId: 7, issuerSignatureHex: null })).status).toBe(200);
    expect(received).toEqual([['', '']]);
    expect(order).toEqual([]);
  });

  it('gleicht ab, bevor es auflistet', async () => {
    const { call, order } = openEnvelopes({});
    expect(await call('GET', 'share-envelopes')).toEqual({
      status: 200, body: { envelopes: [{ issuanceId: 'issuance_0001', record: stored.record }] },
    });
    expect(order).toEqual(['reconcile', 'read']);
  });

  it.each([
    ['invalid_issuer_signature', 401],
    ['unknown_or_expired_issuance', 404],
    ['invalid_request', 400],
    ['freshness_unavailable', 503],
    ['envelope_issuance_unavailable', 503],
    ['inactive_grant', 409],
  ])('antwortet auf %s in beiden Schritten mit %i', async (reason, status) => {
    const { call, order } = openEnvelopes({
      prepare: { ok: false, reason }, finalize: { ok: false, reason },
    });
    expect(await call('POST', 'share-envelope-issuance', {})).toEqual({ status, body: { error: reason } });
    expect(await call('POST', 'share-envelopes', {})).toEqual({ status, body: { error: reason } });
    expect(order).toEqual([]);
  });
});

function keyRecord(publicKey: Uint8Array) {
  return { suite: picoIdentitySuite, keyRole: 'pico_identity' as const, publicKeyHex: bytesToHex(publicKey) };
}

function fingerprint(publicKey: Uint8Array): string {
  return bytesToHex(sodium.crypto_generichash(
    32, buildPicoIdentityKeyRecordSignatureInput(keyRecord(publicKey)), null,
  ));
}

function signed(input: Uint8Array, privateKey: Uint8Array) {
  return {
    issuerIdentityKeyRecord: keyRecord(hostPico.publicKey),
    issuerSignatureHex: bytesToHex(sodium.crypto_sign_detached(input, privateKey)),
  };
}

function membershipStatement(
  hostKeyFingerprint: string,
  overrides: Partial<PicoHomeMembershipSignatureInput> = {},
  privateKey = hostPico.privateKey,
) {
  const membership: PicoHomeMembershipSignatureInput = {
    suite: picoIdentitySuite,
    credentialId: 'member_authority_0001',
    homeId: HOME_ID,
    issuerPicoIdentityFingerprintHex: fingerprint(hostPico.publicKey),
    subjectPicoIdentityFingerprintHex: RESIDENT,
    hostSigningKeyFingerprintHex: hostKeyFingerprint,
    role: 'home_member',
    scopes: ['host.use', 'packet.receive'],
    ...picoTestValidityWindow(),
    lifecycleOrder: 'seq:0000000000000001',
    ...overrides,
  };
  return {
    schema: picoHomeMembershipCredentialSchema,
    membership,
    ...signed(buildPicoHomeMembershipSignatureInput(membership), privateKey),
  };
}

function membershipLifecycle(
  overrides: Partial<PicoHomeMembershipLifecycleRecord['lifecycle']> = {},
  privateKey = hostPico.privateKey,
): PicoHomeMembershipLifecycleRecord {
  const lifecycle: PicoHomeMembershipLifecycleRecord['lifecycle'] = {
    suite: picoIdentitySuite,
    lifecycleId: 'memberlc_authority_0002',
    homeId: HOME_ID,
    credentialId: 'member_authority_0001',
    issuerPicoIdentityFingerprintHex: fingerprint(hostPico.publicKey),
    subjectPicoIdentityFingerprintHex: RESIDENT,
    status: 'evicted',
    reasonCategory: 'member_removed',
    changedAt: new Date().toISOString(),
    lifecycleOrder: 'seq:0000000000000005',
    ...overrides,
  };
  return {
    schema: picoHomeMembershipLifecycleRecordSchema,
    lifecycle,
    ...signed(buildPicoHomeMembershipLifecycleSignatureInput(lifecycle), privateKey),
    createdAt: lifecycle.changedAt,
  };
}

function grantStatement(
  hostKeyFingerprint: string,
  overrides: Partial<PicoHomeDomainReadGrantRecord['grant']> = {},
  privateKey = hostPico.privateKey,
) {
  const grant: PicoHomeDomainReadGrantRecord['grant'] = {
    suite: picoIdentitySuite,
    grantId: 'grant_authority_0001',
    homeId: HOME_ID,
    hostSigningKeyFingerprintHex: hostKeyFingerprint,
    privacyDomain: DOMAIN,
    controllerPicoIdentityFingerprintHex: fingerprint(hostPico.publicKey),
    readerPicoIdentityFingerprintHex: RESIDENT,
    ...picoTestValidityWindow(),
    lifecycleOrder: 'seq:0000000000000001',
    ...overrides,
  };
  return {
    schema: picoHomeDomainReadGrantRecordSchema,
    grant,
    ...signed(buildPicoHomeDomainReadGrantSignatureInput(grant), privateKey),
  };
}

function grantLifecycle(hostKeyFingerprint: string) {
  const lifecycle: PicoHomeDomainReadGrantLifecycleRecord['lifecycle'] = {
    suite: picoIdentitySuite,
    lifecycleId: 'grantlc_authority_0001',
    grantId: 'grant_authority_0001',
    homeId: HOME_ID,
    hostSigningKeyFingerprintHex: hostKeyFingerprint,
    privacyDomain: DOMAIN,
    controllerPicoIdentityFingerprintHex: fingerprint(hostPico.publicKey),
    readerPicoIdentityFingerprintHex: RESIDENT,
    status: 'revoked',
    reasonCategory: 'reader_removed',
    changedAt: new Date().toISOString(),
    lifecycleOrder: 'seq:0000000000000002',
  };
  return {
    schema: picoHomeDomainReadGrantLifecycleRecordSchema,
    lifecycle,
    ...signed(buildPicoHomeDomainReadGrantLifecycleSignatureInput(lifecycle), hostPico.privateKey),
  };
}

function freshnessCheckpoint() {
  const checkedAt = new Date();
  return {
    schema: picoIdentityReaderKeyFreshnessCheckpointSchema,
    checkpoint: {
      suite: picoIdentitySuite,
      checkpointId: 'checkpoint_0001',
      homeId: HOME_ID,
      issuerIdentityKeyFingerprintHex: '1'.repeat(64),
      deviceSigningKeyFingerprintHex: '2'.repeat(64),
      deviceKeyAgreementKeyFingerprintHex: '3'.repeat(64),
      delegationId: 'delegation_0001',
      status: 'current',
      observedThroughLifecycleOrder: 'seq:0000000000000001',
      checkedAt: checkedAt.toISOString(),
      freshUntil: new Date(checkedAt.getTime() + 300_000).toISOString(),
    },
    issuerIdentityKeyRecord: keyRecord(hostPico.publicKey),
    issuerSignatureHex: '5'.repeat(128),
  };
}

function foundingRecord(keys: HomeHostKeyPairSet): PicoHomeFoundingRecord {
  const homeHostFingerprint = fingerprint(hostPico.publicKey);
  const { signingKeyFingerprintHex, keyAgreementKeyFingerprintHex } = keys.publicBundle;
  const evidence = createPicoTestFirstDeviceEvidence({
    sodium,
    claimantIdentityPrivateKey: hostPico.privateKey,
    claimantIdentityKeyFingerprintHex: homeHostFingerprint,
  });
  return {
    schema: picoHomeFoundingRecordSchema,
    founding: {
      suite: picoIdentitySuite,
      foundingId: 'founding_authority_test',
      homeId: HOME_ID,
      hostSigningKeyFingerprintHex: signingKeyFingerprintHex,
      hostKeyAgreementKeyFingerprintHex: keyAgreementKeyFingerprintHex,
      homeHostPicoIdentityFingerprintHex: homeHostFingerprint,
      claimantNonceHex: '3'.repeat(64),
      hostNonceHex: '4'.repeat(64),
      foundedAt: '2026-01-01T00:00:00.000Z',
      lifecycleOrder: 'seq:0000000000000001',
      ...evidence.foundingFields,
    },
    firstDeviceSigningKeyRecord: evidence.firstDeviceSigningKeyRecord,
    firstDeviceKeyAgreementKeyRecord: evidence.firstDeviceKeyAgreementKeyRecord,
    firstDeviceDelegation: evidence.firstDeviceDelegation,
    firstDeviceRevocations: evidence.firstDeviceRevocations,
    claimantIdentityKeyRecord: keyRecord(hostPico.publicKey),
    claimantFoundingSignatureHex: '5'.repeat(128),
    hostClaimResponse: {
      schema: picoHomeClaimResponseRecordSchema,
      claimResponse: {
        suite: picoIdentitySuite,
        claimId: 'claim_authority_test',
        homeId: HOME_ID,
        hostSigningKeyFingerprintHex: signingKeyFingerprintHex,
        hostKeyAgreementKeyFingerprintHex: keyAgreementKeyFingerprintHex,
        claimantIdentityKeyFingerprintHex: homeHostFingerprint,
        claimantNonceHex: '3'.repeat(64),
        hostNonceHex: '4'.repeat(64),
        foundingRecordId: 'founding_authority_test',
      },
      hostSignatureHex: '6'.repeat(128),
    },
    hostFoundingSignatureHex: '7'.repeat(128),
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}
