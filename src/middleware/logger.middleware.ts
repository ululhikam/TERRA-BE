import crypto from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import { logger } from '../utils/logger.js'

export function requestLogger(req: Request, res: Response, next: NextFunction) {
  const rawReqId = String(req.headers['x-request-id'] || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
  const requestId = rawReqId || crypto.randomUUID()
  const startedAt = process.hrtime.bigint()

  req.id = requestId
  res.locals.requestId = req.id
  res.setHeader('X-Request-Id', req.id)

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000
    const safePath = String(req.originalUrl || req.url || '').split('?')[0]
    const meta = {
      requestId: req.id,
      method: req.method,
      path: safePath,
      statusCode: res.statusCode,
      durationMs: Number(durationMs.toFixed(2)),
      userId: req.user?.id || null,
      ip: req.ip
    }

    if (res.statusCode >= 500) {
      logger.error('HTTP request failed', meta)
    } else if (res.statusCode >= 400) {
      logger.warn('HTTP request warning', meta)
    } else {
      logger.info('HTTP request completed', meta)
    }
  })

  next()
}
