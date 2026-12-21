import type { Options } from "./types.js"

/**
 * Tools that can change the checkout or delegate a change to another session.
 * `execute` is Code Mode: it cannot touch the filesystem directly, but it can
 * issue arbitrary `fetch` requests, so it is treated as a writer tool too.
 */
const MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "patch",
  "apply_patch",
  "multiedit",
  "shell",
  "bash",
  "subagent",
  "task",
  "execute",
  "image_generate",
  "experimental_image_generate",
  "automation",
  "delete",
  "remove",
  "rename",
  "move",
  "copy",
  "mkdir",
  "touch",
  "chmod",
  "chown",
])

/**
 * Commands a read-only session may run. Matching is by prefix on every
 * segment of a pipeline, so `git status --short` and `rg foo | head` pass.
 * This is a cooperative guardrail, not an OS sandbox.
 */
export const DEFAULT_READ_ONLY_COMMANDS: readonly string[] = Object.freeze([
  "pwd",
  "cd",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "du",
  "df",
  "tree",
  "which",
  "type",
  "printenv",
  "env",
  "echo",
  "printf",
  "true",
  "date",
  "uname",
  "whoami",
  "id",
  "rg",
  "grep",
  "find",
  "jq",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "comm",
  "join",
  "paste",
  "column",
  "nl",
  "rev",
  "fold",
  "expand",
  "unexpand",
  "base64",
  "xxd",
  "od",
  "hexdump",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "cksum",
  "sed -n",
  "sed --quiet",
  "git status",
  "git diff",
  "git log",
  "git cherry",
  "git show",
  "git rev-parse",
  "git ls-files",
  "git blame",
  "git describe",
  "git grep",
  "git check-ignore",
  "git check-attr",
  "git merge-base",
  "git shortlog",
  "git show-ref",
  "git for-each-ref",
  "git cat-file",
  "git count-objects",
  "git fsck",
  "git branch --list",
  "git branch -l",
  "git branch -a",
  "git branch -r",
  "git branch -v",
  "git branch -vv",
  "git branch -avv",
  "git branch --show-current",
  "git branch --merged",
  "git branch --no-merged",
  "git branch --contains",
  "git remote -v",
  "git remote show",
  "git remote get-url",
  "git config --get",
  "git config --get-all",
  "git config --get-regexp",
  "git config --list",
  "git config --show-origin",
  "git tag -l",
  "git tag --list",
  "git worktree list",
  "git stash list",
  "git stash show",
  "git reflog show",
  "git rev-list",
  "git ls-remote",
  "ss",
  "docker ps",
  "php -v",
  "php --version",
  "composer --version",
  "mysql --version",
  "curl",
])

export interface ToolDecision {
  readonly blocked: boolean
  readonly reason?: string
}

/** Whether a tool is inherently mutating. Shell is policy-dependent, so it counts. */
export function isMutatingTool(tool: string, options: Options): boolean {
  if (options.allowedTools.includes(tool)) return false
  if (options.blockedTools.includes(tool)) return true
  if (tool === "shell" || tool === "bash") return options.shell !== "allow"
  if (tool === "subagent" || tool === "task") return options.blockSubagents
  return MUTATING_TOOLS.has(tool)
}

/** Decide whether a read-only session may call `tool` with `input`. */
export function classifyTool(tool: string, input: unknown, options: Options): ToolDecision {
  if (options.allowedTools.includes(tool)) return { blocked: false }
  if (options.blockedTools.includes(tool)) {
    return { blocked: true, reason: "tool is in blockedTools" }
  }

  if (tool === "shell" || tool === "bash") {
    if (options.shell === "allow") return { blocked: false }
    if (options.shell === "block") {
      return { blocked: true, reason: "shell is blocked for read-only sessions" }
    }
    const command = shellCommand(input)
    if (!command) return { blocked: true, reason: "shell input does not contain a command" }
    if (!isReadOnlyShellCommand(command, options.shellAllow)) {
      return { blocked: true, reason: "command is not in the read-only allowlist" }
    }
    return { blocked: false }
  }

  if (tool === "subagent" || tool === "task") {
    return options.blockSubagents
      ? { blocked: true, reason: "subagents are blocked for read-only sessions" }
      : { blocked: false }
  }

  if (tool === "execute") {
    return { blocked: true, reason: "Code Mode can run writer tools or fetch" }
  }
  if (MUTATING_TOOLS.has(tool)) {
    return { blocked: true, reason: "tool mutates the workspace" }
  }
  return { blocked: false }
}

function shellCommand(input: unknown): string | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const command = record.command ?? record.cmd
  return typeof command === "string" ? command : undefined
}

interface ShellScan {
  readonly segments: readonly string[]
  /** Same length per segment, with quoted/escaped content replaced by `_`. */
  readonly structural: readonly string[]
  readonly unterminated: boolean
}

/**
 * Split a shell command on top-level operators, respecting single and double
 * quotes and backslash escapes. The structural copy masks quoted and escaped
 * characters so operator and flag checks never see text inside a string.
 */
function scanShell(command: string): ShellScan {
  const segments: string[] = []
  const structural: string[] = []
  let raw = ""
  let flat = ""
  let quote: "'" | '"' | null = null
  let escaped = false

  const flush = (): void => {
    const trimmedRaw = raw.trim()
    if (trimmedRaw) {
      segments.push(trimmedRaw)
      structural.push(flat.trim())
    }
    raw = ""
    flat = ""
  }

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (quote === "'") {
      if (char === "'") {
        quote = null
        raw += char
        flat += "_"
      } else {
        raw += char
        flat += "_"
      }
      continue
    }
    if (quote === '"') {
      if (escaped) {
        raw += char
        flat += "_"
        escaped = false
        continue
      }
      if (char === "\\") {
        raw += char
        flat += "_"
        escaped = true
        continue
      }
      if (char === '"') {
        quote = null
        raw += char
        flat += "_"
        continue
      }
      raw += char
      flat += "_"
      continue
    }

    if (escaped) {
      raw += char
      flat += "_"
      escaped = false
      continue
    }
    if (char === "\\") {
      raw += char
      flat += "_"
      escaped = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      raw += char
      flat += "_"
      continue
    }
    if (char === "\n" || char === ";") {
      flush()
      continue
    }
    if (char === "&" || char === "|") {
      const next = command[index + 1]
      if (next === char) {
        flush()
        index += 1
        continue
      }
      if (char === "|") {
        flush()
        continue
      }
      raw += char
      flat += char
      continue
    }
    raw += char
    flat += char
  }

  flush()
  return { segments, structural, unterminated: quote !== null || escaped }
}

/** Split a command into independently checked pipeline/list segments. */
export function splitShellSegments(command: string): string[] {
  return [...scanShell(command.replace(/\r\n?/g, "\n")).segments]
}

/** Whether every segment of `command` is an allowed read-only command. */
export function isReadOnlyShellCommand(command: string, extra: readonly string[] = []): boolean {
  if (!command.trim()) return true
  if (command.includes("`") || command.includes("$(") || command.includes("<(") || command.includes(">(")) {
    return false
  }

  const prefixes = normalizePrefixes([...DEFAULT_READ_ONLY_COMMANDS, ...extra])
  const scan = scanShell(command.replace(/\r\n?/g, "\n"))
  if (scan.unterminated) return false
  if (scan.segments.length === 0) return true

  for (let index = 0; index < scan.segments.length; index += 1) {
    const raw = scan.segments[index]!
    const masked = scan.structural[index]!
    if (raw.startsWith("!")) return false
    // File-descriptor duplication such as `2>&1` is not background execution
    // and cannot write a file; strip it before checking for shell `&` operators.
    const withoutFdDup = masked.replace(/\d*>&\d+(?![A-Za-z0-9_])/g, "")
    if (withoutFdDup.includes("&")) return false
    if (hasUnsafeRedirection(withoutFdDup)) return false

    const segment = stripEnvAssignments(raw)
    if (!segment) continue

    const normalized = normalizeGitInvocation(segment)
    const prefix = matchPrefix(normalized, prefixes)
    if (!prefix) return false
    const structural = maskQuoted(stripEnvAssignments(normalized))
    if (!segmentIsSafe(normalized, prefix, structural)) return false
  }

  return true
}

/** Mask quoted and escaped text in one already-isolated segment. */
function maskQuoted(text: string): string {
  const scan = scanShell(text)
  return scan.structural.join(" ")
}

function normalizePrefixes(values: readonly string[]): string[] {
  return values
    .map((value) => value.trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
}

/**
 * Strip read-only leading `git` options so `git -C <path> log` matches the
 * allowlist like `git log`. Mutating global options (`-c`, `--exec-path`) are
 * deliberately left in place and therefore fail the prefix match.
 */
function normalizeGitInvocation(segment: string): string {
  const trimmed = segment.trim()
  if (!/^git(?:\s|$)/.test(trimmed)) return segment
  let rest = trimmed.slice(3).trimStart()
  let changed = false
  for (;;) {
    if (/^--no-pager(?:\s|$)/.test(rest)) {
      rest = rest.slice("--no-pager".length).trimStart()
      changed = true
      continue
    }
    const match = /^-C(?:\s+(?:"[^"]*"|'[^']*'|\S+)|\S+)\s*/.exec(rest)
    if (!match) break
    rest = rest.slice(match[0].length)
    changed = true
  }
  return changed ? `git ${rest}`.trimEnd() : segment
}

function matchPrefix(segment: string, prefixes: readonly string[]): string | undefined {
  const normalized = segment.replace(/\s+/g, " ").trim()
  return prefixes.find(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix} `),
  )
}

function stripEnvAssignments(segment: string): string {
  let result = segment
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(result)) {
    const space = result.indexOf(" ")
    if (space === -1) return ""
    result = result.slice(space + 1).trim()
  }
  return result
}

/** Reject writes through redirection while still allowing `2>/dev/null`. */
function hasUnsafeRedirection(segment: string): boolean {
  if (segment.includes("<<") || segment.includes("<>")) return true
  const withoutDevNull = segment.replace(/(?:\d?>>?|&>)\s*\/dev\/null/g, "")
  return /(?:\d?>>?|&>)/.test(withoutDevNull)
}

/** Per-command flags that would turn a nominally read-only command into a writer. */
function segmentIsSafe(segment: string, prefix: string, structural: string): boolean {
  const lower = structural.toLowerCase()

  if (prefix === "env" && structural.trim() !== "env") return false
  if (prefix === "curl" && !isReadOnlyCurl(structural)) return false

  if (prefix === "find" && /\s-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)(\s|$)/.test(structural)) {
    return false
  }
  if (prefix === "rg" && /(^|\s)--pre(=|\s|$)/.test(structural)) return false
  if (prefix.startsWith("sed") && /(^|\s)(-i|--in-place)(=|\s|$)/.test(structural)) return false
  if (prefix === "sort" && /(^|\s)(-o|--output)(=|\s|$)/.test(structural)) return false
  if (prefix === "diff" && /(^|\s)--output(=|\s|$)/.test(structural)) return false
  if (prefix === "tree" && /(^|\s)-o(\s|$)/.test(structural)) return false
  if (prefix === "xxd" && /(^|\s)-r(\s|$)/.test(structural)) return false
  if (prefix === "date" && /(^|\s)(-s|--set)(=|\s|$)/.test(structural)) return false

  if (prefix.startsWith("git")) {
    if (/(^|\s)(-c|--config-env|--exec-path)(\s|=|$)/.test(structural)) return false
    if (/(^|\s)--output(=|\s|$)/.test(structural)) return false
    if (/(^|\s)--ext-diff(\s|$)/.test(structural)) return false
    if (/\bgit\s+ls-remote\b/.test(lower) && /(^|\s)--upload-pack(=|\s|$)/.test(structural)) {
      return false
    }
    if (/\bgit\s+fsck\b/.test(lower) && /(^|\s)--lost-found(\s|$)/.test(structural)) return false
    if (
      /\bgit\s+branch\b/.test(lower) &&
      /(^|\s)(-d|-D|-m|-M|-c|-C|--delete|--move|--copy|--set-upstream-to|--unset-upstream|-u|--edit-description|--force)(\s|=|$)/.test(
        structural,
      )
    ) {
      return false
    }
    if (
      /\bgit\s+tag\b/.test(lower) &&
      /(^|\s)(-d|--delete|-f|--force|-a|--annotate|-s|--sign|-m|--message)(\s|=|$)/.test(structural)
    ) {
      return false
    }
    if (
      /\bgit\s+remote\b/.test(lower) &&
      /(^|\s)(add|remove|rm|rename|set-url|set-head|prune|update)(\s|$)/.test(lower)
    ) {
      return false
    }
    if (
      /\bgit\s+config\b/.test(lower) &&
      /(^|\s)(--unset|--add|--replace-all|--rename-section|--remove-section)(\s|=|$)/.test(structural)
    ) {
      return false
    }
    if (/\bgit\s+stash\b/.test(lower) && !/\bgit\s+stash\s+(list|show)\b/.test(lower)) {
      return false
    }
  }

  return true
}

const CURL_FORBIDDEN_SHORT = new Set(["o", "O", "T", "d", "F", "K", "c", "D", "X"])
const CURL_FORBIDDEN_LONG = new Set([
  "output",
  "output-dir",
  "remote-name",
  "remote-name-all",
  "upload-file",
  "data",
  "data-raw",
  "data-binary",
  "data-urlencode",
  "data-ascii",
  "form",
  "form-string",
  "config",
  "cookie-jar",
  "dump-header",
  "request",
  "json",
  "next",
  "libcurl",
  "trace",
  "trace-ascii",
  "stderr",
  "etag-save",
  "hsts",
  "alt-svc",
])

/**
 * Only header-only (`-I`/`--head`) curl calls are read-only: no output files,
 * request bodies, method overrides, config files, or trace files. A curl
 * without `-I` has no safe read-only form here and fails closed.
 */
function isReadOnlyCurl(structural: string): boolean {
  const tokens = structural.trim().split(/\s+/).slice(1)
  let head = false
  for (const token of tokens) {
    if (token === "--head") {
      head = true
      continue
    }
    if (token.startsWith("--")) {
      if (CURL_FORBIDDEN_LONG.has(token.slice(2).split("=")[0]!)) return false
      continue
    }
    if (token.startsWith("-") && token.length > 1) {
      if (token.startsWith("--")) return false
      for (let index = 1; index < token.length; index += 1) {
        const flag = token[index]!
        if (CURL_FORBIDDEN_SHORT.has(flag)) return false
        if (flag === "I") head = true
      }
    }
  }
  return head
}
