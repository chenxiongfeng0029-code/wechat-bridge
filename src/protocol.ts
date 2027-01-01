// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { BridgeSendTestResult, BridgeState } from './core/types.ts'

export type {
  BridgeAccountView,
  BridgeEventKind,
  BridgeEventLog,
  BridgeLockOwner,
  BridgeLockOwnerState,
  BridgePhase,
  BridgeQrView,
  BridgeSendTestResult,
  BridgeState,
  OrcaBotSummary,
  OrcaChatSummary
} from './core/types.ts'

declare module 'orca' {
  interface PluginRequests {
    'bridge.state': { output: BridgeState }
    'bridge.qr.start': { output: BridgeState }
    'bridge.qr.cancel': { output: BridgeState }
    'bridge.qr.verify': { input: { code: string }; output: BridgeState }
    'bridge.disconnect': { output: BridgeState }
    'bridge.start': { output: BridgeState }
    'bridge.stop': { output: BridgeState }
    'bridge.targets.refresh': { output: BridgeState }
    'bridge.target.select': {
      input: { botName: string; sessionId?: string }
      output: BridgeState
    }
    'bridge.send.test': { input: { text: string }; output: BridgeSendTestResult }
  }

  interface PluginPanelEvents {
    'bridge.state.changed': BridgeState
  }
}
