import { isVitePlusInstalled } from '@vitejs/devtools-kit/node'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { Diagnostic } from 'nostics'
import { resolve } from 'pathe'
import { x } from 'tinyexec'
import { diagnostics } from '../../diagnostics'
import { ensureOxcGitignored } from '../../utils/oxlint'
import { defineOxcRpc } from '../_define'
import { isGitDirty } from './oxfmt-setup'

type OxfmtCommand = { command: string; args: string[] }

export type OxfmtFormatLog = {
  mode: 'check' | 'write'
  status: 'clean' | 'issues' | 'error'
  files: { path: string; durationMs: number }[]
  summary: { durationMs: number; fileCount: number; threadCount: number }
  stdout: string
}

export type OxfmtFormatResult = OxfmtFormatLog & { timestamp: number }

let lastTimestamp = 0

export async function saveOxfmtFormatResult(root: string, log: OxfmtFormatLog) {
  const timestamp = Math.max(Date.now(), lastTimestamp + 1)
  lastTimestamp = timestamp
  const dir = resolve(root, '.devtools-oxc', 'fmt', String(timestamp))
  await ensureOxcGitignored(root)
  await mkdir(dir, { recursive: true })
  await writeFile(resolve(dir, 'log.json'), JSON.stringify({ timestamp, ...log }, null, 2), 'utf-8')
}

export async function listOxfmtFormatResults(root: string): Promise<OxfmtFormatResult[]> {
  const dir = resolve(root, '.devtools-oxc', 'fmt')
  if (!existsSync(dir)) return []

  const results = await Promise.all(
    (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
      .sort((a, b) => Number(b.name) - Number(a.name))
      .map(async entry => {
        try {
          const result = JSON.parse(
            await readFile(resolve(dir, entry.name, 'log.json'), 'utf-8'),
          ) as OxfmtFormatResult
          result.mode ??= 'check'
          result.files.sort((a, b) => b.durationMs - a.durationMs)
          return result
        } catch {
          return null
        }
      }),
  )
  return results.filter(result => result !== null)
}

export function parseOxfmtFormatOutput(
  stdout: string,
  mode: OxfmtFormatLog['mode'] = 'check',
  exitCode = 0,
): OxfmtFormatLog {
  const status =
    mode === 'write'
      ? exitCode === 0
        ? 'clean'
        : 'error'
      : stdout.includes('All matched files use the correct format.')
        ? 'clean'
        : /Format issues found in above \d+ files\./.test(stdout)
          ? 'issues'
          : 'error'
  const summary = stdout.match(/Finished in (\d+(?:\.\d+)?)ms on (\d+) files using (\d+) threads\./)

  return {
    mode,
    status,
    files: [...stdout.matchAll(/^(.+) \((\d+(?:\.\d+)?)ms\)$/gm)]
      .map(([, path, durationMs]) => ({ path: path!, durationMs: Number(durationMs) }))
      .sort((a, b) => b.durationMs - a.durationMs),
    summary: {
      durationMs: Number(summary?.[1] ?? 0),
      fileCount: Number(summary?.[2] ?? 0),
      threadCount: Number(summary?.[3] ?? 0),
    },
    stdout,
  }
}

export function getOxfmtFormatCommand(write: boolean, vitePlus: boolean): OxfmtCommand {
  const option = write ? '--write' : '--check'
  if (vitePlus) return { command: 'vp', args: ['fmt', option] }
  return { command: 'oxfmt', args: [option] }
}

export function getOxfmtRunError(
  stderr: string,
  exitCode: number | undefined,
  status: OxfmtFormatLog['status'],
) {
  // Check mode uses exit code 1 for formatting findings, which are saved results.
  if (exitCode === 0 || (exitCode === 1 && status === 'issues')) return undefined
  return stderr.trim() || `Command exited with code ${exitCode ?? 'unknown'}.`
}

async function getPreview(root: string, write: boolean) {
  const command = getOxfmtFormatCommand(write, isVitePlusInstalled(root))
  return {
    command: [command.command, ...command.args].join(' '),
    gitDirty: write && (await isGitDirty(root)),
  }
}

export const oxfmtFormatPreview = defineOxcRpc({
  name: 'devtools-oxc:oxfmt-format-preview',
  type: 'query',
  jsonSerializable: true,
  setup: context => ({
    handler: ({ write }: { write: boolean }) => getPreview(context.cwd, write),
  }),
})

function toOxfmtRunDiagnostic(error: unknown, method?: 'error') {
  if (error instanceof Diagnostic) return error
  return diagnostics.OXDT0007(
    {
      reason: error instanceof Error ? error.message : String(error),
      cause: error,
    },
    method ? { method } : undefined,
  )
}

async function executeOxfmtRun(
  root: string,
  write: boolean,
): Promise<{ exitCode: number | undefined; error?: string }> {
  let exitCode: number | undefined
  let log: OxfmtFormatLog
  try {
    const command = getOxfmtFormatCommand(write, isVitePlusInstalled(root))
    const result = await x(command.command, command.args, {
      nodeOptions: { cwd: root, env: { FORCE_COLOR: '0', NO_COLOR: '1' } },
    })
    exitCode = result.exitCode
    log = parseOxfmtFormatOutput(result.stdout, write ? 'write' : 'check', exitCode)
    const reason = getOxfmtRunError(result.stderr, exitCode, log.status)
    if (reason) {
      return { exitCode, error: diagnostics.OXDT0007({ reason }, { method: 'error' }).message }
    }
  } catch (error) {
    return { exitCode, error: toOxfmtRunDiagnostic(error, 'error').message }
  }

  try {
    await saveOxfmtFormatResult(root, log)
  } catch (error) {
    throw toOxfmtRunDiagnostic(error)
  }
  return { exitCode }
}

export const oxfmtRun = defineOxcRpc({
  name: 'devtools-oxc:run-format',
  type: 'action',
  jsonSerializable: true,
  setup: context => {
    let queue: Promise<unknown> = Promise.resolve()
    return {
      handler: ({ write }: { write: boolean }) => {
        const run = queue.then(
          () => executeOxfmtRun(context.cwd, write),
          () => executeOxfmtRun(context.cwd, write),
        )
        queue = run.catch(() => {})
        return run
      },
    }
  },
})
