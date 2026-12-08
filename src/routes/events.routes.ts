import { Router } from 'express'
import { env } from '../config/env.js'
import { requireAuth } from '../middleware/auth.middleware.js'
import {
  requireActiveSubscription,
  requireDirectOrganizerSubscription,
  requireEventPermission,
  requireOrganizerOrAdmin
} from '../middleware/role.middleware.js'
import { requireEventModule } from '../middleware/module.middleware.js'
import { validateBody, validateQuery } from '../middleware/validate.middleware.js'
import {
  eventCreateSchema,
  eventUpdateSchema,
  checkoutFormConfigSchema,
  eventsListQuerySchema,
  moduleConfigSchema,
  bulkModulesSchema,
  teamMemberSchema
} from '../validators/schemas.js'
import * as db from '../repositories/db.js'
import * as pricingDb from '../repositories/pricing.db.js'
import { MODULE_CATALOG } from '../repositories/store.js'
import { sendTeamInviteEmail } from '../services/email.service.js'
import { sendSuccess, AppError, asyncHandler } from '../utils/response.js'

const router = Router()

router.get('/events', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, validateQuery(eventsListQuerySchema), asyncHandler(async (req, res) => {
  const { organization_id, status } = req.validatedQuery
  const list = await db.listEventsForUser(req.user, { organization_id, status })
  return sendSuccess(res, list)
}))

router.post('/events', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, validateBody(eventCreateSchema), asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') {
    const { org, allowed } = await db.isOrgMember(req.validatedBody.organization_id, req.user)
    if (!allowed) {
      throw new AppError('Anda tidak terdaftar sebagai anggota organisasi ini.', 403, 'FORBIDDEN_ORG')
    }
    const isCreator = org.created_by === req.user.id
    const orgMember = (org.members || []).find(
      (m: any) =>
        m.status === 'active' &&
        (m.user_id === req.user.id || (req.user.email && m.email?.toLowerCase() === req.user.email.toLowerCase()))
    )
    if (!isCreator && !['Owner', 'Admin', 'Manager'].includes(orgMember?.role || '')) {
      throw new AppError('Hanya Owner, Admin, atau Manager organisasi yang dapat membuat event baru.', 403, 'ORG_ROLE_FORBIDDEN')
    }
  }
  if (req.validatedBody.parent_event_id) {
    const parent = await db.getEventOrThrow(req.validatedBody.parent_event_id)
    if (parent.organization_id !== req.validatedBody.organization_id) {
      throw new AppError('Parent event harus berasal dari organisasi yang sama.', 403, 'FORBIDDEN_PARENT_EVENT')
    }
  }
  const evt = await db.createEvent(req.validatedBody, req.user)
  return sendSuccess(res, evt, 'Event berhasil dibuat.', 201)
}))

router.get('/events/:id', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Event'), asyncHandler(async (req, res) => {
  const evt = await db.getEnrichedEvent(req.params.id, req.user)
  return sendSuccess(res, evt)
}))

router.get('/events/:id/activity-logs', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Event'), asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.listEventActivityLogs(req.params.id))
}))

router.patch('/events/:id', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Edit Event'), validateBody(eventUpdateSchema), asyncHandler(async (req, res) => {
  const { schedules, ...rest } = req.validatedBody
  const current = await db.getEventOrThrow(req.params.id)
  if (req.user.role !== 'admin' && current.publication_status === 'Suspended' && (rest.status !== undefined || (rest as any).publication_status !== undefined)) {
    throw new AppError('Event sedang ditangguhkan oleh Admin dan statusnya tidak dapat diubah.', 403, 'EVENT_SUSPENDED')
  }
  if (rest.parent_event_id) {
    if (rest.parent_event_id === req.params.id) {
      throw new AppError('Event tidak dapat menjadi parent bagi dirinya sendiri.', 400, 'INVALID_PARENT_EVENT')
    }
    const parent = await db.getEventOrThrow(rest.parent_event_id)
    if (parent.organization_id !== current.organization_id) {
      throw new AppError('Parent event harus berasal dari organisasi yang sama.', 403, 'FORBIDDEN_PARENT_EVENT')
    }
  }
  const evt = await db.updateEvent(req.params.id, rest, schedules, req.user.id)
  return sendSuccess(res, evt, 'Data event diperbarui.')
}))

router.patch(
  '/events/:id/checkout-form',
  requireAuth,
  requireOrganizerOrAdmin,
  requireActiveSubscription,
  requireEventPermission('Manage Tickets'),
  validateBody(checkoutFormConfigSchema),
  asyncHandler(async (req, res) => {
    const evt = await db.updateEvent(
      req.params.id,
      { checkout_form_config: req.validatedBody },
      undefined,
      req.user.id
    )
    return sendSuccess(res, evt, 'Pengaturan form checkout berhasil diperbarui.')
  })
)

router.delete('/events/:id', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Edit Event'), asyncHandler(async (req, res) => {
  const result = await db.softDeleteEvent(req.params.id)
  return sendSuccess(res, result, 'Event berhasil dihapus.')
}))

router.post('/events/:id/duplicate', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireEventPermission('Edit Event'), asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') {
    const sourceEvt = await db.getEventOrThrow(req.params.id)
    const { org, allowed } = await db.isOrgMember(sourceEvt.organization_id, req.user)
    if (!allowed) {
      throw new AppError('Anda tidak terdaftar sebagai anggota organisasi ini.', 403, 'FORBIDDEN_ORG')
    }
    const isCreator = org.created_by === req.user.id
    const orgMember = (org.members || []).find(
      (m: any) =>
        m.status === 'active' &&
        (m.user_id === req.user.id || (req.user.email && m.email?.toLowerCase() === req.user.email.toLowerCase()))
    )
    if (!isCreator && !['Owner', 'Admin', 'Manager'].includes(orgMember?.role || '')) {
      throw new AppError('Hanya Owner, Admin, atau Manager organisasi yang dapat menduplikasi event.', 403, 'ORG_ROLE_FORBIDDEN')
    }
  }
  const copy = await db.duplicateEvent(req.params.id, req.user)
  return sendSuccess(res, copy, 'Event berhasil diduplikasi.', 201)
}))

async function publishEventDirectly(eventId: string, userId: string) {
  const current = await db.getEventOrThrow(eventId)
  if (current.publication_status === 'Suspended') {
    throw new AppError('Event sedang ditangguhkan oleh Admin dan tidak dapat dipublikasikan.', 403, 'EVENT_SUSPENDED')
  }
  return db.updateEvent(
    eventId,
    {
      publication_status: 'Published',
      status: 'Published',
      published_at: current.published_at || new Date()
    },
    undefined,
    userId
  )
}

router.post('/events/:id/submit-review', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Edit Event'), asyncHandler(async (req, res) => {
  const evt = await publishEventDirectly(req.params.id, req.user.id)
  return sendSuccess(res, evt, 'Event dipublikasikan ke marketplace.')
}))

router.post('/events/:id/publish', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Edit Event'), asyncHandler(async (req, res) => {
  const evt = await publishEventDirectly(req.params.id, req.user.id)
  return sendSuccess(res, evt, 'Event dipublikasikan ke marketplace.')
}))

router.post('/events/:id/unpublish', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Edit Event'), asyncHandler(async (req, res) => {
  const current = await db.getEventOrThrow(req.params.id)
  if (current.publication_status === 'Suspended' && req.user.role !== 'admin') {
    throw new AppError('Event yang ditangguhkan oleh Admin tidak dapat diubah status publikasinya.', 403, 'EVENT_SUSPENDED')
  }
  const evt = await db.updateEvent(req.params.id, { publication_status: 'Unpublished' }, undefined, req.user.id)
  return sendSuccess(res, evt, 'Publikasi event ditarik dari marketplace.')
}))

// Event Modules Configuration
router.get('/events/:id/modules', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Event'), asyncHandler(async (req, res) => {
  const [evt, entitlement] = await Promise.all([
    db.getEventOrThrow(req.params.id),
    pricingDb.ensureEventEntitlement(req.params.id)
  ])
  const allowedSet = new Set(entitlement.allowed_modules || [])
  const modules = MODULE_CATALOG.map((m) => ({
    ...m,
    is_enabled: evt.enabled_modules.includes(m.key),
    allowed_by_plan: m.key === 'event_profile' || allowedSet.has(m.key),
    requires_upgrade: m.key !== 'event_profile' && !allowedSet.has(m.key)
  }))
  return sendSuccess(res, { event_id: evt.id, enabled_modules: evt.enabled_modules, entitlement, modules })
}))

router.put('/events/:id/modules', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Edit Event'), validateBody(bulkModulesSchema), asyncHandler(async (req, res) => {
  const enabled = await db.setEventModules(req.params.id, req.validatedBody.enabled_modules, req.user)
  return sendSuccess(res, { enabled_modules: enabled }, 'Konfigurasi modul disimpan.')
}))

router.get('/events/:id/modules/:moduleKey', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Event'), asyncHandler(async (req, res) => {
  const evt = await db.getEventOrThrow(req.params.id)
  const mod = MODULE_CATALOG.find((m) => m.key === req.params.moduleKey)
  if (!mod) throw new AppError('Modul tidak ditemukan.', 404, 'INVALID_MODULE')
  return sendSuccess(res, { ...mod, is_enabled: evt.enabled_modules.includes(mod.key) })
}))

router.patch('/events/:id/modules/:moduleKey', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Edit Event'), validateBody(moduleConfigSchema), asyncHandler(async (req, res) => {
  const enabledModules = await db.toggleEventModule(
    req.params.id,
    req.params.moduleKey,
    req.validatedBody.is_enabled,
    req.user
  )
  return sendSuccess(res, { enabled_modules: enabledModules }, 'Status modul diperbarui.')
}))

// Team & Access Management per Event
router.get('/events/:id/team', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Event'), requireEventModule('team'), asyncHandler(async (req, res) => {
  return sendSuccess(res, await db.listTeamMembers(req.params.id))
}))

async function assertSafeTeamMutation(eventId: string, actor: any, requestedRole?: string, targetMemberId?: string) {
  if (actor.role === 'admin') return
  const members = targetMemberId ? await db.listTeamMembers(eventId) : []
  const target = targetMemberId ? (members || []).find((m: any) => m.id === targetMemberId) : null
  const touchesPrivilegedRole =
    ['Owner', 'Admin'].includes(String(requestedRole || '')) ||
    ['Owner', 'Admin'].includes(String(target?.role || ''))

  if (touchesPrivilegedRole) {
    const evt = await db.getEventOrThrow(eventId)
    const { org } = await db.isOrgMember(evt.organization_id, actor)
    const isOrgOwnerOrAdmin =
      evt.created_by === actor.id ||
      org?.created_by === actor.id ||
      (org?.members || []).some(
        (m: any) =>
          m.status === 'active' &&
          (m.user_id === actor.id || (actor.email && m.email?.toLowerCase() === actor.email.toLowerCase())) &&
          ['Owner', 'Admin'].includes(m.role)
      )
    if (!isOrgOwnerOrAdmin) {
      throw new AppError('Hanya Owner atau Admin organisasi yang dapat mengubah atau menetapkan role Owner/Admin.', 403, 'FORBIDDEN_ROLE_ASSIGNMENT')
    }
  }
  if (
    target &&
    ((target.user_id && target.user_id === actor.id) ||
      (actor.email && target.email?.toLowerCase() === actor.email.toLowerCase()))
  ) {
    throw new AppError('Anda tidak dapat mengubah hak akses akun Anda sendiri.', 403, 'FORBIDDEN_SELF_ESCALATION')
  }
}

router.post('/events/:id/team', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Manage Team'), requireEventModule('team'), validateBody(teamMemberSchema), asyncHandler(async (req, res) => {
  await assertSafeTeamMutation(req.params.id, req.user, req.validatedBody.role)
  const { evt, member, inviteToken, permissions } = await db.createTeamInvite(req.params.id, req.validatedBody, req.user)
  const inviteUrl = `${env.frontendUrl}/accept-invite?token=${inviteToken}`
  const emailStatus = await sendTeamInviteEmail({
    to: member.email,
    inviteeName: member.name,
    inviterName: req.user?.full_name || 'Organizer',
    eventTitle: evt.title,
    role: member.role,
    department: member.department,
    permissions,
    inviteUrl
  })

  return sendSuccess(
    res,
    {
      member,
      invite_url: inviteUrl,
      email_status: emailStatus
    },
    emailStatus.sent
      ? 'Undangan panitia dikirim via email (Resend).'
      : 'Anggota panitia ditambahkan. Bagikan tautan undangan secara manual atau lengkapi RESEND_API_KEY.',
    201
  )
}))

router.patch('/events/:id/team/:memberId', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Manage Team'), requireEventModule('team'), validateBody(teamMemberSchema.partial()), asyncHandler(async (req, res) => {
  await assertSafeTeamMutation(req.params.id, req.user, req.validatedBody.role, req.params.memberId)
  const member = await db.updateTeamMember(req.params.id, req.params.memberId, req.validatedBody)
  return sendSuccess(res, member, 'Hak akses anggota diperbarui.')
}))

router.delete('/events/:id/team/:memberId', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('Manage Team'), requireEventModule('team'), asyncHandler(async (req, res) => {
  await assertSafeTeamMutation(req.params.id, req.user, undefined, req.params.memberId)
  const result = await db.deleteTeamMember(req.params.id, req.params.memberId)
  return sendSuccess(res, result, 'Anggota panitia dihapus.')
}))

export default router
