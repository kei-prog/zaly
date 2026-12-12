import type { ToolCallPart } from "@zaly/ai"
import type { App } from "./app.ts"

import { stripAnsi } from "@zaly/shared/ansi"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)
type Tab = { tab: number; id?: string; handoff?: { message?: string } }

async function listTabs(): Promise<Tab[]> {
  const { stdout } = await exec("browse", ["tabs"], { timeout: 3000 })
  const { tabs } = JSON.parse(stdout)
  return Array.isArray(tabs) ? tabs : []
}

// The call is only a hint. Never evaluate its code or assume a conditional
// handoff actually ran; browse reports the live user request on the target tab.
export class BrowseHandoffs {
  #calls = new Map<string, string>()
  #messages = new Map<string, string>()
  #timer?: ReturnType<typeof setTimeout>
  #reading = false

  constructor(
    private app: Pick<App, "browseBlocked"> & {
      notify: (
        text: string,
        opts: { keep: () => boolean; level: "warn"; markdown: false; timeout: number }
      ) => void
    },
    private readTabs = listTabs,
    private interval = 1500
  ) {}

  track(call: ToolCallPart): void {
    const match = /^(?:mcp__browse__|browse[.:] ?)(execute|handoff)$/i.exec(call.name)
    if (!match) return
    const input = call.params as { tab?: unknown; code?: unknown } | null
    if (typeof input?.tab !== "number" && typeof input?.tab !== "string") return
    if (
      match[1]?.toLowerCase() === "execute" &&
      (typeof input.code !== "string" || !/\bhandoff\s*\(/.test(input.code))
    )
      return
    this.#calls.set(call.id, String(input.tab))
    this.#schedule()
  }

  finish(id: string): void {
    if (!this.#calls.delete(id)) return
    this.#update(id, undefined)
    if (!this.#calls.size) this.clear()
  }

  clear(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#calls.clear()
    if (this.#messages.size) {
      this.#messages.clear()
      this.app.browseBlocked.set(undefined)
    }
  }

  #schedule(): void {
    if (this.#timer || this.#reading || !this.#calls.size) return
    this.#timer = setTimeout(() => void this.#poll(), this.interval)
    this.#timer.unref()
  }

  async #poll(): Promise<void> {
    this.#timer = undefined
    this.#reading = true
    const calls = [...this.#calls]
    try {
      const tabs = await this.readTabs()
      for (const [id, key] of calls) {
        if (this.#calls.get(id) !== key) continue
        const tab = tabs.find((t) => String(t.tab) === key || t.id === key)
        const message = tab?.handoff?.message
        this.#update(id, typeof message === "string" ? stripAnsi(message).trim() : undefined)
      }
    } catch (error) {
      // Remote ACP servers may have browse installed only on the remote host.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.clear()
    } finally {
      this.#reading = false
      this.#schedule()
    }
  }

  #update(id: string, message?: string): void {
    if (this.#messages.get(id) === message) return
    if (message) {
      this.#messages.set(id, message)
      this.app.notify(`Browser action required\n${message}`, {
        keep: () => this.#messages.get(id) === message,
        level: "warn",
        markdown: false,
        timeout: 500,
      })
    } else this.#messages.delete(id)
    const msg = this.#messages.values().next().value
    this.app.browseBlocked.set(msg ? { kind: "question", msg } : undefined)
  }
}
