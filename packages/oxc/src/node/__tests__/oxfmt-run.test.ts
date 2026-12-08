import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { x } from 'tinyexec'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getOxfmtFormatCommand,
  getOxfmtRunError,
  listOxfmtFormatResults,
  oxfmtRun,
  parseOxfmtFormatOutput,
  saveOxfmtFormatResult,
} from '../rpc/functions/oxfmt-run'

vi.mock('tinyexec', () => ({ x: vi.fn<typeof x>() }))

const fixtures: string[] = []

async function createFixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'oxfmt-run-'))
  fixtures.push(cwd)
  return cwd
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('getOxfmtFormatCommand', () => {
  it('uses Vite+ when available and Oxfmt otherwise', () => {
    expect(getOxfmtFormatCommand(false, true)).toEqual({
      command: 'vp',
      args: ['fmt', '--check'],
    })
    expect(getOxfmtFormatCommand(true, false)).toEqual({
      command: 'oxfmt',
      args: ['--write'],
    })
  })

  it('returns Oxfmt diagnostics without whitespace', () => {
    expect(getOxfmtRunError('  Invalid config.\n', 2, 'error')).toBe('Invalid config.')
    expect(getOxfmtRunError(' \n', 0, 'clean')).toBeUndefined()
  })

  it('persists each parsed check under its timestamp directory', async () => {
    const cwd = await createFixture()
    await writeFile(join(cwd, '.gitignore'), '')
    const log = parseOxfmtFormatOutput(
      'Checking formatting...\n\nAll matched files use the correct format.\nFinished in 113ms on 11 files using 8 threads.',
    )!

    await saveOxfmtFormatResult(cwd, log)

    await expect(listOxfmtFormatResults(cwd)).resolves.toMatchObject([
      { mode: 'check', status: 'clean', summary: { durationMs: 113 } },
    ])
  })
})

describe('parseOxfmtFormatOutput', () => {
  it('persists write results and uses the exit code for their status', async () => {
    const cwd = await createFixture()
    await writeFile(join(cwd, '.gitignore'), '')
    const stdout = 'src/main.ts (0.5ms)\nFinished in 2ms on 1 files using 8 threads.'
    const log = parseOxfmtFormatOutput(stdout, 'write', 0)
    expect(log).toMatchObject({
      mode: 'write',
      status: 'clean',
      files: [{ path: 'src/main.ts', durationMs: 0.5 }],
    })
    expect(parseOxfmtFormatOutput(stdout, 'write', 1).status).toBe('error')
    await saveOxfmtFormatResult(cwd, log)
    await expect(listOxfmtFormatResults(cwd)).resolves.toMatchObject([log])
  })

  it('treats legacy logs as checks and sorts their files by duration', async () => {
    const cwd = await createFixture()
    const dir = join(cwd, '.devtools-oxc', 'fmt', '1')
    await mkdir(dir, { recursive: true })
    const { mode: _mode, ...legacy } = parseOxfmtFormatOutput('')
    await writeFile(
      join(dir, 'log.json'),
      JSON.stringify({
        timestamp: 1,
        ...legacy,
        files: [
          { path: 'eslint.config.js', durationMs: 1 },
          { path: 'index.html', durationMs: 115 },
          { path: 'vite.config.js', durationMs: 2 },
        ],
      }),
    )
    await expect(listOxfmtFormatResults(cwd)).resolves.toMatchObject([
      {
        mode: 'check',
        files: [
          { path: 'index.html', durationMs: 115 },
          { path: 'vite.config.js', durationMs: 2 },
          { path: 'eslint.config.js', durationMs: 1 },
        ],
      },
    ])
  })

  it('parses files and summary when formatting is needed', () => {
    expect(
      parseOxfmtFormatOutput(`Checking formatting...
index.html (103ms)
src/main.js (200ms)
Format issues found in above 2 files. Run without \`--check\` to fix.
Finished in 113ms on 11 files using 8 threads.`),
    ).toEqual({
      mode: 'check',
      status: 'issues',
      files: [
        { path: 'src/main.js', durationMs: 200 },
        { path: 'index.html', durationMs: 103 },
      ],
      summary: { durationMs: 113, fileCount: 11, threadCount: 8 },
      stdout: `Checking formatting...
index.html (103ms)
src/main.js (200ms)
Format issues found in above 2 files. Run without \`--check\` to fix.
Finished in 113ms on 11 files using 8 threads.`,
    })
  })

  it('records failed checks even when Oxfmt does not print a summary', () => {
    expect(
      parseOxfmtFormatOutput(
        'Checking formatting...\n\nAll matched files use the correct format.\nFinished in 113ms on 11 files using 8 threads.',
      ),
    ).toMatchObject({ status: 'clean', files: [] })
    expect(parseOxfmtFormatOutput('Oxfmt failed to load config.')).toMatchObject({
      status: 'error',
      summary: { durationMs: 0, fileCount: 0, threadCount: 0 },
    })
  })
})

describe('oxfmtRun', () => {
  const notice =
    'No config found, using defaults. Please add a config file or try `oxfmt --init` if needed.'
  const clean =
    'All matched files use the correct format.\nFinished in 3ms on 1 files using 8 threads.'
  const issues =
    'sample.js (1ms)\nFormat issues found in above 1 files. Run without `--check` to fix.\nFinished in 3ms on 1 files using 8 threads.'

  it.each([false, true])(
    'saves a successful run despite stderr notices (write=%s)',
    async write => {
      const cwd = await createFixture()
      vi.mocked(x).mockResolvedValue({ exitCode: 0, stdout: clean, stderr: notice })
      const { handler } = oxfmtRun.setup!({ cwd } as any)

      await expect(handler({ write })).resolves.toEqual({ exitCode: 0 })
      await expect(listOxfmtFormatResults(cwd)).resolves.toMatchObject([
        { mode: write ? 'write' : 'check', status: 'clean', summary: { fileCount: 1 } },
      ])
    },
  )

  it('saves check findings with exit code 1 despite stderr notices', async () => {
    const cwd = await createFixture()
    vi.mocked(x).mockResolvedValue({ exitCode: 1, stdout: issues, stderr: notice })
    const { handler } = oxfmtRun.setup!({ cwd } as any)

    await expect(handler({ write: false })).resolves.toEqual({ exitCode: 1 })
    await expect(listOxfmtFormatResults(cwd)).resolves.toMatchObject([
      { mode: 'check', status: 'issues', files: [{ path: 'sample.js' }] },
    ])
  })

  it.each([
    {
      write: true,
      exitCode: undefined,
      stdout: '',
      stderr: '',
      reason: 'Command exited with code unknown.',
    },
    { write: false, exitCode: 2, stdout: '', stderr: 'Invalid config.', reason: 'Invalid config.' },
    {
      write: true,
      exitCode: 1,
      stdout: issues,
      stderr: 'Cannot write file.',
      reason: 'Cannot write file.',
    },
    { write: false, exitCode: 1, stdout: '', stderr: '', reason: 'Command exited with code 1.' },
    {
      write: false,
      exitCode: 2,
      stdout: issues,
      stderr: '',
      reason: 'Command exited with code 2.',
    },
  ])(
    'returns diagnostics for execution failures: $write/$exitCode/$reason',
    async ({ write, reason, ...result }) => {
      const cwd = await createFixture()
      vi.mocked(x).mockResolvedValue(result)
      const { handler } = oxfmtRun.setup!({ cwd } as any)

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await expect(handler({ write })).resolves.toEqual({
          exitCode: result.exitCode,
          error: expect.stringContaining(reason),
        })
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[OXDT0007]'))
        await expect(listOxfmtFormatResults(cwd)).resolves.toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    },
  )

  it('returns a diagnostic when the formatter cannot start', async () => {
    const cwd = await createFixture()
    const startupError = new Error('spawn oxfmt ENOENT')
    vi.mocked(x).mockRejectedValue(startupError)
    const { handler } = oxfmtRun.setup!({ cwd } as any)

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(handler({ write: false })).resolves.toMatchObject({
        error: expect.stringContaining('spawn oxfmt ENOENT'),
      })
      expect(errorSpy).toHaveBeenCalledWith(
        '%s',
        expect.stringContaining('[OXDT0007]'),
        startupError,
      )
      await expect(listOxfmtFormatResults(cwd)).resolves.toEqual([])
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('rejects a history save failure after a successful write', async () => {
    const cwd = await createFixture()
    await writeFile(join(cwd, '.devtools-oxc'), 'This file blocks the history directory.')
    vi.mocked(x).mockResolvedValue({ exitCode: 0, stdout: clean, stderr: '' })
    const { handler } = oxfmtRun.setup!({ cwd } as any)

    await expect(handler({ write: true })).rejects.toMatchObject({
      name: 'OXDT0007',
      cause: expect.any(Error),
    })
  })

  it('serializes overlapping runs and keeps history timestamps distinct', async () => {
    const cwd = await createFixture()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    let calls = 0
    vi.mocked(x).mockImplementation((() => {
      calls++
      if (calls === 1) {
        return firstGate.then(() => ({ exitCode: 1, stdout: issues, stderr: '' }))
      }
      return Promise.resolve({ exitCode: 0, stdout: clean, stderr: '' })
    }) as any)

    const { handler } = oxfmtRun.setup!({ cwd } as any)
    const firstRun = handler({ write: false })
    const secondRun = handler({ write: true })

    await vi.waitFor(() => expect(vi.mocked(x)).toHaveBeenCalledTimes(1))
    expect(calls).toBe(1)

    releaseFirst()
    await expect(Promise.all([firstRun, secondRun])).resolves.toEqual([
      { exitCode: 1 },
      { exitCode: 0 },
    ])
    expect(calls).toBe(2)

    const saved = await listOxfmtFormatResults(cwd)
    expect(saved).toHaveLength(2)
    expect(new Set(saved.map(item => item.timestamp)).size).toBe(2)
    expect(saved.map(item => ({ mode: item.mode, status: item.status }))).toEqual([
      { mode: 'write', status: 'clean' },
      { mode: 'check', status: 'issues' },
    ])
  })

  it('continues processing the queue after a history save failure', async () => {
    const cwd = await createFixture()
    const blockerPath = join(cwd, '.devtools-oxc')
    await writeFile(blockerPath, 'This file blocks the history directory.')
    vi.mocked(x).mockResolvedValue({ exitCode: 0, stdout: clean, stderr: '' })

    const { handler } = oxfmtRun.setup!({ cwd } as any)
    await expect(handler({ write: true })).rejects.toMatchObject({ name: 'OXDT0007' })

    await rm(blockerPath)
    await expect(handler({ write: false })).resolves.toEqual({ exitCode: 0 })
    await expect(listOxfmtFormatResults(cwd)).resolves.toMatchObject([
      { mode: 'check', status: 'clean' },
    ])
  })
})
