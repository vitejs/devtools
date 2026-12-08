import type { ViteDevServer } from 'vite'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { normalizeDevToolsConfig } from '../config'
import { DevToolsServer } from '../plugins/server'

describe('devToolsServer under a Vite base', () => {
  let server: ViteDevServer
  let root: string
  let origin: string

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'devtools-base-')))
    vi.stubEnv('DEVFRAME_INSTANCES_DIR', join(root, 'instances'))
    server = await createServer({
      configFile: false,
      root,
      base: '/foo/',
      logLevel: 'silent',
      devtools: false,
      plugins: [DevToolsServer({}, normalizeDevToolsConfig({}, 'localhost'))],
      server: { host: '127.0.0.1', port: 0 },
    })
    await server.listen()
    origin = new URL(server.resolvedUrls!.local[0]!).origin
  })

  afterAll(async () => {
    await server?.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  async function probe(path: string): Promise<{ status: number, type: string | null, location: string | null }> {
    const response = await fetch(`${origin}${path}`, { redirect: 'manual' })
    await response.body?.cancel()
    return { status: response.status, type: response.headers.get('content-type'), location: response.headers.get('location') }
  }

  it.each([
    { input: '/foo/__devtools/embedded.js', expected: { status: 200, type: 'text/javascript; charset=utf-8', location: null } },
    { input: '/foo/__devtools/__connection.json', expected: { status: 200, type: 'application/json;charset=UTF-8', location: null } },
    { input: '/foo/__devtools', expected: { status: 302, type: null, location: '__devtools/' } },
    { input: '/foo/__devtools?x=1', expected: { status: 302, type: null, location: '__devtools/?x=1' } },
    { input: '/__devtools/embedded.js', expected: { status: 200, type: 'text/javascript; charset=utf-8', location: null } },
    { input: '/__devtools', expected: { status: 302, type: null, location: '__devtools/' } },
  ])('answers $input', async ({ input, expected }) => {
    expect(await probe(input)).toEqual(expected)
  })

  it('leaves sibling paths under base to Vite', async () => {
    expect((await probe('/foo/__devtools-other/')).type).not.toBe('text/javascript; charset=utf-8')
  })

  it('advertises client-facing HTTP paths under base', async () => {
    const meta = await (await fetch(`${origin}/foo/__devtools/__connection.json`)).json()
    expect({
      websocket: meta.websocket,
      sse: meta.sse,
      clientModuleResolution: meta.configs.dock.clientModuleResolution,
    }).toMatchInlineSnapshot(`
      {
        "clientModuleResolution": "/foo/@id/{specifier}",
        "sse": {
          "path": "/__devtools/__sse",
        },
        "websocket": {
          "path": "/__devtools/__ws",
        },
      }
    `)
  })
})
