import { Router } from 'express'
import { checkSupabaseHealth } from '../config/supabase.js'
import { checkDatabaseHealth } from '../config/prisma.js'
import { env } from '../config/env.js'
import { getEmailConfigStatus } from '../services/email.service.js'
import { getStorageConfigStatus } from '../services/storage.service.js'
import { getPaymentConfigStatus } from '../services/payment.service.js'
import authRoutes from './auth.routes.js'
import organizationsRoutes from './organizations.routes.js'
import eventsRoutes from './events.routes.js'
import tasksRoutes from './tasks.routes.js'
import ticketingRoutes from './ticketing.routes.js'
import participantsRoutes from './participants.routes.js'
import operationsRoutes from './operations.routes.js'
import marketplaceRoutes from './marketplace.routes.js'
import adminRoutes from './admin.routes.js'
import mediaRoutes from './media.routes.js'
import pricingRoutes from './pricing.routes.js'
import paymentRoutes from './payment.routes.js'
import seoRoutes from './seo.routes.js'
import systemLogsRoutes from './system-logs.routes.js'

const router = Router()

router.get('/health', async (_req, res) => {
  const [database, supabase] = await Promise.all([checkDatabaseHealth(), checkSupabaseHealth()])
  const isProd = env.nodeEnv === 'production'
  res.json({
    success: true,
    message: 'TERRA API v1 is healthy',
    version: '1.1.0',
    ...(isProd ? {} : { environment: env.nodeEnv }),
    database: isProd
      ? { orm: database.orm, configured: database.configured, connected: database.connected, mode: database.mode }
      : database,
    supabase: isProd
      ? { configured: supabase.configured, connected: supabase.connected, mode: supabase.mode }
      : supabase,
    ...(isProd
      ? {}
      : {
          storage: getStorageConfigStatus(),
          email: getEmailConfigStatus(),
          payment: getPaymentConfigStatus()
        }),
    timestamp: new Date().toISOString()
  })
})

router.use(authRoutes)
router.use(organizationsRoutes)
router.use(pricingRoutes)
router.use(eventsRoutes)
router.use(tasksRoutes)
router.use(ticketingRoutes)
router.use(participantsRoutes)
router.use(operationsRoutes)
router.use(marketplaceRoutes)
router.use(adminRoutes)
router.use(mediaRoutes)
router.use(paymentRoutes)
router.use(seoRoutes)
router.use(systemLogsRoutes)

export default router
