import crypto from 'node:crypto'
import { prisma, isDatabaseConfigured, runTransaction } from '../config/prisma.js'
import { store, MODULE_CATALOG, slugify, computeTicketingPlatformFee } from './store.js'
import * as pricingDb from './pricing.db.js'
import {
  generateOrderNumber,
  generateQrToken,
  generateTicketCode,
  hashQrToken
} from '../utils/crypto.js'
import { parseTicketQrPayload } from '../utils/qrcode.js'
import { filterEventsByDeepSearch } from '../utils/deepSearch.js'
import { normalizeCheckoutFormConfig, validateOrderAttendees } from '../utils/checkoutForm.js'
import { parseEventDateAssumingWib } from '../utils/date.js'
import { AppError } from '../utils/response.js'

export const ALL_EVENT_PERMISSIONS = [
  'View Event',
  'Edit Event',
  'Manage Timeline',
  'Manage Tickets',
  'View Participants',
  'Manage Check-in',
  'View Finance',
  'Manage Team'
]

export function usePrisma() {
  return Boolean(isDatabaseConfigured && prisma)
}

function asArray(val, fallback = []) {
  return Array.isArray(val) ? val : fallback
}

function addDaysIso(dateStr, delta) {
  const clean = String(dateStr || '').trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return String(dateStr || '')
  const d = new Date(clean + 'T00:00:00')
  if (Number.isNaN(d.getTime())) return String(dateStr || '')
  d.setDate(d.getDate() + delta)
  return d.toISOString().slice(0, 10)
}

// =============================================================================
// USERS (SEPARATED TABLES: CUSTOMERS, ORGANIZERS, ADMINS), AUTH & NOTIFICATIONS
// =============================================================================
function roleDelegate(role: any, client: any = prisma): any {
  if (role === 'admin') return client.admin
  if (role === 'organizer') return client.organizer
  return client.customer
}

function getOrderedRoles(roleHint = null) {
  const all = ['customer', 'organizer', 'admin']
  if (roleHint && all.includes(roleHint)) {
    return [roleHint, ...all.filter((r) => r !== roleHint)]
  }
  return all
}

export async function findUserById(id, roleHint = null) {
  if (!id) return null
  if (!usePrisma()) return store.users.find((u) => u.id === id) || null
  for (const role of getOrderedRoles(roleHint)) {
    const found = await roleDelegate(role).findUnique({ where: { id } })
    if (found) return { ...found, role }
  }
  return null
}

export async function findUserByEmail(email, roleHint = null) {
  if (!email) return null
  if (!usePrisma()) {
    const list = roleHint
      ? store.users.filter((u) => u.role === roleHint)
      : store.users
    return list.find((u) => u.email.toLowerCase() === email.toLowerCase()) || null
  }
  const roles = roleHint ? [roleHint] : ['customer', 'organizer', 'admin']
  for (const role of roles) {
    const found = await roleDelegate(role).findFirst({
      where: { email: { equals: email, mode: 'insensitive' } }
    })
    if (found) return { ...found, role }
  }
  return null
}

export async function findUserByIdOrEmail(id, email, roleHint = null) {
  if (!usePrisma()) {
    return (
      store.users.find(
        (u) =>
          (!roleHint || u.role === roleHint) &&
          ((id && u.id === id) || (email && u.email?.toLowerCase() === email.toLowerCase()))
      ) ||
      store.users.find(
        (u) => (id && u.id === id) || (email && u.email?.toLowerCase() === email.toLowerCase())
      ) ||
      null
    )
  }
  for (const role of getOrderedRoles(roleHint)) {
    const found = await roleDelegate(role).findFirst({
      where: {
        OR: [
          ...(id ? [{ id }] : []),
          ...(email ? [{ email: { equals: email, mode: 'insensitive' } }] : [])
        ]
      }
    })
    if (found) return { ...found, role }
  }
  return null
}

export async function upsertUser(payload) {
  const targetRole = ['customer', 'organizer', 'admin'].includes(payload.role)
    ? payload.role
    : 'customer'

  if (!usePrisma()) {
    const idx = store.users.findIndex(
      (u) =>
        (!payload.role || u.role === targetRole) &&
        (u.id === payload.id || (payload.email && u.email?.toLowerCase() === payload.email?.toLowerCase()))
    )
    if (idx === -1) {
      const next = {
        ...payload,
        role: targetRole,
        ...(targetRole === 'organizer'
          ? {
            subscription_plan: payload.subscription_plan ?? 'unsubscribed',
            subscription_status: payload.subscription_status ?? 'unpaid',
            subscription_expires_at:
              payload.subscription_expires_at !== undefined ? payload.subscription_expires_at : null
          }
          : {})
      }
      store.users.push(next)
      return next
    }
    store.users[idx] = { ...store.users[idx], ...payload, role: payload.role ?? store.users[idx].role }
    return store.users[idx]
  }

  const delegate = roleDelegate(targetRole)
  const existing = await delegate.findFirst({
    where: {
      OR: [
        ...(payload.id ? [{ id: payload.id }] : []),
        ...(payload.email ? [{ email: { equals: payload.email, mode: 'insensitive' } }] : [])
      ]
    }
  })

  if (existing) {
    const updated = await delegate.update({
      where: { id: existing.id },
      data: {
        full_name: payload.full_name ?? existing.full_name,
        username: payload.username ?? existing.username,
        password_hash: payload.password_hash ?? existing.password_hash,
        avatar_url: payload.avatar_url ?? existing.avatar_url,
        phone: payload.phone ?? existing.phone,
        bio: payload.bio ?? existing.bio,
        provider: payload.provider ?? existing.provider,
        ...(payload.email_verified !== undefined ? { email_verified: Boolean(payload.email_verified) } : {}),
        ...(payload.otp_code_hash !== undefined ? { otp_code_hash: payload.otp_code_hash } : {}),
        ...(payload.otp_expires_at !== undefined ? { otp_expires_at: payload.otp_expires_at } : {}),
        ...(payload.otp_attempts !== undefined ? { otp_attempts: payload.otp_attempts } : {}),
        ...(targetRole === 'organizer' && payload.subscription_plan !== undefined
          ? { subscription_plan: payload.subscription_plan }
          : {}),
        ...(targetRole === 'organizer' && payload.subscription_status !== undefined
          ? { subscription_status: payload.subscription_status }
          : {}),
        ...(targetRole === 'organizer' && payload.subscription_expires_at !== undefined
          ? { subscription_expires_at: payload.subscription_expires_at }
          : {})
      }
    })
    return { ...updated, role: targetRole }
  }

  const created = await delegate.create({
    data: {
      id: payload.id,
      full_name: payload.full_name,
      username: payload.username || null,
      email: payload.email,
      password_hash: payload.password_hash || null,
      avatar_url: payload.avatar_url || null,
      phone: payload.phone || null,
      bio: payload.bio || null,
      provider: payload.provider || 'email',
      email_verified: payload.email_verified !== undefined ? Boolean(payload.email_verified) : true,
      otp_code_hash: payload.otp_code_hash || null,
      otp_expires_at: payload.otp_expires_at || null,
      otp_attempts: payload.otp_attempts ?? 0,
      is_suspended: Boolean(payload.is_suspended),
      ...(targetRole === 'organizer'
        ? {
          subscription_plan: payload.subscription_plan || 'unsubscribed',
          subscription_status: payload.subscription_status || 'unpaid',
          subscription_expires_at:
            payload.subscription_expires_at !== undefined
              ? payload.subscription_expires_at
              : null
        }
        : {})
    }
  })
  return { ...created, role: targetRole }
}

export async function setUserOtp(userId, { otpCodeHash, otpExpiresAt }, roleHint = null) {
  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === userId)
    if (!user) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
    user.otp_code_hash = otpCodeHash
    user.otp_expires_at = otpExpiresAt
    user.otp_attempts = 0
    return user
  }
  const existing = await findUserById(userId, roleHint)
  if (!existing) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
  const updated = await roleDelegate(existing.role).update({
    where: { id: userId },
    data: {
      otp_code_hash: otpCodeHash,
      otp_expires_at: otpExpiresAt,
      otp_attempts: 0
    }
  })
  return { ...updated, role: existing.role }
}

export async function incrementOtpAttempts(userId, roleHint = null) {
  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === userId)
    if (user) user.otp_attempts = (user.otp_attempts || 0) + 1
    return user
  }
  const existing = await findUserById(userId, roleHint)
  if (!existing) return null
  const updated = await roleDelegate(existing.role).update({
    where: { id: userId },
    data: { otp_attempts: { increment: 1 } }
  })
  return { ...updated, role: existing.role }
}

export function sanitizeUser(user) {
  if (!user) return null
  const { password_hash, otp_code_hash, otp_expires_at, otp_attempts, ...safe } = user
  return safe
}

export async function markUserEmailVerified(userId, roleHint = null) {
  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === userId)
    if (!user) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
    user.email_verified = true
    user.otp_code_hash = null
    user.otp_expires_at = null
    user.otp_attempts = 0
    return user
  }
  const existing = await findUserById(userId, roleHint)
  if (!existing) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
  const updated = await roleDelegate(existing.role).update({
    where: { id: userId },
    data: {
      email_verified: true,
      otp_code_hash: null,
      otp_expires_at: null,
      otp_attempts: 0
    }
  })
  return { ...updated, role: existing.role }
}

export async function resetUserPassword(userId, passwordHash, roleHint = null) {
  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === userId)
    if (!user) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
    user.password_hash = passwordHash
    user.otp_code_hash = null
    user.otp_expires_at = null
    user.otp_attempts = 0
    return sanitizeUser(user)
  }
  const existing = await findUserById(userId, roleHint)
  if (!existing) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
  const updated = await roleDelegate(existing.role).update({
    where: { id: userId },
    data: {
      password_hash: passwordHash,
      otp_code_hash: null,
      otp_expires_at: null,
      otp_attempts: 0
    }
  })
  return sanitizeUser({ ...updated, role: existing.role })
}

export async function updateUnverifiedEmail(userId, oldEmail, newEmail, { otpCodeHash, otpExpiresAt }, roleHint = null) {
  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === userId)
    if (!user) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
    user.email = newEmail
    user.email_verified = false
    user.otp_code_hash = otpCodeHash
    user.otp_expires_at = otpExpiresAt
    user.otp_attempts = 0
    store.organizations.forEach((o) => {
      if (o.created_by === userId && o.email?.toLowerCase() === oldEmail.toLowerCase()) {
        o.email = newEmail
      }
      o.members?.forEach((m) => {
        if (m.user_id === userId) m.email = newEmail
      })
    })
    return user
  }

  const existing = await findUserById(userId, roleHint)
  if (!existing) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')

  return runTransaction(async (tx) => {
    const updatedUser = await roleDelegate(existing.role, tx).update({
      where: { id: userId },
      data: {
        email: newEmail,
        email_verified: false,
        otp_code_hash: otpCodeHash,
        otp_expires_at: otpExpiresAt,
        otp_attempts: 0
      }
    })
    if (existing.role === 'organizer') {
      await tx.organization.updateMany({
        where: { created_by: userId, email: { equals: oldEmail, mode: 'insensitive' } },
        data: { email: newEmail }
      })
      await tx.organizationMember.updateMany({
        where: { user_id: userId, email: { equals: oldEmail, mode: 'insensitive' } },
        data: { email: newEmail }
      })
    }
    return { ...updatedUser, role: existing.role }
  })
}

export async function updateUserProfile(user, patch) {
  if (!usePrisma()) {
    const idx = store.users.findIndex((u) => u.id === user.id)
    if (idx === -1) {
      const created = { id: user.id, email: user.email, role: user.role, ...patch }
      store.users.push(created)
      return created
    }
    store.users[idx] = { ...store.users[idx], ...patch }
    return store.users[idx]
  }
  const targetRole = user.role || 'customer'
  const updated = await roleDelegate(targetRole).upsert({
    where: { id: user.id },
    update: patch,
    create: {
      id: user.id,
      email: user.email,
      full_name: patch.full_name || user.full_name || user.email.split('@')[0],
      ...patch
    }
  })
  return { ...updated, role: targetRole }
}

export async function listNotifications(userId) {
  if (!usePrisma()) return store.notifications.filter((n) => n.user_id === userId)
  return prisma.userNotification.findMany({
    where: { user_id: userId },
    orderBy: { created_at: 'desc' }
  })
}

export async function markNotificationRead(id, userId) {
  if (!usePrisma()) {
    const notif = store.notifications.find((n) => n.id === id && n.user_id === userId)
    if (!notif) throw new AppError('Notifikasi tidak ditemukan.', 404, 'NOT_FOUND')
    notif.is_read = true
    return notif
  }
  const existing = await prisma.userNotification.findFirst({ where: { id, user_id: userId } })
  if (!existing) throw new AppError('Notifikasi tidak ditemukan.', 404, 'NOT_FOUND')
  return prisma.userNotification.update({ where: { id }, data: { is_read: true } })
}

export async function createNotification({
  user_id,
  user_role = 'customer',
  title,
  message,
  type = 'info',
  reference_type = null,
  reference_id = null
}) {
  if (!user_id) return null
  if (!usePrisma()) {
    const notif = {
      id: 'ntf-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      user_id,
      user_role,
      title,
      message,
      type,
      reference_type,
      reference_id,
      is_read: false,
      created_at: new Date().toISOString()
    }
    store.notifications.unshift(notif)
    return notif
  }
  return prisma.userNotification.create({
    data: { user_id, user_role, title, message, type, reference_type, reference_id }
  })
}

export async function logActivity({
  organization_id = null,
  event_id = null,
  user_id = null,
  action,
  entity_type,
  entity_id = null,
  metadata = {}
}) {
  if (!usePrisma()) {
    const entry = {
      id: 'log-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      organization_id,
      event_id,
      user_id,
      action,
      entity_type,
      entity_id,
      metadata,
      created_at: new Date().toISOString()
    }
    store.activityLogs.unshift(entry)
    return entry
  }
  const orgActor = user_id
    ? await prisma.organizer.findUnique({ where: { id: user_id }, select: { id: true } })
    : null
  return prisma.activityLog.create({
    data: {
      organization_id,
      event_id,
      user_id: orgActor?.id || null,
      action,
      entity_type,
      entity_id,
      metadata
    }
  })
}

export async function listOrganizationActivityLogs(organizationId) {
  if (!usePrisma()) {
    return store.activityLogs.filter((l) => l.organization_id === organizationId)
  }
  return prisma.activityLog.findMany({
    where: { organization_id: organizationId },
    orderBy: { created_at: 'desc' },
    take: 100
  })
}

export async function listEventActivityLogs(eventId) {
  if (!usePrisma()) {
    return store.activityLogs.filter((l) => l.event_id === eventId)
  }
  return prisma.activityLog.findMany({
    where: { event_id: eventId },
    orderBy: { created_at: 'desc' },
    take: 100
  })
}

const RESOURCE_EVENT_MAP = {
  schedule: { storeKey: 'schedules', model: 'eventSchedule' },
  task: { storeKey: 'tasks', model: 'eventTask' },
  ticketType: { storeKey: 'ticketTypes', model: 'ticketType' },
  participant: { storeKey: 'participants', model: 'participant' },
  income: { storeKey: 'incomes', model: 'financeIncome' },
  expense: { storeKey: 'expenses', model: 'financeExpense' },
  vendor: { storeKey: 'vendors', model: 'vendor' },
  sponsor: { storeKey: 'sponsors', model: 'sponsor' },
  document: { storeKey: 'documents', model: 'eventDocument' },
  survey: { storeKey: 'surveys', model: 'eventSurvey' }
}

export async function findResourceEventId(type, id) {
  const cfg = RESOURCE_EVENT_MAP[type]
  if (!cfg || !id) return null
  if (!usePrisma()) {
    return (store[cfg.storeKey] || []).find((r) => r.id === id)?.event_id || null
  }
  const row = await prisma[cfg.model].findUnique({ where: { id }, select: { event_id: true } })
  return row?.event_id || null
}

export const findScheduleEventId = (id) => findResourceEventId('schedule', id)
export const findTaskEventId = (id) => findResourceEventId('task', id)
export const findTicketTypeEventId = (id) => findResourceEventId('ticketType', id)
export const findParticipantEventId = (id) => findResourceEventId('participant', id)
export const findIncomeEventId = (id) => findResourceEventId('income', id)
export const findExpenseEventId = (id) => findResourceEventId('expense', id)
export const findVendorEventId = (id) => findResourceEventId('vendor', id)
export const findSponsorEventId = (id) => findResourceEventId('sponsor', id)
export const findDocumentEventId = (id) => findResourceEventId('document', id)
export const findSurveyEventId = (id) => findResourceEventId('survey', id)

// =============================================================================
// ORGANIZATIONS
// =============================================================================
export async function listOrganizationsForUser(user) {
  if (!usePrisma()) {
    if (user.role === 'admin') return store.organizations
    return store.organizations.filter(
      (o) =>
        o.created_by === user.id ||
        o.members.some(
          (m) =>
            m.status === 'active' &&
            (m.user_id === user.id || m.email?.toLowerCase() === user.email?.toLowerCase())
        )
    )
  }
  if (user.role === 'admin') {
    return prisma.organization.findMany({
      where: { deleted_at: null },
      include: { members: true },
      orderBy: { created_at: 'desc' }
    })
  }
  return prisma.organization.findMany({
    where: {
      deleted_at: null,
      OR: [
        { created_by: user.id },
        {
          members: {
            some: {
              status: 'active',
              OR: [
                { user_id: user.id },
                ...(user.email ? [{ email: { equals: user.email, mode: 'insensitive' } }] : [])
              ]
            }
          }
        }
      ]
    },
    include: { members: true },
    orderBy: { created_at: 'desc' }
  })
}

export async function findOrganizationById(id) {
  if (!usePrisma()) {
    return store.organizations.find((o) => o.id === id) || null
  }
  return prisma.organization.findFirst({
    where: { id, deleted_at: null },
    include: { members: true }
  })
}

export async function isOrgMember(orgId, user) {
  const org = await findOrganizationById(orgId)
  if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
  if (user.role === 'admin') return { org, allowed: true, member: { role: 'Owner', status: 'active' } }
  const matchedMember = (org.members || []).find(
    (m) => (m.user_id === user.id || m.email?.toLowerCase() === user.email?.toLowerCase()) && m.status === 'active'
  )
  const isCreator = org.created_by === user.id
  return {
    org,
    allowed: Boolean(matchedMember || isCreator),
    member: matchedMember || (isCreator ? { user_id: user.id, email: user.email, role: 'Owner', status: 'active' } : null)
  }
}

export async function createOrganization(data, user) {
  const slug = data.slug || slugify(data.name)
  if (!usePrisma()) {
    if (store.organizations.some((o) => o.slug === slug)) {
      throw new AppError('Slug organisasi sudah digunakan.', 409, 'DUPLICATE_SLUG')
    }
    const org = {
      id: 'org-' + Date.now(),
      ...data,
      slug,
      logo_url: data.logo_url || '',
      cover_url: data.cover_url || '',
      verification_status: 'pending',
      created_by: user.id,
      members: [
        { id: 'om-' + Date.now(), user_id: user.id, name: user.full_name, email: user.email, role: 'Owner', status: 'active' }
      ]
    }
    store.organizations.unshift(org)
    return org
  }

  return prisma.organization.create({
    data: {
      name: data.name,
      slug,
      description: data.description || null,
      logo_url: data.logo_url || null,
      cover_url: data.cover_url || null,
      email: data.email,
      phone: data.phone || null,
      website: data.website || null,
      verification_status: 'pending',
      created_by: user.id,
      members: {
        create: {
          user_id: user.id,
          name: user.full_name,
          email: user.email,
          role: 'Owner',
          status: 'active'
        }
      }
    },
    include: { members: true }
  })
}

export async function isUserOrgMember(user, organizationId) {
  if (!user || !organizationId) return false
  if (user.role === 'admin') return true
  if (user.role === 'customer') return false
  if (!usePrisma()) {
    const org = store.organizations.find((o) => o.id === organizationId)
    if (!org) return false
    return (
      org.created_by === user.id ||
      (org.members || []).some(
        (m) =>
          m.status === 'active' &&
          (m.user_id === user.id || (user.email && m.email?.toLowerCase() === user.email.toLowerCase()))
      )
    )
  }
  const org = await prisma.organization.findFirst({
    where: { id: organizationId, deleted_at: null },
    include: { members: true }
  })
  if (!org) return false
  if (org.created_by === user.id) return true
  return (org.members || []).some(
    (m) =>
      m.status === 'active' &&
      (m.user_id === user.id || (user.email && m.email?.toLowerCase() === user.email.toLowerCase()))
  )
}

export async function updateOrganization(id, patch, userId = null) {
  if (!usePrisma()) {
    const org = store.organizations.find((o) => o.id === id)
    if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
    Object.assign(org, patch)
    await logActivity({
      organization_id: org.id,
      user_id: userId,
      action: 'ORGANIZATION_UPDATED',
      entity_type: 'organization',
      entity_id: org.id,
      metadata: { fields: Object.keys(patch || {}) }
    })
    return org
  }
  const updated = await prisma.organization.update({
    where: { id },
    data: patch,
    include: { members: true }
  })
  await logActivity({
    organization_id: updated.id,
    user_id: userId,
    action: 'ORGANIZATION_UPDATED',
    entity_type: 'organization',
    entity_id: updated.id,
    metadata: { fields: Object.keys(patch || {}) }
  })
  return updated
}

export async function deleteOrganization(id) {
  if (!usePrisma()) {
    const idx = store.organizations.findIndex((o) => o.id === id)
    if (idx === -1) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
    store.organizations.splice(idx, 1)
    const nowIso = new Date().toISOString()
    store.events
      .filter((e) => e.organization_id === id && !e.deleted_at)
      .forEach((e) => {
        e.deleted_at = nowIso
        e.publication_status = 'Unpublished'
      })
    return { id }
  }
  const now = new Date()
  await runTransaction(async (tx) => {
    await tx.organization.update({ where: { id }, data: { deleted_at: now } })
    await tx.event.updateMany({
      where: { organization_id: id, deleted_at: null },
      data: { deleted_at: now, publication_status: 'Unpublished' }
    })
  })
  return { id }
}

export async function createOrgVerification(orgId, userId, documents = []) {
  if (!usePrisma()) {
    const ver = {
      id: 'ver-' + Date.now(),
      organization_id: orgId,
      submitted_by: userId,
      verification_status: 'pending',
      documents,
      review_notes: ''
    }
    store.verifications.unshift(ver)
    await logActivity({
      organization_id: orgId,
      user_id: userId,
      action: 'ORGANIZATION_VERIFICATION_SUBMITTED',
      entity_type: 'organization_verification',
      entity_id: ver.id
    })
    return ver
  }
  const ver = await prisma.organizerVerification.create({
    data: {
      organization_id: orgId,
      submitted_by: userId,
      verification_status: 'pending',
      documents
    }
  })
  await logActivity({
    organization_id: orgId,
    user_id: userId,
    action: 'ORGANIZATION_VERIFICATION_SUBMITTED',
    entity_type: 'organization_verification',
    entity_id: ver.id
  })
  return ver
}

export async function addOrganizationMember(orgId, { email, role }) {
  if (!usePrisma()) {
    const org = store.organizations.find((o) => o.id === orgId)
    if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
    const member = {
      id: 'om-' + Date.now(),
      user_id: 'usr-' + Date.now(),
      name: email.split('@')[0],
      email,
      role,
      status: 'active'
    }
    org.members.push(member)
    return member
  }
  const existingUser = await findUserByEmail(email)
  return prisma.organizationMember.create({
    data: {
      organization_id: orgId,
      user_id: existingUser?.id || null,
      name: existingUser?.full_name || email.split('@')[0],
      email,
      role,
      status: 'active'
    }
  })
}

export async function updateOrganizationMember(orgId, memberId, patch) {
  if (!usePrisma()) {
    const org = store.organizations.find((o) => o.id === orgId)
    if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
    const member = org.members.find((m) => m.id === memberId)
    if (!member) throw new AppError('Anggota tidak ditemukan pada organisasi ini.', 404, 'MEMBER_NOT_FOUND')
    if (patch.role) member.role = patch.role
    if (patch.status) member.status = patch.status
    return member
  }
  const existing = await prisma.organizationMember.findFirst({
    where: { id: memberId, organization_id: orgId }
  })
  if (!existing) throw new AppError('Anggota tidak ditemukan pada organisasi ini.', 404, 'MEMBER_NOT_FOUND')
  return prisma.organizationMember.update({
    where: { id: memberId },
    data: {
      ...(patch.role ? { role: patch.role } : {}),
      ...(patch.status ? { status: patch.status } : {})
    }
  })
}

export async function removeOrganizationMember(orgId, memberId) {
  if (!usePrisma()) {
    const org = store.organizations.find((o) => o.id === orgId)
    if (!org) throw new AppError('Organisasi tidak ditemukan.', 404, 'ORG_NOT_FOUND')
    const exists = org.members.some((m) => m.id === memberId)
    if (!exists) throw new AppError('Anggota tidak ditemukan pada organisasi ini.', 404, 'MEMBER_NOT_FOUND')
    org.members = org.members.filter((m) => m.id !== memberId)
    return { id: memberId }
  }
  const existing = await prisma.organizationMember.findFirst({
    where: { id: memberId, organization_id: orgId }
  })
  if (!existing) throw new AppError('Anggota tidak ditemukan pada organisasi ini.', 404, 'MEMBER_NOT_FOUND')
  await prisma.organizationMember.delete({ where: { id: memberId } })
  return { id: memberId }
}

// =============================================================================
// EVENTS, MODULES & PERMISSIONS
// =============================================================================
export async function getUserEventPermissions(user, eventId) {
  if (!user) return []
  if (user.role === 'admin') return ALL_EVENT_PERMISSIONS
  if (user.role === 'customer') return []

  if (!usePrisma()) {
    const evt = store.events.find((e) => e.id === eventId && !e.deleted_at)
    if (!evt) return []
    if (evt.created_by === user.id) return ALL_EVENT_PERMISSIONS
    const org = store.organizations.find((o) => o.id === evt.organization_id)
    if (
      org &&
      (org.created_by === user.id ||
        org.members?.some(
          (m) =>
            m.status === 'active' &&
            (m.user_id === user.id || m.email?.toLowerCase() === user.email?.toLowerCase()) &&
            ['Owner', 'Admin'].includes(m.role)
        ))
    ) {
      return ALL_EVENT_PERMISSIONS
    }
    const member = store.teamMembers.find(
      (m) =>
        m.event_id === eventId &&
        String(m.status || '').toLowerCase() === 'active' &&
        ((m.user_id && m.user_id === user.id) || m.email?.toLowerCase() === user.email?.toLowerCase())
    )
    if (!member) return []
    if (member.role === 'Owner') return ALL_EVENT_PERMISSIONS
    return member.permissions || ['View Event']
  }

  const evt = await prisma.event.findFirst({
    where: { id: eventId, deleted_at: null },
    include: {
      organization: { include: { members: true } },
      teamMembers: true
    }
  })
  if (!evt || evt.organization?.deleted_at) return []
  if (evt.created_by === user.id) return ALL_EVENT_PERMISSIONS

  const org = evt.organization
  if (
    org &&
    (org.created_by === user.id ||
      org.members.some(
        (m) =>
          m.status === 'active' &&
          (m.user_id === user.id || m.email?.toLowerCase() === user.email?.toLowerCase()) &&
          ['Owner', 'Admin'].includes(m.role)
      ))
  ) {
    return ALL_EVENT_PERMISSIONS
  }

  const member = evt.teamMembers.find(
    (m) =>
      String(m.status || '').toLowerCase() === 'active' &&
      ((m.user_id && m.user_id === user.id) || m.email?.toLowerCase() === user.email?.toLowerCase())
  )
  if (!member) return []
  if (member.role === 'Owner') return ALL_EVENT_PERMISSIONS
  return asArray(member.permissions, ['View Event'])
}

export async function isModuleEnabled(eventId, moduleKey) {
  if (!usePrisma()) return store.isModuleEnabled(eventId, moduleKey)
  const evt = await prisma.event.findFirst({ where: { id: eventId, deleted_at: null } })
  if (!evt) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
  return asArray(evt.enabled_modules).includes(moduleKey)
}

function formatPrismaEvent(evt, permissions = undefined) {
  return {
    ...evt,
    gallery: asArray(evt.gallery),
    speakers: asArray(evt.speakers),
    enabled_modules: asArray(evt.enabled_modules),
    checkout_form_config: normalizeCheckoutFormConfig(evt.checkout_form_config),
    ...(permissions !== undefined ? { my_permissions: permissions } : {})
  }
}

export async function getEventOrThrow(eventId) {
  if (!usePrisma()) return store.getEvent(eventId)
  const evt = await prisma.event.findFirst({
    where: { id: eventId, deleted_at: null },
    include: { organization: true, ticketTypes: true, schedules: true }
  })
  if (!evt) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
  return {
    ...formatPrismaEvent(evt),
    ticket_types: evt.ticketTypes,
    schedules: evt.schedules
  }
}

export async function listEventsForUser(user: any, { organization_id, status }: any = {}) {
  if (!usePrisma()) {
    let list = store.events.filter((e) => !e.deleted_at)
    if (organization_id) list = list.filter((e) => e.organization_id === organization_id)
    if (status) list = list.filter((e) => e.status === status)
    const enriched = []
    for (const evt of list) {
      const perms = user ? await getUserEventPermissions(user, evt.id) : ALL_EVENT_PERMISSIONS
      if (user && user.role !== 'admin' && !perms.includes('View Event')) continue
      enriched.push({
        ...evt,
        organization: store.organizations.find((o) => o.id === evt.organization_id) || null,
        ticket_types: store.ticketTypes.filter((t) => t.event_id === evt.id),
        schedules: store.schedules.filter((s) => s.event_id === evt.id),
        speakers: evt.speakers || [],
        my_permissions: perms
      })
    }
    return enriched
  }

  const isAdmin = !user || user.role === 'admin'
  const userEmail = String(user?.email || '').trim().toLowerCase()
  const memberIdentityFilter = user
    ? [
      { user_id: user.id },
      ...(userEmail ? [{ email: { equals: userEmail, mode: 'insensitive' } }] : [])
    ]
    : []

  const events = await prisma.event.findMany({
    where: {
      deleted_at: null,
      organization: { deleted_at: null },
      ...(organization_id ? { organization_id } : {}),
      ...(status ? { status } : {}),
      ...(!isAdmin
        ? {
          OR: [
            { created_by: user.id },
            { organization: { created_by: user.id } },
            {
              organization: {
                members: {
                  some: {
                    status: 'active',
                    role: { in: ['Owner', 'Admin'] },
                    OR: memberIdentityFilter
                  }
                }
              }
            },
            {
              teamMembers: {
                some: {
                  status: 'active',
                  OR: memberIdentityFilter
                }
              }
            }
          ]
        }
        : {})
    },
    include: {
      organization: { include: { members: true } },
      teamMembers: true,
      ticketTypes: true,
      schedules: true
    },
    orderBy: { created_at: 'desc' }
  })

  const results = []
  for (const evt of events) {
    let perms: string[] = ALL_EVENT_PERMISSIONS
    if (!isAdmin) {
      const org = evt.organization
      const isOrgAdmin =
        evt.created_by === user.id ||
        Boolean(
          org &&
          (org.created_by === user.id ||
            org.members?.some(
              (m) =>
                m.status === 'active' &&
                (m.user_id === user.id || (userEmail && m.email?.toLowerCase() === userEmail)) &&
                ['Owner', 'Admin'].includes(m.role)
            ))
        )
      if (isOrgAdmin) {
        perms = ALL_EVENT_PERMISSIONS
      } else {
        const member = evt.teamMembers?.find(
          (m) =>
            String(m.status || '').toLowerCase() === 'active' &&
            ((m.user_id && m.user_id === user.id) || (userEmail && m.email?.toLowerCase() === userEmail))
        )
        if (!member) perms = []
        else if (member.role === 'Owner') perms = ALL_EVENT_PERMISSIONS
        else perms = asArray(member.permissions, ['View Event'])
      }
      if (!perms.includes('View Event')) continue
    }

    const { teamMembers: _tm, ...evtClean } = evt
    const orgClean = evt.organization
      ? (({ members: _m, ...rest }) => rest)(evt.organization)
      : null
    results.push({
      ...formatPrismaEvent({ ...evtClean, organization: orgClean }, perms),
      ticket_types: evt.ticketTypes,
      schedules: evt.schedules
    })
  }
  return results
}

export async function getEnrichedEvent(eventId, user = null) {
  if (!usePrisma()) {
    const evt = store.getEvent(eventId)
    const [perms, entitlement] = await Promise.all([
      user ? getUserEventPermissions(user, evt.id) : Promise.resolve(undefined),
      pricingDb.ensureEventEntitlement(evt.id)
    ])
    return {
      ...evt,
      checkout_form_config: normalizeCheckoutFormConfig(evt.checkout_form_config),
      organization: store.organizations.find((o) => o.id === evt.organization_id) || null,
      ticket_types: store.ticketTypes.filter((t) => t.event_id === evt.id),
      schedules: store.schedules.filter((s) => s.event_id === evt.id),
      speakers: evt.speakers || [],
      entitlement,
      ...(perms !== undefined ? { my_permissions: perms } : {})
    }
  }
  const evt = await getEventOrThrow(eventId)
  const [perms, entitlement] = await Promise.all([
    user ? getUserEventPermissions(user, evt.id) : Promise.resolve(undefined),
    pricingDb.ensureEventEntitlement(evt.id)
  ])
  return { ...evt, entitlement, ...(perms !== undefined ? { my_permissions: perms } : {}) }
}

export async function createEvent(data, user) {
  const slug = data.slug || slugify(data.title) + '-' + Math.floor(100 + Math.random() * 900)
  // Subscribed organizers unlock all 13 modules (including ticketing, check_in, finance) on newly created events
  const activePlan = await pricingDb.getPlanByCode('monthly_50k').catch(() => null)
  const defaultModules = Array.isArray(activePlan?.allowed_modules) && activePlan.allowed_modules.length
    ? [...activePlan.allowed_modules]
    : [...pricingDb.ALL_MODULES]
  if (!usePrisma()) {
    const evt = {
      id: 'evt-' + Date.now(),
      ...data,
      slug,
      parent_event_id: data.parent_event_id || null,
      theme_color: data.theme_color || null,
      faq: data.faq || [],
      checkout_form_config: normalizeCheckoutFormConfig(data.checkout_form_config),
      status: 'Draft',
      publication_status: 'Unpublished',
      is_featured: false,
      enabled_modules: defaultModules,
      created_by: user.id,
      deleted_at: null
    }
    store.events.unshift(evt)
    await pricingDb.ensureEventEntitlement(evt.id)
    await logActivity({
      organization_id: evt.organization_id,
      event_id: evt.id,
      user_id: user.id,
      action: 'EVENT_CREATED',
      entity_type: 'event',
      entity_id: evt.id
    })
    return getEnrichedEvent(evt.id, user)
  }

  const isOrganizerRow = await prisma.organizer.findUnique({ where: { id: user.id }, select: { id: true } })
  const createdById = isOrganizerRow ? user.id : null

  const created = await prisma.event.create({
    data: {
      organization_id: data.organization_id,
      parent_event_id: data.parent_event_id || null,
      title: data.title,
      slug,
      description: data.description || null,
      category_id: data.category_id || null,
      category: data.category || null,
      poster_url: data.poster_url || null,
      banner_url: data.banner_url || null,
      gallery: data.gallery || [],
      speakers: data.speakers || [],
      faq: data.faq || [],
      checkout_form_config: normalizeCheckoutFormConfig(data.checkout_form_config),
      theme_color: data.theme_color || null,
      location_type: data.location_type || 'offline',
      location_name: data.location_name || null,
      address: data.address || null,
      online_url: data.online_url || null,
      start_at: data.start_at,
      end_at: data.end_at,
      timezone: data.timezone || 'Asia/Jakarta',
      capacity: Number(data.capacity || 0),
      status: 'Draft',
      publication_status: 'Unpublished',
      visibility: data.visibility || 'public',
      enabled_modules: defaultModules,
      created_by: createdById
    }
  })
  await pricingDb.ensureEventEntitlement(created.id)
  await logActivity({
    organization_id: created.organization_id,
    event_id: created.id,
    user_id: user.id,
    action: 'EVENT_CREATED',
    entity_type: 'event',
    entity_id: created.id
  })
  return getEnrichedEvent(created.id, user)
}

export async function updateEvent(eventId, patch, schedules, userId = null) {
  const normalizedPatch =
    patch && patch.checkout_form_config !== undefined
      ? { ...patch, checkout_form_config: normalizeCheckoutFormConfig(patch.checkout_form_config) }
      : patch
  if (!usePrisma()) {
    const evt = store.getEvent(eventId)
    const wasCancelled = evt.status === 'Cancelled'
    Object.assign(evt, normalizedPatch)
    if (Array.isArray(schedules)) {
      store.schedules = store.schedules.filter((s) => s.event_id !== evt.id)
      const mapped = schedules.map((s, idx) => ({
        id: s.id || `sch-${Date.now()}-${idx}`,
        event_id: evt.id,
        date: s.date || (evt.start_at ? evt.start_at.slice(0, 10) : '2026-12-12'),
        track: s.track || null,
        ...s
      }))
      store.schedules.push(...mapped)
    }
    if (!wasCancelled && patch?.status === 'Cancelled') {
      store.tickets.forEach((tk) => {
        if (tk.event_id === evt.id && ['Active', 'Pending'].includes(tk.status)) {
          tk.status = 'Cancelled'
        }
      })
      const customerIds = new Set(
        store.orders.filter((o) => o.event_id === evt.id && o.order_status !== 'Cancelled' && o.customer_id).map((o) => o.customer_id)
      )
      for (const cid of customerIds) {
        await createNotification({
          user_id: cid,
          user_role: 'customer',
          title: `Event Dibatalkan: ${evt.title}`,
          message: `Event ${evt.title} telah dibatalkan oleh penyelenggara. Tiket aktif Anda telah dinonaktifkan.`,
          type: 'warning',
          reference_type: 'event',
          reference_id: evt.id
        })
      }
    }
    await logActivity({
      organization_id: evt.organization_id,
      event_id: evt.id,
      user_id: userId,
      action: patch?.status === 'Cancelled' ? 'EVENT_CANCELLED' : 'EVENT_UPDATED',
      entity_type: 'event',
      entity_id: evt.id,
      metadata: { fields: Object.keys(patch || {}) }
    })
    return getEnrichedEvent(evt.id)
  }

  let notifiedCustomers = []
  let eventTitle = ''
  let orgId = null
  let cancelledNow = false

  await runTransaction(async (tx) => {
    const evt = await tx.event.findFirst({ where: { id: eventId, deleted_at: null } })
    if (!evt) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
    orgId = evt.organization_id
    eventTitle = patch?.title || evt.title
    cancelledNow = evt.status !== 'Cancelled' && patch?.status === 'Cancelled'

    await tx.event.update({ where: { id: eventId }, data: normalizedPatch })

    if (Array.isArray(schedules)) {
      await tx.eventSchedule.deleteMany({ where: { event_id: eventId } })
      if (schedules.length > 0) {
        await tx.eventSchedule.createMany({
          data: schedules.map((s, idx) => ({
            event_id: eventId,
            title: s.title,
            description: s.description || null,
            track: s.track || null,
            date: s.date || (evt.start_at ? evt.start_at.slice(0, 10) : '2026-12-12'),
            start_time: s.start_time,
            end_time: s.end_time,
            location: s.location || 'Main Stage',
            pic: s.pic || null,
            visibility: s.visibility || 'public',
            sort_order: idx
          }))
        })
      }
    }

    if (cancelledNow) {
      await tx.ticket.updateMany({
        where: { event_id: eventId, status: { in: ['Active', 'Pending'] } },
        data: { status: 'Cancelled' }
      })
      const orders = await tx.order.findMany({
        where: { event_id: eventId, order_status: { not: 'Cancelled' }, customer_id: { not: null } },
        select: { customer_id: true }
      })
      notifiedCustomers = [...new Set(orders.map((o) => o.customer_id).filter(Boolean))]
    }
  })

  for (const cid of notifiedCustomers) {
    await createNotification({
      user_id: cid,
      user_role: 'customer',
      title: `Event Dibatalkan: ${eventTitle}`,
      message: `Event ${eventTitle} telah dibatalkan oleh penyelenggara. Tiket Anda telah dinonaktifkan.`,
      type: 'warning',
      reference_type: 'event',
      reference_id: eventId
    })
  }
  await logActivity({
    organization_id: orgId,
    event_id: eventId,
    user_id: userId,
    action: cancelledNow ? 'EVENT_CANCELLED' : 'EVENT_UPDATED',
    entity_type: 'event',
    entity_id: eventId,
    metadata: { fields: Object.keys(patch || {}) }
  })

  return getEnrichedEvent(eventId)
}

export async function softDeleteEvent(eventId) {
  if (!usePrisma()) {
    const evt = store.getEvent(eventId)
    evt.deleted_at = new Date().toISOString()
    return { id: evt.id }
  }
  await prisma.event.update({ where: { id: eventId }, data: { deleted_at: new Date() } })
  return { id: eventId }
}

export async function duplicateEvent(eventId, user) {
  if (!usePrisma()) {
    const source = store.getEvent(eventId)
    const copy = {
      ...structuredClone(source),
      id: 'evt-' + Date.now(),
      title: `${source.title} (Copy)`,
      slug: `${source.slug}-copy-${Math.floor(100 + Math.random() * 900)}`,
      status: 'Draft',
      publication_status: 'Unpublished',
      created_by: user.id
    }
    store.events.unshift(copy)
    await pricingDb.ensureEventEntitlement(copy.id)
    return getEnrichedEvent(copy.id, user)
  }

  const source = await prisma.event.findFirst({ where: { id: eventId, deleted_at: null } })
  if (!source) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
  const isOrganizerRow = user?.id
    ? await prisma.organizer.findUnique({ where: { id: user.id }, select: { id: true } })
    : null
  const created = await prisma.event.create({
    data: {
      organization_id: source.organization_id,
      parent_event_id: source.parent_event_id || null,
      title: `${source.title} (Copy)`,
      slug: `${source.slug}-copy-${Math.floor(100 + Math.random() * 900)}`,
      description: source.description,
      category_id: source.category_id,
      category: source.category,
      poster_url: source.poster_url,
      banner_url: source.banner_url,
      gallery: source.gallery || [],
      speakers: source.speakers || [],
      faq: source.faq || [],
      theme_color: source.theme_color || null,
      location_type: source.location_type,
      location_name: source.location_name,
      address: source.address,
      online_url: source.online_url,
      start_at: source.start_at,
      end_at: source.end_at,
      timezone: source.timezone,
      capacity: source.capacity,
      status: 'Draft',
      publication_status: 'Unpublished',
      visibility: source.visibility,
      enabled_modules: source.enabled_modules || [],
      created_by: isOrganizerRow?.id || null
    }
  })
  await pricingDb.ensureEventEntitlement(created.id)
  return getEnrichedEvent(created.id, user)
}

export async function toggleEventModule(eventId, moduleKey, isEnabled, userOrId) {
  const actorId = typeof userOrId === 'string' ? userOrId : userOrId?.id || null
  const isAdmin = typeof userOrId === 'object' && userOrId?.role === 'admin'
  if (isEnabled && !isAdmin) {
    await pricingDb.assertEventModuleAllowedByPlan(eventId, moduleKey)
  }
  if (!usePrisma()) return store.toggleModule(eventId, moduleKey, isEnabled, actorId)

  const evt = await prisma.event.findFirst({ where: { id: eventId, deleted_at: null } })
  if (!evt) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')

  const mod = MODULE_CATALOG.find((m) => m.key === moduleKey)
  if (!mod) throw new AppError('Modul tidak valid.', 400, 'INVALID_MODULE')
  if (mod.isCore && !isEnabled) {
    throw new AppError('Event Profile adalah modul wajib dan tidak dapat dinonaktifkan.', 400, 'CORE_MODULE_REQUIRED')
  }

  let enabled = [...asArray(evt.enabled_modules)]
  if (isEnabled) {
    const missingDeps = mod.dependsOn.filter((dep) => !enabled.includes(dep))
    if (missingDeps.length > 0) {
      throw new AppError(
        `Modul ${mod.name} membutuhkan modul berikut aktif terlebih dahulu: ${missingDeps.join(', ')}`,
        400,
        'MODULE_DEPENDENCY_UNMET'
      )
    }
    if (!enabled.includes(moduleKey)) enabled.push(moduleKey)
  } else {
    const dependents = MODULE_CATALOG.filter((m) => m.dependsOn.includes(moduleKey)).map((m) => m.key)
    enabled = enabled.filter((k) => k !== moduleKey && !dependents.includes(k))
  }

  const orgActor = actorId
    ? await prisma.organizer.findUnique({ where: { id: actorId }, select: { id: true } })
    : null

  await prisma.$transaction([
    prisma.event.update({ where: { id: eventId }, data: { enabled_modules: enabled } }),
    prisma.activityLog.create({
      data: {
        organization_id: evt.organization_id,
        event_id: evt.id,
        user_id: orgActor?.id || null,
        action: isEnabled ? 'MODULE_ENABLED' : 'MODULE_DISABLED',
        entity_type: 'event_module',
        metadata: { moduleKey }
      }
    })
  ])
  return enabled
}

export async function setEventModules(eventId, requestedModules, user = null) {
  const validModuleKeys = new Set(MODULE_CATALOG.map((m) => m.key))
  const invalidKeys = (requestedModules || []).filter((k) => !validModuleKeys.has(k))
  if (invalidKeys.length > 0) {
    throw new AppError(`Modul tidak dikenal: ${invalidKeys.join(', ')}`, 400, 'INVALID_MODULE')
  }
  const requested = new Set(requestedModules)
  requested.add('event_profile')
  for (const mod of MODULE_CATALOG) {
    if (requested.has(mod.key)) {
      const missingDeps = mod.dependsOn.filter((dep) => !requested.has(dep))
      if (missingDeps.length > 0) {
        throw new AppError(
          `Modul ${mod.name} membutuhkan modul berikut aktif terlebih dahulu: ${missingDeps.join(', ')}`,
          400,
          'MODULE_DEPENDENCY_UNMET'
        )
      }
    }
  }
  const enabled = [...requested]
  if (user?.role !== 'admin') {
    for (const moduleKey of enabled) {
      await pricingDb.assertEventModuleAllowedByPlan(eventId, moduleKey)
    }
  }
  if (!usePrisma()) {
    const evt = store.getEvent(eventId)
    evt.enabled_modules = enabled
    await logActivity({
      organization_id: evt.organization_id,
      event_id: evt.id,
      user_id: user?.id || null,
      action: 'MODULES_UPDATED',
      entity_type: 'event_module',
      metadata: { enabled }
    })
    return enabled
  }
  const updated = await prisma.event.update({ where: { id: eventId }, data: { enabled_modules: enabled } })
  await logActivity({
    organization_id: updated.organization_id,
    event_id: updated.id,
    user_id: user?.id || null,
    action: 'MODULES_UPDATED',
    entity_type: 'event_module',
    metadata: { enabled }
  })
  return enabled
}

// =============================================================================
// TEAM & INVITES
// =============================================================================
export async function listTeamMembers(eventId) {
  if (!usePrisma()) return store.teamMembers.filter((m) => m.event_id === eventId)
  return prisma.teamMember.findMany({ where: { event_id: eventId } })
}

export async function createTeamInvite(eventId, data, inviterUser) {
  const evt = await getEventOrThrow(eventId)
  await pricingDb.assertEventQuotaAvailable(eventId, 'team', 1)
  const defaultPerms = data.role === 'Staff'
    ? ['View Event', 'Manage Check-in']
    : data.role === 'Owner'
      ? [...ALL_EVENT_PERMISSIONS]
      : ['View Event', 'Edit Event', 'Manage Timeline', 'View Participants']

  const permissions = Array.isArray(data.permissions) && data.permissions.length
    ? [...new Set(['View Event', ...data.permissions])]
    : defaultPerms

  const inviteToken = crypto.randomBytes(24).toString('hex')
  const name = data.name || data.email.split('@')[0]

  if (!usePrisma()) {
    const member = {
      id: 'tm-' + Date.now(),
      event_id: eventId,
      name,
      email: data.email,
      role: data.role,
      department: data.department,
      permissions,
      status: 'Pending',
      invite_token: inviteToken,
      invited_at: new Date().toISOString()
    }
    store.teamMembers.push(member)
    store.teamInvites.push({
      id: 'inv-' + Date.now(),
      token: inviteToken,
      member_id: member.id,
      event_id: eventId,
      event_title: evt.title,
      email: data.email,
      name: member.name,
      role: member.role,
      department: member.department,
      permissions,
      inviter_name: inviterUser?.full_name || 'Organizer',
      status: 'Pending',
      created_at: new Date().toISOString()
    })
    return { evt, member, inviteToken, permissions }
  }

  const member = await prisma.$transaction(async (tx) => {
    const createdMember = await tx.teamMember.create({
      data: {
        event_id: eventId,
        name,
        email: data.email,
        role: data.role,
        department: data.department,
        permissions,
        status: 'Pending',
        invite_token: inviteToken,
        invited_at: new Date()
      }
    })
    await tx.teamInvite.create({
      data: {
        token: inviteToken,
        member_id: createdMember.id,
        event_id: eventId,
        event_title: evt.title,
        email: data.email,
        name,
        role: data.role,
        department: data.department,
        permissions,
        inviter_name: inviterUser?.full_name || 'Organizer',
        status: 'Pending'
      }
    })
    return createdMember
  })

  return { evt, member, inviteToken, permissions }
}

export async function updateTeamMember(eventId, memberId, patch) {
  if (!usePrisma()) {
    const member = store.teamMembers.find((m) => m.id === memberId && m.event_id === eventId)
    if (!member) throw new AppError('Anggota panitia tidak ditemukan.', 404, 'TEAM_MEMBER_NOT_FOUND')
    Object.assign(member, patch)
    const invite = store.teamInvites.find((inv) => inv.member_id === member.id)
    if (invite && Array.isArray(member.permissions)) invite.permissions = member.permissions
    return member
  }

  const existing = await prisma.teamMember.findFirst({ where: { id: memberId, event_id: eventId } })
  if (!existing) throw new AppError('Anggota panitia tidak ditemukan.', 404, 'TEAM_MEMBER_NOT_FOUND')
  const updated = await prisma.teamMember.update({
    where: { id: memberId },
    data: {
      ...(patch.role ? { role: patch.role } : {}),
      ...(patch.department ? { department: patch.department } : {}),
      ...(Array.isArray(patch.permissions) ? { permissions: patch.permissions } : {}),
      ...(patch.status ? { status: patch.status } : {})
    }
  })
  if (Array.isArray(patch.permissions)) {
    await prisma.teamInvite.updateMany({
      where: { member_id: memberId },
      data: { permissions: patch.permissions }
    })
  }
  return updated
}

export async function deleteTeamMember(eventId, memberId) {
  if (!usePrisma()) {
    store.teamMembers = store.teamMembers.filter((m) => !(m.id === memberId && m.event_id === eventId))
    store.teamInvites = store.teamInvites.filter((inv) => inv.member_id !== memberId)
    return { id: memberId }
  }
  await prisma.teamMember.deleteMany({ where: { id: memberId, event_id: eventId } })
  return { id: memberId }
}

export async function findInviteByToken(token) {
  if (!usePrisma()) {
    const invite = store.teamInvites.find((inv) => inv.token === token)
    if (!invite) throw new AppError('Undangan kepanitiaan tidak ditemukan atau sudah kedaluwarsa.', 404, 'INVITE_NOT_FOUND')
    if (String(invite.status || '').toLowerCase() === 'accepted') {
      throw new AppError('Undangan kepanitiaan ini sudah pernah diterima.', 409, 'INVITE_ALREADY_ACCEPTED')
    }
    const evt = store.events.find((e) => e.id === invite.event_id)
    const member = store.teamMembers.find((m) => m.id === invite.member_id)
    return {
      token: invite.token,
      status: invite.status,
      event_id: invite.event_id,
      event_title: evt?.title || invite.event_title || 'Event TERRA',
      email: invite.email,
      name: member?.name || invite.name,
      role: member?.role || invite.role,
      department: member?.department || invite.department,
      permissions: member?.permissions || invite.permissions || [],
      inviter_name: invite.inviter_name || 'Organizer'
    }
  }

  const invite = await prisma.teamInvite.findUnique({
    where: { token },
    include: { event: true, member: true }
  })
  if (!invite) throw new AppError('Undangan kepanitiaan tidak ditemukan atau sudah kedaluwarsa.', 404, 'INVITE_NOT_FOUND')
  return {
    token: invite.token,
    status: invite.status,
    event_id: invite.event_id,
    event_title: invite.event?.title || invite.event_title,
    email: invite.email,
    name: invite.member?.name || invite.name,
    role: invite.member?.role || invite.role,
    department: invite.member?.department || invite.department,
    permissions: asArray(invite.member?.permissions, asArray(invite.permissions)),
    inviter_name: invite.inviter_name || 'Organizer'
  }
}

export async function acceptTeamInvite(token, userPayload) {
  if (!usePrisma()) {
    const invite = store.teamInvites.find((inv) => inv.token === token)
    if (!invite) throw new AppError('Undangan kepanitiaan tidak ditemukan atau sudah kedaluwarsa.', 404, 'INVITE_NOT_FOUND')
    if (String(invite.status || '').toLowerCase() === 'accepted') {
      throw new AppError('Undangan kepanitiaan ini sudah pernah diterima.', 409, 'INVITE_ALREADY_ACCEPTED')
    }
    const member = store.teamMembers.find((m) => m.id === invite.member_id)
    const evt = store.events.find((e) => e.id === invite.event_id)
    if (member) {
      member.name = userPayload.full_name
      member.user_id = userPayload.id
      member.status = 'Active'
      member.accepted_at = new Date().toISOString()
    }
    if (evt) {
      const org = store.organizations.find((o) => o.id === evt.organization_id)
      if (org && !org.members?.some((m) => m.user_id === userPayload.id || m.email === userPayload.email)) {
        org.members = org.members || []
        org.members.push({
          id: `om-${Date.now()}`,
          user_id: userPayload.id,
          email: userPayload.email,
          role: 'Staff',
          status: 'active'
        })
      }
    }
    invite.status = 'Accepted'
    invite.accepted_at = new Date().toISOString()
    return { event_id: invite.event_id, permissions: member?.permissions || invite.permissions || [] }
  }

  return runTransaction(async (tx) => {
    const invite = await tx.teamInvite.findUnique({
      where: { token },
      include: { event: true, member: true }
    })
    if (!invite) throw new AppError('Undangan kepanitiaan tidak ditemukan atau sudah kedaluwarsa.', 404, 'INVITE_NOT_FOUND')
    const claimed = await tx.teamInvite.updateMany({
      where: { id: invite.id, status: { in: ['Pending', 'pending'] } },
      data: { status: 'Accepted', accepted_at: new Date() }
    })
    if (claimed.count === 0) {
      throw new AppError('Undangan kepanitiaan ini sudah pernah diterima.', 409, 'INVITE_ALREADY_ACCEPTED')
    }

    const updatedMember = await tx.teamMember.update({
      where: { id: invite.member_id },
      data: {
        name: userPayload.full_name,
        user_id: userPayload.id,
        status: 'Active',
        accepted_at: new Date()
      }
    })
    if (invite.event?.organization_id) {
      await tx.organizationMember.upsert({
        where: {
          organization_id_email: {
            organization_id: invite.event.organization_id,
            email: userPayload.email
          }
        },
        update: { user_id: userPayload.id, status: 'active' },
        create: {
          organization_id: invite.event.organization_id,
          user_id: userPayload.id,
          name: userPayload.full_name,
          email: userPayload.email,
          role: 'Staff',
          status: 'active'
        }
      })
    }
    return {
      event_id: invite.event_id,
      permissions: asArray(updatedMember.permissions, asArray(invite.permissions))
    }
  })
}

// =============================================================================
// SCHEDULES & TASKS
// =============================================================================
export async function listSchedules(eventId) {
  if (!usePrisma()) return store.schedules.filter((s) => s.event_id === eventId)
  return prisma.eventSchedule.findMany({ where: { event_id: eventId }, orderBy: { sort_order: 'asc' } })
}

export async function createSchedule(eventId, data) {
  if (!usePrisma()) {
    const item = { id: 'sch-' + Date.now(), event_id: eventId, ...data }
    store.schedules.push(item)
    return item
  }
  return prisma.eventSchedule.create({ data: { event_id: eventId, ...data } })
}

export async function updateSchedule(id, patch) {
  if (!usePrisma()) {
    const item = store.schedules.find((s) => s.id === id)
    if (!item) throw new AppError('Jadwal tidak ditemukan.', 404, 'SCHEDULE_NOT_FOUND')
    Object.assign(item, patch)
    return item
  }
  return prisma.eventSchedule.update({ where: { id }, data: patch })
}

export async function deleteSchedule(id) {
  if (!usePrisma()) {
    store.schedules = store.schedules.filter((s) => s.id !== id)
    return { id }
  }
  await prisma.eventSchedule.delete({ where: { id } })
  return { id }
}

export async function listTasks(eventId) {
  if (!usePrisma()) return store.tasks.filter((t) => t.event_id === eventId)
  return prisma.eventTask.findMany({
    where: { event_id: eventId },
    include: { comments: true },
    orderBy: { sort_order: 'asc' }
  })
}

export async function createTask(eventId, data, createdBy = null) {
  const isGroup = data.is_group ?? !data.parent_id
  const dueAt = data.due_at || data.due_date || '2026-12-01'
  const labels = Array.isArray(data.labels) ? data.labels : []
  const checklists = Array.isArray(data.checklists) ? data.checklists : []
  if (!usePrisma()) {
    if (data.parent_id) {
      const parent = store.tasks.find((t) => t.id === data.parent_id && t.event_id === eventId)
      if (!parent) {
        throw new AppError('Parent task tidak ditemukan pada event ini.', 400, 'INVALID_PARENT_TASK')
      }
    }
    const task = {
      id: (isGroup ? 'chk-' : 'tsk-') + Date.now(),
      event_id: eventId,
      parent_id: data.parent_id || null,
      is_group: Boolean(isGroup),
      ...data,
      labels,
      checklists,
      created_by: createdBy || null,
      due_at: dueAt,
      due_date: dueAt,
      comments: []
    }
    store.tasks.push(task)
    return task
  }
  if (data.parent_id) {
    const parent = await prisma.eventTask.findFirst({
      where: { id: data.parent_id, event_id: eventId },
      select: { id: true }
    })
    if (!parent) {
      throw new AppError('Parent task tidak ditemukan pada event ini.', 400, 'INVALID_PARENT_TASK')
    }
  }
  const orgCreator = createdBy
    ? await prisma.organizer.findUnique({ where: { id: createdBy }, select: { id: true } })
    : null
  return prisma.eventTask.create({
    data: {
      event_id: eventId,
      parent_id: data.parent_id || null,
      is_group: Boolean(isGroup),
      title: data.title,
      description: data.description || null,
      phase: data.phase || 'Production',
      assigned_to: data.assigned_to || null,
      priority: data.priority || 'Medium',
      status: data.status || 'To Do',
      start_date: data.start_date || null,
      due_at: dueAt,
      due_date: dueAt,
      progress: Number(data.progress || 0),
      labels,
      checklists,
      created_by: orgCreator?.id || null
    },
    include: { comments: true }
  })
}

export async function updateTask(id, body) {
  if (!usePrisma()) {
    const task = store.tasks.find((t) => t.id === id)
    if (!task) throw new AppError('Task tidak ditemukan.', 404, 'TASK_NOT_FOUND')
    if (body.parent_id) {
      if (body.parent_id === task.id) {
        throw new AppError('Task tidak dapat menjadi parent bagi dirinya sendiri.', 400, 'INVALID_PARENT_TASK')
      }
      const parent = store.tasks.find((t) => t.id === body.parent_id && t.event_id === task.event_id)
      if (!parent) {
        throw new AppError('Parent task tidak ditemukan pada event ini.', 400, 'INVALID_PARENT_TASK')
      }
    }
    if (task.is_group && body.shift_days) {
      const delta = Number(body.shift_days)
      store.tasks.forEach((child) => {
        if (child.parent_id === task.id && child.event_id === task.event_id) {
          if (child.start_date) child.start_date = addDaysIso(child.start_date, delta)
          const dueStr = child.due_at || child.due_date
          if (dueStr) {
            const nextDue = addDaysIso(dueStr, delta)
            child.due_at = nextDue
            child.due_date = nextDue
          }
        }
      })
    }
    const patch = { ...body }
    delete patch.shift_days
    if (patch.due_date && !patch.due_at) patch.due_at = patch.due_date
    if (patch.due_at && !patch.due_date) patch.due_date = patch.due_at
    Object.assign(task, patch)
    return task
  }

  return runTransaction(async (tx) => {
    const task = await tx.eventTask.findUnique({ where: { id } })
    if (!task) throw new AppError('Task tidak ditemukan.', 404, 'TASK_NOT_FOUND')

    if (body.parent_id) {
      if (body.parent_id === task.id) {
        throw new AppError('Task tidak dapat menjadi parent bagi dirinya sendiri.', 400, 'INVALID_PARENT_TASK')
      }
      const parent = await tx.eventTask.findFirst({
        where: { id: body.parent_id, event_id: task.event_id },
        select: { id: true }
      })
      if (!parent) {
        throw new AppError('Parent task tidak ditemukan pada event ini.', 400, 'INVALID_PARENT_TASK')
      }
    }
    if (task.is_group && body.shift_days) {
      const delta = Number(body.shift_days)
      const children = await tx.eventTask.findMany({ where: { parent_id: task.id, event_id: task.event_id } })
      for (const child of children) {
        const nextStart = child.start_date ? addDaysIso(child.start_date, delta) : null
        const dueStr = child.due_at || child.due_date
        const nextDue = dueStr ? addDaysIso(dueStr, delta) : null
        await tx.eventTask.update({
          where: { id: child.id },
          data: {
            ...(nextStart ? { start_date: nextStart } : {}),
            ...(nextDue ? { due_at: nextDue, due_date: nextDue } : {})
          }
        })
      }
    }

    const patch = { ...body }
    delete patch.shift_days
    if (patch.due_date && !patch.due_at) patch.due_at = patch.due_date
    if (patch.due_at && !patch.due_date) patch.due_date = patch.due_at
    return tx.eventTask.update({
      where: { id },
      data: patch,
      include: { comments: true }
    })
  })
}

export async function deleteTask(id) {
  if (!usePrisma()) {
    store.tasks = store.tasks.filter((t) => t.id !== id && t.parent_id !== id)
    return { id }
  }
  await prisma.eventTask.delete({ where: { id } })
  return { id }
}

export async function addTaskComment(taskId, user, content) {
  if (!usePrisma()) {
    const task = store.tasks.find((t) => t.id === taskId)
    if (!task) throw new AppError('Task tidak ditemukan.', 404, 'TASK_NOT_FOUND')
    const comment = {
      id: 'cmt-' + Date.now(),
      user_id: user.id,
      author: user.full_name,
      content,
      created_at: new Date().toISOString()
    }
    task.comments = task.comments || []
    task.comments.push(comment)
    return comment
  }
  return prisma.taskComment.create({
    data: {
      task_id: taskId,
      user_id: user.id,
      author: user.full_name,
      content
    }
  })
}

// =============================================================================
// TICKETING, ORDERS, PARTICIPANTS & CHECK-IN
// =============================================================================
export async function listTicketTypes(eventId) {
  if (!usePrisma()) return store.ticketTypes.filter((t) => t.event_id === eventId)
  return prisma.ticketType.findMany({ where: { event_id: eventId } })
}

function pickTicketTypeFields(data: any = {}): Record<string, any> {
  const allowed = [
    'name', 'category', 'description', 'price', 'quantity', 'currency',
    'status', 'min_per_order', 'max_per_order', 'sale_start_at', 'sale_end_at',
    'benefits', 'terms'
  ]
  const out: Record<string, any> = {}
  for (const key of allowed) {
    if (data[key] !== undefined) out[key] = data[key]
  }
  return out
}

export async function createTicketType(eventId, data) {
  const clean = pickTicketTypeFields(data)
  if (!usePrisma()) {
    const item = {
      id: 'tkt-' + Date.now(),
      event_id: eventId,
      sold_quantity: 0,
      benefits: [],
      ...clean
    }
    store.ticketTypes.push(item)
    return item
  }
  return prisma.ticketType.create({ data: { event_id: eventId, sold_quantity: 0, ...clean } })
}

export async function updateTicketType(id, patch) {
  const clean = pickTicketTypeFields(patch)
  if (!usePrisma()) {
    const tkt = store.ticketTypes.find((t) => t.id === id)
    if (!tkt) throw new AppError('Jenis tiket tidak ditemukan.', 404, 'TICKET_TYPE_NOT_FOUND')
    if (clean.quantity !== undefined && Number(clean.quantity) < tkt.sold_quantity) {
      throw new AppError('Kuota tidak boleh lebih kecil dari jumlah tiket yang sudah terjual.', 400, 'INVALID_QUOTA')
    }
    Object.assign(tkt, clean)
    return tkt
  }
  return runTransaction(async (tx) => {
    const lockedRows: any[] = await tx.$queryRaw`
      SELECT id, sold_quantity FROM ticket_types WHERE id = ${id} FOR UPDATE
    `
    const tkt = lockedRows[0]
    if (!tkt) throw new AppError('Jenis tiket tidak ditemukan.', 404, 'TICKET_TYPE_NOT_FOUND')
    if (clean.quantity !== undefined && Number(clean.quantity) < Number(tkt.sold_quantity || 0)) {
      throw new AppError('Kuota tidak boleh lebih kecil dari jumlah tiket yang sudah terjual.', 400, 'INVALID_QUOTA')
    }
    return tx.ticketType.update({ where: { id }, data: clean })
  })
}

export async function deleteTicketType(id) {
  if (!usePrisma()) {
    store.ticketTypes = store.ticketTypes.filter((t) => t.id !== id)
    return { id }
  }
  await prisma.ticketType.delete({ where: { id } })
  return { id }
}

export async function listOrdersByEvent(eventId) {
  if (!usePrisma()) return store.orders.filter((o) => o.event_id === eventId)
  return prisma.order.findMany({ where: { event_id: eventId }, orderBy: { created_at: 'desc' } })
}

export async function listOrdersByCustomer(customerId, userEmail = null) {
  if (!usePrisma()) return store.orders.filter((o) => o.customer_id === customerId)
  const cleanEmail = String(userEmail || '').trim()
  return prisma.order.findMany({
    where: cleanEmail
      ? {
        OR: [
          { customer_id: customerId },
          { customer: { email: { equals: cleanEmail, mode: 'insensitive' } } }
        ]
      }
      : { customer_id: customerId },
    orderBy: { created_at: 'desc' }
  })
}

export async function findOrderById(id) {
  const raw = Array.isArray(id) ? id[id.length - 1] : id
  const clean =
    String(raw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .pop() || ''
  if (!clean) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
  const baseRef = clean.replace(/-R[A-Z0-9]+$/i, '')
  if (!usePrisma()) {
    const ord = store.orders.find(
      (o) =>
        o.id === clean ||
        o.order_number === clean ||
        o.order_number === baseRef ||
        o.payment_metadata?.midtrans_order_id === clean
    )
    if (!ord) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    return ord
  }
  const orFilters: any[] = [{ id: clean }, { order_number: clean }]
  if (baseRef && baseRef !== clean) {
    orFilters.push({ order_number: baseRef })
  }
  const ord = await prisma.order.findFirst({ where: { OR: orFilters } })
  if (!ord) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
  return ord
}

export async function createOrder({ event_id, ticket_type_id, quantity, attendee, attendees = null, customer_id }: any) {
  await pricingDb.assertEventQuotaAvailable(event_id, 'participants', quantity)
  if (!usePrisma()) return store.createOrder({ event_id, ticket_type_id, quantity, attendee, attendees, customer_id })

  const [evt, tkt] = await Promise.all([
    prisma.event.findFirst({ where: { id: event_id, deleted_at: null } }),
    prisma.ticketType.findFirst({ where: { id: ticket_type_id, event_id } })
  ])
  if (!evt) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
  if (evt.status === 'Cancelled') {
    throw new AppError('Event telah dibatalkan dan tidak menerima pemesanan.', 409, 'EVENT_CANCELLED')
  }
  if (evt.publication_status !== 'Published') {
    throw new AppError('Event belum dipublikasikan dan tidak menerima pemesanan.', 409, 'EVENT_NOT_PUBLISHED')
  }
  if (!tkt) throw new AppError('Jenis tiket tidak ditemukan.', 404, 'TICKET_TYPE_NOT_FOUND')
  if (tkt.status !== 'On Sale') {
    throw new AppError(`Tiket sedang dalam status ${tkt.status}.`, 409, 'TICKET_NOT_ON_SALE')
  }

  const now = new Date()
  if (tkt.sale_start_at) {
    const startAt = new Date(tkt.sale_start_at)
    if (!Number.isNaN(startAt.getTime()) && startAt > now) {
      throw new AppError('Periode penjualan tiket ini belum dimulai.', 409, 'TICKET_SALE_NOT_STARTED')
    }
  }
  if (tkt.sale_end_at) {
    const endAt = new Date(tkt.sale_end_at)
    if (!Number.isNaN(endAt.getTime()) && endAt < now) {
      throw new AppError('Periode penjualan tiket ini telah berakhir.', 409, 'TICKET_SALE_ENDED')
    }
  }

  const minOrder = Number(tkt.min_per_order || 1)
  const maxOrder = Math.min(5, Number(tkt.max_per_order || 5))
  if (quantity < minOrder || quantity > maxOrder) {
    throw new AppError(
      `Jumlah tiket harus antara ${minOrder} sampai ${maxOrder} per transaksi.`,
      400,
      'INVALID_TICKET_QUANTITY'
    )
  }

  validateOrderAttendees(evt.checkout_form_config, quantity, attendee, attendees)

  // Resolve FK-safe customer_id outside the atomic write transaction
  let resolvedCustomerId = null
  if (customer_id) {
    const existingCustomer = await prisma.customer.findUnique({ where: { id: customer_id } })
    if (existingCustomer) {
      resolvedCustomerId = existingCustomer.id
    } else {
      const [organizerRow, adminRow] = await Promise.all([
        prisma.organizer.findUnique({ where: { id: customer_id } }),
        prisma.admin.findUnique({ where: { id: customer_id } })
      ])
      const buyerProfile = organizerRow || adminRow
      const buyerEmail = buyerProfile?.email || attendee.email
      const byEmail = await prisma.customer.findFirst({
        where: { email: { equals: buyerEmail, mode: 'insensitive' } }
      })
      if (byEmail) {
        resolvedCustomerId = byEmail.id
      } else {
        try {
          const syncedCustomer = await prisma.customer.create({
            data: {
              id: customer_id,
              full_name: buyerProfile?.full_name || attendee.full_name,
              email: buyerEmail,
              phone: buyerProfile?.phone || attendee.phone || null,
              email_verified: true
            }
          })
          resolvedCustomerId = syncedCustomer.id
        } catch {
          const fallbackCustomer = await prisma.customer.findFirst({
            where: { email: { equals: buyerEmail, mode: 'insensitive' } }
          })
          if (fallbackCustomer) {
            resolvedCustomerId = fallbackCustomer.id
          }
        }
      }
    }
  }

  const feePercent = await pricingDb.getTicketingAdminFeePercent()
  const feeCalc = computeTicketingPlatformFee(Number(tkt.price) * quantity, feePercent)
  const subtotal = feeCalc.subtotal
  const isFree = feeCalc.subtotal === 0
  const orderStatus = isFree ? 'Confirmed' : 'Pending'
  const paymentStatus = isFree ? 'Not Required' : 'Pending'
  const registrationStatus = isFree ? 'Confirmed' : 'Pending'
  const initialTicketStatus = isFree ? 'Active' : 'Pending'
  const orderNumber = generateOrderNumber()
  const ticketDrafts = Array.from({ length: quantity }, () => {
    const code = generateTicketCode()
    const rawToken = `TERRA:${code}:${event_id}:${generateQrToken().slice(0, 16)}`
    return {
      code,
      rawToken,
      hash: hashQrToken(rawToken)
    }
  })

  const result = await runTransaction(async (tx) => {
    let lockedRows: any[] = await tx.$queryRaw`
      SELECT id, quantity, sold_quantity, status
      FROM ticket_types
      WHERE id = ${ticket_type_id} AND event_id = ${event_id}
      FOR UPDATE
    `
    let locked = lockedRows[0]
    if (!locked) throw new AppError('Jenis tiket tidak ditemukan.', 404, 'TICKET_TYPE_NOT_FOUND')
    if (locked.status !== 'On Sale' && locked.status !== 'Sold Out') {
      throw new AppError(`Tiket sedang dalam status ${locked.status}.`, 409, 'TICKET_NOT_ON_SALE')
    }

    if (Number(locked.quantity) - Number(locked.sold_quantity) < quantity) {
      // Lazy-expire abandoned Pending paid orders past payment_expires_at to release locked inventory
      const staleOrders = await tx.order.findMany({
        where: {
          event_id,
          ticket_type_id,
          order_status: 'Pending',
          payment_status: 'Pending',
          payment_expires_at: { lt: new Date() }
        },
        select: { id: true, quantity: true }
      })
      if (staleOrders.length > 0) {
        let releasedQty = 0
        for (const stale of staleOrders) {
          const upd = await tx.order.updateMany({
            where: { id: stale.id, order_status: 'Pending', payment_status: 'Pending' },
            data: { order_status: 'Cancelled', payment_status: 'Expired' }
          })
          if (upd.count > 0) {
            releasedQty += Number(stale.quantity || 0)
            await tx.ticket.updateMany({ where: { order_id: stale.id }, data: { status: 'Cancelled' } })
            await tx.participant.updateMany({ where: { order_id: stale.id }, data: { registration_status: 'Cancelled' } })
          }
        }
        if (releasedQty > 0) {
          const restoredSold = Math.max(0, Number(locked.sold_quantity) - releasedQty)
          await tx.ticketType.update({
            where: { id: ticket_type_id },
            data: {
              sold_quantity: restoredSold,
              ...(restoredSold < Number(locked.quantity) ? { status: 'On Sale' } : {})
            }
          })
          locked = { ...locked, sold_quantity: restoredSold, status: restoredSold < Number(locked.quantity) ? 'On Sale' : locked.status }
        }
      }
    }

    if (locked.status !== 'On Sale') {
      throw new AppError(`Tiket sedang dalam status ${locked.status}.`, 409, 'TICKET_NOT_ON_SALE')
    }
    if (Number(locked.quantity) - Number(locked.sold_quantity) < quantity) {
      throw new AppError('Kuota tiket tidak mencukupi.', 409, 'TICKET_SOLD_OUT')
    }

    const nextSold = Number(locked.sold_quantity) + quantity
    await tx.ticketType.update({
      where: { id: ticket_type_id },
      data: {
        sold_quantity: nextSold,
        ...(nextSold >= Number(locked.quantity) ? { status: 'Sold Out' } : {})
      }
    })

    const order = await tx.order.create({
      data: {
        order_number: orderNumber,
        event_id,
        customer_id: resolvedCustomerId,
        ticket_type_id,
        quantity,
        subtotal,
        platform_fee_percent: feeCalc.platform_fee_percent,
        platform_fee: feeCalc.platform_fee,
        total: feeCalc.total,
        currency: tkt.currency,
        order_status: orderStatus,
        payment_status: paymentStatus,
        payment_method: isFree ? 'free' : 'midtrans_snap',
        payment_provider: isFree ? null : 'midtrans',
        payment_expires_at: isFree ? null : new Date(Date.now() + 24 * 60 * 60 * 1000),
        items: {
          create: {
            ticket_type_id,
            quantity,
            unit_price: Number(tkt.price),
            subtotal
          }
        }
      }
    })

    const perTicketAttendees =
      Array.isArray(attendees) && attendees.length === quantity ? attendees : null

    if (perTicketAttendees) {
      const createdParticipants: any[] = []
      const ticketData: any[] = []
      for (let i = 0; i < ticketDrafts.length; i++) {
        const draft = ticketDrafts[i]
        const entry = perTicketAttendees[i] || attendee
        const p = await tx.participant.create({
          data: {
            event_id,
            order_id: order.id,
            user_id: resolvedCustomerId,
            full_name: entry.full_name,
            email: entry.email,
            phone: entry.phone,
            ticket_type: tkt.name,
            ticket_code: draft.code,
            order_number: orderNumber,
            registration_status: registrationStatus,
            registration_data: entry.registration_data || {},
            checked_in: false
          }
        })
        createdParticipants.push(p)
        ticketData.push({
          event_id,
          event_title: evt.title,
          event_date: evt.start_at,
          location: evt.location_name,
          order_id: order.id,
          order_number: orderNumber,
          attendee_id: p.id,
          ticket_type_id: tkt.id,
          ticket_type: tkt.name,
          ticket_code: draft.code,
          qr_payload: draft.rawToken,
          qr_token_hash: draft.hash,
          participant_name: entry.full_name,
          status: initialTicketStatus
        })
      }

      await tx.ticket.createMany({ data: ticketData })
      const issuedTickets = await tx.ticket.findMany({ where: { order_id: order.id } })

      return {
        order,
        participant: createdParticipants[0],
        participants: createdParticipants,
        tickets: issuedTickets
      }
    }

    const participant = await tx.participant.create({
      data: {
        event_id,
        order_id: order.id,
        user_id: resolvedCustomerId,
        full_name: attendee.full_name,
        email: attendee.email,
        phone: attendee.phone,
        ticket_type: tkt.name,
        ticket_code: ticketDrafts[0]?.code || null,
        order_number: orderNumber,
        registration_status: registrationStatus,
        registration_data: attendee.registration_data || {},
        checked_in: false
      }
    })

    const ticketData = ticketDrafts.map((draft) => ({
      event_id,
      event_title: evt.title,
      event_date: evt.start_at,
      location: evt.location_name,
      order_id: order.id,
      order_number: orderNumber,
      attendee_id: participant.id,
      ticket_type_id: tkt.id,
      ticket_type: tkt.name,
      ticket_code: draft.code,
      qr_payload: draft.rawToken,
      qr_token_hash: draft.hash,
      participant_name: attendee.full_name,
      status: initialTicketStatus
    }))

    await tx.ticket.createMany({ data: ticketData })
    const issuedTickets = await tx.ticket.findMany({ where: { order_id: order.id } })

    return { order, participant, tickets: issuedTickets }
  })

  await logActivity({
    organization_id: evt.organization_id,
    event_id,
    user_id: customer_id || null,
    action: 'ORDER_CREATED',
    entity_type: 'order',
    entity_id: result.order.id,
    metadata: { order_number: orderNumber, quantity, is_free: isFree }
  })

  return result
}

export async function submitOrderPaymentProof(orderId, user, { payment_proof_url, payment_notes = '' }) {
  if (!usePrisma()) {
    const order = store.orders.find((o) => o.id === orderId)
    if (!order) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    if (order.customer_id !== user.id && user.role !== 'admin') {
      throw new AppError('Anda tidak berhak mengunggah bukti untuk order ini.', 403, 'FORBIDDEN')
    }
    if (order.order_status === 'Cancelled') {
      throw new AppError('Order telah dibatalkan.', 409, 'ORDER_ALREADY_CANCELLED')
    }
    if (['Verified', 'Paid', 'Not Required'].includes(order.payment_status)) {
      throw new AppError('Order ini sudah terverifikasi atau tidak memerlukan pembayaran.', 409, 'PAYMENT_ALREADY_SETTLED')
    }
    order.payment_proof_url = payment_proof_url
    order.payment_notes = payment_notes || order.payment_notes
    return order
  }

  const order = await prisma.order.findUnique({ where: { id: orderId } })
  if (!order) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
  if (order.customer_id !== user.id && user.role !== 'admin') {
    throw new AppError('Anda tidak berhak mengunggah bukti untuk order ini.', 403, 'FORBIDDEN')
  }
  if (order.order_status === 'Cancelled') {
    throw new AppError('Order telah dibatalkan.', 409, 'ORDER_ALREADY_CANCELLED')
  }
  if (['Verified', 'Paid', 'Not Required'].includes(order.payment_status)) {
    throw new AppError('Order ini sudah terverifikasi atau tidak memerlukan pembayaran.', 409, 'PAYMENT_ALREADY_SETTLED')
  }

  return prisma.order.update({
    where: { id: orderId },
    data: {
      payment_proof_url,
      payment_notes: payment_notes || order.payment_notes
    }
  })
}

export async function verifyOrderPayment(eventId, orderId, operatorUser) {
  if (!usePrisma()) {
    const order = store.orders.find((o) => o.id === orderId && o.event_id === eventId)
    if (!order) throw new AppError('Order tidak ditemukan pada event ini.', 404, 'ORDER_NOT_FOUND')
    if (order.order_status === 'Cancelled') {
      throw new AppError('Order sudah dibatalkan dan tidak dapat diverifikasi.', 409, 'ORDER_ALREADY_CANCELLED')
    }
    order.order_status = 'Confirmed'
    order.payment_status = 'Verified'
    order.verified_by = operatorUser?.id || null
    order.verified_at = new Date().toISOString()

    const tickets = store.tickets.filter((tk) => tk.order_id === order.id)
    tickets.forEach((tk) => {
      if (tk.status === 'Pending') tk.status = 'Active'
    })
    const participant = store.participants.find((p) => p.order_id === order.id)
    if (participant && participant.registration_status === 'Pending') {
      participant.registration_status = 'Confirmed'
    }
    if (order.customer_id) {
      await createNotification({
        user_id: order.customer_id,
        user_role: 'customer',
        title: `Pembayaran Terverifikasi: ${order.order_number}`,
        message: `Pembayaran tiket Anda telah diverifikasi oleh penyelenggara. E-Tiket QR kini aktif.`,
        type: 'success',
        reference_type: 'order',
        reference_id: order.id
      })
    }
    await logActivity({
      event_id: eventId,
      user_id: operatorUser?.id || null,
      action: 'ORDER_PAYMENT_VERIFIED',
      entity_type: 'order',
      entity_id: order.id
    })
    return { order, participant, tickets }
  }

  const result = await runTransaction(async (tx) => {
    const order = await tx.order.findFirst({ where: { id: orderId, event_id: eventId } })
    if (!order) throw new AppError('Order tidak ditemukan pada event ini.', 404, 'ORDER_NOT_FOUND')
    if (order.order_status === 'Cancelled') {
      throw new AppError('Order sudah dibatalkan dan tidak dapat diverifikasi.', 409, 'ORDER_ALREADY_CANCELLED')
    }

    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: {
        order_status: 'Confirmed',
        payment_status: 'Verified',
        verified_by: operatorUser?.id || null,
        verified_at: new Date()
      }
    })
    await tx.ticket.updateMany({
      where: { order_id: orderId, status: 'Pending' },
      data: { status: 'Active' }
    })
    await tx.participant.updateMany({
      where: { order_id: orderId, registration_status: 'Pending' },
      data: { registration_status: 'Confirmed' }
    })

    const [participant, tickets] = await Promise.all([
      tx.participant.findFirst({ where: { order_id: orderId } }),
      tx.ticket.findMany({ where: { order_id: orderId } })
    ])
    return { order: updatedOrder, participant, tickets }
  })

  if (result.order.customer_id) {
    await createNotification({
      user_id: result.order.customer_id,
      user_role: 'customer',
      title: `Pembayaran Terverifikasi: ${result.order.order_number}`,
      message: 'Pembayaran tiket Anda telah diverifikasi oleh penyelenggara. E-Tiket QR kini aktif.',
      type: 'success',
      reference_type: 'order',
      reference_id: result.order.id
    })
  }
  await logActivity({
    event_id: eventId,
    user_id: operatorUser?.id || null,
    action: 'ORDER_PAYMENT_VERIFIED',
    entity_type: 'order',
    entity_id: result.order.id
  })
  return result
}

export async function findOrderByOrderNumber(reference: string) {
  const clean = String(reference || '').trim()
  if (!clean) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
  const baseRef = clean.replace(/-R[A-Z0-9]+$/i, '')
  if (!usePrisma()) {
    const attempt =
      store.paymentAttempts.find((a) => a.gateway_order_id === clean && a.local_type === 'order') ||
      (baseRef !== clean
        ? store.paymentAttempts.find((a) => a.gateway_order_id === baseRef && a.local_type === 'order')
        : null)
    if (attempt) {
      const byAttempt = store.orders.find((o) => o.id === attempt.local_id)
      if (byAttempt) return byAttempt
    }
    const ord = store.orders.find(
      (o) =>
        o.order_number === clean ||
        o.order_number === baseRef ||
        o.id === clean ||
        o.payment_metadata?.midtrans_order_id === clean
    )
    if (!ord) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    return ord
  }

  const attemptIds = baseRef && baseRef !== clean ? [clean, baseRef] : [clean]
  for (const gatewayOrderId of attemptIds) {
    const attempt = await prisma.paymentAttempt.findUnique({ where: { gateway_order_id: gatewayOrderId } })
    if (attempt?.local_type === 'order') {
      const byAttempt = await prisma.order.findUnique({ where: { id: attempt.local_id } })
      if (byAttempt) return byAttempt
    }
  }

  const orFilters: any[] = [
    { order_number: clean },
    { id: clean },
    { payment_metadata: { path: ['midtrans_order_id'], equals: clean } }
  ]
  if (baseRef && baseRef !== clean) {
    orFilters.push({ order_number: baseRef })
  }
  const ord = await prisma.order.findFirst({
    where: {
      OR: orFilters
    }
  })
  if (!ord) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
  return ord
}

export async function updateOrderPaymentSession(orderId: string, patch: Record<string, any>) {
  if (!usePrisma()) {
    const ord = store.orders.find((o) => o.id === orderId)
    if (!ord) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    Object.assign(ord, {
      ...(patch.payment_provider !== undefined ? { payment_provider: patch.payment_provider } : {}),
      ...(patch.payment_method !== undefined ? { payment_method: patch.payment_method } : {}),
      ...(patch.payment_token !== undefined ? { payment_token: patch.payment_token } : {}),
      ...(patch.payment_redirect_url !== undefined ? { payment_redirect_url: patch.payment_redirect_url } : {}),
      ...(patch.payment_reference !== undefined ? { payment_reference: patch.payment_reference } : {}),
      ...(patch.payment_expires_at !== undefined ? { payment_expires_at: patch.payment_expires_at } : {}),
      ...(patch.payment_metadata !== undefined
        ? { payment_metadata: { ...(ord.payment_metadata || {}), ...patch.payment_metadata } }
        : {})
    })
    return ord
  }
  const existing = await prisma.order.findUnique({ where: { id: orderId } })
  if (!existing) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
  const mergedMeta =
    patch.payment_metadata !== undefined
      ? { ...((existing.payment_metadata as Record<string, any>) || {}), ...patch.payment_metadata }
      : undefined
  return prisma.order.update({
    where: { id: orderId },
    data: {
      ...(patch.payment_provider !== undefined ? { payment_provider: patch.payment_provider } : {}),
      ...(patch.payment_method !== undefined ? { payment_method: patch.payment_method } : {}),
      ...(patch.payment_token !== undefined ? { payment_token: patch.payment_token } : {}),
      ...(patch.payment_redirect_url !== undefined ? { payment_redirect_url: patch.payment_redirect_url } : {}),
      ...(patch.payment_reference !== undefined ? { payment_reference: patch.payment_reference } : {}),
      ...(patch.payment_expires_at !== undefined ? { payment_expires_at: patch.payment_expires_at } : {}),
      ...(mergedMeta !== undefined ? { payment_metadata: mergedMeta } : {})
    }
  })
}

export async function settleOrderFromGateway(orderId: string, gatewayInfo: Record<string, any> = {}) {
  const paidDateStr = new Date().toISOString().slice(0, 10)
  if (!usePrisma()) {
    const order = store.orders.find((o) => o.id === orderId)
    if (!order) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    const tickets = store.tickets.filter((tk) => tk.order_id === order.id)
    const participant = store.participants.find((p) => p.order_id === order.id) || null
    if (['Paid', 'Verified', 'Not Required'].includes(order.payment_status) || order.order_status === 'Confirmed') {
      return { alreadySettled: true, cancelledConflict: false, order, participant, tickets }
    }
    if (order.order_status === 'Cancelled') {
      return { alreadySettled: true, cancelledConflict: true, order, participant, tickets }
    }

    order.order_status = 'Confirmed'
    order.payment_status = 'Paid'
    order.payment_provider = gatewayInfo.provider || 'midtrans'
    order.payment_method = gatewayInfo.payment_type || order.payment_method || 'midtrans_snap'
    order.payment_reference = gatewayInfo.transaction_id || order.payment_reference || null
    order.paid_at = new Date().toISOString()
    order.verified_by = 'midtrans-gateway'
    order.verified_at = order.paid_at
    order.payment_metadata = { ...(order.payment_metadata || {}), ...(gatewayInfo.metadata || {}) }

    tickets.forEach((tk) => {
      if (tk.status === 'Pending') tk.status = 'Active'
    })
    if (participant && participant.registration_status === 'Pending') {
      participant.registration_status = 'Confirmed'
    }
    if (Number(order.total || 0) > 0) {
      store.incomes.unshift({
        id: 'inc-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
        event_id: order.event_id,
        category: 'Penjualan Tiket',
        description: `Pembayaran Midtrans (${order.order_number})`,
        amount: Number(order.subtotal ?? order.total),
        currency: order.currency || 'IDR',
        date: paidDateStr,
        created_by: 'midtrans-gateway'
      })
    }
    if (order.customer_id) {
      await createNotification({
        user_id: order.customer_id,
        user_role: 'customer',
        title: `Pembayaran Berhasil: ${order.order_number}`,
        message: 'Pembayaran via Midtrans berhasil dikonfirmasi. E-Tiket QR kini aktif.',
        type: 'success',
        reference_type: 'order',
        reference_id: order.id
      })
    }
    await logActivity({
      event_id: order.event_id,
      user_id: order.customer_id || null,
      action: 'ORDER_PAYMENT_GATEWAY_SETTLED',
      entity_type: 'order',
      entity_id: order.id,
      metadata: { order_number: order.order_number, payment_reference: order.payment_reference }
    })
    return { alreadySettled: false, cancelledConflict: false, order, participant, tickets }
  }

  const result = await runTransaction(async (tx) => {
    const lockedRows: any[] = await tx.$queryRaw`
      SELECT id, order_number, event_id, customer_id, order_status, payment_status, subtotal, total, currency, payment_metadata
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `
    const locked = lockedRows[0]
    if (!locked) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')

    if (['Paid', 'Verified', 'Not Required'].includes(locked.payment_status) || locked.order_status === 'Confirmed') {
      const [order, participant, tickets] = await Promise.all([
        tx.order.findUnique({ where: { id: orderId } }),
        tx.participant.findFirst({ where: { order_id: orderId } }),
        tx.ticket.findMany({ where: { order_id: orderId } })
      ])
      return { alreadySettled: true, cancelledConflict: false, order, participant, tickets }
    }
    if (locked.order_status === 'Cancelled') {
      const order = await tx.order.findUnique({ where: { id: orderId } })
      return { alreadySettled: true, cancelledConflict: true, order, participant: null, tickets: [] }
    }

    const now = new Date()
    const mergedMeta = {
      ...((locked.payment_metadata as Record<string, any>) || {}),
      ...(gatewayInfo.metadata || {})
    }
    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: {
        order_status: 'Confirmed',
        payment_status: 'Paid',
        payment_provider: gatewayInfo.provider || 'midtrans',
        payment_method: gatewayInfo.payment_type || 'midtrans_snap',
        payment_reference: gatewayInfo.transaction_id || null,
        paid_at: now,
        verified_by: 'midtrans-gateway',
        verified_at: now,
        payment_metadata: mergedMeta
      }
    })
    await tx.ticket.updateMany({
      where: { order_id: orderId, status: 'Pending' },
      data: { status: 'Active' }
    })
    await tx.participant.updateMany({
      where: { order_id: orderId, registration_status: 'Pending' },
      data: { registration_status: 'Confirmed' }
    })

    if (Number(locked.total || 0) > 0) {
      await tx.financeIncome.create({
        data: {
          event_id: locked.event_id,
          category: 'Penjualan Tiket',
          description: `Pembayaran Midtrans (${locked.order_number})`,
          amount: Number(locked.subtotal ?? locked.total),
          currency: locked.currency || 'IDR',
          date: paidDateStr,
          created_by: 'midtrans-gateway'
        }
      })
    }

    const [participant, tickets] = await Promise.all([
      tx.participant.findFirst({ where: { order_id: orderId } }),
      tx.ticket.findMany({ where: { order_id: orderId } })
    ])
    return { alreadySettled: false, cancelledConflict: false, order: updatedOrder, participant, tickets }
  })

  if (!result.alreadySettled && !result.cancelledConflict && result.order) {
    if (result.order.customer_id) {
      await createNotification({
        user_id: result.order.customer_id,
        user_role: 'customer',
        title: `Pembayaran Berhasil: ${result.order.order_number}`,
        message: 'Pembayaran via Midtrans berhasil dikonfirmasi. E-Tiket QR kini aktif.',
        type: 'success',
        reference_type: 'order',
        reference_id: result.order.id
      })
    }
    await logActivity({
      event_id: result.order.event_id,
      user_id: result.order.customer_id || null,
      action: 'ORDER_PAYMENT_GATEWAY_SETTLED',
      entity_type: 'order',
      entity_id: result.order.id,
      metadata: { order_number: result.order.order_number, payment_reference: result.order.payment_reference }
    })
  }
  return result
}

export async function expireOrCancelOrderFromGateway(
  orderId: string,
  reasonState: 'expired' | 'cancelled' | 'denied' | 'refunded' = 'expired',
  gatewayInfo: Record<string, any> = {}
) {
  const mappedPaymentStatus =
    reasonState === 'expired'
      ? 'Expired'
      : reasonState === 'denied'
        ? 'Denied'
        : reasonState === 'refunded'
          ? 'Refunded'
          : 'Cancelled'

  if (!usePrisma()) {
    const order = store.orders.find((o) => o.id === orderId)
    if (!order) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    if (reasonState !== 'refunded' && (['Paid', 'Verified', 'Not Required'].includes(order.payment_status) || order.order_status === 'Confirmed')) {
      return { updated: false, order }
    }
    if (order.order_status === 'Cancelled') {
      return { updated: false, order }
    }
    if (order.ticket_type_id) {
      const tkt = store.ticketTypes.find((t) => t.id === order.ticket_type_id)
      if (tkt) {
        tkt.sold_quantity = Math.max(0, Number(tkt.sold_quantity || 0) - Number(order.quantity || 0))
        if (tkt.status === 'Sold Out' && tkt.sold_quantity < tkt.quantity) tkt.status = 'On Sale'
      }
    }
    order.order_status = 'Cancelled'
    order.payment_status = mappedPaymentStatus
    order.payment_metadata = { ...(order.payment_metadata || {}), ...(gatewayInfo.metadata || {}) }
    store.tickets.filter((tk) => tk.order_id === orderId).forEach((tk) => { tk.status = 'Cancelled' })
    store.participants.filter((p) => p.order_id === orderId).forEach((p) => { p.registration_status = 'Cancelled' })
    return { updated: true, order }
  }

  return runTransaction(async (tx) => {
    const lockedRows: any[] = await tx.$queryRaw`
      SELECT id, order_number, event_id, ticket_type_id, quantity, order_status, payment_status, payment_metadata
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `
    const locked = lockedRows[0]
    if (!locked) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    if (reasonState !== 'refunded' && (['Paid', 'Verified', 'Not Required'].includes(locked.payment_status) || locked.order_status === 'Confirmed')) {
      const existing = await tx.order.findUnique({ where: { id: orderId } })
      return { updated: false, order: existing }
    }
    if (locked.order_status === 'Cancelled') {
      const existing = await tx.order.findUnique({ where: { id: orderId } })
      return { updated: false, order: existing }
    }

    const unusedCancelRes = await tx.ticket.updateMany({
      where: { order_id: orderId, status: { not: 'Used' } },
      data: { status: 'Cancelled' }
    })

    if (locked.ticket_type_id) {
      const tktRows: any[] = await tx.$queryRaw`
        SELECT id, quantity, sold_quantity, status
        FROM ticket_types
        WHERE id = ${locked.ticket_type_id}
        FOR UPDATE
      `
      const tkt = tktRows[0]
      if (tkt) {
        const restoreCount = reasonState === 'refunded' ? Number(unusedCancelRes?.count || 0) : Number(locked.quantity || 0)
        const nextSold = Math.max(0, Number(tkt.sold_quantity || 0) - restoreCount)
        await tx.ticketType.update({
          where: { id: tkt.id },
          data: {
            sold_quantity: nextSold,
            ...(tkt.status === 'Sold Out' && nextSold < Number(tkt.quantity) ? { status: 'On Sale' } : {})
          }
        })
      }
    }

    if (reasonState === 'refunded' && locked.order_number) {
      await tx.financeIncome.deleteMany({
        where: {
          event_id: locked.event_id,
          description: { contains: locked.order_number },
          created_by: 'midtrans-gateway'
        }
      })
    }

    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: {
        order_status: 'Cancelled',
        payment_status: mappedPaymentStatus,
        payment_metadata: {
          ...((locked.payment_metadata as Record<string, any>) || {}),
          ...(gatewayInfo.metadata || {})
        }
      }
    })
    await tx.participant.updateMany({ where: { order_id: orderId }, data: { registration_status: 'Cancelled' } })
    return { updated: true, order: updatedOrder }
  })
}

export async function cancelOrder(orderId, userId, isAdminOrAuthorized = false) {
  if (!usePrisma()) return store.cancelOrder(orderId, userId, isAdminOrAuthorized)

  return runTransaction(async (tx) => {
    const lockedOrders: any[] = await tx.$queryRaw`
      SELECT id, order_number, event_id, customer_id, ticket_type_id, quantity, order_status, payment_status
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `
    const order = lockedOrders[0]
    if (!order) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')
    if (!isAdminOrAuthorized && order.customer_id !== userId) {
      throw new AppError('Tidak memiliki izin membatalkan order ini.', 403, 'FORBIDDEN')
    }
    if (order.order_status === 'Cancelled') {
      throw new AppError('Order sudah dibatalkan sebelumnya.', 409, 'ORDER_ALREADY_CANCELLED')
    }
    if (!isAdminOrAuthorized && ['Paid', 'Verified'].includes(order.payment_status)) {
      throw new AppError(
        'Order yang sudah dibayar tidak dapat dibatalkan sendiri. Hubungi penyelenggara.',
        409,
        'ORDER_ALREADY_PAID'
      )
    }

    const usedTickets = await tx.ticket.count({ where: { order_id: orderId, status: 'Used' } })
    if (usedTickets > 0) {
      throw new AppError('Order tidak dapat dibatalkan karena tiket sudah digunakan check-in.', 409, 'ORDER_ALREADY_USED')
    }

    if (order.ticket_type_id) {
      const tktRows: any[] = await tx.$queryRaw`
        SELECT id, quantity, sold_quantity, status
        FROM ticket_types
        WHERE id = ${order.ticket_type_id}
        FOR UPDATE
      `
      const tkt = tktRows[0]
      if (tkt) {
        const nextSold = Math.max(0, Number(tkt.sold_quantity || 0) - Number(order.quantity || 0))
        await tx.ticketType.update({
          where: { id: tkt.id },
          data: {
            sold_quantity: nextSold,
            ...(tkt.status === 'Sold Out' && nextSold < Number(tkt.quantity) ? { status: 'On Sale' } : {})
          }
        })
      }
    }

    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: { order_status: 'Cancelled' }
    })
    await tx.ticket.updateMany({
      where: { order_id: orderId, status: { in: ['Active', 'Pending'] } },
      data: { status: 'Cancelled' }
    })
    await tx.participant.updateMany({ where: { order_id: orderId }, data: { registration_status: 'Cancelled' } })
    if (isAdminOrAuthorized && order.order_number) {
      await tx.financeIncome.deleteMany({
        where: {
          event_id: order.event_id,
          description: { contains: order.order_number },
          OR: [{ created_by: 'midtrans-gateway' }, { category: 'Penjualan Tiket' }]
        }
      })
    }
    return updatedOrder
  })
}

export async function listTicketsByOrder(orderId) {
  if (!usePrisma()) return store.tickets.filter((t) => t.order_id === orderId)
  return prisma.ticket.findMany({ where: { order_id: orderId } })
}

export async function listTicketsByCustomer(customerId, userEmail = null) {
  if (!usePrisma()) {
    const myOrderIds = new Set(store.orders.filter((o) => o.customer_id === customerId).map((o) => o.id))
    return store.tickets.filter((t) => myOrderIds.has(t.order_id))
  }
  const cleanEmail = String(userEmail || '').trim()
  return prisma.ticket.findMany({
    where: cleanEmail
      ? {
        order: {
          OR: [
            { customer_id: customerId },
            { customer: { email: { equals: cleanEmail, mode: 'insensitive' } } }
          ]
        }
      }
      : { order: { customer_id: customerId } },
    orderBy: { issued_at: 'desc' }
  })
}

export async function findTicketById(id) {
  if (!usePrisma()) {
    const tk = store.tickets.find((t) => t.id === id)
    if (!tk) throw new AppError('Tiket tidak ditemukan.', 404, 'TICKET_NOT_FOUND')
    return tk
  }
  const tk = await prisma.ticket.findUnique({ where: { id } })
  if (!tk) throw new AppError('Tiket tidak ditemukan.', 404, 'TICKET_NOT_FOUND')
  return tk
}

export async function findTicketEventIdByCode(code) {
  const parsed = parseTicketQrPayload(code)
  const raw = parsed.raw
  const cleanCode = parsed.ticketCode
  const hashed = hashQrToken(raw)
  if (!usePrisma()) {
    return (
      store.tickets.find(
        (t) =>
          (cleanCode && t.ticket_code.toUpperCase() === cleanCode) ||
          t.qr_token_hash === hashed ||
          t.qr_token_hash === raw ||
          t.qr_payload === raw ||
          t.id === raw
      )?.event_id || null
    )
  }
  const tk = await prisma.ticket.findFirst({
    where: {
      OR: [
        ...(cleanCode ? [{ ticket_code: { equals: cleanCode, mode: 'insensitive' } }] : []),
        { qr_token_hash: hashed },
        { qr_token_hash: raw },
        { qr_payload: raw },
        { id: raw }
      ]
    },
    select: { event_id: true }
  })
  return tk?.event_id || null
}

export async function listCheckins(eventId) {
  if (!usePrisma()) return store.checkinLogs.filter((c) => c.event_id === eventId)
  return prisma.checkinLog.findMany({ where: { event_id: eventId } })
}

export async function validateOrCheckIn(codeOrQr, station, operatorId, commitCheckIn = true, eventId = null, mode = 'qr') {
  if (!usePrisma()) return store.validateOrCheckIn(codeOrQr, station, operatorId, commitCheckIn, eventId, mode)

  const parsed = parseTicketQrPayload(codeOrQr)
  const raw = parsed.raw
  const cleanCode = parsed.ticketCode
  const hashed = hashQrToken(raw)
  const resolvedStation =
    mode === 'manual' && !String(station || '').includes('[Manual]')
      ? `${station || 'Gate A - Main Lobby'} [Manual]`
      : station

  return runTransaction(async (tx) => {
    const ticket = await tx.ticket.findFirst({
      where: {
        OR: [
          ...(cleanCode ? [{ ticket_code: { equals: cleanCode, mode: 'insensitive' } }] : []),
          { qr_token_hash: hashed },
          { qr_payload: raw }
        ]
      }
    })
    if (!ticket) {
      throw new AppError(`Tiket "${cleanCode || raw}" tidak ditemukan atau tidak valid.`, 404, 'TICKET_NOT_FOUND')
    }
    const evt = await tx.event.findFirst({
      where: { id: ticket.event_id, deleted_at: null },
      select: { id: true, status: true, publication_status: true }
    })
    if (!evt) {
      throw new AppError('Event tiket tidak ditemukan atau telah dihapus.', 404, 'EVENT_NOT_FOUND')
    }
    if (evt.status === 'Cancelled') {
      throw new AppError('Event telah dibatalkan sehingga check-in ditutup.', 409, 'EVENT_CANCELLED')
    }
    if (evt.publication_status === 'Suspended') {
      throw new AppError('Event sedang ditangguhkan oleh Admin sehingga check-in ditutup.', 409, 'EVENT_SUSPENDED')
    }
    if (parsed.isTerraQr) {
      if (parsed.eventId && ticket.event_id !== parsed.eventId) {
        throw new AppError('Payload QR Code tidak sesuai dengan event tiket.', 400, 'INVALID_QR_PAYLOAD')
      }
      const hashMatches = Boolean(ticket.qr_token_hash && ticket.qr_token_hash === hashed)
      const payloadMatches = Boolean(ticket.qr_payload && ticket.qr_payload === raw)
      if (!hashMatches && !payloadMatches) {
        throw new AppError('Token QR Code tidak valid atau telah dimodifikasi.', 400, 'INVALID_QR_SIGNATURE')
      }
    }
    if (eventId && ticket.event_id !== eventId) {
      throw new AppError(
        `Tiket ${ticket.ticket_code} terdaftar untuk event lain dan tidak berlaku di gate ini.`,
        409,
        'WRONG_EVENT_TICKET'
      )
    }
    if (ticket.status === 'Pending') {
      throw new AppError('Pembayaran tiket belum diverifikasi oleh panitia.', 409, 'TICKET_PAYMENT_PENDING')
    }
    if (ticket.status === 'Expired') {
      throw new AppError('Tiket telah kedaluwarsa dan tidak berlaku.', 409, 'TICKET_EXPIRED')
    }
    if (ticket.status === 'Cancelled') {
      throw new AppError('Tiket telah dibatalkan dan tidak berlaku.', 409, 'TICKET_CANCELLED')
    }
    if (ticket.status === 'Used') {
      throw new AppError(
        `Tiket ${ticket.ticket_code} (${ticket.participant_name}) sudah digunakan untuk check-in.`,
        409,
        'DUPLICATE_CHECKIN'
      )
    }

    if (!commitCheckIn) return { valid: true, ticket }

    const nowIso = new Date().toISOString()
    const claim = await tx.ticket.updateMany({
      where: { id: ticket.id, status: 'Active' },
      data: { status: 'Used', used_at: nowIso }
    })
    if (claim.count === 0) {
      throw new AppError(
        `Tiket ${ticket.ticket_code} sudah digunakan untuk check-in.`,
        409,
        'DUPLICATE_CHECKIN'
      )
    }

    const updatedTicket = await tx.ticket.findUnique({ where: { id: ticket.id } })
    const remainingUnused = ticket.attendee_id
      ? await tx.ticket.count({
        where: { attendee_id: ticket.attendee_id, status: { in: ['Active', 'Pending'] } }
      })
      : 0
    if (remainingUnused === 0) {
      await tx.participant.updateMany({
        where: {
          OR: [
            ...(ticket.attendee_id ? [{ id: ticket.attendee_id }] : []),
            { ticket_code: ticket.ticket_code }
          ]
        },
        data: { checked_in: true }
      })
    } else {
      await tx.participant.updateMany({
        where: { ticket_code: ticket.ticket_code },
        data: { checked_in: true }
      })
    }

    const checkin = await tx.checkinLog.create({
      data: {
        event_id: ticket.event_id,
        ticket_id: ticket.id,
        ticket_code: ticket.ticket_code,
        participant_name: ticket.participant_name,
        ticket_type: ticket.ticket_type,
        station: resolvedStation,
        checked_in_by: operatorId,
        checked_in_at: nowIso
      }
    })

    return { valid: true, ticket: updatedTicket, checkin }
  })
}

export async function listParticipants(eventId: string, { search, checked_in }: any = {}) {
  if (!usePrisma()) {
    let list = store.participants.filter((p) => p.event_id === eventId)
    if (checked_in === 'true') list = list.filter((p) => p.checked_in)
    if (checked_in === 'false') list = list.filter((p) => !p.checked_in)
    if (search) {
      const q = String(search).toLowerCase()
      list = list.filter(
        (p) =>
          p.full_name.toLowerCase().includes(q) ||
          p.email.toLowerCase().includes(q) ||
          (p.ticket_code || '').toLowerCase().includes(q)
      )
    }
    return list
  }

  return prisma.participant.findMany({
    where: {
      event_id: eventId,
      ...(checked_in === 'true' ? { checked_in: true } : {}),
      ...(checked_in === 'false' ? { checked_in: false } : {}),
      ...(search
        ? {
          OR: [
            { full_name: { contains: String(search), mode: 'insensitive' } },
            { email: { contains: String(search), mode: 'insensitive' } },
            { ticket_code: { contains: String(search), mode: 'insensitive' } }
          ]
        }
        : {})
    },
    orderBy: { created_at: 'desc' }
  })
}

export async function createManualParticipant(eventId, data) {
  await pricingDb.assertEventQuotaAvailable(eventId, 'participants', 1)
  const code = generateTicketCode()
  const rawPayload = `TERRA:${code}:${eventId}:${generateQrToken().slice(0, 16)}`
  const regStatus = data.registration_status || 'Confirmed'
  const isCheckedIn = regStatus === 'Confirmed' && Boolean(data.checked_in)
  const ticketStatus = ticketStatusForParticipant(regStatus, isCheckedIn)
  if (!usePrisma()) {
    const p = {
      id: 'pt-' + Date.now(),
      event_id: eventId,
      order_id: null,
      user_id: null,
      ...data,
      ticket_type: data.ticket_type || 'Manual Registration',
      ticket_code: code,
      order_number: 'MAN-' + Math.floor(10000 + Math.random() * 90000),
      registration_status: regStatus,
      registration_data: data.registration_data || {},
      checked_in: isCheckedIn
    }
    store.participants.unshift(p)
    store.tickets.unshift({
      id: 'tc-' + Date.now(),
      event_id: eventId,
      order_id: null,
      attendee_id: p.id,
      ticket_type: p.ticket_type,
      ticket_code: code,
      qr_payload: rawPayload,
      qr_token_hash: hashQrToken(rawPayload),
      participant_name: p.full_name,
      status: ticketStatus,
      issued_at: new Date().toISOString(),
      used_at: isCheckedIn ? new Date().toISOString() : null
    })
    return p
  }

  const evt = await getEventOrThrow(eventId)
  return runTransaction(async (tx) => {
    const participant = await tx.participant.create({
      data: {
        event_id: eventId,
        full_name: data.full_name,
        email: data.email,
        phone: data.phone || null,
        ticket_type: data.ticket_type || 'Manual Registration',
        ticket_code: code,
        order_number: 'MAN-' + Math.floor(10000 + Math.random() * 90000),
        registration_status: regStatus,
        registration_data: data.registration_data || {},
        checked_in: isCheckedIn
      }
    })
    await tx.ticket.create({
      data: {
        event_id: eventId,
        event_title: evt.title,
        event_date: evt.start_at,
        location: evt.location_name,
        attendee_id: participant.id,
        ticket_type: participant.ticket_type,
        ticket_code: code,
        qr_payload: rawPayload,
        qr_token_hash: hashQrToken(rawPayload),
        participant_name: participant.full_name,
        status: ticketStatus,
        used_at: isCheckedIn ? new Date().toISOString() : null
      }
    })
    return participant
  })
}

export async function findParticipantById(id) {
  if (!usePrisma()) {
    const p = store.participants.find((item) => item.id === id)
    if (!p) throw new AppError('Peserta tidak ditemukan.', 404, 'PARTICIPANT_NOT_FOUND')
    return p
  }
  const p = await prisma.participant.findUnique({ where: { id } })
  if (!p) throw new AppError('Peserta tidak ditemukan.', 404, 'PARTICIPANT_NOT_FOUND')
  return p
}

function ticketStatusForParticipant(registrationStatus: string | undefined, checkedIn: boolean, currentStatus?: string) {
  if (checkedIn) return 'Used'
  if (registrationStatus === 'Cancelled' || registrationStatus === 'Rejected') return 'Cancelled'
  if (registrationStatus === 'Pending') return 'Pending'
  if (registrationStatus === 'Confirmed') return 'Active'
  return currentStatus === 'Used' ? 'Active' : currentStatus || 'Active'
}

export async function updateParticipant(id, patch, operatorId = null) {
  const nowIso = new Date().toISOString()
  if (!usePrisma()) {
    const p = store.participants.find((item) => item.id === id)
    if (!p) throw new AppError('Peserta tidak ditemukan.', 404, 'PARTICIPANT_NOT_FOUND')
    Object.assign(p, patch)

    const linkedTickets = store.tickets.filter(
      (t) => t.attendee_id === id || (p.ticket_code && t.ticket_code === p.ticket_code)
    )
    for (const t of linkedTickets) {
      if (patch.full_name !== undefined) t.participant_name = p.full_name
      if (patch.ticket_type !== undefined) t.ticket_type = p.ticket_type
      if (patch.checked_in === true) {
        t.status = 'Used'
        t.used_at = t.used_at || nowIso
        const existingLog = store.checkinLogs.find((c) => c.ticket_id === t.id)
        if (!existingLog) {
          store.checkinLogs.unshift({
            id: 'chk-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
            event_id: t.event_id,
            ticket_id: t.id,
            ticket_code: t.ticket_code,
            participant_name: t.participant_name,
            ticket_type: t.ticket_type,
            station: 'Manual Check-in',
            checked_in_by: operatorId,
            checked_in_at: nowIso
          })
        }
      } else if (patch.checked_in === false) {
        t.status = ticketStatusForParticipant(p.registration_status, false, t.status)
        t.used_at = null
        store.checkinLogs = store.checkinLogs.filter((c) => c.ticket_id !== t.id)
      } else if (patch.registration_status !== undefined && t.status !== 'Used') {
        t.status = ticketStatusForParticipant(p.registration_status, false, t.status)
      }
    }
    return p
  }

  return runTransaction(async (tx) => {
    const existing = await tx.participant.findUnique({ where: { id } })
    if (!existing) throw new AppError('Peserta tidak ditemukan.', 404, 'PARTICIPANT_NOT_FOUND')

    const updated = await tx.participant.update({ where: { id }, data: patch })
    const linkedTickets = await tx.ticket.findMany({
      where: {
        OR: [
          { attendee_id: id },
          ...(updated.ticket_code ? [{ ticket_code: updated.ticket_code }] : [])
        ]
      }
    })

    for (const t of linkedTickets) {
      const ticketData: Record<string, any> = {}
      if (patch.full_name !== undefined) ticketData.participant_name = updated.full_name
      if (patch.ticket_type !== undefined) ticketData.ticket_type = updated.ticket_type

      if (patch.checked_in === true) {
        ticketData.status = 'Used'
        ticketData.used_at = t.used_at || nowIso
        await tx.checkinLog.upsert({
          where: { ticket_id: t.id },
          update: {
            participant_name: updated.full_name,
            ticket_type: updated.ticket_type
          },
          create: {
            event_id: t.event_id,
            ticket_id: t.id,
            ticket_code: t.ticket_code,
            participant_name: updated.full_name,
            ticket_type: updated.ticket_type,
            station: 'Manual Check-in',
            checked_in_by: operatorId,
            checked_in_at: nowIso
          }
        })
      } else if (patch.checked_in === false) {
        ticketData.status = ticketStatusForParticipant(updated.registration_status, false, t.status)
        ticketData.used_at = null
        await tx.checkinLog.deleteMany({ where: { ticket_id: t.id } })
      } else if (patch.registration_status !== undefined && t.status !== 'Used') {
        ticketData.status = ticketStatusForParticipant(updated.registration_status, false, t.status)
      }

      if (Object.keys(ticketData).length > 0) {
        await tx.ticket.update({ where: { id: t.id }, data: ticketData })
      }
    }

    return updated
  })
}

export async function deleteParticipant(id) {
  if (!usePrisma()) {
    const removedTicketIds = new Set(store.tickets.filter((t) => t.attendee_id === id).map((t) => t.id))
    store.participants = store.participants.filter((item) => item.id !== id)
    store.tickets = store.tickets.filter((t) => t.attendee_id !== id)
    if (removedTicketIds.size > 0) {
      store.checkinLogs = store.checkinLogs.filter((c) => !removedTicketIds.has(c.ticket_id))
    }
    return { id }
  }
  await prisma.participant.delete({ where: { id } })
  return { id }
}

// =============================================================================
// FINANCE, VENDORS, SPONSORS, DOCUMENTS, SURVEYS & REPORTS
// =============================================================================
export async function getFinanceSummary(eventId) {
  if (!usePrisma()) return store.getFinanceSummary(eventId)
  await getEventOrThrow(eventId)

  const [budgetRow, tickets, pendingOrders, incomes, expenses] = await Promise.all([
    prisma.eventBudget.findUnique({ where: { event_id: eventId } }),
    prisma.ticketType.findMany({ where: { event_id: eventId } }),
    prisma.order.findMany({
      where: { event_id: eventId, order_status: 'Pending', payment_status: 'Pending' },
      select: { ticket_type_id: true, quantity: true }
    }),
    prisma.financeIncome.findMany({ where: { event_id: eventId } }),
    prisma.financeExpense.findMany({ where: { event_id: eventId } })
  ])

  const pendingQtyByType = new Map<string, number>()
  for (const ord of pendingOrders) {
    if (!ord.ticket_type_id) continue
    pendingQtyByType.set(
      ord.ticket_type_id,
      (pendingQtyByType.get(ord.ticket_type_id) || 0) + Number(ord.quantity || 0)
    )
  }

  const budget = Number(budgetRow?.amount || 0)
  const paidBreakdown = tickets
    .filter((t) => Number(t.price) > 0)
    .map((t) => {
      const pendingQty = pendingQtyByType.get(t.id) || 0
      const confirmedSold = Math.max(0, Number(t.sold_quantity) - pendingQty)
      return {
        ticket_type_id: t.id,
        name: t.name,
        price: Number(t.price),
        sold_quantity: confirmedSold,
        revenue: Number(t.price) * confirmedSold
      }
    })
  const paidTicketRevenue = paidBreakdown.reduce((s, t) => s + t.revenue, 0)
  const manualIncome = incomes
    .filter((i) => i.created_by !== 'midtrans-gateway' && i.category !== 'Penjualan Tiket')
    .reduce((s, i) => s + Number(i.amount), 0)
  const totalIncome = paidTicketRevenue + manualIncome
  const totalExpense = expenses.reduce((s, e) => s + Number(e.amount), 0)

  return {
    budget,
    paid_ticket_breakdown: paidBreakdown,
    paid_ticket_revenue: paidTicketRevenue,
    manual_income: manualIncome,
    total_income: totalIncome,
    total_expense: totalExpense,
    net_balance: totalIncome - totalExpense,
    budget_utilization_pct: budget > 0 ? Math.round((totalExpense / budget) * 100) : 0
  }
}

export async function getBudget(eventId) {
  if (!usePrisma()) return { event_id: eventId, amount: store.budgets[eventId] || 0, currency: 'IDR' }
  const b = await prisma.eventBudget.findUnique({ where: { event_id: eventId } })
  return { event_id: eventId, amount: Number(b?.amount || 0), currency: b?.currency || 'IDR' }
}

export async function setBudget(eventId, amount) {
  if (!usePrisma()) {
    store.budgets[eventId] = amount
    return { event_id: eventId, amount }
  }
  return prisma.eventBudget.upsert({
    where: { event_id: eventId },
    update: { amount },
    create: { event_id: eventId, amount, currency: 'IDR' }
  })
}

export async function listIncomes(eventId) {
  if (!usePrisma()) return store.incomes.filter((i) => i.event_id === eventId)
  return prisma.financeIncome.findMany({ where: { event_id: eventId }, orderBy: { created_at: 'desc' } })
}

export async function createIncome(eventId, data, userId) {
  const date = data.date || new Date().toISOString().slice(0, 10)
  if (!usePrisma()) {
    const item = { id: 'inc-' + Date.now(), event_id: eventId, ...data, date }
    store.incomes.unshift(item)
    return item
  }
  return prisma.financeIncome.create({
    data: { event_id: eventId, ...data, date, created_by: userId }
  })
}

export async function updateIncome(id: string, patch: any) {
  const clean: Record<string, any> = {}
  if (patch.category !== undefined) clean.category = patch.category
  if (patch.description !== undefined) clean.description = patch.description
  if (patch.amount !== undefined) clean.amount = Number(patch.amount)
  if (patch.date !== undefined) clean.date = patch.date

  if (!usePrisma()) {
    const item = store.incomes.find((i) => i.id === id)
    if (!item) throw new AppError('Catatan pemasukan tidak ditemukan.', 404, 'INCOME_NOT_FOUND')
    Object.assign(item, clean)
    return item
  }
  const existing = await prisma.financeIncome.findUnique({ where: { id } })
  if (!existing) throw new AppError('Catatan pemasukan tidak ditemukan.', 404, 'INCOME_NOT_FOUND')
  return prisma.financeIncome.update({ where: { id }, data: clean })
}

export async function deleteIncome(id) {
  if (!usePrisma()) {
    const exists = store.incomes.some((i) => i.id === id)
    if (!exists) throw new AppError('Catatan pemasukan tidak ditemukan.', 404, 'INCOME_NOT_FOUND')
    store.incomes = store.incomes.filter((i) => i.id !== id)
    return { id }
  }
  const existing = await prisma.financeIncome.findUnique({ where: { id } })
  if (!existing) throw new AppError('Catatan pemasukan tidak ditemukan.', 404, 'INCOME_NOT_FOUND')
  await prisma.financeIncome.delete({ where: { id } })
  return { id }
}

export async function listExpenses(eventId) {
  if (!usePrisma()) return store.expenses.filter((e) => e.event_id === eventId)
  return prisma.financeExpense.findMany({ where: { event_id: eventId }, orderBy: { created_at: 'desc' } })
}

export async function createExpense(eventId, data, userId) {
  const date = data.date || new Date().toISOString().slice(0, 10)
  if (!usePrisma()) {
    const item = { id: 'exp-' + Date.now(), event_id: eventId, ...data, date }
    store.expenses.unshift(item)
    return item
  }
  return prisma.financeExpense.create({
    data: { event_id: eventId, ...data, date, created_by: userId }
  })
}

export async function updateExpense(id: string, patch: any) {
  const clean: Record<string, any> = {}
  if (patch.category !== undefined) clean.category = patch.category
  if (patch.description !== undefined) clean.description = patch.description
  if (patch.amount !== undefined) clean.amount = Number(patch.amount)
  if (patch.date !== undefined) clean.date = patch.date

  if (!usePrisma()) {
    const item = store.expenses.find((e) => e.id === id)
    if (!item) throw new AppError('Catatan pengeluaran tidak ditemukan.', 404, 'EXPENSE_NOT_FOUND')
    Object.assign(item, clean)
    return item
  }
  const existing = await prisma.financeExpense.findUnique({ where: { id } })
  if (!existing) throw new AppError('Catatan pengeluaran tidak ditemukan.', 404, 'EXPENSE_NOT_FOUND')
  return prisma.financeExpense.update({ where: { id }, data: clean })
}

export async function deleteExpense(id) {
  if (!usePrisma()) {
    const exists = store.expenses.some((e) => e.id === id)
    if (!exists) throw new AppError('Catatan pengeluaran tidak ditemukan.', 404, 'EXPENSE_NOT_FOUND')
    store.expenses = store.expenses.filter((e) => e.id !== id)
    return { id }
  }
  const existing = await prisma.financeExpense.findUnique({ where: { id } })
  if (!existing) throw new AppError('Catatan pengeluaran tidak ditemukan.', 404, 'EXPENSE_NOT_FOUND')
  await prisma.financeExpense.delete({ where: { id } })
  return { id }
}

export async function listVendors(eventId) {
  if (!usePrisma()) return store.vendors.filter((v) => v.event_id === eventId)
  return prisma.vendor.findMany({ where: { event_id: eventId }, orderBy: { created_at: 'desc' } })
}

export async function createVendor(eventId, data) {
  if (!usePrisma()) {
    const v = { id: 'v-' + Date.now(), event_id: eventId, ...data }
    store.vendors.unshift(v)
    return v
  }
  return prisma.vendor.create({ data: { event_id: eventId, ...data } })
}

export async function updateVendor(id, patch) {
  if (!usePrisma()) {
    const v = store.vendors.find((item) => item.id === id)
    if (!v) throw new AppError('Vendor tidak ditemukan.', 404, 'VENDOR_NOT_FOUND')
    Object.assign(v, patch)
    return v
  }
  return prisma.vendor.update({ where: { id }, data: patch })
}

export async function deleteVendor(id) {
  if (!usePrisma()) {
    store.vendors = store.vendors.filter((v) => v.id !== id)
    return { id }
  }
  await prisma.vendor.delete({ where: { id } })
  return { id }
}

export async function listSponsors(eventId) {
  if (!usePrisma()) return store.sponsors.filter((s) => s.event_id === eventId)
  return prisma.sponsor.findMany({ where: { event_id: eventId }, orderBy: { created_at: 'desc' } })
}

export async function createSponsor(eventId, data) {
  if (!usePrisma()) {
    const s = { id: 's-' + Date.now(), event_id: eventId, ...data }
    store.sponsors.unshift(s)
    return s
  }
  return prisma.sponsor.create({ data: { event_id: eventId, ...data } })
}

export async function updateSponsor(id, patch) {
  if (!usePrisma()) {
    const s = store.sponsors.find((item) => item.id === id)
    if (!s) throw new AppError('Sponsor tidak ditemukan.', 404, 'SPONSOR_NOT_FOUND')
    Object.assign(s, patch)
    return s
  }
  return prisma.sponsor.update({ where: { id }, data: patch })
}

export async function deleteSponsor(id) {
  if (!usePrisma()) {
    store.sponsors = store.sponsors.filter((s) => s.id !== id)
    return { id }
  }
  await prisma.sponsor.delete({ where: { id } })
  return { id }
}

export async function listDocuments(eventId) {
  if (!usePrisma()) return store.documents.filter((d) => d.event_id === eventId)
  return prisma.eventDocument.findMany({ where: { event_id: eventId }, orderBy: { created_at: 'desc' } })
}

export async function createDocument(eventId, body, userId) {
  const payload = {
    event_id: eventId,
    uploaded_by: userId || null,
    file_name: body?.file_name || 'Document.pdf',
    file_type: body?.file_type || null,
    description: body?.description || null,
    version: Number(body?.version || 1),
    category: body?.category || 'Operasional',
    visibility: body?.visibility || 'internal',
    file_path: body?.file_path || `events/${eventId}/${Date.now()}.pdf`
  }
  if (!usePrisma()) {
    const doc = { id: 'doc-' + Date.now(), ...payload, created_at: new Date().toISOString() }
    store.documents.unshift(doc)
    return doc
  }
  return prisma.eventDocument.create({ data: payload })
}

export async function findDocument(id) {
  if (!usePrisma()) {
    const doc = store.documents.find((d) => d.id === id)
    if (!doc) throw new AppError('Dokumen tidak ditemukan.', 404, 'DOC_NOT_FOUND')
    return doc
  }
  const doc = await prisma.eventDocument.findUnique({ where: { id } })
  if (!doc) throw new AppError('Dokumen tidak ditemukan.', 404, 'DOC_NOT_FOUND')
  return doc
}

export async function deleteDocument(id) {
  if (!usePrisma()) {
    store.documents = store.documents.filter((d) => d.id !== id)
    return { id }
  }
  await prisma.eventDocument.delete({ where: { id } })
  return { id }
}

export async function listSurveys(eventId) {
  if (!usePrisma()) return store.surveys.filter((s) => s.event_id === eventId)
  return prisma.eventSurvey.findMany({ where: { event_id: eventId }, orderBy: { created_at: 'desc' } })
}

export async function createSurvey(eventId, body) {
  const questions = Array.isArray(body?.questions) ? body.questions : []
  if (!usePrisma()) {
    const srv = {
      id: 'srv-' + Date.now(),
      event_id: eventId,
      title: body?.title || 'Survey Event',
      description: body?.description || '',
      questions,
      is_active: true,
      responses: [],
      created_at: new Date().toISOString()
    }
    store.surveys.unshift(srv)
    return srv
  }
  return prisma.eventSurvey.create({
    data: {
      event_id: eventId,
      title: body?.title || 'Survey Event',
      description: body?.description || '',
      questions,
      is_active: true,
      responses: []
    }
  })
}

export async function listPublicSurveysByEvent(slugOrId) {
  if (!usePrisma()) {
    const evt = store.events.find(
      (e) =>
        !e.deleted_at &&
        e.publication_status === 'Published' &&
        e.status !== 'Cancelled' &&
        (e.slug === slugOrId || e.id === slugOrId)
    )
    if (!evt) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
    if (!evt.enabled_modules.includes('feedback')) return []
    return store.surveys
      .filter((s) => s.event_id === evt.id && s.is_active !== false)
      .map(({ responses, ...rest }) => ({ ...rest, response_count: asArray(responses).length }))
  }
  const evt = await prisma.event.findFirst({
    where: {
      deleted_at: null,
      publication_status: 'Published',
      status: { not: 'Cancelled' },
      visibility: 'public',
      organization: { deleted_at: null },
      OR: [{ slug: slugOrId }, { id: slugOrId }]
    },
    select: { id: true, enabled_modules: true }
  })
  if (!evt) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
  if (!asArray(evt.enabled_modules).includes('feedback')) return []
  const surveys = await prisma.eventSurvey.findMany({
    where: { event_id: evt.id, is_active: true },
    orderBy: { created_at: 'desc' }
  })
  return surveys.map(({ responses, ...rest }) => ({ ...rest, response_count: asArray(responses).length }))
}

export async function submitSurveyResponse(surveyId, userId, answers = {}) {
  const answersJson = JSON.stringify(answers || {})
  if (answersJson.length > 8192) {
    throw new AppError('Payload jawaban survei terlalu besar.', 400, 'SURVEY_PAYLOAD_TOO_LARGE')
  }
  if (!usePrisma()) {
    const srv = store.surveys.find((s) => s.id === surveyId)
    if (!srv) throw new AppError('Survey tidak ditemukan.', 404, 'SURVEY_NOT_FOUND')
    if (srv.is_active === false) throw new AppError('Survey sudah ditutup.', 409, 'SURVEY_INACTIVE')
    const evt = store.events.find((e) => e.id === srv.event_id && !e.deleted_at)
    if (!evt || evt.publication_status !== 'Published' || evt.status === 'Cancelled' || evt.visibility !== 'public') {
      throw new AppError('Event survei tidak tersedia untuk publik.', 404, 'EVENT_NOT_FOUND')
    }
    if (!store.isModuleEnabled(srv.event_id, 'feedback')) {
      throw new AppError('Modul feedback sedang nonaktif pada event ini.', 403, 'MODULE_DISABLED')
    }
    const resp = { id: 'res-' + Date.now(), user_id: userId, answers, submitted_at: new Date().toISOString() }
    srv.responses.push(resp)
    return resp
  }

  return runTransaction(async (tx) => {
    const lockedRows: any[] = await tx.$queryRaw`
      SELECT id, event_id, is_active, responses FROM event_surveys WHERE id = ${surveyId} FOR UPDATE
    `
    const srv = lockedRows[0]
    if (!srv) throw new AppError('Survey tidak ditemukan.', 404, 'SURVEY_NOT_FOUND')
    if (!srv.is_active) throw new AppError('Survey sudah ditutup.', 409, 'SURVEY_INACTIVE')
    const evt = await tx.event.findFirst({
      where: {
        id: srv.event_id,
        deleted_at: null,
        publication_status: 'Published',
        status: { not: 'Cancelled' },
        visibility: 'public',
        organization: { deleted_at: null }
      },
      select: { id: true, enabled_modules: true }
    })
    if (!evt) throw new AppError('Event survei tidak tersedia untuk publik.', 404, 'EVENT_NOT_FOUND')
    if (!asArray(evt.enabled_modules).includes('feedback')) {
      throw new AppError('Modul feedback sedang nonaktif pada event ini.', 403, 'MODULE_DISABLED')
    }
    const resp = { id: 'res-' + Date.now(), user_id: userId, answers, submitted_at: new Date().toISOString() }
    const responses = [...asArray(srv.responses), resp]
    await tx.eventSurvey.update({ where: { id: surveyId }, data: { responses } })
    return resp
  })
}

export async function getEventReports(eventId) {
  const evt = await getEventOrThrow(eventId)
  const [tickets, evtParticipants, finance, tasks, schedules, vendors, sponsors] = await Promise.all([
    listTicketTypes(evt.id),
    listParticipants(evt.id),
    getFinanceSummary(evt.id),
    listTasks(evt.id),
    listSchedules(evt.id),
    listVendors(evt.id),
    listSponsors(evt.id)
  ])

  const totalQuota = tickets.reduce((s, t) => s + Number(t.quantity), 0)
  const totalSold = tickets.reduce((s, t) => s + Number(t.sold_quantity), 0)
  const checkedIn = evtParticipants.filter((p) => p.checked_in).length

  const leafTasks = tasks.filter((t) => !t.is_group)
  const taskPool = leafTasks.length ? leafTasks : tasks
  const tasks_summary = {
    total: taskPool.length,
    todo: taskPool.filter((t) => t.status === 'To Do').length,
    in_progress: taskPool.filter((t) => t.status === 'In Progress').length,
    review: taskPool.filter((t) => t.status === 'Review').length,
    done: taskPool.filter((t) => t.status === 'Done').length,
    cancelled: taskPool.filter((t) => t.status === 'Cancelled').length
  }

  return {
    event_id: evt.id,
    title: evt.title,
    sell_through_rate_pct: totalQuota ? Math.round((totalSold / totalQuota) * 100) : 0,
    total_quota: totalQuota,
    total_sold: totalSold,
    registered_participants: evtParticipants.length,
    checked_in_count: checkedIn,
    attendance_rate_pct: evtParticipants.length ? Math.round((checkedIn / evtParticipants.length) * 100) : 0,
    tasks_summary,
    schedules_total: schedules.length,
    vendors_count: vendors.length,
    sponsors_count: sponsors.length,
    finance
  }
}

// =============================================================================
// MARKETPLACE & ADMIN
// =============================================================================
function getEventTimestampMs(raw: any): number | null {
  const d = parseEventDateAssumingWib(raw)
  return d ? d.getTime() : null
}

function isEventPast(evt: any, nowMs = Date.now()): boolean {
  const endMs = getEventTimestampMs(evt?.end_at || evt?.end_date) ?? getEventTimestampMs(evt?.start_at || evt?.start_date)
  return endMs !== null && endMs < nowMs
}

function getEventSoldCount(evt: any): number {
  const types = evt?.ticket_types || evt?.ticketTypes || []
  return types.reduce((s: number, t: any) => s + Number(t?.sold_quantity || 0), 0)
}

function sortUpcomingPopularFirst(list: any[], nowMs = Date.now()) {
  return [...list].sort((a, b) => {
    const pastA = isEventPast(a, nowMs)
    const pastB = isEventPast(b, nowMs)
    if (pastA !== pastB) return pastA ? 1 : -1
    const soldDiff = getEventSoldCount(b) - getEventSoldCount(a)
    if (soldDiff !== 0) return soldDiff
    const startA = getEventTimestampMs(a?.start_at || a?.start_date) ?? Number.MAX_SAFE_INTEGER
    const startB = getEventTimestampMs(b?.start_at || b?.start_date) ?? Number.MAX_SAFE_INTEGER
    return pastA ? startB - startA : startA - startB
  })
}

function filterAndSortMarketplaceItems(list, { price_type, sort }) {
  let out = list
  if (price_type === 'free') {
    out = out.filter((evt) => (evt.ticket_types || []).some((t) => Number(t.price) === 0))
  } else if (price_type === 'paid') {
    out = out.filter((evt) => (evt.ticket_types || []).some((t) => Number(t.price) > 0))
  }

  if (sort === 'newest') {
    const nowMs = Date.now()
    return [...out].sort((a, b) => {
      const pastA = isEventPast(a, nowMs)
      const pastB = isEventPast(b, nowMs)
      if (pastA !== pastB) return pastA ? 1 : -1
      return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
    })
  }
  return sortUpcomingPopularFirst(out)
}

export async function listMarketplaceEvents({
  q,
  category,
  format,
  price_type,
  location,
  organizer,
  date_from,
  date_to,
  sort = 'upcoming',
  page = 1,
  limit = 12
}: any = {}) {
  const p = Math.max(1, Number(page) || 1)
  const l = Math.min(50, Math.max(1, Number(limit) || 12))

  if (!usePrisma()) {
    let list = store.events
      .filter(
        (e) =>
          !e.deleted_at &&
          e.publication_status === 'Published' &&
          e.status !== 'Cancelled' &&
          e.visibility === 'public'
      )
      .map((evt) => ({
        ...evt,
        organization: store.organizations.find((o) => o.id === evt.organization_id),
        ticket_types: store.ticketTypes.filter((t) => t.event_id === evt.id),
        schedules: store.schedules.filter((s) => s.event_id === evt.id && s.visibility === 'public')
      }))

    if (category) list = list.filter((e) => e.category === category)
    if (format) list = list.filter((e) => e.location_type === format)
    if (organizer) {
      list = list.filter((e) => e.organization_id === organizer || e.organization?.slug === organizer)
    }
    if (date_from) list = list.filter((e) => String(e.start_at || '') >= String(date_from))
    if (date_to) list = list.filter((e) => String(e.start_at || '').slice(0, 10) <= String(date_to))

    if (q || location) {
      list = filterEventsByDeepSearch(list, { q, location })
    }

    list = filterAndSortMarketplaceItems(list, { price_type, sort: q && sort === 'upcoming' ? 'relevance' : sort })
    const total = list.length
    const total_pages = Math.max(1, Math.ceil(total / l))
    const items = list.slice((p - 1) * l, p * l)
    const platform_fee_percent = await pricingDb.getTicketingAdminFeePercent()
    return { items, meta: { page: p, limit: l, total, total_pages, platform_fee_percent } }
  }

  const andClauses: any[] = []
  if (organizer) {
    andClauses.push({
      OR: [{ organization_id: String(organizer) }, { organization: { slug: String(organizer) } }]
    })
  }

  const where = {
    deleted_at: null,
    publication_status: 'Published',
    status: { not: 'Cancelled' },
    visibility: 'public',
    organization: { deleted_at: null },
    ...(category ? { category } : {}),
    ...(format ? { location_type: format } : {}),
    ...(andClauses.length ? { AND: andClauses } : {}),
    ...(date_from || date_to
      ? {
        start_at: {
          ...(date_from ? { gte: String(date_from) } : {}),
          ...(date_to ? { lte: `${String(date_to).slice(0, 10)}T23:59:59Z` } : {})
        }
      }
      : {})
  }

  if (q || location || price_type || sort !== 'newest') {
    const rows = await prisma.event.findMany({
      where,
      take: 200,
      orderBy: { start_at: 'asc' },
      include: {
        organization: true,
        ticketTypes: true,
        schedules: { where: { visibility: 'public' } }
      }
    })
    let formatted = rows.map((evt) => ({
      ...formatPrismaEvent(evt),
      ticket_types: evt.ticketTypes,
      schedules: evt.schedules
    }))
    if (q || location) {
      formatted = filterEventsByDeepSearch(formatted, { q, location })
    }
    formatted = filterAndSortMarketplaceItems(formatted, {
      price_type,
      sort: q && sort === 'upcoming' ? 'relevance' : sort
    })
    const total = formatted.length
    const total_pages = Math.max(1, Math.ceil(total / l))
    const platform_fee_percent = await pricingDb.getTicketingAdminFeePercent()
    return {
      items: formatted.slice((p - 1) * l, p * l),
      meta: { page: p, limit: l, total, total_pages, platform_fee_percent }
    }
  }

  const [total, rows] = await Promise.all([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      include: { organization: true, ticketTypes: true },
      orderBy: sort === 'newest' ? { created_at: 'desc' } : { start_at: 'asc' },
      skip: (p - 1) * l,
      take: l
    })
  ])
  const total_pages = Math.max(1, Math.ceil(total / l))
  const platform_fee_percent = await pricingDb.getTicketingAdminFeePercent()
  return {
    items: rows.map((evt) => ({ ...formatPrismaEvent(evt), ticket_types: evt.ticketTypes })),
    meta: { page: p, limit: l, total, total_pages, platform_fee_percent }
  }
}

export async function listFeaturedMarketplaceEvents() {
  if (!usePrisma()) {
    return store.events
      .filter(
        (e) =>
          !e.deleted_at &&
          e.publication_status === 'Published' &&
          e.status !== 'Cancelled' &&
          e.visibility === 'public' &&
          e.is_featured
      )
      .map((evt) => ({
        ...evt,
        organization: store.organizations.find((o) => o.id === evt.organization_id),
        ticket_types: store.ticketTypes.filter((t) => t.event_id === evt.id)
      }))
  }
  const rows = await prisma.event.findMany({
    where: {
      deleted_at: null,
      publication_status: 'Published',
      status: { not: 'Cancelled' },
      visibility: 'public',
      is_featured: true,
      organization: { deleted_at: null }
    },
    include: { organization: true, ticketTypes: true }
  })
  return sortUpcomingPopularFirst(
    rows.map((evt) => ({ ...formatPrismaEvent(evt), ticket_types: evt.ticketTypes }))
  )
}

export async function searchMarketplaceEvents(q) {
  if (!usePrisma()) {
    const list = store.events
      .filter(
        (e) =>
          !e.deleted_at &&
          e.publication_status === 'Published' &&
          e.status !== 'Cancelled' &&
          e.visibility === 'public'
      )
      .map((evt) => ({
        ...evt,
        organization: store.organizations.find((o) => o.id === evt.organization_id),
        ticket_types: store.ticketTypes.filter((t) => t.event_id === evt.id),
        schedules: store.schedules.filter((s) => s.event_id === evt.id && s.visibility === 'public')
      }))
    return filterEventsByDeepSearch(list, { q })
  }
  const rows = await prisma.event.findMany({
    where: {
      deleted_at: null,
      publication_status: 'Published',
      status: { not: 'Cancelled' },
      visibility: 'public',
      organization: { deleted_at: null }
    },
    take: 200,
    orderBy: { start_at: 'asc' },
    include: {
      organization: true,
      ticketTypes: true,
      schedules: { where: { visibility: 'public' } }
    }
  })
  const formatted = rows.map((e) => ({
    ...formatPrismaEvent(e),
    ticket_types: e.ticketTypes,
    schedules: e.schedules
  }))
  return filterEventsByDeepSearch(formatted, { q }).slice(0, 50)
}

export async function listActiveCategories() {
  if (!usePrisma()) return store.categories.filter((c) => c.is_active)
  return prisma.category.findMany({ where: { is_active: true }, orderBy: { sort_order: 'asc' } })
}

export async function listMarketplaceOrganizers() {
  if (!usePrisma()) {
    const pubEvents = store.events.filter(
      (e) => !e.deleted_at && e.publication_status === 'Published' && e.status !== 'Cancelled' && e.visibility === 'public'
    )
    return store.organizations.map((org) => ({
      id: org.id,
      name: org.name,
      slug: org.slug,
      description: org.description,
      logo_url: org.logo_url,
      cover_url: org.cover_url,
      verification_status: org.verification_status || (org.is_verified ? 'verified' : 'pending'),
      is_verified: org.verification_status === 'verified' || Boolean(org.is_verified),
      event_count: pubEvents.filter((e) => e.organization_id === org.id).length
    }))
  }
  const orgs = await prisma.organization.findMany({
    where: { deleted_at: null },
    take: 100,
    select: {
      id: true,
      name: true,
      slug: true,
      description: true,
      logo_url: true,
      cover_url: true,
      verification_status: true,
      _count: {
        select: {
          events: {
            where: { deleted_at: null, publication_status: 'Published', status: { not: 'Cancelled' }, visibility: 'public' }
          }
        }
      }
    }
  })
  return orgs.map(({ _count, ...org }) => ({
    ...org,
    is_verified: org.verification_status === 'verified',
    event_count: _count?.events || 0
  }))
}

export async function getPublicEventBySlugOrId(slug) {
  if (!usePrisma()) {
    const evt = store.events.find(
      (e) =>
        !e.deleted_at &&
        e.publication_status === 'Published' &&
        e.status !== 'Cancelled' &&
        e.visibility === 'public' &&
        (e.slug === slug || e.id === slug)
    )
    if (!evt) throw new AppError('Event tidak ditemukan di marketplace.', 404, 'EVENT_NOT_FOUND')
    const subEvents = store.events
      .filter(
        (e) =>
          !e.deleted_at &&
          e.parent_event_id === evt.id &&
          e.publication_status === 'Published' &&
          e.status !== 'Cancelled'
      )
      .map((s) => ({
        id: s.id,
        title: s.title,
        slug: s.slug,
        start_at: s.start_at,
        end_at: s.end_at,
        location_name: s.location_name,
        poster_url: s.poster_url
      }))
    const platform_fee_percent = await pricingDb.getTicketingAdminFeePercent()
    return {
      ...evt,
      checkout_form_config: normalizeCheckoutFormConfig(evt.checkout_form_config),
      organization: store.organizations.find((o) => o.id === evt.organization_id) || null,
      ticket_types: store.ticketTypes.filter((t) => t.event_id === evt.id && t.status !== 'Disabled'),
      schedules: store.schedules.filter((s) => s.event_id === evt.id && s.visibility === 'public'),
      sub_events: subEvents,
      platform_fee_percent
    }
  }

  const evt = await prisma.event.findFirst({
    where: {
      deleted_at: null,
      publication_status: 'Published',
      status: { not: 'Cancelled' },
      visibility: 'public',
      organization: { deleted_at: null },
      OR: [{ slug }, { id: slug }]
    },
    include: {
      organization: true,
      ticketTypes: { where: { status: { not: 'Disabled' } } },
      schedules: { where: { visibility: 'public' }, orderBy: { sort_order: 'asc' } }
    }
  })
  if (!evt) throw new AppError('Event tidak ditemukan di marketplace.', 404, 'EVENT_NOT_FOUND')
  const subEvents = await prisma.event.findMany({
    where: {
      deleted_at: null,
      parent_event_id: evt.id,
      publication_status: 'Published',
      status: { not: 'Cancelled' }
    },
    select: {
      id: true,
      title: true,
      slug: true,
      start_at: true,
      end_at: true,
      location_name: true,
      poster_url: true
    },
    orderBy: { start_at: 'asc' }
  })
  const platform_fee_percent = await pricingDb.getTicketingAdminFeePercent()
  return {
    ...formatPrismaEvent(evt),
    ticket_types: evt.ticketTypes,
    schedules: evt.schedules,
    sub_events: subEvents,
    platform_fee_percent
  }
}

export async function getPublicOrganizerBySlug(slug) {
  if (!usePrisma()) {
    const org = store.organizations.find((o) => o.slug === slug)
    if (!org) throw new AppError('Organizer tidak ditemukan.', 404, 'ORG_NOT_FOUND')
    const events = store.events.filter(
      (e) => !e.deleted_at && e.publication_status === 'Published' && e.status !== 'Cancelled' && e.visibility === 'public' && e.organization_id === org.id
    )
    return { ...org, events }
  }
  const org = await prisma.organization.findFirst({
    where: { slug, deleted_at: null },
    include: {
      events: {
        where: { deleted_at: null, publication_status: 'Published', status: { not: 'Cancelled' }, visibility: 'public' }
      }
    }
  })
  if (!org) throw new AppError('Organizer tidak ditemukan.', 404, 'ORG_NOT_FOUND')
  return { ...org, events: org.events.map((e) => formatPrismaEvent(e)) }
}

export async function createEventReport(eventId, reporterId, data) {
  const evt = await getEventOrThrow(eventId)
  if (evt.publication_status !== 'Published' || evt.visibility !== 'public') {
    throw new AppError('Event tidak ditemukan di marketplace.', 404, 'EVENT_NOT_FOUND')
  }
  if (!usePrisma()) {
    const report = {
      id: 'rep-' + Date.now(),
      event_id: eventId,
      reporter_id: reporterId || null,
      ...data,
      status: 'open',
      created_at: new Date().toISOString()
    }
    store.reports.unshift(report)
    return report
  }
  const custReporter = reporterId
    ? await prisma.customer.findUnique({ where: { id: reporterId }, select: { id: true } })
    : null
  return prisma.eventReport.create({
    data: { event_id: eventId, reporter_id: custReporter?.id || null, ...data, status: 'open' }
  })
}

export async function getAdminDashboard() {
  if (!usePrisma()) {
    const logs = store.systemErrorLogs || []
    const since24h = Date.now() - 24 * 60 * 60 * 1000
    return {
      total_users: store.users.length,
      total_customers: store.users.filter((u) => u.role === 'customer').length,
      total_organizers: store.users.filter((u) => u.role === 'organizer').length,
      total_admins: store.users.filter((u) => u.role === 'admin').length,
      total_organizations: store.organizations.length,
      total_events: store.events.filter((e) => !e.deleted_at).length,
      published_events: store.events.filter((e) => e.publication_status === 'Published').length,
      pending_events: store.events.filter((e) => e.publication_status === 'Pending Review').length,
      total_orders: store.orders.length,
      total_issued_tickets: store.tickets.length,
      total_checkins: store.checkinLogs.length,
      open_system_logs: logs.filter((l) => l.status === 'open' || l.status === 'investigating').length,
      critical_system_logs_24h: logs.filter(
        (l) => l.severity === 'critical' && new Date(l.created_at).getTime() >= since24h
      ).length
    }
  }
  const since24hDate = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const [
    total_customers,
    total_organizers,
    total_admins,
    total_organizations,
    total_events,
    published_events,
    pending_events,
    total_orders,
    total_issued_tickets,
    total_checkins,
    open_system_logs,
    critical_system_logs_24h
  ] = await Promise.all([
    prisma.customer.count(),
    prisma.organizer.count(),
    prisma.admin.count(),
    prisma.organization.count({ where: { deleted_at: null } }),
    prisma.event.count({ where: { deleted_at: null } }),
    prisma.event.count({ where: { deleted_at: null, publication_status: 'Published' } }),
    prisma.event.count({ where: { deleted_at: null, publication_status: 'Pending Review' } }),
    prisma.order.count(),
    prisma.ticket.count(),
    prisma.checkinLog.count(),
    prisma.systemErrorLog.count({ where: { status: { in: ['open', 'investigating'] } } }).catch(() => 0),
    prisma.systemErrorLog
      .count({ where: { severity: 'critical', created_at: { gte: since24hDate } } })
      .catch(() => 0)
  ])
  return {
    total_users: total_customers + total_organizers + total_admins,
    total_customers,
    total_organizers,
    total_admins,
    total_organizations,
    total_events,
    published_events,
    pending_events,
    total_orders,
    total_issued_tickets,
    total_checkins,
    open_system_logs,
    critical_system_logs_24h
  }
}

export function evaluateOrganizerSubscription(organizer) {
  if (!organizer || organizer.role === 'admin') {
    return {
      is_active: true,
      plan: 'unlimited',
      status: 'active',
      price_idr: 50000,
      expires_at: null,
      days_remaining: null
    }
  }

  const plan = organizer.subscription_plan || 'unsubscribed'
  const rawStatus = organizer.subscription_status || 'unpaid'
  const expiresAt = organizer.subscription_expires_at ? new Date(organizer.subscription_expires_at) : null
  const now = Date.now()
  const msLeft = expiresAt
    ? expiresAt.getTime() - now
    : rawStatus === 'active'
      ? 30 * 24 * 60 * 60 * 1000
      : 0
  const daysRemaining = msLeft > 0 ? Math.max(1, Math.ceil(msLeft / (24 * 60 * 60 * 1000))) : 0

  const isActive = Boolean(rawStatus === 'active' && msLeft > 0 && !organizer.is_suspended)

  return {
    is_active: isActive,
    plan: isActive ? plan : 'unsubscribed',
    status: isActive ? 'active' : rawStatus === 'unpaid' ? 'unpaid' : 'expired',
    price_idr: 50000,
    expires_at: expiresAt ? expiresAt.toISOString() : null,
    days_remaining: isActive ? daysRemaining : 0
  }
}

export async function hasActiveOrganizerOrTeamAccess(user) {
  if (!user) return false
  if (user.role !== 'organizer') return true

  const fresh = (await findUserById(user.id, 'organizer')) || user
  if (evaluateOrganizerSubscription(fresh).is_active) return true

  if (!usePrisma()) {
    const memberships = store.teamMembers.filter(
      (m) =>
        m.status === 'Active' &&
        (m.user_id === user.id || (user.email && m.email?.toLowerCase() === user.email.toLowerCase()))
    )
    for (const member of memberships) {
      const evt = store.events.find((e) => e.id === member.event_id && !e.deleted_at)
      if (!evt) continue
      const org = store.organizations.find((o) => o.id === evt.organization_id)
      const owner = org?.created_by ? store.users.find((u) => u.id === org.created_by) : null
      if (owner && evaluateOrganizerSubscription(owner).is_active) {
        return true
      }
    }
    return false
  }

  const teamRows = await prisma.teamMember.findMany({
    where: {
      status: 'Active',
      OR: [
        ...(user.id ? [{ user_id: user.id }] : []),
        ...(user.email ? [{ email: { equals: user.email, mode: 'insensitive' } }] : [])
      ]
    },
    include: {
      event: {
        include: {
          organization: {
            include: { creator: true }
          }
        }
      }
    }
  })

  for (const row of teamRows) {
    if (!row.event || row.event.deleted_at) continue
    const creator = row.event.organization?.creator
    if (creator && evaluateOrganizerSubscription({ ...creator, role: 'organizer' }).is_active) {
      return true
    }
  }
  return false
}

export async function activateOrganizerMonthlySubscription(organizerId: string, durationDays = 30) {
  if (!organizerId) return null
  const days = Math.max(1, Number(durationDays || 30))

  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === organizerId && u.role === 'organizer')
    if (!user) return null
    const baseMs =
      user.subscription_expires_at && new Date(user.subscription_expires_at).getTime() > Date.now()
        ? new Date(user.subscription_expires_at).getTime()
        : Date.now()
    const nextExpires = new Date(baseMs + days * 24 * 60 * 60 * 1000).toISOString()
    user.subscription_plan = 'monthly_50k'
    user.subscription_status = 'active'
    user.subscription_expires_at = nextExpires
    return user
  }

  const existing = await prisma.organizer.findUnique({ where: { id: organizerId } })
  if (!existing) return null
  const baseMs =
    existing.subscription_expires_at && new Date(existing.subscription_expires_at).getTime() > Date.now()
      ? new Date(existing.subscription_expires_at).getTime()
      : Date.now()
  const nextExpires = new Date(baseMs + days * 24 * 60 * 60 * 1000)
  const updated = await prisma.organizer.update({
    where: { id: organizerId },
    data: {
      subscription_plan: 'monthly_50k',
      subscription_status: 'active',
      subscription_expires_at: nextExpires
    }
  })
  return { ...updated, role: 'organizer' }
}

export async function ensureOrganizerDefaultOrganization(user, preferredName = '') {
  const existingOrgs = await listOrganizationsForUser(user)
  if (existingOrgs.length > 0) return existingOrgs[0]

  const orgTitle =
    String(preferredName || '').trim() ||
    `${String(user.full_name || user.email?.split('@')[0] || 'TERRA').trim()} Studio`

  return createOrganization(
    {
      name: orgTitle,
      slug: `${slugify(orgTitle) || 'terra-studio'}-${crypto.randomBytes(2).toString('hex')}`,
      description: `Organisasi penyelenggara event ${orgTitle}.`,
      email: user.email,
      website: 'https://terra.concern.web.id'
    },
    user
  )
}

export async function listAdminUsers() {
  if (!usePrisma()) {
    return store.users.map((u) => {
      const safe = sanitizeUser(u)
      return safe.role === 'organizer' ? { ...safe, subscription: evaluateOrganizerSubscription(u) } : safe
    })
  }
  const [customers, organizers, admins] = await Promise.all([
    prisma.customer.findMany({ orderBy: { created_at: 'desc' } }),
    prisma.organizer.findMany({ orderBy: { created_at: 'desc' } }),
    prisma.admin.findMany({ orderBy: { created_at: 'desc' } })
  ])
  return [
    ...customers.map((u: any) => sanitizeUser({ ...u, role: 'customer' })),
    ...organizers.map((u: any) => {
      const orgUser = { ...u, role: 'organizer' }
      return { ...sanitizeUser(orgUser), subscription: evaluateOrganizerSubscription(orgUser) }
    }),
    ...admins.map((u: any) => sanitizeUser({ ...u, role: 'admin' }))
  ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
}

export async function createAdminOrganizer({
  id,
  full_name,
  organization_name,
  email,
  phone,
  password_hash,
  plan = 'pro_monthly',
  duration_days = 30
}) {
  const cleanEmail = String(email).trim().toLowerCase()
  const days = Math.max(1, Number(duration_days) || (plan === 'free_trial' ? 14 : 30))
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000)
  const status = plan === 'free_trial' ? 'trialing' : 'active'

  const existing = await findUserByEmail(cleanEmail, 'organizer')
  if (existing) {
    throw new AppError('Email Organizer ini sudah terdaftar di database.', 409, 'EMAIL_EXISTS')
  }

  const organizer = await upsertUser({
    id: id || `orgu-${Date.now()}`,
    full_name: full_name.trim(),
    email: cleanEmail,
    phone: phone || null,
    password_hash,
    role: 'organizer',
    provider: 'email',
    email_verified: true,
    is_suspended: false,
    subscription_plan: plan,
    subscription_status: status,
    subscription_expires_at: expiresAt
  })

  let organization = null
  if (organization_name && organization_name.trim()) {
    organization = await createOrganization(
      {
        name: organization_name.trim(),
        description: `Organisasi penyelenggara event ${organization_name.trim()}.`,
        email: cleanEmail,
        phone: phone || undefined,
        website: 'https://terra.id'
      },
      organizer
    )
  }

  return {
    organizer: {
      ...organizer,
      subscription: evaluateOrganizerSubscription(organizer)
    },
    organization
  }
}

export async function updateOrganizerSubscription(organizerId, { plan, status, duration_days }) {
  const expiresAt =
    status === 'expired' || status === 'unpaid'
      ? new Date(Date.now() - 60 * 1000)
      : duration_days !== undefined
        ? new Date(Date.now() + Number(duration_days) * 24 * 60 * 60 * 1000)
        : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)

  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === organizerId && u.role === 'organizer')
    if (!user) throw new AppError('Organizer tidak ditemukan.', 404, 'USER_NOT_FOUND')
    if (plan) user.subscription_plan = plan
    user.subscription_status = status
    user.subscription_expires_at = expiresAt.toISOString()
    return { ...user, subscription: evaluateOrganizerSubscription(user) }
  }

  const existing = await prisma.organizer.findUnique({ where: { id: organizerId } })
  if (!existing) throw new AppError('Organizer tidak ditemukan.', 404, 'USER_NOT_FOUND')

  const updated = await prisma.organizer.update({
    where: { id: organizerId },
    data: {
      ...(plan ? { subscription_plan: plan } : {}),
      subscription_status: status,
      subscription_expires_at: expiresAt
    }
  })
  const orgUser = { ...updated, role: 'organizer' }
  return { ...orgUser, subscription: evaluateOrganizerSubscription(orgUser) }
}

export async function updateAdminUserStatus(id, isSuspended) {
  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === id)
    if (!user) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
    user.is_suspended = Boolean(isSuspended)
    return sanitizeUser(user)
  }
  const existing = await findUserById(id)
  if (!existing) throw new AppError('User tidak ditemukan.', 404, 'USER_NOT_FOUND')
  const updated = await roleDelegate(existing.role).update({
    where: { id },
    data: { is_suspended: Boolean(isSuspended) }
  })
  return sanitizeUser({ ...updated, role: existing.role })
}

export async function listAllOrganizations() {
  if (!usePrisma()) return store.organizations
  return prisma.organization.findMany({
    where: { deleted_at: null },
    include: { members: true },
    orderBy: { created_at: 'desc' }
  })
}

export async function listVerifications() {
  if (!usePrisma()) return store.verifications
  return prisma.organizerVerification.findMany()
}

export async function reviewVerification(idOrOrgId, statusInput, notes, adminId) {
  const status = ['verified', 'rejected', 'request_documents'].includes(statusInput)
    ? statusInput
    : 'rejected'
  const orgStatus = status === 'request_documents' ? 'pending' : status

  if (!usePrisma()) {
    let ver = store.verifications.find((v) => v.id === idOrOrgId || v.organization_id === idOrOrgId)
    const org = store.organizations.find((o) => o.id === idOrOrgId || o.id === ver?.organization_id)
    if (!ver && !org) throw new AppError('Data verifikasi tidak ditemukan.', 404, 'VERIFICATION_NOT_FOUND')
    if (!ver && org) {
      ver = { id: 'ver-' + Date.now(), organization_id: org.id, verification_status: status }
      store.verifications.push(ver)
    }
    ver.verification_status = status
    ver.review_notes = notes || ''
    ver.reviewed_by = adminId
    ver.reviewed_at = new Date().toISOString()
    if (org) {
      org.verification_status = orgStatus
      if (org.created_by) {
        await createNotification({
          user_id: org.created_by,
          user_role: 'organizer',
          title: `Verifikasi Organisasi: ${org.name}`,
          message:
            status === 'verified'
              ? `Organisasi ${org.name} telah terverifikasi.`
              : status === 'request_documents'
                ? `Admin meminta kelengkapan dokumen untuk ${org.name}: ${notes || '-'}`
                : `Verifikasi organisasi ${org.name} ditolak: ${notes || '-'}`,
          type: status === 'verified' ? 'success' : 'warning',
          reference_type: 'organization',
          reference_id: org.id
        })
      }
    }
    return { verification: ver, organization: org }
  }

  const out = await runTransaction(async (tx) => {
    let ver = await tx.organizerVerification.findFirst({
      where: { OR: [{ id: idOrOrgId }, { organization_id: idOrOrgId }] }
    })
    const org = await tx.organization.findFirst({
      where: { OR: [{ id: idOrOrgId }, ...(ver ? [{ id: ver.organization_id }] : [])] }
    })
    if (!ver && !org) throw new AppError('Data verifikasi tidak ditemukan.', 404, 'VERIFICATION_NOT_FOUND')

    const nowIso = new Date().toISOString()
    if (ver) {
      ver = await tx.organizerVerification.update({
        where: { id: ver.id },
        data: { verification_status: status, review_notes: notes || '', reviewed_by: adminId, reviewed_at: nowIso }
      })
    } else if (org) {
      ver = await tx.organizerVerification.create({
        data: {
          organization_id: org.id,
          verification_status: status,
          review_notes: notes || '',
          reviewed_by: adminId,
          reviewed_at: nowIso
        }
      })
    }
    const updatedOrg = org
      ? await tx.organization.update({ where: { id: org.id }, data: { verification_status: orgStatus } })
      : null
    return { verification: ver, organization: updatedOrg }
  })

  if (out.organization?.created_by) {
    await createNotification({
      user_id: out.organization.created_by,
      user_role: 'organizer',
      title: `Verifikasi Organisasi: ${out.organization.name}`,
      message:
        status === 'verified'
          ? `Organisasi ${out.organization.name} telah terverifikasi.`
          : status === 'request_documents'
            ? `Admin meminta kelengkapan dokumen untuk ${out.organization.name}: ${notes || '-'}`
            : `Verifikasi organisasi ${out.organization.name} ditolak: ${notes || '-'}`,
      type: status === 'verified' ? 'success' : 'warning',
      reference_type: 'organization',
      reference_id: out.organization.id
    })
  }
  return out
}

export async function listAdminEvents() {
  if (!usePrisma()) {
    return store.events
      .filter((e) => !e.deleted_at)
      .map((evt) => ({
        ...evt,
        organization: store.organizations.find((o) => o.id === evt.organization_id),
        ticket_types: store.ticketTypes.filter((t) => t.event_id === evt.id)
      }))
  }
  const rows = await prisma.event.findMany({
    where: { deleted_at: null },
    include: { organization: true, ticketTypes: true },
    orderBy: { created_at: 'desc' }
  })
  return rows.map((evt) => ({ ...formatPrismaEvent(evt), ticket_types: evt.ticketTypes }))
}

export async function moderateEvent(eventId, action, adminId, notes = '') {
  const map = {
    approve: { pub: 'Approved', label: 'disetujui (Approved)' },
    request_revision: { pub: 'Revision Requested', label: 'diminta revisi' },
    reject: { pub: 'Rejected', label: 'ditolak (Rejected)' },
    suspend: { pub: 'Suspended', label: 'disuspend (Suspended)' }
  }
  const entry = map[action]
  if (!entry) throw new AppError('Aksi moderasi tidak valid.', 400, 'INVALID_ACTION')

  if (!usePrisma()) {
    const evt = store.getEvent(eventId)
    evt.publication_status = entry.pub
    const log = {
      id: 'mod-' + Date.now(),
      event_id: evt.id,
      admin_id: adminId,
      action,
      notes,
      created_at: new Date().toISOString()
    }
    store.moderationLogs.unshift(log)
    if (evt.created_by) {
      await createNotification({
        user_id: evt.created_by,
        user_role: 'organizer',
        title: `Moderasi Event: ${evt.title}`,
        message: `Event ${evt.title} telah ${entry.label}${notes ? `. Catatan: ${notes}` : '.'}`,
        type: action === 'approve' ? 'success' : 'warning',
        reference_type: 'event',
        reference_id: evt.id
      })
    }
    return { event: evt, log }
  }

  const out = await runTransaction(async (tx) => {
    const existing = await tx.event.findFirst({ where: { id: eventId, deleted_at: null } })
    if (!existing) throw new AppError('Event tidak ditemukan.', 404, 'EVENT_NOT_FOUND')
    const event = await tx.event.update({
      where: { id: eventId },
      data: {
        publication_status: entry.pub
      }
    })
    const log = await tx.eventModerationLog.create({
      data: { event_id: eventId, admin_id: adminId, action, notes }
    })
    return { event: formatPrismaEvent(event), log }
  })

  if (out.event?.created_by) {
    await createNotification({
      user_id: out.event.created_by,
      user_role: 'organizer',
      title: `Moderasi Event: ${out.event.title}`,
      message: `Event ${out.event.title} telah ${entry.label}${notes ? `. Catatan: ${notes}` : '.'}`,
      type: action === 'approve' ? 'success' : 'warning',
      reference_type: 'event',
      reference_id: out.event.id
    })
  }
  return out
}

export async function listModerationLogs() {
  if (!usePrisma()) return store.moderationLogs
  return prisma.eventModerationLog.findMany({ orderBy: { created_at: 'desc' } })
}

export async function listAdminOrders() {
  if (!usePrisma()) {
    return store.orders.slice(0, 200).map((ord) => {
      const evt = store.events.find((e) => e.id === ord.event_id)
      return { ...ord, event_title: evt?.title || ord.event_id }
    })
  }
  const orders = await prisma.order.findMany({
    orderBy: { created_at: 'desc' },
    take: 200,
    include: { event: { select: { title: true } } }
  })
  return orders.map((ord) => ({ ...ord, event_title: ord.event?.title || ord.event_id }))
}

export async function listAdminActivityLogs() {
  if (!usePrisma()) return store.activityLogs.slice(0, 200)
  return prisma.activityLog.findMany({ orderBy: { created_at: 'desc' }, take: 200 })
}

export async function listAllCategories() {
  if (!usePrisma()) return store.categories
  return prisma.category.findMany({ orderBy: { sort_order: 'asc' } })
}

export async function createCategory(data) {
  const slug = slugify(data.name)
  if (!usePrisma()) {
    const cat = { id: 'cat-' + Date.now(), slug, is_active: true, ...data }
    store.categories.push(cat)
    return cat
  }
  return prisma.category.create({ data: { slug, is_active: true, ...data } })
}

export async function updateCategory(id, patch) {
  if (!usePrisma()) {
    const cat = store.categories.find((c) => c.id === id)
    if (!cat) throw new AppError('Kategori tidak ditemukan.', 404, 'CATEGORY_NOT_FOUND')
    Object.assign(cat, patch)
    return cat
  }
  return prisma.category.update({ where: { id }, data: patch })
}

export async function deleteCategory(id) {
  if (!usePrisma()) {
    store.categories = store.categories.filter((c) => c.id !== id)
    return { id }
  }
  await prisma.category.delete({ where: { id } })
  return { id }
}

export async function listReports() {
  if (!usePrisma()) return store.reports
  return prisma.eventReport.findMany({ orderBy: { created_at: 'desc' } })
}

export async function updateReportStatus(id, status, adminId) {
  if (!usePrisma()) {
    const rep = store.reports.find((r) => r.id === id)
    if (!rep) throw new AppError('Laporan tidak ditemukan.', 404, 'REPORT_NOT_FOUND')
    rep.status = status
    rep.reviewed_by = adminId
    return rep
  }
  return prisma.eventReport.update({
    where: { id },
    data: { status, reviewed_by: adminId }
  })
}

export async function adminCreateUser({
  id,
  full_name,
  email,
  phone = null,
  password_hash,
  role = 'customer',
  organization_name = '',
  plan = 'pro_monthly',
  duration_days = 30
}: any) {
  if (role === 'organizer') {
    const out = await createAdminOrganizer({
      id,
      full_name,
      organization_name: organization_name || `${full_name} Studio`,
      email,
      phone,
      password_hash,
      plan,
      duration_days
    })
    return { user: out.organizer, organization: out.organization }
  }

  const cleanEmail = String(email).trim().toLowerCase()
  const existing = await findUserByEmail(cleanEmail, role)
  if (existing) {
    throw new AppError(`Email sudah terdaftar pada role ${role}.`, 409, 'EMAIL_EXISTS')
  }

  const created = await upsertUser({
    id: id || `${role === 'admin' ? 'adm' : 'usr'}-${Date.now()}`,
    full_name: full_name.trim(),
    email: cleanEmail,
    phone: phone || null,
    password_hash,
    role,
    provider: 'email',
    email_verified: true,
    is_suspended: false
  })
  return { user: sanitizeUser(created), organization: null }
}

export async function adminUpdateUser(id: string, patch: Record<string, any>, actingAdminId?: string | null) {
  if (id === actingAdminId && patch.is_suspended === true) {
    throw new AppError('Tidak dapat menangguhkan akun Superadmin yang sedang aktif digunakan.', 400, 'CANNOT_SUSPEND_SELF')
  }
  const existing = await findUserById(id)
  if (!existing) throw new AppError('Pengguna tidak ditemukan.', 404, 'USER_NOT_FOUND')

  const nextEmail = patch.email ? String(patch.email).trim().toLowerCase() : existing.email
  if (patch.email && nextEmail !== String(existing.email).toLowerCase()) {
    const dup = await findUserByEmail(nextEmail, existing.role)
    if (dup && dup.id !== id) {
      throw new AppError('Email tersebut sudah digunakan akun lain.', 409, 'EMAIL_EXISTS')
    }
  }

  if (!usePrisma()) {
    const user = store.users.find((u) => u.id === id)
    if (!user) throw new AppError('Pengguna tidak ditemukan.', 404, 'USER_NOT_FOUND')
    if (patch.full_name !== undefined) user.full_name = patch.full_name.trim()
    if (patch.email !== undefined) user.email = nextEmail
    if (patch.phone !== undefined) user.phone = patch.phone || null
    if (patch.password_hash) user.password_hash = patch.password_hash
    if (patch.is_suspended !== undefined) user.is_suspended = Boolean(patch.is_suspended)
    if (patch.email_verified !== undefined) user.email_verified = Boolean(patch.email_verified)
    if (user.role === 'organizer' && (patch.plan || patch.subscription_status || patch.duration_days !== undefined)) {
      return updateOrganizerSubscription(id, {
        plan: patch.plan,
        status: patch.subscription_status || user.subscription_status || 'active',
        duration_days: patch.duration_days
      })
    }
    const safe = sanitizeUser(user)
    return safe.role === 'organizer' ? { ...safe, subscription: evaluateOrganizerSubscription(user) } : safe
  }

  const updateData: Record<string, any> = {}
  if (patch.full_name !== undefined) updateData.full_name = patch.full_name.trim()
  if (patch.email !== undefined) updateData.email = nextEmail
  if (patch.phone !== undefined) updateData.phone = patch.phone || null
  if (patch.password_hash) updateData.password_hash = patch.password_hash
  if (patch.is_suspended !== undefined) updateData.is_suspended = Boolean(patch.is_suspended)
  if (patch.email_verified !== undefined) updateData.email_verified = Boolean(patch.email_verified)

  if (Object.keys(updateData).length > 0) {
    await roleDelegate(existing.role).update({ where: { id }, data: updateData })
  }

  if (existing.role === 'organizer' && (patch.plan || patch.subscription_status || patch.duration_days !== undefined)) {
    const updatedOrgUser = await updateOrganizerSubscription(id, {
      plan: patch.plan,
      status: patch.subscription_status || existing.subscription_status || 'active',
      duration_days: patch.duration_days
    })
    return { ...sanitizeUser(updatedOrgUser), subscription: updatedOrgUser.subscription }
  }

  const refreshed = await findUserById(id, existing.role)
  const safe = sanitizeUser(refreshed)
  return safe.role === 'organizer' ? { ...safe, subscription: evaluateOrganizerSubscription(refreshed) } : safe
}

export async function adminDeleteUser(id: string, actingAdminId?: string | null) {
  if (id === actingAdminId) {
    throw new AppError('Tidak dapat menghapus akun Superadmin yang sedang digunakan.', 400, 'CANNOT_DELETE_SELF')
  }
  const existing = await findUserById(id)
  if (!existing) throw new AppError('Pengguna tidak ditemukan.', 404, 'USER_NOT_FOUND')

  if (!usePrisma()) {
    store.users = store.users.filter((u) => u.id !== id)
    return { id }
  }
  await roleDelegate(existing.role).delete({ where: { id } })
  return { id }
}

export async function adminCreateOrganization(data: Record<string, any>) {
  const baseSlug = slugify(data.slug || data.name) || `org-${Date.now()}`
  if (!usePrisma()) {
    const slugExists = store.organizations.some((o) => o.slug === baseSlug)
    const slug = slugExists ? `${baseSlug}-${Math.floor(100 + Math.random() * 900)}` : baseSlug
    const owner = data.owner_organizer_id
      ? store.users.find((u) => u.id === data.owner_organizer_id && u.role === 'organizer')
      : null
    const org = {
      id: 'org-' + Date.now(),
      name: data.name,
      slug,
      description: data.description || '',
      logo_url: data.logo_url || '',
      cover_url: '',
      email: data.email,
      phone: data.phone || '',
      website: data.website || '',
      verification_status: data.verification_status || 'verified',
      created_by: owner?.id || null,
      members: owner
        ? [{ id: 'om-' + Date.now(), user_id: owner.id, name: owner.full_name, email: owner.email, role: 'Owner', status: 'active' }]
        : []
    }
    store.organizations.unshift(org)
    return org
  }

  const dupSlug = await prisma.organization.findUnique({ where: { slug: baseSlug }, select: { id: true } })
  const slug = dupSlug ? `${baseSlug}-${Math.floor(100 + Math.random() * 900)}` : baseSlug
  const owner = data.owner_organizer_id
    ? await prisma.organizer.findUnique({ where: { id: data.owner_organizer_id } })
    : null

  return prisma.organization.create({
    data: {
      name: data.name,
      slug,
      description: data.description || null,
      logo_url: data.logo_url || null,
      email: data.email,
      phone: data.phone || null,
      website: data.website || null,
      verification_status: data.verification_status || 'verified',
      created_by: owner?.id || null,
      ...(owner
        ? {
          members: {
            create: {
              user_id: owner.id,
              name: owner.full_name,
              email: owner.email,
              role: 'Owner',
              status: 'active'
            }
          }
        }
        : {})
    },
    include: { members: true }
  })
}

export async function adminCreateReport(data: Record<string, any>) {
  await getEventOrThrow(data.event_id)
  if (!usePrisma()) {
    const rep = {
      id: 'rep-' + Date.now(),
      event_id: data.event_id,
      reporter_id: null,
      reason: data.reason,
      description: data.description || '',
      status: data.status || 'open',
      reviewed_by: null,
      created_at: new Date().toISOString()
    }
    store.reports.unshift(rep)
    return rep
  }
  return prisma.eventReport.create({
    data: {
      event_id: data.event_id,
      reporter_id: null,
      reason: data.reason,
      description: data.description || null,
      status: data.status || 'open'
    }
  })
}

export async function adminUpdateReport(id: string, patch: Record<string, any>, adminId: string) {
  if (!usePrisma()) {
    const rep = store.reports.find((r) => r.id === id)
    if (!rep) throw new AppError('Laporan tidak ditemukan.', 404, 'REPORT_NOT_FOUND')
    if (patch.status !== undefined) rep.status = patch.status
    if (patch.reason !== undefined) rep.reason = patch.reason
    if (patch.description !== undefined) rep.description = patch.description || ''
    rep.reviewed_by = adminId
    return rep
  }
  const existing = await prisma.eventReport.findUnique({ where: { id } })
  if (!existing) throw new AppError('Laporan tidak ditemukan.', 404, 'REPORT_NOT_FOUND')
  return prisma.eventReport.update({
    where: { id },
    data: {
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.reason !== undefined ? { reason: patch.reason } : {}),
      ...(patch.description !== undefined ? { description: patch.description || null } : {}),
      reviewed_by: adminId
    }
  })
}

export async function adminDeleteReport(id: string) {
  if (!usePrisma()) {
    const idx = store.reports.findIndex((r) => r.id === id)
    if (idx === -1) throw new AppError('Laporan tidak ditemukan.', 404, 'REPORT_NOT_FOUND')
    store.reports.splice(idx, 1)
    return { id }
  }
  const existing = await prisma.eventReport.findUnique({ where: { id } })
  if (!existing) throw new AppError('Laporan tidak ditemukan.', 404, 'REPORT_NOT_FOUND')
  await prisma.eventReport.delete({ where: { id } })
  return { id }
}

export async function adminCreateOrder(data: Record<string, any>, adminUser: any) {
  const created = await createOrder({
    event_id: data.event_id,
    ticket_type_id: data.ticket_type_id,
    quantity: data.quantity,
    attendee: data.attendee,
    customer_id: null
  })
  let order = created.order
  if (data.mark_paid && order.payment_status === 'Pending') {
    const verified = await verifyOrderPayment(data.event_id, order.id, adminUser)
    order = verified.order || order
  }
  const evt = await getEventOrThrow(data.event_id).catch(() => null)
  return { ...order, event_title: evt?.title || order.event_id }
}

export async function adminUpdateOrder(id: string, { action, payment_notes }: { action: string; payment_notes?: string | null }, adminUser: any) {
  const order = await findOrderById(id)
  if (!order) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')

  let updatedOrder = order
  if (action === 'mark_paid') {
    if (order.payment_status === 'Pending') {
      const verified = await verifyOrderPayment(order.event_id, order.id, adminUser)
      updatedOrder = verified.order || updatedOrder
    }
  } else if (action === 'cancel' || action === 'refund') {
    if (['Cancelled', 'Refunded'].includes(order.order_status) || order.payment_status === 'Refunded') {
      throw new AppError('Order sudah dibatalkan/di-refund sebelumnya.', 409, 'ORDER_ALREADY_CLOSED')
    }
    if (
      action === 'cancel' &&
      (['Paid', 'Verified', 'Not Required'].includes(order.payment_status) || order.order_status === 'Confirmed')
    ) {
      throw new AppError(
        'Order sudah dibayar/terkonfirmasi. Gunakan aksi Refund untuk membatalkan order ini.',
        409,
        'ORDER_ALREADY_PAID_USE_REFUND'
      )
    }
    const nextState = action === 'refund' ? 'refunded' : 'cancelled'
    const res = await expireOrCancelOrderFromGateway(order.id, nextState, {
      metadata: {
        admin_override: true,
        admin_id: adminUser?.id || null,
        notes: payment_notes || ''
      }
    })
    updatedOrder = res.order || updatedOrder
  }

  if (payment_notes !== undefined) {
    if (!usePrisma()) {
      const target = store.orders.find((o) => o.id === order.id)
      if (target) {
        target.payment_notes = payment_notes || null
        updatedOrder = target
      }
    } else {
      updatedOrder = await prisma.order.update({
        where: { id: order.id },
        data: { payment_notes: payment_notes || null }
      })
    }
  }

  const evt = await getEventOrThrow(updatedOrder.event_id).catch(() => null)
  return { ...updatedOrder, event_title: evt?.title || updatedOrder.event_id }
}

export async function adminDeleteOrder(id: string) {
  const order = await findOrderById(id)
  if (!order) throw new AppError('Order tidak ditemukan.', 404, 'ORDER_NOT_FOUND')

  const shouldRestoreQuota = !['Cancelled', 'Expired', 'Denied', 'Refunded'].includes(order.order_status)

  if (!usePrisma()) {
    if (shouldRestoreQuota && order.ticket_type_id) {
      const tkt = store.ticketTypes.find((t) => t.id === order.ticket_type_id)
      if (tkt) {
        tkt.sold_quantity = Math.max(0, Number(tkt.sold_quantity || 0) - Number(order.quantity || 0))
        if (tkt.status === 'Sold Out' && tkt.sold_quantity < tkt.quantity) {
          tkt.status = 'On Sale'
        }
      }
    }
    store.tickets = store.tickets.filter((tk) => tk.order_id !== order.id)
    store.participants = store.participants.filter((p) => p.order_id !== order.id)
    store.orders = store.orders.filter((o) => o.id !== order.id)
    return { id: order.id }
  }

  await runTransaction(async (tx) => {
    const lockedOrders: any[] = await tx.$queryRaw`
      SELECT id, ticket_type_id, quantity, order_status
      FROM orders
      WHERE id = ${order.id}
      FOR UPDATE
    `
    const locked = lockedOrders[0]
    if (!locked) return

    const restoreQuota = !['Cancelled', 'Expired', 'Denied', 'Refunded'].includes(locked.order_status)
    if (restoreQuota && locked.ticket_type_id) {
      const tktRows: any[] = await tx.$queryRaw`
        SELECT id, quantity, sold_quantity, status
        FROM ticket_types
        WHERE id = ${locked.ticket_type_id}
        FOR UPDATE
      `
      const tkt = tktRows[0]
      if (tkt) {
        const nextSold = Math.max(0, Number(tkt.sold_quantity || 0) - Number(locked.quantity || 0))
        await tx.ticketType.update({
          where: { id: tkt.id },
          data: {
            sold_quantity: nextSold,
            ...(tkt.status === 'Sold Out' && nextSold < Number(tkt.quantity) ? { status: 'On Sale' } : {})
          }
        })
      }
    }
    await tx.ticket.deleteMany({ where: { order_id: locked.id } })
    await tx.participant.deleteMany({ where: { order_id: locked.id } })
    await tx.orderItem.deleteMany({ where: { order_id: locked.id } })
    await tx.order.delete({ where: { id: locked.id } })
  })
  return { id: order.id }
}

async function ensureCustomerProfileForForum(user, client = prisma) {
  if (!user?.id) throw new AppError('Autentikasi diperlukan.', 401, 'UNAUTHORIZED')
  const existing = await client.customer.findUnique({ where: { id: user.id } })
  if (existing) return existing

  const cleanEmail = String(user.email || `${user.id}@terra.local`).toLowerCase()
  const existingByEmail = await client.customer.findUnique({ where: { email: cleanEmail } })
  if (existingByEmail) return existingByEmail

  return client.customer.create({
    data: {
      id: user.id,
      full_name: user.full_name || cleanEmail.split('@')[0],
      email: cleanEmail,
      avatar_url: user.avatar_url || null,
      provider: user.provider || 'email',
      email_verified: true
    }
  })
}

export async function listEventCompanionPosts(slugOrId) {
  if (!usePrisma()) {
    const evt = store.events.find(
      (e) =>
        !e.deleted_at &&
        e.publication_status === 'Published' &&
        e.status !== 'Cancelled' &&
        (e.slug === slugOrId || e.id === slugOrId)
    )
    if (!evt) throw new AppError('Event tidak ditemukan atau belum dipublikasikan.', 404, 'EVENT_NOT_FOUND')

    const ticketHolderIds = new Set(
      store.orders
        .filter((o) => o.event_id === evt.id && o.order_status !== 'Cancelled')
        .map((o) => o.customer_id)
    )
    const ticketHolderEmails = new Set(
      store.participants
        .filter((p) => p.event_id === evt.id && p.registration_status !== 'Cancelled')
        .map((p) => String(p.email || '').toLowerCase())
    )

    const resolveAuthor = (uid) => {
      const u = store.users.find((x) => x.id === uid)
      const email = String(u?.email || '').toLowerCase()
      return {
        id: u?.id || uid,
        full_name: u?.full_name || 'Peserta TERRA',
        avatar_url: u?.avatar_url || null,
        has_ticket: ticketHolderIds.has(uid) || (email && ticketHolderEmails.has(email))
      }
    }

    return (store.companionPosts || [])
      .filter((p) => p.event_id === evt.id)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
      .map((post) => ({
        ...post,
        author: resolveAuthor(post.author_id),
        replies: (store.companionReplies || [])
          .filter((r) => r.post_id === post.id)
          .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          .map((r) => ({ ...r, author: resolveAuthor(r.author_id) }))
      }))
  }

  const evt = await prisma.event.findFirst({
    where: {
      deleted_at: null,
      publication_status: 'Published',
      status: { not: 'Cancelled' },
      visibility: 'public',
      organization: { deleted_at: null },
      OR: [{ slug: slugOrId }, { id: slugOrId }]
    },
    select: { id: true }
  })
  if (!evt) throw new AppError('Event tidak ditemukan atau belum dipublikasikan.', 404, 'EVENT_NOT_FOUND')

  const posts = await prisma.eventCompanionPost.findMany({
    where: { event_id: evt.id },
    orderBy: { created_at: 'desc' },
    take: 100,
    include: {
      author: { select: { id: true, full_name: true, avatar_url: true, email: true } },
      replies: {
        orderBy: { created_at: 'asc' },
        include: { author: { select: { id: true, full_name: true, avatar_url: true, email: true } } }
      }
    }
  })

  const authorIds = Array.from(
    new Set(
      posts.flatMap((p) => [p.author_id, ...p.replies.map((r) => r.author_id)]).filter(Boolean)
    )
  )
  const authorEmails = Array.from(
    new Set(
      posts
        .flatMap((p) => [p.author?.email, ...p.replies.map((r) => r.author?.email)])
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    )
  )

  const [paidOrders, participants] = authorIds.length || authorEmails.length
    ? await Promise.all([
      authorIds.length
        ? prisma.order.findMany({
          where: { event_id: evt.id, order_status: { not: 'Cancelled' }, customer_id: { in: authorIds } },
          select: { customer_id: true }
        })
        : Promise.resolve([]),
      prisma.participant.findMany({
        where: {
          event_id: evt.id,
          registration_status: { not: 'Cancelled' },
          OR: [
            ...(authorIds.length ? [{ user_id: { in: authorIds } }] : []),
            ...(authorEmails.length ? [{ email: { in: authorEmails } }] : [])
          ]
        },
        select: { user_id: true, email: true }
      })
    ])
    : [[], []]

  const holderIds = new Set([
    ...paidOrders.map((o) => o.customer_id),
    ...participants.map((p) => p.user_id).filter(Boolean)
  ])
  const holderEmails = new Set(participants.map((p) => String(p.email || '').toLowerCase()).filter(Boolean))

  const mapAuthor = (a) => ({
    id: a.id,
    full_name: a.full_name,
    avatar_url: a.avatar_url || null,
    has_ticket: holderIds.has(a.id) || holderEmails.has(String(a.email || '').toLowerCase())
  })

  return posts.map((post) => ({
    id: post.id,
    event_id: post.event_id,
    author_id: post.author_id,
    title: post.title,
    departure_city: post.departure_city,
    departure_point: post.departure_point,
    departure_time: post.departure_time,
    transport_mode: post.transport_mode,
    slots_available: post.slots_available,
    contact_note: post.contact_note,
    notes: post.notes,
    status: post.status,
    created_at: post.created_at,
    updated_at: post.updated_at,
    author: mapAuthor(post.author),
    replies: post.replies.map((r) => ({
      id: r.id,
      post_id: r.post_id,
      author_id: r.author_id,
      message: r.message,
      created_at: r.created_at,
      author: mapAuthor(r.author)
    }))
  }))
}

export async function createEventCompanionPost(slugOrId, user, payload) {
  if (!usePrisma()) {
    const evt = store.events.find(
      (e) =>
        !e.deleted_at &&
        e.publication_status === 'Published' &&
        e.status !== 'Cancelled' &&
        (e.slug === slugOrId || e.id === slugOrId)
    )
    if (!evt) throw new AppError('Event tidak ditemukan atau belum dipublikasikan.', 404, 'EVENT_NOT_FOUND')
    const now = new Date().toISOString()
    const post = {
      id: 'cmp-' + Date.now(),
      event_id: evt.id,
      author_id: user.id,
      title: payload.title,
      departure_city: payload.departure_city,
      departure_point: payload.departure_point,
      departure_time: payload.departure_time || '',
      transport_mode: payload.transport_mode || 'KRL / MRT / TransJakarta',
      slots_available: Number(payload.slots_available || 3),
      contact_note: payload.contact_note || '',
      notes: payload.notes,
      status: 'open',
      created_at: now,
      updated_at: now
    }
    store.companionPosts.unshift(post)
    const list = await listEventCompanionPosts(evt.id)
    return list.find((p) => p.id === post.id) || post
  }

  const evt = await prisma.event.findFirst({
    where: {
      deleted_at: null,
      publication_status: 'Published',
      status: { not: 'Cancelled' },
      visibility: 'public',
      organization: { deleted_at: null },
      OR: [{ slug: slugOrId }, { id: slugOrId }]
    },
    select: { id: true }
  })
  if (!evt) throw new AppError('Event tidak ditemukan atau belum dipublikasikan.', 404, 'EVENT_NOT_FOUND')

  const customer = await ensureCustomerProfileForForum(user)
  const created = await prisma.eventCompanionPost.create({
    data: {
      event_id: evt.id,
      author_id: customer.id,
      title: payload.title,
      departure_city: payload.departure_city,
      departure_point: payload.departure_point,
      departure_time: payload.departure_time || null,
      transport_mode: payload.transport_mode || 'KRL / MRT / TransJakarta',
      slots_available: Number(payload.slots_available || 3),
      contact_note: payload.contact_note || null,
      notes: payload.notes,
      status: 'open'
    },
    include: {
      author: { select: { id: true, full_name: true, avatar_url: true, email: true } }
    }
  })

  return {
    ...created,
    author: {
      id: created.author.id,
      full_name: created.author.full_name,
      avatar_url: created.author.avatar_url || null,
      has_ticket: false
    },
    replies: []
  }
}

export async function updateEventCompanionPost(postId, user, payload) {
  if (!usePrisma()) {
    const post = (store.companionPosts || []).find((p) => p.id === postId)
    if (!post) throw new AppError('Postingan forum tidak ditemukan.', 404, 'POST_NOT_FOUND')
    if (post.author_id !== user.id && user.role !== 'admin') {
      throw new AppError('Anda hanya dapat mengubah ajakan milik sendiri.', 403, 'FORBIDDEN')
    }
    Object.assign(post, payload, { updated_at: new Date().toISOString() })
    const list = await listEventCompanionPosts(post.event_id)
    return list.find((p) => p.id === post.id) || post
  }

  const existing = await prisma.eventCompanionPost.findUnique({ where: { id: postId } })
  if (!existing) throw new AppError('Postingan forum tidak ditemukan.', 404, 'POST_NOT_FOUND')
  if (existing.author_id !== user.id && user.role !== 'admin') {
    const existingCustomer = await prisma.customer.findUnique({ where: { id: user.id }, select: { id: true } })
    if (!existingCustomer || existing.author_id !== existingCustomer.id) {
      throw new AppError('Anda hanya dapat mengubah ajakan milik sendiri.', 403, 'FORBIDDEN')
    }
  }

  const updated = await prisma.eventCompanionPost.update({
    where: { id: postId },
    data: {
      ...(payload.status ? { status: payload.status } : {}),
      ...(payload.slots_available !== undefined ? { slots_available: Number(payload.slots_available) } : {}),
      ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
      ...(payload.contact_note !== undefined ? { contact_note: payload.contact_note || null } : {})
    },
    include: {
      author: { select: { id: true, full_name: true, avatar_url: true } },
      replies: {
        orderBy: { created_at: 'asc' },
        include: { author: { select: { id: true, full_name: true, avatar_url: true } } }
      }
    }
  })

  return updated
}

export async function deleteEventCompanionPost(postId, user) {
  if (!usePrisma()) {
    const post = (store.companionPosts || []).find((p) => p.id === postId)
    if (!post) throw new AppError('Postingan forum tidak ditemukan.', 404, 'POST_NOT_FOUND')
    if (post.author_id !== user.id && user.role !== 'admin') {
      throw new AppError('Anda hanya dapat menghapus ajakan milik sendiri.', 403, 'FORBIDDEN')
    }
    store.companionPosts = store.companionPosts.filter((p) => p.id !== postId)
    store.companionReplies = (store.companionReplies || []).filter((r) => r.post_id !== postId)
    return { id: postId }
  }

  const existing = await prisma.eventCompanionPost.findUnique({ where: { id: postId } })
  if (!existing) throw new AppError('Postingan forum tidak ditemukan.', 404, 'POST_NOT_FOUND')
  if (existing.author_id !== user.id && user.role !== 'admin') {
    const existingCustomer = await prisma.customer.findUnique({ where: { id: user.id }, select: { id: true } })
    if (!existingCustomer || existing.author_id !== existingCustomer.id) {
      throw new AppError('Anda hanya dapat menghapus ajakan milik sendiri.', 403, 'FORBIDDEN')
    }
  }

  await prisma.eventCompanionPost.delete({ where: { id: postId } })
  return { id: postId }
}

export async function createEventCompanionReply(postId, user, payload) {
  if (!usePrisma()) {
    const post = (store.companionPosts || []).find((p) => p.id === postId)
    if (!post) throw new AppError('Postingan forum tidak ditemukan.', 404, 'POST_NOT_FOUND')
    if (post.status === 'closed') {
      throw new AppError('Ajakan ini sudah ditutup dan tidak menerima balasan baru.', 409, 'POST_CLOSED')
    }
    const reply = {
      id: 'cmpr-' + Date.now(),
      post_id: postId,
      author_id: user.id,
      message: payload.message,
      created_at: new Date().toISOString()
    }
    store.companionReplies.push(reply)
    const list = await listEventCompanionPosts(post.event_id)
    return list.find((p) => p.id === post.id) || post
  }

  const post = await prisma.eventCompanionPost.findUnique({
    where: { id: postId },
    include: {
      event: {
        select: {
          deleted_at: true,
          publication_status: true,
          status: true,
          visibility: true,
          organization: { select: { deleted_at: true } }
        }
      }
    }
  })
  if (
    !post ||
    !post.event ||
    post.event.deleted_at ||
    post.event.publication_status !== 'Published' ||
    post.event.status === 'Cancelled' ||
    post.event.visibility !== 'public' ||
    post.event.organization?.deleted_at
  ) {
    throw new AppError('Postingan forum atau event tidak ditemukan.', 404, 'POST_NOT_FOUND')
  }
  if (post.status === 'closed') {
    throw new AppError('Ajakan ini sudah ditutup dan tidak menerima balasan baru.', 409, 'POST_CLOSED')
  }

  const customer = await ensureCustomerProfileForForum(user)
  await prisma.eventCompanionReply.create({
    data: {
      post_id: postId,
      author_id: customer.id,
      message: payload.message
    }
  })

  return prisma.eventCompanionPost.findUnique({
    where: { id: postId },
    include: {
      author: { select: { id: true, full_name: true, avatar_url: true } },
      replies: {
        orderBy: { created_at: 'asc' },
        include: { author: { select: { id: true, full_name: true, avatar_url: true } } }
      }
    }
  })
}
