import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  CHANNEL_VERSION,
  DEFAULT_CDN_BASE_URL,
  IlinkClient,
  QrLoginSession,
  UPLOAD_MEDIA_TYPE,
  aesEcbPaddedSize,
  buildBaseInfo,
  buildBotApiHeaders,
  buildQrFetchHeaders,
  buildQrStatusHeaders,
  decryptAesEcb,
  detectImageExtension,
  encryptAesEcb,
  extractInboundMessage,
  maskId,
  parseAesKeyBase64,
  parseInboundImageAesKey,
  parseJsonLosslessInt64,
  sanitizeError,
  splitMessageText,
  validateCdnUrl,
  validateIlinkBaseUrl,
  validateRedirectHost,
  type IlinkCredentials
} from './core/ilink'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

test('enforces official HTTPS domain whitelist for baseurl and redirect_host', () => {
  assert.equal(
    validateIlinkBaseUrl('https://ilinkai.weixin.qq.com/'),
    'https://ilinkai.weixin.qq.com'
  )
  assert.equal(validateRedirectHost('sz.ilinkai.weixin.qq.com'), 'https://sz.ilinkai.weixin.qq.com')
  assert.equal(validateRedirectHost('api.qq.com'), 'https://api.qq.com')

  assert.throws(() => validateIlinkBaseUrl('http://ilinkai.weixin.qq.com'))
  assert.throws(() => validateIlinkBaseUrl('https://evil.example.com'))
  assert.throws(() => validateIlinkBaseUrl('https://ilinkai.weixin.qq.com.evil.com'))
  assert.throws(() => validateIlinkBaseUrl('https://user:pass@api.qq.com'))
  assert.throws(() => validateRedirectHost('evil.com/path'))
  assert.throws(() => validateRedirectHost('ilinkai.weixin.qq.com@evil.com'))
})

test('builds protocol-compliant headers and base_info', () => {
  const baseInfo = buildBaseInfo()
  assert.equal(baseInfo.channel_version, CHANNEL_VERSION)
  assert.ok(baseInfo.channel_version.startsWith('3.'))
  assert.equal(baseInfo.bot_agent, 'Orca')

  const qrFetch = buildQrFetchHeaders()
  assert.equal(qrFetch['iLink-App-Id'], 'bot')
  assert.equal(qrFetch['iLink-App-ClientVersion'], '196609')
  assert.equal(qrFetch.AuthorizationType, 'ilink_bot_token')
  assert.ok(qrFetch['X-WECHAT-UIN'].length > 0)
  assert.equal('Authorization' in qrFetch, false)

  const qrStatus = buildQrStatusHeaders()
  assert.deepEqual(Object.keys(qrStatus).sort(), ['iLink-App-ClientVersion', 'iLink-App-Id'])

  const botHeaders = buildBotApiHeaders('secret_tok_123')
  assert.equal(botHeaders.Authorization, 'Bearer secret_tok_123')
  assert.equal(botHeaders.AuthorizationType, 'ilink_bot_token')
  assert.equal(botHeaders['iLink-App-ClientVersion'], '196609')
})

test('parses uint64 message_id/msg_id/seq losslessly without corrupting strings', () => {
  const raw =
    '{"ret":0,"msgs":[{"seq":18446744073709551615,"message_id":9007199254740993,"message_type":1,' +
    '"item_list":[{"type":1,"msg_id":9007199254740995,"text_item":{"text":"say \\"message_id\\": 12345678901234567890"}}]}]}'

  const parsed = parseJsonLosslessInt64<{
    ret: number
    msgs: Array<{
      seq: string
      message_id: string
      message_type: number
      item_list: Array<{ msg_id: string; text_item: { text: string } }>
    }>
  }>(raw)

  assert.equal(parsed.ret, 0)
  assert.equal(parsed.msgs[0].seq, '18446744073709551615')
  assert.equal(parsed.msgs[0].message_id, '9007199254740993')
  assert.equal(parsed.msgs[0].message_type, 1)
  assert.equal(parsed.msgs[0].item_list[0].msg_id, '9007199254740995')
  assert.equal(parsed.msgs[0].item_list[0].text_item.text, 'say "message_id": 12345678901234567890')
})

test('splits long text cleanly across paragraphs, newlines, and emoji boundaries', () => {
  const para1 = '第一段。'.repeat(120)
  const para2 = '第二段。'.repeat(120)
  const chunks = splitMessageText(`${para1}\n\n${para2}`, 600)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0], para1)
  assert.equal(chunks[1], para2)

  const emojiRun = '😀'.repeat(50)
  const emojiChunks = splitMessageText(emojiRun, 20)
  assert.equal(emojiChunks.length, 3)
  assert.equal(emojiChunks.join(''), emojiRun)
})

test('filters inbound messages strictly to owner text and voice transcripts', () => {
  const allowFrom = 'demo_owner_1'

  assert.equal(
    extractInboundMessage({ message_type: 2, from_user_id: allowFrom }, allowFrom).kind,
    'ignore'
  )
  assert.equal(
    extractInboundMessage(
      {
        message_type: 1,
        from_user_id: 'demo_stranger',
        item_list: [{ type: 1, text_item: { text: 'hi' } }]
      },
      allowFrom
    ).kind,
    'ignore'
  )

  const textMsg = extractInboundMessage(
    {
      message_type: 1,
      message_id: '9007199254740999',
      from_user_id: allowFrom,
      context_token: 'ctx_abc',
      item_list: [
        { type: 1, text_item: { text: '你好' } },
        { type: 3, voice_item: { text: '帮我查一下' } }
      ]
    },
    allowFrom
  )
  assert.equal(textMsg.kind, 'text')
  if (textMsg.kind === 'text') {
    assert.equal(textMsg.dedupId, '9007199254740999')
    assert.equal(textMsg.text, '你好\n帮我查一下')
    assert.equal(textMsg.contextToken, 'ctx_abc')
  }

  const imgNoMedia = extractInboundMessage(
    {
      message_type: 1,
      message_id: '42',
      from_user_id: allowFrom,
      item_list: [{ type: 2, image_item: {} }]
    },
    allowFrom
  )
  assert.equal(imgNoMedia.kind, 'unsupported_media')

  const imgWithMedia = extractInboundMessage(
    {
      message_type: 1,
      message_id: '43',
      from_user_id: allowFrom,
      context_token: 'ctx_img',
      item_list: [
        {
          type: 2,
          image_item: {
            media: { encrypt_query_param: 'enc_param_1', aes_key: 'AAAAAAAAAAAAAAAAAAAAAA==' }
          }
        },
        { type: 1, text_item: { text: '看看这张图' } }
      ]
    },
    allowFrom
  )
  assert.equal(imgWithMedia.kind, 'image')
  if (imgWithMedia.kind === 'image') {
    assert.equal(imgWithMedia.images.length, 1)
    assert.equal(imgWithMedia.text, '看看这张图')
    assert.equal(imgWithMedia.contextToken, 'ctx_img')
  }
})

test('masks IDs and redacts bearer/secrets in errors', () => {
  assert.equal(maskId('demo_123456789'), 'dem***789')
  assert.equal(maskId('abc'), '***')
  const err = new Error('HTTP 401 Bearer super_secret_token_999 failed\nat stack.ts:1')
  const clean = sanitizeError(err, ['super_secret_token_999'])
  assert.equal(clean.includes('super_secret_token_999'), false)
  assert.equal(clean.includes('stack.ts'), false)
  assert.equal(sanitizeError('qrcode=demo&verify_code=000000'), 'qrcode=***&verify_code=***')
})

test('drives QR login PIN retry, redirect_host switching, and confirmation', async () => {
  const seenUrls: string[] = []
  const responses: Array<() => Response> = [
    // POST get_bot_qrcode
    () =>
      jsonResponse({
        qrcode: 'qr_1',
        qrcode_img_content: 'https://liteapp.weixin.qq.com/q/demo?qrcode=qr_1&bot_type=3'
      }),
    // poll 1 -> need_verifycode
    () => jsonResponse({ status: 'need_verifycode' }),
    // poll 2 (with wrong PIN) -> confirmed_but_need_verifycode
    () => jsonResponse({ status: 'confirmed_but_need_verifycode' }),
    // poll 3 (with right PIN) -> scaned
    () => jsonResponse({ status: 'scaned' }),
    // poll 4 (PIN must be cleared!) -> scaned_but_redirect
    () =>
      jsonResponse({ status: 'scaned_but_redirect', redirect_host: 'sz.ilinkai.weixin.qq.com' }),
    // poll 5 (on redirected host) -> confirmed
    () =>
      jsonResponse({
        status: 'confirmed',
        bot_token: 'mock_token',
        ilink_bot_id: 'demo_bot',
        baseurl: 'https://sz.ilinkai.weixin.qq.com',
        ilink_user_id: 'user_owner'
      })
  ]

  const client = new IlinkClient(async (input) => {
    seenUrls.push(String(input))
    const next = responses.shift()
    if (!next) throw new Error('Unexpected fetch')
    return next()
  })

  const pinPrompts: boolean[] = []
  let confirmed: IlinkCredentials | null = null
  let redirectedTo: string | null = null

  const session = new QrLoginSession(client, {
    onQrReady: () => {},
    onScanned: () => {},
    onNeedVerifyCode: (retry) => {
      pinPrompts.push(retry)
      queueMicrotask(() => {
        session.submitVerifyCode(retry ? '2468' : '1111')
      })
    },
    onRedirect: (url) => {
      redirectedTo = url
    },
    onConfirmed: (creds) => {
      confirmed = creds
    },
    onStopped: (reason) => {
      assert.fail(`Unexpected stop: ${reason}`)
    }
  })

  await session.run()

  assert.deepEqual(pinPrompts, [false, true])
  assert.equal(redirectedTo, 'https://sz.ilinkai.weixin.qq.com')
  assert.deepEqual(confirmed, {
    bot_token: 'mock_token',
    ilink_bot_id: 'demo_bot',
    baseurl: 'https://sz.ilinkai.weixin.qq.com',
    ilink_user_id: 'user_owner'
  })

  // Verify poll 2 sent verify_code=1111, poll 3 sent 2468, poll 4 did NOT send verify_code, poll 5 hit redirected host
  assert.ok(seenUrls[2].includes('verify_code=1111'))
  assert.ok(seenUrls[3].includes('verify_code=2468'))
  assert.equal(seenUrls[4].includes('verify_code'), false)
  assert.ok(seenUrls[5].startsWith('https://sz.ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status'))
})

test('auto-refreshes QR up to 3 times on expired and stops on 4th', async () => {
  let fetchQrCount = 0
  const client = new IlinkClient(async (input) => {
    const url = String(input)
    if (url.includes('get_bot_qrcode')) {
      fetchQrCount++
      return jsonResponse({
        qrcode: `qr_${fetchQrCount}`,
        qrcode_img_content: `https://liteapp.weixin.qq.com/q/demo?qrcode=qr_${fetchQrCount}`
      })
    }
    return jsonResponse({ status: 'expired' })
  })

  const refreshEvents: number[] = []
  let stoppedMsg = ''
  const session = new QrLoginSession(client, {
    onQrReady: (_url, refreshes) => refreshEvents.push(refreshes),
    onScanned: () => {},
    onNeedVerifyCode: () => {},
    onRedirect: () => {},
    onConfirmed: () => assert.fail('Should not confirm'),
    onStopped: (reason) => {
      stoppedMsg = reason
    }
  })

  await session.run()
  assert.deepEqual(refreshEvents, [1, 2, 3])
  assert.equal(fetchQrCount, 3)
  assert.ok(stoppedMsg.includes('过期'))
})

test('sendTextMessage chunks long text with unique client_id and checks non-zero ret', async () => {
  const sentClientIds: string[] = []
  let callIndex = 0
  const client = new IlinkClient(async (_input, init) => {
    callIndex++
    const body = JSON.parse(String(init?.body))
    sentClientIds.push(body.msg.client_id)
    return jsonResponse({ ret: callIndex === 3 ? 500 : 0 })
  })

  const creds: IlinkCredentials = {
    bot_token: 'tok',
    ilink_bot_id: 'bot',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'owner'
  }

  const res = await client.sendTextMessage(creds, {
    toUserId: 'owner',
    text: `${'甲'.repeat(1700)}\n\n${'乙'.repeat(1700)}`,
    contextToken: 'ctx_1'
  })
  assert.equal(res.chunksSent, 2)
  assert.equal(sentClientIds.length, 2)
  assert.notEqual(sentClientIds[0], sentClientIds[1])

  await assert.rejects(
    () => client.sendTextMessage(creds, { toUserId: 'owner', text: 'fail' }),
    /ret=500/
  )
})

test('AES-128-ECB round-trip, padded size, dual aes_key encodings, and image magic bytes', () => {
  const key = crypto.randomBytes(16)
  const keyHex = key.toString('hex')
  const sample = Buffer.from('hello wechat official cdn image payload! 测试中文', 'utf8')

  const encrypted = encryptAesEcb(sample, key)
  assert.equal(encrypted.length, aesEcbPaddedSize(sample.length))
  assert.equal(aesEcbPaddedSize(0), 16)
  assert.equal(aesEcbPaddedSize(15), 16)
  assert.equal(aesEcbPaddedSize(16), 32)
  assert.equal(aesEcbPaddedSize(17), 32)

  const decrypted = decryptAesEcb(encrypted, key)
  assert.deepEqual(decrypted, sample)

  // Encoding 1: base64(16 raw bytes)
  const b64Raw = key.toString('base64')
  assert.deepEqual(parseAesKeyBase64(b64Raw), key)

  // Encoding 2: base64(32-char ASCII hex)
  const b64Hex = Buffer.from(keyHex, 'ascii').toString('base64')
  assert.deepEqual(parseAesKeyBase64(b64Hex), key)

  // Priority: image_item.aeskey (hex) wins over media.aes_key
  const otherKey = crypto.randomBytes(16)
  assert.deepEqual(
    parseInboundImageAesKey({
      aeskey: keyHex,
      media: { aes_key: otherKey.toString('base64') }
    }),
    key
  )
  // Fallback to media.aes_key (both raw and hex-in-base64)
  assert.deepEqual(parseInboundImageAesKey({ media: { aes_key: b64Raw } }), key)
  assert.deepEqual(parseInboundImageAesKey({ media: { aes_key: b64Hex } }), key)
  // Plaintext when neither present
  assert.equal(parseInboundImageAesKey({ media: { encrypt_query_param: 'p' } }), null)

  // Magic byte detection
  assert.equal(detectImageExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), '.png')
  assert.equal(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), '.jpg')
  assert.equal(detectImageExtension(Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), '.gif')
  assert.equal(detectImageExtension(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')), '.webp')
  assert.equal(detectImageExtension(Buffer.from([0x00, 0x01, 0x02, 0x03])), '.jpg')

  // CDN URL whitelist
  assert.equal(
    validateCdnUrl(`${DEFAULT_CDN_BASE_URL}/download?encrypted_query_param=abc`),
    `${DEFAULT_CDN_BASE_URL}/download?encrypted_query_param=abc`
  )
  assert.throws(() => validateCdnUrl('http://novac2c.cdn.weixin.qq.com/c2c/download'))
  assert.throws(() => validateCdnUrl('https://evil.example.com/c2c/download'))
  assert.throws(() => validateCdnUrl('https://user:pass@novac2c.cdn.weixin.qq.com/c2c/download'))
})

test('downloadInboundImage decrypts CDN payload and enforces whitelist and size limit', async () => {
  const key = crypto.randomBytes(16)
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    Buffer.from('fake-png-data')
  ])
  const cipherBytes = encryptAesEcb(pngBytes, key)

  const seenUrls: string[] = []
  const client = new IlinkClient(async (input) => {
    seenUrls.push(String(input))
    return new Response(new Uint8Array(cipherBytes), { status: 200 })
  })

  // Case 1: full_url + base64(hex32) media.aes_key
  const res1 = await client.downloadInboundImage({
    media: {
      full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=direct_1',
      aes_key: Buffer.from(key.toString('hex'), 'ascii').toString('base64')
    }
  })
  assert.equal(res1.ext, '.png')
  assert.deepEqual(res1.buffer, pngBytes)
  assert.equal(
    seenUrls[0],
    'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=direct_1'
  )

  // Case 2: fallback encrypt_query_param + image_item.aeskey (hex)
  const res2 = await client.downloadInboundImage({
    aeskey: key.toString('hex'),
    media: { encrypt_query_param: 'param/with+chars' }
  })
  assert.equal(res2.ext, '.png')
  assert.deepEqual(res2.buffer, pngBytes)
  assert.equal(
    seenUrls[1],
    `${DEFAULT_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent('param/with+chars')}`
  )

  // Case 3: SSRF rejection on untrusted full_url
  await assert.rejects(
    () =>
      client.downloadInboundImage({
        media: { full_url: 'https://attacker.invalid/secret.png' }
      }),
    /Untrusted CDN URL/
  )

  // Case 4: maxBytes enforcement
  await assert.rejects(
    () =>
      client.downloadInboundImage(
        {
          aeskey: key.toString('hex'),
          media: { encrypt_query_param: 'too_big' }
        },
        { maxBytes: 8 }
      ),
    /maximum size/
  )
})

test('uploadAndSendImage runs getuploadurl -> CDN POST (with 500 retry) -> sendmessage', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-bridge-img-up-'))
  const imgFile = path.join(tmpDir, 'chart.png')
  const originalPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('chart-pixel-payload-1234567890')
  ])
  fs.writeFileSync(imgFile, originalPng)

  const bodies: { upload?: Record<string, unknown>; send?: Record<string, unknown> } = {}
  let cdnUploadAttempts = 0
  let uploadedCiphertext: Buffer | null = null

  const client = new IlinkClient(async (input, init) => {
    const url = String(input)
    if (url.endsWith('/ilink/bot/getuploadurl')) {
      bodies.upload = JSON.parse(String(init?.body)) as Record<string, unknown>
      return jsonResponse({
        ret: 0,
        upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?token=up_123'
      })
    }
    if (url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload')) {
      cdnUploadAttempts++
      if (cdnUploadAttempts === 1) {
        return new Response('temporary error', { status: 502 })
      }
      uploadedCiphertext = Buffer.from(init?.body as Uint8Array)
      return new Response('', {
        status: 200,
        headers: { 'x-encrypted-param': 'dl_param_from_cdn_999' }
      })
    }
    if (url.endsWith('/ilink/bot/sendmessage')) {
      bodies.send = JSON.parse(String(init?.body)) as Record<string, unknown>
      return jsonResponse({ ret: 0 })
    }
    throw new Error(`Unexpected URL: ${url}`)
  })

  const creds: IlinkCredentials = {
    bot_token: 'tok_up',
    ilink_bot_id: 'bot_up',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'owner_up'
  }

  try {
    const info = await client.uploadAndSendImage(creds, {
      toUserId: 'owner_up',
      filePath: imgFile,
      contextToken: 'ctx_up_1'
    })

    assert.equal(cdnUploadAttempts, 2) // retried 502 once and succeeded
    const { upload: getUploadReqBody, send: sendMessageBody } = bodies
    assert.ok(getUploadReqBody)
    assert.equal(getUploadReqBody.media_type, UPLOAD_MEDIA_TYPE.IMAGE)
    assert.equal(getUploadReqBody.no_need_thumb, true)
    assert.equal(getUploadReqBody.rawsize, originalPng.length)
    assert.equal(getUploadReqBody.filesize, aesEcbPaddedSize(originalPng.length))
    assert.equal(
      getUploadReqBody.rawfilemd5,
      crypto.createHash('md5').update(originalPng).digest('hex')
    )
    assert.equal(getUploadReqBody.aeskey, info.aeskeyHex)

    // Verify uploaded CDN ciphertext decrypts back to the exact original image
    assert.ok(uploadedCiphertext)
    const decrypted = decryptAesEcb(uploadedCiphertext, Buffer.from(info.aeskeyHex, 'hex'))
    assert.deepEqual(decrypted, originalPng)

    // Verify sendmessage payload matches official image_item schema (single item_list element)
    assert.ok(sendMessageBody)
    const msg = sendMessageBody.msg as {
      to_user_id: string
      context_token: string
      item_list: Array<{
        type: number
        image_item: {
          media: { encrypt_query_param: string; aes_key: string; encrypt_type: number }
          mid_size: number
        }
      }>
    }
    assert.equal(msg.to_user_id, 'owner_up')
    assert.equal(msg.context_token, 'ctx_up_1')
    assert.equal(msg.item_list.length, 1)
    assert.equal(msg.item_list[0].type, 2)
    assert.equal(msg.item_list[0].image_item.media.encrypt_query_param, 'dl_param_from_cdn_999')
    assert.equal(
      msg.item_list[0].image_item.media.aes_key,
      Buffer.from(info.aeskeyHex, 'utf8').toString('base64')
    )
    assert.equal(msg.item_list[0].image_item.media.encrypt_type, 1)
    assert.equal(msg.item_list[0].image_item.mid_size, aesEcbPaddedSize(originalPng.length))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('rejects an untrusted login link before QR rendering', async () => {
  const client = new IlinkClient(async () =>
    jsonResponse({
      qrcode: 'demo',
      qrcode_img_content: 'https://example.invalid/login'
    })
  )
  await assert.rejects(() => client.fetchBotQrCode(), /Untrusted QR URL/)
})
