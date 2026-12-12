/**
 * Memory store.
 * Prisma/PostgreSQL is used when DATABASE_URL is set. When it is unset, an
 * in-memory store is used so the API and acceptance checks run with no database.
 */
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";

export const ENCRYPTION_ENABLED = "Enabled";

export const RETENTION_VALUES = ["30d", "90d", "1y", "Permanent"] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export type MemoryRecord = {
  id: string;
  userId: string | null;
  text: string;
  category: string;
  retention: string;
  consent: string;
  encryption: string;
  expiresAt: string | null;
  deletionId: string | null;
  createdAt: string;
};

export type AuditRecord = {
  id: string;
  userId: string | null;
  action: string;
  memoryId: string | null;
  deletionId: string | null;
  consent: string | null;
  createdAt: string;
};

export type SaveMemoryInput = {
  text: string;
  category: string;
  retention: string;
  consent: string;
  userId: string | null;
};

type MemoryStoreState = {
  memories: MemoryRecord[];
  audits: AuditRecord[];
};

const globalForStore = globalThis as unknown as {
  __omnilensStore?: MemoryStoreState;
  __omnilensPrisma?: PrismaClient;
};

function databaseUrl(): string | undefined {
  const value = process.env["DATABASE_URL"];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function getPrisma(): PrismaClient | null {
  const url = databaseUrl();
  if (!url) return null;
  if (!globalForStore.__omnilensPrisma) {
    globalForStore.__omnilensPrisma = new PrismaClient({
      datasources: { db: { url } },
    });
  }
  return globalForStore.__omnilensPrisma;
}

function getMemoryStore(): MemoryStoreState {
  if (!globalForStore.__omnilensStore) {
    globalForStore.__omnilensStore = { memories: [], audits: [] };
  }
  return globalForStore.__omnilensStore;
}

function createId(): string {
  const timestamp = Date.now().toString(36);
  const entropy = randomBytes(12).toString("hex");
  return `c${timestamp}${entropy}`;
}

export function isRetention(value: string): boolean {
  return (RETENTION_VALUES as readonly string[]).includes(value);
}

/** Permanent (and unknown windows) do not expire. 30d/90d are exact day offsets; 1y is one UTC year. */
export function expiresAtForRetention(retention: string, now: Date): Date | null {
  if (retention === "30d") return new Date(now.getTime() + 30 * DAY_MS);
  if (retention === "90d") return new Date(now.getTime() + 90 * DAY_MS);
  if (retention === "1y") {
    const expires = new Date(now.getTime());
    expires.setUTCFullYear(expires.getUTCFullYear() + 1);
    return expires;
  }
  return null;
}

function normalizeQuery(query?: string | null): string | null {
  if (typeof query !== "string") return null;
  const trimmed = query.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function byCreatedAtDesc(a: { createdAt: string }, b: { createdAt: string }): number {
  if (a.createdAt === b.createdAt) return 0;
  return a.createdAt < b.createdAt ? 1 : -1;
}

type MemoryRow = {
  id: string;
  userId: string | null;
  text: string;
  category: string;
  retention: string;
  consent: string;
  encryption: string;
  expiresAt: Date | null;
  deletionId: string | null;
  createdAt: Date;
};

type AuditRow = {
  id: string;
  userId: string | null;
  action: string;
  memoryId: string | null;
  deletionId: string | null;
  consent: string | null;
  createdAt: Date;
};

function mapMemory(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    userId: row.userId,
    text: row.text,
    category: row.category,
    retention: row.retention,
    consent: row.consent,
    encryption: row.encryption,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    deletionId: row.deletionId,
    createdAt: row.createdAt.toISOString(),
  };
}

function mapAudit(row: AuditRow): AuditRecord {
  return {
    id: row.id,
    userId: row.userId,
    action: row.action,
    memoryId: row.memoryId,
    deletionId: row.deletionId,
    consent: row.consent,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function saveMemory(input: SaveMemoryInput): Promise<MemoryRecord> {
  const now = new Date();
  const expiresAt = expiresAtForRetention(input.retention, now);
  const prisma = getPrisma();

  if (prisma) {
    const created = await prisma.$transaction(async (tx) => {
      const memory = await tx.memory.create({
        data: {
          userId: input.userId,
          text: input.text,
          category: input.category,
          retention: input.retention,
          consent: input.consent,
          encryption: ENCRYPTION_ENABLED,
          expiresAt,
          createdAt: now,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: input.userId,
          action: "create",
          memoryId: memory.id,
          consent: input.consent,
        },
      });
      return memory;
    });
    return mapMemory(created);
  }

  const store = getMemoryStore();
  const memory: MemoryRecord = {
    id: createId(),
    userId: input.userId,
    text: input.text,
    category: input.category,
    retention: input.retention,
    consent: input.consent,
    encryption: ENCRYPTION_ENABLED,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    deletionId: null,
    createdAt: now.toISOString(),
  };
  store.memories.push(memory);
  store.audits.push({
    id: createId(),
    userId: input.userId,
    action: "create",
    memoryId: memory.id,
    deletionId: null,
    consent: input.consent,
    createdAt: new Date().toISOString(),
  });
  return memory;
}

export async function listMemories(query?: string | null): Promise<MemoryRecord[]> {
  const q = normalizeQuery(query);
  const prisma = getPrisma();

  if (prisma) {
    const rows = await prisma.memory.findMany({
      where: {
        deletionId: null,
        ...(q
          ? {
              OR: [
                { text: { contains: q, mode: "insensitive" } },
                { category: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    return rows.map(mapMemory);
  }

  const needle = q ? q.toLowerCase() : null;
  return getMemoryStore()
    .memories.filter((memory) => {
      if (memory.deletionId) return false;
      if (!needle) return true;
      return (
        memory.text.toLowerCase().includes(needle) ||
        memory.category.toLowerCase().includes(needle)
      );
    })
    .sort(byCreatedAtDesc);
}

export async function listAuditLogs(): Promise<AuditRecord[]> {
  const prisma = getPrisma();
  if (prisma) {
    const rows = await prisma.auditLog.findMany({
      orderBy: { createdAt: "desc" },
    });
    return rows.map(mapAudit);
  }
  return [...getMemoryStore().audits].sort(byCreatedAtDesc);
}
