import type { PrismaClient, Message } from '@prisma/client';
import { MessageType } from '@prisma/client';
import { createAppError } from '@quant/server-core';
import { getPrivacyService, type PrivacyService } from './privacy.service';

export type ExpiryMode = 'after_view' | '24h' | '7d' | '30d';

interface ScheduledExpiry {
  messageId: string;
  expiresAt: Date;
  mode: ExpiryMode;
}

const EXPIRY_DURATIONS: Record<Exclude<ExpiryMode, 'after_view'>, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

// ============================================================================
// Snap media expiry port (Phase 1B)
//
// Implemented by MediaService (media.service.ts). The disappearing sweep
// calls expireSnapMedia() for each expired message carrying media so later
// fetches answer 410 Gone (MEDIA_EXPIRED). Failures are swallowed by the
// caller — a media error must never fail the row expiry.
// ============================================================================
export interface SnapMediaExpirer {
  expireSnapMedia(mediaId: string): Promise<void>;
}

// ============================================================================
// Phase 1B: durable sweep results.
//
// processExpiredMessagesWithDetails() returns one record per message it
// deleted so the DisappearingMessageWorker can fan out the
// `chat.message.deleted.v1` event (and expire snap media) per record.
// ExpiredMessageRecord.mediaId is the media row id for snap messages so
// the worker can hand it to the injected SnapMediaExpirer; non-media
// messages carry mediaId: null.
// ============================================================================
export interface ExpiredMessageRecord {
  messageId: string;
  conversationId: string;
  senderId: string;
  mediaId: string | null;
}

export class DisappearingService {
  private scheduledJobs: Map<string, NodeJS.Timeout> = new Map();
  private readonly privacy: PrivacyService;

  constructor(
    private readonly prisma: PrismaClient,
    privacy?: PrivacyService,
  ) {
    this.privacy = privacy ?? getPrivacyService(prisma);
  }

  async scheduleExpiry(messageId: string, mode: ExpiryMode): Promise<ScheduledExpiry> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message) {
      throw createAppError('Message not found', 404, 'MESSAGE_NOT_FOUND');
    }

    if (message.senderId === 'system') {
      throw createAppError('System messages cannot disappear', 400, 'SYSTEM_MESSAGE_NO_EXPIRY');
    }

    if (mode === 'after_view') {
      const existing = await this.prisma.message.findUnique({
        where: { id: messageId },
        include: { views: true },
      });
      if (existing?.views?.length) {
        throw createAppError('Message already viewed; cannot set after-view expiry', 400, 'ALREADY_VIEWED');
      }
    }

    const durationMs = mode === 'after_view' ? null : EXPIRY_DURATIONS[mode];

    const expiresAt = new Date(Date.now() + (durationMs ?? 0));

    await this.prisma.message.update({
      where: { id: messageId },
      data: { expiresAt },
    });

    if (mode === 'after_view') {
      const existingTimer = this.scheduledJobs.get(messageId);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
    } else {
      const timer = setTimeout(() => {
        void this.expireMessage(messageId);
      }, durationMs);
      const existingTimer = this.scheduledJobs.get(messageId);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      this.scheduledJobs.set(messageId, timer);
      timer.unref?.();
    }

    return { messageId, expiresAt, mode };
  }

  async cancelExpiry(messageId: string): Promise<void> {
    const timer = this.scheduledJobs.get(messageId);
    if (timer) {
      clearTimeout(timer);
      this.scheduledJobs.delete(messageId);
    }

    await this.prisma.message.update({
      where: { id: messageId },
      data: { expiresAt: null },
    });
  }

  /**
   * Process expired messages. Returns the number of expired messages.
   * This is the legacy in-memory sweep — kept for callers that only need
   * a count. The durable worker (disappearing-message-worker.ts) drives
   * processExpiredMessagesWithDetails() instead.
   */
  async processExpiredMessages(): Promise<number> {
    const { count } = await this.processExpiredMessagesWithDetails();
    return count;
  }

  /**
   * Phase 1B: durable sweep. Reads due rows from the database — so expiry
   * survives process restarts (the old in-memory timers did not) — marks
   * them deleted and returns one record per message for the worker to fan
   * out `chat.message.deleted.v1` per record. Each expired message's snap
   * media is handed to the injected SnapMediaExpirer so later fetches
   * answer 410 Gone.
   */
  async processExpiredMessagesWithDetails(
    snapMediaExpirer?: SnapMediaExpirer,
  ): Promise<ExpiredMessageRecord[]> {
    const now = new Date();
    const expired = await this.prisma.message.findMany({
      where: {
        expiresAt: { lte: now },
        deletedAt: null,
      },
    });

    const processed: ExpiredMessageRecord[] = [];
    for (const message of expired) {
      const result = await this.expireMessage(message.id);
      if (result) {
        processed.push({
          messageId: message.id,
          conversationId: message.conversationId,
          senderId: message.senderId,
          mediaId: message.metadata && typeof message.metadata === 'object' ? (message.metadata as Record<string, unknown>)['mediaId'] as string | null : null,
        });
        if (snapMediaExpirer && processed[processed.length - 1]?.mediaId) {
          await snapMediaExpirer
            .expireSnapMedia(processed[processed.length - 1]!.mediaId!)
            .catch(() => undefined);
        }
      }
    }

    return processed;
  }

  private async expireMessage(messageId: string): Promise<Message | null> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message) {
      return null;
    }

    const existingTimer = this.scheduledJobs.get(messageId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.scheduledJobs.delete(messageId);
    }

    const deleted = await this.prisma.message.update({
      where: { id: messageId },
      data: {
        deletedAt: new Date(),
        content: null,
        metadata: {},
      },
    });

    return deleted;
  }

  async setConversationTimer(conversationId: string, seconds: number): Promise<void> {
    const existing = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });

    if (!existing) {
      throw createAppError('Conversation not found', 404, 'CONVERSATION_NOT_FOUND');
    }

    const durationMs = seconds * 1000;
    const expiry = new Date(Date.now() + durationMs);

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { disappearingMessageDuration: seconds },
    });

    const messages = await this.prisma.message.findMany({
      where: {
      conversationId,
      expiresAt: null,
      deletedAt: null,
    },
    });

    for (const message of messages) {
      const timer = setTimeout(() => {
        void this.expireMessage(message.id);
      }, durationMs);
      const existingTimer = this.scheduledJobs.get(message.id);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      this.scheduledJobs.set(message.id, timer);
      timer.unref?.();
      await this.prisma.message.update({
        where: { id: message.id },
        data: { expiresAt: expiry },
      });
    }
  }

  async markViewedAndScheduleDeletion(messageId: string, userId: string): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message) {
      throw createAppError('Message not found', 404, 'MESSAGE_NOT_FOUND');
    }

    const existing = await this.prisma.message.findUnique({
      where: { id: messageId },
      include: { views: true },
    });
    if (!existing?.views?.length) {
      throw createAppError('Message not viewed', 400, 'MESSAGE_NOT_VIEWED');
    }

    await this.prisma.message.update({
      where: { id: messageId },
      data: { expiresAt: new Date(Date.now() + 1000) },
    });

    const timer = setTimeout(() => {
      void this.expireMessage(messageId);
    }, 1000);
    const existingTimer = this.scheduledJobs.get(messageId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    this.scheduledJobs.set(messageId, timer);
    timer.unref?.();
  }

  /**
   * Phase 1B: a recipient (not the sender) may ask to keep a disappearing
   * message before it expires — the disappearing-message feature is
   * "Screenshot detection + privacy (no keep) " no longer.
   * Cancelling expiry requires a view record for the recipient.
   */
  async requestKeep(messageId: string, userId: string): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message) {
      throw createAppError('Message not found', 404, 'MESSAGE_NOT_FOUND');
    }

    if (message.senderId === userId) {
      throw createAppError('The sender cannot request to keep their own message', 400, 'CANNOT_KEEP_OWN_MESSAGE');
    }

    if (!message.expiresAt) {
      throw createAppError('Message has no expiry set', 400, 'MESSAGE_NOT_EXPIRING');
    }

    const view = await this.prisma.messageView.findUnique({
      where: { messageId_userId: { messageId, userId } },
    });
    if (!view) {
      throw createAppError('Only viewers can request to keep a message', 400, 'NOT_A_VIEWER');
    }

    await this.cancelExpiry(messageId);
  }

  async recordScreenshot(messageId: string, userId: string): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message) {
      throw createAppError('Message not found', 404, 'MESSAGE_NOT_FOUND');
    }

    const existing = await this.prisma.message.findUnique({
      where: { id: messageId },
      include: { views: true },
    });
    if (!existing?.views?.length) {
      throw createAppError('Message not viewed', 400, 'MESSAGE_NOT_VIEWED');
    }

    const privacy = await this.privacy.checkPrivacy(message.senderId, userId, 'screenshot');
    if (!privacy.allowed) {
      throw createAppError(
        privacy.reason ?? 'Screenshot not allowed',
        403,
        'SCREENSHOT_NOT_ALLOWED',
      );
    }

    const messageView = await this.prisma.messageView.findUnique({
      where: { messageId_userId: { messageId, userId } },
    });
    if (!messageView) {
      throw createAppError('User has not viewed this message', 400, 'USER_NOT_VIEWED_MESSAGE');
    }

    const updatedMessage = await this.prisma.message.update({
      where: { id: messageId },
      data: { expiresAt: new Date(Date.now() + 1000) },
    });

    return updatedMessage as unknown as void;
  }

  destroy(): void {
    for (const timer of this.scheduledJobs.values()) {
      clearTimeout(timer);
    }
    this.scheduledJobs.clear();
  }
}
