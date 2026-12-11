import type { BashTool } from "@zaly/agent"
import type { ToolProps } from "@zaly/plugin"
import type { WidgetCollection } from "@zaly/plugin/widgets"
import type { Node, RenderCtx, State } from "@zaly/tui"
import type { BoxStyle } from "@zaly/tui/widgets/box"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { App } from "../app.ts"
import type { ToolHistory, ToolHistoryEntry } from "../tool-history.ts"
import type { ToolView } from "./tool.ts"

import { truncateAnsi } from "@zaly/shared/ansi"
import { memo, signal } from "@zaly/tui"
import { Box, box } from "@zaly/tui/widgets/box"
import { divider } from "@zaly/tui/widgets/divider"
import { each } from "@zaly/tui/widgets/each"
import { log } from "@zaly/tui/widgets/log"
import { overlay } from "@zaly/tui/widgets/overlay"
import { show } from "@zaly/tui/widgets/show"
import { spinner } from "@zaly/tui/widgets/spinner"
import { text } from "@zaly/tui/widgets/text"
import { widget } from "@zaly/tui/widgets/widget"
import { formatToolEntryText } from "../tool-history.ts"
import { bashCommandBox } from "./tools/bash.ts"
import { toolRenderer } from "./tools/registry.ts"

export type ToolViewerOpts = {
  history?: ToolHistory
  maxBodyRows?: number | (() => number)
  onCopy?: (content: string) => void | Promise<void>
  widgets?: WidgetCollection
}

const TOOL_VIEWER_CHROME_ROWS = 6
const TOOL_VIEWER_MIN_VERTICAL_MARGIN = 2

/**
 * Compute maximum body rows for the tool viewer overlay (~90% of terminal height
 * while always preserving top/bottom margin so row 0 scrollback is untouched).
 */
export function computeToolViewerBodyRows(terminalRows: number): number {
  const rows = terminalRows > 0 ? terminalRows : 30
  const maxOverlayRows = Math.min(rows - TOOL_VIEWER_MIN_VERTICAL_MARGIN, Math.floor(rows * 0.9))
  return Math.max(4, maxOverlayRows - TOOL_VIEWER_CHROME_ROWS)
}

function isShellTool(name: string): boolean {
  return name === "bash" || name === "find" || name === "grep"
}

function toolStatusColor(view: Readonly<ToolView>): "error" | "info" | "success" | "warn" {
  const backgrounded = view.toolResult?.partial === true && view.task?.status !== "done"
  if (view.result?.isError) return "error"
  if (backgrounded) return "warn"
  if (view.result === undefined) return "info"
  if (view.result.partial) return "info"
  return "success"
}

/**
 * Render the header of a tool call identically to Zaly's stream `toolCall`
 * widget: status bullet/spinner + native `renderer.call(props)` + `#N` hint +
 * optional dimmed description directly beneath.
 */
const buildToolHeader = widget((entry: ToolHistoryEntry, widgets?: WidgetCollection) => {
  const { view } = entry
  const props = view.attach()
  const base = toolRenderer(view.name)
  const custom = widgets?.get("tool", { kind: view.name })
  const call = custom?.call ?? base.call
  const color = memo(() => toolStatusColor(view))
  const pending = memo(() => view.pending)

  return box(
    { flexDirection: "row", width: "fill" },
    show({
      children: () =>
        spinner({
          color,
          frames: "circle",
          running: pending,
        }),
      fallback: () =>
        text(({ style }) => style.add(color())("●"), {
          flexShrink: 0,
          width: 1,
          wrap: "none",
        }),
      when: pending,
    }),
    box(
      { flexDirection: "column", flexGrow: 1, padding: [0, 0, 0, 1], width: "fill" },
      box(
        { flexDirection: "row", gap: 1, width: "fill" },
        widget(call)(props),
        text(({ style }) => style.muted(`#${entry.hint}`), {
          flexShrink: 0,
          wrap: "none",
        })
      ),
      show({
        children: () => text(({ style }) => style.dim(view.desc)),
        when: memo(() => view.desc),
      })
    )
  )
})

/**
 * Render the untruncated tool body using Zaly's native per-tool renderer
 * (`bash`, `read`, `edit`, `write`, `fetch`, `grep`, `find`, `search`,
 * `session_search`, `skill`, `task_list`, and custom/default renderers),
 * indented to align with the `bubble` header column above it.
 */
const buildToolBody = widget((entry: ToolHistoryEntry, widgets?: WidgetCollection) => {
  const { view } = entry
  const props = view.attach()
  const base = toolRenderer(view.name)
  const custom = widgets?.get("tool", { kind: view.name })
  const backgrounded = memo(() => view.toolResult?.partial === true && view.task?.status !== "done")
  const isError = memo(() => view.result?.isError ?? false)
  const showResult = memo(() => view.result !== undefined && !isError())
  const isRunning = memo(() => view.result === undefined)
  const shell = isShellTool(view.name)

  return box(
    { flexDirection: "column", padding: [0, 0, 0, 2], width: "fill" },
    show(
      {
        children: () => {
          const errLog = log({
            content: memo(() => view.result?.error?.message ?? "Unknown error"),
            cwd: view.cwd,
            level: "error",
          })
          if (!shell) return errLog
          return box(
            { flexDirection: "column", gap: 1, width: "fill" },
            bashCommandBox(props as Readonly<ToolProps<BashTool>>),
            errLog
          )
        },
        when: isError,
      },
      {
        children: () =>
          custom?.result
            ? widget(custom.result)(props)
            : widget((p: Readonly<ToolProps>) => base.result(p, { full: true }))(props),
        when: showResult,
      },
      {
        children: () => {
          const runningLog = log({
            content: "Running…",
            cwd: view.cwd,
            level: "info",
            style: "badge",
            textColor: "muted",
          })
          if (!shell) return runningLog
          return box(
            { flexDirection: "column", gap: 1, width: "fill" },
            bashCommandBox(props as Readonly<ToolProps<BashTool>>),
            runningLog
          )
        },
        when: isRunning,
      },
      {
        children: () =>
          log({
            content: "Continuing in the background…",
            cwd: view.cwd,
            level: "info",
            style: "badge",
            textColor: "muted",
          }),
        when: backgrounded,
      }
    )
  )
})

function renderViewerFooter(
  ctx: RenderCtx,
  info: {
    end: number
    hasHistory: boolean
    start: number
    total: number
    width: number
  }
): string {
  const s = ctx.style
  const range = info.total === 0 ? "0/0" : `${info.start + 1}–${info.end}/${info.total}`
  const bo = s.syntaxDelimiter.dim("<")
  const bc = s.syntaxDelimiter.dim(">")
  const hint = (keys: string, label: string) =>
    `${bo}${s.syntaxSpecial.dim(keys)}${bc} ${s.muted(label)}`

  const items = [
    hint("j/k", "scroll"),
    hint("^d/^u", "page"),
    hint("g/G", "top/end"),
    ...(info.hasHistory ? [hint("[/]", "nav")] : []),
    hint("y", "copy"),
    hint("q/esc", "close"),
  ]
  const line = `${s.muted(range)}  ${items.join(s.delim(" • "))}`
  return truncateAnsi(line, Math.max(10, info.width))
}

interface ToolViewerPaneState {
  hasHistory: boolean
  maxBodyRows: () => number
  offset: () => number
}

/**
 * Composite viewer pane that renders the pinned Zaly `toolCall` header,
 * slices the natively-rendered full body into a scrollable viewport (reusing
 * the child node's render cache across scroll ticks), and emits the synchronized
 * divider and footer on the exact same frame.
 */
class ToolViewerPane extends Box<ToolViewerPaneState> {
  readonly #header: Node
  readonly #body: Node
  readonly #divider: Node
  #lastMaxOffset = 0
  #lastPageStep = 1

  constructor(state: State<BoxStyle & ToolViewerPaneState>, header: Node, body: Node, div: Node) {
    super(state, header, body, div)
    this.#header = header
    this.#body = body
    this.#divider = div
  }

  get maxOffset(): number {
    return this.#lastMaxOffset
  }

  get pageStep(): number {
    return this.#lastPageStep
  }

  protected override async _render(ctx: RenderCtx): Promise<string[]> {
    const width = Math.max(10, ctx.width)
    const [headerRows, rawBodyRows, dividerRows] = await Promise.all([
      this.#header.render({ ...ctx, width }),
      this.#body.render({ ...ctx, width }),
      this.#divider.render({ ...ctx, width }),
    ])

    const bodyRows = rawBodyRows.length > 0 ? rawBodyRows : [`  ${ctx.style.quiet("(no output)")}`]

    const configuredRows = Math.max(4, this.state.maxBodyRows())
    // TOOL_VIEWER_CHROME_ROWS reserves 2 rows for the header (call + optional desc).
    // If a long call/desc wraps past 2 rows, trim the body window so the overlay
    // never exceeds the 90% terminal height budget.
    const headerOverflow = Math.max(0, headerRows.length - 2)
    const viewportRows = Math.max(4, configuredRows - headerOverflow)
    const total = bodyRows.length
    const maxOffset = Math.max(0, total - viewportRows)
    this.#lastMaxOffset = maxOffset
    this.#lastPageStep = Math.max(1, Math.floor(viewportRows / 2))

    const requested = this.state.offset()
    const start = Math.max(0, Math.min(requested, maxOffset))
    const visibleBody = bodyRows.slice(start, start + viewportRows)
    const end = Math.min(total, start + visibleBody.length)

    const footerRow = renderViewerFooter(ctx, {
      end,
      hasHistory: this.state.hasHistory,
      start,
      total,
      width,
    })

    return [...headerRows, ...visibleBody, ...dividerRows, footerRow]
  }
}

/**
 * Scrollable overlay that displays a recorded `#N` tool call using Zaly's
 * native per-tool presentation (status bullet, call preview, syntax-highlighted
 * code/bash blocks, unified diffs, markdown, error badges) without preview truncation.
 */
export function toolViewerOverlay(
  initialEntry: ToolHistoryEntry,
  opts: ToolViewerOpts = {}
): Overlay {
  const current = signal<ToolHistoryEntry>(initialEntry)
  const offset = signal(0)
  const fullCopyText = memo(() => formatToolEntryText(current.get()))
  const maxBodyRows = () => {
    const configured =
      typeof opts.maxBodyRows === "function" ? opts.maxBodyRows() : opts.maxBodyRows
    return Math.max(4, configured ?? 22)
  }

  const activeItems = memo(() => [current.get()])
  const headerNode = each({
    children: (entry) => buildToolHeader(entry, opts.widgets),
    items: activeItems,
    key: (entry) => entry.hint,
  })
  const bodyNode = each({
    children: (entry) => buildToolBody(entry, opts.widgets),
    items: activeItems,
    key: (entry) => entry.hint,
  })
  const footerDivider = divider({ style: "border" })

  const pane = new ToolViewerPane(
    {
      hasHistory: opts.history !== undefined,
      maxBodyRows,
      offset: offset.get,
      width: "fill",
    },
    headerNode,
    bodyNode,
    footerDivider
  )

  const clamp = (value: number) => Math.max(0, Math.min(value, pane.maxOffset))
  const scrollBy = (delta: number) =>
    offset.set((prev) => clamp(Math.min(prev, pane.maxOffset) + delta))

  const stepEntry = (delta: -1 | 1) => {
    const history = opts.history
    if (!history) return
    // Chronological order (oldest -> newest) so `[` goes older and `]` goes newer.
    const entries = history.list().toReversed()
    const idx = entries.findIndex((e) => e.hint === current.get().hint)
    if (idx === -1) return
    const nextIdx = idx + delta
    if (nextIdx < 0 || nextIdx >= entries.length) return
    current.set(entries[nextIdx]!)
    offset.set(0)
  }

  const positionTitle = memo(() => {
    const history = opts.history
    if (!history) return ""
    const entries = history.list().toReversed()
    if (entries.length <= 1) return ""
    const idx = entries.findIndex((e) => e.hint === current.get().hint)
    if (idx === -1) return ""
    return `${idx + 1}/${entries.length}`
  })

  const node = overlay(
    {
      border: "rounded",
      borderStyle: "border",
      borderTitle: positionTitle,
      borderTitleAlign: "right",
      borderTitleStyle: "muted",
      horizontalAnchor: "center",
      maxWidth: "94%",
      padding: [0, 1],
      style: { bg: "bg", fg: "fg" },
      verticalAnchor: "center",
      width: "94%",
      x: 0.5,
      y: 0.5,
    },
    pane
  )

  const close = () => {
    node.ctx?.overlay.remove(node)
  }

  return node
    .withActions({
      "tool-viewer.bottom": {
        desc: "Jump to bottom",
        fn: () => offset.set(pane.maxOffset),
        keys: ["shift-g", "end"],
      },
      "tool-viewer.close": {
        desc: "Close tool viewer",
        fn: close,
        keys: ["q", "esc", "ctrl-c", "ctrl-o"],
      },
      "tool-viewer.copy": {
        desc: "Copy tool output",
        fn: () => {
          void opts.onCopy?.(fullCopyText())
        },
        keys: ["y"],
      },
      "tool-viewer.down": {
        desc: "Scroll down",
        fn: () => scrollBy(1),
        keys: ["j", "down"],
      },
      "tool-viewer.next": {
        desc: "Inspect next tool",
        fn: () => stepEntry(1),
        keys: ["]"],
      },
      "tool-viewer.page-down": {
        desc: "Page down",
        fn: () => scrollBy(pane.pageStep),
        keys: ["ctrl-d", "pagedown", "space"],
      },
      "tool-viewer.page-up": {
        desc: "Page up",
        fn: () => scrollBy(-pane.pageStep),
        keys: ["ctrl-u", "pageup"],
      },
      "tool-viewer.prev": {
        desc: "Inspect previous tool",
        fn: () => stepEntry(-1),
        keys: ["["],
      },
      "tool-viewer.top": {
        desc: "Jump to top",
        fn: () => offset.set(0),
        keys: ["g", "home"],
      },
      "tool-viewer.up": {
        desc: "Scroll up",
        fn: () => scrollBy(-1),
        keys: ["k", "up"],
      },
    })
    .focus()
}

export function openToolViewer(app: App, entry: ToolHistoryEntry): Overlay {
  const node = app.renderer.overlay.open(() =>
    toolViewerOverlay(entry, {
      history: app.toolHistory,
      maxBodyRows: () => computeToolViewerBodyRows(app.renderer.terminal.rows || 30),
      onCopy: (content) => app.yank(content),
      widgets: (app.ctx as App["ctx"] | undefined)?.widgets,
    })
  )
  node.once("close", () => {
    app.composer.input.focus()
  })
  return node
}
