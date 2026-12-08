import { expect, it } from 'vitest'
import { createFormatRunStore, formatOxfmtErrorOutput } from './format-run-state'

it('allocates monotonic unique run IDs', () => {
  const store = createFormatRunStore()
  expect(store.nextId()).toBe(1)
  expect(store.nextId()).toBe(2)
  expect(store.nextId()).toBe(3)
})

it('records, deduplicates, persists, and dismisses format errors', () => {
  const store = createFormatRunStore()
  const firstId = store.nextId()
  const secondId = store.nextId()

  store.recordBackgroundError(firstId, false, 'Check syntax error')
  store.recordBackgroundError(firstId, false, 'Duplicate should be ignored')
  store.recordBackgroundError(secondId, true, 'Write failed')

  expect(store.backgroundErrors.value).toEqual([
    { id: firstId, write: false, message: 'Check syntax error' },
    { id: secondId, write: true, message: 'Write failed' },
  ])

  store.dismissError(firstId)
  expect(store.backgroundErrors.value).toEqual([
    { id: secondId, write: true, message: 'Write failed' },
  ])
})

it('records the latest completed format run', () => {
  const store = createFormatRunStore()
  const runId = store.nextId()

  expect(store.lastCompleted.value).toBeNull()
  store.recordCompleted(runId, true)
  expect(store.lastCompleted.value).toEqual({ id: runId, write: true })
})

it('strips the diagnostic prefix and detects multiline Oxfmt output', () => {
  expect(
    formatOxfmtErrorOutput('Failed to run Oxfmt: × Expected `}`\n  ,-[example.js:4:1]\n  `----\n'),
  ).toEqual({
    detail: '× Expected `}`\n  ,-[example.js:4:1]\n  `----',
    multiline: true,
  })

  expect(formatOxfmtErrorOutput('Failed to run Oxfmt: spawn oxfmt ENOENT')).toEqual({
    detail: 'spawn oxfmt ENOENT',
    multiline: false,
  })

  expect(formatOxfmtErrorOutput('Oxfmt exited with code 2.')).toEqual({
    detail: 'Oxfmt exited with code 2.',
    multiline: false,
  })
})
