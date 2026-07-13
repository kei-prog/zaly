import type { ModelSpec } from "@zaly/ai"
import type { App } from "../src/app/app.ts"

import { describe, expect, test, vi } from "vitest"
import { bootstrapModel } from "../src/app/model.ts"

const openai = {
  id: "openai/gpt-5.6-sol",
  model: "gpt-5.6-sol",
  provider: { id: "openai", name: "OpenAI" },
} as ModelSpec

const codex = {
  id: "openai-codex/gpt-5.6-sol",
  model: "gpt-5.6-sol",
  provider: { id: "openai-codex", name: "OpenAI Codex" },
} as ModelSpec

function setup(apiKey?: string) {
  const load = vi.fn()
  const notify = vi.fn()
  const app = {
    config: {
      $: {},
      state: { $: { lastModel: openai.id }, update: vi.fn() },
    },
    ctx: {
      auth: vi.fn(async () => ({
        getAuth: vi.fn(async (spec: ModelSpec) =>
          spec.provider.id === "openai-codex" ? { key: "oauth", source: "oauth" } : undefined
        ),
        needAuth: vi.fn(() => true),
      })),
      config: { $: {} },
      flags: { apiKey },
      models: vi.fn(async () => ({
        active: undefined,
        get: vi.fn(async () => openai),
        list: vi.fn(async () => [codex]),
        load,
      })),
    },
    notify,
  } as unknown as App
  const agent = { session: { settings: {} } } as Parameters<typeof bootstrapModel>[0]
  return { agent, app, load, notify }
}

describe("bootstrapModel authentication", () => {
  test("rejects an unauthenticated provider before sending a request", async () => {
    const { agent, app, load, notify } = setup()

    await bootstrapModel(agent, app, { notify: true })

    expect(load).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("Authenticated alternative: `openai-codex/gpt-5.6-sol`"),
      expect.objectContaining({ level: "error", title: "Model Load Error" })
    )
  })

  test("allows an explicit API key override", async () => {
    const { agent, app, load, notify } = setup("explicit-key")
    load.mockResolvedValue({ id: openai.id })

    await bootstrapModel(agent, app, { notify: true })

    expect(load).toHaveBeenCalledWith({ apiKey: "explicit-key", id: openai.id })
    expect(notify).not.toHaveBeenCalled()
  })
})
