import {
  realtimeMessageType,
  type PicoCoreConnectedMessage,
  type PicoEvent,
  type PicoEventCreatedMessage,
  type PicoRealtimeTicketResponse,
} from '@pico/protocol';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readBearerCredential } from './bearer-credential.js';
import type { CoreConfig } from './config.js';
import type { OperatorStore } from './operator-store.js';
import {
  authorizeRealtimeConnection,
  createRealtimeTicket,
  isWebSocketOriginAllowed,
  type RealtimeTicketRecord,
} from './realtime-access.js';
import type { SessionStore } from './session-store.js';

const WEBSOCKET_KEEPALIVE_INTERVAL_MS = 30_000;

interface RealtimeSocket {
  readyState: number;
  OPEN: number;
  isAlive?: boolean;
  /**
   * The session this connection was opened under, when it was opened under one.
   * Revoking that session has to reach the live stream too: the handshake is
   * where authority is checked, and without this binding the connection would
   * outlive the credential that opened it (ADR 0076). Absent for the static
   * token, which is not revocable, and for the credential-free local mode.
   */
  sessionDigest?: string;
  send(payload: string): void;
  ping(): void;
  terminate(): void;
  on(event: 'close' | 'pong', listener: () => void): void;
}

/**
 * Wer gerade zuhoert (ADR 0038, ADR 0039, ADR 0076; Reviewpaket P8, Befund
 * B297): die offenen Verbindungen, die ausstehenden Tickets und die Regel, dass
 * ein Widerruf beides erreicht. Wer den Kanal oeffnen darf, entscheidet
 * `realtime-access.ts`. Woertlich aus `app.ts` umgezogen.
 */
export function createLiveChannel() {
  const sockets = new Set<RealtimeSocket>();
  // Carries the session a handshake resolved to from preValidation into the
  // socket handler, keyed by request so nothing leaks between connections.
  const handshakeSessionDigests = new WeakMap<FastifyRequest, string>();
  const realtimeTickets = new Map<string, RealtimeTicketRecord>();

  let websocketKeepalive: NodeJS.Timeout | undefined;
  function startKeepalive(): void {
    websocketKeepalive = setInterval(() => {
      for (const socket of sockets) {
        if (socket.isAlive === false) {
          socket.terminate();
          sockets.delete(socket);
          continue;
        }

        socket.isAlive = false;

        if (socket.readyState === socket.OPEN) {
          socket.ping();
        }
      }
    }, WEBSOCKET_KEEPALIVE_INTERVAL_MS);

    websocketKeepalive.unref();
  }

  /**
   * Revocation has to reach the live stream, not just the next HTTP request.
   * These mirror the ticket purges: one session's connections, or every
   * session-backed connection. A connection opened under the static token or in
   * the credential-free local mode carries no session and is left alone.
   */
  function terminateSessionSockets(sessionDigest: string): void {
    for (const socket of sockets) {
      if (socket.sessionDigest === sessionDigest) {
        socket.terminate();
        sockets.delete(socket);
      }
    }
  }

  function terminateAllSessionSockets(): void {
    for (const socket of sockets) {
      if (socket.sessionDigest !== undefined) {
        socket.terminate();
        sockets.delete(socket);
      }
    }
  }

  function broadcast(event: PicoEvent): void {
    const message: PicoEventCreatedMessage = { type: realtimeMessageType.eventCreated, event };
    const serialized = JSON.stringify(message);

    for (const socket of sockets) {
      if (socket.readyState === socket.OPEN) {
        socket.send(serialized);
      }
    }
  }

  function stop(): void {
    clearInterval(websocketKeepalive);
    sockets.clear();
  }

  return {
    sockets,
    handshakeSessionDigests,
    realtimeTickets,
    startKeepalive,
    broadcast,
    terminateSessionSockets,
    terminateAllSessionSockets,
    stop,
  };
}

export function registerLiveChannelRoutes(app: FastifyInstance, {
  liveChannel: { sockets, handshakeSessionDigests, realtimeTickets },
  config,
  operators,
  sessions,
}: {
  liveChannel: ReturnType<typeof createLiveChannel>;
  config: Pick<CoreConfig, 'deviceId' | 'foundationToken' | 'wsAllowedOrigins'>;
  operators: Pick<OperatorStore, 'exists'>;
  sessions: SessionStore;
}): void {
  app.post('/api/realtime/tickets', async (request, reply) => {
    // Tickets exist to carry a credential through a browser WebSocket handshake.
    // With neither a token nor an operator, `WS /ws` needs no credential and a
    // ticket would be meaningless.
    if (config.foundationToken === undefined && !operators.exists()) {
      return reply.code(404).send({ error: 'Realtime tickets are not enabled.' });
    }

    const ticket = createRealtimeTicket(realtimeTickets, sessions.digestOf(readBearerCredential(request.headers.authorization)));
    const response: PicoRealtimeTicketResponse = {
      ticket: ticket.value,
      expiresAt: new Date(ticket.expiresAtMs).toISOString(),
    };

    return reply
      .code(201)
      .header('Cache-Control', 'no-store')
      .send(response);
  });

  app.get('/ws', {
    websocket: true,
    preValidation: async (request, reply) => {
      if (!isWebSocketOriginAllowed(request.headers.origin, request.headers.host, config.wsAllowedOrigins ?? [])) {
        return reply.code(403).send({ error: 'WebSocket origin is not allowed.' });
      }

      // A credential is required once anything claims this host: a configured
      // token, or a bootstrapped operator. Browsers cannot set headers on a
      // WebSocket handshake, so they present a short-lived single-use ticket
      // (ADR 0039); non-browser clients may send a bearer token or session.
      const realtimeCredentialRequired = config.foundationToken !== undefined || operators.exists();

      if (!realtimeCredentialRequired) {
        return;
      }

      const authorization = authorizeRealtimeConnection(
        request.url,
        request.headers.authorization,
        config.foundationToken,
        realtimeTickets,
        sessions,
      );

      if (!authorization.authorized) {
        return reply
          .code(401)
          .header('WWW-Authenticate', 'Bearer realm="Pico Foundation"')
          .send({ error: 'Foundation realtime credential is required.' });
      }

      // A single-use ticket is spent here, so the session it stood for has to be
      // carried across to the handler; the handshake is the only place that
      // still knows it.
      if (authorization.sessionDigest !== undefined) {
        handshakeSessionDigests.set(request, authorization.sessionDigest);
      }
    },
  }, (connection, request) => {
    const socket = connection as RealtimeSocket;
    socket.isAlive = true;
    socket.sessionDigest = handshakeSessionDigests.get(request);
    handshakeSessionDigests.delete(request);
    sockets.add(socket);
    const message: PicoCoreConnectedMessage = { type: realtimeMessageType.coreConnected, deviceId: config.deviceId };
    socket.send(JSON.stringify(message));

    socket.on('pong', () => {
      socket.isAlive = true;
    });

    socket.on('close', () => {
      sockets.delete(socket);
    });
  });
}
