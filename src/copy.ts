/**
 * Copy local files and glob matches from the canonical checkout into a newly
 * created worktree.
 *
 * Worktrees share Git objects but not ignored or uncommitted files, so this is
 * how per-member config (`opencode.jsonc`, `.env`, local fixtures) reaches a
 * session without committing it. Patterns are relative to the source checkout
 * and support `*`, `**`, `?`, and character classes.
 */
import { cp, lstat, mkdir, readdir } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { CopyFilesResult } from "./types.js"

export interface CopyFilesInput {
  readonly sourceDirectory: string
  readonly destinationDirectory: string
  readonly patterns: readonly string[]
}

interface Match {
  readonly path: string
  readonly directory: boolean
}

interface Collected {
  readonly matches: readonly Match[]
  readonly missing: readonly string[]
  readonly invalid: readonly string[]
}

const CASE_INSENSITIVE = process.platform === "win32"

function samePath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return CASE_INSENSITIVE ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Whether `child` is `parent` or lives inside it. */
function isWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/**
 * Normalize a user pattern to forward slashes and reject anything that could
 * read or write outside the checkout.
 */
function normalizePattern(value: string): string | undefined {
  const pattern = value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "")

  if (!pattern || pattern.includes("\0")) return undefined
  if (isAbsolute(pattern) || /^[A-Za-z]:\//.test(pattern)) return undefined

  const parts = pattern.split("/")
  if (parts.some((part) => part === ".." || part === ".git")) return undefined
  return parts.filter((part) => part && part !== ".").join("/")
}

function hasMagic(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?") || pattern.includes("[")
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Translate the glob subset we support into an anchored regular expression. */
function globToRegExp(pattern: string): RegExp {
  let source = "^"

  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!

    if (char === "*") {
      let stars = 1
      while (pattern[index + 1] === "*") {
        stars += 1
        index += 1
      }

      if (stars > 1) {
        if (pattern[index + 1] === "/") {
          index += 1
          source += "(?:.*/)?"
        } else {
          source += ".*"
        }
      } else {
        source += "[^/]*"
      }
      continue
    }

    if (char === "?") {
      source += "[^/]"
      continue
    }

    if (char === "[") {
      const end = pattern.indexOf("]", index + 1)
      if (end === -1) {
        source += "\\["
        continue
      }

      let body = pattern.slice(index + 1, end)
      if (body.startsWith("!")) body = `^${body.slice(1)}`
      source += `[${body}]`
      index = end
      continue
    }

    source += escapeRegExp(char)
  }

  return new RegExp(`${source}$`)
}

/** Longest leading path with no glob characters. */
function staticPrefix(pattern: string): string {
  const parts = pattern.split("/")
  const prefix: string[] = []
  for (const part of parts) {
    if (hasMagic(part)) break
    prefix.push(part)
  }
  return prefix.join("/")
}

/**
 * Add every entry under a directory. Directories are added whole (copying
 * them recursively) unless they contain the destination, in which case we
 * descend so the new worktree cannot be copied into itself.
 */
async function collectDirectory(
  directory: string,
  relativeDirectory: string,
  destination: string,
  matches: Map<string, Match>,
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined)
  if (!entries) return

  for (const entry of entries) {
    if (entry.name === ".git") continue

    const childRelative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
    const childAbsolute = join(directory, entry.name)
    if (samePath(childAbsolute, destination) || isWithin(destination, childAbsolute)) continue

    const directoryEntry = entry.isDirectory() && !entry.isSymbolicLink()
    if (directoryEntry && isWithin(childAbsolute, destination)) {
      await collectDirectory(childAbsolute, childRelative, destination, matches)
      continue
    }

    matches.set(childRelative, { path: childRelative, directory: directoryEntry })
  }
}

/** Walk a glob's static prefix and collect matching paths. */
async function visitGlob(
  directory: string,
  relativeDirectory: string,
  pattern: RegExp,
  destination: string,
  matches: Map<string, Match>,
): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined)
  if (!entries) return false

  let found = false

  for (const entry of entries) {
    if (entry.name === ".git") continue

    const childRelative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
    const childAbsolute = join(directory, entry.name)
    if (samePath(childAbsolute, destination) || isWithin(destination, childAbsolute)) continue

    const directoryEntry = entry.isDirectory() && !entry.isSymbolicLink()
    const matched = pattern.test(childRelative)

    if (matched) {
      found = true
      if (!(directoryEntry && isWithin(childAbsolute, destination))) {
        matches.set(childRelative, { path: childRelative, directory: directoryEntry })
        if (directoryEntry) continue
      }
    }

    if (directoryEntry) {
      if (await visitGlob(childAbsolute, childRelative, pattern, destination, matches)) {
        found = true
      }
    }
  }

  return found
}

async function collectMatches(
  source: string,
  destination: string,
  patterns: readonly string[],
): Promise<Collected> {
  const matches = new Map<string, Match>()
  const missing: string[] = []
  const invalid: string[] = []

  for (const raw of patterns) {
    const pattern = normalizePattern(raw)
    if (!pattern) {
      invalid.push(raw)
      continue
    }

    if (!hasMagic(pattern)) {
      const absolute = resolve(source, pattern)
      if (!isWithin(source, absolute)) {
        invalid.push(raw)
        continue
      }

      const info = await lstat(absolute).catch(() => undefined)
      if (!info) {
        missing.push(raw)
        continue
      }

      if (samePath(absolute, destination) || isWithin(destination, absolute)) continue

      if (info.isDirectory() && isWithin(absolute, destination)) {
        await collectDirectory(absolute, pattern, destination, matches)
      } else {
        matches.set(pattern, { path: pattern, directory: info.isDirectory() })
      }
      continue
    }

    const prefix = staticPrefix(pattern)
    const start = prefix ? resolve(source, prefix) : source
    if (!isWithin(source, start)) {
      invalid.push(raw)
      continue
    }
    if (samePath(start, destination) || isWithin(destination, start)) continue

    const info = await lstat(start).catch(() => undefined)
    if (!info) {
      missing.push(raw)
      continue
    }

    const regex = globToRegExp(pattern)
    let found = false
    const startIsDirectory = info.isDirectory() && !info.isSymbolicLink()

    if (startIsDirectory) {
      if (prefix && regex.test(prefix) && !isWithin(start, destination)) {
        matches.set(prefix, { path: prefix, directory: true })
        found = true
      } else {
        found = await visitGlob(start, prefix, regex, destination, matches)
      }
    } else if (prefix && regex.test(prefix)) {
      matches.set(prefix, { path: prefix, directory: false })
      found = true
    }

    if (!found) missing.push(raw)
  }

  // A selected directory already includes its descendants; drop duplicates.
  const selected = [...matches.values()].sort((a, b) => a.path.length - b.path.length)
  const result: Match[] = []
  for (const match of selected) {
    if (result.some((parent) => parent.directory && isWithin(parent.path, match.path))) continue
    result.push(match)
  }

  return { matches: result, missing, invalid }
}

/** Copy every configured pattern from the canonical checkout into a worktree. */
export async function copyFiles(input: CopyFilesInput): Promise<CopyFilesResult> {
  const source = resolve(input.sourceDirectory)
  const destination = resolve(input.destinationDirectory)

  if (samePath(source, destination)) {
    return { copied: 0, missing: [], invalid: [], failed: [] }
  }

  const collected = await collectMatches(source, destination, input.patterns)
  const failed: { path: string; error: string }[] = []
  let copied = 0

  for (const match of collected.matches) {
    const from = resolve(source, match.path)
    const to = resolve(destination, match.path)

    if (!isWithin(source, from) || !isWithin(destination, to)) {
      failed.push({ path: match.path, error: "resolved outside the copy root" })
      continue
    }

    try {
      await mkdir(dirname(to), { recursive: true })
      await cp(from, to, {
        recursive: match.directory,
        force: true,
        errorOnExist: false,
        dereference: false,
        preserveTimestamps: true,
        verbatimSymlinks: true,
        filter: (sourcePath) => {
          const relativePath = relative(source, sourcePath)
          if (relativePath.split(/[\\/]/).includes(".git")) return false
          return !samePath(sourcePath, destination) && !isWithin(destination, sourcePath)
        },
      })
      copied += 1
    } catch (error) {
      failed.push({ path: match.path, error: String(error) })
    }
  }

  return {
    copied,
    missing: collected.missing,
    invalid: collected.invalid,
    failed,
  }
}
