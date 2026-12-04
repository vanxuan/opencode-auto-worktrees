import assert from "node:assert/strict"
import { mock, test } from "node:test"
import type { Context } from "@opencode/plugin/tui/context"
import plugin from "../src/tui.js"

interface Route {
  type: string
  sessionID?: string
}

interface Harness {
  navigated: string[]
  synced: string[]
  route: Route
  setup: () => void
  dispose: () => void
}

function harness(route: Route, sessions: ReturnType<typeof session>[]): Harness {
  const navigated: string[] = []
  const synced: string[] = []
  const current = { ...route }

  const context = {
    location: { directory: "C:/repo" },
    options: {},
    data: {
      location: { default: () => ({ directory: "C:/repo" }) },
      session: {
        sync: async (id: string) => {
          synced.push(id)
        },
      },
      on: () => () => undefined,
    },
    client: {
      location: {
        get: async () => ({
          project: { id: "p1", directory: "C:/repo", canonical: "C:/repo" },
        }),
      },
      project: {
        list: async () => [{ id: "p1", canonical: "C:/repo", sandboxes: ["C:/worktrees/session-ses_2"] }],
      },
      session: {
        list: async () => ({ data: sessions }),
      },
    },
    ui: {
      router: {
        current: () => current,
        navigate: (destination: { type: string; sessionID?: string }) => {
          navigated.push(destination.sessionID ?? "")
          current.type = destination.type
          current.sessionID = destination.sessionID
        },
      },
    },
  } as unknown as Context

  const dispose = plugin.setup(context)
  return {
    navigated,
    synced,
    route: current,
    setup: () => undefined,
    dispose: () => {
      if (typeof dispose === "function") dispose()
    },
  }
}

const session = (id: string, projectID: string, directory: string, updated: number) => ({
  id,
  projectID,
  location: { directory },
  time: { updated },
})

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test("TUI companion recovers a worktree session from the dummy continue route", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const h = harness(
      { type: "session", sessionID: "dummy" },
      [
        session("ses_old", "p1", "C:/repo", 10),
        session("ses_2", "p1", "C:/worktrees/session-ses_2", 20),
      ],
    )

    mock.timers.tick(200)
    await flush()

    assert.deepEqual(h.synced, ["ses_2"])
    assert.deepEqual(h.navigated, ["ses_2"])
    h.dispose()
  } finally {
    mock.timers.reset()
  }
})

test("TUI companion never overrides a session the host already opened", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const h = harness(
      { type: "session", sessionID: "ses_old" },
      [
        session("ses_old", "p1", "C:/repo", 10),
        session("ses_2", "p1", "C:/worktrees/session-ses_2", 20),
      ],
    )

    mock.timers.tick(200)
    await flush()

    assert.deepEqual(h.navigated, [])
    h.dispose()
  } finally {
    mock.timers.reset()
  }
})

test("TUI companion leaves a normal home startup alone", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const h = harness({ type: "home" }, [session("ses_2", "p1", "C:/worktrees/session-ses_2", 20)])

    mock.timers.tick(3_000)
    await flush()

    assert.deepEqual(h.navigated, [])
    h.dispose()
  } finally {
    mock.timers.reset()
  }
})
