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
    // 2026-12-21 Magento read-only session: decorators after quotes and
    // pipes inside quoted format strings.
    "docker ps -a --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}' 2>&1 | head -40",
    "ss -ltnp 2>/dev/null | grep -E ':(3000|3001|3100|4000|6379|8000|8080|9000)\\b' || true",
    "curl -sS -I --max-time 20 https://swa-dryrun.acfc.com.vn/ | head -30",
    "git ls-remote --heads origin | grep -E '634|develop|dryrun' | head -30",
    "git log --oneline -5 origin/release/dryrun 2>/dev/null; git branch -r | grep -E 'dryrun|production' | head -20",
    "php -v 2>&1; echo '---'; composer --version 2>&1",
    "mysql --version",
    "ls 'a&b'",
    "ls \"a;b|c\"",
    // 2026-12-22 Magento reader: tool version checks after echo/which.
    "which npx node npm playwright 2>&1 | head -10; echo \"===\"; node -v; npm -v 2>&1 | tail -2",
    "node --version",
    "npm --version",
    // 2026-12-28 Magento reader: process listing and npx version probe.
    "ps -ef | grep -E 'next|go run|https-proxy' | grep -v grep | head -20",
    "npx --version",
    "npx -v",
    // 2026-12-23 Magento reader: merge-base substitution inside git diff.
    "git diff $(git merge-base HEAD MERGE_HEAD) HEAD -- app/code/Acfc/Foo.php",
    "git diff $(git merge-base HEAD MERGE_HEAD) MERGE_HEAD -- app/code/Acfc/Foo.php",
    "git -C \"/repo with space\" diff \"$(git rev-parse HEAD)\" -- src/a.ts",
    "cat $(git rev-parse --show-toplevel)/package.json",
    "echo '$(literal substitution text stays quoted)'",
    // 2026-12-25 Magento reader: merge-tree inspection, rev-list pipeline in
    // substitution, and xargs grep over find output.
    "git merge-tree $(git merge-base HEAD origin/develop) HEAD origin/develop | grep -E '^(<<<<<<<|=======|>>>>>>>)' | head -50",
    "git merge-tree --trivial-merge $(git merge-base HEAD origin/production) HEAD origin/production",
    "git show --stat --oneline $(git rev-list --merges origin/production..HEAD | head -2) | head -40",
    "git diff $(git rev-list --max-count=2 HEAD | tail -n 1) -- src/a.ts",
    "find /var/www/html/magento -name '*.php' | xargs grep -l \"PrismRealStock\\|SelectCart\" 2>/dev/null | head -20",
    // 2026-12-25 Magento reader: redaction pipe with sed -E and HTTP status
    // probes that discard the body to /dev/null.
    "sed -E 's/(PASSWORD|SECRET|TOKEN|KEY)=.*/\\1=***REDACTED***/' file",
    "sed 's/a/b/' file",
    "sed -nE '1,20p' src/index.ts",
    "curl -s -o /dev/null -w \"web:%{http_code}\\n\" http://swavi.localhost/ --max-time 10",
    "curl -sS --output /dev/null -w '%{http_code}' https://example.com/health",
    "curl -s --output=/dev/null https://example.com/health",
    "curl -s -o /dev/null -I https://example.com/",
    // 2026-12-29 Magento reader: read-only API probes with headers and stdout body.
    "curl -sS -i -H 'Accept: application/json' https://swa-dryrun.acfc.com.vn/api/magento/auth/csrf",
    "curl -sS https://example.com/",
    "curl -sS -H 'Authorization: Bearer token' https://example.com/api | jq .",
    "curl --head --max-time 10 https://example.com/",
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
    "sed -i.bak 's/a/b/' file",
    "sed -Ei 's/a/b/' file",
    "sed -ni 's/a/b/p' file",
    "sed --in-place=.bak 's/a/b/' file",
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
    // Version commands are exact-only.
    "node -v script.js",
    "node --version --experimental",
    "npm -v install",
    "npm --version --global",
    "npx -v install",
    "npx --version --yes",
    "npx create-app",
    "git fetch origin production",
    // Substitutions only allow a single safe value-producing read command.
    "diff <(ls) <(ls)",
    "echo $(git status)",
    "echo $(git log --oneline)",
    "git diff $(echo --output=/tmp/pwn) HEAD",
    "git diff $(git rev-parse --output=/tmp/pwn)",
    "git diff $(git rev-parse HEAD; rm -rf /)",
    "git -c core.pager=cat rev-parse HEAD",
    "git diff $(git -c core.pager=cat rev-parse HEAD)",
    "git diff $(git rev-parse $(git merge-base HEAD MERGE_HEAD))",
    "git diff $(git rev-parse --default=--output=/tmp/pwn NOT_A_REF) HEAD",
    "git diff $(git rev-parse --parseopt)",
    "git diff $(git describe --tags)",
    "git diff $(git rev-list --pretty=format:--output=/tmp/pwn HEAD)",
    "git diff $(git rev-list HEAD | sh)",
    "git diff $(git rev-list HEAD | sed -n 's/.*/--output=\\/tmp\\/pwn/p')",
    "git diff $(git rev-list HEAD; rm -rf /)",
    "git diff $(git rev-list --objects HEAD)",
    "git diff $(git rev-list --objects-edge HEAD)",
    "git diff $(git rev-list --pretty=oneline HEAD)",
    "git diff $(git rev-list --oneline HEAD)",
    "git diff $(git rev-list --header HEAD)",
    "git diff $(git rev-list --format=%s HEAD)",
    "git diff $(git rev-list --bisect-vars HEAD)",
    "git diff $(git rev-list --disk-usage=human HEAD)",
    "git diff $(git rev-list --output=/tmp/pwn HEAD)",
    "git show $(git rev-list HEAD | tail -n +2)",
    "git diff $(git rev-parse HEAD",
    // merge-tree --write-tree writes tree objects; abbreviations and stdin fail closed.
    "git merge-tree --write-tree HEAD origin/develop",
    "git merge-tree --write-tre HEAD origin/develop",
    "git merge-tree --stdin",
    "git merge-tree -X ours HEAD origin/develop",
    "git merge-tree --strategy-option=ours HEAD origin/develop",
    // xargs only runs an allowlisted grep, never arbitrary commands.
    "find . -name '*.ts' | xargs rm",
    "find . -name '*.ts' | xargs grep -l foo | xargs rm",
    "find . -name '*.ts' | xargs -0 grep -l foo",
    "git diff $((1 + 2))",
    "cat $(git rev-parse HEAD) > out",
    "echo \"$(git status --short)\"",
    "echo \`git status\`",
    "ls &",
    "!ls",
    "bash -c 'ls'",
    "cat file | sh",
    "ls; rm -rf /",
    // Malformed shell: a lone `&` inside quotes is allowed, a real one is not.
    "ls && & sleep 1",
    // curl is read-only only when it cannot write files, upload bodies, or override the method.
    "curl -sS -o /tmp/home.json https://example.com/",
    "curl -sS -X POST https://example.com/",
    "curl -sS -d a=b https://example.com/",
    "curl -s -o /dev/null -X POST https://example.com/",
    "curl -s -o /dev/null -d a=b https://example.com/",
    "curl -s -o /dev/null -o /tmp/home.json https://example.com/",
    "curl -s --output /dev/null --data x https://example.com/",
    "curl -s -o /dev/null -O https://example.com/",
    "curl -sS -I -o /tmp/headers https://example.com/",
    "curl -sS -I --output /tmp/headers https://example.com/",
    "curl -sS -I -K config https://example.com/",
    "curl -sS -F file=@a.txt https://example.com/upload",
    "curl -sS -T a.txt https://example.com/upload",
    "curl -sS --json '{\"a\":1}' https://example.com/",
    "curl -sS --cookie-jar /tmp/cookies https://example.com/",
    "curl -sS --dump-header /tmp/headers https://example.com/",
    "curl -sS -Q 'DELE file' ftp://example.com/",
    "env rm -rf /",
    "env FOO=bar rm -rf /",
    "mysql -e 'DELETE FROM sales_order' 2>/dev/null",
    "git ls-remote --upload-pack='rm -rf /' origin",
    "git -C /repo -c core.pager=cat status",
    // Unterminated quotes fail closed.
    "echo 'unterminated",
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
  assert.deepEqual(classifyTool("execute", {}, options()), {
    blocked: true,
    reason: "Code Mode can run writer tools or fetch",
  })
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
