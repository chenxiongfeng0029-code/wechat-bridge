# My WeChat Bridge

用微信与本机 Orca Bot 对话。这个非官方插件直连腾讯官方 iLink Bot 协议，无第三方 npm 运行依赖，与 Orca、腾讯均无隶属关系。

An unofficial bridge between your WeChat account and a local Orca Bot. It uses Tencent’s official iLink Bot protocol directly, with no third-party npm runtime dependencies. Independent of Orca and Tencent.

## 安装与绑定 · Install

需要 Orca 1.4.248 或更高版本、本机可用的 Orca CLI 和至少一个有开放会话的本地 Bot。

```sh
orca plugin install chenxiongfeng0029-code/my-wechat-bridge
```

1. 核对发布者、代码及权限，确认信任后按 Orca 返回的指纹命令批准安装。
2. 打开右侧栏 **My WeChat Bridge**，先确认目标 Bot 和会话。首次自动选择列表中首个有开放会话的未暂停本地 Bot，优先使用 Home。后续沿用已保存的选择。
3. 点击「扫码登录」，用微信扫码并按提示确认或输入数字验证码。绑定成功后自动启动托管。推送自测前，先从绑定微信给机器人发一条消息。

Use Orca 1.4.248+ with the local CLI. Review the publisher, source and access before approving the fingerprint shown by Orca. In the sidebar, check the destination, then scan the code and confirm on your phone. The first active local Bot with an open chat is selected initially, preferring Home. Your selection is saved. Send a message from WeChat before testing a push.

## 功能与边界 · Scope

- 仅转发绑定账号的文字、已有转写文本的语音和图片。支持长文本分段、图片回传与主动推送。不提供语音识别或多人分发。
- 在微信发送 `/help`、`/status`、`/bots`、`/use <序号或名称>`、`/chats`、`/chat <序号>`。切换 Bot 时重新获取会话。会话过期需重新扫码。
- Only the bound account can send messages through the bridge. It supports text, existing voice transcripts, images, split replies and proactive pushes. No speech recognition or broadcast messaging. Sign in again if the session expires.

## 独立命令行 · Standalone CLI

从源码仓库根目录运行，使用支持类型剥离的 Node.js 22.6+。已有登录态可跳过 `login`。将示例 Bot 名及文件路径换成自己的。

Run from a source checkout with Node.js 22.6+ and the Orca CLI. Skip login if already paired. Replace the example Bot and paths.

```sh
node bin/wx-bridge.mjs login
node bin/wx-bridge.mjs run --bot DemoBot
# In another terminal
node bin/wx-bridge.mjs status
node bin/wx-bridge.mjs send "Hello"
node bin/wx-bridge.mjs send --file ./message.txt
node bin/wx-bridge.mjs send-image ./chart.png
# Stop polling before signing out
node bin/wx-bridge.mjs logout
```

插件与 CLI 共享 `~/.my-wechat-bridge/`。`bridge.lock` 限制同时只有一个长轮询进程。改用 CLI 前点「停止托管」。改用插件前停止 CLI 或其常驻服务，点「刷新状态」再「启动托管」。`run` 省略 `--bot` 时沿用保存的路由。单次推送无需启动第二个轮询进程。

Both modes share the same local state. The lock allows one poller at a time. Stop the plugin before running the CLI, or stop the CLI service, refresh the panel and start hosting. One-shot sends reuse the latest message context.

## 权限与数据 · Access and privacy

- 清单仅请求 `storage:own`。插件以 `trusted-worker` 运行，Node.js 进程拥有当前系统用户的权限，能读写文件、访问网络、调用本机 Orca CLI。微信消息会进入选定会话，并受该 Bot 的模型、工具和权限设置影响。
- `state.json` 以明文保存凭据、消息游标、上下文和路由。在支持 POSIX 的系统上目录权限为 `0700`，文件为 `0600`。请勿分享状态文件、登录二维码、验证码、终端记录或会话截图。
- 收到的图片保存在 `inbox/`。Bot 回复中指向本地图片的 `[WX_IMAGE:/path/image.png]` 或 Markdown 图片链接可能触发上传至微信。只选择可信 Bot。断开并清除凭据后，按需另行清理图片缓存。

The only declared Orca capability is `storage:own`. The trusted Node.js worker runs with your OS account’s access to files, the network and the Orca CLI. Messages reach the selected Bot and its configured providers and tools. Credentials in `state.json` are plaintext. Keep that file, QR codes, PINs and terminal output private. Local image references in Bot replies can upload files to WeChat. Signing out leaves downloaded images in `inbox/`.

## 离线检查 · Offline checks

```sh
orca plugin types .
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect .
```

[MIT License](LICENSE)
