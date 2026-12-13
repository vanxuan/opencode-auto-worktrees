# Changelog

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
  writer and lifecycle log noise. Every line now carries `pid`, `workspace`,
  `projectID`, and `setupId`.

## 0.1.0 - 2026-12-01

- First release: per-session worktrees, the shared-checkout writer guard, the
  `writer` tool, and the guard hook for mutating tools.
