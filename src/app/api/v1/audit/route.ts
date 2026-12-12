import { getAudit } from "@/lib/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return getAudit(request);
}
