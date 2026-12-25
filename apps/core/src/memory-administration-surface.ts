import {
  memoryRetentionModes,
  type MemoryRetentionMode,
  type PicoRetentionPolicyListResponse,
  type PicoRetentionPolicyResponse,
} from '@pico/protocol';
import type { FastifyInstance } from 'fastify';
import { shredDomainWithAudit } from './domain-shred.js';
import type { EventStore } from './event-store.js';
import { sendNoStore, type AppendServerEvent } from './foundation-response.js';
import { isNonEmptyString } from './request-fields.js';

/**
 * Wie der Speicher dieses Homes gehalten wird und wann er endet: ob Inhalte
 * verschluesselt liegen (ADR 0104), nach welchen Regeln sie verfallen (ADR
 * 0074) und die Vernichtung einer Domaene (ADR 0071); Reviewpaket P8, Befund
 * B293.
 *
 * Alles hier ist Sache des Operators, und nichts hier gibt Inhalt heraus. Das
 * Lesen steht deshalb in `memory-content-surface.ts`: es haengt an der
 * Leserschaft einer Domaene und nicht an der Verwaltung des Hosts. Woertlich
 * aus `app.ts` umgezogen; dort bleiben die Zugangsklassen und die Haken, die
 * sie durchsetzen.
 */
export function registerMemoryAdministrationRoutes(app: FastifyInstance, {
  store,
  memoryEncrypted,
  appendServerEvent,
  reconcileShareEnvelopes,
}: {
  store: EventStore;
  /** What this process started with. A decision taken now is the next start's. */
  memoryEncrypted: boolean;
  appendServerEvent: AppendServerEvent;
  reconcileShareEnvelopes: () => void;
}): void {
  app.get('/api/memory/encryption', async (_request, reply) => {
    const decided = store.picoMemoryEncryptionDecision();
    return sendNoStore(reply, {
      enabled: memoryEncrypted,
      // Inherited and decided are different facts, and a surface that showed
      // them alike would be inventing consent.
      decided: decided !== undefined && !decided.inheritedFromHost,
      ...(decided === undefined ? {} : { decidedAt: decided.decidedAt }),
    });
  });

  app.post('/api/memory/encryption', async (request, reply) => {
    const enabled = (request.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean') {
      return sendNoStore(reply.code(400), { error: 'invalid_memory_encryption_decision' });
    }
    store.decidePicoMemoryEncryption({
      enabled,
      at: new Date().toISOString(),
      inheritedFromHost: false,
    });
    return sendNoStore(reply.code(200), {
      enabled,
      decided: true,
      // **Said back rather than left to be discovered.** The key store is
      // built before this process opened its database, so a decision taken now
      // is a decision the next start reads. A surface that implied otherwise
      // would have a person believing their content changed posture while it
      // sat exactly as it was.
      appliesAtNextStart: enabled !== memoryEncrypted,
    });
  });

  app.get('/api/memory/retention-policies', async (_request, reply) => {
    const response: PicoRetentionPolicyListResponse = {
      retentionPolicies: store.retentionPolicies().list(),
    };

    return sendNoStore(reply, response);
  });

  app.post('/api/memory/retention-policies', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const input = validateRetentionPolicyBody(body, { requireFullShape: true });

    if (!input.ok) {
      return sendNoStore(reply.code(400), { error: input.error });
    }

    let policy: PicoRetentionPolicyResponse;

    try {
      policy = store.retentionPolicies().create({
        retentionPolicyId: input.value.retentionPolicyId as string,
        displayName: input.value.displayName as string,
        mode: input.value.mode as MemoryRetentionMode,
        ...(input.value.maxAgeDays === undefined ? {} : { maxAgeDays: input.value.maxAgeDays }),
      });
    } catch (error) {
      return sendNoStore(reply.code(400), { error: (error as Error).message });
    }

    return reply.code(201).header('Cache-Control', 'no-store').send(policy);
  });

  app.get('/api/memory/retention-policies/:retentionPolicyId', async (request, reply) => {
    const { retentionPolicyId } = request.params as { retentionPolicyId: string };
    const policy = store.retentionPolicies().get(retentionPolicyId);

    if (policy === undefined) {
      return sendNoStore(reply.code(404), { error: 'Retention policy not found.' });
    }

    return sendNoStore(reply, policy);
  });

  app.put('/api/memory/retention-policies/:retentionPolicyId', async (request, reply) => {
    const { retentionPolicyId } = request.params as { retentionPolicyId: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const input = validateRetentionPolicyBody(body, { requireFullShape: false });

    if (!input.ok) {
      return sendNoStore(reply.code(400), { error: input.error });
    }

    if (input.value.retentionPolicyId !== undefined && input.value.retentionPolicyId !== retentionPolicyId) {
      return sendNoStore(reply.code(400), { error: 'retentionPolicyId cannot be changed.' });
    }

    if (store.retentionPolicies().get(retentionPolicyId) === undefined) {
      return sendNoStore(reply.code(404), { error: 'Retention policy not found.' });
    }

    try {
      // An edit takes effect at the next sweep for every item that references
      // this policy (ADR 0074): policies are inspectable and revocable, so
      // shortening one can expire existing items sooner.
      const policy = store.retentionPolicies().update(retentionPolicyId, {
        ...(input.value.displayName === undefined ? {} : { displayName: input.value.displayName as string }),
        ...(input.value.mode === undefined ? {} : { mode: input.value.mode as MemoryRetentionMode }),
        ...('maxAgeDays' in body ? { maxAgeDays: input.value.maxAgeDays } : {}),
      });

      return sendNoStore(reply, policy);
    } catch (error) {
      return sendNoStore(reply.code(400), { error: (error as Error).message });
    }
  });

  app.delete('/api/memory/retention-policies/:retentionPolicyId', async (request, reply) => {
    const { retentionPolicyId } = request.params as { retentionPolicyId: string };

    // Revoking a policy never deletes memory: items that still reference it
    // fall back to fail-safe keep (ADR 0074).
    if (store.retentionPolicies().delete(retentionPolicyId) === 'not_found') {
      return sendNoStore(reply.code(404), { error: 'Retention policy not found.' });
    }

    return reply.code(204).send();
  });

  app.post('/api/memory/domains/:privacyDomain/shred', async (request, reply) => {
    const { privacyDomain } = request.params as { privacyDomain: string };
    const body = (request.body ?? {}) as { confirm?: unknown; reason?: unknown };

    // The preHandler proved a confirmation exists; it must also name this
    // domain, so a mis-addressed request cannot shred a different one.
    if (body.confirm !== privacyDomain) {
      return sendNoStore(reply.code(400), {
        error: 'confirm must repeat the exact privacy domain being shredded.',
      });
    }

    if (body.reason !== undefined && !isNonEmptyString(body.reason, 1_000)) {
      return sendNoStore(reply.code(400), { error: 'reason must be a non-empty string when provided.' });
    }

    // Without encryption there are no keys to destroy, so a "shred" would
    // remove nothing while sounding final. Refuse rather than lie (ADR 0070).
    if (!memoryEncrypted) {
      return sendNoStore(reply.code(409), {
        error: 'Crypto-shred requires memory encryption. Content is plaintext at rest, so destroying keys would protect nothing.',
      });
    }

    const {
      removedKeyVersions, removedObservations, forgottenRecalls, forgottenParkingDecisions,
    } = shredDomainWithAudit(
      store.memory(),
      (audit) => {
        appendServerEvent('memory.domain_shredded', audit);
      },
      {
        privacyDomain,
        ...(body.reason === undefined ? {} : { reason: body.reason as string }),
      },
      // ADR 0129 SR2. The observation buffer is a store the core owns, so the
      // shred reaches it too. Deleted rather than made unreadable: these rows
      // carry no key envelope, and data designed not to outlive its window has
      // nothing worth leaving behind undecryptable.
      (domain) => store.deletePicoObservationsInDomain(domain),
      // ADR 0049 with ADR 0071. And the recall history, which holds the same
      // words in the clear. Cleared rather than deleted: the row is the handle
      // a person has on a memory item they kept (ADR 0126).
      (domain) => store.picoModelJobQueue()
        .forgetDomainRecalls({ privacyDomain: domain, at: new Date().toISOString() }),
      // ADR 0129 SR4. Und was eine Person ueber einen Parkort gesagt hat: der
      // Uebergang darin ist selbst eine Aussage darueber, wann sie gefahren
      // ist, und nichts daran wird von einem zerstoerten Schluessel unlesbar.
      (domain) => store.forgetPicoParkingDecisions(domain),
    );

    request.log.warn(
      {
        privacyDomain, removedKeyVersions, removedObservations, forgottenRecalls,
        forgottenParkingDecisions,
      },
      'Privacy domain crypto-shredded.',
    );
    reconcileShareEnvelopes();

    return sendNoStore(reply, { privacyDomain, removedKeyVersions });
  });
}

interface RetentionPolicyBody {
  retentionPolicyId?: string;
  displayName?: string;
  mode?: string;
  maxAgeDays?: number;
}

/**
 * Validates the request shape only. The mode/maxAgeDays combination rules live
 * in RetentionPolicyStore, so create and update cannot drift apart.
 */
function validateRetentionPolicyBody(
  body: Record<string, unknown>,
  options: { requireFullShape: boolean },
): { ok: true; value: RetentionPolicyBody } | { ok: false; error: string } {
  for (const key of Object.keys(body)) {
    if (!['retentionPolicyId', 'displayName', 'mode', 'maxAgeDays'].includes(key)) {
      return { ok: false, error: `retention policy has unexpected field: ${key}.` };
    }
  }

  if (options.requireFullShape && !isNonEmptyString(body.retentionPolicyId, 256)) {
    return { ok: false, error: 'retentionPolicyId is required.' };
  }

  if (body.retentionPolicyId !== undefined && !isNonEmptyString(body.retentionPolicyId, 256)) {
    return { ok: false, error: 'retentionPolicyId must be a non-empty string when provided.' };
  }

  if (options.requireFullShape && !isNonEmptyString(body.displayName, 256)) {
    return { ok: false, error: 'displayName is required.' };
  }

  if (body.displayName !== undefined && !isNonEmptyString(body.displayName, 256)) {
    return { ok: false, error: 'displayName must be a non-empty string when provided.' };
  }

  if (options.requireFullShape && !isRetentionMode(body.mode)) {
    return { ok: false, error: `mode must be one of: ${memoryRetentionModes.join(', ')}.` };
  }

  if (body.mode !== undefined && !isRetentionMode(body.mode)) {
    return { ok: false, error: `mode must be one of: ${memoryRetentionModes.join(', ')}.` };
  }

  if (body.maxAgeDays !== undefined && (typeof body.maxAgeDays !== 'number' || !Number.isInteger(body.maxAgeDays) || body.maxAgeDays < 1)) {
    return { ok: false, error: 'maxAgeDays must be a positive whole number of days when provided.' };
  }

  return {
    ok: true,
    value: {
      ...(body.retentionPolicyId === undefined ? {} : { retentionPolicyId: body.retentionPolicyId as string }),
      ...(body.displayName === undefined ? {} : { displayName: body.displayName as string }),
      ...(body.mode === undefined ? {} : { mode: body.mode as string }),
      ...(body.maxAgeDays === undefined ? {} : { maxAgeDays: body.maxAgeDays as number }),
    },
  };
}

function isRetentionMode(value: unknown): value is MemoryRetentionMode {
  return typeof value === 'string' && (memoryRetentionModes as readonly string[]).includes(value);
}
