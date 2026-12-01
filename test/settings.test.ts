import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { silentLogger } from "../src/logger.js"
import { resolveProjectOptions } from "../src/settings.js"
import { memoryLogger } from "./helpers.js"

function fixture(settings?: string): string {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-settings-"))
  if (settings !== undefined) {
    const dir = join(root, ".opencode")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "auto-worktrees.json"), settings)
  }
  return root
}

test("inline options apply when the canonical settings file is absent", async (t) => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    { logLevel: "debug", worktrees: { enabled: false, namePrefix: "inline-" } },
    root,
    silentLogger,
  )

  assert.equal(options.logLevel, "debug")
  assert.equal(options.worktrees.enabled, false)
  assert.equal(options.worktrees.namePrefix, "inline-")
  assert.equal("settingsFile" in options, false)
})

test("settings are read from .opencode in the canonical checkout and layered over inline options", async (t) => {
  const root = fixture(
    JSON.stringify({
      logLevel: "info",
      worktrees: { enabled: false, namePrefix: "member-" },
    }),
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    {
      logLevel: "debug",
      worktrees: { namePrefix: "inline-", createBranch: false },
    },
    root,
    silentLogger,
  )

  assert.equal(options.logLevel, "info")
  assert.equal(options.worktrees.enabled, false)
  assert.equal(options.worktrees.namePrefix, "member-")
  assert.equal(options.worktrees.createBranch, false)
})

test("a valid settings file emits a debug summary", async (t) => {
  const root = fixture(JSON.stringify({ logLevel: "debug", worktrees: { enabled: false } }))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { logger, entries } = memoryLogger()

  const options = await resolveProjectOptions({}, root, logger)

  assert.equal(options.logLevel, "debug")
  assert.ok(
    entries.some(
      (entry) =>
        entry.level === "debug" &&
        entry.message === "project settings loaded" &&
        Array.isArray(entry.details?.keys) &&
        entry.details.keys.includes("logLevel"),
    ),
  )
})

test("an invalid settings file is logged and ignored", async (t) => {
  for (const contents of ["{ not json", "[]"]) {
    const root = fixture(contents)
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const options = await resolveProjectOptions({ logLevel: "debug" }, root, silentLogger)

    assert.equal(options.logLevel, "debug")
  }
})

test("a sibling local settings file is ignored", async (t) => {
  const root = fixture(
    JSON.stringify({
      logLevel: "info",
      worktrees: { enabled: false, namePrefix: "member-" },
    }),
  )
  writeFileSync(
    join(root, ".opencode", "auto-worktrees.local.json"),
    JSON.stringify({
      logLevel: "debug",
      worktrees: { namePrefix: "local-" },
    }),
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    { worktrees: { createBranch: false } },
    root,
    silentLogger,
  )

  assert.equal(options.logLevel, "info")
  assert.equal(options.worktrees.enabled, false)
  assert.equal(options.worktrees.createBranch, false)
  assert.equal(options.worktrees.namePrefix, "member-")
})
