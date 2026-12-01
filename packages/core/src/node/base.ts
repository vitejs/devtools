/**
 * Prefix a root-absolute path with Vite's public `base`.
 *
 * @example
 * withViteBase('/', '/__devtools/')         // '/__devtools/'
 * withViteBase('/app/sub/', '/__devtools/') // '/app/sub/__devtools/'
 */
export function withViteBase(base: string | undefined, path: string): string {
  return `${(base ?? '/').replace(/\/+$/, '')}${path}`
}
