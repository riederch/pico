import { createHash } from 'node:crypto';
import type { PicoEvent, PicoLinkDirectOperation } from '@pico/protocol';
import { buildPicoLibraryDerivation } from '@pico/protocol/library-pin';
import {
  type PicoModelProviderAllowance,
  type PicoModelProviderClass,
  picoModelProviderClasses,
} from '@pico/protocol/model-provider';
import { picoModelProviderState } from '@pico/protocol/model-provider-state';
import type { FastifyInstance } from 'fastify';
import type { CoreConfig } from './config.js';
import type { EventFactory } from './event-factory.js';
import type { EventStore } from './event-store.js';
import type { PicoLinkDirectExecution, PicoLinkDirectPrincipal } from './link-direct.js';
import type {
  ModelProviderCredentialCrypto,
  PicoModelProviderCredentialSeal,
} from './model-provider-credential-crypto.js';
import {
  PicoModelProviderMeasurer,
  picoModelProviderEntryFromMeasurement,
} from './model-provider-measure.js';
import {
  type PicoModelProviderMeasurements,
  picoModelProviderEntryIdFor,
} from './model-provider-measurement.js';
import { picoModelProviderEffectiveEntry } from './model-provider-registry.js';
import { crossPicoStateBoundary } from './state-crossing.js';

export type PicoLinkModelOperation = Extract<PicoLinkDirectOperation,
  | 'home.model.reads.read'
  | 'home.model.read.keep'
  | 'home.model.providers.read'
  | 'home.model.provider.measure.ask'
  | 'home.model.provider.forget'
  | 'home.model.provider.credential.submit'
  | 'home.model.provider.decision.submit'
  | 'home.model.provider.decision.revoke'>;

/**
 * Welchem Modellhost eine Person was zeigt (ADR 0142, ADR 0151, ADR 0152;
 * Reviewpaket P8, Befund B291).
 *
 * Die Grenze hier ist die Entscheidung je Person: messen gewaehrt nichts, ein
 * Zugang wird im selben Atemzug versiegelt, in dem er ankommt, und keine
 * Antwort gibt ihn zurueck.
 *
 * **Hier wird nichts angeboten.** Welche Operation aus der Ferne erreichbar
 * ist, steht allein in `dispatchPicoLinkOperation` in `app.ts` (ADR 0107).
 * Woertlich von dort umgezogen.
 */
export function createPicoLinkModelOperations({
  app,
  store,
  factory,
  config,
  broadcast,
  modelProviderMeasurements,
  modelProviderCredentials,
}: {
  app: Pick<FastifyInstance, 'log'>;
  store: EventStore;
  factory: EventFactory;
  config: Pick<CoreConfig, 'deviceId'>;
  broadcast: (event: PicoEvent) => void;
  modelProviderMeasurements: PicoModelProviderMeasurements;
  modelProviderCredentials: ModelProviderCredentialCrypto;
}) {
  return async (
    operation: PicoLinkModelOperation,
    args: Record<string, unknown>,
    principal: PicoLinkDirectPrincipal,
  ): Promise<PicoLinkDirectExecution> => {
    switch (operation) {
      /**
       * ADR 0116 W5. What is waiting for this person, without the answers.
       */
      case 'home.model.reads.read': {
        if (Object.keys(args).length !== 0 || principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            reads: store.picoModelJobQueue()
              .answeredFor(principal.picoIdentityFingerprintHex)
              .map((read) => ({
                jobId: read.jobId,
                supplier: read.supplierIdentifier,
                // Short, because a device shows it and a person recognises a
                // revision by its first characters or not at all.
                revision: read.commit.slice(0, 12),
                answeredAt: read.settledAt,
              })),
          } as unknown as Record<string, unknown>,
        };
      }
      case 'home.model.read.keep': {
        if (principal === undefined || typeof args.jobId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const kept = store.picoModelJobQueue().keptView(args.jobId);
        if (kept === undefined
          || kept.picoIdentityFingerprintHex !== principal.picoIdentityFingerprintHex) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_found' } };
        }
        if (kept.outcome !== 'answered' || kept.values === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'no_answer' } };
        }
        const memoryItemId = `memory_${createHash('sha256')
          .update(`kept\u0000${args.jobId}`).digest('hex').slice(0, 32)}`;
        /**
         * ADR 0126 P3. The same door the recall keep goes through, because
         * it is the same act: material a device was shown becoming
         * something the identity keeps. This wrote the item straight into
         * the store until 2026-08-18 - explicit and unaudited, which is
         * exactly what P3 was written to end.
         */
        const releasedRead = typeof args.presenceId === 'string'
          && store.picoPresenceRegistry()
            .forIdentity(principal.picoIdentityFingerprintHex, Date.now())
            .some((presence) => presence.presenceId === args.presenceId)
          ? args.presenceId
          : undefined;
        try {
          const crossed = crossPicoStateBoundary({
            store,
            kind: 'answered_read',
            ...(releasedRead === undefined ? {} : { presenceId: releasedRead }),
            privacyDomain: kept.privacyDomain,
            owner: `pico:identity:${principal.picoIdentityFingerprintHex}`,
            controller: `pico:identity:${principal.picoIdentityFingerprintHex}`,
            contentType: 'application/json',
            content: JSON.stringify(kept.values),
            // One read, one source: the supplier revision the derivation
            // names. Counting the values would count fields, not sources.
            sourceCount: 1,
            deviceId: config.deviceId,
            memoryItemId,
            derivedFrom: buildPicoLibraryDerivation({
              supplierIdentifier: kept.supplierIdentifier,
              pin: { kind: 'commit', value: kept.commit },
              pinCoversContent: kept.pinCoversContent,
            }),
            appendEvent: ({ type, payload }) => {
              const crossingEvent = factory.create({
                deviceId: config.deviceId,
                type,
                payload,
              });
              store.append(crossingEvent);
              broadcast(crossingEvent);
            },
          });
          if (!crossed.ok) {
            return { outcome: 'invalid_arguments', result: { refusal: crossed.refusal } };
          }
          /**
           * ADR 0071. The job names what it became, so a person can unmake
           * it: `home.memory.forget` finds a kept item through its job, and
           * without this line everything kept this way was permanent.
           */
          store.picoModelJobQueue().markKept({
            jobId: args.jobId,
            memoryItemId,
            privacyDomain: kept.privacyDomain,
          });
        } catch (error) {
          return {
            outcome: 'invalid_arguments',
            result: { refusal: error instanceof Error ? error.message : 'refused' },
          };
        }
        return { outcome: 'ok', result: { memoryItemId } };
      }
      /**
       * ADR 0152. What this device's person may reach, and their own answer
       * to it - never another resident's.
       *
       * Two people's decisions about the same box are two private facts. A
       * device asking on behalf of its own person has no business learning
       * what the other decided, so the read is scoped by the sender's
       * identity rather than filtered afterwards.
       *
       * **No throughput figure travels, and the canonical encoder is why it
       * was noticed rather than why it is absent.** ADR 0107's response is
       * canonical JSON with no floating point, so `26.31 tok/s` refused at
       * the boundary - and the refusal was right for a second reason: this
       * view is ADR 0152 SE1's simple layer on the person's own device, and
       * a rate is the layer behind it. The numbers stay where the
       * measurement is.
       */
      case 'home.model.providers.read': {
        if (Object.keys(args).length !== 0 || principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const consent = store.picoModelProviderConsent();
        const mine = new Map(consent
          .listFor(principal.picoIdentityFingerprintHex)
          .map((entry) => [entry.entryId, entry]));
        // ADR 0152 SE5. Derived from settled jobs, so it costs no request
        // and reaches nothing: a surface read that probed a machine would be
        // this Home reaching outside because somebody opened a window.
        const queue = store.picoModelJobQueue();
        return {
          outcome: 'ok',
          result: {
            providers: store.picoModelProviderRegistry().list().map((record) => {
              const decided = mine.get(record.entry.entryId);
              const finding = picoModelProviderEffectiveEntry(record);
              const observation = queue.observationFor(record.entry.entryId);
              return {
                entryId: record.entry.entryId,
                model: record.entry.model.identifier,
                // ADR 0048 with ADR 0152 SE2. What the finding says this
                // machine is - sent because the decision restates it, and a
                // person cannot confirm a declaration they were never shown.
                providerClass: record.entry.providerClass,
                contextTokens: finding.measurement.capacity.contextTokens,
                measuredAt: record.entry.measurement.measuredAt,
                state: picoModelProviderState(observation),
                ...(observation.lastSettledAt === undefined
                  ? {}
                  : { stateSince: observation.lastSettledAt }),
                // ADR 0152 SE1. The consequence in words, and the absence of
                // a decision said as an absence rather than as a default.
                decided: decided !== undefined,
                sees: decided === undefined
                  ? 'nothing yet - you have not decided about this one'
                  : decided.carries === 'live_turn'
                    ? 'this conversation only'
                    : 'this conversation and what Pico remembers',
                needsCredentialToSeeMore: decided?.credentialRef === undefined,
              };
            }),
            /**
             * ADR 0142 PE2. What is being measured, and how the recent ones
             * ended - here rather than behind its own read.
             *
             * A measurement and the entry it produces are one subject, and a
             * surface that polled a dedicated route while a card worked for
             * minutes would spend ADR 0119 Q4's stranger budget on
             * bookkeeping: sixty requests a minute, shared, is the bound a
             * flood is measured against. Riding along means the settings view
             * already asking this question learns the answer.
             */
            measurements: modelProviderMeasurements.list(),
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0142 PE1/PE2 with ADR 0152. The person points the Home at a host.
       *
       * **Returns as soon as the work starts.** Measuring is minutes - long
       * generations at several context widths, an unload to time a cold load,
       * two jobs at once to count lanes - so a caller that waited would be a
       * window holding a socket open while somebody's card worked. What comes
       * back is that it began; `home.model.provider.measurements.read` says
       * how it went.
       *
       * The entry it produces is *undecided* and carries `live_turn`. ADR
       * 0151 PV1 keeps the wider allowance something a credential buys, and a
       * measurement grants nothing - ADR 0152's decision surface is what asks.
       */
      case 'home.model.provider.measure.ask': {
        if (principal === undefined
          || typeof args.reach !== 'string'
          || typeof args.model !== 'string'
          || typeof args.providerClass !== 'string'
          || (args.credentialRef !== undefined && typeof args.credentialRef !== 'string')
          || (args.credential !== undefined && typeof args.credential !== 'string')
          || !picoModelProviderClasses.includes(args.providerClass as never)) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const reach = args.reach.trim();
        const model = args.model.trim();
        if (reach === '' || model === '') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        let entryId: string;
        try {
          entryId = picoModelProviderEntryIdFor(model);
        } catch {
          return { outcome: 'invalid_arguments', result: { refusal: 'model_has_no_name' } };
        }
        /**
         * ADR 0151 PV1. A host that reads a credential is measured with one.
         *
         * **Nothing about a secured host is measurable without it.** Every
         * probe the measurement makes is a request, so an unauthenticated
         * run against an authenticating proxy observes a 401 at
         * `/api/version` and stops - no window, no throughput, no lanes, and
         * an entry nobody can write. The secret is opened here, from the
         * seal this person submitted under this exact name, and lives for
         * the length of one measurement.
         *
         * **A reference that names nothing refuses rather than measuring
         * openly.** Falling back to an unauthenticated run would answer a
         * different question than the one asked and put its answer in the
         * same field - a report saying the host refuses everything, about a
         * host that was never asked properly. ADR 0142 PE2 is what forbids
         * that: an entry carries what was observed, and a measurement of the
         * wrong path observed nothing about this one.
         *
         * The credential rides on the measurement and buys no allowance:
         * PV1's proof is spent by a person at `decision.submit`, and the
         * entry this run writes still carries `live_turn`.
         */
        let credential: string | undefined;
        let credentialRefToSeal: string | undefined;
        if (args.credential !== undefined) {
          /**
           * **The first measurement of a secured host, which had no path at
           * all.** `putCredential` refuses an entry that does not exist, an
           * entry exists only once a measurement has written one, and a
           * measurement of a host behind an authenticating proxy needs the
           * credential to get past `/api/version`. Three rules that each
           * hold on their own, closing a circle nobody drew: on a Home that
           * has never measured this host, no order of the existing calls
           * reaches it.
           *
           * So the secret may arrive with the ask, and it is *sealed after
           * the entry lands* rather than before - which keeps
           * `putCredential`'s rule exactly as it was, and leaves a
           * measurement that failed holding nobody's secret.
           *
           * It travels on this route once, the way it travels on
           * `credential.submit` once: there is no read operation, and a
           * re-measurement names the reference instead.
           */
          if (args.credential === ''
            || typeof args.credentialRef !== 'string'
            || args.credentialRef === '') {
            return { outcome: 'invalid_arguments', result: {} };
          }
          credential = args.credential;
          credentialRefToSeal = args.credentialRef;
        } else if (args.credentialRef !== undefined) {
          if (args.credentialRef === '') {
            return { outcome: 'invalid_arguments', result: {} };
          }
          const seal = store.picoModelProviderConsent().credentialSealFor(
            entryId,
            principal.picoIdentityFingerprintHex,
            args.credentialRef,
          );
          if (seal === undefined) {
            return {
              outcome: 'invalid_arguments',
              result: { refusal: 'pico_model_provider_credential_not_held' },
            };
          }
          const opened = modelProviderCredentials.open({
            seal: seal as PicoModelProviderCredentialSeal,
            entryId,
            picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
            credentialRef: args.credentialRef,
          });
          if (opened.status !== 'ok') {
            // ADR 0072 R6. A restored database holds the seal and no key,
            // which is a Home that cannot prove who it is - said in those
            // words rather than measured as a host that refuses everything.
            return {
              outcome: 'invalid_arguments',
              result: { refusal: 'pico_model_provider_credential_key_unavailable' },
            };
          }
          credential = opened.secret;
        }

        const providerClass = args.providerClass as PicoModelProviderClass;
        const startedAt = new Date().toISOString();
        const started = modelProviderMeasurements.start({
          entryId, reach, model, providerClass, at: startedAt,
        });
        if (!started.ok) {
          return { outcome: 'invalid_arguments', result: { refusal: started.refusal } };
        }
        const announce = (payload: Record<string, unknown>): void => {
          const event = factory.create({
            deviceId: config.deviceId,
            type: 'home.model_provider_measurement_changed',
            payload,
          });
          store.append(event);
          broadcast(event);
        };
        announce({ entryId, model, reach, providerClass, state: 'running' });

        /**
         * Not awaited, and the failure path is the reason it is safe: every
         * outcome lands in the live view and in the log, so a measurement
         * that throws is a measurement a person can read about rather than an
         * unhandled rejection.
         */
        void (async () => {
          try {
            const measurer = new PicoModelProviderMeasurer({
              reach, model, providerClass, entryId,
              ...(credential === undefined ? {} : { credential }),
              /**
               * ADR 0142's *residency is part of availability*, as a
               * requirement rather than a flag.
               *
               * The option exists for the development script's `--cold`, and
               * leaving it off here produced a measurement that ran fine and
               * then refused with `pico_model_provider_measured_no_residency`
               * - because an entry without a warm-up cost is one ADR 0118
               * O2's absence threshold cannot be set against, so the
               * conversion will not build it. There is one right answer from
               * the product and this is it.
               *
               * Lane counting needs no flag: it is on unless switched off,
               * and an unmeasured provider has one lane by ADR 0142's default
               * rather than by omission.
               */
              measureColdLoad: true,
              log: (line: string) => app.log.info({ entryId, reach }, line),
            });
            const report = await measurer.measure();
            const entry = picoModelProviderEntryFromMeasurement(report, {
              entryId, providerClass, measuredAt: new Date().toISOString(),
            });
            // ADR 0142 PE1. The first caller this has ever had outside a test.
            store.picoModelProviderRegistry().put(entry, new Date().toISOString());
            if (credentialRefToSeal !== undefined && credential !== undefined) {
              // Now there is an entry for it to belong to, and a measurement
              // that says what the far side does with it.
              store.picoModelProviderConsent().putCredential({
                entryId,
                picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
                credentialRef: credentialRefToSeal,
                seal: modelProviderCredentials.seal({
                  entryId,
                  picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
                  credentialRef: credentialRefToSeal,
                  secret: credential,
                }),
                at: new Date().toISOString(),
              });
            }
            modelProviderMeasurements.settle({
              entryId, at: new Date().toISOString(), notes: report.notes,
            });
            announce({ entryId, model, reach, providerClass, state: 'settled' });
          } catch (error: unknown) {
            /**
             * ADR 0118 O4. A host that could not be measured is a fact about
             * the host, said in the words the measurement used. Every refusal
             * `picoModelProviderEntryFromMeasurement` throws is one a person
             * can act on - a context that spilled, a residency it could not
             * time - so none of them are flattened into "failed".
             */
            const refusal = error instanceof Error ? error.message : 'measurement_failed';
            modelProviderMeasurements.settle({
              entryId, at: new Date().toISOString(), refusal,
            });
            announce({ entryId, model, reach, providerClass, state: 'failed', refusal });
          }
        })();

        return { outcome: 'ok', result: { entryId, state: 'running' } };
      }
      /**
       * ADR 0142 PE1. Forgets a measured machine, and every decision about
       * it.
       *
       * **The decisions go rather than being revoked.** Revoking keeps the
       * row so "withdrew" stays distinguishable from "never asked", which is
       * right while the entry exists; once it does not, there is nothing for
       * that distinction to be about, and an entry id derived from the model
       * name means a later measurement of the same model would inherit
       * somebody's old answer about a different finding.
       */
      case 'home.model.provider.forget': {
        if (principal === undefined || typeof args.entryId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const registry = store.picoModelProviderRegistry();
        if (registry.get(args.entryId) === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_measured' } };
        }
        store.picoModelProviderConsent().forget(args.entryId);
        registry.remove(args.entryId);
        return { outcome: 'ok', result: { forgotten: true } };
      }
      /**
       * ADR 0151 PV1 with ADR 0138 CO1. A secret arrives, and stops being
       * one.
       *
       * Sealed in the same breath it is received: nothing writes it to a
       * log, nothing keeps it in a field, and the reply carries the
       * reference rather than any part of it. There is no read-back
       * operation, which is what makes "the credential is Pico's" a property
       * of the shape rather than a promise about behaviour.
       *
       * A person may only supply one for themselves, because `principal` is
       * where the identity comes from - there is no argument for it, which
       * is ADR 0148 EX2's construction applied to a second subject.
       */
      case 'home.model.provider.credential.submit': {
        if (principal === undefined
          || typeof args.entryId !== 'string'
          || typeof args.credentialRef !== 'string'
          || typeof args.secret !== 'string'
          || args.credentialRef === ''
          || args.secret === ''
          || Object.keys(args).length !== 3) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        try {
          store.picoModelProviderConsent().putCredential({
            entryId: args.entryId,
            picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
            credentialRef: args.credentialRef,
            seal: modelProviderCredentials.seal({
              entryId: args.entryId,
              picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
              credentialRef: args.credentialRef,
              secret: args.secret,
            }),
            at: new Date().toISOString(),
          });
        } catch (error) {
          return {
            outcome: 'invalid_arguments',
            result: { refusal: error instanceof Error ? error.message : 'refused' },
          };
        }
        return { outcome: 'ok', result: { credentialRef: args.credentialRef } };
      }
      case 'home.model.provider.decision.submit': {
        if (principal === undefined
          || typeof args.entryId !== 'string'
          || typeof args.providerClass !== 'string'
          || typeof args.carries !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        try {
          store.picoModelProviderConsent().decide({
            entryId: args.entryId,
            picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
            providerClass: args.providerClass as PicoModelProviderClass,
            carries: args.carries as PicoModelProviderAllowance,
            ...(typeof args.credentialRef === 'string'
              ? { credentialRef: args.credentialRef }
              : {}),
            at: new Date().toISOString(),
          });
        } catch (error) {
          // The refusal travels as itself. ADR 0151 PV4's missing credential
          // is a sentence about what the decision needed, and a device that
          // received `invalid_arguments` would have to guess it.
          return {
            outcome: 'invalid_arguments',
            result: { refusal: error instanceof Error ? error.message : 'invalid' },
          };
        }
        return { outcome: 'ok', result: { decided: true } };
      }
      case 'home.model.provider.decision.revoke': {
        if (principal === undefined || typeof args.entryId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        store.picoModelProviderConsent().revoke(
          args.entryId,
          principal.picoIdentityFingerprintHex,
          new Date().toISOString(),
        );
        return { outcome: 'ok', result: { revoked: true } };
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
