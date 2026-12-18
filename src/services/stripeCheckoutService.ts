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
        if (booking.status === 'CANCELLED') {
            throw new AppError(400, 'BOOKING_CANCELLED', 'This booking was cancelled')
        }

        // Refresh paid state from active payments in case booking.paidCents is stale.
        const paidCents = await BookingRepository.sumActivePayments(booking.id)
        const remainingCents = Math.max(0, booking.totalCents - paidCents)
        if (remainingCents <= 0) {
            throw new AppError(400, 'ALREADY_PAID', 'This booking has no remaining balance')
        }

        const origin = clientOrigin()
        const returnToken = encodeURIComponent(token)
        const stripe = getStripe()
        const preferredCurrency = user.preferredCurrency === 'PHP' ? 'PHP' : 'USD'
        const bookingCurrency = booking.currency.toUpperCase()
        // Adaptive Pricing keeps the ledger in USD and lets Stripe present a local currency (e.g. PHP).
        const enableAdaptivePricing = preferredCurrency === 'PHP' && bookingCurrency === 'USD'

        const returnId = randomUUID()
        let session: Stripe.Checkout.Session
        try {
            session = await stripe.checkout.sessions.create({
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
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Unable to start Stripe Checkout'
            throw new AppError(400, 'STRIPE_ERROR', message)
        }

        if (!session.url) {
            throw new AppError(500, 'STRIPE_ERROR', 'Stripe did not return a checkout URL')
        }

        await prisma.stripeCheckout.create({
            data: {
                sessionId: session.id, returnId, customerUserId: authUserId,
                bookingId: booking.id, quotationId: quote.id, shareId: share.id,
                amountCents: remainingCents, currency: bookingCurrency,
            },
        })

        return {
            url: session.url,
            sessionId: session.id,
            amountCents: remainingCents,
            amount: formatMoney(remainingCents, booking.currency),
            currency: booking.currency,
        }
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

        const session = event.data.object
        const { bookingId, customerUserId, quotationId, shareId, returnId } = session.metadata ?? {}
        const amountCents = session.amount_total
        const currency = session.currency?.toUpperCase()
        if (!session.id || session.mode !== 'payment' || !bookingId || bookingId !== session.client_reference_id ||
            !customerUserId || !quotationId || !shareId || !currency || !amountCents ||
            !Number.isSafeInteger(amountCents) || amountCents <= 0) {
            throw new AppError(400, 'STRIPE_METADATA', 'Invalid checkout details')
        }

        const state = event.type === 'checkout.session.expired' || session.status === 'expired'
            ? 'EXPIRED'
            : event.type === 'checkout.session.async_payment_failed'
              ? 'FAILED'
              : session.status === 'complete' && session.payment_status === 'paid'
                ? 'PAID'
                : 'PROCESSING'

        await prisma.$transaction(async (db) => {
            // Serialize retries and competing sessions for the same outstanding balance.
            await db.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`
            const sessionId = session.id
            const attempt = await db.stripeCheckout.findUnique({ where: { sessionId } })
            if (attempt && (attempt.bookingId !== bookingId || attempt.customerUserId !== customerUserId ||
                attempt.quotationId !== quotationId || attempt.shareId !== shareId ||
                attempt.currency !== currency || attempt.amountCents !== amountCents ||
                attempt.returnId !== returnId)) {
                throw new AppError(400, 'STRIPE_METADATA', 'Checkout does not match original request')
            }
            if (attempt && ['PAID', 'FAILED', 'EXPIRED'].includes(attempt.state)) return
            if (!attempt && returnId !== undefined) {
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

            // Sessions created before the migration have no local attempt or return ID.
            if (attempt) {
                if (attempt.state === state) return
                await db.stripeCheckout.update({ where: { sessionId }, data: { state } })
            }
            if (state !== 'PAID') return

            const paymentIntent = paymentIntentId(session)
            if (!paymentIntent) throw new AppError(400, 'STRIPE_METADATA', 'Missing payment intent')
            if (await db.payment.findUnique({ where: { stripeCheckoutSessionId: sessionId } })) return
            const paid = await BookingRepository.sumActivePayments(bookingId, db)
            if (amountCents !== booking.totalCents - paid) {
                throw new AppError(400, 'STRIPE_AMOUNT', 'Checkout does not match outstanding balance')
            }

            // Adaptive Pricing reports local presentation separately from the ledger total.
            const local = session.presentment_details
            const notes = local
                ? `Stripe Checkout (presented ${local.presentment_amount} ${local.presentment_currency.toUpperCase()})`
                : 'Stripe Checkout'
            await PaymentService.recordPayment({
                bookingId, amountCents, method: 'STRIPE', reference: paymentIntent, notes,
                stripeCheckoutSessionId: sessionId, stripePaymentIntentId: paymentIntent,
                createdById: customerUserId, actorId: customerUserId,
            }, db)
        })

        return { received: true, handled: true }
    }

    async checkoutStatus(customerUserId: string, id: string) {
        const cancelled = !id.startsWith('cs_')
        const attempt = await prisma.stripeCheckout.findFirst({
            where: { customerUserId, ...(cancelled ? { returnId: id } : { sessionId: id }) },
        })
        if (!attempt) throw new AppError(404, 'NOT_FOUND', 'Checkout not found')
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
