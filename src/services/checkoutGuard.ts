import { setTimeout as delay } from 'node:timers/promises'
import type Stripe from 'stripe'
import type { Prisma } from '../generated/prisma/client.js'
import { prisma } from '../lib/prisma.js'
import { getStripe } from '../lib/stripe.js'
import { AppError } from '../lib/errors.js'

export const stripeOptions = { timeout: 6000, maxNetworkRetries: 0 }
export const processing = () => new AppError(409, 'PAYMENT_PROCESSING',
    'A payment is being confirmed. Please wait before trying again.')

// Abort the DB attempt before contacting Stripe. Re-read under lock before
// applying any observation, including an expiration after a lost response.
class RemoteStep extends Error {
    constructor(readonly perform: () => Promise<void>) { super('Checkout refresh required') }
}

export class CheckoutSnapshot {
    private sessions = new Map<string, Stripe.Checkout.Session>()

    read(id: string) {
        const session = this.sessions.get(id)
        if (session) return session
        throw new RemoteStep(async () => {
            const current = await getStripe().checkout.sessions.retrieve(id, { expand: ['payment_intent'] }, stripeOptions)
            this.sessions.set(id, current)
        })
    }

    requireExpired(id: string) {
        if (this.sessions.get(id)?.status === 'expired') return
        throw new RemoteStep(async () => {
            const sessions = getStripe().checkout.sessions
            let current
            try {
                current = await sessions.expire(id, {}, stripeOptions)
            } catch {
                current = await sessions.retrieve(id, {}, stripeOptions)
            }
            if (current.status !== 'expired') throw processing()
            this.sessions.set(id, current)
        })
    }
}

export async function withBookingLock<T>(bookingId: string,
    run: (db: Prisma.TransactionClient, snapshot: CheckoutSnapshot) => Promise<T>,
    timeoutMs = 10000): Promise<T> {
    const snapshot = new CheckoutSnapshot()
    let conflicts = 0
    for (;;) {
        try {
            return await prisma.$transaction(async db => {
                await db.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`
                return run(db, snapshot)
            }, { isolationLevel: 'ReadCommitted', maxWait: 10000, timeout: timeoutMs })
        } catch (error) {
            if (error instanceof RemoteStep) {
                await error.perform()
                continue
            }
            const e = error as { code?: string, meta?: { code?: string } }
            if (conflicts >= 3 || ![e?.code, e?.meta?.code].some(c =>
                c === 'P2034' || c === '40P01' || c === '40001')) throw error
            await delay((10 + Math.random() * 20) * 2 ** conflicts++)
        }
    }
}

export async function invalidateOpen(db: Prisma.TransactionClient, snapshot: CheckoutSnapshot,
    bookingId: string, except?: string) {
    const attempts = await db.stripeCheckout.findMany({
        where: { bookingId, state: 'OPEN', ...(except ? { sessionId: { not: except } } : {}) },
    })
    for (const { sessionId, requestHash } of attempts) {
        if (!requestHash) snapshot.requireExpired(sessionId)
        await db.stripeCheckout.update({ where: { sessionId }, data: { state: 'EXPIRED' } })
    }
}
