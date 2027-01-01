// Pure shared domain types for the WeChat bridge core (zero Orca plugin API imports).

export type BridgePhase =
  | 'disconnected'
  | 'qr_loading'
  | 'qr_waiting'
  | 'qr_scanned'
  | 'need_verifycode'
  | 'connected'
  | 'session_expired'
  | 'error'

export type BridgeEventKind = 'system' | 'inbound' | 'outbound' | 'command' | 'error'

export type BridgeEventLog = {
  id: string
  at: number
  kind: BridgeEventKind
  summary: string
}

export type BridgeAccountView = {
  botIdMasked: string
  userIdMasked: string
  baseUrl: string
}

export type BridgeQrView = {
  url: string
  ascii: string
  svgDataUri: string
  refreshes: number
}

export type OrcaBotSummary = {
  id: string
  name: string
  agent: string
  paused: boolean
  isRemote: boolean
  serverName: string | null
  chatCount: number
  hasHome: boolean
}

export type OrcaChatSummary = {
  id: string
  sessionId: string
  title: string
  home: boolean
  closed: boolean
  lastActivityAt: number | null
}

export type BridgeLockOwner = 'cli' | 'plugin'
export type BridgeLockOwnerState = BridgeLockOwner | 'none'

export type BridgeState = {
  phase: BridgePhase
  statusText: string
  running: boolean
  connected: boolean
  lockOwner: BridgeLockOwnerState
  lockPid: number | null
  hasContextToken: boolean
  orcaCliPath: string
  orcaAvailable: boolean | null
  account: BridgeAccountView | null
  qr: BridgeQrView | null
  verifyCodePrompt: string | null
  targetBot: string | null
  targetSessionId: string | null
  targetChatTitle: string | null
  bots: OrcaBotSummary[]
  chats: OrcaChatSummary[]
  lastError: string | null
  events: BridgeEventLog[]
}

export type BridgeSendTestResult = {
  ok: boolean
  message: string
  chunksSent?: number
  state: BridgeState
}
