import { createConsoleReporter, defineDiagnostics } from 'nostics'

// OXDT — structured diagnostics for `@vitejs/devtools-oxc`.
export const diagnostics = /* #__PURE__ */ defineDiagnostics({
  docsBase: 'https://devtools.vite.dev/errors',
  reporters: [/* #__PURE__ */ createConsoleReporter()],
  codes: {
    OXDT0008: {
      why: (p: { resultId: string; reason: string }) =>
        `Failed to delete format result "${p.resultId}": ${p.reason}`,
      fix: 'Use a numeric ID from the format result list and check that the result exists and the project directory is writable.',
    },
    OXDT0001: {
      why: (p: { reason: string }) => `Failed to create a lint result: ${p.reason}`,
      fix: 'Check that oxlint is installed, its configuration is valid, and the project directory is writable.',
    },
    OXDT0002: {
      why: (p: { resultId: string }) => `Invalid lint result ID "${p.resultId}".`,
      fix: 'Use the numeric ID shown in the lint result list.',
    },
    OXDT0003: {
      why: (p: { resultId: string; reason: string }) =>
        `Failed to delete lint result "${p.resultId}": ${p.reason}`,
      fix: 'Check that the lint result exists and the project directory is writable.',
    },
    OXDT0004: {
      why: (p: { configPath: string; reason: string }) =>
        `Failed to inspect Oxlint config "${p.configPath}": ${p.reason}`,
      fix: 'Choose a supported Oxlint config inside the workspace and ensure Oxlint can read its rules.',
    },
    OXDT0005: {
      why: (p: { reason: string }) => `Failed to set up Oxlint: ${p.reason}`,
      fix: 'Check the project package manager and configuration, then try again.',
    },
    OXDT0006: {
      why: (p: { reason: string }) => `Failed to set up Oxfmt: ${p.reason}`,
      fix: 'Check the project package manager and configuration, then try again.',
    },
    OXDT0007: {
      why: (p: { reason: string }) => `Failed to run Oxfmt: ${p.reason}`,
      fix: 'Check that Oxfmt is installed, its configuration and source files are valid, and the project directory is writable, then try again.',
    },
  },
})
