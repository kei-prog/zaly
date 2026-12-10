import type { ToolView } from "./widgets/tool.ts"

import { justText, stringifyContent } from "@zaly/ai"
import { stripAnsi } from "@zaly/shared/ansi"
import { signal } from "@zaly/tui"
import { toolParams } from "./widgets/params.ts"

const MAX_HISTORY = 500

export type ToolHistoryEntry = {
  hint: number
  view: ToolView
}

export function getToolHistory(app: { toolHistory?: ToolHistory }): ToolHistory | undefined {
  return app.toolHistory
}

/** Tracks rendered tool calls in the active session by sequential `#N` hint ID. */
export class ToolHistory {
  #next = 1
  #entries: ToolHistoryEntry[] = []
  #byHint = new Map<number, ToolHistoryEntry>()
  #rev = signal(0)

  get revision(): number {
    return this.#rev.get()
  }

  touch(): void {
    this.#rev.set((n) => n + 1)
  }

  reserve(): number {
    return this.#next++
  }

  attach(hint: number, view: ToolView): ToolHistoryEntry {
    const existing = this.#byHint.get(hint)
    if (existing) {
      existing.view = view
      return existing
    }
    const entry: ToolHistoryEntry = { hint, view }
    this.#entries.push(entry)
    this.#byHint.set(hint, entry)
    if (this.#entries.length > MAX_HISTORY) {
      const removed = this.#entries.shift()
      if (removed) this.#byHint.delete(removed.hint)
    }
    this.touch()
    return entry
  }

  register(view: ToolView): ToolHistoryEntry {
    const hint = view.hint ?? this.reserve()
    return this.attach(hint, view)
  }

  get(hint: number): ToolHistoryEntry | undefined {
    return this.#byHint.get(hint)
  }

  /** All recorded tool calls, newest first. */
  list(): ToolHistoryEntry[] {
    return this.#entries.toReversed()
  }

  get size(): number {
    return this.#entries.length
  }

  clear(): void {
    this.#next = 1
    this.#entries = []
    this.#byHint.clear()
    this.touch()
  }
}

export function parseToolHint(raw?: string): number | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().replace(/^#/, "")
  if (!/^\d+$/.test(cleaned)) return undefined
  const num = Number.parseInt(cleaned, 10)
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

export function toolEntryStatus(entry: ToolHistoryEntry): "error" | "ok" | "running" {
  const { result } = entry.view
  if (result === undefined) return "running"
  return result.isError ? "error" : "ok"
}

export function formatToolEntryLabel(entry: ToolHistoryEntry): string {
  const { view } = entry
  const preview = stripAnsi(toolParams(view.params, { quote: false, width: 64 })).replace(
    /\s+/g,
    " "
  )
  const call = preview ? `${view.name}(${preview})` : `${view.name}()`
  return `#${entry.hint} ${call}`
}

export function formatToolEntryDesc(entry: ToolHistoryEntry): string {
  const status = toolEntryStatus(entry)
  const desc = entry.view.desc.replace(/\s+/g, " ").trim()
  if (status === "running") return desc ? `[running] ${desc}` : "[running]"
  if (status === "error") return desc ? `[error] ${desc}` : "[error]"
  return desc
}

/** Build full plain-text lines for inspecting a tool call (command/args + full output). */
export function formatToolEntryText(entry: ToolHistoryEntry): string {
  const { view } = entry
  const sections: string[] = []
  const params = view.params as Record<string, unknown>

  if (view.name === "bash" && typeof params.command === "string" && params.command.length > 0) {
    sections.push(`$ ${params.command}`)
  } else {
    const paramKeys = Object.keys(params)
    if (paramKeys.length > 0) {
      sections.push(JSON.stringify(params, undefined, 2))
    } else if (typeof view.call.params === "string" && view.call.params.trim().length > 0) {
      sections.push(view.call.params.trim())
    }
  }

  const result = view.result
  if (result === undefined) {
    sections.push("(running...)")
  } else if (result.isError) {
    sections.push(`ERROR: ${result.error?.message ?? "Unknown error"}`)
  } else {
    const meta = result.meta as { patch?: unknown } | undefined
    let body: string
    if (view.name === "edit" && typeof meta?.patch === "string" && meta.patch.trim().length > 0) {
      body = meta.patch
    } else if (view.name === "bash") {
      body = justText(result.content)
    } else {
      body = stringifyContent(result.content, { markdown: false })
    }
    const trimmed = body.replace(/\r\n/g, "\n").trimEnd()
    sections.push(trimmed.length > 0 ? trimmed : "(no output)")
  }

  return sections.join("\n\n")
}
