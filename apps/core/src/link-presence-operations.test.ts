import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PicoEvent } from '@pico/protocol';
import { picoParkingEventContentType } from '@pico/protocol/spatial-recall';
import { picoPresenceSchema } from '@pico/protocol/presence';
import { LamportClock } from '@pico/sync';
import { afterEach, describe, expect, it } from 'vitest';
import { EventFactory } from './event-factory.js';
import { EventStore } from './event-store.js';
import {
  createPicoLinkPresenceOperations,
  type PicoLinkPresenceOperation,
} from './link-presence-operations.js';

/**
 * ADR 0129 SR4/SR5 - die Parkantwort im Home selbst.
 *
 * Bis B291 ging sie nur durch die Tests des Companion, also durch dessen
 * Zeichner und nicht durch die Regeln hier: wer lesen darf, welcher Ableitung
 * eine Entscheidung gilt, und dass die juengste Fahrt gewinnt und nicht die
 * zuletzt geschriebene Zeile.
 */
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const person = 'a'.repeat(64);
const morning = '2026-08-26T08:00:00.000Z';
const evening = '2026-08-26T18:00:00.000Z';

async function home({ mayRead = true, capturing = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pico-link-presence-'));
  const store = await EventStore.open(join(dir, 'pico.sqlite'), {});
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  if (capturing) {
    store.setPicoModuleCapture({
      identifier: 'spatial-recall', capturing: true, decidedAt: morning,
    } as never);
  }
  const asked: string[] = [];
  const events: PicoEvent[] = [];
  const operations = createPicoLinkPresenceOperations({
    store,
    readership: {
      mayRead: (_principal, privacyDomain) => {
        asked.push(privacyDomain);
        return mayRead;
      },
    },
    factory: new EventFactory(new LamportClock()),
    config: { deviceId: 'pico-core' },
    broadcast: (event) => events.push(event),
  });
  const send = async (
    operation: PicoLinkPresenceOperation,
    args: Record<string, unknown> = {},
    picoIdentityFingerprintHex = person,
  ) => await operations(operation, args, {
    picoIdentityFingerprintHex,
    deviceSigningKeyFingerprintHex: 'b'.repeat(64),
    deviceKeyAgreementKeyFingerprintHex: 'c'.repeat(64),
    delegationId: 'delegation_1',
  });
  const keep = async (parkedAt: string) =>
    await send('home.observation.derived.keep', {
      contentType: picoParkingEventContentType,
      content: JSON.stringify({
        parkedAt, confidence: 'high', status: 'candidate', sourceTransitionAt: parkedAt,
      }),
      at: parkedAt,
      place: JSON.stringify({ latitudeDeg: 47.0707, longitudeDeg: 15.4395, accuracyM: 8 }),
    });
  return { store, send, keep, asked, events };
}

describe('home.parking.ask', () => {
  it('says unknown at a Home that never saw a drive', async () => {
    const { send, asked } = await home();
    expect(await send('home.parking.ask'))
      .toEqual({ outcome: 'ok', result: { outcome: 'unknown' } });
    expect(asked).toEqual(['private']);
  });

  it('answers with the place, and only as likely until a person said so', async () => {
    const { send, keep } = await home();
    const kept = await keep(morning);
    expect(kept).toMatchObject({ outcome: 'ok', result: { crossed: true } });
    const answer = await send('home.parking.ask');
    expect(answer).toEqual({
      outcome: 'ok',
      result: {
        outcome: 'likely',
        memoryItemId: kept.result.memoryItemId,
        parkedAt: morning,
        sourceTransitionAt: morning,
        confidence: 'high',
        place: JSON.stringify({ latitudeDeg: 47.0707, longitudeDeg: 15.4395, accuracyM: 8 }),
      },
    });
  });

  it.each([
    ['last', [morning, evening]],
    ['first', [evening, morning]],
  ])('answers the latest drive, also when its row was written %s', async (_order, written) => {
    const { send, keep } = await home();
    for (const parkedAt of written) await keep(parkedAt);
    expect((await send('home.parking.ask')).result.parkedAt).toBe(evening);
  });

  it('tells somebody who may not read the same thing as a Home that knows nothing', async () => {
    const { send, keep } = await home({ mayRead: false });
    await keep(morning);
    expect(await send('home.parking.ask'))
      .toEqual({ outcome: 'ok', result: { outcome: 'unknown' } });
  });

  it('refuses an argument, because the Home names the domain and the sender never does', async () => {
    const { send } = await home();
    expect((await send('home.parking.ask', { privacyDomain: 'other' })).outcome)
      .toBe('invalid_arguments');
  });
});

describe('home.parking.decide', () => {
  it('makes the answer known for the person who confirmed it, and for nobody else', async () => {
    const { send, keep } = await home();
    await keep(morning);
    expect(await send('home.parking.decide', { sourceTransitionAt: morning, status: 'confirmed' }))
      .toEqual({ outcome: 'ok', result: { status: 'confirmed' } });
    expect((await send('home.parking.ask')).result.outcome).toBe('known');
    expect((await send('home.parking.ask', {}, 'd'.repeat(64))).result.outcome).toBe('likely');
  });

  it('forgets the place of a drive the person rejected', async () => {
    const { send, keep } = await home();
    await keep(morning);
    await send('home.parking.decide', { sourceTransitionAt: morning, status: 'rejected' });
    expect((await send('home.parking.ask')).result).toEqual({ outcome: 'unknown' });
  });

  it('refuses a transition this Home never derived', async () => {
    const { send, keep } = await home();
    await keep(morning);
    expect(await send('home.parking.decide', { sourceTransitionAt: evening, status: 'confirmed' }))
      .toEqual({
        outcome: 'invalid_arguments',
        result: { refusal: 'no_such_parking_candidate' },
      });
  });

  it('refuses a person who may not read the domain', async () => {
    const { send, keep } = await home({ mayRead: false });
    await keep(morning);
    expect((await send('home.parking.decide', {
      sourceTransitionAt: morning, status: 'confirmed',
    })).result).toEqual({ refusal: 'not_readable' });
  });

  it('refuses a word that is not a decision', async () => {
    const { send, keep } = await home();
    await keep(morning);
    expect((await send('home.parking.decide', {
      sourceTransitionAt: morning, status: 'candidate',
    })).outcome).toBe('invalid_arguments');
  });
});

describe('home.observation.derived.keep', () => {
  it('refuses while nobody allowed capturing, and keeps nothing', async () => {
    const { send, keep } = await home({ capturing: false });
    expect((await keep(morning)).result).toEqual({ refusal: 'capture_not_consented' });
    expect((await send('home.parking.ask')).result).toEqual({ outcome: 'unknown' });
  });

  it('takes the same derivation twice without a second crossing', async () => {
    const { keep, events } = await home();
    const first = await keep(morning);
    const after = events.length;
    expect(after).toBeGreaterThan(0);
    expect(await keep(morning)).toEqual({
      outcome: 'ok',
      result: { memoryItemId: first.result.memoryItemId, crossed: false },
    });
    expect(events).toHaveLength(after);
  });
});

describe('home.presence.switch', () => {
  it('records and announces a change once, and only for the person who said it', async () => {
    const { store, send, events } = await home();
    const presenceId = 'device-phone01';
    expect((await send('home.presence.announce', {
      schema: picoPresenceSchema,
      presenceId,
      presenceType: 'desktop_companion',
      affordances: ['display'],
    })).outcome).toBe('ok');
    const off = { presenceId, enabled: false };
    // Somebody else naming this device speaks about their own list, not hers.
    await send('home.presence.switch', off, 'd'.repeat(64));
    const read = async () =>
      ((await send('home.presence.read')).result.presences as Array<{ enabled: boolean }>)
        .map((presence) => presence.enabled);
    expect(await read()).toEqual([true]);
    expect((await send('home.presence.switch', off)).result).toEqual({ changed: true });
    expect((await send('home.presence.switch', off)).result).toEqual({ changed: false });
    expect(await read()).toEqual([false]);
    const recorded = store.list().filter((event) => event.type === 'home.presence_switch_changed');
    expect(recorded).toHaveLength(2);
    expect(events.filter((event) => event.type === 'home.presence_switch_changed'))
      .toEqual(recorded);
  });
});
