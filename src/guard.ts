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
  "ps",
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
  "sed",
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
  "git merge-tree",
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
  "node -v",
  "node --version",
  "npm -v",
  "npm --version",
  "npx -v",
  "npx --version",
  "curl",
  "xargs grep",
])

/** Version-only commands that must not take any extra arguments. */
const EXACT_READ_ONLY_COMMANDS = new Set([
  "node -v",
  "node --version",
  "npm -v",
  "npm --version",
  "npx -v",
  "npx --version",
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

type ShellOperator = "pipe" | "and" | "or" | "list"

interface ShellScan {
  readonly segments: readonly string[]
  /** Same length per segment, with quoted/escaped content replaced by `_`. */
  readonly structural: readonly string[]
  /** Top-level operators between consecutive segments, aligned to segments[1..]. */
  readonly operators: readonly ShellOperator[]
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
  const operators: ShellOperator[] = []
  let pendingOperator: ShellOperator | undefined
  let raw = ""
  let flat = ""
  let quote: "'" | '"' | null = null
  let escaped = false

  const flush = (): void => {
    const trimmedRaw = raw.trim()
    if (trimmedRaw) {
      if (segments.length > 0 && pendingOperator) operators.push(pendingOperator)
      pendingOperator = undefined
      segments.push(trimmedRaw)
      structural.push(flat.trim())
    }
    raw = ""
    flat = ""
  }
  const separator = (operator: ShellOperator): void => {
    flush()
    pendingOperator = operator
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
      separator("list")
      continue
    }
    if (char === "&" || char === "|") {
      const next = command[index + 1]
      if (next === char) {
        separator(char === "&" ? "and" : "or")
        index += 1
        continue
      }
      if (char === "|") {
        separator("pipe")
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
  return { segments, structural, operators, unterminated: quote !== null || escaped }
}

/** Split a command into independently checked pipeline/list segments. */
export function splitShellSegments(command: string): string[] {
  return [...scanShell(command.replace(/\r\n?/g, "\n")).segments]
}

/**
 * Value-producing read-only commands whose output is a commit hash, branch
 * name, or absolute path, safe to substitute into an outer read-only command
 * such as `git diff $(git merge-base HEAD MERGE_HEAD) HEAD -- path`.
 */
const SAFE_SUBSTITUTION_PREFIXES: readonly string[] = [
  "git merge-base",
  "git rev-parse",
  "git rev-list",
  "git branch --show-current",
  "pwd",
]

/** `git rev-list` flags that only filter commits and never emit arbitrary text. */
const SAFE_REV_LIST_FLAGS = new Set([
  "--merges",
  "--no-merges",
  "--first-parent",
  "--reverse",
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--count",
  "--topo-order",
  "--date-order",
  "--ancestry-path",
  "--simplify-merges",
])

/** `git rev-list` flags that consume the next token as a value. */
const REV_LIST_VALUE_FLAGS = new Set(["--max-count", "-n", "--skip"])

/** `git rev-list` flags whose output cannot be arbitrary text. */
function isSafeRevListArgs(compact: string): boolean {
  const prefix = "git rev-list"
  if (compact === prefix || /['"]/.test(compact)) return false
  const args = compact.slice(prefix.length + 1).split(" ")
  if (args.length === 0) return false
  let expectValue = false
  let pathsOnly = false
  for (const arg of args) {
    if (!arg) return false
    if (expectValue) {
      if (!/^\d+$/.test(arg)) return false
      expectValue = false
      continue
    }
    if (pathsOnly) {
      if (!/^[A-Za-z0-9._/@{}~^:+,-]+$/.test(arg)) return false
      continue
    }
    if (arg === "--") {
      pathsOnly = true
      continue
    }
    if (!arg.startsWith("-")) {
      if (!/^[A-Za-z0-9._/@{}~^:+,-]+$/.test(arg)) return false
      continue
    }
    if (/^-\d+$/.test(arg) || /^-n\d+$/.test(arg)) continue
    if (SAFE_REV_LIST_FLAGS.has(arg)) continue
    if (REV_LIST_VALUE_FLAGS.has(arg)) {
      expectValue = true
      continue
    }
    if (/^--(max-count|skip|since|until|author|grep)=.+$/.test(arg)) continue
    return false
  }
  return !expectValue
}

/** Only line-limiting filters may follow a safe producer inside `$(...)`. */
function isSafeSubstitutionLimiter(raw: string): boolean {
  if (/['"`$;&|<>]/.test(raw)) return false
  const tokens = raw.trim().split(/\s+/)
  const command = tokens[0]
  if (command !== "head" && command !== "tail") return false
  let expectValue = false
  for (const token of tokens.slice(1)) {
    if (expectValue) {
      if (!/^\d+$/.test(token)) return false
      expectValue = false
      continue
    }
    if (token === "-n" || token === "--lines") {
      expectValue = true
      continue
    }
    if (/^-\d+$/.test(token) || /^-n\d+$/.test(token) || /^--lines=\d+$/.test(token)) continue
    return false
  }
  return !expectValue
}

/** `git rev-parse` flags whose output cannot be an arbitrary string. */
const SAFE_REV_PARSE_FLAGS = new Set([
  "--verify",
  "--short",
  "--abbrev-ref",
  "--show-toplevel",
  "--git-dir",
  "--git-common-dir",
  "--absolute-git-dir",
  "--is-inside-work-tree",
  "--is-inside-git-dir",
  "--is-bare-repository",
  "--quiet",
  "-q",
])

interface SubstitutionScan {
  readonly command: string
  readonly substitutions: readonly string[]
  readonly unsafe: boolean
}

/** Index of the `)` matching the `(` at `open`, ignoring quoted/escaped parens. */
function findClosingParen(command: string, open: number): number {
  let depth = 0
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let index = open; index < command.length; index += 1) {
    const char = command[index]!
    if (escaped) {
      escaped = false
      continue
    }
    if (char === "\\" && quote !== "'") {
      escaped = true
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "(") depth += 1
    else if (char === ")") {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * Replace `$(...)` substitutions with a safe placeholder and return each inner
 * command for validation. Single-quoted text is literal shell text; double
 * quotes and unquoted text allow substitutions. Backticks and process
 * substitution stay rejected by the caller; arithmetic expansion fails closed.
 */
function extractCommandSubstitutions(command: string): SubstitutionScan {
  let text = ""
  const substitutions: string[] = []
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (escaped) {
      text += char
      escaped = false
      continue
    }
    if (char === "\\" && quote !== "'") {
      text += char
      escaped = true
      continue
    }
    if (quote === "'") {
      text += char
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null
        text += char
        continue
      }
      if (char === "$" && command[index + 1] === "(") {
        if (command[index + 2] === "(") return { command: text, substitutions, unsafe: true }
        const end = findClosingParen(command, index + 1)
        if (end === -1) return { command: text, substitutions, unsafe: true }
        substitutions.push(command.slice(index + 2, end))
        text += "_"
        index = end
        continue
      }
      text += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      text += char
      continue
    }
    if (char === "$" && command[index + 1] === "(") {
      if (command[index + 2] === "(") return { command: text, substitutions, unsafe: true }
      const end = findClosingParen(command, index + 1)
      if (end === -1) return { command: text, substitutions, unsafe: true }
      substitutions.push(command.slice(index + 2, end))
      text += "_"
      index = end
      continue
    }
    text += char
  }
  return { command: text, substitutions, unsafe: quote !== null || escaped }
}

/** A safe value producer, optionally followed by line-limiting filters, may run in `$(...)`. */
function isSafeCommandSubstitution(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  if (
    trimmed.includes("`") ||
    trimmed.includes("$(") ||
    trimmed.includes("<(") ||
    trimmed.includes(">(") ||
    /[|&]\s*$/.test(trimmed)
  ) {
    return false
  }
  const scan = scanShell(trimmed)
  if (scan.unterminated || scan.segments.length === 0) return false
  if (scan.operators.some((operator) => operator !== "pipe")) return false
  for (let index = 0; index < scan.segments.length; index += 1) {
    const raw = scan.segments[index]!
    const masked = scan.structural[index]!
    const withoutFdDup = masked.replace(/\d*>&\d+(?![A-Za-z0-9_])/g, "")
    if (withoutFdDup.includes("&")) return false
    if (hasUnsafeRedirection(withoutFdDup)) return false
    if (index > 0) {
      if (!isSafeSubstitutionLimiter(raw)) return false
      continue
    }
    const segment = stripEnvAssignments(raw)
    if (!segment) return false
    const normalized = normalizeGitInvocation(segment)
    const compact = normalized.replace(/\s+/g, " ").trim()
    const prefix = SAFE_SUBSTITUTION_PREFIXES.find(
      (candidate) => compact === candidate || compact.startsWith(`${candidate} `),
    )
    if (!prefix) return false
    if (prefix === "git branch --show-current" && compact !== prefix) return false
    if (prefix === "pwd" && compact !== "pwd" && compact !== "pwd -P" && compact !== "pwd -L") {
      return false
    }
    if (prefix === "git rev-parse") {
      if (compact === prefix || /['"]/.test(compact)) return false
      const args = compact.slice(prefix.length + 1).split(" ")
      if (args.length === 0) return false
      for (const arg of args) {
        if (!arg) return false
        if (!arg.startsWith("-")) continue
        if (/^--short=\d+$/.test(arg)) continue
        if (!SAFE_REV_PARSE_FLAGS.has(arg)) return false
      }
    }
    if (prefix === "git rev-list" && !isSafeRevListArgs(compact)) return false
    if (!segmentIsSafe(normalized, prefix, maskQuoted(normalized))) return false
  }
  return true
}

/** Whether every segment of `command` is an allowed read-only command. */
export function isReadOnlyShellCommand(command: string, extra: readonly string[] = []): boolean {
  if (!command.trim()) return true
  if (command.includes("`") || command.includes("<(") || command.includes(">(")) {
    return false
  }

  const normalizedCommand = command.replace(/\r\n?/g, "\n")
  const substitution = extractCommandSubstitutions(normalizedCommand)
  if (substitution.unsafe) return false
  for (const inner of substitution.substitutions) {
    if (!isSafeCommandSubstitution(inner)) return false
  }

  const prefixes = normalizePrefixes([...DEFAULT_READ_ONLY_COMMANDS, ...extra])
  const scan = scanShell(substitution.command)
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

/** `git merge-tree` is read-only only in trivial-merge mode: reject write-tree and friends. */
const MERGE_TREE_FLAGS = new Set([
  "--trivial-merge",
  "--messages",
  "--no-messages",
  "-z",
  "--name-only",
  "--allow-unrelated-histories",
  "--no-merge-base",
  "--quiet",
])

function isReadOnlyMergeTree(structural: string): boolean {
  const tokens = structural.trim().split(/\s+/)
  let expectValue = false
  for (const token of tokens.slice(2)) {
    if (expectValue) {
      if (token.startsWith("-")) return false
      expectValue = false
      continue
    }
    if (!token.startsWith("-")) continue
    if (token === "--merge-base") {
      expectValue = true
      continue
    }
    if (!MERGE_TREE_FLAGS.has(token)) return false
  }
  return !expectValue
}

/** Per-command flags that would turn a nominally read-only command into a writer. */
function segmentIsSafe(segment: string, prefix: string, structural: string): boolean {
  const lower = structural.toLowerCase()

  if (prefix === "env" && structural.trim() !== "env") return false
  if (EXACT_READ_ONLY_COMMANDS.has(prefix)) {
    const exact = structural
      .replace(/\d*>&\d+(?![A-Za-z0-9_])/g, "")
      .replace(/\s+/g, " ")
      .trim()
    if (exact !== prefix) return false
  }
  if (prefix === "curl" && !isReadOnlyCurl(structural)) return false

  if (prefix === "find" && /\s-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)(\s|$)/.test(structural)) {
    return false
  }
  if (prefix === "rg" && /(^|\s)--pre(=|\s|$)/.test(structural)) return false
  if (prefix.startsWith("sed") && /(^|\s)(-[A-Za-z]*i|--in-place(?:=|\s|$))/.test(structural)) {
    return false
  }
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
    if (/\bgit\s+merge-tree\b/.test(lower) && !isReadOnlyMergeTree(structural)) {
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

const CURL_FORBIDDEN_SHORT = new Set(["O", "T", "d", "F", "K", "c", "D", "X"])
const CURL_FORBIDDEN_LONG = new Set([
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
 * Read-only curl forms are header mode (`-I`/`--head`) and status checks that
 * discard the response body to `/dev/null` (`-o /dev/null` or
 * `--output=/dev/null`, typically with `-w`). Any output file, request body,
 * method override, config file, or trace file is rejected. Output file paths
 * other than `/dev/null` are never accepted.
 */
function isReadOnlyCurl(structural: string): boolean {
  const tokens = structural.trim().split(/\s+/).slice(1)
  let head = false
  let discardBody = false
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === "--head") {
      head = true
      continue
    }
    if (token.startsWith("--")) {
      const equals = token.indexOf("=")
      const name = equals === -1 ? token.slice(2) : token.slice(2, equals)
      if (name === "output") {
        const value = equals === -1 ? tokens[++index] : token.slice(equals + 1)
        if (value !== "/dev/null") return false
        discardBody = true
        continue
      }
      if (CURL_FORBIDDEN_LONG.has(name)) return false
      continue
    }
    if (token.startsWith("-") && token.length > 1) {
      for (let pos = 1; pos < token.length; pos += 1) {
        const flag = token[pos]!
        if (flag === "I") {
          head = true
          continue
        }
        if (flag === "o") {
          let value = token.slice(pos + 1)
          if (!value) value = tokens[++index] ?? ""
          if (value !== "/dev/null") return false
          discardBody = true
          break
        }
        if (CURL_FORBIDDEN_SHORT.has(flag)) return false
      }
    }
  }
  return head || discardBody
}
