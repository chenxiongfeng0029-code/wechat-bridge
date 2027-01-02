import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { IlinkClient } from './core/ilink'
import { OrcaCliClient } from './core/orca-client'
import {
  FileStorageAdapter,
  acquireBridgeLock,
  inspectBridgeLock,
  releaseBridgeLock
} from './core/storage'
import * as main from './worker'

function jsonResp(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.fail('Timed out waiting for condition')
}

afterEach(() => {
  main.__setWorkerDepsForTest(null)
})

test('restores credentials, polls updates, deduplicates uint64 IDs, handles typing and commands', async () => {
  const sentMessages: Array<{ to: string; text: string; ctx?: string }> = []
  const typingStatuses: number[] = []
  let notifyStartCount = 0
  let notifyStopCount = 0
  let getUpdatesCall = 0

  const ilink = new IlinkClient(async (input, init) => {
    const url = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : {}

    if (url.endsWith('/msg/notifystart')) {
      notifyStartCount++
      return jsonResp({ ret: 0 })
    }
    if (url.endsWith('/msg/notifystop')) {
      notifyStopCount++
      return jsonResp({ ret: 0 })
    }
    if (url.endsWith('/getconfig')) {
      return jsonResp({ ret: 0, typing_ticket: 'ticket_xyz' })
    }
    if (url.endsWith('/sendtyping')) {
      typingStatuses.push(body.status)
      return jsonResp({ ret: 0 })
    }
    if (url.endsWith('/sendmessage')) {
      sentMessages.push({
        to: body.msg.to_user_id,
        text: body.msg.item_list[0].text_item.text,
        ctx: body.msg.context_token
      })
      return jsonResp({ ret: 0 })
    }
    if (url.endsWith('/getupdates')) {
      getUpdatesCall++
      if (getUpdatesCall === 1) {
        return jsonResp(
          '{"ret":0,"get_updates_buf":"cursor_v2","msgs":[' +
            '{"message_id":9007199254740993,"message_type":2,"from_user_id":"demo_owner_12345","item_list":[{"type":1,"text_item":{"text":"bot echo"}}]},' +
            '{"message_id":9007199254740994,"message_type":1,"from_user_id":"demo_stranger","item_list":[{"type":1,"text_item":{"text":"intruder"}}]},' +
            '{"message_id":9007199254740995,"message_type":1,"from_user_id":"demo_owner_12345","context_token":"ctx_1","item_list":[{"type":1,"text_item":{"text":"/help"}}]},' +
            '{"message_id":9007199254740995,"message_type":1,"from_user_id":"demo_owner_12345","context_token":"ctx_1","item_list":[{"type":1,"text_item":{"text":"/help"}}]},' +
            '{"message_id":9007199254740996,"message_type":1,"from_user_id":"demo_owner_12345","context_token":"ctx_2","item_list":[{"type":3,"voice_item":{"text":"帮我总结秘密内容XYZ"}}]},' +
            '{"message_id":9007199254740997,"message_type":1,"from_user_id":"demo_owner_12345","context_token":"ctx_3","item_list":[{"type":2,"image_item":{}}]}' +
            ']}'
        )
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        })
      })
    }
    throw new Error(`Unexpected URL ${url}`)
  })

  let orcaSendCalls = 0
  const orcaCli = new OrcaCliClient({
    orcaBin: 'mock-orca-bin',
    runner: async (_cmd, args) => {
      const sub = `${args[0]} ${args[1]}`
      if (sub === 'agent read') {
        const entries =
          orcaSendCalls === 0
            ? []
            : [
                { kind: 'message', role: 'user', text: '帮我总结秘密内容XYZ' },
                { kind: 'message', role: 'assistant', text: '这是 DemoBot 的回复内容' }
              ]
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { entries } })
        }
      }
      if (sub === 'agent send') {
        orcaSendCalls++
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { requestId: 'req-1' } })
        }
      }
      if (sub === 'agent wait') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } })
        }
      }
      return { exitCode: 0, stderr: '', stdout: '{}' }
    }
  })

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-worker-main-'))
  const lockFile = path.join(tmpDir, 'bridge.lock')
  try {
    main.__setWorkerDepsForTest({
      ilink,
      orcaCli,
      lockFile,
      backoffMs: [10],
      skipAutoTargetDiscovery: true
    })

    const host = mockHost({
      storage: {
        bot_token: 'super_secret_bot_token',
        ilink_bot_id: 'ilink_bot_001',
        baseurl: 'https://ilinkai.weixin.qq.com',
        ilink_user_id: 'demo_owner_12345',
        targetBot: 'DemoBot',
        targetSessionId: 'orca_session_id:demo-home',
        targetChatTitle: 'Home',
        autostart: true
      }
    })

    const worker = await mountWorker(main, { host })
    await waitFor(() => sentMessages.length === 3)

    assert.equal(notifyStartCount, 1)
    assert.equal(orcaSendCalls, 1)
    assert.deepEqual(typingStatuses, [1, 2])
    assert.ok(sentMessages[0].text.includes('/bots'))
    assert.equal(sentMessages[1].text, '这是 DemoBot 的回复内容')
    assert.equal(sentMessages[1].ctx, 'ctx_2')
    assert.ok(sentMessages[2].text.includes('暂不支持处理图片'))

    const stored = host.data().storage
    assert.equal(stored.get_updates_buf, 'cursor_v2')
    assert.deepEqual(stored.seenMessageIds, [
      '9007199254740995',
      '9007199254740996',
      '9007199254740997'
    ])

    const state = await worker.request('bridge.state')
    assert.equal(state.lockOwner, 'plugin')
    assert.equal(state.lockPid, process.pid)
    assert.equal(state.hasContextToken, true)
    assert.equal(state.orcaCliPath, 'mock-orca-bin')

    const serializedLogs = JSON.stringify(state.events)
    assert.equal(serializedLogs.includes('super_secret_bot_token'), false)
    assert.equal(serializedLogs.includes('秘密内容XYZ'), false)

    await worker.deactivate()
    assert.equal(notifyStopCount, 1)
    assert.equal(inspectBridgeLock({ lockFile }).locked, false)
    assert.deepEqual(worker.refusals, [])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('stays read-only standby when external CLI holds bridge.lock, blocks bridge.start, and takes over after CLI stops', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-worker-lock-'))
  const stateFile = path.join(tmpDir, 'state.json')
  const lockFile = path.join(tmpDir, 'bridge.lock')
  try {
    const storage = new FileStorageAdapter(stateFile)
    await storage.set('bot_token', 'tok_shared')
    await storage.set('ilink_bot_id', 'bot_shared_01')
    await storage.set('baseurl', 'https://ilinkai.weixin.qq.com')
    await storage.set('ilink_user_id', 'demo_owner_shared')
    await storage.set('lastContextToken', 'ctx_from_cli')
    await storage.set('targetBot', 'DemoBot')
    await storage.set('targetSessionId', 'orca_session_id:home-1')
    await storage.set('targetChatTitle', 'Home')

    const alivePids = new Set<number>([12001, process.pid])
    const isPidAlive = (pid: number): boolean => alivePids.has(pid)
    const cliLock = acquireBridgeLock('cli', { lockFile, pid: 12001, isPidAlive })
    assert.equal(cliLock.acquired, true)

    let pollCount = 0
    const ilink = new IlinkClient(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/getupdates')) {
        pollCount++
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          })
        })
      }
      return jsonResp({ ret: 0 })
    })

    main.__setWorkerDepsForTest({
      storage,
      lockFile,
      isPidAlive,
      ilink,
      orcaCli: new OrcaCliClient({
        orcaBin: '/Applications/Orca.app/Contents/Resources/bin/orca',
        runner: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      }),
      backoffMs: [10],
      skipAutoTargetDiscovery: true
    })

    const worker = await mountWorker(main, { host: mockHost() })

    // 1. Activate must remain read-only standby and NOT start polling
    const initialState = await worker.request('bridge.state')
    assert.equal(initialState.connected, true)
    assert.equal(initialState.running, false)
    assert.equal(initialState.lockOwner, 'cli')
    assert.equal(initialState.lockPid, 12001)
    assert.equal(initialState.hasContextToken, true)
    assert.equal(initialState.orcaCliPath, '/Applications/Orca.app/Contents/Resources/bin/orca')
    assert.equal(pollCount, 0)

    // 2. Explicit bridge.start must be safely rejected without starting a second poller
    const rejected = await worker.request('bridge.start')
    assert.equal(rejected.running, false)
    assert.equal(rejected.lockOwner, 'cli')
    assert.equal(rejected.lockPid, 12001)
    assert.ok(rejected.statusText.includes('外部 CLI 正在运行（PID 12001）'))
    assert.equal(pollCount, 0)

    // 3. Once external CLI stops and releases lock, bridge.start acquires plugin lock cleanly
    assert.equal(releaseBridgeLock(12001, { lockFile }), true)
    const afterCliStop = await worker.request('bridge.state')
    assert.equal(afterCliStop.lockOwner, 'none')
    assert.equal(afterCliStop.lockPid, null)

    const started = await worker.request('bridge.start')
    assert.equal(started.running, true)
    assert.equal(started.lockOwner, 'plugin')
    assert.equal(started.lockPid, process.pid)
    await waitFor(() => pollCount === 1)

    await worker.deactivate()
    assert.equal(inspectBridgeLock({ lockFile, isPidAlive }).locked, false)
    assert.deepEqual(worker.refusals, [])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('supports bridge.send.test (success, missing token, sanitized error) and bridge.target.select default Home Chat', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-worker-send-'))
  const stateFile = path.join(tmpDir, 'state.json')
  const lockFile = path.join(tmpDir, 'bridge.lock')
  try {
    const storage = new FileStorageAdapter(stateFile)
    await storage.set('bot_token', 'secret_worker_tok_777')
    await storage.set('ilink_bot_id', 'bot_send_02')
    await storage.set('baseurl', 'https://ilinkai.weixin.qq.com')
    await storage.set('ilink_user_id', 'demo_owner_send_02')
    await storage.set('autostart', false)

    let failSend = false
    const sentPayloads: Array<{ to: string; text: string; ctx?: string }> = []
    const ilink = new IlinkClient(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/sendmessage')) {
        if (failSend) {
          throw new Error('Upstream rejected Bearer secret_worker_tok_777 ctx=ctx_secret_555')
        }
        const body = JSON.parse(String(init?.body))
        sentPayloads.push({
          to: body.msg.to_user_id,
          text: body.msg.item_list[0].text_item.text,
          ctx: body.msg.context_token
        })
        return jsonResp({ ret: 0 })
      }
      return jsonResp({ ret: 0 })
    })

    const orcaCli = new OrcaCliClient({
      orcaBin: '/mock/orca',
      runner: async (_cmd, args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ bots: [{ id: 'demo', name: 'DemoBot' }] })
          }
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                chats: [
                  { id: 'chat-side', title: '临时讨论', home: false, closed: false },
                  { id: 'chat-home', title: 'Home', home: true, closed: false }
                ]
              }
            })
          }
        }
        return { exitCode: 0, stderr: '', stdout: '{}' }
      }
    })

    main.__setWorkerDepsForTest({
      storage,
      lockFile,
      ilink,
      orcaCli,
      skipAutoTargetDiscovery: true
    })

    const worker = await mountWorker(main, { host: mockHost() })

    // 1. Missing lastContextToken -> fails gracefully with clear Chinese guidance
    const noTokenRes = await worker.request('bridge.send.test', { text: '你好' })
    assert.equal(noTokenRes.ok, false)
    assert.ok(noTokenRes.message.includes('lastContextToken'))
    assert.equal(noTokenRes.state.hasContextToken, false)

    // 2. Once lastContextToken exists in shared state.json, proactive send succeeds
    await storage.set('lastContextToken', 'ctx_secret_555')
    const okRes = await worker.request('bridge.send.test', { text: '插件推送验证' })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.chunksSent, 1)
    assert.equal(okRes.state.hasContextToken, true)
    assert.deepEqual(sentPayloads, [
      { to: 'demo_owner_send_02', text: '插件推送验证', ctx: 'ctx_secret_555' }
    ])

    // 3. Upstream failure redacts secrets
    failSend = true
    const errRes = await worker.request('bridge.send.test', { text: '失败测试' })
    assert.equal(errRes.ok, false)
    assert.equal(errRes.message.includes('secret_worker_tok_777'), false)
    assert.equal(errRes.message.includes('ctx_secret_555'), false)

    // 4. Selecting a Bot without sessionId always defaults to its Home Chat
    const afterSelect = await worker.request('bridge.target.select', { botName: 'DemoBot' })
    assert.equal(afterSelect.targetBot, 'DemoBot')
    assert.equal(afterSelect.targetSessionId, 'orca_session_id:chat-home')
    assert.equal(afterSelect.targetChatTitle, 'Home')

    await worker.deactivate()
    assert.deepEqual(worker.refusals, [])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('handles -14 session expiry (releasing lock) and disconnect credential cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-worker-exp-'))
  const lockFile = path.join(tmpDir, 'bridge.lock')
  try {
    const ilink = new IlinkClient(async (input) => {
      const url = String(input)
      if (url.endsWith('/getupdates')) {
        return jsonResp({ ret: 0, errcode: -14, errmsg: 'session expired' })
      }
      return jsonResp({ ret: 0 })
    })

    main.__setWorkerDepsForTest({
      ilink,
      lockFile,
      orcaCli: new OrcaCliClient({
        runner: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      }),
      backoffMs: [10],
      skipAutoTargetDiscovery: true
    })

    const host = mockHost({
      storage: {
        bot_token: 'tok_expired',
        ilink_bot_id: 'bot_1',
        baseurl: 'https://ilinkai.weixin.qq.com',
        ilink_user_id: 'demo_owner_1',
        targetBot: 'DemoBot',
        targetSessionId: 'orca_session_id:abc',
        targetChatTitle: 'Home'
      }
    })

    const worker = await mountWorker(main, { host })
    await waitFor(() =>
      worker.posts.some(
        (p) =>
          p.event === 'bridge.state.changed' &&
          (p.payload as { phase?: string })?.phase === 'session_expired'
      )
    )

    const expiredState = await worker.request('bridge.state')
    assert.equal(expiredState.phase, 'session_expired')
    assert.equal(expiredState.running, false)
    assert.equal(expiredState.lockOwner, 'none')
    assert.equal(inspectBridgeLock({ lockFile }).locked, false)

    const afterDisconnect = await worker.request('bridge.disconnect')
    assert.equal(afterDisconnect.phase, 'disconnected')
    assert.equal(afterDisconnect.account, null)
    assert.equal(host.data().storage.bot_token, undefined)
    assert.equal(host.data().storage.ilink_user_id, undefined)
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('opens the contributed panel from the status bar command for Git and local installs', async () => {
  for (const key of ['chenxiongfeng0029-code.wechat-bridge', 'local.wechat-bridge']) {
    const calls: string[][] = []
    const orcaCli = new OrcaCliClient({
      orcaBin: 'mock-orca-bin',
      runner: async (_, args) => {
        calls.push([...args])
        const plugins = [
          { pluginKey: 'other.wechat-bridge', status: 'running' },
          { pluginKey: key, status: 'running' }
        ]
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { plugins } }), stderr: '' }
      }
    })
    main.__setWorkerDepsForTest({ orcaCli, skipAutoTargetDiscovery: true })
    const worker = await mountWorker(main)
    try {
      await worker.command('wechat-bridge.open')
      assert.deepEqual(calls, [
        ['plugin', 'list', '--json'],
        ['plugin', 'open', key, '--panel', 'wechat-bridge', '--json']
      ])
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  }
})

test('reports a failed panel open without exposing CLI output', async () => {
  const plugins = [{ pluginKey: 'local.wechat-bridge', status: 'running' }]
  const orcaCli = new OrcaCliClient({
    orcaBin: 'mock-orca-bin',
    runner: async (_, args) =>
      args[1] === 'list'
        ? { exitCode: 0, stdout: JSON.stringify({ result: { plugins } }), stderr: '' }
        : { exitCode: 1, stdout: '', stderr: 'private details' }
  })
  await assert.rejects(
    orcaCli.openRelayPanel(),
    /^Error: 无法打开 WeChat Relay，请在 Orca 工作区右侧栏打开面板$/
  )
})

test('keeps the login PNG in memory only until scanning or cancellation', async () => {
  let scanned = false
  const ilink = new IlinkClient(async (input, init) => {
    if (String(input).includes('get_bot_qrcode')) {
      return jsonResp({
        qrcode: 'mock',
        qrcode_img_content: 'https://liteapp.weixin.qq.com/q/demo?qrcode=mock'
      })
    }
    if (scanned) {
      scanned = false
      return jsonResp({ status: 'scaned' })
    }
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')))
    })
  })
  main.__setWorkerDepsForTest({ ilink, skipAutoTargetDiscovery: true })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const saw = (phase: string) =>
    worker.posts.some((p) => (p.payload as { phase?: string })?.phase === phase)
  try {
    await worker.request('bridge.qr.start')
    await waitFor(() => saw('qr_waiting'))
    const waiting = await worker.request('bridge.state')
    assert.equal(Buffer.from(waiting.qr!.png).subarray(1, 4).toString(), 'PNG')
    assert.equal((await worker.request('bridge.qr.cancel')).qr, null)
    scanned = true
    await worker.request('bridge.qr.start')
    await waitFor(() => saw('qr_scanned'))
    assert.equal((await worker.request('bridge.state')).qr, null)
    assert.ok(!JSON.stringify(host.data()).includes('qrcode=mock'))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
