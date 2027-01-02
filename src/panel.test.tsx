import { assert, mockHost, mount, test } from 'orca/testing'
import { generateQrCode } from './core/qr'
import { renderQrPng } from './core/qr-png'
import * as panel from './panel'
import type { BridgeState } from './protocol'

function makeState(overrides: Partial<BridgeState> = {}): BridgeState {
  return {
    phase: 'disconnected',
    statusText: '未连接',
    running: false,
    connected: false,
    lockOwner: 'none',
    lockPid: null,
    hasContextToken: false,
    orcaCliPath: 'orca',
    orcaAvailable: true,
    account: null,
    qr: null,
    verifyCodePrompt: null,
    targetBot: 'DemoBot',
    targetSessionId: 'orca_session_id:chat-home',
    targetChatTitle: 'Home',
    bots: [
      {
        id: 'b1',
        name: 'DemoBot',
        agent: 'antigravity',
        paused: false,
        isRemote: false,
        serverName: null,
        chatCount: 2,
        hasHome: true
      },
      {
        id: 'b2',
        name: 'SecondBot',
        agent: 'antigravity',
        paused: false,
        isRemote: false,
        serverName: null,
        chatCount: 1,
        hasHome: true
      }
    ],
    chats: [
      {
        id: 'chat-home',
        sessionId: 'orca_session_id:chat-home',
        title: 'Home',
        home: true,
        closed: false,
        lastActivityAt: 1700000010000
      }
    ],
    lastError: null,
    events: [],
    ...overrides
  }
}

test('drives QR generation, PIN verification, proactive push test, target selection, and disconnect cleanly', async () => {
  let state = makeState()
  let submittedPin = ''
  let selectedBot = ''
  let pushedText = ''
  let disconnected = false

  const host = mockHost({
    requests: {
      'bridge.state': () => state,
      'bridge.qr.start': () => {
        state = makeState({
          phase: 'qr_waiting',
          statusText: '请使用手机微信扫描二维码',
          qr: {
            url: 'https://liteapp.weixin.qq.com/q/demo?qrcode=demo&label=local-rendering-test&bot_type=3',
            ascii: '██\n██',
            png: Array.from(renderQrPng(generateQrCode('demo'))),
            refreshes: 1
          }
        })
        return state
      },
      'bridge.qr.cancel': () => (state = makeState()),
      'bridge.stop': () => (state = { ...state, running: false, lockOwner: 'none' }),
      'bridge.start': () => (state = { ...state, running: true, lockOwner: 'plugin' }),
      'bridge.qr.verify': ({ code }) => {
        submittedPin = code
        state = makeState({
          phase: 'connected',
          statusText: '已连接，桥接运行中',
          running: true,
          connected: true,
          lockOwner: 'plugin',
          lockPid: 12002,
          hasContextToken: true,
          account: {
            botIdMasked: 'bot***001',
            userIdMasked: 'dem***999',
            baseUrl: 'https://ilinkai.weixin.qq.com'
          },
          events: [{ id: 'e1', at: Date.now(), kind: 'system', summary: '微信绑定成功' }]
        })
        return state
      },
      'bridge.send.test': ({ text }) => {
        pushedText = text
        state = {
          ...state,
          events: [
            {
              id: 'e2',
              at: Date.now(),
              kind: 'outbound',
              summary: '已主动推送测试消息（4 字，分 1 段）'
            },
            ...state.events
          ]
        }
        return { ok: true, message: '已发送到主人微信（分 1 段）', chunksSent: 1, state }
      },
      'bridge.target.select': ({ botName }) => {
        selectedBot = botName
        state = { ...state, targetBot: botName }
        return state
      },
      'bridge.disconnect': () => {
        disconnected = true
        state = makeState({ statusText: '已断开并清除本地凭据' })
        return state
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'WeChat Relay' }))
  assert.equal(view.find({ role: 'status' })?.text, '未连接')

  // Generate QR locally
  await view.press({ text: '扫码登录' })
  assert.equal(view.find({ role: 'status' })?.text, '等待扫码')
  assert.ok(view.find({ text: '打开官方扫码链接' }))
  assert.ok(view.find({ text: /[█▀▄]/ }))
  assert.ok(!JSON.stringify(view.tree()).includes('qrcode='))
  assert.deepEqual(host.callsOf('files.saveAs'), [])
  host.respond('files.saveAs', { status: 'saved' })
  await view.press({ text: '保存高清二维码' })
  const [save] = host.callsOf('files.saveAs') as {
    data: ArrayBuffer
    suggestedName: string
    mimeType: string
  }[]
  assert.equal(save.suggestedName, 'login-qr.png')
  assert.equal(save.mimeType, 'image/png')
  assert.deepEqual(Array.from(new Uint8Array(save.data)), state.qr?.png)
  host.respond('shell.openExternal', { opened: true })
  await view.press({ text: '打开官方扫码链接' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: state.qr?.url }])
  assert.deepEqual(host.refusals, [])
  await view.press({ text: '重新生成' })
  await view.press({ text: '取消' })
  assert.equal(view.find({ role: 'status' })?.text, '未连接')
  await view.press({ text: '扫码登录' })

  // Worker asks for verify code
  await view.post(
    'bridge.state.changed',
    makeState({
      phase: 'need_verifycode',
      statusText: '请输入手机微信显示的验证码',
      verifyCodePrompt: '请输入手机微信显示的验证码'
    })
  )
  assert.ok(!view.find({ text: '保存高清二维码' }))
  assert.equal(view.find({ role: 'status' })?.text, '需验证码')

  await view.type({ label: '微信验证码' }, 'a2', { submit: true })
  assert.equal(submittedPin, '')
  assert.equal(view.find({ text: '提交验证码' })?.disabled, true)
  await view.type({ label: '微信验证码' }, '654321', { replace: true })
  await view.press({ text: '提交验证码' })
  assert.equal(submittedPin, '654321')
  assert.equal(view.find({ role: 'status' })?.text, '运行中')
  assert.ok(view.find({ text: /微信绑定成功/ }))
  assert.ok(view.find({ text: /绑定 ID/ }))
  assert.ok(view.find({ text: '已开启绑定会话自动同步推送' }))
  await view.press({ text: '停止托管' })
  assert.ok(!view.find({ text: '已开启绑定会话自动同步推送' }))
  assert.equal(view.find({ role: 'status' })?.text, '已暂停')
  await view.press({ text: '启动托管' })
  assert.equal(view.find({ role: 'status' })?.text, '运行中')

  // Proactive push test
  await view.type({ label: '测试消息' }, '自测消息')
  await view.press({ text: '发到微信' })
  assert.equal(pushedText, '自测消息')
  assert.ok(view.find({ text: '已发送' }))

  // Switch target Bot
  await view.select({ label: '目标 Bot' }, 'SecondBot')
  assert.equal(selectedBot, 'SecondBot')

  // Disconnect & clear credentials
  await view.press({ text: '断开并清除凭据' })
  assert.equal(disconnected, false)
  await view.press({ text: '取消' })
  await view.press({ text: '断开并清除凭据' })
  await view.press({ text: '确认清除' })
  assert.equal(disconnected, true)
  assert.equal(view.find({ role: 'status' })?.text, '未连接')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders external CLI lock banner, disables preemptive start/disconnect, and allows refresh', async () => {
  let stateCalls = 0
  const cliState = makeState({
    phase: 'connected',
    statusText: '外部 CLI 正在运行（PID 12001），当前保持只读待命',
    running: false,
    connected: true,
    lockOwner: 'cli',
    lockPid: 12001,
    hasContextToken: true,
    account: {
      botIdMasked: 'bot***001',
      userIdMasked: 'dem***999',
      baseUrl: 'https://ilinkai.weixin.qq.com'
    }
  })

  const host = mockHost({
    requests: {
      'bridge.state': () => {
        stateCalls++
        return cliState
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.find({ role: 'status' })?.text, '外部 CLI 托管')
  assert.ok(view.find({ text: /停止 CLI 后可接管/ }))

  const startBtn = view.find({ role: 'button', text: '启动托管' })
  assert.ok(startBtn)
  assert.equal(startBtn.disabled, true)

  const disconnectBtn = view.find({ role: 'button', text: '断开并清除凭据' })
  assert.ok(disconnectBtn)
  assert.equal(disconnectBtn.disabled, true)

  assert.equal(view.find({ label: '目标 Bot' })?.disabled, true)
  assert.equal(view.find({ text: '发到微信' }), null)
  assert.ok(!JSON.stringify(view.tree()).includes('danger'))
  await view.press({ text: '刷新状态' })
  assert.equal(stateCalls, 2)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('only renders eight safe summaries and reserves danger for failures', async () => {
  const events = Array.from({ length: 10 }, (_, i) => ({
    id: String(i),
    at: 1700000000000 + i * 1000,
    kind: 'inbound' as const,
    summary: '收到消息 · PRIVATE_CONTENT'
  }))
  const host = mockHost({ requests: { 'bridge.state': () => makeState({ events }) } })
  const view = await mount(panel, { host })
  const tree = JSON.stringify(view.tree())
  assert.equal(tree.split(' · 接收 · ').length - 1, 8)
  assert.ok(!tree.includes('PRIVATE_CONTENT'))
  assert.ok(!tree.includes('danger'))
  for (const phase of ['qr_loading', 'qr_scanned', 'need_verifycode'] as const) {
    await view.post('bridge.state.changed', makeState({ phase }))
    assert.ok(!JSON.stringify(view.tree()).includes('danger'))
  }
  for (const phase of ['session_expired', 'error'] as const) {
    await view.post('bridge.state.changed', makeState({ phase, lastError: 'PRIVATE_CONTENT' }))
    assert.ok(JSON.stringify(view.tree()).includes('danger'))
    assert.ok(!JSON.stringify(view.tree()).includes('PRIVATE_CONTENT'))
  }
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('updates chat options on Bot switch and never echoes a send error', async () => {
  const first = makeState({ phase: 'connected', connected: true, hasContextToken: true })
  const second = {
    ...first,
    targetBot: 'SecondBot',
    targetSessionId: 'demo-next',
    chats: [
      { ...first.chats[0], id: 'next', sessionId: 'demo-next' },
      { ...first.chats[0], id: 'side', sessionId: 'demo-side', title: '讨论', home: false }
    ]
  }
  let selected = ''
  const host = mockHost({
    requests: {
      'bridge.state': () => first,
      'bridge.target.select': ({ botName, sessionId }) => {
        assert.equal(botName, 'SecondBot')
        selected = sessionId ?? 'demo-next'
        return { ...second, targetSessionId: selected }
      },
      'bridge.send.test': () => ({ ok: false, message: 'PRIVATE_CONTENT', state: second })
    }
  })
  const view = await mount(panel, { host })
  await view.select({ label: '目标 Bot' }, 'SecondBot')
  await view.select({ label: '目标会话' }, 'demo-side')
  assert.equal(selected, 'demo-side')
  await view.type({ label: '测试消息' }, 'demo', { submit: true })
  assert.ok(view.find({ text: /发送失败/ }))
  assert.ok(!JSON.stringify(view.tree()).includes('PRIVATE_CONTENT'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
