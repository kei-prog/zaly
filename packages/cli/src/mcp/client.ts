import type { McpServerConfig } from "@zaly/config"
import type { Logger } from "@zaly/shared/logger"
import type { McpAuthStore } from "./auth.ts"

import { toError } from "@zaly/shared"
import { expandEnvValue, refreshMcpOAuthToken } from "./auth.ts"

export type RemoteMcpToolDef = {
  description?: string
  inputSchema?: Record<string, unknown>
  name: string
}

export type RemoteMcpContentBlock =
  | { data: string; mimeType: string; type: "image" }
  | { resource: { blob?: string; mimeType?: string; text?: string; uri: string }; type: "resource" }
  | { text: string; type: "text" }

export type RemoteMcpCallResult = {
  content: RemoteMcpContentBlock[]
  isError?: boolean
}

export class McpAuthRequiredError extends Error {
  readonly serverName: string
  readonly url: string
  readonly wwwAuthenticate?: string

  constructor(opts: { serverName: string; url: string; wwwAuthenticate?: string }) {
    super(
      `MCP server \`${opts.serverName}\` requires authentication. Run \`/mcp login ${opts.serverName}\` (or \`zaly mcp login ${opts.serverName}\`).`
    )
    this.name = "McpAuthRequiredError"
    this.serverName = opts.serverName
    this.url = opts.url
    this.wwwAuthenticate = opts.wwwAuthenticate
  }
}

const DEFAULT_TIMEOUT_MS = 30_000
const MCP_PROTOCOL_VERSION = "2025-03-26"

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && Boolean(value) && !Array.isArray(value)
}

/**
 * Parse a Streamable HTTP response body that may be either JSON or
 * Server-Sent Events (`text/event-stream`), returning the JSON-RPC message
 * matching `expectedId` (or the last JSON-RPC response payload).
 */
export function parseStreamableHttpPayload(
  raw: string,
  contentType: string,
  expectedId?: number
): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined

  if (contentType.toLowerCase().includes("text/event-stream")) {
    const messages: Record<string, unknown>[] = []
    let dataLines: string[] = []
    const flush = () => {
      if (dataLines.length === 0) return
      const payload = dataLines.join("\n").trim()
      dataLines = []
      if (!payload || payload === "[DONE]") return
      try {
        const parsed = JSON.parse(payload) as unknown
        if (isObject(parsed)) messages.push(parsed)
      } catch {}
    }

    for (const line of raw.split(/\r?\n/)) {
      if (line === "") {
        flush()
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    flush()

    if (expectedId !== undefined) {
      const matched = messages.find((m) => m.id === expectedId)
      if (matched) return matched
    }
    return messages.findLast((m) => "result" in m || "error" in m)
  }

  const parsed = JSON.parse(trimmed) as unknown
  if (Array.isArray(parsed)) {
    const objs = parsed.filter((item): item is Record<string, unknown> => isObject(item))
    if (expectedId !== undefined) {
      const matched = objs.find((m) => m.id === expectedId)
      if (matched) return matched
    }
    return objs.at(-1)
  }
  return isObject(parsed) ? parsed : undefined
}

export function resolveConfigHeaders(
  headers?: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  if (!headers) return {}
  const resolved: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    resolved[key] = expandEnvValue(value, env)
  }
  return resolved
}

export type RemoteMcpClientOptions = {
  authStore: McpAuthStore
  config: McpServerConfig
  env?: NodeJS.ProcessEnv
  logger?: Logger
  name: string
  version?: string
}

/**
 * Streamable HTTP client for a single Remote MCP server (JSON + SSE responses,
 * `Mcp-Session-Id` tracking, `${ENV_VAR}` header auth, and OAuth 2.1 auto-refresh).
 */
export class RemoteMcpClient {
  readonly name: string
  readonly config: McpServerConfig
  readonly #authStore: McpAuthStore
  readonly #env: NodeJS.ProcessEnv
  readonly #logger?: Logger
  readonly #version: string
  #nextId = 1
  #sessionId?: string
  #tools: RemoteMcpToolDef[] = []
  #connected = false

  constructor(opts: RemoteMcpClientOptions) {
    this.name = opts.name
    this.config = opts.config
    this.#authStore = opts.authStore
    this.#env = opts.env ?? process.env
    this.#logger = opts.logger
    this.#version = opts.version ?? "0.5.0"
  }

  get connected(): boolean {
    return this.#connected
  }

  get tools(): readonly RemoteMcpToolDef[] {
    return this.#tools
  }

  async #buildHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      ...resolveConfigHeaders(this.config.headers, this.#env),
    }

    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization")
    if (!hasAuth) {
      let record = this.#authStore.get(this.name, this.config.url)
      if (record && this.#authStore.isExpired(record) && record.refreshToken) {
        const refreshed = await refreshMcpOAuthToken({
          logger: this.#logger,
          record,
          serverName: this.name,
          signal,
          store: this.#authStore,
        })
        if (refreshed) record = refreshed
      }
      if (record?.accessToken) {
        headers.Authorization = `Bearer ${record.accessToken}`
      }
    }

    if (this.#sessionId) {
      headers["Mcp-Session-Id"] = this.#sessionId
    }
    return headers
  }

  async #post(
    body: Record<string, unknown>,
    opts: { expectId?: number; retryAuth?: boolean; signal?: AbortSignal } = {}
  ): Promise<Record<string, unknown> | undefined> {
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    const onOuterAbort = () => ac.abort()
    opts.signal?.addEventListener("abort", onOuterAbort, { once: true })

    try {
      const headers = await this.#buildHeaders(ac.signal)
      const res = await fetch(this.config.url, {
        body: JSON.stringify(body),
        headers,
        method: "POST",
        signal: ac.signal,
      })

      const sessionHeader = res.headers.get("mcp-session-id")
      if (sessionHeader) this.#sessionId = sessionHeader

      if (res.status === 401) {
        const wwwAuth = res.headers.get("www-authenticate") ?? undefined
        if (opts.retryAuth !== false) {
          const existing = this.#authStore.get(this.name, this.config.url)
          if (existing?.refreshToken) {
            const refreshed = await refreshMcpOAuthToken({
              logger: this.#logger,
              record: existing,
              serverName: this.name,
              signal: ac.signal,
              store: this.#authStore,
            })
            if (refreshed) {
              return await this.#post(body, { ...opts, retryAuth: false })
            }
          }
        }
        throw new McpAuthRequiredError({
          serverName: this.name,
          url: this.config.url,
          wwwAuthenticate: wwwAuth,
        })
      }

      if (res.status === 202 || res.status === 204) return undefined

      if (!res.ok) {
        const text = await res.text().catch(() => "")
        throw new Error(
          `MCP server \`${this.name}\` HTTP ${res.status}: ${text.slice(0, 300) || res.statusText}`
        )
      }

      const contentType = res.headers.get("content-type") ?? "application/json"
      const raw = await res.text()
      return parseStreamableHttpPayload(raw, contentType, opts.expectId)
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onOuterAbort)
    }
  }

  async #rpc(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const id = this.#nextId++
    const envelope = await this.#post(
      { id, jsonrpc: "2.0", method, ...(params ? { params } : {}) },
      { expectId: id, signal }
    )
    if (!envelope) throw new Error(`MCP server \`${this.name}\` returned empty response for ${method}`)
    if (isObject(envelope.error)) {
      const code = typeof envelope.error.code === "number" ? envelope.error.code : -32_000
      const msg =
        typeof envelope.error.message === "string" ? envelope.error.message : "Unknown MCP error"
      throw new Error(`MCP ${this.name}/${method} error (${code}): ${msg}`)
    }
    return isObject(envelope.result) ? envelope.result : {}
  }

  async #notify(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    await this.#post({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }, { signal }).catch(
      () => {}
    )
  }

  async connect(signal?: AbortSignal): Promise<readonly RemoteMcpToolDef[]> {
    this.#connected = false
    this.#sessionId = undefined

    await this.#rpc(
      "initialize",
      {
        capabilities: {},
        clientInfo: { name: "zaly", version: this.#version },
        protocolVersion: MCP_PROTOCOL_VERSION,
      },
      signal
    )
    await this.#notify("notifications/initialized", undefined, signal)

    const allTools: RemoteMcpToolDef[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      // oxlint-disable-next-line no-await-in-loop
      const res = await this.#rpc("tools/list", cursor ? { cursor } : undefined, signal)
      if (Array.isArray(res.tools)) {
        for (const item of res.tools) {
          if (!isObject(item) || typeof item.name !== "string" || item.name.length === 0) continue
          allTools.push({
            description: typeof item.description === "string" ? item.description : undefined,
            inputSchema: isObject(item.inputSchema) ? item.inputSchema : undefined,
            name: item.name,
          })
        }
      }
      cursor = typeof res.nextCursor === "string" && res.nextCursor.length > 0 ? res.nextCursor : undefined
      if (!cursor) break
    }

    this.#tools = allTools
    this.#connected = true
    return this.#tools
  }

  async callTool(
    toolName: string,
    args: unknown,
    signal?: AbortSignal
  ): Promise<RemoteMcpCallResult> {
    const res = await this.#rpc(
      "tools/call",
      {
        arguments: isObject(args) ? args : {},
        name: toolName,
      },
      signal
    )
    const content: RemoteMcpContentBlock[] = []
    if (Array.isArray(res.content)) {
      for (const item of res.content) {
        if (!isObject(item) || typeof item.type !== "string") continue
        if (item.type === "text" && typeof item.text === "string") {
          content.push({ text: item.text, type: "text" })
        } else if (
          item.type === "image" &&
          typeof item.data === "string" &&
          typeof item.mimeType === "string"
        ) {
          content.push({ data: item.data, mimeType: item.mimeType, type: "image" })
        } else if (item.type === "resource" && isObject(item.resource) && typeof item.resource.uri === "string") {
          content.push({
            resource: {
              blob: typeof item.resource.blob === "string" ? item.resource.blob : undefined,
              mimeType: typeof item.resource.mimeType === "string" ? item.resource.mimeType : undefined,
              text: typeof item.resource.text === "string" ? item.resource.text : undefined,
              uri: item.resource.uri,
            },
            type: "resource",
          })
        }
      }
    }
    return {
      content,
      ...(res.isError === true ? { isError: true } : {}),
    }
  }

  async close(): Promise<void> {
    const sid = this.#sessionId
    this.#connected = false
    this.#sessionId = undefined
    if (!sid) return
    try {
      const headers = await this.#buildHeaders()
      headers["Mcp-Session-Id"] = sid
      await fetch(this.config.url, { headers, method: "DELETE" })
    } catch (error) {
      this.#logger?.debug(`[mcp ${this.name}] close ignored: ${toError(error).message}`)
    }
  }
}
