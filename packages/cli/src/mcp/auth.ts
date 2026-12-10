import type { McpOAuthConfig } from "@zaly/config"
import type { Logger } from "@zaly/shared/logger"
import type { IncomingMessage, ServerResponse } from "node:http"

import { toError } from "@zaly/shared"
import { zalyPaths } from "@zaly/shared/paths"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, join } from "pathe"

export type McpOAuthRecord = {
  accessToken: string
  authorizationEndpoint?: string
  clientId?: string
  clientSecret?: string
  expiresAt?: number
  refreshToken?: string
  registrationEndpoint?: string
  resource?: string
  scope?: string
  tokenEndpoint?: string
  tokenType?: string
  updatedAt: number
  url: string
}

type AuthStoreFile = {
  servers: Record<string, McpOAuthRecord>
}

export type McpOAuthMetadata = {
  authorizationEndpoint: string
  registrationEndpoint?: string
  resource?: string
  scopesSupported?: string[]
  tokenEndpoint: string
}

export type McpOAuthLoginCallbacks = {
  browse?: (url: string) => Promise<void> | void
  notify?: (message: string) => Promise<void> | void
  signal?: AbortSignal
}

const TOKEN_REFRESH_SKEW_MS = 60_000
const DEFAULT_LOGIN_TIMEOUT_MS = 180_000

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && Boolean(value) && !Array.isArray(value)
}

function base64url(buf: Buffer): string {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

export function generatePkce(): { challenge: string; verifier: string } {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash("sha256").update(verifier).digest())
  return { challenge, verifier }
}

/**
 * Expand `${ENV_VAR}` placeholders in config header/secret strings using `env`.
 * Never interpolates unknown tokens silently — throws a clear error naming only
 * the variable name (never its value).
 */
export function expandEnvValue(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  return raw.replaceAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const val = env[name]
    if (val === undefined || val === "") {
      throw new Error(`Missing environment variable \`${name}\` referenced by MCP config`)
    }
    return val
  })
}

export function defaultMcpAuthPath(): string {
  return join(zalyPaths.env.data, "mcp-auth.json")
}

/**
 * Parses `WWW-Authenticate: Bearer ...` challenge parameters (RFC 6750 / RFC 9728).
 */
export function parseWwwAuthenticate(header?: string): Record<string, string> {
  if (!header) return {}
  const out: Record<string, string> = {}
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^\s,]+))/g
  for (const match of header.matchAll(re)) {
    const key = match[1]?.toLowerCase()
    const quoted = match[2] as string | undefined
    const bare = match[3] as string | undefined
    const value = quoted ?? bare
    if (key && value !== undefined) out[key] = value
  }
  return out
}

export function openSystemBrowser(url: string): void {
  try {
    let cmd = "xdg-open"
    let args = [url]
    if (process.platform === "darwin") {
      cmd = "open"
    } else if (process.platform === "win32") {
      cmd = "cmd"
      args = ["/c", "start", "", url]
    }
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" })
    child.unref()
  } catch {}
}

/**
 * Local `0600` JSON store for Remote MCP OAuth 2.1 tokens and dynamic client
 * registrations. Never writes token values to logs.
 */
export class McpAuthStore {
  readonly path: string

  constructor(path = defaultMcpAuthPath()) {
    this.path = path
  }

  #read(): AuthStoreFile {
    if (!existsSync(this.path)) return { servers: {} }
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown
      if (isObject(parsed) && isObject(parsed.servers)) {
        return { servers: parsed.servers as Record<string, McpOAuthRecord> }
      }
    } catch {}
    return { servers: {} }
  }

  #write(data: AuthStoreFile): void {
    const dir = dirname(this.path)
    mkdirSync(dir, { mode: 0o700, recursive: true })
    const tmp = `${this.path}.tmp.${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(data, undefined, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {}
    renameSync(tmp, this.path)
  }

  get(serverName: string, url?: string): McpOAuthRecord | undefined {
    const store = this.#read()
    const rec = store.servers[serverName] as McpOAuthRecord | undefined
    if (!rec) return undefined
    if (url && rec.url !== url) return undefined
    return rec
  }

  set(serverName: string, record: McpOAuthRecord): void {
    const store = this.#read()
    store.servers[serverName] = record
    this.#write(store)
  }

  delete(serverName: string): boolean {
    const store = this.#read()
    if (!(serverName in store.servers)) return false
    delete store.servers[serverName]
    this.#write(store)
    return true
  }

  isExpired(record: McpOAuthRecord, now = Date.now()): boolean {
    return record.expiresAt !== undefined && now + TOKEN_REFRESH_SKEW_MS >= record.expiresAt
  }
}

async function fetchJson(
  url: string,
  signal?: AbortSignal
): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal,
    })
    if (!res.ok) return undefined
    const parsed = (await res.json()) as unknown
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Discover OAuth 2.1 authorization & token endpoints for a Remote MCP server
 * following RFC 9728 (Protected Resource Metadata) and RFC 8414 (Authorization
 * Server Metadata).
 */
export async function discoverMcpOAuth(
  serverUrl: string,
  opts: { signal?: AbortSignal; wwwAuthenticate?: string } = {}
): Promise<McpOAuthMetadata> {
  const target = new URL(serverUrl)
  const challenge = parseWwwAuthenticate(opts.wwwAuthenticate)

  const prmCandidates: string[] = []
  if (challenge.resource_metadata) prmCandidates.push(challenge.resource_metadata)
  const pathSuffix = target.pathname.replace(/\/+$/, "")
  if (pathSuffix && pathSuffix !== "/") {
    prmCandidates.push(`${target.origin}/.well-known/oauth-protected-resource${pathSuffix}`)
  }
  prmCandidates.push(`${target.origin}/.well-known/oauth-protected-resource`)

  let resource: string | undefined
  let scopesSupported: string[] | undefined
  const authServerCandidates: string[] = []

  for (const prmUrl of prmCandidates) {
    // oxlint-disable-next-line no-await-in-loop
    const prm = await fetchJson(prmUrl, opts.signal)
    if (!prm) continue
    if (typeof prm.resource === "string") resource = prm.resource
    if (Array.isArray(prm.scopes_supported)) {
      scopesSupported = prm.scopes_supported.filter((s): s is string => typeof s === "string")
    }
    if (Array.isArray(prm.authorization_servers)) {
      for (const item of prm.authorization_servers) {
        if (typeof item === "string" && item.length > 0) authServerCandidates.push(item)
      }
    }
    if (authServerCandidates.length > 0) break
  }

  if (authServerCandidates.length === 0) authServerCandidates.push(target.origin)

  for (const issuer of authServerCandidates) {
    const issuerUrl = new URL(issuer)
    const issuerPath = issuerUrl.pathname.replace(/\/+$/, "")
    const metadataUrls = issuerPath
      ? [
          `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
          `${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`,
          `${issuerUrl.origin}${issuerPath}/.well-known/openid-configuration`,
          `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
        ]
      : [
          `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
          `${issuerUrl.origin}/.well-known/openid-configuration`,
        ]

    for (const metaUrl of metadataUrls) {
      // oxlint-disable-next-line no-await-in-loop
      const meta = await fetchJson(metaUrl, opts.signal)
      if (
        meta &&
        typeof meta.authorization_endpoint === "string" &&
        typeof meta.token_endpoint === "string"
      ) {
        const scopes = Array.isArray(meta.scopes_supported)
          ? meta.scopes_supported.filter((s): s is string => typeof s === "string")
          : scopesSupported
        return {
          authorizationEndpoint: meta.authorization_endpoint,
          registrationEndpoint:
            typeof meta.registration_endpoint === "string" ? meta.registration_endpoint : undefined,
          resource: resource ?? target.origin + target.pathname,
          scopesSupported: scopes,
          tokenEndpoint: meta.token_endpoint,
        }
      }
    }
  }

  throw new Error(
    `Could not discover OAuth 2.1 endpoints for MCP server \`${serverUrl}\`. Check the URL or configure static \`headers\`.`
  )
}

async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  signal?: AbortSignal
): Promise<{ clientId: string; clientSecret?: string }> {
  const res = await fetch(registrationEndpoint, {
    body: JSON.stringify({
      client_name: "zaly",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: [redirectUri],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    method: "POST",
    signal,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(
      `OAuth Dynamic Client Registration failed (${res.status}): ${body.slice(0, 200)}`
    )
  }
  const parsed = (await res.json()) as unknown
  if (!isObject(parsed) || typeof parsed.client_id !== "string") {
    throw new Error("OAuth Dynamic Client Registration response missing `client_id`")
  }
  return {
    clientId: parsed.client_id,
    clientSecret: typeof parsed.client_secret === "string" ? parsed.client_secret : undefined,
  }
}

function callbackHtml(ok: boolean, message: string): string {
  const title = ok ? "Zaly MCP Login Complete" : "Zaly MCP Login Failed"
  const color = ok ? "#059669" : "#dc2626"
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:4rem auto;padding:1.5rem"><h2 style="color:${color}">${title}</h2><p>${message}</p><p style="color:#666">You can close this tab and return to Zaly.</p></body></html>`
}

async function startLoopbackCallback(expectedState: string, signal?: AbortSignal) {
  let resolveCode!: (code: string) => void
  let rejectCode!: (err: Error) => void
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1")
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404)
      res.end("Not found")
      return
    }
    const err = reqUrl.searchParams.get("error")
    const errDesc = reqUrl.searchParams.get("error_description")
    const state = reqUrl.searchParams.get("state")
    const code = reqUrl.searchParams.get("code")

    if (err) {
      const msg = errDesc ? `${err}: ${errDesc}` : err
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
      res.end(callbackHtml(false, msg))
      rejectCode(new Error(`OAuth authorization failed: ${msg}`))
      return
    }
    if (state !== expectedState) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
      res.end(callbackHtml(false, "State mismatch"))
      rejectCode(new Error("OAuth callback state mismatch"))
      return
    }
    if (!code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
      res.end(callbackHtml(false, "Missing authorization code"))
      rejectCode(new Error("OAuth callback missing authorization code"))
      return
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(callbackHtml(true, "Authentication succeeded."))
    resolveCode(code)
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const addr = server.address()
  if (!addr || typeof addr === "string") {
    server.close()
    throw new Error("Failed to bind OAuth callback server")
  }
  const redirectUri = `http://127.0.0.1:${addr.port}/callback`

  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })

  const onAbort = () => rejectCode(new Error("OAuth login cancelled"))

  const waitForCode = async (timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("OAuth login timed out")), timeoutMs)
      })
      return await Promise.race([codePromise, timeout])
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      await close()
    }
  }

  return { close, redirectUri, waitForCode }
}

function parseTokenPayload(
  parsed: Record<string, unknown>,
  prev?: Partial<McpOAuthRecord>
): Pick<McpOAuthRecord, "accessToken" | "expiresAt" | "refreshToken" | "scope" | "tokenType"> {
  if (typeof parsed.access_token !== "string" || parsed.access_token.length === 0) {
    throw new Error("OAuth token endpoint response missing `access_token`")
  }
  const expiresIn = typeof parsed.expires_in === "number" ? parsed.expires_in : undefined
  return {
    accessToken: parsed.access_token,
    expiresAt: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined,
    refreshToken:
      typeof parsed.refresh_token === "string" && parsed.refresh_token.length > 0
        ? parsed.refresh_token
        : prev?.refreshToken,
    scope: typeof parsed.scope === "string" ? parsed.scope : prev?.scope,
    tokenType: typeof parsed.token_type === "string" ? parsed.token_type : "Bearer",
  }
}

/**
 * Run an interactive OAuth 2.1 PKCE browser login flow for a Remote MCP server
 * and persist tokens in `store`.
 */
export async function runMcpOAuthLogin(opts: {
  callbacks?: McpOAuthLoginCallbacks
  env?: NodeJS.ProcessEnv
  logger?: Logger
  oauth?: boolean | McpOAuthConfig
  serverName: string
  store: McpAuthStore
  url: string
  wwwAuthenticate?: string
}): Promise<McpOAuthRecord> {
  const { callbacks, env, logger, oauth, serverName, store, url, wwwAuthenticate } = opts
  const oauthCfg = isObject(oauth) ? oauth : {}
  const metadata = await discoverMcpOAuth(url, {
    signal: callbacks?.signal,
    wwwAuthenticate,
  })

  const state = base64url(randomBytes(24))
  const { challenge, verifier } = generatePkce()
  const loopback = await startLoopbackCallback(state, callbacks?.signal)

  let clientId = oauthCfg.clientId
  let clientSecret = oauthCfg.clientSecret ? expandEnvValue(oauthCfg.clientSecret, env) : undefined

  try {
    if (!clientId) {
      if (!metadata.registrationEndpoint) {
        throw new Error(
          `MCP server \`${serverName}\` does not advertise Dynamic Client Registration; set \`mcpServers.${serverName}.oauth.clientId\` in config.json.`
        )
      }
      const reg = await registerDynamicClient(
        metadata.registrationEndpoint,
        loopback.redirectUri,
        callbacks?.signal
      )
      clientId = reg.clientId
      clientSecret = reg.clientSecret
    }

    const challengeParams = parseWwwAuthenticate(wwwAuthenticate)
    const challengeScope = challengeParams.scope as string | undefined
    const scope = oauthCfg.scope ?? challengeScope ?? metadata.scopesSupported?.join(" ")

    const authUrl = new URL(metadata.authorizationEndpoint)
    authUrl.searchParams.set("response_type", "code")
    authUrl.searchParams.set("client_id", clientId)
    authUrl.searchParams.set("redirect_uri", loopback.redirectUri)
    authUrl.searchParams.set("code_challenge", challenge)
    authUrl.searchParams.set("code_challenge_method", "S256")
    authUrl.searchParams.set("state", state)
    if (scope) authUrl.searchParams.set("scope", scope)
    if (metadata.resource) authUrl.searchParams.set("resource", metadata.resource)

    const authHref = authUrl.toString()
    if (callbacks?.browse) {
      await callbacks.browse(authHref)
    } else {
      openSystemBrowser(authHref)
    }
    await callbacks?.notify?.(
      `Open this URL to sign in to MCP **${serverName}**:\n${authHref}`
    )

    const code = await loopback.waitForCode()

    const body = new URLSearchParams({
      client_id: clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: loopback.redirectUri,
    })
    if (clientSecret) body.set("client_secret", clientSecret)
    if (metadata.resource) body.set("resource", metadata.resource)

    const tokenRes = await fetch(metadata.tokenEndpoint, {
      body,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
      signal: callbacks?.signal,
    })
    if (!tokenRes.ok) {
      const text = await tokenRes.text().catch(() => "")
      throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${text.slice(0, 200)}`)
    }
    const tokenJson = (await tokenRes.json()) as unknown
    if (!isObject(tokenJson)) throw new Error("Invalid OAuth token response")

    const parsed = parseTokenPayload(tokenJson)
    const record: McpOAuthRecord = {
      ...parsed,
      authorizationEndpoint: metadata.authorizationEndpoint,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      ...(metadata.registrationEndpoint
        ? { registrationEndpoint: metadata.registrationEndpoint }
        : {}),
      ...(metadata.resource ? { resource: metadata.resource } : {}),
      tokenEndpoint: metadata.tokenEndpoint,
      updatedAt: Math.floor(Date.now() / 1000),
      url,
    }
    store.set(serverName, record)
    logger?.debug(`[mcp auth] stored OAuth token for ${serverName}`)
    return record
  } catch (error) {
    await loopback.close().catch(() => {})
    throw toError(error)
  }
}

/**
 * Refresh a stored OAuth 2.1 access token using its `refresh_token`.
 * Returns the updated record on success, or `undefined` if refresh is not
 * possible or rejected by the server.
 */
export async function refreshMcpOAuthToken(opts: {
  logger?: Logger
  record: McpOAuthRecord
  serverName: string
  signal?: AbortSignal
  store: McpAuthStore
}): Promise<McpOAuthRecord | undefined> {
  const { logger, record, serverName, signal, store } = opts
  if (!record.refreshToken || !record.tokenEndpoint || !record.clientId) return undefined

  const body = new URLSearchParams({
    client_id: record.clientId,
    grant_type: "refresh_token",
    refresh_token: record.refreshToken,
  })
  if (record.clientSecret) body.set("client_secret", record.clientSecret)
  if (record.resource) body.set("resource", record.resource)

  try {
    const res = await fetch(record.tokenEndpoint, {
      body,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
      signal,
    })
    if (!res.ok) {
      logger?.debug(`[mcp auth] refresh rejected for ${serverName} (${res.status})`)
      return undefined
    }
    const json = (await res.json()) as unknown
    if (!isObject(json)) return undefined
    const refreshed: McpOAuthRecord = {
      ...record,
      ...parseTokenPayload(json, record),
      updatedAt: Math.floor(Date.now() / 1000),
    }
    store.set(serverName, refreshed)
    return refreshed
  } catch {
    return undefined
  }
}
