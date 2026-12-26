import { resolve as resolvePath } from "node:path"
import type {
  Host,
  Logger,
  RelevantEvent,
  SessionSummary,
  WorktreeRecord,
  WorktreeState,
  WorktreeSummary,
} from "./types.js"

export interface WorktreeManagerHooks {
  /**
   * Called when a session has actually been moved into its worktree. The
   * canonical writer manager uses this to forget a writer that left.
   */
  onActivated?(sessionID: string): Promise<void> | void
  /**
   * Called when the host has no worktree source for this checkout, so
   * isolation is disabled for this process and sessions share the canonical
   * checkout. The writer manager re-enables creation claims.
   */
  onUnavailable?(): void
}

export interface WorktreeManager {
  /** Reconcile persisted worktrees, then consume lifecycle events. */
  start(): Promise<void>
  /** Process one event. Exported for testing and manual reconciliation. */
  handle(event: RelevantEvent): Promise<void>
  /** Create or restore the worktree for a session, then move the session into it. */
  ensure(sessionID: string): Promise<void>
  /** Stop consuming events. Idempotent. */
  stop(): void
}

/** Sanitize a prefix without discarding a meaningful trailing separator. */
function sanitizePrefix(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+/, "")
}

/** Sanitize a value that becomes a directory name. */
function sanitizeName(value: string): string {
  const cleaned = sanitizePrefix(value).replace(/[.-]+$/g, "")
  return cleaned === "." || cleaned === ".." ? "" : cleaned
}

/** Stable worktree name; the session id makes it recoverable without storage. */
export function worktreeName(prefix: string, sessionID: string): string {
  return sanitizeName(`${prefix.trim()}${sessionID.trim()}`) || "session"
}

/** Stable branch name. Git permits slashes, but not empty path segments. */
export function branchName(prefix: string, sessionID: string): string {
  const normalized = `${prefix.trim()}${sessionID.trim()}`
    .toLowerCase()
    .replace(/[^a-z0-9/._-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/\.{2,}/g, ".")
    .replace(/^[/.-]+|[/.-]+$/g, "")
    .slice(0, 200)
    .replace(/[/.-]+$/g, "")
  return normalized || `session-${sessionID.toLowerCase()}`
}

function isOutsideCanonical(host: Host, session: SessionSummary): boolean {
  return Boolean(session.directory && !samePath(session.directory, host.directory))
}

/** Compare checkout paths, tolerating Windows case and trailing separators. */
function samePath(left: string, right: string): boolean {
  const a = resolvePath(left)
  const b = resolvePath(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Whether a worktree directory is named exactly for this session. */
function matchesWorktreeName(directory: string, name: string): boolean {
  const base = directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""
  return process.platform === "win32" ? base.toLowerCase() === name.toLowerCase() : base === name
}

/**
 * How long a completed move is trusted over the host's session lookup. That
 * lookup can still report the previous (canonical) directory when the prompt
 * hook runs right after `session.created`; without this window the hook calls
 * `session.move` again with the directory the session already has, and the
 * host records a second location switch (a duplicate "Moved to" row).
 */
const MOVE_SETTLE_MS = 10_000

/**
 * The host has no worktree source row for this checkout, which happens for
 * non-VCS directories. Retrying cannot help; degrade to shared-checkout
 * coordination instead of failing every prompt.
 */
function isSourceDirectoryNotFound(error: unknown): boolean {
  return String(error).includes("Worktree.SourceDirectoryNotFoundError")
}

export function createWorktreeManager(
  host: Host,
  logger: Logger,
  hooks: WorktreeManagerHooks = {},
): WorktreeManager {
  const controller = new AbortController()
  const records = new Map<string, WorktreeRecord>()
  /** Last handled move target per session, to drop duplicate host events. */
  const lastMove = new Map<string, string | undefined>()
  /** When this manager last completed a move, to ride out a stale lookup. */
  const movedAt = new Map<string, number>()

  let ready: Promise<void> | undefined
  let started = false
  let worktreesUnavailable = false
  let inventoryRefreshed = false
  let queue: Promise<unknown> = Promise.resolve()

  /** Serialize state transitions so create/move/remove cannot interleave. */
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task)
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function ensureReady(): Promise<void> {
    ready ??= initialize()
    return ready
  }

  function stateUnlocked(): WorktreeState {
    return {
      directory: host.directory,
      projectID: host.projectID,
      records: [...records.values()],
    }
  }

  /** Persist the current mapping. In-memory state survives a storage failure. */
  async function persist(): Promise<boolean> {
    try {
      await host.writeWorktreeState(stateUnlocked())
      return true
    } catch (error) {
      logger.error("failed to persist worktree state", { error: String(error) })
      return false
    }
  }

  async function activated(sessionID: string): Promise<void> {
    if (!hooks.onActivated) return
    try {
      await hooks.onActivated(sessionID)
    } catch (error) {
      logger.error("failed to detach moved session from writer coordination", {
        sessionID,
        error: String(error),
      })
    }
  }

  /** Tell the writer manager that isolation is off, so new sessions may claim. */
  function unavailable(): void {
    if (!hooks.onUnavailable) return
    try {
      hooks.onUnavailable()
    } catch (error) {
      logger.error("worktree availability hook failed", { error: String(error) })
    }
  }

  function activeRecord(record: WorktreeRecord): WorktreeRecord {
    const { error: _error, ...rest } = record
    return { ...rest, state: "active", updatedAt: Date.now() }
  }

  /**
   * Re-establish ownership when a session is already in a worktree named for
   * it but the persisted record was lost (plugin state reset, imported state,
   * or a session moved by the host). Only the host's inventory and the
   * session-specific name are trusted, so a manually created directory is
   * never adopted or removed later.
   */
  async function adoptExistingWorktree(sessionID: string, directory: string): Promise<boolean> {
    const expected = worktreeName(host.options.worktrees.namePrefix, sessionID)
    if (!matchesWorktreeName(directory, expected)) return false

    let inventory: readonly WorktreeSummary[]
    try {
      inventory = await host.listWorktrees()
    } catch (error) {
      logger.warn("failed to inspect worktrees while adopting a session", {
        sessionID,
        directory,
        error: String(error),
      })
      return false
    }
    if (!inventory.some((entry) => samePath(entry.directory, directory))) return false

    const now = Date.now()
    records.set(sessionID, {
      sessionID,
      projectID: host.projectID,
      directory,
      createdAt: now,
      updatedAt: now,
      state: "active",
    })
    await persist()
    await activated(sessionID)
    logger.info("adopted existing worktree", {
      sessionID,
      directory,
      reason: "resume",
    })
    return true
  }

  /**
   * Count dirty files without blocking removal when the check is unavailable.
   */
  async function dirtyFileCount(record: WorktreeRecord): Promise<number | undefined> {
    try {
      return await host.countDirtyFiles(record.directory)
    } catch (error) {
      logger.debug("failed to inspect worktree status", {
        sessionID: record.sessionID,
        directory: record.directory,
        error: String(error),
      })
      return undefined
    }
  }

  /**
   * Delete the branch recorded at creation when cleanup is enabled and the
   * branch is merged. Returns `null` when deletion was not attempted.
   */
  async function cleanupBranch(record: WorktreeRecord): Promise<boolean | null> {
    if (!host.options.worktrees.deleteBranches || !record.branch) return null
    try {
      const deleted = await host.deleteBranch({
        directory: host.directory,
        branch: record.branch,
        ...(host.options.worktrees.baseBranch
          ? { baseBranch: host.options.worktrees.baseBranch }
          : {}),
      })
      if (deleted) {
        logger.info("deleted worktree branch", {
          sessionID: record.sessionID,
          branch: record.branch,
        })
      } else {
        logger.debug("worktree branch left in place", {
          sessionID: record.sessionID,
          branch: record.branch,
          reason: "not-merged-or-unavailable",
        })
      }
      return deleted
    } catch (error) {
      logger.warn("failed to delete worktree branch", {
        sessionID: record.sessionID,
        branch: record.branch,
        error: String(error),
      })
      return false
    }
  }

  /**
   * Remove a worktree and its record. A dirty worktree without `forceRemove`
   * leaves a `removing` record behind so startup can retry.
   */
  async function removeRecord(record: WorktreeRecord, why: string): Promise<void> {
    const removing: WorktreeRecord = {
      ...record,
      state: "removing",
      updatedAt: Date.now(),
    }
    records.set(record.sessionID, removing)
    await persist()

    if (!(await host.pathExists(record.directory))) {
      records.delete(record.sessionID)
      await persist()
      const deletedBranch = await cleanupBranch(record)
      logger.info("worktree directory already gone", {
        sessionID: record.sessionID,
        directory: record.directory,
        why,
        createdBranch: record.branch ?? null,
        deletedBranch,
      })
      return
    }

    const dirtyFiles = await dirtyFileCount(record)
    if (dirtyFiles !== undefined && dirtyFiles > 0) {
      if (host.options.worktrees.forceRemove) {
        logger.warn("removing a dirty worktree; uncommitted changes will be discarded", {
          sessionID: record.sessionID,
          directory: record.directory,
          dirtyFiles,
        })
      } else {
        logger.warn("worktree has uncommitted changes; removal may fail", {
          sessionID: record.sessionID,
          directory: record.directory,
          dirtyFiles,
        })
      }
    }

    try {
      await host.removeWorktree({
        projectID: host.projectID,
        directory: record.directory,
        force: host.options.worktrees.forceRemove,
      })
      records.delete(record.sessionID)
      await persist()
      const deletedBranch = await cleanupBranch(record)
      logger.info("worktree removed", {
        sessionID: record.sessionID,
        directory: record.directory,
        why,
        dirtyFiles: dirtyFiles ?? null,
        // The branch recorded at creation time. Operators can rename the
        // branch later, so this is not necessarily the live branch.
        createdBranch: record.branch ?? null,
        deletedBranch,
      })
    } catch (error) {
      const failed: WorktreeRecord = {
        ...removing,
        updatedAt: Date.now(),
        error: String(error),
      }
      records.set(record.sessionID, failed)
      await persist()
      logger.error("failed to remove worktree; will retry at startup", {
        sessionID: record.sessionID,
        directory: record.directory,
        why,
        dirtyFiles: dirtyFiles ?? null,
        error: String(error),
      })
    }
  }

  /** Retry moves for records that already existed and remove orphaned worktrees. */
  async function reconcile(): Promise<{
    moved: number
    removed: number
    dropped: number
  }> {
    let moved = 0
    let removed = 0
    let dropped = 0

    for (const record of [...records.values()]) {
      let session: SessionSummary | undefined
      try {
        session = await host.getSessionAnywhere(record.sessionID)
      } catch (error) {
        // Never delete a worktree because a lookup failed. The record is
        // retried at the next startup or prompt.
        logger.error("failed to look up worktree session; leaving record untouched", {
          sessionID: record.sessionID,
          directory: record.directory,
          error: String(error),
        })
        continue
      }

      if (!session) {
        await removeRecord(record, "session-missing")
        removed += 1
        continue
      }

      if (record.state === "removing") {
        await removeRecord(record, "retry-removal")
        removed += 1
        continue
      }

      if (!(await host.pathExists(record.directory))) {
        records.delete(record.sessionID)
        await persist()
        logger.warn("recorded worktree directory is missing; dropped record", {
          sessionID: record.sessionID,
          directory: record.directory,
          sessionDirectory: session.directory ?? null,
          recovery: "recreated on the next prompt",
        })
        dropped += 1
        continue
      }

      const sessionAtRecord = Boolean(session.directory && samePath(session.directory, record.directory))
      if (sessionAtRecord) {
        if (record.state !== "active") {
          records.set(record.sessionID, activeRecord(record))
          await persist()
          logger.debug("worktree record activated at startup", {
            sessionID: record.sessionID,
            directory: record.directory,
            previousState: record.state,
          })
        }
        // Also reconcile a stale canonical writer after a restart.
        await activated(record.sessionID)
        continue
      }

      const sessionAtCanonical = !session.directory || samePath(session.directory, host.directory)
      const sessionDirectoryExists = session.directory
        ? await host.pathExists(session.directory)
        : true

      // Pending moves, sessions back in the canonical checkout, and sessions
      // whose current directory disappeared are restored. A session in another
      // existing worktree is left where the user put it: drop the orphaned
      // record without deleting that worktree or its uncommitted files.
      if (record.state === "pending-move" || sessionAtCanonical || !sessionDirectoryExists) {
        try {
          await host.moveSession({
            sessionID: record.sessionID,
            directory: record.directory,
          })
          records.set(record.sessionID, activeRecord(record))
          await persist()
          await activated(record.sessionID)
          logger.info("completed worktree move", {
            sessionID: record.sessionID,
            directory: record.directory,
          })
          moved += 1
        } catch (error) {
          const failed: WorktreeRecord = {
            ...record,
            updatedAt: Date.now(),
            error: String(error),
          }
          records.set(record.sessionID, failed)
          await persist()
          logger.error("failed to complete worktree move", {
            sessionID: record.sessionID,
            directory: record.directory,
            error: String(error),
          })
        }
        continue
      }

      records.delete(record.sessionID)
      await persist()
      logger.warn("recorded worktree no longer owns its session; dropping record and leaving the worktree", {
        sessionID: record.sessionID,
        directory: record.directory,
        sessionDirectory: session.directory ?? null,
      })
      dropped += 1
    }

    return { moved, removed, dropped }
  }

  /**
   * Recover worktrees whose state document was lost. The name prefix and
   * session id are enough to re-establish ownership when the session agrees.
   */
  async function adopt(
    discovered: readonly WorktreeSummary[],
  ): Promise<{ adopted: number; skipped: Record<string, number> }> {
    const prefix = sanitizePrefix(host.options.worktrees.namePrefix.trim())
    if (!prefix) {
      logger.debug("worktree adoption skipped", { reason: "empty-name-prefix" })
      return { adopted: 0, skipped: {} }
    }

    const known = [...records.values()].map((record) => record.directory)
    const skipped: Record<string, number> = {}
    const skip = (reason: string): void => {
      skipped[reason] = (skipped[reason] ?? 0) + 1
    }
    let adopted = 0

    for (const entry of discovered) {
      if (samePath(entry.directory, host.directory)) {
        skip("canonical")
        continue
      }
      if (known.some((directory) => samePath(directory, entry.directory))) {
        skip("known")
        continue
      }
      if (!(await host.pathExists(entry.directory))) {
        skip("missing-directory")
        continue
      }

      const base = entry.directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""
      if (!base.startsWith(prefix)) {
        skip("prefix-mismatch")
        continue
      }

      const sessionID = base.slice(prefix.length)
      if (!sessionID) {
        skip("empty-session-id")
        continue
      }
      if (records.has(sessionID)) {
        skip("record-exists")
        continue
      }

      let session: SessionSummary | undefined
      try {
        session = await host.getSessionAnywhere(sessionID)
      } catch (error) {
        logger.warn("failed to inspect an existing worktree; skipping adoption", {
          sessionID,
          directory: entry.directory,
          error: String(error),
        })
        skip("lookup-failed")
        continue
      }
      if (!session) {
        skip("session-missing")
        continue
      }
      if (session.parentID) {
        skip("child-session")
        continue
      }
      if (session.archived) {
        skip("archived-session")
        continue
      }
      const sessionAtEntry = Boolean(session.directory && samePath(session.directory, entry.directory))
      const sessionAtCanonical = Boolean(session.directory && samePath(session.directory, host.directory))
      if (session.directory && !sessionAtEntry && !sessionAtCanonical) {
        skip("session-elsewhere")
        continue
      }

      const state = sessionAtEntry ? "active" : "pending-move"
      records.set(sessionID, {
        sessionID,
        projectID: host.projectID,
        directory: entry.directory,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        state,
      })
      adopted += 1
      await persist()
      logger.info("adopted existing worktree", {
        sessionID,
        directory: entry.directory,
        state,
      })

      if (state === "pending-move") {
        try {
          await ensureUnlocked(sessionID)
        } catch (error) {
          logger.error("failed to move a session into an adopted worktree", {
            sessionID,
            directory: entry.directory,
            error: String(error),
          })
        }
      } else {
        await activated(sessionID)
      }
    }

    // Routine skips (records we already know, the canonical checkout, and
    // worktrees belonging to another project's prefix) happen on every start.
    // Only surface adoption decisions that an operator may need to act on.
    const routine = new Set(["known", "canonical", "prefix-mismatch"])
    const noteworthy = Object.keys(skipped).filter((reason) => !routine.has(reason))
    if (adopted > 0 || noteworthy.length > 0) {
      logger.debug("worktree adoption", {
        discovered: discovered.length,
        adopted,
        skipped,
      })
    }
    return { adopted, skipped }
  }

  async function ensureUnlocked(sessionID: string): Promise<void> {
    if (worktreesUnavailable) {
      logger.debug("ensure skipped", { sessionID, reason: "worktrees-unavailable" })
      return
    }
    const ensureStartedAt = Date.now()

    let session: SessionSummary | undefined
    try {
      session = await host.getSessionAnywhere(sessionID)
    } catch (error) {
      throw new Error(`Failed to look up session ${sessionID} for worktree isolation: ${String(error)}`)
    }
    if (!session) {
      throw new Error(`Unknown session ${sessionID}; cannot create a worktree.`)
    }
    if (session.parentID || session.archived) {
      logger.debug("ensure skipped", {
        sessionID,
        reason: session.parentID ? "child-session" : "archived-session",
        ...(session.parentID ? { parentID: session.parentID } : {}),
      })
      return
    }

    let record = records.get(sessionID)
    const sessionOutside = isOutsideCanonical(host, session)

    // A session that is already outside the canonical checkout and has no
    // record was moved manually or lost its record. Adopt it only when its
    // directory matches the worktree name for this session; otherwise leave it
    // alone. A session whose directory no longer exists is repaired instead of
    // being left with a missing working directory.
    if (!record && sessionOutside) {
      const exists = session.directory ? await host.pathExists(session.directory) : true
      if (session.directory && !exists) {
        logger.warn("session directory is missing; recreating its worktree", {
          sessionID,
          directory: session.directory,
        })
      } else if (session.directory && (await adoptExistingWorktree(sessionID, session.directory))) {
        return
      } else {
        logger.debug("ensure skipped", {
          sessionID,
          reason: "outside-canonical",
          directory: session.directory ?? null,
        })
        return
      }
    }

    if (record?.state === "removing") {
      const pendingRemoval = record
      logger.debug("resolving pending worktree removal", {
        sessionID,
        directory: pendingRemoval.directory,
      })
      if (await host.pathExists(pendingRemoval.directory)) {
        await removeRecord(pendingRemoval, "restart-removal")
      } else {
        records.delete(sessionID)
        await persist()
      }
      if (records.has(sessionID)) {
        throw new Error(
          `Worktree ${pendingRemoval.directory} for session ${sessionID} is still being removed; ` +
            "resolve the removal before continuing.",
        )
      }
      record = undefined
    }

    if (record && (await host.pathExists(record.directory))) {
      const sessionAtRecord = Boolean(session.directory && samePath(session.directory, record.directory))

      // Steady state: no work to do, and no need to rewrite storage on every
      // prompt.
      if (record.state === "active" && sessionAtRecord) {
        logger.debug("ensure steady", { sessionID, directory: record.directory })
        return
      }

      const sessionAtCanonical = !session.directory || samePath(session.directory, host.directory)
      const sessionDirectoryExists = session.directory
        ? await host.pathExists(session.directory)
        : true

      // An active record whose session sits in another existing worktree was
      // moved by the user. Leave it there; startup reconciliation will drop the
      // orphaned record without deleting that worktree.
      if (
        record.state === "active" &&
        session.directory &&
        !sessionAtRecord &&
        !sessionAtCanonical &&
        sessionDirectoryExists
      ) {
        logger.warn("session is outside its recorded worktree; leaving it there", {
          sessionID,
          directory: record.directory,
          sessionDirectory: session.directory,
        })
        return
      }

      // A lookup can lag the move that just happened: the first prompt's
      // ensure would then move the session to where it already is, which the
      // host records as a second location switch. Trust our own recent move
      // for a short settling window instead of issuing a no-op move.
      const activatedAt = movedAt.get(sessionID)
      if (
        record.state === "active" &&
        sessionAtCanonical &&
        activatedAt !== undefined &&
        Date.now() - activatedAt < MOVE_SETTLE_MS
      ) {
        logger.debug("ensure skipped", {
          sessionID,
          reason: "session-move-not-visible",
          directory: record.directory,
        })
        return
      }

      const previousDirectory = session.directory ?? null
      if (!sessionAtRecord) {
        logger.debug("moving session into recorded worktree", {
          sessionID,
          directory: record.directory,
          from: previousDirectory,
        })
        try {
          await host.moveSession({ sessionID, directory: record.directory })
          movedAt.set(sessionID, Date.now())
        } catch (error) {
          const failed: WorktreeRecord = {
            ...record,
            updatedAt: Date.now(),
            error: String(error),
          }
          records.set(sessionID, failed)
          await persist()
          throw new Error(
            `Failed to move session ${sessionID} into worktree ${record.directory}: ${String(error)}`,
          )
        }
      }

      const wasActive = record.state === "active"
      records.set(sessionID, activeRecord(record))
      await persist()
      if (!wasActive || !sessionAtRecord) {
        logger.debug("moved session into existing worktree", {
          sessionID,
          directory: record.directory,
          previousDirectory,
          wasActive,
        })
        await activated(sessionID)
      }
      return
    }

    if (record) {
      records.delete(sessionID)
      await persist()
      logger.warn("recorded worktree directory is missing; creating a new one", {
        sessionID,
        directory: record.directory,
      })
    }

    const name = worktreeName(host.options.worktrees.namePrefix, sessionID)
    logger.debug("creating worktree", {
      sessionID,
      name,
      baseBranch: host.options.worktrees.baseBranch ?? null,
    })
    const createStartedAt = Date.now()
    let created: { directory: string }
    try {
      created = await host.createWorktree({
        projectID: host.projectID,
        name,
        ...(host.options.worktrees.baseBranch
          ? { baseBranch: host.options.worktrees.baseBranch }
          : {}),
      })
    } catch (error) {
      if (isSourceDirectoryNotFound(error)) {
        worktreesUnavailable = true
        unavailable()
        logger.error(
          "worktree isolation unavailable: the host has no worktree source for this checkout; " +
            "sessions will share the canonical checkout",
          {
            sessionID,
            directory: host.directory,
            error: String(error),
          },
        )
        return
      }
      throw new Error(`Failed to create worktree ${name} for session ${sessionID}: ${String(error)}`)
    }
    const createMs = Date.now() - createStartedAt

    logger.debug("worktree created", {
      sessionID,
      directory: created.directory,
      createMs,
    })

    // Record the worktree before branch creation so a crash cannot leave an
    // untracked checkout behind.
    let pending: WorktreeRecord = {
      sessionID,
      projectID: host.projectID,
      directory: created.directory,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      state: "pending-move",
    }
    records.set(sessionID, pending)
    await persist()

    let branch: string | undefined
    if (host.options.worktrees.createBranch) {
      const candidate = branchName(host.options.worktrees.branchPrefix, sessionID)
      const fallback = `${candidate}-${sessionID.slice(-6)}`
      try {
        await host.createBranch(created.directory, candidate)
        branch = candidate
        logger.debug("branch attached", {
          sessionID,
          directory: created.directory,
          branch: candidate,
        })
      } catch (firstError) {
        try {
          await host.createBranch(created.directory, fallback)
          branch = fallback
          logger.debug("branch attached with fallback name", {
            sessionID,
            directory: created.directory,
            branch: fallback,
            candidate,
          })
        } catch (secondError) {
          logger.warn("failed to attach a branch; worktree stays detached", {
            sessionID,
            directory: created.directory,
            candidate,
            firstError: String(firstError),
            secondError: String(secondError),
          })
        }
      }
    }

    if (branch) {
      pending = { ...pending, branch, updatedAt: Date.now() }
      records.set(sessionID, pending)
      await persist()
    }

    if (host.options.worktrees.copyFiles.length > 0) {
      try {
        const result = await host.copyFiles({
          destinationDirectory: created.directory,
          patterns: host.options.worktrees.copyFiles,
        })
        if (result.copied > 0) {
          logger.info("copied local files into worktree", {
            sessionID,
            directory: created.directory,
            copied: result.copied,
          })
        }
        if (result.missing.length > 0) {
          logger.warn("copy patterns matched no files", {
            sessionID,
            directory: created.directory,
            patterns: result.missing,
          })
        }
        if (result.invalid.length > 0) {
          logger.warn("ignored invalid copy patterns", {
            sessionID,
            directory: created.directory,
            patterns: result.invalid,
          })
        }
        for (const failure of result.failed) {
          logger.warn("failed to copy a local file into the worktree", {
            sessionID,
            directory: created.directory,
            path: failure.path,
            error: failure.error,
          })
        }
        logger.debug("worktree copy complete", {
          sessionID,
          directory: created.directory,
          copied: result.copied,
          missing: result.missing.length,
          invalid: result.invalid.length,
          failed: result.failed.length,
        })
      } catch (error) {
        // Copying local config is auxiliary; the worktree is still usable.
        logger.warn("failed to copy local files into the worktree", {
          sessionID,
          directory: created.directory,
          error: String(error),
        })
      }
    }

    const moveStartedAt = Date.now()
    try {
      await host.moveSession({ sessionID, directory: created.directory })
      movedAt.set(sessionID, Date.now())
    } catch (error) {
      const failed: WorktreeRecord = {
        ...pending,
        updatedAt: Date.now(),
        error: String(error),
      }
      records.set(sessionID, failed)
      await persist()
      logger.error("failed to move session into its worktree", {
        sessionID,
        directory: created.directory,
        error: String(error),
      })
      throw new Error(
        `Failed to move session ${sessionID} into worktree ${created.directory}: ${String(error)}`,
      )
    }
    const moveMs = Date.now() - moveStartedAt

    const active = activeRecord(pending)
    records.set(sessionID, active)
    await persist()
    await activated(sessionID)
    logger.info("session moved to worktree", {
      sessionID,
      directory: created.directory,
      branch: branch ?? null,
      createMs,
      moveMs,
      totalMs: Date.now() - ensureStartedAt,
    })
  }

  async function initialize(): Promise<void> {
    const startedAt = Date.now()
    const supported = await host.supportsWorktrees()
    if (!supported) {
      worktreesUnavailable = true
      unavailable()
      logger.warn(
        "worktrees disabled: canonical checkout is not a Git work tree; using shared-checkout writer coordination",
        { directory: host.directory },
      )
      return
    }

    try {
      const stored = await host.readWorktreeState()
      if (stored) {
        if (stored.directory !== host.directory || stored.projectID !== host.projectID) {
          logger.warn("ignoring worktree state for another checkout", {
            storedDirectory: stored.directory,
            directory: host.directory,
          })
        } else {
          for (const record of stored.records) records.set(record.sessionID, record)
        }
      }
    } catch (error) {
      logger.error("failed to read worktree state", { error: String(error) })
    }

    let discovered: readonly WorktreeSummary[] = []
    try {
      discovered = await host.listWorktrees()
    } catch (error) {
      logger.warn("failed to list worktrees", { error: String(error) })
    }

    const summary = await reconcile()
    const adoption = await adopt(discovered)

    // One startup summary instead of a line per record and per phase. Active
    // records are the normal case; the counts make a stuck pending/removing
    // record visible without flooding the log on every reload.
    let active = 0
    let pending = 0
    let removing = 0
    for (const record of records.values()) {
      if (record.state === "active") active += 1
      else if (record.state === "pending-move") pending += 1
      else removing += 1
    }
    logger.debug("worktree reconciliation complete", {
      records: records.size,
      active,
      pending,
      removing,
      ...summary,
      discovered: discovered.length,
      adopted: adoption.adopted,
      skipped: adoption.skipped,
      durationMs: Date.now() - startedAt,
    })

    if (!host.options.worktrees.seedOnStart) return

    let sessions: readonly SessionSummary[] = []
    try {
      sessions = await host.listSessions()
    } catch (error) {
      logger.error("failed to list sessions while seeding worktrees", {
        error: String(error),
      })
      return
    }

    for (const session of sessions) {
      if (session.parentID || session.archived) continue
      try {
        await ensureUnlocked(session.sessionID)
      } catch (error) {
        logger.error("failed to seed worktree", {
          sessionID: session.sessionID,
          error: String(error),
        })
      }
    }
  }

  /**
   * Reconcile the host's saved inventory once, on the first prompt. Doing it
   * during setup would wait on the host activation that is running this
   * plugin; by prompt time activation is complete. Stale rows for directories
   * that no longer exist confuse the host's own worktree tools, and
   * rediscovered directories make later adoption possible.
   */
  async function refreshInventoryOnceUnlocked(): Promise<void> {
    if (inventoryRefreshed) return
    inventoryRefreshed = true
    try {
      const before = await host.listWorktrees()
      await host.refreshWorktrees()
      const after = await host.listWorktrees()
      const beforeSet = new Set(before.map((entry) => entry.directory))
      const afterSet = new Set(after.map((entry) => entry.directory))
      let pruned = 0
      let discovered = 0
      for (const directory of beforeSet) if (!afterSet.has(directory)) pruned += 1
      for (const directory of afterSet) if (!beforeSet.has(directory)) discovered += 1
      if (pruned > 0 || discovered > 0) {
        logger.debug("worktree inventory refreshed", {
          before: before.length,
          after: after.length,
          pruned,
          discovered,
        })
      }
    } catch (error) {
      logger.warn("failed to refresh worktree inventory", { error: String(error) })
    }
  }

  async function ensure(sessionID: string): Promise<void> {
    await ensureReady()
    await serialize(async () => {
      await refreshInventoryOnceUnlocked()
      await ensureUnlocked(sessionID)
    })
  }

  async function handle(event: RelevantEvent): Promise<void> {
    await ensureReady()

    if (event.type === "worktree.updated") {
      if (event.data.projectID && event.data.projectID !== host.projectID) return
      await serialize(async () => {
        let changed = false
        for (const record of [...records.values()]) {
          if (record.state === "removing") continue
          if (await host.pathExists(record.directory)) continue
          records.delete(record.sessionID)
          changed = true
          logger.warn("recorded worktree directory is missing; dropped record", {
            sessionID: record.sessionID,
            directory: record.directory,
            recovery: "recreated on the next prompt",
          })
        }
        if (changed) await persist()
      })
      return
    }

    if (event.type === "session.created") {
      if (event.data.projectID && event.data.projectID !== host.projectID) return
      const directory = event.data.location?.directory
      if (directory && directory !== host.directory) {
        logger.debug("worktree session.created", {
          sessionID: event.data.sessionID,
          directory,
          action: "skip",
          reason: "outside-canonical",
        })
        return
      }
      if (event.data.parentID) {
        logger.debug("worktree session.created", {
          sessionID: event.data.sessionID,
          parentID: event.data.parentID,
          action: "skip",
          reason: "child-session",
        })
        return
      }
      logger.debug("worktree session.created", {
        sessionID: event.data.sessionID,
        action: "ensure",
      })
      await ensure(event.data.sessionID)
      return
    }

    if (event.type === "session.deleted") {
      await serialize(async () => {
        lastMove.delete(event.data.sessionID)
        movedAt.delete(event.data.sessionID)
        const record = records.get(event.data.sessionID)
        logger.debug("worktree session.deleted", {
          sessionID: event.data.sessionID,
          action: record ? "remove" : "ignore",
          ...(record ? { directory: record.directory, state: record.state } : {}),
        })
        if (record) await removeRecord(record, "session-deleted")
      })
      return
    }

    let repair: string | undefined
    await serialize(async () => {
      if (event.data.projectID && event.data.projectID !== host.projectID) return
      const sessionID = event.data.sessionID
      const directory = event.data.location?.directory
      // The host emits the same move more than once; handle it only once.
      if (lastMove.has(sessionID) && lastMove.get(sessionID) === directory) {
        return
      }
      lastMove.set(sessionID, directory)
      let record = records.get(sessionID)

      // A move to a directory that no longer exists leaves the session without
      // a working directory and may prevent the plugin from loading at that
      // location. Repair after releasing the event lock.
      if (directory && !samePath(directory, host.directory) && !(await host.pathExists(directory))) {
        logger.warn("session moved to a missing directory; repairing", {
          sessionID,
          directory,
        })
        repair = sessionID
        return
      }

      // A move into a correctly named worktree whose record was lost (plugin
      // state reset, import, or a host-driven resume) is adopted rather than
      // treated as a manual location. Unknown directories stay untouched.
      if (!record && directory && !samePath(directory, host.directory)) {
        const adopted = await adoptExistingWorktree(sessionID, directory)
        logger.debug("worktree session.moved", {
          sessionID,
          directory,
          recordedDirectory: null,
          state: null,
          action: adopted ? "adopt" : "ignore",
        })
        return
      }

      const action =
        !record || record.state === "removing" || !directory || !samePath(directory, record.directory)
          ? "ignore"
          : record.state === "active"
            ? "confirm"
            : "activate"
      logger.debug("worktree session.moved", {
        sessionID,
        directory: directory ?? null,
        recordedDirectory: record?.directory ?? null,
        state: record?.state ?? null,
        action,
      })
      if (!record || record.state === "removing") return
      if (!directory || !samePath(directory, record.directory)) return
      if (record.state === "active") return
      records.set(record.sessionID, activeRecord(record))
      await persist()
      await activated(record.sessionID)
    })

    if (repair) {
      try {
        await ensure(repair)
      } catch (error) {
        logger.warn("failed to repair a missing session directory", {
          sessionID: repair,
          error: String(error),
        })
      }
    }
  }

  async function start(): Promise<void> {
    await ensureReady()
    if (started) return
    started = true

    void (async () => {
      try {
        for await (const event of host.subscribeEvents(controller.signal)) {
          try {
            await handle(event)
          } catch (error) {
            logger.error("failed to handle worktree event", {
              type: event.type,
              error: String(error),
            })
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          logger.error("worktree event stream ended", { error: String(error) })
        }
      }
    })()
  }

  return {
    start,
    handle,
    ensure,
    stop: () => controller.abort(),
  }
}
