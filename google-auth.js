(function () {
    const CURRENT_USER_KEY = 'nuqthah_current_user';

    function cleanOAuthUrl() {
        const url = new URL(window.location.href);
        const originalSearch = url.search;
        const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
        const hasOAuthHash = ['access_token', 'refresh_token', 'expires_in', 'token_type', 'type', 'error', 'error_code', 'error_description']
            .some(key => hashParams.has(key));
        ['code', 'state', 'error', 'error_code', 'error_description', 'provider_token', 'provider_refresh_token'].forEach(key => {
            url.searchParams.delete(key);
        });
        const nextUrl = `${url.pathname}${url.search}`;
        if (hasOAuthHash || originalSearch !== url.search) {
            window.history.replaceState({}, document.title, nextUrl);
        }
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

    async function resolveGoogleUser(client, session) {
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
        localStorage.setItem(CURRENT_USER_KEY, JSON.stringify(currentUser));
        return currentUser;
    }

    async function getCurrentUser(client) {
        const { data, error } = await client.auth.getSession();
        if (error) throw error;
        const callbackParams = new URLSearchParams(window.location.search);
        const callbackHash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
        const callbackErrorCode = callbackParams.get('error_code') || callbackHash.get('error_code') ||
            callbackParams.get('error') || callbackHash.get('error');
        const callbackError = callbackParams.get('error_description') || callbackHash.get('error_description');
        cleanOAuthUrl();
        if (!data.session) localStorage.removeItem(CURRENT_USER_KEY);
        if (callbackErrorCode === 'unexpected_failure') {
            throw new Error('Login Google gagal di Supabase (unexpected_failure). Periksa Google Client ID/Secret, callback URI https://idwrkzekykarxnuoaysu.supabase.co/auth/v1/callback, dan Auth Logs.');
        }
        if (callbackErrorCode || callbackError) {
            throw new Error(callbackError || `Login Google gagal (${callbackErrorCode || 'OAuth error'}).`);
        }
        return resolveGoogleUser(client, data.session);
    }

    function watch(client, onChange) {
        const { data } = client.auth.onAuthStateChange((event, session) => {
            if (event === 'INITIAL_SESSION') return;
            window.setTimeout(async () => {
                try {
                    if (session) {
                        await onChange(await resolveGoogleUser(client, session));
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

    async function signIn(client) {
        const { error } = await client.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: window.location.href,
                queryParams: { prompt: 'select_account' }
            }
        });
        if (error) throw error;
    }

    async function signOut(client) {
        let error;
        try {
            const result = await client.auth.signOut();
            error = result.error;
        } finally {
            localStorage.removeItem(CURRENT_USER_KEY);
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
        }
        if (error) throw error;
    }

    window.NuqthahGoogleAuth = { getCurrentUser, watch, signIn, signOut };
})();
