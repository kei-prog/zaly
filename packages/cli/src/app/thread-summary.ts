import type { TaskInfo } from "@zaly/agent"
import type { StreamSpan, ThemeKey } from "@zaly/tui"
import type { AppState, PlanEntry } from "../types.ts"
import type { CopyHistory, CopyHistoryEntry } from "./copy-history.ts"
import type { BlockedStatus } from "./program-status.ts"
import type { ToolHistory, ToolHistoryEntry } from "./tool-history.ts"

import { prettyPath } from "@zaly/shared"
import { truncateAnsi } from "@zaly/shared/ansi"
import { parseAcpPlanEntries } from "../acp/backend.ts"
import { normalizeCopyText } from "./copy-history.ts"

export type ThreadSummaryMode = "compact" | "expanded" | "hidden"

export type ThreadSummaryPhase = "done" | "error" | "idle" | "waiting" | "watching" | "working"

export type ThreadSummaryBadge = {
  color: ThemeKey
  icon: string
  label: string
}

export type ThreadSummaryStats = {
  activeTasks: number
  edits: number
  tools: number
  turns: number
}

export type ThreadSummaryAlert = {
  kind: "blocked" | "error" | "question" | "watching"
  text: string
}

export type ThreadSummarySnapshot = {
  activeTool?: string
  alert?: ThreadSummaryAlert
  badge: ThreadSummaryBadge
  goal: string
  highlights: readonly string[]
  latestConclusion?: string
  links: readonly string[]
  nextAction: string
  phase: ThreadSummaryPhase
  stats: ThreadSummaryStats
  steps: readonly PlanEntry[]
  stepsProgress?: { done: number; total: number }
  userTopics: readonly string[]
}

export type ThreadSummaryInput = {
  blocked?: BlockedStatus
  copyHistory?: CopyHistory
  cwd: string
  lastError?: string
  lastReplyText?: string
  loading: boolean
  plan?: readonly PlanEntry[]
  quotaError?: string
  quotaStuck?: boolean
  sessionTitle?: string
  spans?: readonly StreamSpan[]
  status: AppState["status"]
  tasks?: readonly TaskInfo[]
  toolHistory?: ToolHistory
}

const MAX_HIGHLIGHTS = 4
const MAX_LINKS = 4
const MAX_EDITED_FILE_LABELS = 4
const MAX_USER_TOPICS = 3
const EDIT_TOOL_NAMES = new Set(["edit", "edit_file", "write", "write_file"])
const PLAN_TOOL_NAMES = new Set(["todo_write", "todowrite", "update_steps"])

/** Resolve initial HUD mode from `ZALY_SUMMARY` env var (defaults to `"expanded"`). */
export function resolveInitialSummaryMode(env: NodeJS.ProcessEnv = process.env): ThreadSummaryMode {
  const raw = env.ZALY_SUMMARY?.trim().toLowerCase()
  if (raw === "0" || raw === "false" || raw === "off" || raw === "hidden" || raw === "hide") {
    return "hidden"
  }
  if (raw === "compact" || raw === "min" || raw === "collapsed") {
    return "compact"
  }
  if (raw === "expanded" || raw === "open" || raw === "full") {
    return "expanded"
  }
  return "expanded"
}

/** Collapse whitespace and strip lightweight markdown syntax into a crisp single-line label. */
export function cleanSummaryLine(raw: string | undefined, maxWidth = 200): string | undefined {
  if (!raw) return undefined
  const stripped = raw
    .replace(/\[([^\]]+)\]\((?:https?|file):\/\/[^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s*/, "")
    .replace(/[*_`~]+/g, "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!stripped) return undefined
  return truncateAnsi(stripped, maxWidth)
}

function isIgnorableMarkdownLine(line: string): boolean {
  if (!line) return true
  if (line.startsWith("```")) return true
  if (/^\|[\s:|-]+\|$/.test(line)) return true
  if (/^[-*_]{3,}$/.test(line)) return true
  return false
}

function extractReadableLines(raw: string): string[] {
  const normalized = normalizeCopyText(raw)
  if (!normalized) return []
  const lines: string[] = []
  let inFence = false
  for (const rawLine of normalized.split("\n")) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith("```")) {
      inFence = !inFence
      continue
    }
    if (inFence || isIgnorableMarkdownLine(trimmed)) continue
    lines.push(trimmed)
  }
  return lines
}

function extractConclusion(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lines = extractReadableLines(raw)
  for (const line of lines) {
    // Skip raw markdown table rows when looking for a headline unless nothing else exists.
    if (line.startsWith("|") && line.endsWith("|")) continue
    const cleaned = cleanSummaryLine(line.replace(/^[-•*]\s+/, ""), 180)
    if (cleaned) return cleaned
  }
  return cleanSummaryLine(lines[0], 180)
}

function isRawUrlLine(line: string): boolean {
  const withoutLabel = line.replace(/^(?:関連\s*PR|PR|URL|リンク)\s*[:：]\s*/i, "").trim()
  return /^https?:\/\/\S+$/.test(withoutLabel)
}

function extractBullets(raw: string | undefined, maxCount: number): string[] {
  if (!raw || maxCount <= 0) return []
  const lines = extractReadableLines(raw)
  const out: string[] = []
  for (const line of lines) {
    if (!/^(?:[-•*]|\d+\.)\s+/.test(line)) continue
    const body = line.replace(/^(?:[-•*]|\d+\.)\s+/, "")
    if (isRawUrlLine(body)) continue
    const cleaned = cleanSummaryLine(body, 180)
    if (!cleaned || out.includes(cleaned)) continue
    out.push(cleaned)
    if (out.length >= maxCount) break
  }
  return out
}

function extractTrailingQuestion(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lines = extractReadableLines(raw)
  const tail = lines.slice(-3)
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]!
    if (!/[?？]\s*$/.test(line)) continue
    const cleaned = cleanSummaryLine(line.replace(/^[-•*]\s+/, ""), 180)
    if (cleaned) return cleaned
  }
  return undefined
}

function extractLinks(texts: readonly string[]): string[] {
  const found: string[] = []
  const push = (label: string) => {
    if (!found.includes(label) && found.length < MAX_LINKS) found.push(label)
  }
  const prNums = new Set<string>()
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i]!
    for (const m of text.matchAll(/https:\/\/github\.com\/[^\s)]+\/pull\/(\d+)/g)) {
      prNums.add(`#${m[1]}`)
    }
    for (const line of text.split("\n")) {
      if (/\bPRs?\b|pull|マージ|デプロイ/i.test(line)) {
        for (const m of line.matchAll(/(?:^|[\s(「『（・,/])#(\d{2,6})\b/g)) {
          prNums.add(`#${m[1]}`)
        }
      }
    }
    for (const m of text.matchAll(/https:\/\/www\.addness\.com\/(chat|goals)\/[^\s)]+/g)) {
      const kind = m[1] === "chat" ? "Addness chat" : "Addness goal"
      push(kind)
    }
  }
  if (prNums.size > 0) {
    const allPrs = [...prNums]
    const shown = allPrs.slice(0, 3).join(" ")
    const more = allPrs.length > 3 ? ` (+${allPrs.length - 3})` : ""
    const prLabel = `PR ${shown}${more}`
    found.unshift(prLabel)
  }
  return found.slice(0, MAX_LINKS)
}

function extractStepsFromTools(entries: readonly ToolHistoryEntry[]): PlanEntry[] {
  for (const entry of entries) {
    const name = entry.view.name.toLowerCase()
    if (!PLAN_TOOL_NAMES.has(name)) continue
    const params = entry.view.params as Record<string, unknown> | undefined
    const rawList = params?.steps ?? params?.todos ?? params?.entries
    const parsed = parseAcpPlanEntries(rawList)
    if (parsed.length > 0) return parsed
  }
  return []
}

function summarizeToolCall(entry: ToolHistoryEntry): string {
  const { name } = entry.view
  const desc = cleanSummaryLine(entry.view.desc, 120)
  if (desc) return `${name}: ${desc}`
  const params = entry.view.params as Record<string, unknown> | undefined
  const path = typeof params?.path === "string" ? params.path : undefined
  if (path) return `${name}: ${prettyPath(path, "~")}`
  const cmd =
    typeof params?.command === "string" ? cleanSummaryLine(params.command, 120) : undefined
  if (cmd) return `${name}: ${cmd}`
  return name
}

function extractEditedFiles(entries: readonly ToolHistoryEntry[]): string[] {
  const paths: string[] = []
  for (const entry of entries) {
    if (!EDIT_TOOL_NAMES.has(entry.view.name.toLowerCase())) continue
    if (entry.view.result?.isError) continue
    const params = entry.view.params as Record<string, unknown> | undefined
    let rawPath: string | undefined
    if (typeof params?.path === "string") rawPath = params.path
    else if (typeof params?.Path === "string") rawPath = params.Path
    if (!rawPath) continue
    const base = rawPath.split(/[/\\]/).pop() ?? rawPath
    if (base && !paths.includes(base)) paths.push(base)
  }
  return paths
}

function hasPendingScheduleInTail(entries: readonly ToolHistoryEntry[]): boolean {
  // Newest-first entries: look only at the trailing cluster of recent tool calls
  // so an older timer that already fired in an earlier turn doesn't stick forever.
  for (const entry of entries.slice(0, 4)) {
    const name = entry.view.name.toLowerCase()
    if (name === "manage_task") {
      const params = entry.view.params as Record<string, unknown> | undefined
      const action = typeof params?.Action === "string" ? params.Action.toLowerCase() : ""
      if (action === "kill") return false
      const content =
        typeof entry.view.result?.content === "string" ? entry.view.result.content : ""
      if (content.includes("No background tasks")) return false
    }
    if (name === "schedule" && !entry.view.result?.isError) {
      const content =
        typeof entry.view.result?.content === "string" ? entry.view.result.content : ""
      if (content.includes("background task") || entry.view.result === undefined) return true
    }
  }
  return false
}

function extractFirstUserLine(raw: string): string | undefined {
  const lines = extractReadableLines(raw)
  for (const line of lines) {
    const cleaned = cleanSummaryLine(line.replace(/^[-•*]\s+/, ""), 180)
    if (cleaned) return cleaned
  }
  return cleanSummaryLine(normalizeCopyText(raw).split("\n")[0], 180)
}

function extractUserTopics(userEntries: readonly CopyHistoryEntry[], goal: string): string[] {
  const goalKey = goal.toLowerCase()
  const recent: string[] = []
  const seen = new Set<string>([goalKey])

  for (let i = userEntries.length - 1; i >= 0 && recent.length < MAX_USER_TOPICS; i--) {
    const raw = normalizeCopyText(userEntries[i]!.getText())
    if (!raw) continue
    if (raw.startsWith("/") && userEntries.length > 1) continue
    const line = extractFirstUserLine(raw)
    if (!line) continue
    const key = line.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    recent.push(line)
  }

  return recent.toReversed()
}

function pickGoal(
  sessionTitle: string | undefined,
  userEntries: readonly CopyHistoryEntry[],
  cwd: string
): string {
  const title = cleanSummaryLine(sessionTitle, 180)
  if (title) return title
  for (const entry of userEntries) {
    const text = normalizeCopyText(entry.getText())
    if (!text) continue
    // Prefer the first substantive prompt over a bare slash command.
    if (text.startsWith("/") && userEntries.length > 1) continue
    const line = extractFirstUserLine(text)
    if (line) return line
  }
  const fallbackUser = userEntries.at(0)
  if (fallbackUser !== undefined) {
    const line = extractFirstUserLine(fallbackUser.getText())
    if (line) return line
  }
  return prettyPath(cwd, "~")
}

function buildHighlights(opts: {
  assistantEntries: readonly CopyHistoryEntry[]
  editedFiles: readonly string[]
  goal: string
  latestConclusion?: string
  userEntries: readonly CopyHistoryEntry[]
}): string[] {
  const { assistantEntries, editedFiles, goal, latestConclusion, userEntries } = opts
  const items: string[] = []
  const seen = new Set<string>([goal.toLowerCase()])

  const push = (raw: string | undefined) => {
    const line = cleanSummaryLine(raw, 180)
    if (!line) return
    const key = line.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    items.push(line)
  }

  // Latest assistant reply conclusion & bullets give immediate context.
  const latestReply = assistantEntries.at(-1)?.getText()
  if (latestConclusion) push(latestConclusion)
  for (const bullet of extractBullets(latestReply, 2)) {
    if (items.length >= MAX_HIGHLIGHTS) break
    push(bullet)
  }

  // If the latest turn was a brief wrap-up (e.g. sharing a link), also surface
  // the previous substantive assistant conclusion/bullet so context isn't lost.
  if (items.length < MAX_HIGHLIGHTS - 1 && assistantEntries.length > 1) {
    for (let i = assistantEntries.length - 2; i >= 0 && items.length < MAX_HIGHLIGHTS - 1; i--) {
      const prevReply = assistantEntries[i]!.getText()
      const prevConclusion = extractConclusion(prevReply)
      if (prevConclusion) push(prevConclusion)
      if (items.length < MAX_HIGHLIGHTS - 1) {
        const prevBullet = extractBullets(prevReply, 1)[0]
        if (prevBullet) push(prevBullet)
      }
    }
  }

  if (editedFiles.length > 0 && items.length < MAX_HIGHLIGHTS) {
    const preview = editedFiles.slice(0, MAX_EDITED_FILE_LABELS).join(", ")
    const more =
      editedFiles.length > MAX_EDITED_FILE_LABELS
        ? ` +${editedFiles.length - MAX_EDITED_FILE_LABELS}`
        : ""
    push(`編集 (${editedFiles.length}): ${preview}${more}`)
  }

  // Fallback to earlier user milestones if assistant highlights are sparse.
  if (items.length < MAX_HIGHLIGHTS && userEntries.length > 1) {
    for (let i = userEntries.length - 1; i >= 0 && items.length < MAX_HIGHLIGHTS; i--) {
      const prompt = cleanSummaryLine(
        normalizeCopyText(userEntries[i]!.getText()).split("\n")[0],
        140
      )
      if (!prompt || prompt.length < 6) continue
      push(`依頼: ${prompt}`)
    }
  }

  return items.slice(0, MAX_HIGHLIGHTS)
}

/**
 * Compute a zero-token live snapshot of thread progress from reactive app state,
 * ACP `plan` entries, conversation history, and tool history.
 */
export function buildThreadSummary(input: ThreadSummaryInput): ThreadSummarySnapshot {
  const targets = input.copyHistory?.listTargets(input.spans) ?? []
  const userEntries = targets.filter((e) => e.kind === "user")
  const assistantEntries = targets.filter((e) => e.kind === "assistant")
  const toolEntries = input.toolHistory?.list() ?? []

  const steps =
    input.plan && input.plan.length > 0 ? [...input.plan] : extractStepsFromTools(toolEntries)
  const completedSteps = steps.filter(
    (s) => s.status === "completed" || s.status === "skipped"
  ).length
  const stepsProgress = steps.length > 0 ? { done: completedSteps, total: steps.length } : undefined
  const activeStep = steps.find((s) => s.status === "in_progress")
  const nextPendingStep = steps.find((s) => s.status === "pending")
  const failedStep = steps.find((s) => s.status === "failed")

  const isBooting = input.status === "loading"
  const isActiveTurn =
    !isBooting &&
    (input.loading || input.status === "streaming" || input.status === "running-tools")
  const editedFiles = extractEditedFiles(toolEntries)
  const activeToolEntry = isActiveTurn
    ? toolEntries.find((e) => e.view.result === undefined)
    : undefined
  const activeTool = activeToolEntry ? summarizeToolCall(activeToolEntry) : undefined
  const activeTasks = input.tasks?.filter((t) => t.status !== "done").length ?? 0
  const pendingSchedule = !isActiveTurn && !isBooting && hasPendingScheduleInTail(toolEntries)

  const latestAssistantRaw =
    assistantEntries.at(-1)?.getText() ??
    (isActiveTurn || isBooting ? undefined : input.lastReplyText)
  const latestConclusion = extractConclusion(latestAssistantRaw)
  const lastEntry = targets.at(-1)
  const pendingQuestion =
    !isActiveTurn && !isBooting && lastEntry?.kind === "assistant"
      ? extractTrailingQuestion(latestAssistantRaw)
      : undefined

  const goal = pickGoal(input.sessionTitle, userEntries, input.cwd)
  const userTopics = extractUserTopics(userEntries, goal)
  const highlights = buildHighlights({
    assistantEntries,
    editedFiles,
    goal,
    latestConclusion,
    userEntries,
  })
  const links = extractLinks([
    ...assistantEntries.slice(-6).map((e) => e.getText()),
    ...(input.lastReplyText ? [input.lastReplyText] : []),
  ])

  const turns = Math.max(userEntries.length, assistantEntries.length)
  const stats: ThreadSummaryStats = {
    activeTasks,
    edits: editedFiles.length,
    tools: toolEntries.length,
    turns,
  }

  let phase: ThreadSummaryPhase
  let badge: ThreadSummaryBadge
  let nextAction: string
  let alert: ThreadSummaryAlert | undefined

  if (input.blocked) {
    phase = "waiting"
    let kindLabel = "確認待ち"
    if (input.blocked.kind === "permission") kindLabel = "承認待ち"
    else if (input.blocked.kind === "auth") kindLabel = "認証待ち"
    badge = { color: "warn", icon: "●", label: kindLabel }
    const detail = cleanSummaryLine(input.blocked.msg, 180)
    nextAction = detail ?? `${kindLabel}（操作が必要です）`
    let alertText = kindLabel
    if (detail) {
      alertText = detail.startsWith(kindLabel) ? detail : `${kindLabel}: ${detail}`
    }
    alert = {
      kind: "blocked",
      text: alertText,
    }
  } else if (input.quotaStuck || input.status === "error") {
    phase = "error"
    const label = input.quotaStuck ? "上限停止" : "エラー"
    badge = { color: "error", icon: "●", label }
    const detail = cleanSummaryLine(input.quotaError ?? input.lastError, 180)
    nextAction = detail ?? "エラーを確認してください"
    alert = { kind: "error", text: detail ?? label }
  } else if (isActiveTurn) {
    phase = "working"
    const progressTag = stepsProgress ? ` ${stepsProgress.done}/${stepsProgress.total}` : ""
    badge = {
      color: "info",
      icon: "●",
      label: activeTool ? `実行中${progressTag}` : `作業中${progressTag}`,
    }
    nextAction = activeTool ?? activeStep?.content ?? "応答を生成中…"
  } else if (activeTasks > 0 || pendingSchedule) {
    phase = "watching"
    badge = {
      color: "accent",
      icon: "●",
      label: activeTasks > 0 ? `裏タスク ${activeTasks}` : "待機中",
    }
    nextAction =
      activeTasks > 0
        ? `バックグラウンド処理 ${activeTasks} 件の完了待ち`
        : "スケジュール/裏タスクの完了待ち"
    alert = { kind: "watching", text: nextAction }
  } else if (pendingQuestion) {
    phase = "waiting"
    badge = { color: "warn", icon: "●", label: "確認待ち" }
    nextAction = pendingQuestion
    alert = { kind: "question", text: pendingQuestion }
  } else if (failedStep) {
    phase = "error"
    badge = { color: "error", icon: "●", label: "一部失敗" }
    nextAction = failedStep.content
  } else if (activeStep || nextPendingStep) {
    phase = "waiting"
    const progressTag = stepsProgress ? ` ${stepsProgress.done}/${stepsProgress.total}` : ""
    badge = { color: "warn", icon: "●", label: `進行中${progressTag}` }
    nextAction = (activeStep ?? nextPendingStep)!.content
  } else if (turns > 0 || latestConclusion !== undefined) {
    phase = "done"
    badge = { color: "success", icon: "●", label: "完了" }
    nextAction = "残作業なし"
  } else {
    phase = "idle"
    badge = { color: "muted", icon: "○", label: "待機" }
    nextAction = "指示待ち"
  }

  return {
    ...(activeTool ? { activeTool } : {}),
    ...(alert ? { alert } : {}),
    badge,
    goal,
    highlights,
    ...(latestConclusion ? { latestConclusion } : {}),
    links,
    nextAction,
    phase,
    stats,
    steps,
    ...(stepsProgress ? { stepsProgress } : {}),
    userTopics,
  }
}

function stepMarker(status: PlanEntry["status"]): string {
  switch (status) {
    case "completed": {
      return "[x]"
    }
    case "in_progress": {
      return "[~]"
    }
    case "skipped": {
      return "[-]"
    }
    case "failed": {
      return "[!]"
    }
    default: {
      return "[ ]"
    }
  }
}

/** Format a snapshot as clean plain Markdown for `/summary copy`. */
export function formatThreadSummaryMarkdown(snapshot: ThreadSummarySnapshot): string {
  const lines: string[] = [
    `## Thread Summary (${snapshot.badge.label})`,
    `- **目的:** ${snapshot.goal}`,
  ]
  if (snapshot.steps.length > 0) {
    const progress = snapshot.stepsProgress
      ? ` (${snapshot.stepsProgress.done}/${snapshot.stepsProgress.total})`
      : ""
    lines.push(`- **進行${progress}:**`)
    for (const step of snapshot.steps) {
      lines.push(`  - ${stepMarker(step.status)} ${step.content}`)
    }
  }
  if (snapshot.highlights.length > 0) {
    lines.push("- **要点・変更:**")
    for (const item of snapshot.highlights) {
      lines.push(`  - ${item}`)
    }
  }
  if (snapshot.links.length > 0) {
    lines.push(`- **関連:** ${snapshot.links.join(" · ")}`)
  }
  lines.push(`- **残り:** ${snapshot.nextAction}`)
  return lines.join("\n")
}
