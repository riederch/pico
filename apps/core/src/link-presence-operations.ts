import { createHash } from 'node:crypto';
import { picoParkingAnswer } from '@pico/module-spatial-recall/parking';
import type { PicoEvent, PicoLinkDirectOperation } from '@pico/protocol';
import { isPicoInstant } from '@pico/protocol/instant';
import { maxPicoObservationSubmission } from '@pico/protocol/observation';
import { parsePicoPlace } from '@pico/protocol/place';
import { type PicoPresenceAffordance, picoPresenceAffordances } from '@pico/protocol/presence';
import {
  type PicoParkingCandidate,
  type PicoParkingDecision,
  maxPicoParkingCandidatesRead,
  parsePicoLocationFix,
  parsePicoMobilitySample,
  parsePicoParkingCandidate,
  picoParkingDecisions,
  picoParkingEventContentType,
} from '@pico/protocol/spatial-recall';
import type { CoreConfig } from './config.js';
import type { DomainReadership } from './domain-readership.js';
import type { EventFactory } from './event-factory.js';
import type { EventStore } from './event-store.js';
import type { PicoLinkDirectExecution, PicoLinkDirectPrincipal } from './link-direct.js';
import { crossPicoStateBoundary } from './state-crossing.js';

export type PicoLinkPresenceOperation = Extract<PicoLinkDirectOperation,
  | 'home.presence.announce'
  | 'home.presence.read'
  | 'home.presence.switch'
  | 'home.presence.forget'
  | 'home.observations.submit'
  | 'home.observation.derived.keep'
  | 'home.parking.ask'
  | 'home.parking.decide'>;

/**
 * Die Geraete einer Person, und was sie wahrnehmen (ADR 0126, ADR 0129;
 * Reviewpaket P8, Befund B291).
 *
 * Die Grenze hier ist, wer spricht: ein Geraet sagt, was es kann, und eine
 * Person sagt, was es darf. In welchem Raum eine Messung liegt, nennt das Home
 * und nie der Absender.
 *
 * **Hier wird nichts angeboten.** Welche Operation aus der Ferne erreichbar
 * ist, steht allein in `dispatchPicoLinkOperation` in `app.ts` (ADR 0107).
 * Woertlich von dort umgezogen.
 */
export function createPicoLinkPresenceOperations({
  store,
  readership,
  factory,
  config,
  broadcast,
}: {
  store: EventStore;
  readership: DomainReadership;
  factory: EventFactory;
  config: Pick<CoreConfig, 'deviceId'>;
  broadcast: (event: PicoEvent) => void;
}) {
  /**
   * ADR 0129 SR5 mit SR2. In welchem Raum die Messungen eines Geräts liegen.
   *
   * Der Home nennt ihn, nicht der Absender. Die Domäne ist die einzige
   * Custody, die eine Beobachtung trägt - an ihr hängt die Shred-Kaskade -,
   * und ein Gerät, das seine eigene nennen dürfte, legte seine Messungen in
   * den Raum eines anderen oder in einen, den kein Shred je erreicht.
   */
  const spatialCapturePrivacyDomain = 'private';

  /**
   * ADR 0129 SR3/SR4. Die juengste Ableitung dieses Homes, wieder
   * zusammengesetzt.
   *
   * **Aus zwei Haelften**, weil sie in zwei Haelften abgelegt wird: was das
   * Modul geschlossen hat, steht als kanonischer Inhalt im Erinnerungsstueck,
   * und *wo* es war, steht in den Kernspalten daneben (SR3). Ein Stueck ohne
   * Ort ist darum kein Kandidat und keine halbe Antwort - es faellt weg.
   *
   * `undefined` ist eine Abwesenheit und kein Fehler: ein Home, das nie eine
   * Fahrt gesehen hat, weiss nicht, wo das Auto steht.
   */
  const latestPicoParkingCandidate = ():
  { memoryItemId: string; candidate: PicoParkingCandidate } | undefined => {
    const placed = store.picoPlacedMemoryItems({
      privacyDomain: spatialCapturePrivacyDomain,
      limit: maxPicoParkingCandidatesRead,
    });
    let latest: { memoryItemId: string; candidate: PicoParkingCandidate } | undefined;
    for (const row of placed) {
      if (row.contentType !== picoParkingEventContentType) {
        continue;
      }
      const item = store.memory().getInDomain(row.memoryItemId, spatialCapturePrivacyDomain);
      if (item?.content === undefined) {
        // Verschluesselt ohne Schluessel oder geschreddert: der Ort steht
        // vielleicht noch in der Spalte, der Schluss darueber nicht mehr.
        // Eine Antwort aus der halben Haelfte waere erfunden.
        continue;
      }
      let candidate: PicoParkingCandidate;
      try {
        candidate = parsePicoParkingCandidate({
          ...JSON.parse(item.content) as Record<string, unknown>,
          latitudeDeg: row.latitudeDeg,
          longitudeDeg: row.longitudeDeg,
          accuracyM: row.accuracyM,
        });
      } catch {
        // Ein Stueck, das der Parser nicht annimmt, ist keines - und ein
        // Ergebnis daraus zu raten waere genau das, was ADR 0129 verbietet.
        continue;
      }
      /**
       * **Die juengste Fahrt, nicht die zuletzt geschriebene Zeile.** Die
       * Abfrage sortiert nach `created_at`, und zwei Ableitungen, die in
       * derselben Millisekunde ankommen, stuenden dort in beliebiger
       * Reihenfolge - ein Geraet, das nach einem Verbindungsabbruch zwei
       * Fahrten nachreicht, bekaeme sonst die falsche Antwort. Verglichen wird
       * darum `parkedAt`: wann das Fahrzeug zur Ruhe kam.
       */
      if (latest === undefined
        || Date.parse(candidate.parkedAt) > Date.parse(latest.candidate.parkedAt)) {
        latest = { memoryItemId: row.memoryItemId, candidate };
      }
    }
    return latest;
  };

  return async (
    operation: PicoLinkPresenceOperation,
    args: Record<string, unknown>,
    principal: PicoLinkDirectPrincipal,
  ): Promise<PicoLinkDirectExecution> => {
    switch (operation) {
      /**
       * ADR 0126 P2. A presence announcing itself and what its runtime can
       * do - one operation for registering and refreshing, because they are
       * the same statement.
       *
       * The identity comes from the signed request rather than the body: a
       * presence belongs to the identity that spoke, and a field naming one
       * would be a field somebody could put a different identity in.
       */
      case 'home.presence.announce': {
        if (principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        let announced;
        try {
          announced = store.picoPresenceRegistry().announce({
            picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
            announcement: args,
            at: new Date().toISOString(),
          });
        } catch (error) {
          // The parser's name travels: an unknown affordance, an unknown
          // field and a bad id are three different things for a runtime to
          // fix, and one refusal for all of them would send it guessing.
          return {
            outcome: 'invalid_arguments',
            result: { refusal: error instanceof Error ? error.message : 'invalid_presence' },
          };
        }
        if (!announced.ok) {
          return { outcome: 'invalid_arguments', result: { refusal: announced.refusal } };
        }
        return {
          outcome: 'ok',
          result: announced.presence as unknown as Record<string, unknown>,
        };
      }
      /** ADR 0126 P2. The person's own devices, as their Home knows them. */
      case 'home.presence.read': {
        if (Object.keys(args).length !== 0 || principal === undefined) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        return {
          outcome: 'ok',
          result: {
            presences: store.picoPresenceRegistry()
              .forIdentity(principal.picoIdentityFingerprintHex, Date.now()),
          } as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0126 P6, generalising ADR 0129 SR6. The person's word about what
       * one of their devices may be used for.
       *
       * A separate operation from announcing, because they are different
       * parties saying different things: a runtime states what it can do,
       * and a person states what it may. One operation would let a runtime
       * send its own switch.
       *
       * Absent `affordance` means the whole presence, which is a different
       * statement from switching each of its affordances - "not this device"
       * keeps meaning that after the device gains a microphone.
       */
      case 'home.presence.switch': {
        if (principal === undefined
          || typeof args.presenceId !== 'string'
          || typeof args.enabled !== 'boolean'
          || (args.affordance !== undefined
            && !(picoPresenceAffordances as readonly string[]).includes(args.affordance as string))) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const changed = store.picoPresenceRegistry().setSwitch({
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          presenceId: args.presenceId,
          ...(args.affordance === undefined
            ? {}
            : { affordance: args.affordance as PicoPresenceAffordance }),
          enabled: args.enabled,
          at: new Date().toISOString(),
        });
        if (changed.changed) {
          // Content-free, in the shape ADR 0129 SR6 already uses: which
          // device, which affordance if any, and which way. What the device
          // is *for* is nobody's business but the person's.
          const switchEvent = factory.create({
            deviceId: config.deviceId,
            type: 'home.presence_switch_changed',
            payload: {
              presenceId: args.presenceId,
              ...(args.affordance === undefined ? {} : { affordance: args.affordance }),
              enabled: args.enabled,
            },
          });
          store.append(switchEvent);
          broadcast(switchEvent);
        }
        return { outcome: 'ok', result: { changed: changed.changed } };
      }
      case 'home.presence.forget': {
        if (principal === undefined || typeof args.presenceId !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const forgotten = store.picoPresenceRegistry().forget({
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          presenceId: args.presenceId,
        });
        return forgotten
          ? { outcome: 'ok', result: { forgotten: true } }
          : { outcome: 'invalid_arguments', result: { refusal: 'not_found' } };
      }
      /**
       * ADR 0129 SR5. Der Port bekommt sein anderes Ende.
       *
       * **Zwei Dinge entscheidet der Home und nicht das Gerät.** Ob
       * überhaupt aufgeschrieben werden darf, steht in der SR6-Entscheidung
       * - ein Home, das Messungen annimmt, weil sie ankommen, hätte sie dem
       * Sensoradapter überlassen. Und in welchem Raum sie liegen, entscheidet
       * er auch: die Domäne ist die einzige Custody, die eine Beobachtung
       * trägt, und wer seine eigene nennen dürfte, legte seine Messungen in
       * den Raum eines anderen. Dieselbe Regel, mit der ADR 0116 W1 den
       * Ursprung beim Eingang setzt statt ihn zu glauben.
       *
       * Die Messungen selbst gehen durch die Parser des Protokolls, bevor
       * irgendetwas aus ihnen wird - der Speicher tut es gleich noch einmal,
       * und das ist keine Doppelung, sondern die Grenze: hier scheitert eine
       * kaputte Übergabe mit einem Namen, den ein Absender lesen kann.
       */
      case 'home.observations.submit': {
        if (principal === undefined
          || !Array.isArray(args.observations)
          || Object.keys(args).length !== 1) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (!store.picoCapturingModules().includes('spatial-recall')) {
          // Nicht „nichts angekommen": das Home sagt, warum es nichts
          // aufschreibt, damit ein Gerät nicht weiter misst und sendet.
          return { outcome: 'invalid_arguments', result: { refusal: 'capture_not_consented' } };
        }
        if (args.observations.length > maxPicoObservationSubmission) {
          return { outcome: 'invalid_arguments', result: { refusal: 'too_many_observations' } };
        }
        let appended;
        try {
          appended = store.appendPicoObservations(args.observations.map((entry) => {
            const reading = entry as { kind?: unknown; payload?: unknown };
            if (typeof reading.payload !== 'string') {
              throw new Error('invalid_pico_observation_payload');
            }
            /**
             * **Der Zeitpunkt wird gelesen, nicht mitgeschickt.** Er steht
             * schon in der Messung; ihn daneben zu übergeben hieße, dieselbe
             * Wahrheit zweimal zu schreiben, und die beiden könnten
             * auseinanderlaufen - ein Absender könnte eine Messung von heute
             * als gestern ablegen.
             */
            const parsed: { at: string } = reading.kind === 'location_fix'
              ? parsePicoLocationFix(JSON.parse(reading.payload))
              : parsePicoMobilitySample(JSON.parse(reading.payload));
            return {
              kind: reading.kind,
              privacyDomain: spatialCapturePrivacyDomain,
              observedAt: parsed.at,
              payload: reading.payload,
            };
          }));
        } catch (refused) {
          return {
            outcome: 'invalid_arguments',
            result: { refusal: refused instanceof Error ? refused.message : 'refused' },
          };
        }
        /**
         * Wie viele angekommen sind, nicht wie viele geschickt wurden. Der
         * Deckel nach ADR 0119 Q5 kann weniger annehmen als angeboten
         * wurden, und ein Absender, der „alles gut" liest, während der
         * Puffer voll ist, misst weiter ins Leere.
         */
        return { outcome: 'ok', result: { appended } };
      }
      /**
       * ADR 0126 P3 mit ADR 0129 SR2. Was ein Gerät aus seinen eigenen
       * Messungen gemacht hat, überquert hier die Zustandsgrenze.
       *
       * **Die Messungen kommen nie an**, und das ist der ganze Punkt: der
       * Puffer liegt auf dem Gerät, die Verdichtung auch, und was der Home
       * sieht, ist eine Erinnerung. P3 nennt das seine andere Hälfte.
       *
       * **Dieselben zwei Entscheidungen wie beim Puffern**, weil sie
       * dieselben sind: *ob* überhaupt gemessen werden darf (SR6) und *in
       * welchem Raum* das Ergebnis liegt. Die Domäne reist nicht mit - ein
       * Absender, der seine eigene nennen dürfte, legte sie in den Raum
       * eines anderen.
       */
      case 'home.observation.derived.keep': {
        if (principal === undefined
          || typeof args.contentType !== 'string'
          || typeof args.content !== 'string'
          || typeof args.at !== 'string'
          || typeof args.place !== 'string') {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (!store.picoCapturingModules().includes('spatial-recall')) {
          /**
           * Auch hier benannt und nicht stumm: wer nicht messen darf, darf
           * auch das Ergebnis einer Messung nicht abliefern. Die Zusage der
           * Person ist eine über ihr Leben (SR6) und nicht über einen
           * Transportweg.
           */
          return { outcome: 'invalid_arguments', result: { refusal: 'capture_not_consented' } };
        }
        let place;
        try {
          // Als Text, weil die kanonische Form der Link-Argumente keine
          // Fließkommazahlen trägt - dieselbe Sprache, die der Puffer daneben
          // spricht.
          place = parsePicoPlace(JSON.parse(args.place));
        } catch {
          return { outcome: 'invalid_arguments', result: { refusal: 'invalid_pico_place' } };
        }
        if (!isPicoInstant(args.at)) {
          return { outcome: 'invalid_arguments', result: { refusal: 'invalid_instant' } };
        }
        const derivedItemId = `mem_derived_${createHash('sha256')
          .update(`derived_observation\u0000${args.at}\u0000${args.content}`)
          .digest('hex').slice(0, 32)}`;
        /**
         * **Ein zweites Mal ist kein zweiter Uebergang** (ADR 0126 P3).
         *
         * Ein Geraet, dessen Verbindung nach dem Uebergang abbrach, bietet
         * dieselbe Ableitung noch einmal an - und das ist kein Fehler,
         * sondern der laute Fehlschlag, den ADR 0129 SR5 dem leisen Verlust
         * vorzieht. Ohne diese Zeile legte der Uebergang den Eintrag ein
         * zweites Mal an und scheiterte; das Geraet bekaeme einen Fehler
         * fuer etwas, das laengst angekommen ist, und behielte seine
         * Messungen im Klartext. **Gefunden beim Gehen, nicht beim
         * Schreiben.**
         *
         * Die Kennung ist aus dem Inhalt gebildet, also ist „schon da" eine
         * Aussage ueber dieselbe Ableitung und nicht ueber eine zufaellige
         * Namensgleichheit.
         */
        const already = store.memory()
          .getInDomain(derivedItemId, spatialCapturePrivacyDomain);
        if (already !== undefined) {
          return {
            outcome: 'ok',
            result: { memoryItemId: derivedItemId, crossed: false },
          };
        }
        const crossed = crossPicoStateBoundary({
          store,
          kind: 'derived_observation',
          privacyDomain: spatialCapturePrivacyDomain,
          owner: principal.picoIdentityFingerprintHex,
          controller: principal.picoIdentityFingerprintHex,
          contentType: args.contentType,
          content: args.content,
          /**
           * ADR 0116 W2. Abgeleitet aus dem, was das eigene Gerät gemessen
           * hat - also Picos Eigenes und nicht die Person, die daneben
           * stand. Eine Ableitung ist keine Anweisung.
           */
          origin: 'own_pico',
          /**
           * Eins, und die Zahl ist das Einzige, was über die Quellen gesagt
           * wird: der Home hat die Messungen nicht gesehen und kann sie
           * nicht zählen. Was er zählt, ist das, was ankam.
           */
          sourceCount: 1,
          deviceId: config.deviceId,
          memoryItemId: derivedItemId,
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
         * ADR 0129 SR3. Der Ort ist eine Kernspalte und wird an den Eintrag
         * gehängt, nachdem es ihn gibt - genau wie ein fälliger Zeitpunkt.
         */
        store.setPicoMemoryItemPlace({ memoryItemId: derivedItemId, place });
        /**
         * `memoryItemId` zurück, damit das Gerät weiss, was angekommen ist,
         * und `crossed`, damit „schon da" von „gerade angekommen"
         * unterscheidbar bleibt - nur das Zweite erlaubt dem Gerät, seinen
         * Puffer zu leeren.
         */
        return {
          outcome: 'ok',
          result: { memoryItemId: derivedItemId, crossed: true },
        };
      }
      case 'home.parking.ask': {
        /**
         * ADR 0129 SR4, Nutzerentscheidung 14 vom 2026-09-23. Die
         * Lesehaelfte der Ableitung.
         *
         * Bis heute schrieb `home.observation.derived.keep` die abgeleiteten
         * Parkereignisse, und **niemand las sie zurueck**:
         * `picoParkingAnswer` stand fertig im Modul und hatte keinen
         * Aufrufer, waehrend das Manifest die Antwort versprach. Befund
         * B194 hat den Satz als unerfuellt festgehalten.
         */
        if (principal === undefined || Object.keys(args).length !== 0) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        /**
         * ADR 0077. Dieselbe Regel wie bei `home.recall.ask`: der versiegelte
         * Kanal beantwortet "darf dieses Home benutzen", nicht "darf diesen
         * Raum lesen". Und dieselbe Stille - "du darfst nicht" von "da ist
         * nichts" unterscheidbar zu machen, machte daraus ein Orakel ueber
         * Leserechte (ADR 0077 C4).
         */
        if (!readership.mayRead({
          sessionDigest: 'pico-link-direct',
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
        }, spatialCapturePrivacyDomain)) {
          return { outcome: 'ok', result: { outcome: 'unknown' } };
        }

        const derived = latestPicoParkingCandidate();
        if (derived === undefined) {
          // Keine Ableitung ist eine Abwesenheit und kein Fehler (ADR 0118
          // O4). Ein Home, das nie eine Fahrt gesehen hat, weiss nicht, wo
          // das Auto steht - und sagt genau das.
          return { outcome: 'ok', result: { outcome: 'unknown' } };
        }
        const decision = store.picoParkingDecision({
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          sourceTransitionAt: derived.candidate.sourceTransitionAt,
        });
        const answer = picoParkingAnswer({
          derived: derived.candidate,
          ...(decision === undefined
            ? {}
            : { recorded: { ...derived.candidate, status: decision.status } }),
        });
        /**
         * Feld fuer Feld gebaut statt durchgereicht, und der Ausgang steht
         * immer dabei: ADR 0129 SR4 verlangt, dass eine Antwort ihre
         * Sicherheit traegt, und eine Flaeche, der man eine blosse Position
         * reichen kann, hat genau diese Eigenschaft verloren.
         */
        return {
          outcome: 'ok',
          result: answer.outcome === 'unknown'
            ? { outcome: 'unknown' }
            : {
              outcome: answer.outcome,
              memoryItemId: derived.memoryItemId,
              parkedAt: answer.place.parkedAt,
              sourceTransitionAt: answer.place.sourceTransitionAt,
              confidence: answer.place.confidence,
              place: JSON.stringify({
                latitudeDeg: answer.place.latitudeDeg,
                longitudeDeg: answer.place.longitudeDeg,
                accuracyM: answer.place.accuracyM,
              }),
            },
        };
      }
      case 'home.parking.decide': {
        /**
         * ADR 0129 SR4. Die Haelfte, die die Ableitung besser macht - und
         * die einzige, ueber die `known` je erreichbar ist.
         */
        if (principal === undefined
          || typeof args.sourceTransitionAt !== 'string'
          || typeof args.status !== 'string'
          || !(picoParkingDecisions as readonly string[]).includes(args.status)
          || Object.keys(args).length !== 2) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        if (!readership.mayRead({
          sessionDigest: 'pico-link-direct',
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
        }, spatialCapturePrivacyDomain)) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_readable' } };
        }
        const derived = latestPicoParkingCandidate();
        if (derived === undefined
          || derived.candidate.sourceTransitionAt !== args.sourceTransitionAt) {
          /**
           * Nur ueber einen Uebergang, den dieses Home wirklich abgeleitet
           * hat. Eine Entscheidung ueber einen erfundenen Zeitpunkt
           * anzunehmen, liesse einen Aufrufer erfahren, welche Zeitpunkte es
           * gibt - und die sind selbst schon eine Aussage darueber, wann
           * jemand gefahren ist.
           */
          return { outcome: 'invalid_arguments', result: { refusal: 'no_such_parking_candidate' } };
        }
        store.recordPicoParkingDecision({
          picoIdentityFingerprintHex: principal.picoIdentityFingerprintHex,
          privacyDomain: spatialCapturePrivacyDomain,
          sourceTransitionAt: args.sourceTransitionAt,
          memoryItemId: derived.memoryItemId,
          status: args.status as PicoParkingDecision,
        });
        return { outcome: 'ok', result: { status: args.status } };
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
