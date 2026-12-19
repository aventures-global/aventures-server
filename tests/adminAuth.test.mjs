import assert from 'node:assert/strict'
import {test} from 'node:test'
import {once} from 'node:events'
import express from 'express'
import {portalAuth} from '../src/routes/portalAuth.ts'

for (const portal of ['admin', 'client']) test(portal + ' proxy isolates origin, cookies, refresh and logout', async t => {
    process.env.CLIENT_ORIGIN = 'http://localhost:5173'
    process.env.ADMIN_ORIGIN = 'http://localhost:5174'
    process.env.NEON_AUTH_URL = 'https://identity.invalid/auth'
    const pathPrefix = '/api/' + portal + '-auth'
    const own = portal === 'admin' ? process.env.ADMIN_ORIGIN : process.env.CLIENT_ORIGIN
    const other = portal === 'client' ? process.env.ADMIN_ORIGIN : process.env.CLIENT_ORIGIN
    const server = express().use(pathPrefix, portalAuth(portal)).listen(0,'127.0.0.1')
    t.after(() => server.close())
    await once(server,'listening')
    const request = global.fetch
    const base = 'http://127.0.0.1:' + server.address().port + pathPrefix
    const calls = []
    t.mock.method(global, 'fetch', async (url, init) => {
        calls.push([url.pathname, init.headers.Cookie])
        const headers = new Headers({'set-auth-jwt':'fixture'})
        headers.append('set-cookie','__Secure-neon-auth.session_token=fixture; Domain=identity.invalid; Path=/; Max-Age=' + (url.pathname.endsWith('sign-out') ? 0 : 600))
        headers.append('set-cookie','unrelated=fixture')
        return Response.json({}, {headers})
    })
    for (const origin of [other,'null','https://example.invalid']) {
        assert.equal((await request(base+'/get-session',{headers:{origin}})).status,403)
    }
    const headers = {origin:own, 'content-type':'application/json',
        cookie:'__Secure-aventures-client.session_token=client; __Secure-aventures-admin.session_token=admin'}
    assert.equal((await request(base+'/admin/list-users',{headers})).status,404)
    const malformed = await request(base+'/sign-in/email', {headers,method:'POST',body:'{"password":"fixture"'})
    assert.equal(malformed.status,400)
    assert.doesNotMatch(await malformed.text(), /fixture/)
    assert.equal(calls.length,0)
    for (const path of ['/get-session','/token','/sign-out']) {
        const response = await request(base+path,{headers,method:path==='/sign-out'?'POST':'GET'})
        assert.equal(response.status,200)
        assert.equal(response.headers.get('access-control-allow-origin'),headers.origin)
        assert.equal(response.headers.get('access-control-allow-credentials'),'true')
        assert.equal(response.headers.get('set-auth-jwt'),'fixture')
        assert.deepEqual(calls.at(-1),['/auth'+path,'__Secure-neon-auth.session_token='+portal])
        const cookies = response.headers.getSetCookie()
        assert.equal(cookies.length,1)
        assert.ok(cookies[0].startsWith('__Secure-aventures-'+portal+'.session_token='))
        assert.doesNotMatch(cookies[0],/domain=/i)
        assert.ok(cookies[0].includes('Path='+pathPrefix+'; Secure; HttpOnly; SameSite=Lax'))
        if (path==='/sign-out') assert.match(cookies[0],/Max-Age=0/)
    }
})
