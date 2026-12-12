# API Contract — OmniLens AI (base: /api/v1)

## Identity
Every route requires header `x-user-id` (1–128 characters: letters, digits, `_`, `.`, `-`). Memories, search, deletion, verification, and audit logs are strictly scoped to that id. A missing or invalid id is 400 `{ "error": "User id is required" }`. One user cannot read or delete another user's records.

## Retention
`retention` is `Permanent` (default), `30d`, `90d`, or `1y`. Timed windows set `expiresAt` (`null` for Permanent). Memory objects include `expiresAt`. Expired memories are omitted from recall. The store helper `purgeExpired` deletes them, writes the audit entry, and verifies the deletion.

## 1. POST /api/v1/memories — Save
Request:
```json
{ "text": "I'm building OmniLens AI", "category": "Startup Vision", "retention": "Permanent", "consent": "User Approved" }
```
- 201: `{ "id": "cm...", "createdAt": "2026-11-17T...", "memory": { ... } }`
- 400 if `consent != "User Approved"`: `{ "error": "Consent required: consent must be \"User Approved\"" }`
- 400 if text empty/missing.
Side effect: AuditLog entry, action="create".

## 2. GET /api/v1/memories?q= — Recall
`GET /api/v1/memories?q=OmniLens`
- 200: `{ "memories": [ {id, text, category, retention, consent, createdAt} ], "count": 1 }`
Matches q (case-insensitive) against text and category. No q returns all, newest first.

## 3. DELETE /api/v1/memories/:id — Delete
- 200: `{ "deletionId": "del_xxxxxx", "memoryId": "...", "steps": ["Memory record removed","Search index updated","Retrieval cache cleared","Audit log created","Backup purge scheduled"], "receipt": { "deletionId", "memoryId", "status": "Passed", "steps": [{ "name", "verified": true }], "backupPurgeAt", "createdAt" } }`
- 404 if the memory does not exist for this user.
Each step is confirmed by reading storage back (the row is gone, the search document is gone, no cache entry still lists the id, the audit row exists, and the receipt has a backup purge time 24h out). `deletionId` is unique. A deletion that cannot be re-checked does not return 200.
Side effect: AuditLog entry, action="delete", with deletionId, plus a DeletionReceipt.

## 4. GET /api/v1/deletion/:id/verify — Verify
`:id` is a deletionId.
- 200: `{ "deletionId": "del_xxxxxx", "status": "Passed" }` when the receipt belongs to this user and a fresh check shows the memory is gone, the search index is clear, the retrieval cache no longer lists it, the delete audit exists, and a backup purge was scheduled. Otherwise `"status": "Pending"` (including another user's deletion id).

## 5. GET /api/v1/audit — Audit
- 200: `{ "audit": [ {id, action, memoryId, deletionId, createdAt} ], "count": 2 }`, newest first.
