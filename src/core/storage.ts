// StorageAdapter contract + atomic, restricted-permission FileStorageAdapter + single-instance lock.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BridgeLockOwner, BridgeLockOwnerState } from './types.ts'

export const DEFAULT_BRIDGE_DIR = path.join(os.homedir(), '.my-wechat-bridge')
export const DEFAULT_STATE_FILE = path.join(DEFAULT_BRIDGE_DIR, 'state.json')
export const DEFAULT_LOCK_FILE = path.join(DEFAULT_BRIDGE_DIR, 'bridge.lock')
export const DEFAULT_QR_PNG_FILE = path.join(DEFAULT_BRIDGE_DIR, 'login-qr.png')
export const DEFAULT_QR_SVG_FILE = path.join(DEFAULT_BRIDGE_DIR, 'qrcode.svg')
export const DEFAULT_INBOX_DIR = path.join(DEFAULT_BRIDGE_DIR, 'inbox')
export const LAST_CONTEXT_TOKEN_KEY = 'lastContextToken'

export type BridgeLockInfo = {
  pid: number
  owner: BridgeLockOwner
  startedAt: number
}

export type BridgeLockOptions = {
  lockFile?: string
  pid?: number
  isPidAlive?: (pid: number) => boolean
}

export type AcquireBridgeLockResult =
  | { acquired: true; lock: BridgeLockInfo }
  | { acquired: false; holder: BridgeLockInfo }

export type BridgeLockInspectResult = {
  locked: boolean
  owner: BridgeLockOwnerState
  pid: number | null
  startedAt: number | null
  staleCleared: boolean
}

export interface StorageAdapter {
  get<T = unknown>(key: string): Promise<T | null>
  set<T = unknown>(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
}

export class MemoryStorageAdapter implements StorageAdapter {
  private readonly store = new Map<string, unknown>()

  constructor(initial?: Record<string, unknown>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        this.store.set(k, v)
      }
    }
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    if (!this.store.has(key)) return null
    return this.store.get(key) as T
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    this.store.set(key, value)
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key)
  }

  snapshot(): Record<string, unknown> {
    return Object.fromEntries(this.store.entries())
  }
}

/**
 * Atomic JSON file store with restricted POSIX permissions (dir 0700, file 0600).
 * Writes go through a serialized queue and temp-file rename so concurrent set() calls never clobber.
 */
export class FileStorageAdapter implements StorageAdapter {
  readonly filePath: string
  readonly dirPath: string
  private writeChain: Promise<void> = Promise.resolve()

  constructor(filePath: string = DEFAULT_STATE_FILE) {
    this.filePath = path.resolve(filePath)
    this.dirPath = path.dirname(this.filePath)
  }

  private ensurePrivateDir(): void {
    fs.mkdirSync(this.dirPath, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(this.dirPath, 0o700)
    } catch {
      // Best-effort on platforms/filesystems that ignore POSIX chmod.
    }
  }

  private readAllSync(): Record<string, unknown> {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      if (!raw.trim()) return {}
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`State file must contain a JSON object: ${this.filePath}`)
      }
      return parsed as Record<string, unknown>
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return {}
      throw err
    }
  }

  private writeAllSync(data: Record<string, unknown>): void {
    this.ensurePrivateDir()
    const payload = `${JSON.stringify(data, null, 2)}\n`
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      try {
        fs.chmodSync(tmpPath, 0o600)
      } catch {
        // Ignore on filesystems without POSIX modes.
      }
      fs.renameSync(tmpPath, this.filePath)
      try {
        fs.chmodSync(this.filePath, 0o600)
      } catch {
        // Ignore on filesystems without POSIX modes.
      }
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // Temp file may not exist yet.
      }
      throw err
    }
  }

  private mutate(fn: (data: Record<string, unknown>) => void): Promise<void> {
    const run = async (): Promise<void> => {
      const data = this.readAllSync()
      fn(data)
      this.writeAllSync(data)
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    await this.writeChain
    const data = this.readAllSync()
    if (!Object.prototype.hasOwnProperty.call(data, key)) return null
    const val = data[key]
    return val === undefined ? null : (val as T)
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    await this.mutate((data) => {
      data[key] = value
    })
  }

  async delete(key: string): Promise<void> {
    await this.mutate((data) => {
      delete data[key]
    })
  }
}

/** Write a private text file (e.g. qrcode.svg) inside a 0700 directory with 0600 permissions atomically. */
export function writePrivateFileAtomic(filePath: string, content: string): void {
  writePrivateBinaryAtomic(filePath, Buffer.from(content, 'utf8'))
}

/** Write a private binary file (e.g. inbound image) inside a 0700 directory with 0600 permissions atomically. */
export function writePrivateBinaryAtomic(filePath: string, content: Buffer): void {
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    // Ignore on non-POSIX filesystems.
  }
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
  try {
    fs.writeFileSync(tmpPath, content, { mode: 0o600 })
    try {
      fs.chmodSync(tmpPath, 0o600)
    } catch {
      // Ignore on non-POSIX filesystems.
    }
    fs.renameSync(tmpPath, resolved)
    try {
      fs.chmodSync(resolved, 0o600)
    } catch {
      // Ignore on non-POSIX filesystems.
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore.
    }
    throw err
  }
}

/** Persist the most recent inbound context_token alongside ilink_user_id for proactive CLI sends. */
export async function saveLastContextToken(
  storage: StorageAdapter,
  contextToken: string | null | undefined
): Promise<void> {
  const trimmed = typeof contextToken === 'string' ? contextToken.trim() : ''
  if (!trimmed) return
  await storage.set(LAST_CONTEXT_TOKEN_KEY, trimmed)
}

/** Read the persisted most recent inbound context_token, if any. */
export async function getLastContextToken(storage: StorageAdapter): Promise<string | null> {
  const value = await storage.get<unknown>(LAST_CONTEXT_TOKEN_KEY)
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/** Check whether a POSIX PID is currently alive using signal 0. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'EPERM'
  }
}

function readLockFileRaw(lockFile: string): { exists: boolean; info: BridgeLockInfo | null } {
  let raw: string
  try {
    raw = fs.readFileSync(lockFile, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { exists: false, info: null }
    throw err
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, info: null }
    }
    const obj = parsed as Record<string, unknown>
    const pid = obj.pid
    const owner = obj.owner
    const startedAt = obj.startedAt
    if (
      typeof pid === 'number' &&
      Number.isInteger(pid) &&
      pid > 0 &&
      (owner === 'cli' || owner === 'plugin') &&
      typeof startedAt === 'number' &&
      Number.isFinite(startedAt)
    ) {
      return { exists: true, info: { pid, owner, startedAt } }
    }
    return { exists: true, info: null }
  } catch {
    return { exists: true, info: null }
  }
}

function ensurePrivateParentDir(filePath: string): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    // Ignore on filesystems without POSIX modes.
  }
}

/**
 * Inspect the single-instance bridge lock.
 * Automatically removes stale locks whose owner PID is no longer alive (unless cleanStale=false).
 */
export function inspectBridgeLock(options?: {
  lockFile?: string
  isPidAlive?: (pid: number) => boolean
  cleanStale?: boolean
}): BridgeLockInspectResult {
  const lockFile = path.resolve(options?.lockFile ?? DEFAULT_LOCK_FILE)
  const checkAlive = options?.isPidAlive ?? isProcessAlive
  const cleanStale = options?.cleanStale ?? true

  const { exists, info } = readLockFileRaw(lockFile)
  if (!exists) {
    return { locked: false, owner: 'none', pid: null, startedAt: null, staleCleared: false }
  }

  if (!info || !checkAlive(info.pid)) {
    let staleCleared = false
    if (cleanStale) {
      try {
        fs.unlinkSync(lockFile)
        staleCleared = true
      } catch {
        // Ignore if another process already removed it.
      }
    }
    return { locked: false, owner: 'none', pid: null, startedAt: null, staleCleared }
  }

  return {
    locked: true,
    owner: info.owner,
    pid: info.pid,
    startedAt: info.startedAt,
    staleCleared: false
  }
}

/**
 * Acquire the single-instance bridge lock atomically (`O_CREAT | O_EXCL`).
 * Stale locks from dead processes are cleaned up automatically before retrying.
 */
export function acquireBridgeLock(
  owner: BridgeLockOwner,
  options?: BridgeLockOptions
): AcquireBridgeLockResult {
  const lockFile = path.resolve(options?.lockFile ?? DEFAULT_LOCK_FILE)
  const myPid = options?.pid ?? process.pid
  const checkAlive = options?.isPidAlive ?? isProcessAlive

  ensurePrivateParentDir(lockFile)

  for (let attempt = 0; attempt < 3; attempt++) {
    const lock: BridgeLockInfo = { pid: myPid, owner, startedAt: Date.now() }
    const payload = `${JSON.stringify(lock, null, 2)}\n`
    try {
      fs.writeFileSync(lockFile, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      try {
        fs.chmodSync(lockFile, 0o600)
      } catch {
        // Ignore on filesystems without POSIX modes.
      }
      return { acquired: true, lock }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw err
    }

    const { exists, info } = readLockFileRaw(lockFile)
    if (!exists) {
      continue
    }

    if (info) {
      if (info.pid === myPid && info.owner === owner) {
        return { acquired: true, lock: info }
      }
      if (checkAlive(info.pid)) {
        return { acquired: false, holder: info }
      }
    }

    // Stale or malformed lock file: remove and retry atomic acquisition.
    try {
      fs.unlinkSync(lockFile)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') throw err
    }
  }

  const finalCheck = readLockFileRaw(lockFile)
  if (finalCheck.info) {
    return { acquired: false, holder: finalCheck.info }
  }
  throw new Error(`Failed to acquire bridge lock: ${lockFile}`)
}

/**
 * Release the single-instance bridge lock only if it is currently held by `pid`
 * (and optionally matching `owner`). Never deletes another live process's lock.
 */
export function releaseBridgeLock(
  pid: number = process.pid,
  options?: { lockFile?: string; owner?: BridgeLockOwner }
): boolean {
  const lockFile = path.resolve(options?.lockFile ?? DEFAULT_LOCK_FILE)
  const { exists, info } = readLockFileRaw(lockFile)
  if (!exists || !info) return false
  if (info.pid !== pid) return false
  if (options?.owner && info.owner !== options.owner) return false
  try {
    fs.unlinkSync(lockFile)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return false
    throw err
  }
}

export function formatLockConflictMessage(
  holder: { owner: BridgeLockOwner; pid: number },
  requester: BridgeLockOwner
): string {
  if (holder.owner === 'cli' && requester === 'plugin') {
    return `外部 CLI 正在运行（PID ${holder.pid}），请先停止后再启动插件托管`
  }
  if (holder.owner === 'plugin' && requester === 'cli') {
    return `Orca 插件正在运行（PID ${holder.pid}），请先在插件面板停止托管后再启动 CLI`
  }
  if (holder.owner === 'cli') {
    return `另一个 CLI 实例正在运行（PID ${holder.pid}），请先停止后再启动`
  }
  return `另一个插件实例正在运行（PID ${holder.pid}），请先停止后再启动`
}
