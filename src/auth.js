import { timingSafeEqual } from 'node:crypto'
import { config } from './config.js'

const expected = Buffer.from(config.API_KEY, 'utf8')

function tokenMatches(token) {
  const got = Buffer.from(token, 'utf8')
  if (got.length !== expected.length) return false
  return timingSafeEqual(got, expected)
}

export async function bearerAuth(req, reply) {
  const header = req.headers['authorization']
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return reply.code(401).send({ error: 'missing_bearer_token' })
  }
  const token = header.slice('Bearer '.length).trim()
  if (!token || !tokenMatches(token)) {
    req.log.warn({ ip: req.ip }, 'auth_failed')
    return reply.code(401).send({ error: 'invalid_bearer_token' })
  }
}
