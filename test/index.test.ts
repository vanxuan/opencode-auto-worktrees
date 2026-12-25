import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import plugin from "../src/index.js"
import type {
  ExecuteBeforeInput,
  PluginContext,
  SessionPromptInput,
  ToolEditor,
  ToolInfo,
} from "../src/adapter.js"

interface Harness {
  ctx: PluginContext
  readonly tools: ToolInfo[]
  hook?: (input: ExecuteBeforeInput) => Promise<void> | void
  promptHook?: (input: SessionPromptInput) => Promise<void> | void
  readonly signals: AbortSignal[]
  hookDisposed: boolean
  transformDisposed: boolean
  sessionHookDisposed: number
  subscribeCalls: number
  readonly worktreePaths: Set<string>
  readonly createdWorktrees: { name: string; directory: string }[]
  readonly removedWorktrees: { projectID: string; directory: string; force: boolean }[]
  readonly movedSessions: { sessionID: string; directory: string }[]
}

function sessionRow(sessionID: string, updated: number, directory = "/project") {
  return {
    id: sessionID,
    time: { created: 0, updated },
    location: { directory },
    title: sessionID,
  }
}

function harness(
  input: {
    directory?: string
    canonical?: string
    sessions?: readonly string[]
    options?: Record<string, unknown>
    failWorktreeCreate?: boolean
    /** Create a temporary canonical checkout with a `.git` marker. */
    repo?: boolean
  } = {},
): Harness {
  const repoRoot = input.repo ? mkdtempSync(join(tmpdir(), "auto-worktrees-index-repo-")) : undefined
  if (repoRoot) {
    mkdirSync(join(repoRoot, ".git"), { recursive: true })
    tempRepos.push(repoRoot)
  }
  const directory = input.directory ?? repoRoot ?? "/project"
  const canonical = input.canonical ?? repoRoot ?? "/project"
  const sessions = (input.sessions ?? ["ses_1", "ses_2"]).map((sessionID, index) =>
    sessionRow(sessionID, index + 1, directory),
  )
  const stored = new Map<string, unknown>()
  const tools: ToolInfo[] = []
  const signals: AbortSignal[] = []
  const failWorktreeCreate = input.failWorktreeCreate ?? false
  const worktreePaths = new Set<string>()
  const createdWorktrees: { name: string; directory: string }[] = []
  const removedWorktrees: { projectID: string; directory: string; force: boolean }[] = []
  const movedSessions: { sessionID: string; directory: string }[] = []

  const h: Harness = {
    ctx: undefined as unknown as PluginContext,
    tools,
    signals,
    hookDisposed: false,
    transformDisposed: false,
    sessionHookDisposed: 0,
    subscribeCalls: 0,
    worktreePaths,
    createdWorktrees,
    removedWorktrees,
    movedSessions,
  }

  const ctx: PluginContext = {
    options: { logLevel: "silent", worktrees: { enabled: false }, ...input.options },
    location: {
      directory,
      project: { id: "proj_1", canonical },
    },
    storage: {
      async get(key) {
        return stored.get(key)
      },
      async set(key, value) {
        stored.set(key, value)
      },
      async remove(key) {
        stored.delete(key)
      },
    },
    session: {
      async list() {
        return { data: sessions, cursor: { next: null } }
      },
      async get({ sessionID }) {
        const row = sessions.find((candidate) => candidate.id === sessionID)
        if (!row) throw new Error("not found")
        return row
      },
      async prompt() {
        return undefined
      },
      async move({ sessionID, directory: target }) {
        const row = sessions.find((candidate) => candidate.id === sessionID)
        if (!row) throw new Error("not found")
        row.location.directory = target
        movedSessions.push({ sessionID, directory: target })
      },
      async hook(name, callback) {
        if (name === "prompt") h.promptHook = callback as (input: SessionPromptInput) => void
        return {
          async dispose() {
            h.sessionHookDisposed += 1
          },
        }
      },
    },
    tool: {
      async transform(callback) {
        const editor: ToolEditor = {
          add(tool) {
            tools.push(tool)
          },
        }
        callback(editor)
        return {
          async dispose() {
            h.transformDisposed = true
          },
        }
      },
      async hook(name, callback) {
        assert.equal(name, "execute.before")
        h.hook = callback
        return {
          async dispose() {
            h.hookDisposed = true
          },
        }
      },
    },
    command: {
      async transform() {
        return {
          async dispose() {
            // unused
          },
        }
      },
    },
    worktree: {
      async list() {
        return [...worktreePaths].map((worktreeDirectory) => ({
          directory: worktreeDirectory,
        }))
      },
      async create(input) {
        if (failWorktreeCreate) throw new Error("worktree create failed")
        const worktreeDirectory = mkdtempSync(join(tmpdir(), "auto-worktrees-"))
        worktreePaths.add(worktreeDirectory)
        createdWorktrees.push({ name: input.name ?? "", directory: worktreeDirectory })
        return { directory: worktreeDirectory }
      },
      async remove(input) {
        removedWorktrees.push(input)
        worktreePaths.delete(input.directory)
        rmSync(input.directory, { recursive: true, force: true })
      },
      async refresh() {
        return undefined
      },
    },
    event: {
      subscribe(subscription) {
        h.subscribeCalls += 1
        signals.push(subscription.signal)
        return (async function* empty() {
          // no events
        })()
      },
    },
  }

  h.ctx = ctx
  return h
}

async function setup(h: Harness): Promise<(() => Promise<void> | void) | void> {
  const run = plugin.setup as unknown as (
    ctx: PluginContext,
  ) => Promise<(() => Promise<void> | void) | void>
  return run(h.ctx)
}

const tempRepos: string[] = []

after(() => {
  for (const repo of tempRepos) rmSync(repo, { recursive: true, force: true })
})

function toolContent(result: unknown): string {
  const record = result as { content?: unknown }
  assert.equal(typeof record.content, "string")
  return record.content as string
}

test("plugin id is auto-worktrees", () => {
  assert.equal(plugin.id, "auto-worktrees")
})

test("a settings file from the canonical checkout overrides inline options", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-index-"))
  mkdirSync(join(root, ".opencode"), { recursive: true })
  writeFileSync(
    join(root, ".opencode", "auto-worktrees.json"),
    JSON.stringify({ worktrees: { enabled: false }, logLevel: "silent" }),
  )

  const h = harness({
    directory: root,
    canonical: root,
    options: {
      worktrees: { enabled: true },
    },
  })
  const cleanup = await setup(h)

  try {
    assert.equal(typeof h.hook, "function")
    assert.equal(h.promptHook, undefined)
    assert.equal(h.subscribeCalls, 1)
    assert.deepEqual(
      h.tools.map((tool) => tool.name),
      ["writer"],
    )
  } finally {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test("a missing settings file falls back to inline options", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-index-"))
  const h = harness({
    directory: root,
    canonical: root,
    options: { worktrees: { enabled: false } },
  })
  const cleanup = await setup(h)

  try {
    assert.equal(typeof cleanup, "function")
    assert.equal(typeof h.hook, "function")
    assert.equal(h.promptHook, undefined)
    assert.equal(h.subscribeCalls, 1)
    assert.deepEqual(
      h.tools.map((tool) => tool.name),
      ["writer"],
    )
  } finally {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test("debug logging records resolved setup and guard decisions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-log-"))
  const logFile = join(root, "debug.log")
  const h = harness({
    directory: root,
    canonical: root,
    options: { logLevel: "debug", logFile },
  })
  const cleanup = await setup(h)
  t.after(async () => {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  })

  await h.hook?.({ sessionID: "ses_2", tool: "read", input: {} })

  let lines: Record<string, unknown>[] = []
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (existsSync(logFile)) {
      const raw = readFileSync(logFile, "utf8").trim()
      if (raw.includes('"message":"guard decision"')) {
        lines = raw
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        break
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  assert.ok(lines.some((line) => line.message === "resolved" && line.mode === "enforce"))
  assert.ok(
    lines.some(
      (line) => line.message === "enabled" && typeof line.logMaxBytes === "number",
    ),
  )
  assert.ok(
    lines.some(
      (line) =>
        line.message === "guard decision" &&
        line.sessionID === "ses_2" &&
        line.role === "writer",
    ),
  )
  // Every line carries the instance identity, so a log shared by several
  // checkouts, processes, and overlapping reloads can be attributed.
  assert.ok(
    lines.every(
      (line) =>
        line.projectID === "proj_1" &&
        line.checkout === root &&
        typeof line.pid === "number" &&
        typeof line.version === "string" &&
        line.version.length > 0 &&
        typeof line.setupId === "string" &&
        line.setupId.length > 0,
    ),
  )
})

test("writer tool failures are logged with the action and error", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-writer-log-"))
  const logFile = join(root, "debug.log")
  const h = harness({
    directory: root,
    canonical: root,
    options: { logLevel: "debug", logFile },
  })
  const cleanup = await setup(h)
  try {
    const tool = h.tools.find((entry) => entry.name === "writer")
    assert.ok(tool)
    await assert.rejects(
      tool.execute({ action: "release" }, { sessionID: "ses_1" }),
      /Only the current writer can release/,
    )
    await cleanup?.()
    const lines = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const failure = lines.find((line) => line.message === "writer tool failed")
    assert.ok(failure, "failed writer tool call must appear in the log")
    assert.equal(failure.sessionID, "ses_1")
    assert.equal(failure.action, "release")
    assert.match(String(failure.error), /Only the current writer can release/)
    const setupIds = new Set(lines.map((line) => line.setupId))
    assert.equal(setupIds.size, 1)
  } finally {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test("project settings diagnostics reach the logFile configured by the settings file", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-settings-log-"))
  try {
    mkdirSync(join(root, ".opencode"), { recursive: true })
    const logFile = join(root, "settings-debug.log")
    writeFileSync(
      join(root, ".opencode", "auto-worktrees.json"),
      JSON.stringify({ logLevel: "debug", logFile, worktrees: { enabled: false } }),
    )
    const h = harness({ directory: root, canonical: root, options: {} })
    const cleanup = await setup(h)

    await h.hook?.({ sessionID: "ses_2", tool: "read", input: {} })
    await cleanup?.()

    const lines = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const loaded = lines.find((line) => line.message === "project settings loaded")
    assert.ok(loaded, "settings load diagnostic must be in the configured logFile")
    assert.ok(Array.isArray(loaded.keys) && loaded.keys.includes("logLevel"))
    assert.ok(lines.every((line) => line.projectID === "proj_1" && line.checkout === root))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("worktree mode registers the guard, writer tool, and prompt hook, then cleans up", async () => {
  const h = harness({ repo: true, options: { worktrees: { enabled: true, createBranch: false } } })
  const cleanup = await setup(h)

  assert.equal(typeof cleanup, "function")
  assert.equal(typeof h.hook, "function")
  assert.equal(typeof h.promptHook, "function")
  assert.deepEqual(
    h.tools.map((tool) => tool.name),
    ["writer"],
  )
  assert.equal(h.subscribeCalls, 2)

  await cleanup?.()
  assert.equal(h.hookDisposed, true)
  assert.equal(h.transformDisposed, true)
  assert.equal(h.sessionHookDisposed, 1)
  assert.equal(h.signals.length, 2)
  assert.ok(h.signals.every((signal) => signal.aborted))
})

test("shared-checkout mode keeps sessions in place without a prompt hook", async () => {
  const h = harness()
  const cleanup = await setup(h)

  try {
    assert.equal(typeof h.hook, "function")
    assert.equal(h.promptHook, undefined)
    assert.deepEqual(
      h.tools.map((tool) => tool.name),
      ["writer"],
    )
    assert.equal(h.subscribeCalls, 1)
  } finally {
    await cleanup?.()
  }
})

test("worktree mode falls back to shared checkout when the canonical checkout is not a Git work tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-index-nogit-"))
  const h = harness({
    directory: root,
    canonical: root,
    options: { worktrees: { enabled: true } },
  })
  const cleanup = await setup(h)

  try {
    assert.equal(typeof cleanup, "function")
    assert.equal(typeof h.hook, "function")
    assert.equal(h.promptHook, undefined)
    assert.equal(h.subscribeCalls, 1)
    assert.deepEqual(
      h.tools.map((tool) => tool.name),
      ["writer"],
    )
  } finally {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test("the prompt hook moves a new top-level session and is idempotent", async () => {
  const h = harness({
    repo: true,
    options: { worktrees: { enabled: true, createBranch: false } },
  })
  const cleanup = await setup(h)

  try {
    await h.promptHook?.({ sessionID: "ses_1", prompt: { text: "hello" } })

    assert.equal(h.createdWorktrees.length, 1)
    assert.equal(h.movedSessions.length, 1)
    assert.equal(h.movedSessions[0]?.sessionID, "ses_1")
    assert.equal(h.movedSessions[0]?.directory, h.createdWorktrees[0]?.directory)

    await h.promptHook?.({ sessionID: "ses_1", prompt: { text: "again" } })
    assert.equal(h.createdWorktrees.length, 1)
    assert.equal(h.movedSessions.length, 1)
  } finally {
    await cleanup?.()
    for (const path of h.worktreePaths) rmSync(path, { recursive: true, force: true })
  }
})

test("moving the writer promotes another canonical session", async () => {
  const h = harness({
    repo: true,
    options: { worktrees: { enabled: true, createBranch: false } },
  })
  const cleanup = await setup(h)
  const writer = h.tools.find((tool) => tool.name === "writer")
  assert.ok(writer)

  try {
    await writer.execute({ action: "claim" }, { sessionID: "ses_1" })
    assert.match(
      toolContent(await writer.execute({ action: "status" }, { sessionID: "ses_1" })),
      /role: writer/,
    )

    await h.promptHook?.({ sessionID: "ses_1", prompt: { text: "hello" } })

    const promoted = toolContent(
      await writer.execute({ action: "status" }, { sessionID: "ses_2" }),
    )
    assert.match(promoted, /writer: ses_2/)
    assert.match(promoted, /role: writer/)

    const moved = toolContent(await writer.execute({ action: "status" }, { sessionID: "ses_1" }))
    assert.match(moved, /role: reader/)
  } finally {
    await cleanup?.()
    for (const path of h.worktreePaths) rmSync(path, { recursive: true, force: true })
  }
})

test("a creation failure blocks the prompt instead of running in the canonical checkout", async () => {
  const h = harness({
    repo: true,
    options: { worktrees: { enabled: true, createBranch: false } },
    failWorktreeCreate: true,
  })
  const cleanup = await setup(h)

  try {
    await assert.rejects(
      h.promptHook?.({ sessionID: "ses_1", prompt: { text: "hello" } }) ?? Promise.resolve(),
      /Failed to create worktree/,
    )
    assert.equal(h.createdWorktrees.length, 0)
    assert.equal(h.movedSessions.length, 0)
  } finally {
    await cleanup?.()
  }
})

test("setup skips non-canonical and disabled locations", async () => {
  const worktree = harness({ directory: "/worktrees/x" })
  assert.equal(await setup(worktree), undefined)
  assert.equal(worktree.tools.length, 0)
  assert.equal(worktree.hook, undefined)
  assert.equal(worktree.promptHook, undefined)
  assert.equal(worktree.subscribeCalls, 0)

  const disabled = harness()
  disabled.ctx.options = { enabled: false, logLevel: "silent" }
  assert.equal(await setup(disabled), undefined)
  assert.equal(disabled.tools.length, 0)
})

test("hook blocks readers and allows the writer", async () => {
  const h = harness()
  const cleanup = await setup(h)
  try {
    await assert.rejects(
      h.hook?.({ tool: "write", sessionID: "ses_1", input: {} }) ?? Promise.resolve(),
      /Read-only session ses_1 cannot run "write"/,
    )
    await h.hook?.({ tool: "write", sessionID: "ses_2", input: {} })
    await assert.rejects(
      h.hook?.({ tool: "shell", sessionID: "ses_1", input: { command: "rm -rf /" } }) ??
        Promise.resolve(),
      /read-only allowlist/,
    )
    await h.hook?.({ tool: "shell", sessionID: "ses_1", input: { command: "git status" } })
  } finally {
    await cleanup?.()
  }
})

test("writer tool reports, claims, and releases through the hook", async () => {
  const h = harness()
  const cleanup = await setup(h)
  const tool = h.tools[0]
  assert.ok(tool)

  try {
    const before = toolContent(await tool.execute({ action: "status" }, { sessionID: "ses_1" }))
    assert.match(before, /writer: ses_2/)
    assert.match(before, /role: reader/)

    const claimed = toolContent(
      await tool.execute({ action: "claim", reason: "take over" }, { sessionID: "ses_1" }),
    )
    assert.match(claimed, /You are now the writer/)
    assert.match(claimed, /writer: ses_1/)

    await h.hook?.({ tool: "write", sessionID: "ses_1", input: {} })
    await assert.rejects(
      h.hook?.({ tool: "write", sessionID: "ses_2", input: {} }) ?? Promise.resolve(),
      /Read-only session ses_2/,
    )

    const released = toolContent(await tool.execute({ action: "release" }, { sessionID: "ses_1" }))
    assert.match(released, /Writer released/)
    assert.match(released, /writer: \(none\)/)

    const after = toolContent(await tool.execute({ action: "status" }, { sessionID: "ses_1" }))
    assert.match(after, /role: reader/)
    await assert.rejects(
      h.hook?.({ tool: "write", sessionID: "ses_1", input: {} }) ?? Promise.resolve(),
      /No writer is currently active/,
    )
  } finally {
    await cleanup?.()
  }
})
