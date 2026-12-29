# opencode-auto-worktrees

[![check](https://github.com/vanxuan/opencode-auto-worktrees/actions/workflows/ci.yml/badge.svg)](https://github.com/vanxuan/opencode-auto-worktrees/actions/workflows/ci.yml)

An [OpenCode 2](https://opencode.ai/) plugin for session isolation with two complementary models:

- **Per-session worktrees (default)** — each new top-level session gets its own Git worktree and is moved into it. Worktrees are the isolation boundary.
- **Shared-checkout writer guard** — one writer session per canonical checkout. Every other session can read, search, and fetch, but mutating tools are blocked until it becomes the writer.

In worktree mode the canonical guard still governs any session that remains in the shared checkout. Disable worktrees to use only the writer guard.

The server part of this plugin never runs inside a session worktree: the canonical checkout owns writer coordination and worktree creation, and a worktree is already isolated.

## How it works

1. On load, the plugin checks whether the current location is the **canonical checkout** (`location.directory === location.project.canonical`). Non-canonical locations are skipped.
2. When `worktrees.enabled` is true (the default), the plugin reconciles its persisted session-to-worktree mapping at startup. For each new top-level session it creates a worktree through `ctx.worktree.create`, optionally attaches a branch, calls `ctx.session.move`, and records the result. Child sessions stay with their parent. A prompt hook repeats the check so a turn cannot start in the canonical checkout before the move completes; when the host's session lookup still reports the pre-move directory, the hook trusts the completed move for a short settling window instead of issuing a duplicate move. A checkout without a Git work tree (no `.git`) has no worktree source in the host, so the plugin logs a warning and falls back to shared-checkout writer coordination instead of failing prompts.
3. The writer assignment is stored durably through `ctx.storage` under a checkout-directory key (with the legacy project-ID key kept as a compatibility mirror), so it survives the host re-identifying a project for the same directory. Worktree mappings remain keyed by project ID and directory.
4. At startup the plugin restores the recorded writer if that session still exists, honors `writerSessionID` when it names a live session, and otherwise auto-claims the most recently updated top-level session. An explicit release is preserved until someone claims or a new session is created.
5. `session.created` claims the writer when no writer is live, unless worktrees are active: a new top-level session is about to be moved out of the canonical checkout, so claiming first would only produce a transient claim and a promotion scan with no candidate. In worktree mode the canonical checkout may therefore have no writer until a session stays behind or claims explicitly. Child and forked sessions are cached but never claim their own role.
6. `session.deleted` clears the writer and, by default, promotes the most recently updated remaining top-level session. A session moved to a worktree is forgotten by the canonical manager, and a writer that leaves is replaced.
7. A `tool.execute.before` hook checks every tool call. Read-only sessions are blocked from `write`, `edit`, `patch`, `execute` (Code Mode), image generation, subagents, and other mutating tools. Shell is governed by the `shell` policy.
8. The `writer` tool lets any canonical session inspect the current role, claim it, or release it. It is a direct tool, not Code Mode: read-only sessions can call it even though `execute` is blocked.

Child sessions inherit the role through their parent chain, so subagents of the writer can write and subagents of a reader cannot.

## Install

The package is not published on npm yet, so clone it and register the checkout.
An OpenCode 2 plugin is a *directory*, not a bare `.ts` file:

```sh
git clone https://github.com/vanxuan/opencode-auto-worktrees.git
```

Then add the plugin to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "worktree": {
    "directory": "../worktrees"
  },
  "plugins": ["../opencode-auto-worktrees"]
}
```

Use an absolute path for the plugin entry if the clone does not sit beside the
project. If you publish or `npm link` the package yourself, the bare package name
works too:

```jsonc
{
  "plugins": ["opencode-auto-worktrees"]
}
```

With options:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "worktree": {
    "directory": "../worktrees"
  },
  "plugins": [
    {
      "package": "opencode-auto-worktrees",
      "options": {
        "mode": "enforce",
        "autoClaim": true,
        "autoPromote": true,
        "shell": "read-only",
        "blockSubagents": true,
        "worktrees": {
          "enabled": true,
          "createBranch": true
        },
        "logLevel": "info",
        "logFile": "/tmp/auto-worktrees.log"
      }
    }
  ]
}
```

The top-level `worktree.directory` is OpenCode's parent directory for local worktrees; relative paths resolve against the canonical checkout. If it is omitted, OpenCode uses its default worktree location. Config changes hot-reload; use `/reload` to force a full reload.

Options can be attached to the same entry; see [Options](#options) for the
full list.

## Project registration and per-member settings

Register the plugin in the tracked project config `.opencode/opencode.jsonc`, so every new worktree receives the same plugin entry:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-auto-worktrees"]
}
```

Each developer keeps their own `.opencode/auto-worktrees.json` in the canonical checkout and adds it to `.gitignore`:

```gitignore
/opencode.jsonc
/.opencode/auto-worktrees.json
```

```jsonc
{
  "enabled": true,
  "mode": "enforce",
  "worktrees": { "enabled": true, "createBranch": true },
  "logLevel": "info",
  "logFile": "/tmp/auto-worktrees.log"
}
```

The plugin always reads `.opencode/auto-worktrees.json` from `ctx.location.project.canonical`, so every worktree on that machine uses the canonical file even though the file itself is not present in the worktree. There is no `settingsFile` option. The file is per-member and is not shared through Git. When it is absent, the inline plugin options apply. When it is malformed, the error is logged and the inline options apply. Sibling `.local.json` files are ignored.

If you prefer to register the plugin in the global config instead, the same canonical settings resolution still applies.

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Master switch. |
| `mode` | `"enforce"` \| `"warn"` | `"enforce"` | In `warn` mode, mutating attempts are logged but allowed. |
| `autoClaim` | boolean | `true` | Claim the most recently updated top-level session when no writer is live. |
| `autoPromote` | boolean | `true` | Promote another top-level session when the writer is deleted or leaves. |
| `writerSessionID` | string | unset | Pin the writer to this session ID while it is live. |
| `shell` | `"block"` \| `"read-only"` \| `"allow"` | `"read-only"` | Shell policy for read-only sessions. |
| `shellAllow` | string[] | `[]` | Extra command prefixes allowed in `read-only` mode, e.g. `["npm test"]`. |
| `blockedTools` | string[] | `[]` | Additional tool names read-only sessions may not call. |
| `allowedTools` | string[] | `[]` | Tool names read-only sessions may always call; wins over other rules. |
| `blockSubagents` | boolean | `true` | Block `subagent`/`task` for read-only sessions so they cannot delegate a write. |
| `worktrees.enabled` | boolean | `true` | Create a Git worktree and move each new top-level session into it. Set to `false` for shared-checkout writer coordination only. A non-Git canonical checkout automatically falls back to shared mode. |
| `worktrees.namePrefix` | string | `"session-"` | Worktree name prefix. The session ID is appended and the result is sanitized. |
| `worktrees.createBranch` | boolean | `true` | Attach a branch after creating the worktree. Without it the worktree stays on detached `HEAD`. |
| `worktrees.branchPrefix` | string | `"session/"` | Branch name prefix. The session ID is appended and the result is sanitized. |
| `worktrees.baseBranch` | string | unset | Starting ref for new worktrees. Omit to start from the canonical checkout's `HEAD`. |
| `worktrees.copyFiles` | string[] | `[]` | Files or glob patterns, relative to the canonical checkout, copied into each newly created worktree. Supports `*`, `**`, `?`, and character classes; ignored and uncommitted files are included. |
| `worktrees.forceRemove` | boolean | `true` | Pass `force` when removing a worktree for a deleted session. This discards uncommitted changes; removal logs a warning with the dirty file count when Git reports any. Set `logLevel` to `"warn"` or lower to see it (the default `"error"` hides it). |
| `worktrees.deleteBranches` | boolean | `false` | After removing a worktree, delete the branch recorded at creation when it is merged into `baseBranch` (or the canonical `HEAD`). Unmerged, renamed, or checked-out branches stay in place. |
| `worktrees.seedOnStart` | boolean | `false` | At startup, eagerly move existing top-level canonical sessions into worktrees (otherwise they move on their next prompt). |
| `worktrees.continueLastSession` | boolean | `true` | TUI companion: when `opencode -c` finds no session in the launch checkout, open the newest top-level session in the same project, including sessions isolated in worktrees. |
| `logLevel` | `"silent"` \| `"error"` \| `"info"` \| `"debug"` | `"error"` | Plugin log verbosity. `debug` adds per-call guard and lifecycle decision traces. |
| `logFile` | string | unset | Optional JSON-lines diagnostics file; the host does not capture plugin console output. |
| `logMaxBytes` | number | `10000000` | Rotate the `logFile` to `<path>.1` when it reaches this size, replacing the previous generation. `0` disables rotation. Checked at startup and every 500 appended lines. |

Unknown options and wrong-typed values fall back to defaults. `shellAllow`, `blockedTools`, and `allowedTools` accept arrays or comma-separated strings; values are trimmed and deduplicated.

## Per-session worktrees

Worktrees are created for **top-level sessions**. Child and subagent sessions stay with their parent. New top-level sessions are moved when created; an existing canonical session is moved when it next starts a turn, and `seedOnStart` moves existing top-level sessions eagerly at startup.

Worktree isolation requires a Git work tree at the canonical checkout (a `.git` directory, or a `.git` file for a linked worktree). In a plain directory that is not a Git repository, the host has no worktree source, so the plugin logs a warning and keeps sessions in the canonical checkout under the writer guard. If the host still reports `Worktree.SourceDirectoryNotFoundError` at creation time, the plugin disables further creation for that process instead of rejecting every prompt.

What happens:

- The plugin creates the worktree through the host API, optionally runs `git -C <worktree> switch -c <branch>`, then calls `session.move`. A prompt hook repeats this check and fails closed if the worktree cannot be created or the move fails, so a turn does not silently run in the canonical checkout.
- When `worktrees.copyFiles` is non-empty, matching files are copied from the canonical checkout into the new worktree before `session.move`. Patterns are relative to the checkout, support `*`, `**`, `?`, and character classes, and include ignored or uncommitted files. Absolute paths, `..`, and `.git` paths are rejected; missing patterns and copy failures are logged and do not block the move.
- The session-to-worktree mapping is persisted in `ctx.storage`. At startup the plugin reconciles it, retries pending moves and removals, and adopts existing worktrees whose state was lost when their name and session agree. Directory comparisons normalize platform path syntax (trailing separators, and on Windows `/` vs `\` plus case), so host inventory rows such as `C:/softs/...` match native `C:\softs\...` records instead of looking like unknown or foreign worktrees.
- Once setup has completed, the first prompt-triggered `ensure` refreshes the host's saved worktree inventory once. This prunes stale inventory rows whose directories no longer exist (they otherwise linger in the host's worktree tools, including `opencode.worktree_list`) and rediscovers existing worktrees whose inventory entry was lost. The plugin also listens for `worktree.updated`; if an active worktree disappears outside the plugin (for example a native `worktree_remove`), its record is dropped immediately and the session is recreated on its next prompt instead of waiting for a reload.
- A resumed session whose working directory no longer exists is repaired into its recorded worktree (or a new one) instead of being left with a missing directory. This covers `opencode -c` and session switching after a worktree was removed outside the plugin.
- If the user moves a session into another existing worktree, the plugin leaves it there. Startup drops the old record without deleting the old worktree or its uncommitted files. A session moved back to the canonical checkout, or one whose directory disappeared, is restored into its worktree on its next prompt.
- On `session.deleted`, the worktree is removed. Before removal the plugin counts Git-visible dirty files (tracked changes and non-ignored untracked files) and warns before discarding them. The warning is `warn`-level, so set `logLevel` to `"warn"` or lower; the default `"error"` hides it. `forceRemove` defaults to `true`, so those changes are discarded. With `forceRemove: false`, a dirty worktree fails removal, the record stays in a retryable `removing` state, and startup tries again. Ignored files such as copied `.env` are not counted; the warning covers tracked and untracked work.
- With `deleteBranches: true`, the branch recorded at creation is deleted after the worktree is removed, but only when it is merged into `baseBranch` (or the canonical `HEAD`). Unmerged, renamed, or checked-out branches are left in place.
- A moved session is removed from canonical writer coordination. If it was the writer, the plugin clears the role and promotes another canonical session when `autoPromote` is enabled.

Worktrees share the Git object database but not the working tree, index, uncommitted changes, ignored files, `.env`, installed dependencies, or build output. Commit or stash work that the new session needs before it moves. Use `worktrees.copyFiles` for local config such as `opencode.jsonc` or `.env`, and OpenCode's project startup script for dependencies or generated files. Branches created by the plugin are not deleted by default, so commits remain reachable; enable `deleteBranches` or delete them manually when no longer needed.

A worktree is outside the canonical checkout, so OpenCode's `external_directory` permission can apply to tools that run there. If the configured worktree parent prompts on every tool call, add an `external_directory` allow rule for that parent.

## Continuing and switching sessions

OpenCode's `opencode -c` / `--continue` lookup is scoped to sessions whose stored location exactly matches the directory the TUI started in. Once auto-worktrees moves a top-level session into its worktree, the canonical checkout no longer has a matching session, so the native lookup can leave the TUI with no session selected.

The package therefore includes a small TUI companion (`src/tui.ts`, exported as `./tui`). When the TUI starts with `-c` and no session is found in the launch checkout, it opens the newest top-level session in the same project, including sessions in worktrees. The host's own lookup always wins when it found something; normal (non-`-c`) startup is untouched. Set `worktrees.continueLastSession` to `false` to disable this fallback.

Switching sessions in the TUI needs no extra bookkeeping: the session route sets the location from the selected session. On the next prompt, the server plugin moves a canonical session back into its recorded worktree, repairs a missing directory, or leaves a session in a different worktree that the user chose. The writer role is per checkout and is unaffected by which session is open.

The TUI companion is a package entrypoint, so a running server that already loaded an older copy discovers it only after the plugin package is reloaded by the host; config reload alone does not re-resolve local package entrypoints. Fresh installs and normal package upgrades pick it up automatically.

## Using the writer tool

The tool takes one required action:

- `status` — show the checkout directory, current writer, this session's role, and the recorded reason.
- `claim` — make this session the writer. Any live top-level session can claim; the previous writer immediately becomes a reader.
- `release` — stop being the writer. Only the current writer can release. With `autoPromote`, the next top-level session may be promoted on the next lifecycle event.

Claiming is cooperative: it does not interrupt another session that is already mid-write.

## Enforcement and limitations

- This is a cooperative guardrail inside OpenCode, **not an OS sandbox**. A read-only session can still read files and environment data, run allowed commands, and fetch URLs. Use OS permissions or containers if readers must be untrusted.
- The shell allowlist is deliberately conservative and checks every pipeline/list segment. It rejects backticks, process substitution, arithmetic expansion, background execution, file redirection (file-descriptor duplication such as `2>&1` is allowed), and dangerous flags (for example `find -delete`, `sed -i`, `git commit`). A `$(...)` substitution is accepted only when the inner command is a read-only value producer (`git merge-base`, restricted `git rev-parse`, hash-only `git rev-list`, exact `git branch --show-current`, or `pwd`), optionally piped through a line limiter (`head`/`tail`), so `git diff $(git merge-base HEAD MERGE_HEAD) HEAD -- path` and `git show $(git rev-list --merges A..B | head -2)` pass; arbitrary substitutions and literal `$(...)` inside single quotes are handled like the shell (the latter is data and never executed). Read-only Git global options (`-C <path>`, `--no-pager`) are normalized before matching, so `git -C /repo status` behaves like `git status`; mutating global options such as `-c` remain rejected. `git status` and `git diff` may refresh the index; that is accepted.
- Unknown custom or MCP tools are allowed by default. Add their names to `blockedTools` if they can modify state.
- The guard only governs the canonical checkout. Worktree sessions are isolated by the worktree, not by a per-worktree writer role.
- Worktree creation is fail-closed. If Git, the worktree directory, or `session.move` fails, the prompt is rejected instead of silently running in the shared checkout. The exception is `Worktree.SourceDirectoryNotFoundError` (a non-Git checkout): isolation is disabled and the session continues under the writer guard. Inspect the plugin log for the cause.
- Worktree removal does not merge or delete branches by default. Commits on a branch created by the plugin remain after the worktree is removed; detached worktrees can lose commits when removed. With `deleteBranches: true`, the plugin deletes the branch recorded at creation only after confirming it is merged into `baseBranch`; renamed branches are left in place.
- The writer record is per checkout directory: two locations in one project have separate writers, while a host project re-identification for the same directory keeps the existing writer through the checkout-scoped storage key and legacy-key fallback.
- If durable storage fails, the in-memory role is kept for the current process and the failure is logged. `claim` and `release` surface storage failures to the caller.
- If the writer disappears without a delete event, the next startup or `session.created` event replaces it. `writerSessionID` pins a live session but does not protect against that session being deleted.
- `mode: "warn"` is useful for a trial rollout; switch to `"enforce"` once the workflow is trusted.

## Local development

```sh
npm install
npm run check        # typecheck + unit tests
npm run typecheck
npm test
```

To verify a running instance, check the active plugin list:

```sh
opencode plugin list
opencode api get '/api/plugin?location%5Bdirectory%5D=%2Fpath%2Fto%2Fproject'
```

Look for the `auto-worktrees` entry with `state.status: "active"`. Then:

1. Open two sessions in the same checkout.
2. Call `writer` with `status` in both.
3. Try an `edit` or `write` from the reader; expect a read-only error mentioning the writer.
4. Call `writer` with `claim` in the reader, then retry the write; it should succeed.
5. In the original writer, verify its role changed to reader.
6. Create a new top-level session and confirm it runs in its own worktree: check the session location, or look for the `worktree created` line in the plugin log.
7. Quit the TUI, run `opencode -c` from the canonical checkout, and confirm it opens that worktree session instead of an empty session.
8. Delete the session and confirm the worktree is removed. With `forceRemove: false`, a dirty worktree remains with a retryable removal record instead.

### Plugin diagnostics

Set `logLevel: "debug"` with a `logFile` to collect decision traces for tuning:

- `resolved` — effective options and directories at setup, plus the package `version`.
- `project settings loaded` — the per-member settings file and its keys.
- `writer state` — `loaded` (a record was read, including a release tombstone), `hasWriter`, and the stored reason. `session inventory` — canonical session and eligible counts.
- `guard decision` — one line per tool call with the session, tool, role (`writer`, `reader`, `outside-checkout`, or `writer-tool`), and allow/deny reason.
- `writer session.*` and `worktree session.*` — how each lifecycle event was routed.
- `ensure ...`, `creating worktree`, `branch attached`, `worktree created`, and `worktree copy complete` - worktree steps. `worktree created` reports `createMs`; `session moved to worktree` reports `createMs`, `moveMs`, and `totalMs`. `ensure skipped` with reason `session-move-not-visible` means the host still reported the canonical directory right after a completed move; skipping the redundant move avoids a duplicate location switch in the session.
- `worktree adoption` - only when a worktree was adopted or a non-routine skip occurred. Routine `canonical`, `known`, `prefix-mismatch`, and session-state skips are aggregated by reason in the startup summary instead, so a `discovered` count larger than `records` no longer hides why the extra rows were skipped. `missing-directory` skips disappear after the first inventory refresh prunes them.
- `worktree inventory refreshed` - emitted when the one-time refresh on the first prompt changed the host inventory, with `before`, `after`, `pruned`, and `discovered` counts. A failure is logged as `failed to refresh worktree inventory` and does not block the prompt. A record dropped because a `worktree.updated` event found its directory missing uses the same `recorded worktree directory is missing; dropped record` warning as startup reconciliation.
- `worktree reconciliation complete` - the single startup summary: `records`, `active`, `pending`, `removing`, `moved`, `removed`, `dropped`, `discovered`, `adopted`, `skipped` (counts keyed by reason, such as `{ "canonical": 1, "known": 11 }`), and `durationMs`.
- `worktree removed` — `dirtyFiles`, `createdBranch`, and `deletedBranch` (`null` when cleanup was not attempted). `removing a dirty worktree; uncommitted changes will be discarded` or `worktree has uncommitted changes; removal may fail` warns before a dirty removal; `deleted worktree branch` / `worktree branch left in place` report cleanup.
- `writer tool failed` - `warn`-level line with `sessionID`, `action`, and `error` when a `writer` tool call throws (for example `release` after another session claimed the checkout).
- `stopped` — `uptimeMs`, the package `version`, whether worktrees were active, and guard totals (`checked`, `writer`, `writerTool`, `outsideCheckout`, `readerAllowed`, `blocked`, `warned`, `byTool`) since setup. The categories reconcile to `checked`. Cleanup drains the file sink before returning, so this line is not lost when the process exits right after.

Every line also carries `projectID`, `checkout`, `pid`, the loaded package `version`, and a per-setup `setupId`, so several checkouts, plugin processes, and overlapping reloads can share one `logFile` and still be attributed. `writer session.moved` and `worktree session.moved` handle each distinct move once even though the host emits the event more than once, and events carrying another `projectID` are ignored. `skipped: isolated checkout` and `no canonical session available to claim writer` are debug lines: both describe the normal steady state when every session is already isolated.

Debug adds one line per guarded tool call, so set `logMaxBytes` to cap the file or rotate/truncate `logFile`. The plugin log is separate from the host server log; for host-level diagnostics set `OPENCODE_LOG_LEVEL=DEBUG` and inspect `~/.local/share/opencode/log/opencode.log` (`role=server`).

## Read-only shell rules

In `shell: "read-only"`, commands are split on `;`, `&&`, `||`, `|`, and newlines outside quotes, with single/double quotes and backslash escapes respected. Quoted text is masked before operator and flag checks, so a pipe or `&` inside a quoted argument (`--format 'a|b'`, `'a&b'`, `grep -E 'x|y'`) is data, and `2>&1` is treated as file-descriptor duplication rather than background execution. `$(...)` allows a safe value-producing read-only command (`git merge-base`, restricted `git rev-parse`, hash-only `git rev-list`, exact `git branch --show-current`, or `pwd`), optionally piped through a `head`/`tail` line limiter; arbitrary shell code, non-pipe operators, backticks, process substitution, arithmetic expansion, and an unterminated quote fail closed.

Each segment must match a read-only command prefix. Built-ins include the usual inspection tools plus `git` read-only subcommands (`status`, `log`, `diff`, `show`, `blame`, `branch` listing, `remote -v`, `ls-remote`, `rev-list`, `merge-tree` trivial-merge inspection, `stash list/show`, `reflog show`), `xargs grep`, `ps`, `ss`, `docker ps`, `curl` GET/HEAD requests whose response goes to stdout/pipes (including header mode and `/dev/null` status-check mode), `php -v`, `composer --version`, `mysql --version`, and exact-only `node -v`/`--version`, `npm -v`/`--version`, and `npx -v`/`--version` checks. `npm test`-style project commands go in `shellAllow`.

Per-command safety checks still fail closed on mutating flags (`find -delete/-exec`, `sed -i`, `sort -o`, `git -c`, `git branch -D`, `git tag -f`, `git remote set-url`, `git config --unset`, `git stash push`, `git merge-tree --write-tree`/`--stdin`/`-X`, and so on). `sed` is accepted except in-place forms (`-i`, `-i.bak`, `-ni`, `-Ei`, `--in-place`), so read-only transforms such as `sed -E 's/secret=.*/secret=REDACTED/'` work. `curl` is allowed for GET/HEAD requests to stdout/pipes (including `-i`, `-H`, `-I`/`--head`, and `-o /dev/null`/`--output=/dev/null` status probes), and still rejects request-body, upload, method-override, config, trace, cookie-jar, dump-header, FTP-quote, and any other output-file flags; `-o`/`--output` to a real file is rejected. `env` is only accepted with no command argument.

## Architecture

- `src/index.ts` — `Plugin.define` entrypoint, canonical writer/worktree wiring, and registration cleanup.
- `src/adapter.ts` — thin adapter from the OpenCode context to the `Host` port, plus the structural host types.
- `src/manager.ts` — writer state machine (restore, claim, release, promote, detach, guard).
- `src/worktrees.ts` — per-session worktree lifecycle (create, branch, move, reconcile, remove).
- `src/continue.ts` — host-free selection of the session `opencode -c` should resume.
- `src/tui.ts` — TUI companion entrypoint (`./tui`) that finishes a worktree-aware `-c` lookup.
- `src/guard.ts` — tool and shell classification policy.
- `src/options.ts`, `src/store.ts`, `src/logger.ts` — validation, durable-record helpers, console/file logging.
- `test/` — `node:test` unit tests; no running OpenCode server needed.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [MIT](LICENSE).
