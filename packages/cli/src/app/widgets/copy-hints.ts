import type { StreamSpan, StreamVisibleWindow } from "@zaly/tui"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { App } from "../app.ts"
import type { CopyHistory, CopyHistoryEntry } from "../copy-history.ts"
import type { ExtractedCopySnippet } from "../copy-snippets.ts"

import { stringWidth, stripAnsi } from "@zaly/shared/ansi"
import { memo, signal } from "@zaly/tui"
import { overlay } from "@zaly/tui/widgets/overlay"
import { text } from "@zaly/tui/widgets/text"
import { copyEntryKindLabel, normalizeCopyText } from "../copy-history.ts"
import { extractCopySnippets } from "../copy-snippets.ts"

/** Home-row-first lowercase hint alphabet (matches Vimium / omarex link-hints feel). */
export const HINT_ALPHABET = "asdfghjklqwertyuiopzxcvbnm"

/**
 * Generate prefix-free hint labels for `count` targets.
 * Up to 26 targets use single home-row-first keys; larger sets use 2-key codes.
 */
export function generateHintLabels(count: number): string[] {
  if (count <= 0) return []
  const chars = HINT_ALPHABET
  if (count <= chars.length) {
    return Array.from({ length: count }, (_, i) => chars[i]!)
  }
  const labels: string[] = []
  for (let i = 0; i < chars.length && labels.length < count; i++) {
    for (let j = 0; j < chars.length && labels.length < count; j++) {
      labels.push(`${chars[i]!}${chars[j]!}`)
    }
  }
  return labels
}

export type CopyHintKind = "assistant" | "code" | "command" | "draft" | "user"

export type VisibleCopyHint = {
  /** 1-based screen column where the badge is painted. */
  col: number
  /** Backing message history entry (undefined for live composer draft). */
  entry?: CopyHistoryEntry
  /** Reads the exact normalized raw text to copy. */
  getText: () => string
  kind: CopyHintKind
  /** Hint key sequence assigned to this target (e.g. `"a"`, `"s"`, `"aa"`). */
  label: string
  /** 1-based screen row where the badge is painted. */
  row: number
  /** Extracted command/code snippet metadata when `kind` is `"command"` or `"code"`. */
  snippet?: ExtractedCopySnippet
}

export type FindVisibleCopyHintsOpts = {
  /** Terminal width for collision clamping (defaults to 80). */
  cols?: number
  draft?: { footerTop: number; text: string }
  /** Reads a 1-based history row from the stream (enables inline/code snippet placement). */
  getRow?: (historyRow: number) => string | undefined
  history: CopyHistory
  /** Registered Zaly slash command names (without leading `/`). */
  slashCommands?: ReadonlySet<string>
  spans: readonly StreamSpan[]
  window: StreamVisibleWindow | undefined
}

type SpanRow = {
  historyRow: number
  plain: string
}

type SpanMatch = {
  charEnd: number
  col: number
  endRowIdx: number
  historyRow: number
  rowIdx: number
}

function collapseWs(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

function firstNonSpaceCol(plain: string): number {
  const m = /\S/.exec(plain)
  if (!m) return 5
  return stringWidth(plain.slice(0, m.index)) + 1
}

/**
 * Locate `needle` (trimmed raw source line) inside `spanRows` starting at
 * `(startRowIdx, startCharIdx)`. Handles both single-row exact matches and
 * multi-row soft/word-wrapped rendering inside narrow panes.
 */
function findNeedleInSpanRows(
  spanRows: readonly SpanRow[],
  startRowIdx: number,
  startCharIdx: number,
  needle: string
): SpanMatch | undefined {
  const target = needle.trim()
  if (!target) return undefined
  const targetNorm = collapseWs(target)

  // Fast path: exact substring on a single rendered row
  for (let r = startRowIdx; r < spanRows.length; r++) {
    const plain = spanRows[r]!.plain
    const from = r === startRowIdx ? startCharIdx : 0
    const idx = plain.indexOf(target, from)
    if (idx !== -1) {
      return {
        charEnd: idx + target.length,
        col: stringWidth(plain.slice(0, idx)) + 1,
        endRowIdx: r,
        historyRow: spanRows[r]!.historyRow,
        rowIdx: r,
      }
    }
  }

  // Wrapped path: locate leading token/prefix and verify continuation across up to 6 rows
  const firstToken = target.split(/\s+/)[0] ?? target
  const anchor = firstToken.length >= 2 ? firstToken : target.slice(0, Math.min(16, target.length))
  if (!anchor) return undefined

  const maxSpan = 6
  for (let r = startRowIdx; r < spanRows.length; r++) {
    const plain = spanRows[r]!.plain
    let from = r === startRowIdx ? startCharIdx : 0
    while (from < plain.length) {
      const idx = plain.indexOf(anchor, from)
      if (idx === -1) break

      let joinedSpace = plain.slice(idx).trimEnd()
      let joinedTight = joinedSpace
      const limit = Math.min(spanRows.length, r + maxSpan)
      for (let end = r; end < limit; end++) {
        if (end > r) {
          const nextTrim = spanRows[end]!.plain.trim()
          if (nextTrim.length > 0) {
            joinedSpace = `${joinedSpace} ${nextTrim}`
            joinedTight = `${joinedTight}${nextTrim}`
          }
        }
        const normSpace = collapseWs(joinedSpace)
        const normTight = collapseWs(joinedTight)
        if (normSpace.startsWith(targetNorm) || normTight.startsWith(targetNorm)) {
          return {
            charEnd: end === r ? idx + anchor.length : spanRows[end]!.plain.length,
            col: stringWidth(plain.slice(0, idx)) + 1,
            endRowIdx: end,
            historyRow: spanRows[r]!.historyRow,
            rowIdx: r,
          }
        }
        if (normSpace.length >= targetNorm.length + 24) break
      }

      from = idx + 1
    }
  }

  return undefined
}

type LocatedSnippet = {
  col: number
  row: number
  snippet: ExtractedCopySnippet
}

function locateVisibleSnippetsForMessage(opts: {
  getRow: (historyRow: number) => string | undefined
  rawText: string
  slashCommands?: ReadonlySet<string>
  span: StreamSpan
  win: StreamVisibleWindow
}): LocatedSnippet[] {
  const { getRow, rawText, slashCommands, span, win } = opts
  const extracted = extractCopySnippets(rawText, { slashCommands })
  if (extracted.length === 0) return []

  const spanRows: SpanRow[] = []
  for (let hr = span.startRow; hr <= span.endRow; hr++) {
    const row = getRow(hr)
    if (row === undefined) continue
    spanRows.push({ historyRow: hr, plain: stripAnsi(row) })
  }
  if (spanRows.length === 0) return []

  const rowByHistory = new Map<number, SpanRow>()
  for (const r of spanRows) rowByHistory.set(r.historyRow, r)

  let cursorRow = 0
  let cursorChar = 0
  const visible: LocatedSnippet[] = []

  for (const snippet of extracted) {
    if (snippet.format === "fenced") {
      let startMatch: SpanMatch | undefined
      for (const line of snippet.matchLines) {
        startMatch = findNeedleInSpanRows(spanRows, cursorRow, cursorChar, line)
        if (startMatch) break
      }
      if (!startMatch) continue

      let endRowIdx = startMatch.endRowIdx
      let endChar = startMatch.charEnd
      if (snippet.matchLines.length > 1) {
        const lastLine = snippet.matchLines.at(-1)!
        const endMatch = findNeedleInSpanRows(spanRows, startMatch.rowIdx, 0, lastLine)
        if (endMatch) {
          endRowIdx = Math.max(endRowIdx, endMatch.endRowIdx)
          endChar = endMatch.charEnd
        }
      }

      cursorRow = endRowIdx
      cursorChar = endChar

      const blockStartHr = startMatch.historyRow
      const blockEndHr = spanRows[endRowIdx]!.historyRow
      if (blockEndHr < win.startRow || blockStartHr > win.endRow) continue

      const clampedHr = Math.max(win.startRow, blockStartHr)
      const screenRow = win.top + (clampedHr - win.startRow)
      if (screenRow < 1 || screenRow > win.bottom) continue

      const clampedCol =
        blockStartHr >= win.startRow
          ? startMatch.col
          : firstNonSpaceCol(rowByHistory.get(clampedHr)?.plain ?? "")

      visible.push({ col: Math.max(1, clampedCol), row: screenRow, snippet })
    } else {
      const firstLine = snippet.matchLines[0]
      if (!firstLine) continue
      const match = findNeedleInSpanRows(spanRows, cursorRow, cursorChar, firstLine)
      if (!match) continue

      cursorRow = match.endRowIdx
      cursorChar = match.charEnd

      if (match.historyRow < win.startRow || match.historyRow > win.endRow) continue
      const screenRow = win.top + (match.historyRow - win.startRow)
      if (screenRow < 1 || screenRow > win.bottom) continue

      visible.push({ col: Math.max(1, match.col), row: screenRow, snippet })
    }
  }

  // Deduplicate visible snippets with identical `copyText` within the same message,
  // preferring fenced code blocks over inline mentions while keeping appearance order.
  const bestByText = new Map<string, LocatedSnippet>()
  for (const item of visible) {
    const existing = bestByText.get(item.snippet.copyText)
    if (!existing || (existing.snippet.format === "inline" && item.snippet.format === "fenced")) {
      bestByText.set(item.snippet.copyText, item)
    }
  }
  const chosen = new Set(bestByText.values())
  return visible.filter((item) => chosen.has(item))
}

/**
 * Shift badges horizontally when two badges land on the same screen row so
 * adjacent hints (e.g. an output badge at col 1 and a command on line 1)
 * never paint over one another.
 */
function resolveBadgeColumnCollisions(hints: VisibleCopyHint[], cols: number): void {
  const occupiedByRow = new Map<number, { end: number; start: number }[]>()
  for (const hint of hints) {
    const width = hint.label.length + 2
    const maxStart = Math.max(1, cols - width + 1)
    let x = Math.min(Math.max(1, hint.col), maxStart)
    const occupied = occupiedByRow.get(hint.row) ?? []

    let moved = true
    while (moved) {
      moved = false
      for (const box of occupied) {
        if (x <= box.end && x + width - 1 >= box.start) {
          const nextX = box.end + 1
          if (nextX <= maxStart) {
            x = nextX
            moved = true
            break
          }
        }
      }
    }

    hint.col = x
    occupied.push({ end: x + width - 1, start: x })
    occupiedByRow.set(hint.row, occupied)
  }
}

/**
 * Locate visible user inputs, turn-final assistant outputs, and actionable
 * command/code snippets inside visible assistant outputs. Ordered newest-turn
 * first (so the latest output gets `"a"` and its suggested commands follow on
 * home-row keys `"s"`, `"d"`, ...). When a message or code block starts above
 * the viewport top while still visible on screen, its badge clamps to
 * `window.top` so long outputs and scripts remain one key away.
 */
export function findVisibleCopyHints(opts: FindVisibleCopyHintsOpts): VisibleCopyHint[] {
  const { cols = 80, draft, getRow, history, slashCommands, spans, window: win } = opts
  const targets = history.listTargets(spans)
  const found: Omit<VisibleCopyHint, "label">[] = []

  if (win && targets.length > 0 && spans.length > 0) {
    const spanById = new Map<string, StreamSpan>()
    for (const span of spans) {
      if (span.id) spanById.set(span.id, span)
    }

    for (let i = targets.length - 1; i >= 0; i--) {
      const entry = targets[i]!
      const span = spanById.get(entry.id)
      if (!span) continue
      if (span.endRow < win.startRow || span.startRow > win.endRow) continue

      const clampedHistoryRow = Math.max(win.startRow, span.startRow)
      const screenRow = win.top + (clampedHistoryRow - win.startRow)
      if (screenRow < 1 || screenRow > win.bottom) continue

      found.push({
        col: 1,
        entry,
        getText: () => normalizeCopyText(entry.getText()),
        kind: entry.kind,
        row: screenRow,
      })

      if (entry.kind === "assistant" && getRow) {
        const rawText = normalizeCopyText(entry.getText())
        const snippets = locateVisibleSnippetsForMessage({
          getRow,
          rawText,
          slashCommands,
          span,
          win,
        })
        for (const item of snippets) {
          found.push({
            col: item.col,
            entry,
            getText: () => item.snippet.copyText,
            kind: item.snippet.kind,
            row: item.row,
            snippet: item.snippet,
          })
        }
      }
    }
  }

  // Only surface the live composer draft badge alongside visible stream targets;
  // when nothing in the stream is visible, the caller falls back to the full
  // message picker (or direct draft copy if the session has no messages yet).
  if (found.length > 0 && draft && draft.footerTop > 0) {
    const normalizedDraft = normalizeCopyText(draft.text)
    if (normalizedDraft.length > 0) {
      found.push({
        col: 1,
        getText: () => normalizeCopyText(draft.text),
        kind: "draft",
        row: draft.footerTop + 2,
      })
    }
  }

  const labels = generateHintLabels(found.length)
  const result: VisibleCopyHint[] = []
  for (let i = 0; i < found.length; i++) {
    const item = found[i]!
    result.push({ ...item, label: labels[i]! })
  }
  resolveBadgeColumnCollisions(result, cols)
  return result
}

export type OpenCopyHintsOpts = {
  onFallbackList?: () => void | Promise<void>
  onSelect?: (target: VisibleCopyHint) => void | Promise<void>
}

/** Tracks the currently open copy-hint session per App so overlays never stack or leak. */
const activeCopyHintCleanup = new WeakMap<App, (restoreComposerFocus: boolean) => void>()

function hintTargetLabel(kind: CopyHintKind): "code" | "command" | "draft" | "input" | "output" {
  if (kind === "draft" || kind === "command" || kind === "code") return kind
  return copyEntryKindLabel(kind)
}

export function getRegisteredSlashCommands(app: App): ReadonlySet<string> {
  const actions = app.renderer.actions as Partial<typeof app.renderer.actions> | undefined
  const list = actions?.list?.() ?? []
  const cmds = new Set<string>()
  for (const action of list) {
    if (action.cmd) cmds.add(action.cmd)
  }
  return cmds
}

/**
 * Open an in-place hint overlay over visible user inputs, turn-final assistant
 * outputs, and suggested commands / code blocks. Pressing a hint key copies the
 * raw text directly to the clipboard (no terminal line wraps or bubble chrome)
 * and returns focus to the composer.
 *
 * Returns `false` when no copyable message overlaps the viewport so the caller
 * can fall back to the full history picker.
 */
export function openCopyHints(app: App, opts: OpenCopyHintsOpts = {}): boolean {
  const existing = activeCopyHintCleanup.get(app)
  if (existing) {
    existing(true)
    return true
  }

  const stream = app.renderer.stream as Partial<typeof app.renderer.stream> | undefined
  const spans = stream?.getSpans?.() ?? []
  const win = stream?.getVisibleWindow?.()
  const getRow = stream?.getRow ? (row: number) => stream.getRow!(row) : undefined
  const draftText = app.composer.value
  const footerTop = app.renderer.terminal.footerTop
  const cols = app.renderer.terminal.cols || 80
  const slashCommands = getRegisteredSlashCommands(app)

  const targets = findVisibleCopyHints({
    cols,
    draft: draftText.length > 0 ? { footerTop, text: draftText } : undefined,
    getRow,
    history: app.copyHistory,
    slashCommands,
    spans,
    window: win,
  })
  if (targets.length === 0) return false

  const typed = signal("")
  const overlays: Overlay[] = []
  let closed = false

  const cleanup = (restoreComposerFocus: boolean) => {
    if (closed) return
    closed = true
    if (activeCopyHintCleanup.get(app) === cleanup) {
      activeCopyHintCleanup.delete(app)
    }
    for (const node of overlays.splice(0)) {
      app.renderer.overlay.remove(node)
    }
    if (restoreComposerFocus) {
      app.composer.input.focus()
    }
  }
  activeCopyHintCleanup.set(app, cleanup)

  const selectTarget = (target: VisibleCopyHint) => {
    cleanup(true)
    if (opts.onSelect) {
      void opts.onSelect(target)
      return
    }
    const content = target.getText()
    if (!content) {
      app.notify("Nothing to copy.", { level: "warn" })
      return
    }
    void app.yank(content, { label: hintTargetLabel(target.kind), mirror: true })
  }

  // Paint one compact floating badge right over each visible bubble icon (col 1..3).
  for (const target of targets) {
    const badgeWidth = target.label.length + 2
    const x = Math.min(target.col, Math.max(1, cols - badgeWidth + 1))
    const badge = app.renderer.overlay.open(() =>
      overlay(
        {
          visible: memo(() => target.label.startsWith(typed.get())),
          width: "fit",
          x,
          y: target.row,
          zIndex: 50,
        },
        text(({ style }) => {
          const prefix = typed.get()
          const matched = target.label.slice(0, prefix.length)
          const rest = target.label.slice(prefix.length)
          const inner = matched ? `${style.dim(matched)}${style.bold(rest)}` : style.bold(rest)
          if (target.kind === "assistant") return style.accent.inverse(` ${inner} `)
          if (target.kind === "user") return style.primary.inverse(` ${inner} `)
          if (target.kind === "command") return style.success.inverse(` ${inner} `)
          if (target.kind === "code") return style.warn.inverse(` ${inner} `)
          return style.info.inverse(` ${inner} `)
        })
      )
    )
    overlays.push(badge)
  }

  const defaultTarget = targets.find((t) => t.kind === "assistant") ?? targets[0]!
  const firstLabel = targets[0]!.label
  const lastLabel = targets.at(-1)!.label
  const labelRange = targets.length === 1 ? firstLabel : `${firstLabel}–${lastLabel}`

  let enterHelp: string
  if (defaultTarget.kind === "assistant") {
    enterHelp =
      defaultTarget === targets[0]
        ? "Enter latest output"
        : `Enter latest output (${defaultTarget.label})`
  } else if (defaultTarget.kind === "user") {
    enterHelp = "Enter latest input"
  } else {
    enterHelp = "Enter copy draft"
  }

  const cmdCount = targets.filter((t) => t.kind === "command").length
  const codeCount = targets.filter((t) => t.kind === "code").length
  const countBreakdown = [
    `${targets.length}`,
    ...(cmdCount > 0 ? [`${cmdCount} cmd`] : []),
    ...(codeCount > 0 ? [`${codeCount} code`] : []),
  ].join(" · ")

  const hasFooter = footerTop > 0
  const bar = app.renderer.overlay.open(() => {
    const node = overlay(
      {
        padding: [0, 1],
        relative: hasFooter ? "ui" : "screen",
        style: "overlay",
        verticalAnchor: "bottom",
        width: "fill",
        x: 1,
        y: hasFooter ? 1 : app.renderer.terminal.rows || 24,
        zIndex: 51,
      },
      text(
        ({ style }) => {
          const current = typed.get()
          const filterPart = current ? ` ${style.accent.bold(`[${current}_]`)}` : ""
          const header = style.primary.bold(`Copy hints (${countBreakdown})`)
          const parts = [`${labelRange} copy`, enterHelp]
          if (opts.onFallbackList) parts.push("/ list")
          parts.push("Esc")
          const help = style.dim(parts.join(" · "))
          return `${header}${filterPart}  ${help}`
        },
        { wrap: "none" }
      )
    )

    // Override overlay's built-in "overlay.close" action (Phase 1 in InputRouter)
    // so Esc / Ctrl+C tears down *all* floating hint badges together with this bar.
    node.withActions({
      "overlay.close": {
        desc: "Close copy hints",
        fn: () => cleanup(true),
        keys: ["esc", "ctrl-c"],
      },
    })

    // Defensive lifecycle hooks: never leave orphaned badges if another modal takes focus.
    node.on("close", () => cleanup(true))
    node.on("unmount", () => cleanup(false))
    node.on("blur", () => cleanup(false))

    node.on("key", ({ key }) => {
      if (closed) return
      key.stop()

      if (key.name === "esc" || (key.ctrl && (key.name === "c" || key.name === "y"))) {
        cleanup(true)
        return
      }

      if (key.name === "enter") {
        selectTarget(defaultTarget)
        return
      }

      if (key.name === "backspace") {
        const prev = typed.get()
        if (prev.length > 0) typed.set(prev.slice(0, -1))
        return
      }

      if (!key.ctrl && !key.alt && !key.meta && key.text === "/") {
        if (!opts.onFallbackList) return
        cleanup(false)
        void opts.onFallbackList()
        return
      }

      if (!key.ctrl && !key.alt && !key.meta && key.text && /^[a-zA-Z]$/.test(key.text)) {
        const next = `${typed.get()}${key.text.toLowerCase()}`
        const exact = targets.find((t) => t.label === next)
        if (exact) {
          selectTarget(exact)
          return
        }
        if (targets.some((t) => t.label.startsWith(next))) {
          typed.set(next)
        }
      }
    })

    return node.focus()
  })

  overlays.push(bar)
  return true
}
