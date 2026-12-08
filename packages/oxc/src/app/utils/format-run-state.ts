import { ref } from 'vue'

export interface DismissedFormatError {
  id: number
  write: boolean
  message: string
}

export interface CompletedFormatRun {
  id: number
  write: boolean
}

export function createFormatRunStore() {
  let nextRunId = 0
  const dismissedErrors = ref<DismissedFormatError[]>([])
  const lastCompleted = ref<CompletedFormatRun | null>(null)

  function nextId() {
    return ++nextRunId
  }

  function recordDismissedError(id: number, write: boolean, message: string) {
    if (dismissedErrors.value.some(item => item.id === id)) return
    dismissedErrors.value = [...dismissedErrors.value, { id, write, message }]
  }

  function dismissError(id: number) {
    dismissedErrors.value = dismissedErrors.value.filter(item => item.id !== id)
  }

  function recordCompleted(id: number, write: boolean) {
    lastCompleted.value = { id, write }
  }

  return {
    dismissedErrors,
    lastCompleted,
    nextId,
    recordDismissedError,
    dismissError,
    recordCompleted,
  }
}

export const formatRunStore = createFormatRunStore()

const OXFMT_ERROR_PREFIX = 'Failed to run Oxfmt: '

export function formatOxfmtErrorOutput(message: string) {
  const detail = message.startsWith(OXFMT_ERROR_PREFIX)
    ? message.slice(OXFMT_ERROR_PREFIX.length).trim()
    : message.trim()
  return {
    detail: detail || message,
    multiline: detail.includes('\n'),
  }
}
