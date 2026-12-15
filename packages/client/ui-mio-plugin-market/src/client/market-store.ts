/** Catalog state for the mioagent plugin market tab, plus the browser-local pin order it renders first. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { MioPluginListing } from '@deepseek-ai/dsh-mio-account/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { PluginTabInstall } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ChangeResult } from '@deepseek-ai/dsh-plugin-manager/types'
import { gt, valid } from 'semver'
import type {} from '@deepseek-ai/dsh-api-remotes/client'

/** Progress of an update-all run: plugins finished, and the one now being replaced. */
export interface MioUpdateAllProgress {
  readonly done: number
  readonly total: number
  readonly packageName: string
  readonly pluginName: string
}

/** The plugin that stopped an update-all run, and whether its refusal names a known reason. */
export interface MioUpdateAllError {
  readonly packageName: string
  readonly pluginName: string
  /** `restart-required` or `build-approval` when the refusal names one, else `failed`. */
  readonly kind: 'restart-required' | 'build-approval' | 'failed'
  /** The Host's diagnostic, when it gave one. */
  readonly reason: string
}

/** Catalog state shared by the tab's rows. */
export interface MioMarketState {
  /** `idle` until the tab first renders. */
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly items: readonly MioPluginListing[]
  /** Package names the profile currently declares as installed bundles. */
  readonly installed: readonly string[]
  /** Installed version per package name when the bundle reports one. */
  readonly installedVersions: Readonly<Record<string, string>>
  /** Registry version discovered for each installed package. */
  readonly latestVersions: Readonly<Record<string, string>>
  /** Package whose update removal is in flight. */
  readonly updating: string | null
  /** The last update refusal; `restart-required` is a marker the view localizes. */
  readonly updateError: string
  /** Update-all progress, or null when no run is in flight. */
  readonly updatingAll: MioUpdateAllProgress | null
  /** The plugin that stopped the last update-all run, or null. */
  readonly updateAllError: MioUpdateAllError | null
  /** How many plugins the last update-all run replaced with a change that waits for the next start; 0 when none. */
  readonly updateAllRestart: number
  /** The catalog read's failure. */
  readonly error: string
}

/** What the market tab receives through injection. */
export interface MioMarketFace {
  readonly hooks: {
    /** Catalog state, bound as `useMarket`. */
    readonly market: SnapshotStore<MioMarketState>
    /** Package names pinned to the top, in pin order, bound as `usePinned`. */
    readonly pinned: SnapshotStore<readonly string[]>
  }
  /** Read the catalog once the tab first renders. */
  readonly ensure: () => void
  /** Read the catalog again after a failure or a profile change. */
  readonly reload: () => void
  /** Remove an installed package and open the page's install dialog for its latest version. */
  readonly update: (item: MioPluginListing, install: (target: PluginTabInstall) => void) => void
  /** Replace every installed catalog plugin with a newer registry version, one at a time. */
  readonly updateAll: () => void
  /** Pin a package to the top of the list, or unpin it. */
  readonly togglePin: (packageName: string) => void
}

/**
 * The catalog in display order: pinned packages first, in the order they were
 * pinned, then every other package in the catalog's own order.
 * @param items - the catalog as the account returned it.
 * @param pinned - package names pinned in this browser, in pin order.
 * @returns the items to render, top to bottom.
 */
export function orderMarketItems(
  items: readonly MioPluginListing[], pinned: readonly string[],
): MioPluginListing[] {
  const rank = new Map(pinned.map((name, index) => [name, index]))
  return items
    .map((item, index) => ({ item, index, pin: rank.get(item.packageName) }))
    .sort((left, right) => {
      if (left.pin !== undefined && right.pin !== undefined) return left.pin - right.pin
      if (left.pin !== undefined) return -1
      if (right.pin !== undefined) return 1
      return left.index - right.index
    })
    .map(({ item }) => item)
}

const INITIAL: MioMarketState = {
  status: 'idle', items: [], installed: [], installedVersions: {}, latestVersions: {},
  updating: null, updateError: '', updatingAll: null, updateAllError: null, updateAllRestart: 0, error: '',
}

/**
 * Whether the registry version is a valid upgrade over the installed one.
 * @param installed - the installed version as the inventory reports it.
 * @param latest - the registry's newest version.
 * @returns whether an update should be offered.
 */
export function updateAvailable(installed: string | undefined, latest: string | undefined): boolean {
  if (installed === undefined || latest === undefined) return false
  return valid(installed) !== null && valid(latest) !== null && gt(latest, installed)
}

/** One installed catalog entry and the registry version that replaces it. */
export interface MioUpdateTarget {
  readonly item: MioPluginListing
  readonly installed: string
  readonly latest: string
}

/**
 * The installed catalog entries whose registry version is newer, in catalog order.
 * @param state - the market snapshot.
 * @returns the entries an update replaces, each with its installed and target versions.
 */
export function updatableItems(state: MioMarketState): MioUpdateTarget[] {
  const targets: MioUpdateTarget[] = []
  for (const item of state.items) {
    if (!state.installed.includes(item.packageName)) continue
    const installed = state.installedVersions[item.packageName]
    const latest = state.latestVersions[item.packageName]
    if (installed === undefined || latest === undefined || !updateAvailable(installed, latest)) continue
    targets.push({ item, installed, latest })
  }
  return targets
}

/**
 * Whether any installed catalog plugin has a newer registry version, which is
 * what the Plugins page tab marks with a dot.
 * @param state - the market snapshot.
 * @returns whether an installed catalog entry should be updated.
 */
export function hasUpdates(state: MioMarketState): boolean {
  return updatableItems(state).length > 0
}

/** Resolve installed package names and versions from the plugin manager's bundle projection. */
function installedOf(bundles: readonly {
  readonly name: string
  readonly installed: boolean
  readonly version?: string
}[]): { names: string[]; versions: Record<string, string> } {
  const names: string[] = []
  const versions: Record<string, string> = {}
  for (const bundle of bundles) {
    if (!bundle.installed) continue
    names.push(bundle.name)
    if (bundle.version !== undefined) versions[bundle.name] = bundle.version
  }
  return { names, versions }
}

/** The identity one catalog entry contributes to an update-all run's progress and refusal. */
function nameOf(item: MioPluginListing): Pick<MioUpdateAllProgress, 'packageName' | 'pluginName'> {
  return { packageName: item.packageName, pluginName: item.pluginName }
}

/**
 * Read why a replacement stopped: pending install scripts first, then a removal
 * that waits for a restart, else the Host's words.
 * @param result - the failed or removal-bound step.
 * @returns the refusal kind and reason the view shows.
 */
function refusalOf(result: ChangeResult): Pick<MioUpdateAllError, 'kind' | 'reason'> {
  if (result.pendingBuilds !== undefined && result.pendingBuilds.length > 0) {
    return { kind: 'build-approval', reason: result.error?.diagnostic ?? '' }
  }
  if (result.application === 'restart-required') return { kind: 'restart-required', reason: result.error?.diagnostic ?? '' }
  return { kind: 'failed', reason: result.error?.diagnostic ?? '' }
}

/** Owns catalog reads for one Client. */
export class MioMarketController {
  /** Shared catalog state published to the tab. */
  readonly store: SnapshotStore<MioMarketState> = createSnapshotStore(INITIAL)
  /** Package names pinned to the top, in pin order, kept in this browser. */
  readonly pinned: SnapshotStore<readonly string[]> = createSnapshotStore<readonly string[]>([], {
    persist: { name: 'dsh.mio-plugin-market.pinned' },
  })
  private disposed = false
  private generation = 0
  private checkGeneration = 0

  /** @param ctx - the plugin context whose account and plugin-manager Remotes answer. */
  constructor(private readonly ctx: ClientContext) {}

  /** Stop publishing late settlements. */
  dispose(): void {
    this.disposed = true
  }

  /**
   * Build the tab's injected face.
   * @returns the catalog and pin state sources and their actions.
   */
  face(): MioMarketFace {
    return {
      hooks: { market: this.store, pinned: this.pinned },
      ensure: () => { if (this.state().status === 'idle') void this.load() },
      reload: () => { void this.load() },
      update: (item, install) => { void this.update(item, install) },
      updateAll: () => { void this.updateAll() },
      togglePin: (packageName) => {
        const pinned = this.pinned.getSnapshot()
        this.pinned.set(pinned.includes(packageName)
          ? pinned.filter(name => name !== packageName)
          : [...pinned, packageName])
      },
    }
  }

  /** Re-read the catalog after a reconnect when the tab had already loaded it. */
  reset(): void {
    const active = this.state().status !== 'idle'
    this.generation++
    this.store.set(INITIAL)
    if (active) void this.load()
  }

  /** Refresh installed package names after an install, enable, or removal. */
  refreshInstalled(): void {
    void this.loadInstalled()
  }

  private state(): MioMarketState {
    return this.store.getSnapshot()
  }

  /** Whether an awaited step settled after disposal or after a reload replaced its generation. */
  private stale(generation: number): boolean {
    return this.disposed || generation !== this.generation
  }

  private patch(next: Partial<MioMarketState>): void {
    this.store.set({ ...this.state(), ...next })
  }

  private async load(): Promise<void> {
    const generation = ++this.generation
    this.patch({ status: 'loading', error: '', updateError: '', updateAllError: null, updateAllRestart: 0 })
    const [plugins, bundles] = await Promise.all([
      this.ctx.remote.mioAccount.listPlugins(),
      this.ctx.remote.pluginManager.listBundles({}),
    ])
    if (this.disposed || generation !== this.generation) return
    if (!plugins.ok) {
      this.patch({ status: 'error', error: plugins.error.message })
      return
    }
    if (!bundles.ok) {
      this.patch({ status: 'error', error: bundles.error.message })
      return
    }
    const installed = installedOf(bundles.value)
    this.patch({
      status: 'ready',
      items: plugins.value,
      installed: installed.names,
      installedVersions: installed.versions,
      error: '',
    })
    void this.checkUpdates(generation)
  }

  private async loadInstalled(): Promise<void> {
    const generation = this.generation
    const bundles = await this.ctx.remote.pluginManager.listBundles({})
    if (this.disposed || generation !== this.generation || !bundles.ok) return
    const installed = installedOf(bundles.value)
    this.patch({ installed: installed.names, installedVersions: installed.versions })
    void this.checkUpdates(generation)
  }

  /** Ask the registry for each installed package's current version. */
  private async checkUpdates(generation: number): Promise<void> {
    const state = this.state()
    if (state.status !== 'ready') return
    const targets = state.items.filter(item => state.installed.includes(item.packageName))
    if (targets.length === 0) {
      this.patch({ latestVersions: {} })
      return
    }
    const check = ++this.checkGeneration
    const results = await Promise.all(targets.map(async (item) => {
      try {
        return { name: item.packageName, result: await this.ctx.remote.pluginManager.inspect(item.packageName, { allowInstalled: true }) }
      } catch {
        return { name: item.packageName, result: undefined }
      }
    }))
    if (this.disposed || generation !== this.generation || check !== this.checkGeneration) return
    const latest: Record<string, string> = {}
    for (const { name, result } of results) {
      if (result?.ok === true && result.value.status === 'accepted' && result.value.version !== undefined) {
        latest[name] = result.value.version
      }
    }
    this.patch({ latestVersions: latest })
  }

  /** Uninstall one installed package, then hand the latest version to the page's install dialog. */
  private async update(item: MioPluginListing, install: (target: PluginTabInstall) => void): Promise<void> {
    const latest = this.state().latestVersions[item.packageName]
    if (latest === undefined || this.state().updating !== null || this.state().updatingAll !== null) return
    this.patch({ updating: item.packageName, updateError: '', updateAllError: null, updateAllRestart: 0 })
    try {
      const removed = await this.ctx.remote.pluginManager.removeBundle(item.packageName)
      if (this.disposed) return
      if (!removed.ok) {
        this.patch({ updateError: removed.error.message })
        return
      }
      if (removed.value.application === 'failed' || removed.value.error !== undefined) {
        this.patch({ updateError: removed.value.error?.diagnostic ?? 'update-failed' })
        return
      }
      if (removed.value.application === 'restart-required') {
        this.patch({ updateError: 'restart-required' })
        return
      }
      // Pin the discovered version: a bare name would match the page's still-listed installed row and reopen the
      // dialog at a refusal instead of starting the reinstall.
      install({ spec: `${item.packageName}@${latest}`, title: item.pluginName, version: latest })
      this.refreshInstalled()
    } catch (error) {
      if (!this.disposed) {
        this.patch({ updateError: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (!this.disposed) this.patch({ updating: null })
    }
  }

  /**
   * Replace every installed catalog plugin whose registry version is newer, one
   * at a time, through the Host's checked update that restores the installed
   * version when a replacement fails. A stopped replacement ends the run before
   * the next plugin starts; one that waits for the next start lets it continue.
   */
  private async updateAll(): Promise<void> {
    const state = this.state()
    if (this.disposed || state.updatingAll !== null || state.updating !== null) return
    const targets = updatableItems(state)
    if (targets.length === 0) return
    const generation = this.generation
    let done = 0
    let restart = 0
    const inFlight = (done: number, item: MioPluginListing): MioUpdateAllProgress =>
      ({ done, total: targets.length, ...nameOf(item) })
    this.patch({ updateAllError: null, updateAllRestart: 0, updateError: '' })
    for (const { item, latest } of targets) {
      this.patch({ updatingAll: inFlight(done, item) })
      try {
        // The Gateway validates the descriptor's argument count, so the optional options parameter is still passed.
        const answer = await this.ctx.remote.pluginManager.updateBundle(item.packageName, latest, undefined)
        if (this.stale(generation)) return
        if (!answer.ok) {
          this.patch({
            updatingAll: null, updateAllError: { ...nameOf(item), kind: 'failed', reason: answer.error.message },
            updateAllRestart: restart,
          })
          this.refreshInstalled()
          return
        }
        const { step, result } = answer.value
        const stopped = result.application === 'failed' || result.application === 'cancelled'
          || (result.application === 'restart-required' && step === 'remove')
        if (stopped) {
          this.patch({
            updatingAll: null, updateAllError: { ...nameOf(item), ...refusalOf(result) }, updateAllRestart: restart,
          })
          this.refreshInstalled()
          return
        }
        if (result.application === 'restart-required') restart++
        done++
        this.patch({ installedVersions: { ...this.state().installedVersions, [item.packageName]: latest } })
      } catch (error) {
        if (this.stale(generation)) return
        this.patch({
          updatingAll: null,
          updateAllError: {
            ...nameOf(item), kind: 'failed', reason: error instanceof Error ? error.message : String(error),
          },
          updateAllRestart: restart,
        })
        this.refreshInstalled()
        return
      }
    }
    this.patch({ updatingAll: null, updateAllRestart: restart })
    this.refreshInstalled()
  }
}
