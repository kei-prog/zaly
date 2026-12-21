import type { Logger } from "@zaly/shared/logger"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import type { Server, Socket } from "node:net"
import type {
  AcpCreateElicitationResult,
  AcpInitializeResult,
  AcpRequestPermissionResult,
  JsonRpcError,
  JsonRpcId,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./types.ts"

import { toError } from "@zaly/shared"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { createConnection, createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "pathe"

export const ACP_BROKER_PROTOCOL_VERSION = 1
export const DEFAULT_ACP_BROKER_IDLE_MS = 30 * 60_000
const ATTACH_METHOD = "zaly/broker_attach"
const PING_METHOD = "zaly/broker_ping"
const CONNECT_TIMEOUT_MS = 300
const SPAWN_WAIT_TIMEOUT_MS = 1800
const EARLY_UPDATE_TTL_MS = 3000

const SESSION_SCOPED_METHODS = new Set([
  "_session/steering",
  "session/close",
  "session/prompt",
  "session/set_config_option",
  "session/set_mode",
  "session/set_model",
])

/**
 * Purely pane- or shell-invocation-local UI/prompt variables stripped from the
 * shared broker process (and excluded from the execution environment digest) so
 * sibling terminal tabs share a warm broker while any execution- or credential-
 * bearing env difference isolates onto its own broker/direct subprocess.
 */
const STRIPPED_BROKER_ENV_KEYS = [
  "AGENT",
  "AI_AGENT",
  "KITTY_WINDOW_ID",
  "MISE_SHELL",
  "OLDPWD",
  "OSC7577_TOKEN",
  "PWD",
  "REX_BLOCK",
  "REX_SESSION",
  "REX_WINDOW",
  "SHLVL",
  "STARSHIP_SESSION_KEY",
  "STARSHIP_SHELL",
  "TERM_SESSION_ID",
  "TERN_PANE",
  "TERN_WINDOW_KEY",
  "TMUX",
  "TMUX_PANE",
  "WEZTERM_PANE",
  "WINDOWID",
  "ZALY",
  "ZALY_ACP_AGENT",
  "ZALY_ACP_BROKER",
  "ZALY_ACP_BROKER_IDLE_MS",
  "ZALY_ACP_BROKER_SOCKET",
  "ZALY_CLIENT",
  "_",
  "__MISE_DIFF",
  "__MISE_ORIG_PATH",
  "__MISE_SESSION",
  "__MISE_SHIM",
  "__MISE_SHIM_FALLBACK_CHAIN",
  "__MISE_ZSH_CHPWD_RAN",
  "__MISE_ZSH_PRECMD_RUN",
] as const

/**
 * Environment variable prefixes/names that indicate an isolated or custom
 * execution context where spawning a dedicated ACP subprocess is safer than
 * sharing the broker.
 */
const ISOLATED_ENV_EXACT = new Set([
  "ALL_PROXY",
  "AUTONOMOUS_LOOP_LANE",
  "AUTONOMOUS_LOOP_WORKER",
  "AWS_ACCESS_KEY_ID",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
])

const ISOLATED_ENV_PREFIXES = ["AGY_", "AUTONOMOUS_LOOP_", "GEMINI_"] as const

export type AcpBrokerConnectOptions = {
  agentId: string
  command: string[]
  /** Override broker entry command (`[execPath, ...args]`), mainly for tests. */
  brokerCommand?: string[]
  env?: NodeJS.ProcessEnv
  hasElicitation?: boolean
  /** Override idle timeout passed when auto-spawning the broker. */
  idleTimeoutMs?: number
  logger?: Logger
  /** Override socket path, mainly for isolated tests. */
  socketPath?: string
}

export type AcpBrokerServerOptions = {
  /** Allow non-`agy` test commands over this broker instance (always `false` in CLI daemon mode). */
  allowCustomCommands?: boolean
  env?: NodeJS.ProcessEnv
  idleTimeoutMs?: number
  logger?: Logger
  socketPath: string
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && Boolean(value) && !Array.isArray(value)
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findExecutableOnPath(
  binary: string,
  pathEnv: string | undefined,
  opts?: { skipMiseShim?: boolean }
): string | undefined {
  if (!pathEnv) return undefined
  const ext = process.platform === "win32" && !binary.endsWith(".exe") ? ".exe" : ""
  let miseFallback: string | undefined
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, `${binary}${ext}`)
    if (!isExecutable(candidate)) continue
    if (opts?.skipMiseShim) {
      try {
        if (basename(realpathSync(candidate)) === "mise") {
          miseFallback ??= candidate
          continue
        }
      } catch {}
    }
    return candidate
  }
  return miseFallback
}

/**
 * Resolve the `agy` executable directly when PATH places a `mise` shim ahead
 * of the real binary (e.g. `~/.local/bin/agy`), avoiding extra shim exec cost
 * and ensuring fingerprint checks stat the real binary.
 */
export function resolveAgyExecutable(
  command: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (command.length === 0) return []
  const [cmd, ...rest] = command
  if (!cmd || cmd.includes("/") || cmd.includes("\\")) return [...command]
  if (!/^agy(?:\.exe)?$/i.test(cmd)) return [...command]
  const resolved = findExecutableOnPath(cmd, env.PATH, { skipMiseShim: true })
  if (resolved) return [resolved, ...rest]
  const home = env.HOME ?? homedir()
  const localBin = join(home, ".local/bin", cmd)
  if (isExecutable(localBin)) return [localBin, ...rest]
  return [...command]
}

export function isAcpBrokerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ZALY_ACP_BROKER?.trim().toLowerCase()
  if (raw === "0" || raw === "false" || raw === "off") return false
  if (raw === "1" || raw === "true" || raw === "on") return true
  if (env.VITEST || env.NODE_ENV === "test" || env.BUN_ENV === "test") return false
  return process.platform !== "win32"
}

function isStandardAgyCommand(command: readonly string[]): boolean {
  if (command.length < 2 || command.length > 3) return false
  const cmd0 = command[0]
  if (!cmd0 || !/(?:^|[/\\])agy(?:\.exe)?$/i.test(cmd0)) return false
  if (command[1] !== "acp") return false
  return command.length === 2 || command[2] === "--stdio"
}

function hasIsolatedEnv(env: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue
    if (ISOLATED_ENV_EXACT.has(key)) return true
    if (ISOLATED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) return true
  }
  return false
}

/**
 * Decide whether an ACP launch can safely reuse the shared local broker.
 * Restricted to standard `agy acp --stdio` invocations without custom env
 * overrides so isolated/test/custom environments always spawn a fresh child.
 */
export function canUseAcpBroker(opts: {
  agentEnv?: Record<string, string>
  agentId: string
  command: readonly string[]
  env?: NodeJS.ProcessEnv
}): boolean {
  const env = opts.env ?? process.env
  if (!isAcpBrokerEnabled(env)) return false
  if (opts.agentId !== "agy") return false
  if (!isStandardAgyCommand(opts.command)) return false
  if (opts.agentEnv && Object.keys(opts.agentEnv).length > 0) return false
  if (hasIsolatedEnv(env)) return false
  return true
}

function statToken(filePath: string): string {
  try {
    const real = realpathSync(filePath)
    const st = statSync(real)
    return `${real}:${Math.trunc(st.mtimeMs)}:${st.size}`
  } catch {
    return "missing"
  }
}

/**
 * Compute a fast (<1ms) stat-only fingerprint for an `agy` broker pool.
 * Never reads secret contents — only file paths, mtimes, and sizes — so
 * account switches (`ccswap agy`), `agy` binary updates, and settings changes
 * automatically rotate new sessions onto a fresh upstream process.
 */
export function computeAgyBrokerFingerprint(opts: {
  command: readonly string[]
  env?: NodeJS.ProcessEnv
  hasElicitation?: boolean
}): string {
  const env = opts.env ?? process.env
  const home = env.HOME ?? homedir()
  const resolved = resolveAgyExecutable(opts.command, env)
  const binPath = resolved[0] ?? ""
  const watchedPaths = [
    binPath,
    join(home, ".gemini/antigravity-cli/settings.json"),
    join(home, ".gemini/antigravity-cli/antigravity-oauth-token"),
  ]
  if (process.platform === "darwin") {
    watchedPaths.push(
      join(home, "Library/Keychains/login.keychain-db"),
      join(home, ".claude-swap-backup/agy/accounts.json")
    )
  } else {
    const xdgData = env.XDG_DATA_HOME ?? join(home, ".local/share")
    watchedPaths.push(
      join(xdgData, "keyrings/Default_keyring.keyring"),
      join(xdgData, "claude-swap/agy/accounts.json")
    )
  }
  const payload = {
    command: resolved,
    elicitation: Boolean(opts.hasElicitation),
    home,
    protocol: ACP_BROKER_PROTOCOL_VERSION,
    stats: watchedPaths.map((p) => statToken(p)),
    xdgConfig: env.XDG_CONFIG_HOME ?? "",
    xdgData: env.XDG_DATA_HOME ?? "",
    xdgState: env.XDG_STATE_HOME ?? "",
  }
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16)
}

/**
 * Compute a digest over the entire execution environment after stripping only
 * pane-/shell-UI-local variables. Any difference in credentials, tokens,
 * `SSH_AUTH_SOCK`, `GH_TOKEN`, `KUBECONFIG`, `HOME`, `XDG_*`, `PATH`, etc.
 * produces a different digest and therefore a distinct broker/fallback.
 */
export function computeBrokerEnvDigest(env: NodeJS.ProcessEnv = process.env): string {
  const clean = buildBrokerEnv(env)
  const entries = Object.entries(clean)
    .filter((pair): pair is [string, string] => typeof pair[1] === "string")
    .toSorted(([a], [b]) => a.localeCompare(b))
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 24)
}

function brokerSocketHash(env: NodeJS.ProcessEnv): string {
  const entry = process.argv[1] ?? ""
  const stamp = entry ? statToken(entry) : "unknown"
  const envDigest = computeBrokerEnvDigest(env)
  return createHash("sha256")
    .update(JSON.stringify({ envDigest, protocol: ACP_BROKER_PROTOCOL_VERSION, stamp }))
    .digest("hex")
    .slice(0, 8)
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const st = lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Unsafe ACP broker directory: ${dir}`)
  }
  const uid = process.getuid?.()
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`ACP broker directory is not owned by current user: ${dir}`)
  }
  chmodSync(dir, 0o700)
}

/**
 * Resolve a short, private Unix domain socket path (<100 bytes on both Linux
 * and macOS) versioned by the current Zaly code stamp and full execution
 * environment digest so upgrades and distinct execution environments are
 * automatically isolated onto separate brokers.
 */
export function resolveBrokerSocketPath(
  opts: { env?: NodeJS.ProcessEnv; socketPath?: string } = {}
): string {
  if (opts.socketPath) return opts.socketPath
  const env = opts.env ?? process.env
  const explicit = env.ZALY_ACP_BROKER_SOCKET?.trim()
  if (explicit) return explicit
  const uid = process.getuid?.() ?? 0
  const baseDir =
    process.platform === "linux" && env.XDG_RUNTIME_DIR
      ? join(env.XDG_RUNTIME_DIR, "zaly")
      : join(tmpdir(), `zaly-${uid}`)
  return join(baseDir, `b-${brokerSocketHash(env)}.sock`)
}

function safeBrokerCwd(env: NodeJS.ProcessEnv = process.env): string {
  const candidate = env.HOME ?? homedir()
  if (candidate && existsSync(candidate)) return candidate
  return tmpdir()
}

/**
 * Resolve a path left-to-right following POSIX symlink semantics so any
 * intermediate symlink is expanded before subsequent `..` segments are
 * collapsed, while preserving a trailing non-existent component (e.g. a
 * lazily created Rex session socket). Rejects symlinks owned by other
 * non-root users and aborts on symlink loops or `..` past missing entries.
 */
function resolveSymlinkPathPosix(rawPath: string, uid: number | undefined): string | undefined {
  let resolved = "/"
  if (!rawPath.startsWith("/")) {
    try {
      resolved = realpathSync(process.cwd())
    } catch {
      resolved = process.cwd()
    }
  }
  const queue = rawPath.split("/").filter((s) => s.length > 0)
  let hops = 0
  while (queue.length > 0) {
    const seg = queue.shift()!
    if (seg === ".") continue
    if (seg === "..") {
      resolved = dirname(resolved)
      continue
    }
    const next = join(resolved, seg)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(next)
    } catch (error) {
      // Preserve a non-existent tail only on ENOENT when no `..` follows it.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || queue.includes("..")) {
        return undefined
      }
      resolved = next
      for (const rem of queue) {
        if (rem !== ".") resolved = join(resolved, rem)
      }
      return resolved
    }
    if (st.isSymbolicLink()) {
      if (uid !== undefined && st.uid !== uid && st.uid !== 0) return undefined
      if (++hops > 32) return undefined
      let target: string
      try {
        target = readlinkSync(next)
      } catch {
        return undefined
      }
      if (target.startsWith("/")) resolved = "/"
      const targetParts = target.split("/").filter((s) => s.length > 0)
      queue.unshift(...targetParts)
      continue
    }
    if (queue.length > 0 && !st.isDirectory()) return undefined
    resolved = next
  }
  return resolved
}

/**
 * Canonicalize per-tab `SSH_AUTH_SOCK` symlinks (such as Rex's
 * `.../rex/agent/<client>/t-<tab> -> .../s-<session>`) to their underlying
 * target path while preserving strict isolation between distinct SSH agents.
 * Only rewrites symlinks owned by the current user and handles dangling targets
 * (where the multiplexer creates the session socket lazily) safely.
 */
function canonicalizeSshAuthSock(sockPath: string): string {
  const uid = process.getuid?.()
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(sockPath)
  } catch {
    return sockPath
  }
  if (!st.isSymbolicLink()) return sockPath
  if (uid !== undefined && st.uid !== uid) return sockPath
  return resolveSymlinkPathPosix(sockPath, uid) ?? sockPath
}

function buildBrokerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env }
  for (const key of STRIPPED_BROKER_ENV_KEYS) {
    delete clean[key]
  }
  if (typeof clean.SSH_AUTH_SOCK === "string" && clean.SSH_AUTH_SOCK.length > 0) {
    clean.SSH_AUTH_SOCK = canonicalizeSshAuthSock(clean.SSH_AUTH_SOCK)
  }
  return clean
}

function resolveDefaultBrokerCommand(
  socketPath: string,
  idleTimeoutMs?: number
): string[] | undefined {
  const entry = process.argv[1]
  if (!entry || entry === "[eval]" || entry.startsWith("-")) return undefined
  const args = [process.execPath, entry, "--acp-broker-serve", "--socket", socketPath]
  if (idleTimeoutMs !== undefined) {
    args.push("--idle-ms", String(idleTimeoutMs))
  }
  return args
}

function writeLine(
  stream: { destroyed?: boolean; write: (s: string) => unknown },
  payload: unknown
): void {
  if (stream.destroyed) return
  stream.write(`${JSON.stringify(payload)}\n`)
}

function formatBrokerError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return {
    error: { code, message },
    id,
    jsonrpc: "2.0",
  }
}

type PendingUpstreamReq = {
  alreadyOwned?: boolean
  client: BrokerClientConn
  method: string
  originalId: JsonRpcId
  requestedSessionId?: string
}

type PendingServerReq = {
  client: BrokerClientConn
  method: string
  sessionId?: string
  upstreamId: JsonRpcId
}

type BrokerClientConn = {
  attached: boolean
  buf: string
  closed: boolean
  id: number
  ownedSessions: Set<string>
  pool?: UpstreamPool
  socket: Socket
}

class UpstreamPool {
  readonly agentId: string
  readonly command: string[]
  readonly key: string
  readonly clients = new Set<BrokerClientConn>()
  draining = false

  #proc?: ChildProcessWithoutNullStreams
  #stdoutBuf = ""
  #stderrBuf = ""
  #recentStderr: string[] = []
  #nextUpstreamId = 1
  #nextServerReqId = 1
  #pending = new Map<number, PendingUpstreamReq>()
  #pendingServerReqs = new Map<number, PendingServerReq>()
  #sessionOwners = new Map<string, BrokerClientConn>()
  #earlyUpdates = new Map<string, { at: number; notifications: JsonRpcNotification[] }>()
  #initResult?: AcpInitializeResult
  #initPromise?: Promise<AcpInitializeResult>
  #booted = false
  #bootPromise?: Promise<void>
  #idleTimer?: ReturnType<typeof setTimeout>
  #disposed = false
  readonly #env: NodeJS.ProcessEnv
  readonly #idleTimeoutMs: number
  readonly #logger?: Logger
  readonly #onEmpty: (pool: UpstreamPool) => void

  constructor(opts: {
    agentId: string
    command: string[]
    env: NodeJS.ProcessEnv
    idleTimeoutMs: number
    key: string
    logger?: Logger
    onEmpty: (pool: UpstreamPool) => void
  }) {
    this.agentId = opts.agentId
    this.command = opts.command
    this.key = opts.key
    this.#env = opts.env
    this.#idleTimeoutMs = opts.idleTimeoutMs
    this.#logger = opts.logger
    this.#onEmpty = opts.onEmpty
  }

  get disposed(): boolean {
    return this.#disposed
  }

  addClient(client: BrokerClientConn): void {
    this.#clearIdleTimer()
    this.clients.add(client)
    client.pool = this
  }

  removeClient(client: BrokerClientConn): void {
    if (!this.clients.delete(client)) return
    client.pool = undefined

    for (const [id, req] of this.#pending) {
      if (req.client !== client) continue
      // Keep in-flight session creations tracked so we can auto-close any
      // sessionId that arrives after the client already disconnected.
      if (req.method === "session/new" || req.method === "session/fork") continue
      this.#pending.delete(id)
    }

    for (const [brokerReqId, req] of this.#pendingServerReqs) {
      if (req.client !== client) continue
      this.#pendingServerReqs.delete(brokerReqId)
      this.#replyCancelledServerReq(req)
    }

    const sessionsToClose = [...client.ownedSessions]
    client.ownedSessions.clear()
    for (const sid of sessionsToClose) {
      if (this.#sessionOwners.get(sid) === client) {
        this.#sessionOwners.delete(sid)
        this.#fireCloseSession(sid)
      }
    }

    if (this.clients.size === 0) {
      if (this.draining) {
        void this.dispose()
      } else {
        this.#armIdleTimer()
      }
    }
  }

  markDraining(): void {
    this.draining = true
    if (this.clients.size === 0) {
      void this.dispose()
    }
  }

  handleClientMessage(client: BrokerClientConn, msg: Record<string, unknown>): void {
    if (this.#disposed) {
      if ("id" in msg && !("method" in msg)) return
      if ("id" in msg && typeof msg.method === "string") {
        writeLine(
          client.socket,
          formatBrokerError(msg.id as JsonRpcId, -32_000, "ACP broker pool is shutting down")
        )
      }
      return
    }

    // Response from client to a server->client request (permission / elicitation)
    if ("id" in msg && !("method" in msg)) {
      const brokerReqId = Number(msg.id)
      const pending = this.#pendingServerReqs.get(brokerReqId)
      if (!pending || pending.client !== client) return
      this.#pendingServerReqs.delete(brokerReqId)
      this.#writeUpstream({
        ...msg,
        id: pending.upstreamId,
        jsonrpc: "2.0",
      })
      return
    }

    const method = typeof msg.method === "string" ? msg.method : undefined
    if (!method) return

    // Client notification (e.g. session/cancel)
    if (!("id" in msg)) {
      const sid = this.#extractSessionId(msg.params)
      if (sid && this.#isOwnedByAnotherLiveClient(sid, client)) return
      this.#ensureStarted()
      this.#writeUpstream({ jsonrpc: "2.0", method, params: msg.params })
      return
    }

    const originalId = msg.id as JsonRpcId
    if (method === "initialize") {
      void this.#handleInitialize(client, originalId, msg.params)
      return
    }

    // Allow `session/fork` from sibling clients so a new window can fork a live
    // parent session without stealing ownership of the parent; the newly
    // minted child sessionId is claimed by the caller when the response arrives.
    if (method === "session/new" || method === "session/load" || method === "session/fork") {
      void this.#handleSessionBootRequest(client, originalId, method, msg.params)
      return
    }

    if (SESSION_SCOPED_METHODS.has(method)) {
      const sid = this.#extractSessionId(msg.params)
      if (sid && this.#isOwnedByAnotherLiveClient(sid, client)) {
        writeLine(
          client.socket,
          formatBrokerError(
            originalId,
            -32_002,
            `ACP session \`${sid}\` is owned by another live Zaly client`
          )
        )
        return
      }
      if (method === "session/close" && sid) {
        client.ownedSessions.delete(sid)
        if (this.#sessionOwners.get(sid) === client) {
          this.#sessionOwners.delete(sid)
        }
      }
    }

    this.#forwardRequest({ client, method, originalId, params: msg.params })
  }

  async #handleInitialize(
    client: BrokerClientConn,
    originalId: JsonRpcId,
    params: unknown
  ): Promise<void> {
    if (this.#initResult) {
      writeLine(client.socket, {
        id: originalId,
        jsonrpc: "2.0",
        result: this.#initResult,
      } satisfies JsonRpcResponse)
      return
    }

    if (!this.#initPromise) {
      this.#ensureStarted()
      this.#initPromise = this.#requestInternal<AcpInitializeResult>("initialize", params).then(
        (res) => {
          this.#initResult = res
          return res
        },
        (error) => {
          this.#initPromise = undefined
          throw error
        }
      )
    }

    try {
      const result = await this.#initPromise
      if (!client.closed) {
        writeLine(client.socket, {
          id: originalId,
          jsonrpc: "2.0",
          result,
        } satisfies JsonRpcResponse)
      }
    } catch (error) {
      if (!client.closed) {
        writeLine(client.socket, formatBrokerError(originalId, -32_000, toError(error).message))
      }
    }
  }

  async #handleSessionBootRequest(
    client: BrokerClientConn,
    originalId: JsonRpcId,
    method: "session/fork" | "session/load" | "session/new",
    params: unknown
  ): Promise<void> {
    if (!this.#booted) {
      if (this.#bootPromise) {
        await this.#bootPromise.catch(() => {})
        if (client.closed || this.#disposed) return
      } else {
        const gate = Promise.withResolvers<void>()
        this.#bootPromise = gate.promise
        this.#forwardRequest({
          client,
          method,
          onSettled: () => {
            this.#booted = true
            this.#bootPromise = undefined
            gate.resolve()
          },
          originalId,
          params,
        })
        return
      }
    }
    this.#forwardRequest({ client, method, originalId, params })
  }

  #forwardRequest(req: {
    client: BrokerClientConn
    method: string
    onSettled?: () => void
    originalId: JsonRpcId
    params: unknown
  }): void {
    const { client, method, onSettled, originalId, params } = req
    try {
      this.#ensureStarted()
    } catch (error) {
      onSettled?.()
      if (!client.closed) {
        writeLine(client.socket, formatBrokerError(originalId, -32_000, toError(error).message))
      }
      return
    }

    let requestedSessionId: string | undefined
    let alreadyOwned = false
    if (method === "session/load") {
      requestedSessionId = this.#extractSessionId(params)
      if (requestedSessionId) {
        if (this.#isOwnedByAnotherLiveClient(requestedSessionId, client)) {
          onSettled?.()
          if (!client.closed) {
            writeLine(
              client.socket,
              formatBrokerError(
                originalId,
                -32_002,
                `ACP session \`${requestedSessionId}\` is already active in another Zaly client`
              )
            )
          }
          return
        }
        alreadyOwned = this.#sessionOwners.get(requestedSessionId) === client
        if (!alreadyOwned) {
          this.#claimSession(requestedSessionId, client)
        }
      }
    }

    const upstreamId = this.#nextUpstreamId++
    this.#pending.set(upstreamId, {
      ...(alreadyOwned ? { alreadyOwned: true } : {}),
      client,
      method,
      originalId,
      ...(requestedSessionId ? { requestedSessionId } : {}),
    })
    if (onSettled) {
      this.#settledCallbacks.set(upstreamId, onSettled)
    }

    try {
      this.#writeUpstream({ id: upstreamId, jsonrpc: "2.0", method, params })
    } catch (error) {
      this.#pending.delete(upstreamId)
      const cb = this.#settledCallbacks.get(upstreamId)
      this.#settledCallbacks.delete(upstreamId)
      cb?.()
      if (
        requestedSessionId &&
        !alreadyOwned &&
        this.#sessionOwners.get(requestedSessionId) === client
      ) {
        this.#sessionOwners.delete(requestedSessionId)
        client.ownedSessions.delete(requestedSessionId)
      }
      if (!client.closed) {
        writeLine(client.socket, formatBrokerError(originalId, -32_000, toError(error).message))
      }
    }
  }

  #internalPending = new Map<
    number,
    { reject: (e: Error) => void; resolve: (v: unknown) => void }
  >()
  #settledCallbacks = new Map<number, () => void>()

  #requestInternal<T>(method: string, params: unknown): Promise<T> {
    const upstreamId = this.#nextUpstreamId++
    const { promise, reject, resolve } = Promise.withResolvers<T>()
    this.#internalPending.set(upstreamId, {
      reject,
      resolve: (v) => resolve(v as T),
    })
    try {
      this.#writeUpstream({ id: upstreamId, jsonrpc: "2.0", method, params })
    } catch (error) {
      this.#internalPending.delete(upstreamId)
      reject(toError(error))
    }
    return promise
  }

  #fireCloseSession(sessionId: string): void {
    if (!this.#proc || this.#disposed) return
    const upstreamId = this.#nextUpstreamId++
    try {
      this.#writeUpstream({
        id: upstreamId,
        jsonrpc: "2.0",
        method: "session/close",
        params: { sessionId },
      })
    } catch {}
  }

  #ensureStarted(): void {
    if (this.#proc || this.#disposed) return
    const [cmd, ...args] = this.command
    if (!cmd) throw new Error("ACP broker command cannot be empty")
    const proc = spawn(cmd, args, {
      cwd: safeBrokerCwd(this.#env),
      env: {
        ...this.#env,
        ZALY_ACP_AGENT: this.agentId,
        ZALY_CLIENT: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.#proc = proc

    proc.stdout.setEncoding("utf8")
    proc.stdout.on("data", (chunk: string) => this.#onStdout(chunk))

    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (chunk: string) => this.#onStderr(chunk))

    proc.on("error", (error) => {
      this.#handleUpstreamCrash(
        new Error(`Failed to start ACP agent \`${this.command.join(" ")}\`: ${error.message}`)
      )
    })

    proc.on("close", (code, signal) => {
      this.#proc = undefined
      if (this.#disposed) return
      const detail = this.#recentStderr.slice(-5).join("\n").trim()
      const suffix = detail ? `\n${detail}` : ""
      const desc = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`
      this.#handleUpstreamCrash(new Error(`ACP agent exited (${desc})${suffix}`))
    })
  }

  #handleUpstreamCrash(error: Error): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearIdleTimer()
    for (const [, cb] of this.#settledCallbacks) cb()
    this.#settledCallbacks.clear()
    for (const [, p] of this.#internalPending) p.reject(error)
    this.#internalPending.clear()
    for (const [, p] of this.#pending) {
      if (!p.client.closed) {
        writeLine(p.client.socket, formatBrokerError(p.originalId, -32_000, error.message))
      }
    }
    this.#pending.clear()
    this.#pendingServerReqs.clear()
    this.#sessionOwners.clear()
    this.#earlyUpdates.clear()
    for (const client of this.clients) {
      client.pool = undefined
      client.ownedSessions.clear()
      client.socket.destroy()
    }
    this.clients.clear()
    this.#onEmpty(this)
  }

  #onStdout(chunk: string): void {
    this.#stdoutBuf += chunk
    for (;;) {
      const idx = this.#stdoutBuf.indexOf("\n")
      if (idx === -1) break
      const line = this.#stdoutBuf.slice(0, idx).replace(/\r$/, "")
      this.#stdoutBuf = this.#stdoutBuf.slice(idx + 1)
      if (!line.trim()) continue
      this.#handleUpstreamLine(line)
    }
  }

  #onStderr(chunk: string): void {
    this.#stderrBuf += chunk
    for (;;) {
      const idx = this.#stderrBuf.indexOf("\n")
      if (idx === -1) break
      const line = this.#stderrBuf.slice(0, idx).replace(/\r$/, "")
      this.#stderrBuf = this.#stderrBuf.slice(idx + 1)
      if (!line.trim()) continue
      this.#recentStderr.push(line)
      if (this.#recentStderr.length > 30) this.#recentStderr.shift()
      this.#logger?.debug(`[acp broker stderr] ${line}`)
    }
  }

  #handleUpstreamLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!isObject(parsed)) return

    // Upstream response to a broker-forwarded or internal request
    if ("id" in parsed && !("method" in parsed)) {
      const upstreamId = Number(parsed.id)
      const cb = this.#settledCallbacks.get(upstreamId)
      if (cb) {
        this.#settledCallbacks.delete(upstreamId)
        cb()
      }

      const internal = this.#internalPending.get(upstreamId)
      if (internal) {
        this.#internalPending.delete(upstreamId)
        if (isObject(parsed.error)) {
          const err = parsed.error as unknown as JsonRpcError
          internal.reject(new Error(`ACP error (${err.code}): ${err.message}`))
        } else {
          internal.resolve(parsed.result)
        }
        return
      }

      const pending = this.#pending.get(upstreamId)
      if (!pending) return
      this.#pending.delete(upstreamId)

      if (parsed.error) {
        if (
          pending.method === "session/load" &&
          pending.requestedSessionId &&
          !pending.alreadyOwned &&
          this.#sessionOwners.get(pending.requestedSessionId) === pending.client
        ) {
          this.#sessionOwners.delete(pending.requestedSessionId)
          pending.client.ownedSessions.delete(pending.requestedSessionId)
        }
      } else if (
        (pending.method === "session/new" || pending.method === "session/fork") &&
        isObject(parsed.result) &&
        typeof parsed.result.sessionId === "string"
      ) {
        const sid = parsed.result.sessionId
        if (pending.client.closed) {
          this.#fireCloseSession(sid)
          return
        }
        this.#claimSession(sid, pending.client)
        writeLine(pending.client.socket, {
          ...parsed,
          id: pending.originalId,
          jsonrpc: "2.0",
        })
        this.#flushEarlyUpdates(sid, pending.client)
        return
      }

      if (!pending.client.closed) {
        writeLine(pending.client.socket, {
          ...parsed,
          id: pending.originalId,
          jsonrpc: "2.0",
        })
      }
      return
    }

    // Server -> Client request (session/request_permission, elicitation/create)
    if ("method" in parsed && "id" in parsed && typeof parsed.method === "string") {
      const req = parsed as unknown as JsonRpcRequest
      const sid = this.#extractSessionId(req.params)
      const owner = sid ? this.#sessionOwners.get(sid) : undefined
      if (!owner || owner.closed) {
        this.#replyCancelledServerReq({
          client: owner ?? ({} as BrokerClientConn),
          method: req.method,
          sessionId: sid,
          upstreamId: req.id,
        })
        return
      }
      const brokerReqId = this.#nextServerReqId++
      this.#pendingServerReqs.set(brokerReqId, {
        client: owner,
        method: req.method,
        sessionId: sid,
        upstreamId: req.id,
      })
      writeLine(owner.socket, {
        id: brokerReqId,
        jsonrpc: "2.0",
        method: req.method,
        params: req.params,
      } satisfies JsonRpcRequest)
      return
    }

    // Server -> Client notification (session/update)
    if ("method" in parsed && typeof parsed.method === "string") {
      const notif = parsed as unknown as JsonRpcNotification
      const sid = this.#extractSessionId(notif.params)
      if (!sid) return
      const owner = this.#sessionOwners.get(sid)
      if (owner && !owner.closed) {
        writeLine(owner.socket, notif)
        return
      }
      this.#bufferEarlyUpdate(sid, notif)
    }
  }

  #isOwnedByAnotherLiveClient(sessionId: string, client: BrokerClientConn): boolean {
    const owner = this.#sessionOwners.get(sessionId)
    return owner !== undefined && owner !== client && !owner.closed
  }

  #claimSession(sessionId: string, client: BrokerClientConn): void {
    const prev = this.#sessionOwners.get(sessionId)
    if (prev && prev !== client) {
      prev.ownedSessions.delete(sessionId)
    }
    this.#sessionOwners.set(sessionId, client)
    client.ownedSessions.add(sessionId)
  }

  #bufferEarlyUpdate(sessionId: string, notif: JsonRpcNotification): void {
    const now = Date.now()
    for (const [k, entry] of this.#earlyUpdates) {
      if (now - entry.at > EARLY_UPDATE_TTL_MS) this.#earlyUpdates.delete(k)
    }
    let entry = this.#earlyUpdates.get(sessionId)
    if (!entry) {
      entry = { at: now, notifications: [] }
      this.#earlyUpdates.set(sessionId, entry)
    }
    if (entry.notifications.length < 128) {
      entry.notifications.push(notif)
    }
  }

  #flushEarlyUpdates(sessionId: string, client: BrokerClientConn): void {
    const entry = this.#earlyUpdates.get(sessionId)
    if (!entry) return
    this.#earlyUpdates.delete(sessionId)
    if (client.closed) return
    for (const notif of entry.notifications) {
      writeLine(client.socket, notif)
    }
  }

  #extractSessionId(params: unknown): string | undefined {
    if (!isObject(params)) return undefined
    return typeof params.sessionId === "string" && params.sessionId.length > 0
      ? params.sessionId
      : undefined
  }

  #replyCancelledServerReq(req: PendingServerReq): void {
    if (!this.#proc || this.#disposed) return
    try {
      if (req.method === "session/request_permission") {
        const result: AcpRequestPermissionResult = { outcome: { outcome: "cancelled" } }
        this.#writeUpstream({ id: req.upstreamId, jsonrpc: "2.0", result })
        return
      }
      if (req.method === "elicitation/create") {
        const result: AcpCreateElicitationResult = { action: "cancel" }
        this.#writeUpstream({ id: req.upstreamId, jsonrpc: "2.0", result })
        return
      }
      this.#writeUpstream({
        error: { code: -32_601, message: `Client disconnected before answering ${req.method}` },
        id: req.upstreamId,
        jsonrpc: "2.0",
      })
    } catch {}
  }

  #writeUpstream(payload: unknown): void {
    const proc = this.#proc
    if (!proc || this.#disposed || proc.stdin.destroyed) {
      throw new Error("ACP upstream process is not running")
    }
    proc.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  #armIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#idleTimeoutMs <= 0) return
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.clients.size === 0) void this.dispose()
    }, this.#idleTimeoutMs)
    this.#idleTimer.unref()
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer === undefined) return
    clearTimeout(this.#idleTimer)
    this.#idleTimer = undefined
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearIdleTimer()
    for (const [, cb] of this.#settledCallbacks) cb()
    this.#settledCallbacks.clear()
    const err = new Error("ACP broker pool disposed")
    for (const [, p] of this.#internalPending) p.reject(err)
    this.#internalPending.clear()
    this.#pending.clear()
    this.#pendingServerReqs.clear()
    this.#sessionOwners.clear()
    this.#earlyUpdates.clear()
    for (const client of this.clients) {
      client.pool = undefined
      client.ownedSessions.clear()
      client.socket.destroy()
    }
    this.clients.clear()

    const proc = this.#proc
    this.#proc = undefined
    if (proc) {
      try {
        proc.stdin.end()
      } catch {}
      if (typeof proc.exitCode !== "number") {
        proc.kill("SIGTERM")
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              proc.kill("SIGKILL")
            } catch {}
            resolve()
          }, 1500)
          timer.unref()
          proc.once("close", () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
    }
    this.#onEmpty(this)
  }
}

/**
 * Local Unix-socket multiplexer that keeps warm ACP agent subprocesses alive
 * across Zaly invocations while isolating per-client sessions and rotating
 * pools automatically whenever auth/config/binary fingerprints change.
 */
export class AcpBrokerServer {
  readonly socketPath: string
  readonly #allowCustomCommands: boolean
  readonly #env: NodeJS.ProcessEnv
  readonly #envDigest: string
  readonly #idleTimeoutMs: number
  readonly #logger?: Logger
  #server?: Server
  #pools = new Map<string, UpstreamPool>()
  #clients = new Set<BrokerClientConn>()
  #nextClientId = 1
  #idleTimer?: ReturnType<typeof setTimeout>
  #closed = false
  #onShutdown?: () => void

  constructor(opts: AcpBrokerServerOptions) {
    this.socketPath = opts.socketPath
    this.#allowCustomCommands = opts.allowCustomCommands === true
    this.#env = buildBrokerEnv(opts.env)
    this.#envDigest = computeBrokerEnvDigest(this.#env)
    this.#idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_ACP_BROKER_IDLE_MS
    this.#logger = opts.logger
  }

  get poolCount(): number {
    return this.#pools.size
  }

  get clientCount(): number {
    return this.#clients.size
  }

  async start(opts?: { onShutdown?: () => void }): Promise<void> {
    this.#onShutdown = opts?.onShutdown
    ensurePrivateDir(dirname(this.socketPath))

    const server = createServer((socket) => this.#onConnection(socket))
    this.#server = server

    const listenOnce = () =>
      new Promise<void>((resolve, reject) => {
        const onErr = (error: NodeJS.ErrnoException) => {
          server.off("listening", onListen)
          reject(error)
        }
        const onListen = () => {
          server.off("error", onErr)
          resolve()
        }
        server.once("error", onErr)
        server.once("listening", onListen)
        server.listen(this.socketPath)
      })

    try {
      await listenOnce()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error
      const alive = await probeBrokerSocket(this.socketPath)
      if (alive) {
        server.close()
        this.#server = undefined
        throw Object.assign(new Error("ACP broker already running"), { code: "EADDRINUSE" })
      }
      rmSync(this.socketPath, { force: true })
      await listenOnce()
    }

    try {
      chmodSync(this.socketPath, 0o600)
    } catch {}
    this.#armServerIdleTimer()
  }

  #onConnection(socket: Socket): void {
    this.#clearServerIdleTimer()
    const client: BrokerClientConn = {
      attached: false,
      buf: "",
      closed: false,
      id: this.#nextClientId++,
      ownedSessions: new Set(),
      socket,
    }
    this.#clients.add(client)

    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      client.buf += chunk
      for (;;) {
        const idx = client.buf.indexOf("\n")
        if (idx === -1) break
        const line = client.buf.slice(0, idx).replace(/\r$/, "")
        client.buf = client.buf.slice(idx + 1)
        if (!line.trim()) continue
        this.#handleClientLine(client, line)
      }
    })

    const cleanup = () => {
      if (client.closed) return
      client.closed = true
      this.#clients.delete(client)
      client.pool?.removeClient(client)
      if (this.#clients.size === 0 && this.#pools.size === 0) {
        this.#armServerIdleTimer()
      }
    }

    socket.on("close", cleanup)
    socket.on("error", cleanup)
  }

  #handleClientLine(client: BrokerClientConn, line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!isObject(parsed)) return

    if (!client.attached) {
      const method = typeof parsed.method === "string" ? parsed.method : undefined
      const id = parsed.id as JsonRpcId | undefined
      if (method === PING_METHOD && id !== undefined) {
        writeLine(client.socket, {
          id,
          jsonrpc: "2.0",
          result: { ok: true, protocolVersion: ACP_BROKER_PROTOCOL_VERSION },
        })
        return
      }
      if (method !== ATTACH_METHOD || id === undefined) {
        if (id !== undefined) {
          writeLine(
            client.socket,
            formatBrokerError(id, -32_600, "Expected broker_attach handshake")
          )
        }
        client.socket.end()
        return
      }
      this.#handleAttach(client, id, parsed.params)
      return
    }

    client.pool?.handleClientMessage(client, parsed)
  }

  #handleAttach(client: BrokerClientConn, id: JsonRpcId, rawParams: unknown): void {
    const params = isObject(rawParams) ? rawParams : {}
    const protocolVersion = params.protocolVersion
    if (protocolVersion !== ACP_BROKER_PROTOCOL_VERSION) {
      writeLine(
        client.socket,
        formatBrokerError(
          id,
          -32_602,
          `Protocol version mismatch (expected ${ACP_BROKER_PROTOCOL_VERSION})`
        )
      )
      client.socket.end()
      return
    }
    const agentId = typeof params.agentId === "string" ? params.agentId : ""
    const fingerprint = typeof params.fingerprint === "string" ? params.fingerprint : ""
    const envDigest = typeof params.envDigest === "string" ? params.envDigest : ""
    const rawCommand = Array.isArray(params.command) ? params.command : []
    const command = rawCommand.filter((v): v is string => typeof v === "string" && v.length > 0)
    if (!agentId || !fingerprint || !envDigest || command.length === 0) {
      writeLine(client.socket, formatBrokerError(id, -32_602, "Invalid broker_attach parameters"))
      client.socket.end()
      return
    }
    if (envDigest !== this.#envDigest) {
      writeLine(
        client.socket,
        formatBrokerError(id, -32_003, "Execution environment mismatch with shared ACP broker")
      )
      client.socket.end()
      return
    }
    if (!this.#allowCustomCommands && (agentId !== "agy" || !isStandardAgyCommand(command))) {
      writeLine(
        client.socket,
        formatBrokerError(id, -32_602, "Unsupported command for shared ACP broker")
      )
      client.socket.end()
      return
    }

    const poolKey = createHash("sha256")
      .update(JSON.stringify({ agentId, command, envDigest, fingerprint }))
      .digest("hex")
      .slice(0, 24)

    let pool = this.#pools.get(poolKey)
    if (!pool || pool.disposed) {
      // Rotate out older pools for the same agent once their live clients disconnect.
      for (const existing of this.#pools.values()) {
        if (existing.agentId === agentId && existing.key !== poolKey) {
          existing.markDraining()
        }
      }
      pool = new UpstreamPool({
        agentId,
        command,
        env: this.#env,
        idleTimeoutMs: this.#idleTimeoutMs,
        key: poolKey,
        logger: this.#logger,
        onEmpty: (emptyPool) => {
          if (this.#pools.get(emptyPool.key) === emptyPool) {
            this.#pools.delete(emptyPool.key)
          }
          if (this.#pools.size === 0 && this.#clients.size === 0) {
            void this.close()
          }
        },
      })
      this.#pools.set(poolKey, pool)
    }

    client.attached = true
    pool.addClient(client)
    writeLine(client.socket, {
      id,
      jsonrpc: "2.0",
      result: { ok: true, poolKey, protocolVersion: ACP_BROKER_PROTOCOL_VERSION },
    } satisfies JsonRpcResponse)
  }

  #armServerIdleTimer(): void {
    this.#clearServerIdleTimer()
    if (this.#idleTimeoutMs <= 0) return
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#clients.size === 0 && this.#pools.size === 0) {
        void this.close()
      }
    }, this.#idleTimeoutMs)
    this.#idleTimer.unref()
  }

  #clearServerIdleTimer(): void {
    if (this.#idleTimer === undefined) return
    clearTimeout(this.#idleTimer)
    this.#idleTimer = undefined
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#clearServerIdleTimer()
    const pools = [...this.#pools.values()]
    this.#pools.clear()
    await Promise.all(pools.map((pool) => pool.dispose()))
    for (const client of this.#clients) {
      client.closed = true
      client.socket.destroy()
    }
    this.#clients.clear()
    const server = this.#server
    this.#server = undefined
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
    try {
      rmSync(this.socketPath, { force: true })
    } catch {}
    this.#onShutdown?.()
  }
}

async function openSocket(socketPath: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("ACP broker connect timed out"))
    }, timeoutMs)
    timer.unref()

    const onError = (error: Error) => {
      clearTimeout(timer)
      socket.off("connect", onConnect)
      socket.destroy()
      reject(error)
    }
    const onConnect = () => {
      clearTimeout(timer)
      socket.off("error", onError)
      resolve(socket)
    }
    socket.once("error", onError)
    socket.once("connect", onConnect)
  })
}

async function sendHandshake(
  socket: Socket,
  method: string,
  params: unknown,
  timeoutMs = 1000
): Promise<{ buffered: string; ok: boolean; rejected: boolean }> {
  return await new Promise((resolve) => {
    let buf = ""
    const timer = setTimeout(() => {
      cleanup()
      resolve({ buffered: "", ok: false, rejected: false })
    }, timeoutMs)
    timer.unref()

    const onData = (chunk: string | Buffer) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8")
      const idx = buf.indexOf("\n")
      if (idx === -1) return
      const line = buf.slice(0, idx).replace(/\r$/, "")
      const rest = buf.slice(idx + 1)
      cleanup()
      try {
        const parsed = JSON.parse(line) as JsonRpcResponse
        resolve({
          buffered: rest,
          ok: !parsed.error && Boolean(parsed.result),
          rejected: Boolean(parsed.error),
        })
      } catch {
        resolve({ buffered: "", ok: false, rejected: false })
      }
    }
    const onClose = () => {
      cleanup()
      resolve({ buffered: "", ok: false, rejected: false })
    }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off("data", onData)
      socket.off("close", onClose)
      socket.off("error", onClose)
    }

    socket.on("data", onData)
    socket.once("close", onClose)
    socket.once("error", onClose)
    writeLine(socket, { id: 0, jsonrpc: "2.0", method, params } satisfies JsonRpcRequest)
  })
}

async function probeBrokerSocket(socketPath: string): Promise<boolean> {
  try {
    const socket = await openSocket(socketPath, 150)
    const res = await sendHandshake(socket, PING_METHOD, {}, 250)
    socket.destroy()
    return res.ok
  } catch {
    return false
  }
}

function spawnDetachedBroker(opts: {
  brokerCommand?: string[]
  env?: NodeJS.ProcessEnv
  idleTimeoutMs?: number
  socketPath: string
}): boolean {
  const argv =
    opts.brokerCommand ?? resolveDefaultBrokerCommand(opts.socketPath, opts.idleTimeoutMs)
  if (!argv || argv.length === 0) return false
  const [cmd, ...args] = argv
  if (!cmd) return false
  try {
    ensurePrivateDir(dirname(opts.socketPath))
    const child = spawn(cmd, args, {
      cwd: safeBrokerCwd(opts.env),
      detached: true,
      env: buildBrokerEnv(opts.env),
      stdio: "ignore",
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * Connect to (or auto-start) the local shared ACP broker and attach this
 * client to the matching upstream pool. Returns `undefined` on any failure so
 * callers cleanly fall back to spawning a dedicated ACP subprocess.
 */
export async function connectAcpBroker(
  opts: AcpBrokerConnectOptions
): Promise<{ buffered: string; socket: Socket } | undefined> {
  const env = opts.env ?? process.env
  const socketPath = resolveBrokerSocketPath({ env, socketPath: opts.socketPath })
  const resolvedCommand = resolveAgyExecutable(opts.command, env)
  const fingerprint = computeAgyBrokerFingerprint({
    command: resolvedCommand,
    env,
    hasElicitation: opts.hasElicitation,
  })

  const envDigest = computeBrokerEnvDigest(env)

  const tryAttach = async (): Promise<
    | { buffered: string; kind: "attached"; socket: Socket }
    | { kind: "rejected" }
    | { kind: "unavailable" }
  > => {
    let socket: Socket
    try {
      socket = await openSocket(socketPath)
    } catch {
      return { kind: "unavailable" }
    }
    const res = await sendHandshake(socket, ATTACH_METHOD, {
      agentId: opts.agentId,
      command: resolvedCommand,
      envDigest,
      fingerprint,
      protocolVersion: ACP_BROKER_PROTOCOL_VERSION,
    })
    if (!res.ok) {
      socket.destroy()
      return { kind: res.rejected ? "rejected" : "unavailable" }
    }
    return { buffered: res.buffered, kind: "attached", socket }
  }

  const existing = await tryAttach()
  if (existing.kind === "attached") {
    opts.logger?.debug(`[acp] attached to shared broker (${socketPath})`)
    return { buffered: existing.buffered, socket: existing.socket }
  }
  if (existing.kind === "rejected") {
    opts.logger?.debug("[acp] broker rejected attach; falling back to direct subprocess")
    return undefined
  }

  const idleEnv = env.ZALY_ACP_BROKER_IDLE_MS ? Number(env.ZALY_ACP_BROKER_IDLE_MS) : undefined
  const idleTimeoutMs =
    opts.idleTimeoutMs ??
    (idleEnv !== undefined && Number.isFinite(idleEnv) && idleEnv > 0 ? idleEnv : undefined)

  if (
    !spawnDetachedBroker({
      brokerCommand: opts.brokerCommand,
      env,
      idleTimeoutMs,
      socketPath,
    })
  ) {
    return undefined
  }

  const deadline = Date.now() + SPAWN_WAIT_TIMEOUT_MS
  let delayMs = 20
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
    delayMs = Math.min(60, delayMs + 10)
    // oxlint-disable-next-line no-await-in-loop
    const attached = await tryAttach()
    if (attached.kind === "attached") {
      opts.logger?.debug(`[acp] started and attached to shared broker (${socketPath})`)
      return { buffered: attached.buffered, socket: attached.socket }
    }
    if (attached.kind === "rejected") {
      opts.logger?.debug("[acp] broker rejected attach; falling back to direct subprocess")
      return undefined
    }
  }

  opts.logger?.debug("[acp] shared broker unavailable; falling back to direct subprocess")
  return undefined
}

/**
 * Entry point for `zaly --acp-broker-serve [--socket <path>] [--idle-ms <ms>]`.
 */
export async function runAcpBrokerCli(argv: readonly string[]): Promise<void> {
  process.title = "zaly-acp-broker"
  let socketPath: string | undefined
  let idleTimeoutMs: number | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg) continue
    if (arg === "--socket" && argv[i + 1]) {
      socketPath = argv[++i]
    } else if (arg.startsWith("--socket=")) {
      socketPath = arg.slice("--socket=".length)
    } else if (arg === "--idle-ms" && argv[i + 1]) {
      const parsed = Number(argv[++i])
      if (Number.isFinite(parsed) && parsed > 0) idleTimeoutMs = parsed
    } else if (arg.startsWith("--idle-ms=")) {
      const parsed = Number(arg.slice("--idle-ms=".length))
      if (Number.isFinite(parsed) && parsed > 0) idleTimeoutMs = parsed
    }
  }

  const resolvedSocket = resolveBrokerSocketPath({ socketPath })
  const server = new AcpBrokerServer({
    idleTimeoutMs,
    socketPath: resolvedSocket,
  })

  const done = Promise.withResolvers<void>()
  const shutdown = () => {
    void server.close().finally(() => done.resolve())
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
  process.on("SIGHUP", shutdown)

  try {
    await server.start({ onShutdown: () => done.resolve() })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      return
    }
    throw error
  }

  try {
    await done.promise
  } finally {
    process.off("SIGINT", shutdown)
    process.off("SIGTERM", shutdown)
    process.off("SIGHUP", shutdown)
  }
}
