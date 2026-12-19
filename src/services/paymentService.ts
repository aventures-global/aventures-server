import { type CheckoutSnapshot, invalidateOpen, withBookingLock } from './checkoutGuard.js'
import type { Booking, Payment, Prisma } from '../generated/prisma/client.js'
import type { BookingPaymentStatus, PaymentMethod, User } from '../generated/prisma/client.js'
import type { z } from 'zod'

import { AppError } from '../lib/errors.js'
import { formatMoney } from '../lib/money.js'
import AuditLogRepository from '../repositories/auditLogRepository.js'
import BookingRepository from '../repositories/bookingRepository.js'
import FinanceRepository from '../repositories/financeRepository.js'
import PaymentRepository, { paymentInclude, type PaymentWithRelations } from '../repositories/paymentRepository.js'
import {
    paymentCreateSchema,
    paymentListSchema,
    paymentSummarySchema,
    paymentUpdateSchema,
    paymentVoidSchema,
} from '../schemas/index.js'
import { computePaymentStatus, isBookingOverdue } from './bookingService.js'

type Actor = Pick<User, 'id' | 'role'>

export type RecordPaymentInput = {
    manualKey?: string
    bookingId: string
    amountCents: number
    method: PaymentMethod
    paidAt?: Date
    notes?: string | null
    reference?: string | null
    stripeCheckoutSessionId?: string | null
    stripePaymentIntentId?: string | null
    /** When set, used as Payment.createdBy and finance entry creator. */
    createdById?: string | null
    /** Audit actor; defaults to createdById, then customer. */
    actorId?: string | null
}

function displayName(user: { firstName: string | null; lastName: string | null; email: string | null }) {
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim()
    return name || user.email || 'Customer'
}

function serializePerson(
    person: { id: string; email: string | null; firstName: string | null; lastName: string | null; profilePicture: string | null } | null,
) {
    if (!person) return null
    return {
        id: person.id,
        email: person.email,
        firstName: person.firstName,
        lastName: person.lastName,
        profilePicture: person.profilePicture,
        displayName: displayName(person),
    }
}

function serializePayment(payment: PaymentWithRelations) {
    const booking = payment.booking
    const remainingCents = Math.max(0, booking.totalCents - booking.paidCents)
    return {
        id: payment.id,
        bookingId: payment.bookingId,
        customerUserId: payment.customerUserId,
        customer: serializePerson(payment.customer),
        amountCents: payment.amountCents,
        amount: formatMoney(payment.amountCents, payment.currency),
        currency: payment.currency,
        method: payment.method,
        paidAt: payment.paidAt.toISOString(),
        notes: payment.notes,
        reference: payment.reference,
        voidedAt: payment.voidedAt?.toISOString() ?? null,
        voidReason: payment.voidReason,
        voidedBy: serializePerson(payment.voidedBy),
        createdBy: serializePerson(payment.createdBy),
        financeEntryId: payment.financeEntry?.id ?? null,
        booking: {
            id: booking.id,
            title: booking.title,
            status: booking.status,
            paymentStatus: booking.paymentStatus,
            isOverdue: isBookingOverdue(booking),
            totalCents: booking.totalCents,
            total: formatMoney(booking.totalCents, booking.currency),
            paidCents: booking.paidCents,
            paid: formatMoney(booking.paidCents, booking.currency),
            remainingCents,
            remaining: formatMoney(remainingCents, booking.currency),
            currency: booking.currency,
            dueAt: booking.dueAt?.toISOString() ?? null,
            quotation: booking.quotation
                ? {
                      id: booking.quotation.id,
                      number: booking.quotation.number,
                      title: booking.quotation.title,
                      customerName: booking.quotation.customerName,
                      customerEmail: booking.quotation.customerEmail,
                  }
                : null,
            customer: serializePerson(booking.customer),
        },
        createdAt: payment.createdAt.toISOString(),
        updatedAt: payment.updatedAt.toISOString(),
    }
}

async function recomputeBookingPaymentState(bookingId: string, db: Prisma.TransactionClient, locked?: Booking) {
    const booking = locked ?? await db.booking.findUnique({ where: { id: bookingId } })
    if (!booking) throw new AppError(404, 'NOT_FOUND', 'Booking not found')
    const paidCents = await BookingRepository.sumActivePayments(bookingId, db)
    const paymentStatus: BookingPaymentStatus = computePaymentStatus(booking.totalCents, paidCents)
    if (booking.paidCents !== paidCents || booking.paymentStatus !== paymentStatus) {
        await BookingRepository.updatePaymentState(bookingId, { paidCents, paymentStatus }, db)
    }
    return { paidCents, paymentStatus }
}

async function ensureReceipt(db: Prisma.TransactionClient, payment: Payment & { booking: Booking },
    actorId: string | null, replay: boolean) {
    const { booking, createdById } = payment
    let linked: { id: string }
    const existing = replay ? await FinanceRepository.findEntryByPaymentId(payment.id, db) : null
    if (existing) {
        linked = existing
        if (existing.type !== 'INCOME' || existing.currency !== payment.currency ||
            existing.amountCents !== payment.amountCents || !!existing.voidedAt !== !!payment.voidedAt ||
            existing.occurredAt.getTime() !== payment.paidAt.getTime()) {
            throw new AppError(409, 'LEDGER_CONFLICT', 'Linked income differs from payment. Review required.')
        }
    } else {
        const category = await FinanceRepository.findSystemIncomeCategory(db)
        if (!category) throw new AppError(503, 'MISSING_PAYMENT_CATEGORY', 'Active Customer payments income category required')
        linked = await FinanceRepository.createPaymentIncome({
            type: 'INCOME',
            categoryId: category.id,
            amountCents: payment.amountCents,
            currency: payment.currency,
            occurredAt: payment.paidAt,
            description: `Payment for ${booking.title}`,
            notes: payment.reference ? `Ref: ${payment.reference}` : payment.notes,
            voidedAt: payment.voidedAt,
            voidReason: payment.voidReason,
            voidedById: payment.voidedById,
            paymentId: payment.id,
            createdById,
        }, db)
    }

    if (!replay || !await AuditLogRepository.hasReceipt(payment.id, db)) {
        await AuditLogRepository.create({
            actorId,
            subjectUserId: booking.customerUserId,
            action: 'payment.created',
            receiptKey: payment.id,
            metadata: {
                paymentId: payment.id,
                bookingId: booking.id,
                amountCents: payment.amountCents,
                method: payment.method,
                stripeCheckoutSessionId: payment.stripeCheckoutSessionId,
                ...(replay ? { recovered: true } : {}),
            },
        }, db)
    }
    return linked
}

function csvEscape(value: string) {
    if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`
    return value
}

class PaymentService {
    async list(query: z.infer<typeof paymentListSchema>) {
        const skip = (query.page - 1) * query.limit
        const { items, total } = await PaymentRepository.list({
            q: query.q,
            customerUserId: query.customerUserId,
            bookingId: query.bookingId,
            method: query.method,
            from: query.from ? new Date(query.from) : undefined,
            to: query.to ? new Date(query.to) : undefined,
            includeVoided: query.includeVoided ?? false,
            skip,
            take: query.limit,
        })
        return {
            items: items.map(serializePayment),
            total,
            page: query.page,
            limit: query.limit,
        }
    }

    private async getInTransaction(id: string, db: Prisma.TransactionClient) {
        return serializePayment((await PaymentRepository.findById(id, db))!)
    }

    async get(id: string) {
        const payment = await PaymentRepository.findById(id)
        if (!payment) throw new AppError(404, 'NOT_FOUND', 'Payment not found')
        return serializePayment(payment)
    }

    async recordPayment(input: RecordPaymentInput, db?: Prisma.TransactionClient, snapshot?: CheckoutSnapshot): Promise<ReturnType<typeof serializePayment>> {
        if (input.method === 'STRIPE' && (!db || !input.stripeCheckoutSessionId)) {
            throw new AppError(400, 'STRIPE_ONLY', 'Stripe payments require verified checkout')
        }
        if (!db) {
            return withBookingLock(input.bookingId, (tx, snapshot) => this.recordPayment(input, tx, snapshot))
        }
        const id = await this.persistPayment(input, db, snapshot)
        return this.getInTransaction(id, db)
    }

    // The webhook already validated this booking under FOR UPDATE. It needs no admin DTO.
    async recordStripePayment(input: RecordPaymentInput, db: Prisma.TransactionClient, locked: Booking) {
        if (input.method !== 'STRIPE' || !input.stripeCheckoutSessionId || !input.stripePaymentIntentId ||
            locked.id !== input.bookingId) throw new AppError(400, 'STRIPE_ONLY', 'Invalid Stripe settlement')
        await this.persistPayment(input, db, undefined, locked)
    }

    private async persistPayment(input: RecordPaymentInput, db: Prisma.TransactionClient,
        snapshot?: CheckoutSnapshot, locked?: Booking) {
        const session = input.stripeCheckoutSessionId
        const intent = input.stripePaymentIntentId
        const existing = (session && await PaymentRepository.findByStripeCheckoutSessionId(session, db)) ||
            (intent && await db.payment.findUnique({ where: { stripePaymentIntentId: intent }, include: paymentInclude })) ||
            (input.manualKey && await db.payment.findUnique({ where: { manualKey: input.manualKey }, include: paymentInclude }))
        if (existing) {
            if (existing.bookingId !== input.bookingId || existing.amountCents !== input.amountCents ||
                existing.currency !== existing.booking.currency || existing.method !== input.method || (intent && existing.stripePaymentIntentId !== intent) ||
                (input.manualKey && (existing.createdById !== input.createdById ||
                    existing.notes !== (input.notes ?? null) || existing.reference !== (input.reference ?? null) ||
                    (input.paidAt && existing.paidAt.getTime() !== input.paidAt.getTime())))) {
                throw new AppError(409, 'PAYMENT_CONFLICT', 'Payment identifier already used for another receipt')
            }
            await ensureReceipt(db, existing, existing.createdById ?? null, true)
            await recomputeBookingPaymentState(existing.bookingId, db)
            return existing.id
        }

        const booking = locked ?? await db.booking.findUnique({ where: { id: input.bookingId } })
        if (!booking) throw new AppError(404, 'NOT_FOUND', 'Booking not found')
        if (booking.status === 'CANCELLED' && input.method !== 'STRIPE') {
            throw new AppError(400, 'BOOKING_CANCELLED', 'Cannot record payments on a cancelled booking')
        }

        if (snapshot) await invalidateOpen(db, snapshot, booking.id)
        const createdById = input.createdById ?? null
        const actorId = input.actorId ?? createdById ?? booking.customerUserId ?? null

        const payment = await PaymentRepository.create({
            manualKey: input.manualKey,
            bookingId: booking.id,
            customerUserId: booking.customerUserId,
            amountCents: input.amountCents,
            currency: booking.currency,
            method: input.method,
            paidAt: input.paidAt ?? new Date(),
            notes: input.notes ?? null,
            reference: input.reference ?? null,
            stripeCheckoutSessionId: input.stripeCheckoutSessionId ?? null,
            stripePaymentIntentId: input.stripePaymentIntentId ?? null,
            createdById,
        }, db)

        await recomputeBookingPaymentState(booking.id, db, booking)
        await ensureReceipt(db, { ...payment, booking }, actorId, false)
        return payment.id
    }

    async create(actor: Actor, input: z.infer<typeof paymentCreateSchema>) {
        return this.recordPayment({
            manualKey: input.idempotencyKey,
            bookingId: input.bookingId,
            amountCents: input.amountCents,
            method: input.method,
            paidAt: input.paidAt ? new Date(input.paidAt) : undefined,
            notes: input.notes ?? null,
            reference: input.reference ?? null,
            createdById: actor.id,
            actorId: actor.id,
        })
    }

    async update(actor: Actor, id: string, input: z.infer<typeof paymentUpdateSchema>) {
        const target = await PaymentRepository.findById(id)
        if (!target) throw new AppError(404, 'NOT_FOUND', 'Payment not found')
        return withBookingLock(target.bookingId, async (db, snapshot) => {
            const existing = await PaymentRepository.findById(id, db)
            if (!existing) throw new AppError(404, 'NOT_FOUND', 'Payment not found')
            if (existing.voidedAt) throw new AppError(400, 'PAYMENT_VOIDED', 'Cannot update a voided payment')

            if ((input.method === 'STRIPE' && existing.method !== 'STRIPE') ||
                (existing.method === 'STRIPE' && ((input.method && input.method !== 'STRIPE') ||
                    (input.amountCents !== undefined && input.amountCents !== existing.amountCents)))) {
                throw new AppError(400, 'STRIPE_ONLY', 'Cannot change Stripe payment method or amount')
            }
            const linked = await ensureReceipt(db, existing, existing.createdById, true)
            if (Object.entries(input).every(([key, value]) => value === undefined ||
                (key === 'paidAt' ? new Date(String(value)).getTime() === existing.paidAt.getTime()
                    : existing[key as keyof typeof existing] === value))) {
                await recomputeBookingPaymentState(existing.bookingId, db)
                return this.getInTransaction(id, db)
            }
            if (input.amountCents !== undefined && input.amountCents !== existing.amountCents) {
                await invalidateOpen(db, snapshot, existing.bookingId)
            }
            const payment = await PaymentRepository.update(id, {
                ...(input.amountCents !== undefined ? { amountCents: input.amountCents } : {}),
                ...(input.method !== undefined ? { method: input.method } : {}),
                ...(input.paidAt !== undefined ? { paidAt: new Date(input.paidAt) } : {}),
                ...(input.notes !== undefined ? { notes: input.notes } : {}),
                ...(input.reference !== undefined ? { reference: input.reference } : {}),
            }, db)

            await recomputeBookingPaymentState(existing.bookingId, db)
            if (input.amountCents !== undefined || input.paidAt !== undefined) {
                await FinanceRepository.updateEntry(linked.id, {
                    amountCents: payment.amountCents, occurredAt: payment.paidAt,
                }, db)
            }

            await AuditLogRepository.create({
                actorId: actor.id,
                subjectUserId: existing.customerUserId,
                action: 'payment.updated',
                metadata: { paymentId: id, bookingId: existing.bookingId, changes: input },
            }, db)

            const refreshed = await PaymentRepository.findById(payment.id, db)
            return serializePayment(refreshed!)
        })
    }

    async void(actor: Actor, id: string, input: z.infer<typeof paymentVoidSchema>) {
        const target = await PaymentRepository.findById(id)
        if (!target) throw new AppError(404, 'NOT_FOUND', 'Payment not found')
        return withBookingLock(target.bookingId, async (db, snapshot) => {
            const existing = await PaymentRepository.findById(id, db)
            if (!existing) throw new AppError(404, 'NOT_FOUND', 'Payment not found')
            const linked = await ensureReceipt(db, existing, existing.createdById, true)
            if (existing.voidedAt) {
                await recomputeBookingPaymentState(existing.bookingId, db)
                return this.getInTransaction(id, db)
            }

            await invalidateOpen(db, snapshot, existing.bookingId)
            const payment = await PaymentRepository.update(id, {
                voidedAt: new Date(),
                voidReason: input.reason ?? null,
                voidedBy: { connect: { id: actor.id } },
            }, db)

            await recomputeBookingPaymentState(existing.bookingId, db)

            await FinanceRepository.updateEntry(linked.id, {
                voidedAt: payment.voidedAt,
                voidReason: input.reason ?? 'Linked payment voided',
                voidedBy: { connect: { id: actor.id } },
            }, db)

            await AuditLogRepository.create({
                actorId: actor.id,
                subjectUserId: existing.customerUserId,
                action: 'payment.voided',
                metadata: {
                    paymentId: id,
                    bookingId: existing.bookingId,
                    reason: input.reason ?? null,
                },
            }, db)

            const refreshed = await PaymentRepository.findById(payment.id, db)
            return serializePayment(refreshed!)
        })
    }

    async summary(query: z.infer<typeof paymentSummarySchema>) {
        const from = query.from ? new Date(query.from) : undefined
        const to = query.to ? new Date(query.to) : undefined
        const [{ aggregate, byMethod }, statusCounts, overdueCount, outstandingCents] = await Promise.all([
            PaymentRepository.summary(from, to),
            BookingRepository.countByPaymentStatus(),
            BookingRepository.countOverdue(),
            BookingRepository.outstandingCents(),
        ])

        const byPaymentStatus = Object.fromEntries(
            statusCounts.map((row) => [row.paymentStatus, row._count._all]),
        ) as Record<string, number>

        return {
            from: from?.toISOString() ?? null,
            to: to?.toISOString() ?? null,
            collectedCents: aggregate._sum.amountCents ?? 0,
            collected: formatMoney(aggregate._sum.amountCents ?? 0, 'USD'),
            paymentCount: aggregate._count._all,
            byMethod: byMethod.map((row) => ({
                method: row.method,
                count: row._count._all,
                amountCents: row._sum.amountCents ?? 0,
                amount: formatMoney(row._sum.amountCents ?? 0, 'USD'),
            })),
            byPaymentStatus,
            overdueCount,
            outstandingCents,
            outstanding: formatMoney(outstandingCents, 'USD'),
        }
    }

    async exportCsv(query: z.infer<typeof paymentListSchema>) {
        const items = await PaymentRepository.listForExport({
            q: query.q,
            customerUserId: query.customerUserId,
            bookingId: query.bookingId,
            method: query.method,
            from: query.from ? new Date(query.from) : undefined,
            to: query.to ? new Date(query.to) : undefined,
            includeVoided: query.includeVoided ?? false,
        })

        const header = [
            'date',
            'customer',
            'booking',
            'quotation',
            'amount',
            'currency',
            'method',
            'status',
            'reference',
            'notes',
        ]
        const lines = [header.join(',')]
        for (const payment of items) {
            const customer = payment.customer
                ? displayName(payment.customer)
                : payment.booking.quotation?.customerName ||
                  payment.booking.quotation?.customerEmail ||
                  'Guest'
            lines.push(
                [
                    payment.paidAt.toISOString(),
                    csvEscape(customer),
                    csvEscape(payment.booking.title),
                    csvEscape(payment.booking.quotation?.number ?? ''),
                    (payment.amountCents / 100).toFixed(2),
                    payment.currency,
                    payment.method,
                    payment.voidedAt ? 'VOIDED' : 'RECORDED',
                    csvEscape(payment.reference ?? ''),
                    csvEscape(payment.notes ?? ''),
                ].join(','),
            )
        }
        return lines.join('\n')
    }
}

export default new PaymentService()
