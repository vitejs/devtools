import type { RolldownChunkInfo } from '../../../shared/types'
import { describe, expect, it } from 'vitest'
import { getInitialChunkIds } from '../chunk'

describe('getInitialChunkIds', () => {
  it('follows static imports and excludes dynamic imports', () => {
    const entry = {
      chunk_id: 1,
      is_user_defined_entry: true,
      imports: [
        { chunk_id: 2, kind: 'import-statement' },
        { chunk_id: 3, kind: 'dynamic-import' },
      ],
    }
    const chunks = [
      entry,
      { chunk_id: 2, imports: [] },
      {
        chunk_id: 3,
        imports: [
          { chunk_id: 4, kind: 'import-statement' },
          { chunk_id: 5, kind: 'dynamic-import' },
        ],
      },
      { chunk_id: 4, imports: [] },
      { chunk_id: 5, imports: [] },
    ] as unknown as RolldownChunkInfo[]

    expect(getInitialChunkIds(chunks)).toEqual(new Set([1, 2]))

    entry.imports.push({ chunk_id: 5, kind: 'import-statement' })
    expect(getInitialChunkIds(chunks)).toEqual(new Set([1, 2, 5]))
  })
})
