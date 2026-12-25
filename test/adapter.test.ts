import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  createHost,
  isCanonicalLocation,
  type ExecuteBeforeInput,
  type PluginContext,
  type ToolEditor,
  type ToolInfo,
} from "../src/adapter.js"
import { DEFAULT_OPTIONS } from "../src/options.js"
import { checkoutRecordKey, recordKey, worktreeStateKey } from "../src/store.js"
import type { WorktreeState, WriterRecord } from "../src/types.js"

function memoryStorage() {
  const values = new Map<string, unknown>()
  return {
    values,
    storage: {
      async get(key: string) {
        return values.get(key)
      },
      async set(key: string, value: unknown) {
        values.set(key, value)
      },
      async remove(key: string) {
        values.delete(key)
      },
    },
  }
}

type ContextOverrides = Omit<
  Partial<PluginContext>,
  "session" | "tool" | "command" | "worktree" | "event"
> & {
  session?: Partial<PluginContext["session"]>
  tool?: Partial<PluginContext["tool"]>
  command?: Partial<PluginContext["command"]>
  worktree?: Partial<PluginContext["worktree"]>
  event?: Partial<PluginContext["event"]>
}

function context(overrides: ContextOverrides = {}): PluginContext {
  const defaults: PluginContext = {
    options: {},
    location: {
      directory: "/project",
      project: { id: "proj_1", canonical: "/project" },
    },
    storage: memoryStorage().storage,
    session: {
      async list() {
        return { data: [], cursor: {} }
      },
      async get() {
        return { id: "ses_1" }
      },
      async prompt() {
        return undefined
      },
      async move() {
        return undefined
      },
      async hook() {
        return { async dispose() {} }
      },
    },
    tool: {
      async transform() {
        return { async dispose() {} }
      },
      async hook() {
        return { async dispose() {} }
      },
    },
    command: {
      async transform() {
        return { async dispose() {} }
      },
    },
    worktree: {
      async list() {
        return []
      },
      async create() {
        return { directory: "/worktrees/new" }
      },
      async remove() {
        return undefined
      },
      async refresh() {
        return undefined
      },
    },
    event: {
      subscribe() {
        return (async function* () {})()
      },
    },
  }

  return {
    ...defaults,
    ...overrides,
    session: { ...defaults.session, ...overrides.session },
    tool: { ...defaults.tool, ...overrides.tool },
    command: { ...defaults.command, ...overrides.command },
    worktree: { ...defaults.worktree, ...overrides.worktree },
    event: { ...defaults.event, ...overrides.event },
  }
}

test("isCanonicalLocation treats backslashes as separators only on Windows", () => {
  const check = (directory: string, canonical: string) =>
    isCanonicalLocation(context({ location: { directory, project: { id: "proj_1", canonical } } }))
  if (process.platform === "win32") {
    assert.equal(check("C:\\repo\\", "C:/repo"), true)
  } else {
    assert.equal(check("/project\\sub", "/project/sub"), false)
  }
})

test("isCanonicalLocation normalizes trailing slashes and rejects worktrees", () => {
  assert.equal(
    isCanonicalLocation(
      context({
        location: { directory: "/project/", project: { id: "p", canonical: "/project" } },
      }),
    ),
    true,
  )
  assert.equal(
    isCanonicalLocation(
      context({
        location: { directory: "/worktrees/x", project: { id: "p", canonical: "/project" } },
      }),
    ),
    false,
  )
})

test("listSessions follows cursors and filters other directories", async () => {
  let call = 0
  const ctx = context({
    session: {
      async list() {
        call += 1
        if (call === 1) {
          return {
            data: [
              { id: "ses_1", location: { directory: "/project" }, time: { updated: 5 } },
            ],
            cursor: { next: "page-2" },
          }
        }
        return {
          data: [
            { id: "ses_2", location: { directory: "/other" } },
            { id: "ses_3", parentID: "ses_1" },
          ],
          cursor: {},
        }
      },
      async get() {
        return { id: "ses_1" }
      },
    },
  })
  const host = createHost(ctx, DEFAULT_OPTIONS)

  assert.deepEqual(await host.listSessions(), [
    { sessionID: "ses_1", updatedAt: 5, directory: "/project" },
    { sessionID: "ses_3", parentID: "ses_1" },
  ])
  assert.equal(call, 2)
})

test("listSessions accepts a bare array response", async () => {
  const ctx = context({
    session: {
      async list() {
        return [{ id: "ses_1" }]
      },
      async get() {
        return { id: "ses_1" }
      },
    },
  })

  assert.deepEqual(await createHost(ctx, DEFAULT_OPTIONS).listSessions(), [{ sessionID: "ses_1" }])
})

test("getSession unwraps data, maps archived, and filters other directories", async () => {
  const ctx = context({
    session: {
      async list() {
        return { data: [], cursor: {} }
      },
      async get() {
        return {
          data: {
            id: "ses_1",
            location: { directory: "/project" },
            time: { updated: 9, archived: 10 },
          },
        }
      },
    },
  })
  const host = createHost(ctx, DEFAULT_OPTIONS)

  assert.deepEqual(await host.getSession("ses_1"), {
    sessionID: "ses_1",
    updatedAt: 9,
    archived: true,
    directory: "/project",
  })

  const elsewhere = context({
    session: {
      async list() {
        return { data: [], cursor: {} }
      },
      async get() {
        return { id: "ses_1", location: { directory: "/other" } }
      },
    },
  })
  assert.equal(await createHost(elsewhere, DEFAULT_OPTIONS).getSession("ses_1"), undefined)
})

test("getSession returns undefined when the API fails", async () => {
  const ctx = context({
    session: {
      async list() {
        return { data: [], cursor: {} }
      },
      async get() {
        throw new Error("not found")
      },
    },
  })

  assert.equal(await createHost(ctx, DEFAULT_OPTIONS).getSession("ses_1"), undefined)
})

test("createHost persists records under a location-scoped key", async () => {
  const { values, storage } = memoryStorage()
  const ctx = context({ storage })
  const host = createHost(ctx, DEFAULT_OPTIONS)

  const record: WriterRecord = {
    directory: "/project",
    projectID: "proj_1",
    writerSessionID: "ses_1",
    updatedAt: 1,
    reason: "claim",
  }
  await host.writeRecord(record)

  const key = recordKey("proj_1", "/project")
  const checkoutKey = checkoutRecordKey("/project")
  assert.equal(key.startsWith("writer:proj_1:"), true)
  assert.equal(checkoutKey.startsWith("writer:checkout:"), true)
  assert.deepEqual(values.get(checkoutKey), record)
  assert.deepEqual(values.get(key), record)
  assert.deepEqual(await host.readRecord(), record)

  const other = createHost(
    context({
      storage,
      location: { directory: "/other", project: { id: "proj_1", canonical: "/other" } },
    }),
    DEFAULT_OPTIONS,
  )
  assert.notEqual(recordKey("proj_1", "/other"), key)
  await other.writeRecord({ ...record, directory: "/other" })
  assert.equal(values.size, 4)
})

test("createHost reads the checkout key after project re-identification and migrates legacy records", async () => {
  const { values, storage } = memoryStorage()
  const record: WriterRecord = {
    directory: "/project",
    projectID: "proj_old",
    writerSessionID: "ses_1",
    updatedAt: 1,
    reason: "claim",
  }
  // Current project ID has no record yet; another project ID for the same
  // directory is not readable directly, so the stable checkout key carries it.
  await storage.set(checkoutRecordKey("/project"), record)
  const host = createHost(context({ storage }), DEFAULT_OPTIONS)
  assert.deepEqual(await host.readRecord(), record)

  // A record written only under the legacy project key is still readable and
  // gets mirrored to the stable checkout key on read.
  const { values: legacyValues, storage: legacyStorage } = memoryStorage()
  const legacy: WriterRecord = { ...record, projectID: "proj_1" }
  await legacyStorage.set(recordKey("proj_1", "/project"), legacy)
  const legacyHost = createHost(context({ storage: legacyStorage }), DEFAULT_OPTIONS)
  assert.deepEqual(await legacyHost.readRecord(), legacy)
  assert.deepEqual(legacyValues.get(checkoutRecordKey("/project")), legacy)
})

test("getSessionAnywhere propagates API failures", async () => {
  const ctx = context({
    session: {
      async get() {
        throw new Error("api down")
      },
    },
  })

  await assert.rejects(
    createHost(ctx, DEFAULT_OPTIONS).getSessionAnywhere("ses_1"),
    /api down/,
  )
})

test("getSessionAnywhere sees sessions that moved out of the canonical checkout", async () => {
  const ctx = context({
    session: {
      async get() {
        return { id: "ses_moved", location: { directory: "/worktrees/x" } }
      },
    },
  })
  const host = createHost(ctx, DEFAULT_OPTIONS)

  assert.equal(await host.getSession("ses_moved"), undefined)
  assert.deepEqual(await host.getSessionAnywhere("ses_moved"), {
    sessionID: "ses_moved",
    directory: "/worktrees/x",
  })
})

test("supportsWorktrees follows the canonical checkout's Git marker", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-repo-"))
  try {
    const host = createHost(
      context({
        location: { directory: root, project: { id: "proj_1", canonical: root } },
      }),
      DEFAULT_OPTIONS,
    )

    assert.equal(await host.supportsWorktrees(), false)
    mkdirSync(join(root, ".git"), { recursive: true })
    assert.equal(await host.supportsWorktrees(), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("countDirtyFiles and deleteBranch use Git safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-git-"))
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" })
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root })
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root })
    writeFileSync(join(root, "README.md"), "initial\n")
    execFileSync("git", ["add", "README.md"], { cwd: root })
    execFileSync("git", ["commit", "-m", "initial"], { cwd: root, stdio: "ignore" })

    const host = createHost(
      context({
        location: { directory: root, project: { id: "proj_1", canonical: root } },
      }),
      DEFAULT_OPTIONS,
    )

    assert.equal(await host.countDirtyFiles(root), 0)
    writeFileSync(join(root, "dirty.txt"), "dirty\n")
    assert.equal(await host.countDirtyFiles(root), 1)

    execFileSync("git", ["branch", "session/merged"], { cwd: root })
    assert.equal(
      await host.deleteBranch({ directory: root, branch: "session/merged", baseBranch: "HEAD" }),
      true,
    )

    execFileSync("git", ["switch", "-c", "session/unmerged"], { cwd: root, stdio: "ignore" })
    writeFileSync(join(root, "work.txt"), "work\n")
    execFileSync("git", ["add", "work.txt"], { cwd: root })
    execFileSync("git", ["commit", "-m", "work"], { cwd: root, stdio: "ignore" })
    execFileSync("git", ["switch", "main"], { cwd: root, stdio: "ignore" })

    assert.equal(
      await host.deleteBranch({ directory: root, branch: "session/unmerged", baseBranch: "HEAD" }),
      false,
    )
    assert.equal(
      await host.deleteBranch({ directory: root, branch: "session/missing", baseBranch: "HEAD" }),
      false,
    )
    assert.equal(await host.countDirtyFiles(join(root, "missing")), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("createHost delegates worktree operations and persists state under its own key", async () => {
  const { values, storage } = memoryStorage()
  const calls: unknown[] = []
  const ctx = context({
    storage,
    worktree: {
      async list(input) {
        calls.push(["list", input])
        return { data: [{ directory: "/worktrees/a", strategy: "git" }] }
      },
      async create(input) {
        calls.push(["create", input])
        return { data: { directory: "/worktrees/new" } }
      },
      async remove(input) {
        calls.push(["remove", input])
      },
    },
    session: {
      async move(input) {
        calls.push(["move", input])
      },
    },
  })
  const host = createHost(ctx, DEFAULT_OPTIONS)

  assert.deepEqual(await host.listWorktrees(), [
    { directory: "/worktrees/a", strategy: "git" },
  ])
  assert.deepEqual(
    await host.createWorktree({
      projectID: "proj_1",
      name: "session-ses_1",
      baseBranch: "main",
    }),
    { directory: "/worktrees/new" },
  )
  await host.removeWorktree({ projectID: "proj_1", directory: "/worktrees/a", force: true })
  await host.moveSession({ sessionID: "ses_1", directory: "/worktrees/new" })

  assert.deepEqual(calls, [
    ["list", { projectID: "proj_1" }],
    [
      "create",
      { projectID: "proj_1", name: "session-ses_1", branch: "main" },
    ],
    ["remove", { projectID: "proj_1", directory: "/worktrees/a", force: true }],
    ["move", { sessionID: "ses_1", directory: "/worktrees/new" }],
  ])

  const state: WorktreeState = {
    directory: "/project",
    projectID: "proj_1",
    records: [
      {
        sessionID: "ses_1",
        projectID: "proj_1",
        directory: "/worktrees/new",
        createdAt: 1,
        updatedAt: 2,
        state: "active",
      },
    ],
  }
  await host.writeWorktreeState(state)
  assert.deepEqual(await host.readWorktreeState(), state)
  assert.deepEqual(values.get(worktreeStateKey("proj_1", "/project")), state)
})

test("readWorktreeState rejects state for another checkout", async () => {
  const { storage } = memoryStorage()
  const state: WorktreeState = {
    directory: "/other",
    projectID: "proj_1",
    records: [],
  }
  await storage.set(worktreeStateKey("proj_1", "/project"), state)

  assert.equal(await createHost(context({ storage }), DEFAULT_OPTIONS).readWorktreeState(), undefined)
})

test("readRecord rejects invalid stored values", async () => {
  const { storage } = memoryStorage()
  await storage.set(recordKey("proj_1", "/project"), { foo: "bar" })
  const host = createHost(context({ storage }), DEFAULT_OPTIONS)

  assert.equal(await host.readRecord(), undefined)
})

test("subscribeEvents forwards the selected types and signal", async () => {
  const controller = new AbortController()
  let received: { types: string[]; signal: AbortSignal } | undefined
  const ctx = context({
    event: {
      subscribe(input) {
        received = input
        return (async function* () {})()
      },
    },
  })
  const host = createHost(ctx, DEFAULT_OPTIONS)

  const stream = host.subscribeEvents(controller.signal)
  assert.deepEqual(await stream[Symbol.asyncIterator]().next(), { done: true, value: undefined })
  assert.deepEqual(received?.types, [
    "session.created",
    "session.deleted",
    "session.moved",
    "worktree.updated",
  ])
  assert.equal(received?.signal, controller.signal)
})

test("refreshWorktrees asks the host to reconcile inventory for this project", async () => {
  const calls: unknown[] = []
  const ctx = context({
    worktree: {
      async refresh(input: { projectID: string }) {
        calls.push(input)
        return undefined
      },
    },
  })
  const host = createHost(ctx, DEFAULT_OPTIONS)

  await host.refreshWorktrees()

  assert.deepEqual(calls, [{ projectID: "proj_1" }])
})
