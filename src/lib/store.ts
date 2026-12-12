import { PrismaMemoryStore } from "@/lib/prisma-store";
import { createInMemoryStore, type MemoryStore } from "@/lib/memory-store";
import type { PurgeResult } from "@/lib/memory-model";

export type { MemoryStore, MemoryStoreTestHooks } from "@/lib/memory-store";
export { createInMemoryStore } from "@/lib/memory-store";
export type {
  AuditRecord,
  CreateMemoryInput,
  DeletionReceiptRecord,
  DeletionResult,
  MemoryRecord,
  PurgeResult,
  VerificationResult,
} from "@/lib/memory-model";

const PRODUCTION_DATABASE_ERROR =
  "DATABASE_URL is required in production. Refusing to fall back to the in-memory store.";

// Next compiles each route as its own bundle, so a module-level singleton is a
// different store per route. The demo would save in one copy and delete or
// verify against an empty copy. globalThis is one per process.
const globals = globalThis as typeof globalThis & {
  omnilensMemoryStore?: ReturnType<typeof createInMemoryStore>;
  omnilensPrismaStore?: PrismaMemoryStore;
};

export function getStore(): MemoryStore {
  const url = process.env.DATABASE_URL?.trim() ?? "";
  if (process.env.NODE_ENV === "production" && url.length === 0) {
    throw new Error(PRODUCTION_DATABASE_ERROR);
  }
  if (url.length === 0) {
    if (!globals.omnilensMemoryStore) globals.omnilensMemoryStore = createInMemoryStore();
    return globals.omnilensMemoryStore;
  }
  if (!globals.omnilensPrismaStore) globals.omnilensPrismaStore = new PrismaMemoryStore();
  return globals.omnilensPrismaStore;
}

/** Delete memories whose retention window has elapsed, then verify each deletion. */
export async function purgeExpired(now = new Date(), userId?: string): Promise<PurgeResult> {
  return getStore().purgeExpired(now, userId);
}

export function resetStoreForTests(): void {
  globals.omnilensMemoryStore = undefined;
  globals.omnilensPrismaStore = undefined;
}
