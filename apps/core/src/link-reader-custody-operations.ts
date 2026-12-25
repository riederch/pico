import type { PicoLinkDirectOperation, PicoReaderCustodyItemRecord } from '@pico/protocol';
import type { PicoLinkDirectExecution, PicoLinkDirectPrincipal } from './link-direct.js';
import type { ReaderCustodyStore } from './reader-custody.js';

export type PicoLinkReaderCustodyOperation = Extract<PicoLinkDirectOperation,
  | 'home.reader_custody.read'
  | 'home.reader_custody.rotation.read'
  | 'home.reader_custody.item.submit'>;

/**
 * Die Leser-Verwahrung, wie das Geraet eines Lesers sie erreicht (ADR 0086,
 * ADR 0094; Reviewpaket P8, Befund B291). Das Home haelt hier, was es nicht
 * lesen kann; wer schreiben darf, prueft `reader-custody.ts` an den
 * Unterschriften.
 *
 * **Hier wird nichts angeboten.** Welche Operation aus der Ferne erreichbar
 * ist, steht allein in `dispatchPicoLinkOperation` in `app.ts` (ADR 0107).
 * Woertlich von dort umgezogen.
 */
export function createPicoLinkReaderCustodyOperations({
  readerCustody,
}: {
  readerCustody: ReaderCustodyStore;
}) {
  return async (
    operation: PicoLinkReaderCustodyOperation,
    args: Record<string, unknown>,
    principal: PicoLinkDirectPrincipal,
  ): Promise<PicoLinkDirectExecution> => {
    switch (operation) {
      /**
       * ADR 0094 mit ADR 0086. Das Bündel, das ein Leser zum Entschlüsseln
       * braucht - und nur für einen Leser.
       *
       * Die Aufzeichnungen gehen **ganz** hinaus, mit ihren Unterschriften:
       * der Daemon des Lesers prüft sie selbst, und ein Bündel, das hier
       * zurechtgeschnitten würde, machte dieses Home zur zweiten Meinung
       * über etwas, das es nicht entscheidet.
       *
       * `not_a_reader` für eine unbekannte Domäne **und** für eine, in die
       * dieser Absender nicht darf: ein Nein, das die beiden unterscheidet,
       * beantwortet die Frage „gibt es diesen Raum?" für jeden, der raten
       * will (ADR 0077 C4).
       */
      case 'home.reader_custody.read': {
        if (principal === undefined
          || typeof args.domainAuthorityId !== 'string'
          || Object.keys(args).length !== 1) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const bundle = readerCustody.readingBundleFor({
          domainAuthorityId: args.domainAuthorityId,
          readerIdentityKeyFingerprintHex: principal.picoIdentityFingerprintHex,
        });
        if (bundle === undefined) {
          return { outcome: 'invalid_arguments', result: { refusal: 'not_a_reader' } };
        }
        return {
          outcome: 'ok',
          result: bundle as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0101 mit ADR 0130 E5 - was eine Rotation nennen muss.
       *
       * **Eine eigene Tür und nicht das Lesebündel** (2026-08-27). Das
       * bedient Leser, und ihnen die verbleibenden Leserrechte aufzuzählen
       * wäre eine Karte, wer sonst noch hineindarf. Für die Besitzerin ist
       * dieselbe Aufzählung der Inhalt: eine Rotation versiegelt den neuen
       * KEK für jeden, der bleibt.
       *
       * Der Anlass kam von einem Durchlauf: seit einen Lesezugang zu beenden
       * wirklich geht (Befund B34), verschließt jedes Beenden die Domäne mit
       * `rotation_required` - und begleichen konnte das im Produkt niemand.
       */
      case 'home.reader_custody.rotation.read': {
        if (principal === undefined
          || typeof args.domainAuthorityId !== 'string'
          || Object.keys(args).length !== 1) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const bundle = readerCustody.rotationBundleFor({
          domainAuthorityId: args.domainAuthorityId,
          ownerIdentityKeyFingerprintHex: principal.picoIdentityFingerprintHex,
        });
        if (bundle === undefined) {
          /**
           * Derselbe Satz für „gibt es nicht" und „gehört dir nicht": wer
           * eine fremde Domäne errät, soll nicht daran merken, dass es sie
           * gibt.
           */
          return { outcome: 'invalid_arguments', result: { refusal: 'not_the_owner' } };
        }
        return {
          outcome: 'ok',
          result: bundle as unknown as Record<string, unknown>,
        };
      }
      /**
       * ADR 0086 mit ADR 0130 E5. Der Ast bekommt sein Subjekt.
       *
       * Das Prüfen und Speichern kann dieser Home seit langem - was fehlte,
       * war ein Weg dorthin von einem Gerät statt von einem zweiten Home.
       * `recordItem` bleibt der einzige Eingang: die Unterschrift des
       * Schreibers, sein Schreibrecht, die Domäne und die KEK-Version werden
       * dort geprüft, und diese Zeile fügt keine zweite Meinung dazu hinzu.
       *
       * **Der Grund der Ablehnung reist mit.** Ein „nein" ohne Namen ließe
       * ein Gerät raten, ob sein Recht abgelaufen ist, die Domäne rotiert
       * wurde oder es die falsche Home fragt - und die drei verlangen
       * verschiedene Antworten von der Person.
       */
      case 'home.reader_custody.item.submit': {
        if (principal === undefined
          || typeof args.record !== 'object'
          || args.record === null
          || Array.isArray(args.record)
          || Object.keys(args).length !== 1) {
          return { outcome: 'invalid_arguments', result: {} };
        }
        const recorded = readerCustody.recordItem(
          args.record as unknown as PicoReaderCustodyItemRecord,
        );
        if (!recorded.ok) {
          return { outcome: 'invalid_arguments', result: { refusal: recorded.reason } };
        }
        /**
         * `inserted` sagt, ob dies das erste Mal war. Ein Gerät, das nach
         * einem Abbruch erneut abgibt, ist kein Fehler und soll auch keinen
         * lesen - aber „schon da" ist etwas anderes als „gerade
         * angekommen", und nur das erste erlaubt ihm, den Klartext lokal
         * loszuwerden.
         */
        return {
          outcome: 'ok',
          result: { inserted: recorded.inserted, memoryItemId: recorded.value.memoryItemId },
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
