import app from './app.js'
import { env } from './config/env.js'
import { disconnectPrisma } from './config/prisma.js'
import { logger } from './utils/logger.js'

const server = app.listen(env.port, () => {
  logger.info(`TERRA Backend API listening on http://localhost:${env.port}/api/v1`)
})

async function shutdown(signal: string) {
  logger.info(`Received ${signal}, shutting down gracefully...`)
  const forceExitTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out, forcing exit.')
    process.exit(1)
  }, 10_000)
  forceExitTimer.unref()
  server.close(async () => {
    clearTimeout(forceExitTimer)
    await disconnectPrisma()
    process.exit(0)
  })
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection', { reason: reason instanceof Error ? reason.message : String(reason) })
})
process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception', { error: err?.message, stack: err?.stack })
  process.exit(1)
})
