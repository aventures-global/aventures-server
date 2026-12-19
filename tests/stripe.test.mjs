import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Stripe from 'stripe'

process.env.STRIPE_SECRET_KEY = 'sk_test_fixture'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fixture'
process.env.DATABASE_URL = 'postgresql://localhost:1/unused'
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
const metadata = { customerUserId: 'user', bookingId: 'booking', quotationId: 'quote', shareId: 'share', returnId: 'cancel' }
const session = {
    id: 'cs_test_fixture', mode: 'payment', status: 'complete', payment_status: 'paid',
    amount_total: 1000, currency: 'usd', payment_intent: 'pi_fixture', client_reference_id: 'booking', metadata,
}
let store
beforeEach(() => {
    store = {
        attempt: { ...metadata, sessionId: session.id, currency: 'USD', amountCents: 1000, state: 'OPEN' },
        booking: { id: 'booking', customerUserId: 'user', currency: 'USD', totalCents: 1000, paidCents: 0 },
        payment: null, income: [],
    }
})
const db = {
    async $transaction(run) {
        const snapshot = structuredClone(store)
        try { return await run(db) } catch (error) { store = snapshot; throw error }
    },
    $queryRaw: () => [],
    stripeCheckout: {
        create: ({ data }) => { store.attempt = data },
        findMany: () => [],
        updateMany: () => ({}),
        findUnique: ({ where }) => where.sessionId === session.id ? store.attempt : null,
        findFirst: ({ where }) => store.attempt && Object.entries(where).every(([k,v]) => store.attempt[k] === v) ? store.attempt : null,
        update: ({ data }) => Object.assign(store.attempt, data),
    },
    booking: {
        findUniqueOrThrow: () => store.booking,
        findFirst: ({ where }) => where.id === 'booking' && where.quotationId === 'quote' &&
            where.quotation.customerUserId === 'user' && where.quotation.shares.some.id === 'share' ? store.booking : null,
        findUnique: () => store.booking,
        update: ({ data }) => Object.assign(store.booking, data),
    },
    payment: {
        aggregate: () => ({ _sum: { amountCents: store.payment?.amountCents } }),
        findFirst: () => store.payment,
        findUnique: () => store.payment,
        create: ({ data }) => {
            assert.equal(store.payment, null)
            assert.equal(data.bookingId, store.booking.id)
            store.payment = { ...data, id: 'payment', booking: store.booking, customer: null, createdBy: null,
                createdAt: new Date(), updatedAt: new Date() }
            return store.payment
        },
    },
    financeCategory: { findFirst: () => ({ id: 'income' }) },
    financeEntry: { findUnique: () => store.income[0], create: ({ data }) => store.income.push(data) },
    auditLog: { findUnique: () => null, findFirst: () => ({}), create() {} },
}
globalThis.prisma = db
const { default: service } = await import('../src/services/stripeCheckoutService.ts')
const { getStripe } = await import('../src/lib/stripe.ts')
test('return lookup ignores foreign sessions and rejects mismatched Stripe metadata', async t => {
    const read = t.mock.method(getStripe().checkout.sessions, 'retrieve', async () => ({
        ...session, metadata: { ...metadata, customerUserId: 'different-customer' },
    }))
    await assert.rejects(service.checkoutStatus('other', session.id, true), { code: 'NOT_FOUND' })
    assert.equal(read.mock.callCount(), 0)
    assert.equal((await service.checkoutStatus('user', session.id, true)).status, 'unavailable')
    noPayment()
})
test('a transient status lookup failure stays pending until Stripe confirms payment', async t => {
    let offline = true
    const read = t.mock.method(getStripe().checkout.sessions, 'retrieve', async () => {
        if (offline) throw Error('Stripe unavailable')
        return session
    })
    assert.equal((await service.checkoutStatus('user', session.id, true)).status, 'processing')
    noPayment()
    offline = false
    assert.equal((await service.checkoutStatus('user', session.id, true)).status, 'success')
    assert.equal((await service.checkoutStatus('user', session.id, true)).status, 'success')
    assert.equal(read.mock.callCount(), 2)
    assert.equal(store.income.length, 1)
})
const status = (id = session.id) => service.checkoutStatus('user', id).then(r => r.status)
function deliver(type = 'completed', changes = {}, secret = process.env.STRIPE_WEBHOOK_SECRET) {
    const payload = JSON.stringify({ type: 'checkout.session.' + type, livemode: false,
        data: { object: { ...session, ...changes } } })
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret })
    return service.handleWebhookEvent(Buffer.from(payload), signature)
}
function noPayment() {
    assert.equal(store.payment, null)
    assert.equal(store.income.length, 0)
    assert.equal(store.booking.paidCents, 0)
}
const unpaid = { payment_status: 'unpaid' }

test('paid Checkout records ledger amount and Adaptive Pricing presentation', async () => {
    await deliver('completed', { presentment_details: { presentment_currency: 'php', presentment_amount: 58000 } })
    assert.equal(await status(), 'success')
    assert.equal(store.booking.paymentStatus, 'PAID')
    assert.equal(store.income[0].amountCents, 1000)
    assert.equal(store.income[0].currency, 'USD')
    assert.match(store.payment.notes, /58000 PHP/)
})
test('complete but unpaid and unpaid async success never settle', async () => {
    await deliver('completed', unpaid)
    await deliver('async_payment_succeeded', unpaid)
    assert.equal(await status(), 'processing')
    noPayment()
})
test('delayed success', async () => {
    await deliver('completed', unpaid)
    await deliver('async_payment_succeeded')
    assert.equal(await status(), 'success')
    assert.equal(store.income.length, 1)
})
test('delayed failure survives late unpaid completion', async () => {
    await deliver('async_payment_failed', unpaid)
    await deliver('completed', unpaid)
    assert.equal(await status(), 'failed')
    noPayment()
})
test('expired checkout', async () => {
    await deliver('expired', { ...unpaid, status: 'expired' })
    assert.equal(await status(), 'expired')
    noPayment()
})
test('duplicate delivery and stale failure cannot change paid checkout', async () => {
    await deliver()
    await deliver()
    await deliver('async_payment_failed', unpaid)
    assert.equal(await status(), 'success')
    assert.equal(store.income.length, 1)
})
test('invalid signature', async () => {
    await assert.rejects(deliver('completed', {}, 'wrong'), { code: 'STRIPE_SIGNATURE' })
    noPayment()
})
test('invalid metadata, intent, reference, currency and amount', async () => {
    for (const change of [{ metadata: {} }, ...Object.keys(metadata).map(k => ({ metadata: { ...metadata, [k]: 'wrong' } })),
        { client_reference_id: 'wrong' }, { payment_intent: null }, { currency: 'php' }, { amount_total: 999 }]) {
        await assert.rejects(deliver('completed', change), { code: 'STRIPE_METADATA' })
        noPayment()
    }
    store.booking.totalCents++
    await deliver()
    assert.equal(store.booking.paymentStatus, 'PARTIAL')
})
test('unpaid return, cancellation, unknown and foreign IDs', async () => {
    assert.equal(await status(), 'processing')
    assert.equal(await status('cancel'), 'cancelled')
    await assert.rejects(status('cs_unknown'), { code: 'NOT_FOUND' })
    await assert.rejects(service.checkoutStatus('other', session.id), { code: 'NOT_FOUND' })
    noPayment()
})
test('webhook arrives after return', async () => {
    assert.equal(await status(), 'processing')
    await deliver()
    assert.equal(await status(), 'success')
})
test('late receipt on cancelled booking is preserved', async () => {
    store.booking.status = 'CANCELLED'
    await deliver()
    assert.equal(store.booking.status, 'CANCELLED')
    assert.equal(await status(), 'success')
})
test('accounting write failure allows retry', async t => {
    t.mock.method(db.financeEntry, 'create', () => { throw Error('offline') }, { times: 1 })
    await assert.rejects(deliver(), /offline/)
    noPayment()
    await deliver()
    assert.equal(store.income.length, 1)
})

test('HTTP routes require authentication and preserve raw webhook signatures', async t => {
    const { default: express } = await import('express')
    const { stripeWebhookRouter } = await import('../src/routes/stripe.routes.ts')
    const { errorHandler } = await import('../src/middleware/errorHandler.ts')
    const app = express()
    app.use('/api/stripe', express.raw({ type: 'application/json' }), stripeWebhookRouter)
    app.use(errorHandler)
    const server = app.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await new Promise(resolve => server.once('listening', resolve))
    const base = 'http://127.0.0.1:' + server.address().port + '/api/stripe'
    assert.equal((await fetch(base + '/checkout/' + session.id)).status, 401)
    const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: session } }, null, 2)
    const headers = { 'Content-Type': 'application/json' }
    const post = () => fetch(base + '/webhook', { method: 'POST', body, headers })
    assert.equal((await post()).status, 400)
    noPayment()
    headers['Stripe-Signature'] = stripe.webhooks.generateTestHeaderString({
        payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET,
    })
    assert.equal((await post()).status, 200)
    assert.equal(await status(), 'success')
})
test('expired session cannot be reopened by stale events', async () => {
    await deliver('expired', { ...unpaid, status: 'expired' })
    await deliver('completed', unpaid)
    assert.equal(await status(), 'expired')
    noPayment()
})
test('pre-migration signed sessions still require a valid booking and paid status', async () => {
    store.attempt = null
    const legacy = { ...metadata, returnId: undefined }
    await deliver('completed', { ...unpaid, metadata: legacy })
    noPayment()
    await assert.rejects(deliver('completed', { metadata: { ...legacy, shareId: 'wrong' } }), { code: 'STRIPE_METADATA' })
    await deliver('completed', { metadata: legacy })
    await deliver('completed', { metadata: legacy })
    assert.equal(store.income.length, 1)
})
