// Zero-dependency standalone CLI for local.wechat-bridge (Phase 1).
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { pathToFileURL } from 'node:url'
import { BridgeEngine, STORAGE_KEYS } from './core/bridge-engine.ts'
import { IlinkClient, QrLoginSession, maskId, sanitizeError, type IlinkCredentials } from './core/ilink.ts'
import { OrcaCliClient, resolveOrcaBinary } from './core/orca-client.ts'
import { renderQrPng } from './core/qr-png.ts'
import { generateQrCode, renderQrSvg, renderQrUnicode } from './core/qr.ts'
import {
  DEFAULT_LOCK_FILE,
  DEFAULT_QR_PNG_FILE,
  DEFAULT_QR_SVG_FILE,
  DEFAULT_STATE_FILE,
  FileStorageAdapter,
  getLastContextToken,
  inspectBridgeLock,
  writePrivateBinaryAtomic,
  writePrivateFileAtomic,
  type StorageAdapter
} from './core/storage.ts'

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function printHelp(): void {
  stdout.write(
    [
      'WeChat Relay - 通过腾讯 iLink 连接微信与 Orca Bot',
      '',
      '用法：',
      '  wx-bridge login                                申请官方绑定二维码并在终端扫码登录',
      '  wx-bridge run [--bot <Bot名>]                  启动长轮询桥接服务（默认进目标 Bot 的 Home Chat）',
      '  wx-bridge send <文本> | --file <路径>          主动向已绑定主人微信推送纯文本（长文本自动分段）',
      '  wx-bridge send-image <图片路径> [可选说明文字] 向已绑定主人微信发送本地图片',
      '  wx-bridge status [--json]                      只读查看登录状态、Orca 路径与可用 Bot 列表',
      '  wx-bridge logout                               清除本地保存的微信凭据与临时二维码',
      '  wx-bridge help                                 显示本帮助信息',
      '',
      '微信内内置命令：',
      '  /help  /status  /bots  /use <序号或Bot名>  /chats  /chat <序号>',
      ''
    ].join('\n')
  )
}

function parseBotFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--bot' && args[i + 1]) {
      return args[i + 1].trim()
    }
    if (a.startsWith('--bot=')) {
      return a.slice('--bot='.length).trim()
    }
  }
  return undefined
}

function clearLoginImages(): void {
  for (const file of [DEFAULT_QR_PNG_FILE, DEFAULT_QR_SVG_FILE]) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      stdout.write(`请手动删除临时二维码文件：${file}\n`)
    }
  }
}

async function cmdLogin(storage: FileStorageAdapter): Promise<number> {
  const ilink = new IlinkClient()
  const rl = readline.createInterface({ input: stdin, output: stdout })

  let resolved = false
  let exitCode = 1

  const done = new Promise<number>((resolve) => {
    const session = new QrLoginSession(ilink, {
      onQrReady: (url, refreshes) => {
        const qr = generateQrCode(url, 'L')
        const svg = renderQrSvg(qr, { quietZone: 4, moduleSize: 8 })
        writePrivateFileAtomic(DEFAULT_QR_SVG_FILE, svg)
        writePrivateBinaryAtomic(DEFAULT_QR_PNG_FILE, renderQrPng(qr))
        const ascii = renderQrUnicode(qr, { quietZone: 2, invert: true })
        stdout.write(
          `\n[${formatTime(Date.now())}] 请使用手机微信扫描二维码（第 ${refreshes} 次）：\n\n`
        )
        stdout.write(`${ascii}\n\n`)
        stdout.write(`官方扫码链接：${url}\n`)
        stdout.write(`高清 PNG 文件：${DEFAULT_QR_PNG_FILE}（权限 0600）\n`)
        stdout.write(`本地 SVG 文件：${DEFAULT_QR_SVG_FILE}（权限 0600，终端不便扫码时可打开）\n\n`)
      },
      onScanned: () => {
        stdout.write(`[${formatTime(Date.now())}] 已扫码，请在手机微信点击确认…\n`)
      },
      onNeedVerifyCode: (retry) => {
        const prompt = retry
          ? '验证码不匹配，请重新输入手机微信显示的数字验证码：'
          : '请输入手机微信显示的数字验证码：'
        void rl
          .question(prompt)
          .then((answer) => {
            if (resolved) return
            const code = answer.trim()
            if (!code) {
              stdout.write('未输入验证码，已取消。\n')
              session.cancel()
              resolved = true
              resolve(1)
              return
            }
            session.submitVerifyCode(code)
            stdout.write(`[${formatTime(Date.now())}] 已提交验证码，等待微信确认…\n`)
          })
          .catch(() => {
            if (!resolved) {
              session.cancel()
              resolved = true
              resolve(1)
            }
          })
      },
      onRedirect: (newBaseUrl) => {
        stdout.write(`[${formatTime(Date.now())}] 已切换至官方节点：${newBaseUrl}\n`)
      },
      onConfirmed: (creds: IlinkCredentials) => {
        void (async () => {
          const engine = new BridgeEngine({ storage, ilink, skipAutoTargetDiscovery: true })
          await engine.saveCredentials(creds)
          stdout.write('\n微信绑定成功！已保存凭据至：\n')
          stdout.write(`  文件：${storage.filePath}（权限 0600）\n`)
          stdout.write(`  主人 ID：${maskId(creds.ilink_user_id)}\n`)
          stdout.write(`  Bot ID ：${maskId(creds.ilink_bot_id)}\n`)
          stdout.write(`  节点   ：${creds.baseurl}\n`)
          stdout.write('\n接下来运行启动桥接：\n')
          stdout.write(`  node ${process.argv[1] ? process.argv[1].replace(/\/src\/cli\.ts$/, '/bin/wx-bridge.mjs') : 'bin/wx-bridge.mjs'} run\n`)
          resolved = true
          exitCode = 0
          resolve(0)
        })().catch((err) => {
          stdout.write(`保存凭据失败：${err instanceof Error ? err.message : String(err)}\n`)
          resolved = true
          resolve(1)
        })
      },
      onStopped: (reason, isError) => {
        if (!resolved) {
          stdout.write(`\n[${formatTime(Date.now())}] ${reason}\n`)
          resolved = true
          resolve(isError ? 1 : 0)
        }
      }
    })

    const onSignal = (): void => {
      if (!resolved) {
        stdout.write('\n正在取消扫码…\n')
        session.cancel()
        resolved = true
        resolve(130)
      }
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)

    void session.run()
  })

  try {
    exitCode = await done
  } finally {
    clearLoginImages()
    rl.close()
  }
  return exitCode
}

export async function runBridgeCommand(
  storage: StorageAdapter,
  args: readonly string[],
  options?: {
    lockFile?: string
    orcaCli?: OrcaCliClient
    stateFileLabel?: string
    write?: (line: string) => void
  }
): Promise<number> {
  const write = options?.write ?? ((line: string) => stdout.write(line))
  const lockFile = options?.lockFile ?? DEFAULT_LOCK_FILE
  const botOverride = parseBotFlag(args)
  const orcaBin = options?.orcaCli?.command ?? resolveOrcaBinary()
  const orcaCli = options?.orcaCli ?? new OrcaCliClient({ orcaBin })
  const engine = new BridgeEngine({
    storage,
    orcaCli,
    skipAutoTargetDiscovery: Boolean(botOverride),
    lock: { owner: 'cli', lockFile },
    onLog: (entry) => {
      write(`[${formatTime(entry.at)}] [${entry.kind}] ${entry.summary}\n`)
    }
  })

  await engine.init({ autoStartPolling: false })
  const creds = engine.getCredentials()
  if (!creds) {
    write('尚未登录微信账号，请先执行 login 完成扫码绑定。\n')
    return 1
  }

  const preLock = inspectBridgeLock({ lockFile, cleanStale: true })
  if (preLock.locked && !(preLock.owner === 'cli' && preLock.pid === process.pid)) {
    const startRes = engine.startPollingLoop()
    if (!startRes.started) {
      write(`无法启动：${engine.getState().statusText}\n`)
      return 1
    }
  }

  if (botOverride) {
    try {
      await engine.selectTarget(botOverride)
    } catch {
      write('无法选择目标，请检查本地 Bot 和可用会话。\n')
      return 1
    }
  } else {
    try {
      await engine.refreshTargets()
    } catch (err) {
      write(
        `警告：无法刷新 Orca Bot 列表（${err instanceof Error ? err.message : String(err)}），将继续启动。\n`
      )
    }
  }

  const started = engine.startPollingLoop()
  if (!started.started) {
    write(`无法启动：${engine.getState().statusText}\n`)
    return 1
  }

  const state = engine.getState()
  const stateFileLabel =
    options?.stateFileLabel ?? (storage instanceof FileStorageAdapter ? storage.filePath : '-')
  write('=== WeChat Relay 启动 ===\n')
  write(`Orca CLI  : ${orcaBin}\n`)
  write(`绑定主人  : ${maskId(creds.ilink_user_id)}\n`)
  write(`默认目标  : ${state.targetBot ?? '未绑定'}（${state.targetChatTitle ?? '-'}）\n`)
  write(`会话 ID   : ${state.targetSessionId ?? '-'}\n`)
  write(`状态文件  : ${stateFileLabel}\n`)
  write(`进程锁    : ${lockFile} (PID ${process.pid})\n`)
  write('按 Ctrl+C 安全停止。\n\n')

  let resolveExit!: () => void
  const waitExit = new Promise<void>((resolve) => {
    resolveExit = resolve
  })

  let stopping = false
  const shutdown = (): void => {
    if (stopping) return
    stopping = true
    write(`\n[${formatTime(Date.now())}] 正在停止桥接服务…\n`)
    void engine.dispose().finally(() => {
      write(`[${formatTime(Date.now())}] 已安全退出。\n`)
      resolveExit()
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  await waitExit
  return 0
}

async function cmdRun(storage: FileStorageAdapter, args: readonly string[]): Promise<number> {
  return runBridgeCommand(storage, args)
}

async function cmdStatus(storage: FileStorageAdapter, args: readonly string[]): Promise<number> {
  const asJson = args.includes('--json')
  const orcaBin = resolveOrcaBinary()
  const orcaCli = new OrcaCliClient({ orcaBin })
  const engine = new BridgeEngine({
    storage,
    orcaCli,
    lock: { owner: 'cli', lockFile: DEFAULT_LOCK_FILE }
  })

  await engine.init({ autoStartPolling: false, readOnly: true })
  let botListError: string | null = null
  try {
    await engine.refreshTargets(undefined, { persist: false })
  } catch (err) {
    botListError = err instanceof Error ? err.message : String(err)
  }

  const state = engine.getState()
  const payload = {
    stateFile: storage.filePath,
    lockFile: DEFAULT_LOCK_FILE,
    lockOwner: state.lockOwner,
    lockPid: state.lockPid,
    hasContextToken: state.hasContextToken,
    orcaBin,
    connected: state.connected,
    phase: state.phase,
    account: state.account,
    targetBot: state.targetBot,
    targetChatTitle: state.targetChatTitle,
    targetSessionId: state.targetSessionId,
    bots: state.bots,
    botListError
  }

  if (asJson) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return 0
  }

  stdout.write('=== WeChat Relay 状态（只读）===\n')
  stdout.write(`登录状态  : ${state.connected ? '已绑定' : '未登录'}\n`)
  stdout.write(
    `运行锁    : ${state.lockOwner === 'none' ? '空闲' : `${state.lockOwner} (PID ${state.lockPid})`}\n`
  )
  stdout.write(`会话令牌  : ${state.hasContextToken ? '已就绪' : '待刷新'}\n`)
  if (state.account) {
    stdout.write(`主人 ID   : ${state.account.userIdMasked}\n`)
    stdout.write(`Bot ID    : ${state.account.botIdMasked}\n`)
    stdout.write(`官方节点  : ${state.account.baseUrl}\n`)
  }
  stdout.write(`Orca CLI  : ${orcaBin}\n`)
  stdout.write(`状态文件  : ${storage.filePath}\n`)
  stdout.write(
    `默认目标  : ${state.targetBot ?? '未绑定'}（${state.targetChatTitle ?? '-'}）\n`
  )
  stdout.write(`目标会话  : ${state.targetSessionId ?? '-'}\n`)

  if (botListError) {
    stdout.write(`Bot 列表  : 读取失败（${botListError}）\n`)
  } else if (state.bots.length === 0) {
    stdout.write('Bot 列表  : 无\n')
  } else {
    stdout.write(`Bot 列表  : 共 ${state.bots.length} 个\n`)
    for (const bot of state.bots) {
      const remoteTag = bot.isRemote ? ` [远端:${bot.serverName ?? 'remote'}]` : ''
      const pausedTag = bot.paused ? ' [已暂停]' : ''
      const activeTag = bot.name === state.targetBot ? ' <- 默认目标' : ''
      stdout.write(`  - ${bot.name} (${bot.agent})${remoteTag}${pausedTag}${activeTag}\n`)
    }
  }
  return 0
}

export type ParsedSendArgs =
  | { ok: true; text: string; fromFile?: string }
  | { ok: false; error: string }

export function parseSendTextArgs(args: readonly string[]): ParsedSendArgs {
  if (args.length === 0) {
    return {
      ok: false,
      error: '用法：wx-bridge send <文本> 或 wx-bridge send --file <UTF-8文件路径>'
    }
  }

  let filePath: string | null = null
  const positional: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--file') {
      const next = args[i + 1]
      if (!next || next.startsWith('--')) {
        return { ok: false, error: '用法错误：--file 后必须指定文件路径。' }
      }
      filePath = next
      i++
      continue
    }
    if (arg.startsWith('--file=')) {
      const val = arg.slice('--file='.length)
      if (!val.trim()) {
        return { ok: false, error: '用法错误：--file 后必须指定文件路径。' }
      }
      filePath = val
      continue
    }
    positional.push(arg)
  }

  if (filePath !== null) {
    if (positional.length > 0) {
      return { ok: false, error: '用法错误：--file 不能与位置文本参数同时使用。' }
    }
    const resolved = path.resolve(filePath)
    let content: string
    try {
      content = fs.readFileSync(resolved, 'utf8')
    } catch (err) {
      return { ok: false, error: `读取文本文件失败：${sanitizeError(err)}` }
    }
    if (!content.trim()) {
      return { ok: false, error: '发送内容为空：文件内容不能仅包含空白字符。' }
    }
    return { ok: true, text: content, fromFile: resolved }
  }

  const joined = positional.join(' ')
  if (!joined.trim()) {
    return {
      ok: false,
      error: '发送内容为空。用法：wx-bridge send <文本> 或 wx-bridge send --file <UTF-8文件路径>'
    }
  }
  return { ok: true, text: joined }
}

export type SendTextCommandOptions = {
  storage: StorageAdapter
  args: readonly string[]
  ilink?: IlinkClient
  write?: (line: string) => void
}

export async function sendTextCommand(options: SendTextCommandOptions): Promise<number> {
  const write = options.write ?? ((line: string) => stdout.write(line))
  const parsed = parseSendTextArgs(options.args)
  if (!parsed.ok) {
    write(`${parsed.error}\n`)
    return 1
  }

  const engine = new BridgeEngine({ storage: options.storage, skipAutoTargetDiscovery: true })
  await engine.init({ autoStartPolling: false, readOnly: true })
  const creds = engine.getCredentials()
  if (!creds) {
    write('尚未登录微信账号，请先执行 login 完成扫码绑定。\n')
    return 1
  }

  const lastContextToken = await getLastContextToken(options.storage)
  if (!lastContextToken) {
    write(
      '缺少微信会话令牌（lastContextToken），无法主动推送；请先在手机微信给机器人发一句话以刷新令牌后重试。\n'
    )
    return 1
  }

  const ilink = options.ilink ?? new IlinkClient()
  try {
    const sent = await ilink.sendTextMessage(creds, {
      toUserId: creds.ilink_user_id,
      text: parsed.text,
      contextToken: lastContextToken
    })
    const charCount = Array.from(parsed.text.trim()).length
    write(
      `已发送文本到主人微信（${maskId(creds.ilink_user_id)}）：共 ${charCount} 字，分 ${sent.chunksSent} 段${parsed.fromFile ? `（来源：${parsed.fromFile}）` : ''}。\n`
    )
    return 0
  } catch (err) {
    const clean = sanitizeError(err, [creds.bot_token, lastContextToken])
    write(`发送文本失败：${clean}\n`)
    return 1
  }
}

async function cmdSendImage(storage: FileStorageAdapter, args: readonly string[]): Promise<number> {
  const imagePath = args[0]?.trim()
  if (!imagePath) {
    stdout.write('用法：wx-bridge send-image <图片路径> [可选说明文字]\n')
    return 1
  }
  const caption = args.slice(1).join(' ').trim()

  const engine = new BridgeEngine({ storage, skipAutoTargetDiscovery: true })
  await engine.init({ autoStartPolling: false, readOnly: true })
  const creds = engine.getCredentials()
  if (!creds) {
    stdout.write('尚未登录微信账号，请先执行 login 完成扫码绑定。\n')
    return 1
  }

  const lastContextToken = await getLastContextToken(storage)
  const ilink = new IlinkClient()
  try {
    if (caption) {
      await ilink.sendTextMessage(creds, {
        toUserId: creds.ilink_user_id,
        text: caption,
        contextToken: lastContextToken
      })
    }
    const uploaded = await ilink.uploadAndSendImage(creds, {
      toUserId: creds.ilink_user_id,
      filePath: imagePath,
      contextToken: lastContextToken
    })
    stdout.write(
      `已发送图片到主人微信（${maskId(creds.ilink_user_id)}）：${imagePath}（明文 ${uploaded.rawsize} B / 密文 ${uploaded.ciphertextSize} B${caption ? '，附说明文字' : ''}）\n`
    )
    return 0
  } catch (err) {
    const clean = sanitizeError(err, [creds.bot_token, lastContextToken ?? ''])
    stdout.write(`发送图片失败：${clean}\n`)
    return 1
  }
}

async function cmdLogout(storage: FileStorageAdapter): Promise<number> {
  await Promise.all([
    storage.delete(STORAGE_KEYS.botToken),
    storage.delete(STORAGE_KEYS.botId),
    storage.delete(STORAGE_KEYS.baseUrl),
    storage.delete(STORAGE_KEYS.userId),
    storage.delete(STORAGE_KEYS.lastContextToken),
    storage.delete(STORAGE_KEYS.cursor),
    storage.delete(STORAGE_KEYS.sessionSync),
    storage.delete(STORAGE_KEYS.seenMessageIds),
    storage.delete(STORAGE_KEYS.autostart)
  ])
  clearLoginImages()
  stdout.write(`已清除本地微信凭据、游标与临时二维码（${DEFAULT_STATE_FILE}）。\n`)
  return 0
}

async function main(): Promise<void> {
  const [, , rawCmd, ...rest] = process.argv
  const cmd = (rawCmd ?? 'help').toLowerCase()
  const storage = new FileStorageAdapter(DEFAULT_STATE_FILE)

  let code = 0
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp()
  } else if (cmd === 'login') {
    code = await cmdLogin(storage)
  } else if (cmd === 'run') {
    code = await cmdRun(storage, rest)
  } else if (cmd === 'send') {
    code = await sendTextCommand({ storage, args: rest })
  } else if (cmd === 'send-image') {
    code = await cmdSendImage(storage, rest)
  } else if (cmd === 'status') {
    code = await cmdStatus(storage, rest)
  } else if (cmd === 'logout') {
    code = await cmdLogout(storage)
  } else {
    stdout.write(`未知子命令：${rawCmd}\n\n`)
    printHelp()
    code = 1
  }
  process.exitCode = code
}

function isDirectCliEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url
  }
}

if (isDirectCliEntry()) {
  void main()
}
