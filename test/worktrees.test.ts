import assert from "node:assert/strict"
import { test } from "node:test"
import { branchName, createWorktreeManager, worktreeName } from "../src/worktrees.js"
import type { RelevantEvent } from "../src/types.js"
import { makeHost, memoryLogger, session } from "./helpers.js"

const created = (sessionID: string, extra: { parentID?: string; directory?: string } = {}): RelevantEvent => ({
  type: "session.created",
  data: {
    sessionID,
    ...(extra.parentID ? { parentID: extra.parentID } : {}),
    ...(extra.directory ? { location: { directory: extra.directory } } : {}),
  },
})

const deleted = (sessionID: string): RelevantEvent => ({
  type: "session.deleted",
  data: { sessionID },
})

test("first ensure refreshes stale host worktree inventory once", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    worktrees: [{ directory: "/old/missing" }, { directory: "/project" }],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.ensure("ses_1")

  assert.equal(f.refreshWorktreesCalls, 1)
  assert.deepEqual(await f.host.listWorktrees(), [{ directory: "/project" }])
  const refreshed = entries.find((entry) => entry.message === "worktree inventory refreshed")
  assert.equal(refreshed?.details?.pruned, 1)
  assert.equal(refreshed?.details?.discovered, 0)

  await manager.ensure("ses_1")
  assert.equal(f.refreshWorktreesCalls, 1)
})

test("a failed inventory refresh does not block ensure", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    refreshWorktreesError: new Error("refresh unavailable"),
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.ensure("ses_1")

  assert.equal(f.refreshWorktreesCalls, 1)
  assert.equal(f.sessions.get("ses_1")?.directory, "/worktrees/session-ses_1")
  assert.ok(
    entries.some(
      (entry) =>
        entry.level === "warn" &&
        entry.message === "failed to refresh worktree inventory",
    ),
  )
})

test("worktree.updated drops a record when its directory disappeared externally", async () => {
  const record = {
    sessionID: "ses_1",
    projectID: "proj_1",
    directory: "/worktrees/session-ses_1",
    createdAt: 1,
    updatedAt: 1,
    state: "active" as const,
  }
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/session-ses_1" })],
    worktreeState: { directory: "/project", projectID: "proj_1", records: [record] },
    paths: ["/worktrees/session-ses_1"],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  f.deletePath("/worktrees/session-ses_1")
  await manager.handle({ type: "worktree.updated", data: { projectID: "other_proj" } })
  assert.deepEqual(f.getWorktreeState()?.records, [record])

  await manager.handle({ type: "worktree.updated", data: { projectID: "proj_1" } })

  assert.deepEqual(f.getWorktreeState()?.records, [])
  assert.ok(
    entries.some(
      (entry) =>
        entry.level === "warn" &&
        entry.message === "recorded worktree directory is missing; dropped record" &&
        entry.details?.sessionID === "ses_1",
    ),
  )
})

test("worktree and branch names are stable and path-safe", () => {
  assert.equal(worktreeName("session-", "ses_1"), "session-ses_1")
  assert.equal(worktreeName("../", "ses_1"), "-ses_1")
  assert.equal(worktreeName("..", "ses_1"), "ses_1")
  assert.equal(branchName("session/", "ses_1"), "session/ses_1")
  assert.equal(branchName(" feature// ", "SES_1"), "feature/ses_1")
})

test("ensure creates a worktree, attaches a branch, and moves the session", async () => {
  const f = makeHost({ sessions: [session("ses_1", { updatedAt: 1 })] })
  const { logger, entries } = memoryLogger()
  const activated: string[] = []
  const manager = createWorktreeManager(f.host, logger, {
    onActivated: (sessionID) => {
      activated.push(sessionID)
    },
  })

  await manager.ensure("ses_1")

  assert.deepEqual(f.createdWorktrees, [
    {
      projectID: "proj_1",
      name: "session-ses_1",
      directory: "/worktrees/session-ses_1",
    },
  ])
  assert.deepEqual(f.branches, [
    { directory: "/worktrees/session-ses_1", branch: "session/ses_1" },
  ])
  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.deepEqual(activated, ["ses_1"])
  assert.equal(f.sessions.get("ses_1")?.directory, "/worktrees/session-ses_1")

  const record = f.getWorktreeState()?.records[0]
  assert.equal(record?.state, "active")
  assert.equal(record?.branch, "session/ses_1")
  assert.equal(record?.directory, "/worktrees/session-ses_1")
  assert.ok(
    entries.some(
      (entry) =>
        entry.level === "debug" &&
        entry.message === "creating worktree" &&
        entry.details?.name === "session-ses_1",
    ),
  )
  assert.ok(entries.some((entry) => entry.message === "worktree created"))
  assert.ok(entries.some((entry) => entry.message === "branch attached"))

  await manager.ensure("ses_1")
  assert.ok(entries.some((entry) => entry.message === "ensure steady"))
})

test("a prompt right after the move does not repeat it when the lookup still reports canonical", async () => {
  const f = makeHost({ sessions: [session("ses_1")] })
  const { logger, entries } = memoryLogger()
  let lookups = 0
  const host = {
    ...f.host,
    // The host's session lookup can lag its own move: the prompt hook's
    // ensure then still sees the canonical directory. It must trust the move
    // that just completed instead of moving the session to where it is.
    async getSessionAnywhere(sessionID: string) {
      lookups += 1
      if (lookups === 2) return session("ses_1", { directory: "/project" })
      return f.host.getSessionAnywhere(sessionID)
    },
  }
  const manager = createWorktreeManager(host, logger)

  await manager.ensure("ses_1")
  await manager.ensure("ses_1")

  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.ok(
    entries.some(
      (entry) =>
        entry.message === "ensure skipped" &&
        entry.details?.reason === "session-move-not-visible",
    ),
  )
})

test("copies configured local files into a new worktree before moving the session", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    options: { worktrees: { copyFiles: ["opencode.json", ".env*"] } },
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.ensure("ses_1")

  assert.deepEqual(f.copyFilesCalls, [
    {
      destinationDirectory: "/worktrees/session-ses_1",
      patterns: ["opencode.json", ".env*"],
    },
  ])
  assert.ok(f.sequence.indexOf("copy") < f.sequence.indexOf("move"))
})

test("a failed copy does not block the worktree move", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    copyFilesError: new Error("copy unavailable"),
    options: { worktrees: { copyFiles: ["opencode.json"] } },
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.ensure("ses_1")

  assert.equal(f.sessions.get("ses_1")?.directory, "/worktrees/session-ses_1")
  assert.equal(
    entries.some(
      (entry) => entry.level === "warn" && entry.message.includes("copy local files"),
    ),
    true,
  )
})

test("ensure skips child sessions and sessions already outside the canonical checkout", async () => {
  const f = makeHost({
    sessions: [
      session("ses_parent"),
      session("ses_child", { parentID: "ses_parent" }),
      session("ses_manual", { directory: "/worktrees/manual" }),
    ],
    paths: ["/worktrees/manual"],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.ensure("ses_child")
  await manager.ensure("ses_manual")

  assert.equal(f.createdWorktrees.length, 0)
  assert.equal(f.movedSessions.length, 0)
})

test("ensure does nothing when the checkout has no worktree source", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    supportsWorktrees: false,
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.ensure("ses_1")

  assert.equal(f.worktreeCreateAttempts, 0)
  assert.equal(f.movedSessions.length, 0)
  assert.equal(
    entries.some((entry) => entry.level === "warn" && entry.message.includes("not a Git work tree")),
    true,
  )
})

test("a missing host worktree source disables isolation without blocking later prompts", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    createWorktreeError: new Error("Worktree.SourceDirectoryNotFoundError"),
  })
  const { logger, entries } = memoryLogger()
  let unavailable = 0
  const manager = createWorktreeManager(f.host, logger, {
    onUnavailable: () => {
      unavailable += 1
    },
  })

  await manager.ensure("ses_1")
  await manager.ensure("ses_1")

  assert.equal(f.worktreeCreateAttempts, 1)
  assert.equal(f.movedSessions.length, 0)
  assert.equal(f.getWorktreeState()?.records.length ?? 0, 0)
  assert.equal(unavailable, 1)
  assert.equal(
    entries.some((entry) => entry.level === "error" && entry.message.includes("worktree isolation unavailable")),
    true,
  )
})

test("session.deleted removes the worktree and clears the record", async () => {
  const f = makeHost({ sessions: [session("ses_1")] })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  assert.deepEqual(f.removedWorktrees, [
    { projectID: "proj_1", directory: "/worktrees/session-ses_1", force: true },
  ])
  assert.deepEqual(f.getWorktreeState()?.records, [])
  assert.equal(f.sessions.get("ses_1")?.directory, "/worktrees/session-ses_1")
  assert.deepEqual(f.deletedBranches, [])
  const removed = entries.find((entry) => entry.message === "worktree removed")
  assert.equal(removed?.details?.dirtyFiles, 0)
  assert.equal(removed?.details?.deletedBranch, null)
})

test("forceRemove false keeps the non-forced removal path and warns about dirt", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    options: { worktrees: { forceRemove: false } },
    dirtyFiles: 2,
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  assert.deepEqual(f.removedWorktrees, [
    { projectID: "proj_1", directory: "/worktrees/session-ses_1", force: false },
  ])
  const warning = entries.find(
    (entry) => entry.level === "warn" && entry.message.includes("removal may fail"),
  )
  assert.equal(warning?.details?.dirtyFiles, 2)
})

test("dirty worktree removal warns and reports the discarded file count", async () => {
  const f = makeHost({ sessions: [session("ses_1")], dirtyFiles: 3 })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  const warning = entries.find(
    (entry) => entry.level === "warn" && entry.message.includes("will be discarded"),
  )
  assert.equal(warning?.details?.dirtyFiles, 3)
  const removed = entries.find((entry) => entry.message === "worktree removed")
  assert.equal(removed?.details?.dirtyFiles, 3)
  assert.equal(removed?.details?.deletedBranch, null)
})

test("an unavailable dirty check does not block removal", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    dirtyFileError: new Error("git status failed"),
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  assert.equal(f.getWorktreeState()?.records.length ?? 0, 0)
  assert.equal(entries.some((entry) => entry.level === "warn" && entry.message.includes("dirty")), false)
  const removed = entries.find((entry) => entry.message === "worktree removed")
  assert.equal(removed?.details?.dirtyFiles, null)
})

test("deleteBranches removes the recorded branch after a merged removal", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    options: { worktrees: { deleteBranches: true, baseBranch: "origin/main" } },
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  assert.deepEqual(f.deletedBranches, [
    { directory: "/project", branch: "session/ses_1", baseBranch: "origin/main" },
  ])
  assert.ok(entries.some((entry) => entry.message === "deleted worktree branch"))
  const removed = entries.find((entry) => entry.message === "worktree removed")
  assert.equal(removed?.details?.deletedBranch, true)
})

test("deleteBranches leaves an unmerged branch in place", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    options: { worktrees: { deleteBranches: true } },
    branchDeleteResult: false,
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  assert.deepEqual(f.deletedBranches, [
    { directory: "/project", branch: "session/ses_1" },
  ])
  assert.ok(entries.some((entry) => entry.message === "worktree branch left in place"))
  const removed = entries.find((entry) => entry.message === "worktree removed")
  assert.equal(removed?.details?.deletedBranch, false)
})

test("a branch deletion failure does not fail worktree removal", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    options: { worktrees: { deleteBranches: true } },
    branchDeleteError: new Error("branch locked"),
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  assert.equal(f.getWorktreeState()?.records.length ?? 0, 0)
  assert.ok(entries.some((entry) => entry.level === "warn" && entry.message.includes("delete worktree branch")))
  const removed = entries.find((entry) => entry.message === "worktree removed")
  assert.equal(removed?.details?.deletedBranch, false)
})

test("a failed removal keeps a retryable removing record", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    removeWorktreeError: new Error("dirty worktree"),
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)
  await manager.ensure("ses_1")

  await manager.handle(deleted("ses_1"))

  const record = f.getWorktreeState()?.records[0]
  assert.equal(record?.state, "removing")
  assert.match(record?.error ?? "", /dirty worktree/)
})

test("a failed move leaves a pending record that a later ensure completes", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    moveError: new Error("move unavailable"),
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await assert.rejects(manager.ensure("ses_1"), /Failed to move session ses_1/)

  const pending = f.getWorktreeState()?.records[0]
  assert.equal(pending?.state, "pending-move")
  assert.match(pending?.error ?? "", /move unavailable/)

  const retryHost = makeHost({
    sessions: [session("ses_1")],
    worktreeState: f.getWorktreeState(),
    paths: ["/worktrees/session-ses_1"],
  })
  const retry = createWorktreeManager(retryHost.host, memoryLogger().logger)
  await retry.ensure("ses_1")

  assert.equal(retryHost.getWorktreeState()?.records[0]?.state, "active")
  assert.deepEqual(retryHost.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
})

test("ensure does not create a second worktree while removal is still failing", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    removeWorktreeError: new Error("dirty worktree"),
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "removing",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await assert.rejects(manager.ensure("ses_1"), /still being removed/)
  assert.equal(f.createdWorktrees.length, 0)
  assert.equal(f.getWorktreeState()?.records[0]?.state, "removing")
})

test("branch creation falls back to a suffixed name, then to detached HEAD", async () => {
  const fallbackHost = makeHost({
    sessions: [session("ses_1")],
    branchError: new Error("branch exists"),
    branchFailFor: "session/ses_1",
  })
  const fallback = createWorktreeManager(fallbackHost.host, memoryLogger().logger)
  await fallback.ensure("ses_1")

  assert.deepEqual(fallbackHost.branches, [
    { directory: "/worktrees/session-ses_1", branch: "session/ses_1-ses_1" },
  ])
  assert.equal(
    fallbackHost.getWorktreeState()?.records[0]?.branch,
    "session/ses_1-ses_1",
  )

  const detachedHost = makeHost({
    sessions: [session("ses_1")],
    branchError: new Error("git unavailable"),
  })
  const { logger, entries } = memoryLogger()
  const detached = createWorktreeManager(detachedHost.host, logger)
  await detached.ensure("ses_1")

  assert.equal(detachedHost.getWorktreeState()?.records[0]?.branch, undefined)
  assert.equal(
    entries.some(
      (entry) => entry.level === "warn" && entry.message.includes("stays detached"),
    ),
    true,
  )
})

test("startup retries a pending move and marks the worktree active", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "pending-move",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
  })
  const activated: string[] = []
  const manager = createWorktreeManager(f.host, memoryLogger().logger, {
    onActivated: (sessionID) => {
      activated.push(sessionID)
    },
  })

  await manager.start()
  manager.stop()

  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.equal(f.getWorktreeState()?.records[0]?.state, "active")
  assert.deepEqual(activated, ["ses_1"])
})

test("startup restores an active worktree when its session is back in canonical", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.start()
  manager.stop()

  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.equal(f.removedWorktrees.length, 0)
  assert.equal(f.getWorktreeState()?.records[0]?.state, "active")
})

test("startup explains a missing recorded worktree and how it is recovered", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/project" })],
    paths: ["/project"],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.start()
  manager.stop()

  const warning = entries.find(
    (entry) => entry.message === "recorded worktree directory is missing; dropped record",
  )
  assert.equal(warning?.level, "warn")
  assert.equal(warning?.details?.sessionDirectory, "/project")
  assert.equal(warning?.details?.recovery, "recreated on the next prompt")
})

test("startup adopts an existing worktree whose state was lost", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/session-ses_1" })],
    paths: ["/worktrees/session-ses_1"],
    worktrees: [{ directory: "/worktrees/session-ses_1", strategy: "git" }],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.start()
  manager.stop()

  const record = f.getWorktreeState()?.records[0]
  assert.equal(record?.sessionID, "ses_1")
  assert.equal(record?.state, "active")
  assert.equal(f.createdWorktrees.length, 0)
})

test("startup debug logging summarizes adoption decisions", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/session-ses_1" })],
    paths: ["/worktrees/session-ses_1", "/worktrees/unrelated"],
    worktrees: [
      { directory: "/worktrees/session-ses_1", strategy: "git" },
      { directory: "/worktrees/unrelated", strategy: "git" },
    ],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.start()
  manager.stop()

  const summary = entries.find((entry) => entry.message === "worktree adoption")
  assert.equal(summary?.level, "debug")
  assert.equal(summary?.details?.adopted, 1)
  assert.deepEqual(summary?.details?.skipped, { "prefix-mismatch": 1 })

  const complete = entries.find((entry) => entry.message === "worktree reconciliation complete")
  const { durationMs, ...details } = complete?.details ?? {}
  assert.equal(typeof durationMs, "number")
  assert.deepEqual(details, {
    records: 1,
    active: 1,
    pending: 0,
    removing: 0,
    moved: 0,
    removed: 0,
    dropped: 0,
    discovered: 2,
    adopted: 1,
    skipped: { "prefix-mismatch": 1 },
  })
})

test("startup adoption treats equivalent canonical and recorded paths as routine skips", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/session-ses_1" })],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
    worktrees: [
      { directory: "/project/", strategy: "git" },
      { directory: "/worktrees/session-ses_1/", strategy: "git" },
    ],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.start()
  manager.stop()

  const complete = entries.find((entry) => entry.message === "worktree reconciliation complete")
  const { durationMs, ...details } = complete?.details ?? {}
  assert.equal(typeof durationMs, "number")
  assert.equal(details.discovered, 2)
  assert.equal(details.adopted, 0)
  assert.deepEqual(details.skipped, { canonical: 1, known: 1 })
})

test("startup adoption matches forward-slash inventory with backslash records on Windows", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows path semantics")
    return
  }
  const f = makeHost({
    directory: "C:\\project",
    sessions: [session("ses_1", { directory: "C:\\worktrees\\session-ses_1" })],
    worktreeState: {
      directory: "C:\\project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "C:\\worktrees\\session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["C:/worktrees/session-ses_1", "C:\\worktrees\\session-ses_1"],
    worktrees: [
      { directory: "C:/project/", strategy: "git" },
      { directory: "C:/worktrees/session-ses_1", strategy: "git" },
    ],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.start()
  manager.stop()

  const complete = entries.find((entry) => entry.message === "worktree reconciliation complete")
  const { durationMs, ...details } = complete?.details ?? {}
  assert.equal(typeof durationMs, "number")
  assert.equal(details.discovered, 2)
  assert.equal(details.adopted, 0)
  assert.deepEqual(details.skipped, { canonical: 1, known: 1 })
})

test("startup logs one summary and no per-record already-active lines", async () => {
  const f = makeHost({
    sessions: [
      session("ses_1", { directory: "/worktrees/session-ses_1" }),
      session("ses_2", { directory: "/worktrees/session-ses_2" }),
    ],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
        {
          sessionID: "ses_2",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_2",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1", "/worktrees/session-ses_2"],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.start()
  manager.stop()

  assert.equal(
    entries.some((entry) => entry.message === "worktree record already active"),
    false,
  )
  const summaries = entries.filter((entry) => entry.message === "worktree reconciliation complete")
  assert.equal(summaries.length, 1)
  const { durationMs, ...details } = summaries[0]?.details ?? {}
  assert.equal(typeof durationMs, "number")
  assert.deepEqual(details, {
    records: 2,
    active: 2,
    pending: 0,
    removing: 0,
    moved: 0,
    removed: 0,
    dropped: 0,
    discovered: 0,
    adopted: 0,
    skipped: {},
  })
  // The old boot block is gone; the summary carries its counts.
  for (const removed of ["worktree support", "worktree state loaded", "worktree inventory", "worktree adoption"]) {
    assert.equal(entries.some((entry) => entry.message === removed), false)
  }
})

test("session moved reports separate create, move, and total timings", async () => {
  const f = makeHost({ sessions: [session("ses_1")] })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.ensure("ses_1")

  const created = entries.find((entry) => entry.message === "worktree created")
  assert.equal(typeof created?.details?.createMs, "number")
  assert.equal("durationMs" in (created?.details ?? {}), false)

  const moved = entries.find((entry) => entry.message === "session moved to worktree")
  assert.equal(typeof moved?.details?.createMs, "number")
  assert.equal(typeof moved?.details?.moveMs, "number")
  assert.equal(typeof moved?.details?.totalMs, "number")
  assert.equal("durationMs" in (moved?.details ?? {}), false)
})

test("startup adopts an existing worktree and moves the canonical session into it", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    paths: ["/worktrees/session-ses_1"],
    worktrees: [{ directory: "/worktrees/session-ses_1", strategy: "git" }],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.start()
  manager.stop()

  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.equal(f.getWorktreeState()?.records[0]?.state, "active")
  assert.equal(f.createdWorktrees.length, 0)
})

test("a failed session lookup does not remove a recorded worktree", async () => {
  const f = makeHost({
    getError: new Error("api down"),
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.start()
  manager.stop()

  assert.equal(f.getWorktreeState()?.records.length, 1)
  assert.equal(f.removedWorktrees.length, 0)
  assert.equal(
    entries.some(
      (entry) =>
        entry.level === "error" &&
        entry.message.includes("leaving record untouched"),
    ),
    true,
  )
})

test("seedOnStart isolates existing top-level sessions but not children", async () => {
  const f = makeHost({
    sessions: [
      session("ses_1", { updatedAt: 1 }),
      session("ses_child", { parentID: "ses_1", updatedAt: 2 }),
    ],
    options: { worktrees: { seedOnStart: true } },
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.start()
  manager.stop()

  assert.equal(f.createdWorktrees.length, 1)
  assert.equal(f.createdWorktrees[0]?.name, "session-ses_1")
  assert.equal(f.createdWorktrees[0]?.name.includes("ses_child"), false)
})

test("session.created creates a worktree but child events are ignored", async () => {
  const f = makeHost({ sessions: [session("ses_1")] })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.handle(created("ses_child", { parentID: "ses_parent" }))
  await manager.handle(created("ses_1"))

  assert.equal(f.createdWorktrees.length, 1)
  assert.equal(f.createdWorktrees[0]?.name, "session-ses_1")
})

test("a duplicated session.moved event is logged once", async () => {
  const f = makeHost({ paths: ["/worktrees/session-ses_x"] })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)
  const event: RelevantEvent = {
    type: "session.moved",
    data: { sessionID: "ses_x", location: { directory: "/worktrees/session-ses_x" } },
  }

  await manager.handle(event)
  await manager.handle(event)

  assert.equal(entries.filter((entry) => entry.message === "worktree session.moved").length, 1)
})

test("events from another project are ignored", async () => {
  const f = makeHost({ sessions: [session("ses_1")] })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.handle({
    type: "session.created",
    data: { sessionID: "ses_1", projectID: "proj_2" },
  })
  await manager.handle({
    type: "session.moved",
    data: {
      sessionID: "ses_1",
      projectID: "proj_2",
      location: { directory: "/worktrees/session-ses_1" },
    },
  })

  assert.equal(f.createdWorktrees.length, 0)
  assert.equal(f.movedSessions.length, 0)
  assert.equal(entries.filter((entry) => entry.message === "worktree session.created").length, 0)
  assert.equal(entries.filter((entry) => entry.message === "worktree session.moved").length, 0)
})

test("ensure adopts a correctly named worktree when its record was lost", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/session-ses_1" })],
    paths: ["/worktrees/session-ses_1"],
    worktrees: [{ directory: "/worktrees/session-ses_1", strategy: "git" }],
  })
  const { logger, entries } = memoryLogger()
  const activated: string[] = []
  const manager = createWorktreeManager(f.host, logger, {
    onActivated: (sessionID) => {
      activated.push(sessionID)
    },
  })

  await manager.ensure("ses_1")

  assert.equal(f.createdWorktrees.length, 0)
  assert.equal(f.movedSessions.length, 0)
  assert.deepEqual(activated, ["ses_1"])
  const record = f.getWorktreeState()?.records[0]
  assert.equal(record?.sessionID, "ses_1")
  assert.equal(record?.directory, "/worktrees/session-ses_1")
  assert.equal(record?.state, "active")
  assert.ok(entries.some((entry) => entry.message === "adopted existing worktree"))
})

test("ensure recreates a worktree when the resumed session directory is missing", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/session-ses_1" })],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.ensure("ses_1")

  assert.equal(f.createdWorktrees.length, 1)
  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.equal(f.getWorktreeState()?.records[0]?.state, "active")
  assert.ok(
    entries.some(
      (entry) =>
        entry.level === "warn" && entry.message === "session directory is missing; recreating its worktree",
    ),
  )
})

test("ensure restores a session whose current directory disappeared instead of leaving it", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/gone" })],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.ensure("ses_1")

  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.equal(f.removedWorktrees.length, 0)
})

test("startup drops the record but keeps a worktree the user moved the session out of", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/manual" })],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1", "/worktrees/manual"],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.start()
  manager.stop()

  assert.equal(f.removedWorktrees.length, 0)
  assert.equal(f.getWorktreeState()?.records.length, 0)
  assert.ok(
    entries.some(
      (entry) =>
        entry.level === "warn" &&
        entry.message === "recorded worktree no longer owns its session; dropping record and leaving the worktree",
    ),
  )
})

test("startup restores a session whose directory disappeared instead of removing its worktree", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/gone" })],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.start()
  manager.stop()

  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.equal(f.removedWorktrees.length, 0)
  assert.equal(f.getWorktreeState()?.records[0]?.state, "active")
})

test("session.moved adopts a correctly named worktree whose record was lost", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/session-ses_1" })],
    paths: ["/worktrees/session-ses_1"],
    worktrees: [{ directory: "/worktrees/session-ses_1", strategy: "git" }],
  })
  const manager = createWorktreeManager(f.host, memoryLogger().logger)

  await manager.handle({
    type: "session.moved",
    data: { sessionID: "ses_1", location: { directory: "/worktrees/session-ses_1" } },
  })

  assert.equal(f.getWorktreeState()?.records[0]?.state, "active")
  assert.equal(f.createdWorktrees.length, 0)
})

test("session.moved repairs a destination that no longer exists", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { directory: "/worktrees/gone" })],
    worktreeState: {
      directory: "/project",
      projectID: "proj_1",
      records: [
        {
          sessionID: "ses_1",
          projectID: "proj_1",
          directory: "/worktrees/session-ses_1",
          createdAt: 1,
          updatedAt: 2,
          state: "active",
        },
      ],
    },
    paths: ["/worktrees/session-ses_1"],
  })
  const { logger, entries } = memoryLogger()
  const manager = createWorktreeManager(f.host, logger)

  await manager.handle({
    type: "session.moved",
    data: { sessionID: "ses_1", location: { directory: "/worktrees/gone" } },
  })

  assert.deepEqual(f.movedSessions, [
    { sessionID: "ses_1", directory: "/worktrees/session-ses_1" },
  ])
  assert.ok(
    entries.some(
      (entry) =>
        entry.level === "warn" &&
        entry.message === "session moved to a missing directory; repairing",
    ),
  )
})
