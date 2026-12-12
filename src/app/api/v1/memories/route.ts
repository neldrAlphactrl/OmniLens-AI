import { NextRequest, NextResponse } from "next/server";
import { isRetention, listMemories, saveMemory, type MemoryRecord } from "@/lib/store";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

const CONSENT_REQUIRED_ERROR = 'Consent required: consent must be "User Approved"';
const TEXT_REQUIRED_ERROR = "Text is required";
const INVALID_JSON_ERROR = "Invalid JSON";
const INVALID_RETENTION_ERROR =
  'Invalid retention: must be "30d", "90d", "1y", or "Permanent"';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonError(error: string, status: number): NextResponse {
  return NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

function readUserId(request: NextRequest, body: Record<string, unknown>): string | null {
  const header = request.headers.get("x-user-id");
  if (header && header.trim()) return header.trim();
  if (typeof body.userId === "string" && body.userId.trim()) return body.userId.trim();
  return null;
}

function toListItem(memory: MemoryRecord) {
  return {
    id: memory.id,
    text: memory.text,
    category: memory.category,
    retention: memory.retention,
    consent: memory.consent,
    createdAt: memory.createdAt,
  };
}

export async function POST(request: NextRequest) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonError(INVALID_JSON_ERROR, 400);
  }

  if (!isRecord(payload)) {
    return jsonError(INVALID_JSON_ERROR, 400);
  }

  if (payload.consent !== "User Approved") {
    return jsonError(CONSENT_REQUIRED_ERROR, 400);
  }

  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!text) {
    return jsonError(TEXT_REQUIRED_ERROR, 400);
  }

  const category = typeof payload.category === "string" ? payload.category.trim() : "";

  let retention = "Permanent";
  if (typeof payload.retention === "string" && payload.retention.trim()) {
    retention = payload.retention.trim();
  } else if (payload.retention != null && payload.retention !== "") {
    return jsonError(INVALID_RETENTION_ERROR, 400);
  }
  if (!isRetention(retention)) {
    return jsonError(INVALID_RETENTION_ERROR, 400);
  }

  try {
    const memory = await saveMemory({
      text,
      category,
      retention,
      consent: "User Approved",
      userId: readUserId(request, payload),
    });

    return NextResponse.json(
      {
        id: memory.id,
        createdAt: memory.createdAt,
        memory,
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("POST /api/v1/memories failed", error);
    return jsonError("Failed to save memory", 500);
  }
}

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get("q");
  try {
    const memories = await listMemories(q);
    return NextResponse.json(
      {
        memories: memories.map(toListItem),
        count: memories.length,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("GET /api/v1/memories failed", error);
    return jsonError("Failed to load memories", 500);
  }
}
