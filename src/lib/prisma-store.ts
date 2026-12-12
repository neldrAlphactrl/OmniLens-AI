import { Prisma, PrismaClient } from "@prisma/client";
import { DELETION_VERIFICATION_STEPS } from "@/lib/constants";
import {
  assertUserId,
  backupPurgeAtFor,
  createDeletionId,
  deletionStatus,
  expiresAtFor,
  isRetentionWindow,
  normalizeCreateInput,
  stepResults,
  type AuditRecord,
  type CreateMemoryInput,
  type DeletionChecks,
  type DeletionReceiptRecord,
  type DeletionResult,
  type MemoryRecord,
  type PurgeResult,
  type VerificationResult,
} from "@/lib/memory-model";
import type { MemoryStore } from "@/lib/memory-store";

const globalForPrisma = globalThis as unknown as { omnilensPrisma?: PrismaClient };

function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.omnilensPrisma) {
    globalForPrisma.omnilensPrisma = new PrismaClient();
  }
  return globalForPrisma.omnilensPrisma;
}

function asIdList(value: Prisma.JsonValue): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function prismaCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return null;
}

function toMemoryRecord(row: {
  id: string;
  userId: string;
  text: string;
  category: string;
  retention: string;
  consent: string;
  expiresAt: Date | null;
  createdAt: Date;
}): MemoryRecord {
  if (!isRetentionWindow(row.retention)) {
    throw new Error(`Invalid retention stored: ${row.retention}`);
  }
  return {
    id: row.id,
    userId: row.userId,
    text: row.text,
    category: row.category,
    retention: row.retention,
    consent: row.consent,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

async function deletionIdTaken(client: PrismaClient, id: string): Promise<boolean> {
  const [receipt, audit] = await Promise.all([
    client.deletionReceipt.findUnique({ where: { deletionId: id }, select: { deletionId: true } }),
    client.auditLog.findUnique({ where: { deletionId: id }, select: { id: true } }),
  ]);
  return receipt !== null || audit !== null;
}

async function writeCache(client: PrismaClient, userId: string, needle: string, memoryIds: string[]): Promise<void> {
  const cacheKey = needle.trim().toLowerCase();
  const payload = memoryIds as Prisma.InputJsonValue;
  await client.retrievalCacheEntry.upsert({
    where: { userId_cacheKey: { userId, cacheKey } },
    create: { userId, cacheKey, memoryIds: payload },
    update: { memoryIds: payload },
  });
}

export class PrismaMemoryStore implements MemoryStore {
  readonly kind = "prisma" as const;

  async createMemory(input: CreateMemoryInput): Promise<MemoryRecord> {
    const parsed = normalizeCreateInput(input);
    const now = input.now ?? new Date();
    const expiresAt = expiresAtFor(parsed.retention, now);
    const client = getPrismaClient();
    const created = await client.$transaction(async (tx) => {
      const memory = await tx.memory.create({
        data: {
          userId: parsed.userId,
          text: parsed.text,
          category: parsed.category,
          retention: parsed.retention,
          consent: parsed.consent,
          expiresAt,
          createdAt: now,
        },
      });
      await tx.searchDocument.create({
        data: {
          memoryId: memory.id,
          userId: parsed.userId,
          text: parsed.text,
          category: parsed.category,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: parsed.userId,
          action: "create",
          memoryId: memory.id,
          createdAt: now,
        },
      });
      await tx.retrievalCacheEntry.deleteMany({ where: { userId: parsed.userId } });
      return memory;
    });
    return toMemoryRecord(created);
  }

  async listMemories(userId: string, query = "", now = new Date()): Promise<MemoryRecord[]> {
    const user = assertUserId(userId);
    const needle = query.trim();
    const client = getPrismaClient();
    const docs = await client.searchDocument.findMany({
      where: {
        userId: user,
        ...(needle
          ? {
              OR: [
                { text: { contains: needle, mode: "insensitive" } },
                { category: { contains: needle, mode: "insensitive" } },
              ],
            }
          : {}),
      },
    });
    if (docs.length === 0) {
      await writeCache(client, user, needle, []);
      return [];
    }
    const rows = await client.memory.findMany({
      where: {
        userId: user,
        id: { in: docs.map((doc) => doc.memoryId) },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
    rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    await writeCache(
      client,
      user,
      needle,
      rows.map((row) => row.id),
    );
    return rows.map(toMemoryRecord);
  }

  async deleteMemory(userId: string, memoryId: string, now = new Date()): Promise<DeletionResult | null> {
    const user = assertUserId(userId);
    const client = getPrismaClient();
    const existing = await client.memory.findFirst({ where: { id: memoryId, userId: user } });
    if (!existing) return null;

    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const deletionId = createDeletionId(() => false);
      if (await deletionIdTaken(client, deletionId)) continue;
      try {
        return await this.deleteOnce(user, memoryId, deletionId, now);
      } catch (error) {
        lastError = error;
        const code = prismaCode(error);
        if (code === "P2002") continue;
        if (code === "P2025") return null;
        throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Could not allocate a unique deletion id");
  }

  async verifyDeletion(userId: string, deletionId: string): Promise<VerificationResult> {
    const user = assertUserId(userId);
    const client = getPrismaClient();
    const receipt = await client.deletionReceipt.findUnique({ where: { deletionId } });
    if (!receipt || receipt.userId !== user) return { deletionId, status: "Pending" };
    const checks = await liveChecks(client, user, deletionId, receipt.memoryId, receipt.backupPurgeAt);
    const status = deletionStatus(checks);
    if (receipt.status !== status) {
      await client.deletionReceipt.update({
        where: { deletionId },
        data: { status, steps: stepResults(checks) as unknown as Prisma.InputJsonValue },
      });
    }
    return { deletionId, status };
  }

  async listAudit(userId: string): Promise<AuditRecord[]> {
    const user = assertUserId(userId);
    const rows = await getPrismaClient().auditLog.findMany({
      where: { userId: user },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      action: row.action,
      memoryId: row.memoryId,
      deletionId: row.deletionId,
      createdAt: row.createdAt,
    }));
  }

  async purgeExpired(now = new Date(), userId?: string): Promise<PurgeResult> {
    const scoped = userId === undefined ? undefined : assertUserId(userId);
    const due = await getPrismaClient().memory.findMany({
      where: {
        expiresAt: { lte: now },
        ...(scoped ? { userId: scoped } : {}),
      },
    });
    const purged: PurgeResult["purged"] = [];
    for (const memory of due) {
      const deleted = await this.deleteMemory(memory.userId, memory.id, now);
      if (!deleted) continue;
      const verification = await this.verifyDeletion(memory.userId, deleted.deletionId);
      purged.push({
        memoryId: memory.id,
        deletionId: deleted.deletionId,
        status: verification.status,
      });
    }
    return { count: purged.length, purged };
  }

  private async deleteOnce(userId: string, memoryId: string, deletionId: string, now: Date): Promise<DeletionResult | null> {
    const client = getPrismaClient();
    const backupPurgeAt = backupPurgeAtFor(now);
    const outcome = await client.$transaction(async (tx) => {
      const current = await tx.memory.findFirst({ where: { id: memoryId, userId } });
      if (!current) return null;
      try {
        await tx.memory.delete({ where: { id: memoryId } });
      } catch (error) {
        if (prismaCode(error) === "P2025") return null;
        throw error;
      }
      const memoryGone = (await tx.memory.count({ where: { id: memoryId } })) === 0;

      await tx.searchDocument.deleteMany({ where: { memoryId } });
      const searchCleared = (await tx.searchDocument.count({ where: { memoryId } })) === 0;

      const caches = await tx.retrievalCacheEntry.findMany();
      const staleIds = caches
        .filter((entry) => asIdList(entry.memoryIds).includes(memoryId))
        .map((entry) => entry.id);
      if (staleIds.length > 0) {
        await tx.retrievalCacheEntry.deleteMany({ where: { id: { in: staleIds } } });
      }
      const cachesAfter = await tx.retrievalCacheEntry.findMany();
      const cacheCleared = !cachesAfter.some((entry) => asIdList(entry.memoryIds).includes(memoryId));

      await tx.auditLog.create({
        data: {
          userId,
          action: "delete",
          memoryId,
          deletionId,
          createdAt: now,
        },
      });
      const auditPresent =
        (await tx.auditLog.count({
          where: { userId, deletionId, memoryId, action: "delete" },
        })) > 0;

      const checks: DeletionChecks = {
        memoryGone,
        searchCleared,
        cacheCleared,
        auditPresent,
        backupScheduled: false,
      };
      const created = await tx.deletionReceipt.create({
        data: {
          deletionId,
          userId,
          memoryId,
          status: "Pending",
          steps: stepResults(checks) as unknown as Prisma.InputJsonValue,
          backupPurgeAt,
          createdAt: now,
        },
      });
      checks.backupScheduled = created.backupPurgeAt.getTime() === backupPurgeAt.getTime() && created.userId === userId;
      const status = deletionStatus(checks);
      const steps = stepResults(checks);
      const receiptRow = await tx.deletionReceipt.update({
        where: { deletionId },
        data: { status, steps: steps as unknown as Prisma.InputJsonValue },
      });
      const receipt: DeletionReceiptRecord = {
        deletionId: receiptRow.deletionId,
        userId: receiptRow.userId,
        memoryId: receiptRow.memoryId,
        status,
        steps,
        backupPurgeAt: receiptRow.backupPurgeAt,
        createdAt: receiptRow.createdAt,
      };
      return { status, receipt };
    });

    if (!outcome) return null;
    return {
      deletionId,
      memoryId,
      steps: [...DELETION_VERIFICATION_STEPS],
      status: outcome.status,
      receipt: outcome.receipt,
    };
  }
}

async function liveChecks(
  client: PrismaClient,
  userId: string,
  deletionId: string,
  memoryId: string,
  backupPurgeAt: Date,
): Promise<DeletionChecks> {
  const [memoryCount, searchCount, caches, auditCount] = await Promise.all([
    client.memory.count({ where: { id: memoryId } }),
    client.searchDocument.count({ where: { memoryId } }),
    client.retrievalCacheEntry.findMany({ select: { memoryIds: true } }),
    client.auditLog.count({
      where: { userId, deletionId, memoryId, action: "delete" },
    }),
  ]);
  return {
    memoryGone: memoryCount === 0,
    searchCleared: searchCount === 0,
    cacheCleared: !caches.some((entry) => asIdList(entry.memoryIds).includes(memoryId)),
    auditPresent: auditCount > 0,
    backupScheduled: backupPurgeAt instanceof Date && !Number.isNaN(backupPurgeAt.getTime()),
  };
}
