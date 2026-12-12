import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DAY_MS } from "@/lib/constants";
import { createInMemoryStore } from "@/lib/memory-store";
import { StoreInputError } from "@/lib/memory-model";
import { getStore, purgeExpired, resetStoreForTests } from "@/lib/store";
import { setProcessEnv } from "@/lib/test-env";

const USER_A = "user_a";
const USER_B = "user_b";

function memoryInput(userId: string, text = "I'm building OmniLens AI", retention: "Permanent" | "30d" | "90d" | "1y" = "Permanent") {
  return {
    userId,
    text,
    category: "Startup Vision",
    retention,
    consent: "User Approved" as const,
  };
}

describe("in-memory store", () => {
  it("scopes list, search, delete, and audit to the owning user", async () => {
    const store = createInMemoryStore();
    const savedA = await store.createMemory(memoryInput(USER_A, "Alpha note"));
    await store.createMemory(memoryInput(USER_B, "Alpha note"));

    const listedA = await store.listMemories(USER_A, "alpha");
    assert.deepEqual(listedA.map((memory) => memory.id), [savedA.id]);
    assert.equal((await store.listMemories(USER_B, "alpha")).length, 1);
    assert.notEqual((await store.listMemories(USER_B))[0]?.id, savedA.id);

    assert.equal(await store.deleteMemory(USER_B, savedA.id), null);
    assert.equal(store.hasMemory(savedA.id), true);
    assert.equal((await store.listAudit(USER_B)).length, 1);
    assert.equal((await store.listAudit(USER_B))[0]?.action, "create");

    const deleted = await store.deleteMemory(USER_A, savedA.id);
    assert.ok(deleted);
    assert.equal(deleted.status, "Passed");
    assert.equal(store.hasMemory(savedA.id), false);
    assert.equal((await store.listMemories(USER_A)).length, 0);
    const audit = await store.listAudit(USER_A);
    assert.equal(audit[0]?.action, "delete");
    assert.equal(audit[0]?.deletionId, deleted.deletionId);
    assert.equal(audit[1]?.action, "create");
    assert.equal(audit[1]?.deletionId, null);
    assert.equal((await store.listAudit(USER_B)).some((entry) => entry.deletionId === deleted.deletionId), false);
  });

  it("sets expiresAt for 30d, 90d, and 1y and leaves Permanent open", async () => {
    const store = createInMemoryStore();
    const start = new Date("2026-01-01T00:00:00.000Z");
    const permanent = await store.createMemory({ ...memoryInput(USER_A), now: start });
    assert.equal(permanent.expiresAt, null);

    const windows = [
      ["30d", 30],
      ["90d", 90],
      ["1y", 365],
    ] as const;
    for (const [retention, days] of windows) {
      const saved = await store.createMemory({ ...memoryInput(USER_A, retention, retention), now: start });
      assert.equal(saved.expiresAt?.toISOString(), new Date(start.getTime() + days * DAY_MS).toISOString());
    }
  });

  it("hides expired memories and purge deletes only the requested user's expired rows", async () => {
    const store = createInMemoryStore();
    const start = new Date("2026-01-01T00:00:00.000Z");
    const expiring = await store.createMemory({ ...memoryInput(USER_A, "soon", "30d"), now: start });
    const other = await store.createMemory({ ...memoryInput(USER_B, "other", "30d"), now: start });
    const kept = await store.createMemory({ ...memoryInput(USER_A, "keep"), now: start });
    const expiry = expiring.expiresAt!;
    const justBefore = new Date(expiry.getTime() - 1);

    assert.equal((await store.listMemories(USER_A, "", justBefore)).some((memory) => memory.id === expiring.id), true);
    assert.equal((await store.listMemories(USER_A, "", expiry)).some((memory) => memory.id === expiring.id), false);
    assert.equal(store.hasMemory(expiring.id), true);

    const scoped = await store.purgeExpired(expiry, USER_A);
    assert.equal(scoped.count, 1);
    assert.equal(scoped.purged[0]?.memoryId, expiring.id);
    assert.equal(scoped.purged[0]?.status, "Passed");
    assert.equal(store.hasMemory(expiring.id), false);
    assert.equal(store.hasMemory(other.id), true);
    assert.equal(store.hasMemory(kept.id), true);

    const rest = await store.purgeExpired(expiry);
    assert.equal(rest.count, 1);
    assert.equal(rest.purged[0]?.memoryId, other.id);
    assert.equal(rest.purged[0]?.status, "Passed");
    assert.equal(store.hasMemory(kept.id), true);
    const verified = await store.verifyDeletion(USER_B, rest.purged[0]!.deletionId);
    assert.equal(verified.status, "Passed");
  });

  it("re-checks storage on verify so a restored record, index, or cache does not pass", async () => {
    const store = createInMemoryStore();
    const saved = await store.createMemory(memoryInput(USER_A));
    await store.listMemories(USER_A, "omnilens");
    const deleted = await store.deleteMemory(USER_A, saved.id);
    assert.ok(deleted);
    assert.match(deleted.deletionId, /^del_[a-z0-9]{6}$/);
    assert.equal(deleted.receipt.status, "Passed");
    assert.ok(deleted.receipt.steps.every((step) => step.verified));
    assert.equal(deleted.receipt.backupPurgeAt.getTime() - deleted.receipt.createdAt.getTime(), DAY_MS);
    assert.equal((await store.verifyDeletion(USER_A, deleted.deletionId)).status, "Passed");
    assert.equal((await store.verifyDeletion(USER_B, deleted.deletionId)).status, "Pending");
    assert.equal((await store.verifyDeletion(USER_A, "del_missing")).status, "Pending");

    store.restoreMemory(saved);
    assert.equal((await store.verifyDeletion(USER_A, deleted.deletionId)).status, "Pending");
    await store.deleteMemory(USER_A, saved.id);

    const again = await store.createMemory(memoryInput(USER_A, "second"));
    const second = await store.deleteMemory(USER_A, again.id);
    assert.ok(second);
    store.restoreSearch(again);
    assert.equal((await store.verifyDeletion(USER_A, second.deletionId)).status, "Pending");

    const thirdMemory = await store.createMemory(memoryInput(USER_A, "third"));
    const third = await store.deleteMemory(USER_A, thirdMemory.id);
    assert.ok(third);
    store.seedCache(third.memoryId);
    assert.equal((await store.verifyDeletion(USER_A, third.deletionId)).status, "Pending");
  });

  it("rejects memories saved without consent", async () => {
    const store = createInMemoryStore();
    await assert.rejects(
      () => store.createMemory({ ...memoryInput(USER_A), consent: "Withheld" }),
      (error: unknown) => error instanceof StoreInputError && /User Approved/.test(error.message),
    );
  });
});

describe("store selection", () => {
  const previousEnv = process.env.NODE_ENV;
  const previousUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    setProcessEnv("NODE_ENV", "test");
    setProcessEnv("DATABASE_URL", undefined);
    resetStoreForTests();
  });

  afterEach(() => {
    setProcessEnv("NODE_ENV", previousEnv);
    setProcessEnv("DATABASE_URL", previousUrl);
    resetStoreForTests();
  });

  it("reuses one in-memory store for every getStore call in the process", async () => {
    setProcessEnv("NODE_ENV", "development");
    setProcessEnv("DATABASE_URL", undefined);
    resetStoreForTests();
    const first = getStore();
    const saved = await first.createMemory(memoryInput(USER_A, "shared"));
    const second = getStore();
    assert.equal(second, first);
    assert.equal((await second.listMemories(USER_A))[0]?.id, saved.id);
  });

  it("uses memory outside production when DATABASE_URL is unset", async () => {
    setProcessEnv("NODE_ENV", "development");
    const saved = await getStore().createMemory(memoryInput(USER_A));
    const purged = await purgeExpired(new Date(Date.now() + 1));
    assert.equal(saved.userId, USER_A);
    assert.equal(purged.count, 0);
    assert.equal(getStore().kind, "memory");
  });

  it("throws in production when DATABASE_URL is missing", () => {
    setProcessEnv("NODE_ENV", "production");
    setProcessEnv("DATABASE_URL", undefined);
    assert.throws(
      () => getStore(),
      /DATABASE_URL is required in production\. Refusing to fall back to the in-memory store\./,
    );
  });

  it("uses Prisma in production when DATABASE_URL is set", () => {
    setProcessEnv("NODE_ENV", "production");
    setProcessEnv("DATABASE_URL", "postgresql://omnilens:omnilens@127.0.0.1:5432/omnilens?schema=public");
    assert.equal(getStore().kind, "prisma");
  });
});
