import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventStore } from './event-store.js';
import { LoginThrottle } from './login-throttle.js';
import { OperatorBootstrapCode } from './operator-bootstrap.js';
import {
  OperatorOverloadedError,
  OperatorRequestError,
  type OperatorHomeBinding,
  type OperatorStore,
} from './operator-store.js';
import { createOperatorAuthority, registerOperatorRoutes } from './operator-surface.js';
import { createRealtimeTicket, type RealtimeTicketRecord } from './realtime-access.js';
import { SessionStore } from './session-store.js';

const home: OperatorHomeBinding = {
  homeId: 'home_a', foundingId: 'founding_a', hostSigningKeyFingerprintHex: 'ab'.repeat(32),
};

function setup() {
  const state = {
    founding: undefined as OperatorHomeBinding | undefined,
    hostKeysVerified: true,
    operator: {} as { homeBinding?: OperatorHomeBinding } | undefined,
  };
  const store = {
    picoHomeFoundingRecord: () => (state.founding === undefined ? undefined : { founding: state.founding }),
  } as unknown as EventStore;
  const kdf = { create: vi.fn(), verify: vi.fn(), changePassphrase: vi.fn() };
  const operators = { ...kdf, get: () => state.operator } as unknown as OperatorStore;
  const authority = createOperatorAuthority({
    store, operators, homeHostKeysVerified: () => state.hostKeysVerified,
  });
  return { state, store, kdf, operators, authority };
}

describe('whether an operator still belongs to this Home', () => {
  const operator = (homeBinding?: OperatorHomeBinding) => ({
    kind: 'operator' as const, ...(homeBinding === undefined ? {} : { homeBinding }),
  });

  it('holds before a Home exists and after claiming the same one', () => {
    const { state, authority } = setup();
    expect(authority.operatorPrincipalIsCurrent(operator())).toBe(true);
    state.founding = home;
    state.operator = { homeBinding: home };
    expect(authority.operatorPrincipalIsCurrent(operator(home))).toBe(true);
    expect(authority.currentOperatorPrincipal()).toEqual(operator(home));
  });

  it('ends with a founding nobody could verify, and asks again each time', () => {
    const { state, authority } = setup();
    state.founding = home;
    state.operator = { homeBinding: home };
    state.hostKeysVerified = false;
    expect(authority.currentOperatorHomeBinding()).toBeUndefined();
    expect(authority.operatorPrincipalIsCurrent(operator(home))).toBe(false);
    // Unbound on both sides must not read as "unclaimed" when a founding is there.
    state.operator = {};
    expect(authority.operatorPrincipalIsCurrent(operator())).toBe(false);
    state.hostKeysVerified = true;
    expect(authority.currentOperatorHomeBinding()).toEqual(home);
  });

  it('ends without an operator', () => {
    const { state, authority } = setup();
    state.operator = undefined;
    expect(authority.operatorPrincipalIsCurrent(operator())).toBe(false);
  });

  it.each(Object.keys(home) as (keyof OperatorHomeBinding)[])('ends when %s differs anywhere', (field) => {
    const { state, authority } = setup();
    const other = { ...home, [field]: 'other' };
    expect(authority.sameOperatorHomeBinding(home, other)).toBe(false);
    state.founding = home;
    state.operator = { homeBinding: home };
    expect(authority.operatorPrincipalIsCurrent(operator(other))).toBe(false);
    // The session is this Home's, the operator behind it no longer is.
    state.operator = { homeBinding: other };
    expect(authority.operatorPrincipalIsCurrent(operator(home))).toBe(false);
    expect(authority.operatorPrincipalIsCurrent(operator(other))).toBe(false);
  });
});

describe('the operator doors', () => {
  let context: ReturnType<typeof setup>;
  let app: FastifyInstance;
  let sessions: SessionStore;
  let tickets: Map<string, RealtimeTicketRecord>;
  let code: OperatorBootstrapCode;
  const appendServerEvent = vi.fn();
  const terminateSessionSockets = vi.fn();
  const terminateAllSessionSockets = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    context = setup();
    sessions = new SessionStore();
    tickets = new Map();
    code = new OperatorBootstrapCode();
    app = Fastify();
    registerOperatorRoutes(app, {
      store: context.store,
      operators: context.operators,
      operatorAuthority: context.authority,
      bootstrapCode: code,
      loginThrottle: new LoginThrottle(),
      sessions,
      realtimeTickets: tickets,
      terminateSessionSockets,
      terminateAllSessionSockets,
      appendServerEvent,
    });
  });
  afterEach(async () => {
    await app.close();
  });

  const bootstrap = (bootstrapCode: string) => app.inject({
    method: 'POST', url: '/api/auth/bootstrap', payload: { bootstrapCode, passphrase: 'a passphrase' },
  });
  const login = () => app.inject({
    method: 'POST', url: '/api/auth/session', payload: { passphrase: 'a passphrase' },
  });
  const change = () => app.inject({
    method: 'PUT', url: '/api/auth/credential', payload: { currentPassphrase: 'old', passphrase: 'new' },
  });
  const signedIn = () => {
    const { value } = sessions.issue(context.authority.currentOperatorPrincipal());
    createRealtimeTicket(tickets, sessions.digestOf(value));
    return { authorization: `Bearer ${value}` };
  };

  it('never lets a wrong code reach the KDF', async () => {
    code.mint();
    expect((await bootstrap('wrong')).statusCode).toBe(401);
    expect(context.kdf.create).not.toHaveBeenCalled();
  });

  it('refuses to bind to a founding it could not verify, and keeps the code', async () => {
    const value = code.mint();
    context.state.founding = home;
    context.state.hostKeysVerified = false;
    expect((await bootstrap(value)).statusCode).toBe(409);
    context.state.hostKeysVerified = true;
    context.state.operator = { homeBinding: home };
    expect((await bootstrap(value)).statusCode).toBe(201);
    expect(context.kdf.create).toHaveBeenCalledWith('a passphrase', home);
    expect(appendServerEvent.mock.calls).toEqual([['auth.operator_bootstrapped', {}]]);
  });

  // B110: only a sentence written for a person leaves the host.
  it.each([
    [new OperatorRequestError('Say more.'), 400, 'Say more.'],
    [new TypeError('internal detail'), 400, 'That was not accepted.'],
    [new OperatorOverloadedError(), 503, 'Too many credential operations in flight.'],
  ])('answers a failed credential write without leaking %s', async (failure, statusCode, error) => {
    context.kdf.create.mockRejectedValue(failure);
    context.kdf.changePassphrase.mockRejectedValue(failure);
    const mint = vi.spyOn(code, 'mint');
    const spent = code.mint();
    for (const response of [await bootstrap(spent), await change()]) {
      expect([response.statusCode, response.json()]).toEqual([statusCode, { error }]);
    }
    // The spent code stays spent, and the fresh one from the log works.
    expect((await bootstrap(spent)).statusCode).toBe(401);
    expect(appendServerEvent).not.toHaveBeenCalled();
    context.kdf.create.mockResolvedValue(undefined);
    expect((await bootstrap(mint.mock.results.at(-1)!.value)).statusCode).toBe(201);
  });

  it('throttles before the KDF', async () => {
    context.kdf.verify.mockResolvedValue(false);
    let response = await login();
    for (let attempt = 0; attempt < 50 && response.statusCode === 401; attempt += 1) {
      response = await login();
    }
    expect(response.statusCode).toBe(429);
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    const spent = context.kdf.verify.mock.calls.length;
    await login();
    expect(context.kdf.verify).toHaveBeenCalledTimes(spent);
  });

  it('refuses the right passphrase of another Home, in the same words as a wrong one', async () => {
    context.kdf.verify.mockResolvedValue(false);
    const wrong = await login();
    context.kdf.verify.mockResolvedValue(true);
    context.state.founding = home;
    context.state.operator = { homeBinding: { ...home, homeId: 'home_b' } };
    const stale = await login();
    expect([stale.statusCode, stale.body]).toEqual([401, wrong.body]);
  });

  it('opens a session that reads back and closes with its ticket and sockets', async () => {
    context.kdf.verify.mockResolvedValue(true);
    const opened = await login();
    expect(opened.statusCode).toBe(201);
    expect(opened.headers['cache-control']).toBe('no-store');
    const headers = { authorization: `Bearer ${opened.json().session}` };
    expect((await app.inject({ url: '/api/auth/session', headers })).json().principal).toEqual({ kind: 'operator' });

    const digest = sessions.digestOf(opened.json().session)!;
    const other = signedIn();
    createRealtimeTicket(tickets, digest);
    expect((await app.inject({ method: 'DELETE', url: '/api/auth/session', headers })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/auth/session', headers })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/auth/session', headers: other })).statusCode).toBe(200);
    expect(tickets.size).toBe(1);
    expect(terminateSessionSockets.mock.calls).toEqual([[digest]]);
    expect(terminateAllSessionSockets).not.toHaveBeenCalled();
  });

  const everythingEnded = (revokedSessions: number) => {
    expect(tickets.size).toBe(0);
    expect(terminateAllSessionSockets).toHaveBeenCalledTimes(1);
    expect(appendServerEvent).toHaveBeenLastCalledWith('auth.sessions_revoked', { revokedSessions });
  };

  it('ends every session at once', async () => {
    signedIn();
    const headers = signedIn();
    const response = await app.inject({ method: 'DELETE', url: '/api/auth/sessions', headers });
    expect(response.json()).toEqual({ revokedSessions: 2 });
    everythingEnded(2);
  });

  it('ends every session with a new passphrase, and none with a wrong old one', async () => {
    const headers = signedIn();
    context.kdf.changePassphrase.mockResolvedValue(false);
    expect((await change()).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/auth/session', headers })).statusCode).toBe(200);
    expect(appendServerEvent).not.toHaveBeenCalled();

    context.kdf.changePassphrase.mockResolvedValue(true);
    expect((await change()).json()).toEqual({ revokedSessions: 1 });
    expect(appendServerEvent).toHaveBeenCalledWith('auth.credential_changed', {});
    everythingEnded(1);
  });
});
