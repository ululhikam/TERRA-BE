import { Router } from 'express'
import { validateBody } from '../middleware/validate.middleware.js'
import { clientErrorReportSchema } from '../validators/schemas.js'
import { extractRequestActor, recordSystemErrorLog } from '../services/system-log.service.js'
import { sendSuccess, asyncHandler } from '../utils/response.js'

const router = Router()

router.post(
  '/system-logs/client',
  validateBody(clientErrorReportSchema),
  asyncHandler(async (req, res) => {
    const actor = extractRequestActor(req)
    const body = req.validatedBody

    const allowedSeverity = body.severity === 'warning' ? 'warning' : 'error'
    const saved = await recordSystemErrorLog({
      request_id: res.locals?.requestId || null,
      source: 'frontend',
      severity: allowedSeverity,
      http_method: body.http_method || 'CLIENT',
      path: body.path,
      status_code: body.status_code ?? null,
      error_code: body.error_code || 'FRONTEND_RUNTIME_ERROR',
      message: body.message,
      user_id: actor.user_id,
      user_email: actor.user_email,
      user_name: actor.user_name,
      user_role: actor.user_role,
      ip_address: req.ip || null,
      user_agent: String(req.headers['user-agent'] || '').slice(0, 400) || null,
      details: [],
      context: {
        component: body.component || null,
        stack: body.stack || null,
        metadata: body.metadata || {},
        referer: req.headers.referer || null
      }
    })

    return sendSuccess(
      res,
      {
        ticket_code: saved.ticket_code,
        request_id: res.locals?.requestId || null
      },
      'Log error tercatat.',
      201
    )
  })
)

export default router
