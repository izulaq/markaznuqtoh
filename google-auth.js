(function () {
    const CURRENT_USER_KEY = 'nuqthah_current_user';
    const DRIVE_TOKEN_KEY = 'nuqthah_google_drive_token';
    const SEALED_DRIVE_REFRESH_KEY = 'nuqthah_google_drive_sealed_rt';
    const DRIVE_API = 'https://markaznuqtoh.vercel.app/api/google-drive';
    let supabaseClient = null;
    let authGeneration = 0;
    let activeAuthId = null;
    const sealTasks = new Map();
    const refreshTasks = new Map();

    function trackSession(session) {
        const nextId = session?.user?.id || null;
        if (activeAuthId && activeAuthId !== nextId) {
            authGeneration++;
            sealTasks.clear();
            refreshTasks.clear();
        }
        activeAuthId = nextId;
    }

    const OAUTH_URL_PARAMS = [
        'access_token',
        'refresh_token',
        'expires_in',
        'expires_at',
        'token_type',
        'type',
        'code',
        'state',
        'error',
        'error_code',
        'error_description',
        'error_uri',
        'provider_token',
        'provider_refresh_token'
    ];

    function getOAuthParams() {
        const searchParams = new URLSearchParams(window.location.search);
        const hashParams = new URLSearchParams(window.location.hash.replace(/^#+/, ''));
        return { searchParams, hashParams };
    }

    function cleanOAuthUrl(clearHash = false) {
        const url = new URL(window.location.href);
        const originalSearch = url.search;
        const originalHash = url.hash;
        const { hashParams } = getOAuthParams();
        const hasOAuthHash = OAUTH_URL_PARAMS
            .some(key => hashParams.has(key));
        OAUTH_URL_PARAMS.forEach(key => {
            url.searchParams.delete(key);
        });
        if (clearHash || hasOAuthHash) url.hash = '';
        const nextUrl = `${url.pathname}${url.search}${url.hash}`;
        if (
            originalSearch !== url.search ||
            originalHash !== url.hash ||
            window.location.href.endsWith('#')
        ) {
            window.history.replaceState({}, document.title, nextUrl);
        }
    }

    function saveDriveAccessToken(session) {
        const token = session?.provider_token;
        const email = String(session?.user?.email || '').trim().toLowerCase();
        if (!token || !email) return;
        try {
            const existing = JSON.parse(localStorage.getItem(DRIVE_TOKEN_KEY) || 'null');
            if (existing?.token === token && existing?.email === email) return;
        } catch (error) {
            console.warn('Token Google Drive tersimpan tidak valid:', error);
        }
        localStorage.setItem(DRIVE_TOKEN_KEY, JSON.stringify({
            token,
            email,
            expiresAt: Date.now() + 50 * 60 * 1000
        }));
    }

    function getDriveAccessToken(email) {
        if (!email) return null;
        try {
            const stored = JSON.parse(localStorage.getItem(DRIVE_TOKEN_KEY) || 'null');
            return stored &&
                String(stored.email || '').trim().toLowerCase() === String(email).trim().toLowerCase() &&
                Number(stored.expiresAt) > Date.now()
                ? stored.token || null
                : null;
        } catch (error) {
            console.warn('Token Google Drive tersimpan tidak valid:', error);
            return null;
        }
    }

    function clearDriveAccessToken() {
        localStorage.removeItem(DRIVE_TOKEN_KEY);
    }

    function sealDriveRefreshToken(session) {
        const email = String(session?.user?.email || '').trim().toLowerCase();
        if (!email || !session?.provider_refresh_token || !session?.access_token) return;
        if (sealTasks.has(email)) return;
        const generation = authGeneration;
        const task = (async () => {
            const response = await fetch(`${DRIVE_API}/seal-refresh-token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
                body: JSON.stringify({ refresh_token: session.provider_refresh_token })
            });
            if (!response.ok) throw new Error(`Penyimpanan token Drive gagal (${response.status}).`);
            const data = await response.json();
            if (typeof data.sealed_token !== 'string' || !data.sealed_token) throw new Error('Respons token Drive tidak valid.');
            if (generation === authGeneration) {
                localStorage.setItem(SEALED_DRIVE_REFRESH_KEY, JSON.stringify({ email, sealedToken: data.sealed_token }));
            }
        })();
        sealTasks.set(email, task);
        task.catch(error => console.warn('Refresh token Google Drive belum dapat disimpan:', error))
            .finally(() => { if (sealTasks.get(email) === task) sealTasks.delete(email); });
    }

    function refreshDriveAccessToken(email) {
        const normalizedEmail = String(email || '').trim().toLowerCase();
        if (!normalizedEmail || !supabaseClient) return Promise.resolve(null);
        if (refreshTasks.has(normalizedEmail)) return refreshTasks.get(normalizedEmail);
        const generation = authGeneration;
        const task = (async () => {
            const pendingSeal = sealTasks.get(normalizedEmail);
            if (pendingSeal) await pendingSeal;
            let stored;
            try {
                stored = JSON.parse(localStorage.getItem(SEALED_DRIVE_REFRESH_KEY) || 'null');
            } catch (error) {
                console.warn('Refresh token Google Drive tersimpan tidak valid:', error);
                localStorage.removeItem(SEALED_DRIVE_REFRESH_KEY);
                return null;
            }
            if (!stored?.sealedToken || stored.email !== normalizedEmail) return null;
            const { data, error } = await supabaseClient.auth.getSession();
            if (error) throw error;
            const session = data.session;
            if (!session?.access_token || String(session.user?.email || '').trim().toLowerCase() !== normalizedEmail) return null;
            const response = await fetch(`${DRIVE_API}/refresh-token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
                body: JSON.stringify({ sealed_token: stored.sealedToken })
            });
            const result = await response.json();
            if (response.status === 401 && result.needs_reconnect === true) {
                if (generation === authGeneration && localStorage.getItem(SEALED_DRIVE_REFRESH_KEY) === JSON.stringify(stored)) {
                    localStorage.removeItem(SEALED_DRIVE_REFRESH_KEY);
                }
                return null;
            }
            if (!response.ok) throw new Error(`Pembaruan token Drive gagal (${response.status}).`);
            if (typeof result.access_token !== 'string' || !result.access_token) throw new Error('Respons token Drive tidak valid.');
            if (generation !== authGeneration) return null;
            localStorage.setItem(DRIVE_TOKEN_KEY, JSON.stringify({
                token: result.access_token,
                email: normalizedEmail,
                expiresAt: Date.now() + Math.max(60, (Number(result.expires_in) || 3600) - 300) * 1000
            }));
            return result.access_token;
        })();
        refreshTasks.set(normalizedEmail, task);
        task.then(
            () => { if (refreshTasks.get(normalizedEmail) === task) refreshTasks.delete(normalizedEmail); },
            () => { if (refreshTasks.get(normalizedEmail) === task) refreshTasks.delete(normalizedEmail); }
        );
        return task;
    }

    function waitForOAuthSession(client, timeoutMs = 2000) {
        return new Promise(resolve => {
            let completed = false;
            let subscription = null;
            const finish = session => {
                if (completed) return;
                completed = true;
                clearTimeout(timeout);
                if (subscription) subscription.unsubscribe();
                resolve(session || null);
            };
            const timeout = setTimeout(() => finish(null), timeoutMs);
            const result = client.auth.onAuthStateChange((event, session) => {
                if (event === 'SIGNED_IN' && session) finish(session);
                else if (event === 'INITIAL_SESSION') finish(session || null);
            });
            subscription = result.data.subscription;
            if (completed) subscription.unsubscribe();
        });
    }

    async function findUserByEmail(client, email) {
        const { data, error } = await client
            .from('users')
            .select('*')
            .eq('email', email)
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async function resolveGoogleUser(client, session, shouldSave = () => true) {
        if (!session || !session.user || !session.user.email) return null;

        const email = String(session.user.email).trim().toLowerCase();
        const metadata = session.user.user_metadata || {};
        const googleName = metadata.full_name || metadata.name || '';
        const avatarUrl = metadata.avatar_url || '';
        let dbUser = await findUserByEmail(client, email);

        if (dbUser) {
            if (!String(dbUser.name || '').trim() && googleName) {
                const { data, error } = await client
                    .from('users')
                    .update({ name: googleName })
                    .eq('id', dbUser.id)
                    .select('*')
                    .single();
                if (error) throw error;
                dbUser = data;
            }
        } else {
            const { data, error } = await client
                .from('users')
                .insert([{
                    email,
                    name: googleName || email.split('@')[0],
                    whatsapp: ''
                }])
                .select('*')
                .single();

            if (error) {
                if (error.code !== '23505') throw error;
                dbUser = await findUserByEmail(client, email);
                if (!dbUser) throw error;
                if (!String(dbUser.name || '').trim() && googleName) {
                    const { data: updatedUser, error: updateError } = await client
                        .from('users')
                        .update({ name: googleName })
                        .eq('id', dbUser.id)
                        .select('*')
                        .single();
                    if (updateError) throw updateError;
                    dbUser = updatedUser;
                }
            } else {
                dbUser = data;
            }
        }

        const currentUser = {
            id: dbUser.id,
            auth_id: session.user.id,
            email,
            name: dbUser.name || googleName,
            whatsapp: dbUser.whatsapp || '',
            avatar_url: avatarUrl
        };
        if (shouldSave()) localStorage.setItem(CURRENT_USER_KEY, JSON.stringify(currentUser));
        return currentUser;
    }

    async function getCurrentUser(client) {
        supabaseClient = client;
        const { searchParams, hashParams } = getOAuthParams();
        const callbackErrorCode = searchParams.get('error_code') || hashParams.get('error_code') ||
            searchParams.get('error') || hashParams.get('error');
        const callbackError = searchParams.get('error_description') || hashParams.get('error_description');
        if (callbackErrorCode === 'unexpected_failure') {
            cleanOAuthUrl();
            throw new Error('Login Google gagal di Supabase (unexpected_failure). Periksa Google Client ID/Secret, callback URI https://idwrkzekykarxnuoaysu.supabase.co/auth/v1/callback, dan Auth Logs.');
        }
        if (callbackErrorCode || callbackError) {
            cleanOAuthUrl();
            throw new Error(callbackError || `Login Google gagal (${callbackErrorCode || 'OAuth error'}).`);
        }

        const code = searchParams.get('code');
        const hasAccessTokenHash = hashParams.has('access_token');
        let { data, error } = await client.auth.getSession();
        if (error) throw error;

        let session = data.session;
        if (!session && code) {
            const exchange = await client.auth.exchangeCodeForSession(code);
            if (exchange.error) {
                cleanOAuthUrl();
                throw exchange.error;
            }
            session = exchange.data.session;
        }

        if (!session && hasAccessTokenHash) {
            session = await waitForOAuthSession(client);
            if (!session) {
                const refreshed = await client.auth.getSession();
                if (refreshed.error) throw refreshed.error;
                session = refreshed.data.session;
            }
        }

        trackSession(session);
        const generation = authGeneration;
        saveDriveAccessToken(session);
        sealDriveRefreshToken(session);
        cleanOAuthUrl();
        if (!session) {
            localStorage.removeItem(CURRENT_USER_KEY);
            return null;
        }
        if (!code && !hasAccessTokenHash && !searchParams.has('access_token')) {
            try {
                const cached = JSON.parse(localStorage.getItem(CURRENT_USER_KEY) || 'null');
                const email = String(session.user?.email || '').trim().toLowerCase();
                if (email && String(cached?.email || '').trim().toLowerCase() === email &&
                    (!cached.auth_id || cached.auth_id === session.user.id)) {
                    resolveGoogleUser(client, session, () => generation === authGeneration &&
                        localStorage.getItem(CURRENT_USER_KEY) === JSON.stringify(cached))
                        .catch(syncError => console.warn('Profil Google belum dapat disinkronkan:', syncError));
                    return cached;
                }
            } catch (cacheError) {
                console.warn('Cache akun Google tidak valid:', cacheError);
            }
        }
        return resolveGoogleUser(client, session);
    }

    function watch(client, onChange) {
        supabaseClient = client;
        const { data } = client.auth.onAuthStateChange((event, session) => {
            if (session || event === 'SIGNED_OUT' || event === 'INITIAL_SESSION') trackSession(session);
            const generation = authGeneration;
            window.setTimeout(async () => {
                try {
                    if (generation !== authGeneration) return;
                    if (session) {
                        saveDriveAccessToken(session);
                        sealDriveRefreshToken(session);
                        if (event === 'INITIAL_SESSION') return;
                        const user = await resolveGoogleUser(client, session, () => generation === authGeneration);
                        if (generation === authGeneration) await onChange(user);
                    } else if (event === 'SIGNED_OUT') {
                        await onChange(null);
                    }
                } catch (error) {
                    console.error('Gagal menyinkronkan akun Google:', error);
                    await onChange(null, error);
                }
            }, 0);
        });
        return data.subscription;
    }

    async function signIn(client, options = {}) {
        const redirectUrl = new URL(window.location.href);
        redirectUrl.hash = '';
        ['code', 'state', 'error', 'error_code', 'error_description'].forEach(key => {
            redirectUrl.searchParams.delete(key);
        });
        const isReconnect = options.isReconnect === true && options.loginHint;
        const { error } = await client.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: redirectUrl.toString(),
                scopes: 'https://www.googleapis.com/auth/drive.appdata',
                queryParams: {
                    access_type: 'offline',
                    prompt: isReconnect ? 'consent' : 'select_account consent',
                    ...(isReconnect ? { login_hint: options.loginHint } : {})
                }
            }
        });
        if (error) throw error;
    }

    function reconnectDrive(client, email) {
        return signIn(client, { loginHint: email, isReconnect: true });
    }

    async function signOut(client) {
        authGeneration++;
        activeAuthId = null;
        sealTasks.clear();
        refreshTasks.clear();
        let error;
        try {
            const result = await client.auth.signOut({ scope: 'local' });
            error = result.error;
        } finally {
            localStorage.removeItem(CURRENT_USER_KEY);
            localStorage.removeItem(SEALED_DRIVE_REFRESH_KEY);
            clearDriveAccessToken();
            Object.keys(localStorage).forEach(key => {
                if (key.startsWith('nuqthah_access_') || key.startsWith('nuqthah_resume_')) {
                    localStorage.removeItem(key);
                }
            });
            Object.keys(sessionStorage).forEach(key => {
                if (key.startsWith('nuqthah_access_') || key.startsWith('nuqthah_resume_')) {
                    sessionStorage.removeItem(key);
                }
            });
            cleanOAuthUrl(true);
        }
        if (error) throw error;
    }

    window.NuqthahGoogleAuth = {
        getCurrentUser,
        watch,
        signIn,
        signOut,
        getDriveAccessToken,
        refreshDriveAccessToken,
        clearDriveAccessToken,
        reconnectDrive
    };
})();
