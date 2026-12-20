import type { PermissionRequest, Suggestion } from "@zaly/agent"
import type { Option } from "@zaly/tui/widgets/select"
import type { AcpRequestPermissionParams, AcpRequestPermissionResult } from "../acp/types.ts"
import type { App } from "./app.ts"

import { prettyPath } from "@zaly/shared"
import { cleanText } from "@zaly/shared/text"
import { fileUrl, hyperlink } from "@zaly/tui/ansi"
import { box } from "@zaly/tui/widgets/box"
import { spinner } from "@zaly/tui/widgets/spinner"
import { text } from "@zaly/tui/widgets/text"
import { dirname, isAbsolute, relative } from "pathe"

function withPermissionBlocked<T>(app: App, title: string, fn: () => Promise<T>): Promise<T> {
  return typeof app.withBlocked === "function" ? app.withBlocked("permission", title, fn) : fn()
}

export async function allow(req: PermissionRequest, app: App): Promise<boolean> {
  const signal = req.signal
  if (signal?.aborted) return false

  const items: (Option & { value: boolean | Suggestion })[] = []
  items.push({ text: "Deny", value: false })
  items.push({ text: req.turn ? "Allow for this turn" : "Allow once", value: true })
  for (const s of req.suggestions ?? []) {
    const access = s.access
    let label: string
    if (access.kind === "mcp") label = `MCP action ${cleanText(access.action)}`
    else if (access.kind === "bash") label = "Bash"
    else label = `${access.kind} access to ${cleanText(access.path)}`
    items.push({
      text:
        access.kind === "mcp" || access.kind === "bash"
          ? `Always allow ${label} in this project`
          : `Always allow ${label} for this project`,
      value: s,
    })
  }

  const title = cleanText(req.ask)
  const access = req.access
  const target = cleanText(access.kind === "mcp" ? access.action : access.path)
  const details = () =>
    box(
      { flexDirection: "row", gap: 1, padding: [1, 1], width: "fill" },
      spinner({ color: "warn", frames: "circle" }),
      text((ctx) =>
        access.kind === "mcp" || access.kind === "network"
          ? ctx.style.accent(target)
          : ctx.style.mdLink(hyperlink(fileUrl(target), prettyPath(target)))
      ),
      ...(req.desc || req.access.kind === "bash"
        ? [
            text(cleanText(req.desc ?? req.reason), {
              style: "muted",
            }),
          ]
        : [])
    )

  const ret = await withPermissionBlocked(app, title, () =>
    app.pick<(typeof items)[number]>({ details, items, signal, title })
  )
  if (signal?.aborted || ret === undefined || ret.value === false) return false
  if (ret.value === true) return true

  const grant = ret.value.access
  const { kind } = grant
  let rule = kind === "mcp" ? grant.action : grant.path
  if (kind !== "mcp" && kind !== "network") {
    const rel = relative(dirname(app.ctx.config.project.dir), rule)
    if (!isAbsolute(rel)) {
      rule = rel.startsWith("~") ? `./${rel}` : rel || "."
    }
  }
  try {
    await app.ctx.config.update((prev) => {
      signal?.throwIfAborted()
      const permissions = prev?.permissions
      if (kind === "mcp") {
        const mcp = permissions?.mcp
        const tools = mcp?.tools
        return {
          ...prev,
          permissions: {
            ...permissions,
            mcp: {
              ...mcp,
              tools: { ...tools, allow: [...new Set([...(tools?.allow ?? []), rule])] },
            },
          },
        }
      }
      const rules = permissions?.[kind]
      return {
        ...prev,
        permissions: {
          ...permissions,
          [kind]: { ...rules, allow: [...new Set([...(rules?.allow ?? []), rule])] },
        },
      }
    }, "project")
  } catch (error) {
    if (signal?.aborted && error === signal.reason) return false
    throw error
  }
  app.agent.ctx.invalidate("permissions")
  return !signal?.aborted
}

function describeAcpToolCall(req: AcpRequestPermissionParams): string | undefined {
  const tc = req.toolCall
  if (!tc) return undefined
  const loc = tc.locations?.[0]?.path
  if (loc) return loc
  if (typeof tc.rawInput === "object" && Boolean(tc.rawInput) && !Array.isArray(tc.rawInput)) {
    const raw = tc.rawInput as Record<string, unknown>
    for (const key of ["CommandLine", "command", "Path", "path", "file_path", "url"]) {
      const value = raw[key]
      if (typeof value === "string" && value.trim()) return value.trim()
    }
  }
  return undefined
}

export async function allowAcp(
  req: AcpRequestPermissionParams,
  app: App
): Promise<AcpRequestPermissionResult> {
  const items: (Option & { optionId: string })[] = req.options.map((opt) => ({
    desc: opt.kind,
    optionId: opt.optionId,
    text: cleanText(opt.name),
  }))

  if (items.length === 0) {
    return { outcome: { outcome: "cancelled" } }
  }

  const title = cleanText(req.toolCall?.title ?? req.toolCall?.kind ?? "Permission requested")
  const target = describeAcpToolCall(req)
  const details = target
    ? () =>
        box(
          { flexDirection: "row", gap: 1, padding: [1, 1], width: "fill" },
          spinner({ color: "warn", frames: "circle" }),
          text(cleanText(target), { style: "muted" })
        )
    : undefined

  const ret = await withPermissionBlocked(app, target ? `${title}: ${target}` : title, () =>
    app.pick<(typeof items)[number]>({ details, items, title })
  )
  if (ret === undefined) {
    return { outcome: { outcome: "cancelled" } }
  }
  return {
    outcome: {
      optionId: ret.optionId,
      outcome: "selected",
    },
  }
}
