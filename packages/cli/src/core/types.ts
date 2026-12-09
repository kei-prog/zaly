import type { AgentStatus, TaskInfo, TokenUsage } from "@zaly/agent"
import type { Model, ReasoningEffort } from "@zaly/ai"

export type AgentState = {
  /** Active external ACP mode (e.g. default, accept-edits, auto, plan). */
  agentMode?: string
  /** Active external ACP agent label (undefined when running local zaly agent). */
  agentName?: string
  /** Zaly tools currently bridged to the active ACP agent (empty/undefined in pure standard mode). */
  agentTools?: readonly string[]
  cwd: string
  /** Whether the agent is currently processing a request. */
  busy: boolean
  /** Last error message reported by the agent or app. */
  lastError?: string
  /** Last assistant reply text for status summaries. */
  lastReplyText?: string
  /** True if the agent is busy, or the app is doing something like OAuth login. */
  loading: boolean
  /** The currently active model. */
  model?: Model
  /** Current session title reported by the agent, when available. */
  sessionTitle?: string
  /** The current status of the agent and app */
  status: AgentStatus | "error" | "loading" | "ready"
  /** Snapshot of active tasks, including pending work. */
  tasks?: readonly TaskInfo[]
  /** The current token usage statistics. */
  usage?: TokenUsage
  /** The current reasoning effort. */
  reasoning?: ReasoningEffort
}
