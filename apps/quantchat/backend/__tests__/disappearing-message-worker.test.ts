import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { DisappearingMessageWorker } from '../services/disappearing-message-worker';
import { DisappearingService, type ExpiredMessageRecord } from '../services/disappearing.service';

// Phase 1B — DisappearingMessageWorker sweep tests.
//
// The worker is driven deterministically via tick() (no timers) over a
// fake prisma. The real DisappearingService runs over the fake so the
// record mapping (messageId / conversationId / senderId / mediaId) is
// exercised too — not just the worker shell.

function fakeMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm-1',
    conversationId: 'c-1',
    senderId: 'u-sender',
    content: 'gone soon',
    type: 'TEXT',
    metadata: {},
    expiresAt: new Date(Date.now() - 1000),
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeFakePrisma(messages: Record<string, unknown>[]) {
  let rows = messages;
  return {
    message: {
      findMany: vi.fn(async () => rows),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        rows.find((m) => m['id'] === where.id) ?? null,
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        rows = rows.map((m) => (m['id'] === where.id ? { ...m, ...data } : m));
        return rows.find((m) => m['id'] === where.id) ?? null;
      }),
    },
  } as unknown as PrismaClient;
}

describe('DisappearingMessageWorker', () => {
  let worker: DisappearingMessageWorker;

  const build = (messages: Record<string, unknown>[], options: Record<string, unknown> = {}) => {
    const prisma = makeFakePrisma(messages);
    const service = new DisappearingService(prisma);
    worker = new DisappearingMessageWorker(prisma, { service, ...options });
    return { prisma, service };
  };

  afterEach(() => {
    worker?.stop();
  });

  it('processes one expired message and returns its record', async () => {
    const onExpired = vi.fn();
    build([fakeMessage()], { onExpired });
    expect(await worker.tick()).toBe(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
    const record = onExpired.mock.calls[0]?.[0] as ExpiredMessageRecord;
    expect(record.messageId).toBe('m-1');
    expect(record.conversationId).toBe('c-1');
    expect(record.senderId).toBe('u-sender');
    expect(record.mediaId).toBeNull();
  });

  it('returns 0 and calls nothing when nothing expired', async () => {
    const onExpired = vi.fn();
    build([], { onExpired });
    expect(await worker.tick()).toBe(0);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('carries the snap mediaId for snap messages', async () => {
    const onExpired = vi.fn();
    build([fakeMessage({ metadata: { mediaId: 'media-7' } })], { onExpired });
    const record = (onExpired.mock.calls[0]?.[0] ?? {}) as ExpiredMessageRecord;
    expect(record.mediaId).toBe('media-7');
  });

  it('expires snap media through the injected SnapMediaExpirer', async () => {
    const expireSnapMedia = vi.fn().mockResolvedValue(undefined);
    const snapMediaExpirer = { expireSnapMedia };
    build([fakeMessage({ metadata: { mediaId: 'media-7' } })], { snapMediaExpirer });
    expect(await worker.tick()).toBe(1);
    expect(expireSnapMedia).toHaveBeenCalledTimes(1);
    expect(expireSnapMedia).toHaveBeenCalledWith('media-7');
  });

  it('does not call the expirer for non-media messages', async () => {
    const expireSnapMedia = vi.fn().mockResolvedValue(undefined);
    const snapMediaExpirer = { expireSnapMedia };
    build([fakeMessage()], { snapMediaExpirer });
    expect(await worker.tick()).toBe(1);
    expect(expireSnapMedia).not.toHaveBeenCalled();
  });

  it('a media failure never fails the row expiry', async () => {
    const expireSnapMedia = vi.fn().mockRejectedValue(new Error('media gone'));
    const snapMediaExpirer = { expireSnapMedia };
    build([fakeMessage({ metadata: { mediaId: 'media-7' } })], { snapMediaExpirer });
    expect(await worker.tick()).toBe(1);
  });

  it('processes several expired messages in one tick', async () => {
    const onExpired = vi.fn();
    build(
      [
        fakeMessage(),
        fakeMessage({ id: 'm-2', conversationId: 'c-2' }),
        fakeMessage({ id: 'm-3', conversationId: 'c-3' }),
      ],
      { onExpired },
    );
    expect(await worker.tick()).toBe(3);
    expect(onExpired).toHaveBeenCalledTimes(3);
  });

  it('an onExpired failure is routed to onError, not thrown', async () => {
    const onError = vi.fn();
    const onExpired = vi.fn().mockRejectedValue(new Error('publish down'));
    build([fakeMessage()], { onExpired, onError });
    expect(await worker.tick()).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('start() is idempotent — a second start() creates no second timer', async () => {
    const onExpired = vi.fn();
    const { prisma } = build([fakeMessage()], { onExpired, intervalMs: 15 });
    const realSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      worker.start();
      worker.start();
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      // The fake exposes rows only once — a second sweep finds nothing.
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(onExpired).toHaveBeenCalledTimes(1);
    } finally {
      setIntervalSpy.mockRestore();
      expect(globalThis.setInterval).toBe(realSetInterval);
    }
    expect(prisma.message.findMany).toHaveBeenCalled();
  });

  it('start() then stop() cancels the timer', async () => {
    const onExpired = vi.fn();
    build([fakeMessage()], { onExpired, intervalMs: 10 });
    worker.start();
    worker.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onExpired).not.toHaveBeenCalled();
  });

  it('stop() before start() is a no-op', () => {
    build([], {});
    expect(() => worker.stop()).not.toThrow();
  });

  it('concurrent ticks never overlap', async () => {
    const onExpired = vi.fn();
    const slowService = {
      processExpiredMessagesWithDetails: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [fakeMessage()];
      }),
    };
    build([], { service: slowService });
    const first = worker.tick();
    const second = worker.tick();
    expect(await second).toBe(0);
    expect(await first).toBe(1);
    expect(onExpired).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
