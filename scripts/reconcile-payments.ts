import { prisma } from '../src/lib/prisma.js'
import { computePaymentStatus } from '../src/services/bookingService.js'
import { pathToFileURL } from 'node:url'

// Deliberately no repair mode. Corrections require separate review and authorization.
export async function reconcilePayments() {
    return prisma.$transaction(async db => {
        await db.$executeRaw`SET TRANSACTION READ ONLY`
        const findings: Record<string, unknown>[] = []
        const rows = await db.$queryRaw<{
            bookingId: string, totalCents: number, paidCents: number, paymentStatus: string,
            paymentId: string | null, amountCents: number, voided: boolean,
            links: number, voidMismatch: boolean, mismatch: boolean, currencyMismatch: boolean
        }[]>`
            SELECT b.id AS "bookingId", b."totalCents", b."paidCents", b."paymentStatus"::text,
                p.id AS "paymentId", p."amountCents", p."voidedAt" IS NOT NULL AS voided,
                p.currency <> b.currency AS "currencyMismatch", count(e.id)::int AS links,
                bool_or((p."voidedAt" IS NULL) <> (e."voidedAt" IS NULL)) AS "voidMismatch",
                bool_or(e.type <> 'INCOME' OR e.currency <> p.currency OR e."amountCents" <> p."amountCents"
                    OR e."occurredAt" <> p."paidAt") AS mismatch
            FROM "Booking" b LEFT JOIN "Payment" p ON p."bookingId" = b.id
            LEFT JOIN "FinanceEntry" e ON e."paymentId" = p.id
            GROUP BY b.id, p.id`
        const balances = new Map<string, { booking: typeof rows[number], paid: number }>()
        for (const row of rows) {
            const { bookingId, paymentId, links } = row
            const balance = balances.get(bookingId) ?? { booking: row, paid: 0 }
            balances.set(bookingId, balance)
            if (!paymentId) continue
            if (!row.voided) balance.paid += row.amountCents
            const ids = { bookingId, paymentId }
            if (!links) findings.push({ ...ids, issue: 'missing_income' })
            if (links > 1) findings.push({ ...ids, issue: 'duplicate_links', links })
            if (row.voidMismatch) findings.push({ ...ids, issue: 'void_mismatch' })
            if (row.mismatch || row.currencyMismatch) findings.push({ ...ids, issue: 'ledger_mismatch' })
        }
        for (const [bookingId, { booking, paid }] of balances) {
            const status = computePaymentStatus(booking.totalCents, paid)
            if (paid !== booking.paidCents) findings.push({ bookingId, issue: 'balance', actual: booking.paidCents, expected: paid })
            if (status !== booking.paymentStatus) findings.push({ bookingId, issue: 'status', actual: booking.paymentStatus, expected: status })
            if (paid > booking.totalCents) findings.push({ bookingId, issue: 'overpayment', excessCents: paid - booking.totalCents })
        }
        return { dryRun: true, bookings: balances.size, issues: findings.length, findings }
    }, { isolationLevel: 'RepeatableRead', timeout: 60000 })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        if (process.argv.slice(2).some(arg => arg !== '--dry-run')) throw Error('Read-only. Repairs require separate authorization.')
        console.log(JSON.stringify(await reconcilePayments(), null, 2))
    } finally {
        await prisma.$disconnect()
    }
}
