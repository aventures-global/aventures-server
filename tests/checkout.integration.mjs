import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

const url = process.env.CHECKOUT_TEST_DATABASE_URL
if (!url || new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/aventures_test') {
    throw Error('Requires a disposable local CHECKOUT_TEST_DATABASE_URL ending in /aventures_test')
}
process.env.DATABASE_URL = url
process.env.STRIPE_SECRET_KEY = 'sk_test_checkout'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
const { prisma } = await import('../src/lib/prisma.ts')
const { getStripe } = await import('../src/lib/stripe.ts')
const { default: checkout } = await import('../src/services/stripeCheckoutService.ts')
const { default: payments } = await import('../src/services/paymentService.ts')
const stripe = getStripe()
const sessions = new Map()
const keys = []
let timeout = false
const uid = process.argv[2] || randomUUID()
const pay = () => checkout.createShareCheckoutSession(uid, uid)
const booking = () => prisma.booking.findUniqueOrThrow({ where: { id: uid } })
const remote = id => sessions.get(id)
const open = id => ({ id, url: 'https://example.invalid/' + id, status: 'open',
    expires_at: Date.now()/1000 + 3600, amount_total: 10000, payment_status: 'unpaid' })
Object.assign(stripe.checkout.sessions, {
    async create(params, { idempotencyKey: key }) {
        keys.push(key)
        await delay(80)
        const id = 'cs_test_' + key
        if (!sessions.has(id)) sessions.set(id, { ...open(id), metadata: params.metadata,
            mode: 'payment', currency: 'usd', client_reference_id: params.metadata.bookingId,
            amount_total: params.line_items[0].price_data.unit_amount })
        if (timeout) { timeout = false; throw Error('response lost') }
        return remote(id)
    },
    async retrieve(id) { return remote(id) ?? open(id) },
    async expire(id) {
        assert.equal(remote(id).status, 'open')
        return Object.assign(remote(id), { status: 'expired' })
    },
})
async function deliver(session, event = 'completed') {
    const payload = JSON.stringify({ type: 'checkout.session.' + event, data: { object: session } })
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET })
    return checkout.handleWebhookEvent(Buffer.from(payload), signature)
}
if (process.send) {
    process.send('ready')
    await once(process, 'message')
    const result = await pay()
    process.send({ id: result.sessionId, creates: keys.length })
    await prisma.$disconnect()
    process.disconnect()
} else {
    test('Postgres checkout lifecycle', async t => {
        t.after(() => prisma.$disconnect())
        await prisma.financeCategory.upsert({
            where: { type_name: { type: 'INCOME', name: 'Customer payments' } }, update: {},
            create: { type: 'INCOME', name: 'Customer payments', isSystem: true },
        })
        await prisma.user.create({ data: { id: uid } })
        await prisma.quotation.create({ data: {
            id: uid, number: uid, title: uid, customerName: 'Test', customerEmail: 'test@example.invalid',
            customerUserId: uid, booking: { create: { id: uid, title: uid, totalCents: 10000, customerUserId: uid } },
            shares: { create: { id: uid, tokenHash: createHash('sha256').update(uid).digest('hex'),
                expiresAt: new Date(Date.now()+86400000) } },
        } })
        await t.test('two server processes create once', async () => {
            const children = [1,2].map(() => fork(new URL(import.meta.url), [uid]))
            t.after(() => children.forEach(child => { if (child.connected) child.kill() }))
            await Promise.all(children.map(child => once(child, 'message')))
            const results = await Promise.all(children.map(async child => {
                child.send('start')
                return (await once(child, 'message'))[0]
            }))
            assert.equal(results[0].id, results[1].id)
            assert.equal(results[0].creates + results[1].creates, 1)
            const row = await prisma.stripeCheckout.findUniqueOrThrow({ where: { sessionId: results[0].id } })
            sessions.set(row.sessionId, { ...open(row.sessionId), mode: 'payment', currency: 'usd',
                client_reference_id: uid, metadata: { bookingId: uid, customerUserId: uid,
                    quotationId: uid, shareId: uid, returnId: row.returnId } })
        })
        const { financialTests } = await import('./financialFlow.mjs')
        await financialTests(t, { uid, remote, deliver })
        keys.length = 0
        const first = remote((await pay()).sessionId)
        await t.test('rapid clicks, concurrent tabs, refresh and reopen reuse one URL', async () => {
            const results = await Promise.all(Array.from({ length: 8 }, pay))
            assert.ok(results.every(r => r.url === first.url))
            assert.equal(keys.length, 0)
        })
        await t.test('expired replacement and timeout retry preserve key', async () => {
            first.status = 'expired'
            timeout = true
            await assert.rejects(pay(), { code: 'STRIPE_ERROR' })
            const [a,b] = await Promise.all([pay(), pay()])
            assert.equal(a.sessionId, b.sessionId)
            assert.notEqual(a.sessionId, first.id)
            assert.equal(keys.length, 2)
            assert.equal(keys[0], keys[1])
        })
        const second = remote((await pay()).sessionId)
        await t.test('manual partial payment expires checkout and permits remaining balance', async () => {
            await payments.recordPayment({ bookingId: uid, amountCents: 2500, method: 'CASH' })
            assert.equal(second.status, 'expired')
            assert.equal((await pay()).amountCents, 7500)
        })
        await t.test('cancellation invalidates open checkout', async () => {
            const session = remote((await pay()).sessionId)
            await prisma.booking.update({ where: { id: uid }, data: { status: 'CANCELLED' } })
            await checkout.reconcileOutstanding()
            assert.equal(session.status, 'expired')
            await assert.rejects(pay(), { code: 'BOOKING_CANCELLED' })
            await prisma.booking.update({ where: { id: uid }, data: { status: 'PENDING' } })
        })
        await t.test('fully paid booking blocks checkout until payment is voided', async () => {
            const receipt = await payments.recordPayment({ bookingId: uid, method: 'CASH', amountCents: 7500 })
            await assert.rejects(pay(), { code: 'ALREADY_PAID' })
            await payments.void({ id: uid }, receipt.id, { reason: 'fixture reversal' })
            assert.equal((await booking()).paidCents, 2500)
        })
        async function competing(session) {
            const old = await prisma.stripeCheckout.findUniqueOrThrow({ where: { sessionId: session.id } })
            const returnId = randomUUID()
            const sessionId = 'cs_test_' + returnId
            await prisma.stripeCheckout.create({ data: { ...old, sessionId, returnId } })
            const copy = { ...session, id: sessionId, metadata: { ...session.metadata, returnId } }
            sessions.set(sessionId, copy)
            return copy
        }
        const pending = remote((await pay()).sessionId)
        await t.test('async processing blocks retries until confirmed failure', async () => {
            const other = await competing(pending)
            Object.assign(pending, { status: 'complete', payment_intent: 'pi_' + randomUUID() })
            await deliver(pending)
            assert.equal(other.status, 'expired')
            await assert.rejects(pay(), { code: 'PAYMENT_PROCESSING' })
            await assert.rejects(pay(), { code: 'PAYMENT_PROCESSING' })
            await deliver(pending, 'async_payment_failed')
        })
        const last = remote((await pay()).sessionId)
        const succeed = s => Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: 'pi_' + randomUUID() })
        const simultaneous = await competing(last)
        const repeatedIntent = await competing(last)
        await t.test('duplicate webhook and paid booking', async () => {
            succeed(last)
            succeed(simultaneous)
            succeed(repeatedIntent).payment_intent = last.payment_intent
            await Promise.all([deliver(last), deliver(last)])
            assert.equal((await booking()).paidCents, 2500 + 2 * 7500)
            await assert.rejects(pay(), { code: 'ALREADY_PAID' })
        })
        await t.test('distinct late success is retained and flagged', async () => {
            await deliver(simultaneous)
            assert.equal((await booking()).paidCents, 2500 + 2 * 7500)
            assert.equal((await booking()).paymentStatus, 'OVERPAID')
            await assert.rejects(pay(), { code: 'ALREADY_PAID' })
        })
        await t.test('Tokyo USD 100 signed HTTP checkout and duplicate delivery', async () => {
            const { default: app } = await import('../src/app.ts')
            const server = app.listen(0, '127.0.0.1')
            await once(server, 'listening')
            try {
                const id = randomUUID()
                const title = 'QA Tokyo, Japan | 2 adults | 14-18 June 2027'
                await prisma.user.create({ data: { id, preferredCurrency: 'PHP' } })
                await prisma.quotation.create({ data: {
                    id, number: id, title, customerName: 'QA', customerEmail: 'testing@aventurestravel.com',
                    customerUserId: id, totalCents: 10000, subtotalCents: 10000,
                    booking: { create: { id, title, totalCents: 10000, customerUserId: id } },
                    shares: { create: { id, tokenHash: createHash('sha256').update(id).digest('hex'),
                        expiresAt: new Date(Date.now()+86400000) } },
                } })
                await assert.rejects(checkout.createShareCheckoutSession(uid,id), {code:'FORBIDDEN'})
                const start = () => checkout.createShareCheckoutSession(id,id)
                const session = remote((await start()).sessionId)
                assert.equal(session.metadata.preferredCurrency,'PHP')
                assert.equal(session.amount_total,10000)
                assert.equal(session.currency,'usd')
                const body = JSON.stringify({ type:'checkout.session.completed',data:{object:{
                    ...session,status:'complete',payment_status:'paid',payment_intent:'pi_'+randomUUID(),
                }}})
                const signature = stripe.webhooks.generateTestHeaderString({payload:body,secret:process.env.STRIPE_WEBHOOK_SECRET})
                const post = sig => fetch('http://127.0.0.1:'+server.address().port+'/api/stripe/webhook',{
                    method:'POST',body,headers:{'content-type':'application/json','stripe-signature':sig},
                })
                assert.equal((await post('invalid')).status,400)
                const first = performance.now()
                const result = await post(signature)
                assert.equal(result.status,200)
                assert.equal((await result.json()).handled,true)
                console.log('Local first HTTP acknowledgment ms',Math.round(performance.now()-first))
                assert.equal((await post(signature)).status,200)
                const b = await prisma.booking.findUniqueOrThrow({where:{id}})
                assert.equal(b.paymentStatus,'PAID')
                assert.equal(b.paidCents,b.totalCents)
                const rows = await prisma.payment.findMany({where:{bookingId:id},include:{financeEntry:true}})
                assert.equal(rows.length,1)
                assert.equal(rows[0].financeEntry.amountCents,10000)
                assert.equal(rows[0].financeEntry.type,'INCOME')
                assert.equal(await prisma.stripeCheckout.count({where:{bookingId:id,state:'PAID'}}),1)
                assert.equal(await prisma.auditLog.count({where:{action:{startsWith:'payment.'},
                    metadata:{path:['bookingId'],equals:id}}}),1)
                await assert.rejects(start(),{code:'ALREADY_PAID'})
            } finally { server.close() }
        })
    })
}
