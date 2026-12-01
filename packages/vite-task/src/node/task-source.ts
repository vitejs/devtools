import type { Node, ParseError } from 'jsonc-parser'
import type { GraphTask, TaskSource } from '../shared/types'
import { constants } from 'node:fs'
import { access, lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseTree } from 'jsonc-parser'
import { parse as parseYaml } from 'yaml'

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

interface Manifest {
  path: string
  content: string
  scripts: Map<string, Node | undefined>
}

export async function readTaskManifest(workspaceRoot: string, packageDir: string): Promise<Manifest | undefined> {
  try {
    const [root, directory] = await Promise.all([realpath(workspaceRoot), realpath(packageDir)])
    if (!isWithin(root, directory))
      return
    const file = join(directory, 'package.json')
    const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        throw error
    })
    // Vite+ treats a workspace root without a manifest as having no scripts.
    if (!entry)
      return directory === root ? { path: file, content: '', scripts: new Map() } : undefined
    const path = entry.isSymbolicLink() ? await realpath(file) : file
    if (!isWithin(root, path))
      return
    const content = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '')
    const errors: ParseError[] = []
    const tree = parseTree(content, errors, { disallowComments: true })
    if (errors.length || tree?.type !== 'object')
      return
    const sections = tree.children?.filter(property => property.children?.[0]?.value === 'scripts') ?? []
    const section = sections[0]?.children?.[1]
    if (sections.length > 1 || (section && section.type !== 'object'))
      return
    const scripts = new Map<string, Node | undefined>()
    for (const property of section?.children ?? []) {
      const name: string = property.children![0]!.value
      scripts.set(name, scripts.has(name) ? undefined : property)
    }
    return { path: join(workspaceRoot, relative(root, directory), 'package.json'), content, scripts }
  }
  catch {
    return undefined
  }
}

export function sourceKind(task: GraphTask, manifest?: Manifest): TaskSource['kind'] {
  if (!manifest)
    return 'unknown'
  if (!manifest.scripts.has(task.name))
    return 'config'
  const command = manifest.scripts.get(task.name)?.children?.[1]
  return command?.type === 'string' && command.value === task.command ? 'script' : 'unknown'
}

async function collectMemberDirs(root: string, members: unknown[]): Promise<string[]> {
  const pending: Array<{ dir: string, depth: number }> = []
  for (const member of members) {
    if (typeof member !== 'string')
      continue
    const path = member.replace(/^!+/, '')
    if ((member.length - path.length) % 2 === 1)
      continue
    const dir = path.replace(/^\.?\/+/, '')
    if (isAbsolute(dir) || dir.split(/[/\\]/).includes('..'))
      continue
    const parts = dir.split('/').filter(part => part && part !== '.')
    const firstGlob = parts.findIndex(part => !/^[\p{L}\p{N} _@.+-]+$/u.test(part))
    const prefix = firstGlob < 0 ? parts.length : firstGlob
    const rest = parts.slice(prefix)
    // Ordinary wildcards match one path component. Other Wax expressions can
    // span directories. Only the CLI graph decides which candidates are members.
    const fixedDepth = rest.every(part => !part.includes('**') && /^[\p{L}\p{N} _@.+*?-]+$/u.test(part))
    pending.push({ dir: join(root, ...parts.slice(0, prefix)), depth: fixedDepth ? rest.length : Infinity })
  }

  const directories = new Set<string>()
  const visited = new Map<string, number>()
  while (pending.length) {
    const { dir, depth } = pending.pop()!
    const path = await realpath(dir).catch(() => undefined)
    if (!path || !isWithin(root, path) || (visited.get(path) ?? -1) >= depth)
      continue
    // Several declarations or an internal directory link can lead here.
    visited.set(path, depth)
    if (depth === 0) {
      directories.add(path)
      continue
    }
    const entries = await readdir(path, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.name === 'package.json')
        directories.add(path)
      else if ((entry.isDirectory() || entry.isSymbolicLink()) && entry.name !== 'node_modules' && entry.name !== '.git')
        pending.push({ dir: join(path, entry.name), depth: depth - 1 })
    }
  }
  return [...directories]
}

export async function findWorkspacePackageDirs(workspaceRoot: string): Promise<string[]> {
  try {
    const root = await realpath(workspaceRoot)
    const pnpmFile = await realpath(join(root, 'pnpm-workspace.yaml')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        throw error
    })
    let members: unknown
    if (pnpmFile) {
      if (!isWithin(root, pnpmFile))
        return []
      members = parseYaml(await readFile(pnpmFile, 'utf8'))?.packages
    }
    else {
      const manifest = await readTaskManifest(workspaceRoot, root)
      const workspaces = JSON.parse(manifest?.content || '{}').workspaces
      members = Array.isArray(workspaces) ? workspaces : workspaces?.packages
    }
    if (!Array.isArray(members))
      return []
    return await collectMemberDirs(root, members)
  }
  catch {
    // Source lookup is optional. The CLI reports errors loading the workspace.
    return []
  }
}

const configFilenames = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts']

async function findPackageConfig(workspaceRoot: string, packageDir: string): Promise<string | undefined> {
  try {
    const [root, directory] = await Promise.all([realpath(workspaceRoot), realpath(packageDir)])
    if (!isWithin(root, directory))
      return
    let candidate: string | undefined
    for (const filename of configFilenames) {
      const path = join(directory, filename)
      const entry = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'ELOOP')
          throw error
      })
      if (!entry?.isFile())
        continue
      if (candidate)
        return
      candidate = path
    }
    if (!candidate)
      return
    const path = await realpath(candidate)
    if (!isWithin(root, path) || !(await stat(path)).isFile())
      return
    await access(path, constants.R_OK)
    return resolve(workspaceRoot, relative(root, path))
  }
  catch {
    // A package or its configuration can disappear after the graph loads.
    return undefined
  }
}

export async function findTaskSource(
  workspaceRoot: string,
  packageDir: string,
  task: GraphTask,
  expected: 'script' | 'config',
): Promise<string | undefined> {
  const manifest = await readTaskManifest(workspaceRoot, packageDir)
  if (!manifest || sourceKind(task, manifest) !== expected)
    return
  if (expected === 'script') {
    const key = manifest.scripts.get(task.name)!.children![0]!
    const lines = manifest.content.slice(0, key.offset).split(/\r\n|\r|\n/)
    return `${manifest.path}:${lines.length}:${lines.at(-1)!.length + 1}`
  }

  return findPackageConfig(workspaceRoot, packageDir)
}
