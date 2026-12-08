import { Router } from 'express'
import { requireAuth, optionalAuth } from '../middleware/auth.middleware.js'
import {
  getUserEventPermissions,
  requireActiveSubscription,
  requireEventPermission,
  requireOrganizerOrAdmin,
  requireResourceEventAccess
} from '../middleware/role.middleware.js'
import { requireEventModule } from '../middleware/module.middleware.js'
import { validateBody, validateQuery } from '../middleware/validate.middleware.js'
import {
  ticketTypeSchema,
  ticketTypeUpdateSchema,
  orderCreateSchema,
  checkinSchema,
  qrDownloadQuerySchema
} from '../validators/schemas.js'
import * as db from '../repositories/db.js'
import * as paymentAttemptsDb from '../repositories/payment-attempts.db.js'
import * as ticketingService from '../services/ticketing.service.js'
import { cancelMidtransTransaction } from '../services/payment.service.js'
import { getEmailPreviewById, getEmailPreviewByOrderId } from '../services/email.service.js'
import { verifyEmailPreviewToken } from '../utils/qrcode.js'
import { sendSuccess, AppError, asyncHandler } from '../utils/response.js'

const router = Router()

router.use('/ticket-types', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription)

// Ticket Types Management
router.get('/events/:id/ticket-types', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Event'), requireEventModule('ticketing'), asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.listTicketTypes(req.params.id))
}))

router.post('/events/:id/ticket-types', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Manage Tickets'), requireEventModule('ticketing'), validateBody(ticketTypeSchema), asyncHandler(async (req, res) => {
  const item = await db.createTicketType(req.params.id, req.validatedBody)
  return sendSuccess(res, item, 'Jenis tiket dibuat.', 201)
}))

router.patch(
  '/ticket-types/:id',
  requireResourceEventAccess({
    resolveEventId: db.findTicketTypeEventId,
    moduleKey: 'ticketing',
    permission: 'Manage Tickets'
  }),
  validateBody(ticketTypeUpdateSchema),
  asyncHandler(async (req, res) => {
    const tkt = await db.updateTicketType(req.params.id, req.validatedBody)
    return sendSuccess(res, tkt, 'Jenis tiket diperbarui.')
  })
)

router.delete(
  '/ticket-types/:id',
  requireResourceEventAccess({
    resolveEventId: db.findTicketTypeEventId,
    moduleKey: 'ticketing',
    permission: 'Manage Tickets'
  }),
  asyncHandler(async (req, res) => {
    return sendSuccess(res, await db.deleteTicketType(req.params.id), 'Jenis tiket dihapus.')
  })
)

// Orders
router.get('/events/:id/orders', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Manage Tickets'), requireEventModule('ticketing'), asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.listOrdersByEvent(req.params.id))
}))

router.post('/events/:id/orders/:orderId/verify-payment', requireAuth, requireOrganizerOrAdmin, requireEventModule('ticketing'), requireEventPermission('Manage Tickets'), asyncHandler(async (_req, _res) => {
  throw new AppError(
    'Verifikasi pembayaran manual dinonaktifkan. Seluruh pembayaran tiket berbayar diproses otomatis melalui Midtrans.',
    410,
    'MANUAL_PAYMENT_DISABLED'
  )
}))

router.get('/orders/my', requireAuth, asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.listOrdersByCustomer(req.user.id, req.user.email))
}))

router.get('/orders/:id', requireAuth, asyncHandler(async (req, res) => {
  const order = await ticketingService.assertOrderAccessById(req.params.id, req.user)
  return sendSuccess(res, order)
}))

router.post('/orders', requireAuth, validateBody(orderCreateSchema), asyncHandler(async (req, res) => {
  const result = await ticketingService.createOrderWithQrAndEmail({
    ...req.validatedBody,
    user: req.user
  })
  const msg = result.order?.order_status === 'Confirmed'
    ? 'Pesanan berhasil dibuat dan email QR telah dikirim.'
    : 'Pesanan berhasil dibuat. Selesaikan pembayaran melalui Midtrans untuk mengaktifkan e-tiket QR.'
  return sendSuccess(res, result, msg, 201)
}))

router.post(
  '/orders/:id/payment-proof',
  requireAuth,
  asyncHandler(async (_req, _res) => {
    throw new AppError(
      'Unggah bukti transfer manual dinonaktifkan. Silakan selesaikan pembayaran tiket melalui Midtrans.',
      410,
      'MANUAL_PAYMENT_DISABLED'
    )
  })
)

router.post('/orders/:id/cancel', requireAuth, asyncHandler(async (req, res) => {
  const existing = await ticketingService.assertOrderAccessById(req.params.id, req.user)
  const perms =
    req.user.role === 'admin'
      ? ['Manage Tickets']
      : await getUserEventPermissions(req.user, existing.event_id)
  const isAdminOrAuthorized = req.user.role === 'admin' || perms.includes('Manage Tickets')

  if (['Paid', 'Verified'].includes(existing.payment_status)) {
    throw new AppError(
      'Order yang sudah dibayar tidak dapat dibatalkan atau di-refund.',
      409,
      'ORDER_NON_REFUNDABLE'
    )
  }

  const currentAttempt = await paymentAttemptsDb.getCurrentPaymentAttempt('order', existing.id).catch(() => null)
  const midtransId =
    currentAttempt?.gateway_order_id ||
    existing.payment_metadata?.midtrans_order_id ||
    existing.order_number

  if (existing.payment_provider === 'midtrans' && existing.payment_status === 'Pending' && midtransId) {
    const cancelRes: any = await cancelMidtransTransaction(midtransId)
    if (cancelRes?.unreachable) {
      throw new AppError(
        'Gagal membatalkan sesi pembayaran di Midtrans. Coba beberapa saat lagi.',
        502,
        'PAYMENT_GATEWAY_UNREACHABLE'
      )
    }
    if (!cancelRes?.skipped && !cancelRes?.cancelled && !cancelRes?.not_found_or_closed) {
      throw new AppError(
        'Pembayaran sedang diproses di Midtrans dan tidak dapat dibatalkan.',
        409,
        'PAYMENT_CANCEL_CONFLICT'
      )
    }
  }

  const order = await db.cancelOrder(existing.id, req.user.id, isAdminOrAuthorized)
  if (currentAttempt?.gateway_order_id) {
    await paymentAttemptsDb
      .updatePaymentAttempt(currentAttempt.gateway_order_id, {
        status: 'cancelled',
        is_current: false,
        raw_status: { cancelled_by: req.user.id, cancelled_at: new Date().toISOString() }
      })
      .catch(() => {})
  }
  return sendSuccess(res, order, 'Pesanan dibatalkan dan kuota tiket dikembalikan.')
}))

// Email Preview & PDF QR Downloads (Accessible via Auth or Signed Email Token)
router.get('/orders/:id/email-preview', requireAuth, asyncHandler(async (req, res) => {
  await ticketingService.assertOrderAccessById(req.params.id, req.user)
  return sendSuccess(res, getEmailPreviewByOrderId(req.params.id))
}))

router.get('/emails/:id/preview', optionalAuth, asyncHandler(async (req, res) => {
  const email = getEmailPreviewById(req.params.id)
  const tokenValid = verifyEmailPreviewToken(req.query?.token, req.params.id)
  if (!tokenValid) {
    if (!req.user) {
      throw new AppError('Akses pratinjau email membutuhkan token atau autentikasi valid.', 401, 'UNAUTHORIZED')
    }
    if (email.order_id) {
      await ticketingService.assertOrderAccessById(email.order_id, req.user)
    } else if (req.user.role !== 'admin') {
      throw new AppError('Anda tidak memiliki izin mengakses pratinjau email ini.', 403, 'FORBIDDEN')
    }
  }
  res.removeHeader('X-Frame-Options')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https:; frame-ancestors 'self' https://terra.concern.web.id http://localhost:5173;"
  )
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  return res.status(200).send(email.html)
}))

router.get(
  '/tickets/:id/qr-image',
  optionalAuth,
  validateQuery(qrDownloadQuerySchema),
  asyncHandler(async (req, res) => {
    const { buffer, filename } = await ticketingService.buildTicketQrImageDownload({
      ticketId: req.params.id,
      token: req.validatedQuery.token,
      user: req.user
    })
    res.setHeader('Content-Type', 'image/png')
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
    res.setHeader('Cache-Control', 'private, max-age=86400')
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
    return res.status(200).send(buffer)
  })
)

router.get(
  '/orders/:id/qr-pdf',
  optionalAuth,
  validateQuery(qrDownloadQuerySchema),
  asyncHandler(async (req, res) => {
    const { buffer, filename } = await ticketingService.buildOrderQrPdfDownload({
      orderId: req.params.id,
      token: req.validatedQuery.token,
      user: req.user
    })
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    return res.status(200).send(buffer)
  })
)

router.get(
  '/tickets/:id/qr-pdf',
  optionalAuth,
  validateQuery(qrDownloadQuerySchema),
  asyncHandler(async (req, res) => {
    const { buffer, filename } = await ticketingService.buildTicketQrPdfDownload({
      ticketId: req.params.id,
      token: req.validatedQuery.token,
      user: req.user
    })
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    return res.status(200).send(buffer)
  })
)

// Digital Tickets & Check-in Scanner
router.get('/orders/:id/tickets', requireAuth, asyncHandler(async (req, res) => {
  return sendSuccess(res, await ticketingService.listOrderTicketsWithQr(req.params.id, req.user))
}))

router.get('/tickets/my', requireAuth, asyncHandler(async (req, res) => {
  return sendSuccess(res, await ticketingService.listMyTicketsWithQr(req.user.id, req.user.email))
}))

router.get('/tickets/:id', requireAuth, asyncHandler(async (req, res) => {
  return sendSuccess(res, await ticketingService.findTicketWithQr(req.params.id, req.user))
}))

router.get('/tickets/:id/qr', requireAuth, asyncHandler(async (req, res) => {
  return sendSuccess(res, await ticketingService.getTicketQrAssets(req.params.id, req.user))
}))

async function assertTicketCheckinPermission(user, code, explicitEventId = null) {
  const eventId = explicitEventId || (await db.findTicketEventIdByCode(code))
  if (eventId) {
    const active = await db.isModuleEnabled(eventId, 'check_in')
    if (!active) {
      throw new AppError('Modul check_in sedang tidak aktif pada event ini.', 403, 'MODULE_DISABLED')
    }
    if (user && user.role !== 'admin') {
      const perms = await getUserEventPermissions(user, eventId)
      if (!perms.includes('Manage Check-in')) {
        throw new AppError(
          'Akses ditolak: Anda tidak memiliki izin "Manage Check-in" untuk event ini.',
          403,
          'FORBIDDEN_PERMISSION'
        )
      }
    }
  }
}

router.post('/tickets/validate', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, validateBody(checkinSchema), asyncHandler(async (req, res) => {
  await assertTicketCheckinPermission(req.user, req.validatedBody.code, req.validatedBody.event_id || null)
  const result = await db.validateOrCheckIn(
    req.validatedBody.code,
    req.validatedBody.station,
    req.user.id,
    false,
    req.validatedBody.event_id || null,
    req.validatedBody.mode || 'qr'
  )
  return sendSuccess(res, result, 'Tiket valid dan siap untuk check-in.')
}))

router.get('/events/:id/check-ins', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Manage Check-in'), requireEventModule('check_in'), asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.listCheckins(req.params.id))
}))

router.post('/tickets/check-in', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, validateBody(checkinSchema), asyncHandler(async (req, res) => {
  await assertTicketCheckinPermission(req.user, req.validatedBody.code, req.validatedBody.event_id || null)
  const result = await db.validateOrCheckIn(
    req.validatedBody.code,
    req.validatedBody.station,
    req.user.id,
    true,
    req.validatedBody.event_id || null,
    req.validatedBody.mode || 'qr'
  )
  return sendSuccess(res, result, 'Check-in berhasil.')
}))

export default router
