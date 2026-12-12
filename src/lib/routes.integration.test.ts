import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { GET as getAudit } from "@/app/api/v1/audit/route";
import { GET as verifyDeletion } from "@/app/api/v1/deletion/[id]/verify/route";
import { DELETE } from "@/app/api/v1/memories/[id]/route";
import { GET, POST } from "@/app/api/v1/memories/route";
import { CONSENT_ERROR, DELETION_VERIFICATION_STEPS, DAY_MS } from "@/lib/constants";
import { resetStoreForTests } from "@/lib/store";
import { setProcessEnv } from "@/lib/test-env";

function call(userId: string | null, url: string, method: string, body?: unknown): Request {
  const headers = new Headers();
  if (userId) headers.set("x-user-id", userId);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const savedBody = {
  text: "I'm building OmniLens AI",
  category: "Startup Vision",
  retention: "Permanent",
  consent: "User Approved",
};

describe("API contract", () => {
  beforeEach(() => {
    setProcessEnv("NODE_ENV", "test");
    setProcessEnv("DATABASE_URL", undefined);
    resetStoreForTests();
  });

  it("saves, recalls, deletes, verifies, and audits for one user", async () => {
    const created = await POST(call("user_a", "http://localhost/api/v1/memories", "POST", savedBody));
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("cache-control"), "no-store");
    const createdBody = await created.json();
    assert.equal(typeof createdBody.id, "string");
    assert.equal(typeof createdBody.createdAt, "string");
    assert.equal(createdBody.memory.text, savedBody.text);
    assert.equal(createdBody.memory.expiresAt, null);
    assert.equal(createdBody.memory.consent, "User Approved");

    const recalled = await GET(call("user_a", "http://localhost/api/v1/memories?q=omnilens", "GET"));
    const recalledBody = await recalled.json();
    assert.equal(recalled.status, 200);
    assert.equal(recalledBody.count, 1);
    assert.equal(recalledBody.memories[0].id, createdBody.id);

    const byCategory = await GET(call("user_a", "http://localhost/api/v1/memories?q=startup", "GET"));
    assert.equal((await byCategory.json()).count, 1);

    const deleted = await DELETE(call("user_a", `http://localhost/api/v1/memories/${createdBody.id}`, "DELETE"), {
      params: { id: createdBody.id },
    });
    assert.equal(deleted.status, 200);
    const deletedBody = await deleted.json();
    assert.match(deletedBody.deletionId, /^del_[a-z0-9]{6}$/);
    assert.equal(deletedBody.memoryId, createdBody.id);
    assert.deepEqual(deletedBody.steps, [...DELETION_VERIFICATION_STEPS]);
    assert.equal(deletedBody.receipt.status, "Passed");
    assert.equal(deletedBody.receipt.deletionId, deletedBody.deletionId);
    assert.ok(deletedBody.receipt.steps.every((step: { verified: boolean }) => step.verified));

    const verified = await verifyDeletion(
      call("user_a", `http://localhost/api/v1/deletion/${deletedBody.deletionId}/verify`, "GET"),
      { params: { id: deletedBody.deletionId } },
    );
    assert.deepEqual(await verified.json(), { deletionId: deletedBody.deletionId, status: "Passed" });

    const otherUser = await verifyDeletion(
      call("user_b", `http://localhost/api/v1/deletion/${deletedBody.deletionId}/verify`, "GET"),
      { params: { id: deletedBody.deletionId } },
    );
    assert.equal((await otherUser.json()).status, "Pending");

    const empty = await GET(call("user_a", "http://localhost/api/v1/memories?q=OmniLens", "GET"));
    assert.deepEqual(await empty.json(), { memories: [], count: 0 });

    const audit = await getAudit(call("user_a", "http://localhost/api/v1/audit", "GET"));
    const auditBody = await audit.json();
    assert.equal(auditBody.count, 2);
    assert.equal(auditBody.audit[0].action, "delete");
    assert.equal(auditBody.audit[0].deletionId, deletedBody.deletionId);
    assert.equal(auditBody.audit[0].memoryId, createdBody.id);
    assert.equal(auditBody.audit[1].action, "create");
    assert.equal(auditBody.audit[1].deletionId, null);

    const hidden = await getAudit(call("user_b", "http://localhost/api/v1/audit", "GET"));
    assert.deepEqual(await hidden.json(), { audit: [], count: 0 });
  });

  it("rejects a save without User Approved consent or text", async () => {
    const consent = await POST(
      call("user_a", "http://localhost/api/v1/memories", "POST", { ...savedBody, consent: "Withheld" }),
    );
    assert.equal(consent.status, 400);
    assert.deepEqual(await consent.json(), { error: CONSENT_ERROR });

    const empty = await POST(
      call("user_a", "http://localhost/api/v1/memories", "POST", { ...savedBody, text: "   " }),
    );
    assert.equal(empty.status, 400);
    assert.deepEqual(await empty.json(), { error: "Text is required" });

    const missingUser = await POST(call(null, "http://localhost/api/v1/memories", "POST", savedBody));
    assert.equal(missingUser.status, 400);
    assert.deepEqual(await missingUser.json(), { error: "User id is required" });
  });

  it("rejects an invalid retention and defaults an omitted one to Permanent", async () => {
    const invalid = await POST(
      call("user_a", "http://localhost/api/v1/memories", "POST", { ...savedBody, retention: "forever" }),
    );
    assert.equal(invalid.status, 400);

    const { retention: _retention, ...withoutRetention } = savedBody;
    const created = await POST(call("user_a", "http://localhost/api/v1/memories", "POST", withoutRetention));
    const body = await created.json();
    assert.equal(created.status, 201);
    assert.equal(body.memory.retention, "Permanent");
    assert.equal(body.memory.expiresAt, null);
  });

  it("stores a 30 day expiry and hides the memory from the other user", async () => {
    const before = Date.now();
    const created = await POST(
      call("user_a", "http://localhost/api/v1/memories", "POST", { ...savedBody, retention: "30d" }),
    );
    const body = await created.json();
    const expiresAt = Date.parse(body.memory.expiresAt);
    assert.ok(Math.abs(expiresAt - (before + 30 * DAY_MS)) < 5_000);

    const other = await GET(call("user_b", "http://localhost/api/v1/memories", "GET"));
    assert.equal((await other.json()).count, 0);

    const missing = await DELETE(call("user_b", `http://localhost/api/v1/memories/${body.id}`, "DELETE"), {
      params: { id: body.id },
    });
    assert.equal(missing.status, 404);

    const stillThere = await GET(call("user_a", "http://localhost/api/v1/memories", "GET"));
    assert.equal((await stillThere.json()).count, 1);
  });

  it("returns 404 for a missing memory and Pending for an unknown deletion", async () => {
    const missing = await DELETE(call("user_a", "http://localhost/api/v1/memories/nope", "DELETE"), {
      params: { id: "nope" },
    });
    assert.equal(missing.status, 404);

    const pending = await verifyDeletion(call("user_a", "http://localhost/api/v1/deletion/del_nope/verify", "GET"), {
      params: { id: "del_nope" },
    });
    assert.deepEqual(await pending.json(), { deletionId: "del_nope", status: "Pending" });
  });

  it("returns the production database error instead of using memory", async () => {
    const previousEnv = process.env.NODE_ENV;
    const previousUrl = process.env.DATABASE_URL;
    try {
      setProcessEnv("NODE_ENV", "production");
      setProcessEnv("DATABASE_URL", undefined);
      resetStoreForTests();
      const response = await GET(call("user_a", "http://localhost/api/v1/memories", "GET"));
      assert.equal(response.status, 500);
      const body = await response.json();
      assert.match(body.error, /DATABASE_URL is required in production/);
    } finally {
      setProcessEnv("NODE_ENV", previousEnv);
      setProcessEnv("DATABASE_URL", previousUrl);
      resetStoreForTests();
    }
  });
});
