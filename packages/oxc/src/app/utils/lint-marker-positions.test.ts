import { expect, it } from 'vitest'
import { locateByteOffsets } from './lint-marker-positions'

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
