import type { Accessor, Node } from "@zaly/tui"
import type { StyleBuilder } from "@zaly/tui/style"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { PlanEntry } from "../../types.ts"
import type { App } from "../app.ts"
import type { ThreadSummaryMode, ThreadSummarySnapshot } from "../thread-summary.ts"

import { stringWidth, truncateAnsi } from "@zaly/shared/ansi"
import { effect, memo, signal, untrack } from "@zaly/tui"
import { box } from "@zaly/tui/widgets/box"
import { divider } from "@zaly/tui/widgets/divider"
import { overlay } from "@zaly/tui/widgets/overlay"
import { show } from "@zaly/tui/widgets/show"
import { spinner } from "@zaly/tui/widgets/spinner"
import { text } from "@zaly/tui/widgets/text"
import {
  buildThreadSummary,
  formatThreadSummaryMarkdown,
  resolveInitialSummaryMode,
} from "../thread-summary.ts"

const MIN_AUTO_COLS = 64
const MIN_AUTO_ROWS = 12
const MIN_EXPANDED_ROWS = 10
const MIN_UI_RESERVE_ROWS = 6
const EXPANDED_CHROME_ROWS = 6
const MIN_AUTO_EXPANDED_HEIGHT = EXPANDED_CHROME_ROWS + 4
const MAX_COMPACT_WIDTH = 52
const MAX_EXPANDED_WIDTH = 58
const HUD_Z_INDEX = 40

/** Compute compact pill max display width so it never crowds the left stream text. */
export function computeCompactHudWidth(cols: number): number {
  const safeCols = cols > 0 ? cols : 80
  return Math.max(24, Math.min(MAX_COMPACT_WIDTH, Math.floor(safeCols * 0.46)))
}

/** Compute expanded card width with safe left/right margins for the current terminal width. */
export function computeExpandedHudWidth(cols: number): number {
  const safeCols = cols > 0 ? cols : 80
  return Math.max(30, Math.min(MAX_EXPANDED_WIDTH, safeCols - 4))
}

function formatPlanIcon(status: PlanEntry["status"], style: StyleBuilder): string {
  switch (status) {
    case "completed": {
      return style.success("✓")
    }
    case "in_progress": {
      return style.accent("▸")
    }
    case "failed": {
      return style.error("✗")
    }
    case "skipped": {
      return style.muted("–")
    }
    default: {
      return style.dim("○")
    }
  }
}

function fitWide(s: string, maxWidth: number): string {
  if (maxWidth <= 0) return ""
  const out = truncateAnsi(s, maxWidth)
  if (stringWidth(out) <= maxWidth) return out
  return maxWidth > 1 ? truncateAnsi(s, maxWidth - 1) : ""
}

function buildCompactLine(
  snapshot: ThreadSummarySnapshot,
  style: StyleBuilder,
  maxWidth: number
): string {
  const badgeColor = style.add(snapshot.badge.color)
  const hasProgressInLabel = /\d+\/\d+/.test(snapshot.badge.label)
  const badgeFullLabel =
    snapshot.stepsProgress && !hasProgressInLabel
      ? `${snapshot.badge.label} ${snapshot.stepsProgress.done}/${snapshot.stepsProgress.total}`
      : snapshot.badge.label
  const badgeText = badgeColor.bold(badgeFullLabel)
  const hint = style.dim("Alt-s")
  const sep = style.dim("│")

  const fixedPrefix =
    snapshot.phase === "working"
      ? `${badgeText} ${sep} `
      : `${badgeColor(snapshot.badge.icon)} ${badgeText} ${sep} `
  const suffix = `  ${hint}`
  const available = Math.max(8, maxWidth - stringWidth(fixedPrefix) - stringWidth(suffix))

  let detail = snapshot.goal
  if (snapshot.phase === "waiting" && snapshot.nextAction && snapshot.nextAction !== "残作業なし") {
    detail = `${snapshot.goal} · ${snapshot.nextAction}`
  } else if (snapshot.phase === "working" && snapshot.activeTool) {
    detail = `${snapshot.goal} · ${snapshot.activeTool}`
  }

  return `${fixedPrefix}${fitWide(detail, available)}${suffix}`
}

function buildExpandedLines(
  snapshot: ThreadSummarySnapshot,
  style: StyleBuilder,
  innerWidth: number,
  maxBodyRows: number
): string[] {
  const lines: string[] = []
  const fit = (s: string) => fitWide(s, Math.max(10, innerWidth))

  // 1. Goal line
  lines.push(fit(`${style.dim("目的")} ${style.bold(snapshot.goal)}`))

  // Budget remaining rows cleanly across steps, highlights, links, and nextAction.
  const reservedTail = 1 + (snapshot.links.length > 0 ? 1 : 0) // nextAction + optional links
  let remaining = Math.max(0, maxBodyRows - lines.length - reservedTail)

  // 2. Plan checklist (when available)
  if (snapshot.steps.length > 0 && remaining >= 2) {
    const progress = snapshot.stepsProgress
      ? ` (${snapshot.stepsProgress.done}/${snapshot.stepsProgress.total})`
      : ""
    lines.push(fit(style.muted(`進行${progress}`)))
    remaining -= 1

    const maxSteps = Math.min(snapshot.steps.length, Math.max(1, Math.min(5, remaining)))
    // Prefer showing active/pending steps when list is longer than budget.
    let visibleSteps = snapshot.steps.slice(0, maxSteps)
    if (snapshot.steps.length > maxSteps) {
      const focusIdx = snapshot.steps.findIndex(
        (s) => s.status === "in_progress" || s.status === "pending" || s.status === "failed"
      )
      if (focusIdx > 0) {
        const start = Math.max(0, Math.min(focusIdx - 1, snapshot.steps.length - maxSteps))
        visibleSteps = snapshot.steps.slice(start, start + maxSteps)
      }
    }
    for (const step of visibleSteps) {
      const icon = formatPlanIcon(step.status, style)
      const label = step.status === "completed" ? style.dim(step.content) : step.content
      lines.push(fit(`  ${icon} ${label}`))
      remaining -= 1
    }
    if (snapshot.steps.length > visibleSteps.length && remaining > 0) {
      lines.push(fit(style.dim(`  … 他 ${snapshot.steps.length - visibleSteps.length} 件`)))
      remaining -= 1
    }
  }

  // 3. Key highlights / changes
  if (snapshot.highlights.length > 0 && remaining >= 2) {
    const statParts: string[] = []
    if (snapshot.stats.turns > 0) statParts.push(`${snapshot.stats.turns}T`)
    if (snapshot.stats.edits > 0) statParts.push(`${snapshot.stats.edits} edits`)
    const statSuffix = statParts.length > 0 ? ` (${statParts.join(" · ")})` : ""
    lines.push(fit(style.muted(`要点・変更${statSuffix}`)))
    remaining -= 1

    const maxHighlights = Math.min(snapshot.highlights.length, Math.max(1, remaining))
    for (let i = 0; i < maxHighlights; i++) {
      lines.push(fit(`  ${style.dim("•")} ${snapshot.highlights[i]!}`))
      remaining -= 1
    }
  }

  // 4. Related links / PRs
  if (snapshot.links.length > 0) {
    lines.push(fit(`${style.dim("関連")} ${style.info(snapshot.links.join(" · "))}`))
  }

  // 5. Next action / remaining work
  const nextStyle = style.add(snapshot.badge.color)
  lines.push(fit(`${style.dim("残り")} ${nextStyle(snapshot.nextAction)}`))

  return lines
}

export class ThreadSummaryController {
  #app: App
  #mode = signal<ThreadSummaryMode>("expanded")
  #forceVisible = signal(false)
  #snap?: Accessor<ThreadSummarySnapshot>
  #uiReserve?: Accessor<number>
  #node?: Overlay
  #disposed = false
  #onMouse?: ({ event }: { event: { button?: string; kind: string; x: number; y: number } }) => void
  #onFocusChange?: () => void
  #onResize?: () => void
  #cols = signal(80)
  #rows = signal(24)
  #modalFocused = signal(false)

  constructor(app: App, initialMode?: ThreadSummaryMode) {
    this.#app = app
    this.#mode.set(initialMode ?? resolveInitialSummaryMode())
    this.#cols.set(app.renderer.terminal.cols || 80)
    this.#rows.set(app.renderer.terminal.rows || 24)
    this.#syncModalFocus()
    this.#mount()
  }

  get mode(): ThreadSummaryMode {
    return this.#mode.get()
  }

  get node(): Overlay | undefined {
    return this.#node
  }

  setMode(mode: ThreadSummaryMode, opts?: { force?: boolean }): void {
    this.#mode.set(mode)
    this.#forceVisible.set(
      mode === "expanded" && opts?.force === true && !this.#canAutoShow("expanded")
    )
  }

  /** Toggle between expanded card and compact pill (or force-open expanded when auto-hidden/off). */
  toggle(): ThreadSummaryMode {
    const cur = this.#mode.get()
    if (cur === "hidden" || cur === "compact") {
      this.#mode.set("expanded")
      this.#forceVisible.set(!this.#canAutoShow("expanded"))
      return "expanded"
    }
    if (!this.#canAutoShow("expanded")) {
      this.#forceVisible.set(!this.#forceVisible.get())
      return "expanded"
    }
    this.#forceVisible.set(false)
    this.#mode.set("compact")
    return "compact"
  }

  snapshot(): ThreadSummarySnapshot {
    const app = this.#app
    const state = app.state
    // Subscribe only to coarse lifecycle signals so token-by-token streaming
    // does not rebuild the summary on every text delta.
    const blocked = app.blocked
    const cwd = state.cwd
    const lastError = state.lastError
    const lastReplyText = state.lastReplyText
    const loading = state.loading
    const plan = state.plan
    const sessionTitle = state.sessionTitle
    const status = state.status
    const tasks = state.tasks
    void app.copyHistory.revision
    void app.toolHistory.revision

    return untrack(() =>
      buildThreadSummary({
        blocked,
        copyHistory: app.copyHistory,
        cwd,
        lastError,
        lastReplyText,
        loading,
        plan,
        quotaError: app.acp?.quotaError,
        quotaStuck: app.acp?.quotaStuck,
        sessionTitle,
        spans: app.renderer.stream.getSpans(),
        status,
        tasks,
        toolHistory: app.toolHistory,
      })
    )
  }

  copyText(): string {
    return formatThreadSummaryMarkdown(this.snapshot())
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#onMouse) {
      this.#app.renderer.input.off("mouse", this.#onMouse as never)
      this.#onMouse = undefined
    }
    if (this.#onFocusChange) {
      this.#app.renderer.input.off("focus", this.#onFocusChange)
      this.#app.renderer.input.off("blur", this.#onFocusChange)
      this.#onFocusChange = undefined
    }
    this.#onResize?.()
    this.#onResize = undefined
    if (this.#node) {
      this.#app.renderer.overlay.remove(this.#node)
      this.#node = undefined
    }
  }

  #syncModalFocus(): void {
    const focused = this.#app.renderer.input.focused
    let composerInput: Node | undefined
    try {
      composerInput = this.#app.composer.input
    } catch {
      composerInput = undefined
    }
    this.#modalFocused.set(focused !== undefined && focused !== composerInput)
  }

  #hasBlockingOverlay(): boolean {
    if (this.#app.picker.isOpen()) return true
    return this.#modalFocused.get()
  }

  #composerLineCount(): number {
    let val = ""
    try {
      val = this.#app.composer.value
    } catch {
      return 1
    }
    if (!val) return 1
    let lines = 1
    for (let i = 0; i < val.length; i++) {
      if (val.charCodeAt(i) === 10) lines += 1
    }
    return lines
  }

  #canAutoShow(mode: ThreadSummaryMode = this.#mode.get()): boolean {
    const cols = this.#cols.get()
    const rows = this.#rows.get()
    if (cols < MIN_AUTO_COLS || rows < MIN_AUTO_ROWS) return false
    if (mode === "expanded") {
      const reserve = this.#uiReserve ? this.#uiReserve() : MIN_UI_RESERVE_ROWS
      if (rows - reserve < MIN_AUTO_EXPANDED_HEIGHT) return false
    }
    const current = this.#snap ? this.#snap() : this.snapshot()
    return current.phase !== "idle" || current.steps.length > 0
  }

  #mount(): void {
    const app = this.#app
    const snap = memo(() => this.snapshot())
    this.#snap = snap
    const uiReserve = memo(() => {
      const extraLines = Math.max(0, this.#composerLineCount() - 1)
      return Math.max(MIN_UI_RESERVE_ROWS + extraLines, app.renderer.ui.height)
    })
    this.#uiReserve = uiReserve
    const isExpanded = memo(() => this.#mode.get() === "expanded")
    const isWorking = memo(() => snap().phase === "working")

    const visible = memo(() => {
      const mode = this.#mode.get()
      if (mode === "hidden") return false
      if (this.#hasBlockingOverlay()) return false
      if (mode === "expanded" && this.#forceVisible.get()) {
        return this.#rows.get() >= MIN_EXPANDED_ROWS
      }
      return this.#canAutoShow(mode)
    })

    const compactView = (): Node =>
      box(
        {
          flexDirection: "row",
          gap: 1,
          padding: [0, 1],
          style: "overlay",
          width: "fit",
        },
        show({
          children: () =>
            spinner({
              color: memo(() => snap().badge.color),
              frames: "circle",
              running: isWorking,
            }),
          when: isWorking,
        }),
        text(
          ({ style }) => {
            const current = snap()
            const spinnerReserve = current.phase === "working" ? 2 : 0
            const maxW = computeCompactHudWidth(this.#cols.get()) - 2 - spinnerReserve
            return buildCompactLine(current, style, maxW)
          },
          { wrap: "none" }
        )
      )

    const expandedView = (): Node => {
      const card = box(
        {
          border: "rounded",
          borderStyle: "border",
          borderTitle: memo(() => {
            const current = snap()
            return `${current.badge.icon} ${current.badge.label}`
          }),
          borderTitleAlign: "right",
          borderTitleStyle: snap().badge.color,
          flexDirection: "column",
          padding: [0, 1],
          style: "overlay",
          width: computeExpandedHudWidth(this.#cols.get()),
        },
        box(
          { flexDirection: "row", gap: 1, width: "fill" },
          show({
            children: () =>
              spinner({
                color: memo(() => snap().badge.color),
                frames: "circle",
                running: isWorking,
              }),
            when: isWorking,
          }),
          text(({ style }) => style.primary.bold("Thread Summary"), {
            flexGrow: 1,
            wrap: "none",
          }),
          text(
            ({ style }) => {
              const s = snap().stats
              if (s.turns === 0 && s.tools === 0) return ""
              return style.dim(`${s.turns}T · ${s.tools} tools`)
            },
            { flexShrink: 0, wrap: "none" }
          )
        ),
        divider({ style: "border" }),
        text(({ style }) => {
          const cols = this.#cols.get()
          const rows = this.#rows.get()
          const cardWidth = computeExpandedHudWidth(cols)
          const innerWidth = Math.max(16, cardWidth - 4) // 2 border + 2 horizontal padding
          const maxBodyRows = Math.max(2, rows - uiReserve() - EXPANDED_CHROME_ROWS)
          return buildExpandedLines(snap(), style, innerWidth, maxBodyRows).join("\n")
        }),
        divider({ style: "border" }),
        text(
          ({ style }) => {
            const innerWidth = Math.max(16, computeExpandedHudWidth(this.#cols.get()) - 4)
            return truncateAnsi(style.dim("Alt-s 畳む · /summary copy · /summary off"), innerWidth)
          },
          { wrap: "none" }
        )
      )
      effect(() => {
        card.state.width = computeExpandedHudWidth(this.#cols.get())
        card.state.borderTitleStyle = snap().badge.color
      })
      return card
    }

    this.#node = app.renderer.overlay.add(() => {
      const node = overlay(
        {
          horizontalAnchor: "right",
          relative: "screen",
          removeOnClose: false,
          verticalAnchor: "top",
          visible,
          width: "fit",
          x: -1,
          y: 1,
          zIndex: HUD_Z_INDEX,
        },
        show(
          {
            children: expandedView,
            when: isExpanded,
          },
          {
            children: compactView,
            when: memo(() => !isExpanded()),
          }
        )
      )
      // Keep the HUD strictly non-modal without overwriting the global default
      // `overlay.close` keymap used by interactive overlays (picker/prompt/etc.).
      node.actions = undefined
      return node
    })

    this.#onFocusChange = () => this.#syncModalFocus()
    app.renderer.input.on("focus", this.#onFocusChange)
    app.renderer.input.on("blur", this.#onFocusChange)

    this.#onResize = app.renderer.terminal.onResize((cols, rows) => {
      this.#cols.set(cols || 80)
      this.#rows.set(rows || 24)
    })

    this.#onMouse = ({ event }) => {
      if (event.kind !== "down" || event.button !== "left" || !this.#node) return
      const hit = app.renderer.overlay.at({ col: event.x, row: event.y })
      if (hit?.node === this.#node) {
        this.toggle()
      }
    }
    app.renderer.input.on("mouse", this.#onMouse as never)
  }
}
