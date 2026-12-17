import type { ToolView } from "./widgets/tool.ts"

import { signal } from "@zaly/tui"

const MAX_HISTORY = 500

export type ToolHistoryEntry = {
  hint: number
  view: ToolView
}

export function getToolHistory(app: { toolHistory?: ToolHistory }): ToolHistory | undefined {
  return app.toolHistory
}

/** Tracks tool calls in the active session for summaries and status tracking. */
export class ToolHistory {
  #next = 1
  #entries: ToolHistoryEntry[] = []
  #byHint = new Map<number, ToolHistoryEntry>()
  #byKey = new Map<string, number>()
  #keyByHint = new Map<number, string>()
  #rev = signal(0)

  get revision(): number {
    return this.#rev.get()
  }

  touch(): void {
    this.#rev.set((n) => n + 1)
  }

  reserve(key?: string): number {
    if (key) {
      const existing = this.#byKey.get(key)
      if (existing !== undefined) return existing
    }
    const hint = this.#next++
    if (key) {
      this.#byKey.set(key, hint)
      this.#keyByHint.set(hint, key)
    }
    return hint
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
      if (removed) {
        this.#byHint.delete(removed.hint)
        const removedKey = this.#keyByHint.get(removed.hint)
        if (removedKey) {
          this.#keyByHint.delete(removed.hint)
          this.#byKey.delete(removedKey)
        }
      }
    }
    this.touch()
    return entry
  }

  register(view: ToolView): ToolHistoryEntry {
    return this.attach(this.reserve(), view)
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
    this.#byKey.clear()
    this.#keyByHint.clear()
    this.touch()
  }
}
