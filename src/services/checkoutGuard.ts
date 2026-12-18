import type { Prisma } from '../generated/prisma/client.js'
import { prisma } from '../lib/prisma.js'
import { getStripe } from '../lib/stripe.js'
import { AppError } from '../lib/errors.js'

export function withBookingLock<T>(bookingId: string, run: (db: Prisma.TransactionClient) => Promise<T>) {
    return prisma.$transaction(async db => {
        await db.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`
        return run(db)
    }, { timeout: 30000, maxWait: 10000 })
}

export const stripeOptions = { timeout: 6000, maxNetworkRetries: 0 }
export const processing = () => new AppError(409, 'PAYMENT_PROCESSING',
    'A payment is being confirmed. Please wait before trying again.')

// Only committed cs_ IDs have ever been exposed to a browser.
export async function invalidateOpen(db: Prisma.TransactionClient, bookingId: string, except?: string) {
    const attempts = await db.stripeCheckout.findMany({
        where: { bookingId, state: 'OPEN', ...(except ? { sessionId: { not: except } } : {}) },
    })
    for (const { sessionId, requestHash } of attempts) {
        if (!requestHash) {
            const sessions = getStripe().checkout.sessions
            try {
                await sessions.expire(sessionId, {}, stripeOptions)
            } catch {
                const current = await sessions.retrieve(sessionId, {}, stripeOptions)
                if (current.status !== 'expired') throw processing()
            }
        }
        await db.stripeCheckout.update({ where: { sessionId }, data: { state: 'EXPIRED' } })
    }
}
