import { config } from './config.js'

export class SafetyError extends Error {
  constructor(code, message, details) {
    super(message)
    this.code = code
    this.details = details
  }
}

// Normalize a phone-or-email handle for comparison.
// Strips whitespace, hyphens, parens. Auto-prepends `+` to bare digit strings
// of E.164 length, since `+` in a query string is form-decoded to a space and
// can arrive missing.
export function normalizeHandle(raw) {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.replace(/[\s\-()]/g, '')
  if (!trimmed) return trimmed
  if (/^\d{7,15}$/.test(trimmed)) return `+${trimmed}`
  return trimmed
}

const normalize = normalizeHandle

export function assertAllowedRecipient(rawTo) {
  const to = normalize(rawTo)
  if (!config.allowedRecipientSet.has(to)) {
    throw new SafetyError(
      'recipient_not_allowed',
      `Recipient ${to} is not in ALLOWED_RECIPIENTS`,
      { to, allowed: [...config.allowedRecipientSet] },
    )
  }
  return to
}

export function assertMessageShape(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new SafetyError('empty_text', 'text must be a non-empty string')
  }
  if (text.length > config.MAX_MESSAGE_LENGTH) {
    throw new SafetyError(
      'text_too_long',
      `text exceeds MAX_MESSAGE_LENGTH (${config.MAX_MESSAGE_LENGTH})`,
      { length: text.length, max: config.MAX_MESSAGE_LENGTH },
    )
  }
}

function parseHHMM(s) {
  const [h, m] = s.split(':').map(Number)
  return h * 60 + m
}

export function assertQuietHours(now = new Date()) {
  if (!config.quietHoursEnabled) return
  const start = parseHHMM(config.QUIET_HOURS_START)
  const end = parseHHMM(config.QUIET_HOURS_END)
  const current = now.getHours() * 60 + now.getMinutes()

  // Window is "allowed sending hours". Sending OUTSIDE the window is rejected.
  // If start < end: allowed when start <= current < end.
  // If start > end: window wraps midnight; allowed when current >= start OR current < end.
  const allowed =
    start === end
      ? true
      : start < end
        ? current >= start && current < end
        : current >= start || current < end

  if (!allowed) {
    throw new SafetyError(
      'quiet_hours',
      `Outside permitted send window ${config.QUIET_HOURS_START}-${config.QUIET_HOURS_END}`,
      {
        now: `${String(now.getHours()).padStart(2, '0')}:${String(
          now.getMinutes(),
        ).padStart(2, '0')}`,
        window: [config.QUIET_HOURS_START, config.QUIET_HOURS_END],
      },
    )
  }
}

class SlidingWindowCounter {
  constructor(windowMs, max, label) {
    this.windowMs = windowMs
    this.max = max
    this.label = label
    this.events = []
  }
  prune(now) {
    const cutoff = now - this.windowMs
    while (this.events.length && this.events[0] < cutoff) this.events.shift()
  }
  check(now) {
    this.prune(now)
    if (this.events.length >= this.max) {
      const retryAfterMs = this.events[0] + this.windowMs - now
      throw new SafetyError(
        'rate_limited',
        `${this.label} rate limit hit (${this.max} per ${this.windowMs}ms)`,
        { retryAfterMs: Math.max(0, retryAfterMs) },
      )
    }
  }
  record(now) {
    this.events.push(now)
  }
}

const perMinute = new SlidingWindowCounter(60_000, config.SEND_PER_MINUTE, 'per-minute')
const perHour = new SlidingWindowCounter(3_600_000, config.SEND_PER_HOUR, 'per-hour')
const perDay = new SlidingWindowCounter(86_400_000, config.SEND_PER_DAY, 'per-day')

export function assertRateLimits(now = Date.now()) {
  perMinute.check(now)
  perHour.check(now)
  perDay.check(now)
}

export function recordSend(now = Date.now()) {
  perMinute.record(now)
  perHour.record(now)
  perDay.record(now)
}

const recentByRecipient = new Map() // to -> { text, at }

export function assertNotDuplicate(to, text, now = Date.now()) {
  if (config.DEDUPE_WINDOW_MS <= 0) return
  const last = recentByRecipient.get(to)
  if (last && last.text === text && now - last.at < config.DEDUPE_WINDOW_MS) {
    throw new SafetyError(
      'duplicate_message',
      `Identical text sent to ${to} within ${config.DEDUPE_WINDOW_MS}ms`,
      { ageMs: now - last.at },
    )
  }
}

export function recordOutbound(to, text, now = Date.now()) {
  recentByRecipient.set(to, { text, at: now })
}

export function jitterMs() {
  const { SEND_JITTER_MIN_MS: a, SEND_JITTER_MAX_MS: b } = config
  if (b <= a) return a
  return a + Math.floor(Math.random() * (b - a + 1))
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function rateLimitSnapshot(now = Date.now()) {
  perMinute.prune(now)
  perHour.prune(now)
  perDay.prune(now)
  return {
    perMinute: { used: perMinute.events.length, max: perMinute.max },
    perHour: { used: perHour.events.length, max: perHour.max },
    perDay: { used: perDay.events.length, max: perDay.max },
  }
}
