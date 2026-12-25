import { classifyTool } from "./guard.js"
import type {
  Host,
  Logger,
  RelevantEvent,
  SessionSummary,
  WriterRecord,
  WriterStatus,
} from "./types.js"

export const WRITER_TOOL = "writer"

export interface Manager {
  /** Reconcile persisted state, then consume the event stream in the background. */
  start(): Promise<void>
  /** Process one event. Exported for direct testing and manual reconciliation. */
  handle(event: RelevantEvent): Promise<void>
  /** Stop consuming events. Idempotent. */
  stop(): void
  /** Current writer and this session's role. */
  status(sessionID: string): Promise<WriterStatus>
  /** Make `sessionID` the writer. Any live top-level session may claim. */
  claim(sessionID: string, reason?: string): Promise<WriterStatus>
  /** Clear the writer. Only the current writer may release. */
  release(sessionID: string): Promise<WriterStatus>
  /** Forget a session that left the canonical checkout, promoting if it was the writer. */
  detach(sessionID: string): Promise<void>
  /** Whether this session (or an ancestor) is the writer. */
  isWriter(sessionID: string): Promise<boolean>
  /** Guard counters since setup, summarized in the `stopped` log line. */
  stats(): GuardStats
  /** Throw when a read-only session attempts a mutating tool call. */
  guard(input: { sessionID: string; tool: string; input: unknown }): Promise<void>
}

/** Guard decision totals since setup, broken down by tool. */
export interface GuardStats {
  readonly checked: number
  readonly writer: number
  readonly writerTool: number
  readonly outsideCheckout: number
  readonly readerAllowed: number
  readonly blocked: number
  readonly warned: number
  readonly byTool: Readonly<Record<string, { readonly allowed: number; readonly blocked: number }>>
}

export interface ManagerHooks {
  /**
   * Whether a newly created top-level session may claim the writer. A
   * function is evaluated per event so a runtime worktree failure can
   * re-enable claims. Defaults to `true`.
   */
  readonly claimOnCreate?: boolean | (() => boolean)
}

function isTopLevel(session: SessionSummary): boolean {
  return !session.parentID
}

/** Sessions that can own the writer role. Archived sessions are inactive. */
function isEligible(session: SessionSummary): boolean {
  return isTopLevel(session) && !session.archived
}

export function createManager(host: Host, logger: Logger, hooks: ManagerHooks = {}): Manager {
  const controller = new AbortController()
  const sessions = new Map<string, SessionSummary>()
  /** `null` means "known top-level"; a missing entry means "not fetched yet". */
  const parents = new Map<string, string | null>()
  /** Last handled move target per session, to drop duplicate host events. */
  const lastMove = new Map<string, string | undefined>()
  const allowsCreateClaim =
    typeof hooks.claimOnCreate === "function"
      ? hooks.claimOnCreate
      : () => hooks.claimOnCreate !== false

  let record: WriterRecord | undefined
  let ready: Promise<void> | undefined
  let started = false
  let queue: Promise<unknown> = Promise.resolve()
  let checked = 0
  let writerAllowed = 0
  let writerToolAllowed = 0
  let outsideCheckoutAllowed = 0
  let readerAllowed = 0
  let blocked = 0
  let warned = 0
  const byTool = new Map<string, { allowed: number; blocked: number }>()
  function count(tool: string, kind: "allowed" | "blocked"): void {
    const entry = byTool.get(tool) ?? { allowed: 0, blocked: 0 }
    entry[kind] += 1
    byTool.set(tool, entry)
  }
  function guardStats(): GuardStats {
    return {
      checked,
      writer: writerAllowed,
      writerTool: writerToolAllowed,
      outsideCheckout: outsideCheckoutAllowed,
      readerAllowed,
      blocked,
      warned,
      byTool: Object.fromEntries(byTool),
    }
  }

  /** Serialize state transitions so two claims or events cannot interleave. */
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

  function cacheSession(session: SessionSummary): void {
    if (session.directory && session.directory !== host.directory) return
    sessions.set(session.sessionID, session)
    parents.set(session.sessionID, session.parentID ?? null)
  }

  async function refreshSessions(): Promise<void> {
    const list = await host.listSessions()
    sessions.clear()
    for (const session of list) cacheSession(session)
  }

  async function liveSession(sessionID: string): Promise<SessionSummary | undefined> {
    const cached = sessions.get(sessionID)
    if (cached) return cached

    const fetched = await host.getSession(sessionID)
    if (!fetched) return undefined
    if (fetched.directory && fetched.directory !== host.directory) return undefined
    cacheSession(fetched)
    return fetched
  }

  async function parentOf(sessionID: string): Promise<string | undefined> {
    const cached = parents.get(sessionID)
    if (cached !== undefined) return cached ?? undefined

    const session = await liveSession(sessionID)
    if (!session) return undefined
    parents.set(session.sessionID, session.parentID ?? null)
    return session.parentID
  }

  function pickCandidate(exclude?: string): SessionSummary | undefined {
    return [...sessions.values()]
      .filter((session) => isEligible(session) && session.sessionID !== exclude)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
  }

  /**
   * A session in another checkout/worktree is isolated by its location. This
   * also protects Model A if the host invokes the canonical plugin's tool hook
   * for a session that has moved.
   */
  async function isOutsideManagedCheckout(sessionID: string): Promise<boolean> {
    const cached = sessions.get(sessionID)
    if (cached) return Boolean(cached.directory && cached.directory !== host.directory)

    try {
      const session = await host.getSessionAnywhere(sessionID)
      if (!session) return false
      if (session.directory && session.directory !== host.directory) return true
      cacheSession(session)
      return false
    } catch (error) {
      logger.error("failed to locate session for guard", { sessionID, error: String(error) })
      return false
    }
  }

  async function isWriterUnlocked(sessionID: string): Promise<boolean> {
    const writer = record?.writerSessionID
    if (!writer) return false
    if (writer === sessionID) return true

    let current: string | undefined = sessionID
    for (let depth = 0; depth < 16; depth += 1) {
      const parent = await parentOf(current)
      if (!parent) return false
      if (parent === writer) return true
      current = parent
    }
    return false
  }

  function statusUnlocked(sessionID: string): Promise<WriterStatus> {
    return isWriterUnlocked(sessionID).then((isWriter) => ({
      directory: host.directory,
      sessionID,
      ...(record?.writerSessionID ? { writerSessionID: record.writerSessionID } : {}),
      isWriter,
      ...(record?.reason ? { reason: record.reason } : {}),
    }))
  }

  /** Persist a record, keeping the in-memory role even if durable storage fails. */
  async function safeWrite(next: WriterRecord): Promise<boolean> {
    record = next
    try {
      await host.writeRecord(next)
      return true
    } catch (error) {
      logger.error("failed to persist writer record", {
        error: String(error),
        reason: next.reason,
        sessionID: next.writerSessionID,
      })
      return false
    }
  }

  /**
   * Persist a record and surface storage failures to the caller. Claims and
   * releases must be durable so other sessions and restarts observe them.
   */
  async function durableWrite(next: WriterRecord): Promise<void> {
    record = next
    await host.writeRecord(next)
  }

  async function initialize(): Promise<void> {
    try {
      const stored = await host.readRecord()
      if (stored && stored.directory !== host.directory) {
        logger.warn("ignoring writer record for another checkout", {
          storedDirectory: stored.directory,
          directory: host.directory,
        })
        record = undefined
      } else {
        // The checkout-scoped key can outlive a host project ID change for the
        // same directory; adopt it under the current project ID in memory.
        record =
          stored && stored.projectID !== host.projectID
            ? { ...stored, projectID: host.projectID }
            : stored
      }
      logger.debug("writer state", {
        found: stored !== undefined,
        loaded: record !== undefined,
        hasWriter: Boolean(record?.writerSessionID),
        writerSessionID: stored?.writerSessionID ?? null,
        reason: stored?.reason ?? null,
      })
    } catch (error) {
      logger.error("failed to read writer record", { error: String(error) })
      record = undefined
    }

    let sessionsLoaded = false
    try {
      await refreshSessions()
      sessionsLoaded = true
      logger.debug("session inventory", {
        sessions: sessions.size,
        eligible: [...sessions.values()].filter((session) => isEligible(session)).length,
      })
    } catch (error) {
      logger.error("failed to list sessions", { error: String(error) })
    }

    // Do not clear or replace a recorded writer when the session list is
    // unavailable; that could create a second writer during an API outage.
    if (!sessionsLoaded) {
      logger.warn("session list unavailable; keeping writer state unchanged")
      return
    }

    if (record?.writerSessionID) {
      const storedWriter = record.writerSessionID
      const storedSession = sessions.get(storedWriter)
      if (storedSession && isEligible(storedSession)) {
        logger.info("writer restored", { sessionID: storedWriter })
        return
      }
      logger.info("stored writer is no longer available", { sessionID: storedWriter })
      await safeWrite({
        directory: host.directory,
        projectID: host.projectID,
        updatedAt: Date.now(),
        reason: "writer-missing",
      })
    }

    const pinned = host.options.writerSessionID
    const pinnedSession = pinned ? sessions.get(pinned) : undefined
    if (pinned && pinnedSession && isEligible(pinnedSession)) {
      await safeWrite({
        directory: host.directory,
        projectID: host.projectID,
        writerSessionID: pinned,
        updatedAt: Date.now(),
        reason: "option",
      })
      logger.info("writer pinned by options", { sessionID: pinned })
      return
    }

    // An existing record without a writer means the last writer released on
    // purpose. Respect that until a new session is created or someone claims.
    if (record && !record.writerSessionID && record.reason === "release") {
      logger.info("writer explicitly released; no writer active")
      return
    }

    if (!host.options.autoClaim) {
      logger.info("no writer recorded and autoClaim is disabled")
      return
    }

    const candidate = pickCandidate()
    if (!candidate) {
      // In worktree mode every top-level session may be outside the canonical
      // checkout; "no session" would be misleading. This is a normal state.
      logger.debug("no canonical session available to claim writer")
      return
    }

    const persisted = await safeWrite({
      directory: host.directory,
      projectID: host.projectID,
      writerSessionID: candidate.sessionID,
      updatedAt: Date.now(),
      reason: "auto",
    })
    if (persisted) {
      logger.info("writer auto-claimed", {
        sessionID: candidate.sessionID,
        updatedAt: candidate.updatedAt,
      })
    }
  }

  async function claimUnlocked(sessionID: string, reason?: string): Promise<WriterStatus> {
    const session = await liveSession(sessionID)
    if (!session) throw new Error(`Unknown session ${sessionID}; cannot claim writer.`)
    if (!isTopLevel(session)) {
      throw new Error("Only top-level sessions can become the writer.")
    }
    if (session.archived) {
      throw new Error("Archived sessions cannot become the writer.")
    }

    const previous = record?.writerSessionID
    await durableWrite({
      directory: host.directory,
      projectID: host.projectID,
      writerSessionID: sessionID,
      updatedAt: Date.now(),
      reason: reason?.trim() || "claim",
    })
    logger.info("writer claimed", { sessionID, previous })
    return statusUnlocked(sessionID)
  }

  async function claim(sessionID: string, reason?: string): Promise<WriterStatus> {
    await ensureReady()
    return serialize(() => claimUnlocked(sessionID, reason))
  }

  async function release(sessionID: string): Promise<WriterStatus> {
    await ensureReady()
    return serialize(async () => {
      if (record?.writerSessionID !== sessionID) {
        throw new Error("Only the current writer can release the checkout.")
      }
      await durableWrite({
        directory: host.directory,
        projectID: host.projectID,
        updatedAt: Date.now(),
        reason: "release",
      })
      logger.info("writer released", { sessionID })
      return statusUnlocked(sessionID)
    })
  }

  /**
   * A session that moved to a worktree no longer participates in canonical
   * writer coordination. If it owned the role, clear it and promote a session
   * that stayed behind.
   */
  async function detach(sessionID: string): Promise<void> {
    await ensureReady()
    await serialize(async () => {
      sessions.delete(sessionID)
      parents.delete(sessionID)

      // Most detach calls come from worktree reconciliation for sessions that
      // were never the writer. That is the normal steady state, so stay quiet.
      if (record?.writerSessionID !== sessionID) return

      await safeWrite({
        directory: host.directory,
        projectID: host.projectID,
        updatedAt: Date.now(),
        reason: "writer-moved",
      })
      logger.info("writer session left the canonical checkout", { sessionID })

      if (!host.options.autoPromote) return

      try {
        await refreshSessions()
      } catch (error) {
        logger.error("failed to list sessions while promoting after a move", {
          error: String(error),
        })
        return
      }

      const next = pickCandidate(sessionID)
      if (!next) {
        logger.info("no top-level session available to promote after a move")
        return
      }

      const persisted = await safeWrite({
        directory: host.directory,
        projectID: host.projectID,
        writerSessionID: next.sessionID,
        updatedAt: Date.now(),
        reason: "promote",
      })
      if (persisted) {
        logger.info("promoted writer after a move", {
          sessionID: next.sessionID,
          previous: sessionID,
        })
      }
    })
  }

  /** Whether the recorded writer still exists and may own the role. */
  async function writerIsLive(): Promise<boolean> {
    const writer = record?.writerSessionID
    if (!writer) return false

    try {
      // Strict lookup: an API failure must not look like a deleted writer.
      const session = await host.getSessionAnywhere(writer)
      if (!session) return false
      if (session.directory && session.directory !== host.directory) return false
      return isEligible(session)
    } catch (error) {
      // Fail closed: never hand the role to a second session when the check
      // itself fails.
      logger.error("failed to check recorded writer", { error: String(error), sessionID: writer })
      return true
    }
  }

  async function handleCreated(event: Extract<RelevantEvent, { type: "session.created" }>): Promise<void> {
    const data = event.data
    if (data.location?.directory && data.location.directory !== host.directory) {
      logger.debug("skipping session outside managed checkout", {
        sessionID: data.sessionID,
        directory: data.location.directory,
      })
      return
    }

    cacheSession({
      sessionID: data.sessionID,
      ...(data.parentID ? { parentID: data.parentID } : {}),
      ...(data.location?.directory ? { directory: data.location.directory } : {}),
      ...(data.title ? { title: data.title } : {}),
    })

    if (data.parentID) {
      logger.debug("skipping child session", {
        sessionID: data.sessionID,
        parentID: data.parentID,
      })
      return
    }
    // A session that is about to move into a worktree must not take the
    // canonical writer role: it would release it moments later and trigger a
    // promotion scan that can never find a candidate.
    if (!allowsCreateClaim()) {
      logger.debug("worktrees active; not claiming a session that will be isolated", {
        sessionID: data.sessionID,
      })
      return
    }
    if (!host.options.autoClaim) {
      logger.debug("autoClaim disabled; not claiming new session", { sessionID: data.sessionID })
      return
    }

    await serialize(async () => {
      if (await writerIsLive()) return
      const persisted = await safeWrite({
        directory: host.directory,
        projectID: host.projectID,
        writerSessionID: data.sessionID,
        updatedAt: Date.now(),
        reason: "auto",
      })
      if (persisted) {
        logger.info("writer auto-claimed on session.created", { sessionID: data.sessionID })
      }
    })
  }

  async function handleDeleted(sessionID: string): Promise<void> {
    sessions.delete(sessionID)
    parents.delete(sessionID)
    lastMove.delete(sessionID)
    // `handle` already records the event; a second "not the writer" line for
    // every deletion is noise.
    if (record?.writerSessionID !== sessionID) return

    await serialize(async () => {
      if (record?.writerSessionID !== sessionID) return

      await safeWrite({
        directory: host.directory,
        projectID: host.projectID,
        updatedAt: Date.now(),
        reason: "writer-deleted",
      })
      logger.info("writer session deleted", { sessionID })

      if (!host.options.autoPromote) return

      try {
        await refreshSessions()
      } catch (error) {
        logger.error("failed to list sessions while promoting", { error: String(error) })
        return
      }

      const next = pickCandidate(sessionID)
      if (!next) {
        logger.info("no top-level session available to promote")
        return
      }

      const persisted = await safeWrite({
        directory: host.directory,
        projectID: host.projectID,
        writerSessionID: next.sessionID,
        updatedAt: Date.now(),
        reason: "promote",
      })
      if (persisted) {
        logger.info("promoted writer", { sessionID: next.sessionID, previous: sessionID })
      }
    })
  }

  async function handle(event: RelevantEvent): Promise<void> {
    await ensureReady()
    if (event.type === "session.created") {
      // Every project's plugin instance receives every event. Ignore events
      // that carry a different project so a shared server or container cannot
      // make one checkout claim another project's sessions.
      if (event.data.projectID && event.data.projectID !== host.projectID) return
      await handleCreated(event)
      return
    }
    if (event.type === "session.moved") {
      if (event.data.projectID && event.data.projectID !== host.projectID) return
      const location = event.data.location?.directory
      // The host emits the same move more than once; handle it only once.
      if (lastMove.has(event.data.sessionID) && lastMove.get(event.data.sessionID) === location) {
        return
      }
      lastMove.set(event.data.sessionID, location)
      logger.debug("writer session.moved", {
        sessionID: event.data.sessionID,
        directory: location ?? null,
        managed: !location || location === host.directory,
      })
      if (location && location !== host.directory) {
        await detach(event.data.sessionID)
      }
      return
    }
    if (event.type === "worktree.updated") return
    logger.debug("writer session.deleted", { sessionID: event.data.sessionID })
    await handleDeleted(event.data.sessionID)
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
            logger.error("failed to handle event", { type: event.type, error: String(error) })
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) logger.error("event stream ended", { error: String(error) })
      }
    })()
  }

  async function status(sessionID: string): Promise<WriterStatus> {
    await ensureReady()
    return serialize(() => statusUnlocked(sessionID))
  }

  async function isWriter(sessionID: string): Promise<boolean> {
    await ensureReady()
    return serialize(() => isWriterUnlocked(sessionID))
  }

  async function guard(input: { sessionID: string; tool: string; input: unknown }): Promise<void> {
    await ensureReady()
    checked += 1
    if (input.tool === WRITER_TOOL) {
      writerToolAllowed += 1
      count(input.tool, "allowed")
      logger.debug("guard decision", {
        sessionID: input.sessionID,
        tool: input.tool,
        role: "writer-tool",
        allowed: true,
      })
      return
    }

    if (await serialize(() => isOutsideManagedCheckout(input.sessionID))) {
      outsideCheckoutAllowed += 1
      count(input.tool, "allowed")
      logger.debug("guard decision", {
        sessionID: input.sessionID,
        tool: input.tool,
        role: "outside-checkout",
        allowed: true,
      })
      return
    }
    if (await serialize(() => isWriterUnlocked(input.sessionID))) {
      writerAllowed += 1
      count(input.tool, "allowed")
      logger.debug("guard decision", {
        sessionID: input.sessionID,
        tool: input.tool,
        role: "writer",
        allowed: true,
      })
      return
    }

    const decision = classifyTool(input.tool, input.input, host.options)
    if (!decision.blocked) {
      readerAllowed += 1
      count(input.tool, "allowed")
      logger.debug("guard decision", {
        sessionID: input.sessionID,
        tool: input.tool,
        role: "reader",
        allowed: true,
        ...(decision.reason ? { reason: decision.reason } : {}),
      })
      return
    }

    const writer = record?.writerSessionID
    if (host.options.mode === "warn") {
      warned += 1
      count(input.tool, "blocked")
      logger.warn("read-only session attempted a mutation", {
        sessionID: input.sessionID,
        tool: input.tool,
        reason: decision.reason,
        writer,
      })
      return
    }

    blocked += 1
    count(input.tool, "blocked")
    logger.info("blocked mutation from read-only session", {
      sessionID: input.sessionID,
      tool: input.tool,
      reason: decision.reason,
      writer,
    })
    throw new Error(
      `Read-only session ${input.sessionID} cannot run "${input.tool}"` +
        `${decision.reason ? ` (${decision.reason})` : ""}. ` +
        (writer
          ? `The current writer is ${writer}. `
          : "No writer is currently active. ") +
        `Use the ${WRITER_TOOL} tool with action "claim" in this session to become the writer.`,
    )
  }

  return {
    start,
    handle,
    stop: () => controller.abort(),
    status,
    claim,
    release,
    detach,
    isWriter,
    stats: guardStats,
    guard,
  }
}
