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
  const items: (Option & { value: boolean | Suggestion })[] = []
  items.push({ text: "Deny", value: false })
  items.push({ text: req.desc === undefined ? "Allow once" : "Allow for this turn", value: true })
  for (const s of req.suggestions ?? []) {
    items.push({
      text:
        s.access.kind === "bash"
          ? "Always allow Bash in this project"
          : `Always allow ${s.access.kind} access to ${cleanText(s.access.path)} for this project`,
      value: s,
    })
  }

  const title = cleanText(req.ask)
  const reqPath = cleanText(req.access.path)
  const details = () =>
    box(
      { flexDirection: "row", gap: 1, padding: [1, 1], width: "fill" },
      spinner({ color: "warn", frames: "circle" }),
      text((ctx) =>
        req.access.kind === "network"
          ? ctx.style.accent(reqPath)
          : ctx.style.mdLink(hyperlink(fileUrl(reqPath), prettyPath(reqPath)))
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
    app.pick<(typeof items)[number]>({ details, items, title })
  )
  if (ret === undefined || ret.value === false) return false
  if (ret.value !== true) {
    const { kind, path } = ret.value.access
    let rule = path
    if (kind !== "network") {
      const rel = relative(dirname(app.ctx.config.project.dir), path)
      if (!isAbsolute(rel)) {
        rule = rel.startsWith("~") ? `./${rel}` : rel || "."
      }
    }
    await app.ctx.config.update((prev) => {
      const permissions = prev?.permissions
      const rules = permissions?.[kind]
      return {
        ...prev,
        permissions: {
          ...permissions,
          [kind]: { ...rules, allow: [...new Set([...(rules?.allow ?? []), rule])] },
        },
      }
    }, "project")
    app.agent.ctx.invalidate("permissions")
  }
  return true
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
