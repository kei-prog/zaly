import type { AgentStatus } from "@zaly/agent"

import { zalyPaths } from "@zaly/shared/paths"
import { spawn } from "node:child_process"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "pathe"

export type AcpLiveState = {
  agent: string
  agentTools?: string[]
  cwd: string
  mode?: string
  model?: string
  pid: number
  quotaError?: string
  quotaStuck: boolean
  reasoning?: string
  rexBlock?: string
  rexSession?: string
  sessionId: string
  status: AgentStatus | "starting"
  title?: string
  updatedAt: number
}

export const QUOTA_ERROR_RE =
  /RESOURCE_EXHAUSTED|Individual quota reached|quota reached|usage limit reached/i

export function isQuotaErrorText(text?: string): boolean {
  return typeof text === "string" && QUOTA_ERROR_RE.test(text)
}

export function defaultAcpStatePath(pid = process.pid): string {
  return join(zalyPaths.env.state, "acp", `${pid}.json`)
}

export function defaultRexRestoreDir(): string {
  return join(zalyPaths.env.state, "rex-restore")
}

export function rexRestoreStatePath(rexBlock: string, dir = defaultRexRestoreDir()): string {
  const safe = rexBlock.replace(/[^a-zA-Z0-9._-]+/g, "_")
  return join(dir, `${safe}.json`)
}

/**
 * Persists the live state of an interactive ACP session to a per-PID JSON file
 * (`~/.local/state/zaly/acp/<pid>.json`) so external tools like Rex's
 * `agy-quota-resume.py` can inspect session id, model/mode, and quota-stuck
 * status without fragile terminal screen scraping.
 *
 * When `restoreDir` is configured and the session runs inside a Rex pane
 * (`rexBlock` is set), also maintains a per-block restore snapshot
 * (`~/.local/state/zaly/rex-restore/<block>.json`) that is removed on clean
 * user exit and preserved on external shutdown (`SIGTERM`/`SIGHUP`/reboot).
 */
export class AcpStateFile {
  readonly path: string
  readonly restoreDir?: string
  #lastRexBlock?: string
  #exitHandler?: () => void
  #cleaned = false

  constructor(path = defaultAcpStatePath(), opts?: { restoreDir?: string }) {
    this.path = path
    this.restoreDir = opts?.restoreDir
    this.#exitHandler = () => this.remove()
    process.once("exit", this.#exitHandler)
  }

  get restorePath(): string | undefined {
    if (!this.restoreDir || !this.#lastRexBlock) return undefined
    return rexRestoreStatePath(this.#lastRexBlock, this.restoreDir)
  }

  #writeAtomic(filePath: string, state: AcpLiveState): void {
    mkdirSync(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp`
    writeFileSync(tmp, `${JSON.stringify(state, undefined, 2)}\n`, "utf8")
    renameSync(tmp, filePath)
  }

  write(state: AcpLiveState): void {
    if (this.#cleaned) return
    try {
      this.#writeAtomic(this.path, state)
    } catch {
      // Best-effort status reporting; never break an active ACP turn.
    }
    if (this.restoreDir && state.rexBlock && state.sessionId) {
      this.#lastRexBlock = state.rexBlock
      try {
        this.#writeAtomic(rexRestoreStatePath(state.rexBlock, this.restoreDir), state)
      } catch {
        // Best-effort restore snapshot; never break an active ACP turn.
      }
    }
  }

  remove(opts?: { preserveRestore?: boolean }): void {
    if (this.#cleaned) return
    this.#cleaned = true
    if (this.#exitHandler) {
      process.off("exit", this.#exitHandler)
      this.#exitHandler = undefined
    }
    try {
      rmSync(this.path, { force: true })
    } catch {}
    if (!opts?.preserveRestore && this.restoreDir && this.#lastRexBlock) {
      try {
        rmSync(rexRestoreStatePath(this.#lastRexBlock, this.restoreDir), { force: true })
      } catch {}
    }
  }
}

/**
 * Trigger the user-level `agy-quota-resume` service when an `agy` ACP turn
 * stops on a quota limit inside a Rex pane (`REX_BLOCK` is set).
 */
export function triggerQuotaResumeService(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.REX_BLOCK) return
  try {
    const cmd =
      process.platform === "darwin"
        ? `sleep 2; launchctl kickstart "gui/$(id -u)/com.kei.agy-quota-resume"`
        : "sleep 2; systemctl --user start --no-block agy-quota-resume.service"
    const child = spawn("sh", ["-c", cmd], {
      detached: true,
      stdio: "ignore",
    })
    child.unref()
  } catch {}
}
