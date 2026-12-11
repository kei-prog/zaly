import type { WidgetCollection } from "@zaly/plugin/widgets"
import type { Accessor, Node } from "@zaly/tui"
import type { ToolView } from "./tool.ts"

import { effect, memo, signal } from "@zaly/tui"
import { box } from "@zaly/tui/widgets/box"
import { each } from "@zaly/tui/widgets/each"
import { show } from "@zaly/tui/widgets/show"
import { text } from "@zaly/tui/widgets/text"
import { widget } from "@zaly/tui/widgets/widget"
import { toolCall } from "./tool.ts"

const MAX_SUMMARY_NAMES = 4

export type ToolGroupSummary = {
  count: number
  errors: number
  hintRange?: string
  names: string
}

type ToolGroupItem = {
  id: number
  view: ToolView
}

export type ToolGroupProps = {
  collapsed: Accessor<boolean>
  items: Accessor<readonly ToolGroupItem[]>
  sticky: Accessor<boolean>
  widgets: WidgetCollection
}

export type ToolGroupController = {
  add: (view: ToolView) => void
  collapse: () => void
  release: () => void
}

export function createAutoCollapseTools(config: {
  readonly $: { readonly ui: { readonly autoCollapseTools: boolean } }
  readonly on: (event: "refresh" | "update", fn: () => void) => unknown
}): {
  readonly get: () => boolean
  readonly set: (enabled: boolean) => void
} {
  let baseline = config.$.ui.autoCollapseTools
  const [enabled, setEnabled] = signal(baseline)
  const sync = () => {
    const next = config.$.ui.autoCollapseTools
    if (next !== baseline) {
      baseline = next
      setEnabled(next)
    }
  }
  config.on("refresh", sync)
  config.on("update", sync)
  return { get: enabled, set: setEnabled }
}

export function shouldAutoCollapseTools(app: {
  autoCollapseTools?: boolean
  $?: { ui?: { autoCollapseTools?: boolean } }
}): boolean {
  return app.autoCollapseTools ?? app.$?.ui?.autoCollapseTools ?? false
}

export function summarizeToolGroup(views: readonly ToolView[]): ToolGroupSummary {
  const counts = new Map<string, number>()
  let errors = 0
  let firstHint: number | undefined
  let lastHint: number | undefined
  for (const view of views) {
    counts.set(view.name, (counts.get(view.name) ?? 0) + 1)
    if (view.result?.isError) errors += 1
    if (view.hint !== undefined) {
      firstHint ??= view.hint
      lastHint = view.hint
    }
  }
  const entries = [...counts.entries()]
  const shown = entries.slice(0, MAX_SUMMARY_NAMES)
  const extra = entries.length - shown.length
  const nameParts = shown.map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
  if (extra > 0) nameParts.push(`+${extra} more`)
  let hintRange: string | undefined
  if (firstHint !== undefined && lastHint !== undefined) {
    hintRange = firstHint === lastHint ? `#${firstHint}` : `#${firstHint} – #${lastHint}`
  }
  return {
    count: views.length,
    errors,
    ...(hintRange ? { hintRange } : {}),
    names: nameParts.join(", "),
  }
}

function summaryRow(items: Accessor<readonly ToolGroupItem[]>): Node {
  return box(
    { padding: [1, 0, 0, 1], width: "fill" },
    text(({ style }) => {
      const info = summarizeToolGroup(items().map((item) => item.view))
      if (info.count === 0) return ""
      const icon = info.errors > 0 ? style.error("▸") : style.muted("▸")
      const countLabel = `${info.count} ${info.count === 1 ? "tool" : "tools"}`
      const detail = info.names ? ` (${info.names})` : ""
      const errorPart =
        info.errors > 0
          ? ` ${style.dim("·")} ${style.error(`${info.errors} ${info.errors === 1 ? "error" : "errors"}`)}`
          : ""
      const hintPart = info.hintRange ? ` ${style.dim("·")} ${style.muted(info.hintRange)}` : ""
      return `${icon} ${style.dim(`${countLabel}${detail}`)}${errorPart}${hintPart}`
    })
  )
}

export const toolGroup = widget((props: ToolGroupProps): Node => {
  const items = memo(() => props.items())
  const root = box(
    { flexDirection: "column", width: "fill" },
    show({
      children: () => summaryRow(items),
      fallback: () =>
        each({
          children: (item) => toolCall(item.view, props.widgets),
          items,
          key: (item) => item.id,
        }),
      when: props.collapsed,
    })
  )
  effect(() => {
    root.state.sticky = props.sticky()
  })
  return root
})

/** Create a live tool group that stays sticky while running and collapses into one line on reply. */
export function createToolGroup(
  initial: ToolView,
  widgets: WidgetCollection
): { controller: ToolGroupController; node: Node } {
  let nextId = 1
  const [items, setItems] = signal<readonly ToolGroupItem[]>([{ id: nextId++, view: initial }])
  const [collapsed, setCollapsed] = signal(false)
  const [sticky, setSticky] = signal(true)
  const node = toolGroup({ collapsed, items, sticky, widgets })
  return {
    controller: {
      add(view: ToolView) {
        setItems((prev) => [...prev, { id: nextId++, view }])
      },
      collapse() {
        setCollapsed(true)
        setSticky(false)
      },
      release() {
        setSticky(false)
      },
    },
    node,
  }
}

/** Create an already-collapsed summary node for replayed tool batches. */
export function collapsedToolGroup(opts: {
  pending?: Accessor<boolean>
  views: readonly ToolView[]
  widgets: WidgetCollection
}): Node {
  const items = opts.views.map((view, idx) => ({ id: idx + 1, view }))
  const [list] = signal<readonly ToolGroupItem[]>(items)
  const [collapsed] = signal(true)
  const [notSticky] = signal(false)
  const sticky = opts.pending ?? notSticky
  return toolGroup({ collapsed, items: list, sticky, widgets: opts.widgets })
}
