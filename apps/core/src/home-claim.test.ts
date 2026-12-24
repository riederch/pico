import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers-sumo';
import {
  buildPicoHomeClaimResponseSignatureInput,
  buildPicoHomeClaimSignatureInput,
  buildPicoIdentityKeyRecordSignatureInput,
  picoHomeClaimEnvelopeSchema,
  picoHomeFoundingAcceptanceSchema,
  picoHomeSealedClaimPayloadSchema,
  picoHomeSealedClaimPayloadV2Schema,
  picoIdentitySuite,
  type PicoHomeSealedClaimPayload,
} from '@pico/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPendingPicoHomeClaim,
  PENDING_HOME_CLAIM_TTL_MS,
  readPicoHomeClaimRequest,
  toPicoHomeClaimStateResponse,
} from './home-claim.js';
import { HomeHostKeyStore, type HomeHostKeyPairSet } from './home-setup.js';
import { createPicoTestFirstDeviceEvidence } from './test-first-device-evidence.js';

const at = '2026-12-24T12:00:00.000Z';
const setupNonceHex = 'ab'.repeat(32);
const otherHex = '00'.repeat(32);

let directory: string;
let homeHostKeyStore: HomeHostKeyStore;
let homeHostKeys: HomeHostKeyPairSet;

beforeAll(async () => {
  await sodium.ready;
  directory = mkdtempSync(join(tmpdir(), 'pico-home-claim-'));
  homeHostKeyStore = new HomeHostKeyStore(join(directory, 'host-keys'));
  homeHostKeys = homeHostKeyStore.ensure(sodium);
});
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

type Change = (payload: PicoHomeSealedClaimPayload) => unknown;

/** A claim that holds; `beforeSigning` is what the claimant honestly signs. */
function payloadOf(
  beforeSigning: (claim: PicoHomeSealedClaimPayload['claim']) => void = () => undefined,
  evidenceOptions: { scopes?: string[]; validUntil?: string } = {},
): PicoHomeSealedClaimPayload {
  const identity = sodium.crypto_sign_keypair();
  const claimantIdentityKeyRecord = {
    suite: picoIdentitySuite,
    keyRole: 'pico_identity' as const,
    publicKeyHex: hex(identity.publicKey),
  };
  const claimantIdentityKeyFingerprintHex = hex(sodium.crypto_generichash(
    32, buildPicoIdentityKeyRecordSignatureInput(claimantIdentityKeyRecord), null,
  ));
  const evidence = createPicoTestFirstDeviceEvidence({
    sodium,
    claimantIdentityPrivateKey: identity.privateKey,
    claimantIdentityKeyFingerprintHex,
    ...evidenceOptions,
  });
  const claim = {
    suite: picoIdentitySuite,
    claimId: 'claim_0001',
    hostSigningKeyFingerprintHex: homeHostKeys.publicBundle.signingKeyFingerprintHex,
    hostKeyAgreementKeyFingerprintHex: homeHostKeys.publicBundle.keyAgreementKeyFingerprintHex,
    moveInCode: 'move-in-code',
    claimantIdentityKeyFingerprintHex,
    claimantNonceHex: 'cd'.repeat(32),
    hostSetupNonceHex: setupNonceHex,
    ...evidence.foundingFields,
  };
  beforeSigning(claim);
  const input = buildPicoHomeClaimSignatureInput(claim);
  return {
    schema: picoHomeSealedClaimPayloadV2Schema,
    claim,
    claimantIdentityKeyRecord,
    firstDeviceSigningKeyRecord: evidence.firstDeviceSigningKeyRecord,
    firstDeviceKeyAgreementKeyRecord: evidence.firstDeviceKeyAgreementKeyRecord,
    firstDeviceDelegation: evidence.firstDeviceDelegation,
    firstDeviceRevocations: [],
    claimantSignatureHex: hex(sodium.crypto_sign_detached(input, identity.privateKey)),
    firstDeviceSignatureHex: hex(sodium.crypto_sign_detached(input, evidence.firstDeviceSigningPrivateKey!)),
  } as PicoHomeSealedClaimPayload;
}

function readBody(body: Record<string, unknown>) {
  return readPicoHomeClaimRequest(body, {
    homeHostKeyStore, homeHostKeys, homeSetupNonceHex: setupNonceHex, at,
  });
}

function read(payload: unknown) {
  return readBody({
    claimEnvelope: {
      schema: picoHomeClaimEnvelopeSchema,
      sealedClaimPayloadHex: hex(sodium.crypto_box_seal(
        JSON.stringify(payload),
        Buffer.from(homeHostKeys.publicBundle.keyAgreementPublicKeyHex, 'hex'),
      )),
    },
  });
}

/** Changed after signing: what a relay or a thief can do to a claim. */
function tampered(change: Change) {
  const payload = structuredClone(payloadOf());
  change(payload);
  return read(payload);
}

const refused = (statusCode: number, error: string) => ({ ok: false, statusCode, error });

describe('a sealed Home claim', () => {
  it('is accepted when everything in it agrees', () => {
    const payload = payloadOf();
    expect(read(payload)).toMatchObject({
      ok: true,
      kind: 'sealed',
      moveInCode: 'move-in-code',
      homeHostPicoId: `pico:identity:${payload.claim.claimantIdentityKeyFingerprintHex}`,
      verifiedAt: at,
    });
  });

  // Signed honestly, for another host or another setup session.
  it.each([
    'hostSigningKeyFingerprintHex',
    'hostKeyAgreementKeyFingerprintHex',
    'hostSetupNonceHex',
  ] as const)('is refused when %s names another setup', (field) => {
    expect(read(payloadOf((claim) => { claim[field] = otherHex; })))
      .toEqual(refused(400, 'Pico Home claim is not bound to this setup session.'));
  });

  it.each<[string, Change, number, string]>([
    ['a claimant key in another role', (p) => { p.claimantIdentityKeyRecord.keyRole = 'device_signing'; },
      400, 'Pico Home claim requires a pico_identity claimant key.'],
    ['another claimant key', (p) => { p.claimantIdentityKeyRecord.publicKeyHex = otherHex; },
      400, 'Pico Home claimant identity fingerprint does not match the key record.'],
    ['a signing key in another role', (p) => { p.firstDeviceSigningKeyRecord.keyRole = 'pico_identity'; },
      400, 'Pico Home first-device signing fingerprint does not match the key record.'],
    ['another signing key', (p) => { p.firstDeviceSigningKeyRecord.publicKeyHex = otherHex; },
      400, 'Pico Home first-device signing fingerprint does not match the key record.'],
    ['another agreement key', (p) => { p.firstDeviceKeyAgreementKeyRecord.publicKeyHex = otherHex; },
      400, 'Pico Home first-device agreement fingerprint does not match the key record.'],
    ['a delegation by another issuer',
      (p) => { p.firstDeviceDelegation.record.issuerIdentityKeyFingerprintHex = otherHex; },
      400, 'Pico Home first-device delegation does not match the signed claim.'],
    ['a delegation with another id', (p) => { p.firstDeviceDelegation.record.delegationId = 'delegation_other'; },
      400, 'Pico Home first-device delegation does not match the signed claim.'],
    ['a delegation widened after signing',
      (p) => { p.firstDeviceDelegation.record.validUntil = '2040-01-01T00:00:00.000Z'; },
      400, 'Pico Home first-device lifecycle evidence is invalid.'],
    ['a claim changed after signing', (p) => { p.claim.moveInCode = 'another-code'; },
      401, 'Pico Home claim signature is invalid.'],
    ['a foreign claimant signature', (p) => { p.claimantSignatureHex = p.firstDeviceSignatureHex; },
      401, 'Pico Home claim signature is invalid.'],
    ['a foreign device co-signature', (p) => { p.firstDeviceSignatureHex = p.claimantSignatureHex; },
      401, 'Pico Home first-device co-signature is invalid.'],
    ['the retired v1 payload',
      (p) => { (p as { schema: string }).schema = picoHomeSealedClaimPayloadSchema; },
      400, 'Pico Home v1 claim payload is no longer accepted.'],
    ['a field nobody asked for', (p) => { Object.assign(p, { note: 'x' }); },
      400, 'Pico Home claim payload is invalid.'],
    ['more revocations than a device can have',
      (p) => { p.firstDeviceRevocations = Array(129).fill(null) as never; },
      400, 'Pico Home claim payload is invalid.'],
  ])('is refused with %s', (_name, change, statusCode, error) => {
    expect(tampered(change)).toEqual(refused(statusCode, error));
  });

  it.each([
    ['has run out', { validUntil: '2026-06-01T00:00:00.000Z' }],
    ['does not cover a session', { scopes: ['home_membership'] }],
  ])('is refused when the honest delegation %s', (_name, options) => {
    expect(read(payloadOf(undefined, options))).toEqual(refused(
      400, 'Pico Home first-device delegation is not active for surface_session at founding.',
    ));
  });
});

describe('the claim body', () => {
  const acceptance = {
    schema: picoHomeFoundingAcceptanceSchema,
    claimId: 'claim_0001',
    foundingId: 'founding_0001',
    claimantFoundingSignatureHex: 'ab'.repeat(64),
  };

  it('is one of two things and never both', () => {
    expect(readBody({ foundingAcceptance: acceptance }))
      .toEqual({ ok: true, kind: 'foundingAcceptance', acceptance });
    expect(readBody({ foundingAcceptance: acceptance, claimEnvelope: {} }))
      .toEqual(refused(400, 'foundingAcceptance cannot be combined with claim fields.'));
    expect(readBody({ claimEnvelope: {}, moveInCode: 'x' }))
      .toEqual(refused(400, 'claimEnvelope cannot be combined with other claim fields.'));
    expect(readBody({ moveInCode: 'x' }))
      .toEqual(refused(400, 'Pico Home claim requires a sealed claimEnvelope.'));
  });

  it('refuses an acceptance whose signature is not 64 bytes', () => {
    expect(readBody({ foundingAcceptance: { ...acceptance, claimantFoundingSignatureHex: 'ab' } }))
      .toEqual(refused(400, 'Pico Home founding acceptance is invalid.'));
  });

  // B142: an odd number of digits is not bytes, and 16,384 is the envelope's size.
  it.each([['an odd length', 'abc'], ['more than an envelope holds', 'ab'.repeat(8_193)]])(
    'refuses an envelope of %s before opening it', (_name, sealedClaimPayloadHex) => {
      expect(readBody({ claimEnvelope: { schema: picoHomeClaimEnvelopeSchema, sealedClaimPayloadHex } }))
        .toEqual(refused(400, 'Pico Home claim envelope is invalid.'));
    },
  );
});

describe('a pending Home claim', () => {
  it('binds the host answer and the founding to the claim, and starts both clocks', () => {
    const request = read(payloadOf());
    if (!request.ok || request.kind !== 'sealed') {
      throw new Error('fixture claim was refused');
    }
    const before = { wall: Date.now(), monotonic: performance.now() };
    const pending = createPendingPicoHomeClaim({ request, homeHostKeys, homeHostKeyStore });

    const { claimResponse, hostSignatureHex } = pending.claimResponse;
    expect(sodium.crypto_sign_verify_detached(
      Buffer.from(hostSignatureHex, 'hex'),
      buildPicoHomeClaimResponseSignatureInput(claimResponse),
      Buffer.from(homeHostKeys.publicBundle.signingPublicKeyHex, 'hex'),
    )).toBe(true);
    expect(claimResponse).toMatchObject({
      claimId: request.claim.claimId,
      claimantNonceHex: request.claim.claimantNonceHex,
      homeId: pending.founding.homeId,
      hostNonceHex: pending.founding.hostNonceHex,
      foundingRecordId: pending.founding.foundingId,
    });
    expect(pending.founding).toMatchObject({
      homeHostPicoIdentityFingerprintHex: request.claim.claimantIdentityKeyFingerprintHex,
      firstDeviceDelegationId: request.claim.firstDeviceDelegationId,
      foundedAt: at,
    });
    expect(pending.attempts).toBe(0);
    expect(pending.expiresAtMs).toBeGreaterThanOrEqual(before.wall + PENDING_HOME_CLAIM_TTL_MS);
    expect(pending.expiresAtMs).toBeLessThanOrEqual(Date.now() + PENDING_HOME_CLAIM_TTL_MS);
    expect(pending.startedAtMonotonicMs).toBeGreaterThanOrEqual(before.monotonic);
  });

  it('never gives two claims the same Home or nonce', () => {
    const request = read(payloadOf());
    if (!request.ok || request.kind !== 'sealed') {
      throw new Error('fixture claim was refused');
    }
    const [a, b] = [1, 2].map(() => createPendingPicoHomeClaim({ request, homeHostKeys, homeHostKeyStore }));
    expect(a!.founding.homeId).not.toBe(b!.founding.homeId);
    expect(a!.founding.foundingId).not.toBe(b!.founding.foundingId);
    expect(a!.founding.hostNonceHex).not.toBe(b!.founding.hostNonceHex);
  });
});

it('reports setup mode only while a code is waiting', () => {
  const unclaimed = { state: 'unclaimed' } as Parameters<typeof toPicoHomeClaimStateResponse>[0];
  expect(toPicoHomeClaimStateResponse(unclaimed, true).setupMode).toEqual({ active: true, moveInCodePending: true });
  expect(toPicoHomeClaimStateResponse(unclaimed, false).setupMode).toEqual({ active: false, moveInCodePending: false });
});
