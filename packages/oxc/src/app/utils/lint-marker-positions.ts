import type { FileData, Label, Message } from '../../types'

export interface LintDisplayLine {
  line: number
  code: string
  markers: { label: Label; message: Message }[]
}

export function getLintDisplayLines({ source, lines }: FileData): LintDisplayLine[] {
  const sourceLines = source.split(/\r\n?|\n/)
  const markersByLine = new Map<number, LintDisplayLine['markers']>()

  // Saved reports group each message under its first label's line.
  for (const { line, messages } of lines) {
    if (!markersByLine.has(line)) markersByLine.set(line, [])
    for (const message of messages) {
      for (const label of message.labels ?? []) {
        const targetLine = label.span.line ?? line
        const markers = markersByLine.get(targetLine) ?? []
        markers.push({ label, message })
        markersByLine.set(targetLine, markers)
      }
    }
  }

  return [...markersByLine]
    .sort(([a], [b]) => a - b)
    .map(([line, markers]) => ({
      line,
      code: sourceLines[line - 1] ?? '',
      markers: markers.sort((a, b) => a.label.span.column - b.label.span.column),
    }))
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

// Oxlint counts UTF-8 bytes. A DOM Range counts UTF-16 units within each Shiki token.
export function locateByteOffsets(source: string, tokenLengths: number[], offsets: number[]) {
  const points = new Map<number, { token: number; offset: number }>()
  if (!tokenLengths.length) return points

  const bytes = encoder.encode(source)
  let token = 0
  let lastByte = 0
  let textOffset = 0
  for (const offset of [...new Set(offsets)].sort((a, b) => a - b)) {
    let byte = Math.max(0, Math.min(offset, bytes.length))
    // A clipped span can end inside a multibyte character.
    while (byte < bytes.length && (bytes[byte]! & 0xc0) === 0x80) byte--
    // The HTML parser drops literal NULs from Shiki's text nodes.
    textOffset += decoder.decode(bytes.subarray(lastByte, byte)).replaceAll('\0', '').length
    while (token + 1 < tokenLengths.length && textOffset > tokenLengths[token]!) {
      textOffset -= tokenLengths[token++]!
    }
    points.set(offset, { token, offset: Math.min(textOffset, tokenLengths[token]!) })
    lastByte = byte
  }
  return points
}

export function measureLintMarkers(block: HTMLElement, source: string, labels: Label[]) {
  const positions = new Map<Label, { left: number; width: number }>()
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  if (!nodes.length) return positions

  const points = locateByteOffsets(
    source,
    nodes.map(node => node.length),
    labels.flatMap(({ span }) => [span.column - 1, span.column - 1 + span.length]),
  )
  const origin = block.getBoundingClientRect().left
  const range = block.ownerDocument.createRange()
  for (const label of labels) {
    const byte = label.span.column - 1
    const start = points.get(byte)!
    const end = points.get(byte + label.span.length)!
    range.setStart(nodes[start.token]!, start.offset)
    range.setEnd(nodes[end.token]!, end.offset)
    const rect = range.getBoundingClientRect()
    positions.set(label, { left: rect.left - origin, width: rect.width })
  }
  return positions
}
