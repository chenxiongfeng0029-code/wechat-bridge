// Safe Orca CLI adapter using node:child_process execFile (never shell interpolation).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import type { OrcaBotSummary, OrcaChatSummary } from './types.ts'

export const DEFAULT_ORCA_CANDIDATES = [
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  '/usr/local/bin/orca',
  '/opt/homebrew/bin/orca'
] as const

export const FIRST_WAIT_SECONDS = 90
export const MAX_WAIT_SECONDS = 600
export const CHUNK_WAIT_SECONDS = 90
export const DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS = 1500
export const NO_REPLY_FALLBACK_TEXT = '（已完成，无文本输出）'

export type CliExecResult = {
  stdout: string
  stderr: string
  exitCode: number
}

export type CliRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number
) => Promise<CliExecResult>

export type AgentTranscriptEntry = {
  kind: string
  role?: string
  text?: string
  name?: string
  state?: string
}

export type AgentReadResult = {
  entries: AgentTranscriptEntry[]
  state?: string
  limited?: boolean
}

export type SendAndWaitOptions = {
  firstWaitSec?: number
  chunkWaitSec?: number
  maxWaitSec?: number
  pollIntervalMs?: number
  onStillWaiting?: () => Promise<void> | void
}

export type SendAndWaitResult = {
  ok: boolean
  reply: string
  status: string
  noReply?: boolean
}

export type ExecutableCheck = (filePath: string) => boolean

function defaultIsExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function isPathLike(candidate: string): boolean {
  return candidate.includes('/') || candidate.includes('\\')
}

/**
 * Resolve the Orca CLI binary deterministically so GUI subprocesses without shell PATH still work.
 * Order:
 * 1. Explicit `orcaBin`
 * 2. `process.env.ORCA_CLI_COMMAND`
 * 3. `/Applications/Orca.app/Contents/Resources/bin/orca`
 * 4. `/usr/local/bin/orca`, `/opt/homebrew/bin/orca`
 * 5. Fallback `'orca'`
 */
export function resolveOrcaBinary(
  explicitBin?: string,
  options?: { env?: Record<string, string | undefined>; isExecutable?: ExecutableCheck }
): string {
  const env = options?.env ?? (typeof process !== 'undefined' ? process.env : {})
  const check = options?.isExecutable ?? defaultIsExecutable

  const directCandidates = [explicitBin, env.ORCA_CLI_COMMAND]
  for (const raw of directCandidates) {
    const trimmed = raw?.trim()
    if (!trimmed) continue
    if (!isPathLike(trimmed)) return trimmed
    if (check(trimmed)) return trimmed
  }

  for (const candidate of DEFAULT_ORCA_CANDIDATES) {
    if (check(candidate)) return candidate
  }

  return 'orca'
}

export function defaultCliRunner(
  command: string,
  args: readonly string[],
  timeoutMs: number
): Promise<CliExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
          return
        }
        const errorObj = err as NodeJS.ErrnoException & { code?: number | string }
        if (typeof errorObj.code === 'number') {
          resolve({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            exitCode: errorObj.code
          })
          return
        }
        // execFile can include the entire prompt and local paths in err.message.
        reject(new Error(`Orca CLI failed (${errorObj.code ?? 'terminated'})`))
      }
    )
  })
}

export function normalizeSessionId(id: string): string {
  const trimmed = id.trim()
  if (!trimmed) return ''
  return trimmed.startsWith('orca_session_id:') ? trimmed : `orca_session_id:${trimmed}`
}

export function isHomeChat(chat: Pick<OrcaChatSummary, 'home' | 'title'>): boolean {
  return Boolean(chat.home) || /^home(\s+chat)?$/i.test(chat.title.trim())
}

export function pickHomeOrFirstChat(chats: readonly OrcaChatSummary[]): OrcaChatSummary | null {
  const openChats = chats.filter((c) => !c.closed)
  const pool = openChats.length > 0 ? openChats : chats
  if (pool.length === 0) return null
  return pool.find(isHomeChat) ?? pool[0]
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Parse `orca bot list --json` (and plain-text fallback). */
export function parseBotListOutput(stdout: string): OrcaBotSummary[] {
  const parsed = tryParseJson(stdout)
  const result = parsed?.result as Record<string, unknown> | undefined
  const botsRaw = Array.isArray(result?.bots)
    ? result.bots
    : Array.isArray(parsed?.bots)
      ? parsed.bots
      : null

  if (botsRaw) {
    const out: OrcaBotSummary[] = []
    for (const item of botsRaw) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const id = typeof row.id === 'string' ? row.id : ''
      const name = typeof row.name === 'string' ? row.name : ''
      if (!id || !name) continue
      const chatsObj =
        row.chats && typeof row.chats === 'object' ? (row.chats as Record<string, unknown>) : null
      const serverObj =
        row.server && typeof row.server === 'object'
          ? (row.server as Record<string, unknown>)
          : null
      out.push({
        id,
        name,
        agent: typeof row.agent === 'string' ? row.agent : 'unknown',
        paused: Boolean(row.paused),
        isRemote: serverObj !== null,
        serverName: typeof serverObj?.name === 'string' ? serverObj.name : null,
        chatCount: typeof chatsObj?.count === 'number' ? chatsObj.count : 0,
        hasHome: Boolean(chatsObj?.home)
      })
    }
    return out
  }

  // Plain-text fallback: `"bot:DemoBot" (antigravity)  id address: bot:<uuid>`
  const bots: OrcaBotSummary[] = []
  const re = /^"bot:([^"]+)"\s+\(([^)]+)\)\s+id address:\s+bot:([0-9a-f-]+)/gim
  let match: RegExpExecArray | null
  while ((match = re.exec(stdout)) !== null) {
    bots.push({
      name: match[1],
      agent: match[2],
      id: match[3],
      paused: false,
      isRemote: false,
      serverName: null,
      chatCount: 0,
      hasHome: true
    })
  }
  return bots
}

/** Parse `orca bot chats --bot <name> --json` (and plain-text fallback). */
export function parseBotChatsOutput(stdout: string): OrcaChatSummary[] {
  const parsed = tryParseJson(stdout)
  const result = parsed?.result as Record<string, unknown> | undefined
  const chatsRaw = Array.isArray(result?.chats)
    ? result.chats
    : Array.isArray(parsed?.chats)
      ? parsed.chats
      : null

  if (chatsRaw) {
    const out: OrcaChatSummary[] = []
    for (const item of chatsRaw) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const id = typeof row.id === 'string' ? row.id : ''
      if (!id) continue
      const home = Boolean(row.home)
      const title =
        typeof row.title === 'string' && row.title.trim()
          ? row.title.trim()
          : home
            ? 'Home'
            : id.slice(0, 8)
      out.push({
        id,
        sessionId: normalizeSessionId(id),
        title,
        home,
        closed: Boolean(row.closed),
        lastActivityAt: typeof row.lastActivityAt === 'number' ? row.lastActivityAt : null
      })
    }
    return out
  }

  // Plain-text fallback: `chat:<uuid>  Home Chat ...` or `chat:<uuid>  "Title" ...`
  const chats: OrcaChatSummary[] = []
  const re = /^chat:([0-9a-f-]+)\s+(Home Chat|"([^"]+)")/gim
  let match: RegExpExecArray | null
  while ((match = re.exec(stdout)) !== null) {
    const id = match[1]
    const home = match[2] === 'Home Chat'
    const title = home ? 'Home' : match[3] || id.slice(0, 8)
    chats.push({
      id,
      sessionId: normalizeSessionId(id),
      title,
      home,
      closed: false,
      lastActivityAt: null
    })
  }
  return chats
}

/** Parse `orca agent read <id> --limit <n> --json` entries and session turn state. */
export function parseAgentReadOutput(stdout: string): AgentReadResult {
  const parsed = tryParseJson(stdout)
  const result = parsed?.result as Record<string, unknown> | undefined
  const entriesRaw = Array.isArray(result?.entries)
    ? result.entries
    : Array.isArray(parsed?.entries)
      ? parsed.entries
      : []

  if (
    parsed?.ok === false ||
    (!Array.isArray(result?.entries) && !Array.isArray(parsed?.entries))
  ) {
    throw new Error('Invalid Orca transcript')
  }

  const entries: AgentTranscriptEntry[] = []
  for (const item of entriesRaw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    entries.push({
      kind: typeof row.kind === 'string' ? row.kind : 'unknown',
      role: typeof row.role === 'string' ? row.role : undefined,
      text: typeof row.text === 'string' ? row.text : undefined,
      name: typeof row.name === 'string' ? row.name : undefined,
      state: typeof row.state === 'string' ? row.state : undefined
    })
  }

  const state =
    typeof result?.state === 'string'
      ? result.state
      : typeof parsed?.state === 'string'
        ? parsed.state
        : undefined
  const limited =
    typeof result?.limited === 'boolean'
      ? result.limited
      : typeof parsed?.limited === 'boolean'
        ? parsed.limited
        : undefined

  return { entries, state, limited }
}

/** Parse `orca agent read <id> --limit <n> --json` entries. */
export function parseAgentReadEntries(stdout: string): AgentTranscriptEntry[] {
  return parseAgentReadOutput(stdout).entries
}

export function isTurnRunning(read: AgentReadResult): boolean {
  if (read.state === 'working') return true
  for (let i = read.entries.length - 1; i >= 0; i--) {
    const entry = read.entries[i]
    if (entry.kind === 'message' && entry.role === 'user') break
    if (entry.kind === 'tool' && entry.state === 'running') return true
  }
  return false
}

function isSubstantiveAssistantEntry(entry: AgentTranscriptEntry): boolean {
  if (entry.kind !== 'message' || entry.role !== 'assistant') return false
  const text = (entry.text ?? '').trim()
  return text.length > 0 && text !== 'NO_REPLY'
}

function isNoReplyAssistantEntry(entry: AgentTranscriptEntry): boolean {
  return (
    entry.kind === 'message' &&
    entry.role === 'assistant' &&
    (entry.text ?? '').trim() === 'NO_REPLY'
  )
}

function entryFingerprint(entry: AgentTranscriptEntry): string {
  return `${entry.kind}|${entry.role ?? ''}|${entry.name ?? ''}|${entry.state ?? ''}|${entry.text ?? ''}`
}

function sliceNewEntriesAfterSend(
  beforeEntries: readonly AgentTranscriptEntry[],
  afterEntries: readonly AgentTranscriptEntry[],
  sentUserText: string
): { newEntries: readonly AgentTranscriptEntry[]; foundSentUser: boolean } {
  const trimmedSent = sentUserText.trim()
  let aligned = false
  let alignedStartIndex = 0

  if (beforeEntries.length > 0 && afterEntries.length > 0) {
    const beforeFp = beforeEntries.map(entryFingerprint)
    const afterFp = afterEntries.map(entryFingerprint)

    // In an append-only rolling window (`--limit 100`), any overlap between `before` and `after`
    // must align a trailing suffix of `before` with a prefix of `after` (starting at index 0).
    const maxSuffix = Math.min(beforeFp.length, afterFp.length)
    for (let suffixLen = maxSuffix; suffixLen >= 1; suffixLen--) {
      const startInBefore = beforeFp.length - suffixLen
      let match = true
      for (let k = 0; k < suffixLen; k++) {
        if (beforeFp[startInBefore + k] !== afterFp[k]) {
          match = false
          break
        }
      }
      if (match) {
        alignedStartIndex = suffixLen
        aligned = true
        break
      }
    }
  }

  let foundSentUserIdx = -1
  if (trimmedSent) {
    const searchFrom = aligned ? alignedStartIndex : 0
    for (let i = afterEntries.length - 1; i >= searchFrom; i--) {
      const e = afterEntries[i]
      if (e.kind === 'message' && e.role === 'user' && (e.text ?? '').trim() === trimmedSent) {
        foundSentUserIdx = i
        break
      }
    }
  }

  if (foundSentUserIdx >= 0) {
    const nextUser = afterEntries.findIndex(
      (e, i) => i > foundSentUserIdx && e.kind === 'message' && e.role === 'user'
    )
    return {
      newEntries: afterEntries.slice(foundSentUserIdx + 1, nextUser < 0 ? undefined : nextUser),
      foundSentUser: true
    }
  }

  if (aligned) {
    return {
      newEntries: afterEntries.slice(alignedStartIndex),
      foundSentUser: false
    }
  }

  if (beforeEntries.length === 0) {
    return {
      newEntries: afterEntries,
      foundSentUser: false
    }
  }

  // Rolling window completely scrolled past `beforeEntries` (e.g. >100 tool calls).
  for (let i = afterEntries.length - 1; i >= 0; i--) {
    if (afterEntries[i].kind === 'message' && afterEntries[i].role === 'user') {
      return {
        newEntries: afterEntries.slice(i + 1),
        foundSentUser: false
      }
    }
  }

  return {
    newEntries: afterEntries,
    foundSentUser: false
  }
}

/**
 * Extract the newest assistant reply added strictly after `beforeEntries` (and after `sentUserText`
 * when present in the new slice). Handles rolling `--limit 100` windows, heavy tool traffic,
 * and skips sentinel `"NO_REPLY"` messages.
 */
export function extractNewAssistantReply(
  beforeEntries: readonly AgentTranscriptEntry[],
  afterEntries: readonly AgentTranscriptEntry[],
  sentUserText: string
): string | null {
  const { newEntries } = sliceNewEntriesAfterSend(beforeEntries, afterEntries, sentUserText)
  for (let i = newEntries.length - 1; i >= 0; i--) {
    if (newEntries[i].kind === 'tool') break
    if (isSubstantiveAssistantEntry(newEntries[i])) {
      return newEntries[i].text!.trim()
    }
  }
  return null
}

function hasNewNoReply(
  beforeEntries: readonly AgentTranscriptEntry[],
  afterEntries: readonly AgentTranscriptEntry[],
  sentUserText: string
): boolean {
  const { newEntries } = sliceNewEntriesAfterSend(beforeEntries, afterEntries, sentUserText)
  return newEntries.some(isNoReplyAssistantEntry)
}

/**
 * Extract the send request ID from `orca agent send --json` output.
 * Real Orca CLI envelope places it at `result.receipt.requestId` (and `result.mutation.requestId`);
 * never confuse it with the top-level CLI RPC `id`.
 */
export function extractRequestId(stdout: string): string | null {
  const parsed = tryParseJson(stdout)
  if (parsed) {
    const result =
      parsed.result && typeof parsed.result === 'object'
        ? (parsed.result as Record<string, unknown>)
        : undefined
    const receipt =
      result?.receipt && typeof result.receipt === 'object'
        ? (result.receipt as Record<string, unknown>)
        : undefined
    const mutation =
      result?.mutation && typeof result.mutation === 'object'
        ? (result.mutation as Record<string, unknown>)
        : undefined

    const candidates = [
      receipt?.requestId,
      receipt?.request_id,
      mutation?.requestId,
      mutation?.request_id,
      result?.requestId,
      result?.request_id,
      parsed.requestId,
      parsed.request_id
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim()
      }
    }
  }
  const match = stdout.match(/"?request[_\s-]?id"?\s*[:=]\s*"?([0-9a-f-]{8,})"?/i)
  return match ? match[1] : null
}

function extractWaitStatus(stdout: string, exitCode: number): { status: string; outcome?: string } {
  const parsed = tryParseJson(stdout)
  if (parsed) {
    const result = parsed.result as Record<string, unknown> | undefined
    const status =
      typeof result?.status === 'string'
        ? result.status
        : typeof parsed.status === 'string'
          ? parsed.status
          : exitCode === 0
            ? 'done'
            : exitCode === 2
              ? 'timed_out'
              : 'failed'
    const outcome =
      typeof result?.outcome === 'string'
        ? result.outcome
        : typeof parsed.outcome === 'string'
          ? parsed.outcome
          : undefined
    return { status, outcome }
  }
  if (exitCode === 0) return { status: 'done' }
  if (exitCode === 2) return { status: 'timed_out' }
  return { status: 'failed' }
}

/** Per-session FIFO serial execution queue. */
export class SessionQueue {
  private readonly tails = new Map<string, Promise<void>>()

  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const nextTail = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = prev.then(() => nextTail)
    this.tails.set(key, chained)

    return prev.then(
      async () => {
        try {
          return await task()
        } finally {
          release()
          if (this.tails.get(key) === chained) {
            this.tails.delete(key)
          }
        }
      },
      async () => {
        try {
          return await task()
        } finally {
          release()
          if (this.tails.get(key) === chained) {
            this.tails.delete(key)
          }
        }
      }
    )
  }
}

export class OrcaCliClient {
  readonly command: string
  private readonly runner: CliRunner
  private readonly queue = new SessionQueue()

  constructor(options?: { orcaBin?: string; command?: string; runner?: CliRunner }) {
    this.command = resolveOrcaBinary(options?.orcaBin ?? options?.command)
    this.runner = options?.runner ?? defaultCliRunner
  }

  // The worker API has no panels.open. Orca CLI opens the contributed panel by
  // its installation key (Git/catalog publisher or local development folder).
  async openRelayPanel(): Promise<void> {
    const result = await this.runner(this.command, ['plugin', 'list', '--json'], 5000)
    const listing = tryParseJson(result.stdout)?.result as { plugins?: unknown } | undefined
    const plugins = listing?.plugins
    const key = ['chenxiongfeng0029-code.wechat-bridge', 'local.wechat-bridge'].find(
      (id) =>
        Array.isArray(plugins) &&
        plugins.some((p) => p?.pluginKey === id && (p.status === 'running' || p.status === 'idle'))
    )
    if (result.exitCode !== 0 || !key) throw new Error('找不到已启用的 WeChat Relay')
    const opened = await this.runner(
      this.command,
      ['plugin', 'open', key, '--panel', 'wechat-bridge', '--json'],
      5000
    )
    if (opened.exitCode !== 0 || tryParseJson(opened.stdout)?.ok !== true) {
      throw new Error('无法打开 WeChat Relay，请在 Orca 工作区右侧栏打开面板')
    }
  }

  async listBots(): Promise<OrcaBotSummary[]> {
    const res = await this.runner(this.command, ['bot', 'list', '--json'], 15_000)
    if (res.exitCode !== 0) {
      throw new Error(`orca bot list failed (exit ${res.exitCode})`)
    }
    return parseBotListOutput(res.stdout)
  }

  async listChats(botName: string): Promise<OrcaChatSummary[]> {
    const res = await this.runner(
      this.command,
      ['bot', 'chats', '--bot', botName, '--json'],
      15_000
    )
    if (res.exitCode !== 0) {
      throw new Error(`orca bot chats failed (exit ${res.exitCode})`)
    }
    return parseBotChatsOutput(res.stdout)
  }

  async readTranscriptWithState(sessionId: string, limit = 100): Promise<AgentReadResult> {
    const sid = normalizeSessionId(sessionId)
    const clamped = Math.max(1, Math.min(100, Math.floor(limit)))
    const res = await this.runner(
      this.command,
      ['agent', 'read', sid, '--limit', String(clamped), '--json'],
      15_000
    )
    if (res.exitCode !== 0) {
      throw new Error(`orca agent read failed (exit ${res.exitCode})`)
    }
    return parseAgentReadOutput(res.stdout)
  }

  async readTranscript(sessionId: string, limit = 100): Promise<AgentTranscriptEntry[]> {
    const res = await this.readTranscriptWithState(sessionId, limit)
    return res.entries
  }

  private async pollTranscriptForReply(params: {
    sid: string
    beforeEntries: readonly AgentTranscriptEntry[]
    sentUserText: string
    initialStatus: string
    elapsedSecBeforePoll: number
    firstWaitSec: number
    maxWaitSec: number
    pollIntervalMs: number
    notifiedWaiting: boolean
    onStillWaiting?: () => Promise<void> | void
  }): Promise<SendAndWaitResult> {
    const {
      sid,
      beforeEntries,
      sentUserText,
      initialStatus,
      elapsedSecBeforePoll,
      firstWaitSec,
      maxWaitSec,
      pollIntervalMs,
      onStillWaiting
    } = params
    let notifiedWaiting = params.notifiedWaiting
    const pollStartedAt = Date.now()
    let idleDoneAfterUserRounds = 0

    while (true) {
      const readRes = await this.readTranscriptWithState(sid, 100)
      const isWorking = isTurnRunning(readRes)
      const { foundSentUser } = sliceNewEntriesAfterSend(
        beforeEntries,
        readRes.entries,
        sentUserText
      )
      const reply = extractNewAssistantReply(beforeEntries, readRes.entries, sentUserText)

      if (!isWorking && reply) {
        return { ok: true, status: initialStatus, reply }
      }

      if (!isWorking && hasNewNoReply(beforeEntries, readRes.entries, sentUserText)) {
        return {
          ok: true,
          status: initialStatus,
          reply: NO_REPLY_FALLBACK_TEXT,
          noReply: true
        }
      }

      if (isWorking) {
        idleDoneAfterUserRounds = 0
      } else if (readRes.state === 'done' && foundSentUser) {
        idleDoneAfterUserRounds += 1
        if (idleDoneAfterUserRounds >= 2) {
          return {
            ok: true,
            status: initialStatus,
            reply: NO_REPLY_FALLBACK_TEXT,
            noReply: true
          }
        }
      }

      const totalElapsedSec = elapsedSecBeforePoll + (Date.now() - pollStartedAt) / 1000
      if (totalElapsedSec >= maxWaitSec) {
        return {
          ok: false,
          status: 'timed_out',
          reply: 'Agent 仍在思考中（等待超时），请稍后在 Orca 中查看完整回复。'
        }
      }

      if (!notifiedWaiting && totalElapsedSec >= firstWaitSec && onStillWaiting) {
        notifiedWaiting = true
        try {
          await onStillWaiting()
        } catch {
          // Do not abort polling if interim waiting notice fails to send.
        }
      }

      const remainingMs = Math.max(10, Math.floor((maxWaitSec - totalElapsedSec) * 1000))
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remainingMs)))
    }
  }

  sendAndWait(
    sessionId: string,
    text: string,
    options?: SendAndWaitOptions | number
  ): Promise<SendAndWaitResult> {
    const sid = normalizeSessionId(sessionId)
    const opts: SendAndWaitOptions =
      typeof options === 'number' ? { firstWaitSec: options, maxWaitSec: options } : (options ?? {})

    const maxWaitSec = Math.max(
      1,
      Math.min(MAX_WAIT_SECONDS, Math.floor(opts.maxWaitSec ?? MAX_WAIT_SECONDS))
    )
    const firstWaitSec = Math.max(
      1,
      Math.min(maxWaitSec, Math.floor(opts.firstWaitSec ?? FIRST_WAIT_SECONDS))
    )
    const chunkWaitSec = Math.max(
      1,
      Math.min(maxWaitSec, Math.floor(opts.chunkWaitSec ?? CHUNK_WAIT_SECONDS))
    )
    const pollIntervalMs = Math.max(
      5,
      Math.floor(opts.pollIntervalMs ?? DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS)
    )

    return this.queue.enqueue(sid, async () => {
      let beforeEntries: AgentTranscriptEntry[] = []
      try {
        beforeEntries = await this.readTranscript(sid, 100)
      } catch {
        beforeEntries = []
      }

      const sendRes = await this.runner(
        this.command,
        ['agent', 'send', sid, text, '--json'],
        20_000
      )
      if (sendRes.exitCode !== 0) {
        return {
          ok: false,
          status: 'send_failed',
          reply: '发送消息到 Orca 会话失败，请检查目标 Bot 是否在线或使用 /bots 切换。'
        }
      }

      const requestId = extractRequestId(sendRes.stdout)
      let elapsedSec = 0
      let notifiedWaiting = false
      let status = requestId ? 'timed_out' : 'missing_request_id'
      let outcome: string | undefined

      if (requestId) {
        while (elapsedSec < maxWaitSec) {
          const remaining = maxWaitSec - elapsedSec
          const waitSec =
            elapsedSec === 0 ? Math.min(firstWaitSec, remaining) : Math.min(chunkWaitSec, remaining)

          const waitRes = await this.runner(
            this.command,
            ['agent', 'wait', requestId, '--timeout', String(waitSec), '--json'],
            (waitSec + 15) * 1000
          )
          const parsed = extractWaitStatus(waitRes.stdout, waitRes.exitCode)
          status = parsed.status
          outcome = parsed.outcome
          elapsedSec += waitSec

          if (status !== 'timed_out') {
            break
          }

          if (elapsedSec < maxWaitSec && !notifiedWaiting && opts.onStillWaiting) {
            notifiedWaiting = true
            try {
              await opts.onStillWaiting()
            } catch {
              // Do not abort waiting if the interim notice fails to send.
            }
          }
        }
      }

      if (status === 'refused') {
        return {
          ok: false,
          status,
          reply: '目标会话拒绝了本次消息，请检查会话状态或使用 /bots 切换。'
        }
      }
      if (status === 'fenced') {
        return {
          ok: false,
          status,
          reply: '目标会话已被重置，请稍后重试或使用 /chats 切换会话。'
        }
      }

      if (status === 'timed_out') {
        // Final check in case the reply landed right as wait timed out.
        try {
          const finalRead = await this.readTranscriptWithState(sid, 100)
          if (!isTurnRunning(finalRead)) {
            const lateReply = extractNewAssistantReply(beforeEntries, finalRead.entries, text)
            if (lateReply) {
              return { ok: true, status: 'done', reply: lateReply }
            }
          }
        } catch {
          // Fall through to timeout message.
        }
        return {
          ok: false,
          status,
          reply: 'Agent 仍在思考中（等待超时），请稍后在 Orca 中查看完整回复。'
        }
      }

      // When `agent wait` reports `shared` / `unproven`, or when `requestId` wasn't returned,
      // poll `orca agent read --limit 100 --json` until `state !== 'working'` and a new reply appears.
      if (status === 'shared' || status === 'unproven' || status === 'missing_request_id') {
        return this.pollTranscriptForReply({
          sid,
          beforeEntries,
          sentUserText: text,
          initialStatus: status,
          elapsedSecBeforePoll: elapsedSec,
          firstWaitSec,
          maxWaitSec,
          pollIntervalMs,
          notifiedWaiting,
          onStillWaiting: opts.onStillWaiting
        })
      }

      const afterRead = await this.readTranscriptWithState(sid, 100)
      if (isTurnRunning(afterRead)) {
        return this.pollTranscriptForReply({
          sid,
          beforeEntries,
          sentUserText: text,
          initialStatus: status,
          elapsedSecBeforePoll: elapsedSec,
          firstWaitSec,
          maxWaitSec,
          pollIntervalMs,
          notifiedWaiting,
          onStillWaiting: opts.onStillWaiting
        })
      }

      const reply = extractNewAssistantReply(beforeEntries, afterRead.entries, text)
      if (reply) {
        return { ok: true, status, reply }
      }

      if (status !== 'done') {
        return {
          ok: false,
          status,
          reply: `Agent 执行未正常完成（状态：${status}${outcome ? ` / ${outcome}` : ''}）。`
        }
      }

      return {
        ok: true,
        status,
        reply: NO_REPLY_FALLBACK_TEXT,
        noReply: true
      }
    })
  }
}

export type BuiltinCommandContext = {
  getStatusSummary: () => string
  listBots: () => Promise<OrcaBotSummary[]>
  listChats: (botName: string) => Promise<OrcaChatSummary[]>
  getCurrentTarget: () => {
    botName: string | null
    sessionId: string | null
    chatTitle: string | null
  }
  selectTarget: (
    botName: string,
    sessionId?: string
  ) => Promise<{ botName: string; chatTitle: string; isHome: boolean }>
}

/**
 * Handle built-in WeChat slash commands directly without invoking an LLM.
 * Returns null if the message is not a built-in command.
 */
export async function handleBuiltinCommand(
  rawText: string,
  ctx: BuiltinCommandContext
): Promise<{ command: string; reply: string } | null> {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('/')) return null

  const parts = trimmed.split(/\s+/)
  const cmd = parts[0].toLowerCase()
  const arg = trimmed.slice(parts[0].length).trim()

  if (cmd === '/help') {
    return {
      command: '/help',
      reply: [
        '可用命令：',
        '/help - 查看帮助',
        '/status - 查看当前连接与目标 Bot',
        '/bots - 列出本机 Orca Bot',
        '/use <序号或Bot名> - 切换目标 Bot（默认进入 Home Chat）',
        '/chats - 列出当前 Bot 的会话',
        '/chat <序号> - 临时切换会话（可切回 Home Chat）'
      ].join('\n')
    }
  }

  if (cmd === '/status') {
    return {
      command: '/status',
      reply: ctx.getStatusSummary()
    }
  }

  if (cmd === '/bots') {
    const bots = await ctx.listBots()
    if (bots.length === 0) {
      return { command: '/bots', reply: '当前未发现可用的 Orca Bot。' }
    }
    const current = ctx.getCurrentTarget().botName
    const lines = bots.map((bot, idx) => {
      const mark = bot.name === current ? ' [当前]' : ''
      const remote = bot.isRemote ? ` (远端:${bot.serverName ?? 'remote'})` : ''
      const paused = bot.paused ? ' [已暂停]' : ''
      return `${idx + 1}. ${bot.name} (${bot.agent})${remote}${paused}${mark}`
    })
    return {
      command: '/bots',
      reply: `可用 Bot 列表：\n${lines.join('\n')}\n发送 /use <序号或Bot名> 切换（默认进 Home Chat）。`
    }
  }

  if (cmd === '/use') {
    if (!arg) {
      return { command: '/use', reply: '用法：/use <序号或Bot名>，先发 /bots 查看列表。' }
    }
    const bots = await ctx.listBots()
    if (bots.length === 0) {
      return { command: '/use', reply: '当前未发现可用的 Orca Bot。' }
    }

    let matched: OrcaBotSummary | undefined
    if (/^\d+$/.test(arg)) {
      const index = Number(arg) - 1
      if (index >= 0 && index < bots.length) {
        matched = bots[index]
      }
    }
    if (!matched) {
      const lower = arg.toLowerCase()
      matched =
        bots.find((b) => b.name.toLowerCase() === lower) ??
        bots.find((b) => b.name.toLowerCase().includes(lower))
    }

    if (!matched) {
      return { command: '/use', reply: `未找到匹配的 Bot：「${arg}」，请先发送 /bots 查看。` }
    }
    if (matched.isRemote) {
      return {
        command: '/use',
        reply: `Bot「${matched.name}」位于远端服务器，当前桥接仅支持切换本机 Bot。`
      }
    }

    if (matched.paused) {
      return { command: '/use', reply: '该 Bot 已暂停，请先恢复或选择其他 Bot。' }
    }
    const selected = await ctx.selectTarget(matched.name)
    const chatLabel = selected.isHome ? 'Home Chat' : selected.chatTitle
    return {
      command: '/use',
      reply: `已切换到 ${selected.botName}（${chatLabel}）`
    }
  }

  if (cmd === '/chats' || cmd === '/chat') {
    const current = ctx.getCurrentTarget()
    if (!current.botName) {
      return { command: cmd, reply: '尚未选择目标 Bot，请先发送 /bots 查看并 /use 切换。' }
    }
    const allChats = await ctx.listChats(current.botName)
    const chats = allChats.filter((c) => !c.closed)
    if (chats.length === 0) {
      return { command: cmd, reply: `Bot「${current.botName}」当前没有可用会话。` }
    }

    if (arg) {
      if (!/^\d+$/.test(arg)) {
        return { command: cmd, reply: `用法：/chat <序号>（先发送 /chats 查看序号）。` }
      }
      const idx = Number(arg) - 1
      if (idx >= 0 && idx < chats.length) {
        const picked = chats[idx]
        const selected = await ctx.selectTarget(current.botName, picked.sessionId)
        const chatLabel = selected.isHome ? 'Home Chat' : selected.chatTitle
        return {
          command: '/chat',
          reply: `已切换会话：${selected.botName}（${chatLabel}）`
        }
      }
      return { command: cmd, reply: `会话序号超出范围（1-${chats.length}）。` }
    }

    const lines = chats.map((chat, idx) => {
      const active = chat.sessionId === current.sessionId ? ' [当前]' : ''
      const homeTag = isHomeChat(chat) ? ' (Home Chat)' : ''
      return `${idx + 1}. ${chat.title}${homeTag}${active}`
    })
    return {
      command: '/chats',
      reply: `${current.botName} 的会话列表：\n${lines.join('\n')}\n发送 /chat <序号> 可临时切换会话。`
    }
  }

  return null
}
