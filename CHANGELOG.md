# Changelog

## 0.2.13 - 2026-12-29

- **Read-only curl GET/HEAD requests.** The 2026-12-29 Magento window (0.4.3
  context-clues, 729 requests, zero errors) showed one remaining read-only shell
  denial in the current auto-worktrees version: a reader session ran
  `curl -sS -i -H 'Accept: application/json' .../api/magento/auth/csrf` and was
  blocked because curl previously required header mode or a body discarded to
  `/dev/null`. Plain GET/HEAD curl with output to stdout or a pipe, including
  `-i` and custom `-H` headers, is now allowed; output files other than
  `/dev/null`, request bodies/uploads, method overrides, config/trace flags,
  cookie jars, dump headers, and FTP quote commands stay rejected. The other
  current-version blocked calls stay blocked by policy: `mysql` queries, curl
  `-D/-c` file writes, `git fetch`, and Code Mode `execute`.
- Validation: tests below cover the observed Magento command plus GET/HEAD
  stdout variants and reject upload/body/method/output/cookie/header/quote
  bypasses; typecheck clean.

## 0.2.12 - 2026-12-28

- **Read-only allowlist coverage from the 2026-12-28 Magento window.** Of nine
  blocked mutations, six were Code Mode `execute` calls and three were shell
  commands; two shell commands were read-only inspection denied only by the
  allowlist: `ps -ef | grep ...` for process checks and `npx --version` next to
  `node -v`/`npm --version`. `ps` is now a read-only base command and
  `npx -v`/`npx --version` are exact-only version checks (extra arguments stay
  blocked). The remaining shell denial was `git fetch origin production`, which
  stays rejected because it mutates local refs; Code Mode `execute` stays
  blocked because it can reach writer tools or fetch.
- Validation: 163 tests passing, typecheck clean.

## 0.2.11 - 2026-12-26

- **Startup adoption uses platform path matching.** The 0.2.10 host window
  logged `worktree reconciliation complete` with `discovered: 12` and
  `records: 11`: the host inventory returned forward-slash `C:/...` rows while
  stored record/session directories used native `C:\...`, so strict `===` and
  `Set.has` checks misclassified the canonical checkout and already-known
  worktrees. `adopt()` now compares canonical, recorded, and session
  directories with `samePath` (trailing separators, backslashes on Windows,
  and Windows case), so routine skips stay routine and adoption records the
  right `active` vs `pending-move` state.
- **Reconciliation says what it skipped.** The startup `worktree reconciliation
  complete` line now includes `skipped` counts by reason (for example
  `{ "canonical": 1, "known": 11 }`), so `discovered` exceeding `records` is
  explainable from the summary without per-entry debug noise.
- Validation: 163 tests passing on Windows (162 + one Windows-only path test;
  that test skips on POSIX), typecheck clean.

## 0.2.10 - 2026-12-26

- **Read-only allowlist coverage from the 2026-12-25 Magento window.** The
  0.2.9 window (2,662 records, zero warnings/errors; 2,467 guard decisions and
  24 blocked calls: 16 shell, 5 write, 3 execute) had two read-only inspection
  patterns denied:
  - `sed -E` (and other non-in-place `sed` forms) for env/redaction pipelines.
    Plain `sed` is now allowlisted while the in-place guard covers combined
    and suffixed flags (`-i`, `-i.bak`, `-ni`, `-Ei`, `--in-place=.bak`).
  - `curl -s -o /dev/null -w ...` HTTP status probes (one denied command had
    three URL checks). `curl` now accepts header mode (`-I`/`--head`) or a
    body discarded to `/dev/null` via `-o /dev/null` / `--output=/dev/null`
    (including `--output=/dev/null`), while still rejecting any other output
    file, `-O`/`--remote-name`, request bodies, method overrides, config, and
    trace flags.
- The remaining 22 blocked calls stay blocked by policy: shell `for` loops,
  `mysql -e` reads and updates, `curl -o /tmp/...` payment callback probes,
  `node script > file`, heredoc `cat >`, the `write` tool before a writer
  claim, and Code Mode `execute` (including read-only tool calls). All 24
  blocked 0.2.9 commands were replayed against the updated guard: the two
  read-only inspection commands pass and the other 22 remain rejected.
- Validation: 161 tests pass on Node 24.23.0, typecheck clean; new guard tests
  cover the observed `sed -E` redaction and `/dev/null` status probes plus
  rejection of in-place variants and output/body/method bypasses.

## 0.2.9 - 2026-12-25

- **Read-only allowlist coverage from the 2026-12-23..25 Magento window.**
  The 0.2.8 window (5,376 records through 2026-12-25T03:43Z: 5,241 debug,
  135 info, 49 blocked mutations, zero warnings/errors) left three read-only
  inspection patterns denied: `git merge-tree` (trivial-merge conflict probing;
  `--write-tree`, `--stdin`, `-X`/`--strategy-option`, and unknown/abbreviated
  flags stay rejected), `xargs grep` over `find` output, and a
  `$(git rev-list ... | head -2)` substitution inside `git show`. `git rev-list`
  is now accepted in `$(...)` only with hash-only filter flags and an optional
  `head`/`tail` line limiter; list/and/or operators, output-formatting or
  object flags, and arbitrary pipeline stages stay rejected. The other 23 shell
  denials in the window were literal `...` commands copied from the
  context-clues `stubOldToolInputs` marker (fixed in context-clues 0.2.20);
  auto-worktrees correctly failed closed.
- **`stopped` guard totals reconcile.** `checked` counts writer-tool and
  outside-checkout calls, but `writer`, `readerAllowed`, `blocked`, and `warned`
  did not, so the 04:46Z Magento `stopped` line reported `checked: 13` against
  category subtotals of 11 (two writer-tool calls). Added `writerTool` and
  `outsideCheckout` counters so
  `checked = writer + writerTool + outsideCheckout + readerAllowed + blocked + warned`.
- **Every log line carries `version` and `setupId`.** Only setup lines had
  `version`, so window filtering needed timestamps, and overlapping reloads on
  one pid/checkout (PID 586 enabled twice before its first `stopped` line) were
  ambiguous. Buffered settings lines and every guard/tool line now inherit both
  fields from the instance context.
- **Failed `writer` tool calls are logged.** A `release` rejected after another
  session claimed the checkout at 2026-12-25T03:32:17Z left only the entry
  `writer tool action=release` in the log. Failures now emit a `warn` line
  `writer tool failed` with `sessionID`, `action`, and `error`.
- **Path comparison follows the platform.** `isCanonicalLocation` folded
  backslashes to slashes unconditionally, although a backslash is an ordinary
  filename character on POSIX. Only Windows paths are folded now.
- Validation: 161 tests on Node 24.23.0, typecheck clean; new guard tests cover
  the observed merge-tree/rev-list/xargs commands and bypass rejections, manager
  tests cover guard-total reconciliation, index tests cover version/setupId
  stamping and writer-tool failure logging, and the adapter test covers
  platform separator handling.

## 0.2.8 - 2026-12-23

- **Safe `$(...)` command substitution inside read-only shell calls.** The
  2026-12-23 Magento reader session resolving a merge conflict lost two
  `git diff $(git merge-base HEAD MERGE_HEAD) ...` calls to the blanket command
  substitution rejection. `$(...)` is now validated instead of rejected: only a
  single read-only value-producing inner command (`git merge-base`, restricted
  `git rev-parse`, exact `git branch --show-current`, or `pwd`) is accepted and
  replaced with a placeholder before the outer command is checked. Arbitrary
  inner commands, output-formatting or fallback flags (`--default`, `--parseopt`,
  `--pretty`), `echo`/flag-generating substitutions, nested substitutions,
  arithmetic expansion, backticks, and process substitution still fail closed.
  Single-quoted literal `$(...)` is data, as in the shell.
- **Exact runtime version checks for read-only sessions.** The 2026-12-22
  Magento reader command `which npx node npm playwright ...; node -v; npm -v`
  was denied because `node -v` and `npm -v` were not allowlisted. Added
  exact-only `node -v`/`--version` and `npm -v`/`--version`; extra arguments
  (`node -v script.js`, `npm --version install`) remain rejected. `npx --help`,
  curl body/output, and Code Mode stay blocked by policy.
- **Writer record survives project re-identification.** On 2026-12-21 the host
  created a new project ID for the same `/var/www/html/ecom-headless` directory
  (40 sessions stayed under the old ID, 11 under the new one), so the
  project-ID-scoped `writer:<projectID>:<hash>` key looked empty (`writer state`
  `found:false`, then `writer auto-claimed`) and left the old key orphaned. Writer
  records now live under a checkout-scoped `writer:checkout:<hash>` key with
  fallback migration from the legacy key, are mirrored to the legacy key for
  compatibility, and are adopted across project IDs for the same directory.
  Worktree state stays project-scoped because host worktree inventory is
  project-scoped; orphaned worktree directories from the old project ID remain
  an operational cleanup item.
- Validation: 158 tests on Node 24.23.0, typecheck clean; new guard tests cover
  the observed rejection commands and substitution bypass attempts, adapter
  tests cover checkout-key migration and legacy fallback, and manager tests
  cover adopting a writer record after project re-identification.

## 0.2.7 - 2026-12-21

- **Clearer reader denial for Code Mode.** In the 2026-12-21 Magento window
  after 0.2.6 (792 records, 772 guard decisions, 3 blocked mutations, zero
  shell denials, zero warnings), all three blocks were readers calling
  `execute` immediately before claiming the writer; the generic reason `tool
  mutates the workspace` does not describe Code Mode. `classifyTool("execute")`
  now returns `Code Mode can run writer tools or fetch`, which flows into both
  the guard log and the error message the agent sees. Denial behavior is
  unchanged and still tells the session to claim the writer.
- **`enabled` log line parity.** The info-level `enabled` line now includes
  `logMaxBytes`, matching `resolved`, so a reload line shows the rotation limit
  without needing the preceding debug entry.
- Validation: 155 tests on Node 24.23.0, typecheck clean; guard test covers the
  execute reason and the debug-log test asserts `enabled.logMaxBytes`.

## 0.2.6 - 2026-12-21

- **Read-only shell splitting ignored quotes.** The allowlist splitter used raw
  `||`/`&&`/`|`/`;`/newline splitting, so a pipe or `&` inside a quoted
  argument became a fake segment and a quoted `;`/`|` header or compact format
  string made an otherwise read-only command fail. In the 2026-12-21 Magento
  window (4,732 records, 4,589 debug / 139 info / 4 warn, 1.33 MB) the session
  `ses_d68bb90ddffec3Vugxr4va70BG` lost inspection calls on
  `docker ps -a --format 'table {{.Names}}\t...' 2>&1 | head` and
  `ss -ltnp | grep -E ':(3000|4000)\s' || echo ...`; across the DB snapshot 51
  read-only denials occurred (44 shell, 7 non-shell) and both calls now pass.
  Splitting now respects single/double quotes and backslash escapes, masks
  quoted text before operator/flag checks, treats `&` outside quotes as unsafe,
  and fails closed on an unterminated quote or command substitution.
- **Expanded read-only command coverage with per-command guards.** Added
  `git ls-remote` (without `--upload-pack`), `git rev-list`, `ss`, `docker ps`,
  `php -v`/`--version`, `composer --version`, `mysql --version`, and
  header-only `curl` (`-I`/`--head` only; output/body/method/config/trace flags
  reject, bare `curl` rejects). Also allowed `git branch --merged`,
  `--no-merged`, and `--contains` listing and rejected `env` with a command.
- **`logFile` rotation.** Added `logMaxBytes` (default 10,000,000; `0`
  disables), rotating to `<path>.1` at startup and every 500 appended lines.
  Debug guard lines were 92% of the Magento log; at 1.33 MB over six days it
  would otherwise grow without bound.
- **`stopped` summary is info-level and carries guard totals** (`checked`,
  `writer`, `readerAllowed`, `blocked`, `warned`, `byTool`), so a window's
  allow/deny counts are available without scanning every debug line.
- **Validation.** 155 tests on Node 24.23.0, typecheck clean; new guard cases
  cover quoted separators, curl/data/upload-pack/stdin-mutation rejections, and
  logger tests cover rotation and startup rotation.

## 0.2.5 - 2026-12-16

- Read-only shell checks no longer reject common inspection commands because of
  leading Git global options or descriptor duplication. `git -C <path>` and
  `git --no-pager` are normalized before allowlist matching, `git cherry` and
  the `true` no-op are allowed, and `2>&1`-style descriptor duplication is
  accepted while file redirection (`>`, `>>`, `> file`, `&>`) still is not.
  In the Magento log window, 7 of 8 blocked shell calls were read-only git,
  ls, and diff inspections rejected only for `git -C`, `2>&1`, `git cherry`,
  or `|| true`; mutating global options such as `git -c` and real redirections
  remain blocked.
- Refresh the host's saved worktree inventory once after setup, on the first
  prompt-triggered `ensure`. Stale inventory rows for directories that no
  longer exist are pruned (old `/var/www/html/.worktrees/swa-*` rows were
  reported on every startup and by host worktree tools during cleanup), and
  existing worktrees are rediscovered. Subscribe to `worktree.updated` so a
  worktree removed outside the plugin (such as a native `worktree_remove`) has
  its record dropped immediately instead of waiting for the next reload.
- Buffer project settings diagnostics until the effective logger exists, so
  `project settings loaded` and settings-read errors reach the `logFile` that
  `.opencode/auto-worktrees.json` itself configures. Previously the bootstrap
  logger used inline options only and dropped those debug lines, so they were
  missing from the debug log.

## 0.2.4 - 2026-12-13

- Compare session and worktree paths according to the host platform. Path keys
  normalized `\` to `/` everywhere and folded case on Windows only, so on Linux
  and macOS a Windows-looking path could compare equal to a POSIX path that only
  shared its tail. POSIX hosts now treat `\` as the ordinary filename character
  it is. CI has been red since the test for this landed; the suite now matches
  the documented Windows-only behavior.

## 0.2.3 - 2026-12-13

- Drain the log file before cleanup finishes. Appends are queued and never
  awaited, so cleanup could return while a write was still in flight: the final
  `stopped` line could be lost on immediate exit, and removing the log
  directory raced the pending append (`ENOTEMPTY`, failing the debug-logging
  test 5/5 on Node 20). `Logger` gains an optional `flush()`, `fileLogger`
  serializes appends in call order, and cleanup awaits the drain.
- `npm test` works on Node 20 and on Windows shells. The previous
  `node --test test/*.test.ts` relied on the caller expanding the glob, which
  only happens in POSIX shells or on Node 22+; under cmd.exe/PowerShell on Node
  20 the run failed outright. A small runner enumerates `test/*.test.ts`
  instead.
- CI now runs on Node 20 and 22 to match the `engines` field.

## 0.2.2 - 2026-12-12

- Clarify recovery for a missing worktree record: a resumed session whose
  directory disappeared is moved back into its recorded worktree, or given a
  new one when no record survives. A session already in another existing
  worktree is left there, and the stale record is dropped without deleting that
  worktree or its uncommitted files.

## 0.2.1 - 2026-12-12

- Log the loaded package version in startup and shutdown diagnostics, so a
  stale install is visible in the log instead of being inferred from behavior.

## 0.2.0 - 2026-12-04

- Add a TUI companion so `opencode -c` finishes when the launch checkout has no
  session: it opens the newest top-level project session, including sessions
  isolated in worktrees. A real session route always wins and normal startup is
  untouched; `worktrees.continueLastSession` gates the fallback.
- Repair a resumed session whose worktree directory disappeared, and adopt a
  correctly named worktree whose record was lost.
- Stop deleting an abandoned worktree when the user moved the session into
  another existing worktree.

## 0.1.3 - 2026-12-02

- Quieter startup diagnostics and safer worktree cleanup.
- Document the log level required to see dirty-removal warnings.

## 0.1.2 - 2026-12-02

- Avoid a duplicate session move when the host session lookup lags behind the
  create event.

## 0.1.1 - 2026-12-01

- Attribute lines in a shared `logFile` to the writing instance and reduce
  writer and lifecycle log noise. Every line now carries `pid`, `checkout`,
  and `projectID`.

## 0.1.0 - 2026-12-01

- First release: per-session worktrees, the shared-checkout writer guard, the
  `writer` tool, and the guard hook for mutating tools.
