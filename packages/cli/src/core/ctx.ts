import type { Agent, AgentOptions } from "@zaly/agent"
import type { Session } from "@zaly/agent/session"
import type { ModelOpts } from "@zaly/ai"
import type { Config, ConfigManager } from "@zaly/config"
import type { MaybePromise } from "@zaly/shared"
import type { LogEntry, LogLevel } from "@zaly/shared/logger"
import type { Node, Renderer } from "@zaly/tui"
import type { Dialog } from "@zaly/tui/services/dialog"
import type { NotifProps } from "@zaly/tui/services/notifier"
import type { Picker } from "@zaly/tui/services/picker"
import type { ThemeCollection } from "@zaly/tui/themes"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type { TextContent } from "@zaly/tui/widgets/text"
import type { AcpBackend } from "../acp/backend.ts"
import type { AcpBridgeToolName } from "../acp/mcp-server.ts"
import type { BtwLaunchPayload } from "../app/btw-launcher.ts"
import type { CliEvents, CliSlots, Flags } from "../types.ts"

import { defaultTools } from "@zaly/config"
import { WidgetCollection } from "@zaly/plugin/widgets"
import { Emitter, toError } from "@zaly/shared"
import { LazyCache } from "@zaly/shared/cache"
import { isHeadless } from "@zaly/shared/env"
import { BaseLogger, installLogger, Logger } from "@zaly/shared/logger"
import { dotenv, zalyPaths } from "@zaly/shared/paths"
import { text } from "@zaly/tui/widgets/text"
import { join } from "pathe"
import { resolveAcpBridgeTools } from "../acp/mcp-server.ts"
import { PluginManager } from "./plugins.ts"
import { createTimings } from "./timings.ts"

const systemEnv: NodeJS.ProcessEnv = { ...process.env }

export class CliContext extends BaseLogger {
  #logger: Logger
  #cache = new LazyCache<CliSlots>()
  #flush: (() => Promise<void>)[] = []
  #dispose: (() => MaybePromise)[] = []
  #afterCleanup: (() => void)[] = []
  #config?: ConfigManager
  #startedWithAcp = false
  #startupLogs: LogEntry[] = []
  #agent?: Agent
  #acp?: AcpBackend
  #btwPayload?: BtwLaunchPayload
  #cleanup?: Promise<void>
  systemEnv = systemEnv
  events = new Emitter<CliEvents>()
  renderer?: Renderer
  readonly #exitPromise = Promise.withResolvers<number>()
  #exitCode?: number
  #plugins?: PluginManager
  #widgets?: WidgetCollection
  #dialog?: Dialog
  #ac = new AbortController()

  constructor(
    public flags: Flags = {},
    public timings = createTimings()
  ) {
    super()
    this.#logger = new Logger(
      { name: "cli" },
      {
        filter: (entry) => {
          if (
            entry.msg.length === 1 &&
            typeof entry.msg[0] === "string" &&
            entry.msg[0].match(/^\(node:\d+\) \[MODULE_TYPELESS_PACKAGE_JSON\] Warning:/)
          )
            return false
        },
        level: flags.debug ? "debug" : "info",
      }
    )
    this.#dispose.push(installLogger(this.#logger))
    this.#dispose.push(() => this.#ac.abort())
    this.#logger.attach("cli", (entry) => {
      if (this.#logger.sinks.has("tui")) return
      this.#startupLogs.push(entry)
      void this.reporter().then((c) => c.$log(entry))
    })
  }

  get signal(): AbortSignal {
    return this.#ac.signal
  }

  waitExit(): Promise<number> {
    return this.#exitPromise.promise
  }

  get exitCode(): number | undefined {
    return this.#exitCode
  }

  get exiting(): boolean {
    return this.#exitCode !== undefined
  }

  exit(code = 0): void {
    if (this.exiting) return
    this.#exitCode = code
    try {
      this.renderer?.stop()
    } finally {
      void this.events.emit("exit", { code })
      this.#exitPromise.resolve(code)
    }
  }

  notify = (msg: TextContent, opts: NotifProps = {}): Overlay | void => {
    const level: LogLevel = opts.level ?? "info"
    const ret: (string | Node)[] = []
    if (opts.title) ret.push(`# ${opts.title}\n`)
    ret.push(typeof msg === "string" ? msg : text(msg))
    this.#logger[level](...ret)
  }

  pick: Picker["pick"] = () => {
    throw new Error("Picker not initialized yet")
  }

  get $dialog(): Dialog | undefined {
    return this.#dialog
  }

  get dialog(): Dialog {
    if (!this.#dialog) throw new Error("Dialog not initialized yet")
    return this.#dialog
  }

  set dialog(dialog: Dialog) {
    this.#dialog = dialog
  }

  input: Dialog["input"] = (...args) => this.dialog.input(...args)

  confirm: Dialog["confirm"] = (...args) => this.dialog.confirm(...args)

  overlay: Dialog["overlay"] = (...args) => this.dialog.overlay(...args)

  get headless(): boolean {
    return (
      isHeadless ||
      this.flags.prompt !== undefined ||
      this.flags.format !== undefined ||
      !!this.flags.json
    )
  }

  get startupLogs(): LogEntry[] {
    return this.#startupLogs
  }

  get logger(): Logger {
    return this.#logger
  }

  $log(level: LogLevel, ...msg: unknown[]): void {
    this.#logger[level](...msg)
  }

  get plugins(): PluginManager {
    return (this.#plugins ??= new PluginManager(this))
  }

  get widgets(): WidgetCollection {
    return (this.#widgets ??= new WidgetCollection())
  }

  get effectiveAgent(): string | undefined {
    if (this.#acp) return this.#acp.agent.id
    if (this.#agent) return undefined
    if (this.flags.local === true) return undefined
    const flag = this.flags.agent?.trim()
    if (flag) {
      if (["local", "none", "zaly"].includes(flag.toLowerCase())) return undefined
      return flag
    }
    if ((this.flags.agentCmd?.trim().length ?? 0) > 0) return undefined
    const configured = this.#config?.$.agent?.trim()
    if (!configured || ["local", "none", "zaly"].includes(configured.toLowerCase())) {
      return undefined
    }
    return configured
  }

  get isAcp(): boolean {
    if (this.#acp) return true
    if (this.#agent) return false
    if (this.flags.local === true) return false
    const flag = this.flags.agent?.trim()
    if (flag && ["local", "none", "zaly"].includes(flag.toLowerCase())) return false
    return (this.flags.agentCmd?.trim().length ?? 0) > 0 || this.effectiveAgent !== undefined
  }

  get effectiveAgentTools(): AcpBridgeToolName[] {
    if (this.flags.agentTools === false) return []
    const configured = this.#config?.$.agentTools
    if (this.flags.agentTools === true) {
      return resolveAcpBridgeTools(
        Array.isArray(configured) && configured.length > 0 ? configured : true
      )
    }
    return resolveAcpBridgeTools(configured)
  }

  get acp(): AcpBackend | undefined {
    return this.#acp
  }

  set acp(backend: AcpBackend | undefined) {
    this.#acp = backend
  }

  /** Loaded handoff payload when this Zaly process was spawned as an external `/btw` side panel. */
  get btwPayload(): BtwLaunchPayload | undefined {
    return this.#btwPayload
  }

  get $agent(): Agent | undefined {
    return this.#agent
  }

  get agent(): Agent {
    if (this.#agent) return this.#agent
    throw new Error("agent not loaded yet")
  }

  set agent(agent: Agent) {
    this.#agent = agent
    void this.events.emit("agent", { agent })
  }

  async releaseLocalAgent(): Promise<void> {
    const agent = this.#agent
    const session = agent?.session ?? (await this.#cache.get("session"))
    this.#agent = undefined
    this.#cache.forget("session")
    try {
      await Promise.all([agent?.dispose(), this.#plugins?.dispose()])
    } finally {
      await session?.close()
    }
  }

  async startLocalSession(): Promise<Session> {
    // ACP startup flags can refer to an external session. Always use a fresh managed file.
    const { loadSession } = await import("@zaly/agent/session")
    return this.session(await loadSession())
  }

  async session(spec?: AgentOptions["session"]): Promise<Session> {
    if (spec !== undefined) this.#cache.forget("session")
    if (this.#agent) return this.#agent.session
    return this.#cache.need("session", async () => {
      if (spec) {
        const { createAgentSession } = await import("@zaly/agent")
        return createAgentSession(spec)
      }
      const { bootstrapSession } = await import("./session.ts")
      return await bootstrapSession(this.flags)
    })
  }

  reporter() {
    return this.#cache.need("console", async () => {
      const { CliReporter } = await import("./reporter.ts")
      const c = new CliReporter(this)
      this.#flush.push(() => c.flush())
      return c
    })
  }

  async flush() {
    await this.#cache.wait()
    await Promise.all(this.#flush.map((fn) => fn()))
  }

  reset(key: keyof CliSlots): void {
    this.#cache.forget(key)
  }

  dotenv(): Promise<string[]> {
    return this.#cache.need("dotenv", async () =>
      dotenv(zalyPaths.config, { apply: true }).then((env) => Object.keys(env).toSorted())
    )
  }

  get config(): ConfigManager {
    if (this.#config) return this.#config
    throw new Error("config not loaded yet")
  }

  get $() {
    return this.config.$
  }

  async loadConfig(): Promise<ConfigManager> {
    if (this.#config) return this.#config
    if (this.flags.btwFile && !this.#btwPayload) {
      const { consumeBtwLaunchFile } = await import("../app/btw-launcher.ts")
      const payload = consumeBtwLaunchFile(this.flags.btwFile)
      if (payload) {
        this.#btwPayload = payload
        this.#applyBtwPayload(payload)
      }
    }
    await this.dotenv()
    const { loadConfig } = await import("@zaly/config")
    let trust: Config["trust"] = undefined
    if (this.flags.trust !== undefined) trust = this.flags.trust ? "always" : "never"
    this.#config = await this.timings.span("config", () =>
      loadConfig({
        ...(this.#btwPayload?.cwd ? { cwd: this.#btwPayload.cwd } : {}),
        disabled: (["commands", "plugins", "skills", "themes"] as const).filter(
          (t) => this.flags[t] === false
        ),
        logger: this.logger.child("config"),
        settings: {
          tools: this.flags.tools,
          trust,
          ui: {
            theme: this.flags.theme,
          },
        },
      })
    )
    // CLI model flags belong to the backend selected at launch. Keep the
    // file settings intact for a later /agent local, even after config updates.
    this.#startedWithAcp = this.isAcp
    return this.#config
  }

  #applyBtwPayload(payload: BtwLaunchPayload): void {
    const validReasoning = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
    const reasoning =
      payload.reasoning && (validReasoning as readonly string[]).includes(payload.reasoning)
        ? (payload.reasoning as (typeof validReasoning)[number])
        : undefined
    let agentFlags: Partial<Flags> = {}
    if (payload.local) {
      agentFlags = { local: this.flags.local ?? true }
    } else if (payload.agent) {
      agentFlags = { agent: this.flags.agent ?? payload.agent }
    }
    const next: Flags = {
      ...this.flags,
      ...agentFlags,
      ...(payload.agentCmd ? { agentCmd: this.flags.agentCmd ?? payload.agentCmd } : {}),
      ...(payload.agentMode ? { agentMode: this.flags.agentMode ?? payload.agentMode } : {}),
      ...(payload.agentTools !== undefined
        ? { agentTools: this.flags.agentTools ?? payload.agentTools }
        : {}),
      ...(payload.model ? { model: this.flags.model ?? payload.model } : {}),
      ...(reasoning ? { reasoning: this.flags.reasoning ?? reasoning } : {}),
      ...(payload.initialPrompt
        ? { initialPrompt: this.flags.initialPrompt ?? payload.initialPrompt }
        : {}),
      ...(payload.localSessionPath
        ? { session: this.flags.session ?? payload.localSessionPath }
        : {}),
    }
    this.flags = next
  }

  get localModelFlags(): Pick<Flags, "model" | "reasoning"> {
    return this.#startedWithAcp ? {} : this.flags
  }

  async theme() {
    const themes = await this.themes()
    return themes.active
  }

  themes(): Promise<ThemeCollection> {
    return this.#cache.need("themes", async () => {
      const { themeCollection } = await import("@zaly/tui/themes")

      const ret = await themeCollection()
      let loaded = false
      const refresh = async (notify = false) => {
        loaded = false
        ret.paths = await this.config.resources.themes()
        try {
          ret.active = await ret.load(this.$.ui.theme)
          loaded = true
        } catch (error) {
          if (notify) {
            this.notify(`Failed to load theme **${this.$.ui.theme}**:\n${toError(error).message}`, {
              level: "error",
              title: "Theme Load Error",
            })
          }
        }
      }

      ret.on("register", async ({ value: theme }) => {
        if (theme.id === this.$.ui.theme) await refresh()
      })

      this.events.on("plugins", async () => {
        if (!loaded) await refresh(true)
      })

      ret.on("active:before", (event) => {
        if (this.$.ui.shiki !== "auto") event.next = { ...event.next, shiki: this.$.ui.shiki }
      })
      await refresh()
      this.config.on("refresh", () => void refresh())
      return ret
    })
  }

  tools() {
    return this.#cache.need("tools", async () => {
      const { toolCollection } = await import("@zaly/agent")
      const ret = await toolCollection([...defaultTools])
      this.config.on("refresh", () => (ret.active = this.$.tools)) // Update active tools on config refresh
      return ret
    })
  }

  mcp() {
    return this.#cache.need("mcp", async () => {
      const { loadMcp } = await import("./mcp.ts")
      return loadMcp(this)
    })
  }

  models() {
    return this.#cache.need("models", async () => {
      const auth = await this.auth()
      const { modelCollection } = await import("@zaly/ai")
      return modelCollection({ auth, json: this.config.models, logger: this.logger.child("model") })
    })
  }

  async loadModel(m?: ModelOpts, opts: { notify?: boolean; reload?: boolean } = {}) {
    if (!m && this.agent.model && !opts.reload) return this.agent.model

    m ??=
      this.agent.model?.id ??
      this.localModelFlags.model ??
      this.agent.session.settings.modelId ??
      this.$.model ??
      this.config.state.$.lastModel

    if (!m) return

    const models = await this.models()
    try {
      const ret = await models.load(m)
      if (!this.headless && this.config.state.$.lastModel !== ret.id)
        await this.config.state.set(["lastModel"], ret.id)
      models.active = ret
      return ret
    } catch (error) {
      if (opts.notify) {
        const modelId = typeof m === "string" ? m : m.id
        this.notify(`Failed to load model **${modelId}**:\n${toError(error).message}`, {
          level: "error",
          title: "Model Load Error",
        })
      }
    }
  }

  prompts() {
    return this.#cache.need("prompts", async () => {
      const { promptCollection } = await import("@zaly/agent")
      const ret = await promptCollection()
      ret.register({
        default: true,
        name: "config",
        text: async () => await this.config.prompt(),
      })
      return ret
    })
  }

  auth() {
    return this.#cache.need("auth", async () => {
      const { AuthManager } = await import("@zaly/ai")
      return AuthManager.load(join(zalyPaths.env.state, "auth.json"), {
        bash: this.config.$.system.bash,
        logger: this.logger.child("auth"),
      })
    })
  }

  onAfterCleanup(fn: () => void): void {
    this.#afterCleanup.push(fn)
  }

  cleanup(): Promise<void> {
    return (this.#cleanup ??= Promise.resolve().then(() => this.#disposeResources()))
  }

  async #disposeResources(): Promise<void> {
    const errors: unknown[] = []
    const attempt = async (fn: () => void | Promise<void>) => {
      try {
        await fn()
      } catch (error) {
        errors.push(error)
        this.logger.error(error)
      }
    }

    await attempt(() => this.exit())
    this.logger.detach("tui")
    await attempt(() => this.#agent?.stop({ reason: "CLI exiting" }))
    await this.#plugins?.loading.catch(() => {})
    const preserveRestore = this.#exitCode === 143 || this.#exitCode === 129
    await attempt(() => this.#acp?.dispose({ preserveRestore }))
    await attempt(async () => {
      const mcp = await this.#cache.get("mcp")?.catch(() => undefined)
      await mcp?.close()
    })
    await attempt(() => this.#agent?.dispose())
    await attempt(async () => {
      const session = this.#agent?.session ?? (await this.#cache.get("session"))
      await session?.close()
    })
    await attempt(() => this.#plugins?.dispose())
    await attempt(() => this.flush())
    await Promise.all(this.#dispose.map(attempt))
    for (const fn of this.#afterCleanup.splice(0)) {
      try {
        fn()
      } catch {}
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, "CLI cleanup failed")
  }
}
