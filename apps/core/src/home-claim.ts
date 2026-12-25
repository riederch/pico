import {
  hasExactKeys,
  isAsciiToken,
  isCanonicalHex,
  isHexOfBytes,
} from '@pico/protocol/canonical-bytes';
import { randomBytes } from 'node:crypto';
import {
  buildPicoHomeClaimResponseSignatureInput,
  buildPicoHomeClaimSignatureInput,
  buildPicoHomeFoundingSignatureInput,
  picoHomeClaimEnvelopeSchema,
  picoHomeClaimResponseRecordSchema,
  picoHomeFoundingAcceptanceSchema,
  picoHomeSealedClaimPayloadSchema,
  picoHomeSealedClaimPayloadV2Schema,
  picoIdentitySuite,
  type PicoHomeClaimEnvelope,
  type PicoHomeClaimResponseRecord,
  type PicoHomeClaimResponseSignatureInput,
  type PicoHomeClaimSignatureInput,
  type PicoHomeClaimStateResponse,
  type PicoHomeFoundingAcceptance,
  type PicoHomeFoundingSignatureInput,
  type PicoHomeSealedClaimPayload,
  type PicoIdentityKeyRecordSignatureInput,
} from '@pico/protocol';
import {
  createVerifiedPicoIdentityLifecycleIndex,
  verifyPicoIdentityDetachedSignature,
  verifyPicoIdentityKeyRecordFingerprint,
  type PicoIdentitySignedDelegation,
  type PicoIdentitySignedRevocation,
} from '@pico/identity';
import sodium from 'libsodium-wrappers-sumo';
import type { PicoHomeClaimState } from './event-store.js';
import type { HomeHostKeyPairSet, HomeHostKeyStore } from './home-setup.js';
import { isRecord, stringField } from './request-fields.js';
import {
  parsePicoIdentityKeyRecord,
  parseSignedPicoIdentityDelegation,
  parseSignedPicoIdentityRevocation,
} from './signed-statements.js';

/**
 * Der Move-In: was ein Anspruch auf ein unbewohntes Home mitbringen muss
 * (ADR 0080, ADR 0108; Reviewpaket P8, Befund B289).
 *
 * Eine Vertrauensgrenze, ein Modul: der versiegelte Umschlag, seine Bindung an
 * genau diese Einrichtung, beide Unterschriften und der schwebende Anspruch,
 * der daraus entsteht. Woertlich aus `app.ts` umgezogen; der Zustand der
 * Zeremonie und ihr Ende liegen in `home-claim-ceremony.ts` (B292).
 */

// A pending claim holds Setup Mode open after the Move-In Code was consumed, so
// it must expire on its own and must not be retryable without limit. Both cases
// return the host to Setup Mode with a fresh Move-In Code instead of leaving a
// claimable Home wedged until the process is restarted (ADR 0080 M2).
export const PENDING_HOME_CLAIM_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_HOME_CLAIM_ATTEMPTS = 10;

interface PicoHomeClaimRequestContext {
  homeHostKeyStore: HomeHostKeyStore;
  homeHostKeys: HomeHostKeyPairSet;
  homeSetupNonceHex: string;
  at: string;
}

type ParsedPicoHomeClaimRequest =
  | {
    ok: true;
    kind: 'sealed';
    moveInCode: unknown;
    homeHostPicoId: string;
    claim: PicoHomeClaimSignatureInput;
    claimantIdentityKeyRecord: PicoIdentityKeyRecordSignatureInput;
    claimantSignatureHex: string;
    firstDeviceSigningKeyRecord: PicoIdentityKeyRecordSignatureInput;
    firstDeviceKeyAgreementKeyRecord: PicoIdentityKeyRecordSignatureInput;
    firstDeviceDelegation: PicoIdentitySignedDelegation;
    firstDeviceRevocations: PicoIdentitySignedRevocation[];
    firstDeviceSignatureHex: string;
    verifiedAt: string;
  }
  | {
    ok: true;
    kind: 'foundingAcceptance';
    acceptance: PicoHomeFoundingAcceptance;
  }
  | {
    ok: false;
    statusCode: number;
    error: string;
  };

export interface PendingPicoHomeClaim {
  homeHostPicoId: string;
  claim: PicoHomeClaimSignatureInput;
  claimantIdentityKeyRecord: PicoIdentityKeyRecordSignatureInput;
  claimantSignatureHex: string;
  firstDeviceSigningKeyRecord: PicoIdentityKeyRecordSignatureInput;
  firstDeviceKeyAgreementKeyRecord: PicoIdentityKeyRecordSignatureInput;
  firstDeviceDelegation: PicoIdentitySignedDelegation;
  firstDeviceRevocations: PicoIdentitySignedRevocation[];
  firstDeviceSignatureHex: string;
  claimResponse: PicoHomeClaimResponseRecord;
  founding: PicoHomeFoundingSignatureInput;
  createdAt: string;
  expiresAtMs: number;
  /**
   * ADR 0120 N1. A pending claim is an exposure window - it bounds a ceremony
   * holding a consumed Move-In Code and a setup nonce - so it ends at the
   * earliest instant either clock allows.
   */
  startedAtMonotonicMs: number;
  attempts: number;
}

type ParsedSealedPicoHomeClaimRequest = Extract<ParsedPicoHomeClaimRequest, { ok: true; kind: 'sealed' }>;

export function toPicoHomeClaimStateResponse(
  state: PicoHomeClaimState,
  moveInCodePending: boolean,
): PicoHomeClaimStateResponse {
  const setupMode = {
    active: state.state === 'unclaimed' && moveInCodePending,
    moveInCodePending,
  };

  if (state.state === 'unclaimed') {
    return {
      state: 'unclaimed',
      setupMode,
    };
  }

  return {
    state: 'claimed',
    setupMode,
    ...(state.homeId === null ? {} : { homeId: state.homeId }),
    homeHostPicoId: state.hostAdminPicoId,
    ...(state.hostSigningKeyFingerprintHex === null ? {} : { hostSigningKeyFingerprintHex: state.hostSigningKeyFingerprintHex }),
    ...(state.hostKeyAgreementKeyFingerprintHex === null ? {} : { hostKeyAgreementKeyFingerprintHex: state.hostKeyAgreementKeyFingerprintHex }),
    claimedAt: state.claimedAt,
  };
}

export function readPicoHomeClaimRequest(
  body: Record<string, unknown>,
  context: PicoHomeClaimRequestContext,
): ParsedPicoHomeClaimRequest {
  if ('foundingAcceptance' in body) {
    if (!hasExactKeys(body, ['foundingAcceptance'])) {
      return {
        ok: false,
        statusCode: 400,
        error: 'foundingAcceptance cannot be combined with claim fields.',
      };
    }

    try {
      return { ok: true, kind: 'foundingAcceptance', acceptance: parsePicoHomeFoundingAcceptance(body.foundingAcceptance) };
    } catch (error) {
      return { ok: false, statusCode: 400, error: (error as Error).message };
    }
  }

  if (!('claimEnvelope' in body)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Pico Home claim requires a sealed claimEnvelope.',
    };
  }

  if (!hasExactKeys(body, ['claimEnvelope'])) {
    return {
      ok: false,
      statusCode: 400,
      error: 'claimEnvelope cannot be combined with other claim fields.',
    };
  }

  return readSealedPicoHomeClaimRequest(body.claimEnvelope, context);
}

function readSealedPicoHomeClaimRequest(
  claimEnvelope: unknown,
  context: PicoHomeClaimRequestContext,
): ParsedPicoHomeClaimRequest {
  let envelope: PicoHomeClaimEnvelope;
  let payload: PicoHomeSealedClaimPayload;

  try {
    envelope = parsePicoHomeClaimEnvelope(claimEnvelope);
    payload = parsePicoHomeSealedClaimPayload(
      context.homeHostKeyStore.openSealedClaimPayload(sodium, envelope.sealedClaimPayloadHex),
    );
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      error: (error as Error).message,
    };
  }

  const claim = payload.claim;
  const host = context.homeHostKeys.publicBundle;
  if (
    claim.suite !== picoIdentitySuite
    || claim.hostSigningKeyFingerprintHex !== host.signingKeyFingerprintHex
    || claim.hostKeyAgreementKeyFingerprintHex !== host.keyAgreementKeyFingerprintHex
    || claim.hostSetupNonceHex !== context.homeSetupNonceHex
  ) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Pico Home claim is not bound to this setup session.',
    };
  }

  if (
    payload.claimantIdentityKeyRecord.suite !== picoIdentitySuite
    || payload.claimantIdentityKeyRecord.keyRole !== 'pico_identity'
  ) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Pico Home claim requires a pico_identity claimant key.',
    };
  }

  try {
    if (!verifyPicoIdentityKeyRecordFingerprint(sodium, {
      keyRecord: payload.claimantIdentityKeyRecord,
      expectedFingerprintHex: claim.claimantIdentityKeyFingerprintHex,
    })) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Pico Home claimant identity fingerprint does not match the key record.',
      };
    }

    if (payload.firstDeviceSigningKeyRecord.suite !== picoIdentitySuite
      || payload.firstDeviceSigningKeyRecord.keyRole !== 'device_signing'
      || !verifyPicoIdentityKeyRecordFingerprint(sodium, {
        keyRecord: payload.firstDeviceSigningKeyRecord,
        expectedFingerprintHex: claim.firstDeviceSigningKeyFingerprintHex,
      })) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Pico Home first-device signing fingerprint does not match the key record.',
      };
    }

    if (payload.firstDeviceKeyAgreementKeyRecord.suite !== picoIdentitySuite
      || payload.firstDeviceKeyAgreementKeyRecord.keyRole !== 'device_key_agreement'
      || !verifyPicoIdentityKeyRecordFingerprint(sodium, {
        keyRecord: payload.firstDeviceKeyAgreementKeyRecord,
        expectedFingerprintHex: claim.firstDeviceKeyAgreementKeyFingerprintHex,
      })) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Pico Home first-device agreement fingerprint does not match the key record.',
      };
    }

    const delegation = payload.firstDeviceDelegation.record;
    if (delegation.delegationId !== claim.firstDeviceDelegationId
      || delegation.issuerIdentityKeyFingerprintHex
        !== claim.claimantIdentityKeyFingerprintHex
      || delegation.subjectSigningKeyFingerprintHex
        !== claim.firstDeviceSigningKeyFingerprintHex
      || delegation.subjectKeyAgreementKeyFingerprintHex
        !== claim.firstDeviceKeyAgreementKeyFingerprintHex) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Pico Home first-device delegation does not match the signed claim.',
      };
    }

    let lifecycle;
    try {
      lifecycle = createVerifiedPicoIdentityLifecycleIndex(sodium, {
        issuerIdentityKeyRecord: payload.claimantIdentityKeyRecord,
        signedDelegations: [payload.firstDeviceDelegation],
        signedRevocations: payload.firstDeviceRevocations,
      });
    } catch {
      return {
        ok: false,
        statusCode: 400,
        error: 'Pico Home first-device lifecycle evidence is invalid.',
      };
    }
    if (lifecycle.lookupDelegation(claim.firstDeviceDelegationId, {
      at: context.at,
      requiredScopes: ['surface_session'],
    }).status !== 'active') {
      return {
        ok: false,
        statusCode: 400,
        error: 'Pico Home first-device delegation is not active for surface_session at founding.',
      };
    }

    if (!verifyPicoIdentityDetachedSignature(sodium, {
      publicKeyHex: payload.claimantIdentityKeyRecord.publicKeyHex,
      signatureInput: buildPicoHomeClaimSignatureInput(claim),
      signatureHex: payload.claimantSignatureHex,
    })) {
      return {
        ok: false,
        statusCode: 401,
        error: 'Pico Home claim signature is invalid.',
      };
    }

    if (!verifyPicoIdentityDetachedSignature(sodium, {
      publicKeyHex: payload.firstDeviceSigningKeyRecord.publicKeyHex,
      signatureInput: buildPicoHomeClaimSignatureInput(claim),
      signatureHex: payload.firstDeviceSignatureHex,
    })) {
      return {
        ok: false,
        statusCode: 401,
        error: 'Pico Home first-device co-signature is invalid.',
      };
    }
  } catch {
    return {
      ok: false,
      statusCode: 400,
      error: 'Pico Home claim payload is invalid.',
    };
  }

  return {
    ok: true,
    kind: 'sealed',
    moveInCode: claim.moveInCode,
    homeHostPicoId: `pico:identity:${claim.claimantIdentityKeyFingerprintHex}`,
    claim,
    claimantIdentityKeyRecord: payload.claimantIdentityKeyRecord,
    claimantSignatureHex: payload.claimantSignatureHex,
    firstDeviceSigningKeyRecord: payload.firstDeviceSigningKeyRecord,
    firstDeviceKeyAgreementKeyRecord: payload.firstDeviceKeyAgreementKeyRecord,
    firstDeviceDelegation: payload.firstDeviceDelegation,
    firstDeviceRevocations: payload.firstDeviceRevocations,
    firstDeviceSignatureHex: payload.firstDeviceSignatureHex,
    verifiedAt: context.at,
  };
}

function createHomeId(): string {
  return `home_${randomBytes(16).toString('hex')}`;
}

function createFoundingId(): string {
  return `founding_${randomBytes(16).toString('hex')}`;
}

export function createPendingPicoHomeClaim(params: {
  request: ParsedSealedPicoHomeClaimRequest;
  homeHostKeys: HomeHostKeyPairSet;
  homeHostKeyStore: HomeHostKeyStore;
}): PendingPicoHomeClaim {
  const homeId = createHomeId();
  const hostNonceHex = randomBytes(32).toString('hex');
  const foundingId = createFoundingId();
  const createdAt = params.request.verifiedAt;
  const claimResponse: PicoHomeClaimResponseSignatureInput = {
    suite: picoIdentitySuite,
    claimId: params.request.claim.claimId,
    homeId,
    hostSigningKeyFingerprintHex: params.homeHostKeys.publicBundle.signingKeyFingerprintHex,
    hostKeyAgreementKeyFingerprintHex: params.homeHostKeys.publicBundle.keyAgreementKeyFingerprintHex,
    claimantIdentityKeyFingerprintHex: params.request.claim.claimantIdentityKeyFingerprintHex,
    claimantNonceHex: params.request.claim.claimantNonceHex,
    hostNonceHex,
    foundingRecordId: foundingId,
  };
  const claimResponseRecord: PicoHomeClaimResponseRecord = {
    schema: picoHomeClaimResponseRecordSchema,
    claimResponse,
    hostSignatureHex: params.homeHostKeyStore.signWithHostSigningKey(
      sodium,
      buildPicoHomeClaimResponseSignatureInput(claimResponse),
    ),
  };
  const founding: PicoHomeFoundingSignatureInput = {
    suite: picoIdentitySuite,
    foundingId,
    homeId,
    hostSigningKeyFingerprintHex: params.homeHostKeys.publicBundle.signingKeyFingerprintHex,
    hostKeyAgreementKeyFingerprintHex: params.homeHostKeys.publicBundle.keyAgreementKeyFingerprintHex,
    homeHostPicoIdentityFingerprintHex: params.request.claim.claimantIdentityKeyFingerprintHex,
    firstDeviceSigningKeyFingerprintHex:
      params.request.claim.firstDeviceSigningKeyFingerprintHex,
    firstDeviceKeyAgreementKeyFingerprintHex:
      params.request.claim.firstDeviceKeyAgreementKeyFingerprintHex,
    firstDeviceDelegationId: params.request.claim.firstDeviceDelegationId,
    claimantNonceHex: params.request.claim.claimantNonceHex,
    hostNonceHex,
    foundedAt: createdAt,
    lifecycleOrder: 'seq:0000000000000001',
  };

  // Fail here if a future edit drifts from the M1 canonical field contract.
  buildPicoHomeFoundingSignatureInput(founding);

  return {
    homeHostPicoId: params.request.homeHostPicoId,
    claim: params.request.claim,
    claimantIdentityKeyRecord: params.request.claimantIdentityKeyRecord,
    claimantSignatureHex: params.request.claimantSignatureHex,
    firstDeviceSigningKeyRecord: params.request.firstDeviceSigningKeyRecord,
    firstDeviceKeyAgreementKeyRecord: params.request.firstDeviceKeyAgreementKeyRecord,
    firstDeviceDelegation: params.request.firstDeviceDelegation,
    firstDeviceRevocations: params.request.firstDeviceRevocations,
    firstDeviceSignatureHex: params.request.firstDeviceSignatureHex,
    claimResponse: claimResponseRecord,
    founding,
    createdAt,
    expiresAtMs: Date.now() + PENDING_HOME_CLAIM_TTL_MS,
    startedAtMonotonicMs: performance.now(),
    attempts: 0,
  };
}

function parsePicoHomeFoundingAcceptance(source: unknown): PicoHomeFoundingAcceptance {
  if (!isRecord(source) || !hasExactKeys(source, ['schema', 'claimId', 'foundingId', 'claimantFoundingSignatureHex'])) {
    throw new Error('Pico Home founding acceptance is invalid.');
  }

  const acceptance = {
    schema: stringField(source, 'schema', 'Pico Home founding acceptance is invalid.'),
    claimId: stringField(source, 'claimId', 'Pico Home founding acceptance is invalid.'),
    foundingId: stringField(source, 'foundingId', 'Pico Home founding acceptance is invalid.'),
    claimantFoundingSignatureHex: stringField(source, 'claimantFoundingSignatureHex', 'Pico Home founding acceptance is invalid.'),
  };

  if (
    acceptance.schema !== picoHomeFoundingAcceptanceSchema
    || !isAsciiToken(acceptance.claimId, 256)
    || !isAsciiToken(acceptance.foundingId, 256)
    || !isHexOfBytes(acceptance.claimantFoundingSignatureHex, 64)
  ) {
    throw new Error('Pico Home founding acceptance is invalid.');
  }

  return {
    schema: picoHomeFoundingAcceptanceSchema,
    claimId: acceptance.claimId,
    foundingId: acceptance.foundingId,
    claimantFoundingSignatureHex: acceptance.claimantFoundingSignatureHex,
  };
}

function parsePicoHomeClaimEnvelope(source: unknown): PicoHomeClaimEnvelope {
  if (!isRecord(source) || !hasExactKeys(source, ['schema', 'sealedClaimPayloadHex'])) {
    throw new Error('Pico Home claim envelope is invalid.');
  }

  const envelope = {
    schema: stringField(source, 'schema', 'Pico Home claim envelope is invalid.'),
    sealedClaimPayloadHex: stringField(source, 'sealedClaimPayloadHex', 'Pico Home claim envelope is invalid.'),
  };

  // Befund B142. Bis hierher liess das Muster eine *ungerade* Laenge durch,
  // und ein Hexwert ungerader Laenge sind keine Bytes. Er fiel erst beim
  // Entsiegeln, mit einer Meldung ueber Schluesselmaterial statt ueber den
  // Umschlag. Die Obergrenze bleibt, sie ist die Groesse des Umschlags.
  if (envelope.schema !== picoHomeClaimEnvelopeSchema
    || !isCanonicalHex(envelope.sealedClaimPayloadHex)
    || envelope.sealedClaimPayloadHex.length > 16_384) {
    throw new Error('Pico Home claim envelope is invalid.');
  }

  return {
    schema: picoHomeClaimEnvelopeSchema,
    sealedClaimPayloadHex: envelope.sealedClaimPayloadHex,
  };
}

function parsePicoHomeSealedClaimPayload(serialized: string): PicoHomeSealedClaimPayload {
  let source: unknown;
  try {
    source = JSON.parse(serialized);
  } catch {
    throw new Error('Pico Home claim payload is invalid.');
  }

  if (isRecord(source) && source.schema === picoHomeSealedClaimPayloadSchema) {
    throw new Error('Pico Home v1 claim payload is no longer accepted.');
  }

  if (!isRecord(source) || !hasExactKeys(source, [
    'schema',
    'claim',
    'claimantIdentityKeyRecord',
    'firstDeviceSigningKeyRecord',
    'firstDeviceKeyAgreementKeyRecord',
    'firstDeviceDelegation',
    'firstDeviceRevocations',
    'claimantSignatureHex',
    'firstDeviceSignatureHex',
  ])) {
    throw new Error('Pico Home claim payload is invalid.');
  }

  const payload = {
    schema: stringField(source, 'schema'),
    claim: parsePicoHomeClaim(source.claim),
    claimantIdentityKeyRecord: parsePicoIdentityKeyRecord(source.claimantIdentityKeyRecord),
    firstDeviceSigningKeyRecord: parsePicoIdentityKeyRecord(source.firstDeviceSigningKeyRecord),
    firstDeviceKeyAgreementKeyRecord:
      parsePicoIdentityKeyRecord(source.firstDeviceKeyAgreementKeyRecord),
    firstDeviceDelegation: parseSignedPicoIdentityDelegation(source.firstDeviceDelegation),
    firstDeviceRevocations: Array.isArray(source.firstDeviceRevocations)
      && source.firstDeviceRevocations.length <= 128
      ? source.firstDeviceRevocations.map(parseSignedPicoIdentityRevocation)
      : undefined,
    claimantSignatureHex: stringField(source, 'claimantSignatureHex'),
    firstDeviceSignatureHex: stringField(source, 'firstDeviceSignatureHex'),
  };

  if (payload.schema !== picoHomeSealedClaimPayloadV2Schema
    || payload.firstDeviceRevocations === undefined
    || !isHexOfBytes(payload.claimantSignatureHex, 64)
    || !isHexOfBytes(payload.firstDeviceSignatureHex, 64)) {
    throw new Error('Pico Home claim payload is invalid.');
  }

  return {
    schema: picoHomeSealedClaimPayloadV2Schema,
    claim: payload.claim,
    claimantIdentityKeyRecord: payload.claimantIdentityKeyRecord,
    firstDeviceSigningKeyRecord: payload.firstDeviceSigningKeyRecord,
    firstDeviceKeyAgreementKeyRecord: payload.firstDeviceKeyAgreementKeyRecord,
    firstDeviceDelegation: payload.firstDeviceDelegation,
    firstDeviceRevocations: payload.firstDeviceRevocations,
    claimantSignatureHex: payload.claimantSignatureHex,
    firstDeviceSignatureHex: payload.firstDeviceSignatureHex,
  };
}

function parsePicoHomeClaim(source: unknown): PicoHomeClaimSignatureInput {
  if (!isRecord(source) || !hasExactKeys(source, [
    'suite',
    'claimId',
    'hostSigningKeyFingerprintHex',
    'hostKeyAgreementKeyFingerprintHex',
    'moveInCode',
    'claimantIdentityKeyFingerprintHex',
    'claimantNonceHex',
    'hostSetupNonceHex',
    'firstDeviceDelegationId',
    'firstDeviceSigningKeyFingerprintHex',
    'firstDeviceKeyAgreementKeyFingerprintHex',
  ])) {
    throw new Error('Pico Home claim payload is invalid.');
  }

  const claim: PicoHomeClaimSignatureInput = {
    suite: stringField(source, 'suite'),
    claimId: stringField(source, 'claimId'),
    hostSigningKeyFingerprintHex: stringField(source, 'hostSigningKeyFingerprintHex'),
    hostKeyAgreementKeyFingerprintHex: stringField(source, 'hostKeyAgreementKeyFingerprintHex'),
    moveInCode: stringField(source, 'moveInCode'),
    claimantIdentityKeyFingerprintHex: stringField(source, 'claimantIdentityKeyFingerprintHex'),
    claimantNonceHex: stringField(source, 'claimantNonceHex'),
    hostSetupNonceHex: stringField(source, 'hostSetupNonceHex'),
    firstDeviceDelegationId: stringField(source, 'firstDeviceDelegationId'),
    firstDeviceSigningKeyFingerprintHex:
      stringField(source, 'firstDeviceSigningKeyFingerprintHex'),
    firstDeviceKeyAgreementKeyFingerprintHex:
      stringField(source, 'firstDeviceKeyAgreementKeyFingerprintHex'),
  };

  buildPicoHomeClaimSignatureInput(claim);
  return claim;
}
