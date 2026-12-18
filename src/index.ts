import 'dotenv/config'

import checkout from './services/stripeCheckoutService.js'
import app from './app.js'

const port = Number(process.env.PORT) || 3001

app.listen(port, () => {
    console.log(`Server listening on http://localhost:${port}`)
})

async function reconcileCheckouts() {
    try {
        await checkout.reconcileOutstanding()
    } catch {
        console.error('Unable to scan outstanding Stripe checkouts')
    } finally {
        setTimeout(reconcileCheckouts, 60000).unref()
    }
}
if (process.env.STRIPE_SECRET_KEY) void reconcileCheckouts()
