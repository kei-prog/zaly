import { generateKeyPairSync, sign, createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, vi } from "vitest"
import { AuthManager } from "../../src/auth/manager.ts"
import { modelCollection } from "../../src/model.ts"
import { collect } from "../../src/provider.ts"
import { createOpenAIResponses } from "../../src/providers/openai-responses.ts"
import { recordFetch, sseResponse, streamReq } from "../helpers/sse.ts"

function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString("base64url")
}

test("ChatGPT OSS registration, reauthorization, rotation and Responses API", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaly-plan-"))
  const path = join(dir, "auth.json")
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const request = globalThis.fetch
  let params = new URLSearchParams(),
    host: string | undefined,
    invalid = false
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (typeof input !== "string") throw new Error("Expected a URL string")
    const url = input
    if (url === "https://auth.openai.com/.well-known/jwks.json")
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test" }] })
    if (url === "https://api.openai.com/v1/models")
      return Response.json({
        models: [
          { slug: "visible", display_name: "Available", visibility: "list" },
          { slug: "hidden", visibility: "hide" },
        ],
      })
    expect(url).toBe("https://auth.openai.com/api/accounts/oauth/token")
    const body = init?.body as URLSearchParams
    expect(body.get("client_id")).toBe("issued")
    expect(body.get("resource")).toBe("https://api.openai.com/v1")
    if (body.get("grant_type") === "refresh_token")
      return Response.json({
        access_token: "rotated",
        refresh_token: "rotated-refresh",
        expires_in: 3600,
        token_type: "Bearer",
      })
    expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(
      params.get("code_challenge")
    )
    expect(body.get("redirect_uri")).toBe(params.get("redirect_uri"))
    const data = `${encode({ kid: "test", alg: "RS256" })}.${encode({ iss: "https://auth.openai.com", aud: "issued", nonce: invalid ? "wrong" : params.get("nonce"), sub: "me", exp: Date.now() / 1000 + 500 })}`
    return Response.json({
      id_token: `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`,
      access_token: "access",
      refresh_token: "refresh",
      expires_in: 1,
      token_type: "Bearer",
      scope: params.get("scope"),
    })
  })
  try {
    const auth = await AuthManager.load(path)
    const models = modelCollection({ auth })
    const providers = await models.providers()
    const plan = providers.find((p) => p.id === "openai-chatgpt")!
    const [method] = await auth.login(plan)
    const browse = async (url: string) => {
      params = new URL(url).searchParams
      expect(params.get("client_id")).toBe(host ? "issued" : "dynamic_agent_client")
      expect(params.get("agent_name_hint") ?? undefined).toBe(host ? undefined : "Zaly")
      host ??= params.get("ext_agent_host_id")!
      expect(params.get("ext_agent_host_id")).toBe(host)
      const cb = new URL(params.get("redirect_uri")!)
      expect(cb.hostname).toBe("127.0.0.1")
      cb.searchParams.set("state", "bad")
      const bad = await request(cb)
      expect(bad.status).toBe(400)
      cb.searchParams.set("state", params.get("state")!)
      cb.searchParams.set("code", "test")
      cb.searchParams.set("client_id", "issued")
      const ok = await request(cb)
      expect(ok.status).toBe(200)
    }
    const login = await method.login({ browse })
    expect(login?.key).toBe("access")
    invalid = true
    await expect(method.login({ browse })).rejects.toThrow("nonce")
    models.refresh()
    const spec = await models.get("openai-chatgpt/visible")
    expect(spec?.name).toBe("Available")
    expect(await models.get("openai-chatgpt/hidden")).toBeUndefined()
    expect(auth.get(plan.id)?.key).toBe("rotated")
    const { fetch, recorded } = recordFetch(sseResponse([]))
    const provider = createOpenAIResponses({
      baseUrl: spec?.baseUrl,
      fetch,
      apiKey: () => auth.getAuth(plan),
    })
    await collect(
      provider.stream(
        streamReq({
          model: "visible",
          modelSpec: spec,
          messages: [{ role: "user", content: "hello" }],
          prompt: ["prompt"],
          maxTokens: 50,
          temperature: 1,
          tools: [
            {
              name: "read",
              params: { type: "object" },
              call: async () => "",
              validator: { cleanParams: async (x) => x, validateParams: async (x) => x },
            },
          ],
        })
      )
    )
    expect(recorded[0].url).toBe("https://api.openai.com/v1/responses")
    expect(recorded[0].body).toMatchObject({
      store: false,
      stream: true,
      instructions: "prompt",
      tools: [{ type: "namespace", tools: [{ name: "read" }] }],
    })
    expect(recorded[0].body).not.toHaveProperty("max_output_tokens")
    expect(recorded[0].body).not.toHaveProperty("temperature")
  } finally {
    mock.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})
