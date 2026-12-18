import type { Accessor, Node } from "@zaly/tui"
import type { StyleBuilder } from "@zaly/tui/style"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { PlanEntry } from "../../types.ts"
import type { App } from "../app.ts"
import type {
  ThreadSummaryAlert,
  ThreadSummaryMode,
  ThreadSummarySnapshot,
} from "../thread-summary.ts"

import { stringWidth, truncateAnsi, wrapAnsi } from "@zaly/shared/ansi"
import { effect, memo, signal, untrack } from "@zaly/tui"
import { box } from "@zaly/tui/widgets/box"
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
const MIN_EXPANDED_ROWS = 8
const MIN_UI_RESERVE_ROWS = 6
const EXPANDED_VERTICAL_MARGIN = 2
const MIN_AUTO_EXPANDED_HEIGHT = 4
const MIN_COMPACT_WIDTH = 20
const MAX_COMPACT_WIDTH = 44
const COMPACT_WIDTH_RATIO = 0.36
const MIN_EXPANDED_WIDTH = 24
const PREFERRED_MIN_EXPANDED_WIDTH = 36
const MAX_EXPANDED_WIDTH = 52
const EXPANDED_WIDTH_RATIO = 0.42
const MAX_VISIBLE_STEPS = 5
const MAX_ITEM_WRAP_LINES = 2
const HUD_Z_INDEX = 40

/** Compute compact pill max display width so it stays quiet in the top-right corner. */
export function computeCompactHudWidth(cols: number): number {
  const safeCols = cols > 0 ? cols : 80
  return Math.max(
    MIN_COMPACT_WIDTH,
    Math.min(MAX_COMPACT_WIDTH, safeCols - 4, Math.floor(safeCols * COMPACT_WIDTH_RATIO))
  )
}

/** Compute expanded HUD max display width so it fits cleanly without crowding the stream. */
export function computeExpandedHudWidth(cols: number): number {
  const safeCols = cols > 0 ? cols : 80
  const maxSafe = Math.max(MIN_EXPANDED_WIDTH, safeCols - 4)
  const target = Math.max(PREFERRED_MIN_EXPANDED_WIDTH, Math.floor(safeCols * EXPANDED_WIDTH_RATIO))
  return Math.min(MAX_EXPANDED_WIDTH, maxSafe, target)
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

function formatStepBody(
  status: PlanEntry["status"],
  style: StyleBuilder
): ((line: string) => string) | undefined {
  switch (status) {
    case "completed":
    case "skipped": {
      return (line) => style.dim(line)
    }
    case "failed": {
      return (line) => style.error(line)
    }
    case "pending": {
      return (line) => style.muted(line)
    }
    default: {
      return undefined
    }
  }
}

function formatAlertStyle(
  kind: ThreadSummaryAlert["kind"],
  style: StyleBuilder
): { color: (s: string) => string; glyph: string } {
  switch (kind) {
    case "error": {
      return { color: (s) => style.error(s), glyph: "!" }
    }
    case "question": {
      return { color: (s) => style.warn(s), glyph: "?" }
    }
    case "watching": {
      return { color: (s) => style.accent(s), glyph: "…" }
    }
    default: {
      return { color: (s) => style.warn(s), glyph: "!" }
    }
  }
}

function fitWide(s: string, maxWidth: number): string {
  if (maxWidth <= 0) return ""
  const out = truncateAnsi(s, maxWidth)
  if (stringWidth(out) <= maxWidth) return out
  return maxWidth > 1 ? truncateAnsi(s, maxWidth - 1) : ""
}

function wrapBodyText(body: string, width: number, maxLines: number): string[] {
  const safeWidth = Math.max(4, width)
  const clean = body.replace(/\s+/g, " ").trim()
  if (!clean) return [""]
  if (maxLines <= 1 || stringWidth(clean) <= safeWidth) {
    return [fitWide(clean, safeWidth)]
  }

  const wrapped = wrapAnsi(clean, safeWidth, { mode: "word" }).split("\n")
  if (wrapped.length <= maxLines) {
    const out: string[] = []
    for (let i = 0; i < wrapped.length; i++) {
      const piece = i === 0 ? wrapped[i]!.trimEnd() : wrapped[i]!.trim()
      if (i > 0 && !piece) continue
      out.push(fitWide(piece, safeWidth))
    }
    return out.length > 0 ? out : [fitWide(clean, safeWidth)]
  }

  // Keep the first (maxLines - 1) wrapped lines and fit the entire remainder
  // from the original string onto the final line so CJK hard-wrap boundaries
  // never receive spurious spaces.
  const out: string[] = []
  let rest = clean
  for (let i = 0; i < maxLines - 1; i++) {
    const rawLine = wrapped[i]!
    const trimmed = rawLine.trim()
    if (rest.startsWith(rawLine)) {
      rest = rest.slice(rawLine.length).trimStart()
    } else if (trimmed && rest.startsWith(trimmed)) {
      rest = rest.slice(trimmed.length).trimStart()
    } else {
      rest = wrapped
        .slice(i + 1)
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" ")
      out.push(fitWide(i === 0 ? rawLine.trimEnd() : trimmed, safeWidth))
      break
    }
    out.push(fitWide(i === 0 ? rawLine.trimEnd() : trimmed, safeWidth))
  }
  if (rest) {
    out.push(fitWide(rest, safeWidth))
  }
  return out
}

type ExpandedRow =
  | {
      kind: "literal"
      text: string
    }
  | {
      body: string
      formatBody?: (line: string) => string
      kind: "item"
      maxLines: number
      prefix: string
      priority: number
      suffixPlain?: string
      suffixStyled?: string
      wrappable?: boolean
    }

export type ExpandedHudLayout = {
  bodyLines: string[]
  headerLines: string[]
}

function formatHeaderLines(
  row: Extract<ExpandedRow, { kind: "item" }>,
  headerWidth: number,
  style: StyleBuilder
): string[] {
  const safeWidth = Math.max(8, headerWidth)
  const clean = row.body.replace(/\s+/g, " ").trim()
  const suffixPlain = row.suffixPlain ?? ""
  const suffixStyled = row.suffixStyled ?? ""
  const suffixWidth = stringWidth(suffixPlain)
  const format = row.formatBody ?? ((line: string) => style.bold(line))

  if (row.maxLines <= 1 || stringWidth(clean) + suffixWidth <= safeWidth) {
    const textWidth = Math.max(4, safeWidth - suffixWidth)
    return [fitWide(`${format(fitWide(clean, textWidth))}${suffixStyled}`, safeWidth)]
  }

  let wrapped = wrapBodyText(clean, safeWidth, row.maxLines)
  if (
    wrapped.length === 1 &&
    suffixWidth > 0 &&
    stringWidth(wrapped[0]!) + suffixWidth > safeWidth
  ) {
    wrapped = wrapBodyText(clean, Math.max(4, safeWidth - suffixWidth), row.maxLines)
  }

  return wrapped.map((line, idx) => {
    const isLast = idx === wrapped.length - 1
    if (!isLast || suffixWidth === 0) {
      return fitWide(format(line), safeWidth)
    }
    const lastText =
      stringWidth(line) + suffixWidth > safeWidth
        ? fitWide(line, Math.max(4, safeWidth - suffixWidth))
        : line
    return fitWide(`${format(lastText)}${suffixStyled}`, safeWidth)
  })
}

function formatPrefixedLines(
  row: Extract<ExpandedRow, { kind: "item" }>,
  innerWidth: number
): string[] {
  const prefixWidth = stringWidth(row.prefix)
  const bodyWidth = Math.max(8, innerWidth - prefixWidth)
  const wrapped = wrapBodyText(row.body, bodyWidth, row.maxLines)
  const contPrefix = " ".repeat(prefixWidth)
  return wrapped.map((line, idx) => {
    const styled = row.formatBody ? row.formatBody(line) : line
    return fitWide(`${idx === 0 ? row.prefix : contPrefix}${styled}`, innerWidth)
  })
}

function buildCompactLine(
  snapshot: ThreadSummarySnapshot,
  style: StyleBuilder,
  maxWidth: number
): string {
  const badgeColor = style.add(snapshot.badge.color)
  const fixedPrefix = snapshot.phase === "working" ? "" : `${badgeColor(snapshot.badge.icon)} `

  const suffixParts: string[] = []
  if (snapshot.stepsProgress) {
    suffixParts.push(style.dim(` ${snapshot.stepsProgress.done}/${snapshot.stepsProgress.total}`))
  }
  if (snapshot.alert) {
    suffixParts.push(badgeColor(` · ${snapshot.badge.label}`))
  }
  const suffix = suffixParts.join("")

  const available = Math.max(8, maxWidth - stringWidth(fixedPrefix) - stringWidth(suffix))
  return `${fixedPrefix}${fitWide(snapshot.goal, available)}${suffix}`
}

export function buildExpandedLayout(
  snapshot: ThreadSummarySnapshot,
  style: StyleBuilder,
  innerWidth: number,
  maxTotalRows: number
): ExpandedHudLayout {
  const safeInnerWidth = Math.max(10, innerWidth)
  const safeMaxRows = Math.max(1, maxTotalRows)
  const fit = (s: string) => fitWide(s, safeInnerWidth)
  const headerWidth = Math.max(8, safeInnerWidth - 2) // leading 1-cell status icon + 1-cell gap

  const progressPlain = snapshot.stepsProgress
    ? ` ${snapshot.stepsProgress.done}/${snapshot.stepsProgress.total}`
    : ""
  const goalRow: Extract<ExpandedRow, { kind: "item" }> = {
    body: snapshot.goal,
    formatBody: (line) => style.bold(line),
    kind: "item",
    maxLines: 1,
    prefix: "",
    priority: 2,
    suffixPlain: progressPlain,
    suffixStyled: progressPlain ? style.dim(progressPlain) : "",
    wrappable: true,
  }

  const bodyRows: ExpandedRow[] = []
  const reservedTail = snapshot.alert ? 1 : 0
  let remaining = Math.max(0, safeMaxRows - 1 - reservedTail)

  // 1. Implementation checklist when plan/steps exist; otherwise user's recent conversation topics.
  if (snapshot.steps.length > 0 && remaining > 0) {
    const maxSteps = Math.min(snapshot.steps.length, Math.min(MAX_VISIBLE_STEPS, remaining))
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
      const isActive = step.status === "in_progress" || step.status === "failed"
      bodyRows.push({
        body: step.content,
        formatBody: formatStepBody(step.status, style),
        kind: "item",
        maxLines: 1,
        prefix: `  ${icon} `,
        priority: isActive ? 3 : 5,
        wrappable: isActive,
      })
      remaining -= 1
    }
    if (snapshot.steps.length > visibleSteps.length && remaining > 0) {
      bodyRows.push({
        kind: "literal",
        text: fit(style.dim(`  … 他 ${snapshot.steps.length - visibleSteps.length} 件`)),
      })
      remaining -= 1
    }
  } else if (remaining > 0) {
    const showActiveTool = snapshot.phase === "working" && Boolean(snapshot.activeTool)
    const topicBudget = showActiveTool ? Math.max(0, remaining - 1) : remaining
    const visibleTopics =
      topicBudget > 0
        ? snapshot.userTopics.slice(-Math.min(snapshot.userTopics.length, topicBudget))
        : []
    for (let i = 0; i < visibleTopics.length; i++) {
      const isLatest = i === visibleTopics.length - 1
      bodyRows.push({
        body: visibleTopics[i]!,
        formatBody: isLatest ? undefined : (line) => style.muted(line),
        kind: "item",
        maxLines: 1,
        prefix: `  ${style.dim("›")} `,
        priority: isLatest ? 3 : 4,
      })
      remaining -= 1
    }
    if (showActiveTool && snapshot.activeTool && remaining > 0) {
      bodyRows.push({
        body: snapshot.activeTool,
        formatBody: (line) => style.dim(line),
        kind: "item",
        maxLines: 1,
        prefix: `  ${style.info("▸")} `,
        priority: 4,
      })
      remaining -= 1
    }
  }

  // 2. Single-line alert only when user action / attention is required.
  if (snapshot.alert && safeMaxRows >= 2) {
    const alertStyle = formatAlertStyle(snapshot.alert.kind, style)
    bodyRows.push({
      body: snapshot.alert.text,
      formatBody: alertStyle.color,
      kind: "item",
      maxLines: 1,
      prefix: `  ${alertStyle.color(alertStyle.glyph)} `,
      priority: 1,
      wrappable: true,
    })
  }

  // Spend surplus vertical budget on wrapping key overflowing items (alert, goal, active step)
  // up to 2 lines each while keeping history lists crisp at 1 line per item.
  let extraRows = Math.max(0, safeMaxRows - (1 + bodyRows.length))
  if (extraRows > 0) {
    const wrappable: {
      availableWidth: number
      row: Extract<ExpandedRow, { kind: "item" }>
    }[] = [
      { availableWidth: headerWidth, row: goalRow },
      ...bodyRows
        .filter(
          (row): row is Extract<ExpandedRow, { kind: "item" }> =>
            row.kind === "item" && row.wrappable === true
        )
        .map((row) => ({
          availableWidth: Math.max(8, safeInnerWidth - stringWidth(row.prefix)),
          row,
        })),
    ].toSorted((a, b) => a.row.priority - b.row.priority)

    for (const { availableWidth, row } of wrappable) {
      if (extraRows <= 0) break
      const textWidth =
        stringWidth(row.body.replace(/\s+/g, " ").trim()) + stringWidth(row.suffixPlain ?? "")
      if (textWidth <= availableWidth) continue
      row.maxLines = MAX_ITEM_WRAP_LINES
      extraRows -= 1
    }
  }

  const headerLines = formatHeaderLines(goalRow, headerWidth, style)
  const bodyLines: string[] = []
  for (const row of bodyRows) {
    if (row.kind === "literal") {
      bodyLines.push(row.text)
    } else {
      bodyLines.push(...formatPrefixedLines(row, safeInnerWidth))
    }
  }
  return { bodyLines, headerLines }
}

export function buildExpandedLines(
  snapshot: ThreadSummarySnapshot,
  style: StyleBuilder,
  innerWidth: number,
  maxTotalRows: number
): string[] {
  const { bodyLines, headerLines } = buildExpandedLayout(snapshot, style, innerWidth, maxTotalRows)
  const badgeColor = style.add(snapshot.badge.color)
  const iconPrefix = `${badgeColor(snapshot.badge.icon)} `
  const prefixedHeader = headerLines.map((line, idx) => `${idx === 0 ? iconPrefix : "  "}${line}`)
  return [...prefixedHeader, ...bodyLines]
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

  /** Toggle between expanded view and compact pill (or force-open expanded when auto-hidden/off). */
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
    const loading = state.working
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
      if (rows - reserve - EXPANDED_VERTICAL_MARGIN < MIN_AUTO_EXPANDED_HEIGHT) return false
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
    const maxTotalRows = memo(() =>
      Math.max(1, this.#rows.get() - uiReserve() - EXPANDED_VERTICAL_MARGIN)
    )
    const hasBody = memo(() => {
      if (maxTotalRows() <= 1) return false
      const current = snap()
      return (
        current.steps.length > 0 ||
        current.userTopics.length > 0 ||
        current.alert !== undefined ||
        (current.phase === "working" && current.activeTool !== undefined)
      )
    })

    const visible = memo(() => {
      const mode = this.#mode.get()
      if (mode === "hidden") return false
      if (this.#hasBlockingOverlay()) return false
      if (mode === "expanded" && this.#forceVisible.get()) {
        return this.#rows.get() >= MIN_EXPANDED_ROWS
      }
      return this.#canAutoShow(mode)
    })

    const compactView = (): Node => {
      const pill = box(
        {
          flexDirection: "row",
          gap: 1,
          maxWidth: computeCompactHudWidth(this.#cols.get()),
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
      effect(() => {
        pill.state.maxWidth = computeCompactHudWidth(this.#cols.get())
      })
      return pill
    }

    const expandedView = (): Node => {
      const card = box(
        {
          flexDirection: "column",
          maxWidth: computeExpandedHudWidth(this.#cols.get()),
          padding: [0, 1],
          style: "overlay",
          width: "fit",
        },
        box(
          { flexDirection: "row", gap: 1, width: "fit" },
          show(
            {
              children: () =>
                spinner({
                  color: memo(() => snap().badge.color),
                  frames: "circle",
                  running: isWorking,
                }),
              when: isWorking,
            },
            {
              children: () =>
                text(
                  ({ style }) => {
                    const current = snap()
                    return style.add(current.badge.color)(current.badge.icon)
                  },
                  { wrap: "none" }
                ),
              when: memo(() => !isWorking()),
            }
          ),
          text(
            ({ style }) => {
              const innerWidth = Math.max(12, computeExpandedHudWidth(this.#cols.get()) - 2)
              return buildExpandedLayout(
                snap(),
                style,
                innerWidth,
                maxTotalRows()
              ).headerLines.join("\n")
            },
            { wrap: "none" }
          )
        ),
        show({
          children: () =>
            text(
              ({ style }) => {
                const innerWidth = Math.max(12, computeExpandedHudWidth(this.#cols.get()) - 2)
                return buildExpandedLayout(
                  snap(),
                  style,
                  innerWidth,
                  maxTotalRows()
                ).bodyLines.join("\n")
              },
              { wrap: "none" }
            ),
          when: hasBody,
        })
      )
      effect(() => {
        card.state.maxWidth = computeExpandedHudWidth(this.#cols.get())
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
