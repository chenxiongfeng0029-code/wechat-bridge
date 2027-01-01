import { assert, test } from 'orca/testing'
import { generateQrCode, renderQrSvg, renderQrSvgDataUri, renderQrUnicode } from './core/qr'

function assertFinderAt(
  modules: readonly (readonly boolean[])[],
  topRow: number,
  topCol: number
): void {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const expected =
        r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)
      assert.equal(
        modules[topRow + r][topCol + c],
        expected,
        `Finder mismatch at (${topRow + r}, ${topCol + c})`
      )
    }
  }
}

test('generates valid QR matrix dimensions, finder patterns, timing, and dark module', () => {
  const url = 'https://liteapp.weixin.qq.com/q/demo?qrcode=demo&label=local-rendering-test&bot_type=3'
  const qr = generateQrCode(url, 'M')

  assert.equal(qr.size, 17 + 4 * qr.version)
  assert.equal(qr.modules.length, qr.size)
  for (const row of qr.modules) {
    assert.equal(row.length, qr.size)
  }

  // Three 7x7 finder patterns
  assertFinderAt(qr.modules, 0, 0)
  assertFinderAt(qr.modules, 0, qr.size - 7)
  assertFinderAt(qr.modules, qr.size - 7, 0)

  // Fixed dark module at (size - 8, 8)
  assert.equal(qr.modules[qr.size - 8][8], true)

  // Timing patterns along row 6 and col 6 between finders
  for (let i = 8; i < qr.size - 8; i++) {
    assert.equal(qr.modules[6][i], i % 2 === 0)
    assert.equal(qr.modules[i][6], i % 2 === 0)
  }
})

test('supports short, standard weixin, and long V7+ URLs deterministically', () => {
  const shortUrl = 'https://ilinkai.weixin.qq.com/a'
  const mediumUrl =
    'https://liteapp.weixin.qq.com/q/demo?qrcode=demo&label=local-rendering-test&bot_type=3'
  const longUrl =
    'https://liteapp.weixin.qq.com/q/demo?qrcode=demo&label=local-rendering-test&bot_type=3&padding=example-value-used-only-to-test-long-qr-urls'

  const q1 = generateQrCode(shortUrl, 'M')
  const q2 = generateQrCode(mediumUrl, 'M')
  const q3 = generateQrCode(longUrl, 'M')
  const q2Again = generateQrCode(mediumUrl, 'M')

  assert.ok(q1.version >= 2 && q1.version < q2.version)
  assert.ok(q2.version >= 4 && q2.version <= 6)
  assert.ok(q3.version >= 7, `Expected V7+ for long URL, got V${q3.version}`)
  assert.deepEqual(q2, q2Again)
})

test('renders clean SVG data URI and compact Unicode half-block matrix', () => {
  const url = 'https://liteapp.weixin.qq.com/q/demo?qrcode=demo&label=local-rendering-test&bot_type=3'
  const qr = generateQrCode(url, 'L')

  const svg = renderQrSvg(qr, { quietZone: 4, moduleSize: 5 })
  assert.ok(svg.startsWith('<svg '))
  assert.ok(svg.endsWith('</svg>'))

  const uri = renderQrSvgDataUri(qr)
  assert.ok(uri.startsWith('data:image/svg+xml;charset=utf-8,'))

  const lightArt = renderQrUnicode(qr, { quietZone: 2, invert: false })
  const darkArt = renderQrUnicode(qr, { quietZone: 2, invert: true })
  const lines = lightArt.split('\n')
  assert.equal(lines.length, Math.ceil((qr.size + 4) / 2))
  for (const line of lines) {
    assert.equal(Array.from(line).length, qr.size + 4)
    assert.match(line, /^[█▀▄ ]+$/)
  }
  assert.notEqual(lightArt, darkArt)
})

test('rejects empty or oversized payloads', () => {
  assert.throws(() => generateQrCode('', 'M'))
  assert.throws(() => generateQrCode('x'.repeat(400), 'M'))
})
