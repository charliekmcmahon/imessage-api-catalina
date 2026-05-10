import { pino } from 'pino'
import { config } from './config.js'

const isTTY = process.stdout.isTTY

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { svc: 'imessage-api-catalina' },
  redact: {
    paths: ['req.headers.authorization', 'headers.authorization'],
    censor: '[redacted]',
  },
  ...(isTTY
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l' },
        },
      }
    : {}),
})
