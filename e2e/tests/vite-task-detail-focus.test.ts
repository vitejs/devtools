import type { Browser, Frame, Locator, Page } from 'playwright-core'
import type { ViteDevServer } from 'vite'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DevTools } from '@vitejs/devtools'
import { createServer } from 'vite'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { launchBrowser, newPage } from '../src/harness'

const playground = fileURLToPath(new URL('../../playgrounds/vite-task/', import.meta.url))
const appBuild = 'packages/app#build'
const clientToken = randomUUID()
let browser: Browser
let server: ViteDevServer
let page: Page
let frame: Frame

beforeAll(async () => {
  vi.stubEnv('DEVFRAME_DISABLE_INSTANCE_REGISTRY', '1')
  server = await createServer({
    root: playground,
    configFile: false,
    devtools: false,
    logLevel: 'warn',
    plugins: [DevTools({
      cwd: playground,
      clientAuthTokens: [clientToken],
      builtinDevTools: {
        inspect: false,
        messages: false,
        terminals: false,
        integrations: { rolldown: false, vite: false, vitest: false, oxc: false },
      },
    })],
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  browser = await launchBrowser()
})

beforeEach(async () => {
  page = await newPage(browser)
  page.setDefaultTimeout(10_000)
  const origin = new URL(server.resolvedUrls!.local[0]!).origin
  // A fresh browser context uses a token trusted only by this fixture.
  await page.addInitScript(({ origin, token }) => {
    if (location.origin === origin)
      localStorage.setItem('__DEVFRAME_CONNECTION_AUTH_TOKEN__', token)
  }, { origin, token: clientToken })
  await page.goto(`${origin}/__devtools/`)
  await page.getByRole('button', { name: 'Vite+', exact: true }).click()
  await page.getByRole('button', { name: 'Vite Task', exact: true }).click()
  await page.frameLocator('iframe[src*="/__devtools-vite-task/"]').getByTitle(appBuild, { exact: true }).waitFor()
  frame = page.frame({ url: '**/__devtools-vite-task/**' })!
})

afterEach(async () => {
  await page?.close()
})

afterAll(async () => {
  await browser?.close()
  await server?.close()
  vi.unstubAllEnvs()
})

function isFocused(locator: Locator) {
  // The iframe can keep an activeElement after focus has moved to the host.
  return locator.evaluate(el => el.matches(':focus') && document.hasFocus())
}

it.each(['List', 'Graph'])('cycles focus in %s details and returns to the task on close', async (view) => {
  if (view === 'Graph')
    await frame.getByRole('button', { name: 'Graph', exact: true }).click()
  const opener = frame.getByTitle(appBuild, { exact: true })
  await opener.press('Enter')
  const dialog = frame.getByRole('dialog')
  await expect.poll(() => isFocused(dialog.getByRole('heading', { level: 2 }))).toBe(true)

  await page.keyboard.press('Tab')
  expect(await dialog.evaluate(el => el.contains(document.activeElement) && document.hasFocus())).toBe(true)
  // Dependencies has a stable first and last control even while the plan loads.
  await dialog.getByRole('button', { name: 'Dependencies', exact: true }).press('Enter')
  const close = dialog.getByRole('button', { name: 'Close', exact: true })
  const last = dialog.getByRole('group', { name: 'Task dependencies' }).getByRole('button').last()
  await close.focus()
  await page.keyboard.press('Shift+Tab')
  await expect.poll(() => isFocused(last)).toBe(true)
  await page.keyboard.press('Tab')
  await expect.poll(() => isFocused(close)).toBe(true)
  await page.keyboard.press(view === 'List' ? 'Escape' : 'Enter')
  await expect.poll(() => isFocused(opener)).toBe(true)
  expect(await dialog.count()).toBe(0)
})

it('keeps focus on the relation trigger when Escape interrupts the popup opening', async () => {
  await frame.getByTitle(appBuild, { exact: true }).press('Enter')
  const dialog = frame.getByRole('dialog', { name: appBuild, exact: true })
  const trigger = dialog.getByRole('button', { name: '2 dependencies' })
  await trigger.focus()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  await page.keyboard.press('Enter')

  // Stop at the first visible frame so Escape precedes any later animation callbacks.
  const popup = dialog.locator('.v-popper__popper--shown')
  await expect.poll(async () => {
    await page.clock.runFor(16)
    return popup.count()
  }).toBe(1)
  await page.keyboard.press('Escape')
  await page.clock.runFor(500)
  expect(await popup.count()).toBe(0)
  expect(await isFocused(trigger)).toBe(true)
})

it('uses the relation popup with the keyboard and returns to the original task after navigation', async () => {
  const opener = frame.getByTitle(appBuild, { exact: true })
  await opener.press('Enter')
  const dialog = frame.getByRole('dialog')
  const trigger = dialog.getByRole('button', { name: '2 dependencies' })
  const popup = dialog.locator('.v-popper__popper--shown')
  const dependency = popup.getByRole('button', { name: 'packages/cli#build', exact: true })

  async function focusDependency() {
    await page.keyboard.press('Enter')
    // Floating Vue moves focus after its opening transition.
    await expect.poll(() => popup.evaluate(el => el.matches(':focus-within') && document.hasFocus())).toBe(true)
    if (!await isFocused(dependency))
      await page.keyboard.press('Tab')
    await expect.poll(() => isFocused(dependency)).toBe(true)
  }

  await trigger.focus()
  await focusDependency()
  await page.keyboard.press('Escape')
  await dependency.waitFor({ state: 'hidden' })
  await expect.poll(() => isFocused(trigger)).toBe(true)
  await focusDependency()
  await page.keyboard.press('Enter')
  const heading = dialog.getByRole('heading', { level: 2 })
  await heading.getByTitle('packages/cli#build', { exact: true }).waitFor()
  await expect.poll(() => isFocused(heading)).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(() => isFocused(opener)).toBe(true)
})

it('returns to Search when a deep-linked task has no opener', async () => {
  const route = new URL(frame.url())
  route.searchParams.set('task', appBuild)
  await frame.goto(route.href)
  const dialog = frame.getByRole('dialog')
  await expect.poll(() => isFocused(dialog.getByRole('heading', { level: 2 }))).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(() => isFocused(frame.getByPlaceholder('Search'))).toBe(true)
})

it('returns focus to the clicked task when the backdrop is clicked', async () => {
  const opener = frame.getByTitle(appBuild, { exact: true })
  await opener.click()
  const dialog = frame.getByRole('dialog')
  await dialog.click({ position: { x: 1, y: 1 } })
  await expect.poll(() => isFocused(opener)).toBe(true)
  expect(await dialog.count()).toBe(0)
})
