import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type PicoDepotView, picoDepotState } from '@pico/module-depot/depot';
import type { PicoEvent, PicoLinkDirectOperation } from '@pico/protocol';
import {
  type PicoDepotManifest,
  parsePicoDepotManifest,
  picoDepotSupplierNeedsFromPerson,
} from '@pico/protocol/depot-manifest';
import type { PicoModuleManifest } from '@pico/protocol/module';
import {
  type PicoActionEffect,
  type PicoActionFactType,
  resolvePicoActionApproval,
} from './action-path.js';
import type { CoreConfig } from './config.js';
import type { PicoDepotWorkspace } from './depot-workspace.js';
import type { EventFactory } from './event-factory.js';
import type { EventStore, PicoDepotAttachment } from './event-store.js';
import type { PicoLinkDirectExecution, PicoLinkDirectPrincipal } from './link-direct.js';
import { type PicoPendingActions, maxPicoActionApprovalWindowMs } from './pending-action.js';

/**
 * What a sweep did, and what stopped it before it could do anything.
 *
 * A count alone answers "how many" and cannot answer "why none", which are
 * different questions to a person who just pressed a button.
 */
export interface PicoDepotSweepResult {
  requested: number;
  blocked?: 'effects_not_consented';
}

export type PicoLinkSupplyOperation = Extract<PicoLinkDirectOperation,
  | 'home.suppliers.read'
  | 'home.supplier.attach'
  | 'home.supplier.reach.decide'
  | 'home.supplier.detach'
  | 'home.depots.read'
  | 'home.depot.attach'
  | 'home.depot.reach.decide'
  | 'home.depot.offer.accept'
  | 'home.depot.fetch.ask'
  | 'home.depot.detach'
  | 'home.rule.decide'
  | 'home.rule.forget'
  | 'home.modules.consent.read'
  | 'home.modules.consent.record'
  | 'home.action.approval.read'
  | 'home.action.approval.resolve'>;

/**
 * Was von aussen ins Home kommt und was es dort darf (Reviewpaket P8, Befund
 * B291): Lieferanten, Depots, Module, Regeln und die Rueckfrage vor einer
 * Handlung.
 *
 * Die Grenze hier ist die Zustimmung einer Person (ADR 0138, ADR 0139, ADR
 * 0143). Angehaengt ist nicht erlaubt, und erlaubt ist nicht ungefragt.
 *
 * **Hier wird nichts angeboten.** Welche Operation aus der Ferne erreichbar
 * ist, steht allein in `dispatchPicoLinkOperation` in `app.ts` (ADR 0107).
 * Woertlich von dort umgezogen.
 */
export function createPicoLinkSupplyOperations({
  store,
  factory,
  config,
  broadcast,
  depotWorkspace,
  picoDepotViewFor,
  depotFetchPrivacyDomain,
  sweepPicoDepotFetches,
  shippedModuleManifests,
  pendingActions,
  moduleEffectsFor,
  emitActionFact,
}: {
  store: EventStore;
  factory: EventFactory;
  config: Pick<CoreConfig, 'deviceId'>;
  broadcast: (event: PicoEvent) => void;
  depotWorkspace: PicoDepotWorkspace;
  picoDepotViewFor: (attachment: PicoDepotAttachment) => PicoDepotView;
  depotFetchPrivacyDomain: string;
  sweepPicoDepotFetches: (
    asked: boolean,
    approvalWindow?: {
      presenceSessionId: string;
      endsAtMs: number;
      startedAtMs: number;
      durationMs: number;
    },
  ) => PicoDepotSweepResult;
  shippedModuleManifests: readonly PicoModuleManifest[];
  pendingActions: PicoPendingActions;
  moduleEffectsFor: (asked: boolean) => Record<string, PicoActionEffect>;
  emitActionFact: (type: PicoActionFactType, payload: Record<string, unknown>) => string;
}) {
  /**
   * ADR 0143 DP3 with ADR 0137 IN5. Every supplier a fetched depot declares,
   * whether or not anybody has attached it.
   *
   * **The declared side had no reader at all until 2026-08-17.** A depot could
   * be attached, permitted and fetched, its `pico-depot.json` landed on disk
   * naming a library supplier - and `home.suppliers.read` answered with the
   * empty list, because it listed only *attachments* and nothing in the
   * product could make one. `attachPicoSupplier` had no caller outside its own
   * tests, `picoDepotSupplierNeedsFromPerson` had none at all, and the window's
   * supplier section hid itself on every real Home. A live walk found it: the
   * material was on disk and the person was shown nothing.
   *
   * Declared and attached are two states rather than one absence (ADR 0117
   * X1). "This depot brings a library and nobody has said where its material
   * belongs" is a sentence a person can act on; an empty list is not.
   */
  function depotDeclaredSuppliers(): ReadonlyArray<{
    remote: string;
    declaration: PicoDepotManifest['suppliers'][number];
  }> {
    const declared: Array<{
      remote: string;
      declaration: PicoDepotManifest['suppliers'][number];
    }> = [];
    for (const attachment of store.picoDepotAttachments()) {
      const manifestPath = join(
        depotWorkspace.pathFor(attachment.pin.remote),
        'pico-depot.json',
      );
      if (!existsSync(manifestPath)) {
        // Attached but never fetched, or fetched and the manifest is not
        // there. Neither is a declaration.
        continue;
      }
      try {
        const manifest = parsePicoDepotManifest(
          JSON.parse(readFileSync(manifestPath, 'utf8')),
        );
        for (const declaration of manifest.suppliers) {
          declared.push({ remote: attachment.pin.remote, declaration });
        }
      } catch {
        // Same posture as `depotLibrarySuppliers`: a manifest that does not
        // parse is one Pico will not act on, and it will not half-read it
        // either.
        continue;
      }
    }
    return Object.freeze(declared);
  }

  /**
   * ADR 0140 RL4 mit ADR 0139 AC4. Jeder Effekt, dem jemand zugestimmt hat.
   *
   * Über die geschlossene Modulliste gebildet und nicht über eine zweite
   * Abfrage: welche Module es gibt, ist ADR 0127s Entscheidung, und eine
   * eigene Liste daneben wäre eine, die von ihr abweichen kann. Was pro Modul
   * zugestimmt wurde, steht im Speicher - ein Modul, dem niemand zugestimmt
   * hat, trägt hier nichts bei.
   */
  const consentedModuleEffects = () => shippedModuleManifests
    .flatMap((manifest) => store.picoModuleEffectConsent(manifest.identifier));

  return async (
    operation: PicoLinkSupplyOperation,
    args: Record<string, unknown>,
    principal: PicoLinkDirectPrincipal,
  ): Promise<PicoLinkDirectExecution> => {
    switch (operation) {
      /**
       * ADR 0138 CO3/CO4. What is attached, and whether it may reach.
       *
       * The list carries no slots, no coverage and no privacy domain - a
       * person deciding whether something may spend their money needs to
       * know what it is and what it may do, not how it is wired.
       */
      case 'home.suppliers.read': {
        if (Object.keys(args).length !== 0 || principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            suppliers: store.picoSupplierAttachments().map((attachment) => ({
              identifier: attachment.identifier,
              kind: attachment.kind,
              mayReachOutside: attachment.mayReachOutside,
              mayReachUnasked: attachment.mayReachUnasked,
              attachedAt: attachment.attachedAt,
            })),
            /**
             * ADR 0143 DP3. What a fetched depot brings and nobody has
             * accepted yet, with the one thing it cannot supply itself.
             *
             * `slots` and `coverage` stay off this list for the same reason
             * they are off the one above: what a supplier is wired to is not
             * what a person deciding where its material belongs needs to
             * read.
             */
            declared: depotDeclaredSuppliers()
              .filter(({ declaration }) =>
                store.picoSupplierAttachment(declaration.identifier) === undefined)
              .map(({ remote, declaration }) => ({
                identifier: declaration.identifier,
                kind: declaration.kind,
                remote,
                needs: picoDepotSupplierNeedsFromPerson(),
              })),
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0143 DP3 with ADR 0137 IN5. The person says where a declared
       * supplier's material belongs, which is what attaches it.
       *
       * **What is recorded comes from the depot's declaration**, never from
       * the caller, in the idiom `home.modules.consent.record` uses: a
       * device naming its own slots and coverage would be writing the
       * capabilities it is about to be granted. The caller names which
       * supplier it is answering about and supplies the single field a depot
       * may not supply - exactly the one
       * `picoDepotSupplierNeedsFromPerson` names, which until now was a
       * value nothing read.
       *
       * Attaching creates no reach. ADR 0138 CO3/CO4 stays a separate
       * decision on `home.supplier.reach.decide`, and the row is written
       * with both switches off.
       */
      case 'home.supplier.attach': {
        if (principal === undefined
          || typeof args.identifier !== 'string'
          || typeof args.privacyDomain !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const found = depotDeclaredSuppliers()
          .find(({ declaration }) => declaration.identifier === args.identifier);
        if (found === undefined) {
          // Named rather than generic: a person who mistyped, and a person
          // whose depot has not been fetched yet, are told different things
          // by this answer and the depot list beside it.
          return { outcome: 'invalid_arguments', result: { refusal: 'not_declared' } };
        }
        try {
          const attached = store.attachPicoSupplier({
            manifest: {
              identifier: found.declaration.identifier,
              kind: found.declaration.kind,
              slots: found.declaration.slots,
              coverage: found.declaration.coverage,
              // The person's word, and the only field that is theirs.
              privacyDomain: args.privacyDomain,
            },
            attachedAt: new Date().toISOString(),
          });
          const attachEvent = factory.create({
            deviceId: config.deviceId,
            type: 'home.supplier_attachment_changed',
            payload: {
              identifier: attached.identifier,
              mayReachOutside: false,
              mayReachUnasked: false,
            },
          });
          store.append(attachEvent);
          broadcast(attachEvent);
          return {
            outcome: 'ok',
            result: { identifier: attached.identifier, privacyDomain: attached.privacyDomain },
          };
        } catch (error: unknown) {
          // The parser's refusal and the ceiling's refusal both arrive here
          // and both are things a person can act on, so both are named.
          const reason = error instanceof Error ? error.message : 'supplier_attach_failed';
          return { outcome: 'invalid_arguments', result: { refusal: reason } };
        }
      }
      /**
       * ADR 0138 CO3/CO4. The two decisions, made where the person is.
       *
       * **They were unreachable until 2026-08-17.** The columns, the CHECK
       * that keeps unasked from being granted without asked, and the
       * content-free event all existed; `setPicoSupplierReach` had no caller
       * outside its own tests, so both defaults were the only state a Home
       * could be in. An ADR titled "off until someone says so" had nowhere
       * for anybody to say so.
       *
       * One operation for both, because CO4 depends on CO3: two would let a
       * client grant the second and then fail the first, and the database
       * would refuse the pair it was told to write in an order it did not
       * choose.
       */
      case 'home.supplier.reach.decide': {
        if (principal === undefined
          || typeof args.identifier !== 'string'
          || typeof args.mayReachOutside !== 'boolean'
          || typeof args.mayReachUnasked !== 'boolean') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (store.picoSupplierAttachment(args.identifier) === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_attached' } };
        }
        if (args.mayReachUnasked && !args.mayReachOutside) {
          // Named rather than left to the CHECK, because a person is owed
          // the reason: unasked traffic is visible to nobody, so it cannot
          // be the only thing they allowed.
          return {
            outcome: 'invalid_arguments',
            result: { refusal: 'unasked_needs_reaching' },
          };
        }
        store.setPicoSupplierReach({
          identifier: args.identifier,
          mayReachOutside: args.mayReachOutside,
          mayReachUnasked: args.mayReachUnasked,
          decidedAt: new Date().toISOString(),
        });
        // Content-free, in ADR 0129 SR6's shape: which supplier, and which
        // way. What it is for is nobody's business but the person's.
        const reachEvent = factory.create({
          deviceId: config.deviceId,
          type: 'home.supplier_attachment_changed',
          payload: {
            identifier: args.identifier,
            mayReachOutside: args.mayReachOutside,
            mayReachUnasked: args.mayReachUnasked,
          },
        });
        store.append(reachEvent);
        broadcast(reachEvent);
        return { outcome: 'ok', result: { decided: true } };
      }
      /**
       * ADR 0136 with ADR 0129 SR6. Stopping is not forgetting.
       *
       * **Nothing derived is touched.** What Pico read out of a library is
       * an ordinary memory item under ordinary custody, and it stays exactly
       * where it is - the thing being taken back is the library, which Pico
       * never owned.
       */
      case 'home.supplier.detach': {
        if (principal === undefined || typeof args.identifier !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (store.picoSupplierAttachment(args.identifier) === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_attached' } };
        }
        store.detachPicoSupplier(args.identifier);
        const detachedEvent = factory.create({
          deviceId: config.deviceId,
          type: 'home.supplier_attachment_changed',
          payload: {
            identifier: args.identifier,
            mayReachOutside: false,
            mayReachUnasked: false,
          },
        });
        store.append(detachedEvent);
        broadcast(detachedEvent);
        return { outcome: 'ok', result: { detached: true } };
      }
      /**
       * ADR 0143 DP1. What is pinned, and at which commit.
       *
       * The commit travels whole rather than shortened: a person deciding
       * about material is entitled to the revision it is at, and a surface
       * that wants twelve characters can take them.
       */
      case 'home.depots.read': {
        if (Object.keys(args).length !== 0 || principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            depots: store.picoDepotAttachments().map((attachment) => ({
              remote: attachment.pin.remote,
              commit: attachment.pin.commit,
              mayFetch: attachment.mayFetch,
              mayFetchUnasked: attachment.mayFetchUnasked,
              acceptedAt: attachment.acceptedAt,
              /**
               * ADR 0143 DP1. Das Zustandswort kommt aus dem Modul, nicht
               * von hier - und bis zum 2026-08-25 kam es nirgendwo an:
               * `picoDepotState` war gebaut, geprüft und im ganzen Produkt
               * unerreicht, also war `offered` ein Zustand, den ein Typ
               * kannte und ein Mensch nie sah.
               *
               * Das Wort reist, der Satz nicht. Welche Worte daraus werden,
               * entscheidet die Fläche - `check-one-voice` hält fest, dass
               * hier nichts formuliert wird.
               */
              state: picoDepotState(picoDepotViewFor(attachment)),
              ...(attachment.offeredCommit === undefined
                ? {}
                : { offeredCommit: attachment.offeredCommit }),
            })),
            /**
             * ADR 0140 RL4 mit ADR 0143 DP8. Ob ein planmäßiger Lauf ohne
             * Anwesende handeln darf - und **in welcher Domäne** der Home
             * das entscheidet.
             *
             * Die Domäne reist mit, statt dass das Fenster sie kennt: ADR
             * 0143 DP6 sagt, ein Depot lebt in keinem Raum, und ADR 0140 RL6
             * verlangt trotzdem, dass jede Entscheidung ihren nennt. Welchen
             * der Home dafür wählt, ist seine Sache; eine Fläche, die ihn
             * mitschreibt, wäre die zweite Stelle, an der er steht.
             */
            unattendedFetching: {
              effectName: 'depot.fetch',
              privacyDomain: depotFetchPrivacyDomain,
              ...(store.picoRuleDecision({
                effectName: 'depot.fetch',
                privacyDomain: depotFetchPrivacyDomain,
              }) === undefined
                ? {}
                : {
                  decision: store.picoRuleDecision({
                    effectName: 'depot.fetch',
                    privacyDomain: depotFetchPrivacyDomain,
                  }),
                }),
            },
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0143 DP1. A person says this material may be here, from the
       * device they are holding.
       *
       * **Attaching creates no reach**, which is why the decision below is a
       * separate operation rather than a field here: saying "this corpus is
       * mine" and saying "go and get it, unwatched" are two decisions, and
       * one call doing both would collapse them at the moment a person is
       * least likely to notice.
       *
       * The Foundation route has done this since ADR 0143 and refuses an
       * operator session, because whose corpus this is is not
       * administration's to answer (ADR 0087). This is the same refusal seen
       * from the other side: the person's own device is where the answer
       * comes from.
       */
      case 'home.depot.attach': {
        if (principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        try {
          const attached = store.attachPicoDepot({
            /**
             * The arguments go to the parser whole rather than being picked
             * apart here. A handler that built `{ remote, commit }` from
             * them would silently drop a `branch` and answer as though the
             * caller had merely mistyped a commit - and ADR 0143 DP1's
             * refusal exists precisely to tell somebody that tracking a ref
             * is the thing this cannot do.
             */
            pin: args,
            acceptedAt: new Date().toISOString(),
            acceptedBy: principal.picoIdentityFingerprintHex,
          });
          return {
            outcome: 'ok',
            result: {
              remote: attached.pin.remote,
              commit: attached.pin.commit,
              // Said back rather than assumed: a person who attached
              // something is owed the fact that nothing will be fetched
              // until they say so.
              mayFetch: attached.mayFetch,
              mayFetchUnasked: attached.mayFetchUnasked,
            } as unknown as Record<string, unknown>,
          };
        } catch (error) {
          /**
           * The parser's name travels, and one of them is the point of the
           * gate: a caller naming a branch, a tag or a channel is refused as
           * `pico_depot_cannot_follow_a_ref` rather than as a shape failure,
           * because it is not a typo - it is a request for the thing ADR
           * 0143 DP1 exists to prevent, and it should be told so.
           */
          return {
            outcome: 'invalid_arguments',
            result: { refusal: error instanceof Error ? error.message : 'invalid_depot_pin' },
          };
        }
      }
      /** ADR 0138 CO3/CO4 for a depot: the two decisions, again as two. */
      case 'home.depot.reach.decide': {
        if (principal === undefined
          || typeof args.remote !== 'string'
          || typeof args.mayFetch !== 'boolean'
          || typeof args.mayFetchUnasked !== 'boolean') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (args.mayFetchUnasked && !args.mayFetch) {
          return {
            outcome: 'invalid_arguments',
            result: { refusal: 'unasked_needs_fetching' },
          };
        }
        try {
          store.setPicoDepotReach({
            remote: args.remote,
            mayFetch: args.mayFetch,
            mayFetchUnasked: args.mayFetchUnasked,
          });
        } catch (error) {
          return {
            outcome: 'invalid_arguments',
            result: {
              refusal: error instanceof Error && /not_attached/u.test(error.message)
                ? 'not_attached'
                : 'invalid_depot_reach',
            },
          };
        }
        const depotEvent = factory.create({
          deviceId: config.deviceId,
          type: 'home.supplier_attachment_changed',
          // Content-free, and the remote is what identifies a depot. Which
          // material it holds is nobody's business but the person's.
          payload: {
            identifier: args.remote,
            mayReachOutside: args.mayFetch,
            mayReachUnasked: args.mayFetchUnasked,
          },
        });
        store.append(depotEvent);
        broadcast(depotEvent);
        return { outcome: 'ok', result: { decided: true } };
      }
      /**
       * ADR 0143 DP1. Ein Angebot annehmen, indem man seinen Commit nennt.
       *
       * Der Home baut das Angebot aus dem, was er gespeichert hat, und
       * vergleicht es mit dem, was die Person genannt hat. Ein Fetch, der
       * zwischen der Frage und der Antwort gelandet ist, erzeugt damit einen
       * Unterschied und wird abgelehnt - das ist der Unterschied zwischen
       * „ich habe zugestimmt, diesen Code auszuführen" und „ich habe
       * zugestimmt, auszuführen, was gerade das Neueste war".
       *
       * Kein Fetch hier. Das Annehmen bewegt den Pin; das Holen ist ADR 0138
       * CO3/CO4s eigene Entscheidung und läuft über den Sweep, der sie liest.
       */
      case 'home.depot.offer.accept': {
        if (principal === undefined
          || typeof args.remote !== 'string'
          || typeof args.acceptedCommit !== 'string'
          || Object.keys(args).length !== 2) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const attachment = store.picoDepotAttachment(args.remote);
        if (attachment === undefined || attachment.offeredCommit === undefined) {
          // Ein Depot, das es nicht gibt, und eines ohne Angebot bekommen
          // dasselbe Wort: das Nein ist kein Verzeichnis (ADR 0077 C4), und
          // beide Male gibt es nichts anzunehmen.
          return { outcome: 'invalid_arguments', result: { refusal: 'no_offer_standing' } };
        }
        try {
          const offer = store.picoDepotOffer({
            remote: args.remote,
            seenCommit: attachment.offeredCommit,
          });
          if (offer === null) {
            return { outcome: 'invalid_arguments', result: { refusal: 'no_offer_standing' } };
          }
          const moved = store.acceptPicoDepotOffer({
            offer,
            acceptedCommit: args.acceptedCommit,
            acceptedAt: new Date().toISOString(),
          });
          return {
            outcome: 'ok',
            result: { remote: moved.pin.remote, commit: moved.pin.commit },
          };
        } catch (refused) {
          return {
            outcome: 'invalid_arguments',
            result: { refusal: refused instanceof Error ? refused.message : 'refused' },
          };
        }
      }
      case 'home.depot.fetch.ask': {
        if (principal === undefined
          || typeof args.presenceSessionId !== 'string'
          || args.presenceSessionId.trim() === '') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const startedAtMs = Date.now();
        const before = pendingActions.size();
        const swept = sweepPicoDepotFetches(true, {
          presenceSessionId: args.presenceSessionId,
          startedAtMs,
          durationMs: maxPicoActionApprovalWindowMs,
          endsAtMs: startedAtMs + maxPicoActionApprovalWindowMs,
        });
        return {
          outcome: 'ok',
          result: {
            requested: swept.requested,
            // ADR 0117 X1. Present only when something stood in the way, so
            // a quiet sweep and a blocked one are not the same answer with a
            // different number in it.
            ...(swept.blocked === undefined ? {} : { blocked: swept.blocked }),
            // What is now waiting for this session, so a device does not
            // have to ask a second question to learn it asked one.
            waiting: pendingActions.forSession(args.presenceSessionId),
            asked: pendingActions.size() - before,
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0143 DP8 with ADR 0141 RN4. A person asking for a fetch now.
       *
       * The session comes from the device, which is the only party that
       * knows a person is in front of it. An invented one buys nothing: only
       * the same session may answer, and a device can only ever answer its
       * own question.
       *
       * **The window is the device's, and bounded here.** A caller naming an
       * hour would be naming a standing grant with a number attached, which
       * is the thing RN4's two clocks exist to stop.
       */
      case 'home.depot.detach': {
        if (principal === undefined || typeof args.remote !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (store.picoDepotAttachment(args.remote) === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_attached' } };
        }
        /**
         * ADR 0143 DP8. **The row first, then the files.** ADR 0070's
         * tombstone posture: the attachment record decides and the
         * filesystem is brought to it, so an interruption leaves a directory
         * with no attachment behind it rather than an attachment pointing at
         * nothing - and the boot-time orphan sweep already knows how to
         * clear the first. Done now rather than left to that sweep, because
         * until it runs there is executable code on disk that no attachment
         * stands behind, which is what a supplier process is pointed at.
         */
        store.detachPicoDepot(args.remote);
        depotWorkspace.detach(args.remote);
        const depotDetached = factory.create({
          deviceId: config.deviceId,
          type: 'home.supplier_attachment_changed',
          payload: {
            identifier: args.remote,
            mayReachOutside: false,
            mayReachUnasked: false,
          },
        });
        store.append(depotDetached);
        broadcast(depotDetached);
        return { outcome: 'ok', result: { detached: true } };
      }
      /**
       * ADR 0140 RL4. Eine Regel aufzeichnen.
       *
       * Nur über einen Effekt, dem jemand zugestimmt hat: eine Regel über
       * etwas, das kein Modul erklärt hat, spricht über nichts, und sie
       * stünde da, bis irgendwann ein Modul den Namen benutzt - dann gälte
       * eine Entscheidung, die niemand über *diesen* Effekt getroffen hat.
       */
      case 'home.rule.decide': {
        if (principal === undefined
          || typeof args.effectName !== 'string'
          || typeof args.privacyDomain !== 'string'
          || args.privacyDomain.trim() === ''
          || (args.decision !== 'allow'
            && args.decision !== 'require_approval'
            && args.decision !== 'deny')
          || Object.keys(args).length !== 3) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (!consentedModuleEffects().some((effect) => effect.name === args.effectName)) {
          return { outcome: 'invalid_arguments', result: { refusal: 'effect_not_consented' } };
        }
        store.setPicoRuleDecision({
          effectName: args.effectName,
          privacyDomain: args.privacyDomain,
          decision: args.decision,
          decidedAt: new Date().toISOString(),
        });
        // Inhaltsfrei, in derselben Form wie Aktivierung und Aufzeichnung:
        // welcher Effekt, welche Domäne, welche der drei Antworten. Wofür
        // die Person das entschieden hat, geht niemanden etwas an.
        const ruledEvent = factory.create({
          deviceId: config.deviceId,
          type: 'home.rule_decision_changed',
          payload: {
            effectName: args.effectName,
            privacyDomain: args.privacyDomain,
            decision: args.decision,
          },
        });
        store.append(ruledEvent);
        broadcast(ruledEvent);
        return { outcome: 'ok', result: { decided: true } };
      }
      /**
       * ADR 0140 RL4. Eine Regel zurücknehmen, so dass wieder keine gilt.
       *
       * Abwesend ist nicht `deny`: die Zustimmung sagt weiter, dass dieser
       * Effekt existieren darf, und die Antwort fällt wieder aus der
       * Risikoklasse. Deshalb ein eigener Vorgang statt „auf require_approval
       * zurückstellen" - das wäre für einen `local_write` Effekt strenger als
       * vorher, also eine Rücknahme, die eine Verschärfung ist.
       */
      case 'home.rule.forget': {
        if (principal === undefined
          || typeof args.effectName !== 'string'
          || typeof args.privacyDomain !== 'string'
          || Object.keys(args).length !== 2) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const forgotten = store.forgetPicoRuleDecision({
          effectName: args.effectName,
          privacyDomain: args.privacyDomain,
        });
        if (forgotten !== 'forgotten') {
          return { outcome: 'invalid_arguments', result: { refusal: 'no_rule' } };
        }
        const forgottenEvent = factory.create({
          deviceId: config.deviceId,
          type: 'home.rule_decision_changed',
          payload: {
            effectName: args.effectName,
            privacyDomain: args.privacyDomain,
            // Was jetzt gilt, ist keine Regel - und `none` sagt das, statt
            // die Abwesenheit als `require_approval` zu verkleiden.
            decision: 'none',
          },
        });
        store.append(forgottenEvent);
        broadcast(forgottenEvent);
        return { outcome: 'ok', result: { forgotten: true } };
      }
      /**
       * ADR 0139 AC4. What each module declares it will do, against what
       * was agreed to.
       *
       * The drift is returned rather than a boolean, in ADR 0127 M4's
       * posture: somebody being asked is told what moved, not merely that
       * something did. `declares` carries the sentences themselves, because
       * a list of effect names is not a thing a person can agree to.
       */
      case 'home.modules.consent.read': {
        if (principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            awaiting: store.picoModulesAwaitingConsent(shippedModuleManifests)
              .map((entry) => ({
                identifier: entry.identifier,
                drift: entry.drift,
                declares: shippedModuleManifests
                  .find((manifest) => manifest.identifier === entry.identifier)?.effects ?? [],
              })),
            /**
             * Befund B184, Nutzerentscheidung 9: was schon zugestimmt ist,
             * und wann. `awaiting` allein beantwortet nur, was noch fragt -
             * *"wann habe ich dem zugestimmt"* stand nirgends, obwohl der
             * Zeitpunkt seit jeher geschrieben wird.
             */
            agreed: store.picoModuleConsentInstants(),
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0139 AC4. The person agrees to what one module declares now.
       *
       * **What is recorded is the manifest, never what the caller sent.** A
       * device naming its own effects would be writing the record of what
       * was agreed from the side that benefits from it; the caller names
       * which module it is answering about, and the Home reads the sentences
       * out of the manifest it shipped.
       *
       * Activation is untouched by saying so - the module was already on
       * (ADR 0127 M3), and this is the separate statement that it may act.
       */
      case 'home.modules.consent.record': {
        if (principal === undefined || typeof args.identifier !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const manifest = shippedModuleManifests
          .find((entry) => entry.identifier === args.identifier);
        if (manifest === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'unknown_module' } };
        }
        if (!store.picoActiveModules().includes(manifest.identifier)) {
          // Consenting to what an inactive module would do records an
          // agreement about behaviour that is switched off, which is an
          // answer to a question nobody is being asked.
          return { outcome: 'invalid_arguments', result: { refusal: 'module_not_active' } };
        }
        store.setPicoModuleActivation({
          decidedAt: new Date().toISOString(),
          changes: [{
            identifier: manifest.identifier,
            active: true,
            effects: manifest.effects,
          }],
        });
        const consentEvent = factory.create({
          deviceId: config.deviceId,
          type: 'home.module_activation_changed',
          payload: {
            // Content-free, and the direction is neither: nothing was
            // enabled or disabled, an agreement was recorded.
            consented: [manifest.identifier],
          },
        });
        store.append(consentEvent);
        broadcast(consentEvent);
        return { outcome: 'ok', result: { recorded: manifest.effects.length } };
      }
      /** ADR 0141 RN4. What stands, for the session that was asked. */
      case 'home.action.approval.read': {
        if (principal === undefined || typeof args.presenceSessionId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            waiting: pendingActions.forSession(args.presenceSessionId),
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0141 RN4. The answer, in the session the question was asked in.
       *
       * `approved` may be absent, and that is a third state rather than a
       * missing second: a person who was asleep did not refuse, and the
       * window expiring is `unanswered`.
       */
      case 'home.action.approval.resolve': {
        if (principal === undefined
          || typeof args.requestedEventId !== 'string'
          || typeof args.presenceSessionId !== 'string'
          || (args.approved !== undefined && typeof args.approved !== 'boolean')) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const taken = pendingActions.take(args.requestedEventId, args.presenceSessionId);
        if (!taken.ok) {
          return { outcome: 'invalid_arguments', result: { refusal: taken.refusal } };
        }
        const resolved = resolvePicoActionApproval({
          decided: taken.entry.decided,
          presenceSessionId: args.presenceSessionId,
          ...(args.approved === undefined ? {} : { approved: args.approved }),
          nowMs: Date.now(),
          monotonicNowMs: performance.now(),
          // Die Frage entstand, weil jemand danebenstand, und die Antwort
          // kommt von derselben Person - also fragt dieser Abruf mit.
          effects: moduleEffectsFor(true),
          emit: emitActionFact,
        });
        return {
          outcome: 'ok',
          result: {
            outcome: resolved.outcome,
            ran: resolved.ran,
            ...(resolved.succeeded === undefined ? {} : { succeeded: resolved.succeeded }),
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
