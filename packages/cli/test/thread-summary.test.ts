import type { AgentContextEvents, AgentEvents } from "@zaly/agent"
import type { SessionEvents } from "@zaly/agent/session"
import type { RendererOptions } from "@zaly/tui"
import type { App } from "../src/app/app.ts"
import type { AppState } from "../src/types.ts"

import { defaultSettings } from "@zaly/config"
import { WidgetCollection } from "@zaly/plugin/widgets"
import { Emitter } from "@zaly/shared"
import { stripAnsi } from "@zaly/shared/ansi"
import { createRenderer, createStore, signal } from "@zaly/tui"
import { Picker } from "@zaly/tui/services/picker"
import { input } from "@zaly/tui/widgets/input"
import { overlay } from "@zaly/tui/widgets/overlay"
import { text } from "@zaly/tui/widgets/text"
import { EventEmitter } from "node:events"
import { afterEach, describe, expect, test, vi } from "vitest"
import { acpAgentState, parseAcpPlanEntries } from "../src/acp/backend.ts"
import { appActions } from "../src/app/actions.ts"
import { CopyHistory } from "../src/app/copy-history.ts"
import { messageWidgets } from "../src/app/message.ts"
import { attachStream } from "../src/app/stream.ts"
import {
  buildThreadSummary,
  cleanSummaryLine,
  formatThreadSummaryMarkdown,
  resolveInitialSummaryMode,
} from "../src/app/thread-summary.ts"
import { ToolHistory } from "../src/app/tool-history.ts"
import { openCopyHints } from "../src/app/widgets/copy-hints.ts"
import {
  computeCompactHudWidth,
  computeExpandedHudWidth,
  ThreadSummaryController,
} from "../src/app/widgets/thread-summary.ts"
import { ToolView } from "../src/app/widgets/tool.ts"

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
  #resizeListeners = new Set<() => void>()

  constructor(columns = 100, rows = 24) {
    this.columns = columns
    this.rows = rows
  }

  write(s: string): boolean {
    this.chunks.push(s)
    return true
  }

  on(event: string, fn: () => void): this {
    if (event === "resize") this.#resizeListeners.add(fn)
    return this
  }

  off(event: string, fn: () => void): this {
    if (event === "resize") this.#resizeListeners.delete(fn)
    return this
  }

  resize(columns: number, rows: number): void {
    this.columns = columns
    this.rows = rows
    process.emit("SIGWINCH" as never)
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) fn()
  vi.restoreAllMocks()
})

function addTool(
  history: ToolHistory,
  name: string,
  params: Record<string, unknown>,
  result?: { content: string; isError?: boolean }
): ToolView {
  const hint = history.reserve()
  const view = new ToolView({
    call: { id: `call-${hint}`, name, params, type: "tool-call" },
    cwd: "/tmp/repo",
    hint,
    result,
  })
  history.attach(hint, view)
  return view
}

describe("parseAcpPlanEntries & acpAgentState plan sync", () => {
  test("normalizes ACP plan entries and status aliases", () => {
    const entries = parseAcpPlanEntries([
      { content: "実測クエリ実行", priority: "high", status: "done" },
      { status: "in-progress", title: "PR作成と検証" },
      { status: "skipped", text: "自前Bot運用は今期対象外" },
      { content: "無効な項目は空なので除外", status: "pending" },
      { content: "   ", status: "pending" },
    ])

    expect(entries).toEqual([
      { content: "実測クエリ実行", priority: "high", status: "completed" },
      { content: "PR作成と検証", status: "in_progress" },
      { content: "自前Bot運用は今期対象外", status: "skipped" },
      { content: "無効な項目は空なので除外", status: "pending" },
    ])
  })

  test("acpAgentState keeps AppState.plan synchronized on backend updates", () => {
    const backend = new Emitter<{
      "session-reset": {}
      state: {}
      status: { status: AppState["status"] }
      stop: {}
      usage: {}
    }>() as unknown as Parameters<typeof acpAgentState>[0] & {
      emit: (event: string, payload?: unknown) => Promise<void>
      plan: ReturnType<typeof parseAcpPlanEntries>
    }
    Object.assign(backend, {
      agent: { id: "agy", label: "agy" },
      currentModeId: undefined,
      currentModelId: "opus",
      currentReasoning: undefined,
      cwd: "/tmp/repo",
      lastError: undefined,
      lastReplyText: undefined,
      plan: [],
      sessionTitle: undefined,
      status: "ready",
      usage: { input: 0, output: 0, total: 0 },
    })

    const state = createStore<AppState>({
      busy: false,
      cwd: "/tmp/repo",
      footer: structuredClone(defaultSettings.ui.footer),
      loading: false,
      scroll: { below: 0, offset: 0, total: 0 },
      status: "ready",
    })

    const detach = acpAgentState(backend, state)
    cleanups.push(detach)
    expect(state.plan).toBeUndefined()

    backend.plan = [
      { content: "Step 1", status: "completed" },
      { content: "Step 2", status: "in_progress" },
    ]
    void backend.emit("state", {})
    expect(state.plan).toEqual([
      { content: "Step 1", status: "completed" },
      { content: "Step 2", status: "in_progress" },
    ])

    backend.plan = []
    void backend.emit("session-reset", {})
    expect(state.plan).toBeUndefined()
  })
})

describe("buildThreadSummary", () => {
  test("resolves env mode and cleans markdown noise", () => {
    expect(resolveInitialSummaryMode({})).toBe("expanded")
    expect(resolveInitialSummaryMode({ ZALY_SUMMARY: "compact" })).toBe("compact")
    expect(resolveInitialSummaryMode({ ZALY_SUMMARY: "min" })).toBe("compact")
    expect(resolveInitialSummaryMode({ ZALY_SUMMARY: "collapsed" })).toBe("compact")
    expect(resolveInitialSummaryMode({ ZALY_SUMMARY: "off" })).toBe("hidden")
    expect(resolveInitialSummaryMode({ ZALY_SUMMARY: "0" })).toBe("hidden")
    expect(resolveInitialSummaryMode({ ZALY_SUMMARY: "expanded" })).toBe("expanded")
    expect(
      cleanSummaryLine("## **結論**: [PR #14051](https://github.com/a/b/pull/14051) を反映")
    ).toBe("結論: PR #14051 を反映")
  })

  test("returns idle snapshot for empty session and initial bootstrap loading", () => {
    const snap = buildThreadSummary({
      cwd: "/Users/test/project",
      loading: false,
      status: "ready",
    })
    expect(snap.phase).toBe("idle")
    expect(snap.badge.label).toBe("待機")
    expect(snap.nextAction).toBe("指示待ち")
    expect(snap.stats).toEqual({ activeTasks: 0, edits: 0, tools: 0, turns: 0 })

    const booting = buildThreadSummary({
      cwd: "/Users/test/project",
      loading: true,
      status: "loading",
    })
    expect(booting.phase).toBe("idle")
    expect(booting.badge.label).toBe("待機")
  })

  test("summarizes completed multi-turn thread with PRs, Addness links, edits, and plan steps", () => {
    const copyHistory = new CopyHistory()
    copyHistory.record("user", () => "Recall.aiのムダ課金を実測して短期PRを出してください")
    copyHistory.record(
      "assistant",
      () =>
        "6本のPR (#14051, #14053, #14129, #14065, #14201, #14058) を本番デプロイ済みです。\n- 未入室ムダ -20.9%\n- 予約1,915件を再同期"
    )
    copyHistory.record("user", () => "谷岡さん・kodaiさんへ共有しておこう")
    copyHistory.record(
      "assistant",
      () =>
        "アドネス開発チームへ共有しました。\n- https://www.addness.com/chat/rooms/r1?messageId=m1\n- https://github.com/AddnessTech/vision-todo-backend/pull/14058"
    )

    const toolHistory = new ToolHistory()
    addTool(toolHistory, "edit_file", { Path: "/repo/src/recall.ts" }, { content: "ok" })
    addTool(toolHistory, "write_file", { Path: "/repo/test/recall.test.ts" }, { content: "ok" })
    addTool(
      toolHistory,
      "update_steps",
      {
        steps: [
          { status: "done", title: "本番DBでムダ内訳を実測" },
          { status: "done", title: "短期PR 6本を出荷・検証" },
          { status: "done", title: "開発チームへ共有" },
        ],
      },
      { content: "OK" }
    )

    const snap = buildThreadSummary({
      copyHistory,
      cwd: "/repo",
      loading: false,
      sessionTitle: "Recall.ai コスト削減 & 共有",
      status: "ready",
      toolHistory,
    })

    expect(snap.phase).toBe("done")
    expect(snap.badge.label).toBe("完了")
    expect(snap.goal).toBe("Recall.ai コスト削減 & 共有")
    expect(snap.stepsProgress).toEqual({ done: 3, total: 3 })
    expect(snap.links).toContain("PR #14058 #14051 #14053 (+3)")
    expect(snap.links).toContain("Addness chat")
    expect(snap.nextAction).toBe("残作業なし")
    expect(snap.stats).toEqual({ activeTasks: 0, edits: 2, tools: 3, turns: 2 })

    const md = formatThreadSummaryMarkdown(snap)
    expect(md).toContain("## Thread Summary (完了)")
    expect(md).toContain("- **目的:** Recall.ai コスト削減 & 共有")
    expect(md).toContain("[x] 開発チームへ共有")
    expect(md).toContain("- **残り:** 残作業なし")
  })

  test("distinguishes working, blocked, trailing question, watching, and error phases", () => {
    const copyHistory = new CopyHistory()
    copyHistory.record("user", () => "UI修正を進めて")
    const toolHistory = new ToolHistory()
    const runningTool = addTool(toolHistory, "bash", { command: "bun test" })

    // 1. Working with active tool
    const working = buildThreadSummary({
      copyHistory,
      cwd: "/repo",
      loading: true,
      plan: [
        { content: "設計", status: "completed" },
        { content: "テスト実行", status: "in_progress" },
      ],
      status: "running-tools",
      toolHistory,
    })
    expect(working.phase).toBe("working")
    expect(working.badge.label).toBe("実行中 1/2")
    expect(working.activeTool).toContain("bash")
    expect(working.nextAction).toContain("bash")

    // 2. Blocked takes highest priority
    const blocked = buildThreadSummary({
      blocked: { kind: "permission", msg: "git push の実行許可が必要です" },
      copyHistory,
      cwd: "/repo",
      loading: true,
      status: "running-tools",
      toolHistory,
    })
    expect(blocked.phase).toBe("waiting")
    expect(blocked.badge.label).toBe("承認待ち")
    expect(blocked.nextAction).toContain("git push")

    // 3. Aborted/finished turn does not leak stale unfinished activeTool
    const doneAfterAbort = buildThreadSummary({
      copyHistory,
      cwd: "/repo",
      loading: false,
      status: "ready",
      toolHistory,
    })
    expect(doneAfterAbort.activeTool).toBeUndefined()

    // 4. Trailing question from assistant marks waiting
    runningTool.result = { content: "ok" }
    copyHistory.record(
      "assistant",
      () => "実画面プレビューを用意しました。\nこのデザインで反映していいですか？"
    )
    const question = buildThreadSummary({
      copyHistory,
      cwd: "/repo",
      loading: false,
      status: "ready",
      toolHistory,
    })
    expect(question.phase).toBe("waiting")
    expect(question.badge.label).toBe("確認待ち")
    expect(question.nextAction).toContain("このデザインで反映していいですか？")

    // 5. Watching local background task or pending schedule
    const watchingLocal = buildThreadSummary({
      copyHistory,
      cwd: "/repo",
      loading: false,
      status: "ready",
      tasks: [{ command: "bun test", id: "t1", status: "running" } as never],
      toolHistory,
    })
    expect(watchingLocal.phase).toBe("watching")
    expect(watchingLocal.badge.label).toBe("裏タスク 1")

    addTool(
      toolHistory,
      "schedule",
      { DurationSeconds: 60 },
      { content: "Scheduled timer as background task #1" }
    )
    const watchingSchedule = buildThreadSummary({
      copyHistory,
      cwd: "/repo",
      loading: false,
      status: "ready",
      toolHistory,
    })
    expect(watchingSchedule.phase).toBe("watching")
    expect(watchingSchedule.badge.label).toBe("待機中")

    // 6. Quota/error state
    const errored = buildThreadSummary({
      copyHistory,
      cwd: "/repo",
      lastError: "Rate limit exceeded",
      loading: false,
      quotaError: "Quota exhausted",
      quotaStuck: true,
      status: "ready",
    })
    expect(errored.phase).toBe("error")
    expect(errored.badge.label).toBe("上限停止")
    expect(errored.nextAction).toBe("Quota exhausted")
  })
})

describe("ThreadSummaryController real @zaly/tui integration", () => {
  async function createHarness(cols = 100, rows = 24) {
    const stdin = new TestReader()
    const stdout = new TestWriter(cols, rows)
    const renderer = await createRenderer({
      altScreen: false,
      fixedFooterHeight: 4,
      hookSignals: false,
      mouse: true,
      stdin: stdin as unknown as RendererOptions["stdin"],
      stdout: stdout as unknown as RendererOptions["stdout"],
    })
    cleanups.push(() => renderer.stop())

    const copyHistory = new CopyHistory()
    const toolHistory = new ToolHistory()
    const composerInput = input({ placeholder: "Ask..." })
    renderer.ui.add(() => composerInput.focus())
    const picker = new Picker(renderer.overlay, composerInput)

    const state = createStore<AppState>({
      busy: false,
      cwd: "/tmp/zaly-fork",
      footer: structuredClone(defaultSettings.ui.footer),
      loading: false,
      scroll: { below: 0, offset: 0, total: 0 },
      status: "ready",
    })
    const blocked = signal<App["blocked"]>(undefined)
    const yanked: { label?: string; text: string }[] = []
    const notified: string[] = []
    const stopped = vi.fn()

    const agent = Object.assign(new Emitter<AgentEvents>(), {
      ctx: Object.assign(new Emitter<AgentContextEvents>(), { cwd: "/tmp/zaly-fork" }),
      session: new Emitter<SessionEvents>(),
      stop: stopped,
      tasks: undefined,
    })

    const holder: { hud?: ThreadSummaryController } = {}
    const app = {
      $: defaultSettings,
      agent,
      get blocked() {
        return blocked.get()
      },
      composer: {
        input: composerInput,
        get value() {
          return composerInput.state.value ?? ""
        },
        set value(v: string) {
          composerInput.state.value = v
        },
      },
      copyHistory,
      ctx: {
        widgets: new WidgetCollection(),
      },
      notify: (msg: string) => {
        notified.push(msg)
      },
      pick: picker.pick.bind(picker),
      picker,
      renderer,
      state,
      get threadSummary() {
        return holder.hud
      },
      toolHistory,
      yank: async (content: string, opts?: { label?: string }) => {
        yanked.push({ label: opts?.label, text: content })
      },
    } as unknown as App

    const hud = new ThreadSummaryController(app, resolveInitialSummaryMode({}))
    holder.hud = hud
    cleanups.push(() => hud.dispose())

    renderer.actions.register(appActions({ app }), { default: false })
    attachStream(app)
    renderer.start()
    await renderer.render()

    return {
      agent,
      app,
      blocked,
      composerInput,
      hud,
      notified,
      picker,
      renderer,
      state,
      stdin,
      stdout,
      stopped,
      yanked,
    }
  }

  test("stays hidden when idle, opens expanded card by default on row 1, and toggles compact pill via Alt-s without stealing composer focus", async () => {
    const { agent, app, composerInput, hud, renderer, state, stdin, stdout, stopped, yanked } =
      await createHarness(100, 24)

    // Defaults to expanded mode, staying hidden while session is empty/idle
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(0)

    // Pressing Alt-s while idle force-opens the expanded card, and pressing again dismisses it
    stdin.send("\x1bs")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(1)

    stdin.send("\x1bs")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(0)

    // Complete a turn with plan steps -> expanded card appears automatically at top-right row 1
    state.plan = [
      { content: "実測データを確認", status: "completed" },
      { content: "右上HUDを追加", status: "in_progress" },
    ]
    for (const entry of messageWidgets(
      [
        { content: "Zalyの右上に会話サマリーを追加したい", role: "user" },
        { content: "コンパクト表示と詳細展開の2段構成を実装しました。", role: "assistant" },
      ],
      app
    )) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    stdout.chunks.length = 0
    await renderer.render()

    expect(hud.mode).toBe("expanded")
    expect(renderer.input.focused).toBe(composerInput)
    expect(renderer.overlay.active).toHaveLength(1)
    const expandedState = renderer.overlay.state[0]!
    expect(expandedState.y).toBe(1)
    expect(expandedState.x + expandedState.width - 1).toBe(99) // x = -1 -> right edge col 99
    expect(expandedState.width).toBe(computeExpandedHudWidth(100))
    expect(expandedState.height).toBeGreaterThan(5)
    const expandedOut = stripAnsi(stdout.chunks.join(""))
    expect(expandedOut).toContain("Thread Summary")
    expect(expandedOut).toContain("目的")
    expect(expandedOut).toContain("右上HUDを追加")
    expect(expandedOut).toContain("Alt-s 畳む")

    // Esc still routes to app.stop (NOT hijacked by the non-modal HUD)
    renderer.input.dispatch({
      event: { alt: false, ctrl: false, meta: false, name: "esc", shift: false },
      type: "key",
    })
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(hud.mode).toBe("expanded")

    // Alt-s (\x1bs) collapses to top-right compact pill while keeping focus on composerInput
    stdout.chunks.length = 0
    stdin.send("\x1bs")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()

    expect(hud.mode).toBe("compact")
    expect(renderer.input.focused).toBe(composerInput)
    const compactState = renderer.overlay.state[0]!
    expect(compactState.y).toBe(1)
    expect(compactState.height).toBe(1)
    expect(compactState.x + compactState.width - 1).toBe(99)
    expect(compactState.width).toBeLessThanOrEqual(computeCompactHudWidth(100))
    const compactOut = stripAnsi(stdout.chunks.join(""))
    expect(compactOut).toContain("進行中 1/2")
    expect(compactOut).toContain("Alt-s")

    // Alt-s again expands back to expanded card
    stdin.send("\x1bs")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.state[0]!.height).toBeGreaterThan(5)

    // /summary commands: copy, compact, off, on
    renderer.actions.dispatch("app.summary", {
      args: { _: ["copy"], mode: "copy" } as never,
      source: "programmatic",
    })
    await Promise.resolve()
    expect(yanked).toHaveLength(1)
    expect(yanked[0]!.label).toBe("thread summary")
    expect(yanked[0]!.text).toContain("Zalyの右上に会話サマリーを追加したい")

    renderer.actions.dispatch("app.summary", {
      args: { _: ["compact"], mode: "compact" } as never,
      source: "programmatic",
    })
    await renderer.render()
    expect(hud.mode).toBe("compact")
    expect(renderer.overlay.state[0]!.height).toBe(1)

    renderer.actions.dispatch("app.summary", {
      args: { _: ["off"], mode: "off" } as never,
      source: "programmatic",
    })
    await renderer.render()
    expect(hud.mode).toBe("hidden")
    expect(renderer.overlay.active).toHaveLength(0)

    renderer.actions.dispatch("app.summary", {
      args: { _: ["on"], mode: "on" } as never,
      source: "programmatic",
    })
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(1)
    expect(renderer.overlay.state[0]!.height).toBeGreaterThan(5)

    // Streaming token deltas do not spam summary rebuilds; flush() updates once at step-end
    const spy = vi.spyOn(hud, "snapshot")
    await agent.emit("stream-event", { event: { delta: "Hello ", type: "text-delta" } })
    await renderer.render()
    const callsAfterFirst = spy.mock.calls.length
    await agent.emit("stream-event", { event: { delta: "world", type: "text-delta" } })
    await agent.emit("stream-event", { event: { delta: "!", type: "text-delta" } })
    await renderer.render()
    expect(spy.mock.calls.length).toBe(callsAfterFirst)

    await agent.emit("step-end", { outcome: "natural", step: 1 })
    await renderer.render()
    expect(spy.mock.calls.length).toBeGreaterThan(callsAfterFirst)
  })

  test("auto-hides expanded card on narrow terminals, yields to interactive modals without breaking their Esc close, and toggles on mouse click", async () => {
    const { app, composerInput, hud, renderer, stdin, stdout } = await createHarness(100, 24)

    for (const entry of messageWidgets(
      [
        { content: "narrow & modal test", role: "user" },
        { content: "完了しました。", role: "assistant" },
      ],
      app
    )) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(1)
    expect(renderer.overlay.state[0]!.height).toBeGreaterThan(5)

    // 1. Narrow terminal hides default expanded card automatically, but Alt-s still opens/dismisses it
    stdout.resize(56, 20)
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(0)

    stdin.send("\x1bs")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(1)

    stdin.send("\x1bs")
    await new Promise((r) => setTimeout(r, 20))
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(0)

    // Restoring wide width brings the default expanded card back automatically
    stdout.resize(100, 24)
    await renderer.render()
    expect(hud.mode).toBe("expanded")
    expect(renderer.overlay.active).toHaveLength(1)

    // 1b. Short terminal (e.g. 64x12) or multiline composer draft reserves composer space
    stdout.resize(64, 12)
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(0)

    stdout.resize(100, 16)
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(1)
    expect(renderer.overlay.state[0]!.height).toBeLessThanOrEqual(10)

    app.composer.value = "line 1\nline 2\nline 3"
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(0)

    app.composer.value = ""
    stdout.resize(100, 24)
    await renderer.render()
    expect(renderer.overlay.active).toHaveLength(1)

    // 2. Yields when copy-hints modal takes focus, and its Esc still works properly
    expect(openCopyHints(app)).toBe(true)
    await renderer.render()
    expect(renderer.overlay.active.some((n) => n === hud.node)).toBe(false)

    // Press Esc -> closes copy-hints cleanly (verifying global overlay.close keymap was NOT poisoned!)
    renderer.input.dispatch({
      event: { alt: false, ctrl: false, meta: false, name: "esc", shift: false },
      type: "key",
    })
    await renderer.render()
    expect(renderer.input.focused).toBe(composerInput)
    expect(renderer.overlay.active).toEqual([hud.node])

    // 3. Yields to any other focused modal overlay as well
    const modal = renderer.overlay.open(() =>
      overlay({ width: 20, x: 5, y: 5 }, text("modal")).focus()
    )
    await renderer.render()
    expect(renderer.overlay.active).toEqual([modal])

    renderer.overlay.close(modal)
    await renderer.render()
    expect(renderer.overlay.active).toEqual([hud.node])

    // 4. Left-click inside HUD bounds toggles expanded <-> compact
    const expandedBox = renderer.overlay.state.find((s) => s.node === hud.node)!
    expect(expandedBox).toBeDefined()
    renderer.input.dispatch({
      alt: false,
      button: "left",
      ctrl: false,
      kind: "down",
      meta: false,
      shift: false,
      type: "mouse",
      x: expandedBox.x + 1,
      y: expandedBox.y,
    })
    await renderer.render()
    expect(hud.mode).toBe("compact")

    const compactBox = renderer.overlay.state.find((s) => s.node === hud.node)!
    expect(compactBox).toBeDefined()
    renderer.input.dispatch({
      alt: false,
      button: "left",
      ctrl: false,
      kind: "down",
      meta: false,
      shift: false,
      type: "mouse",
      x: compactBox.x + 1,
      y: compactBox.y,
    })
    await renderer.render()
    expect(hud.mode).toBe("expanded")
  })
})
