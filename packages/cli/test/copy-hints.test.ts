import type { AgentContextEvents, AgentEvents } from "@zaly/agent"
import type { SessionEvents } from "@zaly/agent/session"
import type { Message, ToolCallPart } from "@zaly/ai"
import type { RendererOptions } from "@zaly/tui"
import type { App } from "../src/app/app.ts"

import { defaultSettings } from "@zaly/config"
import { WidgetCollection } from "@zaly/plugin/widgets"
import { Emitter } from "@zaly/shared"
import { stripAnsi } from "@zaly/shared/ansi"
import { createRenderer } from "@zaly/tui"
import { input } from "@zaly/tui/widgets/input"
import { overlay } from "@zaly/tui/widgets/overlay"
import { text } from "@zaly/tui/widgets/text"
import { EventEmitter } from "node:events"
import { afterEach, describe, expect, test, vi } from "vitest"
import { appActions } from "../src/app/actions.ts"
import {
  CopyHistory,
  formatCopyEntryDesc,
  formatCopyEntryLabel,
  normalizeCopyText,
} from "../src/app/copy-history.ts"
import { messageWidgets } from "../src/app/message.ts"
import { attachStream } from "../src/app/stream.ts"
import { ToolHistory } from "../src/app/tool-history.ts"
import { findVisibleCopyHints, openCopyHints } from "../src/app/widgets/copy-hints.ts"

class TestReader extends EventEmitter {
  readonly isTTY = true
  pause(): void {}
  resume(): void {}
  setRawMode(): void {}
  send(seq: string): void {
    this.emit("data", Buffer.from(seq))
  }
}

class TestWriter {
  columns: number
  rows: number
  readonly isTTY = true
  chunks: string[] = []
  constructor(columns = 80, rows = 20) {
    this.columns = columns
    this.rows = rows
  }
  write(s: string): boolean {
    this.chunks.push(s)
    return true
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) fn()
  vi.restoreAllMocks()
})

describe("CopyHistory", () => {
  test("normalizeCopyText strips leading blank lines and trailing whitespace while preserving indentation", () => {
    expect(normalizeCopyText("\r\n\n  indented\r\nsecond  \n\n")).toBe("  indented\nsecond")
    expect(normalizeCopyText("   \n\t\n")).toBe("")
  })

  test("keeps all user inputs and only the final non-empty assistant output per turn", () => {
    const history = new CopyHistory()
    history.record("user", () => "Turn 1 prompt")
    history.record("assistant", () => "Checking files...")
    history.record("assistant", () => "Turn 1 final answer")
    history.record("assistant", () => "\n   \n") // stray whitespace delta must not hide final answer
    history.record("user", () => "Turn 2 prompt")
    history.record("assistant", () => "Step A")
    history.record("assistant", () => "Step B")
    history.record("assistant", () => "Turn 2 final answer")

    const targets = history.listTargets()
    expect(targets.map((e) => [e.kind, normalizeCopyText(e.getText())])).toEqual([
      ["user", "Turn 1 prompt"],
      ["assistant", "Turn 1 final answer"],
      ["user", "Turn 2 prompt"],
      ["assistant", "Turn 2 final answer"],
    ])
    expect(history.latestOutput()?.getText()).toBe("Turn 2 final answer")
  })

  test("maintains chronological order when tail attaches before older entries (replay order)", () => {
    const history = new CopyHistory()
    const u1 = history.reserve("user")
    const a1 = history.reserve("assistant")
    const u2 = history.reserve("user")
    const a2 = history.reserve("assistant")

    // Replay attaches tail first, older entries second
    history.attach(u2, () => "Second input")
    history.attach(a2, () => "Second output")
    history.attach(u1, () => "First input")
    history.attach(a1, () => "First output")

    expect(history.listTargets().map((e) => e.getText())).toEqual([
      "First input",
      "First output",
      "Second input",
      "Second output",
    ])
    expect(formatCopyEntryLabel(history.get(u1.id)!)).toBe("❯ First input")
    expect(formatCopyEntryLabel(history.get(a2.id)!)).toBe("● Second output")
    expect(formatCopyEntryDesc(history.get(a2.id)!)).toBe("output · 1 line · 13 chars")
  })

  test("groups turn-final outputs by visual stream span order when spans are provided", () => {
    const history = new CopyHistory()
    const u1 = history.record("user", () => "Prompt 1")
    // Queued sticky user prompt reserved before Turn 1 finished
    const u2 = history.record("user", () => "Prompt 2 (queued)")
    const a1 = history.record("assistant", () => "Reply 1 (rendered above Prompt 2)")
    const a2 = history.record("assistant", () => "Reply 2 (rendered below Prompt 2)")

    const spans = [
      { endRow: 2, id: u1.id, startRow: 1 },
      { endRow: 5, id: a1.id, startRow: 4 },
      { endRow: 7, id: u2.id, startRow: 7 },
      { endRow: 10, id: a2.id, startRow: 9 },
    ]
    const targets = history.listTargets(spans)
    expect(targets.map((e) => e.id)).toEqual([u1.id, a1.id, u2.id, a2.id])
  })
})

describe("findVisibleCopyHints", () => {
  test("assigns bottom-to-top labels, clamps partially off-top spans, and appends composer draft", () => {
    const history = new CopyHistory()
    const u1 = history.record("user", () => "Old offscreen prompt")
    const a1 = history.record("assistant", () => "Long output starting above viewport")
    const u2 = history.record("user", () => "Latest prompt")
    const a2 = history.record("assistant", () => "Latest final output")

    const spans = [
      { endRow: 3, id: u1.id, startRow: 2 },
      { endRow: 14, id: a1.id, startRow: 5 }, // crosses viewport top (10)
      { endRow: 17, id: u2.id, startRow: 16 },
      { endRow: 22, id: a2.id, startRow: 19 },
    ]
    const win = { bottom: 15, endRow: 24, startRow: 10, top: 1 }

    const hints = findVisibleCopyHints({
      draft: { footerTop: 16, text: "Unsent draft" },
      history,
      spans,
      window: win,
    })

    expect(hints.map((h) => ({ kind: h.kind, label: h.label, row: h.row }))).toEqual([
      { kind: "assistant", label: "a", row: 10 }, // 1 + (19 - 10)
      { kind: "user", label: "s", row: 7 }, // 1 + (16 - 10)
      { kind: "assistant", label: "d", row: 1 }, // clamped to top
      { kind: "draft", label: "f", row: 18 }, // footerTop + 2
    ])
  })

  test("omits draft when no stream copy targets are visible so caller falls back to picker", () => {
    const history = new CopyHistory()
    const u1 = history.record("user", () => "Way above")
    const spans = [{ endRow: 2, id: u1.id, startRow: 1 }]
    const win = { bottom: 10, endRow: 30, startRow: 21, top: 1 }

    const hints = findVisibleCopyHints({
      draft: { footerTop: 11, text: "Draft text" },
      history,
      spans,
      window: win,
    })
    expect(hints).toEqual([])
  })
})

describe("real Renderer E2E for copy hints & Ctrl-y", () => {
  async function createHarness(cols = 60, rows = 20) {
    const stdin = new TestReader()
    const stdout = new TestWriter(cols, rows)
    const renderer = await createRenderer({
      altScreen: true,
      fixedFooterHeight: 4,
      hookSignals: false,
      mouse: true,
      stdin: stdin as unknown as RendererOptions["stdin"],
      stdout: stdout as unknown as RendererOptions["stdout"],
    })
    const copyHistory = new CopyHistory()
    const toolHistory = new ToolHistory()
    const agent = Object.assign(new Emitter<AgentEvents>(), {
      ctx: Object.assign(new Emitter<AgentContextEvents>(), { cwd: "/tmp" }),
      session: new Emitter<SessionEvents>(),
    })
    const yanked: { label?: string; text: string }[] = []
    const notify = vi.fn()
    const pick = vi.fn()

    const composerInput = renderer.ui.add(() => input({ value: "" }))
    const app = {
      $: { ui: { collapsedTools: [...defaultSettings.ui.collapsedTools], reasoning: false } },
      agent,
      composer: {
        input: composerInput,
        get value() {
          return composerInput.state.value
        },
      },
      copyHistory,
      ctx: { widgets: new WidgetCollection() },
      notify,
      pick,
      renderer,
      toolHistory,
      yank: vi.fn(async (content: string, opts?: { label?: string }) => {
        yanked.push({ label: opts?.label, text: content })
      }),
    } as unknown as App

    renderer.actions.register(appActions({ app }))
    renderer.start()
    composerInput.focus()
    const stream = attachStream(app)

    cleanups.push(() => {
      stream.reset()
      renderer.stop()
    })

    return { agent, app, composerInput, copyHistory, notify, pick, renderer, stdin, stdout, yanked }
  }

  test("Ctrl-y hints only user inputs and turn-final outputs, copying exact unwrapped raw text", async () => {
    const { agent, app, composerInput, renderer, stdin, stdout, yanked } = await createHarness(
      50,
      22
    )

    const longUrl =
      "https://example.com/very/long/path/that/wraps/across/multiple/columns/in/a/narrow/terminal"
    const finalReply = `Here is the exact answer:\n\n- ${longUrl}\n- Done!`

    // Turn 1 with intermediate narration + tool call + final output
    const userMsg: Message = { content: "Please check the long link", id: "u-1", role: "user" }
    await agent.emit("pending", { messages: [userMsg] })
    await agent.session.emit("node", { node: { message: userMsg, type: "message" } as never })
    await agent.emit("stream-event", {
      event: { delta: "Let me inspect that first...", type: "text-delta" },
    })
    const call: ToolCallPart = {
      id: "t-1",
      name: "bash",
      params: { command: "echo ok" },
      type: "tool-call",
    }
    await agent.emit("tool-calls", { calls: [call] })
    await agent.emit("tool-result", { call, result: { content: "ok" } })
    await agent.emit("stream-event", {
      event: { delta: finalReply, type: "text-delta" },
    })
    await agent.emit("step-end", { outcome: "natural", step: 1 })
    await renderer.render()

    // Trigger Ctrl+Y through real stdin -> InputRouter -> app.copy
    stdout.chunks.length = 0
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    // Only 2 targets (final output + user input, NOT intermediate narration) + 1 control bar = 3 overlays
    expect(renderer.overlay.active).toHaveLength(3)
    const hintFrame = stripAnsi(stdout.chunks.join(""))
    expect(hintFrame).toContain("Copy hints (2)")

    // Press "a" -> copies exact unwrapped finalReply and cleans up all overlays
    stdin.send("a")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    expect(renderer.overlay.active).toHaveLength(0)
    expect(yanked).toEqual([{ label: "output", text: finalReply }])
    expect(renderer.input.focused).toBe(composerInput)

    // Re-open with Ctrl+Y and press "s" -> copies exact user input
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(3)

    stdin.send("s")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(0)
    expect(yanked[1]).toEqual({ label: "input", text: "Please check the long link" })

    // Re-open with Ctrl+Y and press Enter -> copies latest final output immediately
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("\r")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked[2]).toEqual({ label: "output", text: finalReply })

    // Verify composer value was never polluted by hint keys
    expect(app.composer.value).toBe("")
  })

  test("clamps hint badge to viewport top for long final output and copies full text", async () => {
    const { app, renderer, stdin, yanked } = await createHarness(60, 12)
    const fullLongOutput = Array.from({ length: 30 }, (_, i) => `output-line-${i + 1}`).join("\n")
    const messages: Message[] = [
      { content: "Generate 30 lines", role: "user" },
      { content: fullLongOutput, role: "assistant" },
    ]
    for (const entry of messageWidgets(messages, app)) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()

    // Open copy hints: user input is off-top, long output starts off-top and ends on-screen -> 1 badge at row 1
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    expect(renderer.overlay.active).toHaveLength(2) // 1 clamped badge + 1 bar
    expect(renderer.overlay.active[0]!.state.y).toBe(1)

    stdin.send("a")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked).toEqual([{ label: "output", text: fullLongOutput }])
  })

  test("supports / fallback picker, Esc/Ctrl-C/Ctrl-Y cancel, blur cleanup, and selection/draft precedence", async () => {
    const { app, composerInput, pick, renderer, stdin, yanked } = await createHarness(80, 20)

    // 1) Empty session + composer draft -> Ctrl-Y copies draft directly without opening hints
    composerInput.state.value = "Draft before any turn"
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    expect(yanked).toEqual([{ label: "draft", text: "Draft before any turn" }])
    expect(renderer.overlay.active).toHaveLength(0)

    // Add a turn
    composerInput.state.value = ""
    for (const entry of messageWidgets(
      [
        { content: "Hello", role: "user" },
        { content: "World", role: "assistant" },
      ],
      app
    )) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()

    // 2) Active mouse selection wins over hints on Ctrl-Y
    renderer.selection.selection = {
      dragging: false,
      from: { col: 1, row: 1 },
      surface: "screen",
      to: { col: 5, row: 1 },
    }
    renderer.selection.text = "selected text"
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    expect(yanked.at(-1)).toEqual({ label: undefined, text: "selected text" })
    expect(renderer.overlay.active).toHaveLength(0)
    renderer.selection.clear()

    // 3) Esc cancels and removes ALL badges + restores composer focus
    expect(openCopyHints(app)).toBe(true)
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(3)
    renderer.input.dispatch({
      event: { alt: false, ctrl: false, meta: false, name: "esc", shift: false },
      type: "key",
    })
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(0)
    expect(renderer.input.focused).toBe(composerInput)

    // 4) Ctrl+Y toggles off cleanly when already open
    expect(openCopyHints(app)).toBe(true)
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(3)
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(0)

    // 5) Blur from another modal removes orphaned badges
    expect(openCopyHints(app)).toBe(true)
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(3)
    const modal = renderer.overlay.open(() =>
      overlay({ width: 20, x: 1, y: 1, zIndex: 99 }, text("Modal")).focus()
    )
    await renderer.render()
    expect(renderer.overlay.active).toEqual([modal])
    renderer.overlay.remove(modal)
    await renderer.render()
    composerInput.focus()

    // 6) Pressing "/" inside hints switches to full Copy History Picker
    pick.mockImplementation(
      async (opts: { items: { entry: { getText: () => string } }[] }) => opts.items[1]
    )
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(3)

    stdin.send("/")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(pick).toHaveBeenCalledTimes(1)
    expect(yanked.at(-1)).toEqual({ label: "input", text: "Hello" })

    // 7) Live composer draft gets its own badge AFTER visible stream targets
    composerInput.state.value = "Draft follow-up"
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    // 2 stream badges (a=output, s=input) + 1 draft badge (d) + 1 bar = 4 overlays
    expect(renderer.overlay.active).toHaveLength(4)

    stdin.send("d")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(0)
    expect(yanked.at(-1)).toEqual({ label: "draft", text: "Draft follow-up" })
  })

  test("falls back to copy picker when viewport only shows non-copyable tool rows", async () => {
    const { agent, pick, renderer, stdin, yanked } = await createHarness(60, 10)
    const userMsg: Message = { content: "Run noisy tool", id: "u-tool", role: "user" }
    await agent.emit("pending", { messages: [userMsg] })
    await agent.session.emit("node", { node: { message: userMsg, type: "message" } as never })
    // Append a tall bash error block that pushes the user message completely off the top
    const call: ToolCallPart = {
      id: "t-tall",
      name: "bash",
      params: { command: "fail" },
      type: "tool-call",
    }
    await agent.emit("tool-calls", { calls: [call] })
    await agent.emit("tool-result", {
      call,
      result: {
        content: "err",
        error: {
          code: "TOOL_ERROR",
          message: Array.from({ length: 20 }, (_, i) => `err-line-${i + 1}`).join("\n"),
        },
        isError: true,
      },
    })
    await agent.emit("step-end", { outcome: "natural", step: 1 })
    await renderer.render()

    pick.mockImplementation(
      async (opts: { items: { entry: { getText: () => string } }[] }) => opts.items[0]
    )

    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    expect(pick).toHaveBeenCalledTimes(1)
    expect(yanked).toEqual([{ label: "input", text: "Run noisy tool" }])
  })
})
