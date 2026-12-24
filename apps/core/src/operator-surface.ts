import type { FastifyInstance } from 'fastify';
import { readBearerCredential } from './bearer-credential.js';
import type { EventStore } from './event-store.js';
import { sendNoStore, unauthorized, type AppendServerEvent } from './foundation-response.js';
import type { LoginThrottle } from './login-throttle.js';
import type { OperatorBootstrapCode } from './operator-bootstrap.js';
import {
  OperatorOverloadedError,
  OperatorRequestError,
  type OperatorHomeBinding,
  type OperatorStore,
} from './operator-store.js';
import {
  purgeAllSessionRealtimeTickets,
  purgeSessionRealtimeTickets,
  type RealtimeTicketRecord,
} from './realtime-access.js';
import type { SessionPrincipal, SessionStore } from './session-store.js';

/**
 * Wer der Operator dieses Hosts ist und wie er sich ausweist (ADR 0075, ADR
 * 0076, ADR 0087; Reviewpaket P8, Befund B290).
 *
 * Zwei Haelften einer Grenze. Die Autoritaet beantwortet, ob ein Operator noch
 * zu *diesem* Home gehoert; die Routen lassen ihn herein, wieder hinaus und
 * sein Kennwort wechseln. Woertlich aus `app.ts` umgezogen; dort bleibt der
 * Anfragehaken, der jede andere Route gegen diese Autoritaet haelt.
 */
export function createOperatorAuthority({ store, operators, homeHostKeysVerified }: {
  store: EventStore;
  operators: OperatorStore;
  /**
   * A function, because the answer changes while the process runs: claiming a
   * Home and resetting one both do that.
   */
  homeHostKeysVerified: () => boolean;
}) {
  function currentOperatorHomeBinding(): OperatorHomeBinding | undefined {
    const founding = store.picoHomeFoundingRecord()?.founding;

    // A row alone is not enough after restore. Host keys count as
    // verified for a claimed Home only after custody fingerprints and both founding
    // signatures have been re-verified. Treat unverifiable founding state as
    // no current binding, then distinguish it from a genuinely unclaimed Home
    // in `operatorPrincipalIsCurrent`.
    if (founding === undefined || !homeHostKeysVerified()) {
      return undefined;
    }

    return {
      homeId: founding.homeId,
      foundingId: founding.foundingId,
      hostSigningKeyFingerprintHex: founding.hostSigningKeyFingerprintHex,
    };
  }

  function sameOperatorHomeBinding(
    left: OperatorHomeBinding | undefined,
    right: OperatorHomeBinding | undefined,
  ): boolean {
    if (left === undefined || right === undefined) {
      return left === right;
    }

    return left.homeId === right.homeId
      && left.foundingId === right.foundingId
      && left.hostSigningKeyFingerprintHex === right.hostSigningKeyFingerprintHex;
  }

  function currentOperatorPrincipal(): Extract<SessionPrincipal, { kind: 'operator' }> {
    const homeBinding = operators.get()?.homeBinding;

    return {
      kind: 'operator',
      ...(homeBinding === undefined ? {} : { homeBinding }),
    };
  }

  function operatorPrincipalIsCurrent(
    principal: Extract<SessionPrincipal, { kind: 'operator' }>,
  ): boolean {
    const operator = operators.get();
    const foundingExists = store.picoHomeFoundingRecord() !== undefined;
    const currentHomeBinding = currentOperatorHomeBinding();

    return operator !== undefined
      && !(foundingExists && currentHomeBinding === undefined)
      && sameOperatorHomeBinding(principal.homeBinding, operator.homeBinding)
      && sameOperatorHomeBinding(principal.homeBinding, currentHomeBinding);
  }

  return {
    currentOperatorHomeBinding,
    sameOperatorHomeBinding,
    currentOperatorPrincipal,
    operatorPrincipalIsCurrent,
  };
}

export function registerOperatorRoutes(app: FastifyInstance, {
  store,
  operators,
  operatorAuthority: { currentOperatorHomeBinding, currentOperatorPrincipal, operatorPrincipalIsCurrent },
  bootstrapCode,
  loginThrottle,
  sessions,
  realtimeTickets,
  terminateSessionSockets,
  terminateAllSessionSockets,
  appendServerEvent,
}: {
  store: EventStore;
  operators: OperatorStore;
  operatorAuthority: ReturnType<typeof createOperatorAuthority>;
  bootstrapCode: OperatorBootstrapCode;
  loginThrottle: LoginThrottle;
  sessions: SessionStore;
  realtimeTickets: Map<string, RealtimeTicketRecord>;
  terminateSessionSockets: (sessionDigest: string) => void;
  terminateAllSessionSockets: () => void;
  appendServerEvent: AppendServerEvent;
}): void {
  app.post('/api/auth/bootstrap', async (request, reply) => {
    const body = (request.body ?? {}) as { bootstrapCode?: unknown; passphrase?: unknown };
    const homeBinding = currentOperatorHomeBinding();

    if (store.picoHomeFoundingRecord() !== undefined && homeBinding === undefined) {
      return sendNoStore(reply.code(409), {
        error: 'Pico Home founding or host-key custody is unavailable; operator bootstrap cannot bind safely.',
      });
    }

    // Consume the code first: a wrong code must not reach the KDF at all.
    if (!bootstrapCode.consume(body.bootstrapCode)) {
      return reply.code(401).send({ error: 'Bootstrap code is invalid.' });
    }

    try {
      await operators.create(body.passphrase as string, homeBinding);
    } catch (error) {
      // The code is spent either way; a failed attempt must not leave a usable
      // one behind. Re-mint so a legitimate operator can retry from the log —
      // including when the failure was an overload, which used to return early
      // and burn the code against this very rule.
      const code = bootstrapCode.mint();
      app.log.warn({ operatorBootstrapCode: code }, 'Operator bootstrap failed; a new bootstrap code was minted.');

      if (error instanceof OperatorOverloadedError) {
        return reply.code(503).send({ error: 'Too many credential operations in flight.' });
      }

      /**
       * Befund B110: nur ein Satz, der fuer eine Person geschrieben wurde.
       *
       * Vorher ging hier `error.message` hinaus, welcher auch immer - eine
       * Bibliotheksmeldung oder ein `TypeError` an einen Anrufer, der diese
       * Route mit einem Bootstrap-Code und ohne Sitzung erreicht.
       */
      return reply.code(400).send({
        error: error instanceof OperatorRequestError
          ? error.message
          : 'That was not accepted.',
      });
    }

    appendServerEvent('auth.operator_bootstrapped', {});
    app.log.warn('Foundation operator bootstrapped.');

    const session = sessions.issue(currentOperatorPrincipal());

    return reply
      .code(201)
      .header('Cache-Control', 'no-store')
      .send({ session: session.value, expiresAt: new Date(session.expiresAtMs).toISOString() });
  });

  app.post('/api/auth/session', async (request, reply) => {
    const body = (request.body ?? {}) as { passphrase?: unknown };

    // Before the KDF, so a throttled attempt costs no memory-hard work either.
    const throttle = loginThrottle.check();
    if (!throttle.allowed) {
      request.log.warn({ retryAfterSeconds: throttle.retryAfterSeconds }, 'Foundation operator login is throttled.');

      return reply
        .code(429)
        .header('Retry-After', String(throttle.retryAfterSeconds))
        .header('Cache-Control', 'no-store')
        .send({ error: 'Too many failed login attempts. Try again shortly.' });
    }

    let verified: boolean;

    try {
      verified = await operators.verify(body.passphrase as string);
    } catch (error) {
      if (error instanceof OperatorOverloadedError) {
        return reply.code(503).send({ error: 'Too many credential operations in flight.' });
      }

      throw error;
    }

    if (!verified) {
      loginThrottle.recordFailure();

      // Uniform failure: a wrong passphrase and an absent operator must not be
      // distinguishable. Failed logins stay in operational logging and never
      // reach the append-only log (ADR 0075 A9).
      request.log.warn('Foundation operator login failed.');

      return unauthorized(reply, 'Foundation operator credentials are invalid.');
    }

    const principal = currentOperatorPrincipal();
    if (!operatorPrincipalIsCurrent(principal)) {
      loginThrottle.recordFailure();
      request.log.error(
        {
          operatorHomeBinding: principal.homeBinding ?? null,
          currentHomeBinding: currentOperatorHomeBinding() ?? null,
        },
        'Foundation operator login refused because its Home binding is stale.',
      );
      return unauthorized(reply, 'Foundation operator credentials are invalid.');
    }

    loginThrottle.recordSuccess();
    const session = sessions.issue(principal);

    return reply
      .code(201)
      .header('Cache-Control', 'no-store')
      .send({ session: session.value, expiresAt: new Date(session.expiresAtMs).toISOString() });
  });

  app.get('/api/auth/session', async (request, reply) => {
    // The onRequest hook already validated and extended the session.
    const touched = sessions.touch(readBearerCredential(request.headers.authorization));

    if (touched === undefined) {
      return unauthorized(reply, 'Authenticated Foundation session is required.');
    }

    return sendNoStore(reply, {
      expiresAt: new Date(touched.expiresAtMs).toISOString(),
      principal: touched.principal,
    });
  });

  app.delete('/api/auth/session', async (request, reply) => {
    const credential = readBearerCredential(request.headers.authorization);
    const sessionDigest = sessions.digestOf(credential);

    sessions.revoke(credential);

    if (sessionDigest !== undefined) {
      purgeSessionRealtimeTickets(realtimeTickets, sessionDigest);
      terminateSessionSockets(sessionDigest);
    }

    return reply.code(204).send();
  });

  app.delete('/api/auth/sessions', async (_request, reply) => {
    const revokedSessions = sessions.revokeAll();
    purgeAllSessionRealtimeTickets(realtimeTickets);
    terminateAllSessionSockets();

    if (revokedSessions > 0) {
      appendServerEvent('auth.sessions_revoked', { revokedSessions });
    }

    return sendNoStore(reply, { revokedSessions });
  });

  app.put('/api/auth/credential', async (request, reply) => {
    const body = (request.body ?? {}) as { currentPassphrase?: unknown; passphrase?: unknown };

    let changed: boolean;

    try {
      changed = await operators.changePassphrase(body.currentPassphrase as string, body.passphrase as string);
    } catch (error) {
      if (error instanceof OperatorOverloadedError) {
        return reply.code(503).send({ error: 'Too many credential operations in flight.' });
      }

      // Befund B110, wie oben: der kuratierte Satz oder gar keiner.
      return reply.code(400).send({
        error: error instanceof OperatorRequestError
          ? error.message
          : 'That was not accepted.',
      });
    }

    if (!changed) {
      // A live session is not enough: the current passphrase is required so a
      // stolen session cannot lock the real operator out (ADR 0076).
      return unauthorized(reply, 'Current operator passphrase is invalid.');
    }

    appendServerEvent('auth.credential_changed', {});

    // Replacing the credential ends every session, including this one.
    const revokedSessions = sessions.revokeAll();
    purgeAllSessionRealtimeTickets(realtimeTickets);
    terminateAllSessionSockets();

    if (revokedSessions > 0) {
      appendServerEvent('auth.sessions_revoked', { revokedSessions });
    }

    return sendNoStore(reply, { revokedSessions });
  });
}
