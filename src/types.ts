/** Per-session Git worktree isolation. Enabled by default. */
export interface WorktreeOptions {
  /** Create a worktree and move each new top-level session into it. */
  readonly enabled: boolean
  /** Worktree name prefix. The session id is appended and the result is sanitized. */
  readonly namePrefix: string
  /** Create and attach a branch after the worktree is created. */
  readonly createBranch: boolean
  /** Branch name prefix. The session id is appended and the result is sanitized. */
  readonly branchPrefix: string
  /** Starting ref for the worktree. Omit to start from the canonical checkout's HEAD. */
  readonly baseBranch?: string
  /**
   * Files or glob patterns, relative to the canonical checkout, copied into
   * each newly created worktree. Ignored files and uncommitted files are
   * copied too. Use this for per-member config such as `opencode.jsonc` or
   * `.env`.
   */
  readonly copyFiles: readonly string[]
  /** Pass `force` when removing a worktree for a deleted session. */
  readonly forceRemove: boolean
  /**
   * Delete the branch recorded at creation after a worktree is removed, but
   * only when it is merged into `baseBranch` (or the canonical `HEAD`).
   * Defaults to `false`, so commits stay reachable until explicitly cleaned up.
   */
  readonly deleteBranches: boolean
  /** At startup, move existing top-level sessions out of the canonical checkout. */
  readonly seedOnStart: boolean
  /**
   * TUI companion: when `opencode -c` finds no session in the canonical
   * checkout, open the newest top-level session in the same project, including
   * sessions isolated in worktrees. Defaults to `true`.
   */
  readonly continueLastSession: boolean
}

/** Options accepted under this plugin's entry in `opencode.jsonc`. */
export interface Options {
  readonly enabled: boolean
  /** `enforce` blocks read-only sessions; `warn` only logs the attempt. */
  readonly mode: "enforce" | "warn"
  /** Claim the most recently active top-level session when no writer is recorded. */
  readonly autoClaim: boolean
  /** Promote another top-level session when the writer is deleted. */
  readonly autoPromote: boolean
  /** Pin the writer to this session id when it is alive. */
  readonly writerSessionID?: string
  /** How shell commands from read-only sessions are handled. */
  readonly shell: "block" | "read-only" | "allow"
  /** Additional read-only shell command prefixes, on top of the built-in allowlist. */
  readonly shellAllow: readonly string[]
  /** Additional tool names that read-only sessions may not use. */
  readonly blockedTools: readonly string[]
  /** Tool names that read-only sessions may always use, overriding other rules. */
  readonly allowedTools: readonly string[]
  /** Block `subagent` for read-only sessions so they cannot delegate writes. */
  readonly blockSubagents: boolean
  /** Per-session worktree isolation. */
  readonly worktrees: WorktreeOptions
  readonly logLevel: LogLevel
  /** Optional JSON-lines log file (console output is not captured by the host). */
  readonly logFile?: string
  /** Rotate the log file to `<path>.1` above this size; `0` disables rotation. */
  readonly logMaxBytes: number
}

export type LogLevel = "silent" | "error" | "info" | "debug"

/** Persisted per-checkout writer assignment. Kept in `ctx.storage`, scoped by plugin id. */
export interface WriterRecord {
  /** Checkout directory this record belongs to. */
  readonly directory: string
  readonly projectID: string
  /** Absent when the last writer explicitly released the checkout. */
  readonly writerSessionID?: string
  readonly updatedAt: number
  /** Why the record is in its current state (auto, claim, release, promote, ...). */
  readonly reason?: string
}

/** Where a session's worktree is in the create/move/remove lifecycle. */
export type WorktreePhase = "pending-move" | "active" | "removing"

/** Persisted mapping from a session to the worktree that isolates it. */
export interface WorktreeRecord {
  readonly sessionID: string
  readonly projectID: string
  readonly directory: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly state: WorktreePhase
  /** Branch attached after creation, when `createBranch` succeeded. */
  readonly branch?: string
  /** Last failure while creating, moving, or removing the worktree. */
  readonly error?: string
}

/** All worktree records for one canonical checkout. */
export interface WorktreeState {
  readonly directory: string
  readonly projectID: string
  readonly records: readonly WorktreeRecord[]
}

/** The only worktree fields this plugin needs from the host inventory. */
export interface WorktreeSummary {
  readonly directory: string
  readonly strategy?: string
}

/** The only session fields this plugin needs. */
export interface SessionSummary {
  readonly sessionID: string
  readonly parentID?: string
  /** Last update time from `session.list`; used to choose a fallback writer. */
  readonly updatedAt?: number
  /** Archived sessions are never chosen as writer. */
  readonly archived?: boolean
  readonly directory?: string
  readonly title?: string
}

/** The only event fields this plugin needs from `session.created`. */
export interface RelevantSessionCreated {
  readonly type: "session.created"
  readonly data: {
    readonly sessionID: string
    readonly parentID?: string
    /** Owning project, when the host includes it; used to ignore other projects. */
    readonly projectID?: string
    /** Location of the new session; used to ignore sessions in other checkouts. */
    readonly location?: { readonly directory?: string }
    readonly title?: string
  }
}

/** `session.deleted` carries only `sessionID` — hence the persisted writer record. */
export interface RelevantSessionDeleted {
  readonly type: "session.deleted"
  readonly data: {
    readonly sessionID: string
  }
}

/** `session.moved` lets worktree reconciliation confirm a completed move. */
export interface RelevantSessionMoved {
  readonly type: "session.moved"
  readonly data: {
    readonly sessionID: string
    readonly location?: { readonly directory?: string }
    readonly projectID?: string
  }
}

/** The host's saved worktree inventory changed (create, remove, refresh). */
export interface RelevantWorktreeUpdated {
  readonly type: "worktree.updated"
  readonly data: {
    readonly projectID?: string
  }
}

export type RelevantEvent =
  | RelevantSessionCreated
  | RelevantSessionDeleted
  | RelevantSessionMoved
  | RelevantWorktreeUpdated

export interface WriterStatus {
  readonly directory: string
  readonly sessionID: string
  readonly writerSessionID?: string
  readonly isWriter: boolean
  readonly reason?: string
}

export interface Logger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
  /**
   * Resolve once every queued line is on disk. File sinks write asynchronously
   * so a log call never blocks the lifecycle; cleanup awaits this so the final
   * `stopped` line is not lost when the process exits immediately after.
   */
  flush?(): Promise<void>
}

/** Result of copying local files into a newly created worktree. */
export interface CopyFilesResult {
  /** Number of files or directories copied. */
  readonly copied: number
  /** Patterns that matched nothing. */
  readonly missing: readonly string[]
  /** Patterns rejected because they are absolute or escape the checkout. */
  readonly invalid: readonly string[]
  /** Matches that could not be copied, with the underlying error. */
  readonly failed: readonly { readonly path: string; readonly error: string }[]
}

/**
 * Everything the core needs from the host. Implemented once by `adapter.ts`
 * against the OpenCode plugin context, and by fakes in tests.
 */
export interface Host {
  /** Directory this plugin instance manages (the checkout the plugin loaded in). */
  readonly directory: string
  readonly projectID: string
  readonly options: Options
  readRecord(): Promise<WriterRecord | undefined>
  writeRecord(record: WriterRecord): Promise<void>
  listSessions(): Promise<readonly SessionSummary[]>
  getSession(sessionID: string): Promise<SessionSummary | undefined>
  subscribeEvents(signal: AbortSignal): AsyncIterable<RelevantEvent>

  readWorktreeState(): Promise<WorktreeState | undefined>
  writeWorktreeState(state: WorktreeState): Promise<void>
  /**
   * Like `getSession`, but does not filter sessions that live in a worktree.
   * API failures are propagated so reconciliation does not mistake a transient
   * error for a deleted session.
   */
  getSessionAnywhere(sessionID: string): Promise<SessionSummary | undefined>
  listWorktrees(): Promise<readonly WorktreeSummary[]>
  /**
   * Ask the host to reconcile its saved worktree inventory with disk and the
   * project's strategies, pruning entries whose directories disappeared and
   * rediscovering existing worktrees. Call only after setup is complete.
   */
  refreshWorktrees(): Promise<void>
  /**
   * Whether this checkout is a Git work tree that `ctx.worktree.create` can use
   * as its source. Non-VCS directories have no worktree source row in the host,
   * so creation fails with `Worktree.SourceDirectoryNotFoundError`.
   */
  supportsWorktrees(): Promise<boolean>
  createWorktree(input: {
    projectID: string
    name: string
    baseBranch?: string
  }): Promise<{ directory: string }>
  createBranch(directory: string, branch: string): Promise<void>
  /**
   * Count uncommitted and untracked files in a worktree, so removal can warn
   * before discarding them. Returns `undefined` when the status is unknown.
   */
  countDirtyFiles(directory: string): Promise<number | undefined>
  /**
   * Delete a branch from the canonical checkout when it is merged into
   * `baseBranch` (or the canonical `HEAD`). Returns whether it was deleted.
   */
  deleteBranch(input: {
    directory: string
    branch: string
    baseBranch?: string
  }): Promise<boolean>
  removeWorktree(input: { projectID: string; directory: string; force: boolean }): Promise<void>
  moveSession(input: { sessionID: string; directory: string }): Promise<void>
  /** Copy local files from this canonical checkout into a new worktree. */
  copyFiles(input: {
    destinationDirectory: string
    patterns: readonly string[]
  }): Promise<CopyFilesResult>
  pathExists(directory: string): Promise<boolean>
}
