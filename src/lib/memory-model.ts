import { randomBytes } from "crypto";
import {
  BACKUP_PURGE_DELAY_MS,
  CONSENT_ERROR,
  CONSENT_VALUE,
  DAY_MS,
  DELETION_VERIFICATION_STEPS,
  RETENTION_DAYS,
  type DeletionStepName,
  type RetentionWindow,
} from "@/lib/constants";
import { isUserId } from "@/lib/user";

export class StoreInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreInputError";
  }
}

export type MemoryRecord = {
  id: string;
  userId: string;
  text: string;
  category: string;
  retention: RetentionWindow;
  consent: string;
  expiresAt: Date | null;
  createdAt: Date;
};

export type AuditRecord = {
  id: string;
  userId: string;
  action: string;
  memoryId: string | null;
  deletionId: string | null;
  createdAt: Date;
};

export type StepCheck = {
  name: DeletionStepName;
  verified: boolean;
};

export type DeletionChecks = {
  memoryGone: boolean;
  searchCleared: boolean;
  cacheCleared: boolean;
  auditPresent: boolean;
  backupScheduled: boolean;
};

export type DeletionReceiptRecord = {
  deletionId: string;
  userId: string;
  memoryId: string;
  status: "Passed" | "Pending";
  steps: StepCheck[];
  backupPurgeAt: Date;
  createdAt: Date;
};

export type DeletionResult = {
  deletionId: string;
  memoryId: string;
  steps: DeletionStepName[];
  status: "Passed" | "Pending";
  receipt: DeletionReceiptRecord;
};

export type VerificationResult = {
  deletionId: string;
  status: "Passed" | "Pending";
};

export type PurgeResult = {
  count: number;
  purged: Array<{ memoryId: string; deletionId: string; status: "Passed" | "Pending" }>;
};

export type CreateMemoryInput = {
  userId: string;
  text: string;
  category: string;
  retention: RetentionWindow;
  consent: string;
  now?: Date;
};

export function isRetentionWindow(value: string): value is RetentionWindow {
  return Object.prototype.hasOwnProperty.call(RETENTION_DAYS, value);
}

export function expiresAtFor(retention: RetentionWindow, now: Date): Date | null {
  const days = RETENTION_DAYS[retention];
  if (days === null) return null;
  return new Date(now.getTime() + days * DAY_MS);
}

export function backupPurgeAtFor(now: Date): Date {
  return new Date(now.getTime() + BACKUP_PURGE_DELAY_MS);
}

export function deletionStatus(checks: DeletionChecks): "Passed" | "Pending" {
  return checks.memoryGone &&
    checks.searchCleared &&
    checks.cacheCleared &&
    checks.auditPresent &&
    checks.backupScheduled
    ? "Passed"
    : "Pending";
}

export function stepResults(checks: DeletionChecks): StepCheck[] {
  const flags = [
    checks.memoryGone,
    checks.searchCleared,
    checks.cacheCleared,
    checks.auditPresent,
    checks.backupScheduled,
  ];
  return DELETION_VERIFICATION_STEPS.map((name, index) => ({
    name,
    verified: flags[index] === true,
  }));
}

export function isLiveMemory(expiresAt: Date | null, now: Date): boolean {
  return expiresAt === null || expiresAt.getTime() > now.getTime();
}

const DELETION_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function createDeletionId(taken: (id: string) => boolean): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const bytes = randomBytes(6);
    let suffix = "";
    for (let index = 0; index < 6; index += 1) {
      suffix += DELETION_ALPHABET[bytes[index]! % DELETION_ALPHABET.length];
    }
    const id = `del_${suffix}`;
    if (!taken(id)) return id;
  }
  return `del_${randomBytes(8).toString("hex")}`;
}

export function createRecordId(): string {
  return `c${randomBytes(16).toString("hex")}`;
}

export function normalizeCreateInput(input: CreateMemoryInput): {
  userId: string;
  text: string;
  category: string;
  retention: RetentionWindow;
  consent: string;
} {
  const userId = typeof input.userId === "string" ? input.userId.trim() : "";
  if (!isUserId(userId)) {
    throw new StoreInputError("User id is required");
  }
  if (input.consent !== CONSENT_VALUE) {
    throw new StoreInputError(CONSENT_ERROR);
  }
  if (typeof input.text !== "string" || input.text.trim().length === 0) {
    throw new StoreInputError("Text is required");
  }
  if (input.text.trim().length > 10_000) {
    throw new StoreInputError("Text is too long");
  }
  if (typeof input.category !== "string" || input.category.trim().length === 0) {
    throw new StoreInputError("Category is required");
  }
  if (input.category.trim().length > 200) {
    throw new StoreInputError("Category is too long");
  }
  if (typeof input.retention !== "string" || !isRetentionWindow(input.retention)) {
    throw new StoreInputError('Retention must be "Permanent", "30d", "90d", or "1y"');
  }
  return {
    userId,
    text: input.text.trim(),
    category: input.category.trim(),
    retention: input.retention,
    consent: input.consent,
  };
}

export function assertUserId(userId: string): string {
  const trimmed = userId.trim();
  if (!isUserId(trimmed)) throw new StoreInputError("User id is required");
  return trimmed;
}
