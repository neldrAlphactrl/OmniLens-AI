import { getMemories, postMemory } from "@/lib/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return getMemories(request);
}

export async function POST(request: Request): Promise<Response> {
  return postMemory(request);
}
