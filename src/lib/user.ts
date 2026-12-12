import { USER_ID_HEADER, USER_ID_PATTERN } from "@/lib/constants";

export function isUserId(value: string): boolean {
  return USER_ID_PATTERN.test(value);
}

export function readUserId(request: Request): string | null {
  const value = request.headers.get(USER_ID_HEADER)?.trim() ?? "";
  if (!isUserId(value)) return null;
  return value;
}
