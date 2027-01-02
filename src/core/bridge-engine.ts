// Pure WeChat <-> Orca bridge orchestration engine (zero Orca plugin API imports).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CDN_BASE_URL,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  IlinkClient,
  QrLoginSession,
  RETRY_BACKOFF_MS,
  SESSION_EXPIRED_CODE,
  SUPPORTED_IMAGE_EXTENSIONS,
  extractInboundMessage,
  maskId,
  sanitizeError,
  sleepAbortable,
  validateIlinkBaseUrl,
  type IlinkCredentials,
  type IlinkMessage
} from './ilink.ts'
import {
  OrcaCliClient,
  SessionQueue,
  handleBuiltinCommand,
  isHomeChat,
  pickHomeOrFirstChat,
  type SendAndWaitResult
} from './orca-client.ts'
import {
  SYNC_WINDOW,
  cleanReply,
  planSync,
  rememberPhoneTurn,
  settledMessages,
  type SessionCursor
} from './session-sync.ts'
import { renderQrPng } from './qr-png.ts'
import { generateQrCode, renderQrUnicode } from './qr.ts'
import {
  DEFAULT_INBOX_DIR,
  LAST_CONTEXT_TOKEN_KEY,
  acquireBridgeLock,
  formatLockConflictMessage,
  getLastContextToken,
  inspectBridgeLock,
  releaseBridgeLock,
  saveLastContextToken,
  writePrivateBinaryAtomic,
  type BridgeLockInfo,
  type StorageAdapter
} from './storage.ts'
import type {
  BridgeEventKind,
  BridgeEventLog,
  BridgeLockOwner,
  BridgeLockOwnerState,
  BridgePhase,
  BridgeQrView,
  BridgeState,
  OrcaBotSummary,
  OrcaChatSummary
} from './types.ts'

export const STORAGE_KEYS = {
  botToken: 'bot_token',
  botId: 'ilink_bot_id',
  baseUrl: 'baseurl',
  userId: 'ilink_user_id',
  lastContextToken: LAST_CONTEXT_TOKEN_KEY,
  cursor: 'get_updates_buf',
  sessionSync: 'sessionSync',
  targetBot: 'targetBot',
  targetSessionId: 'targetSessionId',
  targetChatTitle: 'targetChatTitle',
  seenMessageIds: 'seenMessageIds',
  autostart: 'autostart'
} as const

export const MAX_SEEN_IDS = 200
export const MAX_EVENT_LOGS = 20
export const STILL_WAITING_TEXT = '⏳ 正在处理中，请稍候…'

export function buildInboundImagePrompt(
  savedPaths: readonly string[],
  captionText?: string
): string {
  const headerLines = savedPaths.map((p) => `[微信发来图片：${p}]`)
  const instruction =
    '请用 read_file 读取上述本地图片文件后回复用户。（如需向微信回传本地图片，可在回复中附上 [WX_IMAGE:/绝对路径/xxx.png]）'
  const parts = [...headerLines, instruction]
  const trimmedCaption = (captionText ?? '').trim()
  if (trimmedCaption) {
    parts.push(trimmedCaption)
  }
  return parts.join('\n')
}

function defaultIsExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function normalizeLocalImagePath(rawTarget: string): string | null {
  const trimmed = rawTarget.trim().replace(/^<|>$/g, '')
  if (!trimmed) return null

  let candidate: string
  if (trimmed.startsWith('file://')) {
    try {
      candidate = fileURLToPath(trimmed)
    } catch {
      return null
    }
  } else if (path.isAbsolute(trimmed)) {
    candidate = trimmed
  } else {
    return null
  }

  const ext = path.extname(candidate).toLowerCase()
  if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
    return null
  }
  return candidate
}

/**
 * Extract outbound local image paths from Bot replies:
 * - `[WX_IMAGE:/abs/path/to/image.png]` (always stripped from outbound text)
 * - Markdown images pointing to existing local image files:
 *   `![alt](/abs/path/to/image.png)` or `![alt](file:///abs/path/to/image.png)`
 */
export function extractOutboundImages(
  replyText: string,
  options?: { isExistingFile?: (filePath: string) => boolean }
): { text: string; imagePaths: string[]; missingPaths: string[] } {
  const isExistingFile = options?.isExistingFile ?? defaultIsExistingFile
  const imagePaths: string[] = []
  const missingPaths: string[] = []
  const seen = new Set<string>()

  const pushIfValid = (localPath: string): boolean => {
    if (!isExistingFile(localPath)) {
      missingPaths.push(localPath)
      return false
    }
    if (!seen.has(localPath)) {
      seen.add(localPath)
      imagePaths.push(localPath)
    }
    return true
  }

  // Single-pass scan preserves document order across `[WX_IMAGE:...]` and local Markdown images.
  let cleaned = replyText.replace(
    /\[WX_IMAGE:([^\]]+)\]|!\[[^\]]*\]\(([^)\r\n]+)\)/g,
    (fullMatch, wxPath: string | undefined, mdTarget: string | undefined) => {
      if (wxPath !== undefined) {
        const normalized = normalizeLocalImagePath(wxPath)
        if (normalized) {
          pushIfValid(normalized)
        } else if (wxPath.trim()) {
          missingPaths.push(wxPath.trim())
        }
        return ''
      }
      if (mdTarget !== undefined) {
        const normalized = normalizeLocalImagePath(mdTarget)
        if (!normalized) return fullMatch
        if (pushIfValid(normalized)) {
          return ''
        }
        return fullMatch
      }
      return fullMatch
    }
  )

  cleaned = cleaned
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { text: cleaned, imagePaths, missingPaths }
}

export type BridgeLockController = {
  owner: BridgeLockOwner
  lockFile: string
  pid?: number
  isPidAlive?: (pid: number) => boolean
}

export type BridgeEngineOptions = {
  storage: StorageAdapter
  ilink?: IlinkClient
  orcaCli?: OrcaCliClient
  inboxDir?: string
  cdnBaseUrl?: string
  backoffMs?: readonly number[]
  skipAutoTargetDiscovery?: boolean
  lock?: BridgeLockController
  simulatedLock?: { owner: BridgeLockOwnerState; pid: number | null }
  onLog?: (entry: BridgeEventLog) => void
  onStateChange?: (state: BridgeState) => void
}

export class BridgeEngine {
  readonly storage: StorageAdapter
  readonly ilink: IlinkClient
  readonly orcaCli: OrcaCliClient
  private readonly inboxDir: string
  private readonly cdnBaseUrl: string
  private readonly backoffMs: readonly number[]
  private readonly skipAutoTargetDiscovery: boolean
  private readonly lockConfig?: BridgeLockController
  private readonly simulatedLock?: { owner: BridgeLockOwnerState; pid: number | null }
  private readonly onLog?: (entry: BridgeEventLog) => void
  private readonly onStateChange?: (state: BridgeState) => void
  private readonly inboundQueue = new SessionQueue()
  private readonly sessionQueue = new SessionQueue()
  private syncAbort = new AbortController()
  private syncTimer?: ReturnType<typeof setTimeout>
  private initialSync?: Promise<void>
  private pendingQuestion?: string
  private missingTokenReported = false
  private syncFailed = false

  private creds: IlinkCredentials | null = null
  private cursor = ''
  private hasContextToken = false
  private ownsLock = false
  private seenIds: string[] = []
  private seenSet = new Set<string>()
  private events: BridgeEventLog[] = []
  private eventSeq = 0

  private phase: BridgePhase = 'disconnected'
  private statusText = '未连接'
  private running = false
  private qrView: BridgeQrView | null = null
  private verifyCodePrompt: string | null = null
  private lastError: string | null = null

  private orcaAvailable: boolean | null = null
  private targetBot: string | null = null
  private targetSessionId: string | null = null
  private targetChatTitle: string | null = null
  private bots: OrcaBotSummary[] = []
  private chats: OrcaChatSummary[] = []

  private replacingExpiredSession = false
  private qrSession: QrLoginSession | null = null
  private pollAbort: AbortController | null = null
  private pollGeneration = 0
  private disposed = false

  constructor(options: BridgeEngineOptions) {
    this.storage = options.storage
    this.ilink = options.ilink ?? new IlinkClient()
    this.orcaCli = options.orcaCli ?? new OrcaCliClient()
    this.inboxDir = options.inboxDir ?? DEFAULT_INBOX_DIR
    this.cdnBaseUrl = options.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL
    this.backoffMs = options.backoffMs ?? RETRY_BACKOFF_MS
    this.skipAutoTargetDiscovery = Boolean(options.skipAutoTargetDiscovery)
    this.lockConfig = options.lock
    this.simulatedLock = options.simulatedLock
    this.onLog = options.onLog
    this.onStateChange = options.onStateChange
  }

  getCredentials(): IlinkCredentials | null {
    return this.creds
  }

  private getLockSnapshot(cleanStale = false): { owner: BridgeLockOwnerState; pid: number | null } {
    if (this.simulatedLock) {
      return { owner: this.simulatedLock.owner, pid: this.simulatedLock.pid }
    }
    if (!this.lockConfig) {
      return { owner: 'none', pid: null }
    }
    const info = inspectBridgeLock({
      lockFile: this.lockConfig.lockFile,
      isPidAlive: this.lockConfig.isPidAlive,
      cleanStale
    })
    return { owner: info.owner, pid: info.pid }
  }

  private getExternalLockHolder(cleanStale = true): BridgeLockInfo | null {
    const requester = this.lockConfig?.owner ?? 'plugin'
    const myPid = this.lockConfig?.pid ?? process.pid

    if (this.simulatedLock) {
      if (
        this.simulatedLock.owner !== 'none' &&
        this.simulatedLock.pid !== null &&
        !(this.simulatedLock.owner === requester && this.simulatedLock.pid === myPid)
      ) {
        return {
          owner: this.simulatedLock.owner,
          pid: this.simulatedLock.pid,
          startedAt: 0
        }
      }
      return null
    }

    if (!this.lockConfig) return null
    const info = inspectBridgeLock({
      lockFile: this.lockConfig.lockFile,
      isPidAlive: this.lockConfig.isPidAlive,
      cleanStale
    })
    if (!info.locked || info.owner === 'none' || info.pid === null) return null
    if (info.owner === this.lockConfig.owner && info.pid === myPid) return null
    return {
      owner: info.owner,
      pid: info.pid,
      startedAt: info.startedAt ?? 0
    }
  }

  private releaseOwnedLock(): void {
    if (!this.ownsLock || !this.lockConfig) return
    this.ownsLock = false
    try {
      releaseBridgeLock(this.lockConfig.pid ?? process.pid, {
        lockFile: this.lockConfig.lockFile,
        owner: this.lockConfig.owner
      })
    } catch {
      // Best-effort release on shutdown.
    }
  }

  getState(): BridgeState {
    const lock = this.getLockSnapshot(false)
    return {
      phase: this.phase,
      statusText: this.statusText,
      running: this.running,
      connected: this.creds !== null && this.phase === 'connected',
      lockOwner: lock.owner,
      lockPid: lock.pid,
      hasContextToken: this.hasContextToken,
      orcaAvailable: this.orcaAvailable,
      orcaCliPath: this.orcaCli.command,
      account: this.creds
        ? {
            botIdMasked: maskId(this.creds.ilink_bot_id),
            userIdMasked: maskId(this.creds.ilink_user_id),
            baseUrl: this.creds.baseurl
          }
        : null,
      qr: this.qrView,
      verifyCodePrompt: this.verifyCodePrompt,
      targetBot: this.targetBot,
      targetSessionId: this.targetSessionId,
      targetChatTitle: this.targetChatTitle,
      bots: this.bots,
      chats: this.chats,
      lastError: this.lastError,
      events: this.events
    }
  }

  private pushEvent(kind: BridgeEventKind, summary: string): void {
    const entry: BridgeEventLog = {
      id: `evt-${Date.now()}-${++this.eventSeq}`,
      at: Date.now(),
      kind,
      summary
    }
    this.events = [entry, ...this.events].slice(0, MAX_EVENT_LOGS)
    this.onLog?.(entry)
  }

  private emitState(): void {
    if (this.disposed) return
    this.onStateChange?.(this.getState())
  }

  private async readString(key: string): Promise<string | null> {
    const value = await this.storage.get<unknown>(key)
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
  }

  async init(options?: { autoStartPolling?: boolean; readOnly?: boolean }): Promise<void> {
    const autoStartPolling = options?.autoStartPolling ?? true
    const externalHolder = this.getExternalLockHolder(true)
    const readOnly = (options?.readOnly ?? false) || externalHolder !== null

    const [
      botToken,
      botId,
      rawBaseUrl,
      userId,
      lastContextToken,
      cursor,
      targetBot,
      targetSessionId,
      targetChatTitle,
      seenRaw,
      autostartRaw
    ] = await Promise.all([
      this.readString(STORAGE_KEYS.botToken),
      this.readString(STORAGE_KEYS.botId),
      this.readString(STORAGE_KEYS.baseUrl),
      this.readString(STORAGE_KEYS.userId),
      getLastContextToken(this.storage),
      this.readString(STORAGE_KEYS.cursor),
      this.readString(STORAGE_KEYS.targetBot),
      this.readString(STORAGE_KEYS.targetSessionId),
      this.readString(STORAGE_KEYS.targetChatTitle),
      this.storage.get<unknown>(STORAGE_KEYS.seenMessageIds),
      this.storage.get<unknown>(STORAGE_KEYS.autostart)
    ])

    this.hasContextToken = Boolean(lastContextToken)
    this.cursor = cursor ?? ''
    this.targetBot = targetBot
    this.targetSessionId = targetSessionId
    this.targetChatTitle = targetChatTitle

    if (Array.isArray(seenRaw)) {
      const normalized = seenRaw
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .slice(-MAX_SEEN_IDS)
      this.seenIds = normalized
      this.seenSet = new Set(normalized)
    }

    if (botToken && botId && rawBaseUrl && userId) {
      try {
        const baseurl = validateIlinkBaseUrl(rawBaseUrl)
        this.creds = {
          bot_token: botToken,
          ilink_bot_id: botId,
          baseurl,
          ilink_user_id: userId
        }
        this.phase = 'connected'
        if (externalHolder) {
          const holderLabel = externalHolder.owner === 'cli' ? '外部 CLI' : '其他插件实例'
          this.statusText = `${holderLabel}正在运行（PID ${externalHolder.pid}），当前保持只读待命`
          this.pushEvent(
            'system',
            `检测到${holderLabel}正在运行（PID ${externalHolder.pid}），保持只读待命`
          )
        } else {
          this.statusText =
            autoStartPolling && autostartRaw !== false ? '已连接，正在恢复轮询' : '已连接（待启动）'
          this.pushEvent('system', '已加载凭据')
          if (autoStartPolling && autostartRaw !== false && !readOnly) {
            this.startPollingLoop()
            await this.initialSync
          }
        }
      } catch (err) {
        this.phase = 'error'
        this.lastError = sanitizeError(err)
        this.statusText = '本地保存的服务端地址未通过安全校验，请重新扫码'
        this.pushEvent('error', this.statusText)
      }
    } else if (externalHolder) {
      const holderLabel = externalHolder.owner === 'cli' ? '外部 CLI' : '其他插件实例'
      this.statusText = `${holderLabel}正在运行（PID ${externalHolder.pid}），尚未绑定微信`
      this.pushEvent('system', `检测到${holderLabel}正在运行（PID ${externalHolder.pid}）`)
    }

    if ((!this.targetBot || !this.targetSessionId) && !this.skipAutoTargetDiscovery) {
      try {
        await this.refreshTargets(undefined, { persist: !readOnly })
      } catch {
        // Best-effort discovery.
      }
    }

    this.emitState()
  }

  /**
   * Re-check external lock and shared storage (context token / credentials) without starting polling.
   * Useful when an external CLI starts, stops, or updates `~/.my-wechat-bridge/state.json`.
   */
  async refreshExternalStatus(): Promise<BridgeState> {
    const prevContext = this.hasContextToken
    const prevStatus = this.statusText
    const prevPhase = this.phase
    const prevErr = this.lastError

    const token = await getLastContextToken(this.storage)
    this.hasContextToken = Boolean(token)

    if (!this.running && !this.qrSession) {
      const [botToken, botId, rawBaseUrl, userId] = await Promise.all([
        this.readString(STORAGE_KEYS.botToken),
        this.readString(STORAGE_KEYS.botId),
        this.readString(STORAGE_KEYS.baseUrl),
        this.readString(STORAGE_KEYS.userId)
      ])

      if (botToken && botId && rawBaseUrl && userId) {
        try {
          const baseurl = validateIlinkBaseUrl(rawBaseUrl)
          this.creds = {
            bot_token: botToken,
            ilink_bot_id: botId,
            baseurl,
            ilink_user_id: userId
          }
          if (this.phase === 'disconnected') {
            this.phase = 'connected'
          }
        } catch {
          // Keep existing phase if URL fails validation.
        }
      } else if (this.creds && this.phase !== 'session_expired') {
        this.creds = null
        this.phase = 'disconnected'
      }

      const externalHolder = this.getExternalLockHolder(true)
      if (externalHolder) {
        const holderLabel = externalHolder.owner === 'cli' ? '外部 CLI' : '其他插件实例'
        this.statusText = this.creds
          ? `${holderLabel}正在运行（PID ${externalHolder.pid}），当前保持只读待命`
          : `${holderLabel}正在运行（PID ${externalHolder.pid}），尚未绑定微信`
      } else if (this.phase === 'connected' && !this.running) {
        if (this.statusText.includes('正在运行（PID')) {
          this.statusText = '已连接（待启动）'
        }
        if (this.lastError?.includes('正在运行（PID')) {
          this.lastError = null
        }
      } else if (this.phase === 'disconnected' && this.statusText.includes('正在运行（PID')) {
        this.statusText = '未连接'
        if (this.lastError?.includes('正在运行（PID')) {
          this.lastError = null
        }
      }
    }

    if (
      prevContext !== this.hasContextToken ||
      prevStatus !== this.statusText ||
      prevPhase !== this.phase ||
      prevErr !== this.lastError
    ) {
      this.emitState()
    }
    return this.getState()
  }

  /**
   * Send a proactive plain-text message to the bound owner reusing `lastContextToken`.
   */
  async sendProactiveText(
    rawText: string
  ): Promise<{ ok: boolean; message: string; chunksSent?: number }> {
    const text = typeof rawText === 'string' ? rawText.trim() : ''
    if (!text) {
      return { ok: false, message: '请输入要发送到微信的内容' }
    }
    if (!this.creds || this.phase !== 'connected') {
      return { ok: false, message: '尚未绑定微信账号，请先扫码登录' }
    }

    const contextToken = await getLastContextToken(this.storage)
    this.hasContextToken = Boolean(contextToken)
    if (!contextToken) {
      this.emitState()
      return {
        ok: false,
        message: '缺少会话令牌（lastContextToken），请先在手机微信给机器人发一句话后再试'
      }
    }

    try {
      const sent = await this.ilink.sendTextMessage(this.creds, {
        toUserId: this.creds.ilink_user_id,
        text,
        contextToken
      })
      const charCount = Array.from(text).length
      this.pushEvent('outbound', `已主动推送测试消息（${charCount} 字，分 ${sent.chunksSent} 段）`)
      this.emitState()
      return {
        ok: true,
        message: `已发送到主人微信（分 ${sent.chunksSent} 段）`,
        chunksSent: sent.chunksSent
      }
    } catch (err) {
      const clean = sanitizeError(err, [this.creds.bot_token, contextToken])
      this.pushEvent('error', `主动推送测试失败：${clean}`)
      this.emitState()
      return { ok: false, message: `发送失败：${clean}` }
    }
  }

  async refreshTargets(preferredBotName?: string, options?: { persist?: boolean }): Promise<void> {
    const persist = (options?.persist ?? true) && !this.getExternalLockHolder(false)
    const requested = preferredBotName ?? this.targetBot
    try {
      this.bots = await this.orcaCli.listBots()
      this.orcaAvailable = true
      const candidates = this.bots.filter(
        (b) => !b.isRemote && !b.paused && (!requested || b.name === requested)
      )
      // Never silently move a saved route to another Bot or a different chat.
      this.chats = []
      for (const bot of candidates) {
        const chats = (await this.orcaCli.listChats(bot.name)).filter((c) => !c.closed)
        if (!chats.length) continue
        this.chats = chats
        if (!preferredBotName && this.targetBot && this.targetSessionId) {
          const existing = chats.find((c) => c.sessionId === this.targetSessionId)
          if (existing) this.targetChatTitle = existing.title
          break
        }
        const chosen = pickHomeOrFirstChat(chats)!
        await this.bindTarget(bot.name, chosen, persist && !this.getExternalLockHolder(false))
        break
      }
    } catch (error) {
      this.orcaAvailable = false
      throw error
    } finally {
      this.emitState()
    }
  }

  async selectTarget(
    botName: string,
    sessionId?: string
  ): Promise<{ botName: string; chatTitle: string; isHome: boolean }> {
    if (this.getExternalLockHolder(false)) throw new Error('桥接由其他进程托管')
    const bots = await this.orcaCli.listBots()
    if (!bots.some((b) => b.name === botName && !b.isRemote && !b.paused)) {
      throw new Error('请选择可用的本地 Bot')
    }
    const chats = (await this.orcaCli.listChats(botName)).filter((c) => !c.closed)
    const picked = sessionId
      ? chats.find((c) => c.sessionId === sessionId || c.id === sessionId)
      : pickHomeOrFirstChat(chats)
    if (!picked) throw new Error('没有可用会话，请刷新后重试')
    if (this.getExternalLockHolder(false)) throw new Error('桥接由其他进程托管')
    this.bots = bots
    this.chats = chats
    this.orcaAvailable = true
    await this.bindTarget(botName, picked, true)

    const home = isHomeChat(picked)
    this.pushEvent('system', '目标已切换')
    this.emitState()

    return {
      botName,
      chatTitle: this.targetChatTitle ?? '默认会话',
      isHome: home
    }
  }

  private async bindTarget(bot: string, chat: OrcaChatSummary, persist: boolean): Promise<void> {
    const changed = this.targetSessionId !== chat.sessionId
    this.targetBot = bot
    this.targetSessionId = chat.sessionId
    this.targetChatTitle = chat.title
    if (!persist) return
    if (changed) {
      this.resetSync()
      await this.storage.delete(STORAGE_KEYS.sessionSync)
    }
    await this.persistTarget()
    if (changed && this.running) await this.scheduleSessionSync()
  }

  private resetSync(): void {
    clearTimeout(this.syncTimer)
    this.syncAbort.abort()
    this.syncAbort = new AbortController()
    this.pendingQuestion = undefined
    this.missingTokenReported = false
    this.syncFailed = false
  }

  private async scheduleSessionSync(): Promise<void> {
    if (!this.running || !this.targetSessionId) return
    const signal = this.syncAbort.signal
    await this.syncBoundSession()
    if (!signal.aborted) {
      this.syncTimer = setTimeout(() => void this.scheduleSessionSync(), 3000)
    }
  }

  async syncBoundSession(): Promise<void> {
    const sid = this.targetSessionId
    if (!this.running || !sid) return
    const signal = this.syncAbort.signal
    await this.sessionQueue.enqueue(sid, () => this.checkSession(sid, signal))
  }

  // The caller holds sessionQueue through both WeChat delivery and checkpointing.
  private async checkSession(
    sid: string,
    signal: AbortSignal,
    phone?: { prompt: string; reply?: string }
  ): Promise<void> {
    const creds = this.creds
    if (!creds || !this.running || signal.aborted || this.targetSessionId !== sid) return
    try {
      const saved = await this.storage.get<SessionCursor>(STORAGE_KEYS.sessionSync)
      signal.throwIfAborted()
      if (phone && saved?.sessionId === sid) {
        // Persist first so a failed/stale CLI read (even followed by a restart)
        // cannot cause the phone prompt or the delivered answer to be echoed.
        rememberPhoneTurn(saved, phone.prompt, phone.reply)
        await this.storage.set(STORAGE_KEYS.sessionSync, saved)
      }
      const read = await this.orcaCli.readTranscriptWithState(sid, SYNC_WINDOW)
      signal.throwIfAborted()
      // Unknown state is not proof of completion. A transient empty read
      // must not erase an existing anchor and replay the next full window.
      if ((!read.state && read.entries.length) || (!read.entries.length && saved)) return
      const { messages, pending } = settledMessages(read, this.pendingQuestion)
      const { deliveries, cursor } = planSync(sid, saved, messages)
      const token = await getLastContextToken(this.storage)
      signal.throwIfAborted()
      this.hasContextToken = Boolean(token)
      if (!token && !this.missingTokenReported) {
        this.missingTokenReported = true
        this.pushEvent('system', '请先在微信发一条消息以接收会话同步')
        this.emitState()
      }
      if (token) {
        this.missingTokenReported = false
        for (const item of deliveries) {
          signal.throwIfAborted()
          if (item.role === 'user') {
            // A desktop question is untrusted text, never an image upload instruction.
            await this.ilink.sendTextMessage(
              creds,
              {
                toUserId: creds.ilink_user_id,
                text: item.text,
                contextToken: token
              },
              signal
            )
          } else {
            await this.sendReply(creds, item.text, token, signal)
          }
          signal.throwIfAborted()
          await this.storage.set(STORAGE_KEYS.sessionSync, item.cursor)
        }
      }
      const last = token && deliveries.length ? deliveries[deliveries.length - 1].cursor : saved
      if (JSON.stringify(last) !== JSON.stringify(cursor)) {
        signal.throwIfAborted()
        await this.storage.set(STORAGE_KEYS.sessionSync, cursor)
      }
      signal.throwIfAborted()
      this.pendingQuestion = pending
      this.syncFailed = false
    } catch {
      if (signal.aborted || this.syncFailed) return
      this.syncFailed = true
      this.pushEvent('error', '会话同步暂时失败，将自动重试')
      this.emitState()
    }
  }

  private async persistTarget(): Promise<void> {
    if (this.targetBot) {
      await this.storage.set(STORAGE_KEYS.targetBot, this.targetBot)
    }
    if (this.targetSessionId) {
      await this.storage.set(STORAGE_KEYS.targetSessionId, this.targetSessionId)
    }
    if (this.targetChatTitle) {
      await this.storage.set(STORAGE_KEYS.targetChatTitle, this.targetChatTitle)
    }
  }

  async startQrLogin(): Promise<void> {
    const externalHolder = this.getExternalLockHolder(true)
    if (externalHolder) {
      const requester = this.lockConfig?.owner ?? 'plugin'
      const msg = formatLockConflictMessage(externalHolder, requester)
      this.statusText = msg
      this.lastError = msg
      this.pushEvent('system', msg)
      this.emitState()
      return
    }

    this.cancelQrSessionInternal()
    await this.stopPollingLoop(false)

    this.replacingExpiredSession ||= this.phase === 'session_expired'
    this.phase = 'qr_loading'
    this.statusText = '正在向腾讯官方 iLink 获取绑定二维码'
    this.qrView = null
    this.verifyCodePrompt = null
    this.lastError = null
    this.pushEvent('system', '开始申请微信绑定二维码')
    this.emitState()

    const session = new QrLoginSession(this.ilink, {
      onQrReady: (url, refreshes) => {
        const matrix = generateQrCode(url, 'L')
        this.qrView = {
          url,
          ascii: renderQrUnicode(matrix, { quietZone: 2, invert: false }),
          png: Array.from(renderQrPng(matrix)),
          refreshes
        }
        this.phase = 'qr_waiting'
        this.statusText =
          refreshes > 1
            ? `二维码已自动刷新（第 ${refreshes} 次），请使用手机微信扫码`
            : '请使用手机微信扫描二维码'
        this.verifyCodePrompt = null
        this.lastError = null
        this.pushEvent('system', `二维码就绪（第 ${refreshes} 次）`)
        this.emitState()
      },
      onScanned: () => {
        this.qrView = null
        this.phase = 'qr_scanned'
        this.statusText = '已扫码，请在手机微信点确认'
        this.verifyCodePrompt = null
        this.pushEvent('system', '已扫码，等待手机确认')
        this.emitState()
      },
      onNeedVerifyCode: (retry) => {
        this.qrView = null
        this.phase = 'need_verifycode'
        this.verifyCodePrompt = retry
          ? '验证码不匹配，请核对手机后重新输入'
          : '请输入手机微信显示的验证码'
        this.statusText = this.verifyCodePrompt
        this.pushEvent('system', retry ? '验证码不匹配，等待重输' : '微信要求输入验证码')
        this.emitState()
      },
      onRedirect: (newBaseUrl) => {
        this.pushEvent('system', `扫码已切换至官方节点 ${newBaseUrl}`)
      },
      onConfirmed: (creds) => {
        void this.handleQrConfirmed(creds)
      },
      onStopped: (reason, isError) => {
        this.qrSession = null
        this.qrView = null
        this.verifyCodePrompt = null
        this.phase = this.replacingExpiredSession
          ? 'session_expired'
          : isError
            ? 'error'
            : this.creds
              ? 'connected'
              : 'disconnected'
        this.statusText = reason
        this.lastError = isError ? reason : null
        this.pushEvent(isError ? 'error' : 'system', reason)
        this.emitState()
      }
    })

    this.qrSession = session
    void session.run()
  }

  submitVerifyCode(code: string): boolean {
    const trimmed = typeof code === 'string' ? code.trim() : ''
    if (!/^\d{1,16}$/.test(trimmed) || !this.qrSession) {
      this.lastError = '当前未处于验证码等待状态或验证码为空'
      this.emitState()
      return false
    }
    const accepted = this.qrSession.submitVerifyCode(trimmed)
    if (accepted) {
      this.phase = 'qr_scanned'
      this.statusText = '已提交验证码，等待微信确认'
      this.verifyCodePrompt = null
      this.lastError = null
      this.pushEvent('system', '已提交手机验证码')
      this.emitState()
    }
    return accepted
  }

  private cancelQrSessionInternal(): void {
    if (this.qrSession) {
      this.qrSession.cancel()
      this.qrSession = null
    }
  }

  cancelQrLogin(): void {
    this.cancelQrSessionInternal()
    this.qrView = null
    this.verifyCodePrompt = null
    this.lastError = null
    if (this.replacingExpiredSession) {
      this.phase = 'session_expired'
      this.statusText = '微信会话已过期，请重新扫码登录'
    } else if (this.creds) {
      this.phase = 'connected'
      this.statusText = this.running ? '已连接，桥接运行中' : '已连接（桥接已暂停）'
    } else {
      this.phase = 'disconnected'
      this.statusText = '未连接'
    }
    this.pushEvent('system', '已取消扫码登录')
    this.emitState()
  }

  async saveCredentials(creds: IlinkCredentials): Promise<void> {
    const accountChanged =
      !this.creds ||
      this.creds.ilink_bot_id !== creds.ilink_bot_id ||
      this.creds.ilink_user_id !== creds.ilink_user_id

    this.replacingExpiredSession = false
    this.creds = creds
    this.qrView = null
    this.verifyCodePrompt = null
    this.lastError = null
    this.phase = 'connected'

    await Promise.all([
      this.storage.set(STORAGE_KEYS.botToken, creds.bot_token),
      this.storage.set(STORAGE_KEYS.botId, creds.ilink_bot_id),
      this.storage.set(STORAGE_KEYS.baseUrl, creds.baseurl),
      this.storage.set(STORAGE_KEYS.userId, creds.ilink_user_id),
      this.storage.set(STORAGE_KEYS.autostart, true)
    ])

    if (accountChanged) {
      this.cursor = ''
      this.hasContextToken = false
      this.seenIds = []
      this.seenSet.clear()
      await Promise.all([
        this.storage.set(STORAGE_KEYS.cursor, ''),
        this.storage.delete(STORAGE_KEYS.sessionSync),
        this.storage.set(STORAGE_KEYS.seenMessageIds, []),
        this.storage.delete(STORAGE_KEYS.lastContextToken)
      ])
    }
  }

  private async handleQrConfirmed(creds: IlinkCredentials): Promise<void> {
    this.qrSession = null
    await this.saveCredentials(creds)
    this.statusText = '绑定成功，正在启动消息桥接'
    this.pushEvent('system', '微信绑定成功')

    if ((!this.targetBot || !this.targetSessionId) && !this.skipAutoTargetDiscovery) {
      try {
        await this.refreshTargets()
      } catch {
        // User can refresh manually.
      }
    }

    this.startPollingLoop()
  }

  async disconnectAndClear(): Promise<void> {
    const externalHolder = this.getExternalLockHolder(true)
    if (externalHolder) {
      const requester = this.lockConfig?.owner ?? 'plugin'
      const msg = formatLockConflictMessage(externalHolder, requester)
      this.statusText = msg
      this.lastError = msg
      this.pushEvent('system', msg)
      this.emitState()
      return
    }

    this.cancelQrSessionInternal()
    await this.stopPollingLoop(true)

    this.replacingExpiredSession = false
    this.creds = null
    this.cursor = ''
    this.hasContextToken = false
    this.seenIds = []
    this.seenSet.clear()
    this.qrView = null
    this.verifyCodePrompt = null
    this.lastError = null
    this.phase = 'disconnected'
    this.statusText = '已断开并清除本地凭据'

    await Promise.all([
      this.storage.delete(STORAGE_KEYS.botToken),
      this.storage.delete(STORAGE_KEYS.botId),
      this.storage.delete(STORAGE_KEYS.baseUrl),
      this.storage.delete(STORAGE_KEYS.userId),
      this.storage.delete(STORAGE_KEYS.lastContextToken),
      this.storage.delete(STORAGE_KEYS.cursor),
      this.storage.delete(STORAGE_KEYS.sessionSync),
      this.storage.delete(STORAGE_KEYS.seenMessageIds),
      this.storage.delete(STORAGE_KEYS.autostart)
    ])

    this.pushEvent('system', '已断开连接并清除全部本地微信凭据')
    this.emitState()
  }

  async setAutostart(enabled: boolean): Promise<void> {
    await this.storage.set(STORAGE_KEYS.autostart, enabled)
  }

  async pauseBridge(): Promise<void> {
    const externalHolder = this.getExternalLockHolder(true)
    if (!externalHolder) {
      await this.setAutostart(false)
      // An explicit pause opts out of forwarding conversations during the pause.
      this.resetSync()
      await this.storage.delete(STORAGE_KEYS.sessionSync)
    }
    await this.stopPollingLoop(true)
    if (this.creds) {
      this.phase = 'connected'
      this.statusText = externalHolder
        ? `${externalHolder.owner === 'cli' ? '外部 CLI' : '其他插件实例'}正在运行（PID ${externalHolder.pid}），当前保持只读待命`
        : '已连接（桥接已暂停）'
    }
    this.pushEvent('system', '已暂停微信消息轮询')
    this.emitState()
  }

  async resumeBridge(): Promise<boolean> {
    if (!this.creds) {
      this.lastError = '尚未扫码绑定微信账号'
      this.emitState()
      return false
    }
    const externalHolder = this.getExternalLockHolder(true)
    if (externalHolder) {
      const requester = this.lockConfig?.owner ?? 'plugin'
      const msg = formatLockConflictMessage(externalHolder, requester)
      this.running = false
      this.statusText = msg
      this.lastError = msg
      this.pushEvent('system', msg)
      this.emitState()
      return false
    }
    await this.setAutostart(true)
    this.phase = 'connected'
    this.lastError = null
    const started = this.startPollingLoop()
    if (started.started) await this.initialSync
    return started.started
  }

  startPollingLoop(): { started: boolean; holder?: BridgeLockInfo } {
    if (!this.creds || this.disposed) return { started: false }
    if (this.running && this.pollAbort && !this.pollAbort.signal.aborted) {
      return { started: true }
    }

    const externalSimulated = this.simulatedLock ? this.getExternalLockHolder(false) : null
    if (externalSimulated) {
      const requester = this.lockConfig?.owner ?? 'plugin'
      const msg = formatLockConflictMessage(externalSimulated, requester)
      this.running = false
      this.statusText = msg
      this.lastError = msg
      this.pushEvent('system', msg)
      this.emitState()
      return { started: false, holder: externalSimulated }
    }

    if (this.lockConfig) {
      const lockResult = acquireBridgeLock(this.lockConfig.owner, {
        lockFile: this.lockConfig.lockFile,
        pid: this.lockConfig.pid,
        isPidAlive: this.lockConfig.isPidAlive
      })
      if (!lockResult.acquired) {
        const msg = formatLockConflictMessage(lockResult.holder, this.lockConfig.owner)
        this.running = false
        this.statusText = msg
        this.lastError = msg
        this.pushEvent('system', msg)
        this.emitState()
        return { started: false, holder: lockResult.holder }
      }
      this.ownsLock = true
    }

    const creds = this.creds
    const abort = new AbortController()
    this.pollAbort = abort
    const generation = ++this.pollGeneration
    this.running = true
    this.phase = 'connected'
    this.statusText = '已连接，桥接运行中'
    this.lastError = null
    this.pushEvent('system', '桥接已启动')
    this.emitState()

    this.initialSync = this.scheduleSessionSync()
    void this.runPollingLoop(creds, abort.signal, generation)
    return { started: true }
  }

  async stopPollingLoop(sendNotifyStop: boolean): Promise<void> {
    const creds = this.creds
    const wasRunning = this.running
    this.resetSync()
    this.initialSync = undefined
    this.pollGeneration += 1
    if (this.pollAbort) {
      this.pollAbort.abort(new Error('Bridge stopped'))
      this.pollAbort = null
    }
    this.running = false
    this.releaseOwnedLock()

    if (sendNotifyStop && wasRunning && creds) {
      try {
        await this.ilink.notifyStop(creds)
      } catch (err) {
        this.pushEvent('system', `notifyStop 警告：${sanitizeError(err, [creds.bot_token])}`)
      }
    }
  }

  private async runPollingLoop(
    creds: IlinkCredentials,
    signal: AbortSignal,
    generation: number
  ): Promise<void> {
    try {
      await this.ilink.notifyStart(creds, signal)
    } catch (err) {
      if (signal.aborted) return
      this.pushEvent('system', `notifyStart 警告：${sanitizeError(err, [creds.bot_token])}`)
    }

    let timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS
    let backoffIndex = 0

    while (!signal.aborted && !this.disposed && generation === this.pollGeneration) {
      try {
        const res = await this.ilink.getUpdates(creds, this.cursor, timeoutMs, signal)
        if (signal.aborted || generation !== this.pollGeneration) return

        if (res.ret === SESSION_EXPIRED_CODE || res.errcode === SESSION_EXPIRED_CODE) {
          this.running = false
          this.resetSync()
          this.pollAbort?.abort()
          this.pollAbort = null
          this.releaseOwnedLock()
          this.phase = 'session_expired'
          this.statusText = '微信会话已过期，请重新扫码登录'
          this.lastError = '会话已过期（errcode=-14）'
          this.pushEvent('error', '会话已过期（-14），已暂停轮询，请重新扫码')
          this.emitState()
          return
        }

        if (
          (typeof res.ret === 'number' && res.ret !== 0) ||
          (typeof res.errcode === 'number' && res.errcode !== 0)
        ) {
          const code = res.errcode ?? res.ret
          throw new Error(`getUpdates error code=${code}`)
        }

        if (backoffIndex > 0) {
          this.lastError = null
          this.emitState()
        }
        backoffIndex = 0

        if (
          typeof res.longpolling_timeout_ms === 'number' &&
          Number.isFinite(res.longpolling_timeout_ms) &&
          res.longpolling_timeout_ms >= 5_000
        ) {
          timeoutMs = Math.min(120_000, Math.floor(res.longpolling_timeout_ms))
        }

        if (typeof res.get_updates_buf === 'string' && res.get_updates_buf.length > 0) {
          this.cursor = res.get_updates_buf
          await this.storage.set(STORAGE_KEYS.cursor, this.cursor)
        }

        const msgs = Array.isArray(res.msgs) ? res.msgs : []
        for (const msg of msgs) {
          if (signal.aborted || generation !== this.pollGeneration) return
          void this.enqueueInboundMessage(creds, msg).catch(() => {
            this.pushEvent('error', '微信消息保存失败，请检查本地存储')
            this.emitState()
          })
        }
      } catch (err) {
        if (signal.aborted || generation !== this.pollGeneration) return
        const waitMs = this.backoffMs[Math.min(backoffIndex, this.backoffMs.length - 1)] ?? 30_000
        backoffIndex = Math.min(backoffIndex + 1, this.backoffMs.length - 1)
        const reason = sanitizeError(err, [creds.bot_token])
        this.lastError = reason
        this.pushEvent('error', `轮询暂遇异常（${Math.round(waitMs / 1000)}s 后重试）：${reason}`)
        this.emitState()
        try {
          await sleepAbortable(waitMs, signal)
        } catch {
          return
        }
      }
    }
  }

  private async markSeenIfNew(dedupId: string): Promise<boolean> {
    if (this.seenSet.has(dedupId)) {
      return false
    }
    this.seenSet.add(dedupId)
    this.seenIds.push(dedupId)
    if (this.seenIds.length > MAX_SEEN_IDS) {
      const evicted = this.seenIds.shift()
      if (evicted) this.seenSet.delete(evicted)
    }
    await this.storage.set(STORAGE_KEYS.seenMessageIds, this.seenIds)
    return true
  }

  enqueueInboundMessage(creds: IlinkCredentials, msg: IlinkMessage): Promise<void> {
    const extracted = extractInboundMessage(msg, creds.ilink_user_id)
    // Save immediately, even when an earlier message is still waiting for Orca.
    // Only authenticated owner traffic can replace the proactive delivery token.
    const context =
      msg.message_type === 1 &&
      msg.from_user_id === creds.ilink_user_id &&
      typeof msg.context_token === 'string'
        ? msg.context_token.trim()
        : ''
    const tokenSaved = context
      ? saveLastContextToken(this.storage, context)
          .then(() => {
            if (!this.hasContextToken) {
              this.hasContextToken = true
              this.emitState()
            }
          })
          .catch(() => {
            this.pushEvent('error', '微信会话上下文保存失败，请检查本地存储')
            this.emitState()
          })
      : Promise.resolve()
    if (extracted.kind === 'ignore') return tokenSaved

    return this.inboundQueue.enqueue(`owner:${creds.ilink_user_id}`, async () => {
      await tokenSaved
      if (!(await this.markSeenIfNew(extracted.dedupId))) return
      const secrets = [creds.bot_token, extracted.contextToken ?? '']

      if (extracted.kind === 'unsupported_media') {
        const mediaText = extracted.mediaLabels.join('、')
        this.pushEvent('inbound', `收到暂不支持的媒体消息（${mediaText}）`)
        this.emitState()
        try {
          await this.ilink.sendTextMessage(creds, {
            toUserId: extracted.fromUserId,
            text: `暂不支持处理${mediaText}消息，目前支持文字、图片与带语音转写的消息。`,
            contextToken: extracted.contextToken
          })
          this.pushEvent('outbound', '已回复媒体类型不支持提示')
          this.emitState()
        } catch (err) {
          this.pushEvent('error', `发送媒体提示失败：${sanitizeError(err, secrets)}`)
          this.emitState()
        }
        return
      }

      let promptText = extracted.text

      if (extracted.kind === 'image') {
        this.pushEvent('inbound', `收到图片（${extracted.images.length} 张）`)
        this.emitState()

        const savedPaths: string[] = []
        for (const imgItem of extracted.images) {
          try {
            const downloaded = await this.ilink.downloadInboundImage(imgItem, {
              cdnBaseUrl: this.cdnBaseUrl
            })
            const filename = `img-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${downloaded.ext}`
            const savedPath = path.join(this.inboxDir, filename)
            writePrivateBinaryAtomic(savedPath, downloaded.buffer)
            savedPaths.push(savedPath)
          } catch (err) {
            this.pushEvent('error', `下载微信图片失败：${sanitizeError(err, secrets)}`)
            this.emitState()
          }
        }

        if (savedPaths.length === 0) {
          try {
            await this.ilink.sendTextMessage(creds, {
              toUserId: extracted.fromUserId,
              text: '图片下载或解密失败，请稍后重试或重新发送图片。',
              contextToken: extracted.contextToken
            })
          } catch {
            // Avoid cascading failures.
          }
          return
        }

        promptText = buildInboundImagePrompt(savedPaths, extracted.text)
      } else {
        const charLen = Array.from(extracted.text).length
        this.pushEvent('inbound', `收到消息（${charLen} 字）`)
        this.emitState()
      }

      try {
        if (extracted.kind === 'text') {
          const builtin = await handleBuiltinCommand(extracted.text, {
            getStatusSummary: () =>
              [
                `连接状态：${this.statusText}`,
                `绑定账号：${maskId(creds.ilink_user_id)}`,
                `目标 Bot：${this.targetBot ?? '未选择'}`,
                `目标会话：${this.targetChatTitle ?? '未选择'}`
              ].join('\n'),
            listBots: () => this.orcaCli.listBots(),
            listChats: (botName) => this.orcaCli.listChats(botName),
            getCurrentTarget: () => ({
              botName: this.targetBot,
              sessionId: this.targetSessionId,
              chatTitle: this.targetChatTitle
            }),
            selectTarget: (botName, sessionId) => this.selectTarget(botName, sessionId)
          })

          if (builtin) {
            this.pushEvent('command', `执行内置命令：${builtin.command}`)
            const sent = await this.ilink.sendTextMessage(creds, {
              toUserId: extracted.fromUserId,
              text: builtin.reply,
              contextToken: extracted.contextToken
            })
            this.pushEvent('outbound', `已回复命令结果（分 ${sent.chunksSent} 段）`)
            this.emitState()
            return
          }
        }

        if (!this.targetSessionId && !this.skipAutoTargetDiscovery) {
          try {
            await this.refreshTargets()
          } catch {
            // Handled below if still unbound.
          }
        }

        if (!this.targetSessionId) {
          await this.ilink.sendTextMessage(creds, {
            toUserId: extracted.fromUserId,
            text: '尚未绑定目标 Orca 会话，请先发送 /bots 查看列表并用 /use <序号或Bot名> 绑定。',
            contextToken: extracted.contextToken
          })
          this.pushEvent('outbound', '已提示尚未绑定目标会话')
          this.emitState()
          return
        }

        const sid = this.targetSessionId
        const signal = this.syncAbort.signal
        await this.sessionQueue.enqueue(sid, async () => {
          if (signal.aborted) return
          let typingTicket: string | null = null
          try {
            typingTicket = await this.ilink.getConfig(
              creds,
              extracted.fromUserId,
              extracted.contextToken
            )
            if (typingTicket) {
              await this.ilink.sendTyping(creds, extracted.fromUserId, typingTicket, 1)
            }
          } catch (err) {
            this.pushEvent('system', `typing 开始跳过：${sanitizeError(err, secrets)}`)
          }

          if (signal.aborted) return
          let result: SendAndWaitResult
          try {
            result = await this.orcaCli.sendAndWait(sid, promptText, {
              onStillWaiting: async () => {
                if (signal.aborted) return
                this.pushEvent('outbound', '处理超过 90 秒，已发送等待安抚提示')
                this.emitState()
                await this.ilink.sendTextMessage(creds, {
                  toUserId: extracted.fromUserId,
                  text: STILL_WAITING_TEXT,
                  contextToken: extracted.contextToken
                })
              }
            })
          } catch (error) {
            // The CLI can fail after accepting the prompt. Suppress its echo
            // while allowing the watcher to deliver any late answer.
            await this.checkSession(sid, signal, { prompt: promptText })
            throw error
          } finally {
            if (typingTicket) {
              await this.ilink
                .sendTyping(creds, extracted.fromUserId, typingTicket, 2)
                .catch((err) => {
                  this.pushEvent('system', `typing 结束跳过：${sanitizeError(err, secrets)}`)
                })
            }
          }
          if (signal.aborted) return
          let delivered = false
          try {
            if (!result.noReply) {
              await this.sendReply(creds, result.reply, extracted.contextToken, signal)
              delivered = result.ok
            }
          } finally {
            if (result.ok || result.status === 'timed_out') {
              await this.checkSession(sid, signal, {
                prompt: promptText,
                reply: delivered ? result.reply : undefined
              })
            }
          }
        })
        this.lastError = null
        this.emitState()
      } catch (err) {
        const clean = sanitizeError(err, secrets)
        this.lastError = clean
        this.pushEvent('error', `消息处理失败：${clean}`)
        this.emitState()
        try {
          await this.ilink.sendTextMessage(creds, {
            toUserId: extracted.fromUserId,
            text: '处理你的消息时遇到临时异常，请稍后重试或检查 Orca 状态。',
            contextToken: extracted.contextToken
          })
        } catch {
          // Avoid cascading failures.
        }
      }
    })
  }

  private async sendReply(
    creds: IlinkCredentials,
    replyText: string,
    contextToken: string | null,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const outbound = extractOutboundImages(cleanReply(replyText))
    if (outbound.text === 'NO_REPLY') return
    let chunksSent = 0
    if (outbound.text.length > 0) {
      const sent = await this.ilink.sendTextMessage(
        creds,
        {
          toUserId: creds.ilink_user_id,
          text: outbound.text,
          contextToken
        },
        signal
      )
      chunksSent = sent.chunksSent
    }

    let imagesSent = 0
    for (const imagePath of outbound.imagePaths) {
      try {
        await this.ilink.uploadAndSendImage(
          creds,
          {
            toUserId: creds.ilink_user_id,
            filePath: imagePath,
            contextToken,
            cdnBaseUrl: this.cdnBaseUrl
          },
          signal
        )
        imagesSent += 1
      } catch (err) {
        this.pushEvent(
          'error',
          `发送回传图片失败：${sanitizeError(err, [creds.bot_token, contextToken ?? ''])}`
        )
      }
    }

    if (chunksSent > 0 && imagesSent > 0) {
      this.pushEvent(
        'outbound',
        `已回复消息（${Array.from(outbound.text).length} 字，分 ${chunksSent} 段，附 ${imagesSent} 张图片）`
      )
    } else if (imagesSent > 0) {
      this.pushEvent('outbound', `已回复图片（${imagesSent} 张）`)
    } else if (chunksSent > 0) {
      this.pushEvent(
        'outbound',
        `已回复消息（${Array.from(outbound.text).length} 字，分 ${chunksSent} 段）`
      )
    }
    this.emitState()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.cancelQrSessionInternal()
    await this.stopPollingLoop(true)
  }
}
