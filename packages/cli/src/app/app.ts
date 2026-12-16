import type { Agent } from "@zaly/agent"
import type { ConfigManager } from "@zaly/config"
import type { AppStartup } from "@zaly/plugin"
import type { ActionDef, Actions, Node, Renderer, SignalStore } from "@zaly/tui"
import type { InputValue } from "@zaly/tui/widgets/input"
import type { AcpBackend, acpAgentState } from "../acp/backend.ts"
import type { CliContext } from "../core/ctx.ts"
import type { Span } from "../core/timings.ts"
import type { AppState as InternalAppState } from "../types.ts"
import type { attachAcpCommands } from "./acp-commands.ts"
import type { Composer } from "./composer.ts"
import type { BlockedStatus, Osc7501BlockedKind } from "./program-status.ts"
import type { attachStream } from "./stream.ts"

import { Spawn, TextStream } from "@zaly/shared/process"
import { createRenderer, createStore, effect, memo, signal, toAccessor, untrack } from "@zaly/tui"
import { Dialog } from "@zaly/tui/services/dialog"
import { Notifier } from "@zaly/tui/services/notifier"
import { Picker } from "@zaly/tui/services/picker"
import { agentState, loadAgent } from "../core/agent.ts"
import { shouldResumeLatest } from "../core/session.ts"
import { CopyHistory } from "./copy-history.ts"
import { attachLocalSessionTitle } from "./local-session-title.ts"
import { attachProgramStatus } from "./program-status.ts"
import { ToolHistory } from "./tool-history.ts"
import { BtwController } from "./widgets/btw.ts"
import { createReasoningVisibility } from "./widgets/reasoning.ts"
import { ThreadSummaryController } from "./widgets/thread-summary.ts"
import { createAutoCollapseTools } from "./widgets/tool-group.ts"
import { appUi, autocompleteOverlay } from "./widgets/ui.ts"

export type { AppState as InternalAppState } from "../types.ts"

type AcpPreloadResult =
  | {
      acpAgentState: typeof acpAgentState
      attachAcpCommands: typeof attachAcpCommands
      attachStream: typeof attachStream
      backend: AcpBackend
    }
  | { error: unknown }

/**
 * App = the long-lived glue between Agent and Renderer. Startup is
 * split into three phases so the UI paints before the agent loads:
 *
 *   A. sync           createRenderer → mount UI → first paint
 *   B. session+agent  loadSession → replay history; buildAgent → wire
 *
 * Phase A paints the UI before Phase B runs in the
 * background; the composer's `busy` signal gates submit until Phase B
 * completes, so typing during load is fine but Enter is a no-op.
 */
export class App {
  #ctx: CliContext
  #renderer!: Renderer
  #notifier!: Notifier
  #picker!: Picker
  #composer!: Composer
  switching = false
  #loading = true
  // Logs added during the loading phase are sticky until the agent is ready,
  // so that the user can see them (will be at the bottom of the stream)
  #stickyLogs: Node[] = []
  #state: SignalStore<InternalAppState>
  #copyHistory = new CopyHistory()
  #toolHistory = new ToolHistory()
  #working = signal(0)
  readonly browseBlocked = signal<BlockedStatus | undefined>(undefined)
  #blocked = signal<BlockedStatus | undefined>(undefined)
  #startupQueue: InputValue[] = []
  #startupQueueSignal = signal<readonly InputValue[]>([])
  #reasoningVisibility: ReturnType<typeof createReasoningVisibility>
  #autoCollapseTools: ReturnType<typeof createAutoCollapseTools>
  #programStatus?: { dispose: () => void }
  #localSessionTitle?: { dispose: () => void }
  #btw?: BtwController
  #threadSummary?: ThreadSummaryController
  #acpCleanup?: () => void
  #agentStream?: { attach: () => unknown; reset: () => void }
  #initActionsPromise?: Promise<void>

  private constructor(ctx: CliContext) {
    this.#ctx = ctx
    ctx.events.on("exit", () => {
      this.#acpCleanup?.()
      this.#acpCleanup = undefined
    })
    this.#state = createStore<InternalAppState>(
      {
        ...(ctx.isAcp && ctx.effectiveAgent ? { agentName: ctx.effectiveAgent } : {}),
        busy: true,
        cwd: ctx.config.paths.cwd,
        footer: structuredClone(ctx.config.$.ui.footer),
        header: structuredClone(ctx.config.$.ui.header),
        scroll: { below: 0, offset: 0, total: 0 },
        ...(ctx.btwPayload ? { btwPanel: { forked: false } } : {}),
        startup: { ready: {} },
        status: "loading",
        working: true,
      },
      { equals: { usage: false } }
    )
    this.#reasoningVisibility = createReasoningVisibility(this.ctx.config)
    this.#autoCollapseTools = createAutoCollapseTools(this.ctx.config)
  }

  notify: Notifier["notify"] = (msg, opts) => this.#notifier.notify(msg, opts)
  pick: Picker["pick"] = (options) =>
    this.#picker.pick({
      maxHeight: this.$.ui.listHeight,
      ...options,
    })

  get config(): ConfigManager {
    return this.#ctx.config
  }

  get $() {
    return this.#ctx.config.$
  }

  get renderer(): Renderer {
    return this.#renderer
  }

  get picker(): Picker {
    return this.#picker
  }

  get agent(): Agent {
    return this.#ctx.agent
  }

  get acp(): AcpBackend | undefined {
    return this.#ctx.acp
  }

  get state(): InternalAppState {
    return this.#state
  }

  get composer(): Composer {
    return this.#composer
  }

  get actions(): Actions {
    return this.#renderer.actions
  }

  get ctx(): CliContext {
    return this.#ctx
  }

  get copyHistory(): CopyHistory {
    return this.#copyHistory
  }

  get toolHistory(): ToolHistory {
    return this.#toolHistory
  }

  get blocked(): BlockedStatus | undefined {
    return this.#blocked.get()
  }

  get threadSummary(): ThreadSummaryController | undefined {
    return this.#threadSummary
  }

  get btw(): BtwController | undefined {
    return this.#btw
  }

  get showReasoning(): boolean {
    return this.#reasoningVisibility.get()
  }

  setShowReasoning(visible: boolean): void {
    this.#reasoningVisibility.set(visible)
  }

  get autoCollapseTools(): boolean {
    return this.#autoCollapseTools.get()
  }

  setAutoCollapseTools(enabled: boolean): void {
    this.#autoCollapseTools.set(enabled)
  }

  track(k: Partial<AppStartup> | keyof AppStartup["ready"]): void {
    const patch = typeof k === "string" ? { ready: { [k]: performance.now() } } : k
    this.#state.startup = {
      ...this.#state.startup,
      ...patch,
      ready: { ...this.#state.startup.ready, ...patch.ready },
    }
  }

  /** True if bootstrapping is complete and the app is interactive. */
  get ready(): boolean {
    if (this.switching || this.#loading) return false
    if (this.#ctx.acp !== undefined) return true
    return (
      this.#ctx.$agent !== undefined &&
      untrack(() => !!this.#state.startup.ready.replay && !!this.#state.startup.ready.agent)
    )
  }

  /** True while startup is still in flight and user submits can be queued until ready. */
  get canQueueStartupSubmit(): boolean {
    return this.#loading && !this.switching && this.#state.status !== "error" && !this.isExiting()
  }

  /** Reactive snapshot of messages queued by the user while startup completes. */
  get queuedStartupSubmits(): readonly InputValue[] {
    return this.#startupQueueSignal.get()
  }

  /** True while at least one message is queued in the startup submit queue. */
  get hasQueuedStartupSubmits(): boolean {
    return this.#startupQueue.length > 0
  }

  /** Hold a message submitted during startup so it dispatches automatically once ready. */
  enqueueStartupSubmit(item: InputValue): void {
    this.#startupQueue.push({ attachments: [...item.attachments], value: item.value })
    this.#startupQueueSignal.set([...this.#startupQueue])
  }

  /**
   * Cancel any startup-queued messages and restore their text back into the composer
   * so the user can edit or discard them without losing what they typed.
   */
  cancelStartupQueue(): boolean {
    if (this.#startupQueue.length === 0) return false
    this.#restoreStartupQueue()
    return true
  }

  #restoreStartupQueue(items?: readonly InputValue[]): void {
    const drained = items ? [...items] : this.#startupQueue.splice(0)
    if (!items) this.#startupQueueSignal.set([])
    if (drained.length === 0) return
    const restored = drained
      .map((item) => item.value)
      .filter((v) => v.trim().length > 0)
      .join("\n")
    const hadAttachments = drained.some((item) => item.attachments.length > 0)
    if (restored.length > 0) {
      try {
        const current = this.#composer.value
        this.#composer.value = current.trim().length > 0 ? `${restored}\n${current}` : restored
      } catch {}
    }
    if (hadAttachments) {
      this.notify("Queued attachments were cleared — please re-attach if needed.", {
        level: "info",
      })
    }
  }

  static async run(ctx: CliContext): Promise<void> {
    const app = new App(ctx)
    let cleanupBtwPid: (() => void) | undefined
    if (ctx.btwPayload?.panelPidFile) {
      const { registerBtwPanelPid } = await import("./btw-launcher.ts")
      cleanupBtwPid = registerBtwPanelPid(ctx.btwPayload.panelPidFile)
    }
    const acpPreload = ctx.isAcp ? app.#preloadAcp() : undefined
    try {
      await ctx.timings.span("renderer", () => app.#initRenderer())
    } catch (error) {
      cleanupBtwPid?.()
      if (acpPreload) {
        await acpPreload
          .then((res) => ("backend" in res ? res.backend.dispose() : undefined))
          .catch(() => {})
      }
      throw error
    }
    const interrupt = () => ctx.exit(130)
    const terminate = () => ctx.exit(143)
    const hangup = () => ctx.exit(129)
    const disposeStatus = () => {
      cleanupBtwPid?.()
      void app.#btw?.dispose()
      app.#localSessionTitle?.dispose()
      app.#threadSummary?.dispose()
      app.#programStatus?.dispose()
    }
    const restoreTerminal = () => {
      cleanupBtwPid?.()
      void app.#btw?.dispose()
      app.#localSessionTitle?.dispose()
      app.#threadSummary?.dispose()
      app.#programStatus?.dispose()
      app.renderer.stop()
    }
    process.on("SIGINT", interrupt)
    process.on("SIGTERM", terminate)
    process.on("SIGHUP", hangup)
    ctx.events.on("exit", disposeStatus)
    process.once("exit", restoreTerminal)
    try {
      const startup = app.#initSessionAndAgent(acpPreload).catch((error) => {
        if (!ctx.exiting) app.#handleInitError(error)
      })
      const code = await ctx.waitExit()
      if (code !== 0) process.exitCode = code
      await startup
    } finally {
      process.off("SIGINT", interrupt)
      process.off("SIGTERM", terminate)
      process.off("SIGHUP", hangup)
      ctx.events.off("exit", disposeStatus)
      process.off("exit", restoreTerminal)
    }
  }

  isExiting(): boolean {
    return this.#ctx.exiting
  }

  #mirror = Promise.resolve()

  async yank(text: string, opts?: { label?: string; mirror?: boolean }) {
    const { clipboard } = await import("@zaly/tui/clipboard")
    const ok = await this.ctx.logger.try(() => clipboard.write(text))
    if (ok) {
      const mirror = process.env.ZALY_COPY_MIRROR?.trim()
      if (opts?.mirror && mirror && process.platform === "darwin") {
        // Preserve copy order without blocking the local clipboard on SSH.
        this.#mirror = this.#mirror.then(async () => {
          await this.ctx.logger.try(async () => {
            const res = await new Spawn(mirror, [], {
              maxBuffer: 16_384,
              stderr: new TextStream(),
              stdin: text,
              stdout: false,
              timeout: 5000,
            }).result
            if (res.killed || res.code !== 0) {
              const detail = res.stderr.trim()
              const reason = res.killed
                ? `killed (${res.killReason ?? "unknown"})`
                : `exit ${res.code}`
              this.ctx.logger.warn(
                `Clipboard mirror failed (${reason})${detail ? `: ${detail}` : ""}`
              )
            }
          })
        })
      }
      const what = opts?.label
        ? `${opts.label} (${text.length} ${text.length === 1 ? "char" : "chars"})`
        : `${text.length} characters`
      this.notify(`Copied ${what} to clipboard`, {
        level: "info",
        timeout: 2000,
        title: "Clipboard",
      })
    }
  }

  /** Phase A — synchronous UI. No agent, no session. */
  async #initRenderer(): Promise<void> {
    const [{ box }, { createComposer }] = await Promise.all([
      import("@zaly/tui/widgets/box"),
      import("./composer.ts"),
    ])
    const mode = this.ctx.flags.mode ?? this.$.ui.mode

    const themes = await this.#ctx.themes()

    this.#renderer = await createRenderer({
      altScreen: mode === "fullscreen",
      defaultStyle: { bg: "bg", fg: "fg" },
      fixedFooterHeight: 5,
      hookSignals: false,
      images: toAccessor(() => this.$.ui.images),
      logger: this.#ctx.logger.child("renderer"),
      mouse: mode === "fullscreen",
      reporter: {
        stacktrace: this.#ctx.flags.debug,
        wrap: (node) => {
          const starting = untrack(() => !this.#state.startup.ready.replay)
          const n = box({ padding: [1, 0, 0, 0], sticky: starting }, node)
          if (starting) this.#stickyLogs.push(n)
          return n
        },
      },
      theme: themes.active,
      transparent: this.$.ui.transparent,
    })
    this.#ctx.renderer = this.#renderer
    this.#renderer.debug = !!this.#ctx.flags.debug

    themes.on("active", ({ active }) => (this.#renderer.theme = active))
    this.#renderer.on("system-theme", ({ theme }) => {
      if (themes.active.id === theme.id) themes.active = theme
    })

    this.ctx.config.on("refresh", () => (this.#renderer.transparent = this.$.ui.transparent))

    this.#renderer.selection.on("selection", async ({ text }) => {
      if (!this.$.ui.copyOnSelect) return
      if (text.trim() === "") return
      await this.yank(text, { mirror: true })
    })

    this.#renderer.stream.on("scroll", ({ offset, total, below }) => {
      this.#state.scroll = { below, offset, total }
    })

    this.#initActionsPromise = this.initActions()

    this.#notifier = new Notifier(this.#renderer.overlay)

    await this.#ctx.flush()
    if (this.isExiting()) return
    this.#ctx.notify = this.notify

    this.#composer = createComposer(this)
    this.#renderer.ui.add(() =>
      appUi({ app: this, composer: this.#composer, widgets: this.#ctx.widgets })
    )
    this.#picker = new Picker(this.#renderer.overlay, this.#composer.input)
    this.#ctx.pick = this.#picker.pick.bind(this.#picker)

    this.#ctx.dialog = new Dialog(this.renderer.overlay)

    this.#btw = new BtwController(this)

    this.#renderer.overlay.add(() =>
      autocompleteOverlay({
        actions: this.#renderer.actions,
        app: this,
        composer: this.#composer.input,
        enabled: memo(() => !this.#picker.isOpen() && !(this.#btw?.isOpen ?? false)),
      })
    )

    this.#threadSummary = new ThreadSummaryController(this)

    effect(() => {
      this.#state.working = this.#state.busy || this.#working.get() > 0
    })
    effect(() => this.#renderer.terminal.setProgress(this.#state.working ? "loading" : undefined))

    this.#renderer.start()
    this.#programStatus = attachProgramStatus({
      getBlocked: () => this.#blocked.get() ?? this.browseBlocked.get(),
      state: this.#state,
      writer: this.#renderer.terminal,
    })

    void import("./git.ts").then(({ watchGitBranch }) => {
      if (this.isExiting()) return
      const ac = new AbortController()
      this.ctx.events.on("exit", () => ac.abort())
      return watchGitBranch(
        this.config.paths.cwd,
        (branch) => (this.#state.gitBranch = branch),
        ac.signal
      )
    })

    // Replay logs that were captured during startup, before the renderer was ready.
    try {
      for (const log of this.#ctx.startupLogs) this.#renderer.logger.$log(log.level, ...log.msg)
    } catch (error) {
      this.#ctx.logger.error("Error replaying logs:", error)
    }

    await this.#renderer.render()
    this.track("ui")
  }

  async initActions(): Promise<void> {
    const { appActions } = await import("./actions.ts")
    this.#renderer.actions.register(appActions({ app: this }), { default: false })

    const keymap: Record<string, ActionDef> = {}
    for (const [id, pattern] of Object.entries(this.#ctx.config.$.keymap ?? {})) {
      const keys = typeof pattern === "string" ? [pattern] : pattern
      keymap[id] = { keys }
    }
    this.#renderer.actions.register(keymap, { default: false })
  }

  /** Show loading indicator until the returned disposable is disposed, or until the returned promise resolves. */
  withLoading(): Disposable
  withLoading<T>(fn: () => T): Promise<Awaited<T>>
  withLoading<T>(fn?: () => T): Disposable | Promise<Awaited<T>> {
    this.#working.set((n) => n + 1)

    let loading = true
    const done = () => {
      if (loading) this.#working.set((n) => n - 1)
      loading = false
    }

    if (!fn) return { [Symbol.dispose]: () => done() }

    return (async () => {
      try {
        return await fn()
      } finally {
        done()
      }
    })() as Promise<Awaited<T>>
  }

  /** Mark the session as blocked on user input (emits OSC 7501 `blocked`) until `fn` settles. */
  async withBlocked<T>(
    kind: Osc7501BlockedKind,
    msg: string | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = this.#blocked.get()
    const next: BlockedStatus = { kind, msg }
    this.#blocked.set(next)
    try {
      return await fn()
    } finally {
      if (this.#blocked.get() === next) {
        this.#blocked.set(prev)
      }
    }
  }

  #handleInitError(error: unknown): void {
    this.#ctx.logger.child("app").error(error)
    this.#state.lastError = error instanceof Error ? error.message : String(error)
    this.#state.busy = false
    this.#state.status = "error"
    this.#restoreStartupQueue()
    this.notify(error instanceof Error ? error.message : String(error), {
      level: "error",
    })
  }

  /** Phase B — load session first (cheap), paint replay, then build
   *  the agent (heavy). The user sees their conversation history
   *  before model resolution finishes. */
  async #initSessionAndAgent(acpPreload?: Promise<AcpPreloadResult>): Promise<void> {
    if (this.ctx.isAcp) {
      await this.ctx.timings.span("startup", (t) => t.span("acp", () => this.initAcp(acpPreload)))
      if (this.isExiting()) return
      if (this.ctx.flags.debug) console.debug(this.ctx.timings.format())
      this.track("agent")
      this.track("replay")
      this.#loading = false
      this.#state.busy = false
      this.#state.status = "ready"
      this.#applyBtwPanelState()
      for (const node of this.#stickyLogs) node.state.sticky = false
      this.#stickyLogs = []
      await this.#submitInitialPrompt()
      await this.#flushStartupQueue()
      return
    }

    await this.ctx.timings.span("startup", async (t) => {
      let serial = Promise.resolve<void>(undefined)

      const run = <T>(name: keyof AppStartup["ready"], fn: (span: Span) => Promise<T>) => {
        const start = async () => {
          if (this.isExiting()) return
          const result = await t.span(name, fn)
          this.track(name)
          return result
        }

        if (this.ctx.timings.parallel) return start()

        const result = serial.then(start)
        serial = result.then(
          () => undefined,
          () => undefined
        )
        return result
      }

      const session = run("session", () => this.ctx.session())
      const plugins = run("plugins", (tt) =>
        this.ctx.plugins
          .load({ span: tt, state: this.#state })
          .then((count) => this.track({ plugins: { count, ms: tt.duration } }))
      )

      // Let both startup tasks finish before propagating either failure.
      await Promise.allSettled([session, plugins])
      const [s] = await Promise.all([session, plugins])

      const tail = Promise.withResolvers()
      const history = run("replay", () =>
        import("./replay.ts").then(({ replay }) =>
          replay({
            app: this,
            header: true,
            onTail: () => tail.resolve(),
            session: s,
          })
        )
      )

      const agent = Promise.race([history, tail.promise]).then(() =>
        run("agent", () => this.initAgent())
      )

      // Dependent phases can fail while independent startup work is still running.
      await Promise.allSettled([agent, history])
      await Promise.all([agent, history])
    })

    if (this.isExiting()) return
    if (this.ctx.flags.debug) {
      console.info(`\`\`\`\n${this.ctx.timings.format()}\n\`\`\``)
      console.info(this.#state.startup)
    }

    // Hand control to the status signal
    this.#loading = false
    this.#state.busy = false
    this.#state.status = "ready"
    this.#applyBtwPanelState()
    for (const node of this.#stickyLogs) node.state.sticky = false
    this.#stickyLogs = []
    await this.#submitInitialPrompt()
    await this.#flushStartupQueue()

    void this.postStartup().catch((error) => {
      if (!this.isExiting()) this.#handleInitError(error)
    })
  }

  #applyBtwPanelState(): void {
    const payload = this.ctx.btwPayload
    if (!payload) return
    const forked = this.ctx.isAcp
      ? Boolean(this.acp?.forkedFromParent)
      : Boolean(payload.localSessionPath)
    this.#state.btwPanel = { forked }
    if (!this.ctx.flags.initialPrompt?.trim()) {
      const msg = forked
        ? "Side panel forked from parent conversation — main thread stays clean."
        : "Side panel ready with parent conversation context — main thread stays clean."
      this.notify(msg, { level: "info", timeout: 3500, title: "btw" })
    }
  }

  async #flushStartupQueue(): Promise<void> {
    if (this.#startupQueue.length === 0 || this.isExiting()) return
    await this.#initActionsPromise
    if (this.isExiting()) return
    while (this.#startupQueue.length > 0 && !this.isExiting()) {
      const next = this.#startupQueue.shift()!
      this.#startupQueueSignal.set([...this.#startupQueue])
      try {
        if (!this.#composer.validate(next.value)) {
          const remaining = this.#startupQueue.splice(0)
          this.#startupQueueSignal.set([])
          this.#restoreStartupQueue([next, ...remaining])
          return
        }
        // oxlint-disable-next-line no-await-in-loop
        await this.#composer.submit(next)
      } catch (error) {
        this.#ctx.logger.child("app").error(error)
        const remaining = this.#startupQueue.splice(0)
        this.#startupQueueSignal.set([])
        this.#restoreStartupQueue([next, ...remaining])
        this.notify(error instanceof Error ? error.message : String(error), {
          level: "error",
        })
        return
      }
    }
  }

  async #submitInitialPrompt(): Promise<void> {
    const value = this.ctx.flags.initialPrompt?.trim()
    if (!value || this.isExiting()) return
    try {
      await this.#initActionsPromise
      if (this.isExiting()) return
      if (!this.#composer.validate(value)) return
      await this.#composer.submit({ attachments: [], value })
    } catch (error) {
      this.#ctx.logger.child("app").error(error)
      this.notify(error instanceof Error ? error.message : String(error), {
        level: "error",
      })
    }
  }

  async initAgent(): Promise<void> {
    await this.#prepareLocal()
    if (!this.isExiting()) await this.#attachLocal()
  }

  async #prepareLocal(): Promise<void> {
    await loadAgent(this.ctx, {
      allow: async (req) => {
        const { allow } = await import("./permissions.ts")
        return await allow(req, this)
      },
    })
    if (this.isExiting()) return
    if (this.ctx.flags.mcp !== false && this.ctx.mcp.configuredNames().length > 0) {
      const summaries = await this.ctx.mcp.connectAll()
      for (const s of summaries) {
        if (s.state === "auth_required") {
          this.notify(`Remote MCP **${s.name}** requires login. Run \`/mcp login ${s.name}\`.`, {
            level: "warn",
          })
        } else if (s.state === "error" && s.error) {
          this.notify(`Remote MCP **${s.name}** failed: ${s.error}`, { level: "warn" })
        }
      }
    }
    if (this.isExiting()) return
    await this.#ctx.loadModel(undefined, { notify: true })
  }

  async #attachLocal(): Promise<void> {
    const { attachStream } = await import("./stream.ts")
    if (this.isExiting()) return
    const agent = this.agent
    agentState(agent, this.#state)
    this.#localSessionTitle?.dispose()
    this.#localSessionTitle = attachLocalSessionTitle({
      agent,
      env: this.#ctx.systemEnv,
      logger: this.#ctx.logger.child("title"),
      skip: Boolean(this.ctx.btwPayload),
      state: this.#state,
    })

    agent.ctx.on("session", async ({ session }) => {
      const { replay } = await import("./replay.ts")
      if (this.isExiting()) return
      void this.#btw?.resetAll()
      this.#copyHistory.clear()
      this.#toolHistory.clear()
      this.#state.plan = undefined
      this.renderer.stream.reset()
      await replay({ app: this, header: true, session })
    })

    if (this.#agentStream) this.#agentStream.attach()
    else this.#agentStream = attachStream(this)
  }

  async postStartup(): Promise<void> {
    if (this.isExiting()) return
    await import("./skills.ts").then(({ attachSkills }) => attachSkills(this))
    await this.loadResources()
  }

  #resetAgentView(): void {
    this.#acpCleanup?.()
    this.#acpCleanup = undefined
    this.#localSessionTitle?.dispose()
    this.#localSessionTitle = undefined
    this.#agentStream?.reset()
    void this.#btw?.resetAll()
    this.#copyHistory.clear()
    this.#toolHistory.clear()
    this.#state.plan = undefined
    this.#state.tasks = undefined
    this.#state.agentMode = undefined
    this.#state.agentName = undefined
    this.#state.agentTools = undefined
    this.#state.sessionTitle = undefined
    this.#state.lastReplyText = undefined
    this.#state.lastError = undefined
    this.#state.busy = false
    this.#state.status = "ready"
    this.#renderer.stream.reset()
  }

  async #releaseLocal(): Promise<void> {
    this.actions.delete({ source: "skills" })
    this.actions.delete({ source: "commands" })
    await this.ctx.releaseLocalAgent().catch((error) => this.ctx.logger.error(error))
  }

  async switchToLocal(): Promise<void> {
    const prev = this.acp
    if (!prev) return
    try {
      await this.ctx.startLocalSession()
      await this.ctx.plugins.load({ state: this.#state })
      await this.#prepareLocal()
    } catch (error) {
      await this.#releaseLocal()
      throw error
    }
    if (this.isExiting()) return
    this.#resetAgentView()
    this.#ctx.acp = undefined
    await this.#attachLocal()
    void this.postStartup().catch((error) => {
      if (!this.isExiting()) this.#handleInitError(error)
    })
    await prev.dispose().catch((error) => this.ctx.logger.error(error))
  }

  async #preloadAcp(): Promise<AcpPreloadResult> {
    try {
      const [
        { AcpBackend, acpAgentState },
        { resolveAcpAgent },
        { attachStream },
        { allowAcp },
        { askElicitation },
        { attachAcpCommands },
      ] = await Promise.all([
        import("../acp/backend.ts"),
        import("../acp/presets.ts"),
        import("./stream.ts"),
        import("./permissions.ts"),
        import("./elicitation.ts"),
        import("./acp-commands.ts"),
      ])

      const agent = resolveAcpAgent({
        agent: this.ctx.effectiveAgent,
        agentCmd: this.ctx.flags.agentCmd,
        configured: this.$.agents,
        env: this.ctx.systemEnv,
      })
      if (!agent) throw new Error("ACP agent configuration could not be resolved")

      const extraMcpServers =
        this.ctx.flags.mcp === false
          ? []
          : await this.ctx.mcp.resolveAcpForwardServers({
              forwardAll: this.ctx.flags.forwardMcp === true,
            })

      const btwPayload = this.ctx.btwPayload
      const resumeLatest = shouldResumeLatest(this.ctx.flags)
      const sessionId = this.ctx.flags.new ? undefined : this.ctx.flags.session
      const forkFromSessionId =
        this.ctx.flags.new || sessionId ? undefined : btwPayload?.parentAcpSessionId

      const btwReadOnly =
        Boolean(btwPayload) &&
        btwPayload?.readOnly !== false &&
        this.ctx.flags.permission === undefined &&
        this.ctx.flags.yolo !== true

      const backend = new AcpBackend({
        agent,
        cwd: this.config.paths.cwd,
        env: {
          ...this.ctx.systemEnv,
          ...agent.env,
        },
        extraMcpServers,
        ...(btwPayload?.systemHint ? { extraSystemHint: btwPayload.systemHint } : {}),
        ...(btwPayload?.contextExcerpt ? { fallbackContext: btwPayload.contextExcerpt } : {}),
        ...(forkFromSessionId ? { forkFromSessionId } : {}),
        logger: this.ctx.logger.child("acp"),
        mode: this.ctx.flags.agentMode,
        model: this.ctx.flags.model,
        onElicitation: (req, abortSignal) => askElicitation(req, this, abortSignal),
        onPermission: (req) => allowAcp(req, this),
        ...(btwReadOnly ? { readOnly: true } : {}),
        reasoning: this.ctx.flags.reasoning,
        resumeLatest,
        sessionId,
        stateFile: true,
        tools: this.ctx.effectiveAgentTools,
        version: typeof __VERSION__ === "string" ? __VERSION__ : "0.5.0",
      })

      // Overlap ACP bootstrap with Phase A renderer setup. New sessions have no
      // replay events to miss, so start the full session creation immediately;
      // resumed or forked sessions prepare transport + initialize first so
      // replay streams only after `attachStream` is mounted.
      const hasReplay = Boolean(sessionId ?? forkFromSessionId) || resumeLatest
      const preflight = hasReplay ? backend.prepare() : backend.start()
      preflight.catch(() => {})

      return {
        acpAgentState,
        attachAcpCommands,
        attachStream,
        backend,
      }
    } catch (error) {
      return { error }
    }
  }

  async initAcp(acpPreload?: Promise<AcpPreloadResult>): Promise<void> {
    const preloaded = await (acpPreload ?? this.#preloadAcp())
    if ("error" in preloaded) throw preloaded.error

    const { acpAgentState, attachAcpCommands, attachStream, backend } = preloaded
    if (this.isExiting()) {
      await backend.dispose()
      return
    }

    await this.#initActionsPromise
    if (this.isExiting()) {
      await backend.dispose()
      return
    }

    this.#ctx.acp = backend
    const detachState = acpAgentState(backend, this.#state)
    const detachCommands = attachAcpCommands(this, backend)
    const onStop = ({ error, kind }: { error?: Error; kind: string }) => {
      if (kind === "error" && error) this.notify(error.message, { level: "error" })
    }
    const onSessionReset = () => {
      void this.#btw?.resetAll()
    }
    backend.on("stop", onStop)
    backend.on("session-reset", onSessionReset)
    this.#acpCleanup = () => {
      backend.off("stop", onStop)
      backend.off("session-reset", onSessionReset)
      detachCommands()
      detachState()
    }
    this.#agentStream = attachStream(this)

    try {
      await backend.start()
    } catch (error) {
      this.#acpCleanup()
      this.#acpCleanup = undefined
      this.#ctx.acp = undefined
      await backend.dispose()
      throw error
    }

    if (this.isExiting()) return
  }

  /**
   * Live-switch the active ACP backend to another configured/built-in agent
   * without restarting Zaly. Keeps the previous session untouched if the new
   * agent fails to initialize.
   */
  async switchAcpAgent(
    agentId: string,
    opts?: { agentTools?: boolean | readonly string[] }
  ): Promise<AcpBackend> {
    const [
      { AcpBackend, acpAgentState },
      { resolveAcpAgent },
      { resolveAcpBridgeTools },
      { attachStream },
      { allowAcp },
      { askElicitation },
      { attachAcpCommands },
    ] = await Promise.all([
      import("../acp/backend.ts"),
      import("../acp/presets.ts"),
      import("../acp/mcp-server.ts"),
      import("./stream.ts"),
      import("./permissions.ts"),
      import("./elicitation.ts"),
      import("./acp-commands.ts"),
    ])

    const agent = resolveAcpAgent({
      agent: agentId,
      configured: this.$.agents,
      env: this.ctx.systemEnv,
    })
    if (!agent) throw new Error(`ACP agent \`${agentId}\` could not be resolved`)

    const prev = this.#ctx.acp
    if (prev) {
      prev.stop()
      await prev.waitIdle()
    }

    const extraMcpServers =
      this.ctx.flags.mcp === false
        ? []
        : await this.ctx.mcp.resolveAcpForwardServers({
            forwardAll: this.ctx.flags.forwardMcp === true,
          })

    const tools =
      opts?.agentTools !== undefined
        ? resolveAcpBridgeTools(opts.agentTools)
        : this.ctx.effectiveAgentTools

    const next = new AcpBackend({
      agent,
      cwd: this.config.paths.cwd,
      env: {
        ...this.ctx.systemEnv,
        ...agent.env,
      },
      extraMcpServers,
      logger: this.ctx.logger.child("acp"),
      onElicitation: (req, abortSignal) => askElicitation(req, this, abortSignal),
      onPermission: (req) => allowAcp(req, this),
      resumeLatest: false,
      stateFile: true,
      tools,
      version: typeof __VERSION__ === "string" ? __VERSION__ : "0.5.0",
    })

    try {
      await next.start()
    } catch (error) {
      await next.dispose()
      throw error
    }

    if (this.isExiting()) {
      await next.dispose()
      return next
    }

    if (!prev) {
      // A scheduled task could have started while the ACP process was launching.
      if (this.state.busy || this.agent.tasks.running().length) {
        await next.dispose()
        throw new Error("Local work started while connecting. Try again when idle.")
      }
      this.#agentStream?.reset()
      await this.#releaseLocal()
      if (this.isExiting()) {
        await next.dispose()
        return next
      }
    }
    this.#resetAgentView()
    this.#ctx.acp = next
    const detachState = acpAgentState(next, this.#state)
    const detachCommands = attachAcpCommands(this, next)
    const onStop = ({ error, kind }: { error?: Error; kind: string }) => {
      if (kind === "error" && error) this.notify(error.message, { level: "error" })
    }
    const onSessionReset = () => {
      void this.#btw?.resetAll()
    }
    next.on("stop", onStop)
    next.on("session-reset", onSessionReset)
    this.#acpCleanup = () => {
      next.off("stop", onStop)
      next.off("session-reset", onSessionReset)
      detachCommands()
      detachState()
    }
    if (this.#agentStream) this.#agentStream.attach()
    else this.#agentStream = attachStream(this)

    if (prev && prev !== next) {
      await prev.dispose().catch((error) => this.ctx.logger.error(error))
    }

    return next
  }

  async reload(): Promise<void> {
    await this.#ctx.config.refresh()
    await this.#ctx.plugins.load({ state: this.#state })
    await this.loadResources()
    this.notify("Plugins & resources **reloaded**.")
  }

  async loadResources(): Promise<void> {
    if (this.isExiting()) return
    const { pluginUpdates, installMissing } = await import("./plugins.ts")
    const installed = await installMissing(this)
    if (this.isExiting()) return
    if (!installed) void pluginUpdates(this)
    if (this.isExiting()) return
    await Promise.all([
      import("./commands.ts").then(({ loadCommands }) => loadCommands(this)),
      import("./resources.ts").then(({ notifyProjectResources }) => notifyProjectResources(this)),
    ])
    void this.missing()
  }

  async missing(): Promise<void> {
    const tools = await this.#ctx.tools()
    const missingTools = tools.missing()
    if (missingTools.length) {
      this.notify(
        `The following tools are **missing**: ${missingTools.map((t) => `\`${t}\``).join(", ")}`,
        { level: "warn" }
      )
    }
    const prompts = await this.#ctx.prompts()
    const missingPrompts = prompts.missing()
    if (missingPrompts.length) {
      this.notify(
        `The following prompts are **missing**: ${missingPrompts
          .map((t) => `\`${t}\``)
          .join(", ")}`,
        { level: "warn" }
      )
    }
  }
}
