/**
 * Pick the session that `opencode -c` should resume when the host's own
 * continue lookup found nothing in the launch directory.
 *
 * The host scopes `--continue` to sessions whose stored location exactly
 * matches the directory the TUI started in. Auto-worktrees moves top-level
 * sessions out of that directory, so the lookup comes up empty. The TUI
 * companion uses this helper to fall back to the newest top-level session in
 * the same project, including sessions in its worktrees.
 *
 * Kept pure and host-free so the selection rules stay unit-testable without a
 * running TUI.
 */

export interface ContinueProject {
  readonly id: string
  readonly canonical: string
  readonly sandboxes?: readonly string[]
}

export interface ContinueSession {
  readonly id: string
  readonly projectID: string
  readonly parentID?: string
  readonly archived?: boolean
  readonly location: { readonly directory: string }
  readonly time: { readonly updated: number }
}

export interface ContinueInput {
  /** Canonical checkout of the project the TUI started in. */
  readonly canonical: string
  /** Known project ids for that checkout, when the caller has them. */
  readonly projectIDs?: readonly string[]
  readonly projects: readonly ContinueProject[]
  readonly sessions: readonly ContinueSession[]
}

function pathKey(value: string): string {
  // Windows treats both separators as path syntax and folds case. POSIX does
  // neither: `\` is an ordinary filename character there, so a Windows-looking
  // string is a genuinely different path and must not be folded into the POSIX
  // one. Folding it made two distinct checkouts compare equal.
  const windows = process.platform === "win32"
  const unified = windows ? value.replace(/\\/g, "/") : value
  const normalized = unified.replace(/\/+$/, "") || "/"
  return windows ? normalized.toLowerCase() : normalized
}

/** Compare two absolute checkout paths, tolerating Windows case and separators. */
export function sameContinuePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right)
}

/**
 * The newest non-child session that belongs to the canonical checkout or one
 * of its worktrees. Returns `undefined` when the project has no session yet.
 */
export function findContinueSession(input: ContinueInput): ContinueSession | undefined {
  const canonical = pathKey(input.canonical)
  const projectIDs = new Set(input.projectIDs ?? [])
  const directories = new Set<string>([canonical])

  for (const project of input.projects) {
    if (!sameContinuePath(project.canonical, input.canonical)) continue
    projectIDs.add(project.id)
    for (const sandbox of project.sandboxes ?? []) directories.add(pathKey(sandbox))
  }

  let newest: ContinueSession | undefined
  for (const session of input.sessions) {
    if (session.parentID || session.archived) continue
    const directory = pathKey(session.location.directory)
    if (!projectIDs.has(session.projectID) && !directories.has(directory)) continue
    if (!newest || session.time.updated > newest.time.updated) newest = session
  }
  return newest
}
