(function () {
    const FILE_NAME = 'nuqthah_quiz_data.json';
    const PROGRESS_PREFIX = 'nuqthah_quiz_progress_';
    const SESSION_START_PREFIX = 'nuqthah_quiz_session_start_';
    const WRONG_PREFIX = 'nuqthah_quiz_wrong_';
    const HISTORY_PREFIX = 'nuqthah_quiz_history_';
    const STATUS_LISTENERS = new Set();
    const pendingPushes = new Map();
    const activeSyncs = new Map();
    const queuedPushes = new Set();
    const dataAdapters = new Map();
    let status = 'idle';
    let autoSyncEmail = '';
    let autoSyncTimer = null;

    function setStatus(nextStatus, email = '') {
        if (email && autoSyncEmail && normalizeEmail(email) !== autoSyncEmail) return;
        status = nextStatus;
        STATUS_LISTENERS.forEach(callback => {
            try {
                callback(status);
            } catch (error) {
                console.error('Gagal memperbarui status sinkronisasi kuis:', error);
            }
        });
    }

    function normalizeEmail(email) {
        return String(email || '').trim().toLowerCase();
    }

    function userStorageKey(email, key) {
        const normalized = normalizeEmail(email);
        return normalized ? `nuqthah_user_${encodeURIComponent(normalized)}::${key}` : key;
    }

    // Adapters own their local read/merge/write logic; call schedulePush after local changes.
    function registerDataAdapter(name, adapter) {
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || dataAdapters.has(name) ||
            !adapter || typeof adapter.read !== 'function' ||
            typeof adapter.merge !== 'function' || typeof adapter.write !== 'function') {
            throw new Error('Adapter sinkronisasi Drive tidak valid atau sudah terdaftar.');
        }
        dataAdapters.set(name, adapter);
    }

    function localKey(email, type) {
        return `nuqthah_quiz_${type}_${normalizeEmail(email)}`;
    }

    function timestamp(value) {
        const parsed = Date.parse(value || '');
        return Number.isFinite(parsed) ? parsed : 0;
    }

    function readJson(key, fallback) {
        try {
            const value = JSON.parse(localStorage.getItem(key) || 'null');
            return value === null ? fallback : value;
        } catch (error) {
            console.warn('Data sinkronisasi kuis lokal tidak valid:', key, error);
            return fallback;
        }
    }

    function readLocalData(email) {
        const data = {
            progress: {},
            sessionStart: {},
            wrong: {},
            history: [],
            deletedProgress: readStrictJson(localKey(email, 'deleted_progress'), {}),
            progressUpdatedAt: readStrictJson(localKey(email, 'sync_updated'), {}),
            extensions: {},
            updatedAt: localStorage.getItem(localKey(email, 'sync_updated_at')) || ''
        };
        dataAdapters.forEach((adapter, name) => { data.extensions[name] = adapter.read(email); });
        const normalizedEmail = normalizeEmail(email);

        const userPrefix = userStorageKey(email, '');
        Object.keys(localStorage).forEach(storedKey => {
            const key = storedKey.startsWith(userPrefix) ? storedKey.slice(userPrefix.length) : '';
            if (key.startsWith(PROGRESS_PREFIX)) {
                const progressId = key.slice(PROGRESS_PREFIX.length);
                const progress = readStrictJson(storedKey, null);
                if (progress && typeof progress === 'object' && !Array.isArray(progress)) {
                    data.progress[progressId] = progress;
                } else throw new Error('Progres kuis lokal tidak valid.');
            } else if (key.startsWith(SESSION_START_PREFIX)) {
                const progressId = key.slice(SESSION_START_PREFIX.length);
                data.sessionStart[progressId] = localStorage.getItem(storedKey);
            } else if (key.startsWith(WRONG_PREFIX)) {
                const progressId = key.slice(WRONG_PREFIX.length);
                const questions = readStrictJson(storedKey, []);
                if (Array.isArray(questions)) data.wrong[progressId] = questions;
                else throw new Error('Daftar soal salah lokal tidak valid.');
            } else if (storedKey.startsWith(HISTORY_PREFIX) &&
                normalizeEmail(storedKey.slice(HISTORY_PREFIX.length)) === normalizedEmail) {
                const records = readStrictJson(storedKey, []);
                if (Array.isArray(records)) data.history.push(...records);
                else throw new Error('Riwayat kuis lokal tidak valid.');
            }
        });

        if (!data.deletedProgress || typeof data.deletedProgress !== 'object' || Array.isArray(data.deletedProgress)) {
            throw new Error('Data reset kuis lokal tidak valid.');
        }
        if (!data.progressUpdatedAt || typeof data.progressUpdatedAt !== 'object' || Array.isArray(data.progressUpdatedAt)) {
            throw new Error('Tanggal progres kuis lokal tidak valid.');
        }
        return data;
    }

    function stableStringify(value) {
        if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
        if (value && typeof value === 'object') {
            return `{${Object.keys(value).sort().map(key =>
                `${JSON.stringify(key)}:${stableStringify(value[key])}`
            ).join(',')}}`;
        }
        return JSON.stringify(value);
    }

    function progressUpdatedAt(data, progressId) {
        return timestamp(
            data.progress?.[progressId]?.updatedAt ||
            data.progressUpdatedAt?.[progressId]
        );
    }

    function progressQuality(progress) {
        if (!progress) return [0, 0, 0];
        return [
            progress.isCompleted === true ? 1 : 0,
            Number(progress.totalAnswered) || 0,
            Number(progress.lastIndex) || 0
        ];
    }

    function chooseLocalProgress(localData, driveData, progressId) {
        const localProgress = localData.progress[progressId];
        const driveProgress = driveData.progress[progressId];
        const chooseByContent = () => {
            const payload = data => ({
                progress: data.progress[progressId] || null,
                sessionStart: data.sessionStart[progressId] ?? null,
                wrong: data.wrong[progressId] ?? null
            });
            return stableStringify(payload(localData)) >= stableStringify(payload(driveData)) ? 'local' : 'drive';
        };
        if (!localProgress && !driveProgress) {
            const localTime = progressUpdatedAt(localData, progressId);
            const driveTime = progressUpdatedAt(driveData, progressId);
            return localTime === driveTime ? chooseByContent() : (localTime > driveTime ? 'local' : 'drive');
        }
        if (!localProgress) return 'drive';
        if (!driveProgress) return 'local';
        const localTime = progressUpdatedAt(localData, progressId);
        const driveTime = progressUpdatedAt(driveData, progressId);
        if (localTime !== driveTime) return localTime > driveTime ? 'local' : 'drive';

        const localQuality = progressQuality(localProgress);
        const driveQuality = progressQuality(driveProgress);
        for (let index = 0; index < localQuality.length; index += 1) {
            if (localQuality[index] !== driveQuality[index]) {
                return localQuality[index] > driveQuality[index] ? 'local' : 'drive';
            }
        }
        return chooseByContent();
    }

    function mergeHistory(localHistory, driveHistory, deletedProgress) {
        const records = [...localHistory, ...driveHistory];
        const uniqueRecords = new Map();
        records.forEach(record => {
            if (!record || typeof record !== 'object') return;
            const title = String(record.courseTitle || '').trim();
            const key = [
                title.toLowerCase(),
                record.session,
                record.date,
                record.correct,
                record.total
            ].join('|');
            if (!uniqueRecords.has(key)) uniqueRecords.set(key, record);
        });

        return [...uniqueRecords.values()].filter(record => {
            const recordTitle = String(record.courseTitle || '').trim().toLowerCase();
            const recordTime = timestamp(record.date);
            return !Object.values(deletedProgress).some(deletion =>
                deletion?.includeHistory === true &&
                String(deletion.courseTitle || '').trim().toLowerCase() === recordTitle &&
                timestamp(deletion.deletedAt) >= recordTime
            );
        });
    }

    function mergeData(localData, driveData) {
        const defaults = {
            progress: {},
            sessionStart: {},
            wrong: {},
            history: [],
            deletedProgress: {},
            progressUpdatedAt: {},
            extensions: {},
            updatedAt: ''
        };
        const local = { ...defaults, ...(localData || {}) };
        const drive = { ...defaults, ...(driveData || {}) };
        ['progress', 'sessionStart', 'wrong', 'deletedProgress', 'progressUpdatedAt'].forEach(key => {
            if (!local[key] || typeof local[key] !== 'object' || Array.isArray(local[key]) ||
                !drive[key] || typeof drive[key] !== 'object' || Array.isArray(drive[key])) {
                throw new Error(`Data sinkronisasi ${key} tidak valid.`);
            }
        });
        if (!Array.isArray(local.history) || !Array.isArray(drive.history)) {
            throw new Error('Riwayat kuis Drive tidak valid.');
        }
        if (!local.extensions || typeof local.extensions !== 'object' || Array.isArray(local.extensions) ||
            !drive.extensions || typeof drive.extensions !== 'object' || Array.isArray(drive.extensions)) {
            throw new Error('Data tambahan Drive tidak valid.');
        }
        const merged = {
            progress: {},
            sessionStart: {},
            wrong: {},
            history: [],
            deletedProgress: {},
            progressUpdatedAt: {},
            extensions: {},
            updatedAt: local.updatedAt || drive.updatedAt || ''
        };
        const driveExtensions = drive.extensions && typeof drive.extensions === 'object' && !Array.isArray(drive.extensions)
            ? drive.extensions : {};
        const localExtensions = local.extensions && typeof local.extensions === 'object' && !Array.isArray(local.extensions)
            ? local.extensions : {};
        merged.extensions = { ...driveExtensions };
        dataAdapters.forEach((adapter, name) => {
            merged.extensions[name] = adapter.merge(localExtensions[name], driveExtensions[name]);
        });

        const progressIds = new Set([
            ...Object.keys(local.progress || {}),
            ...Object.keys(drive.progress || {}),
            ...Object.keys(local.sessionStart || {}),
            ...Object.keys(drive.sessionStart || {}),
            ...Object.keys(local.wrong || {}),
            ...Object.keys(drive.wrong || {})
        ]);
        const deletedProgress = { ...(drive.deletedProgress || {}) };
        Object.entries(local.deletedProgress || {}).forEach(([progressId, deletion]) => {
            if (!deletedProgress[progressId] ||
                timestamp(deletion?.deletedAt) > timestamp(deletedProgress[progressId]?.deletedAt)) {
                deletedProgress[progressId] = deletion;
            }
        });

        progressIds.forEach(progressId => {
            const source = chooseLocalProgress(local, drive, progressId);
            const chosen = source === 'local' ? local : drive;
            const other = source === 'local' ? drive : local;
            const chosenTime = progressUpdatedAt(chosen, progressId);
            const deletion = deletedProgress[progressId];
            if (deletion && timestamp(deletion.deletedAt) > chosenTime) return;

            if (chosen.progress?.[progressId]) {
                const progress = { ...chosen.progress[progressId] };
                const updatedAt = progress.updatedAt ||
                    chosen.progressUpdatedAt?.[progressId] ||
                    other.progressUpdatedAt?.[progressId] ||
                    other.progress?.[progressId]?.updatedAt ||
                    new Date().toISOString();
                progress.updatedAt = updatedAt;
                merged.progress[progressId] = progress;
                merged.progressUpdatedAt[progressId] = updatedAt;
            } else if (other.progress?.[progressId]) {
                const progress = { ...other.progress[progressId] };
                const updatedAt = progress.updatedAt ||
                    other.progressUpdatedAt?.[progressId] ||
                    new Date().toISOString();
                progress.updatedAt = updatedAt;
                merged.progress[progressId] = progress;
                merged.progressUpdatedAt[progressId] = updatedAt;
            }

            if (Object.prototype.hasOwnProperty.call(chosen.sessionStart || {}, progressId)) {
                merged.sessionStart[progressId] = chosen.sessionStart[progressId];
            } else if (Object.prototype.hasOwnProperty.call(other.sessionStart || {}, progressId)) {
                merged.sessionStart[progressId] = other.sessionStart[progressId];
            }
            if (Object.prototype.hasOwnProperty.call(chosen.wrong || {}, progressId)) {
                merged.wrong[progressId] = chosen.wrong[progressId];
            } else if (Object.prototype.hasOwnProperty.call(other.wrong || {}, progressId)) {
                merged.wrong[progressId] = other.wrong[progressId];
            }

            const updatedAt = chosen.progressUpdatedAt?.[progressId] ||
                chosen.progress?.[progressId]?.updatedAt ||
                other.progressUpdatedAt?.[progressId] ||
                other.progress?.[progressId]?.updatedAt;
            if (updatedAt) merged.progressUpdatedAt[progressId] = updatedAt;
        });

        merged.deletedProgress = deletedProgress;
        merged.history = mergeHistory(local.history || [], drive.history || [], deletedProgress);
        if (timestamp(drive.updatedAt) > timestamp(merged.updatedAt)) merged.updatedAt = drive.updatedAt;
        return merged;
    }

    function persistLocalData(email, data) {
        const normalizedEmail = normalizeEmail(email);
        const currentProgressIds = new Set(Object.keys(data.progress || {}));
        const currentSessionIds = new Set(Object.keys(data.sessionStart || {}));
        const currentWrongIds = new Set(Object.keys(data.wrong || {}));

        const userPrefix = userStorageKey(email, '');
        Object.keys(localStorage).forEach(storedKey => {
            const key = storedKey.startsWith(userPrefix) ? storedKey.slice(userPrefix.length) : '';
            if (key.startsWith(PROGRESS_PREFIX) && !currentProgressIds.has(key.slice(PROGRESS_PREFIX.length))) {
                localStorage.removeItem(storedKey);
            } else if (key.startsWith(SESSION_START_PREFIX) &&
                !currentSessionIds.has(key.slice(SESSION_START_PREFIX.length))) {
                localStorage.removeItem(storedKey);
            } else if (key.startsWith(WRONG_PREFIX) &&
                !currentWrongIds.has(key.slice(WRONG_PREFIX.length))) {
                localStorage.removeItem(storedKey);
            } else if (storedKey.startsWith(HISTORY_PREFIX) &&
                normalizeEmail(storedKey.slice(HISTORY_PREFIX.length)) === normalizedEmail &&
                storedKey !== `${HISTORY_PREFIX}${normalizedEmail}`) {
                localStorage.removeItem(storedKey);
            }
        });

        Object.entries(data.progress || {}).forEach(([progressId, progress]) => {
            localStorage.setItem(userStorageKey(email, `${PROGRESS_PREFIX}${progressId}`), JSON.stringify(progress));
        });
        Object.entries(data.sessionStart || {}).forEach(([progressId, value]) => {
            localStorage.setItem(userStorageKey(email, `${SESSION_START_PREFIX}${progressId}`), String(value));
        });
        Object.entries(data.wrong || {}).forEach(([progressId, questions]) => {
            localStorage.setItem(userStorageKey(email, `${WRONG_PREFIX}${progressId}`), JSON.stringify(questions));
        });
        localStorage.setItem(`${HISTORY_PREFIX}${normalizedEmail}`, JSON.stringify(data.history || []));
        localStorage.setItem(localKey(email, 'deleted_progress'), JSON.stringify(data.deletedProgress || {}));
        localStorage.setItem(localKey(email, 'sync_updated'), JSON.stringify(data.progressUpdatedAt || {}));
        if (data.updatedAt) localStorage.setItem(localKey(email, 'sync_updated_at'), data.updatedAt);
        dataAdapters.forEach((adapter, name) => adapter.write(email, data.extensions[name]));
    }

    async function parseError(response) {
        let detail = '';
        try {
            const body = await response.json();
            detail = body.error?.message || body.error_description || body.message || '';
        } catch (error) {
            detail = '';
        }
        const error = new Error(detail || `Google Drive API gagal (${response.status}).`);
        error.status = response.status;
        return error;
    }

    async function requestDrive(url, options, email) {
        let token = window.NuqthahGoogleAuth.getDriveAccessToken(email);
        if (!token) token = await window.NuqthahGoogleAuth.refreshDriveAccessToken(email);
        if (!token) {
            setStatus('needs_reconnect', email);
            return null;
        }
        const send = accessToken => fetch(url, {
            ...options,
            headers: {
                ...(options?.headers || {}),
                Authorization: `Bearer ${accessToken}`
            }
        });
        let response = await send(token);
        if (response.status === 401 || response.status === 403) {
            const currentToken = window.NuqthahGoogleAuth.getDriveAccessToken(email);
            if (currentToken === token) {
                window.NuqthahGoogleAuth.clearDriveAccessToken();
            }
            token = currentToken && currentToken !== token
                ? currentToken
                : await window.NuqthahGoogleAuth.refreshDriveAccessToken(email);
            if (!token) {
                setStatus('needs_reconnect', email);
                return null;
            }
            response = await send(token);
        }
        if (!response.ok) throw await parseError(response);
        return response;
    }

    async function findDriveFile(email) {
        const files = [];
        let pageToken = '';
        do {
            const params = new URLSearchParams({
                spaces: 'appDataFolder',
                q: `name='${FILE_NAME}' and trashed=false`,
                fields: 'nextPageToken,files(id,createdTime)',
                orderBy: 'createdTime',
                pageSize: '100'
            });
            if (pageToken) params.set('pageToken', pageToken);
            const response = await requestDrive(
                `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
                { method: 'GET' },
                email
            );
            if (!response) return null;
            const listing = await response.json();
            if ((listing.files != null && !Array.isArray(listing.files)) ||
                (listing.files || []).some(file => !file || typeof file.id !== 'string' || !file.id)) {
                throw new Error('Daftar file Google Drive tidak valid.');
            }
            files.push(...(listing.files || []));
            pageToken = listing.nextPageToken || '';
        } while (pageToken);

        let canonicalId = null;
        let canonicalData = null;
        let mergedData = null;
        for (const file of files) {
            let response;
            try {
                response = await requestDrive(
                    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
                    { method: 'GET' },
                    email
                );
            } catch (error) {
                if (error.status === 404) continue;
                throw error;
            }
            if (!response) return null;
            const data = await response.json();
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                throw new Error('Data Google Drive tidak valid.');
            }
            if (!canonicalId) {
                canonicalId = file.id;
                canonicalData = data;
                mergedData = data;
            } else {
                mergedData = mergeData(mergedData, data);
            }
        }
        return { id: canonicalId, data: mergedData, canonicalData };
    }

    async function writeDriveFile(email, fileId, data) {
        const body = JSON.stringify(data);
        if (fileId) {
            const response = await requestDrive(
                `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
                {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body
                },
                email
            );
            return Boolean(response);
        }

        const boundary = `nuqthah_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        const metadata = {
            name: FILE_NAME,
            parents: ['appDataFolder'],
            mimeType: 'application/json'
        };
        const multipartBody = [
            `--${boundary}`,
            'Content-Type: application/json; charset=UTF-8',
            '',
            JSON.stringify(metadata),
            `--${boundary}`,
            'Content-Type: application/json; charset=UTF-8',
            '',
            body,
            `--${boundary}--`
        ].join('\r\n');
        const response = await requestDrive(
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
            {
                method: 'POST',
                headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
                body: multipartBody
            },
            email
        );
        if (!response) return false;
        const result = await response.json();
        if (!result.id) throw new Error('Google Drive tidak mengembalikan ID file kuis.');
        return true;
    }

    async function performSync(email, forcePush) {
        const normalizedEmail = normalizeEmail(email);
        if (!normalizedEmail) return { status: 'guest' };
        setStatus('syncing', normalizedEmail);
        try {
            if (!window.NuqthahGoogleAuth.getDriveAccessToken(normalizedEmail) &&
                !await window.NuqthahGoogleAuth.refreshDriveAccessToken(normalizedEmail)) {
                setStatus('needs_reconnect', normalizedEmail);
                return { status: 'needs_reconnect' };
            }
            const file = await findDriveFile(normalizedEmail);
            if (!file && status === 'needs_reconnect') return { status };
            if (!file) throw new Error('Data Google Drive belum dapat dimuat.');
            if (file.id && (!file.data || typeof file.data !== 'object' || Array.isArray(file.data))) {
                throw new Error('Data Google Drive tidak valid.');
            }
            const localData = readLocalData(normalizedEmail);
            const driveData = file?.data && typeof file.data === 'object' ? file.data : {
                progress: {},
                sessionStart: {},
                wrong: {},
                history: [],
                deletedProgress: {},
                progressUpdatedAt: {},
                updatedAt: ''
            };
            const merged = mergeData(localData, driveData);
            const changed = !file?.id ||
                stableStringify(merged) !== stableStringify(file.canonicalData || driveData);
            if (changed || forcePush) {
                merged.updatedAt = new Date().toISOString();
                const written = await writeDriveFile(normalizedEmail, file?.id || null, merged);
                if (!written) return { status };
            }
            const latestLocal = readLocalData(normalizedEmail);
            const finalData = mergeData(latestLocal, merged);
            if (stableStringify(finalData) !== stableStringify(merged)) queuedPushes.add(normalizedEmail);
            persistLocalData(normalizedEmail, finalData);
            setStatus('synced', normalizedEmail);
            window.dispatchEvent(new CustomEvent('nuqthah:drive-synced', { detail: { email: normalizedEmail } }));
            return { status: 'synced' };
        } catch (error) {
            console.error('Gagal menyinkronkan data kuis ke Google Drive:', error);
            setStatus('error', normalizedEmail);
            return { status: 'error', error };
        }
    }

    function sync(email, forcePush) {
        const normalizedEmail = normalizeEmail(email);
        if (!normalizedEmail) return Promise.resolve({ status: 'guest' });
        const activeSync = activeSyncs.get(normalizedEmail);
        if (activeSync) {
            if (forcePush) queuedPushes.add(normalizedEmail);
            return activeSync;
        }

        const task = (async () => {
            let result = await performSync(normalizedEmail, forcePush);
            while (queuedPushes.has(normalizedEmail)) {
                queuedPushes.delete(normalizedEmail);
                result = await performSync(normalizedEmail, true);
            }
            return result;
        })();
        activeSyncs.set(normalizedEmail, task);
        const cleanup = () => {
            if (activeSyncs.get(normalizedEmail) === task) activeSyncs.delete(normalizedEmail);
        };
        task.then(cleanup, cleanup);
        return task;
    }

    function touchProgress(email, progressId) {
        if (!progressId) return;
        const updatedAt = new Date().toISOString();
        const progressKey = userStorageKey(email, `${PROGRESS_PREFIX}${progressId}`);
        const progress = readJson(progressKey, null);
        if (progress && typeof progress === 'object' && !Array.isArray(progress)) {
            progress.updatedAt = updatedAt;
            localStorage.setItem(progressKey, JSON.stringify(progress));
        }
        const timestamps = readJson(localKey(email, 'sync_updated'), {});
        timestamps[progressId] = updatedAt;
        localStorage.setItem(localKey(email, 'sync_updated'), JSON.stringify(timestamps));
        localStorage.setItem(localKey(email, 'sync_updated_at'), updatedAt);
    }

    function schedulePush(email, progressId) {
        const normalizedEmail = normalizeEmail(email);
        if (!normalizedEmail) return;
        if (progressId) touchProgress(normalizedEmail, progressId);
        setStatus('syncing', normalizedEmail);
        if (pendingPushes.has(normalizedEmail)) clearTimeout(pendingPushes.get(normalizedEmail));
        pendingPushes.set(normalizedEmail, window.setTimeout(() => {
            pendingPushes.delete(normalizedEmail);
            pushNow(normalizedEmail);
        }, 1500));
    }

    async function pushNow(email) {
        const normalizedEmail = normalizeEmail(email);
        if (!normalizedEmail) return { status: 'guest' };
        const pending = pendingPushes.get(normalizedEmail);
        if (pending) {
            clearTimeout(pending);
            pendingPushes.delete(normalizedEmail);
        }
        return sync(normalizedEmail, true);
    }

    async function markReset(email, progressId, normalizedCourseTitle, includeHistory) {
        const normalizedEmail = normalizeEmail(email);
        if (!normalizedEmail || !progressId) return { status: 'guest' };
        const deletedProgress = readJson(localKey(normalizedEmail, 'deleted_progress'), {});
        const deletedAt = new Date().toISOString();
        deletedProgress[progressId] = {
            deletedAt,
            includeHistory: includeHistory === true,
            courseTitle: String(normalizedCourseTitle || '').trim()
        };
        localStorage.setItem(localKey(normalizedEmail, 'deleted_progress'), JSON.stringify(deletedProgress));
        const timestamps = readJson(localKey(normalizedEmail, 'sync_updated'), {});
        delete timestamps[progressId];
        localStorage.setItem(localKey(normalizedEmail, 'sync_updated'), JSON.stringify(timestamps));
        localStorage.setItem(localKey(normalizedEmail, 'sync_updated_at'), deletedAt);

        if (includeHistory === true) {
            const historyKey = `${HISTORY_PREFIX}${normalizedEmail}`;
            const history = readJson(historyKey, []);
            if (Array.isArray(history)) {
                const title = String(normalizedCourseTitle || '').trim().toLowerCase();
                localStorage.setItem(historyKey, JSON.stringify(history.filter(record =>
                    String(record?.courseTitle || '').trim().toLowerCase() !== title
                )));
            }
        }
        return pushNow(normalizedEmail);
    }

    function onStatusChange(callback) {
        if (typeof callback !== 'function') return () => {};
        STATUS_LISTENERS.add(callback);
        try {
            callback(status);
        } catch (error) {
            console.error('Gagal memperbarui status sinkronisasi kuis:', error);
        }
        return () => STATUS_LISTENERS.delete(callback);
    }

    function refreshAutomatically() {
        if (autoSyncEmail && document.visibilityState !== 'hidden' && navigator.onLine !== false) {
            sync(autoSyncEmail, false);
        }
    }

    function markOffline() {
        if (autoSyncEmail) setStatus('error', autoSyncEmail);
    }

    function stopAutoSync() {
        autoSyncEmail = '';
        if (autoSyncTimer) clearInterval(autoSyncTimer);
        autoSyncTimer = null;
        window.removeEventListener('focus', refreshAutomatically);
        window.removeEventListener('online', refreshAutomatically);
        window.removeEventListener('offline', markOffline);
        window.removeEventListener('pageshow', refreshAutomatically);
        document.removeEventListener('visibilitychange', refreshAutomatically);
        setStatus('idle');
    }

    function startAutoSync(email) {
        const normalized = normalizeEmail(email);
        if (!normalized || normalized === autoSyncEmail) return;
        stopAutoSync();
        autoSyncEmail = normalized;
        window.addEventListener('focus', refreshAutomatically);
        window.addEventListener('online', refreshAutomatically);
        window.addEventListener('offline', markOffline);
        window.addEventListener('pageshow', refreshAutomatically);
        document.addEventListener('visibilitychange', refreshAutomatically);
        autoSyncTimer = window.setInterval(refreshAutomatically, 30000);
    }

    function readStrictJson(key, fallback) {
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
    }

    function mergeRecentMaterials(local, remote) {
        const byCourse = new Map();
        [local, remote].forEach(records => {
            if (records == null) return;
            if (!Array.isArray(records)) throw new Error('Riwayat materi Drive tidak valid.');
            records.forEach(item => {
                if (!item || typeof item.courseId !== 'string' || !item.courseId || !timestamp(item.openedAt)) {
                    throw new Error('Riwayat materi Drive tidak valid.');
                }
                const previous = byCourse.get(item.courseId);
                if (!previous || timestamp(item.openedAt) > timestamp(previous.openedAt)) {
                    byCourse.set(item.courseId, { courseId: item.courseId, openedAt: item.openedAt });
                }
            });
        });
        return [...byCourse.values()].sort((a, b) => timestamp(b.openedAt) - timestamp(a.openedAt)).slice(0, 50);
    }

    function videoStateKey(email) {
        return `nuqthah_video_sync_${normalizeEmail(email)}`;
    }

    function mergeVideoState(local, remote) {
        const result = { positions: {}, completed: {} };
        [local, remote].forEach(state => {
            if (state == null) return;
            if (typeof state !== 'object' || Array.isArray(state)) throw new Error('Progres video Drive tidak valid.');
            for (const [section, prefix] of [['positions', 'nuqthah_resume_'], ['completed', 'nuqthah_completed_modules_']]) {
                const entries = state[section] || {};
                if (typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Progres video Drive tidak valid.');
                Object.entries(entries).forEach(([key, value]) => {
                    if (!key.startsWith(prefix) || !value || typeof value !== 'object' || Array.isArray(value)) {
                        throw new Error('Progres video Drive tidak valid.');
                    }
                    const records = section === 'positions' ? { position: value } : value;
                    if (section === 'completed' && !result.completed[key]) result.completed[key] = {};
                    Object.entries(records).forEach(([id, record]) => {
                        if (!record || !timestamp(record.updatedAt) ||
                            (section === 'positions' && record.value !== null &&
                                (!Number.isFinite(record.value) || record.value < 0)) ||
                            (section === 'completed' && typeof record.value !== 'boolean')) {
                            throw new Error('Progres video Drive tidak valid.');
                        }
                        const destination = section === 'positions' ? result.positions : result.completed[key];
                        const destinationKey = section === 'positions' ? key : id;
                        const previous = destination[destinationKey];
                        if (!previous || timestamp(record.updatedAt) > timestamp(previous.updatedAt) ||
                            (timestamp(record.updatedAt) === timestamp(previous.updatedAt) &&
                                stableStringify(record.value) > stableStringify(previous.value))) {
                            destination[destinationKey] = { value: record.value, updatedAt: record.updatedAt };
                        }
                    });
                });
            }
        });
        return result;
    }

    function recordVideoPosition(email, key, value) {
        const normalized = normalizeEmail(email);
        if (!key.startsWith('nuqthah_resume_') || (value !== null && (!Number.isFinite(value) || value < 0))) {
            throw new Error('Posisi video tidak valid.');
        }
        const storageKey = userStorageKey(normalized, key);
        if (value === null) localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, String(value));
        if (!normalized) return;
        const state = mergeVideoState(readStrictJson(videoStateKey(normalized), null), null);
        state.positions[key] = { value, updatedAt: new Date().toISOString() };
        localStorage.setItem(videoStateKey(normalized), JSON.stringify(state));
    }

    function recordVideoCompletion(email, key, moduleId, completed) {
        const normalized = normalizeEmail(email);
        if (!normalized) return;
        if (!key.startsWith('nuqthah_completed_modules_') || !moduleId || typeof completed !== 'boolean') {
            throw new Error('Status sesi video tidak valid.');
        }
        const state = mergeVideoState(readStrictJson(videoStateKey(normalized), null), null);
        if (!state.completed[key]) state.completed[key] = {};
        state.completed[key][moduleId] = { value: completed, updatedAt: new Date().toISOString() };
        localStorage.setItem(videoStateKey(normalized), JSON.stringify(state));
        schedulePush(normalized);
    }

    registerDataAdapter('recentMaterials', {
        read: email => readStrictJson(`nuqthah_recent_materials_${normalizeEmail(email)}`, []),
        merge: mergeRecentMaterials,
        write: (email, value) => localStorage.setItem(`nuqthah_recent_materials_${normalizeEmail(email)}`, JSON.stringify(value))
    });
    registerDataAdapter('video', {
        read: email => readStrictJson(videoStateKey(email), null),
        merge: mergeVideoState,
        write: (email, state) => {
            localStorage.setItem(videoStateKey(email), JSON.stringify(state));
            Object.entries(state.positions).forEach(([key, entry]) => {
                const scopedKey = userStorageKey(email, key);
                if (entry.value === null) localStorage.removeItem(scopedKey);
                else localStorage.setItem(scopedKey, String(entry.value));
            });
            Object.entries(state.completed).forEach(([key, entries]) => {
                const completed = Object.entries(entries).filter(([, entry]) => entry.value).map(([id]) => id);
                localStorage.setItem(userStorageKey(email, key), JSON.stringify(completed));
            });
        }
    });

    window.NuqthahQuizDriveSync = {
        userStorageKey,
        registerDataAdapter,
        recordVideoPosition,
        recordVideoCompletion,
        startAutoSync,
        stopAutoSync,
        syncFromDrive: email => sync(email, false),
        schedulePush,
        pushNow,
        markReset,
        getStatus: () => status,
        onStatusChange
    };
})();
