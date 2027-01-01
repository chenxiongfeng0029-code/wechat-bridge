// Zero-dependency Tencent official iLink Bot protocol client (https://ilinkai.weixin.qq.com).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const CHANNEL_VERSION = '3.0.1/my-wechat-bridge-0.3.0'
export const BOT_AGENT = 'Orca'
export const ILINK_APP_ID = 'bot'
export const ILINK_CLIENT_VERSION = '196609' // 0x00030001
export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
export const MAX_QR_REFRESHES = 3
export const SESSION_EXPIRED_CODE = -14
export const MAX_TEXT_CHUNK_LENGTH = 1800
export const MAX_INBOUND_IMAGE_BYTES = 25 * 1024 * 1024
export const MAX_OUTBOUND_IMAGE_BYTES = 20 * 1024 * 1024
export const CDN_UPLOAD_MAX_RETRIES = 3
export const RETRY_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const

export const UPLOAD_MEDIA_TYPE = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4
} as const

export const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
export type DetectedImageExt = '.png' | '.jpg' | '.gif' | '.webp'

export type IlinkCredentials = {
  bot_token: string
  ilink_bot_id: string
  baseurl: string
  ilink_user_id: string
}

export type QrCodeFetchResponse = {
  qrcode: string
  qrcode_img_content: string
}

export type QrStatusResponse = {
  status: string
  bot_token?: string
  ilink_bot_id?: string
  baseurl?: string
  ilink_user_id?: string
  redirect_host?: string
}

export type IlinkCdnMedia = {
  encrypt_query_param?: string
  aes_key?: string
  encrypt_type?: number
  full_url?: string
}

export type IlinkImageItem = {
  media?: IlinkCdnMedia
  thumb_media?: IlinkCdnMedia
  aeskey?: string
  url?: string
  mid_size?: number
  thumb_size?: number
  thumb_height?: number
  thumb_width?: number
  hd_size?: number
}

export type IlinkMessageItem = {
  type?: number
  msg_id?: string | number
  text_item?: { text?: string }
  voice_item?: { text?: string }
  image_item?: IlinkImageItem
  file_item?: { file_name?: string }
  video_item?: Record<string, unknown>
}

export type GetUploadUrlResponse = {
  ret?: number
  errmsg?: string
  upload_param?: string
  thumb_upload_param?: string
  upload_full_url?: string
}

export type UploadedImageInfo = {
  filekey: string
  downloadEncryptedQueryParam: string
  aeskeyHex: string
  rawsize: number
  ciphertextSize: number
}

export type IlinkMessage = {
  seq?: string | number
  message_id?: string | number
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  create_time_ms?: number
  session_id?: string
  group_id?: string
  message_type?: number
  message_state?: number
  item_list?: IlinkMessageItem[]
  context_token?: string
}

export type GetUpdatesResponse = {
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: IlinkMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}

export type GetConfigResponse = {
  ret?: number
  errmsg?: string
  typing_ticket?: string
}

export type SendMessageResponse = {
  ret?: number
  errmsg?: string
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>

/** Mask sensitive IDs/tokens for logs and UI display. */
export function maskId(value: string | null | undefined): string {
  if (!value) return '-'
  const trimmed = value.trim()
  if (trimmed.length <= 6) return '***'
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`
}

/** Remove bearer tokens, known secrets, and stack noise before surfacing an error message. */
export function sanitizeError(err: unknown, secrets: readonly string[] = []): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'Unknown error')
  msg = msg.replace(/\r?\n[\s\S]*/g, '').trim()
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
  msg = msg.replace(/(bot_token|context_token|verify_code|token|qrcode|encrypt_query_param)=([^&\s]+)/gi, '$1=***')
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      msg = msg.split(secret).join('***')
    }
  }
  if (msg.length > 160) {
    msg = `${msg.slice(0, 157)}...`
  }
  return msg || '请求失败'
}

function assertTrustedTencentUrl(rawUrl: string, label: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid ${label}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use HTTPS`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain credentials`)
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  const validHostChars = /^[a-z0-9.-]+$/.test(host)
  const isAllowedDomain =
    host === 'weixin.qq.com' ||
    host.endsWith('.weixin.qq.com') ||
    host === 'qq.com' ||
    host.endsWith('.qq.com')
  if (!validHostChars || !isAllowedDomain) {
    throw new Error(`Untrusted ${label} host: ${host}`)
  }
  return parsed
}

/** Enforce HTTPS and official Tencent domain whitelist (`*.weixin.qq.com` or `*.qq.com`). */
export function validateIlinkBaseUrl(rawUrl: string): string {
  return assertTrustedTencentUrl(rawUrl, 'iLink base URL').origin
}

/** Enforce HTTPS and official Tencent CDN domain whitelist, preserving full path and query. */
export function validateCdnUrl(rawUrl: string): string {
  return assertTrustedTencentUrl(rawUrl, 'CDN URL').toString()
}

/** Compute AES-128-ECB ciphertext size (PKCS#7 padding to 16-byte boundary). */
export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16
}

/** Encrypt plaintext with AES-128-ECB (default PKCS#7 padding). */
export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error(`AES-128 key must be 16 bytes, got ${key.length}`)
  }
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/** Decrypt ciphertext with AES-128-ECB (default PKCS#7 padding). */
export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error(`AES-128 key must be 16 bytes, got ${key.length}`)
  }
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/**
 * Parse a base64-encoded AES-128 key (supports both official encodings):
 * - base64(16 raw bytes)
 * - base64(32 ASCII hex chars)
 */
export function parseAesKeyBase64(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64.trim(), 'base64')
  if (decoded.length === 16) {
    return decoded
  }
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new Error(
    `Invalid AES key: expected 16 raw bytes or 32-char hex string after base64 decode, got ${decoded.length} bytes`
  )
}

/**
 * Resolve the inbound image AES-128 key per Tencent official pic-decrypt protocol:
 * 1. `image_item.aeskey`: 32-char hex string -> 16B key (or base64 fallback)
 * 2. `image_item.media.aes_key`: base64(16B raw) or base64(32-char ASCII hex)
 * 3. Neither present -> null (plaintext CDN payload)
 */
export function parseInboundImageAesKey(imageItem: IlinkImageItem): Buffer | null {
  const topAesKey = typeof imageItem.aeskey === 'string' ? imageItem.aeskey.trim() : ''
  if (topAesKey) {
    if (/^[0-9a-fA-F]{32}$/.test(topAesKey)) {
      return Buffer.from(topAesKey, 'hex')
    }
    return parseAesKeyBase64(topAesKey)
  }

  const mediaAesKey =
    typeof imageItem.media?.aes_key === 'string' ? imageItem.media.aes_key.trim() : ''
  if (mediaAesKey) {
    return parseAesKeyBase64(mediaAesKey)
  }

  return null
}

/** Detect image extension from magic bytes (PNG / JPEG / GIF / WEBP, default `.jpg`). */
export function detectImageExtension(buf: Buffer): DetectedImageExt {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return '.png'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg'
  }
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return '.gif'
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp'
  }
  return '.jpg'
}

export function buildCdnDownloadUrl(encryptedQueryParam: string, cdnBaseUrl: string): string {
  const base = validateCdnUrl(cdnBaseUrl).replace(/\/+$/, '')
  return `${base}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
}

export function buildCdnUploadUrl(params: {
  cdnBaseUrl: string
  uploadParam: string
  filekey: string
}): string {
  const base = validateCdnUrl(params.cdnBaseUrl).replace(/\/+$/, '')
  return `${base}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`
}

/** Validate `redirect_host` from `scaned_but_redirect` and turn it into an HTTPS origin. */
export function validateRedirectHost(redirectHost: string): string {
  const trimmed = redirectHost.trim()
  if (!trimmed || /[/?#@\s\\]/.test(trimmed)) {
    throw new Error('Invalid redirect_host')
  }
  return validateIlinkBaseUrl(`https://${trimmed}`)
}

export function generateWechatUin(): string {
  const value = crypto.randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(value), 'utf8').toString('base64')
}

export function buildBaseInfo(): { channel_version: string; bot_agent: string } {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: BOT_AGENT
  }
}

export function buildQrFetchHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': generateWechatUin(),
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': ILINK_CLIENT_VERSION
  }
}

export function buildQrStatusHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': ILINK_CLIENT_VERSION
  }
}

export function buildBotApiHeaders(botToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': generateWechatUin(),
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': ILINK_CLIENT_VERSION
  }
}

const LOSSLESS_ID_KEYS = new Set(['message_id', 'msg_id', 'seq'])

/**
 * Lossless JSON parser for uint64 identifiers (`message_id`, `msg_id`, `seq`) and any integer
 * beyond JS safe integer precision. Scans raw JSON without altering string literal contents.
 */
export function parseJsonLosslessInt64<T = unknown>(raw: string): T {
  let out = ''
  let i = 0
  const len = raw.length
  let lastKey: string | null = null
  let expectValueAfterColon = false

  while (i < len) {
    const ch = raw[i]

    // String literal: copy verbatim, track if it is an object key.
    if (ch === '"') {
      const start = i
      i++
      while (i < len) {
        const c = raw[i]
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '"') {
          i++
          break
        }
        i++
      }
      const literal = raw.slice(start, i)
      out += literal

      // Peek past whitespace to see if this string is followed by ':' (i.e. an object key).
      let j = i
      while (j < len && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n')) {
        j++
      }
      if (j < len && raw[j] === ':') {
        try {
          lastKey = JSON.parse(literal) as string
        } catch {
          lastKey = null
        }
        expectValueAfterColon = false
      } else {
        expectValueAfterColon = false
      }
      continue
    }

    if (ch === ':') {
      expectValueAfterColon = true
      out += ch
      i++
      continue
    }

    if (ch === ',' || ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      if (ch !== ',') lastKey = null
      expectValueAfterColon = false
      out += ch
      i++
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      out += ch
      i++
      continue
    }

    // Number token
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i
      if (raw[i] === '-') i++
      while (i < len && raw[i] >= '0' && raw[i] <= '9') i++
      let isFloat = false
      if (i < len && raw[i] === '.') {
        isFloat = true
        i++
        while (i < len && raw[i] >= '0' && raw[i] <= '9') i++
      }
      if (i < len && (raw[i] === 'e' || raw[i] === 'E')) {
        isFloat = true
        i++
        if (i < len && (raw[i] === '+' || raw[i] === '-')) i++
        while (i < len && raw[i] >= '0' && raw[i] <= '9') i++
      }

      const numToken = raw.slice(start, i)
      const isTargetKey = expectValueAfterColon && lastKey !== null && LOSSLESS_ID_KEYS.has(lastKey)
      let needsStringWrap = false
      if (!isFloat) {
        if (isTargetKey) {
          needsStringWrap = true
        } else {
          const digits = numToken.startsWith('-') ? numToken.slice(1) : numToken
          if (digits.length >= 16) {
            const big = BigInt(numToken)
            if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)) {
              needsStringWrap = true
            }
          }
        }
      }

      out += needsStringWrap ? `"${numToken}"` : numToken
      expectValueAfterColon = false
      continue
    }

    // Other literals (true, false, null)
    out += ch
    expectValueAfterColon = false
    i++
  }

  return JSON.parse(out) as T
}

/** Split long outbound text into chunks (default ~1800 chars), preferring paragraph/line breaks. */
export function splitMessageText(text: string, maxLen: number = MAX_TEXT_CHUNK_LENGTH): string[] {
  const normalized = text.trim()
  if (!normalized) return []
  const chars = Array.from(normalized)
  if (chars.length <= maxLen) return [normalized]

  const chunks: string[] = []
  let remaining = normalized

  while (Array.from(remaining).length > maxLen) {
    const codePoints = Array.from(remaining)
    const sliceText = codePoints.slice(0, maxLen).join('')

    let cutAt = sliceText.lastIndexOf('\n\n')
    if (cutAt < Math.floor(sliceText.length * 0.35)) {
      cutAt = sliceText.lastIndexOf('\n')
    }
    if (cutAt < Math.floor(sliceText.length * 0.35)) {
      cutAt = sliceText.lastIndexOf(' ')
    }

    if (cutAt > 0) {
      const part = sliceText.slice(0, cutAt).trimEnd()
      if (part) chunks.push(part)
      remaining = remaining.slice(cutAt).trimStart()
    } else {
      chunks.push(sliceText)
      remaining = codePoints.slice(maxLen).join('').trimStart()
    }
  }

  if (remaining.trim()) {
    chunks.push(remaining.trim())
  }
  return chunks
}

export type ExtractedInbound =
  | {
      kind: 'text'
      dedupId: string
      fromUserId: string
      text: string
      contextToken: string | null
    }
  | {
      kind: 'image'
      dedupId: string
      fromUserId: string
      text: string
      images: IlinkImageItem[]
      contextToken: string | null
    }
  | {
      kind: 'unsupported_media'
      dedupId: string
      fromUserId: string
      mediaLabels: string[]
      contextToken: string | null
    }
  | { kind: 'ignore'; reason: string }

function mediaTypeLabel(type: number | undefined): string {
  switch (type) {
    case 2:
      return '图片'
    case 3:
      return '语音'
    case 4:
      return '文件'
    case 5:
      return '视频'
    default:
      return '媒体'
  }
}

export function extractInboundMessage(msg: IlinkMessage, allowFrom: string): ExtractedInbound {
  if (msg.message_type !== 1) {
    return { kind: 'ignore', reason: 'not_user_message' }
  }
  if (!msg.from_user_id || msg.from_user_id !== allowFrom) {
    return { kind: 'ignore', reason: 'unauthorized_sender' }
  }

  const items = Array.isArray(msg.item_list) ? msg.item_list : []
  const firstItemId = items.find((it) => it.msg_id !== undefined && it.msg_id !== null)?.msg_id
  const rawId =
    msg.message_id !== undefined && msg.message_id !== null
      ? String(msg.message_id)
      : firstItemId !== undefined && firstItemId !== null
        ? String(firstItemId)
        : `${msg.from_user_id}:${String(msg.seq ?? '')}:${String(msg.create_time_ms ?? '')}`

  const textParts: string[] = []
  const imageItems: IlinkImageItem[] = []
  const unsupportedMedia = new Set<string>()

  for (const item of items) {
    if (item.type === 1) {
      const txt = item.text_item?.text?.trim()
      if (txt) textParts.push(txt)
    } else if (item.type === 2) {
      const img = item.image_item
      if (img?.media?.full_url?.trim() || img?.media?.encrypt_query_param?.trim()) {
        imageItems.push(img)
      } else {
        unsupportedMedia.add(mediaTypeLabel(item.type))
      }
    } else if (item.type === 3) {
      const txt = item.voice_item?.text?.trim()
      if (txt) {
        textParts.push(txt)
      } else {
        unsupportedMedia.add('语音（未包含转写文本）')
      }
    } else if (item.type === 4 || item.type === 5) {
      unsupportedMedia.add(mediaTypeLabel(item.type))
    }
  }

  const contextToken =
    typeof msg.context_token === 'string' && msg.context_token.length > 0
      ? msg.context_token
      : null

  if (imageItems.length > 0) {
    return {
      kind: 'image',
      dedupId: rawId,
      fromUserId: msg.from_user_id,
      text: textParts.join('\n'),
      images: imageItems,
      contextToken
    }
  }

  if (textParts.length > 0) {
    return {
      kind: 'text',
      dedupId: rawId,
      fromUserId: msg.from_user_id,
      text: textParts.join('\n'),
      contextToken
    }
  }

  if (unsupportedMedia.size > 0) {
    return {
      kind: 'unsupported_media',
      dedupId: rawId,
      fromUserId: msg.from_user_id,
      mediaLabels: Array.from(unsupportedMedia),
      contextToken
    }
  }

  return { kind: 'ignore', reason: 'empty_message' }
}

/** Combine an optional external AbortSignal with a local timeout. */
function createTimedSignal(
  timeoutMs: number,
  parent?: AbortSignal
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController()
  let timedOut = false

  const onParentAbort = (): void => {
    controller.abort(parent?.reason ?? new Error('Aborted'))
  }
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason ?? new Error('Aborted'))
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('Request timed out'))
  }, timeoutMs)

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    }
  }
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class IlinkClient {
  private readonly fetchImpl: FetchLike

  constructor(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
    this.fetchImpl = fetchImpl
  }

  async fetchBotQrCode(
    baseUrl: string = DEFAULT_ILINK_BASE_URL,
    signal?: AbortSignal
  ): Promise<QrCodeFetchResponse> {
    const origin = validateIlinkBaseUrl(baseUrl)
    const timed = createTimedSignal(15_000, signal)
    try {
      const resp = await this.fetchImpl(`${origin}/ilink/bot/get_bot_qrcode?bot_type=3`, {
        method: 'POST',
        headers: buildQrFetchHeaders(),
        body: JSON.stringify({ local_token_list: [] }),
        signal: timed.signal
      })
      if (!resp.ok) {
        throw new Error(`get_bot_qrcode HTTP ${resp.status}`)
      }
      const raw = await resp.text()
      const data = parseJsonLosslessInt64<Partial<QrCodeFetchResponse>>(raw)
      if (!data.qrcode || !data.qrcode_img_content) {
        throw new Error('get_bot_qrcode missing qrcode fields')
      }
      return {
        qrcode: String(data.qrcode),
        qrcode_img_content: assertTrustedTencentUrl(String(data.qrcode_img_content), 'QR URL').toString()
      }
    } finally {
      timed.cleanup()
    }
  }

  async pollQrCodeStatus(params: {
    baseUrl: string
    qrcode: string
    verifyCode?: string
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<QrStatusResponse> {
    const origin = validateIlinkBaseUrl(params.baseUrl)
    const qs = new URLSearchParams({ qrcode: params.qrcode })
    if (params.verifyCode) {
      qs.set('verify_code', params.verifyCode)
    }
    const timed = createTimedSignal(params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS, params.signal)
    try {
      const resp = await this.fetchImpl(`${origin}/ilink/bot/get_qrcode_status?${qs.toString()}`, {
        method: 'GET',
        headers: buildQrStatusHeaders(),
        signal: timed.signal
      })
      if (!resp.ok) {
        return { status: 'wait' }
      }
      const raw = await resp.text()
      if (!raw.trim()) {
        return { status: 'wait' }
      }
      const data = parseJsonLosslessInt64<Partial<QrStatusResponse>>(raw)
      return {
        status: typeof data.status === 'string' ? data.status : 'wait',
        bot_token: data.bot_token,
        ilink_bot_id: data.ilink_bot_id,
        baseurl: data.baseurl,
        ilink_user_id: data.ilink_user_id,
        redirect_host: data.redirect_host
      }
    } catch (err) {
      if (params.signal?.aborted) {
        throw err
      }
      // Per protocol: timeout or transient network error maps to `wait`.
      return { status: 'wait' }
    } finally {
      timed.cleanup()
    }
  }

  async getUpdates(
    creds: IlinkCredentials,
    cursor: string,
    timeoutMs: number = DEFAULT_LONG_POLL_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<GetUpdatesResponse> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const timed = createTimedSignal(timeoutMs, signal)
    try {
      const resp = await this.fetchImpl(`${origin}/ilink/bot/getupdates`, {
        method: 'POST',
        headers: buildBotApiHeaders(creds.bot_token),
        body: JSON.stringify({
          get_updates_buf: cursor,
          base_info: buildBaseInfo()
        }),
        signal: timed.signal
      })
      if (!resp.ok) {
        throw new Error(`getUpdates HTTP ${resp.status}`)
      }
      const raw = await resp.text()
      if (!raw.trim()) {
        return { ret: 0, msgs: [], get_updates_buf: '' }
      }
      return parseJsonLosslessInt64<GetUpdatesResponse>(raw)
    } catch (err) {
      if (signal?.aborted) {
        throw err
      }
      if (timed.didTimeout()) {
        return { ret: 0, msgs: [], get_updates_buf: '' }
      }
      throw err
    } finally {
      timed.cleanup()
    }
  }

  async notifyStart(creds: IlinkCredentials, signal?: AbortSignal): Promise<void> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const timed = createTimedSignal(10_000, signal)
    try {
      const resp = await this.fetchImpl(`${origin}/ilink/bot/msg/notifystart`, {
        method: 'POST',
        headers: buildBotApiHeaders(creds.bot_token),
        body: JSON.stringify({ base_info: buildBaseInfo() }),
        signal: timed.signal
      })
      if (!resp.ok) {
        throw new Error(`notifyStart HTTP ${resp.status}`)
      }
      const raw = await resp.text()
      if (raw.trim()) {
        const data = parseJsonLosslessInt64<{ ret?: number; errmsg?: string }>(raw)
        if (typeof data.ret === 'number' && data.ret !== 0) {
          throw new Error(`notifyStart ret=${data.ret}`)
        }
      }
    } finally {
      timed.cleanup()
    }
  }

  async notifyStop(creds: IlinkCredentials, signal?: AbortSignal): Promise<void> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const timed = createTimedSignal(1_200, signal)
    try {
      const resp = await this.fetchImpl(`${origin}/ilink/bot/msg/notifystop`, {
        method: 'POST',
        headers: buildBotApiHeaders(creds.bot_token),
        body: JSON.stringify({ base_info: buildBaseInfo() }),
        signal: timed.signal
      })
      if (!resp.ok) {
        throw new Error(`notifyStop HTTP ${resp.status}`)
      }
    } finally {
      timed.cleanup()
    }
  }

  async getConfig(
    creds: IlinkCredentials,
    userId: string,
    contextToken?: string | null,
    signal?: AbortSignal
  ): Promise<string | null> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const timed = createTimedSignal(10_000, signal)
    try {
      const body: Record<string, unknown> = {
        ilink_user_id: userId,
        base_info: buildBaseInfo()
      }
      if (contextToken) {
        body.context_token = contextToken
      }
      const resp = await this.fetchImpl(`${origin}/ilink/bot/getconfig`, {
        method: 'POST',
        headers: buildBotApiHeaders(creds.bot_token),
        body: JSON.stringify(body),
        signal: timed.signal
      })
      if (!resp.ok) return null
      const raw = await resp.text()
      if (!raw.trim()) return null
      const data = parseJsonLosslessInt64<GetConfigResponse>(raw)
      if (data.ret === 0 && typeof data.typing_ticket === 'string' && data.typing_ticket) {
        return data.typing_ticket
      }
      return null
    } finally {
      timed.cleanup()
    }
  }

  async sendTyping(
    creds: IlinkCredentials,
    userId: string,
    typingTicket: string,
    status: 1 | 2,
    signal?: AbortSignal
  ): Promise<void> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const timed = createTimedSignal(8_000, signal)
    try {
      await this.fetchImpl(`${origin}/ilink/bot/sendtyping`, {
        method: 'POST',
        headers: buildBotApiHeaders(creds.bot_token),
        body: JSON.stringify({
          ilink_user_id: userId,
          typing_ticket: typingTicket,
          status,
          base_info: buildBaseInfo()
        }),
        signal: timed.signal
      })
    } finally {
      timed.cleanup()
    }
  }

  async sendTextMessage(
    creds: IlinkCredentials,
    params: {
      toUserId: string
      text: string
      contextToken?: string | null
    },
    signal?: AbortSignal
  ): Promise<{ chunksSent: number }> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const chunks = splitMessageText(params.text, MAX_TEXT_CHUNK_LENGTH)
    if (chunks.length === 0) return { chunksSent: 0 }

    for (const chunk of chunks) {
      const clientId = `orca-wx-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
      const msg: Record<string, unknown> = {
        from_user_id: '',
        to_user_id: params.toUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text: chunk } }]
      }
      if (params.contextToken) {
        msg.context_token = params.contextToken
      }
      const timed = createTimedSignal(15_000, signal)
      try {
        const resp = await this.fetchImpl(`${origin}/ilink/bot/sendmessage`, {
          method: 'POST',
          headers: buildBotApiHeaders(creds.bot_token),
          body: JSON.stringify({
            msg,
            base_info: buildBaseInfo()
          }),
          signal: timed.signal
        })
        if (!resp.ok) {
          throw new Error(`sendMessage HTTP ${resp.status}`)
        }
        const raw = await resp.text()
        if (raw.trim()) {
          const data = parseJsonLosslessInt64<SendMessageResponse>(raw)
          if (typeof data.ret === 'number' && data.ret !== 0) {
            throw new Error(`sendMessage failed (ret=${data.ret})`)
          }
        }
      } finally {
        timed.cleanup()
      }
    }

    return { chunksSent: chunks.length }
  }

  private async readResponseWithByteLimit(resp: Response, maxBytes: number): Promise<Buffer> {
    const contentLengthHeader = resp.headers.get('content-length')
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        void resp.body?.cancel().catch(() => {})
        throw new Error(`CDN download exceeds maximum size (${maxBytes} bytes)`)
      }
    }

    if (!resp.body) {
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.length > maxBytes) {
        throw new Error(`CDN download exceeds maximum size (${maxBytes} bytes)`)
      }
      return buf
    }

    const reader = resp.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new Error(`CDN download exceeds maximum size (${maxBytes} bytes)`)
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        }
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, total)
  }

  /** Download and decrypt an inbound WeChat image from the official Tencent CDN. */
  async downloadInboundImage(
    imageItem: IlinkImageItem,
    options?: {
      cdnBaseUrl?: string
      maxBytes?: number
      timeoutMs?: number
      signal?: AbortSignal
    }
  ): Promise<{ buffer: Buffer; ext: DetectedImageExt }> {
    const cdnBaseUrl = options?.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL
    const maxBytes = options?.maxBytes ?? MAX_INBOUND_IMAGE_BYTES

    const fullUrl = imageItem.media?.full_url?.trim()
    const encParam = imageItem.media?.encrypt_query_param?.trim()
    let downloadUrl: string
    if (fullUrl) {
      downloadUrl = validateCdnUrl(fullUrl)
    } else if (encParam) {
      downloadUrl = buildCdnDownloadUrl(encParam, cdnBaseUrl)
    } else {
      throw new Error('Image item missing media.full_url and media.encrypt_query_param')
    }

    const aesKey = parseInboundImageAesKey(imageItem)
    const timed = createTimedSignal(options?.timeoutMs ?? 60_000, options?.signal)
    try {
      const resp = await this.fetchImpl(downloadUrl, {
        method: 'GET',
        signal: timed.signal
      })
      if (!resp.ok) {
        throw new Error(`CDN image download HTTP ${resp.status}`)
      }
      const rawBytes = await this.readResponseWithByteLimit(resp, maxBytes)
      const plaintext = aesKey ? decryptAesEcb(rawBytes, aesKey) : rawBytes
      if (plaintext.length === 0) {
        throw new Error('Downloaded image is empty')
      }
      return {
        buffer: plaintext,
        ext: detectImageExtension(plaintext)
      }
    } finally {
      timed.cleanup()
    }
  }

  /** Request a pre-signed CDN upload URL via POST /ilink/bot/getuploadurl. */
  async getUploadUrl(
    creds: IlinkCredentials,
    params: {
      filekey: string
      mediaType: number
      toUserId: string
      rawsize: number
      rawfilemd5: string
      filesize: number
      aeskeyHex: string
      noNeedThumb?: boolean
    },
    signal?: AbortSignal
  ): Promise<GetUploadUrlResponse> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const timed = createTimedSignal(15_000, signal)
    try {
      const resp = await this.fetchImpl(`${origin}/ilink/bot/getuploadurl`, {
        method: 'POST',
        headers: buildBotApiHeaders(creds.bot_token),
        body: JSON.stringify({
          filekey: params.filekey,
          media_type: params.mediaType,
          to_user_id: params.toUserId,
          rawsize: params.rawsize,
          rawfilemd5: params.rawfilemd5,
          filesize: params.filesize,
          no_need_thumb: params.noNeedThumb ?? true,
          aeskey: params.aeskeyHex,
          base_info: buildBaseInfo()
        }),
        signal: timed.signal
      })
      if (!resp.ok) {
        throw new Error(`getUploadUrl HTTP ${resp.status}`)
      }
      const raw = await resp.text()
      if (!raw.trim()) {
        throw new Error('getUploadUrl returned empty body')
      }
      const data = parseJsonLosslessInt64<GetUploadUrlResponse>(raw)
      if (typeof data.ret === 'number' && data.ret !== 0) {
        throw new Error(`getUploadUrl failed (ret=${data.ret})`)
      }
      return data
    } finally {
      timed.cleanup()
    }
  }

  /** Encrypt and POST ciphertext bytes to the official WeChat CDN, retrying 5xx/network up to 3 times. */
  async uploadBufferToCdn(params: {
    plaintext: Buffer
    uploadFullUrl?: string
    uploadParam?: string
    filekey: string
    cdnBaseUrl?: string
    aeskey: Buffer
    signal?: AbortSignal
  }): Promise<{ downloadEncryptedQueryParam: string }> {
    const ciphertext = encryptAesEcb(params.plaintext, params.aeskey)
    const trimmedFull = params.uploadFullUrl?.trim()
    let cdnUrl: string
    if (trimmedFull) {
      cdnUrl = validateCdnUrl(trimmedFull)
    } else if (params.uploadParam?.trim()) {
      cdnUrl = buildCdnUploadUrl({
        cdnBaseUrl: params.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL,
        uploadParam: params.uploadParam.trim(),
        filekey: params.filekey
      })
    } else {
      throw new Error('CDN upload URL missing (need upload_full_url or upload_param)')
    }

    let lastError: unknown
    for (let attempt = 1; attempt <= CDN_UPLOAD_MAX_RETRIES; attempt++) {
      if (params.signal?.aborted) {
        throw params.signal.reason ?? new Error('Aborted')
      }
      const timed = createTimedSignal(60_000, params.signal)
      try {
        const res = await this.fetchImpl(cdnUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(ciphertext),
          signal: timed.signal
        })
        if (res.status >= 400 && res.status < 500) {
          const errMsg = res.headers.get('x-error-message') ?? (await res.text().catch(() => ''))
          throw Object.assign(new Error(`CDN upload client error ${res.status}: ${errMsg}`), {
            noRetry: true
          })
        }
        if (res.status !== 200) {
          const errMsg = res.headers.get('x-error-message') ?? `status ${res.status}`
          throw new Error(`CDN upload server error: ${errMsg}`)
        }
        const downloadParam = res.headers.get('x-encrypted-param')?.trim()
        if (!downloadParam) {
          throw new Error('CDN upload response missing x-encrypted-param header')
        }
        return { downloadEncryptedQueryParam: downloadParam }
      } catch (err) {
        if (params.signal?.aborted) throw err
        if ((err as { noRetry?: boolean })?.noRetry) throw err
        lastError = err
      } finally {
        timed.cleanup()
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`CDN upload failed after ${CDN_UPLOAD_MAX_RETRIES} attempts`)
  }

  /** Send a single uploaded image_item via POST /ilink/bot/sendmessage (item_list always length 1). */
  async sendImageMessage(
    creds: IlinkCredentials,
    params: {
      toUserId: string
      downloadEncryptedQueryParam: string
      aeskeyHex: string
      ciphertextSize: number
      contextToken?: string | null
    },
    signal?: AbortSignal
  ): Promise<void> {
    const origin = validateIlinkBaseUrl(creds.baseurl)
    const clientId = `orca-wx-img-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
    const msg: Record<string, unknown> = {
      from_user_id: '',
      to_user_id: params.toUserId,
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      item_list: [
        {
          type: 2,
          image_item: {
            media: {
              encrypt_query_param: params.downloadEncryptedQueryParam,
              aes_key: Buffer.from(params.aeskeyHex, 'utf8').toString('base64'),
              encrypt_type: 1
            },
            mid_size: params.ciphertextSize
          }
        }
      ]
    }
    if (params.contextToken) {
      msg.context_token = params.contextToken
    }

    const timed = createTimedSignal(15_000, signal)
    try {
      const resp = await this.fetchImpl(`${origin}/ilink/bot/sendmessage`, {
        method: 'POST',
        headers: buildBotApiHeaders(creds.bot_token),
        body: JSON.stringify({
          msg,
          base_info: buildBaseInfo()
        }),
        signal: timed.signal
      })
      if (!resp.ok) {
        throw new Error(`sendImageMessage HTTP ${resp.status}`)
      }
      const raw = await resp.text()
      if (raw.trim()) {
        const data = parseJsonLosslessInt64<SendMessageResponse>(raw)
        if (typeof data.ret === 'number' && data.ret !== 0) {
          throw new Error(`sendImageMessage failed (ret=${data.ret})`)
        }
      }
    } finally {
      timed.cleanup()
    }
  }

  /** Validate, AES-128-ECB encrypt, upload to official CDN, and send a local image to WeChat. */
  async uploadAndSendImage(
    creds: IlinkCredentials,
    params: {
      toUserId: string
      filePath: string
      contextToken?: string | null
      cdnBaseUrl?: string
    },
    signal?: AbortSignal
  ): Promise<UploadedImageInfo> {
    const resolvedPath = path.resolve(params.filePath)
    let stat: fs.Stats
    try {
      stat = fs.statSync(resolvedPath)
    } catch {
      throw new Error(`图片文件不存在：${resolvedPath}`)
    }
    if (!stat.isFile()) {
      throw new Error(`路径不是普通文件：${resolvedPath}`)
    }
    const ext = path.extname(resolvedPath).toLowerCase()
    if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
      throw new Error(`不支持的图片格式（${ext || '无扩展名'}），仅支持 png/jpg/jpeg/gif/webp`)
    }
    if (stat.size <= 0) {
      throw new Error(`图片文件为空：${resolvedPath}`)
    }
    if (stat.size > MAX_OUTBOUND_IMAGE_BYTES) {
      throw new Error(`图片超过 20MB 大小限制（当前 ${stat.size} 字节）`)
    }

    const plaintext = fs.readFileSync(resolvedPath)
    const rawsize = plaintext.length
    const rawfilemd5 = crypto.createHash('md5').update(plaintext).digest('hex')
    const filesize = aesEcbPaddedSize(rawsize)
    const filekey = crypto.randomBytes(16).toString('hex')
    const aeskeyBuf = crypto.randomBytes(16)
    const aeskeyHex = aeskeyBuf.toString('hex')

    const uploadResp = await this.getUploadUrl(
      creds,
      {
        filekey,
        mediaType: UPLOAD_MEDIA_TYPE.IMAGE,
        toUserId: params.toUserId,
        rawsize,
        rawfilemd5,
        filesize,
        aeskeyHex,
        noNeedThumb: true
      },
      signal
    )

    const { downloadEncryptedQueryParam } = await this.uploadBufferToCdn({
      plaintext,
      uploadFullUrl: uploadResp.upload_full_url,
      uploadParam: uploadResp.upload_param,
      filekey,
      cdnBaseUrl: params.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL,
      aeskey: aeskeyBuf,
      signal
    })

    await this.sendImageMessage(
      creds,
      {
        toUserId: params.toUserId,
        downloadEncryptedQueryParam,
        aeskeyHex,
        ciphertextSize: filesize,
        contextToken: params.contextToken
      },
      signal
    )

    return {
      filekey,
      downloadEncryptedQueryParam,
      aeskeyHex,
      rawsize,
      ciphertextSize: filesize
    }
  }
}

export type QrLoginCallbacks = {
  onQrReady: (qrcodeImgContent: string, refreshes: number) => void
  onScanned: () => void
  onNeedVerifyCode: (retry: boolean) => void
  onRedirect: (newBaseUrl: string) => void
  onConfirmed: (creds: IlinkCredentials) => void
  onStopped: (reason: string, isError: boolean) => void
}

/**
 * Stateful QR login driver implementing the official iLink QR + PIN + redirect state machine.
 */
export class QrLoginSession {
  private readonly client: IlinkClient
  private readonly callbacks: QrLoginCallbacks
  private readonly abortController = new AbortController()
  private pinResolver: ((code: string) => void) | null = null
  private stagedPin: string | null = null
  private waitingForPin = false

  constructor(client: IlinkClient, callbacks: QrLoginCallbacks) {
    this.client = client
    this.callbacks = callbacks
  }

  cancel(): void {
    this.abortController.abort(new Error('QR login cancelled'))
    if (this.pinResolver) {
      const resolve = this.pinResolver
      this.pinResolver = null
      resolve('')
    }
  }

  submitVerifyCode(code: string): boolean {
    const trimmed = code.trim()
    if (!trimmed) return false
    if (this.pinResolver) {
      const resolve = this.pinResolver
      this.pinResolver = null
      this.waitingForPin = false
      resolve(trimmed)
      return true
    }
    if (this.waitingForPin) {
      this.stagedPin = trimmed
      this.waitingForPin = false
      return true
    }
    return false
  }

  private waitForPin(): Promise<string> {
    if (this.stagedPin) {
      const pin = this.stagedPin
      this.stagedPin = null
      return Promise.resolve(pin)
    }
    this.waitingForPin = true
    return new Promise((resolve) => {
      if (this.abortController.signal.aborted) {
        this.waitingForPin = false
        resolve('')
        return
      }
      this.pinResolver = resolve
    })
  }

  async run(): Promise<void> {
    const signal = this.abortController.signal
    let activeBaseUrl = DEFAULT_ILINK_BASE_URL
    let refreshCount = 1

    try {
      let qr = await this.client.fetchBotQrCode(activeBaseUrl, signal)
      if (signal.aborted) return
      this.callbacks.onQrReady(qr.qrcode_img_content, refreshCount)

      let pendingVerifyCode: string | undefined

      while (!signal.aborted) {
        const sentVerifyCode = pendingVerifyCode
        const res = await this.client.pollQrCodeStatus({
          baseUrl: activeBaseUrl,
          qrcode: qr.qrcode,
          verifyCode: sentVerifyCode,
          signal
        })
        if (signal.aborted) return

        const status = res.status || 'wait'

        if (status === 'wait') {
          continue
        }

        if (status === 'scaned') {
          if (sentVerifyCode) {
            pendingVerifyCode = undefined
            this.stagedPin = null
          }
          this.callbacks.onScanned()
          continue
        }

        if (status.includes('need_verifycode')) {
          const isRetry = Boolean(sentVerifyCode)
          pendingVerifyCode = undefined
          this.callbacks.onNeedVerifyCode(isRetry)
          const code = await this.waitForPin()
          if (signal.aborted || !code) return
          pendingVerifyCode = code
          continue
        }

        if (status === 'scaned_but_redirect') {
          if (res.redirect_host) {
            activeBaseUrl = validateRedirectHost(res.redirect_host)
            this.callbacks.onRedirect(activeBaseUrl)
          }
          this.callbacks.onScanned()
          continue
        }

        if (status === 'binded_redirect') {
          this.callbacks.onStopped('该微信账号已绑定其他客户端，请先解绑后重试', true)
          return
        }

        if (status === 'expired' || status === 'verify_code_blocked') {
          pendingVerifyCode = undefined
          this.stagedPin = null
          refreshCount += 1
          if (refreshCount > MAX_QR_REFRESHES) {
            const msg =
              status === 'verify_code_blocked'
                ? '验证码失败次数过多，请重新生成二维码'
                : '二维码已多次过期，请重新生成二维码'
            this.callbacks.onStopped(msg, true)
            return
          }
          activeBaseUrl = DEFAULT_ILINK_BASE_URL
          qr = await this.client.fetchBotQrCode(activeBaseUrl, signal)
          if (signal.aborted) return
          this.callbacks.onQrReady(qr.qrcode_img_content, refreshCount)
          continue
        }

        if (status === 'confirmed') {
          if (!res.bot_token || !res.ilink_bot_id || !res.ilink_user_id) {
            this.callbacks.onStopped('微信登录响应缺少必要凭据字段', true)
            return
          }
          const finalBaseUrl = res.baseurl
            ? validateIlinkBaseUrl(res.baseurl)
            : validateIlinkBaseUrl(activeBaseUrl)
          this.callbacks.onConfirmed({
            bot_token: res.bot_token,
            ilink_bot_id: res.ilink_bot_id,
            baseurl: finalBaseUrl,
            ilink_user_id: res.ilink_user_id
          })
          return
        }
      }
    } catch (err) {
      if (signal.aborted) return
      this.callbacks.onStopped(`扫码流程异常：${sanitizeError(err)}`, true)
    }
  }
}
