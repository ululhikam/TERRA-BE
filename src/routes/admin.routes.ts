import crypto from 'node:crypto'
import { Router } from 'express'
import { requireAuth } from '../middleware/auth.middleware.js'
import { requireAdmin } from '../middleware/role.middleware.js'
import { validateBody } from '../middleware/validate.middleware.js'
import {
  adminBillingCreateSchema,
  adminCreateOrganizerSchema,
  adminEventCreateSchema,
  adminEventUpdateSchema,
  adminOrderCreateSchema,
  adminOrderUpdateSchema,
  adminOrgCreateSchema,
  adminOrgUpdateSchema,
  adminPlanCreateSchema,
  adminPlanUpdateSchema,
  adminPlatformFeeUpdateSchema,
  adminReportCreateSchema,
  adminReportUpdateSchema,
  adminSystemLogBulkUpdateSchema,
  adminSystemLogCreateSchema,
  adminSystemLogUpdateSchema,
  adminUpdateSubscriptionSchema,
  adminUserCreateSchema,
  adminUserStatusSchema,
  adminUserUpdateSchema,
  billingVerifySchema,
  bundleUpsertSchema,
  categorySchema,
  moderationNoteSchema,
  promoUpsertSchema,
  verificationReviewSchema
} from '../validators/schemas.js'
import { isSupabaseEnabled, supabaseAdmin } from '../config/supabase.js'
import { hashPassword } from '../utils/crypto.js'
import * as db from '../repositories/db.js'
import * as pricingDb from '../repositories/pricing.db.js'
import * as systemLogService from '../services/system-log.service.js'
import { sendSuccess, AppError, asyncHandler } from '../utils/response.js'

const router = Router()

router.use('/admin', requireAuth, requireAdmin)

router.get('/admin/dashboard', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.getAdminDashboard())
}))

router.get('/admin/users', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listAdminUsers())
}))

router.post('/admin/users', validateBody(adminUserCreateSchema), asyncHandler(async (req, res) => {
  const { full_name, email, phone, password, role, organization_name, plan, duration_days } = req.validatedBody
  let authUserId: string | undefined
  if (isSupabaseEnabled && supabaseAdmin) {
    const { data: createdData, error: createError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name, role, ...(organization_name ? { organization_name } : {}) }
    })
    if (createError && !(createError.message || '').toLowerCase().includes('already')) {
      throw new AppError('Gagal membuat akun autentikasi user.', 400, 'AUTH_CREATE_FAILED')
    }
    if (createdData?.user?.id) {
      authUserId = createdData.user.id
    }
  }

  const result = await db.adminCreateUser({
    id: authUserId,
    full_name,
    email,
    phone,
    password_hash: hashPassword(password),
    role,
    organization_name,
    plan,
    duration_days
  })
  return sendSuccess(res, result, `Akun ${role} "${full_name}" berhasil ditambahkan.`, 201)
}))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

router.patch('/admin/users/:id', validateBody(adminUserUpdateSchema), asyncHandler(async (req, res) => {
  const rawPassword = req.validatedBody.password
  const body = { ...req.validatedBody }
  if (body.password) {
    body.password_hash = hashPassword(body.password)
    delete body.password
  }
  const updated = await db.adminUpdateUser(req.params.id, body, req.user.id)
  if (isSupabaseEnabled && supabaseAdmin && UUID_RE.test(req.params.id)) {
    const sbPatch: Record<string, any> = {}
    if (body.email) sbPatch.email = body.email
    if (rawPassword) sbPatch.password = rawPassword
    if (Object.keys(sbPatch).length > 0) {
      await supabaseAdmin.auth.admin.updateUserById(req.params.id, sbPatch).catch(() => {})
    }
  }
  return sendSuccess(res, updated, `Data pengguna "${updated.full_name || updated.email}" diperbarui.`)
}))

router.delete('/admin/users/:id', asyncHandler(async (req, res) => {
  const result = await db.adminDeleteUser(req.params.id, req.user.id)
  if (isSupabaseEnabled && supabaseAdmin && UUID_RE.test(req.params.id)) {
    await supabaseAdmin.auth.admin.deleteUser(req.params.id).catch(() => {})
  }
  return sendSuccess(res, result, 'Pengguna berhasil dihapus.')
}))

router.patch('/admin/users/:id/status', validateBody(adminUserStatusSchema), asyncHandler(async (req, res) => {
  if (req.params.id === req.user.id && req.validatedBody.is_suspended) {
    throw new AppError('Tidak dapat menangguhkan akun Superadmin yang sedang aktif digunakan.', 400, 'CANNOT_SUSPEND_SELF')
  }
  const user = await db.updateAdminUserStatus(req.params.id, req.validatedBody.is_suspended)
  if (isSupabaseEnabled && supabaseAdmin && UUID_RE.test(req.params.id)) {
    await supabaseAdmin.auth.admin
      .updateUserById(req.params.id, {
        ban_duration: req.validatedBody.is_suspended ? '876000h' : 'none'
      })
      .catch(() => {})
  }
  return sendSuccess(res, user, 'Status user diperbarui.')
}))

router.post('/admin/organizers', validateBody(adminCreateOrganizerSchema), asyncHandler(async (req, res) => {
  const { full_name, organization_name, email, phone, password, plan, duration_days } = req.validatedBody

  let authUserId = `orgu-${crypto.randomUUID()}`
  if (isSupabaseEnabled && supabaseAdmin) {
    const { data: createdData, error: createError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name, role: 'organizer', organization_name }
    })
    if (createError && !(createError.message || '').toLowerCase().includes('already')) {
      throw new AppError('Gagal membuat akun autentikasi organizer.', 400, 'AUTH_CREATE_FAILED')
    }
    if (createdData?.user?.id) {
      authUserId = createdData.user.id
    }
  }

  const result = await db.createAdminOrganizer({
    id: authUserId,
    full_name,
    organization_name,
    email,
    phone,
    password_hash: hashPassword(password),
    plan,
    duration_days
  })

  return sendSuccess(
    res,
    result,
    `Akun Organizer "${full_name}" berhasil ditambahkan dan aktif selama ${duration_days} hari.`,
    201
  )
}))

router.patch('/admin/organizers/:id/subscription', validateBody(adminUpdateSubscriptionSchema), asyncHandler(async (req, res) => {
  const updated = await db.updateOrganizerSubscription(req.params.id, req.validatedBody)
  return sendSuccess(res, updated, 'Status langganan Organizer berhasil diperbarui.')
}))

router.get('/admin/organizations', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listAllOrganizations())
}))

router.post('/admin/organizations', validateBody(adminOrgCreateSchema), asyncHandler(async (req, res) => {
  const org = await db.adminCreateOrganization(req.validatedBody)
  return sendSuccess(res, org, `Organisasi "${org.name}" berhasil ditambahkan.`, 201)
}))

router.patch('/admin/organizations/:id', validateBody(adminOrgUpdateSchema), asyncHandler(async (req, res) => {
  const updated = await db.updateOrganization(req.params.id, req.validatedBody, req.user.id)
  return sendSuccess(res, updated, `Data organisasi "${updated.name}" diperbarui.`)
}))

router.delete('/admin/organizations/:id', asyncHandler(async (req, res) => {
  const result = await db.deleteOrganization(req.params.id)
  return sendSuccess(res, result, 'Organisasi berhasil dihapus.')
}))

router.get('/admin/verifications', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listVerifications())
}))

router.post('/admin/verifications/:id/review', validateBody(verificationReviewSchema), asyncHandler(async (req, res) => {
  const result = await db.reviewVerification(
    req.params.id,
    req.validatedBody.status,
    req.validatedBody.notes,
    req.user.id
  )
  const label = result.verification?.verification_status || 'reviewed'
  return sendSuccess(res, result, `Organisasi berhasil di-${label}.`)
}))

router.get('/admin/events', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listAdminEvents())
}))

router.post('/admin/events', validateBody(adminEventCreateSchema), asyncHandler(async (req, res) => {
  const { status, publication_status, is_featured, ...createPayload } = req.validatedBody
  const created = await db.createEvent(createPayload, req.user)
  const adminPatch: Record<string, any> = {}
  if (status) adminPatch.status = status
  if (publication_status) {
    adminPatch.publication_status = publication_status
    if (publication_status === 'Published') {
      adminPatch.published_at = created.published_at || new Date()
    }
  }
  if (is_featured !== undefined) adminPatch.is_featured = Boolean(is_featured)
  const finalEvent = Object.keys(adminPatch).length
    ? await db.updateEvent(created.id, adminPatch, undefined, req.user.id)
    : created
  return sendSuccess(res, finalEvent, `Event "${finalEvent.title}" berhasil dibuat.`, 201)
}))

router.patch('/admin/events/:id', validateBody(adminEventUpdateSchema), asyncHandler(async (req, res) => {
  const { schedules, ...rest } = req.validatedBody
  const patch: Record<string, any> = { ...rest }
  if (patch.publication_status === 'Published') {
    const current = await db.getEventOrThrow(req.params.id)
    patch.published_at = current.published_at || new Date()
  }
  const updated = await db.updateEvent(req.params.id, patch, schedules, req.user.id)
  return sendSuccess(res, updated, `Event "${updated.title}" diperbarui.`)
}))

router.delete('/admin/events/:id', asyncHandler(async (req, res) => {
  const result = await db.softDeleteEvent(req.params.id)
  return sendSuccess(res, result, 'Event berhasil dihapus.')
}))

router.post('/admin/events/:id/publish', asyncHandler(async (req, res) => {
  const current = await db.getEventOrThrow(req.params.id)
  const nextStatus = ['Draft', 'Preparation', 'Cancelled'].includes(current.status)
    ? 'Published'
    : current.status || 'Published'
  const evt = await db.updateEvent(
    req.params.id,
    {
      publication_status: 'Published',
      status: nextStatus,
      published_at: current.published_at || new Date()
    },
    undefined,
    req.user.id
  )
  return sendSuccess(res, evt, `Event "${evt.title}" berhasil dipublikasikan ke marketplace.`)
}))

router.post('/admin/events/:id/unpublish', asyncHandler(async (req, res) => {
  const evt = await db.updateEvent(req.params.id, { publication_status: 'Unpublished' }, undefined, req.user.id)
  return sendSuccess(res, evt, `Publikasi event "${evt.title}" ditarik (Unpublished).`)
}))

router.post('/admin/events/:id/approve', validateBody(moderationNoteSchema), asyncHandler(async (req, res) => {
  const result = await db.moderateEvent(req.params.id, 'approve', req.user.id, req.validatedBody?.notes)
  return sendSuccess(res, result, 'Event disetujui (Approved) dan siap dipublikasikan oleh Organizer.')
}))

router.post('/admin/events/:id/request-revision', validateBody(moderationNoteSchema), asyncHandler(async (req, res) => {
  const result = await db.moderateEvent(req.params.id, 'request_revision', req.user.id, req.validatedBody?.notes)
  return sendSuccess(res, result, 'Permintaan revisi dikirim ke Organizer.')
}))

router.post('/admin/events/:id/reject', validateBody(moderationNoteSchema), asyncHandler(async (req, res) => {
  const result = await db.moderateEvent(req.params.id, 'reject', req.user.id, req.validatedBody?.notes)
  return sendSuccess(res, result, 'Event berhasil di-reject.')
}))

router.post('/admin/events/:id/suspend', validateBody(moderationNoteSchema), asyncHandler(async (req, res) => {
  const result = await db.moderateEvent(req.params.id, 'suspend', req.user.id, req.validatedBody?.notes)
  return sendSuccess(res, result, 'Event berhasil di-suspend.')
}))

router.get('/admin/moderation', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listModerationLogs())
}))

router.get('/admin/categories', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listAllCategories())
}))

router.post('/admin/categories', validateBody(categorySchema), asyncHandler(async (req, res) => {
  const cat = await db.createCategory(req.validatedBody)
  return sendSuccess(res, cat, 'Kategori dibuat.', 201)
}))

router.patch('/admin/categories/:id', validateBody(categorySchema.partial()), asyncHandler(async (req, res) => {
  const cat = await db.updateCategory(req.params.id, req.validatedBody)
  return sendSuccess(res, cat, 'Kategori diperbarui.')
}))

router.delete('/admin/categories/:id', asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.deleteCategory(req.params.id), 'Kategori dihapus.')
}))

router.get('/admin/reports', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listReports())
}))

router.post('/admin/reports', validateBody(adminReportCreateSchema), asyncHandler(async (req, res) => {
  const rep = await db.adminCreateReport(req.validatedBody)
  return sendSuccess(res, rep, 'Laporan event berhasil dicatat.', 201)
}))

router.patch('/admin/reports/:id', validateBody(adminReportUpdateSchema), asyncHandler(async (req, res) => {
  const rep = await db.adminUpdateReport(req.params.id, req.validatedBody, req.user.id)
  return sendSuccess(res, rep, 'Laporan diperbarui.')
}))

router.delete('/admin/reports/:id', asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.adminDeleteReport(req.params.id), 'Laporan dihapus.')
}))

router.get('/admin/orders', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listAdminOrders())
}))

router.post('/admin/orders', validateBody(adminOrderCreateSchema), asyncHandler(async (req, res) => {
  const order = await db.adminCreateOrder(req.validatedBody, req.user)
  return sendSuccess(res, order, `Order tiket ${order.order_number} berhasil dibuat.`, 201)
}))

router.patch('/admin/orders/:id', validateBody(adminOrderUpdateSchema), asyncHandler(async (req, res) => {
  const order = await db.adminUpdateOrder(req.params.id, req.validatedBody, req.user)
  return sendSuccess(res, order, `Order ${order.order_number} diperbarui.`)
}))

router.delete('/admin/orders/:id', asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.adminDeleteOrder(req.params.id), 'Order tiket berhasil dihapus.')
}))

router.get('/admin/activity-logs', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await db.listAdminActivityLogs())
}))

// ---------------- PLATFORM ADMIN SYSTEM ERROR LOGS ----------------
router.get('/admin/system-logs', asyncHandler(async (req, res) => {
  const result = await systemLogService.listSystemErrorLogs(req.query as any)
  return sendSuccess(res, result)
}))

router.post('/admin/system-logs', validateBody(adminSystemLogCreateSchema), asyncHandler(async (req, res) => {
  const body = req.validatedBody
  const saved = await systemLogService.recordSystemErrorLog({
    source: body.source,
    severity: body.severity,
    http_method: body.http_method || 'MANUAL',
    path: body.path,
    status_code: body.status_code ?? null,
    error_code: body.error_code,
    message: body.message,
    user_email: body.user_email || null,
    user_name: body.user_name || null,
    user_role: body.user_role || 'customer',
    ip_address: req.ip || null,
    context: { created_by_admin: req.user.id, ...(body.admin_notes ? { admin_notes: body.admin_notes } : {}) }
  })
  return sendSuccess(res, saved, `Tiket log error ${saved.ticket_code} berhasil dicatat.`, 201)
}))

router.post('/admin/system-logs/bulk-update', validateBody(adminSystemLogBulkUpdateSchema), asyncHandler(async (req, res) => {
  const result = await systemLogService.bulkUpdateSystemErrorLogs(req.validatedBody, req.user.id)
  return sendSuccess(res, result, `${result.updated_count} tiket log error diperbarui.`)
}))

router.post('/admin/system-logs/purge-resolved', asyncHandler(async (_req, res) => {
  const result = await systemLogService.purgeResolvedSystemErrorLogs()
  return sendSuccess(res, result, `${result.deleted_count} log tiket resolved/ignored dibersihkan.`)
}))

router.get('/admin/system-logs/:idOrCode', asyncHandler(async (req, res) => {
  const detail = await systemLogService.getSystemErrorLogDetail(req.params.idOrCode)
  return sendSuccess(res, detail)
}))

router.patch('/admin/system-logs/:id', validateBody(adminSystemLogUpdateSchema), asyncHandler(async (req, res) => {
  const updated = await systemLogService.updateSystemErrorLog(req.params.id, req.validatedBody, req.user.id)
  return sendSuccess(res, updated, `Status tiket ${updated.ticket_code} diperbarui menjadi ${updated.status}.`)
}))

router.delete('/admin/system-logs/:id', asyncHandler(async (req, res) => {
  const removed = await systemLogService.deleteSystemErrorLog(req.params.id)
  return sendSuccess(res, removed, `Tiket log ${removed.ticket_code} dihapus.`)
}))

// ---------------- PLATFORM ADMIN PRICING & BILLING ----------------
router.get('/admin/pricing/overview', asyncHandler(async (_req, res) => {
  return sendSuccess(res, await pricingDb.getAdminPricingOverview())
}))

router.patch('/admin/pricing/platform-fee', validateBody(adminPlatformFeeUpdateSchema), asyncHandler(async (req, res) => {
  const result = await pricingDb.adminUpdateTicketingAdminFeePercent(
    req.validatedBody.ticketing_admin_fee_percent,
    req.user
  )
  return sendSuccess(
    res,
    result,
    `Biaya admin platform tiketing diperbarui menjadi ${result.ticketing_admin_fee_percent}%.`
  )
}))

router.post('/admin/pricing/plans', validateBody(adminPlanCreateSchema), asyncHandler(async (req, res) => {
  const plan = await pricingDb.adminCreatePricingPlan(req.validatedBody, req.user)
  return sendSuccess(res, plan, `Paket ${plan.name} berhasil ditambahkan.`, 201)
}))

router.patch('/admin/pricing/plans/:code', validateBody(adminPlanUpdateSchema), asyncHandler(async (req, res) => {
  const plan = await pricingDb.adminUpdatePricingPlan(req.params.code, req.validatedBody, req.user)
  return sendSuccess(res, plan, `Paket ${plan.name} berhasil diperbarui tanpa mengubah transaksi sebelumnya.`)
}))

router.delete('/admin/pricing/plans/:code', asyncHandler(async (req, res) => {
  const result = await pricingDb.adminDeletePricingPlan(req.params.code, req.user)
  return sendSuccess(res, result, `Paket ${result.code} berhasil dihapus.`)
}))

router.post('/admin/pricing/bundles', validateBody(bundleUpsertSchema), asyncHandler(async (req, res) => {
  const bundle = await pricingDb.adminUpsertBundle(req.validatedBody)
  return sendSuccess(res, bundle, `Bundle ${bundle.name} disimpan.`, 201)
}))

router.patch('/admin/pricing/bundles/:id', validateBody(bundleUpsertSchema.partial()), asyncHandler(async (req, res) => {
  const bundle = await pricingDb.adminUpdateBundle(req.params.id, req.validatedBody)
  return sendSuccess(res, bundle, `Bundle ${bundle.name} diperbarui.`)
}))

router.delete('/admin/pricing/bundles/:id', asyncHandler(async (req, res) => {
  return sendSuccess(res, await pricingDb.adminDeleteBundle(req.params.id), 'Bundle berhasil dihapus.')
}))

router.post('/admin/pricing/promos', validateBody(promoUpsertSchema), asyncHandler(async (req, res) => {
  const promo = await pricingDb.adminCreatePromo(req.validatedBody)
  return sendSuccess(res, promo, `Kode promo ${promo.code} disimpan.`, 201)
}))

router.patch('/admin/pricing/promos/:id', validateBody(promoUpsertSchema.partial()), asyncHandler(async (req, res) => {
  const promo = await pricingDb.adminUpdatePromo(req.params.id, req.validatedBody)
  return sendSuccess(res, promo, `Kode promo ${promo.code} diperbarui.`)
}))

router.delete('/admin/pricing/promos/:id', asyncHandler(async (req, res) => {
  return sendSuccess(res, await pricingDb.adminDeletePromo(req.params.id), 'Kode promo berhasil dihapus.')
}))

router.post('/admin/billing/transactions', validateBody(adminBillingCreateSchema), asyncHandler(async (req, res) => {
  const tx = await pricingDb.adminCreateBillingTransaction(req.validatedBody, req.user)
  return sendSuccess(res, tx, `Invoice ${tx.invoice_number} berhasil dibuat.`, 201)
}))

router.post('/admin/billing/transactions/:txId/verify', validateBody(billingVerifySchema), asyncHandler(async (req, res) => {
  const tx = await pricingDb.adminVerifyBillingTransaction(req.params.txId, req.user, req.validatedBody)
  return sendSuccess(res, tx, `Transaksi ${tx.invoice_number} diperbarui ke status ${tx.status}.`)
}))

router.delete('/admin/billing/transactions/:txId', asyncHandler(async (req, res) => {
  const result = await pricingDb.adminDeleteBillingTransaction(req.params.txId, req.user)
  return sendSuccess(res, result, 'Transaksi billing dihapus.')
}))

export default router
