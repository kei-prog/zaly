import type { InputValue } from "@zaly/tui/widgets/input"
import type { App } from "../src/app/app.ts"
import type { AppState } from "../src/types.ts"

import { defaultSettings } from "@zaly/config"
import { WidgetCollection } from "@zaly/plugin/widgets"
import { Emitter } from "@zaly/shared"
import { stripAnsi } from "@zaly/shared/ansi"
import { createCtx, createRoot, createStore, signal } from "@zaly/tui"
import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { dirname, join } from "pathe"
import { afterEach, expect, test, vi } from "vitest"
import { Actions } from "../../tui/src/input/actions.ts"
import { mockMountCtx } from "../../tui/test/renderer/mock.ts"
import { appActions } from "../src/app/actions.ts"
import { createComposer } from "../src/app/composer.ts"
import { appUi } from "../src/app/widgets/ui.ts"

const execFileAsync = promisify(execFile)

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn()
  vi.restoreAllMocks()
})

function createStubApp(opts: {
  canQueueStartupSubmit: boolean
  ready: boolean
  switching?: boolean
}) {
  const queue = signal<readonly InputValue[]>([])
  const notifications: string[] = []
  const dispatched: string[] = []
  const actions = new Actions()
  actions.register(
    {
      "agent.model": { cmd: "model", desc: "model", fn: () => dispatched.push("model") },
      "app.help": { cmd: "help", desc: "help", fn: () => dispatched.push("help") },
      "global.quit": { cmd: "quit", desc: "quit", fn: () => dispatched.push("quit") },
    },
    { default: false }
  )

  const state = createStore<AppState>({
    agentName: "agy",
    busy: !opts.ready,
    cwd: process.cwd(),
    footer: structuredClone(defaultSettings.ui.footer),
    header: structuredClone(defaultSettings.ui.header),
    scroll: { below: 0, offset: 0, total: 0 },
    startup: { ready: {} },
    status: opts.ready ? "ready" : "loading",
    view: "preview",
    views: structuredClone(defaultSettings.ui.views),
    working: !opts.ready,
  })

  let ready = opts.ready
  let canQueue = opts.canQueueStartupSubmit
  let switching = opts.switching ?? false

  const widgets = new WidgetCollection()
  const configEvents = new Emitter<{ refresh: { config: typeof defaultSettings } }>()

  const app = {
    $: structuredClone(defaultSettings),
    actions,
    acp: undefined,
    cancelStartupQueue: vi.fn(() => {
      if (queue.get().length === 0) return false
      queue.set([])
      return true
    }),
    get canQueueStartupSubmit() {
      return canQueue
    },
    config: {
      state: {
        $: { inputHistory: [] },
        refresh: async () => {},
        update: async () => {},
      },
    },
    ctx: {
      $: structuredClone(defaultSettings),
      $agent: undefined,
      config: configEvents,
      exit: vi.fn(),
      isAcp: true,
      widgets,
    },
    enqueueStartupSubmit: (item: InputValue) => {
      queue.set([...queue.get(), item])
    },
    get hasQueuedStartupSubmits() {
      return queue.get().length > 0
    },
    notify: (msg: string) => notifications.push(msg),
    get queuedStartupSubmits() {
      return queue.get()
    },
    get ready() {
      return ready
    },
    renderer: {
      stream: { scrollBottom: vi.fn() },
      terminal: { rows: 30 },
    },
    state,
    get switching() {
      return switching
    },
  }

  return {
    app: app as unknown as App,
    dispatched,
    notifications,
    queue,
    setFlags: (next: { canQueue?: boolean; ready?: boolean; switching?: boolean }) => {
      if (next.ready !== undefined) ready = next.ready
      if (next.canQueue !== undefined) canQueue = next.canQueue
      if (next.switching !== undefined) switching = next.switching
    },
    state,
    widgets,
  }
}

test("composer validates and queues plain messages and non-immediate slash commands while starting up", async () => {
  const { app, dispatched, notifications, queue, setFlags } = createStubApp({
    canQueueStartupSubmit: true,
    ready: false,
  })
  const composer = await createComposer(app)
  void composer.ui

  // Plain messages validate cleanly during startup and are held in the startup queue.
  expect(composer.validate("hello world")).toBe(true)
  await composer.submit({ attachments: [], value: "hello world" })
  expect(queue.get().map((q) => q.value)).toEqual(["hello world"])
  expect(notifications).toEqual([])

  // Agent-dependent and not-yet-registered ACP slash commands also queue safely.
  expect(composer.validate("/model")).toBe(true)
  await composer.submit({ attachments: [], value: "/model" })
  expect(composer.validate("/plan")).toBe(true)
  await composer.submit({ attachments: [], value: "/plan" })
  expect(queue.get().map((q) => q.value)).toEqual(["hello world", "/model", "/plan"])
  expect(dispatched).toEqual([])

  // Immediate UI actions (/quit, /help) still execute right away during startup.
  expect(composer.validate("/quit")).toBe(true)
  await composer.submit({ attachments: [], value: "/quit" })
  expect(dispatched).toEqual(["quit"])

  // Once startup has errored (canQueueStartupSubmit=false), validation rejects again.
  setFlags({ canQueue: false, ready: false })
  expect(composer.validate("blocked after error")).toBe(false)
  expect(notifications.at(-1)).toContain("App is not ready yet")
})

test("composer.submit awaits async slash actions before returning so queued follow-ups run in order", async () => {
  const { app } = createStubApp({ canQueueStartupSubmit: false, ready: true })
  const events: string[] = []
  let activeSession = "sess-1"

  const acp = {
    send: (msgs: readonly { content: unknown }[]) => {
      const content = msgs[0]?.content
      events.push(`prompt:${activeSession}:${typeof content === "string" ? content : ""}`)
    },
    supportsImage: false,
    waitIdle: async () => {},
  }
  ;(app as unknown as { acp: typeof acp }).acp = acp

  app.actions.register(
    {
      "session.fail": {
        cmd: "failnew",
        desc: "failing async slash action",
        fn: async () => {
          await new Promise((r) => setTimeout(r, 15))
          throw new Error("new session failed")
        },
      },
      "session.new": {
        cmd: "new",
        desc: "async new session",
        fn: async () => {
          events.push("new:start")
          await new Promise((r) => setTimeout(r, 30))
          activeSession = "sess-2"
          events.push("new:end")
        },
      },
    },
    { default: false }
  )

  const composer = await createComposer(app)
  void composer.ui

  await composer.submit({ attachments: [], value: "/new" })
  await composer.submit({ attachments: [], value: "after new" })
  expect(events).toEqual(["new:start", "new:end", "prompt:sess-2:after new"])

  await expect(composer.submit({ attachments: [], value: "/failnew" })).rejects.toThrow(
    "new session failed"
  )
})

test("app.stop cancels startup queue before touching an unloaded agent", () => {
  const { app, queue } = createStubApp({ canQueueStartupSubmit: true, ready: false })
  const actions = appActions({ app })

  queue.set([{ attachments: [], value: "queued prompt" }])
  actions["app.stop"].fn()
  expect(queue.get()).toEqual([])

  // Pressing Esc again while still loading without a queue must not throw.
  expect(() => actions["app.stop"].fn()).not.toThrow()
})

test("appUi renders a compact queued indicator above the composer only while startup submits are queued", async () => {
  const { app, queue, widgets } = createStubApp({ canQueueStartupSubmit: true, ready: false })
  const composer = await createComposer(app)
  const { dispose, root } = createRoot((d) => ({
    dispose: d,
    root: appUi({ app, composer, widgets }),
  }))
  root.mount(mockMountCtx("ui"))
  cleanups.push(() => {
    root.unmount()
    dispose()
  })
  const ctx = await createCtx({ width: 100 })

  const renderPlain = async () => {
    const rows = await root.render(ctx)
    return stripAnsi(rows.join("\n"))
  }

  // Hidden when nothing is queued.
  const empty = await renderPlain()
  expect(empty).not.toContain("Queued")
  expect(empty).toContain("zaly/agy")

  // Shows first-line preview when 1 item is queued.
  queue.set([{ attachments: [], value: "first line\nsecond line" }])
  const one = await renderPlain()
  expect(one).toContain("⏳ Queued · first line · Esc to edit")

  // Shows overflow count when multiple items are queued.
  queue.set([
    { attachments: [], value: "first message" },
    { attachments: [], value: "second message" },
  ])
  const two = await renderPlain()
  expect(two).toContain("⏳ Queued · first message (+1 more) · Esc to edit")

  // Disappears immediately once flushed.
  queue.set([])
  expect(await renderPlain()).not.toContain("Queued")
})

test("slow ACP startup allows immediate typing/Enter, flushes queued message once ready, and supports Esc cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaly-startup-q-"))
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }))

  const logPath = join(dir, "prompts.jsonl")
  const fakeAcp = join(dir, "slow-acp.mjs")
  writeFileSync(
    fakeAcp,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(logPath)};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!("id" in msg)) return;
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      jsonrpc: "2.0",
      result: {
        agentCapabilities: { sessionCapabilities: { close: {} } },
        agentInfo: { name: "slow-acp", version: "1.0.0" },
        protocolVersion: 1,
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    // Delay session creation so the user can submit during the loading phase.
    setTimeout(() => {
      send({
        id: msg.id,
        jsonrpc: "2.0",
        result: {
          configOptions: [
            {
              category: "model",
              currentValue: "slow-model",
              id: "model",
              name: "Model",
              options: [{ name: "Slow Model", value: "slow-model" }],
            },
          ],
          sessionId: "slow-sess-1",
        },
      });
    }, 600);
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    appendFileSync(logPath, JSON.stringify({ text }) + "\\n", "utf8");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          content: { text: "reply:" + text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        },
      },
    });
    send({ id: msg.id, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/close") {
    send({ id: msg.id, jsonrpc: "2.0", result: {} });
  }
});
`,
    "utf8"
  )

  const zalyEntry = join(dirname(fileURLToPath(import.meta.url)), "../bin/zaly.ts")
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of [
    "AGENT",
    "AI_AGENT",
    "CI",
    "ZALY",
    "ZALY_CLIENT",
    "VITEST",
    "NODE_ENV",
    "BUN_ENV",
  ]) {
    delete env[k]
  }
  env.TERM = "xterm-256color"
  env.ZALY_ACP_BROKER = "0"

  const runPty = async (script: string) =>
    await execFileAsync(
      "python3",
      ["-c", script, process.execPath, zalyEntry, `${process.execPath} ${fakeAcp}`],
      { env, timeout: 12_000 }
    )

  // 1) Submit during loading -> queued indicator appears -> auto-flushes once ACP becomes ready.
  const flushRes = await runPty(`
import os, pty, select, subprocess, sys, time, re

bun_bin, entry, agent_cmd = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
proc = subprocess.Popen(
    [bun_bin, entry, "--agent", "slow", "--agent-cmd", agent_cmd, "--new"],
    stdin=slave, stdout=slave, stderr=slave, close_fds=True
)
os.close(slave)
ansi_re = re.compile(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b[@-Z\\\\-_]")
t0 = time.monotonic()
accum = ""
sent = False
saw_queued = False
saw_reply = False
try:
    while time.monotonic() - t0 < 8.0:
        r, _, _ = select.select([master], [], [], 0.02)
        if r:
            chunk = os.read(master, 8192)
            if not chunk:
                break
            plain = ansi_re.sub("", chunk.decode("utf-8", errors="ignore"))
            accum += plain
            if not sent and "loading" in accum and "❯" in accum:
                os.write(master, b"hello-during-load\\r")
                sent = True
            if sent and "Queued" in accum and "hello-during-load" in accum:
                saw_queued = True
            if "reply:hello-during-load" in accum:
                saw_reply = True
                break
finally:
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.kill()
    os.close(master)

print(f"sent={sent} saw_queued={saw_queued} saw_reply={saw_reply}")
`)

  expect(flushRes.stderr).toBe("")
  expect(flushRes.stdout.trim()).toBe("sent=True saw_queued=True saw_reply=True")

  const recorded = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { text: string })
  expect(recorded).toEqual([{ text: "hello-during-load" }])

  // 2) Press Esc while queued during loading -> restores text into composer and never sends it.
  rmSync(logPath, { force: true })
  const cancelRes = await runPty(`
import os, pty, select, subprocess, sys, time, re

bun_bin, entry, agent_cmd = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
proc = subprocess.Popen(
    [bun_bin, entry, "--agent", "slow", "--agent-cmd", agent_cmd, "--new"],
    stdin=slave, stdout=slave, stderr=slave, close_fds=True
)
os.close(slave)
ansi_re = re.compile(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b[@-Z\\\\-_]")
t0 = time.monotonic()
accum = ""
sent = False
cancelled = False
saw_ready = False
try:
    while time.monotonic() - t0 < 8.0:
        r, _, _ = select.select([master], [], [], 0.02)
        if r:
            chunk = os.read(master, 8192)
            if not chunk:
                break
            plain = ansi_re.sub("", chunk.decode("utf-8", errors="ignore"))
            accum += plain
            if not sent and "loading" in accum and "❯" in accum:
                os.write(master, b"cancel-me-draft\\r")
                sent = True
            elif sent and not cancelled and "Queued" in accum and "cancel-me-draft" in accum:
                os.write(master, b"\\x1b")
                cancelled = True
            elif cancelled and "✓" in plain:
                saw_ready = True
                time.sleep(0.15)
                break
finally:
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.kill()
    os.close(master)

print(f"sent={sent} cancelled={cancelled} saw_ready={saw_ready}")
`)

  expect(cancelRes.stderr).toBe("")
  expect(cancelRes.stdout.trim()).toBe("sent=True cancelled=True saw_ready=True")
  expect(existsSync(logPath)).toBe(false)

  // 3) Startup failure restores the queued text back into the composer instead of losing it.
  const failingAcp = join(dir, "fail-acp.mjs")
  writeFileSync(
    failingAcp,
    `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!("id" in msg)) return;
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      jsonrpc: "2.0",
      result: { agentCapabilities: {}, agentInfo: { name: "fail-acp", version: "1.0.0" }, protocolVersion: 1 },
    });
    return;
  }
  if (msg.method === "session/new") {
    setTimeout(() => {
      send({ error: { code: -32000, message: "simulated boot failure" }, id: msg.id, jsonrpc: "2.0" });
    }, 500);
  }
});
`,
    "utf8"
  )
  const failRes = await execFileAsync(
    "python3",
    [
      "-c",
      `
import os, pty, select, subprocess, sys, time, re

bun_bin, entry, agent_cmd = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
proc = subprocess.Popen(
    [bun_bin, entry, "--agent", "fail", "--agent-cmd", agent_cmd, "--new"],
    stdin=slave, stdout=slave, stderr=slave, close_fds=True
)
os.close(slave)
ansi_re = re.compile(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b[@-Z\\\\-_]")
t0 = time.monotonic()
accum = ""
sent = False
saw_error = False
restored_in_prompt = False
try:
    while time.monotonic() - t0 < 8.0:
        r, _, _ = select.select([master], [], [], 0.02)
        if r:
            chunk = os.read(master, 8192)
            if not chunk:
                break
            plain = ansi_re.sub("", chunk.decode("utf-8", errors="ignore"))
            accum += plain
            if not sent and "loading" in accum and "❯" in accum:
                os.write(master, b"keep-my-draft-safe\\r")
                sent = True
            if sent and ("error" in plain or "simulated boot failure" in accum):
                saw_error = True
            if saw_error and "❯ keep-my-draft-safe" in accum.replace("  ", " "):
                restored_in_prompt = True
                break
            if saw_error and "keep-my-draft-safe" in plain and "Queued" not in plain:
                restored_in_prompt = True
                break
finally:
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.kill()
    os.close(master)

print(f"sent={sent} saw_error={saw_error} restored={restored_in_prompt}")
`,
      process.execPath,
      zalyEntry,
      `${process.execPath} ${failingAcp}`,
    ],
    { env, timeout: 12_000 }
  )
  expect(failRes.stderr).toBe("")
  expect(failRes.stdout.trim()).toBe("sent=True saw_error=True restored=True")
})
