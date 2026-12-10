import type { AgentContextEvents, AgentEvents } from "@zaly/agent"
import type { SessionEvents } from "@zaly/agent/session"
import type { ToolCallPart } from "@zaly/ai"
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
import { ToolView } from "../src/app/widgets/tool.ts"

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
  expect(firstRender).toContain("● bash(")
  expect(firstRender).toContain("#1")
  expect(firstRender).toContain("Long output")
  expect(firstRender).toContain("❯ seq 1 25")
  expect(firstRender).not.toContain("[ok]")
  expect(firstRender).not.toContain("$ seq 1 25")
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
  expect(topRender).toContain("❯ seq 1 25")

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

test("toolViewerOverlay renders native Zaly widgets for read, edit, write, grep, error, and running states", async () => {
  const history = new ToolHistory()
  const ctx = await createCtx({ width: 110 })

  const add = (hint: number, call: ToolCallPart, result?: ToolView["result"]) => {
    const view = new ToolView({
      call,
      collapsed: true,
      cwd: "/tmp",
      hint,
      result,
    })
    return history.attach(hint, view)
  }

  const renderPlain = async (node: Node) => {
    const rows = await node.render(ctx)
    return stripAnsi(rows.join("\n"))
  }

  // 1) read: numbered lines without the 5-line stream preview cap and without raw JSON params
  const readEntry = add(
    1,
    {
      id: "r1",
      name: "read",
      params: { limit: 12, offset: 10, path: "src/app.ts" },
      type: "tool-call",
    },
    {
      content: Array.from({ length: 12 }, (_, i) => `const line${i + 10} = ${i + 10}`).join("\n"),
      meta: { full: false, kind: "read", limit: 12, offset: 10, path: "src/app.ts" },
    }
  )
  const readViewer = toolViewerOverlay(readEntry, { history, maxBodyRows: 20 }).show()
  const readOut = await renderPlain(readViewer)
  expect(readOut).toContain('● read("src/app.ts") 10–21 #1')
  expect(readOut).toContain("10 │ const line10 = 10")
  expect(readOut).toContain("21 │ const line21 = 21")
  expect(readOut).not.toContain('"offset": 10')
  expect(readOut).not.toContain("more line")

  // 2) edit: unified diff with line numbers and +/- hunks (not raw "Edited" text)
  const editEntry = add(
    2,
    {
      id: "e1",
      name: "edit",
      params: { description: "Switch viewer canvas", path: "src/app.ts" },
      type: "tool-call",
    },
    {
      content: "Edited",
      meta: {
        content: "const bg = 'canvas'\n",
        original: "const bg = 'overlay'\n",
        path: "src/app.ts",
      },
    }
  )
  const editViewer = toolViewerOverlay(editEntry, { history, maxBodyRows: 20 }).show()
  const editOut = await renderPlain(editViewer)
  expect(editOut).toContain('● edit("src/app.ts") #2')
  expect(editOut).toContain("Switch viewer canvas")
  expect(editOut).toContain("- const bg = 'overlay'")
  expect(editOut).toContain("+ const bg = 'canvas'")
  expect(editOut).not.toContain('"path":')

  // 3) write: unified diff for new file (not raw escaped JSON params)
  const writeEntry = add(
    3,
    {
      id: "w1",
      name: "write",
      params: { content: "export const ok = true\n", path: "src/new.ts" },
      type: "tool-call",
    },
    {
      content: "Wrote 1 line",
      meta: { original: "", path: "src/new.ts" },
    }
  )
  const writeViewer = toolViewerOverlay(writeEntry, { history, maxBodyRows: 20 }).show()
  const writeOut = await renderPlain(writeViewer)
  expect(writeOut).toContain('● write("src/new.ts") #3')
  expect(writeOut).toContain("+ export const ok = true")
  expect(writeOut).not.toContain('"content":')

  // 4) grep: ❯ grep command + full matches
  const grepEntry = add(
    4,
    {
      id: "g1",
      name: "grep",
      params: { glob: "*.ts", paths: ["src"], pattern: "needle" },
      type: "tool-call",
    },
    {
      content: Array.from({ length: 14 }, (_, i) => `src/f${i + 1}.ts:1:needle`).join("\n"),
    }
  )
  const grepViewer = toolViewerOverlay(grepEntry, { history, maxBodyRows: 20 }).show()
  const grepOut = await renderPlain(grepViewer)
  expect(grepOut).toContain("❯ grep needle src")
  expect(grepOut).toContain("src/f1.ts:1:needle")
  expect(grepOut).toContain("src/f14.ts:1:needle")

  // 5) bash error: shows command + Zaly error log (no plain "[error]" / "ERROR:")
  const errEntry = add(
    5,
    {
      id: "b-err",
      name: "bash",
      params: { command: "bun run check", description: "Typecheck" },
      type: "tool-call",
    },
    {
      content: "exit 1",
      error: { code: "TOOL_ERROR", message: "TS2322: mismatch" },
      isError: true,
    }
  )
  const errViewer = toolViewerOverlay(errEntry, { history, maxBodyRows: 20 }).show()
  const errOut = await renderPlain(errViewer)
  expect(errOut).toContain("❯ bun run check")
  expect(errOut).toContain("TS2322: mismatch")
  expect(errOut).not.toContain("[error]")

  // 6) running tool + history position badge (6/6) + stepping back with [
  const runEntry = add(6, {
    id: "b-run",
    name: "bash",
    params: { command: "sleep 30" },
    type: "tool-call",
  })
  const runViewer = toolViewerOverlay(runEntry, { history, maxBodyRows: 20 }).show()
  const runOut = await renderPlain(runViewer)
  expect(runOut).toContain("6/6")
  expect(runOut).toContain("❯ sleep 30")
  expect(runOut).toContain("Running…")

  const prevAction = runViewer.actions?.["tool-viewer.prev"]
  if (!prevAction || typeof prevAction === "function") throw new Error("Missing prev action")
  prevAction.fn({} as never)
  const steppedOut = await renderPlain(runViewer)
  expect(steppedOut).toContain("5/6")
  expect(steppedOut).toContain("TS2322: mismatch")
})

test("toolViewerOverlay trims body rows when a long description wraps past 2 header lines", async () => {
  const history = new ToolHistory()
  const view = new ToolView({
    call: {
      id: "wrap-desc",
      name: "bash",
      params: {
        command: "seq 1 40",
        description: "Very long description ".repeat(12).trim(),
      },
      type: "tool-call",
    },
    collapsed: true,
    cwd: "/tmp",
    hint: 1,
    result: { content: Array.from({ length: 40 }, (_, i) => `item-${i + 1}`).join("\n") },
  })
  const entry = history.attach(1, view)
  const maxBodyRows = computeToolViewerBodyRows(24) // 15 -> max overlay height = 21
  const viewer = toolViewerOverlay(entry, { maxBodyRows }).show()
  const rows = await viewer.render(await createCtx({ width: 80 }))
  expect(rows.length).toBeLessThanOrEqual(21)
})
