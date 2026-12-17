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
import {
  classifyInlineCommand,
  deduplicateCopySnippets,
  extractCopySnippets,
  formatCopySnippetDesc,
  formatCopySnippetLabel,
  stripUniformShellPrompts,
} from "../src/app/copy-snippets.ts"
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
    const yankSpy = vi.fn(async (content: string, opts?: { label?: string; mirror?: boolean }) => {
      yanked.push({ label: opts?.label, text: content })
    })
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
      state: { mode: "preview" },
      toolHistory,
      yank: yankSpy,
    } as unknown as App

    renderer.actions.register(appActions({ app }))
    renderer.start()
    composerInput.focus()
    const stream = attachStream(app)

    cleanups.push(() => {
      stream.reset()
      renderer.stop()
    })

    return {
      agent,
      app,
      composerInput,
      copyHistory,
      notify,
      pick,
      renderer,
      stdin,
      stdout,
      yankSpy,
      yanked,
    }
  }

  test("Ctrl-Shift-C copies only the selection without opening hints", async () => {
    const { renderer, stdin, yankSpy, yanked } = await createHarness(50, 22)
    for (const selected of [undefined, "選択した文字"]) {
      Object.defineProperty(renderer.selection, "text", {
        configurable: true,
        value: selected,
        writable: true,
      })
      stdin.send("\x1b[99;6u")
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(yanked).toEqual([{ label: undefined, text: "選択した文字" }])
    expect(yankSpy).toHaveBeenCalledWith("選択した文字", { mirror: true })
    expect(renderer.overlay.active).toHaveLength(0)
  })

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

  test("Ctrl-y hints suggested inline commands and fenced code blocks with exact raw copy and zero false positives", async () => {
    const { app, renderer, stdin, stdout, yanked } = await createHarness(80, 26)
    const reply = [
      "Run `za --resume` first, and avoid editing `CopyHistory` or `src/app/actions.ts` (`Ctrl+Y`).",
      "You can also run `/compact` or `git pull --ff-only` and `bun run build`.",
      "",
      "```bash",
      "$ git status",
      "$ git diff --stat",
      "```",
      "",
      "```ts",
      "export const answer = 42",
      "```",
    ].join("\n")

    for (const entry of messageWidgets(
      [
        { content: "Run `git status` on my branch?", role: "user" },
        { content: reply, role: "assistant" },
      ],
      app
    )) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()

    stdout.chunks.length = 0
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    const hintFrame = stripAnsi(stdout.chunks.join(""))
    // 1 output + 5 snippets (za --resume, /compact, git pull --ff-only, bun run build, bash block, ts block = 6) + 1 user = 8 targets + 1 bar = 9 overlays
    // Verify breakdown shows 5 cmd · 1 code
    expect(hintFrame).toContain("Copy hints (8 · 5 cmd · 1 code)")
    expect(renderer.overlay.active).toHaveLength(9)

    // Verify badges on the same row never overlap horizontally
    const badgeBoxes = renderer.overlay.active.slice(0, -1).map((ov) => ({
      end: (ov.state.x as number) + 2,
      row: ov.state.y as number,
      start: ov.state.x as number,
    }))
    for (let i = 0; i < badgeBoxes.length; i++) {
      for (let j = i + 1; j < badgeBoxes.length; j++) {
        const a = badgeBoxes[i]!
        const b = badgeBoxes[j]!
        if (a.row === b.row) {
          expect(a.end < b.start || b.end < a.start).toBe(true)
        }
      }
    }

    // "s" = first inline command (`za --resume`)
    stdin.send("s")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: "za --resume" })

    // "d" = registered slash command (`/compact`)
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("d")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: "/compact" })

    // "f" and "g" = two commands on the same line (`git pull --ff-only` and `bun run build`)
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("f")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: "git pull --ff-only" })

    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("g")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: "bun run build" })

    // "h" = fenced bash block with uniform `$ ` prompts stripped
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("h")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: "git status\ngit diff --stat" })

    // "j" = fenced TypeScript code block (`code`)
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("j")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "code", text: "export const answer = 42" })
  })

  test("copies wrapped long inline commands cleanly and clamps top-clipped long code blocks without colliding with output badge", async () => {
    const { app, renderer, stdin, yanked } = await createHarness(48, 14)
    const longCmd =
      'rtk hc exec --on mac "git -C ~/Work/zaly-acp pull --ff-only origin feat/acp-agent"'
    const longScript = Array.from({ length: 24 }, (_, i) => `echo step-${i + 1}`).join("\n")
    const reply = `Run \`${longCmd}\` or this script:\n\n\`\`\`bash\n${longScript}\n\`\`\``

    for (const entry of messageWidgets(
      [
        { content: "Give me the script", role: "user" },
        { content: reply, role: "assistant" },
      ],
      app
    )) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()

    // Viewport is 14 rows tall, so the inline command is scrolled off the top while the
    // long bash block starts above viewport top and ends on screen -> clamped at row 1.
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    // 1 output badge (row 1, col 1) + 1 clamped bash block badge (row 1, col >= 4) + 1 bar = 3 overlays
    expect(renderer.overlay.active).toHaveLength(3)
    const outputBadge = renderer.overlay.active[0]!
    const blockBadge = renderer.overlay.active[1]!
    expect(outputBadge.state.y).toBe(1)
    expect(blockBadge.state.y).toBe(1)
    expect(blockBadge.state.x as number).toBeGreaterThanOrEqual((outputBadge.state.x as number) + 3)

    stdin.send("s")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: longScript })
  })

  test("locates multi-line wrapped inline command inside narrow pane and exposes snippets in / picker", async () => {
    const { app, pick, renderer, stdin, yanked } = await createHarness(44, 18)
    const longCmd =
      'rtk hc exec --on mac "git -C ~/Work/zaly-acp pull --ff-only origin feat/acp-agent"'
    const reply = `Try running \`${longCmd}\` right now.`

    for (const entry of messageWidgets(
      [
        { content: "How to sync?", role: "user" },
        { content: reply, role: "assistant" },
      ],
      app
    )) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()

    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    // output (a) + wrapped inline command (s) + user (d) + bar = 4 overlays
    expect(renderer.overlay.active).toHaveLength(4)
    stdin.send("s")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: longCmd })

    // Verify "/" picker also lists the extracted command item
    let pickedItems: { copyText: string; label: string; name: string }[] = []
    pick.mockImplementation(
      async (opts: { items: { copyText: string; label: string; name: string }[] }) => {
        pickedItems = opts.items
        return opts.items.find((it) => it.label === "command")
      }
    )
    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("/")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    expect(pickedItems.some((it) => it.label === "command" && it.copyText === longCmd)).toBe(true)
    expect(yanked.at(-1)).toEqual({ label: "command", text: longCmd })
  })

  test("positions hint badge accurately after wide Japanese characters and deduplicates inline+fenced identical command", async () => {
    const { app, renderer, stdin, yanked } = await createHarness(80, 20)
    const reply = [
      "まず `za --resume` を実行し、次に `git status` を確認してください。",
      "",
      "```bash",
      "$ za --resume",
      "```",
    ].join("\n")

    for (const entry of messageWidgets(
      [
        { content: "どう戻せばいい？", role: "user" },
        { content: reply, role: "assistant" },
      ],
      app
    )) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()

    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    // output (a) + git status (s, inline after wide CJK) + za --resume (d, fenced preferred over inline duplicate) + user (f) + bar = 5 overlays
    expect(renderer.overlay.active).toHaveLength(5)
    const gitBadge = renderer.overlay.active[1]!
    const zaBlockBadge = renderer.overlay.active[2]!
    // "まず za --resume を実行し、次に " is > 25 display columns wide
    expect(gitBadge.state.x as number).toBeGreaterThan(25)
    // Fenced code block appears below line 1
    expect(zaBlockBadge.state.y as number).toBeGreaterThan(gitBadge.state.y as number)

    stdin.send("s")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: "git status" })

    stdin.send("\x19")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    stdin.send("d")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(yanked.at(-1)).toEqual({ label: "command", text: "za --resume" })
  })
})

describe("copy-snippets extraction", () => {
  test("strips uniform shell prompts while leaving mixed command+output transcripts untouched", () => {
    expect(stripUniformShellPrompts("$ git status\n# check diff\n$ git diff \\\n  --stat")).toBe(
      "git status\n# check diff\ngit diff \\\n  --stat"
    )
    const transcript = "$ git status\nOn branch main\nnothing to commit"
    expect(stripUniformShellPrompts(transcript)).toBe(transcript)
  })

  test("classifies actionable inline commands and rejects prose, paths, shortcuts, and JS/TS syntax", () => {
    const slash = new Set(["compact", "copy", "model", "summary"])

    expect(classifyInlineCommand("za --resume", slash)).toBe("za --resume")
    expect(classifyInlineCommand("$ exit", slash)).toBe("exit")
    expect(classifyInlineCommand("/compact", slash)).toBe("/compact")
    expect(classifyInlineCommand("/model gemini-4-neon", slash)).toBe("/model gemini-4-neon")
    expect(classifyInlineCommand("FOO=bar bun test packages/cli/test/copy-hints.test.ts")).toBe(
      "FOO=bar bun test packages/cli/test/copy-hints.test.ts"
    )
    expect(classifyInlineCommand("./scripts/deploy.sh")).toBe("./scripts/deploy.sh")
    expect(classifyInlineCommand("export NODE_ENV=production")).toBe("export NODE_ENV=production")
    expect(classifyInlineCommand("go test ./...")).toBe("go test ./...")
    expect(classifyInlineCommand('find . -name "*.ts"')).toBe('find . -name "*.ts"')

    // Rejections (zero false positives)
    expect(classifyInlineCommand("CopyHistory", slash)).toBeUndefined()
    expect(classifyInlineCommand("src/app/actions.ts", slash)).toBeUndefined()
    expect(classifyInlineCommand("/home/kei/Work/zaly-acp", slash)).toBeUndefined()
    expect(classifyInlineCommand("Ctrl+Y", slash)).toBeUndefined()
    expect(classifyInlineCommand("Alt+Shift+F", slash)).toBeUndefined()
    expect(classifyInlineCommand("https://example.com/a/b", slash)).toBeUndefined()
    expect(classifyInlineCommand("git", slash)).toBeUndefined()
    expect(classifyInlineCommand("zaly", slash)).toBeUndefined()
    expect(classifyInlineCommand("export const x = 1", slash)).toBeUndefined()
    expect(classifyInlineCommand("go back", slash)).toBeUndefined()
    expect(classifyInlineCommand("open something", slash)).toBeUndefined()
    expect(classifyInlineCommand("a && b", slash)).toBeUndefined()
    expect(classifyInlineCommand("fn(arg)", slash)).toBeUndefined()
  })

  test("extracts fenced blocks (including quoted and tilde fences), ignores unclosed fences, and deduplicates preferring fenced", () => {
    const md = [
      "Run `za --resume` now.",
      "",
      "```bash",
      "$ za --resume",
      "```",
      "",
      "> ~~~sh",
      "> git pull --ff-only",
      "> ~~~",
      "",
      "```",
      "export const notAShellCommand = true",
      "```",
      "",
      "```bash",
      "unclosed-still-streaming",
    ].join("\n")

    const all = extractCopySnippets(md)
    expect(all.map((s) => [s.format, s.kind, s.copyText])).toEqual([
      ["inline", "command", "za --resume"],
      ["fenced", "command", "za --resume"],
      ["fenced", "command", "git pull --ff-only"],
      ["fenced", "code", "export const notAShellCommand = true"],
    ])

    const deduped = deduplicateCopySnippets(all)
    expect(deduped.map((s) => [s.format, s.kind, s.copyText])).toEqual([
      ["fenced", "command", "za --resume"],
      ["fenced", "command", "git pull --ff-only"],
      ["fenced", "code", "export const notAShellCommand = true"],
    ])
    expect(formatCopySnippetLabel(deduped[0]!)).toBe("$ za --resume")
    expect(formatCopySnippetDesc(deduped[0]!)).toBe("command (bash) · 1 line · 11 chars")
    expect(formatCopySnippetLabel(deduped[2]!)).toBe("⌘ export const notAShellCommand = true")
    expect(formatCopySnippetDesc(deduped[2]!)).toBe("code · 1 line · 36 chars")
  })
})
