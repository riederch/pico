import websocket from '@fastify/websocket';
import { realtimeMessageType, type PicoEvent } from '@pico/protocol';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveChannel, registerLiveChannelRoutes } from './live-channel.js';
import { SessionStore } from './session-store.js';

/**
 * Wer zuhoert, was er hoert und wann er getrennt wird (Befund B297). Den
 * Handschlag selbst fahren `app.test.ts` und `realtime-access.test.ts`.
 */
type Socket = Parameters<ReturnType<typeof createLiveChannel>['sockets']['add']>[0];

function listener(sessionDigest?: string, readyState = 1) {
  return {
    readyState, OPEN: 1, isAlive: true, sessionDigest,
    send: vi.fn(), ping: vi.fn(), terminate: vi.fn(), on: vi.fn(),
  } satisfies Socket;
}

let channel: ReturnType<typeof createLiveChannel>;
beforeEach(() => {
  vi.useFakeTimers();
  channel = createLiveChannel();
});
afterEach(() => {
  channel.stop();
  vi.useRealTimers();
});

describe('the live channel', () => {
  it('tells every open listener about an event and no closing one', () => {
    const [open, closing] = [listener(), listener(undefined, 2)];
    channel.sockets.add(open).add(closing);
    const event = { eventId: 'event_1' } as PicoEvent;
    channel.broadcast(event);
    expect(open.send.mock.calls.map(([sent]) => JSON.parse(sent as string) as unknown))
      .toEqual([{ type: realtimeMessageType.eventCreated, event }]);
    expect(closing.send).not.toHaveBeenCalled();
  });

  it('cuts the listeners of one session, or of every session, and never a sessionless one (ADR 0076)', () => {
    const [mine, theirs, token] = [listener('mine'), listener('theirs'), listener()];
    channel.sockets.add(mine).add(theirs).add(token);

    channel.terminateSessionSockets('mine');
    expect([mine, theirs, token].map(({ terminate }) => terminate.mock.calls.length)).toEqual([1, 0, 0]);
    expect([...channel.sockets]).toEqual([theirs, token]);

    channel.terminateAllSessionSockets();
    expect([mine, theirs, token].map(({ terminate }) => terminate.mock.calls.length)).toEqual([1, 1, 0]);
    expect([...channel.sockets]).toEqual([token]);
  });

  it('asks for a sign of life every thirty seconds and drops who gave none', () => {
    const [alive, silent, closing] = [listener(), listener(), listener(undefined, 2)];
    channel.sockets.add(alive).add(silent).add(closing);
    channel.startKeepalive();

    vi.advanceTimersByTime(29_999);
    expect(alive.ping).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect([alive, silent, closing].map(({ ping }) => ping.mock.calls.length)).toEqual([1, 1, 0]);

    alive.isAlive = true;
    vi.advanceTimersByTime(30_000);
    expect(silent.terminate).toHaveBeenCalledOnce();
    expect(alive.terminate).not.toHaveBeenCalled();
    expect([...channel.sockets]).toEqual([alive]);
  });

  it('asks nobody any more once it is stopped', () => {
    channel.startKeepalive();
    channel.sockets.add(listener());
    channel.stop();
    expect(channel.sockets.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a real connection', () => {
  it('counts as alive while it answers and is forgotten once it closes', async () => {
    vi.useRealTimers();
    const app = Fastify();
    await app.register(websocket);
    registerLiveChannelRoutes(app, {
      liveChannel: channel,
      config: { deviceId: 'test-core' },
      operators: { exists: () => false },
      sessions: new SessionStore(),
    });
    // Over a socket: the injected client answers no ping.
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new WebSocket(`${address.replace('http', 'ws')}/ws`);
    try {
      await vi.waitFor(() => expect(channel.sockets.size).toBe(1));
      const [socket] = [...channel.sockets];
      socket!.isAlive = false;
      socket!.ping();
      await vi.waitFor(() => expect(socket!.isAlive).toBe(true));
      client.close();
      await vi.waitFor(() => expect(channel.sockets.size).toBe(0));
    } finally {
      client.close();
      await app.close();
    }
  });
});
