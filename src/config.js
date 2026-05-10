import 'dotenv/config'
import { z } from 'zod'

const e164 = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{6,14}$/, 'must be E.164 (e.g. +61412345678)')

const optionalHHMM = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM 24h')
  .optional()
  .or(z.literal('').transform(() => undefined))

const schema = z.object({
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),

  API_KEY: z.string().min(32, 'API_KEY must be at least 32 chars'),

  AGENT_APPLE_ID: z.string().email().optional(),
  AGENT_PHONE: e164.optional(),

  ALLOWED_RECIPIENTS: z
    .string()
    .min(1)
    .transform((s) => s.split(',').map((v) => v.trim()).filter(Boolean))
    .pipe(z.array(e164).min(1)),

  SEND_PER_MINUTE: z.coerce.number().int().min(1).max(60).default(6),
  SEND_PER_HOUR: z.coerce.number().int().min(1).max(3600).default(60),
  SEND_PER_DAY: z.coerce.number().int().min(1).max(86400).default(400),

  SEND_JITTER_MIN_MS: z.coerce.number().int().min(0).max(60_000).default(1500),
  SEND_JITTER_MAX_MS: z.coerce.number().int().min(0).max(60_000).default(4500),

  DEDUPE_WINDOW_MS: z.coerce.number().int().min(0).max(3_600_000).default(120_000),
  MAX_MESSAGE_LENGTH: z.coerce.number().int().min(1).max(10_000).default(2000),

  QUIET_HOURS_START: optionalHHMM,
  QUIET_HOURS_END: optionalHHMM,

  WATCH_POLL_MS: z.coerce.number().int().min(250).max(60_000).default(1500),
  CHAT_DB_PATH: z.string().optional().or(z.literal('').transform(() => undefined)),
  SEND_OSASCRIPT_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),

  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  console.error('Invalid configuration:')
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join('.')}: ${issue.message}`)
  }
  process.exit(1)
}

const cfg = parsed.data

if (cfg.SEND_JITTER_MAX_MS < cfg.SEND_JITTER_MIN_MS) {
  console.error('SEND_JITTER_MAX_MS must be >= SEND_JITTER_MIN_MS')
  process.exit(1)
}

const bothQuietSet = cfg.QUIET_HOURS_START && cfg.QUIET_HOURS_END
const oneQuietSet = !!cfg.QUIET_HOURS_START !== !!cfg.QUIET_HOURS_END
if (oneQuietSet) {
  console.error('Set both QUIET_HOURS_START and QUIET_HOURS_END, or neither')
  process.exit(1)
}

export const config = {
  ...cfg,
  quietHoursEnabled: !!bothQuietSet,
  allowedRecipientSet: new Set(cfg.ALLOWED_RECIPIENTS),
}
