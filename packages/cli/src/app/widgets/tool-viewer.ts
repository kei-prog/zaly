import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { App } from "../app.ts"
import type { ToolHistory, ToolHistoryEntry } from "../tool-history.ts"

import { memo, signal } from "@zaly/tui"
import { formatText } from "@zaly/tui/text"
import { box } from "@zaly/tui/widgets/box"
import { divider } from "@zaly/tui/widgets/divider"
import { overlay } from "@zaly/tui/widgets/overlay"
import { text } from "@zaly/tui/widgets/text"
import { formatToolEntryText, toolEntryStatus } from "../tool-history.ts"

export type ToolViewerOpts = {
  history?: ToolHistory
  maxBodyRows?: number
  onCopy?: (content: string) => void | Promise<void>
}

/**
 * Scrollable overlay that displays the full command/arguments and untruncated
 * output of a recorded `#N` tool call.
 */
export function toolViewerOverlay(
  initialEntry: ToolHistoryEntry,
  opts: ToolViewerOpts = {}
): Overlay {
  const current = signal<ToolHistoryEntry>(initialEntry)
  const offset = signal(0)
  const fullText = memo(() => formatToolEntryText(current.get()))
  const status = memo(() => toolEntryStatus(current.get()))
  const maxBodyRows = () => Math.max(4, opts.maxBodyRows ?? 22)

  let lastMaxOffset = 0
  const clamp = (value: number) => Math.max(0, Math.min(value, lastMaxOffset))
  const scrollBy = (delta: number) => offset.set((prev) => clamp(prev + delta))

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

  const header = text(({ style }) => {
    const entry = current.get()
    const st = status()
    let badge = style.success("[ok]")
    if (st === "error") badge = style.error("[error]")
    else if (st === "running") badge = style.info("[running]")
    const desc = entry.view.desc ? ` ${style.dim(`— ${entry.view.desc}`)}` : ""
    return `${style.primary.bold(`#${entry.hint}`)} ${style.bold(entry.view.name)} ${badge}${desc}`
  })

  const body = text((ctx) => {
    const contentWidth = Math.max(20, ctx.width)
    const wrapped = formatText(fullText(), { width: contentWidth, wrap: "word" })
    const rows = maxBodyRows()
    lastMaxOffset = Math.max(0, wrapped.length - rows)
    const start = clamp(offset.get())
    if (start !== offset.get()) offset.set(start)
    const slice = wrapped.slice(start, start + rows)
    return slice.join("\n")
  })

  const footer = text((ctx) => {
    const contentWidth = Math.max(20, ctx.width)
    const total = formatText(fullText(), { width: contentWidth, wrap: "word" }).length
    const rows = maxBodyRows()
    const start = Math.min(offset.get(), Math.max(0, total - rows))
    const end = Math.min(total, start + rows)
    const range = total === 0 ? "0/0" : `${start + 1}-${end}/${total}`
    const navHint = opts.history ? " · [/] prev/next" : ""
    const hint = `j/k scroll · Ctrl-D/U page · g/G top/end${navHint} · y copy · q/Esc close`
    return `${ctx.style.muted(`Lines ${range}`)}  ${ctx.style.dim(hint)}`
  })

  const node = overlay(
    {
      border: "rounded",
      borderTitle: memo(() => `#${current.get().hint} ${current.get().view.name}`),
      borderTitleAlign: "left",
      borderTitleStyle: "accent",
      horizontalAnchor: "center",
      maxWidth: "92%",
      padding: [0, 1],
      style: "overlay",
      verticalAnchor: "center",
      width: 110,
      x: 0.5,
      y: 0.5,
    },
    box(
      { flexDirection: "column", width: "fill" },
      header,
      divider({ style: "border" }),
      body,
      divider({ style: "border" }),
      footer
    )
  )

  const close = () => {
    node.ctx?.overlay.remove(node)
  }

  return node
    .withActions({
      "tool-viewer.bottom": {
        desc: "Jump to bottom",
        fn: () => offset.set(lastMaxOffset),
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
          void opts.onCopy?.(fullText())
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
        fn: () => scrollBy(Math.max(1, Math.floor(maxBodyRows() / 2))),
        keys: ["ctrl-d", "pagedown", "space"],
      },
      "tool-viewer.page-up": {
        desc: "Page up",
        fn: () => scrollBy(-Math.max(1, Math.floor(maxBodyRows() / 2))),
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
  const terminalRows = app.renderer.terminal.rows || 30
  const maxBodyRows = Math.max(6, Math.floor(terminalRows * 0.65) - 6)
  const node = app.renderer.overlay.open(() =>
    toolViewerOverlay(entry, {
      history: app.toolHistory,
      maxBodyRows,
      onCopy: (content) => app.yank(content),
    })
  )
  node.once("close", () => {
    app.composer.input.focus()
  })
  return node
}
