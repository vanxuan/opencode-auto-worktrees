import type { LogLevel, Options, WorktreeOptions } from "./types.js"

export const DEFAULT_OPTIONS: Options = Object.freeze({
  enabled: true,
  mode: "enforce",
  autoClaim: true,
  autoPromote: true,
  shell: "read-only",
  shellAllow: Object.freeze([]),
  blockedTools: Object.freeze([]),
  allowedTools: Object.freeze([]),
  blockSubagents: true,
  worktrees: Object.freeze({
    enabled: true,
    namePrefix: "session-",
    createBranch: true,
    branchPrefix: "session/",
    copyFiles: Object.freeze([]),
    forceRemove: true,
    deleteBranches: false,
    seedOnStart: false,
    continueLastSession: true,
  }),
  logLevel: "error",
  logMaxBytes: 10_000_000,
})

const LOG_LEVELS: readonly LogLevel[] = ["silent", "error", "info", "debug"]
const MODES: readonly Options["mode"][] = ["enforce", "warn"]
const SHELL_POLICIES: readonly Options["shell"][] = ["block", "read-only", "allow"]

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const result = value.trim()
  return result || undefined
}

/** Accept an array of strings, or a comma-separated string, and normalize it. */
function stringList(value: unknown): readonly string[] {
  const raw = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : []
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const normalized = item.trim().replace(/\s+/g, " ")
    if (normalized && !result.includes(normalized)) result.push(normalized)
  }
  return result
}

function enumeration<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.find((choice) => choice === value) ?? fallback
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function worktreeOptions(raw: unknown): WorktreeOptions {
  const input = record(raw)
  const namePrefix = trimmed(input.namePrefix) ?? DEFAULT_OPTIONS.worktrees.namePrefix
  const branchPrefix = trimmed(input.branchPrefix) ?? DEFAULT_OPTIONS.worktrees.branchPrefix
  const baseBranch = trimmed(input.baseBranch)

  return {
    enabled: boolean(input.enabled, DEFAULT_OPTIONS.worktrees.enabled),
    namePrefix,
    createBranch: boolean(input.createBranch, DEFAULT_OPTIONS.worktrees.createBranch),
    branchPrefix,
    copyFiles: stringList(input.copyFiles),
    forceRemove: boolean(input.forceRemove, DEFAULT_OPTIONS.worktrees.forceRemove),
    deleteBranches: boolean(input.deleteBranches, DEFAULT_OPTIONS.worktrees.deleteBranches),
    seedOnStart: boolean(input.seedOnStart, DEFAULT_OPTIONS.worktrees.seedOnStart),
    continueLastSession: boolean(
      input.continueLastSession,
      DEFAULT_OPTIONS.worktrees.continueLastSession,
    ),
    ...(baseBranch ? { baseBranch } : {}),
  }
}

/** Narrow untrusted `ctx.options` into a complete, validated Options object. */
export function parseOptions(raw: unknown): Options {
  const input = record(raw)

  const writerSessionID = trimmed(input.writerSessionID)
  const logFile = trimmed(input.logFile)

  return {
    enabled: boolean(input.enabled, DEFAULT_OPTIONS.enabled),
    mode: enumeration(input.mode, MODES, DEFAULT_OPTIONS.mode),
    autoClaim: boolean(input.autoClaim, DEFAULT_OPTIONS.autoClaim),
    autoPromote: boolean(input.autoPromote, DEFAULT_OPTIONS.autoPromote),
    shell: enumeration(input.shell, SHELL_POLICIES, DEFAULT_OPTIONS.shell),
    shellAllow: stringList(input.shellAllow),
    blockedTools: stringList(input.blockedTools),
    allowedTools: stringList(input.allowedTools),
    blockSubagents: boolean(input.blockSubagents, DEFAULT_OPTIONS.blockSubagents),
    worktrees: worktreeOptions(input.worktrees),
    logLevel: enumeration(input.logLevel, LOG_LEVELS, DEFAULT_OPTIONS.logLevel),
    logMaxBytes: integer(input.logMaxBytes, DEFAULT_OPTIONS.logMaxBytes, 0, 100_000_000),
    ...(writerSessionID ? { writerSessionID } : {}),
    ...(logFile ? { logFile } : {}),
  }
}
