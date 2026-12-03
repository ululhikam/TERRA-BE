import type { Request, Response, NextFunction } from 'express'
import multer from 'multer'
import { Prisma } from '@prisma/client'
import { ZodError } from 'zod'
import { env } from '../config/env.js'
import { logger } from '../utils/logger.js'
import { AppError, sendError } from '../utils/response.js'
import {
  extractRequestActor,
  recordSystemErrorLog,
  redactSensitiveData
} from '../services/system-log.service.js'

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new AppError(`Endpoint ${req.method} ${req.originalUrl} tidak ditemukan.`, 404, 'ROUTE_NOT_FOUND'))
}

function mapPrismaError(err: any) {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target.join(', ') : 'field'
      return {
        statusCode: 409,
        code: 'DUPLICATE_RECORD',
        message: `Data duplikat pada ${target}. Silakan gunakan nilai yang berbeda.`
      }
    }
    if (err.code === 'P2025') {
      return {
        statusCode: 404,
        code: 'RECORD_NOT_FOUND',
        message: 'Data yang diminta tidak ditemukan di database.'
      }
    }
    if (err.code === 'P2003') {
      return {
        statusCode: 400,
        code: 'INVALID_REFERENCE',
        message: 'Referensi data relasional tidak valid.'
      }
    }
  }
  if (err instanceof Prisma.PrismaClientValidationError) {
    return {
      statusCode: 400,
      code: 'DATABASE_VALIDATION_ERROR',
      message: 'Format payload database tidak valid.'
    }
  }
  return null
}

export async function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  const mapped = mapPrismaError(err)
  let statusCode = mapped?.statusCode || err.statusCode || 500
  let code = mapped?.code || err.code || 'INTERNAL_SERVER_ERROR'
  let message = mapped?.message || err.message || 'Terjadi kesalahan pada server.'
  let details = err.details || []

  if (err instanceof multer.MulterError) {
    const isTooLarge = err.code === 'LIMIT_FILE_SIZE'
    statusCode = isTooLarge ? 413 : 400
    code = isTooLarge ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR'
    message = isTooLarge ? 'Ukuran file maksimal 4MB.' : err.message
    details = []
  } else if (err instanceof ZodError) {
    statusCode = 422
    code = 'VALIDATION_ERROR'
    message = 'Data input tidak valid.'
    details = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
  } else if (err instanceof SyntaxError && (err as any).status === 400 && 'body' in err) {
    statusCode = 400
    code = 'INVALID_JSON'
    message = 'Payload JSON tidak valid atau rusak.'
  } else if (typeof message === 'string' && message.includes('CORS policy')) {
    statusCode = 403
    code = 'CORS_FORBIDDEN'
  }

  const rawErrorMessage = String(err?.message || message)
  const rawStack = typeof err?.stack === 'string' ? err.stack : null

  if (statusCode >= 500) {
    logger.error('Unhandled server error', {
      requestId: res.locals?.requestId,
      method: req.method,
      path: req.originalUrl,
      code,
      errorMessage: rawErrorMessage,
      stack: env.nodeEnv === 'production' ? undefined : err.stack
    })
    if (env.nodeEnv === 'production') {
      message = 'Terjadi kesalahan internal pada server.'
    }
  } else {
    logger.warn('Operational request error', {
      requestId: res.locals?.requestId,
      method: req.method,
      path: req.originalUrl,
      statusCode,
      code,
      errorMessage: rawErrorMessage
    })
  }

  let ticketCode: string | undefined
  const reqPath = String(req.originalUrl || req.url || '').split('?')[0]
  const skipAmplification = reqPath.includes('/system-logs/client') && statusCode === 429
  if (!skipAmplification) {
    const severity: 'critical' | 'error' | 'warning' =
      statusCode >= 500
        ? 'critical'
        : [401, 402, 403, 409, 429].includes(statusCode)
          ? 'error'
          : 'warning'
    const actor = extractRequestActor(req)
    try {
      const saved = await recordSystemErrorLog({
        request_id: res.locals?.requestId || req.id || null,
        source: 'backend',
        severity,
        http_method: req.method,
        path: reqPath || '/',
        status_code: statusCode,
        error_code: String(code || 'INTERNAL_SERVER_ERROR'),
        message: rawErrorMessage,
        user_id: actor.user_id,
        user_email: actor.user_email,
        user_name: actor.user_name,
        user_role: actor.user_role,
        ip_address: req.ip || null,
        user_agent: String(req.headers['user-agent'] || '').slice(0, 400) || null,
        details: Array.isArray(details) ? details : [],
        context: {
          query: redactSensitiveData(req.query || {}),
          body: redactSensitiveData(req.body || {}),
          raw_message: rawErrorMessage,
          stack: rawStack,
          referer: req.headers.referer || null
        }
      })
      ticketCode = saved?.ticket_code
    } catch {
      // Never block error responses if logging fails
    }
  }

  return sendError(res, { statusCode, code, message, details, ticketCode })
}
