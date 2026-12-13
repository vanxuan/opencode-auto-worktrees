import { appendFile } from "node:fs/promises"
import type { Logger, LogLevel } from "./types.js"

const RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  info: 2,
  debug: 3,
}

type Level = "debug" | "info" | "warn" | "error"

/** Minimal console logger. Quiet by default: only errors are emitted. */
export function consoleLogger(level: LogLevel): Logger {
  const threshold = RANK[level]

  const emit = (minimum: LogLevel, method: Level, message: string, details?: Record<string, unknown>): void => {
    if (threshold < RANK[minimum]) return
    const label = `[auto-worktrees] ${message}`
    if (details && Object.keys(details).length > 0) console[method](label, details)
    else console[method](label)
  }

  return {
    debug: (message, details) => emit("debug", "debug", message, details),
    info: (message, details) => emit("info", "info", message, details),
    // Warnings surface at every level except `silent`: they flag degraded
    // behavior that an error-only log should still show.
    warn: (message, details) => emit("error", "warn", message, details),
    error: (message, details) => emit("error", "error", message, details),
  }
}

/**
 * JSON-lines logger. OpenCode does not surface plugin `console.*` output in its
 * server log, so an opt-in file is the only reliable way to inspect lifecycle
 * events in production.
 */
export function fileLogger(level: LogLevel, path: string): Logger {
  const threshold = RANK[level]
  // Appends are queued in call order and never awaited by the caller, so a
  // slow disk cannot stall a hook. `flush` drains the queue for cleanup.
  let pending: Promise<void> = Promise.resolve()
  const emit = (minimum: LogLevel, method: Level, message: string, details?: Record<string, unknown>): void => {
    if (threshold < RANK[minimum]) return
    const line = `${JSON.stringify({ ts: new Date().toISOString(), level: method, message, ...details })}\n`
    pending = pending.then(() =>
      appendFile(path, line, "utf8").catch(() => {
        // Logging must never break the plugin lifecycle.
      }),
    )
  }

  return {
    debug: (message, details) => emit("debug", "debug", message, details),
    info: (message, details) => emit("info", "info", message, details),
    // Warnings surface at every level except `silent`: they flag degraded
    // behavior that an error-only log should still show.
    warn: (message, details) => emit("error", "warn", message, details),
    error: (message, details) => emit("error", "error", message, details),
    flush: () => pending,
  }
}

/** Fan a log line out to multiple sinks. */
export function compositeLogger(...loggers: readonly Logger[]): Logger {
  const call = (method: Level) => (message: string, details?: Record<string, unknown>) => {
    for (const logger of loggers) logger[method](message, details)
  }
  return {
    debug: call("debug"),
    info: call("info"),
    warn: call("warn"),
    error: call("error"),
    flush: async () => {
      await Promise.all(loggers.map((logger) => logger.flush?.() ?? Promise.resolve()))
    },
  }
}

/**
 * Attach stable instance context to every line. A shared `logFile` is
 * otherwise impossible to attribute when several checkouts and plugin
 * processes append to it. Per-line details win on key collisions.
 */
export function withContext(logger: Logger, context: Record<string, unknown>): Logger {
  const call = (method: Level) => (message: string, details?: Record<string, unknown>) =>
    logger[method](message, { ...context, ...details })
  return {
    debug: call("debug"),
    info: call("info"),
    warn: call("warn"),
    error: call("error"),
    ...(logger.flush ? { flush: () => logger.flush!() } : {}),
  }
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
