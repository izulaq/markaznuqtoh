const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const Module = require('node:module');

class Storage {
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; }
    setItem(key, value) { this[key] = String(value); }
    removeItem(key) { delete this[key]; }
}

function browserContext(fetch) {
    const localStorage = new Storage();
    const window = {
        location: { search: '', hash: '', href: 'https://example.invalid/' },
        history: { replaceState() {} },
        setTimeout, clearTimeout, setInterval, clearInterval,
        addEventListener() {}, removeEventListener() {}, dispatchEvent() {}
    };
    const context = vm.createContext({
        window, localStorage, sessionStorage: new Storage(), URL, URLSearchParams, fetch,
        document: { title: '', addEventListener() {}, removeEventListener() {} },
        CustomEvent: class {}, console, setTimeout, clearTimeout
    });
    vm.runInContext(fs.readFileSync(`${__dirname}\\google-auth.js`, 'utf8'), context);
    return { context, localStorage, auth: window.NuqthahGoogleAuth };
}

test('cached session returns before user query and refresh requests are deduplicated', async () => {
    let releaseProfile;
    let calls = 0;
    const { auth, localStorage } = browserContext(async () => {
        calls++;
        return { ok: true, json: async () => ({ access_token: 'fresh', expires_in: 3600 }) };
    });
    const session = { access_token: 'jwt', user: { id: 'auth-1', email: 'user@example.invalid' } };
    const client = {
        auth: { getSession: async () => ({ data: { session }, error: null }) },
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => new Promise(resolve => { releaseProfile = resolve; }) }) }) })
    };
    localStorage.setItem('nuqthah_current_user', JSON.stringify({ id: 5, auth_id: 'auth-1', email: session.user.email }));
    localStorage.setItem('nuqthah_google_drive_sealed_rt', JSON.stringify({ email: session.user.email, sealedToken: 'sealed' }));
    const user = await auth.getCurrentUser(client);
    assert.equal(user.id, 5);
    assert.equal(typeof releaseProfile, 'function');
    const [first, second] = await Promise.all([auth.refreshDriveAccessToken(session.user.email), auth.refreshDriveAccessToken(session.user.email)]);
    assert.equal(first, 'fresh');
    assert.equal(second, 'fresh');
    assert.equal(calls, 1);
    assert.equal(auth.getDriveAccessToken(session.user.email), 'fresh');
    releaseProfile({ data: { id: 5, name: 'User' }, error: null });
});

test('Drive retries an unauthorized request once with a refreshed token', async () => {
    let refreshes = 0;
    let token = 'old';
    const attempts = [];
    const { context } = browserContext(async (url, options) => {
        attempts.push(options.headers.Authorization);
        if (attempts.length === 1) return { status: 401, ok: false };
        if (url.includes('upload/')) return { ok: true, json: async () => ({ id: 'file' }) };
        return { ok: true, json: async () => ({ files: [] }) };
    });
    context.window.NuqthahGoogleAuth = {
        getDriveAccessToken: () => token,
        clearDriveAccessToken: () => { token = null; },
        refreshDriveAccessToken: async () => { refreshes++; token = 'new'; return token; }
    };
    vm.runInContext(fs.readFileSync(`${__dirname}\\quiz-drive-sync.js`, 'utf8'), context);
    const result = await context.window.NuqthahQuizDriveSync.syncFromDrive('user@example.invalid');
    assert.equal(result.status, 'synced');
    assert.equal(refreshes, 1);
    assert.deepEqual(attempts, ['Bearer old', 'Bearer new', 'Bearer new']);
});

test('Drive distinguishes refresh failures from missing authorization', async () => {
    let unavailable = true;
    const { context } = browserContext(async () => { throw new Error('Drive should not be called'); });
    context.window.NuqthahGoogleAuth = {
        getDriveAccessToken: () => null,
        refreshDriveAccessToken: async () => {
            if (unavailable) throw new Error('Network unavailable');
            return null;
        }
    };
    context.console = { ...console, error() {} };
    vm.runInContext(fs.readFileSync(`${__dirname}\\quiz-drive-sync.js`, 'utf8'), context);
    assert.equal((await context.window.NuqthahQuizDriveSync.syncFromDrive('user@example.invalid')).status, 'error');
    unavailable = false;
    assert.equal((await context.window.NuqthahQuizDriveSync.syncFromDrive('user@example.invalid')).status, 'needs_reconnect');
});

test('sealed refresh tokens are authenticated, account-bound and revocable', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DRIVE_TOKEN_SECRET = 'test-secret';
    process.env.GOOGLE_CLIENT_ID = 'test-client';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
    const originalLoad = Module._load;
    const originalFetch = global.fetch;
    let googleResponse = { access_token: 'google-access', expires_in: 3600 };
    Module._load = function (request, parent, isMain) {
        if (request === 'dotenv') return { config() {} };
        if (request === '@supabase/supabase-js') return {
            createClient: () => ({ auth: { getUser: async jwt => ({
                data: { user: jwt === 'valid' ? { id: 'user-1', email: 'USER@example.invalid' } :
                    jwt === 'other' ? { id: 'user-2', email: 'other@example.invalid' } : null },
                error: null
            }) } })
        };
        if (request === 'midtrans-client') return { Snap: class {} };
        if (request === 'nodemailer') return { createTransport: () => ({}) };
        return originalLoad.call(this, request, parent, isMain);
    };
    let server;
    try {
        const app = require('./nuqthah-backend/server.js');
        Module._load = originalLoad;
        global.fetch = async () => ({
            ok: !googleResponse.error,
            status: googleResponse.error ? 400 : 200,
            json: async () => googleResponse
        });
        server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        });
        const post = (path, body, jwt = 'valid') => new Promise((resolve, reject) => {
            const request = http.request({
                hostname: '127.0.0.1', port: server.address().port, path, method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` }
            }, response => {
                let data = '';
                response.on('data', chunk => { data += chunk; });
                response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
            });
            request.on('error', reject);
            request.end(JSON.stringify(body));
        });
        const sealed = await post('/api/google-drive/seal-refresh-token', { refresh_token: 'refresh-secret' });
        assert.equal(sealed.status, 200);
        assert.ok(!sealed.body.sealed_token.includes('refresh-secret'));
        const token = { sealed_token: sealed.body.sealed_token };
        assert.equal((await post('/api/google-drive/refresh-token', token)).body.access_token, 'google-access');
        assert.deepEqual((await post('/api/google-drive/refresh-token', token, 'other')).body, { needs_reconnect: true });
        const parts = token.sealed_token.split('.');
        parts[1] = `${parts[1][0] === 'A' ? 'B' : 'A'}${parts[1].slice(1)}`;
        assert.equal((await post('/api/google-drive/refresh-token', { sealed_token: parts.join('.') })).status, 401);
        assert.equal((await post('/api/google-drive/seal-refresh-token', { refresh_token: '' })).status, 400);
        assert.equal((await post('/api/google-drive/seal-refresh-token', { refresh_token: 'x' }, 'invalid')).status, 401);
        googleResponse = { error: 'invalid_grant' };
        assert.deepEqual((await post('/api/google-drive/refresh-token', token)).body, { needs_reconnect: true });
        delete process.env.DRIVE_TOKEN_SECRET;
        assert.equal((await post('/api/google-drive/refresh-token', token)).status, 503);
    } finally {
        Module._load = originalLoad;
        global.fetch = originalFetch;
        if (server) await new Promise(resolve => server.close(resolve));
    }
});
