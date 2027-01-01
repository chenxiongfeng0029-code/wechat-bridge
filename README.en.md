# WeChat Bridge

[English](README.en.md) | [简体中文](README.md)

Chat with a local Orca Bot from WeChat, or have a script send reports and charts straight to your WeChat account.

## Features

- **Two-way messaging.** Send text, images and existing voice transcripts. The bridge splits long replies and can send local images back to WeChat.
- **Bot and chat selection.** Switch destinations from the Orca sidebar or WeChat. The bridge remembers your last selection.
- **Proactive messages.** Send text, the contents of a UTF-8 file or an image from the command line, including from an existing scheduled job.
- **Local operation.** The bridge connects directly to Tencent’s iLink Bot service without a relay server or third-party npm runtime dependencies.

## Quick start

You need Orca 1.4.248 or later, a working local Orca CLI and at least one active local Bot with an open chat.

```sh
orca plugin install chenxiongfeng0029-code/wechat-bridge
```

1. Review the publisher, source and requested access. If you trust the plugin, run the approval command with the fingerprint Orca returns.
2. Open **WeChat Bridge** in the right sidebar and check the destination under message routing. On first use, the bridge selects the first active local Bot with an open chat, preferring Home.
3. Choose **Scan to sign in**. Scan the QR code with WeChat and follow the prompts to confirm on your phone or enter the numeric code. Polling starts automatically after pairing.
4. Send `/status` in WeChat to check the selected Bot and chat. Then send a message to test the conversation, or use the panel’s push test to send a message back to WeChat.

**Upgrading from an earlier version?** The plugin ID changed to `wechat-bridge` in v0.3.1. Orca may ask for approval again. The plugin and CLI still share `~/.my-wechat-bridge/`. Keep your credentials when switching versions. If your session is valid, you can skip pairing.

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

WeChat Bridge uses Tencent’s iLink Bot protocol and is released under the [MIT License](LICENSE). This independent community project is unaffiliated with Orca, Tencent and the WeChat team. Availability depends on upstream services and your account status.
