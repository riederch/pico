import type { FastifyInstance } from 'fastify';
import type {
  PicoReaderCustodyDomainLifecycleRecord,
  PicoReaderCustodyDomainRecord,
  PicoReaderCustodyItemRecord,
  PicoReaderCustodyKekRotationRecord,
  PicoReaderCustodyReaderGrantLifecycleRecord,
  PicoReaderCustodyReaderGrantRecord,
  PicoReaderCustodyWriterGrantLifecycleRecord,
  PicoReaderCustodyWriterGrantRecord,
} from '@pico/protocol';
import {
  sendNoStore,
  type AppendServerEvent,
  type FoundationOperationResult,
} from './foundation-response.js';
import type { ReaderCustodyFailureReason, ReaderCustodyStore } from './reader-custody.js';

/**
 * Die Tueren zur Leser-Verwahrung (ADR 0086, ADR 0078 K9; Reviewpaket P8,
 * Befund B290).
 *
 * **Hier wird nichts entschieden.** Wer schreiben darf, steht in den
 * Unterschriften, und die prueft `reader-custody.ts`; wer die Tuer ueberhaupt
 * erreicht, entscheidet die Zugangsklasse in `app.ts`. Diese Datei uebersetzt
 * ein Urteil in eine Antwort, einmal fuer Foundation HTTP und einmal fuer Pico
 * Link. Woertlich aus `app.ts` umgezogen.
 */
export function createReaderCustodyOperations({ readerCustody, appendServerEvent }: {
  readerCustody: ReaderCustodyStore;
  appendServerEvent: AppendServerEvent;
}) {
  /**
   * ADR 0086 mit ADR 0130 E5. Das Schreibrecht als Autoritätsressource.
   *
   * **Es fehlte in dieser Liste**, und das war die einzige echte Lücke von
   * vieren, die am 2026-08-26 wie vier aussahen: Domäne, Leser-Grant,
   * Leser-Lebenslauf, Rotation und Frische-Nachweis gehen längst durch diese
   * eine Tür. Ein eigener Vorgang je Aufzeichnung wäre eine zweite Tür in
   * eine geschlossene Liste gewesen, die ADR 0107 absichtlich klein hält.
   */
  function recordReaderCustodyWriterGrant(body: unknown): FoundationOperationResult {
    const result = readerCustody.recordWriterGrant(
      body as PicoReaderCustodyWriterGrantRecord,
    );
    if (!result.ok) {
      return {
        statusCode: readerCustodyFailureStatus(result.reason),
        body: { error: result.reason },
      };
    }
    return {
      statusCode: result.inserted ? 201 : 200,
      body: { writerGrant: result.value as unknown as Record<string, unknown> },
    };
  }

  function recordReaderCustodyDomain(body: unknown): FoundationOperationResult {
    const result = readerCustody.recordDomain(body as PicoReaderCustodyDomainRecord);
    if (!result.ok) {
      return {
        statusCode: readerCustodyFailureStatus(result.reason),
        body: { error: result.reason },
      };
    }
    return {
      statusCode: result.inserted ? 201 : 200,
      body: { domain: result.value as unknown as Record<string, unknown> },
    };
  }

  async function recordReaderCustodyReaderGrant(
    body: unknown,
  ): Promise<FoundationOperationResult> {
    const result = await readerCustody.recordReaderGrant(
      body as PicoReaderCustodyReaderGrantRecord,
    );
    if (!result.ok) {
      return {
        statusCode: readerCustodyFailureStatus(result.reason),
        body: { error: result.reason },
      };
    }
    return {
      statusCode: result.inserted ? 201 : 200,
      body: { readerGrant: result.value as unknown as Record<string, unknown> },
    };
  }

  /**
   * ADR 0082 mit ADR 0130 E5. Einen Lesezugang beenden, von dem Gerät aus,
   * das ihn vergeben hat.
   *
   * Dieselbe Asymmetrie, die E5 für Mitgliedschaften benannt hat, eine
   * Ressource weiter: `reader_custody_reader_grant` ging über Link, das
   * Beenden nicht. Jemand konnte also einen Lesezugang von seinem eigenen
   * Gerät aus vergeben und brauchte danach eine Foundation-Sitzung, um ihn zu
   * widerrufen - was in der Praxis heißt, ihn nicht widerrufen zu können.
   *
   * Der Speicheraufruf ist derselbe, den die Foundation-Route macht. Was hier
   * anders ist, ist nur der Kanal, über den er erreicht wird.
   */
  function recordReaderCustodyReaderGrantLifecycle(
    body: unknown,
  ): FoundationOperationResult {
    const result = readerCustody.recordReaderGrantLifecycle(
      body as PicoReaderCustodyReaderGrantLifecycleRecord,
    );
    if (!result.ok) {
      return {
        statusCode: readerCustodyFailureStatus(result.reason),
        body: { error: result.reason },
      };
    }
    return {
      statusCode: result.inserted ? 201 : 200,
      body: { readerGrant: result.value as unknown as Record<string, unknown> },
    };
  }

  /**
   * ADR 0078 K9, Nutzerentscheidung 13. Der Raum, den man loswerden kann.
   *
   * **Die Antwort sagt, was nicht geschehen ist.** K9 verlangt, dass jede
   * Flaeche das als host-lokal darstellt und die Worte der Host-Custody nicht
   * borgt; hier gibt es keine Karte und keinen Knopf, also ist die Antwort
   * selbst die Flaeche. `hostLocal: true` und ein Satz reisen mit, damit die
   * Einschraenkung nicht von einem Zeichner ergaenzt werden *muss*, der
   * vielleicht nie gebaut wird.
   */
  function discardReaderCustodyDomain(body: unknown): FoundationOperationResult {
    const result = readerCustody.discardDomain(
      body as PicoReaderCustodyDomainLifecycleRecord,
    );
    if (!result.ok) {
      return {
        statusCode: readerCustodyFailureStatus(result.reason),
        body: { error: result.reason },
      };
    }
    appendServerEvent('memory.reader_custody_discarded', {
      domainAuthorityId: result.value.domainAuthorityId,
      privacyDomain: result.value.privacyDomain,
      reasonCategory: result.value.reasonCategory,
      discardedItems: result.value.discardedItems,
      discardedReaderGrants: result.value.discardedReaderGrants,
      discardedWriterGrants: result.value.discardedWriterGrants,
      discardedRotations: result.value.discardedRotations,
    });
    return {
      statusCode: 200,
      body: {
        discarded: result.value as unknown as Record<string, unknown>,
        hostLocal: true,
        note: 'This Home has discarded the copy it was holding. The readers keep '
          + 'their keys, and anything they or anyone else still hold is untouched - '
          + 'a Home can only destroy what it holds.',
      },
    };
  }

  function recordReaderCustodyKekRotation(body: unknown): FoundationOperationResult {
    const result = readerCustody.recordKekRotation(body as PicoReaderCustodyKekRotationRecord);
    if (!result.ok) {
      return {
        statusCode: readerCustodyFailureStatus(result.reason),
        body: { error: result.reason },
      };
    }
    return {
      statusCode: result.inserted ? 201 : 200,
      body: { rotation: result.value as unknown as Record<string, unknown> },
    };
  }

  return {
    recordReaderCustodyWriterGrant,
    recordReaderCustodyDomain,
    recordReaderCustodyReaderGrant,
    recordReaderCustodyReaderGrantLifecycle,
    discardReaderCustodyDomain,
    recordReaderCustodyKekRotation,
  };
}

export function registerReaderCustodyRoutes(app: FastifyInstance, {
  readerCustody,
  operations: {
    recordReaderCustodyDomain,
    recordReaderCustodyReaderGrant,
    recordReaderCustodyKekRotation,
  },
}: {
  readerCustody: ReaderCustodyStore;
  operations: ReturnType<typeof createReaderCustodyOperations>;
}): void {
  app.post('/api/home/reader-custody/domains', async (request, reply) => {
    const result = recordReaderCustodyDomain(request.body ?? {});
    return sendNoStore(reply.code(result.statusCode), result.body);
  });

  app.get('/api/home/reader-custody/domains', async (_request, reply) => {
    return sendNoStore(reply, { domains: readerCustody.domains() });
  });

  app.post('/api/home/reader-custody/reader-grants', async (request, reply) => {
    const result = await recordReaderCustodyReaderGrant(request.body ?? {});
    return sendNoStore(reply.code(result.statusCode), result.body);
  });

  app.get('/api/home/reader-custody/reader-grants', async (_request, reply) => {
    return sendNoStore(reply, { readerGrants: readerCustody.readerGrants() });
  });

  app.post(
    '/api/home/reader-custody/reader-grant-lifecycle',
    async (request, reply) => {
      const result = readerCustody.recordReaderGrantLifecycle(
        (request.body ?? {}) as PicoReaderCustodyReaderGrantLifecycleRecord,
      );
      if (!result.ok) {
        return sendNoStore(
          reply.code(readerCustodyFailureStatus(result.reason)),
          { error: result.reason },
        );
      }
      return sendNoStore(reply.code(result.inserted ? 201 : 200), {
        readerGrant: result.value,
      });
    },
  );

  app.post('/api/home/reader-custody/writer-grants', async (request, reply) => {
    const result = readerCustody.recordWriterGrant(
      (request.body ?? {}) as PicoReaderCustodyWriterGrantRecord,
    );
    if (!result.ok) {
      return sendNoStore(reply.code(readerCustodyFailureStatus(result.reason)), {
        error: result.reason,
      });
    }
    return sendNoStore(reply.code(result.inserted ? 201 : 200), {
      writerGrant: result.value,
    });
  });

  app.get('/api/home/reader-custody/writer-grants', async (_request, reply) => {
    return sendNoStore(reply, { writerGrants: readerCustody.writerGrants() });
  });

  app.post(
    '/api/home/reader-custody/writer-grant-lifecycle',
    async (request, reply) => {
      const result = readerCustody.recordWriterGrantLifecycle(
        (request.body ?? {}) as PicoReaderCustodyWriterGrantLifecycleRecord,
      );
      if (!result.ok) {
        return sendNoStore(
          reply.code(readerCustodyFailureStatus(result.reason)),
          { error: result.reason },
        );
      }
      return sendNoStore(reply.code(result.inserted ? 201 : 200), {
        writerGrant: result.value,
      });
    },
  );

  app.post('/api/home/reader-custody/kek-rotations', async (request, reply) => {
    const result = recordReaderCustodyKekRotation(request.body ?? {});
    return sendNoStore(reply.code(result.statusCode), result.body);
  });

  app.get('/api/home/reader-custody/kek-rotations', async (request, reply) => {
    const query = request.query as { domainAuthorityId?: unknown };
    const domainAuthorityId = typeof query.domainAuthorityId === 'string'
      ? query.domainAuthorityId
      : undefined;
    return sendNoStore(reply, {
      rotations: readerCustody.kekRotations(domainAuthorityId),
    });
  });

  app.post('/api/home/reader-custody/items', async (request, reply) => {
    const result = readerCustody.recordItem(
      (request.body ?? {}) as PicoReaderCustodyItemRecord,
    );
    if (!result.ok) {
      return sendNoStore(reply.code(readerCustodyFailureStatus(result.reason)), {
        error: result.reason,
      });
    }
    return sendNoStore(reply.code(result.inserted ? 201 : 200), {
      item: result.value,
    });
  });

  app.get('/api/home/reader-custody/items', async (request, reply) => {
    const query = request.query as { domainAuthorityId?: unknown };
    const domainAuthorityId = typeof query.domainAuthorityId === 'string'
      ? query.domainAuthorityId
      : undefined;
    return sendNoStore(reply, {
      items: readerCustody.items(domainAuthorityId),
    });
  });
}

function readerCustodyFailureStatus(
  reason: ReaderCustodyFailureReason,
): number {
  if (reason === 'invalid_record' || reason === 'wrong_home') {
    return 400;
  }
  if (reason === 'freshness_unavailable') {
    return 503;
  }
  return 409;
}
