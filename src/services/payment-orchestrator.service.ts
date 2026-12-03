import { env } from '../config/env.js'
import * as db from '../repositories/db.js'
import * as pricingDb from '../repositories/pricing.db.js'
import * as paymentAttemptsDb from '../repositories/payment-attempts.db.js'
import * as ticketingService from './ticketing.service.js'
import {
  buildRetryMidtransOrderId,
  cancelMidtransTransaction,
  createMidtransSnapTransaction,
  extractBaseOrderReference,
  fetchMidtransTransactionStatus,
  getPaymentConfigStatus,
  isMidtransConfigured,
  mapMidtransTransactionState,
  verifyMidtransSignature
} from './payment.service.js'
import { AppError } from '../utils/response.js'

const TERMINAL_FAILURE_STATES = ['expired', 'cancelled', 'denied', 'failed']

function roundAmount(value: any): number {
  return Math.round(Number(value || 0))
}

function attemptStatusFromState(state: string): string {
  if (state === 'settled') return 'settled'
  if (state === 'pending') return 'pending'
  if (state === 'expired') return 'expired'
  if (state === 'cancelled') return 'cancelled'
  if (state === 'denied') return 'denied'
  if (state === 'refunded') return 'refunded'
  return 'failed'
}

function sanitizeGatewayPayload(payload: Record<string, any>) {
  const { signature_key, ...rest } = payload || {}
  return rest
}

function expectedAmountForLocal(localType: string, localRecord: any): number {
  if (localType === 'billing') return roundAmount(localRecord?.final_amount_idr)
  return roundAmount(localRecord?.total)
}

function assertGatewayPayloadMatches({
  payload,
  expectedOrderId,
  expectedAmount,
  label
}: {
  payload: Record<string, any>
  expectedOrderId: string
  expectedAmount: number
  label: 'order' | 'invoice'
}) {
  const payloadOrderId = String(payload?.order_id || '').trim()
  if (!payloadOrderId || payloadOrderId !== String(expectedOrderId || '').trim()) {
    throw new AppError(
      `Referensi ${label} dari gateway tidak cocok dengan payment attempt tersimpan.`,
      409,
      'PAYMENT_REFERENCE_MISMATCH'
    )
  }

  const incomingAmount = roundAmount(payload?.gross_amount)
  if (incomingAmount !== roundAmount(expectedAmount)) {
    throw new AppError(
      `Nominal ${label} tidak cocok (${incomingAmount} vs ${roundAmount(expectedAmount)}).`,
      400,
      'AMOUNT_MISMATCH'
    )
  }
}

function assertWebhookAmountMatches(incomingAmount: number, expectedAmount: number, label: 'order' | 'invoice') {
  if (roundAmount(incomingAmount) !== roundAmount(expectedAmount)) {
    throw new AppError(
      `Nominal webhook tidak cocok dengan ${label} (${roundAmount(incomingAmount)} vs ${roundAmount(expectedAmount)}).`,
      400,
      'AMOUNT_MISMATCH'
    )
  }
}

async function recordEventSafely(input: Parameters<typeof paymentAttemptsDb.recordPaymentEvent>[0]) {
  try {
    return await paymentAttemptsDb.recordPaymentEvent(input)
  } catch (err: any) {
    console.error('[Midtrans Payment Event Log Error]', err?.message || err)
    return null
  }
}

async function loadLocalRecordForAttempt(attempt: any) {
  if (attempt.local_type === 'order') return db.findOrderById(attempt.local_id)
  if (attempt.local_type === 'billing') return pricingDb.findBillingTransactionByIdOrInvoice(attempt.local_id)
  return null
}

async function ensureAttemptForLocal({
  localType,
  localId,
  gatewayOrderId,
  grossAmount,
  expiresAt
}: {
  localType: 'order' | 'billing'
  localId: string
  gatewayOrderId: string
  grossAmount: number
  expiresAt?: Date | string | null
}) {
  const current = await paymentAttemptsDb.getCurrentPaymentAttempt(localType, localId)
  if (current && current.gateway_order_id === gatewayOrderId) return current

  const existing = await paymentAttemptsDb.getPaymentAttemptByGatewayOrderId(gatewayOrderId)
  if (existing) {
    if (!existing.is_current) {
      await paymentAttemptsDb.supersedeCurrentPaymentAttempt(localType, localId, gatewayOrderId)
      return paymentAttemptsDb.updatePaymentAttempt(gatewayOrderId, { is_current: true, superseded_at: null })
    }
    return existing
  }

  return paymentAttemptsDb.createPaymentAttempt({
    localType,
    localId,
    gatewayOrderId,
    grossAmount,
    expiresAt: expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000),
    rawStatus: { source: 'stored_session_recovery' }
  })
}

async function claimAttemptForSettlement(attempt: any, payload: Record<string, any>) {
  const transactionId = String(payload?.transaction_id || '').trim()

  if (transactionId) {
    if (attempt.transaction_id && String(attempt.transaction_id) !== transactionId) {
      throw new AppError(
        'Transaksi gateway berbeda dengan transaksi yang sudah tercatat pada attempt ini.',
        409,
        'PAYMENT_TRANSACTION_MISMATCH'
      )
    }
    const existing = await paymentAttemptsDb.findPaymentAttemptByTransactionId(transactionId)
    if (existing && existing.gateway_order_id !== attempt.gateway_order_id) {
      throw new AppError(
        'Transaksi gateway ini sudah dipakai untuk pembayaran lain.',
        409,
        'PAYMENT_TRANSACTION_ALREADY_USED'
      )
    }
    await paymentAttemptsDb.updatePaymentAttempt(attempt.gateway_order_id, { transaction_id: transactionId })
  }

  const claim = await paymentAttemptsDb.claimPaymentAttemptForSettlement(attempt.gateway_order_id)
  if (claim.claimed) {
    await paymentAttemptsDb.updatePaymentAttempt(attempt.gateway_order_id, {
      raw_status: {
        last_state: 'settled',
        last_transaction_status: payload?.transaction_status || 'settlement',
        last_transaction_id: transactionId || null,
        settled_at: new Date().toISOString()
      }
    })
  }
  return claim
}

async function applyAttemptStateToLocal(
  attempt: any,
  state: string,
  payload: Record<string, any>,
  { order = null, billing = null, user = null }: { order?: any; billing?: any; user?: any } = {}
): Promise<any> {
  if (state === 'settled') {
    const claim = await claimAttemptForSettlement(attempt, payload)
    if (order) {
      const res = await applyMidtransStateToOrder(order, 'settled', payload, user)
      return { ...res, attempt_claimed: claim.claimed }
    }
    if (billing) {
      if (!claim.claimed) {
        return {
          payment_state: 'settled',
          already_settled: true,
          transaction: billing,
          attempt_claimed: false
        }
      }
      const res = await pricingDb.settleOrUpdateBillingFromGateway(billing.id, 'settled', payload)
      return {
        payment_state: 'settled',
        already_settled: Boolean(res.alreadySettled),
        transaction: res.transaction,
        attempt_claimed: true
      }
    }
  }

  const transactionId = String(payload?.transaction_id || '').trim()
  await paymentAttemptsDb.updatePaymentAttempt(attempt.gateway_order_id, {
    status: attemptStatusFromState(state),
    ...(transactionId ? { transaction_id: transactionId } : {}),
    raw_status: {
      last_state: state,
      last_transaction_status: payload?.transaction_status || null,
      last_transaction_id: transactionId || null,
      last_seen_at: new Date().toISOString()
    }
  })

  if (order) return applyMidtransStateToOrder(order, state, payload, user)
  if (billing) {
    const res = await pricingDb.settleOrUpdateBillingFromGateway(billing.id, state, payload)
    return {
      payment_state: state,
      already_settled: Boolean(res.alreadySettled),
      transaction: res.transaction
    }
  }

  throw new AppError('Target pembayaran tidak ditemukan.', 404, 'PAYMENT_TARGET_NOT_FOUND')
}

async function guardForceNew({
  localType,
  localId,
  localRecord,
  attempt,
  fallbackGatewayOrderId,
  user = null
}: {
  localType: 'order' | 'billing'
  localId: string
  localRecord: any
  attempt: any
  fallbackGatewayOrderId?: string | null
  user?: any
}) {
  const previousGatewayOrderId = String(attempt?.gateway_order_id || fallbackGatewayOrderId || '').trim()
  if (!previousGatewayOrderId || !isMidtransConfigured()) {
    return { previousGatewayOrderId, cancelResult: null, cancelConfirmed: false, alreadySettledResult: null }
  }

  let currentAttempt =
    attempt ||
    (await ensureAttemptForLocal({
      localType,
      localId,
      gatewayOrderId: previousGatewayOrderId,
      grossAmount: expectedAmountForLocal(localType, localRecord),
      expiresAt: localType === 'billing' ? localRecord?.expires_at : localRecord?.payment_expires_at
    }))

  const expectedAmount = expectedAmountForLocal(localType, localRecord)

  let live: any = null
  try {
    live = await fetchMidtransTransactionStatus(previousGatewayOrderId)
  } catch {
    live = null
  }

  if (live && !live.not_yet_submitted) {
    assertGatewayPayloadMatches({
      payload: live,
      expectedOrderId: previousGatewayOrderId,
      expectedAmount,
      label: localType === 'billing' ? 'invoice' : 'order'
    })
    const liveState = mapMidtransTransactionState(live)
    const liveTransactionId = String(live?.transaction_id || '').trim()
    if (liveTransactionId && !currentAttempt.transaction_id) {
      await paymentAttemptsDb.updatePaymentAttempt(currentAttempt.gateway_order_id, {
        transaction_id: liveTransactionId,
        raw_status: {
          last_live_state: liveState,
          last_live_transaction_status: live?.transaction_status || null,
          last_live_checked_at: new Date().toISOString()
        }
      })
      currentAttempt = {
        ...currentAttempt,
        transaction_id: liveTransactionId
      }
    }
    if (liveState === 'settled') {
      const applied = await applyAttemptStateToLocal(currentAttempt, 'settled', live, {
        ...(localType === 'order' ? { order: localRecord } : { billing: localRecord }),
        user
      })
      return {
        previousGatewayOrderId,
        cancelResult: null,
        cancelConfirmed: false,
        alreadySettledResult: applied
      }
    }
  }

  let cancelResult: any
  try {
    cancelResult = await cancelMidtransTransaction(previousGatewayOrderId)
  } catch (err: any) {
    if (err?.statusCode === 409 || err?.code === 'PAYMENT_ALREADY_SETTLED') {
      const latest = await fetchMidtransTransactionStatus(previousGatewayOrderId).catch(() => null)
      if (latest && !latest.not_yet_submitted && mapMidtransTransactionState(latest) === 'settled') {
        assertGatewayPayloadMatches({
          payload: latest,
          expectedOrderId: previousGatewayOrderId,
          expectedAmount,
          label: localType === 'billing' ? 'invoice' : 'order'
        })
        const applied = await applyAttemptStateToLocal(currentAttempt, 'settled', latest, {
          ...(localType === 'order' ? { order: localRecord } : { billing: localRecord }),
          user
        })
        return {
          previousGatewayOrderId,
          cancelResult: null,
          cancelConfirmed: false,
          alreadySettledResult: applied
        }
      }
    }
    throw err
  }

  if (cancelResult?.unreachable) {
    throw new AppError(
      'Gateway Midtrans tidak dapat dihubungi untuk membatalkan sesi pembayaran lama. Sesi baru tidak dibuat.',
      502,
      'PAYMENT_GATEWAY_UNREACHABLE'
    )
  }

  const cancelConfirmed = Boolean(
    cancelResult?.cancelled || cancelResult?.not_found_or_closed || cancelResult?.skipped
  )

  // If the gateway answered with a non-terminal error (for example an auth/config error),
  // only allow superseding an attempt that has never produced a transaction_id. Otherwise
  // a session that may still be payable must not be abandoned silently.
  if (!cancelConfirmed && currentAttempt?.transaction_id) {
    throw new AppError(
      'Gateway gagal mengonfirmasi pembatalan sesi pembayaran lama. Sesi baru tidak dibuat.',
      502,
      'PAYMENT_CANCEL_FAILED'
    )
  }

  await paymentAttemptsDb.updatePaymentAttempt(currentAttempt.gateway_order_id, {
    ...(cancelConfirmed ? { status: 'cancelled' } : {}),
    raw_status: {
      force_new_requested_at: new Date().toISOString(),
      cancel_confirmed: cancelConfirmed,
      cancel_result: {
        cancelled: Boolean(cancelResult?.cancelled),
        unreachable: Boolean(cancelResult?.unreachable),
        not_found_or_closed: Boolean(cancelResult?.not_found_or_closed),
        status_code: cancelResult?.data?.status_code || null,
        transaction_status: cancelResult?.data?.transaction_status || null
      }
    }
  })

  return {
    previousGatewayOrderId,
    cancelResult,
    cancelConfirmed,
    alreadySettledResult: null
  }
}

export async function ensureBillingAccess(txRecord: any, user: any) {
  if (!user) throw new AppError('Autentikasi diperlukan.', 401, 'UNAUTHORIZED')
  if (user.role === 'admin' || txRecord.organizer_id === user.id) return true
  const { allowed } = await db.isOrgMember(txRecord.organization_id, user)
  if (!allowed) {
    throw new AppError('Anda tidak memiliki izin mengakses transaksi billing ini.', 403, 'FORBIDDEN')
  }
  return true
}

export async function createOrGetOrderSnapSession(orderId: string, user: any, { forceNew = false } = {}) {
  const order = await ticketingService.assertOrderAccessById(orderId, user)

  if (order.order_status === 'Cancelled') {
    throw new AppError('Order telah dibatalkan.', 409, 'ORDER_ALREADY_CANCELLED')
  }
  if (['Paid', 'Verified', 'Not Required'].includes(order.payment_status) || order.order_status === 'Confirmed') {
    throw new AppError('Order ini sudah lunas atau tidak memerlukan pembayaran.', 409, 'PAYMENT_ALREADY_SETTLED')
  }
  if (Number(order.total || 0) <= 0) {
    throw new AppError('Order gratis tidak memerlukan payment gateway.', 400, 'ZERO_AMOUNT_ORDER')
  }

  let currentAttempt = await paymentAttemptsDb.getCurrentPaymentAttempt('order', order.id)
  const cachedToken = order.payment_token
  const notExpired = !order.payment_expires_at || new Date(order.payment_expires_at).getTime() > Date.now()
  let shouldBypassCache = false

  if (!forceNew && cachedToken && notExpired) {
    const prevMidtransId =
      currentAttempt?.gateway_order_id || order.payment_metadata?.midtrans_order_id || order.order_number
    if (!currentAttempt) {
      currentAttempt = await ensureAttemptForLocal({
        localType: 'order',
        localId: order.id,
        gatewayOrderId: prevMidtransId,
        grossAmount: Number(order.total),
        expiresAt: order.payment_expires_at
      })
    }

    const live = isMidtransConfigured() ? await fetchMidtransTransactionStatus(prevMidtransId).catch(() => null) : null
    if (live && !live.not_yet_submitted) {
      assertGatewayPayloadMatches({
        payload: live,
        expectedOrderId: prevMidtransId,
        expectedAmount: Number(order.total),
        label: 'order'
      })
      const liveState = mapMidtransTransactionState(live)
      if (liveState === 'settled') {
        const settledRes = await applyAttemptStateToLocal(currentAttempt, 'settled', live, {
          order,
          user
        })
        return {
          ...getPaymentConfigStatus(),
          already_settled: true,
          payment_state: 'settled',
          order_id: order.id,
          order_number: order.order_number,
          snap_token: null,
          redirect_url: order.payment_redirect_url || '',
          midtrans_order_id: prevMidtransId,
          gross_amount: Math.round(Number(order.total)),
          order: settledRes.order,
          tickets: settledRes.tickets
        }
      }
      if (TERMINAL_FAILURE_STATES.includes(liveState)) {
        shouldBypassCache = true
      }
    }

    if (!shouldBypassCache) {
      return {
        ...getPaymentConfigStatus(),
        order_id: order.id,
        order_number: order.order_number,
        snap_token: cachedToken,
        redirect_url: order.payment_redirect_url || '',
        midtrans_order_id: prevMidtransId,
        gross_amount: Math.round(Number(order.total))
      }
    }
  }

  if (forceNew) {
    const fallbackPrevId =
      currentAttempt?.gateway_order_id ||
      order.payment_metadata?.midtrans_order_id ||
      (cachedToken ? order.order_number : null)
    const guard = await guardForceNew({
      localType: 'order',
      localId: order.id,
      localRecord: order,
      attempt: currentAttempt,
      fallbackGatewayOrderId: fallbackPrevId,
      user
    })
    if (guard.alreadySettledResult) {
      return {
        ...getPaymentConfigStatus(),
        already_settled: true,
        payment_state: 'settled',
        order_id: order.id,
        order_number: order.order_number,
        snap_token: null,
        redirect_url: order.payment_redirect_url || '',
        midtrans_order_id: guard.previousGatewayOrderId,
        gross_amount: Math.round(Number(order.total)),
        order: guard.alreadySettledResult.order,
        tickets: guard.alreadySettledResult.tickets
      }
    }
    currentAttempt = await paymentAttemptsDb.getCurrentPaymentAttempt('order', order.id)
  }

  const evt = await db.getEventOrThrow(order.event_id).catch(() => null)
  const tickets = await db.listTicketsByOrder(order.id).catch(() => [])
  const attendee = order.customer_id ? await db.findUserById(order.customer_id, 'customer').catch(() => null) : null
  const midtransOrderId =
    forceNew || cachedToken || currentAttempt
      ? buildRetryMidtransOrderId(order.order_number)
      : order.order_number
  const qty = Math.max(1, Number(order.quantity || 1))
  const ticketName = tickets[0]?.ticket_type || 'Tiket Event'
  const subtotalAmt = Math.round(Number(order.subtotal ?? order.total ?? 0))
  const feeAmt = Math.round(Number(order.platform_fee || 0))
  const unitTicketPrice = Math.round(subtotalAmt / qty)
  const itemDetails: Array<{ id: string; price: number; quantity: number; name: string }> = [
    {
      id: String(order.ticket_type_id || order.id).slice(0, 50),
      price: unitTicketPrice,
      quantity: qty,
      name: `${evt?.title || 'TERRA Event'} - ${ticketName}`.slice(0, 50)
    }
  ]
  if (feeAmt > 0) {
    const pctLabel = Number(order.platform_fee_percent || 0)
    itemDetails.push({
      id: 'PLATFORM-ADMIN-FEE',
      price: feeAmt,
      quantity: 1,
      name: `Biaya Admin Platform${pctLabel ? ` (${pctLabel}%)` : ''}`.slice(0, 50)
    })
  }

  const snap = await createMidtransSnapTransaction({
    midtransOrderId,
    grossAmount: Number(order.total),
    itemDetails,
    customerDetails: {
      first_name: tickets[0]?.participant_name || attendee?.full_name || user?.full_name,
      email: attendee?.email || user?.email,
      phone: attendee?.phone || user?.phone || undefined
    },
    finishRedirectUrl: `${env.frontendUrl}/checkout/${encodeURIComponent(evt?.slug || order.event_id)}?order_ref=${encodeURIComponent(order.order_number)}`,
    expiryMinutes: 1440,
    localType: 'order',
    localId: order.id
  })

  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
  await db.updateOrderPaymentSession(order.id, {
    payment_provider: 'midtrans',
    payment_method: 'midtrans_snap',
    payment_token: snap.token,
    payment_redirect_url: snap.redirect_url,
    payment_expires_at: expiresAt,
    payment_metadata: {
      midtrans_order_id: snap.midtrans_order_id,
      payment_attempt_id: snap.payment_attempt_id || null
    }
  })

  return {
    ...getPaymentConfigStatus(),
    order_id: order.id,
    order_number: order.order_number,
    snap_token: snap.token,
    redirect_url: snap.redirect_url,
    midtrans_order_id: snap.midtrans_order_id,
    gross_amount: Math.round(Number(order.total))
  }
}

export async function createOrGetBillingSnapSession(txId: string, user: any, { forceNew = false } = {}) {
  const txRecord = await pricingDb.findBillingTransactionByIdOrInvoice(txId)
  await ensureBillingAccess(txRecord, user)

  if (txRecord.status === 'Paid') {
    throw new AppError('Invoice billing ini sudah lunas.', 409, 'TX_ALREADY_PAID')
  }
  if (Number(txRecord.final_amount_idr || 0) <= 0) {
    throw new AppError('Nominal invoice Rp 0 tidak memerlukan payment gateway.', 400, 'ZERO_AMOUNT_TX')
  }

  let currentAttempt = await paymentAttemptsDb.getCurrentPaymentAttempt('billing', txRecord.id)
  const cachedToken = txRecord.payment_token
  const notExpired = !txRecord.expires_at || new Date(txRecord.expires_at).getTime() > Date.now()
  let shouldBypassBillingCache = false

  if (!forceNew && cachedToken && notExpired && txRecord.status === 'Pending') {
    const prevMidtransId =
      currentAttempt?.gateway_order_id || txRecord.payment_metadata?.midtrans_order_id || txRecord.invoice_number
    if (!currentAttempt) {
      currentAttempt = await ensureAttemptForLocal({
        localType: 'billing',
        localId: txRecord.id,
        gatewayOrderId: prevMidtransId,
        grossAmount: Number(txRecord.final_amount_idr),
        expiresAt: txRecord.expires_at
      })
    }

    const live = isMidtransConfigured() ? await fetchMidtransTransactionStatus(prevMidtransId).catch(() => null) : null
    if (live && !live.not_yet_submitted) {
      assertGatewayPayloadMatches({
        payload: live,
        expectedOrderId: prevMidtransId,
        expectedAmount: Number(txRecord.final_amount_idr),
        label: 'invoice'
      })
      const liveState = mapMidtransTransactionState(live)
      if (liveState === 'settled') {
        const settled = await applyAttemptStateToLocal(currentAttempt, 'settled', live, { billing: txRecord })
        return {
          ...getPaymentConfigStatus(),
          already_settled: true,
          payment_state: 'settled',
          transaction_id: txRecord.id,
          invoice_number: txRecord.invoice_number,
          snap_token: null,
          redirect_url: txRecord.payment_redirect_url || '',
          midtrans_order_id: prevMidtransId,
          gross_amount: Math.round(Number(txRecord.final_amount_idr)),
          transaction: settled.transaction
        }
      }
      if (TERMINAL_FAILURE_STATES.includes(liveState)) {
        shouldBypassBillingCache = true
      }
    }

    if (!shouldBypassBillingCache) {
      return {
        ...getPaymentConfigStatus(),
        transaction_id: txRecord.id,
        invoice_number: txRecord.invoice_number,
        snap_token: cachedToken,
        redirect_url: txRecord.payment_redirect_url || '',
        midtrans_order_id: prevMidtransId,
        gross_amount: Math.round(Number(txRecord.final_amount_idr))
      }
    }
  }

  if (forceNew) {
    const fallbackPrevId =
      currentAttempt?.gateway_order_id ||
      txRecord.payment_metadata?.midtrans_order_id ||
      (cachedToken ? txRecord.invoice_number : null)
    const guard = await guardForceNew({
      localType: 'billing',
      localId: txRecord.id,
      localRecord: txRecord,
      attempt: currentAttempt,
      fallbackGatewayOrderId: fallbackPrevId,
      user
    })
    if (guard.alreadySettledResult) {
      return {
        ...getPaymentConfigStatus(),
        already_settled: true,
        payment_state: 'settled',
        transaction_id: txRecord.id,
        invoice_number: txRecord.invoice_number,
        snap_token: null,
        redirect_url: txRecord.payment_redirect_url || '',
        midtrans_order_id: guard.previousGatewayOrderId,
        gross_amount: Math.round(Number(txRecord.final_amount_idr)),
        transaction: guard.alreadySettledResult.transaction
      }
    }
    currentAttempt = await paymentAttemptsDb.getCurrentPaymentAttempt('billing', txRecord.id)
  }

  const midtransOrderId =
    cachedToken || forceNew || currentAttempt || txRecord.status !== 'Pending'
      ? buildRetryMidtransOrderId(txRecord.invoice_number)
      : txRecord.invoice_number

  const returnPath = `/dashboard/billing?invoice=${encodeURIComponent(txRecord.invoice_number)}`

  const snap = await createMidtransSnapTransaction({
    midtransOrderId,
    grossAmount: Number(txRecord.final_amount_idr),
    itemDetails: [
      {
        id: String(txRecord.plan_code || txRecord.target_type || 'monthly_50k').slice(0, 50),
        price: Math.round(Number(txRecord.final_amount_idr)),
        quantity: 1,
        name: `TERRA ${txRecord.plan_name}`.slice(0, 50)
      }
    ],
    customerDetails: {
      first_name: user?.full_name || txRecord.organization?.name || 'Organizer TERRA',
      email: user?.email || txRecord.organization?.email,
      phone: user?.phone || txRecord.organization?.phone || undefined
    },
    finishRedirectUrl: `${env.frontendUrl}${returnPath}`,
    expiryMinutes: 1440,
    localType: 'billing',
    localId: txRecord.id
  })

  await pricingDb.updateBillingPaymentSession(txRecord.id, {
    ...(txRecord.status === 'Expired' || forceNew ? { status: 'Pending' } : {}),
    payment_provider: 'midtrans',
    payment_method: 'payment_gateway',
    payment_token: snap.token,
    payment_redirect_url: snap.redirect_url,
    payment_metadata: {
      midtrans_order_id: snap.midtrans_order_id,
      payment_attempt_id: snap.payment_attempt_id || null
    }
  })

  return {
    ...getPaymentConfigStatus(),
    transaction_id: txRecord.id,
    invoice_number: txRecord.invoice_number,
    snap_token: snap.token,
    redirect_url: snap.redirect_url,
    midtrans_order_id: snap.midtrans_order_id,
    gross_amount: Math.round(Number(txRecord.final_amount_idr))
  }
}

export async function applyMidtransStateToOrder(order: any, normalizedState: string, gatewayPayload: any, fallbackUser: any = null) {
  if (normalizedState === 'settled') {
    const settled = await db.settleOrderFromGateway(order.id, {
      provider: 'midtrans',
      payment_type: gatewayPayload.payment_type || 'midtrans_snap',
      transaction_id: gatewayPayload.transaction_id || null,
      metadata: {
        midtrans_order_id: gatewayPayload.order_id || order.order_number,
        transaction_status: gatewayPayload.transaction_status || 'settlement',
        payment_type: gatewayPayload.payment_type || null,
        transaction_id: gatewayPayload.transaction_id || null
      }
    })
    try {
      const dispatched = await ticketingService.dispatchSettledOrderEmailAndQr(settled, fallbackUser)
      return {
        payment_state: 'settled',
        already_settled: Boolean(settled.alreadySettled),
        order: dispatched.order,
        tickets: dispatched.tickets,
        email_status: dispatched.email_status
      }
    } catch (emailErr: any) {
      console.error('[Midtrans Order Email Error]', emailErr?.message || emailErr)
      const tickets = await ticketingService.listOrderTicketsWithQr(order.id).catch(() => settled.tickets || [])
      return {
        payment_state: 'settled',
        already_settled: Boolean(settled.alreadySettled),
        order: settled.order,
        tickets,
        email_status: {
          sent: false,
          reason: emailErr?.message || 'Gagal mengirim email QR.'
        }
      }
    }
  }

  if (normalizedState === 'expired' || normalizedState === 'cancelled' || normalizedState === 'denied' || normalizedState === 'refunded') {
    const expiredRes = await db.expireOrCancelOrderFromGateway(order.id, normalizedState, {
      metadata: {
        midtrans_order_id: gatewayPayload.order_id || order.order_number,
        transaction_status: gatewayPayload.transaction_status,
        transaction_id: gatewayPayload.transaction_id || null
      }
    })
    const tickets = await ticketingService.listOrderTicketsWithQr(order.id).catch(() => [])
    return {
      payment_state: normalizedState,
      already_settled: false,
      order: expiredRes.order,
      tickets
    }
  }

  const updatedOrder = await db.updateOrderPaymentSession(order.id, {
    payment_provider: 'midtrans',
    payment_method: gatewayPayload.payment_type || order.payment_method || 'midtrans_snap',
    payment_reference: gatewayPayload.transaction_id || order.payment_reference || null,
    payment_metadata: {
      transaction_status: gatewayPayload.transaction_status || 'pending',
      payment_type: gatewayPayload.payment_type || null,
      transaction_id: gatewayPayload.transaction_id || null
    }
  })
  const tickets = await ticketingService.listOrderTicketsWithQr(order.id).catch(() => [])
  return {
    payment_state: normalizedState,
    already_settled: false,
    order: updatedOrder,
    tickets
  }
}

export async function syncOrderWithMidtrans(
  orderId: string,
  user: any,
  _options: { midtransOrderId?: string } = {}
) {
  const order = await ticketingService.assertOrderAccessById(orderId, user)

  if (['Paid', 'Verified', 'Not Required'].includes(order.payment_status) || order.order_status === 'Confirmed') {
    const tickets = await ticketingService.listOrderTicketsWithQr(order.id)
    return { payment_state: 'settled', already_settled: true, order, tickets }
  }
  if (!isMidtransConfigured()) {
    const tickets = await ticketingService.listOrderTicketsWithQr(order.id)
    return { payment_state: 'pending', configured: false, order, tickets }
  }

  let attempt = await paymentAttemptsDb.getCurrentPaymentAttempt('order', order.id)
  const storedGatewayOrderId =
    attempt?.gateway_order_id || order.payment_metadata?.midtrans_order_id || null

  if (!storedGatewayOrderId) {
    const tickets = await ticketingService.listOrderTicketsWithQr(order.id)
    return { payment_state: 'pending', order, tickets }
  }

  if (!attempt) {
    attempt = await ensureAttemptForLocal({
      localType: 'order',
      localId: order.id,
      gatewayOrderId: storedGatewayOrderId,
      grossAmount: Number(order.total),
      expiresAt: order.payment_expires_at
    })
  }

  const statusPayload = await fetchMidtransTransactionStatus(storedGatewayOrderId)
  if (statusPayload?.not_yet_submitted) {
    const tickets = await ticketingService.listOrderTicketsWithQr(order.id)
    return { payment_state: 'pending', order, tickets }
  }

  assertGatewayPayloadMatches({
    payload: statusPayload,
    expectedOrderId: storedGatewayOrderId,
    expectedAmount: Number(order.total),
    label: 'order'
  })

  const state = mapMidtransTransactionState(statusPayload)
  const applied = await applyAttemptStateToLocal(attempt, state, statusPayload, { order, user })
  return {
    payment_state: state,
    already_settled: Boolean(applied.already_settled),
    order: applied.order,
    tickets: applied.tickets,
    ...(applied.email_status !== undefined ? { email_status: applied.email_status } : {})
  }
}

export async function syncBillingWithMidtrans(
  txId: string,
  user: any,
  _options: { midtransOrderId?: string } = {}
) {
  const txRecord = await pricingDb.findBillingTransactionByIdOrInvoice(txId)
  await ensureBillingAccess(txRecord, user)

  const readOrgSub = async () => {
    const orgUser = await db.findUserById(txRecord.organizer_id, 'organizer').catch(() => null)
    return orgUser ? db.evaluateOrganizerSubscription(orgUser) : null
  }

  if (txRecord.status === 'Paid') {
    const entitlement = txRecord.event_id ? await pricingDb.ensureEventEntitlement(txRecord.event_id).catch(() => null) : null
    return {
      payment_state: 'settled',
      already_settled: true,
      transaction: txRecord,
      entitlement,
      subscription: await readOrgSub()
    }
  }
  if (!isMidtransConfigured()) {
    return {
      payment_state: 'pending',
      configured: false,
      transaction: txRecord,
      entitlement: null,
      subscription: await readOrgSub()
    }
  }

  let attempt = await paymentAttemptsDb.getCurrentPaymentAttempt('billing', txRecord.id)
  const storedGatewayOrderId =
    attempt?.gateway_order_id || txRecord.payment_metadata?.midtrans_order_id || null

  if (!storedGatewayOrderId) {
    return {
      payment_state: 'pending',
      transaction: txRecord,
      entitlement: null,
      subscription: await readOrgSub()
    }
  }

  if (!attempt) {
    attempt = await ensureAttemptForLocal({
      localType: 'billing',
      localId: txRecord.id,
      gatewayOrderId: storedGatewayOrderId,
      grossAmount: Number(txRecord.final_amount_idr),
      expiresAt: txRecord.expires_at
    })
  }

  const statusPayload = await fetchMidtransTransactionStatus(storedGatewayOrderId)
  if (statusPayload?.not_yet_submitted) {
    return {
      payment_state: 'pending',
      transaction: txRecord,
      entitlement: null,
      subscription: await readOrgSub()
    }
  }

  assertGatewayPayloadMatches({
    payload: statusPayload,
    expectedOrderId: storedGatewayOrderId,
    expectedAmount: Number(txRecord.final_amount_idr),
    label: 'invoice'
  })

  const state = mapMidtransTransactionState(statusPayload)
  const applied = await applyAttemptStateToLocal(attempt, state, statusPayload, { billing: txRecord })
  const transaction = applied.transaction || txRecord
  const entitlement = transaction?.event_id
    ? await pricingDb.ensureEventEntitlement(transaction.event_id).catch(() => null)
    : null

  return {
    payment_state: state,
    already_settled: Boolean(applied.already_settled),
    transaction,
    entitlement,
    subscription: await readOrgSub()
  }
}

export async function cancelBillingMidtransSession(txId: string, user: any) {
  const txRecord = await pricingDb.findBillingTransactionByIdOrInvoice(txId)
  await ensureBillingAccess(txRecord, user)
  if (txRecord.status === 'Paid') {
    throw new AppError('Invoice billing ini sudah lunas dan tidak dapat dibatalkan.', 409, 'TX_ALREADY_PAID')
  }

  const attempt = await paymentAttemptsDb.getCurrentPaymentAttempt('billing', txRecord.id)
  const midtransOrderId =
    attempt?.gateway_order_id || txRecord.payment_metadata?.midtrans_order_id || txRecord.invoice_number
  const cancelRes = await cancelMidtransTransaction(midtransOrderId)
  const cancelled = Boolean(cancelRes?.cancelled)
  const closed = Boolean(cancelRes?.not_found_or_closed || cancelRes?.skipped)

  if (!cancelled && !closed) {
    return {
      cancelled: false,
      midtrans: cancelRes,
      transaction: txRecord
    }
  }

  const updated = await pricingDb.updateBillingPaymentSession(txRecord.id, {
    payment_token: null,
    payment_redirect_url: null,
    payment_metadata: { last_cancelled_order_id: midtransOrderId }
  })

  if (attempt) {
    await paymentAttemptsDb.updatePaymentAttempt(attempt.gateway_order_id, {
      status: 'cancelled',
      is_current: false,
      superseded_at: new Date(),
      raw_status: {
        cancelled_at: new Date().toISOString(),
        cancel_result: {
          cancelled,
          not_found_or_closed: Boolean(cancelRes?.not_found_or_closed),
          skipped: Boolean(cancelRes?.skipped)
        }
      }
    })
  }

  return {
    cancelled,
    closed,
    midtrans: cancelRes,
    transaction: updated
  }
}

async function findLegacyExactTarget(reference: string) {
  const ref = String(reference || '').trim()
  if (!ref) return null

  const tryBilling = async () => {
    try {
      const tx = await pricingDb.findBillingTransactionByIdOrInvoice(ref)
      const exact =
        tx.invoice_number === ref ||
        tx.id === ref ||
        tx.payment_metadata?.midtrans_order_id === ref
      return exact ? { localType: 'billing' as const, record: tx } : null
    } catch {
      return null
    }
  }

  const tryOrder = async () => {
    try {
      const order = await db.findOrderByOrderNumber(ref)
      const exact =
        order.order_number === ref ||
        order.id === ref ||
        order.payment_metadata?.midtrans_order_id === ref
      return exact ? { localType: 'order' as const, record: order } : null
    } catch {
      return null
    }
  }

  if (extractBaseOrderReference(ref).toUpperCase().startsWith('INV-')) {
    return (await tryBilling()) || (await tryOrder())
  }
  return (await tryOrder()) || (await tryBilling())
}

function buildOrderWebhookResponse(
  order: any,
  state: string,
  applied: any,
  extra: Record<string, any> = {}
): any {
  return {
    target_type: 'order',
    reference: order.order_number,
    payment_state: state,
    already_settled: Boolean(applied?.already_settled),
    order_status: applied?.order?.order_status ?? order.order_status,
    payment_status: applied?.order?.payment_status ?? order.payment_status,
    ...extra
  }
}

function buildBillingWebhookResponse(
  txRecord: any,
  state: string,
  applied: any,
  extra: Record<string, any> = {}
): any {
  return {
    target_type: 'billing_transaction',
    reference: txRecord.invoice_number,
    payment_state: state,
    already_settled: Boolean(applied?.already_settled),
    status: applied?.transaction?.status ?? txRecord.status,
    ...extra
  }
}

async function handleVerifiedWebhook(payload: Record<string, any>): Promise<any> {
  const midtransOrderId = String(payload?.order_id || '').trim()
  const state = mapMidtransTransactionState(payload || {})
  const incomingAmount = roundAmount(payload?.gross_amount)

  const attempt = await paymentAttemptsDb.getPaymentAttemptByGatewayOrderId(midtransOrderId)
  if (attempt) {
    const localRecord = await loadLocalRecordForAttempt(attempt).catch(() => null)
    if (!localRecord) {
      return {
        target_type: 'unknown_reference',
        reference: midtransOrderId,
        payment_state: state,
        acknowledged: true,
        ignored: true,
        processing_result: 'attempt_target_missing'
      }
    }

    const expectedAmount = expectedAmountForLocal(attempt.local_type, localRecord)
    assertWebhookAmountMatches(
      incomingAmount,
      expectedAmount,
      attempt.local_type === 'billing' ? 'invoice' : 'order'
    )

    if (!attempt.is_current || attempt.superseded_at) {
      const cancelConfirmed = attempt.raw_status?.cancel_confirmed
      const localAlreadyPaid =
        attempt.local_type === 'order'
          ? ['Paid', 'Verified', 'Not Required'].includes(localRecord.payment_status) ||
            localRecord.order_status === 'Confirmed'
          : localRecord.status === 'Paid'

      // Compatibility for an old session whose cancellation could not be confirmed by the
      // gateway: if that exact session later settles, honour the money instead of losing it.
      if (state === 'settled' && cancelConfirmed === false && !localAlreadyPaid) {
        const applied =
          attempt.local_type === 'order'
            ? await applyAttemptStateToLocal(attempt, state, payload, { order: localRecord })
            : await applyAttemptStateToLocal(attempt, state, payload, { billing: localRecord })
        return attempt.local_type === 'order'
          ? buildOrderWebhookResponse(localRecord, state, applied, {
              superseded: true,
              late_settlement: true,
              acknowledged: true
            })
          : buildBillingWebhookResponse(localRecord, state, applied, {
              superseded: true,
              late_settlement: true,
              acknowledged: true
            })
      }

      await paymentAttemptsDb.updatePaymentAttempt(attempt.gateway_order_id, {
        raw_status: {
          last_state: state,
          last_transaction_status: payload?.transaction_status || null,
          last_transaction_id: payload?.transaction_id || null,
          last_seen_at: new Date().toISOString(),
          ignored_superseded: true
        }
      })

      const ignoredApplied = {
        already_settled: Boolean(localAlreadyPaid),
        order: attempt.local_type === 'order' ? localRecord : null,
        transaction: attempt.local_type === 'billing' ? localRecord : null
      }
      return attempt.local_type === 'order'
        ? buildOrderWebhookResponse(localRecord, state, ignoredApplied, {
            ignored: true,
            superseded: true,
            acknowledged: true,
            processing_result: 'ignored_superseded'
          })
        : buildBillingWebhookResponse(localRecord, state, ignoredApplied, {
            ignored: true,
            superseded: true,
            acknowledged: true,
            processing_result: 'ignored_superseded'
          })
    }

    const applied =
      attempt.local_type === 'order'
        ? await applyAttemptStateToLocal(attempt, state, payload, { order: localRecord })
        : await applyAttemptStateToLocal(attempt, state, payload, { billing: localRecord })

    return attempt.local_type === 'order'
      ? buildOrderWebhookResponse(localRecord, state, applied)
      : buildBillingWebhookResponse(localRecord, state, applied)
  }

  // Legacy fallback is intentionally exact: only a stored midtrans_order_id, order_number,
  // invoice_number, or local id may resolve. Arbitrary baseRef suffixes are not accepted.
  const legacy = await findLegacyExactTarget(midtransOrderId)
  if (!legacy) {
    return {
      target_type: 'unknown_reference',
      reference: midtransOrderId,
      payment_state: state,
      acknowledged: true,
      ignored: true,
      processing_result: 'unknown_reference'
    }
  }

  const expectedAmount = expectedAmountForLocal(legacy.localType, legacy.record)
  assertWebhookAmountMatches(
    incomingAmount,
    expectedAmount,
    legacy.localType === 'billing' ? 'invoice' : 'order'
  )

  const currentAttempt = await paymentAttemptsDb.getCurrentPaymentAttempt(legacy.localType, legacy.record.id)
  if (currentAttempt && currentAttempt.gateway_order_id !== midtransOrderId) {
    const ignoredApplied = {
      already_settled: false,
      order: legacy.localType === 'order' ? legacy.record : null,
      transaction: legacy.localType === 'billing' ? legacy.record : null
    }
    return legacy.localType === 'order'
      ? buildOrderWebhookResponse(legacy.record, state, ignoredApplied, {
          ignored: true,
          superseded: true,
          acknowledged: true,
          processing_result: 'ignored_stale_legacy_reference'
        })
      : buildBillingWebhookResponse(legacy.record, state, ignoredApplied, {
          ignored: true,
          superseded: true,
          acknowledged: true,
          processing_result: 'ignored_stale_legacy_reference'
        })
  }

  const attemptForLegacy =
    currentAttempt ||
    (await ensureAttemptForLocal({
      localType: legacy.localType,
      localId: legacy.record.id,
      gatewayOrderId: midtransOrderId,
      grossAmount: expectedAmount,
      expiresAt:
        legacy.localType === 'billing' ? legacy.record.expires_at : legacy.record.payment_expires_at
    }))

  const applied =
    legacy.localType === 'order'
      ? await applyAttemptStateToLocal(attemptForLegacy, state, payload, { order: legacy.record })
      : await applyAttemptStateToLocal(attemptForLegacy, state, payload, { billing: legacy.record })

  return legacy.localType === 'order'
    ? buildOrderWebhookResponse(legacy.record, state, applied)
    : buildBillingWebhookResponse(legacy.record, state, applied)
}

export async function processMidtransWebhook(payload: Record<string, any>) {
  const midtransOrderId = String(payload?.order_id || '').trim()
  const state = mapMidtransTransactionState(payload || {})
  const incomingAmount = roundAmount(payload?.gross_amount)
  const eventKey = paymentAttemptsDb.buildPaymentEventKey({
    gatewayOrderId: midtransOrderId,
    transactionStatus: payload?.transaction_status,
    transactionId: payload?.transaction_id,
    refundChargebackId: payload?.refund_chargeback_id
  })

  // Midtrans Dashboard "Test notification URL" sends a synthetic test payload (`payment_notif_test_*`)
  // or URL-reachability ping that does not touch any real transaction and may use a dummy signature.
  if (
    !midtransOrderId ||
    midtransOrderId.toLowerCase().startsWith('payment_notif_test') ||
    midtransOrderId.toLowerCase().includes('notif_test')
  ) {
    console.info('[Midtrans Webhook Test/Ping Acknowledged]', {
      order_id: midtransOrderId || 'ping',
      transaction_status: payload?.transaction_status || 'test'
    })
    return {
      target_type: 'test_notification',
      reference: midtransOrderId || 'ping',
      payment_state: state,
      acknowledged: true
    }
  }

  let effectivePayload = payload
  let effectiveState = state
  let effectiveAmount = incomingAmount
  let effectiveEventKey = eventKey

  try {
    try {
      verifyMidtransSignature(payload)
    } catch (sigErr: any) {
      if (sigErr?.code !== 'INVALID_WEBHOOK_SIGNATURE' || !isMidtransConfigured()) {
        throw sigErr
      }

      let gatewayStatus: Record<string, any> | null = null
      try {
        gatewayStatus = await fetchMidtransTransactionStatus(midtransOrderId)
      } catch {
        throw sigErr
      }

      if (
        !gatewayStatus ||
        gatewayStatus.not_yet_submitted === true ||
        String(gatewayStatus.status_code || '') === '404' ||
        String(gatewayStatus.order_id || '').trim() !== midtransOrderId
      ) {
        throw sigErr
      }

      const gatewayMerchantId = String(gatewayStatus.merchant_id || '').trim()
      if (env.midtransMerchantId && gatewayMerchantId && gatewayMerchantId !== env.midtransMerchantId) {
        throw new AppError('Merchant ID webhook Midtrans tidak cocok.', 401, 'INVALID_MERCHANT_ID')
      }

      const incomingTxId = String(payload?.transaction_id || '').trim()
      const gatewayTxId = String(gatewayStatus.transaction_id || '').trim()
      if (incomingTxId && gatewayTxId && incomingTxId !== gatewayTxId) {
        throw sigErr
      }

      console.warn('[Midtrans Webhook Verified via Status API]', {
        order_id: midtransOrderId,
        incoming_status: payload?.transaction_status,
        verified_status: gatewayStatus?.transaction_status
      })

      effectivePayload = gatewayStatus
      effectiveState = mapMidtransTransactionState(effectivePayload || {})
      effectiveAmount = roundAmount(effectivePayload?.gross_amount)
      effectiveEventKey = paymentAttemptsDb.buildPaymentEventKey({
        gatewayOrderId: midtransOrderId,
        transactionStatus: effectivePayload?.transaction_status,
        transactionId: effectivePayload?.transaction_id,
        refundChargebackId: effectivePayload?.refund_chargeback_id
      })
    }

    console.info('[Midtrans Webhook]', {
      order_id: midtransOrderId,
      transaction_status: effectivePayload.transaction_status,
      state: effectiveState,
      incomingAmount: effectiveAmount
    })

    const result = await handleVerifiedWebhook(effectivePayload)
    await recordEventSafely({
      eventKey: effectiveEventKey,
      gatewayOrderId: midtransOrderId,
      transactionStatus: effectivePayload?.transaction_status || null,
      transactionId: effectivePayload?.transaction_id || null,
      refundChargebackId: effectivePayload?.refund_chargeback_id || null,
      payloadSanitized: sanitizeGatewayPayload(effectivePayload),
      processedAt: new Date(),
      processingResult: result?.processing_result || result?.payment_state || 'processed'
    })
    return result
  } catch (err: any) {
    await recordEventSafely({
      eventKey: effectiveEventKey,
      gatewayOrderId: midtransOrderId,
      transactionStatus: effectivePayload?.transaction_status || null,
      transactionId: effectivePayload?.transaction_id || null,
      refundChargebackId: effectivePayload?.refund_chargeback_id || null,
      payloadSanitized: sanitizeGatewayPayload(effectivePayload),
      processedAt: new Date(),
      processingResult: 'error',
      errorMessage: err?.message || String(err)
    })
    throw err
  }
}
