import type { ProductEvent } from '@deepseek-ai/dsh-client-product-analytics/types'
/** Native welcome operations using the shared Web authentication and RPC APIs. */

import { randomUUID } from 'node:crypto'
import type {
  MioAccountView, MioAgreement, MioPasswordLoginRequest, MioResetPasswordRequest, MioSmsCode,
  MioSmsCodeRequest, MioSmsLoginRequest,
} from '@deepseek-ai/dsh-mio-account/types'

/** Metadata needed before the native entry or workspace becomes visible. */
export interface WelcomeState {
  readonly loggedIn: boolean
  readonly localePreference: string | null
  /** Effective Host theme preference; absent or invalid optional theme settings use system appearance. */
  readonly themePreference: 'light' | 'dark' | 'system'
}

/** Narrow operations available to the native welcome flow. */
export interface DesktopWelcomeBackend {
  /** @returns the current Host policy; every read observes live configuration. */
  analyticsEnabled(): Promise<boolean>
  /** @param event - desktop-owned fields. @returns after local Host intake. */
  report(event: ProductEvent): Promise<void>
  /** @returns Configured-key presence and the shared language and theme preferences, without credential values. */
  read(): Promise<WelcomeState>
  /** @returns The saved UI language without account or provider requests. */
  readLocalePreference(): Promise<string | null>
  /** @returns current mioagent account state. */
  getState(): Promise<MioAccountView>
  /** @param request - SMS code request. @returns the issued code metadata. */
  sendSmsCode(request: MioSmsCodeRequest): Promise<MioSmsCode>
  /** @param request - SMS login request. @returns the account view after login. */
  loginWithSms(request: MioSmsLoginRequest): Promise<MioAccountView>
  /** @param request - password login request. @returns the account view after login. */
  loginWithPassword(request: MioPasswordLoginRequest): Promise<MioAccountView>
  /** @param request - password reset request. @returns after reset completes. */
  resetPassword(request: MioResetPasswordRequest): Promise<void>
  /** @returns the list of agreements the user must accept. */
  getAgreements(): Promise<readonly MioAgreement[]>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function list(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

/**
 * Connect the native HTTP client to the Desktop Host; every request sends the
 * parent-owned `cookie` explicitly and uses no cookie jar.
 * @param authenticatedUrl - URL supplied by the running Desktop Host.
 * @param cookie - Desktop-private authentication header for this owned Host.
 * @param send - Electron session fetch for Host requests.
 * @returns metadata reads and mioagent login operations over standard RPC.
 */
export async function connectDesktopWelcome(
  authenticatedUrl: string,
  cookie: string,
  send: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<DesktopWelcomeBackend> {
  const origin = new URL(authenticatedUrl).origin
  const authenticated = await send(authenticatedUrl, { headers: { cookie } })
  await authenticated.body?.cancel()
  if (!authenticated.ok) throw new Error('desktop welcome: Web authentication failed')
  const invoke = async (
    request: { namespace: string; method: string; args: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const rpcId = randomUUID()
    const method = `${request.namespace}/${request.method}`
    const response = await send(new URL(`/api/${method}`, origin).href, {
      method: 'POST', redirect: 'error', ...(signal === undefined ? {} : { signal }),
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: request.args } }),
    })
    if (!response.ok) throw new Error('desktop welcome: Web request failed')
    const envelope: unknown = await response.json()
    if (!record(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId
      || !record(envelope.result)) {
      throw new Error('desktop welcome: Web RPC failed')
    }
    if (envelope.result.ok !== true) {
      const failure = envelope.result.error
      throw new Error(record(failure) && typeof failure.message === 'string' && failure.message !== ''
        ? failure.message
        : 'desktop welcome: Web RPC failed')
    }
    return envelope.result.value
  }
  const settingsNamespaces = async (): Promise<unknown[]> => {
    const settings = await invoke({ namespace: 'settings', method: 'describe', args: {} })
    if (!record(settings) || !list(settings.namespaces)) throw new Error('desktop welcome: missing settings namespaces')
    return settings.namespaces
  }
  const localeOf = (namespaces: unknown[]): string | null => {
    const locale: unknown = namespaces.find((item: unknown) => record(item) && item.ns === 'locale')
    if (!record(locale) || !record(locale.value)
      || (locale.value.preference !== undefined && typeof locale.value.preference !== 'string')) {
      throw new Error('desktop welcome: invalid locale preference')
    }
    return locale.value.preference ?? null
  }
  const localePreference = async (): Promise<string | null> => localeOf(await settingsNamespaces())
  const themePreference = (namespaces: unknown[]): WelcomeState['themePreference'] => {
    const theme = namespaces.find(item => record(item) && item.ns === 'ui-theme')
    if (theme === undefined) return 'system'
    const preference = record(theme) && record(theme.value) ? theme.value.preference : undefined
    if (preference === 'light' || preference === 'dark' || preference === 'system') return preference
    console.warn('desktop appearance: invalid Host theme preference; using system appearance')
    return 'system'
  }
  const read = async (): Promise<WelcomeState> => {
    let loggedIn = false
    try {
      const state = await invoke({ namespace: 'mioAccount', method: 'getState', args: {} })
      if (record(state) && state.status === 'signed-in') loggedIn = true
    } catch {
      // The mioAccount Remote may not exist; treat as not logged in.
    }
    const namespaces = await settingsNamespaces()
    return {
      loggedIn,
      localePreference: localeOf(namespaces),
      themePreference: themePreference(namespaces),
    }
  }
  return {
    read,
    async analyticsEnabled() {
      const enabled = await invoke({ namespace: 'productAnalytics', method: 'enabled', args: {} }, AbortSignal.timeout(1000))
      if (typeof enabled !== 'boolean') throw new Error('desktop analytics: invalid collection policy')
      return enabled
    },
    async report(event) { await invoke({ namespace: 'productAnalytics', method: 'report', args: { event } }, AbortSignal.timeout(1000)) },
    readLocalePreference: localePreference,
    async getState() {
      const state = await invoke({ namespace: 'mioAccount', method: 'getState', args: {} })
      return state as MioAccountView
    },
    async sendSmsCode(request) {
      const result = await invoke({ namespace: 'mioAccount', method: 'sendSmsCode', args: { request } })
      return result as MioSmsCode
    },
    async loginWithSms(request) {
      const result = await invoke({ namespace: 'mioAccount', method: 'loginWithSms', args: { request } })
      return result as MioAccountView
    },
    async loginWithPassword(request) {
      const result = await invoke({ namespace: 'mioAccount', method: 'loginWithPassword', args: { request } })
      return result as MioAccountView
    },
    async resetPassword(request) {
      await invoke({ namespace: 'mioAccount', method: 'resetPassword', args: { request } })
    },
    async getAgreements() {
      const result = await invoke({ namespace: 'mioAccount', method: 'getAgreements', args: {} })
      return result as readonly MioAgreement[]
    },
  }
}
