import type { SessionNode } from "@zaly/agent/session"
import type { Message, ToolResultPart } from "@zaly/ai"
import type { BubbleStyle, StreamWidget } from "@zaly/plugin"
import type { Accessor, Node, Setter } from "@zaly/tui"
import type { PropsOf } from "@zaly/tui/widgets/widget"
import type { App } from "./app.ts"

import { uuidv7 } from "@zaly/agent"
import { justText, toParts } from "@zaly/ai"
import { memo, signal } from "@zaly/tui"
import { widget } from "@zaly/tui/widgets/widget"
import { getCopyHistory } from "./copy-history.ts"
import { getToolHistory } from "./tool-history.ts"
import { assistantMessage } from "./widgets/assistant.ts"
import { bubble } from "./widgets/bubble.ts"
import { reasoningMessage } from "./widgets/reasoning.ts"
import { toolCall, ToolView } from "./widgets/tool.ts"
import { userMessage } from "./widgets/user.ts"

export type MessageWidgets = {
  id: string
  widgets: (() => Node)[]
  setPending?: Setter<boolean>
  setMessage?: (message: Message) => void
}

export type MessageWidgetsOpts = {
  cwd?: string | ((message: Message) => string | undefined)
  pending?: boolean
}

export function messageWidgets(
  messages: readonly Message[],
  app: App,
  opts: MessageWidgetsOpts = {}
): MessageWidgets[] {
  const reasoning = app.$.ui.reasoning
  const collapsed = new Set(app.$.ui.collapsedTools)
  const copyHistory = getCopyHistory(app)
  const ret: MessageWidgets[] = []
  // Pre-index tool results by call id. Single pass — tool messages
  // always follow their assistant in the conversation, but the index
  // decouples us from that ordering assumption.
  const results = new Map<string, ToolResultPart>()
  for (const m of messages) {
    if (m.role !== "tool" || m.meta?.visible === false) continue
    for (const part of m.content) results.set(part.id, part)
  }

  for (const m of messages) {
    if (m.meta?.visible === false) continue
    m.id ??= uuidv7()
    const cwd = typeof opts.cwd === "function" ? opts.cwd(m) : opts.cwd
    const [pending, setPending] = opts.pending ? signal(true) : []
    const custom = m.kind ? app.ctx.widgets.get("message", m.kind) : undefined
    if (custom) {
      const [message, setMessage] = signal(m)
      const props = {
        get message() {
          return message()
        },
      }
      const copy =
        m.role === "user" || m.role === "assistant" ? copyHistory?.reserve(m.role) : undefined
      ret.push({
        id: m.id,
        setMessage,
        setPending,
        widgets: [
          customWidget({
            defaultBubbleStyle: ["assistant", "user"].includes(m.role)
              ? (m.role as BubbleStyle)
              : "default",
            factory: custom,
            id: copy?.id,
            mark: m.role === "user" ? "user" : undefined,
            onCreate: copy
              ? () => copyHistory?.attach(copy, () => justText(message().content))
              : undefined,
            pending,
            props,
          }),
        ],
      })
    } else if (m.role === "user") {
      const [message, setMessage] = signal<Message<"user">>(m)
      const copy = copyHistory?.reserve("user")
      ret.push({
        id: m.id,
        setMessage: (next) => {
          if (next.role === "user") setMessage(next)
        },
        setPending,
        widgets: [
          () => {
            const node = userMessage({
              composer: app.composer,
              cwd,
              message,
              pending,
            })
            if (copy) {
              copyHistory?.attach(copy, () => justText(message().content))
              node.id(copy.id)
            }
            return node
          },
        ],
      })
    } else if (m.role === "assistant") {
      const widgets = toParts(m.content)
        .map((part) => {
          if (part.type === "text" && part.text !== "") {
            const copy = copyHistory?.reserve("assistant")
            return () => {
              const node = assistantMessage({ content: part.text, cwd, pending })
              if (copy) {
                copyHistory?.attach(copy, () => part.text)
                node.id(copy.id)
              }
              return node
            }
          } else if (part.type === "reasoning" && part.text !== "" && reasoning)
            return () => reasoningMessage({ content: part.text, cwd, pending })
          else if (part.type === "tool-call") {
            const history = getToolHistory(app)
            const hint = history?.reserve()
            return () => {
              const view = new ToolView({
                call: part,
                collapsed: collapsed.has(part.name),
                cwd: cwd ?? process.cwd(),
                hint,
                pending,
                result: results.get(part.id),
              })
              if (hint !== undefined) history?.attach(hint, view)
              return toolCall(view)
            }
          }
        })
        .filter((w) => w !== undefined)
      if (widgets.length > 0)
        ret.push({
          id: m.id,
          setPending,
          widgets,
        })
    }
  }
  return ret
}

/** Render immutable timeline records; unregistered kinds stay out of the transcript. */
export function sessionNodeWidgets(
  node: SessionNode<"custom" | "state">,
  app: App,
  opts: Pick<MessageWidgetsOpts, "pending"> = {}
): MessageWidgets | undefined {
  const custom = app.ctx.widgets.get(
    node.type === "custom" ? "session:custom" : "session:state",
    node.kind
  )
  if (!custom) return
  const [pending, setPending] = opts.pending ? signal(true) : []
  return {
    id: node.uuid,
    setPending,
    widgets: [
      customWidget({
        factory: custom,
        pending,
        props: { node } as PropsOf<typeof custom>,
      }),
    ],
  }
}

function customWidget<T extends StreamWidget>(opts: {
  factory: T
  props: PropsOf<T>
  pending?: Accessor<boolean>
  defaultBubbleStyle?: BubbleStyle
  id?: string
  mark?: string
  onCreate?: () => void
}) {
  const style = opts.factory.bubble ?? opts.defaultBubbleStyle
  return () => {
    const ret = bubble(
      {
        pending: opts.pending,
        style: memo(() => {
          if (style) return typeof style === "function" ? style(opts.props) : style
          return "default"
        }),
      },
      widget(opts.factory)(opts.props)
    )
    if (opts.mark) ret.state.mark = opts.mark
    if (opts.id) ret.id(opts.id)
    opts.onCreate?.()
    return ret
  }
}
