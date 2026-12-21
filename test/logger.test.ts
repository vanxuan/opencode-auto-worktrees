import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { compositeLogger, fileLogger, rotateLogFile, silentLogger, withContext } from "../src/logger.js"
import { memoryLogger } from "./helpers.js"

test("withContext stamps every line and lets line details win", () => {
  const { logger, entries } = memoryLogger()
  const contextual = withContext(logger, { projectID: "proj_1", checkout: "/project", pid: 7 })

  contextual.debug("debug line")
  contextual.info("info line", { checkout: "/worktree", extra: true })
  contextual.warn("warn line")
  contextual.error("error line")
  contextual.debug("empty details", {})

  assert.deepEqual(entries, [
    {
      level: "debug",
      message: "debug line",
      details: { projectID: "proj_1", checkout: "/project", pid: 7 },
    },
    {
      level: "info",
      message: "info line",
      details: { projectID: "proj_1", checkout: "/worktree", pid: 7, extra: true },
    },
    {
      level: "warn",
      message: "warn line",
      details: { projectID: "proj_1", checkout: "/project", pid: 7 },
    },
    {
      level: "error",
      message: "error line",
      details: { projectID: "proj_1", checkout: "/project", pid: 7 },
    },
    {
      level: "debug",
      message: "empty details",
      details: { projectID: "proj_1", checkout: "/project", pid: 7 },
    },
  ])
})

test("compositeLogger forwards each line to every sink", () => {
  const first = memoryLogger()
  const second = memoryLogger()
  const logger = compositeLogger(first.logger, second.logger, silentLogger)

  logger.info("hello", { a: 1 })

  assert.deepEqual(first.entries, [{ level: "info", message: "hello", details: { a: 1 } }])
  assert.deepEqual(second.entries, [{ level: "info", message: "hello", details: { a: 1 } }])
})

test("rotateLogFile moves an oversized log to .1 and fileLogger rotates on startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "auto-worktrees-log-"))
  const path = join(dir, "plugin.log")
  try {
    await writeFile(path, "old\n".repeat(100), "utf8")
    assert.equal(await rotateLogFile(path, 10_000), false)
    assert.equal(await rotateLogFile(path, 100), true)
    assert.equal(await readFile(`${path}.1`, "utf8"), "old\n".repeat(100))
    await assert.rejects(readFile(path, "utf8"))

    await writeFile(path, "x\n".repeat(100), "utf8")
    const logger = fileLogger("info", path, 50)
    logger.info("first line", { n: 1 })
    await logger.flush?.()
    const rotated = await readFile(`${path}.1`, "utf8")
    const current = await readFile(path, "utf8")
    assert.match(rotated, /^x\n/)
    const line = JSON.parse(current.trim())
    assert.equal(line.message, "first line")
    assert.equal(line.n, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
