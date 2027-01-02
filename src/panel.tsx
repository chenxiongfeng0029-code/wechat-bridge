import {
  atom,
  Badge,
  Box,
  Button,
  Card,
  Code,
  env,
  files,
  Heading,
  IconButton,
  Input,
  Link,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import type { BridgeEventLog, BridgeState } from './protocol'
import { generateQrCode, renderQrUnicode } from './core/qr'

const state = atom<BridgeState | null>(null)
const busy = atom(false)
const pin = atom('')
const draft = atom('')
const confirming = atom(false)
const feedback = atom<'sent' | 'failed' | null>(null)
const error = atom<string | null>(null)

function badge(s: BridgeState): [string, Tone] {
  if (s.lockOwner === 'cli') return ['外部 CLI 托管', 'accent']
  if (s.running && s.lastError) return ['异常', 'danger']
  switch (s.phase) {
    case 'connected':
      return s.running ? ['运行中', 'success'] : ['已暂停', 'neutral']
    case 'qr_loading':
      return ['连接中', 'accent']
    case 'qr_waiting':
      return ['等待扫码', 'accent']
    case 'qr_scanned':
      return ['待手机确认', 'accent']
    case 'need_verifycode':
      return ['需验证码', 'accent']
    case 'session_expired':
      return ['会话过期', 'danger']
    case 'error':
      return ['异常', 'danger']
    default:
      return ['未连接', 'neutral']
  }
}

function accept(next: BridgeState) {
  if (next.phase !== 'need_verifycode') set(pin, '')
  if (!next.connected || next.lockOwner === 'cli') {
    set(confirming, false)
    set(feedback, null)
    set(draft, '')
  }
  set(state, next)
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('bridge.state.changed', accept))
  void plugin
    .request('bridge.state')
    .then(accept)
    .catch(() => set(error, '无法连接插件后台'))
}

async function act(request: () => Promise<BridgeState>, failure = '操作失败，请重试') {
  if (read(busy)) return
  set(busy, true)
  set(error, null)
  set(confirming, false)
  try {
    accept(await request())
  } catch {
    set(error, failure)
  } finally {
    set(busy, false)
  }
}

const refresh = () => act(() => plugin.request('bridge.state'), '刷新失败，请重试')
const generate = () => act(() => plugin.request('bridge.qr.start'))
const cancel = () => act(() => plugin.request('bridge.qr.cancel'))
const disconnect = () => act(() => plugin.request('bridge.disconnect'))

function verify() {
  const code = read(pin).trim()
  if (!/^\d{1,16}$/.test(code)) return
  set(pin, '')
  return act(() => plugin.request('bridge.qr.verify', { code }))
}

async function send() {
  const text = read(draft).trim()
  const current = read(state)
  if (read(busy) || !text || !current?.connected || current.lockOwner === 'cli') return
  set(busy, true)
  set(feedback, null)
  set(error, null)
  set(confirming, false)
  try {
    const result = await plugin.request('bridge.send.test', { text })
    accept(result.state)
    set(feedback, result.ok ? 'sent' : 'failed')
    if (result.ok) set(draft, '')
  } catch {
    set(feedback, 'failed')
  } finally {
    set(busy, false)
  }
}

// Image only accepts bundled files. Encode locally, without exposing the URL as text.
function qrArt(qr: NonNullable<BridgeState['qr']>) {
  try {
    return renderQrUnicode(generateQrCode(qr.url, 'L'), {
      quietZone: 2,
      invert: env.theme.colorScheme === 'dark'
    })
  } catch {
    return qr.ascii
  }
}

function Login({ s, disabled }: { s: BridgeState; disabled: boolean }) {
  const qr = s.qr
  const retry = !read(pin) && s.verifyCodePrompt?.includes('不匹配')
  const code = read(pin).trim()
  const invalid = code.length > 0 && !/^\d+$/.test(code)
  return (
    <Card>
      <Stack gap="md">
        {s.phase === 'need_verifycode' ? (
          <Stack gap="sm" align="stretch">
            <Input
              label="微信验证码"
              type="password"
              value={read(pin)}
              maxLength={16}
              placeholder="输入手机微信显示的数字"
              disabled={disabled}
              invalid={invalid || retry}
              onChange={(v) => set(pin, v)}
              onSubmit={verify}
            />
            {invalid || retry ? (
              <Text size="sm" tone="danger">
                {invalid ? '请输入数字' : '验证码不匹配，请重新输入'}
              </Text>
            ) : null}
            <Button tone="accent" disabled={disabled || invalid || !code} onPress={verify}>
              提交验证码
            </Button>
          </Stack>
        ) : s.phase === 'qr_scanned' ? (
          <Text>请在手机微信确认登录</Text>
        ) : s.phase === 'qr_waiting' && qr ? (
          <Stack gap="sm" align="center">
            <Text weight="medium">用手机微信扫一扫，按提示确认登录</Text>
            <Box maxWidth="100%" scroll="x">
              <Code block>{qrArt(qr)}</Code>
            </Box>
            <Button
              icon="download"
              variant="outline"
              disabled={disabled}
              onPress={() =>
                files.saveAs({
                  suggestedName: 'login-qr.png',
                  mimeType: 'image/png',
                  data: new Uint8Array(qr.png).buffer
                }).catch(() => set(error, '保存失败，请尝试打开官方扫码链接'))
              }
            >
              保存高清二维码
            </Button>
            <Text size="sm" muted>二维码仅供本人登录，使用后请删除图片</Text>
            <Link
              onPress={() => shell.openExternal(qr.url).catch(() => set(error, '链接打开失败'))}
            >
              打开官方扫码链接
            </Link>
          </Stack>
        ) : (
          <Spinner label="正在获取二维码" />
        )}
        <Row justify="center" gap="sm">
          <Button size="sm" variant="ghost" disabled={disabled} onPress={cancel}>
            取消
          </Button>
          <Button
            size="sm"
            variant="outline"
            tone="accent"
            icon="refresh"
            disabled={disabled}
            onPress={generate}
          >
            重新生成
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

// Only render known labels. Never echo free-form errors, commands or chat content.
const directions = {
  inbound: '接收',
  outbound: '发送',
  command: '指令',
  error: '异常',
  system: '系统'
}
const labels = [
  '微信绑定成功',
  '已加载凭据',
  '开始申请微信绑定二维码',
  '二维码就绪',
  '已扫码',
  '微信要求输入验证码',
  '已提交手机验证码',
  '已取消扫码登录',
  '目标已切换',
  '桥接已启动',
  '已暂停微信消息轮询',
  '已断开连接',
  '收到图片',
  '收到消息',
  '收到暂不支持的媒体消息',
  '已回复消息',
  '已回复图片',
  '已回复命令结果',
  '已主动推送测试消息',
  '已提示尚未绑定目标会话',
  '执行内置命令',
  '消息处理失败',
  '主动推送测试失败',
  '轮询暂遇异常',
  '下载微信图片失败',
  '发送回传图片失败',
  '请先在微信发一条消息以接收会话同步',
  '会话同步暂时失败，将自动重试',
  '会话已过期'
]
function eventLine(event: BridgeEventLog) {
  const date = new Date(event.at)
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
  const summary =
    labels.find((label) => event.summary.startsWith(label)) ??
    {
      inbound: '收到消息',
      outbound: '已发出消息',
      command: '执行命令',
      error: '操作失败',
      system: '状态更新'
    }[event.kind]
  return [time, directions[event.kind], summary].join(' · ')
}

export default function Panel() {
  const s = read(state)
  const pending = read(busy)
  const failure = read(error)
  if (!s)
    return failure ? (
      <Stack>
        <Text tone="danger">{failure}</Text>
        <Button onPress={refresh} disabled={pending}>
          重试
        </Button>
      </Stack>
    ) : (
      <Spinner label="正在连接" />
    )

  const [label, tone] = badge(s)
  const external = s.lockOwner === 'cli'
  const disabled = pending || external
  const scanning = s.phase.startsWith('qr_') || s.phase === 'need_verifycode'
  const bot = s.targetBot
  const bots = s.bots
    .filter((b) => !b.isRemote && !b.paused)
    .map((b) => ({ value: b.name, label: b.name }))
  const chats = s.chats
    .filter((c) => !c.closed)
    .map((c) => ({ value: c.sessionId, label: c.home ? 'Home' : c.title }))
  const sent = read(feedback)
  const available = s.orcaAvailable
  const events = s.events.slice(0, 8)
  return (
    <Stack gap="lg">
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Heading level={2}>WeChat Relay</Heading>
          <Badge tone={tone}>{label}</Badge>
        </Row>
        <Row justify="between" align="center" wrap>
          <Text size="sm" muted>
            {s.account ? '绑定 ID  ' + s.account.userIdMasked : '未绑定微信'}
          </Text>
          <Text size="sm" tone={available === false ? 'danger' : 'neutral'}>
            {available === null ? 'Orca 检测中' : available ? 'Orca 可用' : 'Orca 不可用'}
          </Text>
        </Row>
        {bot ? (
          <Text size="sm" weight="medium" truncate>
            {bot} / {s.targetChatTitle ?? '未选会话'}
          </Text>
        ) : null}
      </Stack>

      {failure ? (
        <Text size="sm" tone="danger" truncate>
          {failure}
        </Text>
      ) : null}
      {!failure && !external && s.phase === 'error' ? (
        <Text size="sm" tone="danger">
          {s.statusText.includes('已绑定其他客户端')
            ? '请先解绑其他客户端'
            : '登录失败，请重新扫码'}
        </Text>
      ) : null}
      {external ? (
        <Box
          background="accent"
          radius="md"
          padding="sm"
          direction="row"
          align="center"
          justify="between"
          wrap
        >
          <Text size="sm">停止 CLI 后可接管</Text>
          <Button
            tone="accent"
            size="sm"
            icon="refresh"
            variant="ghost"
            disabled={pending}
            onPress={refresh}
          >
            刷新状态
          </Button>
        </Box>
      ) : scanning ? (
        <Login s={s} disabled={pending} />
      ) : !s.connected ? (
        <Stack align="stretch">
          <Button tone="accent" icon="link" disabled={pending} onPress={generate}>
            {s.phase === 'session_expired' ? '重新扫码登录' : '扫码登录'}
          </Button>
        </Stack>
      ) : null}

      <Stack gap="sm" align="stretch">
        <Row justify="between" align="center">
          <Heading level={3}>消息路由</Heading>
          <IconButton
            label="刷新 Bot 与会话"
            icon="refresh"
            size="sm"
            variant="ghost"
            disabled={disabled}
            onPress={() =>
              act(() => plugin.request('bridge.targets.refresh'), '无法刷新，请检查 Orca CLI')
            }
          />
        </Row>
        <Select
          label="目标 Bot"
          labelHidden
          placeholder={bots.length ? '选择本地 Bot' : '暂无可用 Bot'}
          options={bots}
          value={bot ?? ''}
          disabled={disabled || !bots.length}
          onChange={(botName) =>
            act(() => plugin.request('bridge.target.select', { botName }), 'Bot 不可用，请刷新')
          }
        />
        <Select
          label="目标会话"
          labelHidden
          placeholder={chats.length ? '选择会话' : '暂无可用会话'}
          options={chats}
          value={s.targetSessionId ?? ''}
          disabled={disabled || !bot || !chats.length}
          onChange={(sessionId) =>
            bot &&
            act(
              () => plugin.request('bridge.target.select', { botName: bot, sessionId }),
              '会话不可用，请刷新'
            )
          }
        />
        {s.running && s.connected && s.targetSessionId ? (
          <Text size="sm" muted>
            {s.hasContextToken ? '已开启绑定会话自动同步推送' : '请先在微信发一条消息以接收会话同步'}
          </Text>
        ) : null}
        {s.connected ? (
          <Button
            tone={s.running ? 'neutral' : 'accent'}
            variant={s.running ? 'outline' : 'solid'}
            icon={s.running ? 'pause' : 'play'}
            disabled={disabled}
            onPress={() => act(() => plugin.request(s.running ? 'bridge.stop' : 'bridge.start'))}
          >
            {s.running ? '停止托管' : '启动托管'}
          </Button>
        ) : null}
      </Stack>

      {s.connected && !external ? (
        <Stack gap="sm">
          <Heading level={3}>推送自测</Heading>
          <Box direction="row" gap="sm" align="center">
            <Box grow minWidth={0}>
              <Input
                label="测试消息"
                labelHidden
                placeholder="输入测试消息"
                value={read(draft)}
                maxLength={500}
                disabled={pending}
                onChange={(v) => {
                  set(draft, v)
                  set(feedback, null)
                }}
                onSubmit={send}
              />
            </Box>
            <Button tone="accent" disabled={pending || !read(draft).trim()} onPress={send}>
              发到微信
            </Button>
          </Box>
          {sent ? (
            <Text size="sm" truncate tone={sent === 'sent' ? 'success' : 'danger'}>
              {sent === 'sent'
                ? '已发送'
                : s.hasContextToken
                  ? '发送失败，请稍后重试'
                  : '请先从微信发一条消息'}
            </Text>
          ) : null}
        </Stack>
      ) : null}

      {events.length ? (
        <Stack gap="xs">
          <Heading level={3}>最近事件</Heading>
          {events.map((e) => (
            <Text key={e.id} size="sm" truncate tone={e.kind === 'error' ? 'danger' : 'neutral'}>
              {eventLine(e)}
            </Text>
          ))}
        </Stack>
      ) : null}

      {s.connected || s.phase === 'session_expired' ? (
        <Stack gap="xs">
          <Separator />
          {read(confirming) && !external ? (
            <Row justify="between" align="center" wrap>
              <Text size="sm">清除后需重新扫码</Text>
              <Button variant="ghost" size="sm" onPress={() => set(confirming, false)}>
                取消
              </Button>
              <Button
                variant="outline"
                tone="neutral"
                size="sm"
                disabled={disabled}
                onPress={disconnect}
              >
                确认清除
              </Button>
            </Row>
          ) : (
            <Button
              tone="neutral"
              variant="ghost"
              size="sm"
              disabled={disabled}
              onPress={() => set(confirming, true)}
            >
              断开并清除凭据
            </Button>
          )}
        </Stack>
      ) : null}
    </Stack>
  )
}
