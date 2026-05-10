// Tiny in-process SSE broker. Holds the open client streams and fans out events.
const clients = new Set()

export function addClient(reply) {
  clients.add(reply)
  reply.raw.on('close', () => clients.delete(reply))
}

export function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const reply of clients) {
    try {
      reply.raw.write(payload)
    } catch {
      clients.delete(reply)
    }
  }
}

export function clientCount() {
  return clients.size
}
