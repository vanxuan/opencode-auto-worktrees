import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { copyFiles as copyLocalFiles } from "./copy.js"
import {
  checkoutRecordKey,
  isWorktreeState,
  isWriterRecord,
  recordKey,
  worktreeStateKey,
} from "./store.js"
import type { Host, Options, RelevantEvent, SessionSummary, WorktreeSummary } from "./types.js"

const execFileAsync = promisify(execFile)

export interface ToolRegistration {
  dispose(): Promise<void>
}

export type Mutable<T> = { -readonly [K in keyof T]: T[K] }

/** Structural subset of `Tool.Info` from `@opencode/plugin`. */
export interface ToolInfo {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly options?: {
    readonly permission?: string
    readonly codemode?: boolean
    readonly namespace?: string
  }
  execute(input: unknown, context: { readonly sessionID: string }): Promise<unknown>
}

/** Structural subset of `ToolEditor` from `@opencode/plugin`. */
export interface ToolEditor {
  add(tool: ToolInfo): void
}

/** Input of the `execute.before` tool hook. */
export interface ExecuteBeforeInput {
  readonly tool: string
  readonly sessionID: string
  readonly input: unknown
}

/** A text part added to the outgoing model request. */
export interface SessionSystemPart {
  readonly type: "text"
  readonly text: string
  readonly cache?: unknown
  readonly metadata?: Record<string, unknown>
}

/** Input of the `context` session hook, called before each model request. */
export interface SessionContextInput {
  readonly sessionID: string
  readonly system: SessionSystemPart[]
}

/** Input of the `prompt` session hook, called on prompt admission. */
export interface SessionPromptInput {
  readonly sessionID: string
  prompt: { text: string } & Record<string, unknown>
  metadata?: Record<string, unknown>
  delivery?: "steer" | "queue"
}

/** Input accepted by `ctx.session.prompt`. */
export interface SessionPromptRequest {
  readonly sessionID: string
  readonly text: string
  readonly delivery?: "steer" | "queue"
  readonly files?: readonly unknown[]
  readonly agents?: readonly unknown[]
  readonly skills?: readonly unknown[]
  readonly metadata?: Record<string, unknown>
}

/** Input of a registered command's `execute`. */
export interface CommandInvocation {
  readonly sessionID: string
  readonly prompt: { text: string } & Record<string, unknown>
  readonly delivery: "steer" | "queue"
}

export interface CommandDefinition {
  readonly name: string
  readonly description?: string
  execute(input: CommandInvocation): Promise<void>
}

/** Structural subset of `CommandEditor` from `@opencode/plugin`. */
export interface CommandEditor {
  add(definition: CommandDefinition): void
}

/**
 * Structural subset of the OpenCode plugin context that this plugin uses.
 * Kept narrow on purpose so a minor host API addition cannot break the build.
 */
export interface PluginContext {
  options?: unknown
  location: {
    directory: string
    project: { id: string; canonical: string }
  }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    remove(key: string): Promise<void>
  }
  session: {
    list(input: Record<string, unknown>): Promise<unknown>
    get(input: { sessionID: string }): Promise<unknown>
    prompt(input: SessionPromptRequest): Promise<unknown>
    move(input: {
      sessionID: string
      directory: string
      delivery?: "steer" | "queue"
    }): Promise<unknown>
    hook(
      name: "context",
      callback: (input: SessionContextInput) => Promise<void> | void,
    ): Promise<ToolRegistration>
    hook(
      name: "prompt",
      callback: (input: SessionPromptInput) => Promise<void> | void,
    ): Promise<ToolRegistration>
  }
  tool: {
    transform(callback: (editor: ToolEditor) => void): Promise<ToolRegistration>
    hook(
      name: "execute.before",
      callback: (input: ExecuteBeforeInput) => Promise<void> | void,
    ): Promise<ToolRegistration>
  }
  command: {
    transform(callback: (editor: CommandEditor) => void): Promise<ToolRegistration>
  }
  worktree: {
    list(input: { projectID: string }): Promise<unknown>
    create(input: {
      projectID: string
      name?: string
      directory?: string
      from?: string
      branch?: string
    }): Promise<unknown>
    remove(input: { projectID: string; directory: string; force: boolean }): Promise<unknown>
    refresh(input: { projectID: string }): Promise<unknown>
  }
  event: {
    subscribe(input: { types: string[]; signal: AbortSignal }): AsyncIterable<unknown>
  }
}

function normalizeDirectory(directory: string): string {
  // On POSIX, backslash is an ordinary filename character; only Windows paths
  // treat it as a separator.
  const platformPath = process.platform === "win32" ? directory.replace(/\\/g, "/") : directory
  const normalized = platformPath.replace(/\/+$/, "")
  return normalized || "/"
}

/**
 * The canonical checkout is where writer coordination and worktree creation
 * run. Worktrees and other locations are already isolated; starting a second
 * writer role there would be wrong, so a non-canonical instance does nothing.
 */
export function isCanonicalLocation(ctx: PluginContext): boolean {
  return normalizeDirectory(ctx.location.directory) === normalizeDirectory(ctx.location.project.canonical)
}

function asArray(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === "object") {
    const data = (value as { data?: unknown }).data
    if (Array.isArray(data)) return data
  }
  return []
}

/** Accept both direct client results and `{ data }` wrappers. */
function unwrap(value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    const data = (value as { data?: unknown }).data
    return data ?? value
  }
  return value
}

function toSessionSummary(value: unknown): SessionSummary | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>

  const sessionID = typeof row.id === "string" ? row.id : undefined
  if (!sessionID) return undefined

  const parentID = typeof row.parentID === "string" ? row.parentID : undefined
  const time = row.time as { updated?: unknown; archived?: unknown } | undefined
  const updatedAt = typeof time?.updated === "number" ? time.updated : undefined
  const archived = typeof time?.archived === "number"
  const location = row.location as { directory?: unknown } | undefined
  const directory = typeof location?.directory === "string" ? location.directory : undefined
  const title = typeof row.title === "string" ? row.title : undefined

  return {
    sessionID,
    ...(parentID ? { parentID } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(archived ? { archived: true } : {}),
    ...(directory ? { directory } : {}),
    ...(title ? { title } : {}),
  }
}

export function createHost(ctx: PluginContext, options: Options): Host {
  const projectID = ctx.location.project.id
  const directory = ctx.location.directory
  const gitMarker = path.join(directory, ".git")

  /** Strict lookup: API failures are propagated, a missing session is `undefined`. */
  async function readSession(sessionID: string): Promise<SessionSummary | undefined> {
    return toSessionSummary(unwrap(await ctx.session.get({ sessionID })))
  }

  return {
    directory,
    projectID,
    options,

    async readRecord() {
      const stable = await ctx.storage.get(checkoutRecordKey(directory))
      if (isWriterRecord(stable) && stable.directory === directory) return stable
      const legacy = await ctx.storage.get(recordKey(projectID, directory))
      if (isWriterRecord(legacy) && legacy.directory === directory) {
        // Best-effort migration to the checkout-scoped key. Reading still
        // succeeds if the mirror write fails; the next write retries it.
        try {
          await ctx.storage.set(checkoutRecordKey(directory), legacy)
        } catch {
          // Ignore migration write failures; the legacy key remains readable.
        }
        return legacy
      }
      return undefined
    },

    async writeRecord(record) {
      // Write the checkout-scoped key so a future project ID change for the
      // same directory still finds the writer; mirror to the legacy key for
      // compatibility with older plugin versions and existing readers.
      await ctx.storage.set(checkoutRecordKey(directory), record)
      await ctx.storage.set(recordKey(projectID, directory), record)
    },

    async listSessions() {
      const result: SessionSummary[] = []
      let cursor: string | undefined

      for (;;) {
        const page = await ctx.session.list({
          directory,
          limit: 100,
          order: "desc",
          ...(cursor ? { cursor } : {}),
        })

        for (const row of asArray(page)) {
          const session = toSessionSummary(row)
          if (!session) continue
          if (session.directory && session.directory !== directory) continue
          result.push(session)
        }

        const next = (page as { cursor?: { next?: unknown } } | undefined)?.cursor?.next
        if (typeof next !== "string" || next === cursor) break
        cursor = next
      }

      return result
    },

    async getSession(sessionID) {
      try {
        const session = await readSession(sessionID)
        if (!session) return undefined
        if (session.directory && session.directory !== directory) return undefined
        return session
      } catch {
        return undefined
      }
    },

    async readWorktreeState() {
      const value = await ctx.storage.get(worktreeStateKey(projectID, directory))
      if (!isWorktreeState(value)) return undefined
      if (value.directory !== directory || value.projectID !== projectID) return undefined
      return value
    },

    async writeWorktreeState(state) {
      await ctx.storage.set(worktreeStateKey(projectID, directory), state)
    },

    getSessionAnywhere: readSession,

    async listWorktrees() {
      const result: WorktreeSummary[] = []
      for (const row of asArray(await ctx.worktree.list({ projectID }))) {
        if (row === null || typeof row !== "object" || Array.isArray(row)) continue
        const entry = row as Record<string, unknown>
        if (typeof entry.directory !== "string" || entry.directory.length === 0) continue
        result.push({
          directory: entry.directory,
          ...(typeof entry.strategy === "string" ? { strategy: entry.strategy } : {}),
        })
      }
      return result
    },

    async refreshWorktrees() {
      await ctx.worktree.refresh({ projectID })
    },

    async supportsWorktrees() {
      // Mirrors the host's project resolution: only a checkout with a `.git`
      // marker (directory or linked-worktree file) gets a worktree source row.
      return existsSync(gitMarker)
    },

    async createWorktree(input) {
      const value = unwrap(
        await ctx.worktree.create({
          projectID,
          name: input.name,
          ...(input.baseBranch ? { branch: input.baseBranch } : {}),
        }),
      )
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Worktree creation returned no directory.")
      }
      const result = value as { directory?: unknown }
      if (typeof result.directory !== "string" || result.directory.length === 0) {
        throw new Error("Worktree creation returned no directory.")
      }
      return { directory: result.directory }
    },

    async createBranch(worktreeDirectory, branch) {
      await execFileAsync("git", ["-C", worktreeDirectory, "switch", "-c", branch])
    },

    async countDirtyFiles(worktreeDirectory) {
      try {
        const { stdout } = await execFileAsync(
          "git",
          ["-C", worktreeDirectory, "status", "--porcelain=v1", "--untracked-files=normal"],
          { maxBuffer: 4 * 1024 * 1024 },
        )
        return stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length
      } catch {
        // A missing checkout or a Git failure must not block removal; the
        // caller reports `dirtyFiles: null` and proceeds.
        return undefined
      }
    },

    async deleteBranch(input) {
      try {
        const base = input.baseBranch ?? "HEAD"
        const { stdout } = await execFileAsync("git", [
          "-C",
          directory,
          "for-each-ref",
          `--merged=${base}`,
          "--format=%(refname:short)",
          `refs/heads/${input.branch}`,
        ])
        if (stdout.trim() !== input.branch) return false
        // The branch is merged into the configured base. `-D` is safe here and
        // works even when the canonical HEAD is behind that base. Git still
        // refuses to delete a branch checked out in another worktree.
        await execFileAsync("git", ["-C", directory, "branch", "-D", input.branch])
        return true
      } catch {
        return false
      }
    },

    async removeWorktree(input) {
      try {
        await ctx.worktree.remove(input)
      } catch (error) {
        // Inventory can go stale across a reload. Fall back to Git only for
        // that specific case; custom strategies still surface their own error.
        if (!(error instanceof Error) || error.name !== "InvalidDirectoryError") throw error
        await execFileAsync("git", [
          "-C",
          directory,
          "worktree",
          "remove",
          ...(input.force ? ["--force"] : []),
          "--",
          input.directory,
        ])
      }
    },

    async moveSession(input) {
      await ctx.session.move(input)
    },

    async copyFiles(input) {
      return copyLocalFiles({
        sourceDirectory: directory,
        destinationDirectory: input.destinationDirectory,
        patterns: input.patterns,
      })
    },

    async pathExists(path) {
      return existsSync(path)
    },

    subscribeEvents(signal) {
      return ctx.event.subscribe({
        types: ["session.created", "session.deleted", "session.moved", "worktree.updated"],
        signal,
      }) as AsyncIterable<RelevantEvent>
    },
  }
}
