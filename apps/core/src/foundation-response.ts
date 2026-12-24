import type { FastifyReply } from 'fastify';
import type { FoundationEventPayload, FoundationEventType } from '@pico/protocol';

/**
 * Was jede Tuer der Foundation-Flaeche gleich sagt (Befund B290): die Antwort
 * eines Vorgangs, bevor ein Kanal sie verschickt, und die zwei Arten, sie nicht
 * im Zwischenspeicher zu lassen.
 */
export interface FoundationOperationResult {
  statusCode: number;
  body: Record<string, unknown>;
}

/** Appends a server-originated event and tells the live channel about it. */
export type AppendServerEvent = (
  type: FoundationEventType,
  payload: FoundationEventPayload,
) => void;

export function sendNoStore<TPayload>(reply: FastifyReply, payload: TPayload): FastifyReply {
  return reply
    .header('Cache-Control', 'no-store')
    .send(payload);
}

export function unauthorized(reply: FastifyReply, error: string): FastifyReply {
  return reply
    .code(401)
    .header('WWW-Authenticate', 'Bearer realm="Pico Foundation"')
    .header('Cache-Control', 'no-store')
    .send({ error });
}
