import type { AcpBackend } from "../src/acp/backend.ts"
import type { AcpAvailableCommand } from "../src/acp/types.ts"
import type { App } from "../src/app/app.ts"

import { Emitter } from "@zaly/shared"
import { actionsSource } from "@zaly/tui/widgets/completions/actions"
import { describe, expect, test, vi } from "bun:test"
import { Actions } from "../../tui/src/input/actions.ts"
import { attachAcpCommands } from "../src/app/acp-commands.ts"
import { appActions } from "../src/app/actions.ts"
import { ActionsComposer } from "../src/app/composer/actions.ts"

class FakeAcpBackend extends Emitter<{ commands: { commands: readonly AcpAvailableCommand[] } }> {
  agent = { command: ["agy", "acp", "--stdio"], id: "agy", label: "agy" }
  #commands: AcpAvailableCommand[] = []
  sent: { content: string; role: string }[] = []
  waitIdle = vi.fn(async () => {})

  get availableCommands(): readonly AcpAvailableCommand[] {
    return this.#commands
  }

  hasCommand(name: string): boolean {
    return this.#commands.some((c) => c.name === name)
  }

  send(msg: { content: string; role: string }): void {
    this.sent.push(msg)
  }

  pushCommands(commands: AcpAvailableCommand[]): void {
    this.#commands = commands
    void this.emit("commands", { commands })
  }
}

function makeHarness() {
  const actions = new Actions()
  const acp = new FakeAcpBackend()
  const notify = vi.fn()
  const app = {
    acp: acp as unknown as AcpBackend,
    actions,
    composer: { value: "" },
    ctx: { config: { refresh: vi.fn() }, error: vi.fn(), info: vi.fn(), success: vi.fn() },
    notify,
    renderer: {
      actions,
      terminal: { mouse: false },
    },
  } as unknown as App

  actions.register(appActions({ app }), { default: false })
  const detach = attachAcpCommands(app, acp as unknown as AcpBackend)
  return { acp, actions, app, detach, notify }
}

describe("ACP slash commands integration", () => {
  test("registers available_commands_update entries into actions & slash autocomplete and forwards raw args", async () => {
    const { acp, actions, app, detach } = makeHarness()
    const composer = new ActionsComposer()
    const ctx = { app, stop: vi.fn() } as never

    acp.pushCommands([
      {
        description: "Reflect on recent successes or corrections to capture reusable skills.",
        name: "learn",
      },
      { description: "Plan carefully before executing a task.", name: "plan" },
      { description: "Compact the conversation now.", name: "compact" },
      { description: "Agent-side help command.", name: "help" },
    ])

    // 1) Autocomplete source lists /learn and /plan
    const source = actionsSource({ actions })
    if (typeof source.complete !== "function") {
      throw new Error("expected actionsSource.complete to be a function")
    }
    const items = await source.complete("lea", (s) =>
      typeof s === "string" && s.includes("lea") ? 10 : 0
    )
    expect(Array.isArray(items)).toBe(true)
    const names = Array.isArray(items) ? items.map((i) => i.name) : []
    expect(names).toContain("learn")

    // 2) /learn without args validates and dispatches
    expect(composer.validate("/learn", ctx)).toBe(true)
    await composer.submit("/learn", ctx)
    expect(acp.sent.at(-1)).toEqual({ content: "/learn", role: "user" })

    // 3) /learn with free-form natural language + flags/quotes passes raw without CLI arg parse errors
    const freeform = '/learn 課金まわりは --dry-run や "無料枠" も確認する'
    expect(composer.validate(freeform, ctx)).toBe(true)
    await composer.submit(freeform, ctx)
    expect(acp.sent.at(-1)).toEqual({ content: freeform, role: "user" })

    // 4) Multiline arguments after /plan are preserved verbatim
    const multiline = "/plan 1行目の要件\n2行目の制約"
    expect(composer.validate(multiline, ctx)).toBe(true)
    await composer.submit(multiline, ctx)
    expect(acp.sent.at(-1)).toEqual({ content: multiline, role: "user" })

    // 5) Built-in /compact keeps its primary slot and forwards rawArgs to ACP
    await composer.submit("/compact 最近の決定だけ残して", ctx)
    expect(acp.sent.at(-1)).toEqual({
      content: "/compact 最近の決定だけ残して",
      role: "user",
    })

    // 6) Colliding built-in /help is preserved, while ACP help is exposed as /agy:help
    expect(actions.find({ cmd: "help" })?.id).toBe("app.help")
    expect(actions.find({ cmd: "agy:help" })?.id).toBe("acp.command.agy:help")
    await composer.submit("/agy:help", ctx)
    expect(acp.sent.at(-1)).toEqual({ content: "/help", role: "user" })

    // 7) Subsequent available_commands_update replaces previous ACP commands cleanly
    acp.pushCommands([{ description: "Run a boost run.", name: "boost" }])
    expect(actions.find({ cmd: "learn" })).toBeUndefined()
    expect(actions.find({ cmd: "boost" })?.id).toBe("acp.command.boost")

    // 8) Detach removes ACP commands cleanly without touching built-ins
    detach()
    expect(actions.find({ cmd: "boost" })).toBeUndefined()
    expect(actions.find({ cmd: "compact" })?.id).toBe("app.compact")
  })
})
