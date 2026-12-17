/**
 * The config surface the panel is allowed to write.
 *
 * DSH has no schema-driven settings form: `Config` only validates the row's
 * YAML at activation. So the panel owns a small form of its own and writes
 * through `configEditor`, the same channel the summary-model picker uses.
 *
 * Keeping the list here (not in the client) means the host is the only place
 * that decides what may be written and within which bounds; the client renders
 * whatever it is given.
 */
import { PLUGIN_ID } from './identity.js'

/** `group` is a stable key the client localizes; `kind` picks the control. */
export const EDITABLE = [
  { group: 'summary', key: 'summaryEnabled', kind: 'boolean', default: true },
  { group: 'summary', key: 'summarySectionChars', kind: 'number', min: 0, max: 200000, step: 1000, default: 24000 },
  { group: 'summary', key: 'summaryInputChars', kind: 'number', min: 0, max: 2000000, step: 1000, default: 0 },
  { group: 'summary', key: 'summaryMaxTokens', kind: 'number', min: 0, max: 65536, step: 256, default: 0 },
  { group: 'summary', key: 'summaryMaxSegments', kind: 'number', min: 2, max: 200, step: 1, default: 40 },
  { group: 'summary', key: 'summaryConcurrency', kind: 'number', min: 1, max: 8, step: 1, default: 3 },
  { group: 'summary', key: 'summaryLazyThreshold', kind: 'number', min: 0, max: 10000, step: 5, default: 50 },
  {
    group: 'summary',
    key: 'summaryReasoningEffort',
    kind: 'select', default: '',
    options: ['', 'default', 'minimal', 'low', 'medium', 'high'],
  },
  {
    // `off` is a real value, not an empty string: the panel renders an empty
    // option as "auto", which would read as "auto-detect" instead of "disabled".
    group: 'vision',
    key: 'visionMode',
    kind: 'select', default: 'sparse',
    options: ['off', 'sparse', 'all'],
  },
  { group: 'vision', key: 'visionProvider', kind: 'text', maxLength: 120, default: '' },
  { group: 'vision', key: 'visionModel', kind: 'text', maxLength: 200, default: '' },
  { group: 'vision', key: 'visionSparseThreshold', kind: 'number', min: 0, max: 10000, step: 10, default: 120 },
  { group: 'vision', key: 'visionMaxPages', kind: 'number', min: 1, max: 500, step: 1, default: 80 },
  { group: 'vision', key: 'visionMaxTokens', kind: 'number', min: 0, max: 65536, step: 256, default: 0 },
  {
    group: 'vision',
    key: 'visionReasoningEffort',
    kind: 'select', default: '',
    options: ['', 'default', 'minimal', 'low', 'medium', 'high'],
  },
  { group: 'vision', key: 'visionConcurrency', kind: 'number', min: 1, max: 4, step: 1, default: 2 },
  { group: 'build', key: 'buildConcurrency', kind: 'number', min: 1, max: 4, step: 1, default: 1 },
  { group: 'build', key: 'chunkSize', kind: 'number', min: 200, max: 4000, step: 50, default: 900 },
  { group: 'build', key: 'chunkOverlap', kind: 'number', min: 0, max: 2000, step: 10, default: 150 },
  { group: 'upload', key: 'maxUploadMb', kind: 'number', min: 1, max: 4096, step: 1, default: 200 },
  { group: 'upload', key: 'extractTimeoutSec', kind: 'number', min: 30, max: 3600, step: 10, default: 300 },
  { group: 'upload', key: 'pythonPath', kind: 'text', maxLength: 512, default: '' },
  { group: 'prompt', key: 'guidance', kind: 'boolean', default: true },
]

const BY_KEY = new Map(EDITABLE.map((field) => [field.key, field]))

/** The current values, narrowed to what the form shows. */
export function readValues(config) {
  const values = {}
  for (const field of EDITABLE) {
    const raw = config?.[field.key] ?? field.default
    values[field.key] = field.kind === 'boolean' ? raw !== false : field.kind === 'number' ? Number(raw ?? 0) : String(raw ?? '')
  }
  return values
}

/**
 * Validate a partial patch.
 *
 * Unknown keys are rejected rather than dropped: a typo in the client should
 * surface as an error, not as a silently ignored field.
 */
export function validatePatch(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'patch 必须是一个对象' }
  }
  const patch = {}
  for (const [key, raw] of Object.entries(input)) {
    const field = BY_KEY.get(key)
    if (field === undefined) return { error: `未知配置项：${key}` }
    if (field.kind === 'boolean') {
      if (typeof raw !== 'boolean') return { error: `${key} 必须是布尔值` }
      patch[key] = raw
      continue
    }
    if (field.kind === 'number') {
      const value = Number(raw)
      if (!Number.isFinite(value)) return { error: `${key} 必须是数字` }
      const rounded = Math.round(value)
      if (rounded < field.min || rounded > field.max) {
        return { error: `${key} 必须在 ${field.min}~${field.max} 之间` }
      }
      patch[key] = rounded
      continue
    }
    if (field.kind === 'select') {
      const value = String(raw ?? '')
      if (!field.options.includes(value)) return { error: `${key} 只能是：${field.options.filter(Boolean).join(' / ')}` }
      patch[key] = value
      continue
    }
    const value = String(raw ?? '').trim()
    if (value.length > field.maxLength) return { error: `${key} 超过 ${field.maxLength} 字符` }
    patch[key] = value
  }
  if (Object.keys(patch).length === 0) return { error: '没有要保存的改动' }
  return { patch }
}

/** The Loader row that owns this plugin's config, or undefined outside a profile. */
export function configEntry(ctx) {
  const editor = ctx.get('configEditor')
  if (editor === undefined || typeof editor.edit !== 'function') return undefined
  return editor
    .entries()
    .find((item) => item?.name === PLUGIN_ID || item?.patchId === PLUGIN_ID || item?.id === `include:${PLUGIN_ID}`)
}

/**
 * Write a patch through the config editor.
 *
 * An ordinary field edit restarts the plugin so `apply` rebuilds its state;
 * callers tell the user that before they confirm.
 */
export async function saveConfig(ctx, patch) {
  const editor = ctx.get('configEditor')
  if (editor === undefined || typeof editor.edit !== 'function') {
    throw new Error('这个版本不支持在面板里保存配置，请直接编辑 profile 的 cordis.patch.yml')
  }
  const entry = configEntry(ctx)
  if (entry === undefined) throw new Error(`找不到 ${PLUGIN_ID} 的配置行，无法保存`)
  await editor.edit(entry, (current) => ({ ...current, ...patch }))
  return patch
}
