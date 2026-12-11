import type { ReasoningEffort } from "@zaly/ai"
import type { AcpLiveState } from "../acp/state-file.ts"
import type { Flags } from "../types.ts"
import type { CliContext } from "./ctx.ts"

import { prettyPath } from "@zaly/shared"
import { zalyPaths } from "@zaly/shared/paths"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "pathe"
import { splitCommand } from "../acp/presets.ts"
import { defaultRexRestoreDir } from "../acp/state-file.ts"
import { REASONING_EFFORTS } from "../types.ts"
import { shellQuote } from "./resume-hint.ts"

export type ClosedSessionReason = "exit" | "orphaned" | "signal"

export type ClosedSessionEntry = {
  agent: string
  agentCmd?: string
  agentTools?: string[]
  closedAt: number
  cwd: string
  mode?: string
  model?: string
  reason: ClosedSessionReason
  reasoning?: string
  rexBlock?: string
  rexSession?: string
  sessionId: string
  title?: string
}

export type ClosedSessionStoreOptions = {
  acpDir?: string
  closedPath?: string
  /**
   * Custom resolver for the set of Rex block IDs currently placed in a visible
   * window across all sessions. Called lazily only when at least one live state
   * file carries a `rexBlock`.
   */
  getPlacedRexBlocks?: () => ReadonlySet<string> | undefined
  isPidAlive?: (pid: number) => boolean
  now?: () => number
  /**
   * Pre-resolved set of placed Rex block IDs (or `null` to skip Rex lookup).
   */
  placedRexBlocks?: ReadonlySet<string> | null
  restoreDir?: string
}

export type TerminateDetachedOptions = {
  isPidAlive?: (pid: number) => boolean
  pollMs?: number
  selfPid?: number
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
}

const MAX_CLOSED_ENTRIES = 50
const VALID_REASONING_SET = new Set<string>(REASONING_EFFORTS)

export function defaultClosedSessionsPath(): string {
  return join(zalyPaths.env.state, "closed-sessions.jsonl")
}

export function defaultAcpStateDir(): string {
  return join(zalyPaths.env.state, "acp")
}

export function isPidAliveDefault(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists under another user.
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Query the local Rex server for all block IDs currently placed in a visible
 * window across every session.
 *
 * When a user closes a Rex pane or window, Rex holds the underlying block and
 * its Zaly process alive out of every window for ~60s so `client.undo_close`
 * can bring it back. Any live Zaly process whose `rexBlock` is NOT in this set
 * has already been closed by the user and should be reopenable immediately.
 *
 * Returns `undefined` when Rex is unavailable or any query fails so callers
 * fail closed to pure PID liveness without misclassifying active panes.
 */
export function queryPlacedRexBlocks(): Set<string> | undefined {
  try {
    const sessionsRaw = execFileSync(
      "rex",
      ["api", "call", "session.list", "--autostart=false", "--timeout", "1s"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }
    )
    const sessionsParsed: unknown = JSON.parse(sessionsRaw)
    if (!sessionsParsed || typeof sessionsParsed !== "object") return undefined
    const sessions = (sessionsParsed as { sessions?: unknown }).sessions
    if (!Array.isArray(sessions)) return undefined

    const placed = new Set<string>()
    for (const item of sessions) {
      const sid =
        item && typeof item === "object"
          ? normalizeOptionalString((item as { session_id?: unknown }).session_id)
          : undefined
      if (!sid) continue
      const blocksRaw = execFileSync(
        "rex",
        [
          "api",
          "call",
          "session.list_blocks",
          "--autostart=false",
          "--timeout",
          "1s",
          JSON.stringify({ session_id: sid }),
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }
      )
      const blocksParsed: unknown = JSON.parse(blocksRaw)
      if (!blocksParsed || typeof blocksParsed !== "object") return undefined
      const blocks = (blocksParsed as { blocks?: unknown }).blocks
      if (blocks === null) continue
      if (!Array.isArray(blocks)) return undefined
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue
        const rec = block as { block_id?: unknown; placement?: unknown }
        if (rec.placement !== "placed") continue
        const bid = normalizeOptionalString(rec.block_id)
        if (bid) placed.add(bid)
      }
    }
    return placed
  } catch {
    return undefined
  }
}

function createPlacedRexBlocksResolver(
  opts: ClosedSessionStoreOptions
): () => ReadonlySet<string> | undefined {
  let resolved = false
  let cached: ReadonlySet<string> | undefined
  return () => {
    if (resolved) return cached
    resolved = true
    if (opts.placedRexBlocks === null) {
      cached = undefined
    } else if (opts.placedRexBlocks !== undefined) {
      cached = opts.placedRexBlocks
    } else {
      cached = (opts.getPlacedRexBlocks ?? queryPlacedRexBlocks)()
    }
    return cached
  }
}

function classifyLiveBlock(
  pid: number,
  rexBlock: string | undefined,
  isAlive: (pid: number) => boolean,
  getPlaced: () => ReadonlySet<string> | undefined
): { alive: boolean; unplacedRex: boolean } {
  if (!isAlive(pid)) return { alive: false, unplacedRex: false }
  if (!rexBlock) return { alive: true, unplacedRex: false }
  const placed = getPlaced()
  if (!placed) return { alive: true, unplacedRex: false }
  if (placed.has(rexBlock)) return { alive: true, unplacedRex: false }
  return { alive: true, unplacedRex: true }
}

function normalizeEpochMs(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeAgentTools(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
}

function parseJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(filePath, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function readClosedJournal(filePath: string): ClosedSessionEntry[] {
  if (!existsSync(filePath)) return []
  try {
    const lines = readFileSync(filePath, "utf8").split("\n")
    const entries: ClosedSessionEntry[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
        const rec = parsed as Record<string, unknown>
        const sessionId = normalizeOptionalString(rec.sessionId)
        const agent = normalizeOptionalString(rec.agent)
        const cwd = normalizeOptionalString(rec.cwd)
        if (!sessionId || !agent || !cwd) continue
        const rawReason = rec.reason
        let reason: ClosedSessionReason = "exit"
        if (rawReason === "orphaned" || rawReason === "signal") reason = rawReason
        entries.push({
          agent,
          ...(normalizeOptionalString(rec.agentCmd)
            ? { agentCmd: normalizeOptionalString(rec.agentCmd) }
            : {}),
          ...(normalizeAgentTools(rec.agentTools)
            ? { agentTools: normalizeAgentTools(rec.agentTools) }
            : {}),
          closedAt: normalizeEpochMs(rec.closedAt, 0),
          cwd,
          ...(normalizeOptionalString(rec.mode) ? { mode: normalizeOptionalString(rec.mode) } : {}),
          ...(normalizeOptionalString(rec.model)
            ? { model: normalizeOptionalString(rec.model) }
            : {}),
          reason,
          ...(normalizeOptionalString(rec.reasoning)
            ? { reasoning: normalizeOptionalString(rec.reasoning) }
            : {}),
          ...(normalizeOptionalString(rec.rexBlock)
            ? { rexBlock: normalizeOptionalString(rec.rexBlock) }
            : {}),
          ...(normalizeOptionalString(rec.rexSession)
            ? { rexSession: normalizeOptionalString(rec.rexSession) }
            : {}),
          sessionId,
          ...(normalizeOptionalString(rec.title)
            ? { title: normalizeOptionalString(rec.title) }
            : {}),
        })
      } catch {}
    }
    return entries
  } catch {
    return []
  }
}

function writeClosedJournal(filePath: string, entries: readonly ClosedSessionEntry[]): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp`
  const payload = entries.map((e) => JSON.stringify(e)).join("\n")
  writeFileSync(tmp, payload.length > 0 ? `${payload}\n` : "", "utf8")
  renameSync(tmp, filePath)
}

/**
 * Append/update a closed Zaly session in the persistent journal, keeping
 * at most `MAX_CLOSED_ENTRIES` deduplicated by `sessionId`.
 */
export function recordClosedSession(
  entry: ClosedSessionEntry,
  closedPath = defaultClosedSessionsPath()
): void {
  const sessionId = entry.sessionId.trim()
  if (!sessionId) return
  try {
    const existing = readClosedJournal(closedPath).filter((item) => item.sessionId !== sessionId)
    const next = [entry, ...existing]
      .toSorted((a, b) => b.closedAt - a.closedAt)
      .slice(0, MAX_CLOSED_ENTRIES)
    writeClosedJournal(closedPath, next)
  } catch {
    // Best-effort persistence; never break CLI shutdown.
  }
}

function stateFileToEntry(
  filePath: string,
  rec: Record<string, unknown>,
  reason: ClosedSessionReason
): { entry: ClosedSessionEntry; pid: number } | undefined {
  const state = rec as Partial<AcpLiveState>
  const sessionId = normalizeOptionalString(state.sessionId)
  const agent = normalizeOptionalString(state.agent)
  const cwd = normalizeOptionalString(state.cwd)
  if (!sessionId || !agent || !cwd) return undefined
  const pid = typeof state.pid === "number" ? state.pid : 0
  let mtimeMs = 0
  try {
    mtimeMs = Math.round(statSync(filePath).mtimeMs)
  } catch {}
  const updatedMs = normalizeEpochMs(state.updatedAt, 0)
  const closedAt = Math.max(updatedMs, mtimeMs)
  return {
    entry: {
      agent,
      ...(normalizeAgentTools(state.agentTools)
        ? { agentTools: normalizeAgentTools(state.agentTools) }
        : {}),
      closedAt,
      cwd,
      ...(normalizeOptionalString(state.mode) ? { mode: normalizeOptionalString(state.mode) } : {}),
      ...(normalizeOptionalString(state.model)
        ? { model: normalizeOptionalString(state.model) }
        : {}),
      reason,
      ...(normalizeOptionalString(state.reasoning)
        ? { reasoning: normalizeOptionalString(state.reasoning) }
        : {}),
      ...(normalizeOptionalString(state.rexBlock)
        ? { rexBlock: normalizeOptionalString(state.rexBlock) }
        : {}),
      ...(normalizeOptionalString(state.rexSession)
        ? { rexSession: normalizeOptionalString(state.rexSession) }
        : {}),
      sessionId,
      ...(normalizeOptionalString(state.title)
        ? { title: normalizeOptionalString(state.title) }
        : {}),
    },
    pid,
  }
}

function mergeSessionEntry(
  existing: ClosedSessionEntry,
  incoming: ClosedSessionEntry
): ClosedSessionEntry {
  const primary = incoming.closedAt >= existing.closedAt ? incoming : existing
  const secondary = primary === incoming ? existing : incoming
  return {
    agent: primary.agent,
    ...(primary.agentCmd ?? secondary.agentCmd
      ? { agentCmd: primary.agentCmd ?? secondary.agentCmd }
      : {}),
    ...(primary.agentTools ?? secondary.agentTools
      ? { agentTools: primary.agentTools ?? secondary.agentTools }
      : {}),
    closedAt: Math.max(primary.closedAt, secondary.closedAt),
    cwd: primary.cwd,
    ...(primary.mode ?? secondary.mode ? { mode: primary.mode ?? secondary.mode } : {}),
    ...(primary.model ?? secondary.model ? { model: primary.model ?? secondary.model } : {}),
    reason: primary.reason,
    ...(primary.reasoning ?? secondary.reasoning
      ? { reasoning: primary.reasoning ?? secondary.reasoning }
      : {}),
    ...(primary.rexBlock ?? secondary.rexBlock
      ? { rexBlock: primary.rexBlock ?? secondary.rexBlock }
      : {}),
    ...(primary.rexSession ?? secondary.rexSession
      ? { rexSession: primary.rexSession ?? secondary.rexSession }
      : {}),
    sessionId: primary.sessionId,
    ...(primary.title ?? secondary.title ? { title: primary.title ?? secondary.title } : {}),
  }
}

function scanStateDirectory(
  dir: string
): { filePath: string; parsed: Record<string, unknown> }[] {
  if (!existsSync(dir)) return []
  const results: { filePath: string; parsed: Record<string, unknown> }[] = []
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue
      const filePath = join(dir, name)
      const parsed = parseJsonObject(filePath)
      if (parsed) results.push({ filePath, parsed })
    }
  } catch {}
  return results
}

/**
 * List recently closed or orphaned (killed/crashed/Rex-tab-deleted) Zaly
 * sessions newest-first, automatically excluding any session that is currently
 * open and visible in another live Zaly process.
 */
export function listReopenableSessions(
  opts: ClosedSessionStoreOptions = {}
): ClosedSessionEntry[] {
  const closedPath = opts.closedPath ?? defaultClosedSessionsPath()
  const acpDir = opts.acpDir ?? defaultAcpStateDir()
  const restoreDir = opts.restoreDir ?? defaultRexRestoreDir()
  const isAlive = opts.isPidAlive ?? isPidAliveDefault
  const now = opts.now?.() ?? Date.now()
  const getPlaced = createPlacedRexBlocksResolver(opts)

  const activeSessionIds = new Set<string>()
  const bySession = new Map<string, { activityAt: number; entry: ClosedSessionEntry }>()

  const upsert = (candidate: ClosedSessionEntry, activityAt = candidate.closedAt) => {
    const prev = bySession.get(candidate.sessionId)
    if (!prev) {
      bySession.set(candidate.sessionId, { activityAt, entry: candidate })
      return
    }
    bySession.set(candidate.sessionId, {
      activityAt: Math.max(prev.activityAt, activityAt),
      entry: mergeSessionEntry(prev.entry, candidate),
    })
  }

  for (const { filePath, parsed } of scanStateDirectory(acpDir)) {
    const item = stateFileToEntry(filePath, parsed, "orphaned")
    if (!item) continue
    const state = classifyLiveBlock(item.pid, item.entry.rexBlock, isAlive, getPlaced)
    if (state.alive && !state.unplacedRex) {
      activeSessionIds.add(item.entry.sessionId)
    } else if (state.unplacedRex) {
      const activityAt = item.entry.closedAt
      upsert(
        {
          ...item.entry,
          closedAt: Math.max(item.entry.closedAt, now),
          reason: "signal",
        },
        activityAt
      )
    } else {
      upsert(item.entry)
    }
  }

  for (const { filePath, parsed } of scanStateDirectory(restoreDir)) {
    const item = stateFileToEntry(filePath, parsed, "signal")
    if (!item) continue
    const state = classifyLiveBlock(item.pid, item.entry.rexBlock, isAlive, getPlaced)
    if (state.alive && !state.unplacedRex) {
      activeSessionIds.add(item.entry.sessionId)
    } else if (state.unplacedRex) {
      const activityAt = item.entry.closedAt
      upsert(
        {
          ...item.entry,
          closedAt: Math.max(item.entry.closedAt, now),
          reason: "signal",
        },
        activityAt
      )
    } else {
      upsert(item.entry)
    }
  }

  for (const entry of readClosedJournal(closedPath)) {
    upsert(entry)
  }

  const list: { activityAt: number; entry: ClosedSessionEntry }[] = []
  for (const [sessionId, item] of bySession) {
    if (activeSessionIds.has(sessionId)) continue
    list.push(item)
  }

  return list
    .toSorted((a, b) => b.entry.closedAt - a.entry.closedAt || b.activityAt - a.activityAt)
    .map((item) => item.entry)
}

/**
 * Find live Zaly PIDs for `sessionId` whose Rex block is no longer placed in
 * any window (i.e. held in Rex's ~60s undo-close grace window).
 */
export function listDetachedRexPids(
  sessionId: string,
  opts: ClosedSessionStoreOptions = {}
): number[] {
  const target = sessionId.trim()
  if (!target) return []
  const acpDir = opts.acpDir ?? defaultAcpStateDir()
  const restoreDir = opts.restoreDir ?? defaultRexRestoreDir()
  const isAlive = opts.isPidAlive ?? isPidAliveDefault
  const getPlaced = createPlacedRexBlocksResolver(opts)

  const pids = new Set<number>()
  for (const dir of [acpDir, restoreDir]) {
    for (const { parsed } of scanStateDirectory(dir)) {
      const sid = normalizeOptionalString(parsed.sessionId)
      const pid = typeof parsed.pid === "number" ? parsed.pid : 0
      const rexBlock = normalizeOptionalString(parsed.rexBlock)
      if (sid !== target || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
      const state = classifyLiveBlock(pid, rexBlock, isAlive, getPlaced)
      if (state.alive && state.unplacedRex) {
        pids.add(pid)
      }
    }
  }
  return [...pids]
}

/**
 * Gracefully terminate live Zaly processes still lingering in Rex's undo-close
 * grace window before reopening the same session in a new pane, avoiding
 * duplicate ACP backends and letting them flush exit cleanup first.
 */
export async function terminateDetachedRexPids(
  pids: readonly number[],
  opts: TerminateDetachedOptions = {}
): Promise<void> {
  const selfPid = opts.selfPid ?? process.pid
  const isAlive = opts.isPidAlive ?? isPidAliveDefault
  const sendSignal =
    opts.sendSignal ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal))
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const pollMs = opts.pollMs ?? 25
  const timeoutMs = opts.timeoutMs ?? 800

  const targets = [...new Set(pids)].filter(
    (pid) => Number.isInteger(pid) && pid > 1 && pid !== selfPid && isAlive(pid)
  )
  if (targets.length === 0) return

  for (const pid of targets) {
    try {
      sendSignal(pid, "SIGTERM")
    } catch {}
  }

  const deadline = Date.now() + timeoutMs
  const waitUntilDead = async (): Promise<void> => {
    if (Date.now() >= deadline || targets.every((pid) => !isAlive(pid))) return
    await sleep(pollMs)
    await waitUntilDead()
  }
  await waitUntilDead()
}

/**
 * Remove a session from the closed journal and prune any dead or closed-Rex
 * state/restore snapshots referencing it so repeated reopen triggers pop the
 * next closed tab in stack order without duplicates.
 */
export function consumeClosedSession(
  sessionId: string,
  opts: ClosedSessionStoreOptions = {}
): void {
  const target = sessionId.trim()
  if (!target) return
  const closedPath = opts.closedPath ?? defaultClosedSessionsPath()
  const acpDir = opts.acpDir ?? defaultAcpStateDir()
  const restoreDir = opts.restoreDir ?? defaultRexRestoreDir()
  const isAlive = opts.isPidAlive ?? isPidAliveDefault
  const getPlaced = createPlacedRexBlocksResolver(opts)

  try {
    if (existsSync(closedPath)) {
      const remaining = readClosedJournal(closedPath).filter((item) => item.sessionId !== target)
      writeClosedJournal(closedPath, remaining)
    }
  } catch {}

  for (const dir of [acpDir, restoreDir]) {
    for (const { filePath, parsed } of scanStateDirectory(dir)) {
      const sid = normalizeOptionalString(parsed.sessionId)
      const pid = typeof parsed.pid === "number" ? parsed.pid : 0
      const rexBlock = normalizeOptionalString(parsed.rexBlock)
      if (sid !== target) continue
      const state = classifyLiveBlock(pid, rexBlock, isAlive, getPlaced)
      if (!state.alive || state.unplacedRex) {
        try {
          rmSync(filePath, { force: true })
        } catch {}
      }
    }
  }
}

function matchesAgentCmd(command: readonly string[], rawAgentCmd?: string): boolean {
  const trimmed = rawAgentCmd?.trim()
  if (!trimmed) return false
  try {
    const parsed = splitCommand(trimmed)
    return parsed.length === command.length && parsed.every((part, idx) => part === command[idx])
  } catch {
    return false
  }
}

/**
 * Capture a closed-session record from a live `CliContext` right before exit
 * cleanup disposes the ACP backend or local agent.
 */
export function captureClosedSession(ctx: CliContext): ClosedSessionEntry | undefined {
  const now = Date.now()
  const reason: ClosedSessionReason =
    ctx.exitCode === 129 || ctx.exitCode === 143 ? "signal" : "exit"
  const rexBlock = normalizeOptionalString(ctx.systemEnv.REX_BLOCK ?? process.env.REX_BLOCK)
  const rexSession = normalizeOptionalString(ctx.systemEnv.REX_SESSION ?? process.env.REX_SESSION)

  if (ctx.acp) {
    const acp = ctx.acp
    const sessionId = acp.sessionId.trim()
    if (!sessionId || !acp.supportsLoadSession) return undefined
    const rawAgentCmd = ctx.flags.agentCmd?.trim()
    const agentCmd =
      rawAgentCmd && matchesAgentCmd(acp.agent.command, rawAgentCmd) ? rawAgentCmd : undefined
    return {
      agent: acp.agent.id,
      ...(agentCmd ? { agentCmd } : {}),
      agentTools: [...acp.bridgeTools],
      closedAt: now,
      cwd: acp.cwd,
      ...(acp.currentModeId ? { mode: acp.currentModeId } : {}),
      ...(acp.currentModelId ? { model: acp.currentModelId } : {}),
      reason,
      ...(acp.currentReasoning ? { reasoning: acp.currentReasoning } : {}),
      ...(rexBlock ? { rexBlock } : {}),
      ...(rexSession ? { rexSession } : {}),
      sessionId,
      ...(acp.sessionTitle ? { title: acp.sessionTitle } : {}),
    }
  }

  if (ctx.$agent) {
    const session = ctx.$agent.session
    const sessionId = session.id.trim()
    const path = session.path
    if (!sessionId || !path) return undefined
    const persisted = session.started || session.messages.length > 0 || existsSync(path)
    if (!persisted) return undefined
    return {
      agent: "local",
      closedAt: now,
      cwd: ctx.$agent.ctx.cwd,
      ...(ctx.$agent.model?.id ? { model: ctx.$agent.model.id } : {}),
      reason,
      reasoning: ctx.$agent.ctx.reasoning,
      ...(rexBlock ? { rexBlock } : {}),
      ...(rexSession ? { rexSession } : {}),
      sessionId,
    }
  }

  return undefined
}

/** Resolve an existing directory for reopening, falling back to `$HOME` if removed. */
export function resolveReopenCwd(cwd: string): string {
  if (cwd.length > 0 && existsSync(cwd)) return cwd
  return homedir()
}

/** Build CLI argv flags (`zaly <args...>`) that restore the closed session faithfully. */
export function buildReopenArgs(entry: ClosedSessionEntry): string[] {
  const args: string[] = []
  if (entry.agent === "local") {
    args.push("--local")
  } else if (entry.agentCmd) {
    args.push("--agent-cmd", entry.agentCmd)
  } else {
    args.push("--agent", entry.agent)
  }
  args.push("--session", entry.sessionId)

  if (entry.model) {
    args.push("--model", entry.model)
  }
  if (entry.reasoning && VALID_REASONING_SET.has(entry.reasoning)) {
    args.push("--reasoning", entry.reasoning)
  }
  if (entry.agent !== "local") {
    if (entry.mode) args.push("--agent-mode", entry.mode)
    if (entry.agentTools !== undefined) {
      args.push(entry.agentTools.length > 0 ? "--agent-tools" : "--no-agent-tools")
    }
  }
  return args
}

function buildAgentTargetFlags(entry: ClosedSessionEntry): Partial<Flags> {
  if (entry.agent === "local") return { local: true }
  if (entry.agentCmd) return { agentCmd: entry.agentCmd }
  return { agent: entry.agent }
}

/** Build `Flags` to launch the reopened session in-process via `App.run`. */
export function buildReopenFlags(entry: ClosedSessionEntry): Flags {
  const reasoning =
    entry.reasoning && VALID_REASONING_SET.has(entry.reasoning)
      ? (entry.reasoning as ReasoningEffort)
      : undefined
  return {
    ...buildAgentTargetFlags(entry),
    ...(entry.agent !== "local" && entry.mode ? { agentMode: entry.mode } : {}),
    ...(entry.agent !== "local" && entry.agentTools !== undefined
      ? { agentTools: entry.agentTools.length > 0 }
      : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(reasoning ? { reasoning } : {}),
    session: entry.sessionId,
  }
}

/** Format a copy-pasteable shell command for reopening `entry`. */
export function buildReopenCommand(entry: ClosedSessionEntry, currentCwd?: string): string {
  const args = buildReopenArgs(entry).map(shellQuote).join(" ")
  const cmd = `zaly ${args}`
  const targetCwd = resolveReopenCwd(entry.cwd)
  if (currentCwd && currentCwd === targetCwd) return cmd
  return `cd ${shellQuote(targetCwd)} && ${cmd}`
}

/** Format a concise human-readable line for list/picker display. */
export function formatClosedSessionLine(entry: ClosedSessionEntry, idx: number): string {
  const title = entry.title ?? entry.sessionId.slice(0, 8)
  const dir = prettyPath(entry.cwd, "~")
  const ago = formatShortAge(entry.closedAt)
  return `${idx}. [${entry.agent}] ${title} — ${dir} (${ago})`
}

function formatShortAge(epochMs: number): string {
  if (!epochMs) return "unknown"
  const diffSec = Math.max(0, Math.floor((Date.now() - epochMs) / 1000))
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}h ago`
  return `${Math.floor(diffHour / 24)}d ago`
}
