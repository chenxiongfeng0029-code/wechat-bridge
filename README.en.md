# WeChat Relay

[English](README.en.md) | [简体中文](README.md)

Chat with a local Orca Bot from WeChat, or have a script send reports and charts straight to your WeChat account.

![WeChat Relay](docs/images/cover.png)

## Features

- **Two-way messaging.** Send text, images and existing voice transcripts. The bridge splits long replies and can send local images back to WeChat.
- **Automatic chat sync.** Receive desktop questions followed by the Bot’s final replies in WeChat. When a background agent or task wakes the Bot, only its final report is sent.
- **Bot and chat selection.** Switch destinations from the Orca sidebar or WeChat. The bridge remembers your last selection.
- **Proactive messages.** Send text, the contents of a UTF-8 file or an image from the command line, including from an existing scheduled job.
- **Local operation.** The bridge connects directly to Tencent’s iLink Bot service without a relay server or third-party npm runtime dependencies.

| Connected panel | QR sign-in | CLI push |
| --- | --- | --- |
| ![Connected panel](docs/images/screenshot-connected-light.png) | ![QR sign-in](docs/images/screenshot-qr-light.png) | ![CLI push](docs/images/screenshot-dark-cli.png) |

## Quick start

You need Orca 1.4.248 or later, a working local Orca CLI and at least one active local Bot with an open chat.

### 1. Orca Plugin Center

Go to **Settings → Plugins** and search for `WeChat Relay` or `微信`. Review the publisher and access request, then install and enable the plugin. Click **WeChat** in the bottom status bar to open the panel.

### 2. Install from GitHub

If the catalog has not picked up the latest version, run this command.

```sh
orca plugin install chenxiongfeng0029-code/wechat-bridge
```

Review the publisher, source and requested access. If you trust the plugin, run the approval command with the fingerprint Orca returns.

### Pair your account

1. Click **WeChat** in the status bar or run **WeChat Relay: Open Panel** from the command palette. Both use the local Orca CLI (`orca plugin open`). You can also open the right sidebar directly.
2. Check the Bot and chat under **消息路由**. On first use, the plugin picks the first active local Bot with an open chat, preferring Home.
3. Click **扫码登录** and scan with WeChat. If the text QR code is hard to scan, choose **保存高清二维码** to save a high-resolution PNG or **打开官方扫码链接** to open the official link. Delete any saved copy after use. Confirm on your phone or enter the numeric code when prompted.
4. Polling starts automatically after pairing. Send `/status` in WeChat to check the destination. Send a message, then try **发到微信** in the panel.

### Automatic chat sync

Starting with v0.5.0, sync runs by default while the plugin or `wx-bridge.mjs run` is active. After pairing, send a WeChat message such as `/status` to establish the delivery context. Desktop questions appear with a `[桌面]` prefix once the turn finishes, followed by the answer. The bridge skips commentary before tool calls, internal mail headers and silent `NO_REPLY` turns.

First startup and chat switches skip existing history. A turn already in progress syncs when it finishes. The bridge does not echo WeChat questions back to the phone and sends each reply once. Choose a chat whose content and local images you are comfortable sending to the paired WeChat account.

## WeChat commands

| Command | Action |
| --- | --- |
| `/help` | Show built-in commands |
| `/status` | Check the connection and current destination |
| `/bots` | List Bots by number and flag the current, paused and remote Bots |
| `/use <number or name>` | Switch to an active local Bot, preferring Home |
| `/chats` | List open chats for the current Bot |
| `/chat <number>` | Switch to a chat by its number in the list |

For example, send `/bots`, then `/use 2` to select the second Bot. Send `/chats` again for the new Bot, then `/chat 1` to open its first chat.

## Standalone CLI and proactive messages

Run these commands from the root of a [source checkout](https://github.com/chenxiongfeng0029-code/wechat-bridge) with Node.js 22.6+ and type stripping enabled by the launcher.

### Send a one-off message

While the bridge is running, send a message from the paired WeChat account to establish the conversation context. Each command below runs independently without starting another poller. Replace the example paths with your own.

```sh
node bin/wx-bridge.mjs status
node bin/wx-bridge.mjs send "Your report is ready"
node bin/wx-bridge.mjs send --file ./report.txt
node bin/wx-bridge.mjs send-image ./chart.png "Weekly trends"
```

`send --file` sends the file contents as text. If the context token is missing, make sure polling is active, send another message from WeChat and retry.

### Receive messages with the CLI

The shared `bridge.lock` allows one poller at a time. Stop polling in the plugin first. Skip `login` if already paired. Replace `DemoBot` with a local Bot name, or omit `--bot DemoBot` to reuse the saved destination.

```sh
node bin/wx-bridge.mjs login
node bin/wx-bridge.mjs run --bot DemoBot
```

During CLI sign-in, open `~/.my-wechat-bridge/login-qr.png` if the terminal code is hard to scan. The CLI writes the PNG and SVG with mode `0600` on POSIX systems and removes both when sign-in ends or you run `logout`.

To switch back, press Ctrl+C in the CLI or stop its background service. Refresh the panel if needed and start polling there. To unpair, stop polling and run `node bin/wx-bridge.mjs logout` to clear local credentials.

## Permissions and privacy

- The only declared Orca capability is `storage:own`. The plugin runs as a `trusted-worker`. Its Node.js process can access files and the network with your operating system account’s permissions and invoke the local Orca CLI.
- Messages enter the selected chat and may be processed by the Bot’s configured model providers and tools. Choose a Bot you trust.
- `state.json` stores credentials, the message cursor, conversation context and routing in plaintext. On POSIX systems, the data directory uses mode `0700` and the state file uses `0600`. Keep the file, sign-in QR codes, verification codes, terminal logs and chat screenshots private.
- Received images remain in `inbox/` after you clear credentials. Bot replies containing `[WX_IMAGE:/path/image.png]` or Markdown links to local images can trigger uploads to WeChat.

## Limitations

The bridge accepts messages only from the paired account and routes them to active local Bots. It does not broadcast to multiple users or transcribe audio. If the WeChat session expires, scan a new QR code to sign in again.

## Local checks

```sh
orca plugin types .
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect .
```

## Protocol, license and disclaimer

WeChat Relay uses Tencent’s iLink Bot protocol and is released under the [MIT License](LICENSE). This independent community project is unaffiliated with Orca, Tencent and the WeChat team. Availability depends on upstream services and your account status.
