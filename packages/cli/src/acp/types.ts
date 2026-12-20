/**
 * Agent Client Protocol (ACP) v1 JSON-RPC 2.0 type definitions.
 * Covers stdio transport messages exchanged between Zaly (client) and
 * any ACP-compliant agent server (e.g. `agy acp`, `opencode acp`, adapters).
 */

export type JsonRpcId = number | string

export type JsonRpcError = {
  code: number
  data?: unknown
  message: string
}

export type JsonRpcRequest = {
  id: JsonRpcId
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

export type JsonRpcNotification = {
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

export type JsonRpcResponse = {
  error?: JsonRpcError
  id: JsonRpcId
  jsonrpc: "2.0"
  result?: unknown
}

export type AcpClientCapabilities = {
  elicitation?: {
    form?: Record<string, unknown>
    url?: Record<string, unknown>
  }
  fs?: {
    readTextFile?: boolean
    writeTextFile?: boolean
  }
  terminal?: boolean
}

export type AcpInitializeParams = {
  clientCapabilities: AcpClientCapabilities
  clientInfo: {
    name: string
    version: string
  }
  protocolVersion: number
}

export type AcpAgentCapabilities = {
  loadSession?: boolean
  mcpCapabilities?: {
    http?: boolean
    sse?: boolean
  }
  promptCapabilities?: {
    audio?: boolean
    embeddedContext?: boolean
    image?: boolean
  }
  sessionCapabilities?: {
    close?: Record<string, unknown>
    fork?: Record<string, unknown>
    list?: Record<string, unknown>
    load?: Record<string, unknown>
    resume?: Record<string, unknown>
  }
}

export type AcpInitializeResult = {
  _meta?: { steering?: { supported?: boolean } }
  agentCapabilities?: AcpAgentCapabilities
  agentInfo?: {
    name?: string
    version?: string
  }
  protocolVersion: number
}

export type AcpConfigSelectOption = {
  description?: string
  name: string
  value: string
}

export type AcpConfigOption = {
  category?: string
  currentValue: string
  description?: string
  id: string
  name: string
  options?: AcpConfigSelectOption[]
  type?: string
}

export type AcpModelEntry = {
  description?: string
  modelId: string
  name?: string
}

export type AcpModeEntry = {
  description?: string
  id: string
  name: string
}

export type AcpSessionState = {
  configOptions?: AcpConfigOption[]
  models?: {
    availableModels?: AcpModelEntry[]
    currentModelId?: string
  }
  modes?: {
    availableModes?: AcpModeEntry[]
    currentModeId?: string
  }
}

export type AcpHttpHeader = {
  name: string
  value: string
}

export type AcpHttpMcpServer = {
  headers: AcpHttpHeader[]
  name: string
  type: "http"
  url: string
}

export type AcpSessionNewParams = {
  _meta?: Record<string, unknown>
  cwd: string
  mcpServers: AcpHttpMcpServer[]
}

export type AcpSessionNewResult = AcpSessionState & {
  sessionId: string
}

export type AcpSessionLoadParams = {
  _meta?: Record<string, unknown>
  cwd: string
  mcpServers: AcpHttpMcpServer[]
  sessionId: string
}

export type AcpSessionLoadResult = AcpSessionState

export type AcpSessionForkParams = {
  _meta?: Record<string, unknown>
  cwd: string
  mcpServers: AcpHttpMcpServer[]
  sessionId: string
}

export type AcpSessionForkResult = AcpSessionState & {
  sessionId: string
}

export type AcpSessionSummary = {
  cwd?: string
  sessionId: string
  title?: string
  updatedAt?: string
}

export type AcpSessionListParams = {
  cursor?: string
  cwd?: string
}

export type AcpSessionListResult = {
  nextCursor?: string
  sessions: AcpSessionSummary[]
}

export type AcpTextBlock = {
  text: string
  type: "text"
}

export type AcpImageBlock = {
  data: string
  mimeType: string
  type: "image"
}

export type AcpResourceLinkBlock = {
  mimeType?: string
  name?: string
  type: "resource_link"
  uri: string
}

export type AcpContentBlock = AcpImageBlock | AcpResourceLinkBlock | AcpTextBlock

export type AcpToolCallContent =
  | {
      content: AcpContentBlock
      type: "content"
    }
  | {
      newText: string
      oldText?: string | null
      path: string
      type: "diff"
    }
  | {
      terminalId: string
      type: "terminal"
    }

export type AcpToolLocation = {
  line?: number
  path: string
}

export type AcpToolCallUpdate = {
  _meta?: Record<string, unknown> | null
  args?: Record<string, unknown>
  content?: AcpToolCallContent[]
  kind?: string
  locations?: AcpToolLocation[]
  name?: string
  rawInput?: unknown
  rawOutput?: unknown
  sessionUpdate: "tool_call" | "tool_call_update"
  status?: "completed" | "failed" | "in_progress" | "pending"
  title?: string
  toolCallId: string
}

export type AcpAvailableCommand = {
  description?: string
  input?: {
    hint?: string
  } | null
  name: string
}

export type AcpSessionUpdate =
  | AcpToolCallUpdate
  | {
      content: AcpContentBlock
      sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk"
    }
  | {
      configOptions: AcpConfigOption[]
      sessionUpdate: "config_option_update"
    }
  | {
      currentModeId: string
      sessionUpdate: "current_mode_update"
    }
  | {
      availableCommands: AcpAvailableCommand[]
      sessionUpdate: "available_commands_update"
    }
  | {
      /** Running session cost; claude-agent-acp sends it only with a model turn's result. */
      cost?: { amount: number; currency: string } | null
      size?: number
      sessionUpdate: "usage_update"
      used?: number
    }
  | {
      sessionUpdate: "session_info_update"
      title?: string
    }
  | {
      entries?: unknown[]
      sessionUpdate: "plan"
    }

export type AcpSessionUpdateNotification = {
  sessionId: string
  update: AcpSessionUpdate
}

export type AcpPromptUsage = {
  cachedReadTokens?: number
  cachedWriteTokens?: number
  inputTokens?: number
  outputTokens?: number
  thoughtTokens?: number
  totalTokens?: number
}

export type AcpSessionPromptParams = {
  prompt: AcpContentBlock[]
  sessionId: string
}

export type AcpSessionPromptResult = {
  stopReason?: string
  usage?: AcpPromptUsage
}

export type AcpPermissionOption = {
  kind?: "allow_always" | "allow_once" | "reject_always" | "reject_once" | (string & {})
  name: string
  optionId: string
}

export type AcpRequestPermissionParams = {
  options: AcpPermissionOption[]
  sessionId: string
  toolCall?: {
    content?: AcpToolCallContent[]
    kind?: string
    locations?: AcpToolLocation[]
    rawInput?: unknown
    status?: string
    title?: string
    toolCallId?: string
  }
}

export type AcpRequestPermissionResult = {
  outcome:
    | {
        optionId: string
        outcome: "selected"
      }
    | {
        outcome: "cancelled"
      }
}

export type AcpElicitationEnumOption = {
  _meta?: Record<string, unknown> | null
  const: string
  description?: string | null
  title: string
}

export type AcpElicitationMultiSelectItems = {
  _meta?: Record<string, unknown> | null
  anyOf?: AcpElicitationEnumOption[] | null
  enum?: string[] | null
  type?: string
}

export type AcpElicitationPropertySchema = {
  _meta?: Record<string, unknown> | null
  default?: boolean | number | string | string[] | null
  description?: string | null
  enum?: string[] | null
  format?: string | null
  items?: AcpElicitationMultiSelectItems | null
  maxItems?: number | null
  maxLength?: number | null
  maximum?: number | null
  minItems?: number | null
  minLength?: number | null
  minimum?: number | null
  oneOf?: AcpElicitationEnumOption[] | null
  pattern?: string | null
  title?: string | null
  type: "array" | "boolean" | "integer" | "number" | "string" | (string & {})
}

export type AcpElicitationSchema = {
  _meta?: Record<string, unknown> | null
  description?: string | null
  properties?: Record<string, AcpElicitationPropertySchema>
  required?: string[] | null
  title?: string | null
  type?: "object"
}

export type AcpCreateElicitationParams = {
  _meta?: Record<string, unknown> | null
  elicitationId?: string
  message: string
  mode: "form" | "url" | (string & {})
  requestId?: JsonRpcId
  requestedSchema?: AcpElicitationSchema
  sessionId?: string
  toolCallId?: string | null
  url?: string
}

export type AcpElicitationValue = boolean | number | string | string[]

export type AcpCreateElicitationResult =
  | {
      action: "accept"
      content?: Record<string, AcpElicitationValue>
    }
  | {
      action: "cancel"
    }
  | {
      action: "decline"
    }

export type AcpResolvedAgent = {
  command: string[]
  env?: Record<string, string>
  id: string
  label: string
}
