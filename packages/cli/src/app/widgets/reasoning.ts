import type { WidgetMode } from "@zaly/plugin"
import type { Reactive } from "@zaly/tui"

import { memo, signal, unwrap } from "@zaly/tui"
import { markdown } from "@zaly/tui/widgets/markdown"
import { widget } from "@zaly/tui/widgets/widget"
import { bubble } from "./bubble.ts"

/**
 * A streaming-capable reasoning bubble. Distinct visual treatment from
 * `assistantMessage` (dimmed, plain text rather than markdown) so the
 * user can scan reasoning vs reply at a glance.
 *
 * Plain `text` (not `markdown`) on purpose: reasoning streams are usually
 * flowing prose, often half-formed; running them through a markdown
 * parser per token makes mid-stream output flicker. Word-wrap is enough.
 *
 * The `content` prop is `Reactive<string>` — pass a signal so each
 * delta-driven write re-renders only this bubble (not the whole stream).
 */

export function createReasoningVisibility(config: {
  readonly $: { readonly ui: { readonly reasoning: boolean } }
  readonly on: (event: "refresh" | "update", fn: () => void) => unknown
}): {
  readonly get: () => boolean
  readonly set: (visible: boolean) => void
} {
  let baseline = config.$.ui.reasoning
  const [visible, setVisible] = signal(baseline)
  const sync = () => {
    const next = config.$.ui.reasoning
    if (next !== baseline) {
      baseline = next
      setVisible(next)
    }
  }
  config.on("refresh", sync)
  config.on("update", sync)
  return { get: visible, set: setVisible }
}

export function shouldShowReasoning(app: {
  showReasoning?: boolean
  $?: { ui?: { reasoning?: boolean } }
}): boolean {
  return app.showReasoning ?? app.$?.ui?.reasoning ?? true
}

export function stripReasoningMarkers(text: string): string {
  return text.replaceAll("<!-- -->", "").trim()
}

export const reasoningMessage = widget(
  (props: {
    content: Reactive<string>
    cwd?: string
    pending?: Reactive<boolean>
    join?: boolean
    mode?: Reactive<WidgetMode>
  }) =>
    bubble(
      {
        compact: props.join ? memo(() => unwrap(props.mode) === "compact") : undefined,
        pending: props.pending,
        style: "reasoning",
      },
      markdown(
        memo(() => stripReasoningMarkers(unwrap(props.content))),
        { cwd: props.cwd, style: "quiet" }
      )
    )
)
