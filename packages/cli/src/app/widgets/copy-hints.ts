import type { StreamSpan, StreamVisibleWindow } from "@zaly/tui"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { App } from "../app.ts"
import type { CopyHistory, CopyHistoryEntry } from "../copy-history.ts"

import { memo, signal } from "@zaly/tui"
import { overlay } from "@zaly/tui/widgets/overlay"
import { text } from "@zaly/tui/widgets/text"
import { copyEntryKindLabel, normalizeCopyText } from "../copy-history.ts"
import { generateHintLabels } from "./tool-hints.ts"

export type CopyHintKind = "assistant" | "draft" | "user"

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
}

export type FindVisibleCopyHintsOpts = {
  draft?: { footerTop: number; text: string }
  history: CopyHistory
  spans: readonly StreamSpan[]
  window: StreamVisibleWindow | undefined
}

/**
 * Locate visible user inputs and turn-final assistant outputs within the current
 * stream viewport. Ordered bottom-to-top so the newest final output gets `"a"`.
 * When a message starts above the viewport top while still visible on screen,
 * its hint badge clamps to `window.top` so long outputs remain one key away.
 */
export function findVisibleCopyHints(opts: FindVisibleCopyHintsOpts): VisibleCopyHint[] {
  const { draft, history, spans, window: win } = opts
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
  return result
}

export type OpenCopyHintsOpts = {
  onFallbackList?: () => void | Promise<void>
  onSelect?: (target: VisibleCopyHint) => void | Promise<void>
}

/** Tracks the currently open copy-hint session per App so overlays never stack or leak. */
const activeCopyHintCleanup = new WeakMap<App, (restoreComposerFocus: boolean) => void>()

function hintTargetLabel(kind: CopyHintKind): "draft" | "input" | "output" {
  if (kind === "draft") return "draft"
  return copyEntryKindLabel(kind)
}

/**
 * Open an in-place hint overlay over visible user inputs and turn-final
 * assistant outputs. Pressing a hint key copies the raw text directly to the
 * clipboard (no terminal line wraps or bubble chrome) and returns focus to the
 * composer.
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
  const draftText = app.composer.value
  const footerTop = app.renderer.terminal.footerTop

  const targets = findVisibleCopyHints({
    draft: draftText.length > 0 ? { footerTop, text: draftText } : undefined,
    history: app.copyHistory,
    spans,
    window: win,
  })
  if (targets.length === 0) return false

  const cols = app.renderer.terminal.cols || 80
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
    void app.yank(content, { label: hintTargetLabel(target.kind) })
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
          const header = style.primary.bold(`Copy hints (${targets.length})`)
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
