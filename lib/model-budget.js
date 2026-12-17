/**
 * Shared policy for background text calls (chapter cards, vision notes).
 *
 * Two numbers decide whether a reasoning model returns a usable note or an
 * empty body with `finish=max-tokens`:
 *
 *   - the output budget, which bounds thinking *and* visible text together;
 *   - the reasoning effort, which decides how much of that budget is spent
 *     before the first visible character.
 *
 * The summary and vision layers used to answer those questions differently.
 * They now read the same model declaration and pick effort the same way, so a
 * model that works for summaries is not a coin flip for vision notes.
 */

/** Lowest first: the ladder every adapter in the wild names its levels after. */
export const EFFORT_LADDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The thinking level to ask for when turning text or a picture into bullets.
 *
 * Extracting points is mechanical, so the cheapest available level is the right
 * default. Passing no effort at all means the provider's own default applies,
 * which is tuned for hard reasoning, not for this. Returns undefined (let the
 * adapter decide) when the model declares no efforts or none we recognize: an
 * unsupported explicit effort is rejected before the request is even sent.
 */
export function pickEffort(efforts, override) {
  if (override === 'default') return undefined
  if (override !== '') return override
  let best
  let rank = Number.POSITIVE_INFINITY
  for (const id of Array.isArray(efforts) ? efforts : []) {
    const at = EFFORT_LADDER.indexOf(String(id).toLowerCase())
    if (at >= 0 && at < rank) {
      rank = at
      best = String(id)
    }
  }
  return best
}

/**
 * What the model itself declares, or zeroes when it cannot be asked.
 *
 * `contextWindow` is the input+output budget for the whole call;
 * `defaultMaxTokens` is the output cap for one call. Only the second one
 * truncates a note. `efforts` matters for speed and for how much of the output
 * budget is left for the answer: a worker that inherits a provider's high
 * thinking level spends most of its output tokens before writing a single word.
 */
export async function readModelLimits(llm, route) {
  try {
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') {
      return { contextWindow: 0, maxTokens: 0, efforts: [] }
    }
    const info = await llm.resolveModelInfo(route.provider, route.model)
    const efforts = Array.isArray(info?.reasoning?.efforts)
      ? info.reasoning.efforts
          .map((entry) => String(typeof entry === 'string' ? entry : (entry?.id ?? '')))
          .filter((id) => id !== '')
      : []
    return {
      contextWindow: Math.max(0, Number(info?.context?.contextWindow) || 0),
      maxTokens: Math.max(0, Number(info?.defaultMaxTokens) || 0),
      efforts,
    }
  } catch {
    return { contextWindow: 0, maxTokens: 0, efforts: [] }
  }
}
