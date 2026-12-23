import assert from "node:assert/strict"
import { test } from "node:test"
import { checkoutRecordKey, isWriterRecord, recordKey, STORAGE_PREFIX } from "../src/store.js"

test("recordKey namespaces by project and checkout directory", () => {
  const first = recordKey("proj_1", "/project")
  const second = recordKey("proj_1", "/project")
  const otherDirectory = recordKey("proj_1", "/other")
  const otherProject = recordKey("proj_2", "/project")

  assert.equal(first.startsWith(`${STORAGE_PREFIX}proj_1:`), true)
  assert.equal(first, second)
  assert.notEqual(first, otherDirectory)
  assert.notEqual(first, otherProject)
  assert.match(first, /^writer:proj_1:[0-9a-f]{16}$/)
})

test("checkoutRecordKey is stable across project re-identification", () => {
  const first = checkoutRecordKey("/project")
  const second = checkoutRecordKey("/project")
  const otherDirectory = checkoutRecordKey("/other")

  assert.equal(first, second)
  assert.notEqual(first, otherDirectory)
  assert.match(first, /^writer:checkout:[0-9a-f]{16}$/)
  assert.notEqual(first, recordKey("proj_1", "/project"))
})

test("isWriterRecord accepts complete records", () => {
  assert.equal(
    isWriterRecord({
      directory: "/project",
      projectID: "proj_1",
      writerSessionID: "ses_1",
      updatedAt: 1,
      reason: "auto",
    }),
    true,
  )
  assert.equal(
    isWriterRecord({
      directory: "/project",
      projectID: "proj_1",
      updatedAt: 1,
    }),
    true,
  )
})

test("isWriterRecord rejects missing or wrong-typed fields", () => {
  assert.equal(isWriterRecord(undefined), false)
  assert.equal(isWriterRecord(null), false)
  assert.equal(isWriterRecord("x"), false)
  assert.equal(isWriterRecord([]), false)
  assert.equal(isWriterRecord({ directory: "/project" }), false)
  assert.equal(
    isWriterRecord({ directory: "", projectID: "p", updatedAt: 1 }),
    false,
  )
  assert.equal(
    isWriterRecord({ directory: "/project", projectID: "", updatedAt: 1 }),
    false,
  )
  assert.equal(
    isWriterRecord({ directory: "/project", projectID: "p", updatedAt: "now" }),
    false,
  )
  assert.equal(
    isWriterRecord({ directory: "/project", projectID: "p", updatedAt: Number.NaN }),
    false,
  )
  assert.equal(
    isWriterRecord({ directory: "/project", projectID: "p", updatedAt: Number.POSITIVE_INFINITY }),
    false,
  )
  assert.equal(
    isWriterRecord({ directory: "/project", projectID: "p", updatedAt: 1, writerSessionID: "" }),
    false,
  )
  assert.equal(
    isWriterRecord({ directory: "/project", projectID: "p", updatedAt: 1, writerSessionID: 5 }),
    false,
  )
  assert.equal(
    isWriterRecord({ directory: "/project", projectID: "p", updatedAt: 1, reason: 5 }),
    false,
  )
})
