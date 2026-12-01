import assert from "node:assert/strict"
import { test } from "node:test"
import { compositeLogger, silentLogger, withContext } from "../src/logger.js"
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
