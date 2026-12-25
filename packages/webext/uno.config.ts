import { sharedShortcuts } from '@vitejs/devtools-ui/unocss/shared-shortcuts'
import { theme } from '@vitejs/devtools-ui/unocss/theme'
import {
  defineConfig,
  presetIcons,
  presetWind3,
  transformerDirectives,
} from 'unocss'

export default defineConfig({
  shortcuts: [
    ...sharedShortcuts,
    {
      'status-tile-ready': 'color-green-600 dark:color-green-400 bg-green-600/8 dark:bg-green-400/10 border-green-600/16 dark:border-green-400/18',
      'status-tile-active': 'color-primary-600 dark:color-primary-400 bg-primary-500/10 dark:bg-primary-500/13 border-primary-600/18 dark:border-primary-400/22',
      'status-tile-warn': 'color-amber-700 dark:color-amber-300 bg-amber-700/7 dark:bg-amber-300/10 border-amber-700/16 dark:border-amber-300/20',
      'status-tile-idle': 'color-neutral-800/46 dark:color-neutral-200/44 bg-#888/6 dark:bg-#888/8 border-#888/15 dark:border-#888/17',
    },
  ],
  transformers: [
    transformerDirectives(),
  ],
  theme: {
    colors: theme.colors,
  },
  presets: [
    presetWind3({
      dark: 'media',
      variablePrefix: 'vdt-',
    }),
    presetIcons({
      warn: true,
      collections: {
        logos: () => import('@iconify-json/logos').then(i => i.icons),
        ph: () => import('@iconify-json/ph').then(i => i.icons),
      },
    }),
  ],
})
