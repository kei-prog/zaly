import type { SkillTool } from "@zaly/agent"
import type { ToolRenderer } from "./registry.ts"

import { justText } from "@zaly/ai"
import { memo } from "@zaly/tui"
import { box } from "@zaly/tui/widgets/box"
import { log } from "@zaly/tui/widgets/log"
import { markdown } from "@zaly/tui/widgets/markdown"
import { show } from "@zaly/tui/widgets/show"
import { dirname, resolve } from "pathe"
import { toolPreview } from "../params.ts"

/** Render the loaded skill's description or an unchanged-result notice. */
export const skillRenderer: ToolRenderer<SkillTool> = {
  call(props) {
    return toolPreview(
      props.name,
      memo(() => props.params.name ?? props.params)
    )
  },
  result(props, opts) {
    const full = opts?.full === true
    const unchanged = memo(() => props.result?.meta?.unchanged === true)
    const desc = memo(() => props.result?.meta?.desc ?? "")
    const body = memo(() => {
      if (!full) return ""
      const text = justText(props.result?.content ?? "").trim()
      return text && text !== desc().trim() ? text : ""
    })
    const cwd = memo(() => {
      const path = props.result?.meta?.path
      return path ? dirname(resolve(props.cwd, path)) : props.cwd
    })
    return show(
      { guard: memo(() => props.result) },
      {
        children: () =>
          log({
            content: "file unchanged since last read",
            level: "warn",
            visible: unchanged,
          }),
        fallback: () =>
          full
            ? box(
                { flexDirection: "column", gap: 1, width: "fill" },
                show(
                  { children: () => markdown(desc, { cwd, style: "muted" }), when: desc },
                  {
                    children: () =>
                      box(
                        { flexDirection: "column", padding: [0, 1], style: "code", width: "fill" },
                        markdown(body, { cwd })
                      ),
                    when: body,
                  }
                )
              )
            : markdown(desc, { cwd, style: "muted" }),
        when: unchanged,
      }
    )
  },
}
