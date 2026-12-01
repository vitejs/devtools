import type { ViteDevToolsNodeContext } from '@vitejs/devtools-kit'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isVitePlusVersionSupported } from '../../shared/version'
import { runTaskFunctions } from '../rpc/run-task'
import { loadRunPlan, loadTaskGraph } from '../tasks'

const command = vi.hoisted(() => vi.fn<(executable: string, args: string[]) => Promise<{ stdout: string }>>())
vi.mock('tinyexec', () => ({ x: command }))

let workspaceRoot: string
let graph: Record<string, unknown>
let plan: Record<string, unknown>

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'vite-task-test-'))
  const bin = join(workspaceRoot, 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, process.platform === 'win32' ? 'vp.cmd' : 'vp'), '')
  const header = { $schema: 'file:///schema.json', version: 1, workspaceRoot }
  graph = {
    ...header,
    packages: { '.': {}, 'packages/lib': { name: '@test/lib' }, 'apps/site': {} },
    tasks: {
      'build': { name: 'build', package: '.', command: 'build' },
      'packages/lib#lint': { name: 'lint', package: 'packages/lib', command: 'lint' },
      'apps/site#test': { name: 'test', package: 'apps/site', command: 'test' },
    },
  }
  plan = { ...header, plan: {} }
  command.mockReset().mockImplementation(async (_, args) => ({
    stdout: args[0] === '--version' ? 'vp v1.6.0' : JSON.stringify(args.includes('--dry-run') ? plan : graph),
  }))
})

afterEach(() => rmSync(workspaceRoot, { recursive: true, force: true }))

it('loads independent plans with the CLI selector for each task', async () => {
  await loadTaskGraph(workspaceRoot)
  const plans = await Promise.all(['build', 'packages/lib#lint', 'apps/site#test'].map(task =>
    loadRunPlan(workspaceRoot, { task, verbose: true })))
  expect(plans).toEqual([plan, plan, plan])
  expect(command.mock.calls.map(([, args]) => args)).toEqual([
    ['--version'],
    ['run', '--json'],
    ['run', '--dry-run', '--json', '-vv', 'build'],
    ['run', '--dry-run', '--json', '-vv', '@test/lib#lint'],
    ['run', '--dry-run', '--json', '-vv', '--filter', './apps/site', '--fail-if-no-match', 'test'],
  ])
})

it.each(['', '  ', '--help', 'unknown'])('rejects task %j before running a dry run', async (task) => {
  await expect(loadRunPlan(workspaceRoot, { task, verbose: false })).rejects.toMatchObject({ name: 'VTKDT0005' })
  expect(command.mock.calls.map(([, args]) => args)).toEqual(task === 'unknown' ? [['--version'], ['run', '--json']] : [])
})

it.each([{ version: 2 }, { tasks: null }, { packages: [] }])('rejects an unsupported graph with %o', async (fields) => {
  Object.assign(graph, fields)
  await expect(loadTaskGraph(workspaceRoot)).rejects.toMatchObject({ name: 'VTKDT0004' })
})

it('rejects a dry run without a plan object', async () => {
  delete plan.plan
  await expect(loadRunPlan(workspaceRoot, { task: 'build', verbose: false })).rejects.toMatchObject({ name: 'VTKDT0004' })
})

it.each([
  ['1.5.9', false],
  ['1.6.0-rc', false],
  ['1.6.0', true],
  ['1.6.1-rc', true],
] as const)('checks the minimum version for %s', (version, supported) => {
  expect(isVitePlusVersionSupported(version)).toBe(supported)
})

async function setupRun(startChildProcess: ReturnType<typeof vi.fn>) {
  const ctx = { workspaceRoot, terminals: { startChildProcess } } as unknown as ViteDevToolsNodeContext
  return (await runTaskFunctions[0].setup!(ctx)).handler!
}

it('starts one session for concurrent requests for the same task', async () => {
  await loadTaskGraph(workspaceRoot)
  const started = Promise.withResolvers<{ id: string, getResult: () => Promise<void> }>()
  const startChildProcess = vi.fn().mockReturnValue(started.promise)
  const run = await setupRun(startChildProcess)
  const task = { task: 'apps/site#test' }
  const requests = Promise.all([run(task), run(task)])
  await vi.waitFor(() => expect(startChildProcess).toHaveBeenCalled())
  started.resolve({ id: 'first', getResult: () => Promise.withResolvers<void>().promise })
  expect(await requests).toEqual([{ sessionId: 'first' }, { sessionId: 'first' }])
  expect(startChildProcess).toHaveBeenCalledTimes(1)
  expect(startChildProcess.mock.calls[0]?.[0]).toEqual({
    command: join(workspaceRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'vp.cmd' : 'vp'),
    args: ['run', '--filter', './apps/site', '--fail-if-no-match', 'test'],
    cwd: workspaceRoot,
  })
})

it('starts another session after the task finishes', async () => {
  const finished = Promise.withResolvers<void>()
  const startChildProcess = vi.fn()
    .mockResolvedValueOnce({ id: 'first', getResult: () => finished.promise })
    .mockResolvedValueOnce({ id: 'second', getResult: () => Promise.resolve() })
  const run = await setupRun(startChildProcess)
  const task = { task: 'build' }
  expect(await run(task)).toEqual({ sessionId: 'first' })
  finished.resolve()
  expect(await run(task)).toEqual({ sessionId: 'second' })
})

it('retries after a session fails to start', async () => {
  const error = new Error('Failed to start')
  const startChildProcess = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce({ id: 'retry', getResult: () => Promise.resolve() })
  const run = await setupRun(startChildProcess)
  const task = { task: 'build' }
  await expect(run(task)).rejects.toBe(error)
  expect(await run(task)).toEqual({ sessionId: 'retry' })
})

it('returns the last 20 output lines after a nonzero exit', async () => {
  const sessionId = 'vite-task:run:test'
  const lines = Array.from({ length: 25 }, (_, i) => `line ${i}`)
  const session = { type: 'child-process', getResult: async () => ({ exitCode: 2, stdout: '', stderr: `\u001B[31m${lines.join('\n')}\u001B[0m` }) }
  const ctx = { terminals: { sessions: new Map([[sessionId, session]]) } } as unknown as ViteDevToolsNodeContext
  const wait = (await runTaskFunctions[1].setup!(ctx)).handler!
  await expect(wait({ sessionId })).resolves.toEqual({ exitCode: 2, output: lines.slice(-20).join('\n') })
})

it('reports a task stopped while waiting for its process', async () => {
  const sessionId = 'vite-task:run:test'
  const result = Promise.withResolvers<{ exitCode: undefined, stdout: string, stderr: string }>()
  const handle = Object.assign(result.promise, { killed: false })
  const session = {
    type: 'child-process',
    getResult: () => handle,
    async terminate() {
      handle.killed = true
      result.resolve({ exitCode: undefined, stdout: '', stderr: '' })
    },
  }
  const ctx = { terminals: { sessions: new Map([[sessionId, session]]) } } as unknown as ViteDevToolsNodeContext
  const wait = (await runTaskFunctions[1].setup!(ctx)).handler!
  const waiting = wait({ sessionId })
  await session.terminate()
  await expect(waiting).resolves.toEqual({ exitCode: null, reason: 'stopped' })
})

it('reports an unknown task run session', async () => {
  const ctx = { terminals: { sessions: new Map() } } as unknown as ViteDevToolsNodeContext
  const wait = (await runTaskFunctions[1].setup!(ctx)).handler!
  await expect(wait({ sessionId: 'vite-task:run:missing' })).resolves.toEqual({ exitCode: null, reason: 'session-not-found' })
})

it('reports a missing vp executable before starting a known task', async () => {
  await loadTaskGraph(workspaceRoot)
  const executable = join(workspaceRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'vp.cmd' : 'vp')
  rmSync(executable)
  const terminals = { sessions: new Map(), startChildProcess: vi.fn() }
  const ctx = { workspaceRoot, terminals } as unknown as ViteDevToolsNodeContext
  const run = (await runTaskFunctions[0].setup!(ctx)).handler!
  await expect(run({ task: 'build' })).rejects.toMatchObject({ name: 'VTKDT0001', message: expect.stringContaining(executable) })
  expect(terminals.startChildProcess).not.toHaveBeenCalled()
})
