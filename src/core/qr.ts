// Pure TypeScript, zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1-10, EC L/M).

export type QrEcLevel = 'L' | 'M'

export type QrMatrix = {
  readonly version: number
  readonly size: number
  readonly ecLevel: QrEcLevel
  readonly mask: number
  /** Row-major boolean matrix: true = dark module, false = light module. */
  readonly modules: readonly (readonly boolean[])[]
}

type EcBlockSpec = readonly [
  totalCodewords: number,
  ecPerBlock: number,
  group1Blocks: number,
  group1DataCodewords: number,
  group2Blocks: number,
  group2DataCodewords: number
]

// ISO/IEC 18004 Table 9 for Versions 1..10, Levels L and M.
const EC_TABLE: Record<QrEcLevel, readonly EcBlockSpec[]> = {
  L: [
    [26, 7, 1, 19, 0, 0], // V1
    [44, 10, 1, 34, 0, 0], // V2
    [70, 15, 1, 55, 0, 0], // V3
    [100, 20, 1, 80, 0, 0], // V4
    [134, 26, 1, 108, 0, 0], // V5
    [172, 18, 2, 68, 0, 0], // V6
    [196, 20, 2, 78, 0, 0], // V7
    [242, 24, 2, 97, 0, 0], // V8
    [292, 30, 2, 116, 0, 0], // V9
    [346, 18, 2, 68, 2, 69] // V10
  ],
  M: [
    [26, 10, 1, 16, 0, 0], // V1
    [44, 16, 1, 28, 0, 0], // V2
    [70, 26, 1, 44, 0, 0], // V3
    [100, 18, 2, 32, 0, 0], // V4
    [134, 24, 2, 43, 0, 0], // V5
    [172, 16, 4, 27, 0, 0], // V6
    [196, 18, 4, 31, 0, 0], // V7
    [242, 22, 2, 38, 2, 39], // V8
    [292, 22, 3, 36, 2, 37], // V9
    [346, 26, 4, 43, 1, 44] // V10
  ]
}

// ISO/IEC 18004 Annex E alignment pattern center coordinates for Versions 1..10.
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [], // V1
  [6, 18], // V2
  [6, 22], // V3
  [6, 26], // V4
  [6, 30], // V5
  [6, 34], // V6
  [6, 22, 38], // V7
  [6, 24, 42], // V8
  [6, 26, 46], // V9
  [6, 28, 50] // V10
]

// GF(256) arithmetic with primitive polynomial 0x11D (x^8 + x^4 + x^3 + x^2 + 1).
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if ((x & 0x100) !== 0) {
      x ^= 0x11d
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor)
    }
    rem[ecCount - 1] = gfMul(gen[ecCount], factor)
  }
  return rem
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function totalDataCodewords(spec: EcBlockSpec): number {
  return spec[2] * spec[3] + spec[4] * spec[5]
}

function chooseVersion(byteLength: number, ecLevel: QrEcLevel): number {
  const specs = EC_TABLE[ecLevel]
  for (let idx = 0; idx < specs.length; idx++) {
    const version = idx + 1
    const countBits = version <= 9 ? 8 : 16
    const requiredBits = 4 + countBits + byteLength * 8
    const capacityBits = totalDataCodewords(specs[idx]) * 8
    if (requiredBits <= capacityBits) {
      return version
    }
  }
  throw new Error(`QR payload too long (${byteLength} bytes) for EC level ${ecLevel} (max V10)`)
}

function buildDataCodewords(bytes: Uint8Array, version: number, ecLevel: QrEcLevel): Uint8Array {
  const spec = EC_TABLE[ecLevel][version - 1]
  const dataCapacityBytes = totalDataCodewords(spec)
  const dataCapacityBits = dataCapacityBytes * 8
  const bits: number[] = []

  const pushBits = (value: number, width: number): void => {
    for (let i = width - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1)
    }
  }

  // Byte mode indicator = 0100
  pushBits(0b0100, 4)
  // Character count indicator: 8 bits for V1..9, 16 bits for V10..26
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const b of bytes) {
    pushBits(b, 8)
  }

  // Terminator: up to 4 zero bits
  const terminatorLen = Math.min(4, dataCapacityBits - bits.length)
  for (let i = 0; i < terminatorLen; i++) bits.push(0)

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(dataCapacityBytes)
  const filledBytes = bits.length / 8
  for (let i = 0; i < filledBytes; i++) {
    let val = 0
    for (let bit = 0; bit < 8; bit++) {
      val = (val << 1) | bits[i * 8 + bit]
    }
    out[i] = val
  }

  // Pad codewords alternating 0xEC and 0x11
  const padBytes = [0xec, 0x11]
  for (let i = filledBytes; i < dataCapacityBytes; i++) {
    out[i] = padBytes[(i - filledBytes) % 2]
  }
  return out
}

function buildFinalCodewords(data: Uint8Array, version: number, ecLevel: QrEcLevel): Uint8Array {
  const [totalCW, ecPerBlock, g1Blocks, g1DataCW, g2Blocks, g2DataCW] =
    EC_TABLE[ecLevel][version - 1]
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []

  let offset = 0
  for (let b = 0; b < g1Blocks; b++) {
    const block = data.subarray(offset, offset + g1DataCW)
    offset += g1DataCW
    dataBlocks.push(block)
    ecBlocks.push(rsComputeRemainder(block, ecPerBlock))
  }
  for (let b = 0; b < g2Blocks; b++) {
    const block = data.subarray(offset, offset + g2DataCW)
    offset += g2DataCW
    dataBlocks.push(block)
    ecBlocks.push(rsComputeRemainder(block, ecPerBlock))
  }

  const maxDataLen = Math.max(g1DataCW, g2DataCW)
  const result = new Uint8Array(totalCW)
  let pos = 0

  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        result[pos++] = block[i]
      }
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      result[pos++] = ec[i]
    }
  }
  return result
}

function createGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false))
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number
): void {
  const size = modules.length
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = row + dr
      const c = col + dc
      if (r < 0 || r >= size || c < 0 || c >= size) continue
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const dark =
        inOuter &&
        (dr === 0 ||
          dr === 6 ||
          dc === 0 ||
          dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
      modules[r][c] = dark
      isFunction[r][c] = true
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number
): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc))
      modules[centerRow + dr][centerCol + dc] = dist !== 1
      isFunction[centerRow + dr][centerCol + dc] = true
    }
  }
}

function computeFormatBits(ecLevel: QrEcLevel, mask: number): number {
  const ecIndicator = ecLevel === 'L' ? 0b01 : 0b00
  const data = (ecIndicator << 3) | (mask & 0b111)
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if (((rem >>> i) & 1) !== 0) {
      rem ^= 0x537 << (i - 10)
    }
  }
  return ((data << 10) | rem) ^ 0x5412
}

function drawFormatInfo(
  modules: boolean[][],
  isFunction: boolean[][],
  ecLevel: QrEcLevel,
  mask: number
): void {
  const size = modules.length
  const bits = computeFormatBits(ecLevel, mask)
  const bitAt = (index: number): boolean => ((bits >>> index) & 1) !== 0

  // Copy 1: around top-left finder
  const copy1Coords: readonly (readonly [number, number])[] = [
    [0, 8],
    [1, 8],
    [2, 8],
    [3, 8],
    [4, 8],
    [5, 8],
    [7, 8],
    [8, 8],
    [8, 7],
    [8, 5],
    [8, 4],
    [8, 3],
    [8, 2],
    [8, 1],
    [8, 0]
  ]
  for (let i = 0; i < 15; i++) {
    const [r, c] = copy1Coords[i]
    modules[r][c] = bitAt(i)
    isFunction[r][c] = true
  }

  // Copy 2: top-right (bits 0..7) and bottom-left (bits 8..14)
  for (let i = 0; i < 8; i++) {
    const r = 8
    const c = size - 1 - i
    modules[r][c] = bitAt(i)
    isFunction[r][c] = true
  }
  for (let i = 8; i < 15; i++) {
    const r = size - 15 + i
    const c = 8
    modules[r][c] = bitAt(i)
    isFunction[r][c] = true
  }

  // Fixed dark module
  modules[size - 8][8] = true
  isFunction[size - 8][8] = true
}

function computeVersionBits(version: number): number {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) {
    if (((rem >>> i) & 1) !== 0) {
      rem ^= 0x1f25 << (i - 12)
    }
  }
  return (version << 12) | rem
}

function drawVersionInfo(modules: boolean[][], isFunction: boolean[][], version: number): void {
  if (version < 7) return
  const size = modules.length
  const bits = computeVersionBits(version)
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) !== 0
    const a = Math.floor(i / 3)
    const b = size - 11 + (i % 3)
    modules[a][b] = dark
    isFunction[a][b] = true
    modules[b][a] = dark
    isFunction[b][a] = true
  }
}

function setupFunctionPatterns(
  version: number,
  ecLevel: QrEcLevel
): { modules: boolean[][]; isFunction: boolean[][] } {
  const size = 17 + 4 * version
  const modules = createGrid(size)
  const isFunction = createGrid(size)

  // Finder patterns + separators
  drawFinderPattern(modules, isFunction, 0, 0)
  drawFinderPattern(modules, isFunction, 0, size - 7)
  drawFinderPattern(modules, isFunction, size - 7, 0)

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version - 1]
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const isTopLeft = i === 0 && j === 0
      const isTopRight = i === 0 && j === centers.length - 1
      const isBottomLeft = i === centers.length - 1 && j === 0
      if (isTopLeft || isTopRight || isBottomLeft) continue
      drawAlignmentPattern(modules, isFunction, centers[i], centers[j])
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    if (!isFunction[6][i]) {
      modules[6][i] = i % 2 === 0
      isFunction[6][i] = true
    }
    if (!isFunction[i][6]) {
      modules[i][6] = i % 2 === 0
      isFunction[i][6] = true
    }
  }

  // Reserve format info (using mask 0 placeholder) & version info
  drawFormatInfo(modules, isFunction, ecLevel, 0)
  drawVersionInfo(modules, isFunction, version)

  return { modules, isFunction }
}

function placeDataBits(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array): void {
  const size = modules.length
  const totalBits = codewords.length * 8
  let bitIndex = 0
  let upward = true

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step
      for (let offset = 0; offset < 2; offset++) {
        const col = rightCol - offset
        if (isFunction[row][col]) continue
        let dark = false
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3]
          dark = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0
          bitIndex++
        }
        modules[row][col] = dark
      }
    }
    upward = !upward
  }
}

function maskPredicate(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0
    case 1:
      return row % 2 === 0
    case 2:
      return col % 3 === 0
    case 3:
      return (row + col) % 3 === 0
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
    default:
      return false
  }
}

function applyMask(base: boolean[][], isFunction: boolean[][], mask: number): boolean[][] {
  const size = base.length
  const out = createGrid(size)
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      out[r][c] = !isFunction[r][c] && maskPredicate(mask, r, c) ? !base[r][c] : base[r][c]
    }
  }
  return out
}

function computePenalty(modules: boolean[][]): number {
  const size = modules.length
  let penalty = 0

  // Rule 1: 5+ consecutive same-color modules in row or column
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0]
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5)
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5)
  }

  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c]
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5)
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5)
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c]
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3
      }
    }
  }

  // Rule 3: finder-like patterns 1:1:3:1:1 with 4 light modules on either side
  const matchesFinder = (line: readonly boolean[], start: number): boolean => {
    const a =
      line[start] &&
      !line[start + 1] &&
      line[start + 2] &&
      line[start + 3] &&
      line[start + 4] &&
      !line[start + 5] &&
      line[start + 6] &&
      !line[start + 7] &&
      !line[start + 8] &&
      !line[start + 9] &&
      !line[start + 10]
    const b =
      !line[start] &&
      !line[start + 1] &&
      !line[start + 2] &&
      !line[start + 3] &&
      line[start + 4] &&
      !line[start + 5] &&
      line[start + 6] &&
      line[start + 7] &&
      line[start + 8] &&
      !line[start + 9] &&
      line[start + 10]
    return a || b
  }

  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (matchesFinder(modules[r], c)) penalty += 40
    }
  }
  const colLine = new Array<boolean>(size)
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colLine[r] = modules[r][c]
    for (let r = 0; r <= size - 11; r++) {
      if (matchesFinder(colLine, r)) penalty += 40
    }
  }

  // Rule 4: balance of dark vs light modules
  let darkCount = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++
    }
  }
  const total = size * size
  const percent = (darkCount * 100) / total
  const k = Math.floor(Math.abs(percent - 50) / 5)
  penalty += k * 10

  return penalty
}

/** Generate a deterministic ISO/IEC 18004 Byte-mode QR Code matrix. */
export function generateQrCode(text: string, ecLevel: QrEcLevel = 'M'): QrMatrix {
  if (!text) {
    throw new Error('QR payload must not be empty')
  }
  const bytes = encodeUtf8(text)
  const version = chooseVersion(bytes.length, ecLevel)
  const dataCodewords = buildDataCodewords(bytes, version, ecLevel)
  const finalCodewords = buildFinalCodewords(dataCodewords, version, ecLevel)

  const { modules: baseModules, isFunction } = setupFunctionPatterns(version, ecLevel)
  placeDataBits(baseModules, isFunction, finalCodewords)

  let bestMask = 0
  let bestPenalty = Number.POSITIVE_INFINITY
  let bestModules = baseModules

  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(baseModules, isFunction, mask)
    drawFormatInfo(candidate, isFunction, ecLevel, mask)
    const score = computePenalty(candidate)
    if (score < bestPenalty) {
      bestPenalty = score
      bestMask = mask
      bestModules = candidate
    }
  }

  return {
    version,
    size: 17 + 4 * version,
    ecLevel,
    mask: bestMask,
    modules: bestModules
  }
}

export type QrSvgOptions = {
  /** Quiet zone width in modules (ISO/IEC 18004 recommends 4). */
  quietZone?: number
  /** Pixel size per module. */
  moduleSize?: number
  darkColor?: string
  lightColor?: string
}

/** Render a QR matrix as a standalone SVG markup string (zero external requests). */
export function renderQrSvg(qr: QrMatrix, options?: QrSvgOptions): string {
  const quiet = options?.quietZone ?? 4
  const scale = options?.moduleSize ?? 6
  const dark = options?.darkColor ?? '#000000'
  const light = options?.lightColor ?? '#ffffff'
  const totalModules = qr.size + quiet * 2
  const pixelSize = totalModules * scale

  const pathParts: string[] = []
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.modules[r][c]) {
        pathParts.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalModules} ${totalModules}" ` +
    `width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges">` +
    `<rect width="${totalModules}" height="${totalModules}" fill="${light}"/>` +
    `<path fill="${dark}" d="${pathParts.join('')}"/>` +
    `</svg>`
  )
}

/** Render a QR matrix as a `data:image/svg+xml;charset=utf-8,...` URI. */
export function renderQrSvgDataUri(qr: QrMatrix, options?: QrSvgOptions): string {
  const svg = renderQrSvg(qr, options)
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

export type QrUnicodeOptions = {
  /** Quiet zone in modules (default 2 for compact monospace panels). */
  quietZone?: number
  /**
   * Set true on dark UI themes (light text on dark background) so the quiet zone and light
   * modules are drawn with solid blocks and dark modules with spaces, keeping standard dark-on-light polarity.
   */
  invert?: boolean
}

/** Render a QR matrix using compact Unicode half-block characters (`█`, `▀`, `▄`, ` `). */
export function renderQrUnicode(qr: QrMatrix, options?: QrUnicodeOptions): string {
  const quiet = options?.quietZone ?? 2
  const invert = options?.invert ?? false
  const total = qr.size + quiet * 2

  const isInk = (r: number, c: number): boolean => {
    const inside = r >= quiet && r < quiet + qr.size && c >= quiet && c < quiet + qr.size
    const isDarkModule = inside ? qr.modules[r - quiet][c - quiet] : false
    return invert ? !isDarkModule : isDarkModule
  }

  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c++) {
      const top = isInk(r, c)
      const bottom = r + 1 < total ? isInk(r + 1, c) : invert
      if (top && bottom) line += '█'
      else if (top && !bottom) line += '▀'
      else if (!top && bottom) line += '▄'
      else line += ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}
