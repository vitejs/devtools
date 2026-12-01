import type { ResolvedConfig } from 'vite'
import { DEVTOOLS_MOUNT_PATH } from '@vitejs/devtools-kit/constants'
import { describe, expect, it } from 'vitest'
import { DevToolsInjection } from '../injection'

function injectedTags(plugin = DevToolsInjection()) {
  const transform = plugin.transformIndexHtml as { handler: () => unknown }
  return transform.handler() as Array<{ tag: string, attrs: Record<string, string>, children?: string, injectTo: string }>
}

function injectedScriptFor(config: Pick<ResolvedConfig, 'command' | 'base'>, build?: Parameters<typeof DevToolsInjection>[0]): string | undefined {
  const plugin = DevToolsInjection(build)
  ;(plugin.configResolved as (config: ResolvedConfig) => void)(config as ResolvedConfig)
  return injectedTags(plugin)[0]!.children
}

describe('devToolsInjection', () => {
  it('injects an inline module that loads the hub-ui embedded bootstrap at runtime', () => {
    const tag = injectedTags()[0]!
    // Inline module (no static `src`) so Vite never pre-transforms the
    // hub-served `<base>embedded.js` through its own module pipeline.
    expect(tag.tag).toBe('script')
    expect(tag.attrs).toEqual({ type: 'module' })
    expect(tag.injectTo).toBe('body')
    expect(tag.children).toContain(`${DEVTOOLS_MOUNT_PATH}embedded.js`)
    expect(tag.children).toContain('document.body.appendChild(s)')
  })

  it.each([
    { name: 'root base', input: '/', expected: '/__devtools/embedded.js' },
    { name: 'single-segment base', input: '/foo/', expected: '/foo/__devtools/embedded.js' },
    { name: 'nested base', input: '/app/sub/', expected: '/app/sub/__devtools/embedded.js' },
  ])('loads the embedded client under the dev server base ($name)', ({ input, expected }) => {
    expect(injectedScriptFor({ command: 'serve', base: input })).toContain(JSON.stringify(expected))
  })

  it('keeps the exact root-base loader in serve mode', () => {
    expect(injectedScriptFor({ command: 'serve', base: '/' })).toMatchInlineSnapshot(`"const s = document.createElement('script'); s.type = 'module'; s.src = "/__devtools/embedded.js"; document.body.appendChild(s);"`)
  })

  it('loads the embedded client under the build base', () => {
    expect(injectedScriptFor({ command: 'build', base: '/app/sub/' }, { withApp: true, injection: true })).toContain('"/app/sub/__devtools/embedded.js"')
  })
})
