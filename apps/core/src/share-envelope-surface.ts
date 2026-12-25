import type { PicoShareEnvelopeRecord } from '@pico/protocol';
import type { FastifyInstance } from 'fastify';
import type { EventStore, PicoShareEnvelopeStoredRecord } from './event-store.js';
import { sendNoStore, type AppendServerEvent } from './foundation-response.js';
import type { PicoShareEnvelopeIssuer, PicoShareEnvelopePrepareInput } from './share-envelope.js';

/**
 * Freigabe-Umschlaege: wie der Schluessel einer Domaene einen Leser erreicht
 * (ADR 0084, ADR 0085; Reviewpaket P8, Befund B295).
 *
 * Zwei Schritte, weil der Host nicht unterschreiben kann, was der Verwalter
 * verantwortet: er bereitet vor, der Mensch unterschreibt, dann wird
 * ausgestellt. Heraus kommen nur undurchsichtige Umschlaege, nie ein
 * Schluessel. Woertlich aus `app.ts` umgezogen; der Abgleich bleibt dort, weil
 * auch Shred, Sitzungen und Geraete ihn ausloesen.
 */
export function registerShareEnvelopeRoutes(app: FastifyInstance, {
  store,
  shareEnvelopeIssuer,
  appendServerEvent,
  reconcileShareEnvelopes,
}: {
  store: EventStore;
  shareEnvelopeIssuer: PicoShareEnvelopeIssuer;
  appendServerEvent: AppendServerEvent;
  reconcileShareEnvelopes: () => void;
}): void {
  app.post('/api/home/share-envelope-issuance', async (request, reply) => {
    const result = await shareEnvelopeIssuer.prepare(
      (request.body ?? {}) as PicoShareEnvelopePrepareInput,
    );
    if (!result.ok) {
      return sendNoStore(reply.code(shareEnvelopeFailureStatus(result.reason)), {
        error: result.reason,
      });
    }
    return sendNoStore(reply.code(201), { issuance: result.pending });
  });

  app.post('/api/home/share-envelopes', async (request, reply) => {
    const body = (request.body ?? {}) as {
      issuanceId?: unknown;
      issuerSignatureHex?: unknown;
    };
    const result = await shareEnvelopeIssuer.finalize(
      typeof body.issuanceId === 'string' ? body.issuanceId : '',
      typeof body.issuerSignatureHex === 'string' ? body.issuerSignatureHex : '',
    );
    if (!result.ok) {
      return sendNoStore(reply.code(shareEnvelopeFailureStatus(result.reason)), {
        error: result.reason,
      });
    }
    if (result.inserted) {
      appendServerEvent('home.share_envelope_issued', {
        grantId: result.envelope.record.envelope.grantId,
        privacyDomain: result.envelope.record.envelope.domainId,
        readerKeyFingerprintHex: result.envelope.record.envelope.readerKeyFingerprintHex,
        kekVersion: result.envelope.record.envelope.kekVersion,
      });
    }
    return sendNoStore(reply.code(result.inserted ? 201 : 200), {
      envelope: publicPicoShareEnvelope(result.envelope),
    });
  });

  app.get('/api/home/share-envelopes', async (_request, reply) => {
    reconcileShareEnvelopes();
    return sendNoStore(reply, {
      envelopes: store.picoShareEnvelopes().map(publicPicoShareEnvelope),
    });
  });
}

function shareEnvelopeFailureStatus(reason: string): number {
  if (reason === 'invalid_issuer_signature') {
    return 401;
  }
  if (reason === 'unknown_or_expired_issuance') {
    return 404;
  }
  if (reason === 'invalid_request') {
    return 400;
  }
  if (reason === 'freshness_unavailable' || reason === 'envelope_issuance_unavailable') {
    return 503;
  }
  return 409;
}

function publicPicoShareEnvelope(stored: PicoShareEnvelopeStoredRecord): {
  issuanceId: string;
  record: PicoShareEnvelopeRecord;
} {
  return {
    issuanceId: stored.issuanceId,
    record: stored.record,
  };
}
