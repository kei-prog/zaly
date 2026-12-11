import type { BashTool, FindTool, GrepTool } from "@zaly/agent"
import type { ParamsOf } from "@zaly/ai"
import type { ToolProps } from "@zaly/plugin"
import type { Node } from "@zaly/tui"
import type { ToolRenderer } from "./registry.ts"

import { justText } from "@zaly/ai"
import { memo } from "@zaly/tui"
import { formatLines } from "@zaly/tui/text"
import { box } from "@zaly/tui/widgets/box"
import { code } from "@zaly/tui/widgets/code"
import { log } from "@zaly/tui/widgets/log"
import { fragment, show } from "@zaly/tui/widgets/show"
import { text } from "@zaly/tui/widgets/text"

const PREVIEW_LINE_LIMIT = 10
const ignore = new Set(["limit", "max_columns", "pattern", "paths", "glob"])

export function formatBashCommand(props: Readonly<ToolProps<BashTool>>): string {
  if (props.name === "bash") {
    const p = props.params as Partial<ParamsOf<BashTool>>
    return p.command ?? ""
  }
  if (props.name === "find" || props.name === "grep") {
    const p = props.params as Partial<ParamsOf<FindTool | GrepTool>>
    const cmd = [props.name]
    const all = p as Record<string, string | string[] | undefined>
    const positional = props.name === "find" ? all.glob : all.pattern
    if (typeof positional === "string") cmd.push(positional)
    else if (Array.isArray(positional)) cmd.push(...positional)
    if (p.paths) cmd.push(...p.paths)
    // oxlint-disable-next-line prefer-const
    for (let [k, v] of Object.entries(p)) {
      if (ignore.has(k)) continue
      k = k.replace(/_/g, "-") // normalize kebab/underscore for flag generation
      if (v === true) {
        cmd.push(`--${k}`)
      } else if (v === false) {
        cmd.push(`--no-${k}`)
      } else if (Array.isArray(v)) {
        for (const a of v) {
          cmd.push(`--${k}`, a)
        }
      } else {
        cmd.push(`--${k}`, String(v))
      }
    }

    return [cmd[0], ...cmd.slice(1).map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))].join(" ")
  }
  return ""
}

/** Render just the `❯ <command>` syntax-highlighted block (used by viewer error/running states). */
export function bashCommandBox(props: Readonly<ToolProps<BashTool>>): Node {
  const command = memo(() => formatBashCommand(props))
  return show({
    children: () =>
      box(
        { flexDirection: "row", padding: [0, 1], style: "code", width: "fill" },
        text("❯ ", { flexShrink: 0, style: "primary" }),
        code({ code: command, lang: "bash", style: false, wrap: "word" })
      ),
    when: command,
  })
}

/** Result renderer for the `bash` tool.
 *
 *  Two stacked code blocks share the `code` theme backdrop so they
 *  read as one continuous session:
 *
 *    1. The command — `bash`-tokenized, so multi-line commands
 *       (`\` continuations, `&&` chains, heredocs, function bodies)
 *       highlight correctly. The line-anchored `shellsession` grammar
 *       can't continue tokenization across lines, which is why we
 *       split the rendering rather than wrap the whole thing in it.
 *
 *    2. The output — no lang, so it gets the same backdrop without
 *       being mis-tokenized when the captured text happens to contain
 *       shell-shaped fragments. */
export const bashRenderer: ToolRenderer<BashTool> = {
  result(props, opts) {
    const full = opts?.full === true
    const command = memo(() => formatBashCommand(props))

    const violations = memo(() => {
      const vv = new Set((props.result?.meta?.violations ?? []).map((v) => v.line))
      if (props.name !== "bash" || !vv.size) return ""
      const label = props.result?.meta?.possibleViolations ? "Possible sandbox" : "Sandbox"
      if (vv.size === 1) return `${label} violation: ${[...vv][0]}`
      return [`${label} violations:`, ...[...vv].map((v) => `- ${v}`)].join("\n")
    })

    const commandRow = box(
      { flexDirection: "row", width: full ? "fill" : "fit" },
      text("❯ ", { flexShrink: 0, style: "primary" }),
      code({ code: command, lang: "bash", style: false, wrap: full ? "word" : "none" })
    )

    return fragment(
      box(
        { flexDirection: "column", padding: [0, 1], style: "code", width: full ? "fill" : "fit" },
        full ? show({ children: () => commandRow, when: command }) : commandRow,
        text({
          content: (ctx) =>
            memo(() => {
              const content = props.result?.content
              if (!full) {
                if (!content) return "…"
                return formatLines(justText(content), {
                  limit: -PREVIEW_LINE_LIMIT,
                  maxLineLength: ctx.width,
                  style: ctx.style.muted,
                }).join("\n")
              }
              if (props.result === undefined) return "…"
              const raw = justText(content ?? "")
                .replace(/\r\n/g, "\n")
                .trimEnd()
              if (!raw) return ctx.style.quiet("(no output)")
              return formatLines(raw, { style: ctx.style.muted }).join("\n")
            }),
          style: full ? undefined : "muted",
          wrap: full ? "word" : undefined,
        })
      ),
      show({
        children: () => log({ content: violations, level: "error" }),
        when: violations,
      })
    )
  },
}
