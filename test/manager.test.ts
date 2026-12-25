import assert from "node:assert/strict"
import { test } from "node:test"
import { silentLogger } from "../src/logger.js"
import { createManager } from "../src/manager.js"
import type { RelevantEvent, WriterRecord } from "../src/types.js"
import { makeHost, memoryLogger, session, streamOf } from "./helpers.js"

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

const recordFor = (writerSessionID?: string, reason = "claim"): WriterRecord => ({
  directory: "/project",
  projectID: "proj_1",
  ...(writerSessionID ? { writerSessionID } : {}),
  updatedAt: 1,
  reason,
})

const created = (
  sessionID: string,
  extra: { parentID?: string; directory?: string } = {},
): RelevantEvent => ({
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

test("startup claims the most recently updated top-level session", async () => {
  const f = makeHost({
    sessions: [
      session("ses_old", { updatedAt: 10 }),
      session("ses_new", { updatedAt: 20 }),
      session("ses_child", { parentID: "ses_new", updatedAt: 30 }),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  try {
    assert.equal((await manager.status("ses_new")).isWriter, true)
    assert.equal((await manager.status("ses_old")).isWriter, false)
    assert.equal((await manager.status("ses_child")).isWriter, true)
    assert.equal(f.getRecord()?.writerSessionID, "ses_new")
  } finally {
    manager.stop()
  }
})

test("startup distinguishes a loaded record from an active writer", async () => {
  const f = makeHost({
    record: recordFor(undefined, "writer-moved"),
    sessions: [],
  })
  const { logger, entries } = memoryLogger()
  const manager = createManager(f.host, logger)

  await manager.start()
  manager.stop()

  const state = entries.find((entry) => entry.message === "writer state")
  assert.equal(state?.level, "debug")
  assert.deepEqual(state?.details, {
    found: true,
    loaded: true,
    hasWriter: false,
    writerSessionID: null,
    reason: "writer-moved",
  })

  const noSession = entries.find(
    (entry) => entry.message === "no canonical session available to claim writer",
  )
  assert.equal(noSession?.level, "debug")
  assert.equal(
    entries.some((entry) => entry.message === "no top-level session available to claim writer"),
    false,
  )
})

test("startup does not auto-claim after an explicit release", async () => {
  const f = makeHost({
    record: recordFor(undefined, "release"),
    sessions: [session("ses_1", { updatedAt: 1 })],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  try {
    const status = await manager.status("ses_1")
    assert.equal(status.isWriter, false)
    assert.equal(status.writerSessionID, undefined)
    assert.equal(f.writes.length, 0)
  } finally {
    manager.stop()
  }
})

test("startup keeps the writer record when the session list fails", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    listError: new Error("api down"),
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  try {
    assert.equal(f.getRecord()?.writerSessionID, "ses_1")
    assert.equal(f.writes.length, 0)
  } finally {
    manager.stop()
  }
})

test("startup adopts a writer record after project re-identification", async () => {
  const f = makeHost({
    record: { ...recordFor("ses_1"), projectID: "proj_2" },
    sessions: [session("ses_1", { updatedAt: 1 })],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  try {
    const status = await manager.status("ses_1")
    assert.equal(status.isWriter, true)
    assert.equal(status.writerSessionID, "ses_1")
    assert.equal(f.writes.length, 0)
  } finally {
    manager.stop()
  }
})

test("startup replaces a writer that no longer exists", async () => {
  const f = makeHost({
    record: recordFor("ses_gone"),
    sessions: [session("ses_live", { updatedAt: 5 })],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  try {
    assert.equal(f.getRecord()?.writerSessionID, "ses_live")
    assert.deepEqual(
      f.writes.map((write) => write.reason),
      ["writer-missing", "auto"],
    )
  } finally {
    manager.stop()
  }
})

test("the writerSessionID option pins the writer", async () => {
  const f = makeHost({
    sessions: [session("ses_1", { updatedAt: 1 }), session("ses_2", { updatedAt: 2 })],
    options: { writerSessionID: "ses_1" },
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  try {
    const status = await manager.status("ses_1")
    assert.equal(status.isWriter, true)
    assert.equal(status.reason, "option")
    assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  } finally {
    manager.stop()
  }
})

test("archived sessions are never chosen as writer", async () => {
  const f = makeHost({
    sessions: [
      session("ses_archived", { updatedAt: 100, archived: true }),
      session("ses_live", { updatedAt: 1 }),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  try {
    assert.equal(f.getRecord()?.writerSessionID, "ses_live")
  } finally {
    manager.stop()
  }
})

test("session.created claims the writer when none is recorded", async () => {
  const f = makeHost()
  const manager = createManager(f.host, silentLogger)

  await manager.handle(created("ses_1"))

  assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  assert.equal(f.getRecord()?.reason, "auto")
})

test("session.created does not steal from a live writer", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1", { updatedAt: 1 })],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle(created("ses_2"))

  assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  assert.equal(f.writes.length, 0)
})

test("session.created replaces a writer that no longer exists", async () => {
  const f = makeHost({
    record: recordFor("ses_gone"),
    sessions: [],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle(created("ses_new"))

  assert.equal(f.getRecord()?.writerSessionID, "ses_new")
})

test("writer liveness fails closed when the session lookup errors", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
    getError: new Error("api down"),
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle(created("ses_2"))

  assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  assert.equal(f.writes.length, 0)
})

test("session.created in another checkout is ignored", async () => {
  const f = makeHost()
  const manager = createManager(f.host, silentLogger)

  await manager.handle(created("ses_other", { directory: "/somewhere/else" }))

  assert.equal(f.getRecord(), undefined)
  assert.equal(f.sessions.has("ses_other"), false)
})

test("child session.created is cached but does not claim the writer", async () => {
  const f = makeHost({
    record: recordFor("ses_parent"),
    sessions: [session("ses_parent", { updatedAt: 5 })],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle(created("ses_child", { parentID: "ses_parent" }))

  assert.equal(f.getRecord()?.writerSessionID, "ses_parent")
  assert.equal(f.writes.length, 0)
  assert.equal(await manager.isWriter("ses_child"), true)
  assert.deepEqual(f.fetched, [])
})

test("session.deleted promotes the most recently updated remaining session", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [
      session("ses_1", { updatedAt: 1 }),
      session("ses_2", { updatedAt: 5 }),
      session("ses_child", { parentID: "ses_2", updatedAt: 10 }),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle(deleted("ses_1"))

  assert.equal(f.getRecord()?.writerSessionID, "ses_2")
  assert.equal(f.getRecord()?.reason, "promote")
})

test("session.deleted without autoPromote clears the writer", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
    options: { autoPromote: false },
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle(deleted("ses_1"))

  assert.equal(f.getRecord()?.writerSessionID, undefined)
  assert.equal(f.getRecord()?.reason, "writer-deleted")
})

test("session.deleted for a non-writer is a no-op", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle(deleted("ses_2"))

  assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  assert.equal(f.writes.length, 0)
})

test("claim hands the writer role to a live top-level session", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  const status = await manager.claim("ses_2", "handoff")

  assert.equal(status.isWriter, true)
  assert.equal(f.getRecord()?.writerSessionID, "ses_2")
  assert.equal(f.getRecord()?.reason, "handoff")
})

test("claim rejects unknown, child, and archived sessions", async () => {
  const f = makeHost({
    sessions: [
      session("ses_parent"),
      session("ses_child", { parentID: "ses_parent" }),
      session("ses_archived", { archived: true }),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  await assert.rejects(manager.claim("ses_unknown"), /Unknown session/)
  await assert.rejects(manager.claim("ses_child"), /Only top-level sessions/)
  await assert.rejects(manager.claim("ses_archived"), /Archived sessions/)
})

test("only the current writer can release", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  await assert.rejects(manager.release("ses_2"), /Only the current writer/)

  const status = await manager.release("ses_1")
  assert.equal(status.writerSessionID, undefined)
  assert.equal(f.getRecord()?.reason, "release")
})

test("detach clears a moved writer and promotes a remaining session", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [
      session("ses_1", { updatedAt: 10 }),
      session("ses_2", { updatedAt: 5 }),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.detach("ses_1")

  assert.equal(f.getRecord()?.writerSessionID, "ses_2")
  assert.equal(f.getRecord()?.reason, "promote")
  assert.equal(f.sessions.has("ses_1"), true)
  assert.equal(await manager.isWriter("ses_1"), false)
  assert.equal(await manager.isWriter("ses_2"), true)
})

test("detach of a non-writer only drops cached state", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.detach("ses_2")

  assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  assert.equal(f.writes.length, 0)
})

test("session.moved out of the canonical checkout detaches the writer", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.handle({
    type: "session.moved",
    data: {
      sessionID: "ses_1",
      location: { directory: "/worktrees/session-ses_1" },
    },
  })

  assert.equal(f.getRecord()?.writerSessionID, "ses_2")
  assert.equal(f.getRecord()?.reason, "promote")
})

test("isWriter inherits through the parent chain", async () => {
  const f = makeHost({
    record: recordFor("ses_parent"),
    sessions: [
      session("ses_parent"),
      session("ses_child", { parentID: "ses_parent" }),
      session("ses_grandchild", { parentID: "ses_child" }),
      session("ses_other"),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  assert.equal(await manager.isWriter("ses_parent"), true)
  assert.equal(await manager.isWriter("ses_child"), true)
  assert.equal(await manager.isWriter("ses_grandchild"), true)
  assert.equal(await manager.isWriter("ses_other"), false)
})

test("guard allows the writer and blocks mutating tools for readers", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.guard({ sessionID: "ses_1", tool: "write", input: {} })

  for (const tool of [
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
    "delete",
    "mkdir",
    "touch",
  ]) {
    const input = tool === "shell" || tool === "bash" ? { command: "rm -rf /" } : {}
    await assert.rejects(
      manager.guard({ sessionID: "ses_2", tool, input }),
      /Read-only session/,
      `${tool} should be blocked`,
    )
  }
})

test("guard stats count writer, reader, and blocked decisions by tool", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.guard({ sessionID: "ses_1", tool: "write", input: {} })
  await manager.guard({ sessionID: "ses_2", tool: "write", input: {} }).catch(() => undefined)
  await manager.guard({ sessionID: "ses_2", tool: "write", input: {} }).catch(() => undefined)
  await manager.guard({ sessionID: "ses_2", tool: "shell", input: { command: "ls" } })
  await manager.guard({ sessionID: "ses_2", tool: "read", input: {} })

  assert.deepEqual(manager.stats(), {
    checked: 5,
    writer: 1,
    writerTool: 0,
    outsideCheckout: 0,
    readerAllowed: 2,
    blocked: 2,
    warned: 0,
    byTool: {
      write: { allowed: 1, blocked: 2 },
      shell: { allowed: 1, blocked: 0 },
      read: { allowed: 1, blocked: 0 },
    },
  })
})

test("guard stats reconcile writer-tool and outside-checkout calls", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [
      session("ses_1"),
      session("ses_2"),
      session("ses_wt", { directory: "/worktrees/session-ses_wt" }),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.guard({ sessionID: "ses_2", tool: "writer", input: { action: "status" } })
  await manager.guard({ sessionID: "ses_wt", tool: "write", input: {} })
  await manager.guard({ sessionID: "ses_1", tool: "read", input: {} })

  const stats = manager.stats()
  assert.deepEqual(stats, {
    checked: 3,
    writer: 1,
    writerTool: 1,
    outsideCheckout: 1,
    readerAllowed: 0,
    blocked: 0,
    warned: 0,
    byTool: {
      writer: { allowed: 1, blocked: 0 },
      write: { allowed: 1, blocked: 0 },
      read: { allowed: 1, blocked: 0 },
    },
  })
  assert.equal(
    stats.checked,
    stats.writer + stats.writerTool + stats.outsideCheckout + stats.readerAllowed + stats.blocked + stats.warned,
  )
})

test("guard allows sessions isolated in another checkout", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [
      session("ses_1"),
      session("ses_wt", { directory: "/worktrees/session-ses_wt" }),
    ],
  })
  const manager = createManager(f.host, silentLogger)

  await manager.guard({ sessionID: "ses_wt", tool: "write", input: {} })
  await manager.guard({ sessionID: "ses_wt", tool: "shell", input: { command: "rm -rf /" } })
})

test("guard allows read-only tools for readers", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  for (const tool of ["read", "grep", "glob", "webfetch", "websearch", "question", "todowrite", "custom_read_tool"]) {
    await manager.guard({ sessionID: "ses_2", tool, input: {} })
  }
})

test("guard debug logging records allowed decisions with the session role", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [
      session("ses_1"),
      session("ses_2"),
      session("ses_wt", { directory: "/worktrees/session-ses_wt" }),
    ],
  })
  const { logger, entries } = memoryLogger()
  const manager = createManager(f.host, logger)

  await manager.guard({ sessionID: "ses_1", tool: "write", input: {} })
  await manager.guard({ sessionID: "ses_2", tool: "read", input: {} })
  await manager.guard({ sessionID: "ses_wt", tool: "write", input: {} })

  const roles = entries
    .filter((entry) => entry.level === "debug" && entry.message === "guard decision")
    .map((entry) => entry.details?.role)
  assert.deepEqual(roles, ["writer", "reader", "outside-checkout"])
})

test("debug logging records ignored lifecycle events", async () => {
  const f = makeHost({ sessions: [session("ses_1")] })
  const { logger, entries } = memoryLogger()
  const manager = createManager(f.host, logger)

  await manager.handle(created("ses_child", { parentID: "ses_1" }))
  await manager.handle(deleted("ses_other"))

  assert.ok(entries.some((entry) => entry.message === "skipping child session"))
  assert.ok(entries.some((entry) => entry.message === "writer session.deleted"))
  assert.equal(
    entries.some((entry) => entry.message === "deleted session was not the writer"),
    false,
  )
})

test("worktree mode does not claim a newly created session that will move", async () => {
  const f = makeHost()
  const manager = createManager(f.host, silentLogger, { claimOnCreate: false })

  await manager.handle(created("ses_1"))

  assert.equal(f.getRecord(), undefined)
  assert.equal(f.writes.length, 0)
})

test("creation claims can be re-enabled at runtime", async () => {
  let allow = false
  const f = makeHost()
  const manager = createManager(f.host, silentLogger, { claimOnCreate: () => allow })

  await manager.handle(created("ses_1"))
  assert.equal(f.getRecord(), undefined)

  allow = true
  await manager.handle(created("ses_2"))
  assert.equal(f.getRecord()?.writerSessionID, "ses_2")
})

test("startup still claims a canonical session when creation claims are disabled", async () => {
  const f = makeHost({ sessions: [session("ses_1", { updatedAt: 1 })] })
  const manager = createManager(f.host, silentLogger, { claimOnCreate: false })

  await manager.start()
  try {
    assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  } finally {
    manager.stop()
  }
})

test("a duplicated session.moved event is handled once", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [
      session("ses_1", { updatedAt: 10 }),
      session("ses_2", { updatedAt: 5 }),
    ],
  })
  const { logger, entries } = memoryLogger()
  const manager = createManager(f.host, logger)
  const event: RelevantEvent = {
    type: "session.moved",
    data: { sessionID: "ses_1", location: { directory: "/worktrees/session-ses_1" } },
  }

  await manager.handle(event)
  await manager.handle(event)

  assert.equal(f.getRecord()?.writerSessionID, "ses_2")
  assert.equal(entries.filter((entry) => entry.message === "writer session.moved").length, 1)
})

test("events from another project are ignored", async () => {
  const f = makeHost({ record: recordFor("ses_1"), sessions: [session("ses_1")] })
  const manager = createManager(f.host, silentLogger)

  await manager.handle({
    type: "session.created",
    data: { sessionID: "ses_other", projectID: "proj_2" },
  })
  await manager.handle({
    type: "session.moved",
    data: {
      sessionID: "ses_1",
      projectID: "proj_2",
      location: { directory: "/worktrees/session-ses_1" },
    },
  })

  assert.equal(f.sessions.has("ses_other"), false)
  assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  assert.equal(f.writes.length, 0)
})

test("detaching a non-writer stays quiet", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const { logger, entries } = memoryLogger()
  const manager = createManager(f.host, logger)

  await manager.detach("ses_2")

  assert.equal(
    entries.some((entry) => entry.message === "detached session was not the writer"),
    false,
  )
})

test("guard enforces the read-only shell allowlist", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
  })
  const manager = createManager(f.host, silentLogger)

  for (const command of [
    "ls -la",
    "git status --short",
    "git log --oneline | head -5",
    "rg foo | wc -l",
    "cd web && ls",
    "cat file 2>/dev/null",
    "git branch -a",
    "git diff HEAD -- src",
    "find . -name '*.ts'",
    "sed -n '1,5p' file",
  ]) {
    await manager.guard({ sessionID: "ses_2", tool: "shell", input: { command } })
  }

  for (const command of [
    "rm -rf /",
    "git commit -m x",
    "git push",
    "git checkout main",
    "cat f > out",
    "find . -delete",
    "find . -exec rm {} ;",
    "sed -i 's/a/b/' f",
    "sort -o out f",
    "date -s now",
    "echo $(rm -rf /)",
    "bash -c 'rm -rf /'",
    "git fsck --lost-found",
  ]) {
    await assert.rejects(
      manager.guard({ sessionID: "ses_2", tool: "shell", input: { command } }),
      /Read-only session/,
      `${command} should be blocked`,
    )
  }
})

test("guard respects shell, subagent, and tool overrides", async () => {
  const allowShell = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
    options: { shell: "allow", blockSubagents: false },
  })
  const permissive = createManager(allowShell.host, silentLogger)
  await permissive.guard({ sessionID: "ses_2", tool: "shell", input: { command: "rm -rf /" } })
  await permissive.guard({ sessionID: "ses_2", tool: "subagent", input: {} })

  const blockShell = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
    options: { shell: "block" },
  })
  const strict = createManager(blockShell.host, silentLogger)
  await assert.rejects(
    strict.guard({ sessionID: "ses_2", tool: "shell", input: { command: "ls" } }),
    /shell is blocked/,
  )

  const overrides = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
    options: { blockedTools: ["custom"], allowedTools: ["write"], shellAllow: ["make -n"] },
  })
  const custom = createManager(overrides.host, silentLogger)
  await assert.rejects(custom.guard({ sessionID: "ses_2", tool: "custom", input: {} }), /blockedTools/)
  await custom.guard({ sessionID: "ses_2", tool: "write", input: {} })
  await custom.guard({ sessionID: "ses_2", tool: "shell", input: { command: "make -n build" } })
  await assert.rejects(
    custom.guard({ sessionID: "ses_2", tool: "shell", input: { command: "make build" } }),
    /read-only allowlist/,
  )
})

test("warn mode logs the attempt but allows it", async () => {
  const f = makeHost({
    record: recordFor("ses_1"),
    sessions: [session("ses_1"), session("ses_2")],
    options: { mode: "warn" },
  })
  const { logger, entries } = memoryLogger()
  const manager = createManager(f.host, logger)

  await manager.guard({ sessionID: "ses_2", tool: "write", input: {} })

  assert.equal(
    entries.some((entry) => entry.level === "warn" && entry.message.includes("attempted a mutation")),
    true,
  )
})

test("start consumes the event stream and stop aborts it", async () => {
  const f = makeHost({
    subscribe: (signal) => streamOf(signal.aborted ? [] : [created("ses_1")]),
  })
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  await flush()

  assert.equal(f.getRecord()?.writerSessionID, "ses_1")
  assert.equal(f.getSignal()?.aborted, false)

  manager.stop()
  manager.stop()
  assert.equal(f.getSignal()?.aborted, true)
})

test("start subscribes only once", async () => {
  const f = makeHost()
  const manager = createManager(f.host, silentLogger)

  await manager.start()
  await manager.start()

  assert.equal(f.getSubscribes(), 1)
  manager.stop()
})

test("storage failures do not block read-only tool calls", async () => {
  const f = makeHost({ readError: new Error("storage down"), listError: new Error("api down") })
  const manager = createManager(f.host, silentLogger)

  await manager.guard({ sessionID: "ses_1", tool: "read", input: {} })
  await assert.rejects(
    manager.guard({ sessionID: "ses_1", tool: "write", input: {} }),
    /Read-only session/,
  )
})

test("a failed durable claim is reported", async () => {
  const f = makeHost({
    sessions: [session("ses_1")],
    writeError: new Error("storage down"),
  })
  const manager = createManager(f.host, silentLogger)

  await assert.rejects(manager.claim("ses_1"), /storage down/)
})
