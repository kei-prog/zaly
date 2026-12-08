import type { McpServerConfig } from "@zaly/config"
import type { IncomingMessage } from "node:http"

import { runTool } from "@zaly/ai"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "pathe"
import { afterEach, expect, test } from "vitest"
import { expandEnvValue, McpAuthStore, parseWwwAuthenticate } from "../src/mcp/auth.ts"
import { parseStreamableHttpPayload } from "../src/mcp/client.ts"
import {
  buildMcpToolName,
  normalizeMcpInputSchema,
  RemoteMcpManager,
} from "../src/mcp/manager.ts"

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn()
})

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

test("parseWwwAuthenticate, expandEnvValue, parseStreamableHttpPayload, and tool naming helpers", () => {
  expect(
    parseWwwAuthenticate(
      'Bearer realm="mcp", resource_metadata="https://a.test/.well-known/oauth-protected-resource", scope="read write"'
    )
  ).toEqual({
    realm: "mcp",
    resource_metadata: "https://a.test/.well-known/oauth-protected-resource",
    scope: "read write",
  })

  const envRef = "$" + "{API_KEY}"
  const missingRef = "$" + "{MISSING_VAR}"
  expect(expandEnvValue(`Bearer ${envRef}`, { API_KEY: "secret-123" })).toBe("Bearer secret-123")
  expect(() => expandEnvValue(`Bearer ${missingRef}`, {})).toThrow(/MISSING_VAR/)

  const sse = [
    "event: message",
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
    "",
    "event: message",
    'data: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}',
    "",
  ].join("\n")
  expect(parseStreamableHttpPayload(sse, "text/event-stream; charset=utf-8", 2)).toEqual({
    id: 2,
    jsonrpc: "2.0",
    result: { ok: true },
  })

  const used = new Set<string>()
  expect(buildMcpToolName("my.server", "list-items", used)).toBe("mcp_my_server__list-items")
  const longName = buildMcpToolName("server", "a".repeat(80), used)
  expect(longName.length).toBeLessThanOrEqual(64)

  const norm = normalizeMcpInputSchema({
    $schema: "http://json-schema.org/draft-07/schema#",
    properties: { q: { type: "string" } },
    required: ["q"],
    type: "object",
  })
  expect(norm.$schema).toBeUndefined()
  expect(norm.type).toBe("object")
})

test("RemoteMcpManager connects over Streamable HTTP (JSON + SSE + pagination + header env) and runs tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaly-rmcp-http-"))
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }))

  let closedSessions = 0
  const srv = createServer((req, res) => {
    void (async () => {
    if (req.headers.authorization !== "Bearer tok-42") {
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "unauthorized" }))
      return
    }
    if (req.method === "DELETE") {
      if (req.headers["mcp-session-id"] === "sid-99") closedSessions++
      res.writeHead(204)
      res.end()
      return
    }
    const raw = await readBody(req)
    const msg = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, unknown> }
    if (msg.id === undefined) {
      res.writeHead(202)
      res.end()
      return
    }
    if (msg.method === "initialize") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Mcp-Session-Id": "sid-99",
      })
      res.end(
        JSON.stringify({
          id: msg.id,
          jsonrpc: "2.0",
          result: {
            capabilities: { tools: {} },
            protocolVersion: "2025-03-26",
            serverInfo: { name: "remote-demo", version: "1.0.0" },
          },
        })
      )
      return
    }
    if (msg.method === "tools/list") {
      const cursor = msg.params?.cursor
      if (!cursor) {
        // Return page 1 as Streamable HTTP SSE!
        const payload = JSON.stringify({
          id: msg.id,
          jsonrpc: "2.0",
          result: {
            nextCursor: "page-2",
            tools: [
              {
                description: "Echo a string",
                inputSchema: {
                  properties: { text: { type: "string" } },
                  required: ["text"],
                  type: "object",
                },
                name: "echo",
              },
            ],
          },
        })
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.end(`event: message\ndata: ${payload}\n\n`)
        return
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          id: msg.id,
          jsonrpc: "2.0",
          result: {
            tools: [
              {
                description: "Always fail",
                inputSchema: { properties: {}, type: "object" },
                name: "boom",
              },
            ],
          },
        })
      )
      return
    }
    if (msg.method === "tools/call") {
      const name = msg.params?.name
      if (name === "echo") {
        const args = (msg.params?.arguments ?? {}) as { text?: string }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id: msg.id,
            jsonrpc: "2.0",
            result: { content: [{ text: `ECHO:${args.text ?? ""}`, type: "text" }] },
          })
        )
        return
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          id: msg.id,
          jsonrpc: "2.0",
          result: {
            content: [{ text: "kaboom from remote", type: "text" }],
            isError: true,
          },
        })
      )
    }
    })()
  })

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()))
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())))
  const addr = srv.address()
  const port = typeof addr === "object" && addr ? addr.port : 0

  const demoTokenRef = "$" + "{DEMO_MCP_TOKEN}"
  const servers: Record<string, McpServerConfig> = {
    demo: {
      headers: { Authorization: `Bearer ${demoTokenRef}` },
      url: `http://127.0.0.1:${port}/mcp`,
    },
    disabled: {
      enabled: false,
      url: `http://127.0.0.1:${port}/mcp`,
    },
  }

  const mgr = new RemoteMcpManager({
    authStore: new McpAuthStore(join(dir, "mcp-auth.json")),
    env: { DEMO_MCP_TOKEN: "tok-42" },
    getServers: () => servers,
  })
  cleanups.push(() => mgr.close())

  const list = await mgr.connectAll()
  expect(list).toMatchObject([
    { acp: false, name: "demo", state: "connected", tools: ["mcp_demo__echo", "mcp_demo__boom"] },
    { acp: false, name: "disabled", state: "disabled", tools: [] },
  ])

  const tools = mgr.tools()
  const echoTool = tools.find((t) => t.name === "mcp_demo__echo")
  const boomTool = tools.find((t) => t.name === "mcp_demo__boom")
  expect(echoTool).toBeDefined()
  expect(boomTool).toBeDefined()

  const okRes = await runTool(echoTool!, { text: "hello" }, {})
  expect(okRes.isError).toBe(false)
  expect(okRes.content).toBe("ECHO:hello")

  const errRes = await runTool(boomTool!, {}, {})
  expect(errRes.isError).toBe(true)
  expect(JSON.stringify(errRes.content)).toContain("kaboom from remote")

  await mgr.close()
  expect(closedSessions).toBe(1)
})

test("RemoteMcpManager completes OAuth 2.1 PKCE + DCR login, stores 0600 tokens, and auto-refreshes on 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaly-rmcp-oauth-"))
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }))

  let activeToken = "access-v1"
  let expectedChallenge = ""
  let issuedCode = ""
  let refreshCount = 0

  const srv = createServer((req, res) => {
    void (async () => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const origin = `http://${req.headers.host}`

    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          authorization_servers: [origin],
          resource: `${origin}/mcp`,
          scopes_supported: ["mcp:read"],
        })
      )
      return
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          authorization_endpoint: `${origin}/oauth/authorize`,
          registration_endpoint: `${origin}/oauth/register`,
          token_endpoint: `${origin}/oauth/token`,
        })
      )
      return
    }
    if (url.pathname === "/oauth/register" && req.method === "POST") {
      res.writeHead(201, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ client_id: "dyn-client-1" }))
      return
    }
    if (url.pathname === "/oauth/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") ?? ""
      const state = url.searchParams.get("state") ?? ""
      expectedChallenge = url.searchParams.get("code_challenge") ?? ""
      issuedCode = "auth-code-77"
      const cb = new URL(redirectUri)
      cb.searchParams.set("code", issuedCode)
      cb.searchParams.set("state", state)
      res.writeHead(302, { Location: cb.toString() })
      res.end()
      return
    }
    if (url.pathname === "/oauth/token" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req))
      const grant = form.get("grant_type")
      if (grant === "authorization_code") {
        const verifier = form.get("code_verifier") ?? ""
        const computed = createHash("sha256")
          .update(verifier)
          .digest("base64")
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replaceAll("=", "")
        if (form.get("code") !== issuedCode || computed !== expectedChallenge) {
          res.writeHead(400)
          res.end(JSON.stringify({ error: "invalid_grant" }))
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            access_token: activeToken,
            expires_in: 3600,
            refresh_token: "refresh-v1",
            token_type: "Bearer",
          })
        )
        return
      }
      if (grant === "refresh_token" && form.get("refresh_token") === "refresh-v1") {
        refreshCount++
        activeToken = "access-v2"
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            access_token: activeToken,
            expires_in: 3600,
            refresh_token: "refresh-v2",
            token_type: "Bearer",
          })
        )
        return
      }
      res.writeHead(400)
      res.end(JSON.stringify({ error: "unsupported_grant_type" }))
      return
    }

    if (url.pathname === "/mcp") {
      if (req.headers.authorization !== `Bearer ${activeToken}`) {
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        })
        res.end()
        return
      }
      const msg = JSON.parse(await readBody(req)) as { id?: number; method: string }
      if (msg.id === undefined) {
        res.writeHead(202)
        res.end()
        return
      }
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ id: msg.id, jsonrpc: "2.0", result: { capabilities: { tools: {} } } }))
        return
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id: msg.id,
            jsonrpc: "2.0",
            result: {
              tools: [{ description: "Ping", inputSchema: { properties: {}, type: "object" }, name: "ping" }],
            },
          })
        )
        return
      }
      if (msg.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id: msg.id,
            jsonrpc: "2.0",
            result: { content: [{ text: `PONG:${activeToken}`, type: "text" }] },
          })
        )
      }
    }
    })()
  })

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()))
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())))
  const addr = srv.address()
  const port = typeof addr === "object" && addr ? addr.port : 0

  const authPath = join(dir, "mcp-auth.json")
  const servers: Record<string, McpServerConfig> = {
    oauthdemo: {
      oauth: true,
      url: `http://127.0.0.1:${port}/mcp`,
    },
  }
  const mgr = new RemoteMcpManager({
    authStore: new McpAuthStore(authPath),
    getServers: () => servers,
  })
  cleanups.push(() => mgr.close())

  // 1. Before login -> auth_required
  const before = await mgr.connectAll()
  expect(before[0]?.state).toBe("auth_required")

  // 2. Run OAuth 2.1 login (simulate browser following authorize redirect -> loopback callback)
  const loggedIn = await mgr.login("oauthdemo", {
    browse: (authUrl) => {
      void fetch(authUrl)
    },
  })
  expect(loggedIn.state).toBe("connected")
  expect(loggedIn.tools).toEqual(["mcp_oauthdemo__ping"])
  // Verify 0600 file permissions
  expect(statSync(authPath).mode & 0o777).toBe(0o600)

  // 3. Server rotates token -> triggers 401 -> silent refresh_token retry succeeds!
  activeToken = "expired-old"
  const pingTool = mgr.tools().find((t) => t.name === "mcp_oauthdemo__ping")
  const callRes = await runTool(pingTool!, {}, {})
  expect(callRes.isError).toBe(false)
  expect(callRes.content).toBe("PONG:access-v2")
  expect(refreshCount).toBe(1)

  // 4. Logout clears token
  expect(await mgr.logout("oauthdemo")).toBe(true)
  expect(mgr.authStore.get("oauthdemo")).toBeUndefined()
})

test("resolveAcpForwardServers does NOT forward Remote MCP servers to ACP by default (opt-in via acp: true)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaly-rmcp-acp-"))
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }))

  const authStore = new McpAuthStore(join(dir, "mcp-auth.json"))
  authStore.set("addness", {
    accessToken: "oauth-tok",
    updatedAt: 1,
    url: "https://mcp.addness.example/mcp",
  })

  const extraKeyRef = "$" + "{EXTRA_KEY}"
  const servers: Record<string, McpServerConfig> = {
    addness: {
      url: "https://mcp.addness.example/mcp",
    },
    extra: {
      acp: true,
      headers: { "X-Api-Key": extraKeyRef },
      url: "https://extra.example/mcp",
    },
    off: {
      acp: true,
      enabled: false,
      url: "https://disabled.example/mcp",
    },
  }

  const mgr = new RemoteMcpManager({
    authStore,
    env: { EXTRA_KEY: "k-999" },
    getServers: () => servers,
  })

  // Default: addness (acp omitted/false) is NOT forwarded; only extra (acp: true) is forwarded.
  const defaultForward = await mgr.resolveAcpForwardServers()
  expect(defaultForward).toEqual([
    {
      headers: [{ name: "X-Api-Key", value: "k-999" }],
      name: "extra",
      type: "http",
      url: "https://extra.example/mcp",
    },
  ])

  // Explicit --forward-mcp forwards enabled servers (attaching stored OAuth Bearer token)
  const allForward = await mgr.resolveAcpForwardServers({ forwardAll: true })
  expect(allForward).toEqual([
    {
      headers: [{ name: "Authorization", value: "Bearer oauth-tok" }],
      name: "addness",
      type: "http",
      url: "https://mcp.addness.example/mcp",
    },
    {
      headers: [{ name: "X-Api-Key", value: "k-999" }],
      name: "extra",
      type: "http",
      url: "https://extra.example/mcp",
    },
  ])
})
