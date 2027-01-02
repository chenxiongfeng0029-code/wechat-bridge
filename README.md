# WeChat Relay

[简体中文](README.md) | [English](README.en.md)

在微信里与本机 Orca Bot 对话，也能让脚本把报告和图表直接发到你的微信。

![WeChat Relay](docs/images/cover.png)

## 核心特性

- **双向对话**。转发文字、图片和语音自带的转写文本。长回复自动分段，Bot 也可以回传本地图片。
- **绑定会话自动同步**。桌面提问和 Bot 最终回复会依次发到微信。后台 Agent 或任务唤醒 Bot 时，只推送 Bot 的最终汇报。
- **随时切换会话**。在 Orca 侧栏或微信里选择 Bot 和会话，后续沿用上次选择。
- **主动推送**。用命令行发送文字、UTF-8 文件内容或图片，可接入现有定时任务。
- **本机运行**。直连腾讯 iLink Bot 协议，无需部署中转服务，也没有第三方 npm 运行时依赖。

| 连接与消息路由 | 扫码登录 | 深色面板与 CLI 推送 |
| --- | --- | --- |
| ![连接与消息路由](docs/images/screenshot-connected-light.png) | ![扫码登录](docs/images/screenshot-qr-light.png) | ![深色面板与 CLI 推送](docs/images/screenshot-dark-cli.png) |

## 快速安装

需要 Orca 1.4.248 或更高版本、本机可用的 Orca CLI，以及至少一个未暂停且有开放会话的本地 Bot。

### 方式一：Orca 插件中心

在 **设置 → 插件** 中搜索 `WeChat Relay` 或 `微信`，核对发布者和权限后安装并启用。点击底部状态栏的 **WeChat** 即可打开面板。

### 方式二：从 GitHub 安装

如果插件中心还没同步最新版本，可以运行以下命令。

```sh
orca plugin install chenxiongfeng0029-code/wechat-bridge
```

核对发布者、源码和权限。确认信任后，按 Orca 返回的带指纹命令批准安装。

### 首次绑定

1. 点击底部状态栏的 **WeChat**，或在命令面板运行 **WeChat Relay: Open Panel**。两种入口都调用本机的 `orca plugin open`。也可以直接在右侧栏打开插件。
2. 在「消息路由」中确认 Bot 和会话。首次使用时，插件会选择第一个有开放会话的可用本地 Bot，优先进入 Home。
3. 点击「扫码登录」，用微信扫一扫。如果字符码不易识别，点击「保存高清二维码」将 PNG 存到本机，或点击「打开官方扫码链接」。按提示在手机上确认或输入数字验证码。用完请删除另存的图片。
4. 绑定后自动启动托管。在微信里发送 `/status` 核对目标，再发一句话测试对话。也可以在「推送自测」里输入消息，点击「发到微信」。

### 绑定会话自动同步

从 v0.5.0 起，插件托管或 `wx-bridge.mjs run` 运行时默认开启同步。首次绑定后在微信发一条消息（如 `/status`）即可建立推送上下文。桌面提问以 `[桌面]` 开头，等该轮结束后与回复一起发送。工具调用前的过渡文字、内部邮件信封和纯 `NO_REPLY` 回合不会推送。

首次启动或切换会话时跳过已有历史。正在执行的回合会在结束后同步。微信发起的提问不会回显，回复只发送一次。请确认所选会话的内容和本地图片适合发到绑定微信。

## 微信内指令

| 指令 | 用途 |
| --- | --- |
| `/help` | 查看内置指令 |
| `/status` | 查看连接状态和当前目标 |
| `/bots` | 列出 Bot 及其序号，标明当前、暂停或远端状态 |
| `/use <序号或名称>` | 切换到可用的本地 Bot，优先进入 Home |
| `/chats` | 列出当前 Bot 的开放会话 |
| `/chat <序号>` | 切换到列表中的指定会话 |

例如，先发 `/bots`，再发 `/use 2` 选择第二个 Bot。切换后重新发送 `/chats`，再用 `/chat 1` 选择第一个会话。

## 独立 CLI 与主动推送

使用支持类型剥离的 Node.js 22.6+，在[源码仓库](https://github.com/chenxiongfeng0029-code/wechat-bridge)根目录执行命令。

### 单次推送

先在托管运行时从绑定微信发一条消息，建立推送所需的会话上下文。以下命令可单独执行，无需再启动一个轮询进程。请把文件路径换成自己的。

```sh
node bin/wx-bridge.mjs status
node bin/wx-bridge.mjs send "报告已生成"
node bin/wx-bridge.mjs send --file ./report.txt
node bin/wx-bridge.mjs send-image ./chart.png "本周趋势"
```

`send --file` 会把文件内容作为文字发送。若提示缺少会话令牌，确认托管已启动，再从微信发一条消息后重试。

### 用 CLI 接收消息

`bridge.lock` 只允许一个进程轮询。先在插件中点击「停止托管」，已有登录态时跳过 `login`。将 `DemoBot` 换成实际名称，或省略 `--bot DemoBot` 沿用已保存的目标。

```sh
node bin/wx-bridge.mjs login
node bin/wx-bridge.mjs run --bot DemoBot
```

终端不便扫码时，可以打开 `~/.my-wechat-bridge/login-qr.png`。CLI 生成的 PNG 和 SVG 在 POSIX 系统上权限为 `0600`，登录流程结束或执行 `logout` 时自动清理。

按 Ctrl+C 停止 CLI，或停止对应的常驻服务。回到插件后按需点击「刷新状态」和「启动托管」。只有在需要解除绑定时，才在停止轮询后执行 `node bin/wx-bridge.mjs logout` 清除本地凭据。

## 权限与隐私

- 清单声明的 Orca 权限只有 `storage:own`。插件以 `trusted-worker` 运行，Node.js 进程拥有当前系统用户的文件和网络访问权限，也能调用本机 Orca CLI。
- 微信消息会进入选定会话，可能由该 Bot 配置的模型服务和工具处理。请只选择可信的 Bot。
- `state.json` 以明文保存凭据、消息游标、会话上下文和路由。在支持 POSIX 权限的系统上，数据目录权限为 `0700`，状态文件为 `0600`。请勿分享状态文件、登录二维码、验证码、终端记录或会话截图。
- 接收的图片保存在 `inbox/`，清除凭据后仍会保留。Bot 回复中的 `[WX_IMAGE:/path/image.png]` 或指向本地图片的 Markdown 链接可能触发文件上传至微信。

## 能力边界

仅处理绑定账号的消息，只能切换到未暂停的本地 Bot。不支持多人分发，也不提供语音识别。微信会话过期后需要重新扫码登录。

## 本地检查

```sh
orca plugin types .
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect .
```

## 协议、许可与免责声明

WeChat Relay 使用腾讯 iLink Bot 协议，按 [MIT 许可证](LICENSE) 开源。本项目由社区独立维护，与 Orca、腾讯及微信团队无隶属关系，服务可用性取决于上游接口和账号状态。
