import { randomBytes } from 'node:crypto';
import {
  type PicoClockDivergence,
  type PicoHomeContinuityReasonCategory,
  type PicoHomeContinuityRecord,
  type PicoHomeContinuitySignatureInput,
  type PicoHomeDeviceLifecycleSubmission,
  type PicoHomeDeviceRecoveryPreparation,
  type PicoHomeDeviceRecoverySubmission,
  type PicoIdentityKeyRecordSignatureInput,
  type PicoIdentityRotationSignatureInput,
  type PicoLinkDirectOperation,
  buildPicoHomeContinuitySignatureInput,
  picoHomeContinuityReasonCategories,
  picoIdentitySuite,
} from '@pico/protocol';
import {
  bytesToHex,
  hasExactKeys,
  isAsciiToken,
  isHexOfBytes,
} from '@pico/protocol/canonical-bytes';
import { nextPicoLifecycleOrder } from '@pico/protocol/lifecycle-order';
import {
  parsePicoLinkMailboxExchangeRequest,
  picoLinkMailboxExchangeRequestSchema,
  picoLinkMailboxExchangeResponseSchema,
} from '@pico/protocol/link-mailbox-exchange';
import {
  defaultPicoLinkMailboxCapacity,
  formatPicoLinkPacketAddress,
} from '@pico/protocol/link-packet';
import type { FastifyInstance } from 'fastify';
import sodium from 'libsodium-wrappers-sumo';
import type { EventStore, PicoIdentityRotationSuccessorFirstDevice } from './event-store.js';
import type { AppendServerEvent } from './foundation-response.js';
import type { HomeHostKeyPairSet, HomeHostKeyStore } from './home-setup.js';
import type { PicoLinkDirectExecution, PicoLinkDirectPrincipal } from './link-direct.js';
import type { PicoLinkRelayTransport } from './link-relay-transport.js';
import { isRecord } from './request-fields.js';

export type PicoLinkDeviceOperation = Extract<PicoLinkDirectOperation,
  | 'home.link.mailbox.exchange'
  | 'home.device.lifecycle.read'
  | 'home.device.lifecycle.submit'
  | 'home.device.recovery.submit'
  | 'home.device.recovery.veto'
  | 'home.identity.rotation.submit'
  | 'home.identity.rotation.veto'
  | 'home.host.rotation.prepare'
  | 'home.host.continuity.submit'>;

/**
 * Schluessel, die einander abloesen: Geraete, die Identitaetswurzel, das Home
 * selbst und das Postfach, unter dem ein Geraet es erreicht (ADR 0109, 0110,
 * 0114, 0115, 0148; Reviewpaket P8, Befund B291).
 *
 * Jede dieser Abloesungen traegt Unterschriften, und die prueft der Store. Die
 * Hostschluessel wechseln, waehrend der Prozess laeuft; darum werden sie bei
 * jedem Aufruf erfragt und nicht beim Bau mitgegeben.
 *
 * **Hier wird nichts angeboten.** Welche Operation aus der Ferne erreichbar
 * ist, steht allein in `dispatchPicoLinkOperation` in `app.ts` (ADR 0107).
 * Woertlich von dort umgezogen.
 */
export function createPicoLinkDeviceOperations({
  app,
  store,
  appendServerEvent,
  checkClockDivergence,
  homeHostKeyStore,
  currentHomeHostKeys,
  adoptHomeHostKeys,
  relayOperator,
  relayTransport,
}: {
  app: Pick<FastifyInstance, 'log'>;
  store: EventStore;
  appendServerEvent: AppendServerEvent;
  checkClockDivergence: () => PicoClockDivergence | null;
  homeHostKeyStore: HomeHostKeyStore;
  /** A function, because claiming, resetting and rotating all change the answer. */
  currentHomeHostKeys: () => HomeHostKeyPairSet | undefined;
  /** The one write back: after a rotation the Home speaks with the new pair. */
  adoptHomeHostKeys: (keys: HomeHostKeyPairSet | undefined) => void;
  relayOperator: string;
  relayTransport: PicoLinkRelayTransport | undefined;
}) {
  return async (
    operation: PicoLinkDeviceOperation,
    args: Record<string, unknown>,
    principal: PicoLinkDirectPrincipal,
    scheduleAfterReply: (run: () => void) => void,
  ): Promise<PicoLinkDirectExecution> => {
    const homeHostKeys = currentHomeHostKeys();
    switch (operation) {
      /**
       * ADR 0148 EX1/EX2. One round trip, both directions.
       *
       * **The device is never an argument.** It comes from `principal`,
       * which ADR 0107 authenticated and whose delegation and membership
       * were checked before this switch was reached. A device naming its own
       * peer key would be a device choosing which mailbox it is, so the
       * request payload has no field for one and this handler has nowhere to
       * read one from.
       *
       * The Home issues its address before recording the device's, in one
       * write, because a half-finished exchange is a relationship one side
       * can reach and the other cannot.
       */
      case 'home.link.mailbox.exchange': {
        let exchange: ReturnType<typeof parsePicoLinkMailboxExchangeRequest>;
        try {
          exchange = parsePicoLinkMailboxExchangeRequest({
            schema: picoLinkMailboxExchangeRequestSchema,
            ...args,
          });
        } catch {
          return { outcome: 'invalid_arguments', result: {} };
        }

        // Issued by this Home, for this device. Fresh every exchange, which
        // is what makes re-running it the rotation ADR 0148 EX4 describes
        // rather than a no-op.
        const mailbox = randomBytes(16).toString('hex');
        const homeInbound = formatPicoLinkPacketAddress({
          mailbox,
          operator: relayOperator,
        });

        // **Registered before it is handed over**, which closes ADR 0148's
        // named precondition. The other order looks harmless and is not: a
        // device given an address that does not exist at the operator writes
        // into nothing, and both sides believe the exchange succeeded. A
        // refused registration therefore fails the exchange rather than
        // being logged - the device retries, and retrying is free because
        // re-exchange is rotation.
        //
        // Absent transport is a deployment without a relay, which is the
        // ordinary state of a Home whose owner has not chosen an operator
        // (the default resolves nowhere on purpose). The exchange still
        // records the pair, so the direct path is unaffected.
        if (relayTransport !== undefined) {
          try {
            await relayTransport.register({
              mailbox,
              capacity: defaultPicoLinkMailboxCapacity,
            });
          } catch (error) {
            app.log.warn(
              { reason: error instanceof Error ? error.message : 'failed' },
              'Relay mailbox registration failed; the exchange was refused.',
            );
            return { outcome: 'unavailable', result: {} };
          }
        }

        try {
          const record = store.exchangePicoLinkMailbox({
            principal,
            homeInbound,
            deviceInbound: exchange.deviceInbound,
            exchangedAt: new Date().toISOString(),
          });
          return {
            outcome: 'ok',
            result: {
              schema: picoLinkMailboxExchangeResponseSchema,
              homeInbound: record.homeInbound,
              // Echoed from the principal so the device can check the Home
              // answered the key it signed with (ADR 0148 EX2).
              peerFingerprintHex: record.deviceSigningKeyFingerprintHex,
            },
          };
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'failed';
          if (reason === 'pico_link_outbound_shared_between_peers'
            || reason === 'pico_link_mailbox_points_at_itself') {
            // The device handed us an address another device already gave
            // us, or our own. Both are the device's input and neither is a
            // fault of this Home, so they answer as a refused argument
            // rather than as a failure.
            return { outcome: 'invalid_arguments', result: {} };
          }
          throw error;
        }
      }
      case 'home.device.lifecycle.read': {
        if (Object.keys(args).length !== 0) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const view = store.picoHomeDeviceLifecycleView({
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          sodium,
        });
        return view === undefined
          ? { outcome: 'lifecycle_unavailable', result: {} }
          : {
            outcome: 'ok',
            result: {
              ...view,
              pendingRecovery:
                store.picoHomeDeviceRecoveryPendingView(
                  principal.picoIdentityFingerprintHex,
                ),
              // ADR 0114 T4. A pending rotation ends this identity's whole
              // device authority when its window runs out, so it belongs on
              // the read the ADR 0112 carrier already performs - the alarm
              // needs no second surface to find.
              pendingRootRotation: store.picoIdentityRootRotationView(
                principal.picoIdentityFingerprintHex,
              ),
              // ADR 0120 N5. Where movement touches an objection window the
              // person hears about it, and it rides the read the ADR 0112
              // carrier already performs rather than getting a second
              // surface nobody would poll. Reported, never used to re-base
              // a window: the attempt is more interesting than the
              // correction.
              clockDivergence: checkClockDivergence(),
              // ADR 0114 T3/T4. What this identity's own rotation still owes
              // it, readable from the first authorized moment - which is the
              // instant the Home Host Pico re-admits the successor, not one
              // restart later. Before that moment the successor's device is
              // refused like any non-member, deliberately: the only step
              // that exists then belongs to the issuer, and a Home that
              // discussed the predecessor's memberships with a key its
              // issuer has not re-admitted would be acting on the
              // continuity before the issuer did.
              rotationDebt: store.picoIdentityRotationDebtView(
                principal.picoIdentityFingerprintHex,
              ),
            } as unknown as Record<string, unknown>,
          };
      }
      case 'home.device.lifecycle.submit': {
        if (
          Object.keys(args).length !== 1
          || !('submission' in args)
          || !isRecord(args.submission)
          || homeHostKeys === undefined
        ) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const pendingBefore = store.picoHomeDeviceRecoveryPendingView(
          principal.picoIdentityFingerprintHex,
        );
        const result = store.recordPicoHomeDeviceLifecycleTransition({
          submission: args.submission as unknown as PicoHomeDeviceLifecycleSubmission,
          sponsor: principal,
          hostSigningKeyRecord: {
            suite: homeHostKeys.publicBundle.suite,
            keyRole: 'home_host_signing',
            publicKeyHex: homeHostKeys.publicBundle.signingPublicKeyHex,
          },
          signHostReceipt: (signatureInput) =>
            homeHostKeyStore.signWithHostSigningKey(sodium, signatureInput),
          sodium,
        });
        if (result.ok && result.inserted && pendingBefore !== null) {
          appendServerEvent('home.device_recovery_vetoed', {});
          app.log.warn(
            {
              recoveryId: pendingBefore.recoveryId,
              picoIdentityFingerprintHex:
                principal.picoIdentityFingerprintHex,
              cause: 'accepted_device_lifecycle_transition',
            },
            'Pending Pico device recovery was cancelled by a living device lifecycle transition.',
          );
        }
        return result.ok
          ? {
            outcome: 'ok',
            result: {
              inserted: result.inserted,
              record: result.record,
            },
          }
          : { outcome: result.reason, result: {} };
      }
      case 'home.device.recovery.submit': {
        if (args.phase === 'prepare') {
          if (
            !hasExactKeys(args, ['phase', 'preparation'])
            || !isRecord(args.preparation)
          ) {
            return { outcome: 'invalid_arguments', result: {} };
          }
          const result = store.preparePicoHomeDeviceRecovery({
            preparation:
              args.preparation as unknown as PicoHomeDeviceRecoveryPreparation,
            sender: principal,
            sodium,
          });
          return result.ok
            ? {
              outcome: 'ok',
              result: {
                preparationId:
                  (args.preparation as unknown as PicoHomeDeviceRecoveryPreparation)
                    .request.preparationId,
                homeId: result.view.homeId,
                picoIdentityFingerprintHex:
                  result.view.picoIdentityFingerprintHex,
                observedLifecycleOrder:
                  result.view.observedLifecycleOrder,
                activeDevices: result.view.devices
                  .filter((device) => device.status === 'active')
                  .map((device) => ({
                    delegationId: device.delegationId,
                    deviceSigningKeyFingerprintHex:
                      device.deviceSigningKeyFingerprintHex,
                    deviceKeyAgreementKeyFingerprintHex:
                      device.deviceKeyAgreementKeyFingerprintHex,
                  })),
              },
            }
            : { outcome: result.reason, result: {} };
        }
        if (args.phase === 'initiate') {
          if (
            !hasExactKeys(args, ['phase', 'submission'])
            || !isRecord(args.submission)
          ) {
            return { outcome: 'invalid_arguments', result: {} };
          }
          const result = store.initiatePicoHomeDeviceRecovery({
            submission:
              args.submission as unknown as PicoHomeDeviceRecoverySubmission,
            sender: principal,
            sodium,
          });
          if (!result.ok) {
            return { outcome: result.reason, result: {} };
          }
          app.log.warn(
            {
              recoveryId: result.pending.recoveryId,
              picoIdentityFingerprintHex:
                principal.picoIdentityFingerprintHex,
              effectiveAt: result.pending.effectiveAt,
              completionExpiresAt: result.pending.completionExpiresAt,
              supersededExisting: result.status === 'superseded',
            },
            'Pico device recovery is pending.',
          );
          return {
            outcome: 'recovery_pending',
            result: {
              status: 'pending',
              ...result.pending,
            },
          };
        }
        if (args.phase === 'complete') {
          if (
            !hasExactKeys(args, ['phase', 'recoveryId', 'claimDigestHex'])
            || typeof args.recoveryId !== 'string'
            || !isAsciiToken(args.recoveryId)
            || typeof args.claimDigestHex !== 'string'
            || !isHexOfBytes(args.claimDigestHex, 32)
            || homeHostKeys === undefined
          ) {
            return { outcome: 'invalid_arguments', result: {} };
          }
          const result = store.completePicoHomeDeviceRecovery({
            recoveryId: args.recoveryId,
            claimDigestHex: args.claimDigestHex,
            sender: principal,
            hostSigningKeyRecord: {
              suite: homeHostKeys.publicBundle.suite,
              keyRole: 'home_host_signing',
              publicKeyHex:
                homeHostKeys.publicBundle.signingPublicKeyHex,
            },
            signHostReceipt: (signatureInput) =>
              homeHostKeyStore.signWithHostSigningKey(
                sodium,
                signatureInput,
              ),
            sodium,
          });
          if (!result.ok) {
            return { outcome: result.reason, result: {} };
          }
          appendServerEvent('home.device_recovered', {});
          app.log.warn(
            {
              recoveryId: args.recoveryId,
              picoIdentityFingerprintHex:
                principal.picoIdentityFingerprintHex,
            },
            'Pico device recovery completed and replaced the projected device set.',
          );
          return {
            outcome: 'ok',
            result: {
              status: 'consumed',
              record: result.record,
            },
          };
        }
        return { outcome: 'invalid_arguments', result: {} };
      }
      case 'home.device.recovery.veto': {
        if (
          !hasExactKeys(args, ['recoveryId'])
          || typeof args.recoveryId !== 'string'
        ) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const result = store.vetoPicoHomeDeviceRecovery({
          recoveryId: args.recoveryId,
          picoIdentityFingerprintHex:
            principal.picoIdentityFingerprintHex,
        });
        if (!result.ok) {
          return { outcome: result.reason, result: {} };
        }
        appendServerEvent('home.device_recovery_vetoed', {});
        app.log.warn(
          {
            recoveryId: args.recoveryId,
            picoIdentityFingerprintHex:
              principal.picoIdentityFingerprintHex,
            cause: 'explicit_device_veto',
          },
          'Pending Pico device recovery was vetoed by a living device.',
        );
        return {
          outcome: 'ok',
          result: { status: 'vetoed' },
        };
      }
      case 'home.identity.rotation.submit': {
        if (
          !hasExactKeys(args, [
            'rotation',
            'predecessorIdentityKeyRecord',
            'successorIdentityKeyRecord',
            'predecessorSignatureHex',
            'successorSignatureHex',
            'successorFirstDevice',
          ])
          || !isRecord(args.rotation)
          || !isRecord(args.predecessorIdentityKeyRecord)
          || !isRecord(args.successorIdentityKeyRecord)
          || typeof args.predecessorSignatureHex !== 'string'
          || typeof args.successorSignatureHex !== 'string'
          || !isRecord(args.successorFirstDevice)
        ) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const result = store.submitPicoIdentityRootRotation({
          rotation: args.rotation as unknown as PicoIdentityRotationSignatureInput,
          predecessorIdentityKeyRecord:
            args.predecessorIdentityKeyRecord as unknown as PicoIdentityKeyRecordSignatureInput,
          successorIdentityKeyRecord:
            args.successorIdentityKeyRecord as unknown as PicoIdentityKeyRecordSignatureInput,
          predecessorSignatureHex: args.predecessorSignatureHex,
          successorSignatureHex: args.successorSignatureHex,
          successorFirstDevice:
            args.successorFirstDevice as unknown as PicoIdentityRotationSuccessorFirstDevice,
          sender: principal,
          sodium,
        });
        if (!result.ok) {
          return { outcome: result.reason, result: {} };
        }
        app.log.warn(
          {
            rotationId: result.rotation.rotationId,
            predecessorIdentityFingerprintHex:
              result.rotation.predecessorIdentityFingerprintHex,
            successorIdentityFingerprintHex:
              result.rotation.successorIdentityFingerprintHex,
            effectiveAt: result.rotation.effectiveAt,
          },
          'A Pico identity root rotation is pending; when its veto window '
          + 'runs out the predecessor root authorizes nothing further.',
        );
        return {
          outcome: 'rotation_pending',
          result: { ...result.rotation } as unknown as Record<string, unknown>,
        };
      }
      case 'home.identity.rotation.veto': {
        if (
          !hasExactKeys(args, ['rotationId'])
          || typeof args.rotationId !== 'string'
        ) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const result = store.vetoPicoIdentityRootRotation({
          rotationId: args.rotationId,
          sender: principal,
          sodium,
        });
        if (!result.ok) {
          return { outcome: result.reason, result: {} };
        }
        appendServerEvent('home.identity_root_rotation_vetoed', {});
        app.log.warn(
          {
            rotationId: args.rotationId,
            picoIdentityFingerprintHex:
              principal.picoIdentityFingerprintHex,
          },
          'A pending Pico identity root rotation was vetoed by another '
          + 'living device of the same identity.',
        );
        return { outcome: 'ok', result: { status: 'vetoed' } };
      }
      case 'home.host.rotation.prepare': {
        // Host keys are the Home's own infrastructure; only its governance
        // root may rotate them (ADR 0080), and the acceptance signature the
        // record needs is that root's anyway - this early check just keeps
        // a member from staging keys nobody could ever accept.
        const foundingRecord = store.picoHomeFoundingRecord();
        if (foundingRecord === undefined || homeHostKeys === undefined) {
          return { outcome: 'no_founding_record', result: {} };
        }
        if (principal.picoIdentityFingerprintHex
          !== foundingRecord.founding.homeHostPicoIdentityFingerprintHex) {
          return { outcome: 'sender_is_not_home_host_pico', result: {} };
        }
        if (
          !hasExactKeys(args, ['reasonCategory'])
          || typeof args.reasonCategory !== 'string'
          || !(picoHomeContinuityReasonCategories as readonly string[])
            .includes(args.reasonCategory)
        ) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const staged = homeHostKeyStore.stageRotation(sodium);
        const chain = store.picoHomeHostKeyChain();
        const tailOrder = chain[chain.length - 1]?.lifecycleOrder
          ?? foundingRecord.founding.lifecycleOrder;
        const continuity: PicoHomeContinuitySignatureInput = {
          suite: picoIdentitySuite,
          continuityId: `hostrot_${bytesToHex(sodium.randombytes_buf(16))}`,
          homeId: foundingRecord.founding.homeId,
          outgoingHostSigningKeyFingerprintHex:
            homeHostKeys.publicBundle.signingKeyFingerprintHex,
          outgoingHostKeyAgreementKeyFingerprintHex:
            homeHostKeys.publicBundle.keyAgreementKeyFingerprintHex,
          incomingHostSigningKeyFingerprintHex:
            staged.publicBundle.signingKeyFingerprintHex,
          incomingHostKeyAgreementKeyFingerprintHex:
            staged.publicBundle.keyAgreementKeyFingerprintHex,
          homeHostPicoIdentityFingerprintHex:
            foundingRecord.founding.homeHostPicoIdentityFingerprintHex,
          reasonCategory:
            args.reasonCategory as PicoHomeContinuityReasonCategory,
          changedAt: new Date().toISOString(),
          lifecycleOrder: nextPicoLifecycleOrder(tailOrder),
        };
        const signatureInput =
          buildPicoHomeContinuitySignatureInput(continuity);
        // Both host signatures are custody's own act; what comes back must
        // carry the one signature custody cannot make - the acceptance.
        return {
          outcome: 'ok',
          result: {
            continuity,
            outgoingHostSigningKeyRecord: {
              suite: picoIdentitySuite,
              keyRole: 'home_host_signing',
              publicKeyHex: homeHostKeys.publicBundle.signingPublicKeyHex,
            },
            incomingHostSigningKeyRecord: {
              suite: picoIdentitySuite,
              keyRole: 'home_host_signing',
              publicKeyHex: staged.publicBundle.signingPublicKeyHex,
            },
            outgoingHostSignatureHex:
              homeHostKeyStore.signWithHostSigningKey(sodium, signatureInput),
            incomingHostSignatureHex:
              homeHostKeyStore.signWithStagedSigningKey(sodium, signatureInput),
          } as unknown as Record<string, unknown>,
        };
      }
      case 'home.host.continuity.submit': {
        const foundingRecord = store.picoHomeFoundingRecord();
        if (foundingRecord === undefined) {
          return { outcome: 'no_founding_record', result: {} };
        }
        if (principal.picoIdentityFingerprintHex
          !== foundingRecord.founding.homeHostPicoIdentityFingerprintHex) {
          return { outcome: 'sender_is_not_home_host_pico', result: {} };
        }
        if (!hasExactKeys(args, ['record']) || !isRecord(args.record)) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const record = args.record as unknown as PicoHomeContinuityRecord;
        const continuity = record?.continuity;
        if (!isRecord(continuity)) {
          return { outcome: 'invalid_arguments', result: {} };
        }

        // Only a link custody can serve is recorded: the incoming keys must
        // be exactly the staged pair - otherwise a validly signed record
        // for keys this host never held would strand the Home the moment
        // it was accepted. A replay of the already-promoted head skips the
        // check, because custody already serves it.
        const alreadyHead = store.currentPicoHomeHostKeyHead();
        const isReplayOfHead = alreadyHead !== undefined
          && alreadyHead.hostSigningKeyFingerprintHex
            === continuity.incomingHostSigningKeyFingerprintHex
          && alreadyHead.hostKeyAgreementKeyFingerprintHex
            === continuity.incomingHostKeyAgreementKeyFingerprintHex;
        if (!isReplayOfHead) {
          const staged = homeHostKeyStore.loadStagedRotation(sodium);
          if (staged === undefined
            || continuity.incomingHostSigningKeyFingerprintHex
              !== staged.publicBundle.signingKeyFingerprintHex
            || continuity.incomingHostKeyAgreementKeyFingerprintHex
              !== staged.publicBundle.keyAgreementKeyFingerprintHex) {
            return { outcome: 'incoming_keys_not_staged', result: {} };
          }
        }

        const recorded = store.recordPicoHomeHostContinuity({
          record,
          sodium,
        });
        if (!recorded.ok) {
          return { outcome: recorded.reason, result: {} };
        }
        if (recorded.inserted) {
          // The link is durable; custody follows it only after the reply is
          // sealed and signed, because that reply must verify under the
          // retiring key - it is the old era's last message. A crash before
          // the deferred swap is completed at the next boot against the
          // proven head.
          scheduleAfterReply(() => {
            homeHostKeyStore.promoteStagedRotation();
            adoptHomeHostKeys(homeHostKeyStore.load(sodium));
          });
          appendServerEvent('home.host_key_rotated', {});
          app.log.warn(
            {
              continuityId: recorded.link.continuityId,
              chainPosition: recorded.link.chainPosition,
              incomingHostSigningKeyFingerprintHex:
                recorded.link.incomingHostSigningKeyFingerprintHex,
            },
            'Pico Home host keys rotated. Every printed Recovery Card pins '
            + 'the retired keys and is stale; re-issue is required (ADR '
            + '0110/0115).',
          );
        }
        return {
          outcome: 'ok',
          result: {
            link: recorded.link,
            // The new public bundle rides the result so the accepting
            // client can re-pin without a second trust source: it is the
            // same channel the acceptance traveled. Read from the staged
            // (or already-promoted) pair - custody itself swaps only after
            // this reply is sealed under the retiring key.
            newHostPublicKeys: (() => {
              const incoming = homeHostKeyStore.loadStagedRotation(sodium)
                ?? homeHostKeyStore.load(sodium);
              return incoming === undefined ? null : {
                signingPublicKeyHex: incoming.publicBundle.signingPublicKeyHex,
                signingKeyFingerprintHex:
                  incoming.publicBundle.signingKeyFingerprintHex,
                keyAgreementPublicKeyHex:
                  incoming.publicBundle.keyAgreementPublicKeyHex,
                keyAgreementKeyFingerprintHex:
                  incoming.publicBundle.keyAgreementKeyFingerprintHex,
              };
            })(),
            recoveryCardsStale: true,
          } as unknown as Record<string, unknown>,
        };
      }
      default: {
        // An operation routed here without a case does not build.
        const unhandled: never = operation;
        void unhandled;
        return { outcome: 'unknown_operation', result: {} };
      }
    }
  };
}
