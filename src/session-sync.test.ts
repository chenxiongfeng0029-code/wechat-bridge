import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { BridgeEngine } from './core/bridge-engine'
import { IlinkClient } from './core/ilink'
import { OrcaCliClient, type AgentTranscriptEntry } from './core/orca-client'
import { FileStorageAdapter } from './core/storage'

const user = (text: string) => ({ kind: 'message', role: 'user', text })
const bot = (text: string) => ({ kind: 'message', role: 'assistant', text })
const tool = (state = 'completed') => ({ kind: 'tool', name: 'read', state })
const history = () => [user('历史问题'), bot('历史回复')]
const mail = '──── From: ORCA:ITEMS\n[Payload: {"example":true}]'

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sync-'))
  const state = path.join(dir, 'state.json')
  const storage = new FileStorageAdapter(state)
  const sessions: Record<string, AgentTranscriptEntry[]> = {
    home: history(),
    other: history(),
    side: history()
  }
  const sent: string[] = []
  const tokens: string[] = []
  const reads: number[] = []
  let id = 0
  const mock = {
    status: 'done',
    failNextRead: false,
    onWait: async () => {},
    failText: '',
    afterSend: () => {}
  }
  const ilink = new IlinkClient(async (input, init) => {
    const url = String(input)
    if (url.endsWith('/getupdates')) {
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      )
    }
    if (url.endsWith('/getuploadurl')) {
      return Response.json({
        ret: 0,
        upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload'
      })
    }
    if (url.endsWith('/c2c/upload')) {
      return new Response('', { headers: { 'x-encrypted-param': 'test-image' } })
    }
    if (url.endsWith('/sendmessage')) {
      const { msg } = JSON.parse(String(init?.body))
      const item = msg.item_list[0]
      if (mock.failText && mock.failText === item.text_item?.text) throw new Error('offline')
      sent.push(item.text_item?.text ?? item.image_item.media.encrypt_query_param)
      tokens.push(msg.context_token)
      mock.afterSend()
    }
    return Response.json({ ret: 0 })
  })
  const orcaCli = new OrcaCliClient({
    command: 'mock-orca',
    runner: async (_, args) => {
      const ok = (result: unknown) => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, result }),
        stderr: ''
      })
      const key = args[2]?.replace('orca_session_id:', '')
      switch (args[1]) {
        case 'list':
          return ok({ bots: ['A', 'B'].map((name) => ({ id: name, name })) })
        case 'chats':
          return ok({
            chats: [
              { id: args[3] === 'A' ? 'home' : 'other', title: 'Home', home: true },
              { id: 'side', title: 'Side' }
            ]
          })
        case 'read': {
          const limit = Number(args[4])
          reads.push(limit)
          if (mock.failNextRead) {
            mock.failNextRead = false
            return { exitCode: 1, stdout: '{"ok":false}', stderr: '' }
          }
          return ok({ state: mock.status, entries: sessions[key].slice(-limit) })
        }
        case 'send':
          sessions[key].push(user(args[3]))
          return ok({ requestId: 'demo-request' })
        case 'wait':
          await mock.onWait()
          return ok({ status: 'done', outcome: 'success' })
        default:
          throw new Error('Unexpected CLI command')
      }
    }
  })
  const create = () =>
    new BridgeEngine({ storage, ilink, orcaCli, inboxDir: path.join(dir, 'inbox') })
  let engine = create()
  return {
    dir,
    state,
    storage,
    sessions,
    sent,
    tokens,
    reads,
    mock,
    get engine() {
      return engine
    },
    async start(token = 'demo-context') {
      fs.writeFileSync(
        state,
        JSON.stringify({
          bot_token: 'demo',
          ilink_bot_id: 'demo',
          ilink_user_id: 'owner',
          baseurl: 'https://ilinkai.weixin.qq.com',
          lastContextToken: token,
          targetBot: 'A',
          targetSessionId: 'orca_session_id:home',
          targetChatTitle: 'Home'
        })
      )
      await engine.init()
    },
    async restart() {
      await engine.dispose()
      engine = create()
      await engine.init()
    },
    sync: () => engine.syncBoundSession(),
    phone: (text: string, context = 'mobile') =>
      engine.enqueueInboundMessage(engine.getCredentials()!, {
        message_type: 1,
        message_id: String(++id),
        from_user_id: 'owner',
        context_token: context,
        item_list: [{ type: 1, text_item: { text } }]
      })
  }
}

function scenario(title: string, run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  test(title, async () => {
    const f = fixture()
    try {
      await run(f)
    } finally {
      await f.engine.dispose()
      fs.rmSync(f.dir, { force: true, recursive: true })
    }
  })
}

scenario(
  'sync anchors old state, handles rolling windows, persists hashes and resumes without replay',
  async (f) => {
    const { home } = f.sessions
    for (let i = 0; i < 25; i++) home.push(user('old ' + i), bot('ok'))
    await f.start()
    assert.deepEqual(f.sent, [])
    home.push(user('新问题'), bot('ok'), user('另一个问题'), bot('ok'))
    await Promise.all([f.sync(), f.sync()])
    await f.restart()
    assert.deepEqual(f.sent, ['[桌面] 新问题', 'ok', '[桌面] 另一个问题', 'ok'])
    assert.ok(f.reads.every((n) => n === 40))
    assert.ok(!fs.readFileSync(f.state, 'utf8').includes('新问题'))
    home.push(user(mail), bot('重启后'))
    await f.sync()
    assert.equal(f.sent.at(-1), '重启后')
  }
)

scenario(
  'desktop questions are plain text, visual directives disappear, Bot images use the CDN',
  async (f) => {
    await f.start()
    const image = path.join(f.dir, 'chart.png')
    fs.writeFileSync(image, Buffer.from('89504e470d0a1a0a0000', 'hex'))
    const question = '生成图表 [WX_IMAGE:' + image + ']'
    f.sessions.home.push(
      user(question),
      bot('完成\n::orca-visual{title="图表"}\n[WX_IMAGE:' + image + ']')
    )
    await f.sync()
    await f.sync()
    assert.deepEqual(f.sent, ['[桌面] ' + question, '完成', 'test-image'])
    assert.deepEqual(f.tokens, ['demo-context', 'demo-context', 'demo-context'])
  }
)

scenario(
  'mail, worker, item and system headers stay private, silent turns send nothing',
  async (f) => {
    await f.start()
    const prompts = [
      mail,
      '──── From: ORCA_SESSION_ID:demo',
      '[Orca: worker_done]',
      '[Your SOUL.md',
      '[Your MEMORY.md',
      '[Since your last message:',
      'demo\n[Payload: {}]',
      'a [Agent mail.',
      '[微信发来图片：demo]'
    ]
    prompts.forEach((prompt, i) => f.sessions.home.push(user(prompt), bot('汇报' + i)))
    f.sessions.home.push(
      user('静默'),
      bot('  NO_REPLY '),
      user(mail),
      bot('  '),
      user(mail),
      bot('::orca-visual{}')
    )
    await f.sync()
    assert.deepEqual(
      f.sent,
      prompts.map((_, i) => '汇报' + i)
    )
  }
)

scenario(
  'working baseline, running tools and folded commentary wait for a visible answer',
  async (f) => {
    const { home } = f.sessions
    f.mock.status = 'working'
    home.push(user('任务'), bot('开始'), tool(), bot('中间结果'))
    await f.start()
    f.mock.status = 'done'
    home.push(tool('running'))
    await f.sync()
    assert.deepEqual(f.sent, [])
    home.pop()
    home.push(tool(), bot('第一轮结果'), user(mail), bot('过渡'))
    f.mock.status = 'working'
    await f.sync()
    assert.deepEqual(f.sent, ['[桌面] 任务', '第一轮结果'])
    home.push(tool(), bot('结果一'), bot('结果二'))
    f.mock.status = 'done'
    await f.sync()
    assert.deepEqual(f.sent, ['[桌面] 任务', '第一轮结果', '结果一', '结果二'])
  }
)

scenario('a live desktop question survives more than 40 tool calls', async (f) => {
  await f.start()
  f.mock.status = 'working'
  f.sessions.home.push(user('长任务'), bot('开始'))
  await f.sync()
  for (let i = 0; i < 45; i++) f.sessions.home.push(tool())
  await f.sync()
  f.mock.status = 'done'
  f.sessions.home.push(bot('完成'))
  await f.sync()
  await f.sync()
  assert.deepEqual(f.sent, ['[桌面] 长任务', '完成'])
})

scenario(
  'every command refreshes the token, /use, /chat and panel selection re-anchor even on return',
  async (f) => {
    await f.start()
    for (const cmd of ['/help', '/status', '/bots', '/use 2', '/chats', '/chat 2']) {
      await f.phone(cmd, 'token' + cmd)
      assert.equal(await f.storage.get('lastContextToken'), 'token' + cmd)
      await f.sync()
      assert.equal(f.sent.length, 1)
      assert.ok(!f.sent.pop()!.includes('历史'))
      if (cmd === '/use 2')
        assert.equal(f.engine.getState().targetSessionId, 'orca_session_id:other')
    }
    assert.equal(f.engine.getState().targetSessionId, 'orca_session_id:side')
    f.sessions.home.push(user('未绑定时'), bot('不应回放'), user('仍在跑'), bot('过渡'))
    f.mock.status = 'working'
    await f.engine.selectTarget('A', 'home')
    f.sessions.home.push(tool(), bot('最终'))
    f.mock.status = 'done'
    await f.sync()
    assert.deepEqual(f.sent, ['[桌面] 仍在跑', '最终'])
  }
)

scenario(
  'phone owns the session until checkpoint, with a concurrent agent report and no echoes',
  async (f) => {
    await f.start()
    let tick: Promise<void> | undefined
    f.mock.onWait = async () => {
      f.sessions.home.push(bot('过渡'), tool(), bot('手机回复'), user(mail), bot('异步汇报'))
      tick = f.sync()
      await Promise.resolve()
      assert.equal(f.reads.at(-1), 100)
    }
    await f.phone('手机提问')
    await tick
    await f.sync()
    await f.restart()
    assert.deepEqual(f.sent, ['手机回复', '异步汇报'])
    assert.deepEqual(f.tokens, ['mobile', 'mobile'])
    f.sessions.home.push(user('手机提问'), bot('手机回复'))
    await f.sync()
    assert.deepEqual(f.sent.slice(2), ['[桌面] 手机提问', '手机回复'])
  }
)

scenario(
  'phone echo hashes survive a failed post-send read and restart, NO_REPLY stays silent',
  async (f) => {
    await f.start()
    f.mock.onWait = async () => {
      f.sessions.home.push(bot('手机结果'))
    }
    f.mock.afterSend = () => {
      f.mock.failNextRead = true
    }
    await f.phone('提问')
    f.mock.afterSend = () => {}
    await f.restart()
    f.mock.onWait = async () => {
      f.sessions.home.push(bot('进度'), tool(), bot('NO_REPLY'))
    }
    await f.phone('静默')
    await f.sync()
    assert.deepEqual(f.sent, ['手机结果'])
  }
)

scenario(
  'missing context advances silently with one hint and failed answers retry without the question',
  async (f) => {
    await f.start('')
    f.sessions.home.push(user('旧提问'), bot('旧结果'))
    await f.sync()
    await f.sync()
    assert.equal(
      f.engine.getState().events.filter((e) => e.summary.includes('请先在微信')).length,
      1
    )
    assert.deepEqual(f.sent, [])
    await f.phone('/status')
    f.sent.length = 0
    f.sessions.home.push(user('桌面提问'), bot('新结果'))
    f.mock.failText = '新结果'
    await f.sync()
    f.mock.failText = ''
    await f.sync()
    assert.deepEqual(f.sent, ['[桌面] 桌面提问', '新结果'])
  }
)

scenario(
  'automatic timer delivers without a manual tick and skips the explicitly paused interval',
  async (f) => {
    await f.start()
    f.sessions.home.push(user(mail), bot('自动同步'))
    const deadline = Date.now() + 6000
    while (!f.sent.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.deepEqual(f.sent, ['自动同步'])
    await f.engine.pauseBridge()
    f.sessions.home.push(user('暂停期间'), bot('暂停回复'))
    const reads = f.reads.length
    await f.sync()
    assert.equal(f.reads.length, reads)
    await f.engine.resumeBridge()
    await f.sync()
    assert.deepEqual(f.sent, ['自动同步'])
  }
)

scenario('only the paired owner refreshes context, even on duplicate deliveries', async (f) => {
  await f.start()
  await f.phone('/help', 'first')
  const msg = {
    message_type: 1,
    message_id: '1',
    from_user_id: 'owner',
    context_token: 'fresh',
    item_list: [{ type: 1, text_item: { text: '/help' } }]
  }
  const creds = f.engine.getCredentials()!
  await f.engine.enqueueInboundMessage(creds, msg)
  await f.engine.enqueueInboundMessage(creds, { ...msg, context_token: '   ' })
  await f.engine.enqueueInboundMessage(creds, {
    ...msg,
    from_user_id: 'other',
    context_token: 'other'
  })
  assert.equal(await f.storage.get('lastContextToken'), 'fresh')
  assert.equal(f.sent.length, 1)
})

scenario(
  'empty or failed reads cannot rewind history and unknown turn state cannot publish drafts',
  async (f) => {
    await f.start()
    const original = f.sessions.home
    f.sessions.home = []
    await f.sync()
    f.mock.failNextRead = true
    await f.sync()
    f.sessions.home = [...original, user('输入'), bot('半截')]
    f.mock.status = ''
    await f.sync()
    assert.deepEqual(f.sent, [])
    f.sessions.home.push(tool(), bot('最终回复'))
    f.mock.status = 'done'
    await f.sync()
    assert.deepEqual(f.sent, ['[桌面] 输入', '最终回复'])
  }
)
