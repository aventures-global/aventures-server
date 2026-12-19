import cors from 'cors'
import express, { Router } from 'express'
import rateLimit from 'express-rate-limit'

const paths = new Set([
    'GET /get-session', 'GET /token', 'POST /sign-in/email', 'POST /sign-in/social',
    'POST /sign-out', 'POST /sign-up/email', 'POST /send-verification-email',
    'POST /email-otp/verify-email', 'POST /email-otp/request-password-reset',
    'POST /email-otp/check-verification-otp', 'POST /email-otp/reset-password',
])
const prefix = '__Secure-neon-auth.'

// Keep each portal's provider session on the API host. Cookie paths alone
// aren't an authorization boundary, so also require the exact portal origin.
export function portalAuth(portal: 'admin' | 'client') {
    const router = Router()
    const path = '/api/' + portal + '-auth'
    const browserPrefix = '__Secure-aventures-' + portal + '.'
    const origin = portal === 'admin' ? process.env.ADMIN_ORIGIN : process.env.CLIENT_ORIGIN
    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store')
        if (!origin || req.get('origin') !== origin) {
            return res.sendStatus(403)
        }
        next()
    })
    router.use(cors({ origin: true, credentials: true, exposedHeaders: ['set-auth-jwt'] }))
    router.use(rateLimit({ windowMs: 60_000, limit: 90 }))
    // Parser errors can include raw credentials. Keep them out of the general logger.
    const parseJson = express.json({ limit: '16kb' })
    router.use((req, res, next) => {
        parseJson(req, res, (error?: { status?: number }) => {
            if (error) return res.sendStatus(error.status === 413 ? 413 : 400)
            next()
        })
    })
    router.use(async (req, res) => {
        if (!paths.has(req.method + ' ' + req.path)) return res.sendStatus(404)
        if (req.method === 'POST' && !req.is('application/json')) return res.sendStatus(415)
        const base = process.env.NEON_AUTH_URL
        if (!base?.startsWith('https://')) return res.sendStatus(503)
        const url = new URL(base.replace(/\/$/, '') + req.url)
        const cookies = (req.headers.cookie ?? '').split(';').map(s => s.trim())
            .filter(s => s.startsWith(browserPrefix))
            .map(s => prefix + s.slice(browserPrefix.length)).join('; ')
        try {
            const upstream = await fetch(url, {
                method: req.method,
                headers: {
                    Origin: req.get('origin')!,
                    Cookie: cookies,
                    'Content-Type': 'application/json',
                    'x-neon-auth-middleware': 'true',
                },
                body: req.method === 'POST' ? JSON.stringify(req.body ?? {}) : undefined,
                redirect: 'error',
                signal: AbortSignal.timeout(15000),
            })
            for (const value of upstream.headers.getSetCookie()) {
                const [pair, ...attrs] = value.split(';')
                if (!pair.startsWith(prefix)) continue
                const lifetime = attrs.filter(a => /^\s*(expires|max-age)=/i.test(a))
                res.append('Set-Cookie', [browserPrefix + pair.slice(prefix.length), ...lifetime, ' Path=' + path,
                    ' Secure', ' HttpOnly', ' SameSite=Lax'].join(';'))
            }
            const jwt = upstream.headers.get('set-auth-jwt')
            if (jwt) res.set('set-auth-jwt', jwt)
            res.status(upstream.status).type('application/json').send(await upstream.text())
        } catch {
            res.status(502).json({ message: 'Authentication unavailable' })
        }
    })
    return router
}
