import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Plugin } from "@opencode/plugin"
import {
  createHost,
  isCanonicalLocation,
  type ExecuteBeforeInput,
  type PluginContext,
  type ToolInfo,
  type ToolRegistration,
} from "./adapter.js"
import {
  compositeLogger,
  consoleLogger,
  createBufferedLogger,
  fileLogger,
  withContext,
} from "./logger.js"
import { createManager, WRITER_TOOL, type Manager } from "./manager.js"
import { parseOptions } from "./options.js"
import { resolveProjectOptions } from "./settings.js"
import type { Logger, Options, WriterStatus } from "./types.js"
import { createWorktreeManager } from "./worktrees.js"

export {
  classifyTool,
  DEFAULT_READ_ONLY_COMMANDS,
  isMutatingTool,
  isReadOnlyShellCommand,
  splitShellSegments,
} from "./guard.js"
export { compositeLogger, consoleLogger, fileLogger, silentLogger, withContext } from "./logger.js"
export { createManager, WRITER_TOOL, type Manager } from "./manager.js"
export { DEFAULT_OPTIONS, parseOptions } from "./options.js"
export {
  isWorktreeState,
  isWriterRecord,
  recordKey,
  STORAGE_PREFIX,
  WORKTREE_STORAGE_PREFIX,
  worktreeStateKey,
} from "./store.js"
export type {
  Host,
  Logger,
  Options,
  RelevantEvent,
  SessionSummary,
  WorktreeOptions,
  WorktreePhase,
  WorktreeRecord,
  WorktreeState,
  WorktreeSummary,
  WriterRecord,
  WriterStatus,
} from "./types.js"
export {
  branchName,
  createWorktreeManager,
  worktreeName,
  type WorktreeManager,
  type WorktreeManagerHooks,
} from "./worktrees.js"

function formatStatus(status: WriterStatus): string {
  return [
    `directory: ${status.directory}`,
    `writer: ${status.writerSessionID ?? "(none)"}`,
    `this session: ${status.sessionID}`,
    `role: ${status.isWriter ? "writer" : "reader"}`,
    ...(status.reason ? [`reason: ${status.reason}`] : []),
  ].join("\n")
}

function writerTool(manager: Manager, logger: Logger): ToolInfo {
  return {
    name: WRITER_TOOL,
    description:
      "Inspect or change which session may modify this checkout. Only the writer may write files, " +
      "run mutating shell commands, generate images, use Code Mode, or spawn subagents; other sessions can " +
      "still read, search, and fetch. Use action \"status\" to see the current writer, \"claim\" to make this " +
      "session the writer, or \"release\" to stop being the writer.",
    input: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "claim", "release"],
          description: "status: inspect; claim: take over; release: stop being the writer.",
        },
        reason: {
          type: "string",
          description: "Optional note recorded with a claim.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    // Direct tool, not Code Mode: read-only sessions must be able to claim even
    // though the `execute` tool is blocked for them.
    options: { codemode: false },
    async execute(rawInput, context) {
      const input =
        rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)
          ? (rawInput as { action?: unknown; reason?: unknown })
          : {}

      const action = typeof input.action === "string" ? input.action : null
      logger.debug("writer tool", {
        sessionID: context.sessionID,
        action,
      })

      try {
        if (input.action === "status") {
          return { content: formatStatus(await manager.status(context.sessionID)) }
        }
        if (input.action === "claim") {
          const status = await manager.claim(
            context.sessionID,
            typeof input.reason === "string" ? input.reason : undefined,
          )
          return { content: `You are now the writer.\n${formatStatus(status)}` }
        }
        if (input.action === "release") {
          const status = await manager.release(context.sessionID)
          return { content: `Writer released.\n${formatStatus(status)}` }
        }

        throw new Error(`${WRITER_TOOL}: action must be "status", "claim", or "release".`)
      } catch (error) {
        logger.warn("writer tool failed", {
          sessionID: context.sessionID,
          action,
          error: String(error),
        })
        throw error
      }
    },
  }
}

/** Best-effort package version, so a log line identifies the loaded build. */
async function pluginVersion(): Promise<string | undefined> {
  try {
    const raw = await readFile(new URL("../package.json", import.meta.url), "utf8")
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : undefined
  } catch {
    return undefined
  }
}

export default Plugin.define({
  id: "auto-worktrees",

  async setup(rawCtx) {
    const ctx = rawCtx as unknown as PluginContext
    const startedAt = Date.now()
    const version = await pluginVersion()
    const setupId = randomUUID().slice(0, 8)
    // Several checkouts, plugin processes, and overlapping reloads can append
    // to one logFile. Stamp every line with the instance identity and loaded
    // build so the file is attributable.
    const context = {
      projectID: ctx.location.project.id,
      checkout: ctx.location.directory,
      pid: process.pid,
      ...(version ? { version } : {}),
      setupId,
    }
    const buffered = createBufferedLogger()
    let options: Options
    try {
      options = await resolveProjectOptions(
        ctx.options,
        ctx.location.project.canonical,
        buffered.logger,
      )
    } catch (error) {
      const bootstrapOptions = parseOptions(ctx.options)
      const bootstrapSink = bootstrapOptions.logFile
        ? compositeLogger(
            consoleLogger(bootstrapOptions.logLevel),
            fileLogger(bootstrapOptions.logLevel, bootstrapOptions.logFile, bootstrapOptions.logMaxBytes),
          )
        : consoleLogger(bootstrapOptions.logLevel)
      const bootstrapLogger = withContext(bootstrapSink, context)
      buffered.replay(bootstrapLogger)
      bootstrapLogger.error("failed to resolve project settings", { error: String(error) })
      throw error
    }
    const logger = withContext(
      options.logFile
        ? compositeLogger(consoleLogger(options.logLevel), fileLogger(options.logLevel, options.logFile, options.logMaxBytes))
        : consoleLogger(options.logLevel),
      context,
    )
    buffered.replay(logger)

    logger.debug("resolved", {
      directory: ctx.location.directory,
      canonical: ctx.location.project.canonical,
      projectID: ctx.location.project.id,
      enabled: options.enabled,
      mode: options.mode,
      shell: options.shell,
      autoClaim: options.autoClaim,
      autoPromote: options.autoPromote,
      blockSubagents: options.blockSubagents,
      shellAllow: options.shellAllow.length,
      blockedTools: options.blockedTools.length,
      allowedTools: options.allowedTools.length,
      logLevel: options.logLevel,
      logFile: options.logFile ?? null,
      logMaxBytes: options.logMaxBytes,
      worktrees: {
        enabled: options.worktrees.enabled,
        namePrefix: options.worktrees.namePrefix,
        createBranch: options.worktrees.createBranch,
        branchPrefix: options.worktrees.branchPrefix,
        baseBranch: options.worktrees.baseBranch ?? null,
        copyFiles: options.worktrees.copyFiles,
        forceRemove: options.worktrees.forceRemove,
        deleteBranches: options.worktrees.deleteBranches,
        seedOnStart: options.worktrees.seedOnStart,
        continueLastSession: options.worktrees.continueLastSession,
      },
    })

    if (!options.enabled) {
      logger.info("disabled by options")
      return
    }

    // Writer coordination and worktree creation only make sense in the
    // canonical checkout. A worktree is already isolated; loading a second
    // writer role or creating nested worktrees there would be wrong.
    if (!isCanonicalLocation(ctx)) {
      logger.debug("skipped: isolated checkout", {
        directory: ctx.location.directory,
        canonical: ctx.location.project.canonical,
      })
      return
    }

    let manager: Manager | undefined
    let worktrees: ReturnType<typeof createWorktreeManager> | undefined
    const registrations: ToolRegistration[] = []
    const disposeAll = async (): Promise<void> => {
      for (const registration of registrations.reverse()) {
        try {
          await registration.dispose()
        } catch (error) {
          logger.error("failed to dispose registration", { error: String(error) })
        }
      }
    }

    try {
      const host = createHost(ctx, options)

      // Detect worktree support before the writer manager starts. When
      // worktrees are active a new canonical session is moved out almost
      // immediately, so claiming the writer role first only produces a
      // transient claim and a promotion scan with no candidate.
      let worktreesSupported = false
      if (options.worktrees.enabled) {
        worktreesSupported = await host.supportsWorktrees()
        if (!worktreesSupported) {
          logger.warn(
            "worktrees disabled: canonical checkout is not a Git work tree; using shared-checkout writer coordination",
            { directory: ctx.location.directory },
          )
        }
      }

      let isolationActive = worktreesSupported
      manager = createManager(host, logger, { claimOnCreate: () => !isolationActive })
      await manager.start()

      worktrees = worktreesSupported
        ? createWorktreeManager(host, logger, {
            onActivated: (sessionID) => manager?.detach(sessionID),
            // Isolation failed at runtime: let new canonical sessions claim
            // the writer role again instead of leaving them as readers.
            onUnavailable: () => {
              isolationActive = false
            },
          })
        : undefined

      const writerManager = manager
      registrations.push(
        await ctx.tool.hook("execute.before", async (input: ExecuteBeforeInput) => {
          await writerManager.guard({
            sessionID: input.sessionID,
            tool: input.tool,
            input: input.input,
          })
        }),
      )

      if (worktrees) {
        const worktreeManager = worktrees
        registrations.push(
          await ctx.session.hook("prompt", async (event) => {
            // Fail closed for real creation errors: a canonical top-level
            // session must not start a turn there while isolation is
            // available. A missing worktree source degrades to shared mode
            // inside ensure().
            await worktreeManager.ensure(event.sessionID)
          }),
        )
      }

      registrations.push(
        await ctx.tool.transform((editor) => {
          editor.add(writerTool(writerManager, logger))
        }),
      )

      // Start after the prompt hook is registered so a turn cannot slip
      // through while startup reconciliation is running.
      if (worktrees) await worktrees.start()
    } catch (error) {
      worktrees?.stop()
      manager?.stop()
      await disposeAll()
      throw error
    }

    logger.info("enabled", {
      projectID: ctx.location.project.id,
      directory: ctx.location.directory,
      mode: options.mode,
      shell: options.shell,
      autoClaim: options.autoClaim,
      autoPromote: options.autoPromote,
      blockSubagents: options.blockSubagents,
      logMaxBytes: options.logMaxBytes,
      worktrees: worktrees !== undefined,
    })

    return async () => {
      worktrees?.stop()
      manager?.stop()
      await disposeAll()
      const guardStats = manager?.stats()
      logger.info("stopped", {
        uptimeMs: Date.now() - startedAt,
        worktrees: worktrees !== undefined,
        ...(guardStats ? guardStats : {}),
      })
      // Drain the file sink so `stopped` is not lost when the process exits
      // right after cleanup.
      await logger.flush?.()
    }
  },
})
