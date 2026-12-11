import type { Content, ContentPart, Tool } from "@zaly/ai"
import type { McpServerConfig } from "@zaly/config"
import type { Logger } from "@zaly/shared/logger"
import type { AcpHttpHeader, AcpHttpMcpServer } from "../acp/types.ts"
import type { McpOAuthLoginCallbacks } from "./auth.ts"
import type { RemoteMcpCallResult, RemoteMcpToolDef } from "./client.ts"

import { AiError, defineTool } from "@zaly/ai"
import { toError } from "@zaly/shared"
import { createHash } from "node:crypto"
import { McpAuthStore, refreshMcpOAuthToken, runMcpOAuthLogin } from "./auth.ts"
import { McpAuthRequiredError, RemoteMcpClient, resolveConfigHeaders } from "./client.ts"

export type RemoteMcpServerState = "auth_required" | "connected" | "disabled" | "error" | "idle"

export type RemoteMcpServerSummary = {
  acp: boolean
  error?: string
  name: string
  state: RemoteMcpServerState
  tools: string[]
  url: string
}

type ManagedServer = {
  client?: RemoteMcpClient
  config: McpServerConfig
  error?: string
  name: string
  state: RemoteMcpServerState
  tools: Tool[]
  wwwAuthenticate?: string
}

const MAX_TOOL_NAME_LEN = 64
type SupportedImageMime = "image/jpeg" | "image/png" | "image/webp"
const SUPPORTED_IMAGE_MIMES = new Set<string>(["image/jpeg", "image/png", "image/webp"])

function isSupportedImageMime(mime: string): mime is SupportedImageMime {
  return SUPPORTED_IMAGE_MIMES.has(mime)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && Boolean(value) && !Array.isArray(value)
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replaceAll(/[^a-zA-Z0-9_-]+/g, "_").replaceAll(/^_+|_+$/g, "")
  return cleaned || "mcp"
}

export function buildMcpToolName(serverName: string, toolName: string, used: Set<string>): string {
  const base = `mcp_${sanitizeSegment(serverName)}__${sanitizeSegment(toolName)}`
  let candidate = base
  if (candidate.length > MAX_TOOL_NAME_LEN || used.has(candidate)) {
    const hash = createHash("sha256")
      .update(`${serverName}\0${toolName}`)
      .digest("hex")
      .slice(0, 8)
    const maxPrefix = MAX_TOOL_NAME_LEN - hash.length - 1
    candidate = `${base.slice(0, maxPrefix)}_${hash}`
  }
  used.add(candidate)
  return candidate
}

export function normalizeMcpInputSchema(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!isObject(raw)) {
    return { properties: {}, type: "object" }
  }
  const cloned = structuredClone(raw)
  delete cloned.$schema
  if (cloned.type !== "object") cloned.type = "object"
  if (!isObject(cloned.properties)) cloned.properties = {}
  return cloned
}

function mcpResultToContent(serverName: string, toolName: string, result: RemoteMcpCallResult): Content {
  const parts: ContentPart[] = []
  const errorTexts: string[] = []

  for (const block of result.content) {
    if (block.type === "text") {
      if (result.isError) errorTexts.push(block.text)
      else if (block.text.length > 0) parts.push({ text: block.text, type: "text" })
    } else if (block.type === "image") {
      const mime: string = block.mimeType
      if (isSupportedImageMime(mime)) {
        parts.push({
          mime,
          source: { data: block.data, type: "base64" },
          type: "image",
        })
      } else {
        parts.push({ text: `[image ${mime}]`, type: "text" })
      }
    } else {
      const text =
        block.resource.text ??
        (block.resource.blob
          ? `[binary resource ${block.resource.uri} (${block.resource.mimeType ?? "application/octet-stream"})]`
          : `[resource ${block.resource.uri}]`)
      const line = `[resource ${block.resource.uri}]\n${text}`
      if (result.isError) errorTexts.push(line)
      else parts.push({ text: line, type: "text" })
    }
  }

  if (result.isError) {
    throw new AiError({
      code: "MCP_TOOL_ERROR",
      message:
        errorTexts.join("\n").trim() ||
        `Remote MCP tool \`${serverName}/${toolName}\` returned an error.`,
    })
  }

  if (parts.length === 0) return "(no output)"
  if (parts.length === 1 && parts[0]?.type === "text") return parts[0].text
  return parts
}

export type RemoteMcpManagerOptions = {
  authStore?: McpAuthStore
  env?: NodeJS.ProcessEnv
  getServers: () => Record<string, McpServerConfig> | undefined
  logger?: Logger
  version?: string
}

/**
 * Coordinates Remote MCP (Streamable HTTP) connections for Zaly's built-in
 * local agent and controls opt-in forwarding (`acp: true`) for ACP agents.
 */
export class RemoteMcpManager {
  readonly authStore: McpAuthStore
  readonly #env: NodeJS.ProcessEnv
  readonly #getServers: () => Record<string, McpServerConfig> | undefined
  readonly #logger?: Logger
  readonly #version: string
  readonly #servers = new Map<string, ManagedServer>()

  constructor(opts: RemoteMcpManagerOptions) {
    this.authStore = opts.authStore ?? new McpAuthStore()
    this.#env = opts.env ?? process.env
    this.#getServers = opts.getServers
    this.#logger = opts.logger
    this.#version = opts.version ?? "0.5.0"
  }

  #syncConfigured(): ManagedServer[] {
    const configured = this.#getServers() ?? {}
    const names = Object.keys(configured).toSorted()
    const valid = new Set(names)

    for (const [name, entry] of this.#servers) {
      if (!valid.has(name)) {
        void entry.client?.close()
        this.#servers.delete(name)
      }
    }

    const list: ManagedServer[] = []
    for (const name of names) {
      const cfg = configured[name] as McpServerConfig | undefined
      if (!cfg) continue
      const existing = this.#servers.get(name)
      if (existing && existing.config.url === cfg.url) {
        existing.config = cfg
        if (cfg.enabled === false) {
          void existing.client?.close()
          existing.client = undefined
          existing.state = "disabled"
          existing.tools = []
          existing.error = undefined
        }
        list.push(existing)
      } else {
        void existing?.client?.close()
        const entry: ManagedServer = {
          config: cfg,
          name,
          state: cfg.enabled === false ? "disabled" : "idle",
          tools: [],
        }
        this.#servers.set(name, entry)
        list.push(entry)
      }
    }
    return list
  }

  configuredNames(): string[] {
    return this.#syncConfigured().map((entry) => entry.name)
  }

  list(): RemoteMcpServerSummary[] {
    return this.#syncConfigured().map((entry) => this.#summary(entry))
  }

  tools(): Tool[] {
    const out: Tool[] = []
    for (const entry of this.#syncConfigured()) {
      if (entry.state === "connected") out.push(...entry.tools)
    }
    return out
  }

  #wrapTools(serverName: string, client: RemoteMcpClient, defs: readonly RemoteMcpToolDef[]): Tool[] {
    const used = new Set<string>()
    return defs.map((def) => {
      const localName = buildMcpToolName(serverName, def.name, used)
      const schema = normalizeMcpInputSchema(def.inputSchema)
      const desc = def.description
        ? `[MCP:${serverName}] ${def.description}`
        : `[MCP:${serverName}] Remote tool \`${def.name}\``
      return defineTool({
        call: async (args, ctx) => {
          const result = await client.callTool(def.name, args, ctx.signal)
          return mcpResultToContent(serverName, def.name, result)
        },
        desc,
        name: localName,
        parallel: true,
        params: () => schema as never,
      })
    })
  }

  async connectServer(name: string, signal?: AbortSignal): Promise<RemoteMcpServerSummary> {
    this.#syncConfigured()
    const entry = this.#servers.get(name)
    if (!entry) throw new Error(`Unknown MCP server \`${name}\` in config.json`)

    if (entry.config.enabled === false) {
      await entry.client?.close()
      entry.client = undefined
      entry.state = "disabled"
      entry.tools = []
      entry.error = undefined
      return this.#summary(entry)
    }

    await entry.client?.close()
    const client = new RemoteMcpClient({
      authStore: this.authStore,
      config: entry.config,
      env: this.#env,
      logger: this.#logger,
      name: entry.name,
      version: this.#version,
    })
    entry.client = client

    try {
      const defs = await client.connect(signal)
      entry.state = "connected"
      entry.error = undefined
      entry.wwwAuthenticate = undefined
      entry.tools = this.#wrapTools(entry.name, client, defs)
      this.#logger?.debug(`[mcp ${entry.name}] connected (${entry.tools.length} tools)`)
    } catch (error) {
      entry.tools = []
      if (error instanceof McpAuthRequiredError) {
        entry.state = "auth_required"
        entry.error = error.message
        entry.wwwAuthenticate = error.wwwAuthenticate
      } else {
        const err = toError(error)
        entry.state = "error"
        entry.error = err.message
        this.#logger?.warn(`[mcp ${entry.name}] connection failed: ${err.message}`)
      }
    }
    return this.#summary(entry)
  }

  async connectAll(signal?: AbortSignal): Promise<RemoteMcpServerSummary[]> {
    const entries = this.#syncConfigured()
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.config.enabled === false) return
        await this.connectServer(entry.name, signal)
      })
    )
    return this.list()
  }

  async login(
    name: string,
    callbacks?: McpOAuthLoginCallbacks
  ): Promise<RemoteMcpServerSummary> {
    this.#syncConfigured()
    const entry = this.#servers.get(name)
    if (!entry) throw new Error(`Unknown MCP server \`${name}\` in config.json`)
    if (entry.config.enabled === false) {
      throw new Error(`MCP server \`${name}\` is disabled in config.json`)
    }

    // Probe once if we haven't captured a WWW-Authenticate challenge yet.
    let wwwAuth = entry.wwwAuthenticate
    if (!wwwAuth) {
      try {
        const probe = await fetch(entry.config.url, {
          headers: { Accept: "application/json, text/event-stream" },
          method: "POST",
          signal: callbacks?.signal,
        })
        if (probe.status === 401) {
          wwwAuth = probe.headers.get("www-authenticate") ?? undefined
        }
      } catch {}
    }

    await runMcpOAuthLogin({
      callbacks,
      env: this.#env,
      logger: this.#logger,
      oauth: entry.config.oauth,
      serverName: name,
      store: this.authStore,
      url: entry.config.url,
      wwwAuthenticate: wwwAuth,
    })

    return await this.connectServer(name, callbacks?.signal)
  }

  async logout(name: string): Promise<boolean> {
    this.#syncConfigured()
    const removed = this.authStore.delete(name)
    const entry = this.#servers.get(name)
    if (entry) {
      await entry.client?.close()
      entry.client = undefined
      entry.tools = []
      entry.state = entry.config.enabled === false ? "disabled" : "idle"
      entry.error = undefined
    }
    return removed
  }

  /**
   * Build the list of Remote MCP servers to forward to an external ACP agent.
   *
   * By default (`forwardAll: false`), ONLY entries with `acp: true` are
   * forwarded so ACP agents like `agy` do not receive duplicate servers that
   * they already manage natively.
   */
  async resolveAcpForwardServers(
    opts: { forwardAll?: boolean; signal?: AbortSignal } = {}
  ): Promise<AcpHttpMcpServer[]> {
    const entries = this.#syncConfigured()
    const out: AcpHttpMcpServer[] = []

    for (const entry of entries) {
      if (entry.config.enabled === false) continue
      if (entry.config.acp !== true && opts.forwardAll !== true) continue

      let headerMap: Record<string, string>
      try {
        headerMap = resolveConfigHeaders(entry.config.headers, this.#env)
      } catch (error) {
        this.#logger?.warn(
          `[mcp ${entry.name}] skipped ACP forward: ${toError(error).message}`
        )
        continue
      }

      const hasAuth = Object.keys(headerMap).some((k) => k.toLowerCase() === "authorization")
      if (!hasAuth) {
        let record = this.authStore.get(entry.name, entry.config.url)
        if (record && this.authStore.isExpired(record) && record.refreshToken) {
          // oxlint-disable-next-line no-await-in-loop
          const refreshed = await refreshMcpOAuthToken({
            logger: this.#logger,
            record,
            serverName: entry.name,
            signal: opts.signal,
            store: this.authStore,
          })
          if (refreshed) record = refreshed
        }
        if (record?.accessToken) {
          headerMap.Authorization = `Bearer ${record.accessToken}`
        }
      }

      const headers: AcpHttpHeader[] = Object.entries(headerMap)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, value]) => ({ name, value }))

      out.push({
        headers,
        name: entry.name,
        type: "http",
        url: entry.config.url,
      })
    }

    return out
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.#servers.values()].map((entry) =>
        entry.client ? entry.client.close() : Promise.resolve()
      )
    )
    this.#servers.clear()
  }

  #summary(entry: ManagedServer): RemoteMcpServerSummary {
    return {
      acp: entry.config.acp === true,
      ...(entry.error ? { error: entry.error } : {}),
      name: entry.name,
      state: entry.state,
      tools: entry.tools.map((t) => t.name),
      url: entry.config.url,
    }
  }
}
