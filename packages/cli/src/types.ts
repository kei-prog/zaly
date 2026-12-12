import type {
  Agent,
  AgentStatus,
  PermissionPresetName,
  PromptCollection,
  TaskInfo,
  TokenUsage,
  ToolCollection,
} from "@zaly/agent"
import type { Session } from "@zaly/agent/session"
import type { AuthManager, Model, ModelCollection, ReasoningEffort } from "@zaly/ai"
import type { FooterConfig } from "@zaly/config"
import type { Plugin } from "@zaly/plugin/host"
import type { Simplify } from "@zaly/shared"
import type { ThemeCollection } from "@zaly/tui/themes"
import type { CamelCase } from "scule"
import type { mainCommand } from "./cli.ts"
import type { CliReporter } from "./core/reporter.ts"
import type { PlanEntry } from "./core/types.ts"

export type { PlanEntry, PlanEntryStatus } from "./core/types.ts"

export type CliEvents = {
  exit: { code: number }
  plugins: { plugins: Plugin[] }
  agent: { agent: Agent }
}

export type CliArgs = CmdArgs<typeof mainCommand>
export type CliArgsRaw = CmdRawArgs<typeof mainCommand>

export type Flags = Simplify<
  Partial<Omit<CliArgs, "tools">> & {
    tools?: string[]
  }
>

export type AppState = {
  /** Active external ACP mode (e.g. default, accept-edits, auto, plan). */
  agentMode?: string
  /** Active external ACP agent label (undefined when running local zaly agent). */
  agentName?: string
  /** Zaly tools currently bridged to the active ACP agent (empty/undefined in pure standard mode). */
  agentTools?: readonly string[]
  /** Open multi-turn side branches (`/btw`), omitted when none exist. */
  btwBranches?: { count: number; running: number }
  /** Set when this Zaly window was launched as an external `/btw` side panel. */
  btwPanel?: { forked: boolean }
  footer: FooterConfig
  cwd: string
  gitBranch?: string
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
  /** Latest structured progress steps reported by the agent (e.g. ACP `plan` / `update_steps`). */
  plan?: readonly PlanEntry[]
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
  /** The current scroll position of the render stream */
  scroll: { offset: number; total: number; below: number }
}

export type CliSlots = {
  themes: ThemeCollection
  console: CliReporter
  session: Session
  dotenv: string[]
  tools: ToolCollection
  models: ModelCollection
  prompts: PromptCollection
  auth: AuthManager
}

export type CmdRawArgs<C> = C extends (...args: any) => { setup?: (ctx: infer Ctx) => any }
  ? Ctx extends { args: infer A }
    ? A
    : never
  : never

export type CmdArgs<C> = {
  [
    K in keyof CmdRawArgs<C> as string extends K
      ? never // drop index signature
      : K extends `no-${infer Rest}`
        ? Rest extends ""
          ? never
          : CamelCase<Rest & string> // drop `no-` prefix
        : K extends "_"
          ? K // keep positional bucket as-is
          : K extends `${string}${infer Rest}` // drop single-char keys (aliases)
            ? Rest extends ""
              ? never
              : CamelCase<K & string>
            : never
  ]: CmdRawArgs<C>[K]
}

export const REASONING_EFFORTS: ReasoningEffort[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

export const PERMISSION_PRESETS: PermissionPresetName[] = [
  "strict",
  "readonly",
  "permissive",
  "yolo",
]
