import assert from "node:assert/strict"
import { test } from "node:test"
import { DEFAULT_OPTIONS, parseOptions } from "../src/options.js"

test("parseOptions returns defaults for absent or malformed input", () => {
  assert.deepEqual(parseOptions(undefined), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions(null), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions([]), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions("nope"), DEFAULT_OPTIONS)
})

test("worktrees are enabled by default", () => {
  assert.equal(DEFAULT_OPTIONS.worktrees.enabled, true)
  assert.equal(DEFAULT_OPTIONS.worktrees.continueLastSession, true)
  assert.equal(parseOptions({}).worktrees.enabled, true)
  assert.equal(parseOptions({ worktrees: { enabled: false } }).worktrees.enabled, false)
})

test("worktree copy patterns, force removal, and branch cleanup have safe defaults", () => {
  assert.deepEqual(DEFAULT_OPTIONS.worktrees.copyFiles, [])
  assert.equal(DEFAULT_OPTIONS.worktrees.forceRemove, true)
  assert.equal(DEFAULT_OPTIONS.worktrees.deleteBranches, false)
  assert.deepEqual(
    parseOptions({
      worktrees: { copyFiles: [" opencode.json ", ".env*", "opencode.json", 5] },
    }).worktrees.copyFiles,
    ["opencode.json", ".env*"],
  )
  assert.equal(parseOptions({ worktrees: { forceRemove: false } }).worktrees.forceRemove, false)
  assert.equal(parseOptions({ worktrees: { deleteBranches: true } }).worktrees.deleteBranches, true)
})

test("parseOptions keeps valid values", () => {
  const parsed = parseOptions({
    enabled: false,
    mode: "warn",
    autoClaim: false,
    autoPromote: false,
    writerSessionID: "  ses_1  ",
    shell: "block",
    shellAllow: ["npm test", " git status ", "npm test"],
    blockedTools: ["read", "read"],
    allowedTools: "write, edit",
    blockSubagents: false,
    logLevel: "debug",
    logFile: " /tmp/auto-worktrees.log ",
    logMaxBytes: 2_000_000,
  })

  assert.deepEqual(parsed, {
    enabled: false,
    mode: "warn",
    autoClaim: false,
    autoPromote: false,
    writerSessionID: "ses_1",
    shell: "block",
    shellAllow: ["npm test", "git status"],
    blockedTools: ["read"],
    allowedTools: ["write", "edit"],
    blockSubagents: false,
    logLevel: "debug",
    logMaxBytes: 2_000_000,
    logFile: "/tmp/auto-worktrees.log",
    worktrees: {
      enabled: true,
      namePrefix: "session-",
      createBranch: true,
      branchPrefix: "session/",
      copyFiles: [],
      forceRemove: true,
      deleteBranches: false,
      seedOnStart: false,
      continueLastSession: true,
    },
  })
})

test("parseOptions falls back field by field on invalid values", () => {
  const parsed = parseOptions({
    enabled: "yes",
    mode: "sometimes",
    autoClaim: 1,
    autoPromote: null,
    writerSessionID: 42,
    shell: "maybe",
    blockSubagents: "no",
    logLevel: "verbose",
    logFile: 5,
  })

  assert.equal(parsed.enabled, DEFAULT_OPTIONS.enabled)
  assert.equal(parsed.mode, DEFAULT_OPTIONS.mode)
  assert.equal(parsed.autoClaim, DEFAULT_OPTIONS.autoClaim)
  assert.equal(parsed.autoPromote, DEFAULT_OPTIONS.autoPromote)
  assert.equal(parsed.writerSessionID, undefined)
  assert.equal(parsed.shell, DEFAULT_OPTIONS.shell)
  assert.equal(parsed.blockSubagents, DEFAULT_OPTIONS.blockSubagents)
  assert.equal(parsed.logLevel, DEFAULT_OPTIONS.logLevel)
  assert.equal(parsed.logFile, undefined)
  assert.deepEqual(parsed.worktrees, DEFAULT_OPTIONS.worktrees)
})

test("parseOptions validates nested worktree settings field by field", () => {
  assert.deepEqual(parseOptions({ worktrees: "yes" }).worktrees, DEFAULT_OPTIONS.worktrees)

  const parsed = parseOptions({
    worktrees: {
      enabled: false,
      namePrefix: "  wt-  ",
      createBranch: false,
      branchPrefix: "  feature/  ",
      baseBranch: "  main  ",
      copyFiles: [" opencode.json ", ".env*", "opencode.json"],
      forceRemove: false,
      deleteBranches: true,
      seedOnStart: true,
      continueLastSession: false,
    },
  })
  assert.deepEqual(parsed.worktrees, {
    enabled: false,
    namePrefix: "wt-",
    createBranch: false,
    branchPrefix: "feature/",
    baseBranch: "main",
    copyFiles: ["opencode.json", ".env*"],
    forceRemove: false,
    deleteBranches: true,
    seedOnStart: true,
    continueLastSession: false,
  })

  const invalid = parseOptions({
    worktrees: {
      enabled: "yes",
      namePrefix: "  ",
      createBranch: 1,
      branchPrefix: "",
      baseBranch: 5,
      copyFiles: 5,
      forceRemove: null,
      deleteBranches: "yes",
      seedOnStart: 0,
    },
  })
  assert.deepEqual(invalid.worktrees, DEFAULT_OPTIONS.worktrees)
  assert.equal("baseBranch" in invalid.worktrees, false)
})

test("parseOptions normalizes string lists and ignores invalid entries", () => {
  assert.deepEqual(parseOptions({ shellAllow: ["  npm   test  ", "", "npm test", 5] }).shellAllow, [
    "npm test",
  ])
  assert.deepEqual(parseOptions({ blockedTools: " read , , grep " }).blockedTools, ["read", "grep"])
  assert.deepEqual(parseOptions({ allowedTools: [] }).allowedTools, [])
  assert.deepEqual(parseOptions({ allowedTools: 5 }).allowedTools, [])
})

test("parseOptions omits empty optional fields", () => {
  const parsed = parseOptions({ writerSessionID: "  ", logFile: "" })
  assert.equal("writerSessionID" in parsed, false)
  assert.equal("logFile" in parsed, false)
})

test("parseOptions ignores the removed settingsFile option", () => {
  const parsed = parseOptions({ settingsFile: ".opencode/auto-worktrees.json" })
  assert.equal("settingsFile" in parsed, false)
})
