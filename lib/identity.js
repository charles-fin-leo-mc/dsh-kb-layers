/**
 * One identity for the whole plugin.
 *
 * The npm package name, the bundle row id, the client module id and the config
 * row all have to be the same string: the loader resolves the row by name, and
 * the client bundle is injected under it. Keeping the literal in one place is
 * what stops a rename from leaving two of them behind.
 */
export const PLUGIN_ID = 'dsh-kb-layers'
