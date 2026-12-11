import type { DevframeCapabilities, DevframeDockEntryIcon } from '@devframes/hub/types'
import type { ResolvedConfig, ViteDevServer } from 'vite'
import type { KitNodeContext } from '../node/context'

export interface DevToolsSuggestion {
  /** npm package name of the integration. */
  package: string
  /**
   * Dock label.
   *
   * @default The package name.
   */
  title?: string
  /**
   * Iconify name or a URL that resolves before the package is installed.
   *
   * @default 'ph:package-duotone'
   */
  icon?: DevframeDockEntryIcon
}

export interface DevToolsPluginOptions {
  capabilities?: {
    dev?: DevframeCapabilities | boolean
    build?: DevframeCapabilities | boolean
  }
  /** Related DevTools integrations to offer for installation, as npm package names or display metadata. */
  suggestions?: (string | DevToolsSuggestion)[]
  setup: (context: ViteDevToolsNodeContext) => void | Promise<void>
}

/**
 * Vite-extended node context — kit-augmented context with the four hub
 * subsystems (`docks`, `terminals`, `messages`, `commands`) plus the
 * Vite-specific slots (`viteConfig`, `viteServer`). Plugins running
 * under `@vitejs/devtools` rely on this surface; portable devframe
 * apps should target {@link KitNodeContext} or the framework-neutral
 * `DevframeNodeContext` from `devframe/types`.
 */
export interface ViteDevToolsNodeContext extends KitNodeContext {
  readonly viteConfig: ResolvedConfig
  readonly viteServer?: ViteDevServer
}
