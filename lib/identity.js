/**
 * One identity for the whole plugin.
 *
 * The npm package name, the bundle row id, the client module id and the config
 * row all have to be the same string: the loader resolves the row by name, and
 * the client bundle is injected under it. Keeping the literal in one place is
 * what stops a rename from leaving two of them behind.
 */
import { readFileSync } from 'node:fs'

export const PLUGIN_ID = 'dsh-kb-layers'

/**
 * The version the plugin reports must be the version that is actually installed.
 *
 * `/kb/health` hands this to the panel, and a literal there drifts silently on
 * every release — the panel kept showing an old version while npm already had
 * a newer one. Read the manifest once, at load, from beside this file: the
 * package root is one level up both in the repo and in the published tarball.
 */
export const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    // A missing or unparsable manifest must not take the whole plugin down.
    return '0.0.0'
  }
})()
