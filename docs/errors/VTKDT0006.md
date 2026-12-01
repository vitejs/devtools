---
outline: deep
---

# VTKDT0006: Cannot Open Task Source

## Message

> Cannot open the task source. `{reason}`

## Cause

The selected task changed, the package files could not be read, the package has no unique configuration file to open, or the host cannot open a local editor.

## Example

A developer selects a script, removes it from the package manifest, then clicks **Open script definition** in the task details.

## Fix

- If Vite Task cannot read the package manifest, check that `package.json` is readable and contains valid JSON, then refresh the task list.
- For a script that changed, check that the `scripts` section still contains the selected key. Refresh the task list.
- For a configuration task, check that the selected package contains one readable standard Vite configuration file, then refresh the task list.
- If the host cannot open a local editor, use a host with a local editor action.

## Source

- [`packages/vite-task/src/node/rpc/index.ts`](https://github.com/vitejs/devtools/blob/main/packages/vite-task/src/node/rpc/index.ts) — checks the selected task, its current file and the host editor action.
