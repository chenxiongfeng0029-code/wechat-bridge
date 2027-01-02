// Scenario storage is private to the mock host. Never start a production worker here.
import { defineCheck } from 'orca/testing'
import { generateQrCode } from './core/qr'
import { renderQrPng } from './core/qr-png'
import type { BridgeState } from './protocol'

function scenario(overrides: Partial<BridgeState>) {
  return {
    storage: {
      __checkMode: true,
      __checkState: {
        orcaAvailable: true,
        targetBot: 'Daily Assistant',
        targetChatTitle: 'Home',
        targetSessionId: 'orca_session_id:demo-home',
        bots: ['Daily Assistant', 'Code Reviewer', 'Ops Bot'].map((name) => ({
          id: name,
          name,
          agent: 'demo',
          paused: false,
          isRemote: false,
          serverName: null,
          chatCount: 1,
          hasHome: true
        })),
        chats: [
          {
            id: 'demo-home',
            sessionId: 'orca_session_id:demo-home',
            title: 'Home',
            home: true,
            closed: false,
            lastActivityAt: null
          }
        ],
        ...overrides
      }
    }
  }
}

const connected = {
  connected: true,
  hasContextToken: true,
  phase: 'connected' as const,
  account: {
    userIdMasked: 'dem***001',
    botIdMasked: 'bot***001',
    baseUrl: 'https://ilinkai.weixin.qq.com'
  }
}

const demoUrl = 'https://example.invalid/relay-demo'

export default defineCheck({
  disconnected: scenario({}),
  waitingForScan: scenario({
    phase: 'qr_waiting',
    qr: {
      url: demoUrl,
      ascii: '',
      png: Array.from(renderQrPng(generateQrCode(demoUrl, 'L'))),
      refreshes: 1
    }
  }),
  scanned: scenario({ phase: 'qr_scanned' }),
  needVerifyCode: scenario({ phase: 'need_verifycode' }),
  externalCliRunning: scenario({ ...connected, lockOwner: 'cli', lockPid: 12001 }),
  connectedRunning: scenario({
    ...connected,
    running: true,
    lockOwner: 'plugin',
    lockPid: 12002,
    events: [
      { id: 'sent', at: 1700000020000, kind: 'outbound', summary: '已回复消息' },
      { id: 'received', at: 1700000010000, kind: 'inbound', summary: '收到消息' },
      { id: 'start', at: 1700000000000, kind: 'system', summary: '桥接已启动' }
    ]
  }),
  expired: scenario({ phase: 'session_expired' }),
  failed: scenario({ phase: 'error', orcaAvailable: false })
})
