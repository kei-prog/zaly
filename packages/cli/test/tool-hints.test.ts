import type { ToolCallPart } from "@zaly/ai"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { App } from "../src/app/app.ts"

import { WidgetCollection } from "@zaly/plugin/widgets"
import { stripAnsi } from "@zaly/shared/ansi"
import { createCtx, createRenderer } from "@zaly/tui"
import { EventEmitter } from "node:events"
import { describe, expect, test, vi } from "vitest"
import { appActions } from "../src/app/actions.ts"
import { ToolHistory } from "../src/app/tool-history.ts"
import {
  findVisibleToolHints,
  generateHintLabels,
  openToolHints,
} from "../src/app/widgets/tool-hints.ts"
import { toolViewerOverlay } from "../src/app/widgets/tool-viewer.ts"
import { toolCall, ToolView } from "../src/app/widgets/tool.ts"

function addTool(history: ToolHistory, hint: number, command: string, output: string) {
  const call: ToolCallPart = {
    id: `c-${hint}`,
    name: "bash",
    params: { command, description: `Run ${command}` },
    type: "tool-call",
  }
  const view = new ToolView({
    call,
    cwd: "/tmp",
    hint,
    result: { content: output },
  })
  return history.attach(hint, view)
}

function makeKey(
  overrides: Partial<{
    alt: boolean
    ctrl: boolean
    meta: boolean
    name: string
    shift: boolean
    text: string
  }>
) {
  const stop = vi.fn()
  return {
    alt: false,
    ctrl: false,
    meta: false,
    name: "",
    shift: false,
    stop,
    ...overrides,
  }
}

describe("generateHintLabels", () => {
  test("uses single home-row-first keys up to 26 and 2-key codes beyond 26", () => {
    expect(generateHintLabels(0)).toEqual([])
    expect(generateHintLabels(4)).toEqual(["a", "s", "d", "f"])
    const twentySix = generateHintLabels(26)
    expect(twentySix).toHaveLength(26)
    expect(new Set(twentySix).size).toBe(26)

    const thirty = generateHintLabels(30)
    expect(thirty).toHaveLength(30)
    expect(thirty[0]).toBe("aa")
    expect(thirty[1]).toBe("as")
    expect(new Set(thirty).size).toBe(30)
  })
})

describe("findVisibleToolHints", () => {
  test("finds visible #N tokens bottom-to-top with accurate 1-based wide-char columns", () => {
    const history = new ToolHistory()
    addTool(history, 1, "ls", "a.txt")
    addTool(history, 2, "日本語チェック", "ok")
    addTool(history, 3, "git status", "clean")

    const visibleRows = [
      "│ \x1b[32mbash(ls)\x1b[0m #1",
      "│ plain text #999 (untracked)",
      "│ bash(日本語) #2",
      "│ bash(git status) #3",
    ]

    // liveHeight = 20, 4 visible rows -> topRow = 17, rows are 17..20
    const found = findVisibleToolHints(visibleRows, 20, history)
    expect(found.map((f) => ({ hint: f.entry.hint, label: f.label, row: f.row }))).toEqual([
      { hint: 3, label: "a", row: 20 },
      { hint: 2, label: "s", row: 19 },
      { hint: 1, label: "d", row: 17 },
    ])
    // "│ bash(日本語) " has display width: │(1)+' '(1)+bash((5)+日本語(6)+) (2) = 15 -> '#' is at col 16
    expect(found[1]!.col).toBe(16)
  })
})

describe("openToolHints", () => {
  test("places badges over visible tools and opens the selected tool on single keypress", async () => {
    const history = new ToolHistory()
    const e1 = addTool(history, 1, "echo one", "ONE")
    const e2 = addTool(history, 2, "echo two", "TWO")

    const overlays: Overlay[] = []
    const focusComposer = vi.fn()
    const pick = vi.fn()
    const selected: number[] = []

    const app = {
      composer: { input: { focus: focusComposer } },
      notify: vi.fn(),
      pick,
      renderer: {
        overlay: {
          open: (create: () => Overlay) => {
            const node = create().show()
            overlays.push(node)
            return node
          },
          remove: (node: Overlay) => {
            const idx = overlays.indexOf(node)
            if (idx !== -1) overlays.splice(idx, 1)
          },
        },
        stream: {
          liveHeight: 20,
          rows: ["│ bash(echo one) #1", "│ bash(echo two) #2"],
        },
        terminal: { cols: 100, rows: 25 },
      },
      toolHistory: history,
      yank: vi.fn(),
    } as unknown as App

    const started = openToolHints(app, {
      onSelect: (entry) => selected.push(entry.hint),
    })
    expect(started).toBe(true)
    // 2 floating badges + 1 bottom control bar
    expect(overlays).toHaveLength(3)
    expect(overlays[0]!.state.y).toBe(20) // newest (#2) -> label "a"
    expect(overlays[1]!.state.y).toBe(19) // older (#1) -> label "s"

    const ctx = await createCtx({ width: 100 })
    const rowsA = await overlays[0]!.render(ctx)
    const rowsS = await overlays[1]!.render(ctx)
    const badgeA = stripAnsi(rowsA.join("\n"))
    const badgeS = stripAnsi(rowsS.join("\n"))
    expect(badgeA).toContain("a")
    expect(badgeS).toContain("s")

    // Pressing "s" selects #1 and cleans up every hint overlay.
    const bar = overlays[2]!
    const keyS = makeKey({ name: "s", text: "s" })
    await bar.emit("key", { key: keyS as never })
    expect(keyS.stop).toHaveBeenCalled()
    expect(selected).toEqual([e1.hint])
    expect(overlays).toHaveLength(0)

    // Re-open and press Enter to open latest (#2).
    openToolHints(app, { onSelect: (entry) => selected.push(entry.hint) })
    expect(overlays).toHaveLength(3)
    await overlays[2]!.emit("key", { key: makeKey({ name: "enter" }) as never })
    expect(selected).toEqual([e1.hint, e2.hint])
    expect(overlays).toHaveLength(0)

    // Re-open and press Ctrl+O to cancel and restore composer focus.
    openToolHints(app, { onSelect: (entry) => selected.push(entry.hint) })
    expect(overlays).toHaveLength(3)
    await overlays[2]!.emit("key", { key: makeKey({ ctrl: true, name: "o" }) as never })
    expect(overlays).toHaveLength(0)
    expect(focusComposer).toHaveBeenCalledTimes(1)
  })

  test("supports / fallback to list and Ctrl+O uses hints when tools are visible", async () => {
    const history = new ToolHistory()
    addTool(history, 1, "pwd", "/tmp")

    const overlays: Overlay[] = []
    const pick = vi.fn(async (opts: { items: { entry: { hint: number } }[] }) => opts.items[0])

    const app = {
      composer: { input: { focus: vi.fn() } },
      notify: vi.fn(),
      pick,
      renderer: {
        overlay: {
          open: (create: () => Overlay) => {
            const node = create().show()
            overlays.push(node)
            return node
          },
          remove: (node: Overlay) => {
            const idx = overlays.indexOf(node)
            if (idx !== -1) overlays.splice(idx, 1)
          },
        },
        stream: {
          liveHeight: 10,
          rows: ["│ bash(pwd) #1"],
        },
        terminal: { cols: 80, rows: 15 },
      },
      toolHistory: history,
      yank: vi.fn(),
    } as unknown as App

    const actions = appActions({ app })
    await actions["tool.inspect"].fn!({ args: {} } as never)
    // Hints opened instead of picker
    expect(pick).not.toHaveBeenCalled()
    expect(overlays).toHaveLength(2)

    // Pressing "/" switches cleanly to full picker
    const bar = overlays[1]!
    await bar.emit("key", { key: makeKey({ name: "/", text: "/" }) as never })
    expect(pick).toHaveBeenCalledTimes(1)
  })
})

describe("toolViewerOverlay prev/next navigation", () => {
  test("steps between older and newer tools with [ and ]", async () => {
    const history = new ToolHistory()
    const e1 = addTool(history, 1, "echo first", "FIRST_OUT")
    const e2 = addTool(history, 2, "echo second", "SECOND_OUT")

    const ctx = await createCtx({ width: 100 })
    const viewer = toolViewerOverlay(e2, { history, maxBodyRows: 8 }).show()

    const run = (id: string) => {
      const action = viewer.actions?.[id]
      if (!action) throw new Error(`Missing action ${id}`)
      if (typeof action === "function") action({} as never)
      else action.fn({} as never)
    }

    const initialRows = await viewer.render(ctx)
    expect(stripAnsi(initialRows.join("\n"))).toContain("SECOND_OUT")
    run("tool-viewer.prev")
    const prevRows = await viewer.render(ctx)
    const prevRender = stripAnsi(prevRows.join("\n"))
    expect(prevRender).toContain(`#${e1.hint}`)
    expect(prevRender).toContain("FIRST_OUT")

    run("tool-viewer.next")
    const nextRows = await viewer.render(ctx)
    const nextRender = stripAnsi(nextRows.join("\n"))
    expect(nextRender).toContain(`#${e2.hint}`)
    expect(nextRender).toContain("SECOND_OUT")
  })
})

describe("real Renderer E2E for tool hints", () => {
  test("renders live stream toolCall #N hints, overlays labels, and opens viewer on keypress", async () => {
    const chunks: string[] = []
    const stdout = {
      columns: 100,
      isTTY: true,
      rows: 24,
      write: (s: string) => {
        chunks.push(s)
        return true
      },
    }
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      pause: () => {},
      resume: () => {},
      setRawMode: () => {},
    })

    const renderer = await createRenderer({
      altScreen: true,
      fixedFooterHeight: 3,
      hookSignals: false,
      stdin,
      stdout,
    })

    try {
      renderer.start()
      const history = new ToolHistory()
      const e1 = addTool(history, 1, "echo alpha", "ALPHA_FULL_OUTPUT")
      const e2 = addTool(history, 2, "echo beta", "BETA_FULL_OUTPUT")

      const widgets = new WidgetCollection()
      renderer.stream.append(() => toolCall(e1.view, widgets))
      renderer.stream.append(() => toolCall(e2.view, widgets))
      await renderer.render()

      const app = {
        composer: { input: { focus: vi.fn() } },
        notify: vi.fn(),
        pick: vi.fn(),
        renderer,
        toolHistory: history,
        yank: vi.fn(),
      } as unknown as App

      expect(openToolHints(app)).toBe(true)
      chunks.length = 0
      await renderer.render()

      // 2 hint badges + 1 control bar should be active on the real OverlaySurface.
      expect(renderer.overlay.active).toHaveLength(3)
      const hintFrame = stripAnsi(chunks.join(""))
      expect(hintFrame).toContain("Tool hints (2)")

      // Feed real raw keypress "s" (older tool #1) through stdin -> InputRouter -> bar overlay.
      chunks.length = 0
      stdin.emit("data", Buffer.from("s"))
      await renderer.render()

      // Hint overlays should close and the toolViewerOverlay for #1 should now be open and rendered.
      expect(renderer.overlay.active).toHaveLength(1)
      const viewerFrame = stripAnsi(chunks.join(""))
      expect(viewerFrame).toContain("#1")
      expect(viewerFrame).toContain("ALPHA_FULL_OUTPUT")
    } finally {
      renderer.stop()
    }
  })

  test("Esc and Ctrl+C through real InputRouter clean up ALL hint badges and restore composer focus", async () => {
    const chunks: string[] = []
    const stdout = {
      columns: 100,
      isTTY: true,
      rows: 24,
      write: (s: string) => {
        chunks.push(s)
        return true
      },
    }
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      pause: () => {},
      resume: () => {},
      setRawMode: () => {},
    })

    const renderer = await createRenderer({
      altScreen: true,
      fixedFooterHeight: 3,
      hookSignals: false,
      stdin,
      stdout,
    })

    try {
      renderer.start()
      const history = new ToolHistory()
      const e1 = addTool(history, 1, "echo alpha", "ALPHA")
      const e2 = addTool(history, 2, "echo beta", "BETA")
      const widgets = new WidgetCollection()
      renderer.stream.append(() => toolCall(e1.view, widgets))
      renderer.stream.append(() => toolCall(e2.view, widgets))
      await renderer.render()

      const focusComposer = vi.fn()
      const app = {
        composer: { input: { focus: focusComposer } },
        notify: vi.fn(),
        pick: vi.fn(),
        renderer,
        toolHistory: history,
        yank: vi.fn(),
      } as unknown as App

      // 1) Press Esc via real InputRouter (Phase 1 overlay.close must clean up bar AND all badges)
      expect(openToolHints(app)).toBe(true)
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(3)

      chunks.length = 0
      renderer.input.dispatch({
        event: { alt: false, ctrl: false, meta: false, name: "esc", shift: false },
        type: "key",
      })
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(0)
      expect(renderer.overlay.nodes).toHaveLength(0)
      expect(focusComposer).toHaveBeenCalledTimes(1)

      // 2) Press Ctrl+C via real InputRouter
      expect(openToolHints(app)).toBe(true)
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(3)

      renderer.input.dispatch({
        event: { alt: false, ctrl: true, meta: false, name: "c", shift: false },
        type: "key",
      })
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(0)
      expect(renderer.overlay.nodes).toHaveLength(0)
      expect(focusComposer).toHaveBeenCalledTimes(2)

      // 3) Blur (e.g. another overlay/permission modal steals focus) cleans up orphaned badges
      expect(openToolHints(app)).toBe(true)
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(3)

      const { overlay } = await import("@zaly/tui/widgets/overlay")
      const { text } = await import("@zaly/tui/widgets/text")
      const modal = renderer.overlay.open(() =>
        overlay({ width: 20, x: 1, y: 1, zIndex: 99 }, text("Modal")).focus()
      )
      await renderer.render()
      expect(renderer.overlay.active).toEqual([modal])
      renderer.overlay.remove(modal)
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(0)

      // 4) Re-invoking openToolHints while active toggles/closes instead of stacking duplicate badges
      expect(openToolHints(app)).toBe(true)
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(3)
      expect(openToolHints(app)).toBe(true)
      await renderer.render()
      expect(renderer.overlay.active).toHaveLength(0)
    } finally {
      renderer.stop()
    }
  })
})
