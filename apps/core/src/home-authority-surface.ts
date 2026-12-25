import { hasExactKeys } from '@pico/protocol/canonical-bytes';
import {
  buildPicoHomeMembershipSignatureInput,
  buildPicoIdentityReaderKeyFreshnessSignatureInput,
  picoIdentityReaderKeyFreshnessCheckpointSchema,
  type PicoHomeDomainReadGrantLifecycleRecord,
  type PicoHomeDomainReadGrantRecord,
  type PicoHomeMembershipCredential,
  type PicoHomeMembershipIssuerStatement,
  type PicoHomeMembershipLifecycleRecord,
  type PicoIdentityReaderKeyFreshnessCheckpoint,
  type PicoIdentityReaderKeyFreshnessSignatureInput,
} from '@pico/protocol';
import type { FastifyInstance } from 'fastify';
import sodium from 'libsodium-wrappers-sumo';
import type { EventStore } from './event-store.js';
import {
  sendNoStore,
  type AppendServerEvent,
  type FoundationOperationResult,
} from './foundation-response.js';
import { toPicoHomeClaimStateResponse } from './home-claim.js';
import { verifyPicoHomeMembershipAuthority } from './home-membership.js';
import type { HomeHostKeyPairSet, HomeHostKeyStore } from './home-setup.js';
import type { createReaderCustodyOperations } from './reader-custody-surface.js';
import type { PicoIdentityReaderKeyFreshnessInbox } from './reader-key-freshness-inbox.js';
import { isRecord } from './request-fields.js';
import {
  parsePicoHomeDomainReadGrantLifecycleStatement,
  parsePicoHomeDomainReadGrantStatement,
  parsePicoHomeMembershipIssuerStatement,
  parsePicoHomeMembershipLifecycleRecord,
} from './signed-statements.js';

/**
 * Wer in diesem Home wohnt und wer darin lesen darf, soweit es jemand
 * unterschrieben hat (ADR 0080, ADR 0082, ADR 0089, ADR 0130; Reviewpaket P8,
 * Befund B295).
 *
 * **Nichts hier verleiht eine Befugnis.** Jeder Vorgang nimmt eine fremde
 * Unterschrift entgegen, laesst sie pruefen und traegt sie ein; der Mensch, der
 * sie ueberbringt, ist nur der Bote. Zwei Tueren fuehren zu denselben
 * Vorgaengen: die Foundation-Routen und die zwei Sammelrufe von Pico Link. Wer
 * durch welche darf, entscheidet weiter `app.ts`. Woertlich von dort umgezogen.
 */
export function createHomeAuthorityOperations({
  store,
  homeHostKeyStore,
  currentHomeHostKeys,
  freshnessInbox,
  readerCustody,
  readerCustodyOperations,
  moveInCodePending,
  appendServerEvent,
  reconcileShareEnvelopes,
}: {
  store: EventStore;
  homeHostKeyStore: HomeHostKeyStore;
  /** A function: claiming, rotating and resetting a Home each change the answer. */
  currentHomeHostKeys: () => HomeHostKeyPairSet | undefined;
  freshnessInbox: PicoIdentityReaderKeyFreshnessInbox;
  readerCustody: ReturnType<EventStore['readerCustody']>;
  readerCustodyOperations: ReturnType<typeof createReaderCustodyOperations>;
  moveInCodePending: () => boolean;
  appendServerEvent: AppendServerEvent;
  reconcileShareEnvelopes: () => void;
}) {
  const {
    recordReaderCustodyWriterGrant,
    recordReaderCustodyDomain,
    recordReaderCustodyReaderGrant,
    recordReaderCustodyReaderGrantLifecycle,
    discardReaderCustodyDomain,
    recordReaderCustodyKekRotation,
  } = readerCustodyOperations;

  function recordHomeMembership(body: unknown): FoundationOperationResult {
    const homeHostKeys = currentHomeHostKeys();
    if (homeHostKeys === undefined) {
      return { statusCode: 409, body: { error: 'Pico Home host keys are unavailable.' } };
    }

    const foundingRecord = store.picoHomeFoundingRecord();
    if (foundingRecord === undefined) {
      return { statusCode: 409, body: { error: 'no_founding_record' } };
    }

    let issuerStatement: PicoHomeMembershipIssuerStatement;
    try {
      issuerStatement = parsePicoHomeMembershipIssuerStatement(body);
    } catch (error) {
      return { statusCode: 400, body: { error: (error as Error).message } };
    }

    const authority = verifyPicoHomeMembershipAuthority(sodium, {
      credential: issuerStatement,
      foundingRecord,
    });
    if (!authority.ok) {
      return {
        statusCode: membershipFailureStatus(authority.reason),
        body: { error: authority.reason },
      };
    }

    const credential: PicoHomeMembershipCredential = {
      ...issuerStatement,
      hostActivationSignatureHex: homeHostKeyStore.signWithHostSigningKey(
        sodium,
        buildPicoHomeMembershipSignatureInput(issuerStatement.membership),
      ),
      createdAt: new Date().toISOString(),
    };
    const recorded = store.recordPicoHomeMembershipCredential({
      sodium,
      credential,
      hostSigningPublicKeyHex: homeHostKeys.publicBundle.signingPublicKeyHex,
    });
    if (!recorded.ok) {
      return {
        statusCode: membershipFailureStatus(recorded.reason),
        body: { error: recorded.reason },
      };
    }

    appendServerEvent('home.membership_recorded', {
      credentialId: recorded.membership.sourceRef,
      subjectPicoIdentityFingerprintHex: recorded.membership.picoIdentityFingerprintHex,
      status: recorded.membership.status,
    });
    return {
      statusCode: 201,
      body: { membership: recorded.membership as unknown as Record<string, unknown> },
    };
  }

  function publishReaderKeyFreshnessCheckpoint(body: unknown): FoundationOperationResult {
    if (!isRecord(body)
      || body.schema !== picoIdentityReaderKeyFreshnessCheckpointSchema
      || !isRecord(body.checkpoint)
      || !isRecord(body.issuerIdentityKeyRecord)
      || typeof body.issuerSignatureHex !== 'string') {
      return {
        statusCode: 400,
        body: { error: 'Invalid reader-key freshness checkpoint.' },
      };
    }

    try {
      buildPicoIdentityReaderKeyFreshnessSignatureInput(
        body.checkpoint as unknown as PicoIdentityReaderKeyFreshnessSignatureInput,
      );
    } catch {
      return {
        statusCode: 400,
        body: { error: 'Invalid reader-key freshness checkpoint.' },
      };
    }

    freshnessInbox.publish(body as unknown as PicoIdentityReaderKeyFreshnessCheckpoint);
    return { statusCode: 202, body: { accepted: true } };
  }

  /**
   * ADR 0080's lifecycle statement, shared by the Foundation route and the
   * Link relay.
   *
   * It was the route's own body until ADR 0130 E5 went looking for how a
   * person ends a membership from their own device and found there was no
   * way: `home.authority.submit` carried the credential and not the statement
   * that ends it. One implementation, two doors - a second copy behind the
   * Link path would be a second set of rules about who may remove somebody.
   */
  function recordHomeMembershipLifecycle(body: unknown): FoundationOperationResult {
    let record: PicoHomeMembershipLifecycleRecord;
    try {
      record = parsePicoHomeMembershipLifecycleRecord(body);
    } catch (error) {
      return { statusCode: 400, body: { error: (error as Error).message } };
    }
    const recorded = store.recordPicoHomeMembershipLifecycle({ sodium, record });

    if (!recorded.ok) {
      return {
        statusCode: membershipFailureStatus(recorded.reason),
        body: { error: recorded.reason },
      };
    }

    appendServerEvent('home.membership_changed', {
      credentialId: recorded.membership.sourceRef,
      lifecycleId: record.lifecycle.lifecycleId,
      subjectPicoIdentityFingerprintHex: recorded.membership.picoIdentityFingerprintHex,
      status: recorded.membership.status,
    });
    if (recorded.membership.status !== 'active') {
      reconcileShareEnvelopes();
    }

    return {
      statusCode: 200,
      body: { membership: recorded.membership as unknown as Record<string, unknown> },
    };
  }

  async function executeHomeAuthoritySubmit(
    args: Record<string, unknown>,
  ): Promise<FoundationOperationResult> {
    if (typeof args.resource !== 'string'
      || !isRecord(args.record)
      || !hasExactKeys(args, ['resource', 'record'])) {
      return { statusCode: 400, body: { error: 'invalid_authority_submit_arguments' } };
    }

    switch (args.resource) {
      case 'membership':
        return recordHomeMembership(args.record);
      /**
       * ADR 0130 E5's first finding: a membership could be given from a
       * person's own device and never ended from one. The Foundation route
       * has existed since ADR 0080; over Link there was no way to reach it,
       * so somebody could be let in and not let out.
       */
      case 'membership_lifecycle':
        return recordHomeMembershipLifecycle(args.record);
      case 'reader_key_freshness_checkpoint':
        return publishReaderKeyFreshnessCheckpoint(args.record);
      case 'reader_custody_domain':
        return recordReaderCustodyDomain(args.record);
      case 'reader_custody_writer_grant':
        return recordReaderCustodyWriterGrant(args.record);
      case 'reader_custody_reader_grant':
        return await recordReaderCustodyReaderGrant(args.record);
      case 'reader_custody_reader_grant_lifecycle':
        return recordReaderCustodyReaderGrantLifecycle(args.record);
      /**
       * ADR 0078 K9's missing door (Befund B192). Five of the six things a
       * person can do with a hosted domain went through here; "this should
       * go" had nowhere to arrive.
       */
      case 'reader_custody_domain_lifecycle':
        return discardReaderCustodyDomain(args.record);
      case 'reader_custody_kek_rotation':
        return recordReaderCustodyKekRotation(args.record);
      default:
        return { statusCode: 400, body: { error: 'unknown_authority_resource' } };
    }
  }

  function executeHomeAuthorityList(
    args: Record<string, unknown>,
  ): FoundationOperationResult {
    if (typeof args.resource !== 'string' || !hasExactKeys(args, ['resource'])) {
      return { statusCode: 400, body: { error: 'invalid_authority_list_arguments' } };
    }
    switch (args.resource) {
      case 'home_state':
        return {
          statusCode: 200,
          body: {
            claimState: toPicoHomeClaimStateResponse(
              store.picoHomeClaimState(),
              moveInCodePending(),
            ) as unknown as Record<string, unknown>,
          },
        };
      case 'reader_custody_domains':
        return {
          statusCode: 200,
          body: { domains: readerCustody.domains() },
        };
      /**
       * ADR 0130 E4. Who lives here, to the one identity that decides it.
       *
       * The Foundation has answered this since ADR 0080; over Link it was
       * write-only, so a Home Host Pico could admit somebody from their own
       * device and then had no way to see who was in. The caller is already
       * held to being the current Home Host Pico by the case above, which is
       * the same test the Foundation route's `home-authority-relay` class
       * applies - this adds a reader, not an authority.
       */
      case 'memberships':
        return {
          statusCode: 200,
          body: { memberships: store.picoHomeMemberships() as unknown as Record<string, unknown>[] },
        };
      /**
       * ADR 0082 mit ADR 0130 E4, und dieselbe Asymmetrie eine Ressource
       * weiter.
       *
       * `home.authority.submit` nimmt seit Langem `reader_custody_reader_grant`
       * entgegen: eine Person kann von ihrem eigenen Gerät aus jemandem das
       * Lesen einer Domäne erlauben. Zurücklesen konnte sie es nicht - dafür
       * brauchte es eine Foundation-Sitzung. Wer Zugang vergeben, aber nicht
       * nachsehen kann, wem er ihn vergeben hat, hat eine Fläche, die ihre
       * eigene Arbeit nicht prüfen kann; genau das steht bei `memberships`
       * eine Zeile höher, und es gilt hier unverändert.
       *
       * Autorität schafft das keine: der Fall darüber hält den Aufrufer schon
       * auf den aktuellen Home Host Pico fest, dieselbe Prüfung, die die
       * Foundation-Route über `home-authority-relay` anwendet. Das hier fügt
       * einen Leser hinzu, keine Befugnis.
       */
      case 'reader_custody_reader_grants':
        return {
          statusCode: 200,
          body: {
            readerGrants: readerCustody.readerGrants() as unknown as Record<string, unknown>[],
          },
        };
      default:
        return { statusCode: 400, body: { error: 'unknown_authority_resource' } };
    }
  }

  return {
    recordHomeMembership,
    recordHomeMembershipLifecycle,
    publishReaderKeyFreshnessCheckpoint,
    executeHomeAuthoritySubmit,
    executeHomeAuthorityList,
  };
}

export function registerHomeAuthorityRoutes(app: FastifyInstance, {
  store,
  operations: {
    recordHomeMembership,
    recordHomeMembershipLifecycle,
    publishReaderKeyFreshnessCheckpoint,
  },
  appendServerEvent,
  reconcileShareEnvelopes,
}: {
  store: EventStore;
  operations: ReturnType<typeof createHomeAuthorityOperations>;
  appendServerEvent: AppendServerEvent;
  reconcileShareEnvelopes: () => void;
}): void {
  app.get('/api/home/memberships', async (_request, reply) => {
    return sendNoStore(reply, { memberships: store.picoHomeMemberships() });
  });

  app.post('/api/home/memberships', async (request, reply) => {
    const result = recordHomeMembership(request.body);
    return sendNoStore(reply.code(result.statusCode), result.body);
  });

  app.post('/api/home/membership-lifecycle', async (request, reply) => {
    const result = recordHomeMembershipLifecycle(request.body);
    return sendNoStore(reply.code(result.statusCode), result.body);
  });

  app.get('/api/home/domain-read-grants', async (_request, reply) => {
    return sendNoStore(reply, { grants: store.picoHomeDomainReadGrants() });
  });

  app.post('/api/home/domain-read-grants', async (request, reply) => {
    let statement: Omit<PicoHomeDomainReadGrantRecord, 'createdAt'>;
    try {
      statement = parsePicoHomeDomainReadGrantStatement(request.body);
    } catch (error) {
      return sendNoStore(reply.code(400), { error: (error as Error).message });
    }

    const record: PicoHomeDomainReadGrantRecord = {
      ...statement,
      createdAt: new Date().toISOString(),
    };
    const recorded = store.recordPicoHomeDomainReadGrant({ sodium, record });
    if (!recorded.ok) {
      return sendNoStore(reply.code(domainReadGrantFailureStatus(recorded.reason)), { error: recorded.reason });
    }

    if (recorded.inserted) {
      appendServerEvent('home.domain_read_granted', {
        grantId: recorded.grant.grantId,
        privacyDomain: recorded.grant.privacyDomain,
        readerPicoIdentityFingerprintHex: recorded.grant.readerPicoIdentityFingerprintHex,
      });
    }

    return sendNoStore(reply.code(recorded.inserted ? 201 : 200), { grant: recorded.grant });
  });

  app.post('/api/home/domain-read-grant-lifecycle', async (request, reply) => {
    let statement: Omit<PicoHomeDomainReadGrantLifecycleRecord, 'createdAt'>;
    try {
      statement = parsePicoHomeDomainReadGrantLifecycleStatement(request.body);
    } catch (error) {
      return sendNoStore(reply.code(400), { error: (error as Error).message });
    }

    const record: PicoHomeDomainReadGrantLifecycleRecord = {
      ...statement,
      createdAt: new Date().toISOString(),
    };
    const recorded = store.recordPicoHomeDomainReadGrantLifecycle({ sodium, record });
    if (!recorded.ok) {
      return sendNoStore(reply.code(domainReadGrantFailureStatus(recorded.reason)), { error: recorded.reason });
    }

    if (recorded.inserted) {
      appendServerEvent('home.domain_read_revoked', {
        grantId: recorded.grant.grantId,
        lifecycleId: record.lifecycle.lifecycleId,
        privacyDomain: recorded.grant.privacyDomain,
        readerPicoIdentityFingerprintHex: recorded.grant.readerPicoIdentityFingerprintHex,
      });
      reconcileShareEnvelopes();
    }

    return sendNoStore(reply.code(recorded.inserted ? 201 : 200), { grant: recorded.grant });
  });

  /**
   * ADR 0089's transport seam, filled locally. The owner delivers an ADR 0085
   * checkpoint the Foundation cannot fetch for itself, because the Vault has
   * no network surface (ADR 0097).
   *
   * This route stores bytes and judges nothing: signature, exact binding,
   * five-minute age ceiling and anti-rollback floors all run later, in the
   * unchanged verifier, on every authority check. Accepting a checkpoint here
   * therefore grants no freshness by itself - it only makes one available to
   * be judged.
   */
  app.post('/api/home/reader-key-freshness-checkpoints', async (request, reply) => {
    const result = publishReaderKeyFreshnessCheckpoint(request.body);
    return sendNoStore(reply.code(result.statusCode), result.body);
  });
}

/**
 * A credential the host cannot verify is not a server fault: 409 says "this
 * Home cannot accept that", 401 says the signature does not hold, 400 says the
 * record is malformed. Reasons are returned verbatim because they are a closed
 * vocabulary and name no key material.
 */
function membershipFailureStatus(reason: string): number {
  if (reason === 'invalid_issuer_signature' || reason === 'invalid_host_activation_signature') {
    return 401;
  }

  if (reason === 'no_founding_record' || reason === 'conflicting_record' || reason === 'unknown_credential') {
    return 409;
  }

  return 400;
}

function domainReadGrantFailureStatus(reason: string): number {
  if (reason === 'invalid_issuer_signature') {
    return 401;
  }

  if (reason === 'no_founding_record'
    || reason === 'conflicting_record'
    || reason === 'unknown_grant'
    || reason === 'reader_is_not_active_member'
    || reason === 'domain_is_not_host_custody') {
    return 409;
  }

  return 400;
}
