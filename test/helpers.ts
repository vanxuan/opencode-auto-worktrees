import { DEFAULT_OPTIONS } from "../src/options.js"
import type {
  Host,
  Logger,
  Options,
  RelevantEvent,
  SessionSummary,
  WorktreeOptions,
  WorktreeState,
  WorktreeSummary,
  WriterRecord,
} from "../src/types.js"

async function* emptyStream(): AsyncIterable<RelevantEvent> {
  // no events
}

export async function* streamOf(events: readonly RelevantEvent[]): AsyncIterable<RelevantEvent> {
  for (const event of events) yield event
}

export function session(sessionID: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { sessionID, ...extra }
}

export type HostOptions = Partial<Omit<Options, "worktrees">> & {
  worktrees?: Partial<WorktreeOptions>
}

export interface MakeHostInput {
  record?: WriterRecord
  sessions?: readonly SessionSummary[]
  options?: HostOptions
  subscribe?: (signal: AbortSignal) => AsyncIterable<RelevantEvent>
  directory?: string
  projectID?: string
  readError?: Error
  listError?: Error
  getError?: Error
  writeError?: Error
  worktreeState?: WorktreeState
  worktrees?: readonly WorktreeSummary[]
  paths?: readonly string[]
  /** Whether the fake checkout has a worktree source. Defaults to true. */
  supportsWorktrees?: boolean
  readWorktreeError?: Error
  writeWorktreeError?: Error
  listWorktreesError?: Error
  refreshWorktreesError?: Error
  createWorktreeError?: Error
  branchError?: Error
  /** Fail only this branch name, so the fallback branch can succeed. */
  branchFailFor?: string
  removeWorktreeError?: Error
  /** Dirty files reported by the fake worktree status check. */
  dirtyFiles?: number
  dirtyFilesByDirectory?: Record<string, number>
  dirtyFileError?: Error
  branchDeleteResult?: boolean
  branchDeleteError?: Error
  moveError?: Error
  copyFilesError?: Error
}

export function makeHost(input: MakeHostInput = {}) {
  const sessions = new Map<string, SessionSummary>()
  for (const row of input.sessions ?? []) sessions.set(row.sessionID, row)

  let record = input.record
  const writes: WriterRecord[] = []
  const fetched: string[] = []

  let worktreeState = input.worktreeState
  const worktreeWrites: WorktreeState[] = []
  const worktrees = new Map<string, WorktreeSummary>()
  for (const entry of input.worktrees ?? []) worktrees.set(entry.directory, entry)
  const paths = new Set(input.paths ?? [])
  const createdWorktrees: { projectID: string; name: string; baseBranch?: string; directory: string }[] =
    []
  let worktreeCreateAttempts = 0
  const branches: { directory: string; branch: string }[] = []
  const deletedBranches: { directory: string; branch: string; baseBranch?: string }[] = []
  const removedWorktrees: { projectID: string; directory: string; force: boolean }[] = []
  const movedSessions: { sessionID: string; directory: string }[] = []
  const copyFilesCalls: { destinationDirectory: string; patterns: readonly string[] }[] = []
  const sequence: string[] = []

  let capturedSignal: AbortSignal | undefined
  let subscribes = 0
  let refreshWorktreesCalls = 0

  const rootDirectory = input.directory ?? "/project"
  const host: Host = {
    directory: rootDirectory,
    projectID: input.projectID ?? "proj_1",
    options: {
      ...DEFAULT_OPTIONS,
      ...input.options,
      worktrees: { ...DEFAULT_OPTIONS.worktrees, ...input.options?.worktrees },
    },

    async readRecord() {
      if (input.readError) throw input.readError
      return record
    },
    async writeRecord(next) {
      if (input.writeError) throw input.writeError
      record = next
      writes.push(next)
    },
    async listSessions() {
      if (input.listError) throw input.listError
      return [...sessions.values()].filter(
        (row) => !row.directory || row.directory === host.directory,
      )
    },
    async getSession(sessionID) {
      fetched.push(sessionID)
      if (input.getError) throw input.getError
      const row = sessions.get(sessionID)
      if (!row) return undefined
      if (row.directory && row.directory !== host.directory) return undefined
      return row
    },
    subscribeEvents(signal) {
      capturedSignal = signal
      subscribes += 1
      return input.subscribe?.(signal) ?? emptyStream()
    },

    async readWorktreeState() {
      if (input.readWorktreeError) throw input.readWorktreeError
      return worktreeState
    },
    async writeWorktreeState(next) {
      if (input.writeWorktreeError) throw input.writeWorktreeError
      worktreeState = next
      worktreeWrites.push(next)
    },
    async getSessionAnywhere(sessionID) {
      fetched.push(sessionID)
      if (input.getError) throw input.getError
      return sessions.get(sessionID)
    },
    async listWorktrees() {
      if (input.listWorktreesError) throw input.listWorktreesError
      return [...worktrees.values()]
    },
    async refreshWorktrees() {
      refreshWorktreesCalls += 1
      if (input.refreshWorktreesError) throw input.refreshWorktreesError
      for (const directory of [...worktrees.keys()]) {
        if (directory !== rootDirectory && !paths.has(directory)) worktrees.delete(directory)
      }
    },
    async supportsWorktrees() {
      return input.supportsWorktrees ?? true
    },
    async createWorktree(createInput) {
      worktreeCreateAttempts += 1
      if (input.createWorktreeError) throw input.createWorktreeError
      const directory = `/worktrees/${createInput.name}`
      paths.add(directory)
      createdWorktrees.push({
        projectID: createInput.projectID,
        name: createInput.name,
        ...(createInput.baseBranch ? { baseBranch: createInput.baseBranch } : {}),
        directory,
      })
      sequence.push("create")
      return { directory }
    },
    async createBranch(directory, branch) {
      if (input.branchError && (!input.branchFailFor || input.branchFailFor === branch)) {
        throw input.branchError
      }
      branches.push({ directory, branch })
      sequence.push("branch")
    },
    async countDirtyFiles(worktreeDirectory) {
      if (input.dirtyFileError) throw input.dirtyFileError
      return input.dirtyFilesByDirectory?.[worktreeDirectory] ?? input.dirtyFiles ?? 0
    },
    async deleteBranch(deleteInput) {
      deletedBranches.push(deleteInput)
      if (input.branchDeleteError) throw input.branchDeleteError
      return input.branchDeleteResult ?? true
    },
    async removeWorktree(removeInput) {
      if (input.removeWorktreeError) throw input.removeWorktreeError
      removedWorktrees.push(removeInput)
      paths.delete(removeInput.directory)
    },
    async moveSession(moveInput) {
      if (input.moveError) throw input.moveError
      movedSessions.push(moveInput)
      sequence.push("move")
      const existing = sessions.get(moveInput.sessionID)
      if (existing) {
        sessions.set(moveInput.sessionID, { ...existing, directory: moveInput.directory })
      }
    },
    async copyFiles(copyInput) {
      if (input.copyFilesError) throw input.copyFilesError
      copyFilesCalls.push(copyInput)
      sequence.push("copy")
      return { copied: 0, missing: [], invalid: [], failed: [] }
    },
    async pathExists(path) {
      return paths.has(path)
    },
  }

  return {
    host,
    sessions,
    writes,
    fetched,
    worktreeWrites,
    createdWorktrees,
    get worktreeCreateAttempts() {
      return worktreeCreateAttempts
    },
    branches,
    deletedBranches,
    removedWorktrees,
    movedSessions,
    copyFilesCalls,
    sequence,
    getRecord: () => record,
    getWorktreeState: () => worktreeState,
    get refreshWorktreesCalls() {
      return refreshWorktreesCalls
    },
    deletePath: (directory: string) => {
      paths.delete(directory)
    },
    getSignal: () => capturedSignal,
    getSubscribes: () => subscribes,
  }
}

export interface LogEntry {
  readonly level: "debug" | "info" | "warn" | "error"
  readonly message: string
  readonly details?: Record<string, unknown>
}

export function memoryLogger() {
  const entries: LogEntry[] = []
  const logger: Logger = {
    debug(message, details) {
      entries.push({ level: "debug", message, ...(details ? { details } : {}) })
    },
    info(message, details) {
      entries.push({ level: "info", message, ...(details ? { details } : {}) })
    },
    warn(message, details) {
      entries.push({ level: "warn", message, ...(details ? { details } : {}) })
    },
    error(message, details) {
      entries.push({ level: "error", message, ...(details ? { details } : {}) })
    },
  }
  return { logger, entries }
}
