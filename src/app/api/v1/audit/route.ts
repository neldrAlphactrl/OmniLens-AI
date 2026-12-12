import { NextResponse } from "next/server";
import { listAuditLogs } from "@/lib/store";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function GET() {
  try {
    const logs = await listAuditLogs();
    const audit = logs.map((entry) => ({
      id: entry.id,
      action: entry.action,
      memoryId: entry.memoryId,
      deletionId: entry.deletionId,
      createdAt: entry.createdAt,
    }));
    return NextResponse.json(
      { audit, count: audit.length },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("GET /api/v1/audit failed", error);
    return NextResponse.json(
      { error: "Failed to load audit log" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
