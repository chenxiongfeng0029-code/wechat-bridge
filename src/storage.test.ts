import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { runBridgeCommand, sendTextCommand } from './cli'
import {
  BridgeEngine,
  STILL_WAITING_TEXT,
  STORAGE_KEYS,
  buildInboundImagePrompt,
  extractOutboundImages
} from './core/bridge-engine'
import { IlinkClient, encryptAesEcb } from './core/ilink'
import { OrcaCliClient } from './core/orca-client'
import {
  FileStorageAdapter,
  MemoryStorageAdapter,
  acquireBridgeLock,
  getLastContextToken,
  inspectBridgeLock,
  releaseBridgeLock
} from './core/storage'

test('FileStorageAdapter creates 0700 dir, 0600 file, and handles concurrent atomic writes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-storage-'))
  const stateDir = path.join(tmpDir, 'private')
  const stateFile = path.join(stateDir, 'state.json')
  try {
    const adapter = new FileStorageAdapter(stateFile)
    assert.equal(await adapter.get('missing'), null)

    // Fire concurrent writes to verify serialized atomic mutations lose zero keys.
    await Promise.all([
      adapter.set('a', 1),
      adapter.set('b', 'two'),
      adapter.set('c', { nested: true }),
      adapter.set('d', ['9007199254740993'])
    ])

    assert.equal(await adapter.get('a'), 1)
    assert.equal(await adapter.get('b'), 'two')
    assert.deepEqual(await adapter.get('c'), { nested: true })
    assert.deepEqual(await adapter.get('d'), ['9007199254740993'])

    const dirMode = fs.statSync(stateDir).mode & 0o777
    const fileMode = fs.statSync(stateFile).mode & 0o777
    assert.equal(dirMode, 0o700)
    assert.equal(fileMode, 0o600)

    await adapter.delete('b')
    assert.equal(await adapter.get('b'), null)

    // Ensure no leftover temp files remain.
    const files = fs.readdirSync(stateDir)
    assert.deepEqual(files, ['state.json'])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('BridgeEngine routes to Home Chat by default and sends waiting hint once after 90s', async () => {
  const sentTexts: string[] = []
  let waitCalls = 0

  const ilink = new IlinkClient(async (input, init) => {
    const url = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (url.endsWith('/sendmessage')) {
      sentTexts.push(body.msg.item_list[0].text_item.text)
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
  })

  const orcaCli = new OrcaCliClient({
    orcaBin: 'orca',
    runner: async (_cmd, args) => {
      const sub = `${args[0]} ${args[1]}`
      if (sub === 'bot list') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              bots: [
                {
                  id: 'b1',
                  name: 'PausedBot',
                  agent: 'codex',
                  paused: true,
                  chats: { count: 1, home: true }
                },
                {
                  id: 'b2',
                  name: 'DemoBot',
                  agent: 'antigravity',
                  paused: false,
                  chats: { count: 2, home: true }
                }
              ]
            }
          })
        }
      }
      if (sub === 'bot chats') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              chats: [
                { id: 'sub-1', title: '子会话', home: false, closed: false },
                { id: 'home-1', title: 'Home', home: true, closed: false }
              ]
            }
          })
        }
      }
      if (sub === 'agent read') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              entries:
                waitCalls === 0
                  ? []
                  : [
                      { kind: 'message', role: 'user', text: '长任务' },
                      { kind: 'message', role: 'assistant', text: '处理完成结果' }
                    ]
            }
          })
        }
      }
      if (sub === 'agent send') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { requestId: 'req-slow' } })
        }
      }
      if (sub === 'agent wait') {
        waitCalls++
        if (waitCalls === 1) {
          return {
            exitCode: 2,
            stderr: '',
            stdout: JSON.stringify({ ok: true, result: { status: 'timed_out' } })
          }
        }
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } })
        }
      }
      return { exitCode: 0, stderr: '', stdout: '{}' }
    }
  })

  const storage = new MemoryStorageAdapter({
    bot_token: 'tok',
    ilink_bot_id: 'bot_1',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'owner_1'
  })

  const engine = new BridgeEngine({ storage, ilink, orcaCli })
  await engine.init({ autoStartPolling: false })

  const state = engine.getState()
  assert.equal(state.targetBot, 'DemoBot')
  assert.equal(state.targetSessionId, 'orca_session_id:home-1')
  assert.equal(state.targetChatTitle, 'Home')

  await engine.enqueueInboundMessage(engine.getCredentials()!, {
    message_id: '1001',
    message_type: 1,
    from_user_id: 'owner_1',
    context_token: 'ctx_slow',
    item_list: [{ type: 1, text_item: { text: '长任务' } }]
  })

  assert.deepEqual(sentTexts, [STILL_WAITING_TEXT, '处理完成结果'])
  await engine.dispose()
})

test('extractOutboundImages strips [WX_IMAGE:...] and existing local Markdown images only', () => {
  const existing = new Set(['/tmp/a.png', '/tmp/my chart.jpg'])
  const raw = [
    '先看结论。',
    '[WX_IMAGE:/tmp/a.png]',
    '![图表](file:///tmp/my%20chart.jpg)',
    '![外链](https://example.com/pic.png)',
    '![不存在](/tmp/missing.png)',
    '[WX_IMAGE:/tmp/also-missing.png]'
  ].join('\n')

  const extracted = extractOutboundImages(raw, { isExistingFile: (p) => existing.has(p) })
  assert.deepEqual(extracted.imagePaths, ['/tmp/a.png', '/tmp/my chart.jpg'])
  assert.deepEqual(extracted.missingPaths, ['/tmp/missing.png', '/tmp/also-missing.png'])
  assert.equal(extracted.text.includes('[WX_IMAGE:'), false)
  assert.equal(extracted.text.includes('file:///tmp/my%20chart.jpg'), false)
  assert.equal(extracted.text.includes('先看结论。'), true)
  assert.equal(extracted.text.includes('![外链](https://example.com/pic.png)'), true)
  assert.equal(extracted.text.includes('![不存在](/tmp/missing.png)'), true)
})

test('BridgeEngine handles inbound WeChat image save + outbound [WX_IMAGE] reply and saves lastContextToken', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-e2e-img-'))
  const inboxDir = path.join(tmpDir, 'inbox')
  const outboundImg = path.join(tmpDir, 'reply-pic.png')
  const outboundPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('outbound-reply-png-bytes')
  ])
  fs.writeFileSync(outboundImg, outboundPng)

  const inboundKey = crypto.randomBytes(16)
  const inboundPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('inbound-user-png-bytes')
  ])
  const inboundCipher = encryptAesEcb(inboundPng, inboundKey)

  const sentPayloads: Array<{ type: number; text?: string; encryptParam?: string }> = []
  let forwardedPrompt = ''

  const ilink = new IlinkClient(async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/download')) {
      return new Response(new Uint8Array(inboundCipher), { status: 200 })
    }
    if (url.endsWith('/ilink/bot/getuploadurl')) {
      return new Response(
        JSON.stringify({
          ret: 0,
          upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?id=out1'
        }),
        { status: 200 }
      )
    }
    if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload')) {
      return new Response('', {
        status: 200,
        headers: { 'x-encrypted-param': 'cdn_out_enc_param_1' }
      })
    }
    if (url.endsWith('/ilink/bot/sendmessage')) {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.msg.item_list.length, 1)
      const item = body.msg.item_list[0]
      if (item.type === 1) {
        sentPayloads.push({ type: 1, text: item.text_item.text })
      } else if (item.type === 2) {
        sentPayloads.push({
          type: 2,
          encryptParam: item.image_item.media.encrypt_query_param
        })
      }
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
  })

  let sentToOrca = false
  const orcaCli = new OrcaCliClient({
    orcaBin: 'orca',
    runner: async (_cmd, args) => {
      const sub = `${args[0]} ${args[1]}`
      if (sub === 'agent read') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 'r',
            ok: true,
            result: {
              state: 'done',
              entries: !sentToOrca
                ? []
                : [
                    { kind: 'message', role: 'user', text: forwardedPrompt },
                    {
                      kind: 'message',
                      role: 'assistant',
                      text: `我看到你发的图了，这是回传图片：\n[WX_IMAGE:${outboundImg}]`
                    }
                  ]
            }
          })
        }
      }
      if (sub === 'agent send') {
        sentToOrca = true
        forwardedPrompt = args[3]
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 's',
            ok: true,
            result: { status: 'accepted', receipt: { requestId: 'req-img-1' } }
          })
        }
      }
      if (sub === 'agent wait') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 'w',
            ok: true,
            result: { requestId: 'req-img-1', status: 'done', outcome: 'success' }
          })
        }
      }
      return { exitCode: 0, stderr: '', stdout: '{}' }
    }
  })

  const storage = new MemoryStorageAdapter({
    bot_token: 'tok_img',
    ilink_bot_id: 'bot_img',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'owner_img',
    targetBot: 'DemoBot',
    targetSessionId: 'orca_session_id:home-img',
    targetChatTitle: 'Home'
  })

  try {
    const engine = new BridgeEngine({
      storage,
      ilink,
      orcaCli,
      inboxDir,
      skipAutoTargetDiscovery: true
    })
    await engine.init({ autoStartPolling: false })

    await engine.enqueueInboundMessage(engine.getCredentials()!, {
      message_id: '2001',
      message_type: 1,
      from_user_id: 'owner_img',
      context_token: 'ctx_latest_token_888',
      item_list: [
        {
          type: 2,
          image_item: {
            aeskey: inboundKey.toString('hex'),
            media: { encrypt_query_param: 'inbound_pic_param' }
          }
        },
        { type: 1, text_item: { text: '帮我分析这张截图' } }
      ]
    })

    // 1. Verify inbound image saved to inbox with 0700 dir / 0600 file and exact plaintext bytes
    const inboxFiles = fs.readdirSync(inboxDir)
    assert.equal(inboxFiles.length, 1)
    assert.ok(inboxFiles[0].startsWith('img-'))
    assert.ok(inboxFiles[0].endsWith('.png'))
    const savedFile = path.join(inboxDir, inboxFiles[0])
    assert.deepEqual(fs.readFileSync(savedFile), inboundPng)
    assert.equal(fs.statSync(inboxDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(savedFile).mode & 0o777, 0o600)

    // 2. Verify prompt passed to Orca Bot matches expected format
    assert.equal(forwardedPrompt, buildInboundImagePrompt([savedFile], '帮我分析这张截图'))

    // 3. Verify text and image were sent in two separate sendmessage requests (text first, then image)
    assert.deepEqual(sentPayloads, [
      { type: 1, text: '我看到你发的图了，这是回传图片：' },
      { type: 2, encryptParam: 'cdn_out_enc_param_1' }
    ])

    // 4. Verify lastContextToken persisted and cleared on disconnect
    assert.equal(await getLastContextToken(storage), 'ctx_latest_token_888')
    assert.equal(await storage.get(STORAGE_KEYS.lastContextToken), 'ctx_latest_token_888')
    await engine.disconnectAndClear()
    assert.equal(await getLastContextToken(storage), null)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('sendTextCommand validates empty input, missing creds/token, chunks long text, reads --file, and redacts errors', async () => {
  const logs: string[] = []
  const write = (line: string): void => {
    logs.push(line)
  }

  // 1. Empty args or whitespace-only text -> exit 1 with usage message
  const emptyCode = await sendTextCommand({
    storage: new MemoryStorageAdapter(),
    args: [],
    write
  })
  assert.equal(emptyCode, 1)
  assert.ok(logs.at(-1)?.includes('用法'))

  const blankCode = await sendTextCommand({
    storage: new MemoryStorageAdapter(),
    args: ['   ', '\t'],
    write
  })
  assert.equal(blankCode, 1)
  assert.ok(logs.at(-1)?.includes('发送内容为空'))

  // 2. Missing credentials -> exit 1
  const noCredsCode = await sendTextCommand({
    storage: new MemoryStorageAdapter(),
    args: ['hello'],
    write
  })
  assert.equal(noCredsCode, 1)
  assert.ok(logs.at(-1)?.includes('尚未登录'))

  // 3. Missing lastContextToken -> exit 1 reminding owner to send a WeChat message
  const noTokenStorage = new MemoryStorageAdapter({
    bot_token: 'secret_bot_tok_xyz',
    ilink_bot_id: 'bot_send_1',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'demo_owner_send'
  })
  const noTokenCode = await sendTextCommand({
    storage: noTokenStorage,
    args: ['hello'],
    write
  })
  assert.equal(noTokenCode, 1)
  assert.ok(logs.at(-1)?.includes('lastContextToken'))
  assert.ok(logs.at(-1)?.includes('发一句话'))

  // 4. Multiple positional args joined with spaces + long text auto-chunked via --file
  const sentMessages: Array<{ to: string; text: string; ctx?: string }> = []
  const okClient = new IlinkClient(async (_input, init) => {
    const body = JSON.parse(String(init?.body))
    sentMessages.push({
      to: body.msg.to_user_id,
      text: body.msg.item_list[0].text_item.text,
      ctx: body.msg.context_token
    })
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
  })

  const readyStorage = new MemoryStorageAdapter({
    bot_token: 'secret_bot_tok_xyz',
    ilink_bot_id: 'bot_send_1',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'demo_owner_send',
    lastContextToken: 'secret_ctx_tok_999'
  })

  const joinCode = await sendTextCommand({
    storage: readyStorage,
    args: ['早安', '今日简报'],
    ilink: okClient,
    write
  })
  assert.equal(joinCode, 0)
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].to, 'demo_owner_send')
  assert.equal(sentMessages[0].text, '早安 今日简报')
  assert.equal(sentMessages[0].ctx, 'secret_ctx_tok_999')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-send-file-'))
  const multiLineFile = path.join(tmpDir, 'brief.txt')
  const longText = `${'第一段内容。'.repeat(280)}\n\n${'第二段内容。'.repeat(280)}`
  fs.writeFileSync(multiLineFile, longText, 'utf8')
  try {
    sentMessages.length = 0
    const fileCode = await sendTextCommand({
      storage: readyStorage,
      args: ['--file', multiLineFile],
      ilink: okClient,
      write
    })
    assert.equal(fileCode, 0)
    assert.equal(sentMessages.length, 2)
    assert.equal(sentMessages[0].ctx, 'secret_ctx_tok_999')
    assert.equal(sentMessages[1].ctx, 'secret_ctx_tok_999')
    assert.ok(logs.at(-1)?.includes('分 2 段'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 5. Error sanitization must redact both bot_token and lastContextToken
  const failClient = new IlinkClient(async () => {
    throw new Error(
      'Upstream rejected Bearer secret_bot_tok_xyz with context_token=secret_ctx_tok_999'
    )
  })
  const errCode = await sendTextCommand({
    storage: readyStorage,
    args: ['测试脱敏'],
    ilink: failClient,
    write
  })
  assert.equal(errCode, 1)
  const errOut = logs.at(-1) ?? ''
  assert.ok(errOut.includes('发送文本失败'))
  assert.equal(errOut.includes('secret_bot_tok_xyz'), false)
  assert.equal(errOut.includes('secret_ctx_tok_999'), false)
})

test('single-instance bridge lock enforces mutual exclusion, cleans stale PIDs, and only releases own PID', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-lock-'))
  const lockFile = path.join(tmpDir, 'private', 'bridge.lock')
  try {
    const alivePids = new Set<number>([10001, 20002])
    const isPidAlive = (pid: number): boolean => alivePids.has(pid)

    // 1. CLI acquires lock with 0700 dir / 0600 file
    const first = acquireBridgeLock('cli', { lockFile, pid: 10001, isPidAlive })
    assert.equal(first.acquired, true)
    assert.equal(fs.statSync(path.dirname(lockFile)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(lockFile).mode & 0o777, 0o600)

    const inspected = inspectBridgeLock({ lockFile, isPidAlive })
    assert.equal(inspected.locked, true)
    assert.equal(inspected.owner, 'cli')
    assert.equal(inspected.pid, 10001)

    // 2. Re-entrant same owner + same PID succeeds
    const reentrant = acquireBridgeLock('cli', { lockFile, pid: 10001, isPidAlive })
    assert.equal(reentrant.acquired, true)

    // 3. Plugin (different owner / PID) is blocked while CLI is alive
    const blocked = acquireBridgeLock('plugin', { lockFile, pid: 20002, isPidAlive })
    assert.equal(blocked.acquired, false)
    if (!blocked.acquired) {
      assert.equal(blocked.holder.owner, 'cli')
      assert.equal(blocked.holder.pid, 10001)
    }

    // 4. Different PID cannot release CLI's lock
    assert.equal(releaseBridgeLock(20002, { lockFile }), false)
    assert.equal(inspectBridgeLock({ lockFile, isPidAlive }).locked, true)

    // 5. Same PID releases lock cleanly
    assert.equal(releaseBridgeLock(10001, { lockFile }), true)
    assert.equal(inspectBridgeLock({ lockFile, isPidAlive }).locked, false)

    // 6. Stale dead-PID lock is automatically reclaimed by inspect and acquire
    const staleWrite = acquireBridgeLock('cli', {
      lockFile,
      pid: 99999,
      isPidAlive: () => true
    })
    assert.equal(staleWrite.acquired, true)

    const afterDeadAcquire = acquireBridgeLock('plugin', {
      lockFile,
      pid: 20002,
      isPidAlive // 99999 is dead
    })
    assert.equal(afterDeadAcquire.acquired, true)
    if (afterDeadAcquire.acquired) {
      assert.equal(afterDeadAcquire.lock.owner, 'plugin')
      assert.equal(afterDeadAcquire.lock.pid, 20002)
    }

    // Kill 20002 and verify inspectBridgeLock cleans stale lock file
    alivePids.delete(20002)
    const afterStaleInspect = inspectBridgeLock({ lockFile, isPidAlive })
    assert.equal(afterStaleInspect.locked, false)
    assert.equal(afterStaleInspect.owner, 'none')
    assert.equal(afterStaleInspect.staleCleared, true)
    assert.equal(fs.existsSync(lockFile), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('CLI runBridgeCommand refuses to start when plugin holds an active bridge lock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-cli-lock-'))
  const lockFile = path.join(tmpDir, 'bridge.lock')
  const stateFile = path.join(tmpDir, 'state.json')
  try {
    const storage = new FileStorageAdapter(stateFile)
    await storage.set(STORAGE_KEYS.botToken, 'tok_cli')
    await storage.set(STORAGE_KEYS.botId, 'bot_cli')
    await storage.set(STORAGE_KEYS.baseUrl, 'https://ilinkai.weixin.qq.com')
    await storage.set(STORAGE_KEYS.userId, 'owner_cli')

    // Current process holds lock as 'plugin' -> CLI 'cli' must refuse to start a second poller
    const pluginLock = acquireBridgeLock('plugin', { lockFile, pid: process.pid })
    assert.equal(pluginLock.acquired, true)

    const output: string[] = []
    const code = await runBridgeCommand(storage, [], {
      lockFile,
      orcaCli: new OrcaCliClient({
        orcaBin: '/mock/orca',
        runner: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      }),
      write: (line) => output.push(line)
    })

    assert.equal(code, 1)
    assert.ok(output.join('').includes('Orca 插件正在运行'))
    // Plugin lock must remain untouched
    const lockNow = inspectBridgeLock({ lockFile })
    assert.equal(lockNow.locked, true)
    assert.equal(lockNow.owner, 'plugin')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('auto-routes only to open local chats and preserves explicit selection', async () => {
  const bots = [
    { id: 'remote', name: 'RemoteBot', server: { name: 'demo' } },
    { id: 'paused', name: 'PausedBot', paused: true },
    { id: 'closed', name: 'ClosedBot' },
    { id: 'first', name: 'DemoBot' },
    { id: 'second', name: 'SecondBot' }
  ]
  const visited: string[] = []
  const orcaCli = new OrcaCliClient({
    orcaBin: 'demo-orca',
    runner: async (_, args) => {
      const name = args[3]
      if (args[1] === 'chats') visited.push(name)
      const chats = [
        { id: name + '-side', title: 'Side', closed: name === 'ClosedBot' },
        { id: name + '-home', title: 'Home', home: true, closed: name === 'ClosedBot' }
      ]
      return {
        exitCode: 0,
        stdout: JSON.stringify(args[1] === 'list' ? { bots } : { chats }),
        stderr: ''
      }
    }
  })
  const storage = new MemoryStorageAdapter()
  const engine = new BridgeEngine({ storage, orcaCli })
  await engine.init({ autoStartPolling: false })
  assert.deepEqual(visited, ['ClosedBot', 'DemoBot'])
  assert.equal(engine.getState().targetBot, 'DemoBot')
  assert.equal(engine.getState().targetSessionId, 'orca_session_id:DemoBot-home')
  await engine.selectTarget('SecondBot', 'SecondBot-side')
  await engine.refreshTargets()
  assert.equal(engine.getState().targetSessionId, 'orca_session_id:SecondBot-side')
  assert.equal(await storage.get('targetBot'), 'SecondBot')
  await assert.rejects(() => engine.selectTarget('RemoteBot'), /本地 Bot/)
  await assert.rejects(() => engine.selectTarget('PausedBot'), /本地 Bot/)
  await assert.rejects(() => engine.selectTarget('ClosedBot'), /没有可用会话/)
  await assert.rejects(() => engine.selectTarget('DemoBot', 'missing'), /没有可用会话/)
  assert.equal(await storage.get('targetSessionId'), 'orca_session_id:SecondBot-side')
  await engine.dispose()

  const standby = new BridgeEngine({
    storage: new MemoryStorageAdapter(),
    orcaCli,
    simulatedLock: { owner: 'cli', pid: 12001 }
  })
  await standby.init({ autoStartPolling: false })
  await standby.refreshTargets()
  await assert.rejects(() => standby.selectTarget('SecondBot'), /其他进程/)
  assert.equal(await standby.storage.get('targetBot'), null)
  await standby.dispose()
})
