import test from 'node:test'
import assert from 'node:assert/strict'
import { errorHandler } from '../src/middleware/errorHandler.ts'

test('unexpected errors log the route template without customer data', t => {
    const log = t.mock.method(console, 'error', () => {})
    const req = { method: 'POST', route: { path: '/:id' }, url: '/private?token=private' }
    const res = {
        status(code) { assert.equal(code, 500); return this },
        json(data) { assert.doesNotMatch(JSON.stringify(data), /private/) },
    }
    errorHandler(Object.assign(new Error('private'), { body: 'private' }), req, res)
    assert.deepEqual(log.mock.calls[0].arguments, ['INTERNAL_ERROR', { method: 'POST', route: '/:id' }])
})
