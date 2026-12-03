import crypto from 'node:crypto'
import type { Request } from 'express'
import { prisma, isDatabaseConfigured } from '../config/prisma.js'
import { verifyOAuthToken } from '../config/passport.js'
import { store } from '../repositories/store.js'
import { AppError } from '../utils/response.js'

const SENSITIVE_FIELD_RE =
  /^(password|password_hash|current_password|new_password|token|access_token|refresh_token|otp_code|otp_code_hash|otp_session_token|authorization|cookie|secret|signature_key|server_key|client_key|api_key)$/i

function usePrisma() {
  return Boolean(isDatabaseConfigured && prisma)
}

function withTimeout<T>(promise: Promise<T>, ms = 1500): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('System log DB timeout')), ms)
      if (typeof timer.unref === 'function') timer.unref()
    })
  ])
}

/** Generate a readable unique error ticket code such as ERR-261203-A9F21C. */
export function generateErrorTicketCode(prefix: 'ERR' | 'CLI' = 'ERR'): string {
  const now = new Date()
  const yy = String(now.getUTCFullYear()).slice(-2)
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(now.getUTCDate()).padStart(2, '0')
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase()
  return `${prefix}-${yy}${mm}${dd}-${rand}`
}

/** Deep-redact sensitive keys and bound string/array sizes for log storage. */
export function redactSensitiveData(value: unknown, depth = 0, parentKey = ''): unknown {
  if (value == null) return value
  if (depth > 5) return '[MAX_DEPTH]'

  if (typeof value === 'string') {
    const limit = parentKey.toLowerCase() === 'stack' ? 4000 : 1500
    return value.length > limit ? `${value.slice(0, limit)}...[TRUNCATED]` : value
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactSensitiveData(item, depth + 1, parentKey))
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 60)) {
      if (SENSITIVE_FIELD_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactSensitiveData(v, depth + 1, k)
      }
    }
    return out
  }

  return String(value)
}

/** Compute a deterministic fingerprint for grouping recurring errors by route + code. */
export function computeErrorFingerprint({
  source,
  error_code,
  http_method,
  path
}: {
  source: string
  error_code: string
  http_method?: string | null
  path: string
}): string {
  const normalizedPath = String(path || '/')
    .split('?')[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
  const raw = `${source}|${error_code}|${String(http_method || 'GET').toUpperCase()}|${normalizedPath}`
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

/** Extract authenticated user identity if available on req.user or Bearer oauth-jwt. */
export function extractRequestActor(req: Request): {
  user_id: string | null
  user_email: string | null
  user_name: string | null
  user_role: string
} {
  if (req.user?.id) {
    return {
      user_id: String(req.user.id),
      user_email: req.user.email || null,
      user_name: req.user.full_name || null,
      user_role: req.user.role || 'customer'
    }
  }

  try {
    const authHeader = req.headers?.authorization || ''
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim()
      if (token.startsWith('oauth-jwt.')) {
        const decoded = verifyOAuthToken(token)
        if (decoded?.id) {
          return {
            user_id: String(decoded.id),
            user_email: decoded.email || null,
            user_name: decoded.full_name || null,
            user_role: decoded.role || 'customer'
          }
        }
      }
    }
  } catch {
    // Ignore invalid/expired token while extracting actor metadata for logging
  }

  return {
    user_id: null,
    user_email: null,
    user_name: null,
    user_role: 'guest'
  }
}

export interface RecordSystemErrorInput {
  ticket_code?: string
  request_id?: string | null
  source?: 'backend' | 'frontend'
  severity?: 'critical' | 'error' | 'warning'
  http_method?: string | null
  path: string
  status_code?: number | null
  error_code: string
  message: string
  user_id?: string | null
  user_email?: string | null
  user_name?: string | null
  user_role?: string | null
  ip_address?: string | null
  user_agent?: string | null
  details?: any[]
  context?: Record<string, any>
}

export async function recordSystemErrorLog(input: RecordSystemErrorInput): Promise<any> {
  const source = input.source || 'backend'
  const prefix = source === 'frontend' ? 'CLI' : 'ERR'
  const ticket_code = (input.ticket_code || generateErrorTicketCode(prefix)).toUpperCase()
  const now = new Date()

  const record = {
    id: crypto.randomUUID(),
    ticket_code,
    request_id: input.request_id || null,
    source,
    severity: input.severity || 'error',
    status: 'open',
    http_method: input.http_method ? String(input.http_method).toUpperCase().slice(0, 16) : null,
    path: String(input.path || '/').slice(0, 500),
    status_code: typeof input.status_code === 'number' ? input.status_code : null,
    error_code: String(input.error_code || 'UNKNOWN_ERROR').slice(0, 80),
    message: String(input.message || 'Terjadi kesalahan pada sistem.').slice(0, 1000),
    fingerprint: computeErrorFingerprint({
      source,
      error_code: input.error_code || 'UNKNOWN_ERROR',
      http_method: input.http_method,
      path: input.path || '/'
    }),
    user_id: input.user_id || null,
    user_email: input.user_email || null,
    user_name: input.user_name || null,
    user_role: input.user_role || 'guest',
    ip_address: input.ip_address ? String(input.ip_address).slice(0, 120) : null,
    user_agent: input.user_agent ? String(input.user_agent).slice(0, 400) : null,
    details: (redactSensitiveData(Array.isArray(input.details) ? input.details : []) as any[]) || [],
    context: (redactSensitiveData(input.context || {}) as Record<string, any>) || {},
    admin_notes: null,
    resolved_by: null,
    resolved_at: null,
    created_at: now,
    updated_at: now
  }

  if (usePrisma()) {
    try {
      const created = await withTimeout(
        prisma.systemErrorLog.create({
          data: {
            id: record.id,
            ticket_code: record.ticket_code,
            request_id: record.request_id,
            source: record.source,
            severity: record.severity,
            status: record.status,
            http_method: record.http_method,
            path: record.path,
            status_code: record.status_code,
            error_code: record.error_code,
            message: record.message,
            fingerprint: record.fingerprint,
            user_id: record.user_id,
            user_email: record.user_email,
            user_name: record.user_name,
            user_role: record.user_role,
            ip_address: record.ip_address,
            user_agent: record.user_agent,
            details: record.details as any,
            context: record.context as any
          }
        })
      )
      return created
    } catch {
      // Never block error responses or crash if DB write times out or table is migrating
    }
  }

  store.systemErrorLogs.unshift(record)
  if (store.systemErrorLogs.length > 2000) {
    store.systemErrorLogs.length = 2000
  }
  return record
}

export interface ListSystemLogsQuery {
  q?: string
  status?: string
  severity?: string
  source?: string
  user_role?: string
  page?: number | string
  limit?: number | string
}

export async function listSystemErrorLogs(query: ListSystemLogsQuery = {}) {
  const q = String(query.q || '').trim()
  const status = String(query.status || '').trim()
  const severity = String(query.severity || '').trim()
  const source = String(query.source || '').trim()
  const user_role = String(query.user_role || '').trim()
  const page = Math.max(1, Number(query.page || 1) || 1)
  const limit = Math.min(200, Math.max(1, Number(query.limit || 50) || 50))
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000)

  if (usePrisma()) {
    try {
      const where: any = {}
      if (status) where.status = status
      if (severity) where.severity = severity
      if (source) where.source = source
      if (user_role) where.user_role = user_role
      if (q) {
        where.OR = [
          { ticket_code: { contains: q, mode: 'insensitive' } },
          { request_id: { contains: q, mode: 'insensitive' } },
          { user_email: { contains: q, mode: 'insensitive' } },
          { user_name: { contains: q, mode: 'insensitive' } },
          { user_id: { contains: q, mode: 'insensitive' } },
          { error_code: { contains: q, mode: 'insensitive' } },
          { path: { contains: q, mode: 'insensitive' } },
          { message: { contains: q, mode: 'insensitive' } }
        ]
      }

      const [
        total,
        items,
        total_all,
        open_count,
        investigating_count,
        critical_24h_count,
        last_24h_count,
        affectedRows
      ] = await Promise.all([
        prisma.systemErrorLog.count({ where }),
        prisma.systemErrorLog.findMany({
          where,
          orderBy: { created_at: 'desc' },
          skip: (page - 1) * limit,
          take: limit
        }),
        prisma.systemErrorLog.count(),
        prisma.systemErrorLog.count({ where: { status: 'open' } }),
        prisma.systemErrorLog.count({ where: { status: 'investigating' } }),
        prisma.systemErrorLog.count({ where: { severity: 'critical', created_at: { gte: since24h } } }),
        prisma.systemErrorLog.count({ where: { created_at: { gte: since24h } } }),
        prisma.systemErrorLog.findMany({
          where: { created_at: { gte: since24h } },
          select: { user_id: true, user_email: true },
          take: 1000
        })
      ])

      const affectedSet = new Set(
        affectedRows
          .map((r) => r.user_id || r.user_email)
          .filter(Boolean)
      )

      return {
        items,
        pagination: {
          page,
          limit,
          total,
          total_pages: Math.max(1, Math.ceil(total / limit))
        },
        summary: {
          total_all,
          open_count,
          investigating_count,
          critical_24h_count,
          last_24h_count,
          affected_users_24h: affectedSet.size
        }
      }
    } catch {
      // Fallback to in-memory store if DB table isn't available yet
    }
  }

  const all = store.systemErrorLogs || []
  const qLower = q.toLowerCase()
  const filtered = all.filter((item) => {
    if (status && item.status !== status) return false
    if (severity && item.severity !== severity) return false
    if (source && item.source !== source) return false
    if (user_role && item.user_role !== user_role) return false
    if (qLower) {
      const hay = [
        item.ticket_code,
        item.request_id,
        item.user_email,
        item.user_name,
        item.user_id,
        item.error_code,
        item.path,
        item.message
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!hay.includes(qLower)) return false
    }
    return true
  })

  const sinceMs = since24h.getTime()
  const recent24h = all.filter((x) => new Date(x.created_at).getTime() >= sinceMs)
  const affectedSet = new Set(recent24h.map((r) => r.user_id || r.user_email).filter(Boolean))

  const start = (page - 1) * limit
  return {
    items: filtered.slice(start, start + limit),
    pagination: {
      page,
      limit,
      total: filtered.length,
      total_pages: Math.max(1, Math.ceil(filtered.length / limit))
    },
    summary: {
      total_all: all.length,
      open_count: all.filter((x) => x.status === 'open').length,
      investigating_count: all.filter((x) => x.status === 'investigating').length,
      critical_24h_count: recent24h.filter((x) => x.severity === 'critical').length,
      last_24h_count: recent24h.length,
      affected_users_24h: affectedSet.size
    }
  }
}

export async function getSystemErrorLogDetail(idOrCode: string) {
  const key = String(idOrCode || '').trim()
  if (!key) {
    throw new AppError('Tiket log error tidak ditemukan.', 404, 'LOG_NOT_FOUND')
  }
  const upperKey = key.toUpperCase()

  if (usePrisma()) {
    try {
      const log = await prisma.systemErrorLog.findFirst({
        where: {
          OR: [{ id: key }, { ticket_code: upperKey }]
        }
      })
      if (!log) {
        throw new AppError('Tiket log error tidak ditemukan.', 404, 'LOG_NOT_FOUND')
      }

      let recent_user_logs: any[] = []
      if (log.user_id || log.user_email) {
        const userOr: any[] = []
        if (log.user_id) userOr.push({ user_id: log.user_id })
        if (log.user_email) userOr.push({ user_email: log.user_email })
        recent_user_logs = await prisma.systemErrorLog.findMany({
          where: {
            id: { not: log.id },
            OR: userOr
          },
          orderBy: { created_at: 'desc' },
          take: 6
        })
      }

      return { log, recent_user_logs }
    } catch (err) {
      if (err instanceof AppError) throw err
    }
  }

  const all = store.systemErrorLogs || []
  const log = all.find((item) => item.id === key || String(item.ticket_code).toUpperCase() === upperKey)
  if (!log) {
    throw new AppError('Tiket log error tidak ditemukan.', 404, 'LOG_NOT_FOUND')
  }

  const recent_user_logs =
    log.user_id || log.user_email
      ? all
          .filter(
            (item) =>
              item.id !== log.id &&
              ((log.user_id && item.user_id === log.user_id) ||
                (log.user_email && item.user_email === log.user_email))
          )
          .slice(0, 6)
      : []

  return { log, recent_user_logs }
}

export async function updateSystemErrorLog(
  id: string,
  { status, admin_notes }: { status: string; admin_notes?: string | null },
  adminId: string
) {
  const isTerminal = status === 'resolved' || status === 'ignored'
  const resolved_by = isTerminal ? adminId : null
  const resolved_at = isTerminal ? new Date() : null
  const normalizedNotes = admin_notes !== undefined ? (admin_notes ? admin_notes.trim() : null) : undefined

  if (usePrisma()) {
    try {
      const existing = await prisma.systemErrorLog.findFirst({
        where: { OR: [{ id }, { ticket_code: id.toUpperCase() }] }
      })
      if (!existing) {
        throw new AppError('Tiket log error tidak ditemukan.', 404, 'LOG_NOT_FOUND')
      }
      return await prisma.systemErrorLog.update({
        where: { id: existing.id },
        data: {
          status,
          ...(normalizedNotes !== undefined ? { admin_notes: normalizedNotes } : {}),
          resolved_by,
          resolved_at
        }
      })
    } catch (err) {
      if (err instanceof AppError) throw err
    }
  }

  const item = (store.systemErrorLogs || []).find(
    (x) => x.id === id || String(x.ticket_code).toUpperCase() === id.toUpperCase()
  )
  if (!item) {
    throw new AppError('Tiket log error tidak ditemukan.', 404, 'LOG_NOT_FOUND')
  }
  item.status = status
  if (normalizedNotes !== undefined) {
    item.admin_notes = normalizedNotes
  }
  item.resolved_by = resolved_by
  item.resolved_at = resolved_at
  item.updated_at = new Date()
  return item
}

export async function bulkUpdateSystemErrorLogs(
  { ids, status, admin_notes }: { ids: string[]; status: string; admin_notes?: string | null },
  adminId: string
) {
  const isTerminal = status === 'resolved' || status === 'ignored'
  const resolved_by = isTerminal ? adminId : null
  const resolved_at = isTerminal ? new Date() : null
  const normalizedNotes = admin_notes !== undefined ? (admin_notes ? admin_notes.trim() : null) : undefined

  if (usePrisma()) {
    try {
      const result = await prisma.systemErrorLog.updateMany({
        where: { id: { in: ids } },
        data: {
          status,
          ...(normalizedNotes !== undefined ? { admin_notes: normalizedNotes } : {}),
          resolved_by,
          resolved_at
        }
      })
      return { updated_count: result.count }
    } catch {
      // Fallback to in-memory store
    }
  }

  const idSet = new Set(ids)
  let updated_count = 0
  for (const item of store.systemErrorLogs || []) {
    if (idSet.has(item.id)) {
      item.status = status
      if (normalizedNotes !== undefined) item.admin_notes = normalizedNotes
      item.resolved_by = resolved_by
      item.resolved_at = resolved_at
      item.updated_at = new Date()
      updated_count += 1
    }
  }
  return { updated_count }
}

export async function deleteSystemErrorLog(id: string) {
  const key = String(id || '').trim()
  if (usePrisma()) {
    try {
      const existing = await prisma.systemErrorLog.findFirst({
        where: { OR: [{ id: key }, { ticket_code: key.toUpperCase() }] }
      })
      if (!existing) throw new AppError('Tiket log error tidak ditemukan.', 404, 'LOG_NOT_FOUND')
      await prisma.systemErrorLog.delete({ where: { id: existing.id } })
      return { id: existing.id, ticket_code: existing.ticket_code }
    } catch (err) {
      if (err instanceof AppError) throw err
    }
  }
  const idx = (store.systemErrorLogs || []).findIndex(
    (x) => x.id === key || String(x.ticket_code).toUpperCase() === key.toUpperCase()
  )
  if (idx === -1) throw new AppError('Tiket log error tidak ditemukan.', 404, 'LOG_NOT_FOUND')
  const [removed] = store.systemErrorLogs.splice(idx, 1)
  return { id: removed.id, ticket_code: removed.ticket_code }
}

export async function purgeResolvedSystemErrorLogs() {
  if (usePrisma()) {
    try {
      const result = await prisma.systemErrorLog.deleteMany({
        where: { status: { in: ['resolved', 'ignored'] } }
      })
      return { deleted_count: result.count }
    } catch {
      // Fallback to in-memory store
    }
  }
  const before = (store.systemErrorLogs || []).length
  store.systemErrorLogs = (store.systemErrorLogs || []).filter(
    (x) => !['resolved', 'ignored'].includes(x.status)
  )
  return { deleted_count: before - store.systemErrorLogs.length }
}
