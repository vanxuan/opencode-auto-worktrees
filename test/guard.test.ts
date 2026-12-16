import assert from "node:assert/strict"
import { test } from "node:test"
import {
  classifyTool,
  DEFAULT_READ_ONLY_COMMANDS,
  isMutatingTool,
  isReadOnlyShellCommand,
  splitShellSegments,
} from "../src/guard.js"
import { DEFAULT_OPTIONS } from "../src/options.js"
import type { Options } from "../src/types.js"

function options(overrides: Partial<Options> = {}): Options {
  return { ...DEFAULT_OPTIONS, ...overrides }
}

test("splitShellSegments handles pipelines, lists, newlines, and CRLF", () => {
  assert.deepEqual(splitShellSegments("a && b || c; d | e\nf"), ["a", "b", "c", "d", "e", "f"])
  assert.deepEqual(splitShellSegments("a\r\nb"), ["a", "b"])
  assert.deepEqual(splitShellSegments("  a  ;  ; b  "), ["a", "b"])
  assert.deepEqual(splitShellSegments(""), [])
})

test("isReadOnlyShellCommand accepts common inspection commands", () => {
  const allowed = [
    "",
    "pwd",
    "ls -la",
    "cat package.json",
    "git status --short",
    "git diff --stat",
    "git log --oneline",
    "git log --oneline | head -n 5",
    "rg \"auto-worktrees\" src | wc -l",
    "find . -name '*.ts'",
    "sed -n '1,20p' src/index.ts",
    "cd src && ls",
    "FOO=bar git status",
    "cat package.json 2>/dev/null",
    "git branch --show-current",
    "git branch -a",
    "git remote -v",
    "git config --get user.name",
    "git stash list",
    "git worktree list",
    // Read-only git global options seen in ordinary inspection commands.
    "git -C /repo status --short",
    'git -C "/repo with space" branch -a | head -40',
    "git -C /repo log --all --oneline --max-count=30 | head -30",
    "git --no-pager -C /repo diff --stat",
    "git cherry -v release/dryrun tasks/example",
    // Descriptor duplication does not write files and is common in pipelines.
    "git diff --name-only origin/main...HEAD 2>&1 | head -80",
    "ls /repo/.git/refs/heads/ 2>&1 | head -20",
    "git log -1 --oneline release/dryrun 2>&1 || true",
    "ls > /dev/null 2>&1",
  ]

  for (const command of allowed) {
    assert.equal(isReadOnlyShellCommand(command), true, command)
  }
})

test("isReadOnlyShellCommand rejects mutating commands and bypasses", () => {
  const blocked = [
    "rm -rf /",
    "git commit -m test",
    "git push",
    "git checkout main",
    "git branch -D feature",
    "git tag -d v1",
    "git remote add origin url",
    "git config --unset user.name",
    "git stash",
    "git -c core.pager=cat status",
    "git -C /repo -c core.pager=cat status",
    "git -C /repo commit -m test",
    "git -C /repo branch -D feature",
    "git cherry-pick abc123",
    "git fsck --lost-found",
    "find . -delete",
    "find . -exec rm {} ;",
    "rg --pre ./run foo",
    "sed -i 's/a/b/' file",
    "sort -o out file",
    "diff --output=out a b",
    "tree -o out",
    "xxd -r file",
    "date -s 2020-01-01",
    "cat file > out",
    "cat file >> out",
    "ls 2>&1 > out",
    "ls >& out",
    "ls > /dev/null 2>errors.log",
    "echo `whoami`",
    "echo $(whoami)",
    "diff <(ls) <(ls)",
    "ls &",
    "!ls",
    "bash -c 'ls'",
    "cat file | sh",
    "ls; rm -rf /",
  ]

  for (const command of blocked) {
    assert.equal(isReadOnlyShellCommand(command), false, command)
  }
})

test("isReadOnlyShellCommand honors extra prefixes and only matches whole commands", () => {
  assert.equal(isReadOnlyShellCommand("npm test", ["npm test"]), true)
  assert.equal(isReadOnlyShellCommand("npm test -- --watch=false", ["npm test"]), true)
  assert.equal(isReadOnlyShellCommand("npm install", ["npm test"]), false)
  assert.equal(isReadOnlyShellCommand("git status", []), true)
  assert.equal(isReadOnlyShellCommand("git statusx", []), false)
  assert.equal(isReadOnlyShellCommand("catfish file", []), false)
})

test("isReadOnlyShellCommand rejects unknown and empty edge cases", () => {
  assert.equal(isReadOnlyShellCommand("   "), true)
  assert.equal(isReadOnlyShellCommand("rm"), false)
  assert.equal(isReadOnlyShellCommand("ls > /dev/null"), true)
  assert.equal(isReadOnlyShellCommand("ls 2>/dev/null"), true)
  assert.equal(isReadOnlyShellCommand("ls 2>errors.log"), false)
  assert.equal(DEFAULT_READ_ONLY_COMMANDS.includes("git status"), true)
})

test("isMutatingTool classifies tools and honors overrides", () => {
  const defaults = options()

  assert.equal(isMutatingTool("write", defaults), true)
  assert.equal(isMutatingTool("edit", defaults), true)
  assert.equal(isMutatingTool("execute", defaults), true)
  assert.equal(isMutatingTool("shell", defaults), true)
  assert.equal(isMutatingTool("subagent", defaults), true)
  assert.equal(isMutatingTool("read", defaults), false)
  assert.equal(isMutatingTool("grep", defaults), false)
  assert.equal(isMutatingTool("custom_tool", defaults), false)

  assert.equal(isMutatingTool("shell", options({ shell: "allow" })), false)
  assert.equal(isMutatingTool("subagent", options({ blockSubagents: false })), false)
  assert.equal(isMutatingTool("write", options({ allowedTools: ["write"] })), false)
  assert.equal(isMutatingTool("read", options({ blockedTools: ["read"] })), true)
})

test("classifyTool allows read-only tools by default", () => {
  for (const tool of ["read", "grep", "glob", "webfetch", "websearch", "question", "todowrite"]) {
    assert.deepEqual(classifyTool(tool, {}, options()), { blocked: false }, tool)
  }
})

test("classifyTool blocks every mutating tool by default", () => {
  const mutating = [
    "write",
    "edit",
    "patch",
    "apply_patch",
    "multiedit",
    "execute",
    "image_generate",
    "experimental_image_generate",
    "automation",
    "delete",
    "remove",
    "rename",
    "move",
    "copy",
    "mkdir",
    "touch",
    "chmod",
    "chown",
  ]

  for (const tool of mutating) {
    assert.deepEqual(
      classifyTool(tool, {}, options()),
      { blocked: true, reason: "tool mutates the workspace" },
      tool,
    )
  }
})

test("classifyTool applies shell policy", () => {
  assert.deepEqual(classifyTool("shell", { command: "ls" }, options()), { blocked: false })
  assert.deepEqual(classifyTool("bash", { cmd: "git status" }, options()), { blocked: false })
  assert.deepEqual(classifyTool("shell", { command: "rm -rf /" }, options()), {
    blocked: true,
    reason: "command is not in the read-only allowlist",
  })
  assert.deepEqual(classifyTool("shell", {}, options()), {
    blocked: true,
    reason: "shell input does not contain a command",
  })
  assert.deepEqual(classifyTool("shell", { command: "rm -rf /" }, options({ shell: "allow" })), {
    blocked: false,
  })
  assert.deepEqual(classifyTool("shell", { command: "ls" }, options({ shell: "block" })), {
    blocked: true,
    reason: "shell is blocked for read-only sessions",
  })
  assert.deepEqual(
    classifyTool("shell", { command: "npm test" }, options({ shellAllow: ["npm test"] })),
    { blocked: false },
  )
  assert.deepEqual(
    classifyTool("shell", { command: "npm install" }, options({ shellAllow: ["npm test"] })),
    { blocked: true, reason: "command is not in the read-only allowlist" },
  )
})

test("classifyTool applies subagent and explicit overrides", () => {
  assert.deepEqual(classifyTool("subagent", {}, options()), {
    blocked: true,
    reason: "subagents are blocked for read-only sessions",
  })
  assert.deepEqual(classifyTool("task", {}, options()), {
    blocked: true,
    reason: "subagents are blocked for read-only sessions",
  })
  assert.deepEqual(classifyTool("subagent", {}, options({ blockSubagents: false })), {
    blocked: false,
  })
  assert.deepEqual(classifyTool("write", {}, options({ allowedTools: ["write"] })), {
    blocked: false,
  })
  assert.deepEqual(classifyTool("read", {}, options({ blockedTools: ["read"] })), {
    blocked: true,
    reason: "tool is in blockedTools",
  })
  assert.deepEqual(
    classifyTool("write", {}, options({ allowedTools: ["write"], blockedTools: ["write"] })),
    { blocked: false },
  )
})
