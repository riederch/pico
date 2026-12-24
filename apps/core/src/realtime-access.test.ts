import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authorizeRealtimeConnection,
  createRealtimeTicket,
  isWebSocketOriginAllowed,
  purgeAllSessionRealtimeTickets,
  purgeSessionRealtimeTickets,
  redactTicketQueryValue,
  type RealtimeTicketRecord,
} from './realtime-access.js';
import { SessionStore } from './session-store.js';

describe('realtime access', () => {
  let tickets: Map<string, RealtimeTicketRecord>;
  const open = (ticket: string) => authorizeRealtimeConnection(
    `/ws?ticket=${encodeURIComponent(ticket)}`, undefined, 'static-token', tickets, new SessionStore(),
  );

  beforeEach(() => {
    // `performance` by name: the default leaves the monotonic clock running, and
    // the wound-back clock below would then test nothing.
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    tickets = new Map();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('spends a ticket once and hands on the session it was minted under', () => {
    const { value } = createRealtimeTicket(tickets, 'session-a');
    expect(open(value)).toEqual({ authorized: true, sessionDigest: 'session-a' });
    expect(open(value)).toEqual({ authorized: false });
  });

  it('never keeps the ticket itself, only its digest', () => {
    const { value } = createRealtimeTicket(tickets);
    expect(JSON.stringify([...tickets])).not.toContain(value);
  });

  it('drops the oldest ticket at the cap and keeps the newest', () => {
    const minted = Array.from({ length: 129 }, () => createRealtimeTicket(tickets).value);
    expect(tickets.size).toBe(128);
    expect(open(minted[0]!)).toEqual({ authorized: false });
    expect(open(minted[1]!)).toEqual({ authorized: true });
    expect(open(minted[128]!)).toEqual({ authorized: true });
  });

  it('expires on elapsed time even when the wall clock is wound back (ADR 0120 N1)', () => {
    const start = Date.now();
    const { value } = createRealtimeTicket(tickets);
    vi.advanceTimersByTime(30_001);
    vi.setSystemTime(start - 60_000);
    expect(open(value)).toEqual({ authorized: false });
  });

  it('is still good just before it expires', () => {
    const { value } = createRealtimeTicket(tickets);
    vi.advanceTimersByTime(29_000);
    expect(open(value)).toEqual({ authorized: true });
  });

  it('ends the tickets of one session, or of every session, and no others (ADR 0076)', () => {
    const a = createRealtimeTicket(tickets, 'session-a').value;
    const b = createRealtimeTicket(tickets, 'session-b').value;
    const unbound = createRealtimeTicket(tickets).value;
    purgeSessionRealtimeTickets(tickets, 'session-a');
    expect(open(a)).toEqual({ authorized: false });
    expect(tickets.size).toBe(2);
    purgeAllSessionRealtimeTickets(tickets);
    expect(open(b)).toEqual({ authorized: false });
    expect(open(unbound)).toEqual({ authorized: true });
  });

  it('takes the static token from the header only, never as a ticket', () => {
    const ask = (url: string, header?: string) => authorizeRealtimeConnection(
      url, header, 'static-token', tickets, new SessionStore(),
    );
    expect(ask('/ws', 'Bearer static-token')).toEqual({ authorized: true });
    expect(ask('/ws', 'Bearer static-tokem')).toEqual({ authorized: false });
    expect(ask('/ws', 'static-token')).toEqual({ authorized: false });
    expect(ask('/ws?ticket=static-token')).toEqual({ authorized: false });
  });

  it('lets a page in from its own host or a listed origin, and a caller that is no browser', () => {
    const allowed = ['https://dev.example.test'];
    expect(isWebSocketOriginAllowed(undefined, 'pico.local:3100', allowed)).toBe(true);
    expect(isWebSocketOriginAllowed('http://pico.local:3100', 'pico.local:3100', allowed)).toBe(true);
    expect(isWebSocketOriginAllowed('https://dev.example.test', 'pico.local:3100', allowed)).toBe(true);
    for (const origin of ['http://pico.local', 'https://evil.example.test', 'null', 'file:///x', 'https://dev.example.test/path']) {
      expect(isWebSocketOriginAllowed(origin, 'pico.local:3100', allowed), origin).toBe(false);
    }
    expect(isWebSocketOriginAllowed('http://pico.local:3100', undefined, allowed)).toBe(false);
  });

  it('keeps a ticket out of the log, in an address it can parse and in one it cannot', () => {
    for (const url of ['/ws?ticket=secret&limit=5', 'http://[/ws?ticket=secret&limit=5']) {
      const logged = redactTicketQueryValue(url);
      expect(logged).not.toContain('secret');
      expect(logged).toContain('limit=5');
    }
    expect(redactTicketQueryValue('/api/x?limit=5')).toBe('/api/x?limit=5');
  });
});
