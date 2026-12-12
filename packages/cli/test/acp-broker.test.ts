import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { dirname, join } from "pathe"
import { afterEach, expect, test } from "vitest"
import { AcpBackend } from "../src/acp/backend.ts"
import {
  AcpBrokerServer,
  canUseAcpBroker,
  computeAgyBrokerFingerprint,
  computeBrokerEnvDigest,
  resolveAgyExecutable,
  resolveBrokerSocketPath,
} from "../src/acp/broker.ts"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn()
})

async function waitUntil(check: () => boolean, timeoutMs = 4000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function makeTempDir(prefix = "zaly-broker-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

function writeFakeAcpAgent(dir: string): {
  counterPath: string
  logPath: string
  scriptPath: string
} {
  const scriptPath = join(dir, "fake-acp.mjs")
  const counterPath = join(dir, "spawn-count.txt")
  const logPath = join(dir, "events.jsonl")
  const script = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const counterPath = ${JSON.stringify(counterPath)};
const logPath = ${JSON.stringify(logPath)};
const prev = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8").trim() || "0") : 0;
const spawnId = prev + 1;
writeFileSync(counterPath, String(spawnId), "utf8");

function record(event) {
  appendFileSync(
    logPath,
    JSON.stringify({
      ghToken: process.env.GH_TOKEN ?? null,
      home: process.env.HOME ?? null,
      spawnId,
      xdgDataHome: process.env.XDG_DATA_HOME ?? null,
      ...event,
    }) + "\\n",
    "utf8"
  );
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let seq = 1;
let serverReqId = 1000;
const pendingServer = new Map();
const sessions = new Map();

function buildState(model = "gemini-4-neon", thought = "high") {
  return {
    configOptions: [
      {
        category: "model",
        currentValue: model,
        id: "model",
        name: "Model",
        options: [
          { name: "Gemini 4 Neon", value: "gemini-4-neon" },
          { name: "Gemini 4 Flash", value: "gemini-4-flash" },
        ],
      },
      {
        category: "thought_level",
        currentValue: thought,
        id: "thought_level",
        name: "Thought",
        options: [
          { name: "High", value: "high" },
          { name: "XHigh", value: "xhigh" },
        ],
      },
    ],
  };
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ("id" in msg && !("method" in msg)) {
    const cb = pendingServer.get(msg.id);
    if (cb) {
      pendingServer.delete(msg.id);
      cb(msg);
    }
    return;
  }
  const { id, method, params } = msg;
  record({ method, params });

  if (method === "initialize") {
    send({
      id,
      jsonrpc: "2.0",
      result: {
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {}, fork: {}, list: {}, load: {} },
        },
        agentInfo: { name: "fake-agy", version: "1.0.0" },
        protocolVersion: 1,
      },
    });
    return;
  }

  if (method === "session/new") {
    const sid = "sess-" + spawnId + "-" + (seq++);
    sessions.set(sid, { cwd: params?.cwd ?? "", model: "gemini-4-neon", thought: "high" });
    // Send an early notification before the response to verify early-update buffering.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          availableCommands: [{ description: "Ping command", name: "ping" }],
          sessionUpdate: "available_commands_update",
        },
      },
    });
    send({
      id,
      jsonrpc: "2.0",
      result: { ...buildState(), sessionId: sid },
    });
    return;
  }

  if (method === "session/fork") {
    const sid = "fork-" + spawnId + "-" + (seq++);
    sessions.set(sid, { cwd: params?.cwd ?? "", model: "gemini-4-neon", thought: "high" });
    send({
      id,
      jsonrpc: "2.0",
      result: { ...buildState(), sessionId: sid },
    });
    return;
  }

  if (method === "session/load") {
    const sid = params.sessionId;
    sessions.set(sid, { cwd: params?.cwd ?? "", model: "gemini-4-neon", thought: "high" });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          content: { text: "replayed-for-" + sid, type: "text" },
          sessionUpdate: "agent_message_chunk",
        },
      },
    });
    send({ id, jsonrpc: "2.0", result: buildState() });
    return;
  }

  if (method === "session/set_config_option") {
    const s = sessions.get(params.sessionId) ?? { model: "gemini-4-neon", thought: "high" };
    if (params.configId === "model") s.model = params.value;
    if (params.configId === "thought_level") s.thought = params.value;
    sessions.set(params.sessionId, s);
    send({ id, jsonrpc: "2.0", result: buildState(s.model, s.thought) });
    return;
  }

  if (method === "session/close") {
    sessions.delete(params?.sessionId);
    if (id !== undefined) send({ id, jsonrpc: "2.0", result: {} });
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId;
    const text = params.prompt?.[0]?.text ?? "";
    if (text === "ask-permission") {
      const reqId = serverReqId++;
      pendingServer.set(reqId, (reply) => {
        const outcome = reply.result?.outcome?.outcome ?? "cancelled";
        record({ method: "permission_reply", outcome, sessionId: sid });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              content: { text: "perm:" + outcome, type: "text" },
              sessionUpdate: "agent_message_chunk",
            },
          },
        });
        send({ id, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
      });
      send({
        id: reqId,
        jsonrpc: "2.0",
        method: "session/request_permission",
        params: {
          options: [
            { kind: "allow_once", name: "Allow", optionId: "allow" },
            { kind: "reject_once", name: "Reject", optionId: "reject" },
          ],
          sessionId: sid,
          toolCall: { kind: "execute", title: "run test" },
        },
      });
      return;
    }

    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            content: { text: "echo:" + sid + ":" + text, type: "text" },
            sessionUpdate: "agent_message_chunk",
          },
        },
      });
      send({ id, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
    }, 20);
    return;
  }

  if (id !== undefined) {
    send({ error: { code: -32601, message: "Unknown method " + method }, id, jsonrpc: "2.0" });
  }
});
`
  writeFileSync(scriptPath, script, "utf8")
  return { counterPath, logPath, scriptPath }
}

function readEvents(logPath: string): {
  ghToken?: string | null
  home?: string | null
  method?: string
  outcome?: string
  params?: any
  spawnId: number
  xdgDataHome?: string | null
}[] {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

test("canUseAcpBroker restricts sharing to standard agy without isolated env overrides", () => {
  const cleanEnv: NodeJS.ProcessEnv = {
    HOME: "/home/test",
    PATH: "/usr/bin:/bin",
    REX_BLOCK: "block:1234",
    REX_SESSION: "sess:1",
  }
  expect(
    canUseAcpBroker({ agentId: "agy", command: ["agy", "acp", "--stdio"], env: cleanEnv })
  ).toBe(true)
  expect(
    canUseAcpBroker({
      agentId: "agy",
      command: ["agy", "acp", "--stdio"],
      env: { ...cleanEnv, ZALY_ACP_BROKER: "0" },
    })
  ).toBe(false)
  expect(canUseAcpBroker({ agentId: "claude", command: ["claude-acp"], env: cleanEnv })).toBe(false)
  expect(
    canUseAcpBroker({
      agentId: "agy",
      command: ["agy", "acp", "--stdio", "--sandbox"],
      env: cleanEnv,
    })
  ).toBe(false)
  expect(
    canUseAcpBroker({
      agentEnv: { CUSTOM: "1" },
      agentId: "agy",
      command: ["agy", "acp", "--stdio"],
      env: cleanEnv,
    })
  ).toBe(false)
  expect(
    canUseAcpBroker({
      agentId: "agy",
      command: ["agy", "acp", "--stdio"],
      env: { ...cleanEnv, AWS_PROFILE: "prod" },
    })
  ).toBe(false)
  expect(
    canUseAcpBroker({
      agentId: "agy",
      command: ["agy", "acp", "--stdio"],
      env: { ...cleanEnv, AUTONOMOUS_LOOP_WORKER: "1" },
    })
  ).toBe(false)
})

test("resolveAgyExecutable prefers real binary over a mise shim on PATH", () => {
  const dir = makeTempDir()
  const shimDir = join(dir, "shims")
  const realDir = join(dir, "bin")
  const miseBin = join(dir, "mise")
  const realAgy = join(realDir, "agy")
  const shimAgy = join(shimDir, "agy")
  writeFileSync(miseBin, "#!/bin/sh\nexit 0\n", "utf8")
  chmodSync(miseBin, 0o755)
  rmSync(shimDir, { force: true, recursive: true })
  rmSync(realDir, { force: true, recursive: true })
  mkdirSync(shimDir, { recursive: true })
  mkdirSync(realDir, { recursive: true })
  symlinkSync(miseBin, shimAgy)
  writeFileSync(realAgy, "#!/bin/sh\nexit 0\n", "utf8")
  chmodSync(realAgy, 0o755)

  const resolved = resolveAgyExecutable(["agy", "acp", "--stdio"], {
    PATH: `${shimDir}:${realDir}`,
  })
  expect(resolved).toEqual([realAgy, "acp", "--stdio"])
})

test("computeAgyBrokerFingerprint detects auth and settings changes via stat metadata", () => {
  const home = makeTempDir()
  const xdgData = join(home, "xdg-data")
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_DATA_HOME: xdgData }
  const settingsPath = join(home, ".gemini/antigravity-cli/settings.json")
  const keyringPath =
    process.platform === "darwin"
      ? join(home, "Library/Keychains/login.keychain-db")
      : join(xdgData, "keyrings/Default_keyring.keyring")
  mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true })
  mkdirSync(
    process.platform === "darwin" ? join(home, "Library/Keychains") : join(xdgData, "keyrings"),
    { recursive: true }
  )
  writeFileSync(settingsPath, '{"model":"a"}', "utf8")
  writeFileSync(keyringPath, "acct-1", "utf8")

  const fp1 = computeAgyBrokerFingerprint({ command: ["agy", "acp", "--stdio"], env })
  const fp2 = computeAgyBrokerFingerprint({ command: ["agy", "acp", "--stdio"], env })
  expect(fp1).toBe(fp2)

  // Simulate ccswap switching active credentials
  writeFileSync(keyringPath, "acct-2-longer", "utf8")
  const future = new Date(Date.now() + 5000)
  utimesSync(keyringPath, future, future)
  const fp3 = computeAgyBrokerFingerprint({ command: ["agy", "acp", "--stdio"], env })
  expect(fp3).not.toBe(fp1)

  const socketPath = resolveBrokerSocketPath({ env })
  expect(socketPath.length).toBeLessThan(100)
  // Pane-local UI/shell variables keep the same broker identity.
  const samePaneSocket = resolveBrokerSocketPath({
    env: {
      ...env,
      OSC7577_TOKEN: "pane-2-token",
      PWD: "/tmp/other-dir",
      REX_BLOCK: "block:other",
      SHLVL: "4",
      STARSHIP_SESSION_KEY: "starship-2",
      __MISE_SESSION: "mise-2",
    },
  })
  expect(samePaneSocket).toBe(socketPath)
  expect(computeBrokerEnvDigest({ ...env, REX_BLOCK: "block:a", STARSHIP_SESSION_KEY: "k1" })).toBe(
    computeBrokerEnvDigest({ ...env, REX_BLOCK: "block:b", STARSHIP_SESSION_KEY: "k2" })
  )

  // Any execution- or credential-bearing env difference isolates to a separate socket & digest.
  expect(resolveBrokerSocketPath({ env: { ...env, HOME: join(home, "other-profile") } })).not.toBe(
    socketPath
  )
  expect(resolveBrokerSocketPath({ env: { ...env, GH_TOKEN: "ghp_other" } })).not.toBe(socketPath)
  expect(computeBrokerEnvDigest({ ...env, KUBECONFIG: "/tmp/kube-a" })).not.toBe(
    computeBrokerEnvDigest({ ...env, KUBECONFIG: "/tmp/kube-b" })
  )
  expect(computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: "/tmp/ssh-a" })).not.toBe(
    computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: "/tmp/ssh-b" })
  )

  // Rex-style per-tab SSH_AUTH_SOCK symlinks pointing to the same session socket share one broker,
  // even when the target socket is created lazily (dangling symlink), while distinct targets isolate.
  const rexAgentDir = join(home, "rex-agent")
  mkdirSync(rexAgentDir, { mode: 0o700, recursive: true })
  const sessionA = join(rexAgentDir, "s-session-a")
  const sessionB = join(rexAgentDir, "s-session-b")
  const tabA1 = join(rexAgentDir, "t-tab-a1")
  const tabA2 = join(rexAgentDir, "t-tab-a2")
  const tabB1 = join(rexAgentDir, "t-tab-b1")
  symlinkSync(sessionA, tabA1)
  symlinkSync(sessionA, tabA2)
  symlinkSync(sessionB, tabB1)

  expect(resolveBrokerSocketPath({ env: { ...env, SSH_AUTH_SOCK: tabA1 } })).toBe(
    resolveBrokerSocketPath({ env: { ...env, SSH_AUTH_SOCK: tabA2 } })
  )
  expect(computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: tabA1 })).toBe(
    computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: tabA2 })
  )
  // Different underlying SSH agent targets must still strictly isolate.
  expect(resolveBrokerSocketPath({ env: { ...env, SSH_AUTH_SOCK: tabA1 } })).not.toBe(
    resolveBrokerSocketPath({ env: { ...env, SSH_AUTH_SOCK: tabB1 } })
  )
  expect(computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: tabA1 })).not.toBe(
    computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: tabB1 })
  )

  // Existing target behind symlinks also canonicalizes identically across sibling tabs.
  const liveSession = join(rexAgentDir, "s-live")
  writeFileSync(liveSession, "")
  const liveTab1 = join(rexAgentDir, "t-live-1")
  const liveTab2 = join(rexAgentDir, "t-live-2")
  symlinkSync(liveSession, liveTab1)
  symlinkSync(liveSession, liveTab2)
  expect(computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: liveTab1 })).toBe(
    computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: liveTab2 })
  )

  // Relative `..` targets inside a symlinked parent directory or after an embedded symlink
  // component (`tab -> alias/../agent.sock`) resolve using filesystem semantics.
  const realRoot = join(rexAgentDir, "real")
  const realTabs = join(realRoot, "tabs")
  mkdirSync(realTabs, { mode: 0o700, recursive: true })
  const realAgentSock = join(realRoot, "agent.sock")
  writeFileSync(realAgentSock, "")
  const tabsAlias = join(rexAgentDir, "alias-tabs")
  symlinkSync(realTabs, tabsAlias)
  const relTabViaAlias = join(tabsAlias, "t-rel")
  symlinkSync("../agent.sock", join(realTabs, "t-rel"))
  const embeddedAliasTab = join(rexAgentDir, "t-embedded-alias")
  symlinkSync("alias-tabs/../agent.sock", embeddedAliasTab)
  const directTabToReal = join(rexAgentDir, "t-direct-real")
  symlinkSync(realAgentSock, directTabToReal)
  expect(computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: relTabViaAlias })).toBe(
    computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: directTabToReal })
  )
  expect(computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: embeddedAliasTab })).toBe(
    computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: directTabToReal })
  )

  // Symlink cycles must terminate safely without looping or throwing.
  const loopA = join(rexAgentDir, "loop-a")
  const loopB = join(rexAgentDir, "loop-b")
  symlinkSync(loopB, loopA)
  symlinkSync(loopA, loopB)
  expect(computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: loopA })).not.toBe(
    computeBrokerEnvDigest({ ...env, SSH_AUTH_SOCK: loopB })
  )
})

test("AcpBrokerServer shares one upstream across concurrent clients, isolates sessions, and skips redundant config RPCs", async () => {
  const dir = makeTempDir()
  const home = join(dir, "home")
  const socketPath = join(dir, "b.sock")
  const { counterPath, logPath, scriptPath } = writeFakeAcpAgent(dir)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_DATA_HOME: join(home, "data") }

  const server = new AcpBrokerServer({
    allowCustomCommands: true,
    env,
    idleTimeoutMs: 60_000,
    socketPath,
  })
  await server.start()
  cleanups.push(() => server.close())

  const makeBackend = (
    cwd: string,
    extra?: { model?: string; reasoning?: string; sessionId?: string }
  ) =>
    new AcpBackend({
      agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
      broker: {
        agentId: "agy",
        command: [process.execPath, scriptPath],
        env,
        socketPath,
      },
      cwd,
      env,
      model: extra?.model,
      onPermission: async (req) => ({
        outcome: { optionId: req.options[0]!.optionId, outcome: "selected" },
      }),
      reasoning: extra?.reasoning,
      sessionId: extra?.sessionId,
      stateFile: false,
    })

  // Client A requests the already-default model ("gemini-4-neon") + changed reasoning ("xhigh").
  const a = makeBackend("/tmp/ws-a", { model: "gemini-4-neon", reasoning: "xhigh" })
  const b = makeBackend("/tmp/ws-b")
  cleanups.push(
    () => a.dispose(),
    () => b.dispose()
  )

  await Promise.all([a.start(), b.start()])

  expect(a.usingBroker).toBe(true)
  expect(b.usingBroker).toBe(true)
  expect(a.sessionId).not.toBe(b.sessionId)
  // Early available_commands_update emitted before session/new response was delivered.
  expect(a.availableCommands.map((c) => c.name)).toContain("ping")
  expect(b.availableCommands.map((c) => c.name)).toContain("ping")
  expect(a.currentModelId).toBe("gemini-4-neon")
  expect(a.currentReasoningId).toBe("xhigh")

  // Upstream spawned only once and initialize sent only once.
  expect(readFileSync(counterPath, "utf8").trim()).toBe("1")
  const events = readEvents(logPath)
  expect(events.filter((e) => e.method === "initialize")).toHaveLength(1)
  // Same-value model RPC was skipped; only thought_level was set.
  const setConfigs = events.filter((e) => e.method === "session/set_config_option")
  expect(setConfigs.map((e) => e.params.configId)).toEqual(["thought_level"])

  // Concurrent prompts stay strictly isolated per client.
  const [replyA, replyB] = await Promise.all([a.runSingle("hello-a"), b.runSingle("hello-b")])
  expect(replyA).toBe(`echo:${a.sessionId}:hello-a`)
  expect(replyB).toBe(`echo:${b.sessionId}:hello-b`)

  // Permission request routes only to the owning session.
  const permReply = await a.runSingle("ask-permission")
  expect(permReply).toBe("perm:selected")

  // Side branch fork stays isolated on the same brokered connection.
  const branch = await a.createBranchSession()
  const branchReply = await branch.prompt("branch-q")
  expect(branchReply).toContain(`echo:${branch.sessionId}:`)
  expect(branchReply).toContain("branch-q")
  await branch.close()

  // Session load delivers pre-response replay updates to the requesting client.
  const c = makeBackend("/tmp/ws-c", { sessionId: "resumed-123" })
  cleanups.push(() => c.dispose())
  let replayed = ""
  c.on("stream-event", ({ event }) => {
    if (event.type === "text-delta") replayed += event.delta
  })
  await c.start()
  expect(replayed).toBe("replayed-for-resumed-123")

  // Disposing A auto-closes A's session while B keeps working on the same upstream.
  const sidA = a.sessionId
  await a.dispose()
  await waitUntil(() =>
    readEvents(logPath).some((e) => e.method === "session/close" && e.params?.sessionId === sidA)
  )
  expect(await b.runSingle("still-alive")).toBe(`echo:${b.sessionId}:still-alive`)
})

test("AcpBrokerServer cancels pending permission requests if a client disconnects mid-prompt", async () => {
  const dir = makeTempDir()
  const home = join(dir, "home")
  const socketPath = join(dir, "b.sock")
  const { logPath, scriptPath } = writeFakeAcpAgent(dir)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_DATA_HOME: join(home, "data") }

  const server = new AcpBrokerServer({
    allowCustomCommands: true,
    env,
    idleTimeoutMs: 60_000,
    socketPath,
  })
  await server.start()
  cleanups.push(() => server.close())

  let sawPermission = false
  const a = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: { agentId: "agy", command: [process.execPath, scriptPath], env, socketPath },
    cwd: dir,
    env,
    onPermission: async () => {
      sawPermission = true
      return await new Promise(() => {})
    },
    stateFile: false,
  })
  cleanups.push(() => a.dispose())
  await a.start()
  const promptTask = a.runSingle("ask-permission").catch(() => "")
  await waitUntil(() => sawPermission)

  // Drop client A without answering permission; broker must reply cancelled so upstream doesn't wedge.
  await a.dispose()
  await promptTask
  await waitUntil(() =>
    readEvents(logPath).some((e) => e.method === "permission_reply" && e.outcome === "cancelled")
  )
})

test("AcpBrokerServer rotates to a fresh upstream when auth fingerprint changes while draining live clients", async () => {
  const dir = makeTempDir()
  const home = join(dir, "home")
  const xdgData = join(home, "data")
  const socketPath = join(dir, "b.sock")
  const { counterPath, scriptPath } = writeFakeAcpAgent(dir)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_DATA_HOME: xdgData }
  const authPath = join(home, ".gemini/antigravity-cli/antigravity-oauth-token")
  mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true })
  writeFileSync(authPath, "token-account-1", "utf8")

  const server = new AcpBrokerServer({
    allowCustomCommands: true,
    env,
    idleTimeoutMs: 60_000,
    socketPath,
  })
  await server.start()
  cleanups.push(() => server.close())

  const makeBackend = () =>
    new AcpBackend({
      agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
      broker: { agentId: "agy", command: [process.execPath, scriptPath], env, socketPath },
      cwd: dir,
      env,
      stateFile: false,
    })

  const a = makeBackend()
  cleanups.push(() => a.dispose())
  await a.start()
  expect(readFileSync(counterPath, "utf8").trim()).toBe("1")
  expect(server.poolCount).toBe(1)

  // Simulate account switch.
  writeFileSync(authPath, "token-account-2-switched", "utf8")
  const future = new Date(Date.now() + 5000)
  utimesSync(authPath, future, future)

  const b = makeBackend()
  cleanups.push(() => b.dispose())
  await b.start()
  expect(readFileSync(counterPath, "utf8").trim()).toBe("2")
  expect(server.poolCount).toBe(2)

  // Live client A on old pool keeps working uninterrupted.
  expect(await a.runSingle("old-still-works")).toBe(`echo:${a.sessionId}:old-still-works`)
  expect(await b.runSingle("new-works")).toBe(`echo:${b.sessionId}:new-works`)

  // Once A disconnects, the draining old pool is disposed automatically.
  await a.dispose()
  await waitUntil(() => server.poolCount === 1)
})

test("AcpBackend falls back transparently to direct subprocess when broker is unavailable", async () => {
  const dir = makeTempDir()
  const { scriptPath } = writeFakeAcpAgent(dir)
  const badSocketPath = join(dir, "nonexistent", "b.sock")

  const backend = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: {
      agentId: "agy",
      brokerCommand: [],
      command: [process.execPath, scriptPath],
      socketPath: badSocketPath,
    },
    cwd: dir,
    stateFile: false,
  })
  cleanups.push(() => backend.dispose())
  await backend.start()

  expect(backend.usingBroker).toBe(false)
  expect(await backend.runSingle("fallback-ok")).toBe(`echo:${backend.sessionId}:fallback-ok`)
})

test("AcpBrokerServer isolates execution env mismatches via fallback and rejects conflicting live session/load", async () => {
  const dir = makeTempDir()
  const homeA = join(dir, "home-a")
  const homeB = join(dir, "home-b")
  const xdgA = join(homeA, "data")
  const xdgB = join(homeB, "data")
  mkdirSync(xdgA, { recursive: true })
  mkdirSync(xdgB, { recursive: true })
  const socketPath = join(dir, "ctx.sock")
  const { counterPath, logPath, scriptPath } = writeFakeAcpAgent(dir)

  const rexAgentDir = join(dir, "rex-agent")
  mkdirSync(rexAgentDir, { mode: 0o700, recursive: true })
  const sharedAgentTarget = join(rexAgentDir, "s-shared-session")
  const tabSockA = join(rexAgentDir, "t-tab-a")
  const tabSockSibling = join(rexAgentDir, "t-tab-sibling")
  symlinkSync(sharedAgentTarget, tabSockA)
  symlinkSync(sharedAgentTarget, tabSockSibling)

  const envA: NodeJS.ProcessEnv = {
    ...process.env,
    GH_TOKEN: "token-a",
    HOME: homeA,
    SSH_AUTH_SOCK: tabSockA,
    XDG_DATA_HOME: xdgA,
  }
  const envASiblingTab: NodeJS.ProcessEnv = {
    ...envA,
    OSC7577_TOKEN: "pane-sibling",
    REX_BLOCK: "block:sibling",
    SSH_AUTH_SOCK: tabSockSibling,
    STARSHIP_SESSION_KEY: "sibling-key",
  }
  const envB: NodeJS.ProcessEnv = {
    ...process.env,
    GH_TOKEN: "token-b",
    HOME: homeB,
    XDG_DATA_HOME: xdgB,
  }
  const envSameHomeDifferentToken: NodeJS.ProcessEnv = {
    ...envA,
    GH_TOKEN: "token-different",
  }

  const server = new AcpBrokerServer({
    allowCustomCommands: true,
    env: envA,
    idleTimeoutMs: 60_000,
    socketPath,
  })
  await server.start()
  cleanups.push(() => server.close())

  const a = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: { agentId: "agy", command: [process.execPath, scriptPath], env: envA, socketPath },
    cwd: dir,
    env: envA,
    stateFile: false,
  })
  cleanups.push(() => a.dispose())
  await a.start()
  expect(a.usingBroker).toBe(true)

  // Sibling tab with different pane-local UI vars shares the same warm broker pool.
  const sibling = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: {
      agentId: "agy",
      command: [process.execPath, scriptPath],
      env: envASiblingTab,
      socketPath,
    },
    cwd: dir,
    env: envASiblingTab,
    stateFile: false,
  })
  cleanups.push(() => sibling.dispose())
  await sibling.start()
  expect(sibling.usingBroker).toBe(true)
  expect(readFileSync(counterPath, "utf8").trim()).toBe("1")

  // Another client attempting to load A's live session must be rejected without stealing A's ownership.
  const thief = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: { agentId: "agy", command: [process.execPath, scriptPath], env: envA, socketPath },
    cwd: dir,
    env: envA,
    sessionId: a.sessionId,
    stateFile: false,
  })
  cleanups.push(() => thief.dispose())
  await expect(thief.start()).rejects.toThrow(/already active in another Zaly client/)

  // A keeps working uninterrupted and can reload its own session in place.
  expect(await a.runSingle("after-conflict")).toBe(`echo:${a.sessionId}:after-conflict`)
  await a.loadSession(a.sessionId)
  expect(await a.runSingle("after-self-reload")).toBe(`echo:${a.sessionId}:after-self-reload`)

  // Client with different GH_TOKEN (even same HOME/XDG) is rejected by broker and safely falls back to a direct subprocess with its own token.
  const c = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: {
      agentId: "agy",
      command: [process.execPath, scriptPath],
      env: envSameHomeDifferentToken,
      socketPath,
    },
    cwd: dir,
    env: envSameHomeDifferentToken,
    stateFile: false,
  })
  cleanups.push(() => c.dispose())
  await c.start()
  expect(c.usingBroker).toBe(false)

  // Client with different HOME/XDG on the same explicit socket also falls back cleanly with its own HOME/XDG.
  const b = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: { agentId: "agy", command: [process.execPath, scriptPath], env: envB, socketPath },
    cwd: dir,
    env: envB,
    stateFile: false,
  })
  cleanups.push(() => b.dispose())
  await b.start()
  expect(b.usingBroker).toBe(false)

  expect(readFileSync(counterPath, "utf8").trim()).toBe("3")
  const events = readEvents(logPath)
  const spawn1Init = events.find((e) => e.spawnId === 1 && e.method === "initialize")
  const spawn2Init = events.find((e) => e.spawnId === 2 && e.method === "initialize")
  const spawn3Init = events.find((e) => e.spawnId === 3 && e.method === "initialize")
  expect(spawn1Init?.ghToken).toBe("token-a")
  expect(spawn1Init?.home).toBe(homeA)
  expect(spawn2Init?.ghToken).toBe("token-different")
  expect(spawn3Init?.ghToken).toBe("token-b")
  expect(spawn3Init?.home).toBe(homeB)
  expect(spawn3Init?.xdgDataHome).toBe(xdgB)
})

test("AcpBrokerServer rejects non-agy commands by default so clients fall back safely", async () => {
  const dir = makeTempDir()
  const socketPath = join(dir, "strict.sock")
  const { scriptPath } = writeFakeAcpAgent(dir)
  const server = new AcpBrokerServer({ idleTimeoutMs: 60_000, socketPath })
  await server.start()
  cleanups.push(() => server.close())

  const backend = new AcpBackend({
    agent: { command: [process.execPath, scriptPath], id: "agy", label: "agy" },
    broker: {
      agentId: "agy",
      brokerCommand: [],
      command: [process.execPath, scriptPath],
      socketPath,
    },
    cwd: dir,
    stateFile: false,
  })
  cleanups.push(() => backend.dispose())
  await backend.start()

  expect(backend.usingBroker).toBe(false)
  expect(await backend.runSingle("strict-fallback")).toBe(
    `echo:${backend.sessionId}:strict-fallback`
  )
})

test("AcpBackend auto-spawns detached --acp-broker-serve, shares it across clients, and exits after idle timeout", async () => {
  const dir = makeTempDir()
  const home = join(dir, "home")
  mkdirSync(home, { recursive: true })
  const socketPath = join(dir, "auto.sock")
  const { counterPath, scriptPath } = writeFakeAcpAgent(dir)
  // Wrap the fake ACP agent in an executable named `agy` so production command validation applies.
  const fakeAgyBin = join(dir, "agy")
  writeFileSync(
    fakeAgyBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}\n`,
    "utf8"
  )
  chmodSync(fakeAgyBin, 0o755)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_DATA_HOME: join(home, "data") }
  const zalyEntry = join(dirname(fileURLToPath(import.meta.url)), "../bin/zaly.ts")

  const makeBackend = () =>
    new AcpBackend({
      agent: { command: [fakeAgyBin, "acp", "--stdio"], id: "agy", label: "agy" },
      broker: {
        agentId: "agy",
        brokerCommand: [
          process.execPath,
          zalyEntry,
          "--acp-broker-serve",
          "--socket",
          socketPath,
          "--idle-ms",
          "250",
        ],
        command: [fakeAgyBin, "acp", "--stdio"],
        env,
        socketPath,
      },
      cwd: dir,
      env,
      stateFile: false,
    })

  const a = makeBackend()
  cleanups.push(() => a.dispose())
  await a.start()
  expect(a.usingBroker).toBe(true)

  const b = makeBackend()
  cleanups.push(() => b.dispose())
  await b.start()
  expect(b.usingBroker).toBe(true)
  expect(readFileSync(counterPath, "utf8").trim()).toBe("1")
  expect(await b.runSingle("via-auto-broker")).toBe(`echo:${b.sessionId}:via-auto-broker`)

  await a.dispose()
  await b.dispose()
  // Broker shuts down cleanly after idle timeout and removes the Unix socket.
  await waitUntil(() => !existsSync(socketPath), 5000, 25)
})
