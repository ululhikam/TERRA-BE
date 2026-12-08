import { Router } from 'express'
import { requireAuth } from '../middleware/auth.middleware.js'
import {
  requireActiveSubscription,
  requireEventPermission,
  requireOrganizerOrAdmin,
  requireResourceEventAccess
} from '../middleware/role.middleware.js'
import { requireEventModule } from '../middleware/module.middleware.js'
import { validateBody } from '../middleware/validate.middleware.js'
import { participantCreateSchema, participantUpdateSchema } from '../validators/schemas.js'
import * as db from '../repositories/db.js'
import { AppError, sendSuccess, asyncHandler } from '../utils/response.js'

const router = Router()

router.use('/participants', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription)

function csvCell(val) {
  let str = String(val ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  if (/^[=+\-@\t\r]/.test(str) && !/^-\d+(\.\d+)?$/.test(str)) {
    str = `'${str}`
  }
  return `"${str.replace(/"/g, '""')}"`
}

function formatCsvPhone(phone) {
  const raw = String(phone ?? '').trim()
  if (!raw) return '-'
  return raw.replace(/^\+62\s*/, '0').replace(/\s+/g, ' ').trim()
}

function formatCsvDateTime(value) {
  if (!value) return '-'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(d)
}

async function assertCanMutateParticipants(user, eventId, allowCheckinOnly = false) {
  if (user.role === 'admin') return
  const perms = await db.getUserEventPermissions(user, eventId)
  const allowed = allowCheckinOnly ? ['Edit Event', 'Manage Tickets', 'Manage Check-in'] : ['Edit Event', 'Manage Tickets']
  const canMutate = perms.some((p) => allowed.includes(p))
  if (!canMutate) {
    throw new AppError('Role Anda hanya memiliki akses lihat atau check-in peserta.', 403, 'FORBIDDEN_PERMISSION')
  }
}

router.get('/events/:id/participants', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Participants'), requireEventModule('participants'), asyncHandler(async (req, res) => {
  const list = await db.listParticipants(req.params.id, req.query)
  return sendSuccess(res, list)
}))

router.get('/events/:id/participants/export', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventPermission('View Participants'), requireEventModule('participants'), asyncHandler(async (req, res) => {
  const [evt, list] = await Promise.all([
    db.getEventOrThrow(req.params.id).catch(() => null),
    db.listParticipants(req.params.id)
  ])
  const customFields = Array.isArray((evt as any)?.checkout_form_config?.custom_fields)
    ? (evt as any).checkout_form_config.custom_fields
    : []
  const header = [
    'No',
    'Nama Lengkap',
    'Email',
    'No. WhatsApp',
    'Asal Institusi',
    'NIM / ID Anggota',
    ...customFields.map((f: any) => f.label || f.key),
    'Jenis Tiket',
    'Kode Tiket',
    'Status Registrasi',
    'Status Kehadiran',
    'Waktu Daftar'
  ]
    .map(csvCell)
    .join(',')
  const rows = list
    .map((p, idx) => {
      const reg = p?.registration_data && typeof p.registration_data === 'object' ? p.registration_data : {}
      const institution = reg.institution || p?.institution || '-'
      const memberId = reg.member_id || p?.member_id || '-'
      const customVals = customFields.map((f: any) => {
        const val = reg[f.key]
        if (f.type === 'checkbox') return val === true ? 'Ya' : 'Tidak'
        return val !== undefined && val !== null && String(val).trim() !== '' ? String(val) : '-'
      })
      return [
        idx + 1,
        p.full_name,
        p.email,
        formatCsvPhone(p.phone),
        institution,
        memberId,
        ...customVals,
        p.ticket_type || '-',
        p.ticket_code || '-',
        p.registration_status || 'Confirmed',
        p.checked_in ? 'Sudah Hadir' : 'Belum Check-in',
        formatCsvDateTime(p.created_at)
      ]
        .map(csvCell)
        .join(',')
    })
    .join('\r\n')
  const csvBody = `\uFEFF${header}${rows ? `\r\n${rows}` : ''}`
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="participants-${req.params.id}.csv"`)
  return res.status(200).send(csvBody)
}))

router.post('/events/:id/participants', requireAuth, requireOrganizerOrAdmin, requireActiveSubscription, requireEventModule('participants'), requireEventPermission('View Participants'), validateBody(participantCreateSchema), asyncHandler(async (req, res) => {
  await assertCanMutateParticipants(req.user, req.params.id)
  const p = await db.createManualParticipant(req.params.id, req.validatedBody)
  return sendSuccess(res, p, 'Peserta manual berhasil didaftarkan.', 201)
}))

router.get(
  '/participants/:id',
  requireAuth,
  requireOrganizerOrAdmin,
  requireResourceEventAccess({
    resolveEventId: db.findParticipantEventId,
    moduleKey: 'participants',
    permission: 'View Participants'
  }),
  asyncHandler(async (req, res) => {
    return sendSuccess(res, await db.findParticipantById(req.params.id))
  })
)

router.patch(
  '/participants/:id',
  requireAuth,
  requireOrganizerOrAdmin,
  requireResourceEventAccess({
    resolveEventId: db.findParticipantEventId,
    moduleKey: 'participants',
    permission: 'View Participants'
  }),
  validateBody(participantUpdateSchema),
  asyncHandler(async (req, res) => {
    const keys = Object.keys(req.validatedBody || {})
    if (keys.length === 0) {
      throw new AppError('Tidak ada data peserta yang diubah.', 400, 'EMPTY_UPDATE')
    }
    const isCheckinOnly = keys.every((k) => k === 'checked_in')
    await assertCanMutateParticipants(req.user, req.resolvedEventId, isCheckinOnly)
    const p = await db.updateParticipant(req.params.id, req.validatedBody, req.user.id)
    return sendSuccess(res, p, 'Data peserta diperbarui.')
  })
)

router.delete(
  '/participants/:id',
  requireAuth,
  requireOrganizerOrAdmin,
  requireResourceEventAccess({
    resolveEventId: db.findParticipantEventId,
    moduleKey: 'participants',
    permission: 'View Participants'
  }),
  asyncHandler(async (req, res) => {
    await assertCanMutateParticipants(req.user, req.resolvedEventId)
    return sendSuccess(res, await db.deleteParticipant(req.params.id), 'Peserta dihapus.')
  })
)

export default router
