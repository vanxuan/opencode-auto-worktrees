import assert from "node:assert/strict"
import { test } from "node:test"
import { findContinueSession, sameContinuePath } from "../src/continue.js"

const session = (
  id: string,
  projectID: string,
  directory: string,
  updated: number,
  extra: { parentID?: string; archived?: boolean } = {},
) => ({
  id,
  projectID,
  location: { directory },
  time: { updated },
  ...extra,
})

test("continue picks the newest session in the project or one of its worktrees", () => {
  const found = findContinueSession({
    canonical: "/repo",
    projects: [{ id: "p1", canonical: "/repo", sandboxes: ["/worktrees/session-ses_1"] }],
    sessions: [
      session("ses_old", "p1", "/repo", 10),
      session("ses_new", "p1", "/worktrees/session-ses_1", 30),
      session("ses_other", "p2", "/other", 40),
    ],
  })

  assert.equal(found?.id, "ses_new")
})

test("continue ignores child, archived, and unrelated sessions", () => {
  const found = findContinueSession({
    canonical: "/repo",
    projectIDs: ["p1"],
    projects: [{ id: "p1", canonical: "/repo", sandboxes: [] }],
    sessions: [
      session("ses_child", "p1", "/repo", 50, { parentID: "ses_parent" }),
      session("ses_archived", "p1", "/repo", 60, { archived: true }),
      session("ses_other", "p2", "/other", 70),
      session("ses_ok", "p1", "/repo", 5),
    ],
  })

  assert.equal(found?.id, "ses_ok")
})

test("continue accepts a related project that shares the canonical checkout", () => {
  const found = findContinueSession({
    canonical: "/repo",
    projects: [
      { id: "p1", canonical: "/repo", sandboxes: [] },
      { id: "p2", canonical: "/repo/", sandboxes: ["/worktrees/session-ses_2"] },
    ],
    sessions: [session("ses_2", "p2", "/worktrees/session-ses_2", 20)],
  })

  assert.equal(found?.id, "ses_2")
})

test("continue returns nothing when the project has no session", () => {
  const found = findContinueSession({
    canonical: "/repo",
    projects: [{ id: "p1", canonical: "/repo" }],
    sessions: [session("ses_other", "p2", "/other", 1)],
  })

  assert.equal(found, undefined)
})

test("continue paths tolerate separators and trailing slashes", () => {
  assert.equal(sameContinuePath("/repo/", "/repo"), true)
  assert.equal(sameContinuePath("C:\\repo\\", "C:/repo"), process.platform === "win32")
})
