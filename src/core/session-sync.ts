import { createHash } from 'node:crypto'
import { isTurnRunning, type AgentReadResult, type AgentTranscriptEntry } from './orca-client.ts'

export const SYNC_WINDOW = 40

type Message = { role: 'user' | 'assistant'; text: string; signature: string }
type Echo = { prompt: string; reply?: string; expires: number }
export type SessionCursor = {
  sessionId: string
  syncedTailSignatures: string[]
  echoes: Echo[]
}

function signature(role: string, text: string): string {
  return createHash('sha256')
    .update(role + '\n' + text.trim())
    .digest('hex')
}

// Only retained until the delivered turn appears in agent read. Never store chat text.
export function rememberPhoneTurn(cursor: SessionCursor, prompt: string, reply?: string): void {
  cursor.echoes = [
    ...cursor.echoes.slice(-7),
    {
      prompt: signature('user', prompt),
      reply: reply ? signature('assistant', reply) : undefined,
      expires: Date.now() + 30 * 60_000
    }
  ]
}

export function cleanReply(text: string): string {
  return text.replace(/^[ \t]*::orca-visual\{.*$/gm, '').trim()
}

function desktopQuestion(text: string): boolean {
  return (
    !/^(?:─+\s*From:|\[Orca:|\[Your (?:SOUL|MEMORY)\.md|\[Since your last message:)/i.test(text) &&
    !/(?:^|\n)\s*\[Payload:\s*\{|\[Agent mail\.|\[微信发来图片：/.test(text)
  )
}

function isUser(e: AgentTranscriptEntry): boolean {
  return e.kind === 'message' && e.role === 'user'
}

// A tool folds all earlier assistant commentary in the same turn. Never use it
// for alignment either, since Orca may remove it once the turn finishes.
export function settledMessages(read: AgentReadResult, pendingQuestion?: string) {
  const turns: AgentTranscriptEntry[][] = []
  for (const entry of read.entries) {
    if (!turns.length || isUser(entry)) turns.push([])
    turns[turns.length - 1].push(entry)
  }
  const open = isTurnRunning(read)
  const active = open ? turns.pop() : undefined
  const question = active && isUser(active[0]) ? active[0].text : undefined
  const messages: Message[] = []
  const add = (role: Message['role'], raw?: string) => {
    const text = raw?.trim() ?? ''
    if (text) messages.push({ role, text, signature: signature(role, text) })
  }
  for (const turn of turns) {
    if (isUser(turn[0])) add('user', turn[0].text)
    else if (pendingQuestion && read.entries.length >= SYNC_WINDOW && !read.entries.some(isUser)) {
      // A long tool chain pushed the question out of the sliding window.
      add('user', pendingQuestion)
    }
    let start = turn.length
    while (start && turn[start - 1].kind !== 'tool') start--
    for (const entry of turn.slice(start)) {
      if (entry.kind === 'message' && entry.role === 'assistant') add('assistant', entry.text)
    }
  }
  return { messages, pending: open ? (question ?? pendingQuestion) : undefined }
}

// Match the longest surviving suffix. The leading edge can move in either
// direction when a completed turn collapses or old entries fall out of view.
function firstNew(tail: string[], messages: Message[]): number {
  for (let size = Math.min(tail.length, messages.length); size > 0; size--) {
    const suffix = tail.slice(-size)
    for (let i = 0; i <= messages.length - size; i++) {
      if (suffix.every((hash, j) => messages[i + j].signature === hash)) return i + size
    }
  }
  return 0
}

export type Delivery = { role: Message['role']; text: string; cursor: SessionCursor }

export function planSync(sessionId: string, saved: SessionCursor | null, messages: Message[]) {
  const tail = messages.map((m) => m.signature)
  const anchored = saved?.sessionId === sessionId && Array.isArray(saved.syncedTailSignatures)
  const start = anchored ? firstNew(saved.syncedTailSignatures, messages) : messages.length
  const echoes = anchored ? (saved.echoes ?? []).filter((e) => e.expires > Date.now()) : []
  const deliveries: Delivery[] = []
  const checkpoint = (end: number): SessionCursor => ({
    sessionId,
    syncedTailSignatures: tail.slice(0, end),
    echoes: [...echoes]
  })

  for (let i = start; i < messages.length; ) {
    const question = messages[i].role === 'user' ? messages[i++] : undefined
    const begin = i
    while (i < messages.length && messages[i].role === 'assistant') i++
    const answers = messages.slice(begin, i)
    const echo = echoes.find((e) =>
      question ? e.prompt === question.signature : answers.some((a) => e.reply === a.signature)
    )
    if (echo && (!echo.reply || answers.some((a) => a.signature === echo.reply))) {
      echoes.splice(echoes.indexOf(echo), 1)
    }
    const visible = answers.filter((a) => {
      const text = cleanReply(a.text)
      return a.signature !== echo?.reply && text && text !== 'NO_REPLY'
    })
    if (!visible.length) continue
    if (question && !echo && desktopQuestion(question.text)) {
      deliveries.push({ role: 'user', text: '[桌面] ' + question.text, cursor: checkpoint(begin) })
    }
    for (const answer of visible) {
      deliveries.push({
        role: 'assistant',
        text: answer.text,
        cursor: checkpoint(messages.indexOf(answer) + 1)
      })
    }
  }
  return { deliveries, cursor: checkpoint(messages.length) }
}
