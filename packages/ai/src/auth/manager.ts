import type { MaybePromise } from "@zaly/shared"
import type { Logger } from "@zaly/shared/logger"
import type { Secrets } from "@zaly/shared/secrets"
import type { ModelSpec, ModelProvider, ProviderOptions } from "../types.ts"
import type { SwitchCodexViaCcswapOptions, SwitchCodexViaCcswapResult } from "./codex-ccswap.ts"
import type { OAuthCallbacks, OAuthLogin, OAuthOptions, OAuthToken } from "./oauth/types.ts"

import { MissingEnvError, resolveSecret, Secrets as SecretStore } from "@zaly/shared/secrets"
import { stat } from "node:fs/promises"
import { switchCodexViaCcswap } from "./codex-ccswap.ts"

type StoredApiKey = Omit<ApiKey, "source">

export type StoredOAuthAccount = {
  exhaustedUntil?: number
  headers?: Record<string, string>
  id: string
  key: string
  label?: string
  token: OAuthToken
}

export type OAuthAccountInfo = {
  active: boolean
  exhaustedUntil?: number
  id: string
  label: string
}

export type QuotaRotateResult = {
  accountId?: string
  accountLabel?: string
  switched: boolean
}

export type ApiKeySecret = {
  type: "api-key"
} & StoredApiKey
export type OAuthSecret = {
  accounts?: StoredOAuthAccount[]
  activeAccountId?: string
  type: "oauth"
  token: OAuthToken
} & StoredApiKey
export type AuthSecret = ApiKeySecret | OAuthSecret
export type AuthSecrets = Record<string, AuthSecret>

export type AuthSource = "store" | "env" | "oauth" | "model" | "provider" | "config"

export type ApiKey = {
  key: string
  source: AuthSource
  details?: string
  headers?: Record<string, string>
}

export type AuthLoginMethod = "api-key" | "oauth-browser" | "oauth-device" | "env"
export type AuthLogin = {
  method: AuthLoginMethod
  desc: string
  login: (opts: LoginCallbacks) => Promise<ApiKey | undefined>
}

export type LoginCallbacks = OAuthCallbacks & {}

export type AuthManagerOpts = {
  logger?: Logger
  /** Resolve bash commands in secrets:
   * - `true`: Use the system default bash shell.
   * - `false`: Disable bash resolving.
   * - `string[]`: Use a custom bash shell with the provided arguments. */
  bash?: boolean | string[]
  /** Override on-demand `ccswap codex` switcher (used in tests or to disable). */
  codexSwitcher?:
    | false
    | ((opts: SwitchCodexViaCcswapOptions) => Promise<SwitchCodexViaCcswapResult | undefined>)
  /** Whether to resolve environment variables in secrets. Defaults to `true`. */
  env?: boolean
}

const REFRESH_LEEWAY_MS = 60_000
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000

function deriveAccountId(
  secret: Pick<OAuthSecret, "activeAccountId" | "headers" | "token">
): string {
  if (secret.activeAccountId) return secret.activeAccountId
  if (secret.token.chatgpt?.subject) return secret.token.chatgpt.subject
  const headerAccount = secret.headers?.["chatgpt-account-id"]
  if (headerAccount) return headerAccount
  return "default"
}

function deriveAccountLabel(account: { id: string; label?: string; token: OAuthToken }): string {
  if (account.label) return account.label
  if (account.token.chatgpt?.email) return account.token.chatgpt.email
  if (account.id.length > 20) return `${account.id.slice(0, 8)}…${account.id.slice(-4)}`
  return account.id
}

function normalizeOAuthAccounts(secret: OAuthSecret): {
  accounts: StoredOAuthAccount[]
  activeId: string
} {
  const activeId = deriveAccountId(secret)
  if (Array.isArray(secret.accounts) && secret.accounts.length > 0) {
    const accounts = secret.accounts.map((a) => ({ ...a }))
    const hasActive = accounts.some((a) => a.id === activeId)
    if (hasActive) return { accounts, activeId }
    return { accounts, activeId: accounts[0]!.id }
  }
  const single: StoredOAuthAccount = {
    ...(secret.headers ? { headers: secret.headers } : {}),
    id: activeId,
    key: secret.key,
    ...(secret.token.chatgpt?.email ? { label: secret.token.chatgpt.email } : {}),
    token: secret.token,
  }
  return { accounts: [single], activeId }
}

function composeOAuthSecret(accounts: StoredOAuthAccount[], activeId: string): OAuthSecret {
  const active = accounts.find((a) => a.id === activeId) ?? accounts[0]!
  return {
    accounts,
    activeAccountId: active.id,
    ...(active.headers ? { headers: active.headers } : {}),
    key: active.key,
    token: active.token,
    type: "oauth",
  }
}

function needsRefresh(token: OAuthToken): boolean {
  return !!token.refresh && token.expires - Date.now() < REFRESH_LEEWAY_MS
}

/** Resolve an API key from a string, function, or object.
 * This does NOT resolve env vars or bash commands; use `resolveSecret` from `@zaly/shared/secrets` for that. */
export async function resolveApiKey(
  key: ProviderOptions["apiKey"],
  source: AuthSource = "model"
): Promise<ApiKey | undefined> {
  const ret = typeof key === "function" ? await key() : key
  if (!ret) return
  return typeof ret === "string"
    ? { key: ret, source }
    : { headers: ret.headers, key: ret.key, source }
}

function isProvider(it: ModelProvider | ModelSpec): it is ModelProvider {
  return (it as { models: unknown }).models !== undefined
}

export class AuthManager {
  #opts: AuthManagerOpts
  #store?: Secrets<AuthSecrets>
  #secretCache = new Map<string, Promise<string | undefined>>()
  #lastUsedAccountId = new Map<string, string>()
  #lastFileSig?: string
  static #basic?: AuthManager

  private constructor(json?: Secrets<AuthSecrets>, opts: AuthManagerOpts = {}) {
    this.#opts = opts
    this.#store = json
  }

  /** Create an AuthManager that only resolves environment variables, no JSON store. */
  static basic(): AuthManager {
    return (AuthManager.#basic ??= new AuthManager(undefined, { bash: false, env: true }))
  }

  static async load(path: string, opts: AuthManagerOpts = {}): Promise<AuthManager> {
    const json = await SecretStore.load<AuthSecrets>(path)
    const manager = new AuthManager(json, opts)
    await manager.#recordFileSig()
    return manager
  }

  async #fileSig(): Promise<string | undefined> {
    if (!this.#store) return undefined
    const s = await stat(this.#store.path).catch(() => undefined)
    if (!s?.isFile()) return undefined
    return `${s.ino}:${s.mtimeMs}:${s.size}`
  }

  async #recordFileSig(): Promise<void> {
    this.#lastFileSig = await this.#fileSig()
  }

  /** Reload `auth.json` when another Zaly process has replaced it on disk. */
  async #syncStoreIfChanged(): Promise<void> {
    if (!this.#store) return
    const sig = await this.#fileSig()
    if (sig === this.#lastFileSig) return
    await this.#store.refresh()
    this.#lastFileSig = (await this.#fileSig()) ?? sig
  }

  /** Check if a provider requires authentication (via OAuth, API key, or env vars). */
  needAuth(provider: ModelProvider): boolean {
    return !!(provider.oauth ?? provider.apiKey ?? provider.env?.length)
  }

  async getAuth(
    it: ModelSpec | ModelProvider,
    opts: { verify?: boolean } = {}
  ): Promise<ApiKey | undefined> {
    const provider = isProvider(it) ? it : it.provider
    const model = isProvider(it) ? undefined : it

    // 1. Explicit apiKey has been set for the model. (typically coming from --api-key)
    if (model?.apiKey) {
      let ret = await resolveApiKey(model.apiKey, "model")
      ret = await this.#resolve(ret, provider.name, opts.verify === false)
      if (ret) return ret
    }

    await this.#syncStoreIfChanged()

    // 2. api-key from the store
    const secret = this.get(provider.id)
    if (secret?.type === "api-key") {
      return { headers: secret.headers, key: secret.key, source: "store" }
    }

    // 3. oauth from the store
    if (secret?.type === "oauth") {
      const ret = await this.#fromOauth(secret, provider, { refresh: opts.verify })
      if (ret) {
        const current = this.get(provider.id)
        if (current?.type === "oauth") {
          this.#lastUsedAccountId.set(provider.id, deriveAccountId(current))
        }
        return ret
      }
    }

    // 4. apiKey from the model provider (typically with env vars)
    if (provider.apiKey) {
      let ret = await resolveApiKey(provider.apiKey, "provider")
      ret = await this.#resolve(ret, provider.name, opts.verify === false)
      if (ret) return ret
    }

    // 5. any env vars configured for the provider
    return this.#fromEnv(provider.env)
  }

  /** Return a list of available login methods for the provider, including OAuth and API key. */
  async login(provider: ModelProvider): Promise<AuthLogin[]> {
    if (!this.#store) throw new Error("AuthManager is not configured with a JSON store")

    const logins: AuthLogin[] = []
    const oauth = await this.#oauthOpts(provider)

    if (provider.id === "openai-chatgpt" && oauth) {
      await this.#syncStoreIfChanged()
      const store = this.#store
      const path = store.path
      const old = this.get(provider.id)
      const saveChatGPTAccount = async (token: OAuthToken, apiKey: ApiKey) => {
        const accountId = token.chatgpt?.subject ?? "default"
        const accountLabel = token.chatgpt?.email
        await store.update((prev) => {
          const existing = prev?.[provider.id]
          const base = existing?.type === "oauth" ? normalizeOAuthAccounts(existing).accounts : []
          const nextEntry: StoredOAuthAccount = {
            id: accountId,
            key: apiKey.key,
            ...(accountLabel ? { label: accountLabel } : {}),
            token,
          }
          const idx = base.findIndex((a) => a.id === accountId)
          if (idx !== -1) base[idx] = nextEntry
          else base.push(nextEntry)
          return {
            ...prev,
            [provider.id]: composeOAuthSecret(base, accountId),
          }
        })
        this.#lastUsedAccountId.delete(provider.id)
        await this.#recordFileSig()
      }

      if (old?.type !== "oauth") {
        return [
          {
            desc: "Continue with ChatGPT",
            login: async (opts) => {
              const { loginChatGPT } = await import("./chatgpt.ts")
              const cur = this.get(provider.id)
              const token = await loginChatGPT(
                opts,
                path,
                cur?.type === "oauth" ? cur.token.chatgpt : undefined
              )
              if (opts.signal?.aborted) return
              const key = await oauth.apiKey(token)
              await saveChatGPTAccount(token, key)
              return key
            },
            method: "oauth-browser",
          },
        ]
      }

      const existingAccounts = this.listAccounts(provider.id)
      const methods: AuthLogin[] = [
        {
          desc: "Continue with ChatGPT (add another account)",
          login: async (opts) => {
            const { loginChatGPT } = await import("./chatgpt.ts")
            const token = await loginChatGPT(opts, path, undefined, { freshRegistration: true })
            if (opts.signal?.aborted) return
            const key = await oauth.apiKey(token)
            await saveChatGPTAccount(token, key)
            return key
          },
          method: "oauth-browser",
        },
        {
          desc: "Continue with ChatGPT (re-authenticate current account)",
          login: async (opts) => {
            const { loginChatGPT } = await import("./chatgpt.ts")
            const cur = this.get(provider.id)
            const token = await loginChatGPT(
              opts,
              path,
              cur?.type === "oauth" ? cur.token.chatgpt : undefined
            )
            if (opts.signal?.aborted) return
            const key = await oauth.apiKey(token)
            await saveChatGPTAccount(token, key)
            return key
          },
          method: "oauth-browser",
        },
      ]
      for (const acc of existingAccounts) {
        if (acc.active) continue
        methods.push({
          desc: `Switch ChatGPT account → ${acc.label}`,
          login: async () => {
            const ok = await this.switchAccount(provider.id, acc.id)
            if (!ok) return
            const next = this.get(provider.id)
            if (next?.type === "oauth") {
              return { headers: next.headers, key: next.key, source: "oauth" }
            }
          },
          method: "oauth-browser",
        })
      }
      return methods
    }

    if (oauth?.login)
      logins.push({
        desc: `Login to ${provider.name} via browser`,
        login: (opts: LoginCallbacks) => this.#oauthLogin(provider, { ...opts, method: "browser" }),
        method: "oauth-browser",
      })
    else if (oauth?.browser)
      logins.push({
        desc: `Login to ${provider.name} via browser`,
        login: (opts: LoginCallbacks) => this.#oauthLogin(provider, { ...opts, method: "browser" }),
        method: "oauth-browser",
      })

    if (oauth?.device)
      logins.push({
        desc: `Login to ${provider.name} via device code (headless)`,
        login: (opts: LoginCallbacks) => this.#oauthLogin(provider, { ...opts, method: "device" }),
        method: "oauth-device",
      })

    logins.push({
      desc: `Login to ${provider.name} with an API key`,
      login: async (opts: LoginCallbacks) => {
        await opts.notify?.({
          details: `Enter the API key for ${provider.name}.\n> Submit an empty value to remove the stored API key.`,
          title: `Login to **${provider.name}** with an API key`,
        })
        let key = await opts.prompt?.(`Enter API key for ${provider.name}:`)
        if (key === undefined || opts.signal?.aborted) return
        key = key.trim()
        if (key) await this.set(provider.id, { key, type: "api-key" })
        else {
          await this.delete(provider.id)
          return
        }
        return { key, source: "store" }
      },
      method: "api-key",
    })
    return logins
  }

  #oauthOpts(provider?: ModelProvider): MaybePromise<OAuthOptions | undefined> {
    const oauth = provider?.oauth
    if (!oauth) return
    return typeof oauth === "function" ? oauth(provider) : oauth
  }

  /** Perform an OAuth login flow and store the resulting tokens in the JSON store. */
  async #oauthLogin(
    provider: ModelProvider,
    opts: LoginCallbacks & Pick<OAuthLogin, "method">
  ): Promise<ApiKey | undefined> {
    const oauth = await this.#oauthOpts(provider)
    if (!oauth) throw new Error(`OAuth not configured for ${provider.id}`)

    let token: OAuthToken | undefined

    if (oauth.login && this.#store) {
      const current = this.get(provider.id)
      token = await oauth.login({
        ...opts,
        path: this.#store.path,
        previous: current?.type === "oauth" ? current.token : undefined,
      })
    } else if (opts.method === "device") {
      if (!oauth.device) throw new Error(`OAuth device flow not configured for ${provider.id}`)
      const { deviceCodeLogin } = await import("./oauth/device.ts")
      token = await deviceCodeLogin({ ...opts, ...oauth, ...oauth.device })
    }

    if (!oauth.login && opts.method === "browser") {
      if (!oauth.browser) throw new Error(`OAuth browser flow not configured for ${provider.id}`)
      const { browserLogin } = await import("./oauth/browser.ts")
      token = await browserLogin({ ...opts, ...oauth, ...oauth.browser })
    }

    if (!token) return
    const apiKey = await oauth.apiKey(token)
    await this.set(provider.id, { token, ...apiKey, type: "oauth" })
    return { ...apiKey, source: "oauth" }
  }

  /** Attempt to refresh an OAuth token if it is expired, and return the ApiKey. */
  async #fromOauth(
    secret: OAuthSecret,
    provider: ModelProvider,
    opts: { refresh?: boolean } = {}
  ): Promise<ApiKey | undefined> {
    if (!needsRefresh(secret.token) || opts.refresh === false)
      return { headers: secret.headers, key: secret.key, source: "oauth" }
    if (!this.#store) return

    const id = provider.id
    let result: AuthSecret | undefined
    // Keep the read, rotation, and atomic write under the same lock as set/delete.
    await this.#store.update(async (secrets) => {
      const stored = secrets?.[id]
      if (!stored) return
      if (stored.type === "api-key" || !needsRefresh(stored.token)) {
        result = stored
        return
      }
      const { token } = stored
      // Another process may have rotated to a token whose lifetime is shorter than our leeway.
      if (
        token.expires > Date.now() &&
        (token.access !== secret.token.access ||
          token.refresh !== secret.token.refresh ||
          token.expires !== secret.token.expires)
      ) {
        result = stored
        return
      }
      const oauth = await this.#oauthOpts(provider)
      if (!oauth) return
      const { refreshToken } = await import("./oauth/token.ts")
      const current = oauth.refresh ? await oauth.refresh(token) : await refreshToken(token, oauth)
      const { source: _source, ...key } = await oauth.apiKey(current)
      if (Array.isArray(stored.accounts) && stored.accounts.length > 0) {
        const { accounts, activeId } = normalizeOAuthAccounts(stored)
        const updated: StoredOAuthAccount[] = []
        for (const a of accounts) {
          if (a.id === activeId) {
            updated.push({
              ...a,
              ...(key.headers ? { headers: key.headers } : {}),
              key: key.key,
              token: current,
            })
          } else {
            updated.push(a)
          }
        }
        result = composeOAuthSecret(updated, activeId)
      } else {
        result = { ...key, token: current, type: "oauth" }
      }
      return { ...secrets, [id]: result }
    })
    await this.#recordFileSig()
    if (result?.type === "api-key")
      return { headers: result.headers, key: result.key, source: "store" }
    if (result) return { headers: result.headers, key: result.key, source: "oauth" }
  }

  /** Check for any configured environment variables for the provider and return the first one that is set. */
  async #fromEnv(env?: string[]): Promise<ApiKey | undefined> {
    for (const name of env ?? []) {
      const value = process.env[name]
      if (value) return { details: name, key: value, source: "env" }
    }
  }

  get logger(): Logger | undefined {
    return this.#opts.logger
  }

  get #secrets(): AuthSecrets {
    return this.#store?.$ ?? {}
  }

  get(name: string): AuthSecret | undefined {
    return this.#secrets[name]
  }

  /** List stored OAuth accounts for `providerId`. */
  listAccounts(providerId: string): OAuthAccountInfo[] {
    const secret = this.get(providerId)
    if (secret?.type !== "oauth") return []
    const { accounts, activeId } = normalizeOAuthAccounts(secret)
    const result: OAuthAccountInfo[] = []
    for (const a of accounts) {
      const info: OAuthAccountInfo = {
        active: a.id === activeId,
        id: a.id,
        label: deriveAccountLabel(a),
      }
      if (a.exhaustedUntil !== undefined) info.exhaustedUntil = a.exhaustedUntil
      result.push(info)
    }
    return result
  }

  /** Switch the active stored OAuth account for `providerId`. */
  async switchAccount(providerId: string, accountId: string): Promise<boolean> {
    if (!this.#store) return false
    const state = { switched: false }
    await this.#store.update((prev) => {
      const secret = prev?.[providerId]
      if (secret?.type !== "oauth") return
      const { accounts } = normalizeOAuthAccounts(secret)
      if (!accounts.some((a) => a.id === accountId)) return
      state.switched = true
      return {
        ...prev,
        [providerId]: composeOAuthSecret(accounts, accountId),
      }
    })
    if (state.switched) this.#lastUsedAccountId.delete(providerId)
    await this.#recordFileSig()
    return state.switched
  }

  /** Synchronous fast check: true when a locally stored alternate account exists. */
  canRotateOnQuota(provider: Pick<ModelProvider, "id">): boolean {
    if (provider.id !== "openai-chatgpt" && provider.id !== "openai-codex") return false
    const accounts = this.listAccounts(provider.id)
    if (accounts.length <= 1) return false
    const now = Date.now()
    return accounts.some((a) => !a.active && (!a.exhaustedUntil || a.exhaustedUntil <= now))
  }

  /**
   * Mark the account used by the failing request as quota-exhausted and switch
   * to the next healthy account. For `openai-codex`, falls back to an on-demand
   * `ccswap codex switch` and reloads `~/.codex/auth.json`.
   */
  async rotateAccountOnQuota(
    provider: Pick<ModelProvider, "id">,
    opts: { cooldownMs?: number; resetsAt?: number; triedIds?: Set<string> } = {}
  ): Promise<QuotaRotateResult> {
    if (!this.#store) return { switched: false }
    if (provider.id !== "openai-chatgpt" && provider.id !== "openai-codex") {
      return { switched: false }
    }
    const now = Date.now()
    const tried = opts.triedIds ?? new Set<string>()
    const exhaustedUntil =
      opts.resetsAt && opts.resetsAt > now
        ? opts.resetsAt
        : now + (opts.cooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS)

    const localSecret = this.get(provider.id)
    const localActiveId = localSecret?.type === "oauth" ? deriveAccountId(localSecret) : undefined
    const failedId = this.#lastUsedAccountId.get(provider.id) ?? localActiveId

    let rotated: QuotaRotateResult = { switched: false }

    await this.#store.update((prev) => {
      const secret = prev?.[provider.id]
      if (secret?.type !== "oauth") return
      const { accounts, activeId } = normalizeOAuthAccounts(secret)
      const targetFailedId =
        failedId && accounts.some((a) => a.id === failedId) ? failedId : activeId
      tried.add(targetFailedId)

      const updated: StoredOAuthAccount[] = []
      for (const a of accounts) {
        if (a.id !== targetFailedId) {
          updated.push(a)
          continue
        }
        const nextUntil =
          a.exhaustedUntil && a.exhaustedUntil > exhaustedUntil ? a.exhaustedUntil : exhaustedUntil
        updated.push({ ...a, exhaustedUntil: nextUntil })
      }

      // Another Zaly process may already have switched `auth.json` away from
      // `targetFailedId`. Adopt the newer healthy account without wrongly
      // marking it exhausted.
      const diskActive =
        activeId !== targetFailedId ? updated.find((a) => a.id === activeId) : undefined
      const candidate =
        diskActive &&
        !tried.has(diskActive.id) &&
        (!diskActive.exhaustedUntil || diskActive.exhaustedUntil <= now)
          ? diskActive
          : updated.find(
              (a) =>
                a.id !== targetFailedId &&
                !tried.has(a.id) &&
                (!a.exhaustedUntil || a.exhaustedUntil <= now)
            )
      if (!candidate) {
        return {
          ...prev,
          [provider.id]: composeOAuthSecret(updated, activeId),
        }
      }
      tried.add(candidate.id)
      rotated = {
        accountId: candidate.id,
        accountLabel: deriveAccountLabel(candidate),
        switched: true,
      }
      return {
        ...prev,
        [provider.id]: composeOAuthSecret(updated, candidate.id),
      }
    })
    if (rotated.switched) this.#lastUsedAccountId.delete(provider.id)
    await this.#recordFileSig()

    if (rotated.switched) return rotated

    if (provider.id === "openai-codex" && this.#opts.codexSwitcher !== false) {
      const switcher = this.#opts.codexSwitcher ?? switchCodexViaCcswap
      const res = await switcher({ now, triedIds: tried })
      if (res) {
        tried.add(res.accountId)
        await this.set(provider.id, res.secret)
        return {
          accountId: res.accountId,
          accountLabel: res.accountLabel,
          switched: true,
        }
      }
    }

    return { switched: false }
  }

  async set(name: string, secret: AuthSecret): Promise<void> {
    if (!this.#store) throw new Error("AuthManager is not configured with a JSON store")
    await this.#store.update((prev) => ({ ...prev, [name]: secret }))
    this.#lastUsedAccountId.delete(name)
    await this.#recordFileSig()
  }

  async delete(name: string): Promise<void> {
    if (!this.#store) throw new Error("AuthManager is not configured with a JSON store")
    await this.#store.delete(name)
    this.#lastUsedAccountId.delete(name)
    await this.#recordFileSig()
  }

  /** Resolve an ApiKey object, replacing env vars and executing bash commands if configured. */
  async #resolve(
    apiKey: ApiKey | undefined,
    id: string,
    inspect = false
  ): Promise<ApiKey | undefined> {
    if (!apiKey) return
    if (inspect && apiKey.key.trim().startsWith("!")) return apiKey
    const key = await this.resolve(apiKey.key, id)
    if (!key) return
    return { headers: apiKey.headers, key, source: apiKey.source }
  }

  /** Resolve a secret string, replacing env vars and executing bash commands if configured. */
  async resolve(secret: string, id: string): Promise<string | undefined> {
    try {
      const value = await resolveSecret(secret, { ...this.#opts, cache: this.#secretCache })
      if (!value) this.logger?.warn(`Empty configured credential for ${id}`)
      return value
    } catch (error) {
      if (!(error instanceof MissingEnvError)) throw error
      this.logger?.warn(`${id}: ${error.message}`)
    }
  }
}
