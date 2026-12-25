import { randomBytes } from 'node:crypto';
import {
  verifyPicoIdentityDetachedSignature,
  verifyPicoIdentityKeyRecordFingerprint,
} from '@pico/identity';
import { picoCalendarDueEntriesView } from '@pico/module-calendar/calendar';
import {
  type PicoEvent,
  type PicoHomeDomainReadGrantRecord,
  type PicoIdentityKeyRecordSignatureInput,
  type PicoLinkDirectOperation,
  buildPicoMemoryKeyExportSignatureInput,
  buildPicoMemoryKeyImportSignatureInput,
  maxPicoMemoryKeyImportEntries,
  maxPicoMemoryKeyStatementSkewMs,
  picoIdentitySuite,
  picoMemoryKeyImportEntry,
} from '@pico/protocol';
import { hasExactKeys, isHexOfBytes } from '@pico/protocol/canonical-bytes';
import { type PicoModelJob, picoModelJobRefusal } from '@pico/protocol/model-job';
import { isPicoPrivacyDomain } from '@pico/protocol/privacy-domain';
import sodium from 'libsodium-wrappers-sumo';
import type { CoreConfig } from './config.js';
import type { DomainReadership } from './domain-readership.js';
import type { EventFactory } from './event-factory.js';
import type { EventStore } from './event-store.js';
import type { AppendServerEvent } from './foundation-response.js';
import type { KeyStore } from './key-store.js';
import type { PicoLinkDirectExecution, PicoLinkDirectPrincipal } from './link-direct.js';
import type { MemoryItem } from './memory-store.js';
import { pickPicoDecidedModelEntry } from './model-provider-registry.js';
import {
  maxPicoRecallCandidates,
  picoRecallItemOf,
  picoRecallJob,
  picoRecallPlan,
} from './recall.js';
import { isRecord } from './request-fields.js';
import { parsePicoHomeDomainReadGrantStatement } from './signed-statements.js';
import { crossPicoStateBoundary } from './state-crossing.js';

export type PicoLinkMemoryOperation = Extract<PicoLinkDirectOperation,
  | 'home.domain.read-grant.submit'
  | 'home.recall.ask'
  | 'home.recall.read'
  | 'home.recall.forget'
  | 'home.recall.keep'
  | 'home.memory.forget'
  | 'home.memory.keys.export.submit'
  | 'home.memory.keys.import.submit'
  | 'home.time_bound_entries.read'
  | 'home.time_bound_entry.acknowledge'>;

/**
 * Was eine Person ihr Home ueber die eigenen Erinnerungen fragt und tun laesst
 * (Reviewpaket P8, Befund B291): erinnern, behalten, vergessen, Schluessel
 * sichern, Faelliges bestaetigen.
 *
 * Die Grenze hier ist die Leserschaft einer Domaene (ADR 0077): dieses Home
 * benutzen zu duerfen und diese Domaene lesen zu duerfen, sind zwei
 * Befugnisse, und der versiegelte Kanal hat nur die erste beantwortet.
 *
 * **Hier wird nichts angeboten.** Welche Operation aus der Ferne erreichbar
 * ist, steht allein in `dispatchPicoLinkOperation` in `app.ts` (ADR 0107).
 * Woertlich von dort umgezogen.
 */
export function createPicoLinkMemoryOperations({
  store,
  keyStore,
  readership,
  factory,
  config,
  broadcast,
  appendServerEvent,
  kickModelJobSweep,
}: {
  store: EventStore;
  keyStore: KeyStore | undefined;
  readership: DomainReadership;
  factory: EventFactory;
  config: Pick<CoreConfig, 'deviceId'>;
  broadcast: (event: PicoEvent) => void;
  appendServerEvent: AppendServerEvent;
  kickModelJobSweep: () => void;
}) {
  /**
   * ADR 0158 KE4. Ob ein Schluesselsatz von der Person stammt, die ihn ueber
   * Link schickt - unterschrieben von ihrer Identitaetswurzel, fuer dieses
   * Home, jetzt.
   *
   * **Der Kanal allein genuegt nicht**, und das ist der Grund fuer den Satz:
   * Link-Anfragen unterschreibt ein Geraeteschluessel ohne Rueckfrage. Eine
   * Handlung, die jeden lesbaren Schluessel herausgibt, verlangt die Wurzel,
   * und die fragt am Vault-Daemon mit dem Satz aus KE6.
   */
  const verifyMemoryKeyStatement = (
    kind: 'export' | 'import',
    args: Record<string, unknown>,
    principal: PicoLinkDirectPrincipal,
  ): { ok: true; statement: Record<string, unknown> } | { ok: false; refusal: string } => {
    const statement = args.statement;
    const keyRecord = args.identityKeyRecord as PicoIdentityKeyRecordSignatureInput | undefined;
    if (!isRecord(statement) || !isRecord(keyRecord) || typeof args.signatureHex !== 'string') {
      return { ok: false, refusal: 'invalid_memory_key_statement' };
    }
    const homeId = store.picoHomeFoundingRecord()?.founding.homeId;
    let signatureInput: Uint8Array;
    try {
      signatureInput = kind === 'export'
        ? buildPicoMemoryKeyExportSignatureInput(statement as never)
        : buildPicoMemoryKeyImportSignatureInput(statement as never);
    } catch {
      return { ok: false, refusal: 'invalid_memory_key_statement' };
    }
    const requestedAtMs = Date.parse(String(statement.requestedAt));
    if (statement.suite !== picoIdentitySuite
      || homeId === undefined
      || statement.homeId !== homeId
      || statement.identityKeyFingerprintHex !== principal.picoIdentityFingerprintHex
      || !Number.isFinite(requestedAtMs)
      || Math.abs(Date.now() - requestedAtMs) > maxPicoMemoryKeyStatementSkewMs) {
      return { ok: false, refusal: 'invalid_memory_key_statement' };
    }
    try {
      if (keyRecord.suite !== picoIdentitySuite
        || keyRecord.keyRole !== 'pico_identity'
        || !verifyPicoIdentityKeyRecordFingerprint(sodium, {
          keyRecord,
          expectedFingerprintHex: principal.picoIdentityFingerprintHex,
        })
        || !verifyPicoIdentityDetachedSignature(sodium, {
          publicKeyHex: keyRecord.publicKeyHex,
          signatureInput,
          signatureHex: args.signatureHex,
        })) {
        return { ok: false, refusal: 'invalid_memory_key_statement' };
      }
    } catch {
      return { ok: false, refusal: 'invalid_memory_key_statement' };
    }
    return { ok: true, statement };
  };

  return async (
    operation: PicoLinkMemoryOperation,
    args: Record<string, unknown>,
    principal: PicoLinkDirectPrincipal,
  ): Promise<PicoLinkDirectExecution> => {
    switch (operation) {
      /**
       * ADR 0082 with ADR 0087. The device issues; this Home records.
       *
       * The same store call the Foundation relay route makes, reached from
       * the channel a person's own device speaks - so the grant that lets
       * somebody read their own memory no longer needs a second party with
       * a Foundation session to carry it.
       *
       * **Nothing here is authority.** The record arrives signed by the Home
       * Host Pico's identity key and `recordPicoHomeDomainReadGrant` refuses
       * it unless that signature verifies against the founding record, the
       * reader is an active member, and the domain is one this Home actually
       * holds. A sender who forged any of it gets the same refusal as a
       * sender who mistyped it.
       */
      case 'home.domain.read-grant.submit': {
        if (principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        let statement: Omit<PicoHomeDomainReadGrantRecord, 'createdAt'>;
        try {
          statement = parsePicoHomeDomainReadGrantStatement(args);
        } catch (error) {
          return {
            outcome: 'invalid_arguments',
            result: { refusal: error instanceof Error ? error.message : 'refused' },
          };
        }
        const recorded = store.recordPicoHomeDomainReadGrant({
          sodium,
          record: { ...statement, createdAt: new Date().toISOString() },
        });
        if (!recorded.ok) {
          return { outcome: 'invalid_arguments', result: { refusal: recorded.reason } };
        }
        if (recorded.inserted) {
          appendServerEvent('home.domain_read_granted', {
            grantId: recorded.grant.grantId,
            privacyDomain: recorded.grant.privacyDomain,
            readerPicoIdentityFingerprintHex: recorded.grant.readerPicoIdentityFingerprintHex,
          });
        }
        return {
          outcome: 'ok',
          result: {
            grantId: recorded.grant.grantId,
            privacyDomain: recorded.grant.privacyDomain,
            status: recorded.grant.status,
          },
        };
      }
      /**
       * ADR 0116 W1. The requesting side: a person asks about what their
       * Home remembers.
       *
       * **Four refusals before any words are assembled**, and each names
       * something the person can act on rather than something they have to
       * guess at: a domain they may not read, a provider nobody decided on,
       * a question this Home will not carry, and material that needs a wider
       * allowance than their provider has.
       *
       * The last one is the interesting one. Nothing here chooses an
       * allowance - `picoModelJobAllowanceFor` reads the origins of what was
       * actually included, so asking over your own notes needs only the live
       * turn and asking over a housemate's note needs a provider that proved
       * who it is (ADR 0151 PV1). The refusal happens here, before anything
       * is queued, rather than as a job that fails at dispatch: a person who
       * asked a question deserves the answer now.
       */
      case 'home.recall.ask': {
        if (principal === undefined
          || typeof args.privacyDomain !== 'string'
          || typeof args.question !== 'string'
          || Object.keys(args).length !== 2) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        // ADR 0077. "May use this Home" and "may read this domain" are two
        // authorities, and the sealed channel only answered the first.
        if (!readership.mayRead({
          sessionDigest: 'pico-link-direct',
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
        }, args.privacyDomain)) {
          // The same silence ADR 0077 C4 uses everywhere else: telling "you
          // may not" apart from "there is no such domain" makes this a
          // grant oracle.
          return { outcome: 'invalid_arguments', result: { refusal: 'not_readable' } };
        }

        const consent = store.picoModelProviderConsent();
        const chosen = pickPicoDecidedModelEntry(
          consent.listFor(principal.picoIdentityFingerprintHex)
            .map((entry) => entry.entryId),
        );
        if ('refusal' in chosen) {
          return { outcome: 'invalid_arguments', result: { refusal: chosen.refusal } };
        }
        const entry = consent.entryFor(chosen.entryId, principal.picoIdentityFingerprintHex)!;

        const candidates = store.memory()
          .recentInDomain(args.privacyDomain, maxPicoRecallCandidates)
          .flatMap((item: MemoryItem) => {
            const recallItem = picoRecallItemOf(item);
            return recallItem === undefined ? [] : [recallItem];
          });
        const plan = picoRecallPlan({
          question: args.question,
          candidates,
          contextTokens: entry.measurement.capacity.contextTokens,
        });

        const jobId = `job_recall_${randomBytes(16).toString('hex')}`;
        let job: PicoModelJob;
        try {
          job = picoRecallJob({
            jobId,
            question: args.question,
            items: plan.included,
            nowMs: Date.now(),
          });
        } catch (error) {
          return {
            outcome: 'invalid_arguments',
            result: { refusal: error instanceof Error ? error.message : 'refused' },
          };
        }

        const refusal = picoModelJobRefusal(job, entry);
        if (refusal !== null) {
          return { outcome: 'invalid_arguments', result: { refusal } };
        }

        store.picoModelJobQueue().enqueue({
          job,
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          entryId: chosen.entryId,
          at: new Date().toISOString(),
          kind: 'recall',
          recallContext: {
            privacyDomain: args.privacyDomain,
            memoryItemIds: plan.included.map((item) => item.memoryItemId),
          },
        });
        // After the row exists and never before it: a refused question must
        // not cost a run, and there would be nothing for it to find.
        kickModelJobSweep();

        return {
          outcome: 'ok',
          result: {
            jobId,
            // What the answer will have been formed from, said before it
            // exists: ADR 0119 Q5's posture, so "answered from four of your
            // notes, and there were nine" is a fact rather than a surprise.
            included: plan.included.length,
            omitted: plan.omitted,
            carries: job.carries,
          },
        };
      }
      /**
       * ADR 0116 W1. The questions this person asked, and what came back.
       */
      case 'home.recall.read': {
        if (Object.keys(args).length !== 0 || principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            recalls: store.picoModelJobQueue()
              .recallsFor(principal.picoIdentityFingerprintHex),
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0049 mit ADR 0071. Eine Person nimmt einen Austausch zurück.
       *
       * `home.memory.forget` hebt die *Erinnerung* auf, die aus einer
       * Antwort behalten wurde. Bis heute gab es nichts, was den Austausch
       * selbst zurücknimmt - Frage und Antwort standen weiter in der
       * Recall-Historie, im Klartext, und ein Vergessen-Knopf daneben hob
       * nur die Notiz auf. Zwei Handlungen, von denen es eine gab.
       *
       * Die Zeile bleibt als Handhabe für ein behaltenes Item; geleert
       * werden die Worte. Der Vermerk ist inhaltsfrei: welche Jobkennung,
       * und sonst nichts - ein Eintrag, der die Frage aufbewahrte, wäre die
       * Kopie, die das Vergessen aufhebt.
       */
      case 'home.recall.forget': {
        if (principal === undefined || typeof args.jobId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const forgotten = store.picoModelJobQueue().forgetRecall({
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          jobId: args.jobId,
          at: new Date().toISOString(),
        });
        if (forgotten !== 'forgotten') {
          return { outcome: 'invalid_arguments', result: { refusal: forgotten } };
        }
        const record = factory.create({
          deviceId: config.deviceId,
          type: 'memory.recall_forgotten',
          payload: { jobId: args.jobId },
        });
        store.append(record);
        broadcast(record);
        return { outcome: 'ok', result: { forgotten: true } };
      }
      /**
       * ADR 0116 W5. One answer becomes a memory item, because a person said
       * so.
       *
       * **The derivation is real rather than stated.** `createDerived`
       * resolves every source from the store and takes the lowest origin
       * among them, so an answer formed partly from a housemate's note is
       * kept as `external_content` and not as something Pico knows - and an
       * answer whose sources have since been deleted cannot be kept at all,
       * because there is nothing left to derive it from.
       */
      case 'home.recall.keep': {
        if (principal === undefined || typeof args.jobId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        /**
         * ADR 0126 P3. Which of this person's devices released it.
         *
         * **Claimed by the device and checked against the registry**, not
         * taken on trust. A device can only ever name one of its own
         * identity's presences, because the request is already authenticated
         * as that identity and the lookup is scoped to it - so the worst a
         * lying client achieves is misattributing to a sibling device it
         * already knows about. That residual is smaller than the one it
         * replaces, which was a record that never said where anything came
         * from.
         *
         * Absent when the device did not name one, and absent when it named
         * a presence this identity does not have. Inventing a value would
         * put a device in an audit trail that never said it was there.
         */
        const releasedBy = typeof args.presenceId === 'string'
          && store.picoPresenceRegistry()
            .forIdentity(principal.picoIdentityFingerprintHex, Date.now())
            .some((presence) => presence.presenceId === args.presenceId)
          ? args.presenceId
          : undefined;
        const kept = store.picoModelJobQueue().recallKeptView(args.jobId);
        if (kept === undefined
          || kept.picoIdentityFingerprintHex !== principal.picoIdentityFingerprintHex) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_found' } };
        }
        if (kept.outcome !== 'answered' || kept.values === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'no_answer' } };
        }
        if (kept.memoryItemIds.length === 0) {
          // An answer formed from nothing is not a derivation, and keeping it
          // would put a sentence in somebody's memory with no source to be
          // wrong about.
          return { outcome: 'invalid_arguments', result: { refusal: 'nothing_to_derive_from' } };
        }
        const valueOf = (name: string): unknown =>
          (kept.values as Array<{ name: string; value: unknown }>)
            .find((value) => value.name === name)?.value;
        const answer = valueOf('answer');
        if (typeof answer !== 'string') {
          return { outcome: 'invalid_arguments', result: { refusal: 'no_answer' } };
        }
        if (valueOf('found_in_memory') === false) {
          /**
           * ADR 0117 X2's declared value, used. The reader said the material
           * does not answer the question, so what would be kept is a
           * sentence about an absence - and stored beside real notes it
           * reads as a finding.
           *
           * The window already declines to offer the button here. That was
           * not enough: a rule a surface enforces is a rule anything else
           * reaching this operation walks past, and the surface is the half
           * a person can replace.
           */
          return { outcome: 'invalid_arguments', result: { refusal: 'nothing_was_found' } };
        }
        const memoryItemId = `mem_recall_${randomBytes(16).toString('hex')}`;
        try {
          const memory = store.memory();
          /**
           * ADR 0116 W2/W3, and the correction a plain derivation does not
           * make.
           *
           * A derivation takes the lowest class among its sources - and over
           * the person's own notes that class is `person_present`, which
           * would file a model's sentence as the person speaking. W3 refuses
           * exactly that: output from a context is never an instruction, or
           * a read of a stranger's mail re-enters as something that may
           * instruct. So the answer boundary's rule applies here too.
           */
          const derived = memory.derivedOriginFor(kept.privacyDomain, kept.memoryItemIds);
          /**
           * ADR 0126 P3. Through the crossing rather than straight into the
           * store, and the difference is a record: this is a device's
           * derived sentence becoming something the identity keeps, which is
           * the one act ADR 0126 calls explicit *and* audited. It was
           * explicit and unaudited until this went through the door.
           */
          const crossed = crossPicoStateBoundary({
            store,
            kind: 'recall_answer',
            ...(releasedBy === undefined ? {} : { presenceId: releasedBy }),
            privacyDomain: kept.privacyDomain,
            owner: `pico:identity:${principal.picoIdentityFingerprintHex}`,
            controller: `pico:identity:${principal.picoIdentityFingerprintHex}`,
            contentType: 'text/plain',
            content: answer,
            origin: derived === 'person_present' ? 'own_pico' : derived,
            sourceCount: kept.memoryItemIds.length,
            deviceId: config.deviceId,
            memoryItemId,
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
           * ADR 0071. The job now names what it became, so it can be undone.
           *
           * Written here rather than derived later: the identifier was minted
           * a few lines up and handed back once, and nothing kept it - which
           * is why a person could make a memory and never unmake one.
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
       * ADR 0071 with ADR 0116 W5. One memory item, unmade by the person who
       * made it.
       *
       * **Only what they kept, and only theirs.** The item is found through
       * the job that holds it, scoped to the requesting identity, which is
       * what keeps this from becoming a way to name any memory item and see
       * whether it exists - ADR 0077 C4's rule that a refusal must not be an
       * inventory. The domain comes off that row rather than from the
       * caller, so a caller cannot go looking in a domain by guessing.
       *
       * Deleting nulls the content and drops the key envelope; the
       * `memory.tombstone` event is what makes it survive a restore, because
       * ADR 0070's reconcile re-applies recorded deletions at boot. Without
       * the event a backup could resurrect the sentence somebody deleted.
       *
       * The job keeps its answer. What was taken back is the memory, not the
       * record that an answer was once given - and the line then offers to
       * keep it again, which is the honest state: they have one and did not
       * keep it.
       */
      case 'home.memory.forget': {
        if (principal === undefined || typeof args.memoryItemId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const holding = store.picoModelJobQueue().jobKeepingMemoryItem({
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          memoryItemId: args.memoryItemId,
        });
        if (holding === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_kept_by_you' } };
        }
        const removed = store.memory()
          .deleteInDomain(args.memoryItemId, holding.privacyDomain);
        if (removed !== 'deleted') {
          return { outcome: 'invalid_arguments', result: { refusal: removed } };
        }
        const tombstone = factory.create({
          deviceId: config.deviceId,
          type: 'memory.tombstone',
          payload: {
            memoryItemId: args.memoryItemId,
            privacyDomain: holding.privacyDomain,
            reason: 'forgotten_by_person',
          },
        });
        store.append(tombstone);
        broadcast(tombstone);
        store.picoModelJobQueue().markKept({
          jobId: holding.jobId,
          memoryItemId: null,
          privacyDomain: null,
        });
        /**
         * **Und die Worte des Austauschs bleiben, mit Absicht** (nachgesehen
         * am 2026-09-10, Paket P11 des externen Reviews).
         *
         * Die Entscheidung E4 sah vor, hier auch `forgetRecall` zu rufen.
         * Beim Umsetzen stand der Nachbar-Test dagegen, und mit Grund: „The
         * answer stays and the memory goes. What was taken back is the
         * memory, not the record that an answer was once given - and the
         * line then offers to keep it again, which is the honest state: they
         * have one and did not keep it." Das ist die Gestalt, die der Nutzer
         * am 2026-08-25 gewählt hat, und sie ist sauber: diese Operation
         * hebt die Erinnerung auf, `home.recall.forget` nimmt den Austausch
         * zurück, und beide zusammen lassen die Person wählen.
         *
         * Was als Rest bleibt: wer nur diese Operation kennt, hat den
         * Austausch noch im eigenen Verlauf stehen. Das ist sein Verlauf und
         * ihm gezeigt, und es gibt genau eine Handlung, die ihn entfernt -
         * ob die Oberfläche darauf hinweisen soll, ist eine Frage an die
         * Fläche und nicht an diese Zeile. Der Domänen-Shred dagegen erreicht
         * die Warteschlange jetzt, weil dort kein Mensch wählt: ein Vorgang,
         * der Inhalt unlesbar macht, darf keine lesbare Kopie stehen lassen.
         */
        return { outcome: 'ok', result: { forgotten: true } };
      }
      case 'home.memory.keys.export.submit': {
        /**
         * ADR 0158 KE1/KE4. Die Schluessel der Domaenen, die diese Person
         * lesen darf - roh, im versiegelten Kanal, an ihr eigenes Geraet.
         * Versiegelt wird dort (KE2); dieses Home sieht keine Passphrase.
         */
        if (principal === undefined
          || !hasExactKeys(args, ['statement', 'identityKeyRecord', 'signatureHex'])) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const verified = verifyMemoryKeyStatement('export', args, principal);
        if (!verified.ok) {
          return { outcome: 'invalid_arguments', result: { refusal: verified.refusal } };
        }
        if (keyStore === undefined) {
          // ADR 0070. Ohne Verschluesselung gibt es keinen Schluesselspeicher,
          // und ein Satz ueber das Wiederherstellen von Erinnerungen waere
          // falsch.
          return { outcome: 'invalid_arguments', result: { refusal: 'memory_encryption_off' } };
        }
        /**
         * **Nach Leserschaft, je Domaene** (Gabel B). Home-Verwaltung ist
         * keine Domaenen-Leserschaft; wer eine Domaene nicht lesen darf,
         * bekommt auch ihren Schluessel nicht, auch nicht der Home Host.
         *
         * Das haelt zugleich KE1: der Schluesselspeicher traegt auch den
         * Schluessel der Anbieter-Zugangsdaten, und ein Lesezugang auf einen
         * Namen, der keine Erinnerungsdomaene mit Host-Verwahrung ist, wird
         * gar nicht erst angenommen (`domain_is_not_host_custody`). Ein
         * eigener Filter hier waere eine zweite Kopie derselben Regel, die
         * nie beissen kann - der Durchlauf geht die erste.
         */
        const domains = keyStore.listDomains().filter((domain) => readership.mayRead({
          sessionDigest: 'pico-link-direct',
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
        }, domain));
        const keks = domains.flatMap((domain) => keyStore!.listVersions(domain).map((version) => {
          const kek = keyStore!.loadKeyVersion(domain, version);
          try {
            return {
              domainId: domain,
              version,
              kekHex: kek.toString('hex'),
              digestHex: Buffer.from(sodium.crypto_generichash(32, kek, null)).toString('hex'),
            };
          } finally {
            kek.fill(0);
          }
        }));
        if (keks.length === 0) {
          return { outcome: 'invalid_arguments', result: { refusal: 'no_memory_keys' } };
        }
        appendServerEvent('memory.keys_exported', {
          identityKeyFingerprintHex: principal.picoIdentityFingerprintHex,
          domains: domains.length,
          keys: keks.length,
          keyDigests: keks.map((entry) => `${entry.domainId}:${entry.digestHex}`).sort(),
        });
        return {
          outcome: 'ok',
          result: {
            homeId: String(verified.statement.homeId),
            exportedAt: new Date().toISOString(),
            keks,
          },
        };
      }
      case 'home.memory.keys.import.submit': {
        /**
         * ADR 0158 KE5. Zurueckbringen - nie ueberschreiben, nie Generationen
         * mischen, nie wiedererwecken.
         */
        if (principal === undefined
          || !hasExactKeys(args, ['statement', 'identityKeyRecord', 'signatureHex', 'keks'])
          || !Array.isArray(args.keks)
          || args.keks.length === 0
          || args.keks.length > maxPicoMemoryKeyImportEntries) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const verified = verifyMemoryKeyStatement('import', args, principal);
        if (!verified.ok) {
          return { outcome: 'invalid_arguments', result: { refusal: verified.refusal } };
        }
        if (keyStore === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'memory_encryption_off' } };
        }
        /**
         * Der Satz bindet, was zurueckkommt: jede Zeile `domain:version:digest`,
         * und die Digests rechnet dieses Home aus den gelieferten Bytes nach.
         */
        const offered: Array<{ domainId: string; version: number; kek: Buffer; digestHex: string }> = [];
        for (const entry of args.keks as unknown[]) {
          if (!isRecord(entry)
            || !hasExactKeys(entry, ['domainId', 'version', 'kekHex'])
            || typeof entry.domainId !== 'string'
            || !isPicoPrivacyDomain(entry.domainId)
            || !Number.isSafeInteger(entry.version) || (entry.version as number) < 1
            || !isHexOfBytes(entry.kekHex, 32)) {
            return { outcome: 'invalid_arguments', result: { refusal: 'invalid_memory_key_statement' } };
          }
          const kek = Buffer.from(entry.kekHex, 'hex');
          offered.push({
            domainId: entry.domainId,
            version: entry.version as number,
            kek,
            digestHex: Buffer.from(sodium.crypto_generichash(32, kek, null)).toString('hex'),
          });
        }
        const signedEntries = [...(verified.statement.entries as string[])].sort();
        const offeredEntries = offered
          .map((entry) => picoMemoryKeyImportEntry(entry.domainId, entry.version, entry.digestHex))
          .sort();
        if (signedEntries.length !== offeredEntries.length
          || signedEntries.some((entry, index) => entry !== offeredEntries[index])) {
          return { outcome: 'invalid_arguments', result: { refusal: 'invalid_memory_key_statement' } };
        }

        const byDomain = new Map<string, typeof offered>();
        for (const entry of offered) {
          byDomain.set(entry.domainId, [...(byDomain.get(entry.domainId) ?? []), entry]);
        }
        const report: Array<{ domainId: string; outcome: string; restoredVersions: number }> = [];
        for (const [domainId, entries] of [...byDomain].sort(([a], [b]) => (a < b ? -1 : 1))) {
          // Leserschaft allein, aus demselben Grund wie beim Export: ohne
          // Host-Verwahrung gibt es keinen Lesezugang.
          if (!readership.mayRead({
            sessionDigest: 'pico-link-direct',
            picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          }, domainId)) {
            report.push({ domainId, outcome: 'refused_not_readable', restoredVersions: 0 });
            continue;
          }
          /**
           * **Nie wiedererwecken, und ohne einem Zeitpunkt zu trauen.** Ein
           * Schluessel, den ein Shred zerstoert hat oder den dieses Home vor
           * einem Shred herausgegeben hat, kommt nicht zurueck - egal, welches
           * Datum der Importierende behauptet.
           */
          const retired = store.picoRetiredKeyDigests(domainId);
          if (entries.some((entry) => retired.has(entry.digestHex))) {
            report.push({ domainId, outcome: 'refused_shredded', restoredVersions: 0 });
            continue;
          }
          /**
           * **Nach Digest, nicht nach Versionsname.** Nach einem Shred beginnt
           * die Zaehlung wieder bei `v1`; derselbe Name kann ein anderer
           * Schluessel sein. Ein anderer Schluessel unter einem vorhandenen
           * Namen verweigert die ganze Domaene - gemischte Generationen sind
           * der Weg, auf dem eine alte Sicherung wieder lesbar wird.
           */
          const present = new Set(keyStore.listVersions(domainId));
          let conflicting = false;
          const missing: typeof entries = [];
          for (const entry of entries) {
            if (!present.has(entry.version)) {
              missing.push(entry);
              continue;
            }
            const existing = keyStore.loadKeyVersion(domainId, entry.version);
            let existingDigest: string;
            try {
              existingDigest = Buffer.from(sodium.crypto_generichash(32, existing, null)).toString('hex');
            } finally {
              // Finding B278: on the throwing path too, not only after it.
              existing.fill(0);
            }
            if (existingDigest !== entry.digestHex) {
              conflicting = true;
            }
          }
          if (conflicting) {
            report.push({ domainId, outcome: 'conflicting', restoredVersions: 0 });
            continue;
          }
          for (const entry of missing) {
            keyStore.importKeyVersion(domainId, entry.version, entry.kek);
          }
          report.push({
            domainId,
            outcome: missing.length === 0 ? 'already_present' : 'restored',
            restoredVersions: missing.length,
          });
        }
        for (const entry of offered) {
          entry.kek.fill(0);
        }
        const count = (outcome: string): number => report.filter((line) => line.outcome === outcome).length;
        appendServerEvent('memory.keys_imported', {
          identityKeyFingerprintHex: principal.picoIdentityFingerprintHex,
          restored: count('restored'),
          alreadyPresent: count('already_present'),
          conflicting: count('conflicting'),
          refused: count('refused_not_readable') + count('refused_shredded'),
        });
        return { outcome: 'ok', result: { domains: report } };
      }
      // ADR 0118 O1. Which entries are due, so the person's own device can
      // say something is waiting. No title: that is domain content behind
      // custody rules, and a Link read must satisfy them rather than route
      // around them - so the device says that something is due and since
      // when, and the person opens their Home to see what.
      case 'home.time_bound_entries.read': {
        if (Object.keys(args).length !== 0) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const memory = store.memory();

        // ADR 0127 M1. Which entries are due and how they read is the
        // calendar module's composition; what a caller is allowed to see
        // stays here. The ports below are the whole of what the module gets:
        // no store, no app, no readership object - it asks, and this decides.
        const view = picoCalendarDueEntriesView({
            now: () => new Date(),
            timeBoundEntries: (limit) => store.picoTimeBoundEntries(limit),
            countDueEntries: (nowIso) => store.picoDueTimeBoundEntryCount(nowIso),
            // Readership is asked per entry, not per request. ADR 0077 keeps
            // "may use this Home" separate from "may read this domain", and
            // the Link's own authorization only answers the first - so a
            // sender with a grant on one domain and none on another gets
            // exactly one title.
            //
            // The channel is named rather than dressed as a session: this
            // principal came from a sealed envelope, and the
            // membership-backed policy keys on the identity alone.
            readTitle: ({ memoryItemId, privacyDomain }) => {
              if (!readership.mayRead({
                sessionDigest: 'pico-link-direct',
                picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
              }, privacyDomain)) {
                return undefined;
              }
              const content = memory.getInDomain(memoryItemId, privacyDomain)?.content;
              if (typeof content !== 'string' || content.trim() === '') {
                // Shredded, undecryptable, or simply gone. One silence for
                // all of them: telling them apart would make this reply a
                // grant oracle.
                return undefined;
              }
              return content;
            },
          });
        // ADR 0127 M5. The total travels with the list. Dropping it here
        // would put the cap back on the wire and leave the asking device
        // counting what fitted rather than what is due.
        return { outcome: 'ok', result: { entries: view.entries, total: view.total } };
      }
      /**
       * ADR 0118 O1. The device says it told the person.
       *
       * Opted in per operation (ADR 0107) because the device is the only
       * party that knows. It names an entry it was given by the read above,
       * so it discloses nothing it was not already told.
       */
      case 'home.time_bound_entry.acknowledge': {
        const memoryItemId = args.memoryItemId;
        if (Object.keys(args).length !== 1 || typeof memoryItemId !== 'string' || memoryItemId === '') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            memoryItemId,
            acknowledged: store.markPicoTimeBoundEntryRaised({
              memoryItemId,
              raisedAt: new Date().toISOString(),
            }),
          },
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
