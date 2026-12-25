import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { picoLifecycleOrderFrom } from '@pico/protocol/lifecycle-order';
import sodium from 'libsodium-wrappers-sumo';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HomeHostKeyStore, type HomeHostKeyPairSet } from './home-setup.js';
import { createPicoLinkDeviceOperations } from './link-device-operations.js';

/**
 * Was der Umzug aus `app.ts` neu verdrahtet hat (Befund B291): die
 * Hostschluessel waren dort eine Variable im selben Koerper. Hier werden sie
 * je Aufruf erfragt, und nach einer Rotation einmal zurueckgegeben - spaeter
 * als die Antwort, die noch unter dem alten Schluessel reist (ADR 0115 U3).
 *
 * Die Unterschriften prueft der Store und `host-continuity.test.ts`; hier
 * steht ein Store, der den Eintrag annimmt.
 */
const cleanups: string[] = [];
beforeAll(async () => {
  await sodium.ready;
});
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const founder = 'a'.repeat(64);
const principal = {
  picoIdentityFingerprintHex: founder,
  deviceSigningKeyFingerprintHex: 'b'.repeat(64),
  deviceKeyAgreementKeyFingerprintHex: 'c'.repeat(64),
  delegationId: 'delegation_1',
};

function home({ relay, divergence = null }: {
  relay?: { register: (input: { mailbox: string }) => Promise<void> };
  divergence?: { kind: string } | null;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pico-link-device-'));
  cleanups.push(dir);
  const homeHostKeyStore = new HomeHostKeyStore(join(dir, 'home-host-keys'));
  let keys: HomeHostKeyPairSet | undefined;
  const exchanged: string[] = [];
  const adopted: Array<HomeHostKeyPairSet | undefined> = [];
  const operations = createPicoLinkDeviceOperations({
    app: { log: { warn: () => undefined } } as never,
    store: {
      picoHomeFoundingRecord: () => ({
        founding: {
          homeId: 'home_link_device',
          homeHostPicoIdentityFingerprintHex: founder,
          lifecycleOrder: picoLifecycleOrderFrom(1n),
        },
      }),
      picoHomeHostKeyChain: () => [],
      currentPicoHomeHostKeyHead: () => undefined,
      exchangePicoLinkMailbox: (input: { homeInbound: string }) => {
        exchanged.push(input.homeInbound);
        return { homeInbound: input.homeInbound, deviceSigningKeyFingerprintHex: 'b'.repeat(64) };
      },
      picoHomeDeviceLifecycleView: () => ({ devices: [] }),
      picoHomeDeviceRecoveryPendingView: () => null,
      picoIdentityRootRotationView: () => null,
      picoIdentityRotationDebtView: () => null,
      recordPicoHomeHostContinuity: () => ({
        ok: true, inserted: true, link: { continuityId: 'c', chainPosition: 0 },
      }),
    } as never,
    appendServerEvent: () => undefined,
    checkClockDivergence: () => divergence as never,
    homeHostKeyStore,
    currentHomeHostKeys: () => keys,
    adoptHomeHostKeys: (next) => {
      adopted.push(next);
      keys = next;
    },
    relayOperator: 'relay.example',
    relayTransport: relay as never,
  });
  const afterReply: Array<() => void> = [];
  const send = async (
    operation: Parameters<typeof operations>[0],
    args: Record<string, unknown>,
    sender = principal,
  ) => await operations(operation, args, sender, (run) => afterReply.push(run));
  return {
    send,
    adopted,
    exchanged,
    afterReply,
    claim: () => {
      keys = homeHostKeyStore.ensure(sodium);
      return keys;
    },
  };
}
const prepare = { reasonCategory: 'host_key_rotated' };
const continuityOf = (result: Record<string, unknown>) => result.continuity as {
  outgoingHostSigningKeyFingerprintHex: string;
  incomingHostSigningKeyFingerprintHex: string;
};

describe('host keys behind the device operations', () => {
  it('asks for the keys at every call, so a Home claimed later is seen', async () => {
    const { send, claim } = home();
    expect((await send('home.host.rotation.prepare', prepare)).outcome).toBe('no_founding_record');
    const keys = claim();
    const prepared = await send('home.host.rotation.prepare', prepare);
    expect(prepared.outcome).toBe('ok');
    expect(continuityOf(prepared.result).outgoingHostSigningKeyFingerprintHex)
      .toBe(keys.publicBundle.signingKeyFingerprintHex);
  });

  it('adopts the new pair only when the caller says the reply is out', async () => {
    const { send, claim, adopted, afterReply } = home();
    claim();
    const continuity = continuityOf((await send('home.host.rotation.prepare', prepare)).result);
    expect((await send('home.host.continuity.submit', { record: { continuity } })).outcome)
      .toBe('ok');
    expect(adopted).toEqual([]);
    expect(afterReply).toHaveLength(1);
    afterReply[0]!();
    expect(adopted.map((keys) => keys?.publicBundle.signingKeyFingerprintHex))
      .toEqual([continuity.incomingHostSigningKeyFingerprintHex]);
    // And the next rotation starts from the pair just adopted.
    expect(continuityOf((await send('home.host.rotation.prepare', prepare)).result)
      .outgoingHostSigningKeyFingerprintHex)
      .toBe(continuity.incomingHostSigningKeyFingerprintHex);
  });

  it('stages nothing for a member who is not the governance root', async () => {
    const { send, claim } = home();
    claim();
    expect((await send('home.host.rotation.prepare', prepare, {
      ...principal, picoIdentityFingerprintHex: 'd'.repeat(64),
    })).outcome).toBe('sender_is_not_home_host_pico');
  });
});

describe('home.link.mailbox.exchange', () => {
  const deviceInbound = `${'e'.repeat(32)}@relay.example`;

  it('registers the mailbox at the operator before the device hears of it', async () => {
    const registered: string[] = [];
    const { send, exchanged } = home({
      relay: {
        register: async ({ mailbox }) => {
          expect(exchanged).toEqual([]);
          registered.push(`${mailbox}@relay.example`);
        },
      },
    });
    const answer = await send('home.link.mailbox.exchange', { deviceInbound });
    expect(answer).toMatchObject({ outcome: 'ok', result: { homeInbound: registered[0] } });
    expect(exchanged).toEqual(registered);
  });

  it('files nothing when the operator refuses, so the device tries again', async () => {
    const { send, exchanged } = home({
      relay: { register: async () => Promise.reject(new Error('refused')) },
    });
    expect(await send('home.link.mailbox.exchange', { deviceInbound }))
      .toEqual({ outcome: 'unavailable', result: {} });
    expect(exchanged).toEqual([]);
  });
});

describe('home.device.lifecycle.read', () => {
  it('reports a diverging clock where the person already looks (ADR 0120 N5)', async () => {
    const divergence = { kind: 'wall_clock_moved' };
    expect((await home({ divergence }).send('home.device.lifecycle.read', {})).result)
      .toMatchObject({ clockDivergence: divergence });
  });
});
