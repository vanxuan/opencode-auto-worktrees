import { createHash } from "node:crypto"
import type { WorktreeRecord, WorktreeState, WriterRecord } from "./types.js"

export const STORAGE_PREFIX = "writer:"
export const WORKTREE_STORAGE_PREFIX = "worktrees:"

function directoryHash(directory: string): string {
  return createHash("sha256").update(directory).digest("hex").slice(0, 16)
}

/**
 * Storage is scoped by plugin id, but not necessarily by location. Hash the
 * checkout directory so two locations in the same project never share a writer.
 * This legacy key keeps the project ID; the host can re-identify a project for
 * the same directory, so writer records are read from (and mirrored to)
 * `checkoutRecordKey` which omits the project ID.
 */
export function recordKey(projectID: string, directory: string): string {
  return `${STORAGE_PREFIX}${projectID}:${directoryHash(directory)}`
}

/**
 * Checkout-scoped writer key that survives OpenCode re-identifying the project
 * for the same canonical directory (observed in the Magento container when a
 * duplicate project row was created for `/var/www/html/ecom-headless`).
 */
export function checkoutRecordKey(directory: string): string {
  return `${STORAGE_PREFIX}checkout:${directoryHash(directory)}`
}

/** One state document per canonical checkout, separate from the writer record. */
export function worktreeStateKey(projectID: string, directory: string): string {
  return `${WORKTREE_STORAGE_PREFIX}${projectID}:${directoryHash(directory)}`
}

function isWorktreeRecord(value: unknown): value is WorktreeRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.sessionID === "string" &&
    record.sessionID.length > 0 &&
    typeof record.projectID === "string" &&
    record.projectID.length > 0 &&
    typeof record.directory === "string" &&
    record.directory.length > 0 &&
    typeof record.createdAt === "number" &&
    Number.isFinite(record.createdAt) &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt) &&
    (record.state === "pending-move" || record.state === "active" || record.state === "removing") &&
    (record.branch === undefined || typeof record.branch === "string") &&
    (record.error === undefined || typeof record.error === "string")
  )
}

/** Validate the worktree state document read back from durable storage. */
export function isWorktreeState(value: unknown): value is WorktreeState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const state = value as Record<string, unknown>
  if (
    typeof state.directory !== "string" ||
    state.directory.length === 0 ||
    typeof state.projectID !== "string" ||
    state.projectID.length === 0 ||
    !Array.isArray(state.records)
  ) {
    return false
  }
  return state.records.every(
    (record) => isWorktreeRecord(record) && record.projectID === state.projectID,
  )
}

/** Validate values read back from durable storage. */
export function isWriterRecord(value: unknown): value is WriterRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.directory === "string" &&
    record.directory.length > 0 &&
    typeof record.projectID === "string" &&
    record.projectID.length > 0 &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt) &&
    (record.writerSessionID === undefined ||
      (typeof record.writerSessionID === "string" && record.writerSessionID.length > 0)) &&
    (record.reason === undefined || typeof record.reason === "string")
  )
}
