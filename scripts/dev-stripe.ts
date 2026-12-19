import 'dotenv/config'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { getStripe } from '../src/lib/stripe.js'
import { prisma } from '../src/lib/prisma.js'
import app from '../src/app.js'

const types = ['checkout.session.completed', 'checkout.session.async_payment_succeeded',
    'checkout.session.async_payment_failed', 'checkout.session.expired']
const port = Number(process.env.PORT || 3001)
const host = new URL(process.env.DATABASE_URL!).hostname
if (process.env.NODE_ENV !== 'development' || !process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_') ||
    !['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    throw Error('Requires development, a Stripe sandbox key and a local database')
}
const endpoint = 'http://127.0.0.1:' + port + '/api/stripe/webhook'
const stripe = getStripe()

// Explicit fallback for machines where the Stripe CLI cannot run. Only Stripe's
// authenticated Events API supplies data. The transport signature is local.
async function relay(secret: string) {
    const seen = new Map<string, number>()
    let since = Math.floor(Date.now() / 1000) - (process.argv.includes('--replay-day') ? 86400 : 300)
    for (;;) {
        const now = Math.floor(Date.now() / 1000)
        try {
            const pending = []
            for await (const event of stripe.events.list({ types, created: { gte: since }, limit: 100 })) {
                if (event.livemode || seen.has(event.id) || event.data.object.object !== 'checkout.session') continue
                const session = event.data.object
                if (!session.id.startsWith('cs_test_')) continue
                const row = await prisma.stripeCheckout.findUnique({ where: { sessionId: session.id } })
                if (row && row.bookingId === session.metadata?.bookingId) pending.push(event)
            }
            let retry = false
            for (const event of pending.reverse()) {
                const payload = JSON.stringify(event)
                const signature = stripe.webhooks.generateTestHeaderString({ payload, secret })
                const response = await fetch(endpoint, { method: 'POST', body: payload, redirect: 'error',
                    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
                    signal: AbortSignal.timeout(15000) })
                if (!response.ok || !(await response.json() as { handled?: boolean }).handled) {
                    console.error('Local relay rejected', event.type, response.status)
                    retry = true
                    continue
                }
                seen.set(event.id, event.created)
                console.log('Local sandbox relay', event.type, response.status)
            }
            if (!retry) since = now - 60
            for (const [id, created] of seen) if (created < since) seen.delete(id)
        } catch {
            console.error('Sandbox event relay failed. Retrying.')
        }
        await sleep(4000)
    }
}

function listen(secret: string, pull: boolean) {
    process.env.STRIPE_WEBHOOK_SECRET = secret
    app.listen(port, '127.0.0.1', () => {
        console.log('Dev API listening on', port, pull ? 'Events API / local signature' : 'Stripe CLI')
        if (pull) void relay(secret)
    })
}

if (process.argv.includes('--pull')) {
    listen('whsec_' + randomBytes(32).toString('hex'), true)
} else {
    const child = spawn('stripe', ['listen', '--events', types.join(','), '--forward-to', endpoint],
        { env: { PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
            SystemRoot: process.env.SystemRoot, STRIPE_API_KEY: process.env.STRIPE_SECRET_KEY }, windowsHide: true })
    let ready = false
    function output(chunk: Buffer) {
        // Only emit delivery metadata. CLI output also contains the signing secret.
        const text = chunk.toString().replace(/\x1b\[[0-9;]*m/g, '')
        const key = text.match(/whsec_[a-zA-Z0-9]+/)?.[0]
        for (const line of text.split(/\r?\n/)) {
            const eventType = types.find(type => line.includes(type))
            const status = line.match(/\[(\d{3})\]\s+POST\s+/)?.[1]
            if (eventType || status) console.log(new Date().toISOString(), 'Stripe CLI', eventType ?? 'POST', status ?? '')
        }
        if (!ready && key) {
            ready = true
            listen(key, false)
        }
    }
    child.stdout.on('data', output)
    child.stderr.on('data', output)
    child.on('error', () => { console.error('Stripe CLI unavailable. Use --pull for local relay.'); process.exit(1) })
    child.on('exit', () => { console.error('Stripe listener stopped'); process.exit(1) })
    process.on('exit', () => child.kill())
}
