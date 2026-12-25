import type {
  PicoHomeClaimResponse,
  PicoHomePendingClaimResponse,
  PicoHomeSetupResponse,
} from '@pico/protocol';
import sodium from 'libsodium-wrappers-sumo';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventStore } from './event-store.js';
import { MAX_PENDING_HOME_CLAIM_ATTEMPTS, PENDING_HOME_CLAIM_TTL_MS } from './home-claim.js';
import { createHomeClaimCeremony } from './home-claim-ceremony.js';
import { HomeHostKeyStore, type HomeHostKeyPairSet } from './home-setup.js';
import type { PicoLinkDirectPrincipal } from './link-direct.js';
import { createOperatorAuthority } from './operator-surface.js';
import { createRealtimeTicket, type RealtimeTicketRecord } from './realtime-access.js';
import { SessionStore } from './session-store.js';
import {
  createPicoHomeFoundingAcceptance,
  createSealedPicoHomeClaim,
  type PicoTestSealedHomeClaim,
} from './test-claimed-home.js';

/**
 * Die Zeremonie selbst (ADR 0080, ADR 0108; Befund B292): Store, Schluessel
 * und Sitzungen sind echt, nur das Protokoll und die Leitungen werden
 * mitgeschrieben.
 */
beforeAll(async () => {
  await sodium.ready;
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const passphrase = 'correct horse battery staple';
const notActive = { statusCode: 409, body: { error: 'Pico Home setup mode is not active.' } };

function openHome() {
  const directory = mkdtempSync(join(tmpdir(), 'pico-ceremony-'));
  const store = new EventStore(join(directory, 'pico.sqlite'));
  cleanups.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const operators = store.operators(sodium);
  const sessions = new SessionStore();
  const realtimeTickets = new Map<string, RealtimeTicketRecord>();
  const homeHostKeyStore = new HomeHostKeyStore(join(directory, 'host-keys'));
  const lines: Record<string, unknown>[] = [];
  const events: { type: string; payload: unknown }[] = [];
  const terminateAllSessionSockets = vi.fn();
  let homeHostKeys: HomeHostKeyPairSet | undefined;
  const ceremony = createHomeClaimCeremony({
    log: { warn: (line: Record<string, unknown>) => lines.push(line) } as never,
    store,
    operators,
    sessions,
    realtimeTickets,
    homeHostKeyStore,
    currentHomeHostKeys: () => homeHostKeys,
    adoptHomeHostKeys: (keys) => {
      homeHostKeys = keys;
    },
    sameOperatorHomeBinding: createOperatorAuthority({
      store, operators, homeHostKeysVerified: () => homeHostKeys !== undefined,
    }).sameOperatorHomeBinding,
    terminateAllSessionSockets,
    appendServerEvent: (type, payload) => {
      events.push({ type, payload });
    },
  });
  ceremony.activateHomeSetupMode();

  const setup = () => ceremony.readHomeSetupState() as PicoHomeSetupResponse;
  const code = () => lines.map((line) => line.picoHomeMoveInCode)
    .filter((value) => value !== undefined).at(-1) as string;
  const seal = (moveInCode = code()) => createSealedPicoHomeClaim(setup(), moveInCode);
  const submit = (claim: PicoTestSealedHomeClaim, principal?: PicoLinkDirectPrincipal) =>
    ceremony.executeHomeClaim({ claimEnvelope: claim.claimEnvelope }, principal);
  const pend = (claim = seal()) => {
    const answer = submit(claim);
    expect(answer.statusCode).toBe(202);
    const { founding } = (answer.body as unknown as PicoHomePendingClaimResponse).pendingClaim;
    return { claim, founding, acceptance: createPicoHomeFoundingAcceptance(claim, founding) };
  };
  const accept = (foundingAcceptance: unknown, principal?: PicoLinkDirectPrincipal) =>
    ceremony.executeHomeClaim({ foundingAcceptance }, principal);

  return {
    ceremony, store, operators, sessions, realtimeTickets, lines, events,
    terminateAllSessionSockets, setup, code, seal, submit, pend, accept,
    hostKeys: () => homeHostKeys,
    forgetHostKeys: () => {
      homeHostKeys = undefined;
    },
  };
}

const senderOf = ({ claim }: PicoTestSealedHomeClaim): PicoLinkDirectPrincipal => ({
  picoIdentityFingerprintHex: claim.claimantIdentityKeyFingerprintHex,
  deviceSigningKeyFingerprintHex: claim.firstDeviceSigningKeyFingerprintHex!,
  deviceKeyAgreementKeyFingerprintHex: claim.firstDeviceKeyAgreementKeyFingerprintHex!,
  delegationId: claim.firstDeviceDelegationId!,
});

describe('setup mode', () => {
  it('hands the host keys it ensured to the Home and offers exactly those', () => {
    const home = openHome();
    expect(home.hostKeys()).toBeDefined();
    expect(home.setup().host).toEqual({
      suite: home.hostKeys()!.publicBundle.suite,
      signingPublicKeyHex: home.hostKeys()!.publicBundle.signingPublicKeyHex,
      signingKeyFingerprintHex: home.hostKeys()!.publicBundle.signingKeyFingerprintHex,
      keyAgreementPublicKeyHex: home.hostKeys()!.publicBundle.keyAgreementPublicKeyHex,
      keyAgreementKeyFingerprintHex: home.hostKeys()!.publicBundle.keyAgreementKeyFingerprintHex,
    });
    expect(JSON.stringify(home.setup())).not.toContain(home.code());
  });

  it('answers nothing without host keys', () => {
    const home = openHome();
    const claim = home.seal();
    home.forgetHostKeys();
    expect(home.ceremony.readHomeSetupState()).toBeUndefined();
    expect(home.submit(claim)).toEqual(notActive);
  });

  it('does not reopen a Home that is claimed', () => {
    const home = openHome();
    expect(home.accept(home.pend().acceptance).statusCode).toBe(201);
    const code = home.code();
    home.ceremony.activateHomeSetupMode();
    expect(home.code()).toBe(code);
    expect(home.ceremony.moveInCodePending()).toBe(false);
    expect(home.ceremony.readHomeSetupState()).toBeUndefined();
  });

  it.each(['founding record', 'claim state'])('stays shut when only the %s says claimed', (only) => {
    const home = openHome();
    if (only === 'founding record') {
      vi.spyOn(home.store, 'picoHomeFoundingRecord').mockReturnValue({} as never);
    } else {
      vi.spyOn(home.store, 'picoHomeClaimState').mockReturnValue({ state: 'claimed' } as never);
    }
    home.ceremony.activateHomeSetupMode();
    expect(home.ceremony.moveInCodePending()).toBe(false);
    expect(home.ceremony.readHomeSetupState()).toBeUndefined();
  });
});

describe('the Move-In Code', () => {
  it('is spent by the claim it opened; a second claim meanwhile is refused', () => {
    const home = openHome();
    const second = home.seal();
    const { acceptance } = home.pend();
    expect(home.ceremony.moveInCodePending()).toBe(false);
    expect(home.ceremony.readHomeSetupState()).toBeUndefined();
    expect(home.submit(second)).toEqual({
      statusCode: 409, body: { error: 'A Pico Home claim is pending founding acceptance.' },
    });
    expect(home.accept(acceptance).statusCode).toBe(201);
  });

  it('is gone after bounded guesses, and the right one no longer helps', () => {
    const home = openHome();
    const right = home.seal();
    const guess = home.seal('MOVEIN-WRONG');
    const answers: number[] = [];
    while (answers.at(-1) !== 429 && answers.length < 50) {
      answers.push(home.submit(guess).statusCode);
    }
    expect(answers.at(-1)).toBe(429);
    expect(answers.slice(0, -1).every((status) => status === 401)).toBe(true);
    expect(home.submit(right)).toEqual(notActive);
  });

  it('is logged when it is minted and in no line after', () => {
    const home = openHome();
    const code = home.code();
    home.accept(home.pend().acceptance);
    expect(home.lines.filter((line) => JSON.stringify(line).includes(code))).toHaveLength(1);
  });
});

describe('a pending claim', () => {
  it('cannot be accepted before there is one, and trying costs nothing', () => {
    const home = openHome();
    const other = openHome().pend();
    expect(home.accept(other.acceptance)).toEqual({
      statusCode: 409, body: { error: 'No Pico Home claim is pending founding acceptance.' },
    });
    expect(home.pend().founding.homeId).toMatch(/^home_/);
  });

  it.each(['claimId', 'foundingId'])('is refused an acceptance that names another %s', (field) => {
    const home = openHome();
    const { acceptance } = home.pend();
    expect(home.accept({ ...acceptance, [field]: 'another_0001' })).toEqual({
      statusCode: 400,
      body: { error: 'Pico Home founding acceptance is not bound to the pending claim.' },
    });
    expect(home.accept(acceptance).statusCode).toBe(201);
  });

  it('counts an unbound acceptance like a forged one, and starts over when they run out', () => {
    const home = openHome();
    const code = home.code();
    const nonce = home.setup().setupMode.hostSetupNonceHex;
    const { acceptance } = home.pend();
    const wrong = [
      { ...acceptance, claimId: 'another_0001' },
      { ...acceptance, claimantFoundingSignatureHex: '00'.repeat(64) },
    ];
    for (let attempt = 1; attempt < MAX_PENDING_HOME_CLAIM_ATTEMPTS; attempt += 1) {
      expect([400, 401]).toContain(home.accept(wrong[attempt % 2]).statusCode);
    }
    expect(home.accept(wrong[0]).statusCode).toBe(429);
    expect(home.lines.at(-1)).toMatchObject({
      reason: 'attempts_exhausted', claimId: acceptance.claimId, foundingId: acceptance.foundingId,
    });
    expect(home.accept(acceptance).statusCode).toBe(409);
    expect(home.code()).not.toBe(code);
    expect(home.setup().setupMode.hostSetupNonceHex).not.toBe(nonce);
  });

  it('ends on the monotonic clock although the wall clock was set back', () => {
    const home = openHome();
    const { acceptance } = home.pend();
    const [wall, steady] = [Date.now(), performance.now()];
    vi.spyOn(Date, 'now').mockReturnValue(wall - 3_600_000);
    const now = vi.spyOn(performance, 'now').mockReturnValue(steady + PENDING_HOME_CLAIM_TTL_MS - 60_000);
    expect(home.ceremony.readHomeSetupState()).toBeUndefined();
    now.mockReturnValue(steady + PENDING_HOME_CLAIM_TTL_MS + 1_000);
    expect(home.accept(acceptance).statusCode).toBe(409);
    expect(home.lines.at(-1)).toMatchObject({ reason: 'expired', claimId: acceptance.claimId });
  });

  it('asks for the host keys after an expired claim reopened setup mode, not before', () => {
    const home = openHome();
    const { acceptance } = home.pend();
    const steady = performance.now();
    home.forgetHostKeys();
    vi.spyOn(performance, 'now').mockReturnValue(steady + PENDING_HOME_CLAIM_TTL_MS + 1_000);
    // Not "setup mode is not active": it is, since this very call.
    expect(home.accept(acceptance).body)
      .toEqual({ error: 'No Pico Home claim is pending founding acceptance.' });
    expect(home.setup().setupMode.active).toBe(true);
  });
});

describe('a claim carried by Pico Link', () => {
  it.each([
    'picoIdentityFingerprintHex',
    'deviceSigningKeyFingerprintHex',
    'deviceKeyAgreementKeyFingerprintHex',
    'delegationId',
  ] as const)('is held to the first device it names: %s', (field) => {
    const home = openHome();
    const refused = {
      statusCode: 401,
      body: { error: 'Pico Link sender is not the first device bound to this Home claim.' },
    };
    const claim = home.seal();
    const stranger = { ...senderOf(claim), [field]: 'f'.repeat(64) };
    expect(home.submit(claim, stranger)).toEqual(refused);
    // Refused before the code was spent, and again at the second step.
    const { acceptance } = home.pend(claim);
    expect(home.accept(acceptance, stranger)).toEqual(refused);
    expect(home.accept(acceptance, senderOf(claim)).statusCode).toBe(201);
  });

  it('is refused when it accepts a claim nobody made', () => {
    const { claim, acceptance } = openHome().pend();
    expect(openHome().accept(acceptance, senderOf(claim)).statusCode).toBe(401);
  });
});

describe('the end of the ceremony', () => {
  it('binds the operator, and ends every session, ticket and socket from before', async () => {
    const home = openHome();
    await home.operators.create(passphrase);
    const session = home.sessions.issue();
    createRealtimeTicket(home.realtimeTickets, home.sessions.digestOf(session.value));
    const { acceptance, founding } = home.pend();
    expect(home.sessions.size()).toBe(1);

    const answer = home.accept(acceptance);
    expect(answer.statusCode).toBe(201);
    expect((answer.body as unknown as PicoHomeClaimResponse).claimState.setupMode)
      .toEqual({ active: false, moveInCodePending: false });
    expect(home.operators.get()?.homeBinding).toEqual({
      homeId: founding.homeId,
      foundingId: founding.foundingId,
      hostSigningKeyFingerprintHex: founding.hostSigningKeyFingerprintHex,
    });
    expect(home.sessions.size()).toBe(0);
    expect(home.realtimeTickets.size).toBe(0);
    expect(home.terminateAllSessionSockets).toHaveBeenCalledTimes(1);
    expect(home.events).toEqual([
      { type: 'auth.sessions_revoked', payload: { revokedSessions: 1 } },
      { type: 'home.claimed', payload: {} },
    ]);
    expect(home.accept(acceptance)).toEqual(notActive);
  });

  it('reports no revoked session when there was none', () => {
    const home = openHome();
    home.accept(home.pend().acceptance);
    expect(home.events.map((event) => event.type)).toEqual(['home.claimed']);
  });

  it('refuses before it writes when the operator belongs to another founding', async () => {
    const home = openHome();
    await home.operators.create(passphrase, {
      homeId: 'home_other', foundingId: 'founding_other', hostSigningKeyFingerprintHex: 'e'.repeat(64),
    });
    home.sessions.issue();
    const { acceptance } = home.pend();
    expect(home.accept(acceptance)).toMatchObject({
      statusCode: 409, body: { error: expect.stringContaining('different Pico Home founding') },
    });
    expect(home.store.picoHomeClaimState().state).toBe('unclaimed');
    expect(home.sessions.size()).toBe(1);
    expect(home.events).toEqual([]);
  });

  it('keeps sessions and the pending claim when the store refuses', () => {
    const home = openHome();
    home.sessions.issue();
    const { acceptance } = home.pend();
    const refusal = vi.spyOn(home.store, 'claimPicoHome').mockImplementation(() => {
      throw new Error('store_refused');
    });
    expect(home.accept(acceptance)).toEqual({ statusCode: 409, body: { error: 'store_refused' } });
    expect(home.sessions.size()).toBe(1);
    expect(home.events).toEqual([]);
    refusal.mockRestore();
    expect(home.accept(acceptance).statusCode).toBe(201);
  });
});
