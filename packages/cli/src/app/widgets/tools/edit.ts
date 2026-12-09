import type { EditTool } from "@zaly/agent"
import type { ToolRenderer } from "./registry.ts"

import { justText } from "@zaly/ai"
import { prettyPath } from "@zaly/shared"
import { memo, toAccessor } from "@zaly/tui"
import { code } from "@zaly/tui/widgets/code"
import { diff } from "@zaly/tui/widgets/diff"
import { show } from "@zaly/tui/widgets/show"
import { fileCall } from "./default.ts"

/** Render patch-backed edits and legacy full-content snapshots through the
 *  same full-file syntax-highlighting path. */
export const editRenderer: ToolRenderer<EditTool> = {
  call: fileCall,
  result(props, opts) {
    const full = opts?.full === true
    const path = memo(() => {
      const p = props.result?.meta?.path ?? props.params.path
      return p ? prettyPath(p) : "unknown path"
    })
    const original = toAccessor(() => props.result?.meta?.original ?? "")
    const patch = toAccessor(() => props.result?.meta?.patch ?? "")
    const modified = toAccessor(() => props.result?.meta?.content ?? "")
    const fallbackText = memo(() => {
      if (!full) return ""
      if (props.result?.meta?.patch !== undefined || props.result?.meta?.content !== undefined)
        return ""
      return justText(props.result?.content ?? "").trimEnd()
    })
    return show(
      {
        children: () =>
          diff({
            original,
            patch,
            path,
          }),
        when: toAccessor(() => props.result?.meta?.patch !== undefined),
      },
      {
        children: () =>
          diff({
            modified,
            original,
            path,
          }),
        when: toAccessor(() => props.result?.meta?.content !== undefined),
      },
      {
        children: () =>
          code({
            code: fallbackText,
            numbered: false,
            wrap: "word",
          }),
        when: fallbackText,
      }
    )
  },
}
