import { assert, test } from 'orca/testing'
import {
  NO_REPLY_FALLBACK_TEXT,
  OrcaCliClient,
  extractNewAssistantReply,
  extractRequestId,
  handleBuiltinCommand,
  isHomeChat,
  parseAgentReadOutput,
  parseBotChatsOutput,
  parseBotListOutput,
  pickHomeOrFirstChat,
  resolveOrcaBinary,
  type AgentTranscriptEntry,
  type CliRunner
} from './core/orca-client'

const DEMO_BOT_LIST_JSON = JSON.stringify({
  id: 'demo-id-1',
  ok: true,
  result: {
    bots: [
      {
        id: 'demo-id-2',
        name: 'DemoBot',
        agent: 'antigravity',
        paused: false,
        linked: ['GitHub'],
        chats: { count: 4, home: true }
      },
      {
        id: 'demo-id-3',
        name: 'SecondBot',
        agent: 'antigravity',
        paused: false,
        linked: [],
        chats: { count: 2, home: true }
      },
      {
        id: 'demo-id-4',
        name: 'RemoteBot',
        agent: 'claude',
        paused: false,
        server: { name: 'RemoteBot', on: 'RemoteBot' }
      }
    ]
  }
})

const DEMO_BOT_CHATS_JSON = JSON.stringify({
  id: 'demo-id-5',
  ok: true,
  result: {
    bot: 'DemoBot',
    chats: [
      {
        id: 'demo-id-6',
        title: '示例会话',
        lastActivityAt: 1700000000000,
        home: false,
        closed: false
      },
      {
        id: 'demo-home',
        title: 'Home',
        lastActivityAt: 1700000010000,
        home: true,
        closed: false
      }
    ]
  }
})

test('resolveOrcaBinary follows priority order and checks executability', () => {
  const execSet = new Set([
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/opt/homebrew/bin/orca'
  ])
  const check = (p: string): boolean => execSet.has(p)

  // Explicit path wins when executable
  execSet.add('/custom/orca')
  assert.equal(resolveOrcaBinary('/custom/orca', { env: {}, isExecutable: check }), '/custom/orca')

  // Non-executable explicit falls through to env
  execSet.add('/env/orca')
  assert.equal(
    resolveOrcaBinary('/missing/orca', { env: { ORCA_CLI_COMMAND: '/env/orca' }, isExecutable: check }),
    '/env/orca'
  )

  // Missing explicit & env falls through to Orca app bundle path
  assert.equal(
    resolveOrcaBinary(undefined, { env: {}, isExecutable: check }),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )

  // Falls through to /opt/homebrew/bin/orca when app bundle absent
  assert.equal(
    resolveOrcaBinary(undefined, {
      env: {},
      isExecutable: (p) => p === '/opt/homebrew/bin/orca'
    }),
    '/opt/homebrew/bin/orca'
  )

  // Falls back to bare 'orca' when none found
  assert.equal(resolveOrcaBinary(undefined, { env: {}, isExecutable: () => false }), 'orca')

  // Bare command name in env returns directly
  assert.equal(
    resolveOrcaBinary(undefined, { env: { ORCA_CLI_COMMAND: 'my-orca' }, isExecutable: () => false }),
    'my-orca'
  )
})

test('parses real `orca bot list --json` and `orca bot chats --json` and prefers Home Chat', () => {
  const bots = parseBotListOutput(DEMO_BOT_LIST_JSON)
  assert.equal(bots.length, 3)
  assert.equal(bots[0].name, 'DemoBot')
  assert.equal(bots[0].isRemote, false)
  assert.equal(bots[0].chatCount, 4)
  assert.equal(bots[2].name, 'RemoteBot')
  assert.equal(bots[2].isRemote, true)
  assert.equal(bots[2].serverName, 'RemoteBot')

  const chats = parseBotChatsOutput(DEMO_BOT_CHATS_JSON)
  assert.equal(chats.length, 2)
  // Even when Home is NOT first in array, pickHomeOrFirstChat picks it.
  const picked = pickHomeOrFirstChat(chats)
  assert.ok(picked)
  assert.equal(isHomeChat(picked), true)
  assert.equal(picked.sessionId, 'orca_session_id:demo-home')
})

test('extracts only new assistant text and skips stale messages and NO_REPLY', () => {
  const before: AgentTranscriptEntry[] = [
    { kind: 'message', role: 'user', text: '旧问题' },
    { kind: 'message', role: 'assistant', text: '旧回答' },
    { kind: 'message', role: 'assistant', text: 'NO_REPLY' }
  ]

  assert.equal(extractNewAssistantReply(before, [...before], '新问题'), null)

  const after: AgentTranscriptEntry[] = [
    { kind: 'message', role: 'assistant', text: '旧回答' },
    { kind: 'message', role: 'assistant', text: 'NO_REPLY' },
    { kind: 'message', role: 'user', text: '今天天气如何' },
    { kind: 'tool', name: 'search_web', state: 'completed' },
    { kind: 'message', role: 'assistant', text: '今天晴，12°C。' },
    { kind: 'message', role: 'assistant', text: 'NO_REPLY' }
  ]
  assert.equal(extractNewAssistantReply(before, after, '今天天气如何'), '今天晴，12°C。')
})

test('sendAndWait chunks waits past 90s, calls onStillWaiting once, and masks NO_REPLY-only turns', async () => {
  let waitCalls = 0
  let waitingNotices = 0
  const waitTimeouts: string[] = []

  const runner: CliRunner = async (_cmd, args) => {
    const sub = `${args[0]} ${args[1]}`
    if (sub === 'agent read') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            entries:
              waitCalls === 0
                ? [{ kind: 'message', role: 'assistant', text: '旧回复' }]
                : [
                    { kind: 'message', role: 'assistant', text: '旧回复' },
                    { kind: 'message', role: 'user', text: '静默任务' },
                    { kind: 'message', role: 'assistant', text: 'NO_REPLY' }
                  ]
          }
        })
      }
    }
    if (sub === 'agent send') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { requestId: 'req-long' } })
      }
    }
    if (sub === 'agent wait') {
      waitCalls++
      waitTimeouts.push(args[4])
      if (waitCalls < 3) {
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
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
  }

  const cli = new OrcaCliClient({ orcaBin: 'orca', runner })
  const res = await cli.sendAndWait('chat-1', '静默任务', {
    firstWaitSec: 90,
    chunkWaitSec: 90,
    maxWaitSec: 600,
    onStillWaiting: () => {
      waitingNotices++
    }
  })

  assert.equal(waitCalls, 3)
  assert.deepEqual(waitTimeouts, ['90', '90', '90'])
  assert.equal(waitingNotices, 1) // Sent only ONCE even across multiple timeout chunks
  assert.equal(res.ok, true)
  assert.equal(res.noReply, true)
  assert.equal(res.reply, NO_REPLY_FALLBACK_TEXT)
  assert.equal(res.reply.includes('NO_REPLY'), false)
})

test('runs sendAndWait serially per session (FIFO) with exact CLI arguments', async () => {
  const order: string[] = []
  let readCallCount = 0

  const runner: CliRunner = async (_cmd, args) => {
    const sub = `${args[0]} ${args[1]}`
    if (sub === 'agent read') {
      readCallCount++
      if (readCallCount === 1) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: { entries: [{ kind: 'message', role: 'assistant', text: '历史回复' }] }
          })
        }
      }
      if (readCallCount === 2) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              entries: [
                { kind: 'message', role: 'assistant', text: '历史回复' },
                { kind: 'message', role: 'user', text: '第一条' },
                { kind: 'message', role: 'assistant', text: '回复一' }
              ]
            }
          })
        }
      }
      if (readCallCount === 3) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: { entries: [{ kind: 'message', role: 'assistant', text: '回复一' }] }
          })
        }
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            entries: [
              { kind: 'message', role: 'assistant', text: '回复一' },
              { kind: 'message', role: 'user', text: '第二条' },
              { kind: 'message', role: 'assistant', text: '回复二' }
            ]
          }
        })
      }
    }
    if (sub === 'agent send') {
      order.push(`send:${args[3]}`)
      if (args[3] === '第一条') {
        await new Promise((r) => setTimeout(r, 20))
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { requestId: `req-${args[3]}` } })
      }
    }
    if (sub === 'agent wait') {
      order.push(`wait:${args[2]}`)
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } })
      }
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
  }

  const cli = new OrcaCliClient({ orcaBin: 'orca', runner })
  const [r1, r2] = await Promise.all([
    cli.sendAndWait('demo-home', '第一条', 60),
    cli.sendAndWait('orca_session_id:demo-home', '第二条', 60)
  ])

  assert.equal(r1.ok, true)
  assert.equal(r1.reply, '回复一')
  assert.equal(r2.ok, true)
  assert.equal(r2.reply, '回复二')
  assert.deepEqual(order, ['send:第一条', 'wait:req-第一条', 'send:第二条', 'wait:req-第二条'])
})

test('handles built-in slash commands including /use -> Home Chat and /chat <n>', async () => {
  const bots = parseBotListOutput(DEMO_BOT_LIST_JSON)
  const chats = parseBotChatsOutput(DEMO_BOT_CHATS_JSON)
  const homeChat = chats.find((c) => c.home)!
  let currentBot = 'DemoBot'
  let currentSession = homeChat.sessionId
  let currentChatTitle = 'Home'

  const ctx = {
    getStatusSummary: () => `状态：已连接\n目标：${currentBot}`,
    listBots: async () => bots,
    listChats: async () => chats,
    getCurrentTarget: () => ({
      botName: currentBot,
      sessionId: currentSession,
      chatTitle: currentChatTitle
    }),
    selectTarget: async (botName: string, sessionId?: string) => {
      currentBot = botName
      const picked =
        (sessionId ? chats.find((c) => c.sessionId === sessionId) : null) ??
        pickHomeOrFirstChat(chats)!
      currentSession = picked.sessionId
      currentChatTitle = picked.title
      return { botName, chatTitle: picked.title, isHome: isHomeChat(picked) }
    }
  }

  assert.equal(await handleBuiltinCommand('普通聊天内容', ctx), null)

  const help = await handleBuiltinCommand('/help', ctx)
  assert.ok(help?.reply.includes('/chat <序号>'))
  assert.ok(help?.reply.includes('Home Chat'))

  const status = await handleBuiltinCommand('/status', ctx)
  assert.ok(status?.reply.includes('DemoBot'))

  const botsReply = await handleBuiltinCommand('/bots', ctx)
  assert.ok(botsReply?.reply.includes('1. DemoBot'))
  assert.ok(botsReply?.reply.includes('2. SecondBot'))

  // Switching Bot automatically routes into its Home Chat
  const useByIdx = await handleBuiltinCommand('/use 2', ctx)
  assert.equal(useByIdx?.reply, '已切换到 SecondBot（Home Chat）')
  assert.equal(currentBot, 'SecondBot')
  assert.equal(currentSession, homeChat.sessionId)

  const useRemote = await handleBuiltinCommand('/use RemoteBot', ctx)
  assert.ok(useRemote?.reply.includes('远端服务器'))

  const chatsReply = await handleBuiltinCommand('/chats', ctx)
  assert.ok(chatsReply?.reply.includes('Home (Home Chat)'))

  // /chat <n> switches temporarily to sub-chat
  const switchChat = await handleBuiltinCommand('/chat 1', ctx)
  assert.ok(switchChat?.reply.includes('示例会话'))
  assert.equal(currentSession, chats[0].sessionId)

  // /chat 2 switches back to Home Chat
  const backHome = await handleBuiltinCommand('/chat 2', ctx)
  assert.equal(backHome?.reply, '已切换会话：SecondBot（Home Chat）')
  assert.equal(currentSession, homeChat.sessionId)
})

test('extractRequestId reads real Orca CLI result.receipt.requestId and never mistakes RPC id', () => {
  const demoAgentSendJson = JSON.stringify({
    id: 'demo-id-8',
    ok: true,
    result: {
      status: 'accepted',
      receipt: {
        v: 1,
        kind: 'chat',
        orcaSessionId: 'demo-id-9',
        requestId: 'demo-id-10',
        delivery: 'admitted_submitted'
      },
      mutation: {
        requestId: 'demo-id-10',
        replayed: false
      }
    },
    _meta: { runtimeId: 'demo-id-11' }
  })

  assert.equal(extractRequestId(demoAgentSendJson), 'demo-id-10')

  // Must NOT return top-level RPC `id` when requestId is absent
  const withoutReqId = JSON.stringify({
    id: 'rpc-call-id-must-not-be-used',
    ok: true,
    result: { status: 'accepted' }
  })
  assert.equal(extractRequestId(withoutReqId), null)
})

test('sendAndWait handles real Orca CLI {id, ok, result} envelope and 40+ tool entries', async () => {
  const seenCalls: Array<{ sub: string; args: readonly string[] }> = []
  let readCalls = 0

  const repeatedTools: AgentTranscriptEntry[] = Array.from({ length: 40 }, (_, i) =>
    i % 5 === 0
      ? { kind: 'message', role: 'system', text: `system noise ${i}` }
      : { kind: 'tool', name: 'execute', state: 'completed' }
  )

  const runner: CliRunner = async (_cmd, args) => {
    const sub = `${args[0]} ${args[1]}`
    seenCalls.push({ sub, args })

    if (sub === 'agent read') {
      readCalls++
      // Verify we always request --limit 100
      assert.equal(args[3], '--limit')
      assert.equal(args[4], '100')
      if (readCalls === 1) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 'rpc-read-1',
            ok: true,
            result: {
              orcaSessionId: 'demo-home',
              entries: [
                { kind: 'message', role: 'user', text: '旧消息' },
                { kind: 'message', role: 'assistant', text: '旧回复' },
                { kind: 'tool', name: 'execute', state: 'completed' }
              ],
              limited: false,
              state: 'done'
            }
          })
        }
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          id: 'rpc-read-2',
          ok: true,
          result: {
            orcaSessionId: 'demo-home',
            entries: [
              { kind: 'message', role: 'user', text: '旧消息' },
              { kind: 'message', role: 'assistant', text: '旧回复' },
              { kind: 'tool', name: 'execute', state: 'completed' },
              { kind: 'message', role: 'user', text: '你好' },
              ...repeatedTools,
              { kind: 'message', role: 'assistant', text: '你好！我在，消息已经通了。' }
            ],
            limited: true,
            state: 'done'
          }
        })
      }
    }

    if (sub === 'agent send') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          id: 'rpc-send-id-should-not-pass-to-wait',
          ok: true,
          result: {
            status: 'accepted',
            receipt: {
              v: 1,
              kind: 'chat',
              requestId: 'real-receipt-req-id-1234',
              delivery: 'admitted_submitted'
            },
            mutation: {
              requestId: 'real-receipt-req-id-1234',
              replayed: false
            }
          }
        })
      }
    }

    if (sub === 'agent wait') {
      assert.equal(args[2], 'real-receipt-req-id-1234')
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          id: 'rpc-wait-1',
          ok: true,
          result: {
            requestId: 'real-receipt-req-id-1234',
            status: 'done',
            turn: 'own',
            outcome: 'success'
          }
        })
      }
    }

    throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
  }

  const cli = new OrcaCliClient({ orcaBin: 'orca', runner })
  const res = await cli.sendAndWait('demo-home', '你好', 60)

  assert.equal(res.ok, true)
  assert.equal(res.status, 'done')
  assert.equal(res.reply, '你好！我在，消息已经通了。')
  assert.equal(seenCalls.some((c) => c.sub === 'agent wait'), true)
})

test('sendAndWait polls transcript on shared/working until state !== working and reply lands', async () => {
  let readCount = 0

  const runner: CliRunner = async (_cmd, args) => {
    const sub = `${args[0]} ${args[1]}`
    if (sub === 'agent read') {
      readCount++
      if (readCount === 1) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 'r1',
            ok: true,
            result: {
              entries: [{ kind: 'message', role: 'user', text: '前面正在跑的任务' }],
              state: 'working'
            }
          })
        }
      }
      if (readCount === 2) {
        // Still working: earlier turn finished, our user message queued, intermediate text emitted
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 'r2',
            ok: true,
            result: {
              entries: [
                { kind: 'message', role: 'user', text: '前面正在跑的任务' },
                { kind: 'message', role: 'assistant', text: '前面任务的回复（不能误抓）' },
                { kind: 'message', role: 'user', text: '帮我查一下' },
                { kind: 'message', role: 'assistant', text: '正在查询中（中间态）' },
                { kind: 'tool', name: 'search_web', state: 'running' }
              ],
              state: 'working'
            }
          })
        }
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          id: 'r3',
          ok: true,
          result: {
            entries: [
              { kind: 'message', role: 'user', text: '前面正在跑的任务' },
              { kind: 'message', role: 'assistant', text: '前面任务的回复（不能误抓）' },
              { kind: 'message', role: 'user', text: '帮我查一下' },
              { kind: 'message', role: 'assistant', text: '正在查询中（中间态）' },
              { kind: 'tool', name: 'search_web', state: 'completed' },
              { kind: 'message', role: 'assistant', text: '这是最终完整回复！' }
            ],
            state: 'done'
          }
        })
      }
    }

    if (sub === 'agent send') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          id: 's1',
          ok: true,
          result: {
            status: 'accepted',
            receipt: { requestId: 'req-shared-1' }
          }
        })
      }
    }

    if (sub === 'agent wait') {
      return {
        exitCode: 1,
        stderr: '',
        stdout: JSON.stringify({
          id: 'w1',
          ok: true,
          result: { requestId: 'req-shared-1', status: 'shared' }
        })
      }
    }

    throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
  }

  const cli = new OrcaCliClient({ orcaBin: 'orca', runner })
  const res = await cli.sendAndWait('chat-shared', '帮我查一下', {
    firstWaitSec: 5,
    maxWaitSec: 10,
    pollIntervalMs: 5
  })

  assert.equal(readCount, 3)
  assert.equal(res.ok, true)
  assert.equal(res.status, 'shared')
  assert.equal(res.reply, '这是最终完整回复！')

  // Also verify parseAgentReadOutput exposes state
  const parsed = parseAgentReadOutput(
    JSON.stringify({ id: 'x', ok: true, result: { entries: [], state: 'working', limited: true } })
  )
  assert.equal(parsed.state, 'working')
  assert.equal(parsed.limited, true)
})

test('sendAndWait falls back to transcript polling when receipt is unproven or requestId missing', async () => {
  let readCount = 0
  const runner: CliRunner = async (_cmd, args) => {
    const sub = `${args[0]} ${args[1]}`
    if (sub === 'agent read') {
      readCount++
      if (readCount === 1) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ id: 'r1', ok: true, result: { entries: [], state: 'done' } })
        }
      }
      if (readCount === 2) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 'r2',
            ok: true,
            result: {
              entries: [{ kind: 'message', role: 'user', text: '测试兜底' }],
              state: 'working'
            }
          })
        }
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          id: 'r3',
          ok: true,
          result: {
            entries: [
              { kind: 'message', role: 'user', text: '测试兜底' },
              { kind: 'message', role: 'assistant', text: '通过轮询拿到了真实回复' }
            ],
            state: 'done'
          }
        })
      }
    }
    if (sub === 'agent send') {
      // Simulate accepted response with no requestId field
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ id: 'rpc-only', ok: true, result: { status: 'accepted' } })
      }
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
  }

  const cli = new OrcaCliClient({ orcaBin: 'orca', runner })
  const res = await cli.sendAndWait('chat-fallback', '测试兜底', {
    firstWaitSec: 5,
    maxWaitSec: 10,
    pollIntervalMs: 5
  })

  assert.equal(res.ok, true)
  assert.equal(res.reply, '通过轮询拿到了真实回复')
  assert.equal(res.reply.includes('在客户端查看'), false)
})
