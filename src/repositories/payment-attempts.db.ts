import crypto from 'node:crypto'
import { prisma, isDatabaseConfigured, runTransaction } from '../config/prisma.js'
import { store } from './store.js'
import { AppError } from '../utils/response.js'

const usePrisma = () => Boolean(isDatabaseConfigured && prisma)

export interface CreatePaymentAttemptInput {
  localType: string
  localId: string
  gatewayOrderId: string
  grossAmount: number
  status?: string
  expiresAt?: Date | string | null
  rawStatus?: Record<string, any>
}

export interface PaymentAttemptPatch {
  status?: string
  is_current?: boolean
  superseded_at?: Date | string | null
  transaction_id?: string | null
  expires_at?: Date | string | null
  raw_status?: Record<string, any>
  gross_amount?: number
}

function clean(value: any): string {
  return String(value || '').trim()
}

function nowIso(): string {
  return new Date().toISOString()
}

function cloneAttempt(attempt: any) {
  return attempt ? { ...attempt } : attempt
}

function normalizeRawStatus(value: any): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function assertUniqueTransactionIdMemory(gatewayOrderId: string, transactionId: string | null | undefined) {
  const cleanTransactionId = clean(transactionId)
  if (!cleanTransactionId) return
  const existing = store.paymentAttempts.find(
    (attempt) => attempt.gateway_order_id !== gatewayOrderId && clean(attempt.transaction_id) === cleanTransactionId
  )
  if (existing) {
    throw new AppError(
      'Transaksi gateway ini sudah dipakai untuk pembayaran lain.',
      409,
      'PAYMENT_TRANSACTION_ALREADY_USED'
    )
  }
}

export async function createPaymentAttempt(input: CreatePaymentAttemptInput) {
  const localType = clean(input.localType)
  const localId = clean(input.localId)
  const gatewayOrderId = clean(input.gatewayOrderId)
  const grossAmount = Math.round(Number(input.grossAmount || 0))

  if (!localType || !localId || !gatewayOrderId) {
    throw new AppError('Data payment attempt tidak lengkap.', 400, 'INVALID_PAYMENT_ATTEMPT')
  }
  if (!Number.isFinite(grossAmount) || grossAmount < 0) {
    throw new AppError('Nominal payment attempt tidak valid.', 400, 'INVALID_PAYMENT_ATTEMPT_AMOUNT')
  }

  if (!usePrisma()) {
    const existing = store.paymentAttempts.find((attempt) => attempt.gateway_order_id === gatewayOrderId)
    if (existing) {
      if (Number(existing.gross_amount) !== grossAmount) {
        throw new AppError('Nominal payment attempt berbeda dengan transaksi yang sudah ada.', 409, 'PAYMENT_ATTEMPT_AMOUNT_MISMATCH')
      }
      return cloneAttempt(existing)
    }

    await supersedeCurrentPaymentAttempt(localType, localId, gatewayOrderId)

    const timestamp = nowIso()
    const attempt = {
      id: `pay-attempt-${crypto.randomUUID()}`,
      local_type: localType,
      local_id: localId,
      gateway: 'midtrans',
      gateway_order_id: gatewayOrderId,
      gross_amount: grossAmount,
      status: input.status || 'pending',
      is_current: true,
      superseded_at: null,
      transaction_id: null,
      expires_at: toDate(input.expiresAt)?.toISOString() || null,
      raw_status: normalizeRawStatus(input.rawStatus),
      created_at: timestamp,
      updated_at: timestamp
    }
    store.paymentAttempts.unshift(attempt)
    return cloneAttempt(attempt)
  }

  try {
    return await runTransaction(async (tx) => {
      const existing = await tx.paymentAttempt.findUnique({ where: { gateway_order_id: gatewayOrderId } })
      if (existing) {
        if (Number(existing.gross_amount) !== grossAmount) {
          throw new AppError('Nominal payment attempt berbeda dengan transaksi yang sudah ada.', 409, 'PAYMENT_ATTEMPT_AMOUNT_MISMATCH')
        }
        return existing
      }

      await tx.paymentAttempt.updateMany({
        where: {
          local_type: localType,
          local_id: localId,
          is_current: true,
          gateway_order_id: { not: gatewayOrderId }
        },
        data: {
          is_current: false,
          superseded_at: new Date(),
          status: 'superseded'
        }
      })

      return tx.paymentAttempt.create({
        data: {
          local_type: localType,
          local_id: localId,
          gateway: 'midtrans',
          gateway_order_id: gatewayOrderId,
          gross_amount: grossAmount,
          status: input.status || 'pending',
          is_current: true,
          expires_at: toDate(input.expiresAt),
          raw_status: normalizeRawStatus(input.rawStatus)
        }
      })
    })
  } catch (err: any) {
    if (err?.code === 'P2002') {
      const raced = await prisma.paymentAttempt.findUnique({ where: { gateway_order_id: gatewayOrderId } })
      if (raced) return raced
    }
    throw err
  }
}

export async function getPaymentAttemptByGatewayOrderId(gatewayOrderId: string) {
  const cleanId = clean(gatewayOrderId)
  if (!cleanId) return null
  if (!usePrisma()) {
    return cloneAttempt(store.paymentAttempts.find((attempt) => attempt.gateway_order_id === cleanId) || null)
  }
  return prisma.paymentAttempt.findUnique({ where: { gateway_order_id: cleanId } })
}

export async function findPaymentAttemptByTransactionId(transactionId: string) {
  const cleanId = clean(transactionId)
  if (!cleanId) return null
  if (!usePrisma()) {
    return cloneAttempt(store.paymentAttempts.find((attempt) => clean(attempt.transaction_id) === cleanId) || null)
  }
  return prisma.paymentAttempt.findUnique({ where: { transaction_id: cleanId } })
}

export async function getCurrentPaymentAttempt(localType: string, localId: string) {
  const type = clean(localType)
  const id = clean(localId)
  if (!type || !id) return null
  if (!usePrisma()) {
    const matches = store.paymentAttempts
      .filter((attempt) => attempt.local_type === type && attempt.local_id === id && attempt.is_current)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    return cloneAttempt(matches[0] || null)
  }
  return prisma.paymentAttempt.findFirst({
    where: { local_type: type, local_id: id, is_current: true },
    orderBy: { created_at: 'desc' }
  })
}

export async function listPaymentAttempts(localType: string, localId: string) {
  const type = clean(localType)
  const id = clean(localId)
  if (!type || !id) return []
  if (!usePrisma()) {
    return store.paymentAttempts
      .filter((attempt) => attempt.local_type === type && attempt.local_id === id)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .map(cloneAttempt)
  }
  return prisma.paymentAttempt.findMany({
    where: { local_type: type, local_id: id },
    orderBy: { created_at: 'desc' }
  })
}

export async function supersedeCurrentPaymentAttempt(
  localType: string,
  localId: string,
  exceptGatewayOrderId?: string
) {
  const type = clean(localType)
  const id = clean(localId)
  const except = clean(exceptGatewayOrderId)
  if (!type || !id) return 0

  if (!usePrisma()) {
    let count = 0
    const timestamp = nowIso()
    for (const attempt of store.paymentAttempts) {
      if (attempt.local_type !== type || attempt.local_id !== id || !attempt.is_current) continue
      if (except && attempt.gateway_order_id === except) continue
      attempt.is_current = false
      attempt.superseded_at = timestamp
      attempt.updated_at = timestamp
      count += 1
    }
    return count
  }

  const where: Record<string, any> = {
    local_type: type,
    local_id: id,
    is_current: true
  }
  if (except) where.gateway_order_id = { not: except }
  const result = await prisma.paymentAttempt.updateMany({
    where,
    data: { is_current: false, superseded_at: new Date() }
  })
  return Number(result?.count || 0)
}

const TERMINAL_SETTLED_ATTEMPT_STATUSES = new Set(['settled', 'refunded', 'chargeback'])
const ALLOWED_FROM_SETTLED = new Set(['settled', 'refunded', 'chargeback', 'late_settlement_conflict'])

function resolveMonotonicAttemptStatus(currentStatus: string, nextStatus: string | undefined): string | undefined {
  if (nextStatus === undefined) return undefined
  const curr = String(currentStatus || '').toLowerCase()
  const next = String(nextStatus || '').toLowerCase()
  if (curr === 'settled' && !ALLOWED_FROM_SETTLED.has(next)) {
    return currentStatus
  }
  if ((curr === 'refunded' || curr === 'chargeback') && !TERMINAL_SETTLED_ATTEMPT_STATUSES.has(next)) {
    return currentStatus
  }
  return nextStatus
}

export async function updatePaymentAttempt(gatewayOrderId: string, patch: PaymentAttemptPatch) {
  const cleanId = clean(gatewayOrderId)
  if (!cleanId) throw new AppError('Payment attempt tidak ditemukan.', 404, 'PAYMENT_ATTEMPT_NOT_FOUND')

  if (!usePrisma()) {
    const attempt = store.paymentAttempts.find((row) => row.gateway_order_id === cleanId)
    if (!attempt) throw new AppError('Payment attempt tidak ditemukan.', 404, 'PAYMENT_ATTEMPT_NOT_FOUND')

    if (patch.transaction_id !== undefined) {
      assertUniqueTransactionIdMemory(cleanId, patch.transaction_id)
    }

    const nextStatus = resolveMonotonicAttemptStatus(attempt.status, patch.status)
    if (nextStatus !== undefined) attempt.status = nextStatus
    if (patch.is_current !== undefined) attempt.is_current = Boolean(patch.is_current)
    if (patch.superseded_at !== undefined) attempt.superseded_at = toDate(patch.superseded_at)?.toISOString() || null
    if (patch.transaction_id !== undefined) attempt.transaction_id = clean(patch.transaction_id) || null
    if (patch.expires_at !== undefined) attempt.expires_at = toDate(patch.expires_at)?.toISOString() || null
    if (patch.gross_amount !== undefined) attempt.gross_amount = Math.round(Number(patch.gross_amount || 0))
    if (patch.raw_status !== undefined) {
      attempt.raw_status = { ...normalizeRawStatus(attempt.raw_status), ...normalizeRawStatus(patch.raw_status) }
    }
    attempt.updated_at = nowIso()
    return cloneAttempt(attempt)
  }

  const existing = await prisma.paymentAttempt.findUnique({ where: { gateway_order_id: cleanId } })
  if (!existing) throw new AppError('Payment attempt tidak ditemukan.', 404, 'PAYMENT_ATTEMPT_NOT_FOUND')

  if (patch.transaction_id !== undefined && clean(patch.transaction_id)) {
    const conflict = await prisma.paymentAttempt.findFirst({
      where: { transaction_id: clean(patch.transaction_id), gateway_order_id: { not: cleanId } }
    })
    if (conflict) {
      throw new AppError(
        'Transaksi gateway ini sudah dipakai untuk pembayaran lain.',
        409,
        'PAYMENT_TRANSACTION_ALREADY_USED'
      )
    }
  }

  const data: Record<string, any> = {}
  const nextStatus = resolveMonotonicAttemptStatus(existing.status, patch.status)
  if (nextStatus !== undefined) data.status = nextStatus
  if (patch.is_current !== undefined) data.is_current = Boolean(patch.is_current)
  if (patch.superseded_at !== undefined) data.superseded_at = toDate(patch.superseded_at)
  if (patch.transaction_id !== undefined) data.transaction_id = clean(patch.transaction_id) || null
  if (patch.expires_at !== undefined) data.expires_at = toDate(patch.expires_at)
  if (patch.gross_amount !== undefined) data.gross_amount = Math.round(Number(patch.gross_amount || 0))
  if (patch.raw_status !== undefined) {
    data.raw_status = { ...normalizeRawStatus(existing.raw_status), ...normalizeRawStatus(patch.raw_status) }
  }

  try {
    return await prisma.paymentAttempt.update({ where: { gateway_order_id: cleanId }, data })
  } catch (err: any) {
    if (err?.code === 'P2002') {
      throw new AppError(
        'Transaksi gateway ini sudah dipakai untuk pembayaran lain.',
        409,
        'PAYMENT_TRANSACTION_ALREADY_USED'
      )
    }
    throw err
  }
}

export async function claimPaymentAttemptForSettlement(gatewayOrderId: string) {
  const cleanId = clean(gatewayOrderId)
  if (!cleanId) throw new AppError('Payment attempt tidak ditemukan.', 404, 'PAYMENT_ATTEMPT_NOT_FOUND')

  if (!usePrisma()) {
    const attempt = store.paymentAttempts.find((row) => row.gateway_order_id === cleanId)
    if (!attempt) throw new AppError('Payment attempt tidak ditemukan.', 404, 'PAYMENT_ATTEMPT_NOT_FOUND')
    if (['settled', 'refunded', 'chargeback'].includes(String(attempt.status || '').toLowerCase())) {
      return { claimed: false, attempt: cloneAttempt(attempt) }
    }
    attempt.status = 'settled'
    attempt.updated_at = nowIso()
    return { claimed: true, attempt: cloneAttempt(attempt) }
  }

  const result = await prisma.paymentAttempt.updateMany({
    where: {
      gateway_order_id: cleanId,
      status: { notIn: ['settled', 'refunded', 'chargeback'] }
    },
    data: { status: 'settled' }
  })
  const attempt = await prisma.paymentAttempt.findUnique({ where: { gateway_order_id: cleanId } })
  if (!attempt) throw new AppError('Payment attempt tidak ditemukan.', 404, 'PAYMENT_ATTEMPT_NOT_FOUND')
  return { claimed: Number(result?.count || 0) > 0, attempt }
}

export function buildPaymentEventKey({
  gatewayOrderId,
  transactionStatus,
  transactionId,
  refundChargebackId
}: {
  gatewayOrderId?: string | null
  transactionStatus?: string | null
  transactionId?: string | null
  refundChargebackId?: string | null
}) {
  return [
    clean(gatewayOrderId) || 'unknown',
    clean(transactionId) || 'no-tx',
    clean(transactionStatus) || 'unknown-status',
    clean(refundChargebackId) || 'no-refund'
  ].join('|')
}

export async function recordPaymentEvent(input: {
  eventKey: string
  gatewayOrderId?: string | null
  transactionStatus?: string | null
  transactionId?: string | null
  refundChargebackId?: string | null
  payloadSanitized?: Record<string, any>
  processedAt?: Date | string | null
  processingResult?: string | null
  errorMessage?: string | null
}) {
  const eventKey = clean(input.eventKey)
  if (!eventKey) return null
  const payloadSanitized = normalizeRawStatus(input.payloadSanitized)
  const processedAt = toDate(input.processedAt)

  if (!usePrisma()) {
    const existing = store.paymentEvents.find((event) => event.event_key === eventKey)
    if (existing) {
      if (input.processingResult !== undefined) existing.processing_result = input.processingResult
      if (input.errorMessage !== undefined) existing.error_message = input.errorMessage
      if (input.processedAt !== undefined) existing.processed_at = processedAt?.toISOString() || null
      return { ...existing }
    }
    const event = {
      id: `pay-event-${crypto.randomUUID()}`,
      event_key: eventKey,
      gateway_order_id: clean(input.gatewayOrderId) || null,
      transaction_status: clean(input.transactionStatus) || null,
      transaction_id: clean(input.transactionId) || null,
      refund_chargeback_id: clean(input.refundChargebackId) || null,
      payload_sanitized: payloadSanitized,
      processed_at: processedAt?.toISOString() || null,
      processing_result: input.processingResult || null,
      error_message: input.errorMessage || null,
      created_at: nowIso()
    }
    store.paymentEvents.unshift(event)
    return { ...event }
  }

  try {
    return await prisma.paymentEvent.upsert({
      where: { event_key: eventKey },
      update: {
        ...(input.processingResult !== undefined ? { processing_result: input.processingResult } : {}),
        ...(input.errorMessage !== undefined ? { error_message: input.errorMessage } : {}),
        ...(input.processedAt !== undefined ? { processed_at: processedAt } : {})
      },
      create: {
        event_key: eventKey,
        gateway_order_id: clean(input.gatewayOrderId) || null,
        transaction_status: clean(input.transactionStatus) || null,
        transaction_id: clean(input.transactionId) || null,
        refund_chargeback_id: clean(input.refundChargebackId) || null,
        payload_sanitized: payloadSanitized,
        processed_at: processedAt,
        processing_result: input.processingResult || null,
        error_message: input.errorMessage || null
      }
    })
  } catch (err: any) {
    if (err?.code === 'P2002') {
      return prisma.paymentEvent.findUnique({ where: { event_key: eventKey } })
    }
    throw err
  }
}
