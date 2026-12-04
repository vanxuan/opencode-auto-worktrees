import type { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { findContinueSession, sameContinuePath, type ContinueSession } from "./continue.js"
import { silentLogger } from "./logger.js"
import { resolveProjectOptions } from "./settings.js"

/**
 * How long to wait for the TUI to settle its `--continue` lookup before
 * falling back to the newest session in the project. The host performs the
 * lookup itself; a real session route means it succeeded and this plugin does
 * nothing. The dummy session route is the broken "continue found no session"
 * state that worktree sessions otherwise leave behind.
 */
const ATTEMPT_DELAYS_MS = [200, 600, 1_500, 3_000] as const

function currentRoute(context: Context) {
  return context.ui.router.current()
}

function continueWaiting(context: Context): boolean {
  const route = currentRoute(context)
  return route.type === "session" && route.sessionID === "dummy"
}

function continueRequested(): boolean {
  return process.argv.slice(2).some((argument) => argument === "-c" || argument === "--continue")
}

/**
 * Whether this startup is still waiting for a continue target. A real session
 * route always wins; a home route only counts when `-c` was requested (the
 * host may leave it there after finding no session in this directory).
 */
function canRecover(context: Context): boolean {
  const route = currentRoute(context)
  if (route.type === "session" && route.sessionID !== "dummy") return false
  return continueWaiting(context) || (route.type === "home" && continueRequested())
}

/**
 * `opencode -c` resolves sessions by exact directory. Auto-worktrees keeps
 * top-level sessions outside the canonical checkout, so the host can leave the
 * TUI on its dummy session. Open the newest session in the same project
 * instead, including one that lives in a worktree.
 */
async function recoverContinue(context: Context): Promise<boolean> {
  const base = context.location ?? context.data.location.default()
  const info = await context.client.location.get({ location: { directory: base.directory } })
  const options = await resolveProjectOptions(context.options, info.project.canonical, silentLogger)
  if (!options.enabled || !options.worktrees.continueLastSession) return false

  const projects = await context.client.project.list()
  const relatedProjects = projects.filter(
    (project) =>
      project.id === info.project.id ||
      sameContinuePath(project.canonical, info.project.canonical),
  )
  const relatedIDs = new Set([info.project.id, ...relatedProjects.map((project) => project.id)])
  const relatedDirectories = new Set<string>([info.project.canonical])
  for (const project of relatedProjects) {
    for (const sandbox of project.sandboxes ?? []) relatedDirectories.add(sandbox)
  }

  const input = (sessions: ContinueSession[]) => ({
    canonical: info.project.canonical,
    projectIDs: [...relatedIDs],
    projects: relatedProjects,
    sessions,
  })

  const global = await context.client.session.list({
    limit: 100,
    order: "desc",
    parentID: null,
    archived: false,
  })
  let target = findContinueSession(input(global.data))
  if (target) return open(context, target)

  // A server that scopes an unfiltered list to the launch directory needs one
  // query per known project or sandbox directory to see worktree sessions.
  const byID = new Map<string, ContinueSession>()
  for (const session of global.data) byID.set(session.id, session)
  const queries = [
    ...[...relatedIDs].map((project) =>
      context.client.session.list({
        project,
        limit: 100,
        order: "desc",
        parentID: null,
        archived: false,
      }),
    ),
    ...[...relatedDirectories].map((directory) =>
      context.client.session.list({
        directory,
        limit: 100,
        order: "desc",
        parentID: null,
        archived: false,
      }),
    ),
  ]
  const responses = await Promise.allSettled(queries)
  for (const response of responses) {
    if (response.status !== "fulfilled") continue
    for (const session of response.value.data) byID.set(session.id, session)
  }
  target = findContinueSession(input([...byID.values()]))
  return target ? open(context, target) : false
}

async function open(context: Context, session: ContinueSession): Promise<boolean> {
  if (!canRecover(context)) return false
  await context.data.session.sync(session.id).catch(() => undefined)
  if (!canRecover(context)) return false
  context.ui.router.navigate({ type: "session", sessionID: session.id })
  return true
}

const plugin: Plugin.Definition = {
  id: "auto-worktrees.tui",

  setup(context) {
    let stopped = false
    let finished = false
    let recovering = false
    const timers = new Set<ReturnType<typeof setTimeout>>()

    const clearTimers = () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }

    const attempt = async (delay: number) => {
      if (stopped || finished || recovering) return
      try {
        const route = currentRoute(context)
        if (route.type === "session" && route.sessionID !== "dummy") {
          // The host's own continue lookup succeeded; never override it.
          finished = true
          clearTimers()
          return
        }
        if (!continueWaiting(context) && !(delay >= 1_500 && canRecover(context))) return
        recovering = true
        try {
          if (await recoverContinue(context)) {
            finished = true
            clearTimers()
          }
        } finally {
          recovering = false
        }
      } catch {
        // A TUI companion must never break startup. Try again on the next tick.
      }
    }

    for (const delay of ATTEMPT_DELAYS_MS) {
      const timer = setTimeout(() => {
        timers.delete(timer)
        void attempt(delay)
      }, delay)
      timers.add(timer)
    }

    const stopConnecting = context.data.on("server.connected", () => void attempt(600))

    return () => {
      stopped = true
      stopConnecting()
      clearTimers()
    }
  },
}

export default plugin
