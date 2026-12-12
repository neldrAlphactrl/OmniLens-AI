import { CONSENT_ERROR, CONSENT_VALUE, DELETION_VERIFICATION_STEPS, RETENTION_WINDOWS, type RetentionWindow } from "@/lib/constants";
import { StoreInputError, type DeletionReceiptRecord, type MemoryRecord } from "@/lib/memory-model";
import { getStore } from "@/lib/store";
import { readUserId } from "@/lib/user";

const NO_STORE = { "Cache-Control": "no-store" };

type RouteContext = { params: { id: string } | Promise<{ id: string }> };

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function isStoreInputError(error: unknown): error is StoreInputError {
  return error instanceof StoreInputError || (error instanceof Error && error.name === "StoreInputError");
}

function mapStoreError(error: unknown): Response {
  if (isStoreInputError(error)) return json({ error: error.message }, 400);
  if (error instanceof Error && error.message.includes("DATABASE_URL is required in production")) {
    return json({ error: error.message }, 500);
  }
  console.error(error);
  return json({ error: "Internal error" }, 500);
}

function requireUser(request: Request): string | Response {
  const userId = readUserId(request);
  if (!userId) return json({ error: "User id is required" }, 400);
  return userId;
}

function publicMemory(memory: MemoryRecord) {
  return {
    id: memory.id,
    text: memory.text,
    category: memory.category,
    retention: memory.retention,
    consent: memory.consent,
    createdAt: memory.createdAt,
    expiresAt: memory.expiresAt,
  };
}

function publicReceipt(receipt: DeletionReceiptRecord) {
  return {
    deletionId: receipt.deletionId,
    userId: receipt.userId,
    memoryId: receipt.memoryId,
    status: receipt.status,
    steps: receipt.steps,
    backupPurgeAt: receipt.backupPurgeAt,
    createdAt: receipt.createdAt,
  };
}

export async function postMemory(request: Request): Promise<Response> {
  const userId = requireUser(request);
  if (userId instanceof Response) return userId;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "Invalid JSON" }, 400);
  }
  const record = body as Record<string, unknown>;
  if (record.consent !== CONSENT_VALUE) return json({ error: CONSENT_ERROR }, 400);
  if (typeof record.text !== "string" || record.text.trim().length === 0) {
    return json({ error: "Text is required" }, 400);
  }
  if (typeof record.category !== "string" || record.category.trim().length === 0) {
    return json({ error: "Category is required" }, 400);
  }

  let retention: RetentionWindow = "Permanent";
  if (record.retention !== undefined && record.retention !== null && record.retention !== "") {
    if (typeof record.retention !== "string" || !(RETENTION_WINDOWS as readonly string[]).includes(record.retention)) {
      return json({ error: 'Retention must be "Permanent", "30d", "90d", or "1y"' }, 400);
    }
    retention = record.retention as RetentionWindow;
  }

  try {
    const memory = await getStore().createMemory({
      userId,
      text: record.text,
      category: record.category,
      retention,
      consent: CONSENT_VALUE,
    });
    return json({ id: memory.id, createdAt: memory.createdAt, memory: publicMemory(memory) }, 201);
  } catch (error) {
    return mapStoreError(error);
  }
}

export async function getMemories(request: Request): Promise<Response> {
  const userId = requireUser(request);
  if (userId instanceof Response) return userId;
  const query = new URL(request.url).searchParams.get("q") ?? "";
  try {
    const memories = await getStore().listMemories(userId, query);
    return json({ memories: memories.map(publicMemory), count: memories.length }, 200);
  } catch (error) {
    return mapStoreError(error);
  }
}

export async function deleteMemoryById(request: Request, context: RouteContext): Promise<Response> {
  const userId = requireUser(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  if (!id) return json({ error: "Memory not found" }, 404);
  try {
    const result = await getStore().deleteMemory(userId, id);
    if (!result) return json({ error: "Memory not found" }, 404);
    if (result.status !== "Passed") {
      return json(
        {
          error: "Deletion could not be verified",
          deletionId: result.deletionId,
          memoryId: result.memoryId,
          status: result.status,
        },
        500,
      );
    }
    return json(
      {
        deletionId: result.deletionId,
        memoryId: result.memoryId,
        steps: result.steps.length === DELETION_VERIFICATION_STEPS.length ? result.steps : [...DELETION_VERIFICATION_STEPS],
        receipt: publicReceipt(result.receipt),
      },
      200,
    );
  } catch (error) {
    return mapStoreError(error);
  }
}

export async function getDeletionVerification(request: Request, context: RouteContext): Promise<Response> {
  const userId = requireUser(request);
  if (userId instanceof Response) return userId;
  const { id } = await context.params;
  try {
    const result = await getStore().verifyDeletion(userId, id);
    return json({ deletionId: result.deletionId, status: result.status }, 200);
  } catch (error) {
    return mapStoreError(error);
  }
}

export async function getAudit(request: Request): Promise<Response> {
  const userId = requireUser(request);
  if (userId instanceof Response) return userId;
  try {
    const audit = await getStore().listAudit(userId);
    return json(
      {
        audit: audit.map((entry) => ({
          id: entry.id,
          action: entry.action,
          memoryId: entry.memoryId,
          deletionId: entry.deletionId,
          createdAt: entry.createdAt,
        })),
        count: audit.length,
      },
      200,
    );
  } catch (error) {
    return mapStoreError(error);
  }
}
