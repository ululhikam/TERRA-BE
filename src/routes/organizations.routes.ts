import { Router } from 'express'
import { requireAuth } from '../middleware/auth.middleware.js'
import {
  requireDirectOrganizerSubscription,
  requireOrganizerOrAdmin,
  requireOrgMembership,
  requireOrgRole
} from '../middleware/role.middleware.js'
import { validateBody } from '../middleware/validate.middleware.js'
import {
  organizationCreateSchema,
  organizationMemberSchema,
  organizationMemberUpdateSchema,
  organizationUpdateSchema,
  orgVerificationSchema
} from '../validators/schemas.js'
import * as db from '../repositories/db.js'
import { sendSuccess, AppError, asyncHandler } from '../utils/response.js'

const router = Router()

router.get('/organizations', requireAuth, requireOrganizerOrAdmin, asyncHandler(async (req, res) => {
  const list = await db.listOrganizationsForUser(req.user)
  return sendSuccess(res, list)
}))

router.post('/organizations', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, validateBody(organizationCreateSchema), asyncHandler(async (req, res) => {
  const org = await db.createOrganization(req.validatedBody, req.user)
  return sendSuccess(res, org, 'Organisasi berhasil dibuat.', 201)
}))

router.get('/organizations/:id', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgMembership, asyncHandler(async (req, res) => {
  const org = await db.findOrganizationById(req.params.id)
  if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
  return sendSuccess(res, org)
}))

router.patch('/organizations/:id', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgRole('Owner', 'Admin'), validateBody(organizationUpdateSchema), asyncHandler(async (req, res) => {
  const org = await db.updateOrganization(req.params.id, req.validatedBody, req.user.id)
  return sendSuccess(res, org, 'Organisasi diperbarui.')
}))

router.delete('/organizations/:id', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgRole('Owner'), asyncHandler(async (req, res) => {
  const result = await db.deleteOrganization(req.params.id)
  return sendSuccess(res, result, 'Organisasi dihapus.')
}))

router.post('/organizations/:id/verification', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgRole('Owner', 'Admin'), validateBody(orgVerificationSchema), asyncHandler(async (req, res) => {
  const ver = await db.createOrgVerification(req.params.id, req.user.id, req.validatedBody.documents)
  return sendSuccess(res, ver, 'Pengajuan verifikasi dikirim ke Admin.', 201)
}))

router.get('/organizations/:id/activity-logs', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgMembership, asyncHandler(async (req, res) => {
  const logs = await db.listOrganizationActivityLogs(req.params.id)
  return sendSuccess(res, logs)
}))

router.get('/organizations/:id/members', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgMembership, asyncHandler(async (req, res) => {
  const org = await db.findOrganizationById(req.params.id)
  if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
  return sendSuccess(res, org.members || [])
}))

async function assertSafeOrgMemberMutation(orgId: string, actor: any, { targetMemberId = null, requestedRole = null }: { targetMemberId?: string | null; requestedRole?: string | null } = {}) {
  if (actor?.role === 'admin') return
  const org = await db.findOrganizationById(orgId)
  if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
  const actorEmail = String(actor?.email || '').toLowerCase()
  const isOwner =
    org.created_by === actor?.id ||
    (org.members || []).some(
      (m: any) =>
        m.status === 'active' &&
        m.role === 'Owner' &&
        (m.user_id === actor?.id || (actorEmail && String(m.email || '').toLowerCase() === actorEmail))
    )
  if (requestedRole === 'Owner' && !isOwner) {
    throw new AppError('Hanya Owner organisasi yang dapat menetapkan role Owner.', 403, 'FORBIDDEN_ORG_ROLE')
  }
  if (targetMemberId) {
    const target = (org.members || []).find((m: any) => m.id === targetMemberId)
    if (target) {
      if (target.role === 'Owner' && !isOwner) {
        throw new AppError('Hanya Owner organisasi yang dapat mengubah atau menghapus Owner.', 403, 'FORBIDDEN_ORG_ROLE')
      }
      const isSelf =
        (target.user_id && target.user_id === actor?.id) ||
        (actorEmail && String(target.email || '').toLowerCase() === actorEmail)
      if (isSelf && requestedRole && requestedRole !== target.role) {
        throw new AppError('Anda tidak dapat mengubah role Anda sendiri.', 403, 'FORBIDDEN_SELF_ROLE_CHANGE')
      }
    }
  }
}

router.post('/organizations/:id/members', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgRole('Owner', 'Admin'), validateBody(organizationMemberSchema), asyncHandler(async (req, res) => {
  await assertSafeOrgMemberMutation(req.params.id, req.user, { requestedRole: req.validatedBody?.role || null })
  const member = await db.addOrganizationMember(req.params.id, req.validatedBody)
  return sendSuccess(res, member, 'Anggota organisasi ditambahkan.', 201)
}))

router.patch('/organizations/:id/members/:memberId', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgRole('Owner', 'Admin'), validateBody(organizationMemberUpdateSchema), asyncHandler(async (req, res) => {
  await assertSafeOrgMemberMutation(req.params.id, req.user, {
    targetMemberId: req.params.memberId,
    requestedRole: req.validatedBody?.role || null
  })
  const member = await db.updateOrganizationMember(req.params.id, req.params.memberId, req.validatedBody)
  return sendSuccess(res, member, 'Role anggota diperbarui.')
}))

router.delete('/organizations/:id/members/:memberId', requireAuth, requireOrganizerOrAdmin, requireDirectOrganizerSubscription, requireOrgRole('Owner', 'Admin'), asyncHandler(async (req, res) => {
  await assertSafeOrgMemberMutation(req.params.id, req.user, { targetMemberId: req.params.memberId })
  const result = await db.removeOrganizationMember(req.params.id, req.params.memberId)
  return sendSuccess(res, result, 'Anggota dihapus dari organisasi.')
}))

export default router
