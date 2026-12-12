import { deleteMemoryById } from "@/lib/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function DELETE(
  request: Request,
  context: { params: { id: string } },
): Promise<Response> {
  return deleteMemoryById(request, context);
}
