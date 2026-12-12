export const USER_ID_HEADER = "x-user-id";

export const CONSENT_VALUE = "User Approved";

export const CONSENT_ERROR = 'Consent required: consent must be "User Approved"';

export const RETENTION_WINDOWS = ["Permanent", "30d", "90d", "1y"] as const;

export type RetentionWindow = (typeof RETENTION_WINDOWS)[number];

export const RETENTION_DAYS: Record<RetentionWindow, number | null> = {
  Permanent: null,
  "30d": 30,
  "90d": 90,
  "1y": 365,
};

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Trust engine: backup purge is scheduled 24h after deletion. */
export const BACKUP_PURGE_DELAY_MS = DAY_MS;

export const DELETION_VERIFICATION_STEPS = [
  "Memory record removed",
  "Search index updated",
  "Retrieval cache cleared",
  "Audit log created",
  "Backup purge scheduled",
] as const;

export type DeletionStepName = (typeof DELETION_VERIFICATION_STEPS)[number];

export const USER_ID_PATTERN = /^[\w.-]{1,128}$/;
