import {
  picoHomeDomainReadGrantLifecycleRecordSchema,
  picoHomeDomainReadGrantRecordSchema,
  picoHomeMembershipCredentialSchema,
  picoIdentitySuite,
} from '@pico/protocol';
import { describe, expect, it } from 'vitest';
import {
  parseIdentitySessionRequest,
  parsePicoHomeDomainReadGrantLifecycleStatement,
  parsePicoHomeDomainReadGrantStatement,
  parsePicoHomeMembershipIssuerStatement,
  parsePicoIdentityKeyRecord,
  parseSignedPicoIdentityDelegation,
  parseSignedPicoIdentityRevocation,
} from './signed-statements.js';

const signature = 'ab'.repeat(64);
const key = { suite: picoIdentitySuite, keyRole: 'pico_identity', publicKeyHex: 'cd'.repeat(32) };
const signed = { record: { any: 'thing' }, signatureHex: signature };
const issued = { issuerIdentityKeyRecord: key, issuerSignatureHex: signature };
const session = {
  challengeId: 'challenge_0001',
  identityKeyRecord: key,
  deviceSigningKeyRecord: key,
  deviceKeyAgreementKeyRecord: key,
  delegation: signed,
  revocations: [signed],
  possessionSignatureHex: signature,
};

type Reader = (source: unknown) => unknown;
const readers: [string, Reader, Record<string, unknown>, string | undefined, string][] = [
  ['membership', parsePicoHomeMembershipIssuerStatement,
    { schema: picoHomeMembershipCredentialSchema, membership: {}, ...issued }, 'issuerSignatureHex',
    'Pico Home membership credential is invalid.'],
  ['read grant', parsePicoHomeDomainReadGrantStatement,
    { schema: picoHomeDomainReadGrantRecordSchema, grant: {}, ...issued }, 'issuerSignatureHex',
    'Pico Home domain read grant is invalid.'],
  ['read-grant lifecycle', parsePicoHomeDomainReadGrantLifecycleStatement,
    { schema: picoHomeDomainReadGrantLifecycleRecordSchema, lifecycle: {}, ...issued }, 'issuerSignatureHex',
    'Pico Home domain read-grant lifecycle statement is invalid.'],
  ['delegation', parseSignedPicoIdentityDelegation, signed, 'signatureHex', 'Pico identity delegation is invalid.'],
  ['revocation', parseSignedPicoIdentityRevocation, signed, 'signatureHex', 'Pico identity revocation is invalid.'],
  ['session request', parseIdentitySessionRequest, session, 'possessionSignatureHex',
    'Pico identity session request is invalid.'],
  ['key record', parsePicoIdentityKeyRecord, key, undefined, 'Pico Home claim payload is invalid.'],
];

describe.each(readers)('reading a foreign %s', (_name, read, valid, signatureField, error) => {
  it('takes the exact shape', () => {
    expect(() => read(valid)).not.toThrow();
  });

  it('refuses what is not a record', () => {
    for (const source of [null, undefined, 'text', [valid]]) {
      expect(() => read(source)).toThrow(error);
    }
  });

  it('refuses a field too many and any field too few', () => {
    expect(() => read({ ...valid, createdAt: '2026-12-24T12:00:00.000Z' })).toThrow(error);
    for (const field of Object.keys(valid)) {
      const { [field]: _dropped, ...rest } = valid;
      expect(() => read(rest), field).toThrow(error);
    }
  });

  it('refuses another schema or a signature that is not 64 bytes', () => {
    if ('schema' in valid) {
      expect(() => read({ ...valid, schema: 'pico.other.v1' })).toThrow(error);
    }
    if (signatureField !== undefined) {
      expect(() => read({ ...valid, [signatureField]: 'ab'.repeat(63) })).toThrow(error);
      expect(() => read({ ...valid, [signatureField]: 'zz'.repeat(64) })).toThrow(error);
    }
  });
});

it('bounds the revocations a session request may carry', () => {
  const carrying = (count: number) => () => parseIdentitySessionRequest({
    ...session, revocations: Array.from({ length: count }, () => signed),
  });
  expect(carrying(128)).not.toThrow();
  expect(carrying(129)).toThrow('Pico identity session request is invalid.');
});
