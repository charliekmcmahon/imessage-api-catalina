import Fastify from 'fastify'
import sensible from '@fastify/sensible'
import { z } from 'zod'

import { config } from './config.js'
import { logger } from './logger.js'
import { bearerAuth } from './auth.js'
import { SafetyError, rateLimitSnapshot } from './safety.js'
import { queryMessages, safeSend } from './imessage.js'
import { addClient, broadcast, clientCount } from './sse.js'

export function buildServer() {
  const app = Fastify({ loggerInstance: logger, disableRequestLogging: false })
  app.register(sensible)

  app.addHook('onRequest', bearerAuth)

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof SafetyError) {
      const status = err.code === 'rate_limited' ? 429 : 400
      return reply.code(status).send({ error: err.code, message: err.message, details: err.details })
    }
    if (err.validation) {
      return reply.code(400).send({ error: 'validation_failed', details: err.validation })
    }
    req.log.error({ err }, 'unhandled_error')
    return reply.code(500).send({ error: 'internal_error' })
  })

  app.get('/health', async () => ({
    ok: true,
    agent: { phone: config.AGENT_PHONE ?? null, appleId: config.AGENT_APPLE_ID ?? null },
    allowed: [...config.allowedRecipientSet],
    sse: { clients: clientCount() },
    rateLimits: rateLimitSnapshot(),
    quietHours: config.quietHoursEnabled
      ? { start: config.QUIET_HOURS_START, end: config.QUIET_HOURS_END }
      : null,
  }))

  const sendBody = z.object({
    to: z.string().min(4),
    text: z.string().min(1),
  })

  app.post('/send', async (req, reply) => {
    const parsed = sendBody.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_failed', issues: parsed.error.issues })
    }
    const result = await safeSend(parsed.data)
    return reply.code(202).send({ ok: true, ...result })
  })

  const messagesQuery = z.object({
    participant: z.string().optional(),
    chatId: z.string().optional(),
    isFromMe: z.coerce.boolean().optional(),
    sinceISO: z.string().datetime().optional(),
    beforeISO: z.string().datetime().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    excludeReactions: z.coerce.boolean().default(true),
  })

  app.get('/messages', async (req, reply) => {
    const parsed = messagesQuery.safeParse(req.query)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation_failed', issues: parsed.error.issues })
    }
    const q = parsed.data
    const params = {
      limit: q.limit,
      offset: q.offset,
      excludeReactions: q.excludeReactions,
    }
    if (q.participant) params.participant = q.participant
    if (q.chatId) params.chatId = q.chatId
    if (typeof q.isFromMe === 'boolean') params.isFromMe = q.isFromMe
    if (q.sinceISO) params.since = new Date(q.sinceISO)
    if (q.beforeISO) params.before = new Date(q.beforeISO)

    const messages = await queryMessages(params)
    return reply.send({ count: messages.length, messages })
  })

  app.get('/events', async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write(`event: hello\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`)
    addClient(reply)

    // Heartbeat keeps the connection alive and lets clients detect drops.
    const hb = setInterval(() => {
      try {
        reply.raw.write(`event: ping\ndata: ${Date.now()}\n\n`)
      } catch {
        clearInterval(hb)
      }
    }, 25_000)
    reply.raw.on('close', () => clearInterval(hb))

    // Keep handler open; Fastify will not auto-close the raw socket.
    return reply
  })

  // Manual smoke-test endpoint: pushes a synthetic event to all SSE subscribers.
  // Useful for verifying your bot's stream wiring before triggering real iMessages.
  app.post('/debug/broadcast', async (req, reply) => {
    broadcast('debug', { ts: Date.now(), body: req.body ?? null })
    return reply.send({ ok: true, clients: clientCount() })
  })

  return app
}
