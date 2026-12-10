import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { App } from "../app.ts"
import type { ToolHistory, ToolHistoryEntry } from "../tool-history.ts"

import { stringWidth, stripAnsi } from "@zaly/shared/ansi"
import { memo, signal } from "@zaly/tui"
import { overlay } from "@zaly/tui/widgets/overlay"
import { text } from "@zaly/tui/widgets/text"
import { openToolViewer } from "./tool-viewer.ts"

/** Home-row-first lowercase hint alphabet (matches Vimium / omarex link-hints feel). */
export const HINT_ALPHABET = "asdfghjklqwertyuiopzxcvbnm"

export type VisibleToolHint = {
  /** 1-based column of the `#N` token on screen. */
  col: number
  entry: ToolHistoryEntry
  /** Hint key sequence assigned to this visible tool (e.g. `"a"`, `"s"`, `"aa"`). */
  label: string
  /** 1-based screen row where the `#N` token is currently rendered. */
  row: number
}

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

const HINT_TOKEN_RE = /(?:^|[\s(│])(#(\d+))(?=$|[\s)│,.;:])/g

/**
 * Scan the currently visible stream rows and locate rendered `#N` tool hints
 * that belong to `history`. Ordered bottom-to-top (newest visible tool gets `"a"`).
 */
export function findVisibleToolHints(
  visibleRows: readonly string[],
  liveHeight: number,
  history: ToolHistory
): VisibleToolHint[] {
  if (visibleRows.length === 0 || history.size === 0 || liveHeight <= 0) return []

  const topRow = liveHeight - visibleRows.length + 1
  const found: Omit<VisibleToolHint, "label">[] = []
  const seen = new Set<number>()

  for (let i = visibleRows.length - 1; i >= 0; i--) {
    const screenRow = topRow + i
    if (screenRow < 1 || screenRow > liveHeight) continue
    const plain = stripAnsi(visibleRows[i] ?? "")
    if (!plain.includes("#")) continue

    HINT_TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = HINT_TOKEN_RE.exec(plain)) !== null) {
      const token = match[1]
      const digits = match[2]
      if (!token || !digits) continue
      const num = Number.parseInt(digits, 10)
      if (!Number.isSafeInteger(num) || num <= 0 || seen.has(num)) continue
      const entry = history.get(num)
      if (!entry) continue
      seen.add(num)
      const tokenStart = match.index + match[0].length - token.length
      const col = stringWidth(plain.slice(0, tokenStart)) + 1
      found.push({ col, entry, row: screenRow })
    }
  }

  const labels = generateHintLabels(found.length)
  const result: VisibleToolHint[] = []
  for (let idx = 0; idx < found.length; idx++) {
    const item = found[idx]!
    result.push({ col: item.col, entry: item.entry, label: labels[idx]!, row: item.row })
  }
  return result
}

export type OpenToolHintsOpts = {
  onFallbackList?: () => void | Promise<void>
  onSelect?: (entry: ToolHistoryEntry) => void
}

/** Tracks the currently open hint session per App so overlays can never stack or leak. */
const activeHintCleanup = new WeakMap<App, (restoreComposerFocus: boolean) => void>()

/**
 * Open an in-place hint overlay over every tool call currently visible in the
 * stream. Pressing a hint label immediately opens that tool in the viewer.
 *
 * Returns `false` when no recorded tool calls are visible on screen so the
 * caller can fall back to the full history picker.
 */
export function openToolHints(app: App, opts: OpenToolHintsOpts = {}): boolean {
  const existing = activeHintCleanup.get(app)
  if (existing) {
    existing(true)
    return true
  }

  const stream = app.renderer.stream as Partial<typeof app.renderer.stream> | undefined
  const visibleRows = stream?.rows
  const liveHeight = stream?.liveHeight ?? 0
  if (!Array.isArray(visibleRows) || visibleRows.length === 0) return false

  const targets = findVisibleToolHints(visibleRows, liveHeight, app.toolHistory)
  if (targets.length === 0) return false

  const cols = app.renderer.terminal.cols || 80
  const typed = signal("")
  const overlays: Overlay[] = []
  let closed = false

  const cleanup = (restoreComposerFocus: boolean) => {
    if (closed) return
    closed = true
    if (activeHintCleanup.get(app) === cleanup) {
      activeHintCleanup.delete(app)
    }
    for (const node of overlays.splice(0)) {
      app.renderer.overlay.remove(node)
    }
    if (restoreComposerFocus) {
      app.composer.input.focus()
    }
  }
  activeHintCleanup.set(app, cleanup)

  const selectEntry = (entry: ToolHistoryEntry) => {
    cleanup(false)
    if (opts.onSelect) opts.onSelect(entry)
    else openToolViewer(app, entry)
  }

  // Paint one compact floating badge right over each visible `#N` token.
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
          return style.accent.inverse(` ${inner} `)
        })
      )
    )
    overlays.push(badge)
  }

  const firstLabel = targets[0]!.label
  const lastLabel = targets.at(-1)!.label
  const labelRange = targets.length === 1 ? firstLabel : `${firstLabel}–${lastLabel}`
  const latestHint = targets[0]!.entry.hint

  const hasFooter = app.renderer.terminal.footerTop > 0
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
      text(({ style }) => {
        const current = typed.get()
        const filterPart = current ? ` ${style.accent.bold(`[${current}_]`)}` : ""
        const header = style.primary.bold(`Tool hints (${targets.length})`)
        const help = style.dim(
          `press ${labelRange} to inspect · Enter latest (#${latestHint}) · / list · Esc cancel`
        )
        return `${header}${filterPart}  ${help}`
      })
    )

    // Override overlay's built-in "overlay.close" action (Phase 1 in InputRouter)
    // so Esc / Ctrl+C tears down *all* floating hint badges together with this bar.
    node.withActions({
      "overlay.close": {
        desc: "Close tool hints",
        fn: () => cleanup(true),
        keys: ["esc", "ctrl-c"],
      },
    })

    // Defensive lifecycle hooks: if the bar is closed, unmounted, or loses focus
    // (e.g. another modal/permission prompt opens), never leave orphaned badges behind.
    node.on("close", () => cleanup(true))
    node.on("unmount", () => cleanup(false))
    node.on("blur", () => cleanup(false))

    node.on("key", ({ key }) => {
      if (closed) return
      key.stop()

      if (key.name === "esc" || (key.ctrl && (key.name === "c" || key.name === "o"))) {
        cleanup(true)
        return
      }

      if (key.name === "enter") {
        selectEntry(targets[0]!.entry)
        return
      }

      if (key.name === "backspace") {
        const prev = typed.get()
        if (prev.length > 0) typed.set(prev.slice(0, -1))
        return
      }

      if (!key.ctrl && !key.alt && !key.meta && key.text === "/") {
        cleanup(false)
        void opts.onFallbackList?.()
        return
      }

      if (!key.ctrl && !key.alt && !key.meta && key.text && /^[a-zA-Z]$/.test(key.text)) {
        const next = `${typed.get()}${key.text.toLowerCase()}`
        const exact = targets.find((t) => t.label === next)
        if (exact) {
          selectEntry(exact.entry)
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
