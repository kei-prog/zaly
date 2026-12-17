import type { SessionNode } from "@zaly/agent/session"
import type { Message, StreamEvent, ToolCallPart, ToolResult } from "@zaly/ai"
import type { Setter } from "@zaly/tui"
import type { App } from "./app.ts"

import { signal, toAccessor } from "@zaly/tui"
import { BrowseHandoffs } from "./browse-handoffs.ts"
import { getCopyHistory } from "./copy-history.ts"
import { hasSessionNodeWidget, messageWidgets, sessionNodeWidgets } from "./message.ts"
import { getToolHistory } from "./tool-history.ts"
import { assistantMessage } from "./widgets/assistant.ts"
import { compactionMarker } from "./widgets/compaction.ts"
import { reasoningMessage, shouldShowReasoning } from "./widgets/reasoning.ts"
import { toolCall, ToolView } from "./widgets/tool.ts"

type StreamingWidget =
  | {
      type: "text" | "reasoning"
      setContent: Setter<string>
      setPending: Setter<boolean>
    }
  | {
      type: "message"
      setPending: Setter<boolean>
      setMessage?: (m: Message) => void
    }

type ForType<T extends StreamingWidget["type"]> = Extract<StreamingWidget, { type: T }>
type ToolDelta = Extract<StreamEvent, { type: "tool-call-delta" }>
type StreamingTool = {
  id?: string
  name?: string
  args: string
  finalized: boolean
  view?: ToolView
  snapshot?: ReturnType<ToolView["snapshot"]>
}

class AgentStream {
  #active?: StreamingWidget
  #joinPrevious = false
  #ac?: AbortController
  #pending = new Map<string, ForType<"message">>()
  #tools = new Map<string, StreamingTool>()
  #toolsPending = signal(false)
  #handoffs: BrowseHandoffs

  constructor(public app: App) {
    this.#handoffs = new BrowseHandoffs(app)
    this.attach()
  }

  #flushActive(): void {
    this.#active?.setPending(false)
    this.#active = undefined
  }

  flush(): void {
    const hadActive = this.#active !== undefined
    this.#flushActive()
    this.#toolsPending.set(false)
    for (const entry of this.#tools.values()) {
      entry.snapshot = entry.view?.snapshot()
      entry.view = undefined
      entry.args = ""
    }
    this.#tools.clear()
    this.#handoffs.clear()
    if (hadActive) getCopyHistory(this.app)?.touch()
  }

  reset(): void {
    this.#ac?.abort()
    this.flush()
    for (const pending of this.#pending.values()) pending.setPending(false)
    this.#pending.clear()
    this.#joinPrevious = false
  }

  set active(widget: StreamingWidget | undefined) {
    this.#flushActive()
    this.#active = widget
  }

  get<T extends StreamingWidget["type"]>(type: T): ForType<T> | undefined {
    return this.#active?.type === type ? (this.#active as ForType<T>) : undefined
  }

  #entry(key: string): StreamingTool {
    const existing = this.#tools.get(key)
    if (existing) return existing
    this.#toolsPending.set(true)
    const entry: StreamingTool = { args: "", finalized: false }
    this.#tools.set(key, entry)
    return entry
  }

  #cwd(): string {
    return this.app.acp?.cwd ?? this.app.agent.ctx.cwd
  }

  #appendTool(entry: StreamingTool, call?: ToolCallPart): void {
    if (entry.view || !entry.name) return
    this.#flushActive()
    const name = entry.name
    const join = this.#joinPrevious
    this.#joinPrevious = true
    const initial: ToolCallPart = call ?? {
      id: entry.id ?? "",
      name,
      params: entry.args,
      type: "tool-call",
    }
    const cwd = this.#cwd()
    const tasks = this.app.acp ? undefined : this.app.agent.tasks
    const history = getToolHistory(this.app)
    const hint = history?.reserve(entry.id)
    const mode = toAccessor(() =>
      this.app.state.mode === "preview" && this.app.$.ui.collapsedTools.includes(name)
        ? "compact"
        : this.app.state.mode
    )
    entry.view = new ToolView({
      call: initial,
      cwd,
      join,
      mode,
      pending: toAccessor(() => this.#toolsPending.get() && entry.view?.toolResult === undefined),
      tasks,
    })
    if (hint !== undefined) history?.attach(hint, entry.view)
    this.app.renderer.stream.append(
      () => {
        if (entry.view) return toolCall(entry.view, this.app.ctx.widgets)
        if (!entry.snapshot) return []
        const view = new ToolView({ ...entry.snapshot, cwd, join, mode, tasks })
        view.close()
        if (hint !== undefined) history?.attach(hint, view)
        return toolCall(view, this.app.ctx.widgets)
      },
      { revive: true }
    )
  }

  #findTool(call: ToolCallPart): StreamingTool | undefined {
    const entries = [...this.#tools.values()]
    return (
      entries.find((entry) => entry.id === call.id) ??
      entries.find((entry) => !entry.id && !entry.finalized && entry.name === call.name)
    )
  }

  onToolDelta(event: ToolDelta): void {
    const entry = this.#entry(`delta:${event.key}`)
    if (entry.finalized) return
    entry.id ??= event.id
    if (!entry.name && event.name) entry.name = event.name
    entry.args = event.args ?? entry.args + (event.delta ?? "")
    this.#appendTool(entry)
    const view = entry.view
    if (view && (view.call.params !== entry.args || (entry.id && view.call.id !== entry.id))) {
      view.call = { ...view.call, id: entry.id ?? view.call.id, params: entry.args }
    }
  }

  onToolCall(call: ToolCallPart): void {
    this.#flushActive()
    const entry = this.#findTool(call) ?? this.#entry(`call:${call.id}`)
    entry.id = call.id
    entry.name ??= call.name
    entry.finalized = true
    this.#appendTool(entry, call)
    if (entry.view) {
      entry.view.call = call
      getToolHistory(this.app)?.touch()
    }
  }

  onToolCalls(calls: ToolCallPart[]): void {
    for (const call of calls) this.onToolCall(call)
  }

  onToolResult(call: ToolCallPart, result: ToolResult): void {
    const view = this.#findTool(call)?.view
    if (view) {
      view.result = result
      getToolHistory(this.app)?.touch()
    }
  }

  onDelta(type: "text" | "reasoning", delta: string): void {
    if (type === "reasoning" && !shouldShowReasoning(this.app)) {
      if (this.#active?.type === "reasoning") this.#flushActive()
      return
    }
    let active = this.get(type)
    if (!active) {
      const [content, setContent] = signal("")
      const [pending, setPending] = signal(true)
      const cwd = this.#cwd()
      const join = this.#joinPrevious
      this.#joinPrevious = type === "reasoning"
      const copyHistory = type === "text" ? getCopyHistory(this.app) : undefined
      const copy = copyHistory?.reserve("assistant")
      this.app.renderer.stream.append(
        () => {
          if (type === "text") {
            const node = assistantMessage({ content, cwd, pending })
            if (copy) {
              copyHistory?.attach(copy, content)
              node.state.spanId = copy.id
            }
            return node
          }
          return reasoningMessage({
            content,
            cwd,
            join,
            mode: toAccessor(() => this.app.state.mode),
            pending,
          })
        },
        { revive: true }
      )
      active = { setContent, setPending, type }
      this.active = active
    }
    active.setContent((prev) => prev + delta)
  }

  onPending(messages: readonly Message[]): void {
    const entries = messageWidgets(messages, this.app, {
      cwd: this.#cwd(),
      pending: true,
    })
    for (const mf of entries) {
      if (mf.setPending)
        this.#pending.set(mf.id, {
          setMessage: mf.setMessage,
          setPending: mf.setPending,
          type: "message",
        })
      if (mf.widgets.length) this.#joinPrevious = false
      for (const w of mf.widgets) this.app.renderer.stream.append(w, { revive: true })
    }
  }

  onMessage(message: Message): void {
    const pending = message.id ? this.#pending.get(message.id) : undefined
    if (pending && message.id) {
      this.#flushActive()
      pending.setMessage?.(message)
      pending.setPending(false)
      this.#pending.delete(message.id)
      return
    }
    const kind = message.kind ?? (message.role === "system" ? "system" : undefined)
    // Ordinary assistant/tool messages already have live previews.
    if (
      message.meta?.visible === false ||
      !kind ||
      !this.app.ctx.widgets.get("message", { kind, role: message.role })
    )
      return
    this.#flushActive()
    this.#joinPrevious = false
    const cwd = this.#cwd()
    this.app.renderer.stream.append(
      () =>
        messageWidgets([message], this.app, { cwd }).flatMap(({ widgets }) =>
          widgets.map((create) => create())
        ),
      { revive: true }
    )
  }

  onPendingDiscard(messages?: readonly Message[]): void {
    if (!messages) {
      for (const pending of this.#pending.values()) pending.setPending(false)
      this.#pending.clear()
      return
    }
    for (const message of messages) {
      if (!message.id) continue
      const pending = this.#pending.get(message.id)
      if (!pending) continue
      if (message.role === "user" && pending.setMessage) {
        const content =
          typeof message.content === "string"
            ? `${message.content} [cancelled]`
            : [...message.content, { text: " [cancelled]", type: "text" as const }]
        pending.setMessage({ ...message, content })
      }
      pending.setPending(false)
      this.#pending.delete(message.id)
    }
  }

  onSessionNode(node: SessionNode<"custom" | "state">): void {
    if (!hasSessionNodeWidget(node, this.app)) return
    this.#flushActive()
    this.#joinPrevious = false
    this.app.renderer.stream.append(
      () =>
        sessionNodeWidgets(node, this.app).flatMap(({ widgets }) =>
          widgets.map((create) => create())
        ),
      { revive: true }
    )
  }

  attach(): this {
    this.reset()
    this.#ac = new AbortController()
    const opts = { signal: this.#ac.signal }
    const { acp } = this.app
    if (acp) {
      acp.on(
        "session-reset",
        () => {
          this.flush()
          for (const pending of this.#pending.values()) pending.setPending(false)
          this.#pending.clear()
          this.#joinPrevious = false
          getCopyHistory(this.app)?.clear()
          getToolHistory(this.app)?.clear()
          this.app.renderer.stream.reset()
        },
        opts
      )
      acp.on("pending", ({ messages }) => this.onPending(messages), opts)
      acp.on("pending-discard", ({ messages }) => this.onPendingDiscard(messages), opts)
      acp.on("message", ({ message }) => this.onMessage(message), opts)
      acp.on(
        "stream-event",
        ({ event }) => {
          if (event.type === "reasoning-delta" && event.delta !== "")
            this.onDelta("reasoning", event.delta)
          else if (event.type === "text-delta" && event.delta !== "")
            this.onDelta("text", event.delta)
          else if (event.type === "tool-call-delta") this.onToolDelta(event)
          else if (event.type === "tool-call") this.onToolCall(event)
        },
        opts
      )
      acp.on(
        "tool-calls",
        ({ calls, replay }) => {
          this.onToolCalls(calls)
          if (!replay) for (const call of calls) this.#handoffs.track(call)
        },
        opts
      )
      acp.on(
        "tool-result",
        ({ call, result }) => {
          this.#handoffs.finish(call.id)
          this.onToolResult(call, result)
        },
        opts
      )
      acp.on("step-end", () => this.flush(), opts)
      acp.on(
        "stop",
        () => {
          this.flush()
          this.onPendingDiscard()
        },
        opts
      )
      return this
    }

    const { agent } = this.app
    agent.ctx.on(
      "session",
      () => {
        getCopyHistory(this.app)?.clear()
        getToolHistory(this.app)?.clear()
        this.attach()
      },
      opts
    )
    agent.session.on(
      "node",
      ({ node }) => {
        if (node.type === "message") this.onMessage(node.message)
        else if (node.type === "custom" || node.type === "state") this.onSessionNode(node)
      },
      opts
    )
    agent.session.on(
      "compact",
      () => {
        this.#joinPrevious = false
        this.app.renderer.stream.append(() => compactionMarker())
      },
      opts
    )
    agent.on("pending", ({ messages }) => this.onPending(messages), opts)
    agent.on(
      "stream-event",
      ({ event }) => {
        if (event.type === "reasoning-delta" && event.delta !== "")
          this.onDelta("reasoning", event.delta)
        else if (event.type === "text-delta" && event.delta !== "")
          this.onDelta("text", event.delta)
        else if (event.type === "tool-call-delta") this.onToolDelta(event)
        else if (event.type === "tool-call") this.onToolCall(event)
      },
      opts
    )
    agent.on("tool-calls", ({ calls }) => this.onToolCalls(calls), opts)
    agent.on("tool-result", ({ call, result }) => this.onToolResult(call, result), opts)
    agent.on("step-end", () => this.flush(), opts)
    agent.on("stop", () => this.flush(), opts)
    return this
  }
}

/** Bridge live agent events to reactive message and tool previews. */
export function attachStream(app: App): AgentStream {
  return new AgentStream(app)
}
