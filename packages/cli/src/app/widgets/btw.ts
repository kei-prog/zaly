import type { Node, RenderCtx, State } from "@zaly/tui"
import type { BoxStyle } from "@zaly/tui/widgets/box"
import type { Input } from "@zaly/tui/widgets/input"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { App } from "../app.ts"
import type { BtwAssistantEntry, BtwEntry, BtwToolItem, BtwTransportFactory } from "../btw.ts"

import { stringWidth, truncateAnsi } from "@zaly/shared/ansi"
import { effect, memo, signal } from "@zaly/tui"
import { Box, box } from "@zaly/tui/widgets/box"
import { divider } from "@zaly/tui/widgets/divider"
import { each } from "@zaly/tui/widgets/each"
import { input } from "@zaly/tui/widgets/input"
import { log } from "@zaly/tui/widgets/log"
import { overlay } from "@zaly/tui/widgets/overlay"
import { show } from "@zaly/tui/widgets/show"
import { spinner } from "@zaly/tui/widgets/spinner"
import { text } from "@zaly/tui/widgets/text"
import { BtwBranch, createDefaultBtwTransportFactory } from "../btw.ts"
import { assistantMessage } from "./assistant.ts"
import { bubble } from "./bubble.ts"
import { reasoningMessage, shouldShowReasoning } from "./reasoning.ts"

const BTW_OVERLAY_Z_INDEX = 55
const BTW_CHROME_ROWS = 11
const BTW_MIN_VERTICAL_MARGIN = 2

export type BtwOpenOptions = {
  forceNew?: boolean
  initialPrompt?: string
}

export type BtwControllerOptions = {
  transportFactory?: BtwTransportFactory
}

/**
 * Compute overlay width and scrollable transcript height for the current terminal size,
 * keeping top/bottom margin intact so row 0 scrollback is untouched.
 */
export function computeBtwOverlayDimensions(
  cols: number,
  rows: number
): {
  maxBodyRows: number
  width: number
} {
  const safeCols = cols > 0 ? cols : 96
  const safeRows = rows > 0 ? rows : 30
  const maxWidth = Math.max(24, safeCols - 2)
  const width = Math.min(maxWidth, Math.max(44, Math.min(112, Math.floor(safeCols * 0.88))))
  const maxOverlayRows = Math.min(safeRows - BTW_MIN_VERTICAL_MARGIN, Math.floor(safeRows * 0.84))
  const maxBodyRows = Math.max(5, maxOverlayRows - BTW_CHROME_ROWS)
  return { maxBodyRows, width }
}

function fitLine(s: string, maxWidth: number): string {
  if (maxWidth <= 0) return ""
  const out = truncateAnsi(s, maxWidth)
  if (stringWidth(out) <= maxWidth) return out
  return maxWidth > 1 ? truncateAnsi(s, maxWidth - 1) : ""
}

function renderHint(ctx: RenderCtx, keys: string, label: string): string {
  const s = ctx.style
  return `${s.syntaxDelimiter.dim("<")}${s.syntaxSpecial.dim(keys)}${s.syntaxDelimiter.dim(">")} ${s.muted(label)}`
}

function formatToolIcon(status: BtwToolItem["status"], s: RenderCtx["style"]): string {
  if (status === "error") return s.error("✗")
  if (status === "done") return s.success("✓")
  return s.accent("▸")
}

function formatTabMarker(busy: boolean, isCur: boolean): string {
  if (busy) return "▸"
  return isCur ? "●" : "○"
}

function formatBranchStatus(branch: BtwBranch, s: RenderCtx["style"]): string {
  switch (branch.status) {
    case "creating": {
      return s.accent("forking…")
    }
    case "running-tools": {
      return s.info(branch.activeTool ? `tool: ${branch.activeTool}` : "running tool…")
    }
    case "streaming": {
      return s.accent("answering…")
    }
    case "error": {
      return s.error("error")
    }
    default: {
      return s.dim(`${branch.turnCount()}T`)
    }
  }
}

function buildToolRows(tools: () => readonly BtwToolItem[]): Node {
  const items = memo(tools)
  return box(
    { flexDirection: "column", padding: [0, 0, 0, 3], width: "fill" },
    each({
      children: (item) =>
        text(
          ({ style: s }) => {
            const icon = formatToolIcon(item.status, s)
            const label = item.status === "done" ? s.dim(item.title) : s.muted(item.title)
            return `${icon} ${label}`
          },
          { wrap: "none" }
        ),
      items,
      key: (item) => `${item.callId}:${item.status}:${item.title}`,
    })
  )
}

function buildAssistantNode(
  entry: BtwAssistantEntry,
  cwd: string,
  showReasoning: () => boolean
): Node {
  const hasReasoning = memo(() => showReasoning() && entry.reasoning.get().trim().length > 0)
  const hasTools = memo(() => entry.tools.get().length > 0)
  const hasText = memo(() => entry.text.get().length > 0)
  const hasError = memo(() => Boolean(entry.error.get()))
  const showThinkingPlaceholder = memo(
    () => entry.pending.get() && !hasText() && !hasReasoning() && !hasTools() && !hasError()
  )

  return box(
    { flexDirection: "column", width: "fill" },
    show({
      children: () =>
        reasoningMessage({
          content: entry.reasoning.get,
          cwd,
          pending: memo(() => entry.pending.get() && !hasText()),
        }),
      when: hasReasoning,
    }),
    show({
      children: () => buildToolRows(entry.tools.get),
      when: hasTools,
    }),
    show({
      children: () =>
        assistantMessage({
          content: entry.text.get,
          cwd,
          pending: entry.pending.get,
        }),
      when: hasText,
    }),
    show({
      children: () =>
        bubble(
          { pending: entry.pending.get, style: "assistant" },
          text(({ style }) => style.dim("Thinking…"))
        ),
      when: showThinkingPlaceholder,
    }),
    show({
      children: () =>
        box(
          { padding: [1, 0, 0, 2], width: "fill" },
          log({
            content: memo(() => entry.error.get() ?? "Side branch error"),
            cwd,
            level: "error",
          })
        ),
      when: hasError,
    })
  )
}

function buildEntryNode(entry: BtwEntry, cwd: string, showReasoning: () => boolean): Node {
  if (entry.kind === "user") {
    return bubble({ style: "user" }, text(entry.text))
  }
  return buildAssistantNode(entry, cwd, showReasoning)
}

interface BtwTranscriptPaneState {
  autoFollow: () => boolean
  branchBusy: () => boolean
  branchCount: () => number
  maxBodyRows: () => number
  offset: () => number
  queuedCount: () => number
  revision: () => number
  showReasoning: () => boolean
}

/**
 * Scrollable viewport for the active side branch's conversation transcript.
 * Renders native Zaly message widgets (`user`, `assistant`, `reasoning`, tools),
 * slices them into a fixed height budget, and synchronizes the scroll footer on
 * the same frame.
 */
class BtwTranscriptPane extends Box<BtwTranscriptPaneState> {
  readonly #body: Node
  readonly #divider: Node
  readonly #inputBox: Node
  #lastMaxOffset = 0
  #lastPageStep = 1
  #lastStart = 0

  constructor(
    state: State<BoxStyle & BtwTranscriptPaneState>,
    body: Node,
    div: Node,
    inputBox: Node
  ) {
    super(state, body, div, inputBox)
    this.#body = body
    this.#divider = div
    this.#inputBox = inputBox
  }

  get maxOffset(): number {
    return this.#lastMaxOffset
  }

  get pageStep(): number {
    return this.#lastPageStep
  }

  get currentOffset(): number {
    return this.#lastStart
  }

  protected override async _render(ctx: RenderCtx): Promise<string[]> {
    void this.state.revision()
    void this.state.showReasoning()
    const width = Math.max(16, ctx.width)
    const [rawBodyRows, dividerRows, inputRows] = await Promise.all([
      this.#body.render({ ...ctx, width }),
      this.#divider.render({ ...ctx, width }),
      this.#inputBox.render({ ...ctx, width }),
    ])

    const bodyRows =
      rawBodyRows.length > 0
        ? rawBodyRows
        : [
            "",
            `  ${ctx.style.muted("この枝は現在の会話の文脈を引き継いでいます。")}`,
            `  ${ctx.style.dim("下の入力欄から何度でも質問できます（メイン会話には混ざりません）。")}`,
            "",
          ]

    // Trim transcript viewport if multi-line input grows past 3 rows.
    const inputOverflow = Math.max(0, inputRows.length - 3)
    const viewportRows = Math.max(4, this.state.maxBodyRows() - inputOverflow)
    const total = bodyRows.length
    const maxOffset = Math.max(0, total - viewportRows)
    this.#lastMaxOffset = maxOffset
    this.#lastPageStep = Math.max(1, Math.floor(viewportRows / 2))

    const start = this.state.autoFollow()
      ? maxOffset
      : Math.max(0, Math.min(this.state.offset(), maxOffset))
    this.#lastStart = start

    const visible = bodyRows.slice(start, start + viewportRows)
    const end = Math.min(total, start + visible.length)

    const s = ctx.style
    const range = total === 0 ? "0/0" : `${start + 1}–${end}/${total}`
    const escLabel = this.state.branchBusy() ? "stop" : "hide"
    const queued = this.state.queuedCount()
    const queuedBadge = queued > 0 ? `  ${s.warn(`+${queued} queued`)}` : ""

    const hints = [
      renderHint(ctx, "Enter", "send"),
      renderHint(ctx, "Esc", escLabel),
      renderHint(ctx, "Alt-n", "new"),
      ...(this.state.branchCount() > 1 ? [renderHint(ctx, "Alt-[/]", "switch")] : []),
      renderHint(ctx, "Alt-w", "close"),
      renderHint(ctx, "Ctrl-y", "copy"),
      renderHint(ctx, "PgUp/Dn", "scroll"),
    ]
    const footerRow = fitLine(
      `${s.muted(range)}${queuedBadge}  ${hints.join(s.delim(" • "))}`,
      width
    )

    return [...visible, ...dividerRows, ...inputRows, footerRow]
  }
}

/**
 * Manages multi-turn side-branch conversations (`/btw` / `Alt-b`) and their
 * floating overlay UI for an `App` instance.
 */
export class BtwController {
  readonly #app: App
  readonly #transportFactory: BtwTransportFactory
  readonly #preferInline: boolean
  readonly #branches = signal<readonly BtwBranch[]>([])
  readonly #activeId = signal<number | undefined>(undefined)
  readonly #open = signal(false)
  readonly #cols = signal(96)
  readonly #rows = signal(30)
  readonly #scrollOffset = signal(0)
  readonly #autoFollow = signal(true)

  #nextBranchId = 1
  #drafts = new Map<number, string>()
  #overlayNode?: Overlay
  #inputNode?: Input
  #paneNode?: BtwTranscriptPane
  #onResize?: () => void
  #onMouse?: ({ event }: { event: { kind: string; x: number; y: number } }) => void
  #disposed = false

  constructor(app: App, opts: BtwControllerOptions = {}) {
    this.#app = app
    this.#preferInline = Boolean(opts.transportFactory)
    this.#transportFactory = opts.transportFactory ?? createDefaultBtwTransportFactory(app)
    this.#cols.set(app.renderer.terminal.cols || 96)
    this.#rows.set(app.renderer.terminal.rows || 30)

    this.#onResize = app.renderer.terminal.onResize((cols, rows) => {
      this.#cols.set(cols || 96)
      this.#rows.set(rows || 30)
    })

    this.#onMouse = ({ event }) => {
      if (!this.#open.get() || !this.#paneNode) return
      if (event.kind === "wheel-up") this.#scrollBy(-3)
      else if (event.kind === "wheel-down") this.#scrollBy(3)
    }
    app.renderer.input.on("mouse", this.#onMouse as never)

    effect(() => {
      const list = this.#branches.get()
      let running = 0
      for (const b of list) {
        void b.revision
        if (b.busy) running += 1
      }
      this.#app.state.btwBranches = list.length > 0 ? { count: list.length, running } : undefined
    })
  }

  get isOpen(): boolean {
    return this.#open.get()
  }

  /** True when a custom in-process transport was injected (e.g. tests), bypassing external window launch. */
  get preferInline(): boolean {
    return this.#preferInline
  }

  get branches(): readonly BtwBranch[] {
    return this.#branches.get()
  }

  get activeBranch(): BtwBranch | undefined {
    const id = this.#activeId.get()
    if (id === undefined) return undefined
    return this.#branches.get().find((b) => b.id === id)
  }

  get overlayNode(): Overlay | undefined {
    return this.#overlayNode
  }

  get inputNode(): Input | undefined {
    return this.#inputNode
  }

  /**
   * Open the side-branch overlay.
   * - Reuses the most recent branch by default (so the user can continue chatting).
   * - Pass `forceNew: true` to fork a fresh branch from the current main conversation.
   * - Pass `initialPrompt` to submit a question immediately upon opening.
   */
  async open(opts: BtwOpenOptions = {}): Promise<BtwBranch> {
    if (this.#disposed) throw new Error("BtwController is disposed")

    let branch = opts.forceNew ? undefined : (this.activeBranch ?? this.#branches.get().at(-1))
    if (!branch) {
      branch = this.#createBranch()
    } else {
      this.#selectBranch(branch.id)
    }

    this.#ensureOverlayOpen()

    const prompt = opts.initialPrompt?.trim()
    if (prompt) {
      this.#autoFollow.set(true)
      void branch.send(prompt)
    }
    return branch
  }

  /** Toggle the overlay open/closed without destroying branch state. */
  async toggle(): Promise<void> {
    if (this.#open.get()) {
      this.hide()
      return
    }
    await this.open()
  }

  /** Hide the overlay and return focus to the main composer, keeping branches alive. */
  hide(): void {
    this.#saveDraft()
    this.#open.set(false)
    const node = this.#overlayNode
    this.#overlayNode = undefined
    this.#inputNode = undefined
    this.#paneNode = undefined
    if (node) {
      this.#app.renderer.overlay.close(node)
    }
    try {
      this.#app.composer.input.focus()
    } catch {}
  }

  /** Fork a brand-new branch from the current main-thread point and switch to it. */
  async newBranch(initialPrompt?: string): Promise<BtwBranch> {
    return this.open({ forceNew: true, initialPrompt })
  }

  /** Cycle to the previous or next branch. */
  switchBranch(delta: -1 | 1): BtwBranch | undefined {
    const list = this.#branches.get()
    if (list.length <= 1) return this.activeBranch
    const currentIdx = list.findIndex((b) => b.id === this.#activeId.get())
    const baseIdx = currentIdx === -1 ? 0 : currentIdx
    const nextIdx = (baseIdx + delta + list.length) % list.length
    const next = list[nextIdx]!
    this.#selectBranch(next.id)
    return next
  }

  /** Show a picker of all open side branches (plus a "New branch" item). */
  async pickBranch(): Promise<void> {
    const list = this.#branches.get()
    if (list.length === 0) {
      await this.open({ forceNew: true })
      return
    }
    const wasOpen = this.#open.get()
    if (wasOpen) this.hide()

    type PickItem = {
      branchId?: number
      desc: string
      name: string
      text: string
    }
    const items: PickItem[] = [
      ...list.map((b) => {
        const turns = b.turnCount()
        const status = b.busy ? "running" : b.status
        return {
          branchId: b.id,
          desc: `${turns} ${turns === 1 ? "turn" : "turns"} · ${status}`,
          name: `#${b.id} ${b.title}`,
          text: `#${b.id} ${b.title}`,
        }
      }),
      {
        desc: "Fork a fresh side branch from the current main conversation",
        name: "+ New branch",
        text: "new branch",
      },
    ]

    const activeIdx = list.findIndex((b) => b.id === this.#activeId.get())
    const picked = await this.#app.pick({
      active: activeIdx !== -1 ? activeIdx : undefined,
      items,
      sort: false,
      title: `Side branches (${list.length})`,
    })
    if (!picked) {
      if (wasOpen) this.#ensureOverlayOpen()
      return
    }
    if (picked.branchId === undefined) {
      await this.open({ forceNew: true })
      return
    }
    this.#selectBranch(picked.branchId)
    this.#ensureOverlayOpen()
  }

  /** Close and dispose the active (or specified) branch. */
  async closeBranch(branchId?: number): Promise<void> {
    const targetId = branchId ?? this.#activeId.get()
    if (targetId === undefined) return
    const list = this.#branches.get()
    const idx = list.findIndex((b) => b.id === targetId)
    if (idx === -1) return

    const [removed] = list.slice(idx, idx + 1)
    const remaining = list.filter((b) => b.id !== targetId)
    this.#drafts.delete(targetId)

    if (remaining.length === 0) {
      this.hide()
      this.#branches.set([])
      this.#activeId.set(undefined)
    } else {
      this.#branches.set(remaining)
      if (this.#activeId.get() === targetId) {
        const next = remaining[Math.min(idx, remaining.length - 1)]!
        this.#selectBranch(next.id)
      }
    }

    await removed.dispose()
  }

  /** Close all side branches (e.g. when switching or resetting the main session). */
  async resetAll(): Promise<void> {
    const list = this.#branches.get()
    this.#branches.set([])
    this.#activeId.set(undefined)
    this.#drafts.clear()
    this.hide()
    await Promise.all(list.map((b) => b.dispose().catch(() => {})))
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#onResize?.()
    this.#onResize = undefined
    if (this.#onMouse) {
      this.#app.renderer.input.off("mouse", this.#onMouse as never)
      this.#onMouse = undefined
    }
    await this.resetAll()
  }

  #createBranch(): BtwBranch {
    this.#saveDraft()
    const branch = new BtwBranch(this.#nextBranchId++, this.#transportFactory)
    this.#branches.set((prev) => [...prev, branch])
    this.#activeId.set(branch.id)
    this.#autoFollow.set(true)
    this.#scrollOffset.set(0)
    this.#restoreDraft(branch.id)
    return branch
  }

  #selectBranch(id: number): void {
    if (this.#activeId.get() === id) return
    this.#saveDraft()
    this.#activeId.set(id)
    this.#autoFollow.set(true)
    this.#scrollOffset.set(0)
    this.#restoreDraft(id)
  }

  #saveDraft(): void {
    const id = this.#activeId.get()
    const inp = this.#inputNode
    if (id === undefined || !inp) return
    const val = inp.state.value ?? ""
    if (val) this.#drafts.set(id, val)
    else this.#drafts.delete(id)
  }

  #restoreDraft(id: number): void {
    const inp = this.#inputNode
    if (!inp) return
    const draft = this.#drafts.get(id) ?? ""
    inp.state.value = draft
    inp.state.cursor = draft.length
  }

  #scrollBy(delta: number): void {
    const pane = this.#paneNode
    if (!pane) return
    const max = pane.maxOffset
    const base = this.#autoFollow.get() ? max : pane.currentOffset
    const next = Math.max(0, Math.min(max, base + delta))
    this.#scrollOffset.set(next)
    this.#autoFollow.set(next >= max)
  }

  #scrollToTop(): void {
    this.#scrollOffset.set(0)
    this.#autoFollow.set(false)
  }

  #scrollToBottom(): void {
    const pane = this.#paneNode
    this.#scrollOffset.set(pane ? pane.maxOffset : 0)
    this.#autoFollow.set(true)
  }

  async #copyLastReply(): Promise<void> {
    const reply = this.activeBranch?.lastAssistantText()
    if (!reply) {
      this.#app.notify("No side-branch reply to copy yet.", { level: "warn" })
      return
    }
    await this.#app.yank(reply, { label: "side-branch reply", mirror: true })
  }

  #ensureOverlayOpen(): void {
    if (this.#overlayNode && this.#open.get()) {
      this.#inputNode?.focus()
      return
    }

    const cwd = this.#app.acp?.cwd ?? this.#app.state.cwd
    const dims = memo(() => computeBtwOverlayDimensions(this.#cols.get(), this.#rows.get()))
    const activeBranch = memo(() => this.activeBranch)
    const activeEntries = memo(() => activeBranch()?.entries ?? [])
    const activeBusy = memo(() => activeBranch()?.busy ?? false)
    const activeQueued = memo(() => activeBranch()?.queuedCount ?? 0)
    const activeRevision = memo(() => activeBranch()?.revision ?? 0)
    const branchCount = memo(() => this.#branches.get().length)

    const borderTitle = memo(() => {
      const list = this.#branches.get()
      const cur = activeBranch()
      if (!cur) return "btw"
      const idx = list.findIndex((b) => b.id === cur.id)
      const countSuffix = list.length > 1 && idx !== -1 ? ` ${idx + 1}/${list.length}` : ""
      return `btw #${cur.id}${countSuffix}`
    })

    const headerBar = box(
      { flexDirection: "column", gap: 0, width: "fill" },
      box(
        { flexDirection: "row", gap: 1, width: "fill" },
        text(
          ({ style: s }) => {
            const list = this.#branches.get()
            const cur = activeBranch()
            if (!cur) return s.primary.bold("btw")
            const maxW = Math.max(16, dims().width - 24)
            if (list.length <= 1) {
              return fitLine(`${s.primary.bold("btw")} ${s.bold(`#${cur.id} ${cur.title}`)}`, maxW)
            }
            const tabs = list.map((b) => {
              const isCur = b.id === cur.id
              const marker = formatTabMarker(b.busy, isCur)
              const raw = `${marker} #${b.id} ${b.title}`
              return isCur ? s.accent.bold(raw) : s.muted(raw)
            })
            return fitLine(tabs.join(s.dim("  │  ")), maxW)
          },
          { flexGrow: 1, wrap: "none" }
        ),
        show({
          children: () =>
            spinner({
              color: "accent",
              frames: "circle",
              running: activeBusy,
            }),
          when: activeBusy,
        }),
        text(
          ({ style: s }) => {
            const cur = activeBranch()
            if (!cur) return ""
            return formatBranchStatus(cur, s)
          },
          { flexShrink: 0, wrap: "none" }
        )
      ),
      text(
        ({ style: s }) => {
          const cur = activeBranch()
          const fallbackNote = cur && !cur.forked ? " · context excerpt fallback" : ""
          return fitLine(
            s.dim(`Read-only Q&A branch · main thread stays clean${fallbackNote}`),
            Math.max(16, dims().width - 4)
          )
        },
        { wrap: "none" }
      )
    )

    const showReasoning = memo(() => shouldShowReasoning(this.#app))
    const transcriptBody = each({
      children: (entry) => buildEntryNode(entry, cwd, showReasoning),
      items: activeEntries,
      key: (entry) => entry.id,
    })

    const initialDraft =
      this.#activeId.get() !== undefined ? (this.#drafts.get(this.#activeId.get()!) ?? "") : ""
    const btwInput = input({
      maxHeight: 4,
      placeholder: "Ask a follow-up question in this branch… (Enter to send)",
      value: initialDraft,
    })
    btwInput.on("submit", ({ value }) => {
      const trimmed = value.trim()
      if (!trimmed) return
      const cur = this.activeBranch ?? this.#createBranch()
      this.#drafts.delete(cur.id)
      this.#autoFollow.set(true)
      void cur.send(trimmed)
    })
    this.#inputNode = btwInput

    const inputBox = box(
      {
        border: "rounded",
        borderStyle: "accent",
        flexDirection: "row",
        gap: 1,
        padding: [0, 1],
        width: "fill",
      },
      text(({ style }) => style.primary("❯"), { flexShrink: 0, width: 1, wrap: "none" }),
      btwInput
    )

    const pane = new BtwTranscriptPane(
      {
        autoFollow: this.#autoFollow.get,
        branchBusy: activeBusy,
        branchCount,
        maxBodyRows: () => dims().maxBodyRows,
        offset: this.#scrollOffset.get,
        queuedCount: activeQueued,
        revision: activeRevision,
        showReasoning,
        width: "fill",
      },
      transcriptBody,
      divider({ style: "border" }),
      inputBox
    )
    this.#paneNode = pane

    const node = this.#app.renderer.overlay.open(() => {
      const ov = overlay(
        {
          border: "rounded",
          borderStyle: "accent",
          borderTitle,
          borderTitleAlign: "right",
          borderTitleStyle: "accent",
          gap: 0,
          horizontalAnchor: "center",
          padding: [0, 1],
          removeOnClose: false,
          style: "overlay",
          verticalAnchor: "center",
          width: dims().width,
          x: 0.5,
          y: 0.5,
          zIndex: BTW_OVERLAY_Z_INDEX,
        },
        headerBar,
        divider({ style: "border" }),
        pane
      )

      effect(() => {
        ov.state.width = dims().width
      })

      ov.withActions({
        "btw.close-branch": {
          desc: "Close current side branch",
          fn: () => void this.closeBranch(),
          keys: ["alt-w"],
        },
        "btw.copy": {
          desc: "Copy last side-branch reply",
          fn: () => void this.#copyLastReply(),
          keys: ["ctrl-y"],
        },
        "btw.ctrl-c": {
          desc: "Clear branch input or hide overlay",
          fn: () => {
            if ((btwInput.state.value ?? "").length > 0) {
              btwInput.state.value = ""
              btwInput.state.cursor = 0
              return
            }
            this.hide()
          },
          keys: ["ctrl-c"],
        },
        "btw.new-branch": {
          desc: "Fork a new side branch",
          fn: () => void this.newBranch(),
          keys: ["alt-n"],
        },
        "btw.next-branch": {
          desc: "Switch to next side branch",
          fn: () => {
            this.switchBranch(1)
          },
          keys: ["alt-]"],
        },
        "btw.page-down": {
          desc: "Scroll side-branch transcript down",
          fn: () => this.#scrollBy(pane.pageStep),
          keys: ["pagedown"],
        },
        "btw.page-up": {
          desc: "Scroll side-branch transcript up",
          fn: () => this.#scrollBy(-pane.pageStep),
          keys: ["pageup"],
        },
        "btw.prev-branch": {
          desc: "Switch to previous side branch",
          fn: () => {
            this.switchBranch(-1)
          },
          keys: ["alt-["],
        },
        "btw.scroll-bottom": {
          desc: "Scroll side-branch transcript to bottom",
          fn: () => this.#scrollToBottom(),
          keys: ["ctrl-down"],
        },
        "btw.scroll-down": {
          desc: "Scroll side-branch transcript down 1 line",
          fn: () => this.#scrollBy(2),
          keys: ["alt-down"],
        },
        "btw.scroll-top": {
          desc: "Scroll side-branch transcript to top",
          fn: () => this.#scrollToTop(),
          keys: ["ctrl-up"],
        },
        "btw.scroll-up": {
          desc: "Scroll side-branch transcript up 1 line",
          fn: () => this.#scrollBy(-2),
          keys: ["alt-up"],
        },
        "btw.toggle": {
          desc: "Hide side-branch overlay",
          fn: () => this.hide(),
          keys: ["alt-b"],
        },
        "overlay.close": {
          desc: "Stop active side-branch turn or hide overlay",
          fn: () => {
            const cur = this.activeBranch
            if (cur && (cur.status === "streaming" || cur.status === "running-tools")) {
              cur.stop()
              return
            }
            this.hide()
          },
          keys: ["esc"],
        },
      })

      return ov
    })

    this.#overlayNode = node
    this.#open.set(true)
    btwInput.focus()
  }
}
