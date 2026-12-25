import { hasExactKeys, isHexOfBytes } from '@pico/protocol/canonical-bytes';
import {
  picoHomeDomainReadGrantLifecycleRecordSchema,
  picoHomeDomainReadGrantRecordSchema,
  picoHomeMembershipCredentialSchema,
  picoHomeMembershipLifecycleRecordSchema,
  type PicoHomeDomainReadGrantLifecycleRecord,
  type PicoHomeDomainReadGrantRecord,
  type PicoHomeMembershipIssuerStatement,
  type PicoHomeMembershipLifecycleRecord,
  type PicoIdentityDelegationSignatureInput,
  type PicoIdentityKeyRecordSignatureInput,
  type PicoIdentityRevocationSignatureInput,
} from '@pico/protocol';
import type { PicoIdentitySignedDelegation, PicoIdentitySignedRevocation } from '@pico/identity';
import type { IdentitySessionProof } from './identity-session.js';
import { isNonEmptyString, isRecord, stringField } from './request-fields.js';

/**
 * Fremde signierte Aussagen einlesen: Schluessel, Delegationen, Widerrufe,
 * Mitgliedschaften, Lesefreigaben und der Nachweis einer Identitaetssitzung
 * (Reviewpaket P8, Befund B289).
 *
 * **Hier wird nur die Form geprueft, keine Signatur.** Was diese Leser
 * zurueckgeben, ist wohlgeformt und noch nicht wahr; ob es gilt, entscheiden
 * `home-membership.ts`, `domain-read-grant.ts` und `identity-session.ts`.
 * Woertlich aus `app.ts` umgezogen.
 */

export function parsePicoIdentityKeyRecord(source: unknown): PicoIdentityKeyRecordSignatureInput {
  if (!isRecord(source) || !hasExactKeys(source, ['suite', 'keyRole', 'publicKeyHex'])) {
    throw new Error('Pico Home claim payload is invalid.');
  }

  return {
    suite: stringField(source, 'suite'),
    keyRole: stringField(source, 'keyRole') as PicoIdentityKeyRecordSignatureInput['keyRole'],
    publicKeyHex: stringField(source, 'publicKeyHex'),
  };
}

export function parseSignedPicoIdentityDelegation(source: unknown): PicoIdentitySignedDelegation {
  if (!isRecord(source)
    || !hasExactKeys(source, ['record', 'signatureHex'])
    || !isRecord(source.record)
    || !isHexOfBytes(stringField(source, 'signatureHex'), 64)) {
    throw new Error('Pico identity delegation is invalid.');
  }

  return {
    record: source.record as unknown as PicoIdentityDelegationSignatureInput,
    signatureHex: stringField(source, 'signatureHex'),
  };
}

export function parseSignedPicoIdentityRevocation(source: unknown): PicoIdentitySignedRevocation {
  if (!isRecord(source)
    || !hasExactKeys(source, ['record', 'signatureHex'])
    || !isRecord(source.record)
    || !isHexOfBytes(stringField(source, 'signatureHex'), 64)) {
    throw new Error('Pico identity revocation is invalid.');
  }

  return {
    record: source.record as unknown as PicoIdentityRevocationSignatureInput,
    signatureHex: stringField(source, 'signatureHex'),
  };
}

/**
 * The intake shape: the Home Host Pico's issuer statement, without the
 * activation half this Home has not added yet and without a `createdAt` the
 * host stamps itself.
 */
export function parsePicoHomeMembershipIssuerStatement(source: unknown): PicoHomeMembershipIssuerStatement {
  if (!isRecord(source) || !hasExactKeys(source, ['schema', 'membership', 'issuerIdentityKeyRecord', 'issuerSignatureHex'])) {
    throw new Error('Pico Home membership credential is invalid.');
  }

  if (source.schema !== picoHomeMembershipCredentialSchema
    || !isRecord(source.membership)
    || !isRecord(source.issuerIdentityKeyRecord)
    || !isHexOfBytes(stringField(source, 'issuerSignatureHex'), 64)) {
    throw new Error('Pico Home membership credential is invalid.');
  }

  return {
    schema: picoHomeMembershipCredentialSchema,
    membership: source.membership as unknown as PicoHomeMembershipIssuerStatement['membership'],
    issuerIdentityKeyRecord: parsePicoIdentityKeyRecord(source.issuerIdentityKeyRecord),
    issuerSignatureHex: stringField(source, 'issuerSignatureHex'),
  };
}

/**
 * Der Satz, der eine Mitgliedschaft aendert (ADR 0080). `credentialId` muss
 * eine Zeichenkette sein, weil der Store sie nachschlaegt, *bevor* jemand die
 * Unterschrift prueft: ohne das war ein formloser Satz ein Serverfehler statt
 * einer Ablehnung (Befund B296).
 */
export function parsePicoHomeMembershipLifecycleRecord(source: unknown): PicoHomeMembershipLifecycleRecord {
  if (!isRecord(source)
    || !hasExactKeys(source, ['schema', 'lifecycle', 'issuerIdentityKeyRecord', 'issuerSignatureHex', 'createdAt'])
    || source.schema !== picoHomeMembershipLifecycleRecordSchema
    || !isRecord(source.lifecycle)
    || typeof source.lifecycle.credentialId !== 'string'
    || !isRecord(source.issuerIdentityKeyRecord)
    || !isHexOfBytes(stringField(source, 'issuerSignatureHex'), 64)
    || typeof source.createdAt !== 'string') {
    throw new Error('Pico Home membership lifecycle record is invalid.');
  }

  return {
    schema: picoHomeMembershipLifecycleRecordSchema,
    lifecycle: source.lifecycle as unknown as PicoHomeMembershipLifecycleRecord['lifecycle'],
    issuerIdentityKeyRecord: parsePicoIdentityKeyRecord(source.issuerIdentityKeyRecord),
    issuerSignatureHex: stringField(source, 'issuerSignatureHex'),
    createdAt: source.createdAt,
  };
}

export function parsePicoHomeDomainReadGrantStatement(
  source: unknown,
): Omit<PicoHomeDomainReadGrantRecord, 'createdAt'> {
  if (!isRecord(source)
    || !hasExactKeys(source, ['schema', 'grant', 'issuerIdentityKeyRecord', 'issuerSignatureHex'])
    || source.schema !== picoHomeDomainReadGrantRecordSchema
    || !isRecord(source.grant)
    || !isRecord(source.issuerIdentityKeyRecord)
    || !isHexOfBytes(stringField(source, 'issuerSignatureHex'), 64)) {
    throw new Error('Pico Home domain read grant is invalid.');
  }

  return {
    schema: picoHomeDomainReadGrantRecordSchema,
    grant: source.grant as unknown as PicoHomeDomainReadGrantRecord['grant'],
    issuerIdentityKeyRecord: parsePicoIdentityKeyRecord(source.issuerIdentityKeyRecord),
    issuerSignatureHex: stringField(source, 'issuerSignatureHex'),
  };
}

export function parsePicoHomeDomainReadGrantLifecycleStatement(
  source: unknown,
): Omit<PicoHomeDomainReadGrantLifecycleRecord, 'createdAt'> {
  if (!isRecord(source)
    || !hasExactKeys(source, ['schema', 'lifecycle', 'issuerIdentityKeyRecord', 'issuerSignatureHex'])
    || source.schema !== picoHomeDomainReadGrantLifecycleRecordSchema
    || !isRecord(source.lifecycle)
    // Looked up before the signature is checked, as above (B296).
    || typeof source.lifecycle.grantId !== 'string'
    || !isRecord(source.issuerIdentityKeyRecord)
    || !isHexOfBytes(stringField(source, 'issuerSignatureHex'), 64)) {
    throw new Error('Pico Home domain read-grant lifecycle statement is invalid.');
  }

  return {
    schema: picoHomeDomainReadGrantLifecycleRecordSchema,
    lifecycle: source.lifecycle as unknown as PicoHomeDomainReadGrantLifecycleRecord['lifecycle'],
    issuerIdentityKeyRecord: parsePicoIdentityKeyRecord(source.issuerIdentityKeyRecord),
    issuerSignatureHex: stringField(source, 'issuerSignatureHex'),
  };
}

export function parseIdentitySessionRequest(
  source: unknown,
): { challengeId: string; proof: IdentitySessionProof } {
  if (!isRecord(source)
    || !hasExactKeys(source, [
      'challengeId',
      'identityKeyRecord',
      'deviceSigningKeyRecord',
      'deviceKeyAgreementKeyRecord',
      'delegation',
      'revocations',
      'possessionSignatureHex',
    ])
    || !isNonEmptyString(source.challengeId, 256)
    || !isRecord(source.identityKeyRecord)
    || !isRecord(source.deviceSigningKeyRecord)
    || !isRecord(source.deviceKeyAgreementKeyRecord)
    || !isRecord(source.delegation)
    || !Array.isArray(source.revocations)
    || source.revocations.length > 128
    || !isHexOfBytes(stringField(source, 'possessionSignatureHex'), 64)) {
    throw new Error('Pico identity session request is invalid.');
  }

  return {
    challengeId: source.challengeId,
    proof: {
      identityKeyRecord: parsePicoIdentityKeyRecord(source.identityKeyRecord),
      deviceSigningKeyRecord: parsePicoIdentityKeyRecord(source.deviceSigningKeyRecord),
      deviceKeyAgreementKeyRecord: parsePicoIdentityKeyRecord(source.deviceKeyAgreementKeyRecord),
      delegation: parseSignedPicoIdentityDelegation(source.delegation),
      revocations: source.revocations.map(parseSignedPicoIdentityRevocation),
      possessionSignatureHex: stringField(source, 'possessionSignatureHex'),
    },
  };
}
