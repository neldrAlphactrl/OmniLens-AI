import { DELETION_VERIFICATION_STEPS } from "@/lib/constants";
import {
  assertUserId,
  backupPurgeAtFor,
  createDeletionId,
  createRecordId,
  deletionStatus,
  expiresAtFor,
  isLiveMemory,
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

export type MemoryStoreTestHooks = {
  hasMemory(id: string): boolean;
  restoreMemory(memory: MemoryRecord): void;
  restoreSearch(memory: MemoryRecord): void;
  seedCache(memoryId: string): void;
};

type StoredMemory = MemoryRecord & { seq: number };
type StoredAudit = AuditRecord & { seq: number };

type SearchDoc = {
  memoryId: string;
  userId: string;
  text: string;
  category: string;
};

type CacheEntry = {
  userId: string;
  cacheKey: string;
  memoryIds: string[];
};

export interface MemoryStore {
  readonly kind: "memory" | "prisma";
  createMemory(input: CreateMemoryInput): Promise<MemoryRecord>;
  listMemories(userId: string, query?: string, now?: Date): Promise<MemoryRecord[]>;
  deleteMemory(userId: string, memoryId: string, now?: Date): Promise<DeletionResult | null>;
  verifyDeletion(userId: string, deletionId: string): Promise<VerificationResult>;
  listAudit(userId: string): Promise<AuditRecord[]>;
  purgeExpired(now?: Date, userId?: string): Promise<PurgeResult>;
}

class InMemoryStore implements MemoryStore, MemoryStoreTestHooks {
  readonly kind = "memory" as const;

  private seq = 0;
  private readonly memories = new Map<string, StoredMemory>();
  private readonly search = new Map<string, SearchDoc>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly audit: StoredAudit[] = [];
  private readonly receipts = new Map<string, DeletionReceiptRecord>();

  async createMemory(input: CreateMemoryInput): Promise<MemoryRecord> {
    const parsed = normalizeCreateInput(input);
    const now = input.now ?? new Date();
    const memory: StoredMemory = {
      id: createRecordId(),
      userId: parsed.userId,
      text: parsed.text,
      category: parsed.category,
      retention: parsed.retention,
      consent: parsed.consent,
      expiresAt: expiresAtFor(parsed.retention, now),
      createdAt: now,
      seq: ++this.seq,
    };
    this.memories.set(memory.id, memory);
    this.search.set(memory.id, {
      memoryId: memory.id,
      userId: memory.userId,
      text: memory.text,
      category: memory.category,
    });
    this.audit.push({
      id: createRecordId(),
      userId: memory.userId,
      action: "create",
      memoryId: memory.id,
      deletionId: null,
      createdAt: now,
      seq: ++this.seq,
    });
    this.dropUserCache(memory.userId);
    return toPublic(memory);
  }

  async listMemories(userId: string, query = "", now = new Date()): Promise<MemoryRecord[]> {
    const user = assertUserId(userId);
    const needle = query.trim().toLowerCase();
    const matches: StoredMemory[] = [];
    for (const doc of this.search.values()) {
      if (doc.userId !== user) continue;
      if (needle && !doc.text.toLowerCase().includes(needle) && !doc.category.toLowerCase().includes(needle)) {
        continue;
      }
      const memory = this.memories.get(doc.memoryId);
      if (!memory || memory.userId !== user || !isLiveMemory(memory.expiresAt, now)) continue;
      matches.push(memory);
    }
    matches.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.seq - a.seq);
    const ids = matches.map((memory) => memory.id);
    const cacheKey = `${user}::${needle}`;
    this.cache.set(cacheKey, { userId: user, cacheKey, memoryIds: ids });
    return matches.map(toPublic);
  }

  async deleteMemory(userId: string, memoryId: string, now = new Date()): Promise<DeletionResult | null> {
    const user = assertUserId(userId);
    const existing = this.memories.get(memoryId);
    if (!existing || existing.userId !== user) return null;

    this.memories.delete(memoryId);
    const memoryGone = !this.memories.has(memoryId);

    this.search.delete(memoryId);
    const searchCleared = !this.search.has(memoryId);

    this.dropCachedMemory(memoryId);
    const cacheCleared = !this.cacheContains(memoryId);

    const deletionId = createDeletionId(
      (id) => this.receipts.has(id) || this.audit.some((entry) => entry.deletionId === id),
    );
    const backupPurgeAt = backupPurgeAtFor(now);
    this.audit.push({
      id: createRecordId(),
      userId: user,
      action: "delete",
      memoryId,
      deletionId,
      createdAt: now,
      seq: ++this.seq,
    });
    const auditPresent = this.audit.some(
      (entry) =>
        entry.userId === user &&
        entry.deletionId === deletionId &&
        entry.memoryId === memoryId &&
        entry.action === "delete",
    );

    const receipt: DeletionReceiptRecord = {
      deletionId,
      userId: user,
      memoryId,
      status: "Pending",
      steps: [],
      backupPurgeAt,
      createdAt: now,
    };
    this.receipts.set(deletionId, receipt);
    const stored = this.receipts.get(deletionId);
    const backupScheduled =
      stored !== undefined &&
      stored.userId === user &&
      stored.backupPurgeAt.getTime() === backupPurgeAt.getTime();

    const checks: DeletionChecks = {
      memoryGone,
      searchCleared,
      cacheCleared,
      auditPresent,
      backupScheduled,
    };
    receipt.steps = stepResults(checks);
    receipt.status = deletionStatus(checks);

    return {
      deletionId,
      memoryId,
      steps: [...DELETION_VERIFICATION_STEPS],
      status: receipt.status,
      receipt: { ...receipt, steps: receipt.steps.map((step) => ({ ...step })) },
    };
  }

  async verifyDeletion(userId: string, deletionId: string): Promise<VerificationResult> {
    const user = assertUserId(userId);
    const status = this.evaluate(user, deletionId);
    return { deletionId, status };
  }

  async listAudit(userId: string): Promise<AuditRecord[]> {
    const user = assertUserId(userId);
    return this.audit
      .filter((entry) => entry.userId === user)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.seq - a.seq)
      .map(({ seq: _seq, ...entry }) => entry);
  }

  async purgeExpired(now = new Date(), userId?: string): Promise<PurgeResult> {
    const scoped = userId === undefined ? undefined : assertUserId(userId);
    const due = [...this.memories.values()].filter((memory) => {
      if (scoped && memory.userId !== scoped) return false;
      return memory.expiresAt !== null && memory.expiresAt.getTime() <= now.getTime();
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

  hasMemory(id: string): boolean {
    return this.memories.has(id);
  }

  restoreMemory(memory: MemoryRecord): void {
    this.memories.set(memory.id, { ...memory, seq: ++this.seq });
  }

  restoreSearch(memory: MemoryRecord): void {
    this.search.set(memory.id, {
      memoryId: memory.id,
      userId: memory.userId,
      text: memory.text,
      category: memory.category,
    });
  }

  seedCache(memoryId: string): void {
    this.cache.set(`tamper::${memoryId}`, {
      userId: "tamper",
      cacheKey: `tamper::${memoryId}`,
      memoryIds: [memoryId],
    });
  }

  private evaluate(userId: string, deletionId: string): "Passed" | "Pending" {
    const receipt = this.receipts.get(deletionId);
    if (!receipt || receipt.userId !== userId) return "Pending";
    const checks: DeletionChecks = {
      memoryGone: !this.memories.has(receipt.memoryId),
      searchCleared: !this.search.has(receipt.memoryId),
      cacheCleared: !this.cacheContains(receipt.memoryId),
      auditPresent: this.audit.some(
        (entry) =>
          entry.userId === userId &&
          entry.deletionId === deletionId &&
          entry.memoryId === receipt.memoryId &&
          entry.action === "delete",
      ),
      backupScheduled:
        receipt.backupPurgeAt instanceof Date && !Number.isNaN(receipt.backupPurgeAt.getTime()),
    };
    receipt.steps = stepResults(checks);
    receipt.status = deletionStatus(checks);
    return receipt.status;
  }

  private dropUserCache(userId: string): void {
    for (const [key, entry] of this.cache) {
      if (entry.userId === userId) this.cache.delete(key);
    }
  }

  private dropCachedMemory(memoryId: string): void {
    for (const [key, entry] of this.cache) {
      if (entry.memoryIds.includes(memoryId)) this.cache.delete(key);
    }
  }

  private cacheContains(memoryId: string): boolean {
    for (const entry of this.cache.values()) {
      if (entry.memoryIds.includes(memoryId)) return true;
    }
    return false;
  }
}

function toPublic(memory: StoredMemory): MemoryRecord {
  return {
    id: memory.id,
    userId: memory.userId,
    text: memory.text,
    category: memory.category,
    retention: memory.retention,
    consent: memory.consent,
    expiresAt: memory.expiresAt,
    createdAt: memory.createdAt,
  };
}

export function createInMemoryStore(): MemoryStore & MemoryStoreTestHooks {
  return new InMemoryStore();
}
