// @unocss-include

// Get the file extension
export function getFileExt(filename: string) {
  const ext = filename.split('.').pop()
  return ext ? `.${ext}` : ''
}

// Compute the height of the error markers
export function calculateErrorHeight(labelCount: number) {
  return labelCount > 0 ? labelCount * 3 * 20 + 15 : 0
}

// Process v-html input, replacing quoted content with a background-highlighted span
export function processLabelHtml(text: string) {
  if (!text) {
    return ''
  }

  // Match content between single/back quotes and replace it with a background-highlighted span
  return text.replace(
    /['`]([^'`]+)['`]/g,
    '<span class="bg-active px-1 py-0.5 rounded font-semibold">$1</span>',
  )
}
