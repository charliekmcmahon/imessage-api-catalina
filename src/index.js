import { config } from './config.js'
import { logger } from './logger.js'
import { buildServer } from './server.js'
import { closeIMessage, initIMessage, startWatcher } from './imessage.js'

async function main() {
  await initIMessage()
  await startWatcher()

  const app = buildServer()
  await app.listen({ host: config.HOST, port: config.PORT })

  logger.info(
    {
      host: config.HOST,
      port: config.PORT,
      allowed: [...config.allowedRecipientSet],
    },
    'imessage_api_ready',
  )

  const shutdown = async (signal) => {
    logger.info({ signal }, 'shutdown_start')
    try {
      await app.close()
      await closeIMessage()
    } catch (err) {
      logger.error({ err }, 'shutdown_error')
    } finally {
      process.exit(0)
    }
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err) => {
  logger.error({ err }, 'fatal')
  process.exit(1)
})
