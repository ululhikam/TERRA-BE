import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

process.env.NODE_ENV = 'test'
process.env.DATABASE_URL = ''
process.env.DIRECT_URL = ''
process.env.RESEND_API_KEY = ''
process.env.SUPABASE_URL = ''
process.env.SUPABASE_ANON_KEY = ''
process.env.SUPABASE_SERVICE_ROLE_KEY = ''

const { default: app } = await import('../src/app.js')
const { store } = await import('../src/repositories/store.js')
const { signOAuthToken, resolveOAuthFrontendOrigin } = await import('../src/config/passport.js')
const { env } = await import('../src/config/env.js')

let server
let baseUrl

before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const { port } = server.address()
      baseUrl = `http://127.0.0.1:${port}/api/v1`
      resolve()
    })
  })
})

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

beforeEach(() => {
  store.reset()
})

async function request(path: string, { method = 'GET', token = null, body = null }: any = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  })
  const contentType = res.headers.get('content-type') || ''
  const data: any = contentType.includes('application/json') ? await res.json() : await res.text()
  return { status: res.status, data }
}

describe('SYSTEM_AUDIT Security & Authorization Regression Suite', () => {
  it('does not leak otp_session_token on duplicate unverified POST /auth/register', async () => {
    const email = `unverified-${Date.now()}@terra.id`
    const first = await request('/auth/register', {
      method: 'POST',
      body: {
        full_name: 'Korban Register',
        email,
        password: 'ValidPassword123!',
        role: 'customer'
      }
    })
    assert.equal(first.status, 201)

    const second = await request('/auth/register', {
      method: 'POST',
      body: {
        full_name: 'Penyerang',
        email,
        password: 'RandomPassword999!',
        role: 'customer'
      }
    })
    assert.equal(second.status, 409)
    assert.equal(second.data.error.code, 'EMAIL_NOT_VERIFIED')
    assert.equal(second.data.error.details?.[0]?.otp_session_token, undefined)
  })

  it('rejects client-supplied file_path on POST /events/:id/documents without file upload', async () => {
    const res = await request('/events/evt-1/documents', {
      method: 'POST',
      token: 'demo-token-organizer',
      body: {
        file_name: 'secret.pdf',
        visibility: 'public',
        file_path: 'events/evt-victim/documents/confidential.pdf'
      }
    })
    assert.equal(res.status, 400)
    assert.equal(res.data.error.code, 'INVALID_DOCUMENT_PATH')
  })

  it('blocks non-admin organizer from unpublishing a Suspended event', async () => {
    const evt = store.events.find((e) => e.id === 'evt-1')
    evt.publication_status = 'Suspended'

    const unpubOrg = await request('/events/evt-1/unpublish', {
      method: 'POST',
      token: 'demo-token-organizer'
    })
    assert.equal(unpubOrg.status, 403)
    assert.equal(unpubOrg.data.error.code, 'EVENT_SUSPENDED')
  })

  it('strips QR payload on GET /tickets/:id and blocks GET /tickets/:id/qr for Pending tickets', async () => {
    const orderRes = await request('/orders', {
      method: 'POST',
      token: 'demo-token-customer',
      body: {
        event_id: 'evt-1',
        ticket_type_id: 'tkt-vip-1',
        quantity: 1,
        full_name: 'Pending Buyer',
        email: 'pending@terra.id',
        phone: '08123456789'
      }
    })
    assert.equal(orderRes.status, 201)
    const ticketId = orderRes.data.data.tickets[0].id

    const detailRes = await request(`/tickets/${ticketId}`, { token: 'demo-token-customer' })
    assert.equal(detailRes.status, 200)
    assert.equal(detailRes.data.data.qr_payload, null)
    assert.equal(detailRes.data.data.qr_data_url, null)

    const qrRes = await request(`/tickets/${ticketId}/qr`, { token: 'demo-token-customer' })
    assert.equal(qrRes.status, 409)
    assert.equal(qrRes.data.error.code, 'TICKET_PAYMENT_PENDING')
  })

  it('blocks Manage Check-in-only volunteer from creating participants', async () => {
    const volunteer = {
      id: 'usr-vol-checkin',
      full_name: 'Gate Volunteer',
      email: 'gate@terra.id',
      role: 'organizer',
      email_verified: true,
      is_suspended: false,
      subscription_plan: 'unsubscribed',
      subscription_status: 'unpaid'
    }
    store.users.push(volunteer)
    store.teamMembers.push({
      id: 'tm-gate-1',
      event_id: 'evt-1',
      user_id: volunteer.id,
      email: volunteer.email,
      name: volunteer.full_name,
      role: 'Staff',
      permissions: ['View Event', 'View Participants', 'Manage Check-in'],
      status: 'Active'
    })
    const volToken = signOAuthToken({ id: volunteer.id, email: volunteer.email, role: 'organizer' })

    const createParticipant = await request('/events/evt-1/participants', {
      method: 'POST',
      token: volToken,
      body: {
        full_name: 'Free Ticket Intruder',
        email: 'intruder@terra.id',
        phone: '08123456789'
      }
    })
    assert.equal(createParticipant.status, 403)
    assert.equal(createParticipant.data.error.code, 'FORBIDDEN_PERMISSION')
  })

  it('rejects OAuth open redirect userinfo bypasses like http://localhost:@attacker.com', () => {
    const resolved = resolveOAuthFrontendOrigin('http://localhost:@attacker.com')
    assert.equal(resolved, env.frontendUrl)
    const cleanLocal = resolveOAuthFrontendOrigin('http://localhost:5173')
    assert.equal(cleanLocal, 'http://localhost:5173')
  })

  it('rejects path traversal in DELETE /media', async () => {
    const traversal = await request('/media', {
      method: 'DELETE',
      token: 'demo-token-organizer',
      body: { bucket: 'terra-media', path: 'general/usr-organizer/../../other/file.png' }
    })
    assert.equal(traversal.status, 400)
    assert.equal(traversal.data.error.code, 'INVALID_PATH')
  })

  it('prevents customer self-cancellation of a Paid order and preserves finance income', async () => {
    const createRes = await request('/orders', {
      method: 'POST',
      token: 'demo-token-customer',
      body: {
        event_id: 'evt-1',
        ticket_type_id: 'tkt-vip-1',
        quantity: 1,
        attendee: {
          full_name: 'Audit Paid Buyer',
          email: 'customer@terra.id',
          phone: '08123456789'
        }
      }
    })
    assert.equal(createRes.status, 201)
    const orderId = createRes.data.data.order.id

    const verifyRes = await request(`/events/evt-1/orders/${orderId}/verify-payment`, {
      method: 'POST',
      token: 'demo-token-organizer'
    })
    assert.equal(verifyRes.status, 200)
    const incomeCountBefore = store.incomes.filter((i) => i.order_id === orderId).length

    const cancelRes = await request(`/orders/${orderId}/cancel`, {
      method: 'POST',
      token: 'demo-token-customer'
    })
    assert.equal(cancelRes.status, 409)
    assert.equal(cancelRes.data.error.code, 'ORDER_ALREADY_PAID')

    const persistedOrder = store.orders.find((o) => o.id === orderId)
    assert.equal(persistedOrder?.payment_status, 'Verified')
    assert.equal(store.incomes.filter((i) => i.order_id === orderId).length, incomeCountBefore)
  })

  it('ignores client-supplied midtrans_order_id in POST /payments/orders/:id/sync', async () => {
    const createRes = await request('/orders', {
      method: 'POST',
      token: 'demo-token-customer',
      body: {
        event_id: 'evt-1',
        ticket_type_id: 'tkt-vip-1',
        quantity: 1,
        attendee: {
          full_name: 'Audit Sync Buyer',
          email: 'customer@terra.id',
          phone: '08123456789'
        }
      }
    })
    assert.equal(createRes.status, 201)
    const orderId = createRes.data.data.order.id

    const syncRes = await request(`/payments/orders/${orderId}/sync`, {
      method: 'POST',
      token: 'demo-token-customer',
      body: { midtrans_order_id: 'ORD-HIJACKED-OTHER-SETTLED' }
    })
    assert.equal(syncRes.status, 200)
    assert.equal(syncRes.data.data.payment_state, 'pending')
    assert.equal(syncRes.data.data.order.payment_status, 'Pending')
    const order = store.orders.find((o) => o.id === orderId)
    assert.notEqual(order?.payment_metadata?.midtrans_order_id, 'ORD-HIJACKED-OTHER-SETTLED')
  })

  it('enforces billing idempotency and terminal state machine (Refunded cannot revive to Paid)', async () => {
    const pricingDb = await import('../src/repositories/pricing.db.js')
    const org = store.organizations.find((o) => o.id === 'org-1')
    assert.ok(org)
    const organizerUser = { id: org.owner_id || 'usr-organizer', email: 'organizer@terra.id', role: 'organizer' }
    const adminUser = { id: 'usr-admin', email: 'admin@terra.id', role: 'admin' }

    const { transaction } = await pricingDb.createOrReuseSubscriptionCheckout(organizerUser, {
      organization_id: 'org-1',
      force_new: true
    })
    const firstVerify = await pricingDb.adminVerifyBillingTransaction(transaction.id, adminUser, {
      status: 'Paid',
      admin_notes: 'First verify'
    })
    assert.equal(firstVerify.status, 'Paid')
    const firstExpiry = store.users.find((u) => u.id === organizerUser.id)?.subscription_expires_at
    assert.ok(firstExpiry)

    const secondVerify = await pricingDb.adminVerifyBillingTransaction(transaction.id, adminUser, {
      status: 'Paid',
      admin_notes: 'Duplicate verify'
    })
    assert.equal(secondVerify.status, 'Paid')
    assert.equal(store.users.find((u) => u.id === organizerUser.id)?.subscription_expires_at, firstExpiry)

    const refundRes = await pricingDb.adminVerifyBillingTransaction(transaction.id, adminUser, {
      status: 'Refunded',
      admin_notes: 'Refund after paid'
    })
    assert.equal(refundRes.status, 'Refunded')
    assert.notEqual(store.users.find((u) => u.id === organizerUser.id)?.subscription_expires_at, firstExpiry)

    await assert.rejects(
      () =>
        pricingDb.adminVerifyBillingTransaction(transaction.id, adminUser, {
          status: 'Paid',
          admin_notes: 'Attempt revive terminal billing tx'
        }),
      (err: any) => err?.code === 'BILLING_TERMINAL_STATE' && err?.statusCode === 409
    )
  })

  it('scopes accepted event team invite to Staff at org level and blocks permissions while Pending', async () => {
    const db = await import('../src/repositories/db.js')
    const inviter = store.users.find((u) => u.id === 'usr-organizer') || {
      id: 'usr-organizer',
      full_name: 'Organizer'
    }

    const siblingEvent = await db.createEvent(
      {
        organization_id: 'org-1',
        title: 'Audit Sibling Event',
        start_date: '2026-12-20T10:00:00.000Z',
        end_date: '2026-12-20T18:00:00.000Z'
      },
      inviter
    )

    const pendingUserId = 'usr-audit-pending-' + Date.now()
    const pendingEmail = `pending-${Date.now()}@terra.id`
    store.users.push({
      id: pendingUserId,
      email: pendingEmail,
      full_name: 'Audit Pending User',
      role: 'organizer',
      email_verified: true
    })
    const pendingInvite = await db.createTeamInvite(
      'evt-1',
      {
        name: 'Audit Pending User',
        email: pendingEmail,
        role: 'Admin',
        permissions: ['Manage Tickets']
      },
      inviter
    )
    const pendingPerms = await db.getUserEventPermissions(
      { id: pendingUserId, email: pendingEmail, role: 'organizer' },
      'evt-1'
    )
    assert.deepEqual(pendingPerms, [])

    const acceptedUserId = 'usr-audit-accepted-' + Date.now()
    const acceptedEmail = `accepted-${Date.now()}@terra.id`
    store.users.push({
      id: acceptedUserId,
      email: acceptedEmail,
      full_name: 'Audit Accepted User',
      role: 'organizer',
      email_verified: true
    })
    const acceptedInvite = await db.createTeamInvite(
      'evt-1',
      {
        name: 'Audit Accepted User',
        email: acceptedEmail,
        role: 'Admin',
        permissions: ['Manage Tickets']
      },
      inviter
    )
    await db.acceptTeamInvite(acceptedInvite.inviteToken, {
      id: acceptedUserId,
      email: acceptedEmail,
      full_name: 'Audit Accepted User',
      role: 'organizer'
    })

    const evt1Perms = await db.getUserEventPermissions(
      { id: acceptedUserId, email: acceptedEmail, role: 'organizer' },
      'evt-1'
    )
    assert.ok(evt1Perms.includes('Manage Tickets'))

    const siblingPerms = await db.getUserEventPermissions(
      { id: acceptedUserId, email: acceptedEmail, role: 'organizer' },
      siblingEvent.id
    )
    assert.deepEqual(siblingPerms, [])

    const org = store.organizations.find((o) => o.id === 'org-1')
    const orgMember = org?.members?.find((m) => m.user_id === acceptedUserId)
    assert.equal(orgMember?.role, 'Staff')
    assert.ok(pendingInvite.inviteToken)
  })

  it('creates separate Participant and Ticket attendee bindings when per-ticket attendees are submitted', async () => {
    const mismatchRes = await request('/orders', {
      method: 'POST',
      token: 'demo-token-customer',
      body: {
        event_id: 'evt-1',
        ticket_type_id: 'tkt-1',
        quantity: 2,
        attendees: [
          { full_name: 'Only One', email: 'one@terra.id', phone: '081234567890' }
        ]
      }
    })
    assert.equal(mismatchRes.status, 422)

    const createRes = await request('/orders', {
      method: 'POST',
      token: 'demo-token-customer',
      body: {
        event_id: 'evt-1',
        ticket_type_id: 'tkt-1',
        quantity: 2,
        attendees: [
          {
            full_name: 'Peserta Pertama',
            email: 'peserta1@terra.id',
            phone: '081111111111',
            registration_data: { institution: 'Teknik' }
          },
          {
            full_name: 'Peserta Kedua',
            email: 'peserta2@terra.id',
            phone: '082222222222',
            registration_data: { institution: 'Ekonomi' }
          }
        ]
      }
    })
    assert.equal(createRes.status, 201)
    assert.equal(createRes.data.data.tickets.length, 2)
    assert.equal(createRes.data.data.participants.length, 2)

    const tickets = createRes.data.data.tickets
    const participants = createRes.data.data.participants
    assert.equal(tickets[0].participant_name, 'Peserta Pertama')
    assert.equal(tickets[1].participant_name, 'Peserta Kedua')
    assert.equal(tickets[0].attendee_id, participants[0].id)
    assert.equal(tickets[1].attendee_id, participants[1].id)
    assert.notEqual(participants[0].id, participants[1].id)
    assert.equal(participants[1].registration_data.institution, 'Ekonomi')
  })

  it('records backend and client error tickets with redaction, tracks user history, and enforces admin-only access', async () => {
    // 1. Trigger a backend validation error as an authenticated customer with a sensitive password field
    const apiErrRes = await request('/auth/login', {
      method: 'POST',
      token: 'demo-token-customer',
      body: {
        email: 'invalid-email',
        password: 'SuperSecretPassword123!'
      }
    })
    assert.equal(apiErrRes.status, 422)
    assert.ok(apiErrRes.data.ticketCode?.startsWith('ERR-'))
    assert.equal(apiErrRes.data.error?.ticket_code, apiErrRes.data.ticketCode)

    // 2. Non-admin cannot access /admin/system-logs
    const forbiddenRes = await request('/admin/system-logs', {
      token: 'demo-token-customer'
    })
    assert.equal(forbiddenRes.status, 403)

    // 3. Report a frontend runtime error via POST /system-logs/client
    const clientErrRes = await request('/system-logs/client', {
      method: 'POST',
      token: 'demo-token-organizer',
      body: {
        severity: 'critical',
        error_code: 'VUE_RUNTIME_ERROR',
        message: 'Cannot read properties of undefined (reading slug)',
        path: '/dashboard/events/evt-1/profile',
        component: 'EventProfilePage',
        stack: 'TypeError: Cannot read properties of undefined\n    at EventProfilePage.vue:210'
      }
    })
    assert.equal(clientErrRes.status, 201)
    assert.ok(clientErrRes.data.data?.ticket_code?.startsWith('CLI-'))

    // 4. Superadmin searches by Ticket Code and inspects full details + redaction
    const listRes = await request(`/admin/system-logs?q=${encodeURIComponent(apiErrRes.data.ticketCode)}`, {
      token: 'demo-token-admin'
    })
    assert.equal(listRes.status, 200)
    assert.equal(listRes.data.data.items.length, 1)
    const found = listRes.data.data.items[0]
    assert.equal(found.ticket_code, apiErrRes.data.ticketCode)
    assert.equal(found.context?.body?.password, '[REDACTED]')

    const detailRes = await request(`/admin/system-logs/${encodeURIComponent(apiErrRes.data.ticketCode)}`, {
      token: 'demo-token-admin'
    })
    assert.equal(detailRes.status, 200)
    assert.equal(detailRes.data.data.log.ticket_code, apiErrRes.data.ticketCode)
    assert.ok(Array.isArray(detailRes.data.data.recent_user_logs))

    // 5. Superadmin resolves the ticket with admin notes
    const patchRes = await request(`/admin/system-logs/${encodeURIComponent(found.id)}`, {
      method: 'PATCH',
      token: 'demo-token-admin',
      body: {
        status: 'resolved',
        admin_notes: 'User salah input format email saat login.'
      }
    })
    assert.equal(patchRes.status, 200)
    assert.equal(patchRes.data.data.status, 'resolved')
    assert.equal(patchRes.data.data.admin_notes, 'User salah input format email saat login.')
    assert.ok(patchRes.data.data.resolved_at)
  })

  it('applies configurable ticketing platform admin fee %, snapshots orders, and separates organizer finance income', async () => {
    const { computeMidtransSignature } = await import('../src/services/payment.service.js')
    const prevKey = env.midtransServerKey
    env.midtransServerKey = 'SB-Mid-server-TERRA-TEST-SECRET'

    try {
      // 1. Free ticket keeps Rp 0 fee & Rp 0 total
      const freeOrderRes = await request('/orders', {
        method: 'POST',
        token: 'demo-token-customer',
        body: {
          event_id: 'evt-1',
          ticket_type_id: 'tkt-1',
          quantity: 1,
          attendee: { full_name: 'Peserta Gratis', email: 'gratis@terra.id', phone: '081234567890' }
        }
      })
      assert.equal(freeOrderRes.status, 201)
      assert.equal(freeOrderRes.data.data.order.subtotal, 0)
      assert.equal(freeOrderRes.data.data.order.platform_fee, 0)
      assert.equal(freeOrderRes.data.data.order.total, 0)

      // 2. Paid ticket uses default 5% fee (250000 -> fee 12500 -> total 262500)
      const firstPaidRes = await request('/orders', {
        method: 'POST',
        token: 'demo-token-customer',
        body: {
          event_id: 'evt-1',
          ticket_type_id: 'tkt-vip-1',
          quantity: 1,
          attendee: { full_name: 'Pembeli Pertama', email: 'vip1@terra.id', phone: '081234567891' }
        }
      })
      assert.equal(firstPaidRes.status, 201)
      const firstOrder = firstPaidRes.data.data.order
      assert.equal(firstOrder.subtotal, 250000)
      assert.equal(firstOrder.platform_fee_percent, 5)
      assert.equal(firstOrder.platform_fee, 12500)
      assert.equal(firstOrder.total, 262500)

      // 3. Non-admin blocked (403) and out-of-range fee rejected (422)
      const forbiddenFeeRes = await request('/admin/pricing/platform-fee', {
        method: 'PATCH',
        token: 'demo-token-organizer',
        body: { ticketing_admin_fee_percent: 10 }
      })
      assert.equal(forbiddenFeeRes.status, 403)

      const invalidFeeRes = await request('/admin/pricing/platform-fee', {
        method: 'PATCH',
        token: 'demo-token-admin',
        body: { ticketing_admin_fee_percent: 60 }
      })
      assert.equal(invalidFeeRes.status, 422)

      // 4. Superadmin updates fee to 2.5%
      const updateFeeRes = await request('/admin/pricing/platform-fee', {
        method: 'PATCH',
        token: 'demo-token-admin',
        body: { ticketing_admin_fee_percent: 2.5 }
      })
      assert.equal(updateFeeRes.status, 200)
      assert.equal(updateFeeRes.data.data.ticketing_admin_fee_percent, 2.5)

      // Public event & catalog reflect new 2.5%
      const pubRes = await request('/marketplace/events/evt-1')
      assert.equal(pubRes.status, 200)
      assert.equal(pubRes.data.data.platform_fee_percent, 2.5)

      // 5. Subsequent paid order snapshots 2.5% (6250 -> total 256250), first order stays 262500
      const secondPaidRes = await request('/orders', {
        method: 'POST',
        token: 'demo-token-customer',
        body: {
          event_id: 'evt-1',
          ticket_type_id: 'tkt-vip-1',
          quantity: 1,
          attendee: { full_name: 'Pembeli Kedua', email: 'vip2@terra.id', phone: '081234567892' }
        }
      })
      assert.equal(secondPaidRes.status, 201)
      const secondOrder = secondPaidRes.data.data.order
      assert.equal(secondOrder.subtotal, 250000)
      assert.equal(secondOrder.platform_fee_percent, 2.5)
      assert.equal(secondOrder.platform_fee, 6250)
      assert.equal(secondOrder.total, 256250)
      assert.equal(firstOrder.total, 262500)

      // 6. Settle first order via webhook -> Organizer finance gets subtotal (250000) and Admin stats track fee (12500)
      const grossStr = `${Number(firstOrder.total)}.00`
      const sig = computeMidtransSignature({
        orderId: firstOrder.order_number,
        statusCode: '200',
        grossAmount: grossStr,
        serverKey: env.midtransServerKey
      })
      const settleRes = await request('/payments/midtrans/webhook', {
        method: 'POST',
        body: {
          order_id: firstOrder.order_number,
          status_code: '200',
          gross_amount: grossStr,
          transaction_status: 'settlement',
          payment_type: 'qris',
          transaction_id: `mid-tx-fee-${Date.now()}`,
          signature_key: sig
        }
      })
      assert.equal(settleRes.status, 200)

      const settledIncome = store.incomes.find((i) => String(i.description || '').includes(firstOrder.order_number))
      assert.ok(settledIncome)
      assert.equal(settledIncome.amount, 250000)

      const overviewRes = await request('/admin/pricing/overview', { token: 'demo-token-admin' })
      assert.equal(overviewRes.status, 200)
      assert.equal(overviewRes.data.data.platform_fee_config.ticketing_admin_fee_percent, 2.5)
      assert.ok(overviewRes.data.data.stats.total_platform_fee_idr >= 12500)
      assert.ok(Array.isArray(overviewRes.data.data.platform_fee_by_event))
      assert.ok(overviewRes.data.data.platform_fee_by_event.some((e: any) => e.total_platform_fee_idr >= 12500))
      assert.ok(Array.isArray(overviewRes.data.data.platform_fee_transactions))
      const feeTx = overviewRes.data.data.platform_fee_transactions.find((t: any) => t.order_number === firstOrder.order_number)
      assert.ok(feeTx)
      assert.equal(feeTx.platform_fee, 12500)
      assert.ok(feeTx.user_email)
    } finally {
      env.midtransServerKey = prevKey
      await request('/admin/pricing/platform-fee', {
        method: 'PATCH',
        token: 'demo-token-admin',
        body: { ticketing_admin_fee_percent: 5 }
      }).catch(() => {})
    }
  })
})

describe('Admin Console Full CRUD', () => {
  it('supports CRUD operations and safety guards across Users, Orgs, Categories, Events, Pricing, Reports, Orders, and System Logs', async () => {
    const adminToken = 'demo-token-admin'

    // 1. Users CRUD + self-delete guard
    const createUserRes = await request('/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        full_name: 'Peserta CRUD Test',
        email: 'crud-customer@terra.id',
        phone: '081234500001',
        password: 'Password123!',
        role: 'customer'
      }
    })
    assert.equal(createUserRes.status, 201)
    const createdUserId = createUserRes.data.data.user.id
    assert.ok(createdUserId)

    const updateUserRes = await request(`/admin/users/${createdUserId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { full_name: 'Peserta CRUD Updated', is_suspended: true }
    })
    assert.equal(updateUserRes.status, 200)
    assert.equal(updateUserRes.data.data.full_name, 'Peserta CRUD Updated')
    assert.equal(updateUserRes.data.data.is_suspended, true)

    const deleteUserRes = await request(`/admin/users/${createdUserId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteUserRes.status, 200)

    const meRes = await request('/auth/me', { token: adminToken })
    const adminSelfId = meRes.data?.data?.id || store.users.find((u) => u.role === 'admin')?.id
    const selfDeleteRes = await request(`/admin/users/${adminSelfId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(selfDeleteRes.status, 400)

    // 2. Organizations & Categories CRUD
    const createOrgRes = await request('/admin/organizations', {
      method: 'POST',
      token: adminToken,
      body: {
        name: 'Himpunan CRUD Test',
        email: 'org-crud@terra.id',
        verification_status: 'verified'
      }
    })
    assert.equal(createOrgRes.status, 201)
    const orgId = createOrgRes.data.data.id

    const patchOrgRes = await request(`/admin/organizations/${orgId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { name: 'Himpunan CRUD Edited' }
    })
    assert.equal(patchOrgRes.status, 200)
    assert.equal(patchOrgRes.data.data.name, 'Himpunan CRUD Edited')

    const deleteOrgRes = await request(`/admin/organizations/${orgId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteOrgRes.status, 200)

    const createCatRes = await request('/admin/categories', {
      method: 'POST',
      token: adminToken,
      body: { name: 'Workshop CRUD', slug: 'workshop-crud', icon: 'sparkles' }
    })
    assert.equal(createCatRes.status, 201)
    const catId = createCatRes.data.data.id

    const patchCatRes = await request(`/admin/categories/${catId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { name: 'Workshop CRUD Edited' }
    })
    assert.equal(patchCatRes.status, 200)
    assert.equal(patchCatRes.data.data.name, 'Workshop CRUD Edited')

    const deleteCatRes = await request(`/admin/categories/${catId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteCatRes.status, 200)

    // 3. Events CRUD + Unpublish
    const baseOrgId = store.organizations[0]?.id
    const baseCatId = store.categories[0]?.id
    assert.ok(baseOrgId)
    const createEventRes = await request('/admin/events', {
      method: 'POST',
      token: adminToken,
      body: {
        organization_id: baseOrgId,
        category_id: baseCatId,
        title: 'Event CRUD Test 2026',
        location_type: 'offline',
        location_name: 'Auditorium Utama',
        start_at: '2026-12-20T09:00:00+07:00',
        end_at: '2026-12-20T17:00:00+07:00',
        capacity: 300,
        publication_status: 'Published'
      }
    })
    assert.equal(createEventRes.status, 201)
    const eventId = createEventRes.data.data.id
    assert.equal(createEventRes.data.data.publication_status, 'Published')

    const patchEventRes = await request(`/admin/events/${eventId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { title: 'Event CRUD Updated 2026' }
    })
    assert.equal(patchEventRes.status, 200)
    assert.equal(patchEventRes.data.data.title, 'Event CRUD Updated 2026')

    const unpublishRes = await request(`/admin/events/${eventId}/unpublish`, {
      method: 'POST',
      token: adminToken
    })
    assert.equal(unpublishRes.status, 200)
    assert.equal(unpublishRes.data.data.publication_status, 'Unpublished')

    const publishRes = await request(`/admin/events/${eventId}/publish`, {
      method: 'POST',
      token: adminToken
    })
    assert.equal(publishRes.status, 200)
    assert.equal(publishRes.data.data.publication_status, 'Published')
    assert.equal(publishRes.data.data.status, 'Published')
    assert.ok(publishRes.data.data.published_at)

    const mktAfterPublish = await request('/marketplace/events?q=Event+CRUD+Updated+2026')
    assert.equal(mktAfterPublish.status, 200)
    assert.ok(mktAfterPublish.data.data.some((e: any) => e.id === eventId))

    const deleteEventRes = await request(`/admin/events/${eventId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteEventRes.status, 200)

    // 4. Plans, Promos, Bundles, and Billing Transactions CRUD
    const createPlanRes = await request('/admin/pricing/plans', {
      method: 'POST',
      token: adminToken,
      body: { code: 'vip_test_plan', name: 'VIP Test Plan', price_idr: 99000 }
    })
    assert.equal(createPlanRes.status, 201)

    const deletePlanRes = await request('/admin/pricing/plans/vip_test_plan', {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deletePlanRes.status, 200)

    const deleteDefaultPlanRes = await request('/admin/pricing/plans/monthly_50k', {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteDefaultPlanRes.status, 400)

    const createPromoRes = await request('/admin/pricing/promos', {
      method: 'POST',
      token: adminToken,
      body: {
        code: 'CRUDPROMO20',
        name: 'Promo CRUD Test',
        promo_type: 'promo',
        discount_type: 'percent',
        discount_value: 20
      }
    })
    assert.equal(createPromoRes.status, 201)
    const promoId = createPromoRes.data.data.id

    const patchPromoRes = await request(`/admin/pricing/promos/${promoId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { discount_value: 35, is_active: false }
    })
    assert.equal(patchPromoRes.status, 200)
    assert.equal(patchPromoRes.data.data.discount_value, 35)

    const deletePromoRes = await request(`/admin/pricing/promos/${promoId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deletePromoRes.status, 200)

    const createBundleRes = await request('/admin/pricing/bundles', {
      method: 'POST',
      token: adminToken,
      body: {
        code: 'bundle-crud-3',
        name: 'Bundle CRUD 3x',
        plan_code: 'pro',
        event_quota: 3,
        bundle_price_idr: 150000
      }
    })
    assert.equal(createBundleRes.status, 201)
    const bundleId = createBundleRes.data.data.id

    const patchBundleRes = await request(`/admin/pricing/bundles/${bundleId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { bundle_price_idr: 175000 }
    })
    assert.equal(patchBundleRes.status, 200)
    assert.equal(patchBundleRes.data.data.bundle_price_idr, 175000)

    const deleteBundleRes = await request(`/admin/pricing/bundles/${bundleId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteBundleRes.status, 200)

    const createTxRes = await request('/admin/billing/transactions', {
      method: 'POST',
      token: adminToken,
      body: {
        organization_id: baseOrgId,
        plan_code: 'monthly_50k',
        plan_name: 'TERRA Studio Subscribe',
        final_amount_idr: 50000,
        status: 'Paid',
        admin_notes: 'Manual billing CRUD test'
      }
    })
    assert.equal(createTxRes.status, 201)
    const txId = createTxRes.data.data.id

    const deleteTxRes = await request(`/admin/billing/transactions/${txId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteTxRes.status, 200)

    // 5. Reports & Global Orders CRUD
    const targetEvent = store.events.find((e) => !e.deleted_at)
    assert.ok(targetEvent)
    const createReportRes = await request('/admin/reports', {
      method: 'POST',
      token: adminToken,
      body: {
        event_id: targetEvent.id,
        reason: 'Indikasi Duplikat',
        description: 'Dibuat via test CRUD admin',
        status: 'open'
      }
    })
    assert.equal(createReportRes.status, 201)
    const reportId = createReportRes.data.data.id

    const patchReportRes = await request(`/admin/reports/${reportId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'resolved' }
    })
    assert.equal(patchReportRes.status, 200)
    assert.equal(patchReportRes.data.data.status, 'resolved')

    const deleteReportRes = await request(`/admin/reports/${reportId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteReportRes.status, 200)

    const targetTicket =
      store.ticketTypes.find((t) => t.event_id === targetEvent.id && Number(t.price) > 0 && Number(t.quantity) - Number(t.sold_quantity || 0) > 1) ||
      store.ticketTypes.find((t) => Number(t.price) > 0 && Number(t.quantity) - Number(t.sold_quantity || 0) > 1) ||
      store.ticketTypes[0]
    assert.ok(targetTicket)
    const createOrderRes = await request('/admin/orders', {
      method: 'POST',
      token: adminToken,
      body: {
        event_id: targetTicket.event_id,
        ticket_type_id: targetTicket.id,
        quantity: 1,
        attendee: {
          full_name: 'Pembeli Admin CRUD',
          email: 'buyer-admin-crud@terra.id',
          phone: '081234560009'
        },
        mark_paid: false
      }
    })
    assert.equal(createOrderRes.status, 201)
    const orderId = createOrderRes.data.data.id

    const markPaidOrderRes = await request(`/admin/orders/${orderId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { action: 'mark_paid' }
    })
    assert.equal(markPaidOrderRes.status, 200)
    assert.ok(['Paid', 'Verified'].includes(markPaidOrderRes.data.data.payment_status))
    assert.equal(markPaidOrderRes.data.data.order_status, 'Confirmed')

    // Paid orders cannot be "cancelled" — must use refund
    const cancelPaidRes = await request(`/admin/orders/${orderId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { action: 'cancel', payment_notes: 'Test cancel paid' }
    })
    assert.equal(cancelPaidRes.status, 409)

    const refundOrderRes = await request(`/admin/orders/${orderId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { action: 'refund', payment_notes: 'Test refund' }
    })
    assert.equal(refundOrderRes.status, 200)
    assert.equal(refundOrderRes.data.data.order_status, 'Cancelled')
    assert.equal(refundOrderRes.data.data.payment_status, 'Refunded')

    const deleteOrderRes = await request(`/admin/orders/${orderId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteOrderRes.status, 200)

    // Pending order can be cancelled
    const createPendingRes = await request('/admin/orders', {
      method: 'POST',
      token: adminToken,
      body: {
        event_id: targetTicket.event_id,
        ticket_type_id: targetTicket.id,
        quantity: 1,
        attendee: {
          full_name: 'Pembeli Pending CRUD',
          email: 'pending-admin-crud@terra.id',
          phone: '081234560010'
        },
        mark_paid: false
      }
    })
    assert.equal(createPendingRes.status, 201)
    const pendingOrderId = createPendingRes.data.data.id

    const cancelOrderRes = await request(`/admin/orders/${pendingOrderId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { action: 'cancel', payment_notes: 'Test cancel' }
    })
    assert.equal(cancelOrderRes.status, 200)
    assert.equal(cancelOrderRes.data.data.order_status, 'Cancelled')

    const deletePendingRes = await request(`/admin/orders/${pendingOrderId}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deletePendingRes.status, 200)

    // 6. System Error Logs CRUD + Purge
    const createLogRes = await request('/admin/system-logs', {
      method: 'POST',
      token: adminToken,
      body: {
        severity: 'warning',
        source: 'backend',
        path: '/api/v1/admin/test-crud',
        error_code: 'CRUD_TEST_LOG',
        message: 'Manual incident for purge test'
      }
    })
    assert.equal(createLogRes.status, 201)
    const logId1 = createLogRes.data.data.id

    const resolveLogRes = await request(`/admin/system-logs/${logId1}`, {
      method: 'PATCH',
      token: adminToken,
      body: { status: 'resolved' }
    })
    assert.equal(resolveLogRes.status, 200)

    const purgeRes = await request('/admin/system-logs/purge-resolved', {
      method: 'POST',
      token: adminToken
    })
    assert.equal(purgeRes.status, 200)
    assert.ok(purgeRes.data.data.deleted_count >= 1)

    const createLog2Res = await request('/admin/system-logs', {
      method: 'POST',
      token: adminToken,
      body: {
        severity: 'error',
        source: 'frontend',
        path: '/checkout/test',
        error_code: 'CRUD_DELETE_LOG',
        message: 'Manual incident for single delete test'
      }
    })
    assert.equal(createLog2Res.status, 201)
    const logId2 = createLog2Res.data.data.id

    const deleteLogRes = await request(`/admin/system-logs/${logId2}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(deleteLogRes.status, 200)
  })
})

describe('Edge Cache Headers for Public Marketplace', () => {
  it('sets s-maxage Cache-Control headers on public marketplace GET endpoints', async () => {
    const evtsRes = await fetch(`${baseUrl}/marketplace/events`)
    assert.equal(evtsRes.status, 200)
    assert.match(String(evtsRes.headers.get('cache-control') || ''), /s-maxage=30/)

    const catRes = await fetch(`${baseUrl}/marketplace/categories`)
    assert.equal(catRes.status, 200)
    assert.match(String(catRes.headers.get('cache-control') || ''), /s-maxage=120/)
  })
})

describe('Marketplace Deep Search (City Aliases & Artists/Speakers)', () => {
  it('finds events by Indonesian city aliases even without city keyword in venue, and by artist/speaker name', async () => {
    const adminToken = 'demo-token-admin'
    const baseOrgId = store.organizations[0]?.id
    assert.ok(baseOrgId)

    const createRes = await request('/admin/events', {
      method: 'POST',
      token: adminToken,
      body: {
        organization_id: baseOrgId,
        title: 'Malam Budaya Nusantara 2026',
        description: 'Pentas musik dan kolaborasi seni mahasiswa.',
        location_type: 'offline',
        location_name: 'Auditorium Kampus UST',
        address: 'Jl. Batikan, Umbulharjo',
        start_at: '2026-12-28T18:00:00+07:00',
        end_at: '2026-12-28T22:00:00+07:00',
        capacity: 500,
        publication_status: 'Published'
      }
    })
    assert.equal(createRes.status, 201)
    const createdId = createRes.data.data.id

    // Add guest star artist inside speakers JSON
    const patchRes = await request(`/admin/events/${createdId}`, {
      method: 'PATCH',
      token: adminToken,
      body: {
        speakers: [
          {
            id: 'sp-artist-1',
            name: 'Nadin Amizah',
            type: 'Guest Star',
            role_title: 'Soloist',
            topic: 'Special Acoustic Set'
          }
        ]
      }
    })
    assert.equal(patchRes.status, 200)

    // 1. Search "jogja" & "event di jogja" & location="jogja" matches Umbulharjo/UST without literal "jogja"
    const jogjaRes = await request('/marketplace/events?q=jogja')
    assert.equal(jogjaRes.status, 200)
    assert.ok(jogjaRes.data.data.some((e: any) => e.id === createdId))

    const naturalRes = await request(`/marketplace/events?q=${encodeURIComponent('event di jogja')}`)
    assert.equal(naturalRes.status, 200)
    assert.ok(naturalRes.data.data.some((e: any) => e.id === createdId))

    const locRes = await request('/marketplace/events?location=jogja')
    assert.equal(locRes.status, 200)
    assert.ok(locRes.data.data.some((e: any) => e.id === createdId))

    // 2. Search artist/guest star name in both /marketplace/events and /marketplace/search
    const artistRes = await request(`/marketplace/events?q=${encodeURIComponent('Nadin Amizah')}`)
    assert.equal(artistRes.status, 200)
    assert.ok(artistRes.data.data.some((e: any) => e.id === createdId))

    const quickSearchRes = await request(`/marketplace/search?q=${encodeURIComponent('Nadin')}`)
    assert.equal(quickSearchRes.status, 200)
    assert.ok(quickSearchRes.data.data.some((e: any) => e.id === createdId))

    // 3. Combined q + location does not drop either filter
    const comboRes = await request('/marketplace/events?q=Nadin&location=jogja')
    assert.equal(comboRes.status, 200)
    assert.ok(comboRes.data.data.some((e: any) => e.id === createdId))

    // 4. Searching "gratis" returns free-ticket events
    const gratisRes = await request('/marketplace/events?q=gratis')
    assert.equal(gratisRes.status, 200)
    assert.ok(gratisRes.data.data.length >= 1)
  })
})
