import {
  buildPicoHomeFoundingSignatureInput,
  hasPicoExposureWindowElapsed,
  picoHomeFoundingRecordSchema,
  type PicoHomeClaimResponse,
  type PicoHomeFoundingRecord,
  type PicoHomePendingClaimResponse,
  type PicoHomeSetupResponse,
} from '@pico/protocol';
import { verifyPicoIdentityDetachedSignature } from '@pico/identity';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import sodium from 'libsodium-wrappers-sumo';
import { randomBytes } from 'node:crypto';
import type { EventStore, PicoHomeClaimState } from './event-store.js';
import {
  sendNoStore,
  type AppendServerEvent,
  type FoundationOperationResult,
} from './foundation-response.js';
import {
  createPendingPicoHomeClaim,
  MAX_PENDING_HOME_CLAIM_ATTEMPTS,
  PENDING_HOME_CLAIM_TTL_MS,
  readPicoHomeClaimRequest,
  toPicoHomeClaimStateResponse,
  type PendingPicoHomeClaim,
} from './home-claim.js';
import { MoveInCode, type HomeHostKeyPairSet, type HomeHostKeyStore } from './home-setup.js';
import type { PicoLinkDirectPrincipal } from './link-direct.js';
import type { OperatorHomeBinding, OperatorStore } from './operator-store.js';
import { purgeAllSessionRealtimeTickets, type RealtimeTicketRecord } from './realtime-access.js';
import type { SessionStore } from './session-store.js';

/**
 * Die Zeremonie des Move-In: wann ein unbewohntes Home offen steht, welcher
 * Anspruch gerade schwebt und womit beides endet (ADR 0080, ADR 0108;
 * Reviewpaket P8, Befund B292).
 *
 * `home-claim.ts` prueft, was ein Anspruch mitbringt, und haelt nichts. Hier
 * liegt der Zustand: der Move-In-Code, der Einrichtungs-Nonce und der
 * schwebende Anspruch. Von aussen ist keiner davon setzbar; `app.ts` oeffnet
 * den Einrichtungsmodus beim Start und fragt, ob ein Code aussteht.
 *
 * Woertlich aus `app.ts` umgezogen. Die Hostschluessel bleiben dort, weil
 * Rotation und Wiederherstellung sie ebenso setzen; sie werden je Aufruf
 * erfragt und nie behalten.
 */
export function createHomeClaimCeremony({
  log,
  store,
  operators,
  sessions,
  realtimeTickets,
  homeHostKeyStore,
  currentHomeHostKeys,
  adoptHomeHostKeys,
  sameOperatorHomeBinding,
  terminateAllSessionSockets,
  appendServerEvent,
}: {
  log: FastifyBaseLogger;
  store: EventStore;
  operators: OperatorStore;
  sessions: SessionStore;
  realtimeTickets: Map<string, RealtimeTicketRecord>;
  homeHostKeyStore: HomeHostKeyStore;
  currentHomeHostKeys: () => HomeHostKeyPairSet | undefined;
  adoptHomeHostKeys: (keys: HomeHostKeyPairSet) => void;
  sameOperatorHomeBinding: (
    left: OperatorHomeBinding | undefined,
    right: OperatorHomeBinding | undefined,
  ) => boolean;
  terminateAllSessionSockets: () => void;
  appendServerEvent: AppendServerEvent;
}) {
  const moveInCode = new MoveInCode();
  let homeSetupNonceHex: string | undefined;
  let pendingHomeClaim: PendingPicoHomeClaim | undefined;

  function activateHomeSetupMode(): void {
    const foundingRecord = store.picoHomeFoundingRecord();
    if (foundingRecord !== undefined) {
      moveInCode.clear();
      homeSetupNonceHex = undefined;
      pendingHomeClaim = undefined;
      return;
    }

    const claimState = store.picoHomeClaimState();
    if (claimState.state !== 'unclaimed') {
      moveInCode.clear();
      homeSetupNonceHex = undefined;
      pendingHomeClaim = undefined;
      return;
    }

    const homeHostKeys = homeHostKeyStore.ensure(sodium);
    adoptHomeHostKeys(homeHostKeys);
    homeSetupNonceHex = randomBytes(32).toString('hex');
    const code = moveInCode.mint();

    log.warn(
      {
        picoHomeMoveInCode: code,
        claimEndpoint: '/api/home/claim',
        hostSetupNonceHex: homeSetupNonceHex,
        hostSigningPublicKeyHex: homeHostKeys.publicBundle.signingPublicKeyHex,
        hostSigningKeyFingerprintHex: homeHostKeys.publicBundle.signingKeyFingerprintHex,
        hostKeyAgreementPublicKeyHex: homeHostKeys.publicBundle.keyAgreementPublicKeyHex,
        hostKeyAgreementKeyFingerprintHex: homeHostKeys.publicBundle.keyAgreementKeyFingerprintHex,
      },
      'Pico Home is unclaimed. The Move-In Code is valid for this process only and must be read from this local host channel.',
    );
  }

  /**
   * Returns the pending claim only while it is still live. An abandoned or
   * repeatedly failed ceremony must not keep the consumed Move-In Code and the
   * setup nonce hostage: dropping it reopens Setup Mode with fresh material.
   */
  function currentPendingHomeClaim(): PendingPicoHomeClaim | undefined {
    if (pendingHomeClaim === undefined) {
      return undefined;
    }

    if (!hasPicoExposureWindowElapsed({
      endsAtMs: pendingHomeClaim.expiresAtMs,
      nowMs: Date.now(),
      monotonic: {
        startedAtMs: pendingHomeClaim.startedAtMonotonicMs,
        nowMs: performance.now(),
        durationMs: PENDING_HOME_CLAIM_TTL_MS,
      },
    })) {
      return pendingHomeClaim;
    }

    discardPendingHomeClaim('expired');
    return undefined;
  }

  function discardPendingHomeClaim(reason: 'expired' | 'attempts_exhausted'): void {
    const discarded = pendingHomeClaim;
    pendingHomeClaim = undefined;
    moveInCode.clear();
    activateHomeSetupMode();

    log.warn(
      {
        reason,
        claimId: discarded?.claim.claimId,
        foundingId: discarded?.founding.foundingId,
      },
      'Pending Pico Home claim was discarded; setup mode reopened with a fresh Move-In Code.',
    );
  }
  /** Shared with `GET /api/home/setup` so the link cannot drift from it. */
  function readHomeSetupState(): PicoHomeSetupResponse | undefined {
    currentPendingHomeClaim();
    const homeHostKeys = currentHomeHostKeys();
    if (homeHostKeys === undefined || homeSetupNonceHex === undefined || !moveInCode.isPending()) {
      return undefined;
    }

    return {
      setupMode: {
        active: true,
        moveInCodePending: true,
        claimEndpoint: '/api/home/claim',
        hostSetupNonceHex: homeSetupNonceHex,
      },
      host: {
        suite: homeHostKeys.publicBundle.suite,
        signingPublicKeyHex: homeHostKeys.publicBundle.signingPublicKeyHex,
        signingKeyFingerprintHex: homeHostKeys.publicBundle.signingKeyFingerprintHex,
        keyAgreementPublicKeyHex: homeHostKeys.publicBundle.keyAgreementPublicKeyHex,
        keyAgreementKeyFingerprintHex: homeHostKeys.publicBundle.keyAgreementKeyFingerprintHex,
      },
    };
  }
  function executeHomeClaim(
    body: Record<string, unknown>,
    linkPrincipal?: PicoLinkDirectPrincipal,
  ): FoundationOperationResult {
    const livePendingClaim = currentPendingHomeClaim();
    // Asked after the line above, never before it: an expired claim reopens Setup
    // Mode there, and that is where the keys are ensured again.
    const homeHostKeys = currentHomeHostKeys();

    if (homeHostKeys === undefined || homeSetupNonceHex === undefined || (!moveInCode.isPending() && livePendingClaim === undefined)) {
      return { statusCode: 409, body: { error: 'Pico Home setup mode is not active.' } };
    }

    const claimRequest = readPicoHomeClaimRequest(body, {
      homeHostKeyStore,
      homeHostKeys,
      homeSetupNonceHex,
      at: new Date().toISOString(),
    });
    if (!claimRequest.ok) {
      return { statusCode: claimRequest.statusCode, body: { error: claimRequest.error } };
    }

    if (linkPrincipal !== undefined) {
      const boundClaim = claimRequest.kind === 'sealed'
        ? claimRequest.claim
        : livePendingClaim?.claim;
      if (boundClaim === undefined
        || linkPrincipal.picoIdentityFingerprintHex
          !== boundClaim.claimantIdentityKeyFingerprintHex
        || linkPrincipal.deviceSigningKeyFingerprintHex
          !== boundClaim.firstDeviceSigningKeyFingerprintHex
        || linkPrincipal.deviceKeyAgreementKeyFingerprintHex
          !== boundClaim.firstDeviceKeyAgreementKeyFingerprintHex
        || linkPrincipal.delegationId !== boundClaim.firstDeviceDelegationId) {
        return {
          statusCode: 401,
          body: { error: 'Pico Link sender is not the first device bound to this Home claim.' },
        };
      }
    }

    if (claimRequest.kind === 'foundingAcceptance') {
      const pending = livePendingClaim;
      if (pending === undefined) {
        return {
          statusCode: 409,
          body: { error: 'No Pico Home claim is pending founding acceptance.' },
        };
      }

      // Every rejected acceptance counts, so guessing a founding signature is
      // as bounded as guessing the Move-In Code.
      const rejectAcceptance = (statusCode: number, error: string): FoundationOperationResult => {
        pending.attempts += 1;

        if (pending.attempts >= MAX_PENDING_HOME_CLAIM_ATTEMPTS) {
          discardPendingHomeClaim('attempts_exhausted');
          return {
            statusCode: 429,
            body: {
              error: 'Pico Home founding acceptance is exhausted; setup mode reopened with a fresh Move-In Code.',
            },
          };
        }

        return { statusCode, body: { error } };
      };

      if (
        claimRequest.acceptance.claimId !== pending.claim.claimId
        || claimRequest.acceptance.foundingId !== pending.founding.foundingId
      ) {
        return rejectAcceptance(400, 'Pico Home founding acceptance is not bound to the pending claim.');
      }

      try {
        if (!verifyPicoIdentityDetachedSignature(sodium, {
          publicKeyHex: pending.claimantIdentityKeyRecord.publicKeyHex,
          signatureInput: buildPicoHomeFoundingSignatureInput(pending.founding),
          signatureHex: claimRequest.acceptance.claimantFoundingSignatureHex,
        })) {
          return rejectAcceptance(401, 'Pico Home founding signature is invalid.');
        }
      } catch {
        return rejectAcceptance(400, 'Pico Home founding acceptance is invalid.');
      }

      const hostFoundingSignatureHex = homeHostKeyStore.signWithHostSigningKey(
        sodium,
        buildPicoHomeFoundingSignatureInput(pending.founding),
      );
      const foundingRecord: PicoHomeFoundingRecord = {
        schema: picoHomeFoundingRecordSchema,
        founding: pending.founding,
        claimantIdentityKeyRecord: pending.claimantIdentityKeyRecord,
        firstDeviceSigningKeyRecord: pending.firstDeviceSigningKeyRecord,
        firstDeviceKeyAgreementKeyRecord: pending.firstDeviceKeyAgreementKeyRecord,
        firstDeviceDelegation: pending.firstDeviceDelegation,
        firstDeviceRevocations: pending.firstDeviceRevocations,
        claimantFoundingSignatureHex: claimRequest.acceptance.claimantFoundingSignatureHex,
        hostClaimResponse: pending.claimResponse,
        hostFoundingSignatureHex,
        createdAt: pending.createdAt,
      };

      let claimState: PicoHomeClaimState;
      const operatorBeforeClaim = operators.get();
      const claimedOperatorBinding: OperatorHomeBinding = {
        homeId: pending.founding.homeId,
        foundingId: pending.founding.foundingId,
        hostSigningKeyFingerprintHex: pending.founding.hostSigningKeyFingerprintHex,
      };
      if (operatorBeforeClaim?.homeBinding !== undefined
        && !sameOperatorHomeBinding(operatorBeforeClaim.homeBinding, claimedOperatorBinding)) {
        return {
          statusCode: 409,
          body: {
            error: 'Foundation operator is bound to a different Pico Home founding; local operator reset is required.',
          },
        };
      }

      try {
        claimState = store.claimPicoHome({
          homeId: pending.founding.homeId,
          hostAdminPicoId: pending.homeHostPicoId,
          hostSigningKeyFingerprintHex: pending.founding.hostSigningKeyFingerprintHex,
          hostKeyAgreementKeyFingerprintHex: pending.founding.hostKeyAgreementKeyFingerprintHex,
          foundingRecord,
          sodium,
          claimedAt: pending.founding.foundedAt,
        });
        if (operatorBeforeClaim !== undefined) {
          operators.bindToHome(claimedOperatorBinding);
        }
      } catch (error) {
        return { statusCode: 409, body: { error: (error as Error).message } };
      }

      // A pre-claim session carried unclaimed-phase authority. Even though the
      // binding check would reject it, revoke it explicitly so no derived
      // realtime ticket/socket survives the authority transition.
      const revokedSessions = sessions.revokeAll();
      if (revokedSessions > 0) {
        purgeAllSessionRealtimeTickets(realtimeTickets);
        terminateAllSessionSockets();
        appendServerEvent('auth.sessions_revoked', { revokedSessions });
      }
      appendServerEvent('home.claimed', {});
      pendingHomeClaim = undefined;
      homeSetupNonceHex = undefined;
      log.warn(
        {
          homeId: claimState.homeId,
          homeHostPicoId: claimState.hostAdminPicoId,
          foundingId: foundingRecord.founding.foundingId,
          hostSigningKeyFingerprintHex: claimState.hostSigningKeyFingerprintHex,
          hostKeyAgreementKeyFingerprintHex: claimState.hostKeyAgreementKeyFingerprintHex,
        },
        'Pico Home claimed with a signed founding record; setup mode ended.',
      );

      const response: PicoHomeClaimResponse = {
        claimState: toPicoHomeClaimStateResponse(claimState, moveInCode.isPending()) as PicoHomeClaimResponse['claimState'],
        claimResponse: pending.claimResponse,
        foundingRecord,
      };

      return {
        statusCode: 201,
        body: response as unknown as Record<string, unknown>,
      };
    }

    if (livePendingClaim !== undefined) {
      return {
        statusCode: 409,
        body: { error: 'A Pico Home claim is pending founding acceptance.' },
      };
    }

    if (!moveInCode.isPending()) {
      return { statusCode: 409, body: { error: 'Pico Home setup mode is not active.' } };
    }

    const code = moveInCode.consume(claimRequest.moveInCode);
    if (!code.ok) {
      return {
        statusCode: code.exhausted ? 429 : 401,
        body: {
          error: code.exhausted
            ? 'Move-In Code is exhausted; restart the Pico Home process to mint a fresh code.'
            : 'Move-In Code is invalid.',
        },
      };
    }

    const pending = createPendingPicoHomeClaim({
      request: claimRequest,
      homeHostKeys,
      homeHostKeyStore,
    });
    pendingHomeClaim = pending;
    log.warn(
      {
        claimId: pending.claim.claimId,
        foundingId: pending.founding.foundingId,
        homeId: pending.founding.homeId,
        homeHostPicoId: pending.homeHostPicoId,
      },
      'Pico Home claim verified; waiting for claimant founding acceptance.',
    );

    const response: PicoHomePendingClaimResponse = {
      pendingClaim: {
        claimResponse: pending.claimResponse,
        founding: pending.founding,
      },
    };

    return {
      statusCode: 202,
      body: response as unknown as Record<string, unknown>,
    };
  }
  return {
    activateHomeSetupMode,
    moveInCodePending: () => moveInCode.isPending(),
    readHomeSetupState,
    executeHomeClaim,
  };
}

export function registerHomeClaimRoutes(app: FastifyInstance, {
  readHomeSetupState,
  executeHomeClaim,
}: Pick<ReturnType<typeof createHomeClaimCeremony>, 'readHomeSetupState' | 'executeHomeClaim'>): void {
  app.get('/api/home/setup', async (_request, reply) => {
    const setup = readHomeSetupState();
    return setup === undefined
      ? sendNoStore(reply.code(409), { error: 'Pico Home setup mode is not active.' })
      : sendNoStore(reply, setup);
  });

  app.post('/api/home/claim', async (request, reply) => {
    const result = executeHomeClaim((request.body ?? {}) as Record<string, unknown>);
    return sendNoStore(reply.code(result.statusCode), result.body);
  });
}
