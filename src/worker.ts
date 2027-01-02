// Phase 2 thin trusted-worker shell wrapping the pure BridgeEngine in src/core/.
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { BridgeEngine } from './core/bridge-engine.ts'
import { IlinkClient } from './core/ilink.ts'
import { OrcaCliClient } from './core/orca-client.ts'
import {
  DEFAULT_LOCK_FILE,
  DEFAULT_STATE_FILE,
  FileStorageAdapter,
  type StorageAdapter
} from './core/storage.ts'
import type { BridgeLockOwnerState, BridgeState } from './core/types.ts'

const STATUS_BAR_ITEM_ID = 'wechat-bridge-status'

export type WorkerTestDeps = {
  storage?: StorageAdapter
  lockFile?: string | null
  lockPid?: number
  isPidAlive?: (pid: number) => boolean
  ilink?: IlinkClient
  orcaCli?: OrcaCliClient
  backoffMs?: readonly number[]
  skipAutoTargetDiscovery?: boolean
}

let testDepsOverride: WorkerTestDeps | null = null

/** Test-only injection hook so unit tests can drive activate()/deactivate() in full isolation. */
export function __setWorkerDepsForTest(deps: WorkerTestDeps | null): void {
  testDepsOverride = deps
}

function createOrcaStorageAdapter(orca: OrcaWorkerApi): StorageAdapter {
  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      const val = await orca.storage.get(key)
      return val === null ? null : (val as T)
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      await orca.storage.set(key, value as JsonValue)
    },
    async delete(key: string): Promise<void> {
      await orca.storage.delete(key)
    }
  }
}

function updateStatusBar(orca: OrcaWorkerApi, state: BridgeState): void {
  if (!orca.host.has('statusBar.update')) return
  let text = 'WeChat'
  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
  if (state.phase === 'connected' && state.running) {
    text = 'WeChat 运行中'
    tone = 'success'
  } else if (state.lockOwner === 'cli') {
    text = 'WeChat CLI 运行中'
    tone = 'accent'
  } else if (state.phase === 'connected') {
    text = 'WeChat 已暂停'
    tone = 'neutral'
  } else if (
    state.phase === 'qr_loading' ||
    state.phase === 'qr_waiting' ||
    state.phase === 'qr_scanned'
  ) {
    text = 'WeChat 待扫码'
    tone = 'accent'
  } else if (state.phase === 'need_verifycode') {
    text = 'WeChat 需验证'
    tone = 'accent'
  } else if (state.phase === 'session_expired' || state.phase === 'error') {
    text = 'WeChat 异常'
    tone = 'danger'
  }
  void orca.host
    .call('statusBar.update', {
      id: STATUS_BAR_ITEM_ID,
      text,
      tone,
      tooltip: `WeChat Relay · ${state.statusText}`
    })
    .catch(() => {
      // Status bar update is best-effort.
    })
}

let activeEngine: BridgeEngine | null = null
let activeDisposables: Disposable[] = []

function disposeActiveHandlers(): void {
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // Ignore cleanup errors.
    }
  }
  activeDisposables = []
}

type CheckScenarioOverlay = Partial<BridgeState> & {
  lockOwner?: BridgeLockOwnerState
  lockPid?: number | null
}

function buildCheckStubClients(): { ilink: IlinkClient; orcaCli: OrcaCliClient } {
  const ilink = new IlinkClient(async () => new Response(JSON.stringify({ ret: 0 }), { status: 200 }))
  const orcaCli = new OrcaCliClient({
    orcaBin: '/Applications/Orca.app/Contents/Resources/bin/orca',
    runner: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
  })
  return { ilink, orcaCli }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeEngine) {
    await activeEngine.dispose()
    activeEngine = null
  }
  disposeActiveHandlers()

  const deps = testDepsOverride
  const isCheckMode = !deps && (await orca.storage.get('__checkMode')) === true

  let storage: StorageAdapter
  let ilink: IlinkClient | undefined
  let orcaCli: OrcaCliClient | undefined
  let skipDiscovery: boolean
  let lockConfig:
    | {
        owner: 'plugin'
        lockFile: string
        pid?: number
        isPidAlive?: (pid: number) => boolean
      }
    | undefined
  let simulatedLock: { owner: BridgeLockOwnerState; pid: number | null } | undefined
  let checkOverlay: CheckScenarioOverlay | null = null

  if (deps) {
    storage = deps.storage ?? createOrcaStorageAdapter(orca)
    ilink = deps.ilink
    orcaCli = deps.orcaCli
    skipDiscovery = Boolean(deps.skipAutoTargetDiscovery)
    if (deps.lockFile) {
      lockConfig = {
        owner: 'plugin',
        lockFile: deps.lockFile,
        pid: deps.lockPid,
        isPidAlive: deps.isPidAlive
      }
    }
  } else if (isCheckMode) {
    // Isolated scenario mode for `orca plugin check`: never touches ~/.my-wechat-bridge/ or live network.
    storage = createOrcaStorageAdapter(orca)
    const stubs = buildCheckStubClients()
    ilink = stubs.ilink
    orcaCli = stubs.orcaCli
    skipDiscovery = true
    const rawOverlay = await orca.storage.get('__checkState')
    if (rawOverlay && typeof rawOverlay === 'object' && !Array.isArray(rawOverlay)) {
      checkOverlay = rawOverlay as unknown as CheckScenarioOverlay
      if (checkOverlay.lockOwner) {
        simulatedLock = {
          owner: checkOverlay.lockOwner,
          pid: checkOverlay.lockPid ?? null
        }
      }
    }
  } else {
    // Production runtime: share ~/.my-wechat-bridge/state.json and bridge.lock with Phase 1 CLI.
    storage = new FileStorageAdapter(DEFAULT_STATE_FILE)
    lockConfig = {
      owner: 'plugin',
      lockFile: DEFAULT_LOCK_FILE
    }
    skipDiscovery = false
  }

  const resolveState = (base: BridgeState): BridgeState => {
    if (!checkOverlay) return base
    return {
      ...base,
      ...checkOverlay
    }
  }

  const engine = new BridgeEngine({
    storage,
    ilink,
    orcaCli,
    backoffMs: deps?.backoffMs,
    skipAutoTargetDiscovery: skipDiscovery,
    lock: lockConfig,
    simulatedLock,
    onLog: (entry) => {
      orca.log(`[${entry.kind}] ${entry.summary}`)
    },
    onStateChange: (state) => {
      const resolved = resolveState(state)
      updateStatusBar(orca, resolved)
      orca.panels.post('bridge.state.changed', resolved)
    }
  })
  activeEngine = engine

  activeDisposables = [
    orca.commands.register('wechat-bridge.open', () => engine.orcaCli.openRelayPanel()),

    orca.panels.handle('bridge.state', async () => {
      const current = resolveState(await engine.refreshExternalStatus())
      updateStatusBar(orca, current)
      if (current.bots.length === 0 && !skipDiscovery) {
        void engine.refreshTargets().catch(() => {
          // Non-blocking best-effort discovery.
        })
      }
      return current
    }),

    orca.panels.handle('bridge.qr.start', async () => {
      await engine.startQrLogin()
      return resolveState(engine.getState())
    }),

    orca.panels.handle('bridge.qr.cancel', async () => {
      engine.cancelQrLogin()
      return resolveState(engine.getState())
    }),

    orca.panels.handle('bridge.qr.verify', async ({ code }) => {
      engine.submitVerifyCode(code)
      return resolveState(engine.getState())
    }),

    orca.panels.handle('bridge.disconnect', async () => {
      await engine.disconnectAndClear()
      return resolveState(engine.getState())
    }),

    orca.panels.handle('bridge.start', async () => {
      await engine.resumeBridge()
      return resolveState(engine.getState())
    }),

    orca.panels.handle('bridge.stop', async () => {
      await engine.pauseBridge()
      return resolveState(engine.getState())
    }),

    orca.panels.handle('bridge.targets.refresh', async () => {
      await engine.refreshTargets()
      const current = resolveState(await engine.refreshExternalStatus())
      updateStatusBar(orca, current)
      return current
    }),

    orca.panels.handle('bridge.target.select', async ({ botName, sessionId }) => {
      await engine.selectTarget(botName, sessionId)
      return resolveState(engine.getState())
    }),

    orca.panels.handle('bridge.send.test', async ({ text }) => {
      const result = await engine.sendProactiveText(text)
      return {
        ...result,
        state: resolveState(engine.getState())
      }
    })
  ]

  await engine.init({ autoStartPolling: !isCheckMode, readOnly: isCheckMode })
}

export async function deactivate(): Promise<void> {
  disposeActiveHandlers()
  if (!activeEngine) return
  const engine = activeEngine
  activeEngine = null
  await engine.dispose()
}
