import type { DevToolsSuggestion, ViteDevToolsNodeContext } from '@vitejs/devtools-kit'
import type { ResolvedConfig } from 'vite'
import { createInstallLauncher } from '@vitejs/devtools-kit/node'
import { isPackageExists } from 'local-pkg'
import { BUILTIN_LAUNCHER_INTEGRATIONS } from './plugins/builtin'

const npmPackageNameRE = /^(?:@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/i

export async function registerSuggestedIntegrations(
  context: ViteDevToolsNodeContext,
  plugins: ResolvedConfig['plugins'],
): Promise<void> {
  const suggestions = new Map<string, DevToolsSuggestion>()
  for (const input of plugins.flatMap(plugin => plugin.devtools?.suggestions ?? [])) {
    const suggestion = typeof input === 'string' ? { package: input } : input
    if (typeof suggestion?.package !== 'string' || !npmPackageNameRE.test(suggestion.package))
      continue
    const collected = suggestions.get(suggestion.package)
    if (collected) {
      collected.title ??= suggestion.title
      collected.icon ??= suggestion.icon
    }
    else {
      suggestions.set(suggestion.package, { ...suggestion })
    }
  }

  for (const { package: pkg, title, icon } of suggestions.values()) {
    if (BUILTIN_LAUNCHER_INTEGRATIONS.some(integration => integration.pkg === pkg) || isPackageExists(pkg, { paths: [context.cwd] }))
      continue

    const launcher = createInstallLauncher({
      id: `suggested-${pkg.replace('/', ':')}`,
      title: title ?? pkg,
      pkg,
      icon: icon ?? 'ph:package-duotone',
      install: [pkg],
      configRequired: true,
    })
    await launcher.devtools?.setup(context)
  }
}
