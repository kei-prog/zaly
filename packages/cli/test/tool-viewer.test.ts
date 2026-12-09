import type { AgentContextEvents, AgentEvents } from "@zaly/agent"
import type { SessionEvents } from "@zaly/agent/session"
import type { Node } from "@zaly/tui"
import type { App } from "../src/app/app.ts"

import { defaultSettings } from "@zaly/config"
import { WidgetCollection } from "@zaly/plugin/widgets"
import { Emitter } from "@zaly/shared"
import { stringWidth, stripAnsi } from "@zaly/shared/ansi"
import { createCtx } from "@zaly/tui"
import { afterEach, expect, test, vi } from "vitest"
import { appActions } from "../src/app/actions.ts"
import { attachStream } from "../src/app/stream.ts"
import {
  formatToolEntryDesc,
  formatToolEntryLabel,
  formatToolEntryText,
  parseToolHint,
  ToolHistory,
} from "../src/app/tool-history.ts"
import {
  computeToolViewerBodyRows,
  openToolViewer,
  toolViewerOverlay,
} from "../src/app/widgets/tool-viewer.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) fn()
  vi.restoreAllMocks()
})

test("defaultSettings collapses bash, read, grep, and find while keeping edit/write expanded", () => {
  expect(defaultSettings.ui.collapsedTools).toContain("bash")
  expect(defaultSettings.ui.collapsedTools).toContain("read")
  expect(defaultSettings.ui.collapsedTools).toContain("grep")
  expect(defaultSettings.ui.collapsedTools).toContain("find")
  expect(defaultSettings.ui.collapsedTools).not.toContain("edit")
  expect(defaultSettings.ui.collapsedTools).not.toContain("write")
})

test("parseToolHint accepts plain numbers and #N notation and rejects invalid values", () => {
  expect(parseToolHint("3")).toBe(3)
  expect(parseToolHint("#12")).toBe(12)
  expect(parseToolHint(" #7 ")).toBe(7)
  expect(parseToolHint("0")).toBeUndefined()
  expect(parseToolHint("-1")).toBeUndefined()
  expect(parseToolHint("abc")).toBeUndefined()
  expect(parseToolHint("")).toBeUndefined()
})

test("AgentStream renders #N hints, collapses bash output by default, keeps errors visible, and registers ToolHistory", async () => {
  const nodes: Node[] = []
  const history = new ToolHistory()
  const ctx = await createCtx({ width: 120 })
  const agent = Object.assign(new Emitter<AgentEvents>(), {
    ctx: Object.assign(new Emitter<AgentContextEvents>(), { cwd: "/tmp" }),
    session: new Emitter<SessionEvents>(),
  })
  const app = {
    $: { ui: { collapsedTools: [...defaultSettings.ui.collapsedTools], reasoning: true } },
    agent,
    ctx: { widgets: new WidgetCollection() },
    renderer: {
      stream: {
        append: (create: () => Node) => {
          const node = create()
          nodes.push(node)
          return node
        },
      },
    },
    toolHistory: history,
  } as unknown as App

  const stream = attachStream(app)
  cleanups.push(() => stream.reset())

  const okCall = {
    id: "c1",
    name: "bash",
    params: { command: "echo hello && seq 1 30", description: "Run sample command" },
    type: "tool-call" as const,
  }
  await agent.emit("tool-calls", { calls: [okCall] })
  await agent.emit("tool-result", {
    call: okCall,
    result: { content: Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n") },
  })

  const errCall = {
    id: "c2",
    name: "bash",
    params: { command: "false", description: "Failing command" },
    type: "tool-call" as const,
  }
  await agent.emit("tool-calls", { calls: [errCall] })
  await agent.emit("tool-result", {
    call: errCall,
    result: {
      content: "boom",
      error: { code: "TOOL_ERROR", message: "exit code 1: boom" },
      isError: true,
    },
  })

  const rows = await Promise.all(nodes.map((n) => n.render(ctx)))
  const rendered = stripAnsi(rows.flat().join("\n"))

  // #1 bash call is collapsed (header + #1 hint + description visible, body hidden)
  expect(rendered).toContain("#1")
  expect(rendered).toContain("Run sample command")
  expect(rendered).not.toContain("line-1")

  // #2 bash error stays visible even though bash is in collapsedTools
  expect(rendered).toContain("#2")
  expect(rendered).toContain("exit code 1: boom")

  // ToolHistory captured both entries newest-first
  expect(history.size).toBe(2)
  expect(history.list().map((e) => e.hint)).toEqual([2, 1])

  const entry1 = history.get(1)!
  expect(formatToolEntryLabel(entry1)).toContain("#1 bash(")
  expect(formatToolEntryDesc(entry1)).toBe("Run sample command")
  expect(formatToolEntryText(entry1)).toContain("$ echo hello && seq 1 30")
  expect(formatToolEntryText(entry1)).toContain("line-30")
})

test("toolViewerOverlay renders untruncated output, supports scrolling, and copies full text", async () => {
  const history = new ToolHistory()
  const ctx = await createCtx({ width: 100 })
  const agent = Object.assign(new Emitter<AgentEvents>(), {
    ctx: Object.assign(new Emitter<AgentContextEvents>(), { cwd: "/tmp" }),
    session: new Emitter<SessionEvents>(),
  })
  const app = {
    $: { ui: { collapsedTools: ["bash"], reasoning: true } },
    agent,
    ctx: { widgets: new WidgetCollection() },
    renderer: {
      stream: {
        append: (create: () => Node) => create(),
      },
    },
    toolHistory: history,
  } as unknown as App

  const stream = attachStream(app)
  cleanups.push(() => stream.reset())

  const call = {
    id: "c-long",
    name: "bash",
    params: { command: "seq 1 25", description: "Long output" },
    type: "tool-call" as const,
  }
  await agent.emit("tool-calls", { calls: [call] })
  await agent.emit("tool-result", {
    call,
    result: { content: Array.from({ length: 25 }, (_, i) => `row-${i + 1}`).join("\n") },
  })

  const entry = history.get(1)!
  let copied = ""
  const viewer = toolViewerOverlay(entry, {
    maxBodyRows: 6,
    onCopy: (text) => {
      copied = text
    },
  }).show()

  const runAction = (id: string) => {
    const action = viewer.actions?.[id]
    if (!action) throw new Error(`Missing action ${id}`)
    if (typeof action === "function") action({} as never)
    else action.fn({} as never)
  }

  const firstRows = await viewer.render(ctx)
  const firstRender = stripAnsi(firstRows.join("\n"))
  expect(firstRender).toContain("#1")
  expect(firstRender).toContain("Long output")
  expect(firstRender).toContain("$ seq 1 25")
  expect(firstRender).toContain("row-1")
  expect(firstRender).not.toContain("row-25")

  // Jump to bottom via action and verify untruncated tail is shown
  runAction("tool-viewer.bottom")
  const bottomRows = await viewer.render(ctx)
  const bottomRender = stripAnsi(bottomRows.join("\n"))
  expect(bottomRender).toContain("row-25")

  // Jump back to top
  runAction("tool-viewer.top")
  const topRows = await viewer.render(ctx)
  const topRender = stripAnsi(topRows.join("\n"))
  expect(topRender).toContain("$ seq 1 25")

  // Copy full text
  runAction("tool-viewer.copy")
  expect(copied).toContain("$ seq 1 25")
  expect(copied).toContain("row-25")
})

test("/tool action opens overlay directly by #N hint or via picker when omitted", async () => {
  const history = new ToolHistory()
  const agent = Object.assign(new Emitter<AgentEvents>(), {
    ctx: Object.assign(new Emitter<AgentContextEvents>(), { cwd: "/tmp" }),
    session: new Emitter<SessionEvents>(),
  })
  const opened: Node[] = []
  const focused = vi.fn()
  const pick = vi.fn(async (opts: { items: { entry: { hint: number } }[] }) => opts.items[0])
  const notify = vi.fn()

  const app = {
    $: { ui: { collapsedTools: ["bash"], reasoning: true } },
    agent,
    composer: { input: { focus: focused } },
    ctx: { widgets: new WidgetCollection() },
    notify,
    pick,
    renderer: {
      overlay: {
        open: (create: () => Node) => {
          const node = create().show()
          opened.push(node)
          return node
        },
      },
      stream: {
        append: (create: () => Node) => create(),
      },
      terminal: { mouse: false, rows: 40 },
    },
    toolHistory: history,
    yank: vi.fn(),
  } as unknown as App

  const stream = attachStream(app)
  cleanups.push(() => stream.reset())

  const call = {
    id: "c-act",
    name: "bash",
    params: { command: "echo hi", description: "Say hi" },
    type: "tool-call" as const,
  }
  await agent.emit("tool-calls", { calls: [call] })
  await agent.emit("tool-result", { call, result: { content: "hi\n" } })

  const actions = appActions({ app })
  expect(actions["tool.inspect"].keys).toEqual(["ctrl-o"])
  const inspectFn = actions["tool.inspect"].fn
  if (!inspectFn) throw new Error("Missing tool.inspect handler")

  // Direct hint `/tool #1`
  await inspectFn({ args: { id: "#1" } } as never)
  expect(opened).toHaveLength(1)
  expect(pick).not.toHaveBeenCalled()

  // No argument `/tool` -> picker -> opens picked item
  await inspectFn({ args: {} } as never)
  expect(pick).toHaveBeenCalledTimes(1)
  expect(opened).toHaveLength(2)

  // Missing hint warns gracefully
  await inspectFn({ args: { id: "99" } } as never)
  expect(notify).toHaveBeenCalledWith(expect.stringContaining("#99"), { level: "warn" })
})

test("toolViewerOverlay scales to 94% width and ~90% terminal height while preserving margins", async () => {
  expect(computeToolViewerBodyRows(24)).toBe(15)
  expect(computeToolViewerBodyRows(40)).toBe(30)
  expect(computeToolViewerBodyRows(50)).toBe(39)

  const history = new ToolHistory()
  const agent = Object.assign(new Emitter<AgentEvents>(), {
    ctx: Object.assign(new Emitter<AgentContextEvents>(), { cwd: "/tmp" }),
    session: new Emitter<SessionEvents>(),
  })
  const terminal = { cols: 200, mouse: false, rows: 50 }
  const opened: Node[] = []
  const app = {
    $: { ui: { collapsedTools: ["bash"], reasoning: true } },
    agent,
    composer: { input: { focus: vi.fn() } },
    ctx: { widgets: new WidgetCollection() },
    renderer: {
      overlay: {
        open: (create: () => Node) => {
          const node = create().show()
          opened.push(node)
          return node
        },
      },
      stream: {
        append: (create: () => Node) => create(),
      },
      terminal,
    },
    toolHistory: history,
    yank: vi.fn(),
  } as unknown as App

  const stream = attachStream(app)
  cleanups.push(() => stream.reset())

  const call = {
    id: "c-wide",
    name: "bash",
    params: { command: "seq 1 100", description: "Wide & tall output" },
    type: "tool-call" as const,
  }
  await agent.emit("tool-calls", { calls: [call] })
  await agent.emit("tool-result", {
    call,
    result: { content: Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join("\n") },
  })

  const viewer = openToolViewer(app, history.get(1)!)
  const wideRows = await viewer.render(await createCtx({ width: 200 }))
  const wideWidth = Math.max(...wideRows.map((r) => stringWidth(r)))
  expect(wideWidth).toBe(188) // 94% of 200 cols (no 110-col cap)
  expect(wideRows.length).toBe(45) // 39 body rows + 6 chrome rows (90% of 50 rows)

  // Resizing terminal dynamically updates body height on next render
  terminal.rows = 30
  const resizedRows = await viewer.render(await createCtx({ width: 100 }))
  const resizedWidth = Math.max(...resizedRows.map((r) => stringWidth(r)))
  expect(resizedWidth).toBe(94) // 94% of 100 cols
  expect(resizedRows.length).toBe(27) // 21 body rows + 6 chrome rows (90% of 30 rows)
})
