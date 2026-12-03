/**
 * Server-sent events fan-out.
 *
 * Build progress and mount changes are pushed, not polled: a large PDF can sit
 * in `parsing` for a minute, and the panel should show the stage it reached
 * rather than a stale spinner.
 */

export function createHub(logger) {
  const clients = new Set()
  let heartbeat = null

  function write(client, payload) {
    try {
      client.res.write(`data: ${JSON.stringify(payload)}\n\n`)
      return true
    } catch {
      return false
    }
  }

  function startHeartbeat() {
    if (heartbeat !== null) return
    heartbeat = setInterval(() => {
      for (const client of clients) {
        try {
          client.res.write(': ping\n\n')
        } catch {
          clients.delete(client)
        }
      }
      if (clients.size === 0) stopHeartbeat()
    }, 20_000)
    heartbeat.unref?.()
  }

  function stopHeartbeat() {
    if (heartbeat === null) return
    clearInterval(heartbeat)
    heartbeat = null
  }

  return {
    attach(req, res) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(': connected\n\n')
      const client = { res }
      clients.add(client)
      startHeartbeat()
      const drop = () => {
        clients.delete(client)
        if (clients.size === 0) stopHeartbeat()
      }
      req.on('close', drop)
      req.on('error', drop)
      res.on('close', drop)
      res.on('error', drop)
      return () => {
        drop()
        try {
          res.end()
        } catch {
          /* the socket may already be gone */
        }
      }
    },

    broadcast(payload) {
      if (clients.size === 0) return
      for (const client of [...clients]) {
        if (!write(client, payload)) clients.delete(client)
      }
    },

    closeAll() {
      stopHeartbeat()
      for (const client of [...clients]) {
        try {
          client.res.end()
        } catch {
          /* ignore */
        }
      }
      clients.clear()
    },

    get size() {
      return clients.size
    },

    warn(message) {
      logger?.warn?.(message)
    },
  }
}
