const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const page = fs.readFileSync(`${__dirname}\\halaman_belajar.html`, 'utf8');
const backend = fs.readFileSync(`${__dirname}\\nuqthah-backend\\server.js`, 'utf8');

class Storage {
    constructor() { this.values = new Map(); }
    getItem(key) { return this.values.get(key) ?? null; }
    setItem(key, value) { this.values.set(key, String(value)); }
    removeItem(key) { this.values.delete(key); }
}

function paymentPage({ session = new Storage(), fetch = async () => ({ ok: true, json: async () => ({ active: false }) }) } = {}) {
    const toasts = [];
    const timers = new Map();
    const timeouts = [];
    let nextTimer = 1;
    const elements = new Map();
    const context = vm.createContext({
        URLSearchParams, Date, JSON, Boolean, String, console, reloads: 0,
        localStorage: new Storage(), sessionStorage: session, fetch,
        document: { getElementById(id) {
            if (!elements.has(id)) elements.set(id, { innerHTML: '', textContent: '', classList: { add() {}, remove() {}, toggle() {} } });
            return elements.get(id);
        } },
        window: { location: { reload() { context.reloads++; } } },
        setInterval(fn) { const id = nextTimer++; timers.set(id, fn); return id; },
        clearInterval(id) { timers.delete(id); },
        setTimeout(fn) { timeouts.push(fn); },
        showToast(...args) { toasts.push(args); },
        saveAccessCache() {}
    });
    vm.runInContext(`
        let isUserHasAccess = false, paymentAccessBlocked = false;
        let paymentBlockedWarningShown = false, paymentAccessAwaitingVerification = false;
        let pendingPaymentInfo = null, pendingPaymentStatusInterval = null;
        let currentUser = { email: 'user@example.invalid' };
        const courseId = 'course-1', pendingPaymentStorageKey = 'payment', BACKEND_BASE_URL = 'https://example.invalid';
        ${page.slice(page.indexOf('        function updateAccessActionButtons()'), page.indexOf('        async function handleCourseAccessClick()'))}
    `, context);
    return {
        context, timers, toasts, timeouts, session,
        run(code) { return vm.runInContext(code, context); }
    };
}

test('initialization skips payment restoration for full access while loading the video', async () => {
    for (const access of [true, false]) {
        const elements = new Map();
        const context = vm.createContext({
            console, URLSearchParams, Date, String, Boolean, Number, Set,
            localStorage: new Storage(),
            window: { YT: {} },
            document: { getElementById(id) {
                if (!elements.has(id)) elements.set(id, {
                    classList: { add() {}, remove() {}, toggle() {} }, style: {},
                    removeAttribute() {}, setAttribute() {}
                });
                return elements.get(id);
            } },
            supabaseClient: { from(table) {
                const data = table === 'courses'
                    ? [{ course_id: 'course-1', title: 'Course' }]
                    : table === 'modules'
                        ? [{ id: 1, course_id: 'course-1', youtube_url: 'video-id', is_free_trial: false }]
                        : [];
                const query = { select() { return this; }, order() { return this; }, in() { return this; },
                    then(resolve) { return Promise.resolve({ data, error: null }).then(resolve); } };
                return query;
            } },
            verifyUserCourseAccess: async () => access,
            parseBundleInfo: () => ({ isBundle: false, bundledIds: [] }),
            getPracticeCourseGroupIds: id => [id],
            getCoursePdfInfos: () => [],
            recordRecentlyOpenedCourse() {}, loadCompletedModules() {}, renderModulesList() {},
            renderCurrentModuleDetails() {}, updateModuleWatchProgress() {}, updateAccessActionButtons() {},
            loadPracticeQuizzes: async () => {}, showLoader() {}, removePlayerPlaceholder() {},
            extractYouTubeId: id => id, learningStorageKey: key => key, getResumeKey: id => String(id),
            createOrLoadYtPlayer() { context.videoLoads++; }, schedulePlayerReadyTimeout() {},
            restorePendingPayment: async () => { context.restores++; },
            clearPendingPayment: () => { context.clears++; },
            showToast: (...args) => { throw new Error(`unexpected toast: ${args}`); },
            videoLoads: 0, restores: 0, clears: 0
        });
        const init = page.slice(page.indexOf('        async function initializePageData('), page.lastIndexOf('        /*', page.indexOf('        function toggleSubjectAccordion(')));
        const loadModule = page.slice(page.indexOf('        function loadModule(index)'), page.indexOf('        function retryLoadVideo()'));
        vm.runInContext(`
            const courseId = 'course-1';
            let courseData, isBundleCourse = false, bundledCourseIds = [], bundledCoursesMap = {};
            let parentBundleIdsContainingCurrentCourse = [], userAccessibleCourseIds = [], isUserHasAccess = false;
            let currentCoursePdfInfos = [], activeCoursePdfIndex = null, currentModules = [], currentModuleSections = [];
            let activeModuleIndex = 0, quizTriggeredForCurrentModule = false, qualityBannerShownForVideo = '';
            let qualityBannerDismissedForVideo = false, player = null, isYtApiReady = true, pendingVideoInit = null;
            const progressSlider = {}, playerPlayedProgress = { style: {} }, playerBufferProgress = { style: {} };
            const timeCurrentEl = {}, timeDurationEl = {}, playerContainer = { classList: { remove() {} } };
            const playerError = { classList: { add() {}, remove() {} } };
            ${init}
            ${loadModule}
        `, context);
        await vm.runInContext('initializePageData()', context);
        assert.equal(context.restores, access ? 0 : 1);
        assert.equal(context.clears, access ? 1 : 0);
        assert.equal(context.videoLoads, access ? 1 : 0);
    }
});

test('full access prevents all payment requests and stops polling', async () => {
    let requests = 0;
    const p = paymentPage({ fetch: async () => { requests++; throw new Error('unexpected request'); } });
    p.run("savePendingPayment({ orderId: 'NUQTHAH-1', userEmail: currentUser.email }); isUserHasAccess = true");
    assert.equal(p.timers.size, 1);
    assert.equal(await p.run('restorePendingPayment(true)'), false);
    assert.equal(await p.run('checkPendingPaymentStatus()'), false);
    p.run('startPendingPaymentStatusChecks(); refreshAccessAfterExternalPayment(true, "NUQTHAH-1")');
    assert.equal(p.timers.size, 0);
    assert.equal(requests, 0);
    assert.equal(p.toasts.length, 0);
    assert.equal(p.timeouts.length, 0);
});

test('unavailable session storage does not permit an unbounded reload', async () => {
    const session = { getItem() { throw new Error('storage unavailable'); } };
    const p = paymentPage({ session, fetch: async () => ({ ok: true, json: async () => ({
        status: 'success', access_granted: true, order_id: 'NUQTHAH-5'
    }) }) });
    p.context.console = { ...console, error() {} };
    await p.run('restorePendingPayment(true)');
    assert.equal(p.timeouts.length, 0);
    assert.equal(p.run('isUserHasAccess'), false);
    assert.equal(p.run('paymentAccessAwaitingVerification'), true);
    assert.equal(p.toasts[0][2], 'Pembaruan Akses');
});

test('successful payment reloads once per transaction, even if access verification later fails', async () => {
    const session = new Storage();
    const response = { active: false, status: 'success', access_granted: true, order_id: 'NUQTHAH-1' };
    const fetch = async () => ({ ok: true, json: async () => response });
    const first = paymentPage({ session, fetch });
    assert.equal(await first.run('restorePendingPayment(true)'), false);
    assert.equal(first.run('isUserHasAccess'), true);
    assert.equal(first.toasts.filter(t => t[2] === 'Pembayaran Berhasil').length, 1);
    assert.equal(first.timeouts.length, 1);
    first.timeouts[0]();
    assert.equal(first.run('reloads'), 1);
    const second = paymentPage({ session, fetch });
    await second.run('restorePendingPayment(true)');
    assert.equal(second.run('isUserHasAccess'), false);
    assert.equal(second.timeouts.length, 0);
    assert.equal(second.toasts.filter(t => t[2] === 'Pembayaran Berhasil').length, 0);
    assert.equal(second.run('paymentAccessAwaitingVerification'), true);
});

test('payment status success uses its order id and stops polling', async () => {
    const p = paymentPage({ fetch: async () => ({ ok: true, json: async () => ({
        status: 'success', access_granted: true, order_id: 'NUQTHAH-2'
    }) }) });
    p.run("savePendingPayment({ orderId: 'NUQTHAH-2', userEmail: currentUser.email })");
    await p.run('checkPendingPaymentStatus()');
    assert.equal(p.timers.size, 0);
    assert.equal(p.session.getItem('nuqthah_payment_unlocked_course-1_NUQTHAH-2'), '1');
    assert.equal(p.timeouts.length, 1);
});

test('free trial keeps polling and restores an active Midtrans checkout', async () => {
    let response = { active: false };
    const p = paymentPage({ fetch: async () => ({ ok: true, json: async () => response }) });
    await p.run('restorePendingPayment(true)');
    assert.equal(p.timers.size, 1);
    response = { active: true, order_id: 'NUQTHAH-7', token: 'snap-token', payment_type: 'bank_transfer' };
    assert.equal(await p.run('restorePendingPayment(true)'), true);
    assert.equal(p.run('pendingPaymentInfo.orderId'), 'NUQTHAH-7');
    assert.equal(p.run('pendingPaymentInfo.token'), 'snap-token');
    assert.equal(p.timers.size, 1);
});

test('blocked access remains locked, stops polling, and warns once per course per session', async () => {
    const session = new Storage();
    const fetch = async () => ({ ok: true, json: async () => ({
        status: 'success', access_granted: false, order_id: 'NUQTHAH-3'
    }) });
    const first = paymentPage({ session, fetch });
    first.run("savePendingPayment({ orderId: 'NUQTHAH-3', userEmail: currentUser.email })");
    await first.run('checkPendingPaymentStatus()');
    await first.run('restorePendingPayment(true)');
    first.run('startPendingPaymentStatusChecks()');
    assert.equal(first.run('isUserHasAccess'), false);
    assert.equal(first.timers.size, 0);
    assert.equal(first.timeouts.length, 0);
    assert.equal(first.toasts.filter(t => t[2] === 'Akses Diblokir').length, 1);
    const second = paymentPage({ session, fetch });
    await second.run('restorePendingPayment(true)');
    assert.equal(second.toasts.length, 0);
});

test('a late pending response cannot restart polling after access changes or is blocked', async () => {
    for (const result of ['access', 'blocked']) {
        let resolve;
        const p = paymentPage({ fetch: () => new Promise(r => { resolve = r; }) });
        const request = p.run('restorePendingPayment(true)');
        if (result === 'access') p.run('isUserHasAccess = true; clearPendingPayment(true)');
        else p.run("refreshAccessAfterExternalPayment(false, 'NUQTHAH-3')");
        resolve({ ok: true, json: async () => ({ active: true, order_id: 'NUQTHAH-4' }) });
        await request;
        assert.equal(p.timers.size, 0);
        assert.equal(p.run('pendingPaymentInfo'), null);
    }
});

test('successful backend responses contain order_id for stored and newly settled transactions', async () => {
    for (const status of ['success', 'pending']) {
        for (const route of ['/api/pending-transaction', '/api/transaction-status/:orderId']) {
            for (const granted of [true, false]) {
                let handler;
                const transaction = { order_id: 'NUQTHAH-123', user_id: 1, user_email: 'user@example.invalid', course_id: 'course-1', status };
                const query = {
                    select() { return this; }, eq() { return this; }, in() { return this; },
                    order() { return this; }, limit: async () => ({ data: [transaction], error: null }),
                    maybeSingle: async () => ({ data: transaction, error: null }),
                    update() { return this; },
                    then(resolve) { return Promise.resolve({ error: null }).then(resolve); }
                };
                const context = vm.createContext({
                    app: { get(path, fn) { handler = fn; } },
                    supabaseAdmin: { from: () => query },
                    grantTransactionAccessSafely: async () => granted,
                    snap: { transaction: { status: async () => ({ transaction_status: 'settlement' }) } },
                    parseMidtransExpiryTime: () => null, console, Date, String, Boolean
                });
                const start = backend.indexOf(`app.get('${route}'`);
                const end = backend.indexOf('\n});', start) + '\n});'.length;
                assert.ok(start >= 0 && end > start);
                vm.runInContext(backend.slice(start, end), context);
                let body;
                const res = { json(data) { body = data; }, status() { return this; } };
                await handler({ params: { orderId: transaction.order_id }, query: { email: transaction.user_email, course_id: transaction.course_id } }, res);
                assert.equal(body.status, 'success');
                assert.equal(body.active, false);
                assert.equal(body.access_granted, granted);
                assert.equal(body.order_id, transaction.order_id);
            }
        }
    }
});
