import { getDeletionVerification } from "@/lib/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: { id: string } },
): Promise<Response> {
  return getDeletionVerification(request, context);
}
