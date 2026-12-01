import type { DevToolsChildProcessTerminalSession } from '@vitejs/devtools-kit'
import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { defineRpcFunction } from '@vitejs/devtools-kit'
import { resolveTaskSelector, resolveVpExecutable } from '../tasks'

function outputTail(output: string) {
  return stripVTControlCharacters(output).trimEnd().split(/\r\n|\r|\n/).slice(-20).join('\n')
}

const runTask = defineRpcFunction({
  name: 'vite-task:run-task',
  type: 'action',
  setup(ctx) {
    const active = new Map<string, Promise<string>>()
    return {
      async handler({ task }: { task: string }) {
        const selector = await resolveTaskSelector(ctx.workspaceRoot, task)
        const { executable } = resolveVpExecutable(ctx.workspaceRoot)
        const existing = active.get(task)
        if (existing)
          return { sessionId: await existing }

        const run = ctx.terminals.startChildProcess({
          command: executable,
          args: ['run', ...selector],
          cwd: ctx.workspaceRoot,
        }, { id: `vite-task:run:${randomUUID()}`, title: `Vite Task: ${task}`, icon: 'ph:terminal-window-duotone', restartable: false }).then((session) => {
          session.getResult().then(clear, clear)
          return session.id
        })
        function clear() {
          if (active.get(task) === run)
            active.delete(task)
        }
        active.set(task, run)
        run.catch(clear)
        return { sessionId: await run }
      },
    }
  },
})

const waitTaskRun = defineRpcFunction({
  name: 'vite-task:wait-task-run',
  type: 'action',
  setup: ctx => ({
    async handler({ sessionId }: { sessionId: string }): Promise<{ exitCode: number | null, output?: string, reason?: 'stopped' | 'session-not-found' }> {
      const session = ctx.terminals.sessions.get(sessionId) as DevToolsChildProcessTerminalSession | undefined
      if (!sessionId.startsWith('vite-task:run:') || session?.type !== 'child-process')
        return { exitCode: null, reason: 'session-not-found' }
      try {
        const handle = session.getResult()
        const { exitCode, stdout, stderr } = await handle
        if (exitCode === undefined && handle.killed)
          return { exitCode: null, reason: 'stopped' }
        if (exitCode === 0)
          return { exitCode }
        return { exitCode: exitCode ?? null, output: outputTail(session.buffer?.join('') || [stdout, stderr].filter(Boolean).join('\n')) }
      }
      catch (error) {
        return { exitCode: null, output: outputTail(session.buffer?.join('') || String(error)) }
      }
    },
  }),
})

export const runTaskFunctions = [runTask, waitTaskRun] as const
