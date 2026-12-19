import type { Prisma } from '../generated/prisma/client.js'
import { setTimeout as delay } from 'node:timers/promises'
import { type CheckoutSnapshot, invalidateOpen, processing, stripeOptions, withBookingLock } from './checkoutGuard.js'
import { createHash, randomUUID } from 'node:crypto'
import type Stripe from 'stripe'

import { AppError } from '../lib/errors.js'
import { formatMoney } from '../lib/money.js'
import { prisma } from '../lib/prisma.js'
import { getStripe } from '../lib/stripe.js'
import BookingRepository from '../repositories/bookingRepository.js'
import QuotationRepository from '../repositories/quotationRepository.js'
import UserRepository from '../repositories/userRepository.js'
import PaymentService from './paymentService.js'

function hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex')
}

function clientOrigin() {
    return (process.env.CLIENT_ORIGIN ?? 'http://localhost:5173').replace(/\/$/, '')
}

/** Checkout allows payment after a successful view; do not re-apply maxViews. */
function assertSharePayable(share: {
    revokedAt: Date | null
    expiresAt: Date
    quotation: { deletedAt: Date | null } | null
}) {
    if (!share.quotation || share.quotation.deletedAt) {
        throw new AppError(404, 'NOT_FOUND', 'Share link not found')
    }
    if (share.revokedAt) throw new AppError(410, 'SHARE_REVOKED', 'This share link was revoked')
    if (share.expiresAt.getTime() < Date.now()) {
        throw new AppError(410, 'SHARE_EXPIRED', 'This share link has expired')
    }
}

function paymentIntentId(session: Stripe.Checkout.Session): string | null {
    const pi = session.payment_intent
    if (!pi) return null
    return typeof pi === 'string' ? pi : pi.id
}

class StripeCheckoutService {
    async createShareCheckoutSession(authUserId: string, token: string) {
        const user = await UserRepository.findById(authUserId)
        if (!user) throw new AppError(401, 'UNAUTHORIZED', 'User not bootstrapped')

        // Claim any newer unregistered quotations issued to this email since the last bootstrap.
        if (user.role === 'CUSTOMER' && user.email) {
            await QuotationRepository.claimByEmail(authUserId, user.email)
        }

        const share = await QuotationRepository.findShareByTokenHash(hashToken(token))
        if (!share) throw new AppError(404, 'NOT_FOUND', 'Share link not found')
        assertSharePayable(share)

        const quote = share.quotation
        if (quote.customerUserId !== authUserId) {
            throw new AppError(
                403,
                'FORBIDDEN',
                'Sign in with the account this quotation was issued to in order to pay',
            )
        }

        const booking = quote.booking
        if (!booking) {
            throw new AppError(
                400,
                'NOT_PAYABLE',
                'Online payment is not available for this quotation yet',
            )
        }
        const origin = clientOrigin()
        const returnToken = encodeURIComponent(token)
        const preferredCurrency = user.preferredCurrency === 'PHP' ? 'PHP' : 'USD'
        const bookingCurrency = booking.currency.toUpperCase()
        // Adaptive Pricing keeps the ledger in USD and lets Stripe present a local currency (e.g. PHP).
        const enableAdaptivePricing = preferredCurrency === 'PHP' && bookingCurrency === 'USD'

        const bookingId = booking.id
        const prepare = (remainingCents: number, returnId: string, expiresAt: Date): Stripe.Checkout.SessionCreateParams => ({
            expires_at: Math.floor(expiresAt.getTime() / 1000),
            mode: 'payment',
            client_reference_id: booking.id,
            customer_email: user.email ?? undefined,
            line_items: [
                {
                    quantity: 1,
                    price_data: {
                        currency: booking.currency.toLowerCase(),
                        unit_amount: remainingCents,
                        product_data: {
                            name: booking.title,
                            description: quote.number ? `Quotation ${quote.number}` : undefined,
                        },
                    },
                },
            ],
            adaptive_pricing: { enabled: enableAdaptivePricing },
            metadata: {
                bookingId: booking.id,
                customerUserId: authUserId,
                quotationId: quote.id,
                shareId: share.id,
                preferredCurrency,
                returnId,
            },
            success_url: `${origin}/payments/complete?session_id={CHECKOUT_SESSION_ID}&token=${returnToken}`,
            cancel_url: `${origin}/payments/complete?cancel_id=${returnId}&token=${returnToken}`,
        })

        // Commit a reservation before the network call. Never persist the raw share token.
        const decision = await withBookingLock(bookingId, async (db, snapshot) => {
            const live = await db.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { quotation: true } })
            if (live.quotation?.customerUserId !== authUserId) throw new AppError(403, 'FORBIDDEN', 'Quotation owner changed')
            const open = await this.reconcile(db, snapshot, bookingId)
            if (live.status === 'CANCELLED') return { error: new AppError(400, 'BOOKING_CANCELLED', 'This booking was cancelled') }
            const balance = live.totalCents - await BookingRepository.sumActivePayments(bookingId, db)
            if (balance <= 0) return { error: new AppError(400, 'ALREADY_PAID', 'This booking has no remaining balance') }
            if (open.processing) return { error: processing() }
            if (live.currency !== booking.currency || live.quotationId !== quote.id ||
                (live.customerUserId && live.customerUserId !== authUserId)) throw processing()
            if (open.session) return { session: open.session, balance }
            const pending = await db.stripeCheckout.findFirst({ where: { bookingId, state: 'OPEN', requestHash: { not: null } } })
            if (pending?.expiresAt) {
                const params = prepare(balance, pending.returnId, pending.expiresAt)
                if (pending.requestHash === hashToken(JSON.stringify(params)) && pending.expiresAt.getTime() > Date.now() + 1810000) {
                    return { params, balance, returnId: pending.returnId }
                }
                await invalidateOpen(db, snapshot, bookingId)
            }
            const returnId = randomUUID()
            const expiresAt = new Date(Date.now() + 3600000)
            const params = prepare(balance, returnId, expiresAt)
            await db.stripeCheckout.create({ data: {
                sessionId: returnId, returnId, customerUserId: authUserId, bookingId,
                quotationId: quote.id, shareId: share.id, currency: bookingCurrency,
                amountCents: balance, expiresAt, requestHash: hashToken(JSON.stringify(params)),
            } })
            return { params, balance, returnId }
        })
        if (decision.error) throw decision.error
        const { balance, params, returnId } = decision
        const session = decision.session ?? await this.publish(bookingId, returnId!, params!, async (db, created) => {
            const row = await db.stripeCheckout.findUniqueOrThrow({ where: { returnId } })
            const live = await db.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { quotation: true } })
            if (live.quotationId !== quote.id || live.quotation?.customerUserId !== authUserId ||
                (live.customerUserId && live.customerUserId !== authUserId)) throw processing()
            if (row.state !== 'OPEN' || live.status === 'CANCELLED' || live.currency !== booking.currency ||
                live.totalCents - await BookingRepository.sumActivePayments(bookingId, db) !== balance ||
                await db.stripeCheckout.findFirst({ where: { bookingId, state: 'PROCESSING' } })) throw processing()
            if (!row.requestHash) {
                if (row.sessionId !== created.id) throw processing()
            } else {
                await db.stripeCheckout.update({ where: { returnId }, data: {
                    sessionId: created.id, requestHash: null, creatingUntil: null,
                } })
            }
            return created
        })
        if (!session.url || session.status !== 'open' || session.expires_at * 1000 <= Date.now()) throw processing()
        return { url: session.url, sessionId: session.id, amountCents: balance,
            amount: formatMoney(balance, booking.currency), currency: booking.currency }
    }

    // A short, crash-recoverable lease coalesces concurrent creates across processes.
    // Stripe's stable idempotency key also covers lost responses and lease expiry.
    private async publish(bookingId: string, returnId: string, params: Stripe.Checkout.SessionCreateParams,
        commit: (db: Prisma.TransactionClient, created: Stripe.Checkout.Session) => Promise<Stripe.Checkout.Session>) {
        const sessions = getStripe().checkout.sessions
        for (let i = 0; i < 80; i++) {
            const creatingUntil = new Date(Date.now() + 10000)
            const claim = await prisma.stripeCheckout.updateMany({
                where: { returnId, state: 'OPEN', requestHash: { not: null },
                    OR: [{ creatingUntil: null }, { creatingUntil: { lt: new Date() } }] },
                data: { creatingUntil },
            })
            if (!claim.count) {
                const row = await prisma.stripeCheckout.findUniqueOrThrow({ where: { returnId } })
                if (row.state !== 'OPEN') throw processing()
                if (!row.requestHash) {
                    const current = await sessions.retrieve(row.sessionId, {}, stripeOptions)
                    return withBookingLock(bookingId, db => commit(db, current))
                }
                await delay(100)
                continue
            }
            try {
                const created = await sessions.create(params, { ...stripeOptions, idempotencyKey: returnId })
                return await withBookingLock(bookingId, db => commit(db, created))
            } catch (error) {
                await prisma.stripeCheckout.updateMany({ where: { returnId, creatingUntil }, data: { creatingUntil: null } })
                if (error instanceof AppError) throw error
                throw new AppError(503, 'STRIPE_ERROR', 'Could not confirm checkout. Please retry.')
            }
        }
        throw processing()
    }

    private async reconcile(db: Prisma.TransactionClient, snapshot: CheckoutSnapshot, bookingId: string) {
        const booking = await db.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { quotation: true } })
        await db.stripeCheckout.updateMany({
            where: { bookingId, state: 'OPEN', requestHash: { not: null }, expiresAt: { lte: new Date() } },
            data: { state: 'EXPIRED' },
        })
        const attempts = await db.stripeCheckout.findMany({
            where: { bookingId, state: { in: ['OPEN', 'PROCESSING'] }, requestHash: null },
            orderBy: { sessionId: 'asc' },
        })
        let session: Stripe.Checkout.Session | undefined
        let processingPayment = false
        let activeIntentSession: string | undefined
        for (const row of attempts) {
            const current = snapshot.read(row.sessionId)
            if (!row.expiresAt && current.expires_at) {
                await db.stripeCheckout.update({ where: { sessionId: row.sessionId },
                    data: { expiresAt: new Date(current.expires_at * 1000) } })
            }
            if (current.status === 'open' && row.state === 'OPEN') {
                const intent = current.payment_intent
                if (intent && typeof intent !== 'string' && ['processing','succeeded','requires_capture'].includes(intent.status)) {
                    activeIntentSession = current.id
                    processingPayment = true
                    continue
                }
                if (!session && current.amount_total === row.amountCents && current.url && current.expires_at * 1000 > Date.now() &&
                    row.currency === booking.currency.toUpperCase() && row.quotationId === booking.quotationId &&
                    row.customerUserId === booking.quotation?.customerUserId &&
                    (!booking.customerUserId || booking.customerUserId === row.customerUserId)) session = current
                continue
            }
            const pi = current.payment_intent
            const failed = pi && typeof pi !== 'string' && (pi.status === 'canceled' ||
                (pi.status === 'requires_payment_method' && pi.last_payment_error))
            await this.applySession(db, current, failed && current.payment_status !== 'paid'
                ? 'checkout.session.async_payment_failed' : 'checkout.session.completed')
            if (!failed && current.status !== 'expired' && current.payment_status !== 'paid') processingPayment = true
        }
        const remaining = booking.totalCents - await BookingRepository.sumActivePayments(bookingId, db)
        if (booking.status === 'CANCELLED' || remaining <= 0 || session?.amount_total !== remaining) session = undefined
        if (attempts.length || remaining <= 0 || booking.status === 'CANCELLED') {
            await invalidateOpen(db, snapshot, bookingId, processingPayment ? activeIntentSession : session?.id)
        }
        return { session, processing: processingPayment }
    }

    async handleWebhookEvent(rawBody: Buffer, signature: string | undefined) {
        const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
        if (!secret) throw new AppError(500, 'STRIPE_MISCONFIGURED', 'STRIPE_WEBHOOK_SECRET is not set')
        if (!signature) throw new AppError(400, 'STRIPE_SIGNATURE', 'Missing Stripe signature')

        const stripe = getStripe()
        let event: Stripe.Event
        try {
            event = stripe.webhooks.constructEvent(rawBody, signature, secret)
        } catch {
            throw new AppError(400, 'STRIPE_SIGNATURE', 'Invalid Stripe webhook signature')
        }

        if (event.type !== 'checkout.session.completed' &&
            event.type !== 'checkout.session.async_payment_succeeded' &&
            event.type !== 'checkout.session.async_payment_failed' &&
            event.type !== 'checkout.session.expired') {
            return { received: true, handled: false }
        }

        return this.processSession(event.data.object, event.type)
    }

    private async processSession(session: Stripe.Checkout.Session, type: string) {
        const bookingId = session.metadata?.bookingId
        if (!bookingId) throw new AppError(400, 'STRIPE_METADATA', 'Missing booking')
        // A paid session writes the payment, booking, income and audit receipt atomically.
        const recorded = await withBookingLock(bookingId, db => this.applySession(db, session, type),
            session.payment_status === 'paid' ? 30000 : undefined)
        // Commit the receipt even if a competing session cannot yet be expired.
        if (recorded === 'PROCESSING') {
            await withBookingLock(bookingId, async (db, snapshot) => {
                if (await db.stripeCheckout.findFirst({ where: { bookingId, state: 'PROCESSING' } })) {
                    await invalidateOpen(db, snapshot, bookingId)
                }
            })
        } else if (recorded === 'PAID') {
            await withBookingLock(bookingId, (db, snapshot) => this.reconcile(db, snapshot, bookingId))
        }
        return { received: true, handled: true }
    }

    private async applySession(db: Prisma.TransactionClient, session: Stripe.Checkout.Session, type: string) {
        const { bookingId, customerUserId, quotationId, shareId, returnId } = session.metadata ?? {}
        const amountCents = session.amount_total
        const currency = session.currency?.toUpperCase()
        if (!session.id || session.mode !== 'payment' || !bookingId || bookingId !== session.client_reference_id ||
            !customerUserId || !quotationId || !shareId || !currency || !amountCents ||
            !Number.isSafeInteger(amountCents) || amountCents <= 0) {
            throw new AppError(400, 'STRIPE_METADATA', 'Invalid checkout details')
        }

        const state = type === 'checkout.session.expired' || session.status === 'expired'
            ? 'EXPIRED'
            : type === 'checkout.session.async_payment_failed'
              ? 'FAILED'
              : session.status === 'complete' && session.payment_status === 'paid'
                ? 'PAID'
                : 'PROCESSING'

        const sessionId = session.id
        const attempt = await db.stripeCheckout.findUnique({ where: { sessionId } })
        if (attempt && (attempt.bookingId !== bookingId || attempt.customerUserId !== customerUserId ||
            attempt.quotationId !== quotationId || attempt.shareId !== shareId ||
            attempt.currency !== currency || attempt.amountCents !== amountCents ||
            attempt.returnId !== (returnId ?? 'legacy:' + sessionId))) {
            throw new AppError(400, 'STRIPE_METADATA', 'Checkout does not match original request')
        }
        if (attempt && state !== 'PAID' && ['PAID', 'FAILED', 'EXPIRED'].includes(attempt.state)) return
        if (!attempt && returnId !== undefined) {
            // A lost create response can leave an unexposed session to expire at Stripe.
            if (state === 'EXPIRED' && await db.stripeCheckout.findFirst({
                where: { returnId, bookingId, requestHash: { not: null } },
            })) return
            throw new AppError(400, 'STRIPE_METADATA', 'Unknown checkout')
        }

        const booking = await db.booking.findFirst({
            where: {
                id: bookingId, quotationId,
                OR: [{ customerUserId }, { customerUserId: null }],
                quotation: { customerUserId, shares: { some: { id: shareId } } },
            },
        })
        if (!booking || booking.currency.toUpperCase() !== currency) {
            throw new AppError(400, 'STRIPE_METADATA', 'Checkout does not match booking')
        }

        // Track delayed payments from sessions issued before return IDs existed.
        if (attempt) {
            if (attempt.state !== state) await db.stripeCheckout.update({ where: { sessionId }, data: { state } })
        }
        if (!attempt && state === 'PROCESSING') {
            await db.stripeCheckout.create({ data: {
                sessionId, returnId: 'legacy:' + sessionId, bookingId, customerUserId, quotationId,
                shareId, amountCents, currency, state,
            } })
        }
        if (state === 'PROCESSING') return state
        if (state !== 'PAID') return

        const paymentIntent = paymentIntentId(session)
        if (!paymentIntent) throw new AppError(400, 'STRIPE_METADATA', 'Missing payment intent')

        // Adaptive Pricing reports local presentation separately from the ledger total.
        const local = session.presentment_details
        const notes = local
            ? `Stripe Checkout (presented ${local.presentment_amount} ${local.presentment_currency.toUpperCase()})`
            : 'Stripe Checkout'
        await PaymentService.recordStripePayment({
            bookingId, amountCents, method: 'STRIPE', reference: paymentIntent, notes,
            stripeCheckoutSessionId: sessionId, stripePaymentIntentId: paymentIntent,
            createdById: customerUserId, actorId: customerUserId,
        }, db, booking)
        return state
    }

    // Recover missed webhooks and changes made outside the payment service.
    async reconcileOutstanding() {
        const rows = await prisma.$queryRaw<{ bookingId: string }[]>`
            SELECT DISTINCT c."bookingId" FROM "StripeCheckout" c
            JOIN "Booking" b ON b.id = c."bookingId"
            WHERE c.state = 'PROCESSING' OR (c.state = 'OPEN' AND (
                b.status = 'CANCELLED' OR c.currency <> upper(b.currency)
                OR c."amountCents" <> b."totalCents" - b."paidCents"
                OR c."expiresAt" IS NULL OR c."expiresAt" <= NOW()
                OR EXISTS (SELECT 1 FROM "StripeCheckout" other
                    WHERE other."bookingId" = b.id AND other.state = 'OPEN'
                    AND other."sessionId" <> c."sessionId")
            ))`
        for (const { bookingId } of rows) {
            try {
                await withBookingLock(bookingId, (db, snapshot) => this.reconcile(db, snapshot, bookingId))
            } catch {
                console.error('Checkout reconciliation failed for booking', bookingId)
            }
        }
    }

    async checkoutStatus(customerUserId: string, id: string, refresh = false): Promise<{ status: string }> {
        const cancelled = !id.startsWith('cs_')
        const attempt = await prisma.stripeCheckout.findFirst({
            where: { customerUserId, ...(cancelled ? { returnId: id } : { sessionId: id }) },
        })
        if (!attempt) throw new AppError(404, 'NOT_FOUND', 'Checkout not found')
        // Only query Stripe for a published checkout belonging to this customer.
        // The normal booking lock and receipt validation also handle late webhook races.
        if (refresh && !attempt.requestHash && (attempt.state === 'OPEN' || attempt.state === 'PROCESSING')) {
            try {
                const session = await getStripe().checkout.sessions.retrieve(attempt.sessionId, {}, stripeOptions)
                if (session.id !== attempt.sessionId || session.metadata?.bookingId !== attempt.bookingId ||
                    session.metadata.customerUserId !== customerUserId) return { status: 'unavailable' }
                if (session.status === 'complete' || session.status === 'expired') {
                    await this.processSession(session, session.status === 'expired'
                        ? 'checkout.session.expired' : 'checkout.session.completed')
                }
            } catch {
                console.error('Unable to refresh checkout status from Stripe')
                return { status: 'processing' }
            }
            return this.checkoutStatus(customerUserId, id, false)
        }
        if (attempt.state === 'PAID') {
            const payment = await prisma.payment.findFirst({
                where: { stripeCheckoutSessionId: attempt.sessionId, bookingId: attempt.bookingId,
                    method: 'STRIPE', voidedAt: null },
            })
            return { status: payment ? 'success' : 'unavailable' }
        }
        if (attempt.state === 'FAILED') return { status: 'failed' }
        if (attempt.state === 'EXPIRED') return { status: 'expired' }
        return { status: cancelled && attempt.state === 'OPEN' ? 'cancelled' : 'processing' }
    }
}

export default new StripeCheckoutService()
