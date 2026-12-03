/**
 * SSE smoke test: listen on /kb/events, trigger a rebuild, print what arrives.
 *
 * Needs a running Harness, so it is not part of `npm test`:
 *   node test/ssetest.mjs <kbId> <docId> <http://127.0.0.1:PORT/kb>
 * or set DSH_KB_BASE instead of the third argument.
 */
const [kbId, docId, baseArg] = process.argv.slice(2)
const base = String(process.env.DSH_KB_BASE ?? baseArg ?? '').replace(/\/+$/, '')
if (!kbId || !docId || base === '') {
  console.error('usage: node test/ssetest.mjs <kbId> <docId> <http://127.0.0.1:PORT/kb>')
  console.error('       (or set DSH_KB_BASE to that base URL)')
  process.exitCode = 2
  process.exit()
}

const controller = new AbortController()
const response = await fetch(`${base}/events`, { signal: controller.signal })
console.log('sse status', response.status, response.headers.get('content-type'))

const seen = []
const reader = response.body.getReader()
const decoder = new TextDecoder()
let buffer = ''

const pump = (async () => {
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n\n')
      while (index >= 0) {
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        index = buffer.indexOf('\n\n')
        if (frame.startsWith('data:')) {
          try {
            const payload = JSON.parse(frame.slice(5).trim())
            seen.push(payload)
            console.log('event', JSON.stringify(payload))
          } catch {
            /* heartbeat or comment */
          }
        }
      }
    }
  } catch (error) {
    if (error?.name !== 'AbortError') console.error('reader error', error)
  }
})()

await new Promise((resolve) => setTimeout(resolve, 800))
await fetch(`${base}/doc/rebuild`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ kbId, docId }),
})
console.log('rebuild requested')

await new Promise((resolve) => setTimeout(resolve, 20000))
controller.abort()
await pump

const stages = seen.filter((event) => event.type === 'doc').map((event) => event.status)
console.log('stages seen:', stages.join(' -> '))
const ok = stages.includes('queued') && stages.includes('parsing') && stages.includes('indexing') && stages.includes('ready')
console.log(ok ? 'SSE ok' : 'SSE INCOMPLETE')
process.exitCode = ok ? 0 : 1
