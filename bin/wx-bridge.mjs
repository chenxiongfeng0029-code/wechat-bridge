#!/usr/bin/env node
// Zero-build ESM launcher for my-wechat-bridge standalone CLI (Node 22 strip-types).
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const cliPath = path.resolve(__dirname, '../src/cli.ts')

const child = spawn(
  process.execPath,
  ['--no-warnings', '--experimental-strip-types', cliPath, ...process.argv.slice(2)],
  { stdio: 'inherit' }
)

const forwardSignal = (sig) => {
  if (!child.killed) {
    child.kill(sig)
  }
}

process.on('SIGINT', () => forwardSignal('SIGINT'))
process.on('SIGTERM', () => forwardSignal('SIGTERM'))

child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(1)
  }
  process.exit(code ?? 0)
})
