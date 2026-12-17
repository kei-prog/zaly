import type { RenderCtx } from "../core/ctx.ts"
import type { Layout } from "../core/state.ts"
import type { RowItem } from "../layout/flex.ts"
import type { MdCallbacks } from "./types.ts"

import { hasAnsi, stringWidth, stripAnsi } from "@zaly/shared/ansi"
import { allocateRow } from "../layout/flex.ts"
import { calcLayout, formatText } from "../layout/text.ts"

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

interface ColumnLayout extends Layout {
  /** Smallest width that still fits any single grapheme in the column (2 for CJK/emoji, 1 for ASCII, 0 if empty). */
  charMin: number
}

type CellAlign = "left" | "center" | "right"

interface TableCell {
  text: string
  align: CellAlign | undefined
}

interface TableState {
  header: TableCell[][]
  body: TableCell[][]
  pending: TableCell[]
  pendingIsHeader: boolean
}

type TableCallbacks = Pick<MdCallbacks, "table" | "tbody" | "td" | "th" | "thead" | "tr">

/**
 * Build the table-related callbacks. They share a closure-local
 * `TableState` accumulator: `th`/`td` push cells, `tr` commits rows into
 * header or body, and `table` runs the final layout + reset. Tables can't
 * nest in markdown, so a single top-level slot is enough.
 */
export function createTableCallbacks(ctx: RenderCtx): TableCallbacks {
  const { style } = ctx
  let state: TableState | undefined
  const begin = (): TableState =>
    (state ??= { body: [], header: [], pending: [], pendingIsHeader: false })

  return {
    table: () => {
      // Children of th/td/tr/thead/tbody are empty strings; all content is
      // in `state`. Format, reset, emit.
      if (state === undefined) return ""
      const out = formatTable(state, ctx)
      state = undefined
      return `${out}\n\n`
    },

    tbody: () => "",

    td: (children, meta) => {
      const t = begin()
      t.pending.push({ align: meta?.align, text: children })
      t.pendingIsHeader = false
      return ""
    },

    th: (children, meta) => {
      const t = begin()
      t.pending.push({ align: meta?.align, text: style.mdTableHeader(children) })
      t.pendingIsHeader = true
      return ""
    },

    thead: () => "",

    tr: () => {
      if (state === undefined || state.pending.length === 0) return ""
      if (state.pendingIsHeader) state.header.push(state.pending)
      else state.body.push(state.pending)
      state.pending = []
      return ""
    },
  }
}

function maxGraphemeWidth(text: string): number {
  const plain = hasAnsi(text) ? stripAnsi(text) : text
  if (plain.length === 0) return 0
  if (!/[^\x00-\x7f]/.test(plain)) return 1
  let max = 0
  for (const { segment } of graphemeSegmenter.segment(plain)) {
    const w = stringWidth(segment)
    if (w > max) max = w
  }
  return max
}

function allocateColumnWidths(cols: readonly ColumnLayout[], available: number): number[] {
  const colCount = cols.length
  if (available <= 0) return cols.map((c) => Math.min(c.width, 1))

  const naturalSum = cols.reduce((s, c) => s + c.width, 0)
  if (naturalSum <= available) return cols.map((c) => c.width)

  const minSum = cols.reduce((s, c) => s + c.minWidth, 0)
  let floors: number[]
  if (minSum <= available) {
    floors = cols.map((c) => c.minWidth)
  } else {
    const hardMins = cols.map((c) => c.charMin)
    const hardSum = hardMins.reduce((s, m) => s + m, 0)
    if (hardSum > available) {
      const unitMins: number[] = cols.map((c) => (c.width > 0 ? 1 : 0))
      const unitSum = unitMins.reduce((s, m) => s + m, 0)
      if (unitSum > available) return unitMins
      floors = unitMins
    } else {
      // Cap oversized word floors at a fair per-column share so one long token
      // (URL, path, identifier) cannot push the table past `ctx.width` or
      // starve sibling columns.
      const fairShare = Math.floor(available / colCount)
      floors = cols.map((c, i) => Math.max(hardMins[i], Math.min(c.minWidth, fairShare)))
      let excess = floors.reduce((s, f) => s + f, 0) - available
      for (let i = colCount - 1; i >= 0 && excess > 0; i--) {
        const room = floors[i] - hardMins[i]
        if (room <= 0) continue
        const take = Math.min(room, excess)
        floors[i] -= take
        excess -= take
      }
    }
  }

  const items: RowItem[] = cols.map((c, i) => ({
    intrinsicMin: floors[i],
    natural: c.width,
  }))
  return allocateRow(items, { contentWidth: available, gap: 0 })
}

function formatTable(state: TableState, ctx: RenderCtx): string {
  const cells = [...state.header, ...state.body]
  if (cells.length === 0) return ""
  const colCount = Math.max(...cells.map((r) => r.length))
  if (colCount <= 0) return ""

  // 1. Calculate natural, word-min, and grapheme-min widths for each column
  const cols: ColumnLayout[] = Array.from({ length: colCount }, () => ({
    charMin: 0,
    minWidth: 0,
    width: 0,
  }))
  for (let c = 0; c < colCount; c++) {
    for (const row of cells) {
      const cell = row[c] as TableCell | undefined
      if (!cell) continue // Safety guard for ragged rows
      const l = calcLayout(cell.text)
      cols[c].width = Math.max(cols[c].width, l.width)
      cols[c].minWidth = Math.max(cols[c].minWidth, l.minWidth)
      cols[c].charMin = Math.max(cols[c].charMin, maxGraphemeWidth(cell.text))
    }
  }
  const chromeWidth = 3 * colCount + 1
  const widths = allocateColumnWidths(cols, ctx.width - chromeWidth)

  // 4. Render output string using the exact final Column Widths
  // Pre-style each piece of chrome once. Each column span on a rule row is
  // `widths[i] + 2` dashes (one cell of padding on each side of the cell).
  const style = ctx.style
  const v = style.mdTable("│")
  const ruleRow = (left: string, mid: string, right: string): string =>
    style.mdTable(left + widths.map((w) => "─".repeat(w + 2)).join(mid) + right)
  const top = ruleRow("┌", "┬", "┐")
  const sep = ruleRow("├", "┼", "┤")
  const bot = ruleRow("└", "┴", "┘")

  const renderRow = (row: TableCell[]): string => {
    const formatted = row.map((cell, c) =>
      formatText(cell.text, { indent: false, width: widths[c], wrapBg: false })
    )
    const rows: string[] = []
    const rowCount = Math.max(...formatted.map((r) => r.length))
    for (let r = 0; r < rowCount; r++) {
      const line: string[] = []
      for (let c = 0; c < colCount; c++) {
        const t = formatted[c]?.[r] ?? ""
        line.push(padCell(t, widths[c], row[c]?.align))
      }
      rows.push(`${v} ${line.join(` ${v} `)} ${v}`)
    }

    return rows.join("\n")
  }

  const lines: string[] = [top]
  for (const row of state.header) lines.push(renderRow(row))
  if (state.header.length > 0 && state.body.length > 0) lines.push(sep)
  const rows = state.body.map((row) => renderRow(row))
  // Add row separators if any row has multiple lines
  const compact = rows.every((r) => !r.includes("\n"))
  if (compact) lines.push(rows.join("\n"))
  else lines.push(rows.join(`\n${sep}\n`))
  lines.push(bot)
  return lines.join("\n")
}

function padCell(text: string, width: number, align: CellAlign | undefined): string {
  const slack = Math.max(0, width - stringWidth(text))
  if (align === "right") return " ".repeat(slack) + text
  if (align === "center") {
    const left = Math.floor(slack / 2)
    return " ".repeat(left) + text + " ".repeat(slack - left)
  }
  return text + " ".repeat(slack)
}
