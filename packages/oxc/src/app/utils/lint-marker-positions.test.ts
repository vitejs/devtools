import type { FileData, Message } from '../../types'
import { expect, it } from 'vitest'
import { getLintDisplayLines, locateByteOffsets } from './lint-marker-positions'

it.each([
  ['LF', '\n'],
  ['CRLF', '\r\n'],
  ['CR', '\r'],
])('displays each saved diagnostic label on its own line with %s endings', (_, newline) => {
  const openingLine = 'function café() {'
  const source = ['// example', openingLine, ''].join(newline)
  const encoder = new TextEncoder()
  const opened = {
    label: 'Opened here',
    span: {
      line: 2,
      column: 18,
      length: 1,
      offset: encoder.encode(source).length - newline.length - 1,
    },
  }
  const missing = {
    label: '`}` expected',
    span: { line: 3, column: 1, length: 0, offset: encoder.encode(source).length },
  }
  const message: Message = {
    message: 'Expected `}` but found `EOF`',
    filename: 'example.js',
    severity: 'error',
    code: '',
    url: '',
    help: '',
    causes: [],
    related: [],
    labels: [missing, opened],
  }
  const file: FileData = {
    filename: message.filename,
    source,
    lines: [{ line: 3, messages: [message] }],
  }

  expect(getLintDisplayLines(file)).toEqual([
    { line: 2, code: openingLine, markers: [{ label: opened, message }] },
    { line: 3, code: '', markers: [{ label: missing, message }] },
  ])
  expect(file.lines).toEqual([{ line: 3, messages: [message] }])
  expect(message.labels).toEqual([missing, opened])
})

it('locates both ends of a byte range across highlighted tokens', () => {
  const tokens = ['\t"🧪汉字é"', '; ', 'café', '()']
  // The prefix takes 17 bytes. The five bytes of café occupy four UTF-16 units.
  const points = locateByteOffsets(
    tokens.join(''),
    tokens.map(token => token.length),
    [22, 17, 6, 17, 24],
  )
  expect(points.get(6)).toEqual({ token: 0, offset: 4 })
  expect(points.get(17)).toEqual({ token: 1, offset: 2 })
  expect(points.get(22)).toEqual({ token: 2, offset: 4 })
  expect(points.get(24)).toEqual({ token: 3, offset: 2 })
})

it('keeps a byte-order mark and clips a span to the displayed line', () => {
  const points = locateByteOffsets('\uFEFFabc', [4], [2, 3, 4, 99])
  expect(points.get(2)).toEqual({ token: 0, offset: 0 })
  expect(points.get(3)).toEqual({ token: 0, offset: 1 })
  expect(points.get(4)).toEqual({ token: 0, offset: 2 })
  expect(points.get(99)).toEqual({ token: 0, offset: 4 })
})

it('uses the saved byte offsets when a NUL is absent from the rendered text', () => {
  const points = locateByteOffsets('/*a\0b*/ debugger;', [6, 1, 8, 1], [8, 17])
  expect(points.get(8)).toEqual({ token: 1, offset: 1 })
  expect(points.get(17)).toEqual({ token: 3, offset: 1 })
})
