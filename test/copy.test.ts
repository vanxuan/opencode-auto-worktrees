import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { copyFiles } from "../src/copy.js"

function fixture(): { root: string; source: string; destination: string } {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-copy-"))
  const source = join(root, "source")
  const destination = join(root, "destination")
  mkdirSync(source, { recursive: true })
  mkdirSync(destination, { recursive: true })
  return { root, source, destination }
}

test("copies exact files, globs, and directories, and reports bad patterns", async (t) => {
  const { root, source, destination } = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  mkdirSync(join(source, ".opencode"), { recursive: true })
  mkdirSync(join(source, "config", "nested"), { recursive: true })
  mkdirSync(join(source, ".git"), { recursive: true })
  writeFileSync(join(source, "opencode.json"), '{"local":true}')
  writeFileSync(join(source, ".env"), "SECRET=1")
  writeFileSync(join(source, ".env.local"), "LOCAL=1")
  writeFileSync(join(source, ".opencode", "local.json"), '{"member":true}')
  writeFileSync(join(source, "config", "a.json"), '{"a":1}')
  writeFileSync(join(source, "config", "nested", "b.txt"), "b")
  writeFileSync(join(source, ".git", "config"), "git config")

  const result = await copyFiles({
    sourceDirectory: source,
    destinationDirectory: destination,
    patterns: [
      "opencode.json",
      ".env*",
      "config/**",
      ".opencode/*.json",
      "../escape",
      "/absolute",
      ".git/config",
      "missing.txt",
    ],
  })

  assert.equal(result.copied, 6)
  assert.deepEqual(result.missing, ["missing.txt"])
  assert.deepEqual(result.invalid, ["../escape", "/absolute", ".git/config"])
  assert.deepEqual(result.failed, [])

  assert.equal(readFileSync(join(destination, "opencode.json"), "utf8"), '{"local":true}')
  assert.equal(readFileSync(join(destination, ".env"), "utf8"), "SECRET=1")
  assert.equal(readFileSync(join(destination, ".env.local"), "utf8"), "LOCAL=1")
  assert.equal(readFileSync(join(destination, ".opencode", "local.json"), "utf8"), '{"member":true}')
  assert.equal(readFileSync(join(destination, "config", "a.json"), "utf8"), '{"a":1}')
  assert.equal(readFileSync(join(destination, "config", "nested", "b.txt"), "utf8"), "b")
  assert.equal(existsSync(join(destination, ".git", "config")), false)
})

test("overwrites an existing file in the worktree", async (t) => {
  const { root, source, destination } = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFileSync(join(source, "opencode.json"), "new")
  writeFileSync(join(destination, "opencode.json"), "old")

  const result = await copyFiles({
    sourceDirectory: source,
    destinationDirectory: destination,
    patterns: ["opencode.json"],
  })

  assert.equal(result.copied, 1)
  assert.equal(readFileSync(join(destination, "opencode.json"), "utf8"), "new")
})

test("supports Windows separators and nested globs", async (t) => {
  const { root, source, destination } = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  mkdirSync(join(source, "config", "nested"), { recursive: true })
  writeFileSync(join(source, "config", "nested", "b.txt"), "b")
  writeFileSync(join(source, "config", "nested", "b.json"), "{}")

  const result = await copyFiles({
    sourceDirectory: source,
    destinationDirectory: destination,
    patterns: ["config\\**\\*.txt"],
  })

  assert.equal(result.copied, 1)
  assert.equal(readFileSync(join(destination, "config", "nested", "b.txt"), "utf8"), "b")
  assert.equal(existsSync(join(destination, "config", "nested", "b.json")), false)
})

test("does not copy the destination when it lives inside the source", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "auto-worktrees-copy-"))
  const source = join(root, "source")
  const destination = join(source, "config", "tree")
  t.after(() => rmSync(root, { recursive: true, force: true }))

  mkdirSync(destination, { recursive: true })
  writeFileSync(join(destination, "keep.txt"), "untouched")
  writeFileSync(join(source, "config", "a.json"), '{"a":1}')

  const result = await copyFiles({
    sourceDirectory: source,
    destinationDirectory: destination,
    patterns: ["config/**"],
  })

  assert.equal(result.copied, 1)
  assert.equal(readFileSync(join(destination, "config", "a.json"), "utf8"), '{"a":1}')
  assert.equal(readFileSync(join(destination, "keep.txt"), "utf8"), "untouched")
  assert.equal(existsSync(join(destination, "config", "tree")), false)
})
