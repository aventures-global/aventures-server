import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma.ts'
import paymentRepo from '../src/repositories/paymentRepository.ts'
import bookingRepo from '../src/repositories/bookingRepository.ts'
import financeRepo from '../src/repositories/financeRepository.ts'
import auditRepo from '../src/repositories/auditLogRepository.ts'
import finance from '../src/services/financeService.ts'
import payments from '../src/services/paymentService.ts'
import quotes from '../src/services/quotationService.ts'
import inquiry from '../src/services/inquiryService.ts'
import checkout from '../src/services/stripeCheckoutService.ts'
import { requireAuth } from '../src/middleware/requireAuth.ts'
import { reconcilePayments } from '../scripts/reconcile-payments.ts'

export async function financialTests(t, { uid, remote, deliver }) {
    const email = uid + '@example.invalid'
    const actor = await prisma.user.create({ data: { id: randomUUID(), role: 'ADMIN' } })
    await prisma.user.update({ where: { id: uid }, data: { email } })
    let bookingId, session
    const booking = () => prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })
    const audit = () => prisma.auditLog.findMany({ where: {
        action: { startsWith: 'payment.' }, metadata: { path: ['bookingId'], equals: bookingId },
    } })
    const state = async () => ({
        booking: await booking(), audit: await audit(),
        payments: await prisma.payment.findMany({ where: { bookingId }, include: { financeEntry: true } }),
        checkouts: await prisma.stripeCheckout.findMany({ where: { bookingId } }),
        entries: await prisma.financeEntry.count(),
    })
    await t.test('inquiry, quote, acceptance, conversion, authenticated customer checkout', async st => {
        Object.assign(process.env, { MAIL_FROM: email, MAIL_TO: email, CF_ACCOUNT_ID: 'fixture',
            CF_API_TOKEN: 'fixture', NEON_AUTH_URL: 'https://auth.invalid/' })
        let sent = false
        st.mock.method(globalThis, 'fetch', async (url, options) => {
            if (url === 'https://auth.invalid/get-session') {
                assert.equal(options.headers.Authorization, 'Bearer fixture')
                return Response.json({ user: { id: uid } })
            }
            assert.match(url, /cloudflare.com.*sending/)
            assert.equal(JSON.parse(options.body).reply_to.address, email)
            sent = true
            return Response.json({ success: true })
        })
        await inquiry.send({ kind: 'contact', firstName: 'Test', lastName: 'Customer', email, message: 'Trip request' })
        assert.ok(sent)
        const { quotation } = await quotes.create(actor, { customerName: 'Test Customer', customerEmail: email,
            title: 'Trip request', items: [{ kind: 'PACKAGE', title: 'Trip', quantity: 1, unitCents: 3000 }] })
        for (const action of ['send', 'accept']) await quotes.changeStatus(actor, quotation.id, { action })
        bookingId = (await quotes.convert(actor, quotation.id)).booking.id
        const { share } = await quotes.createShare(actor, quotation.id, { expiresInHours: 2 })
        const req = { headers: { authorization: 'Bearer fixture' } }
        await requireAuth(req, {}, err => { if (err) throw err })
        assert.equal(req.auth.userId, uid)
        await assert.rejects(checkout.createShareCheckoutSession(actor.id, share.token), { code: 'FORBIDDEN' })
        const result = await checkout.createShareCheckoutSession(req.auth.userId, share.token)
        assert.equal(result.amountCents, 3000)
        session = Object.assign(remote(result.sessionId), { status: 'complete', payment_status: 'paid',
            payment_intent: 'pi_' + randomUUID() })
        assert.equal((await checkout.checkoutStatus(uid, session.id)).status, 'processing')
    })
    for (const [repo, method] of [[paymentRepo, 'create'], [bookingRepo, 'updatePaymentState'],
        [financeRepo, 'createPaymentIncome'], [auditRepo, 'create']]) {
        await t.test('rollback after SQL write ' + repo.constructor.name + '.' + method, async st => {
            const before = await state()
            const original = repo[method].bind(repo)
            st.mock.method(repo, method, async (...args) => {
                await original(...args)
                throw Error('injected')
            })
            await assert.rejects(deliver(session), /injected/)
            assert.deepEqual(await state(), before)
        })
    }
    await t.test('missing system category rolls back', async () => {
        const before = await state()
        const { id } = await financeRepo.findSystemIncomeCategory()
        await prisma.financeCategory.update({ where: { id }, data: { archivedAt: new Date() } })
        try {
            await assert.rejects(deliver(session), { code: 'MISSING_PAYMENT_CATEGORY' })
            assert.deepEqual(await state(), before)
        } finally {
            await prisma.financeCategory.update({ where: { id }, data: { archivedAt: null } })
        }
    })
    await t.test('authorized return recovers a missed webhook without a second checkout', async () => {
        await assert.rejects(checkout.checkoutStatus(actor.id, session.id, true), { code: 'NOT_FOUND' })
        const paid = session.payment_status
        session.payment_status = 'unpaid'
        assert.equal((await checkout.checkoutStatus(uid, session.id, true)).status, 'processing')
        assert.equal((await state()).payments.length, 0)
        session.payment_status = paid
        const statuses = await Promise.all([1, 2].map(() => checkout.checkoutStatus(uid, session.id, true)))
        assert.deepEqual(statuses.map(s => s.status), ['success', 'success'])
        assert.equal((await state()).payments.length, 1)
    })
    await t.test('webhook retry and duplicate confirmation post exactly once', async () => {
        await Promise.all([deliver(session), deliver(session)])
        const result = await state()
        assert.equal(result.payments.length, 1)
        assert.equal(result.payments[0].financeEntry.amountCents, 3000)
        assert.equal(result.audit.length, 1)
        assert.equal(result.booking.paymentStatus, 'PAID')
        assert.equal(result.booking.paidCents, 3000)
        assert.equal((await checkout.checkoutStatus(uid, session.id)).status, 'success')
    })
    await t.test('dry run preserves incomplete receipt, signed replay restores it', async () => {
        const { payments: [p], audit: [a] } = await state()
        await prisma.financeEntry.delete({ where: { paymentId: p.id } })
        await prisma.auditLog.delete({ where: { id: a.id } })
        await prisma.booking.update({ where: { id: bookingId }, data: { paidCents: 0, paymentStatus: 'UNPAID' } })
        const before = await state()
        const report = await reconcilePayments()
        assert.equal(report.dryRun, true)
        assert.deepEqual(report.findings.filter(f => f.bookingId === bookingId).map(f => f.issue).sort(),
            ['balance', 'missing_income', 'status'])
        assert.deepEqual(await state(), before)
        await deliver(session)
        await deliver(session)
        const after = await state()
        assert.equal(after.audit.length, 1)
        assert.equal(after.payments[0].financeEntry.amountCents, 3000)
        assert.equal(after.booking.paymentStatus, 'PAID')
    })
    await t.test('legacy audit is reused and duplicate links are rejected', async () => {
        const { payments: [p], audit: [a] } = await state()
        const { id, ...copy } = p.financeEntry
        await assert.rejects(prisma.financeEntry.create({ data: copy }), { code: 'P2002' })
        await prisma.auditLog.update({ where: { id: a.id }, data: { receiptKey: null } })
        await prisma.financeEntry.delete({ where: { id } })
        await deliver(session)
        assert.equal((await audit()).length, 1)
        assert.ok(await financeRepo.findEntryByPaymentId(p.id))
    })
    await t.test('standalone finance audit failure rolls back entry', async st => {
        const category = await prisma.financeCategory.create({ data: { type: 'EXPENSE', name: uid } })
        const count = await prisma.financeEntry.count()
        st.mock.method(auditRepo, 'create', async () => { throw Error('audit unavailable') })
        await assert.rejects(finance.createEntry(actor, { type: 'EXPENSE', categoryId: category.id,
            currency: 'USD', amountCents: 500, description: 'Test' }), /audit unavailable/)
        assert.equal(await prisma.financeEntry.count(), count)
    })
    await t.test('manual concurrent receipts, conflict retry, adjustment and void', async st => {
        const input = { bookingId, amountCents: 500, method: 'CASH', idempotencyKey: randomUUID() }
        const original = financeRepo.createPaymentIncome.bind(financeRepo)
        st.mock.method(financeRepo, 'createPaymentIncome', async (...args) => {
            await original(...args)
            throw Object.assign(Error('serialization failure'), { code: 'P2034' })
        }, { times: 1 })
        const [a,b,c] = await Promise.all([input, input, { ...input, idempotencyKey: randomUUID() }]
            .map(data => payments.create(actor, data)))
        assert.equal(a.id, b.id)
        assert.notEqual(a.id, c.id)
        assert.equal((await booking()).paidCents, 4000)
        assert.ok((await reconcilePayments()).findings.some(f => f.bookingId === bookingId && f.excessCents === 1000))
        await assert.rejects(payments.create(actor, { ...input, amountCents: 1 }), { code: 'PAYMENT_CONFLICT' })
        const before = await state()
        const fail = st.mock.method(auditRepo, 'create', async () => { throw Error('audit unavailable') })
        await assert.rejects(payments.update(actor, a.id, { amountCents: 250 }), /audit unavailable/)
        await assert.rejects(payments.void(actor, a.id, {}), /audit unavailable/)
        fail.mock.restore()
        assert.deepEqual(await state(), before)
        await payments.update(actor, a.id, { amountCents: 250 })
        await payments.update(actor, a.id, { amountCents: 250 })
        assert.equal((await financeRepo.findEntryByPaymentId(a.id)).amountCents, 250)
        assert.equal((await booking()).paidCents, 3750)
        for (const id of [a.id, a.id, c.id]) await payments.void(actor, id, { reason: 'test' })
        assert.ok((await financeRepo.findEntryByPaymentId(a.id)).voidedAt)
        assert.equal((await booking()).paidCents, 3000)
        assert.equal((await audit()).length, 6)
        await prisma.financeEntry.update({ where: { paymentId: a.id }, data: { voidedAt: null } })
        assert.ok((await reconcilePayments()).findings.some(f => f.paymentId === a.id && f.issue === 'void_mismatch'))
    })
}
