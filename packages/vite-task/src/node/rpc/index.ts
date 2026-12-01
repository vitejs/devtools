import type { RpcDefinitionsToFunctions } from '@vitejs/devtools-kit'
import type { DevframeNodeContext } from 'devframe/types'
import type { GetPlanOptions, GraphTask, TaskSource } from '../../shared/types'
import { isDeepStrictEqual } from 'node:util'
import { createDefineWrapperWithContext, getRpcHandler } from 'devframe/rpc'
import { diagnostics } from '../diagnostics'
import { findTaskSource, readTaskManifest } from '../task-source'
import { getIndexedTask, loadRunPlan, loadTaskGraph } from '../tasks'

// Bind defineRpcFunction to the portable context, as in the Oxc integration.
const defineRpcFunction = createDefineWrapperWithContext<DevframeNodeContext>()

function handleVersionError(error: unknown) {
  // RPC error serialization drops the diagnostic code.
  if (error instanceof Error && error.name === 'VTKDT0002')
    return 'unsupported-version' as const
  throw error
}

export const getGraph = defineRpcFunction({
  name: 'vite-task:get-graph',
  type: 'query',
  cacheable: false,
  jsonSerializable: true,
  setup: ctx => ({ handler: () => loadTaskGraph(ctx.workspaceRoot).catch(handleVersionError) }),
})

export const getPlan = defineRpcFunction({
  name: 'vite-task:get-plan',
  type: 'query',
  cacheable: false,
  jsonSerializable: true,
  setup: ctx => ({ handler: (options: GetPlanOptions) => loadRunPlan(ctx.workspaceRoot, options).catch(handleVersionError) }),
})

const sourceProblems = {
  host: {
    reason: 'This host cannot open a local editor.',
    fix: 'Use a host with a local editor action.',
  },
  manifest: {
    reason: 'Vite Task could not read package.json for the selected task.',
    fix: 'Check that package.json is readable and contains valid JSON, then refresh the task list.',
  },
  script: {
    reason: 'The selected script changed or its declaration is unavailable.',
    fix: 'Check that package.json is valid and contains the selected script, then refresh the task list.',
  },
  config: {
    reason: 'The selected task changed or its package has no unique, readable Vite configuration file.',
    fix: 'Check the configuration files in the selected package and refresh the task list.',
  },
}

async function resolveSelectedSource(ctx: DevframeNodeContext, id: string, kind: TaskSource['kind'], command: GraphTask['command']) {
  const editor = ctx.rpc.definitions.get('vite:core:open-in-editor')
  if (!editor)
    return { problem: sourceProblems.host }

  const entry = getIndexedTask(ctx.workspaceRoot, id)
  if (entry && kind !== 'unknown' && entry.task.sourceKind === kind && isDeepStrictEqual(entry.task.command, command)) {
    const manifest = await readTaskManifest(ctx.workspaceRoot, entry.packageDir)
    if (!manifest)
      return { problem: sourceProblems.manifest }
    const target = await findTaskSource(ctx.workspaceRoot, entry.packageDir, entry.task, kind, manifest)
    if (target)
      return { editor, target }
  }
  return { problem: kind === 'config' ? sourceProblems.config : sourceProblems.script }
}

export const getTaskSource = defineRpcFunction({
  name: 'vite-task:get-task-source',
  type: 'query',
  cacheable: false,
  jsonSerializable: true,
  setup: ctx => ({
    handler: async (id: string, kind: TaskSource['kind'], command: GraphTask['command']): Promise<TaskSource> => {
      if (kind === 'unknown')
        return { kind, canOpen: false }
      const { problem } = await resolveSelectedSource(ctx, id, kind, command)
      return { kind, canOpen: !problem }
    },
  }),
})

export const openTaskSource = defineRpcFunction({
  name: 'vite-task:open-task-source',
  type: 'action',
  setup: ctx => ({
    handler: async (id: string, expected: 'script' | 'config', command: GraphTask['command'], options?: { returnDiagnostic: boolean }) => {
      const { editor, target, problem } = await resolveSelectedSource(ctx, id, expected, command)
      if (problem) {
        const diagnostic = diagnostics.VTKDT0006(problem)
        // The RPC transport preserves only the message of a thrown Error.
        if (options?.returnDiagnostic)
          return { name: diagnostic.name, message: diagnostic.message, fix: problem.fix }
        throw diagnostic
      }
      const open = await getRpcHandler(editor, ctx.rpc.context)
      await open(target)
    },
  }),
})

export const rpcFunctions = [getGraph, getPlan, getTaskSource, openTaskSource] as const
export type ServerFunctions = RpcDefinitionsToFunctions<typeof rpcFunctions>

declare module 'devframe/types' {
  interface DevframeRpcServerFunctions extends ServerFunctions {}
}
