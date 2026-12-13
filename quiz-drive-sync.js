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
    let status = 'idle';

    function setStatus(nextStatus) {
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
            deletedProgress: readJson(localKey(email, 'deleted_progress'), {}),
            progressUpdatedAt: readJson(localKey(email, 'sync_updated'), {}),
            updatedAt: localStorage.getItem(localKey(email, 'sync_updated_at')) || ''
        };
        const normalizedEmail = normalizeEmail(email);

        Object.keys(localStorage).forEach(key => {
            if (key.startsWith(PROGRESS_PREFIX)) {
                const progressId = key.slice(PROGRESS_PREFIX.length);
                const progress = readJson(key, null);
                if (progress && typeof progress === 'object' && !Array.isArray(progress)) {
                    data.progress[progressId] = progress;
                }
            } else if (key.startsWith(SESSION_START_PREFIX)) {
                const progressId = key.slice(SESSION_START_PREFIX.length);
                data.sessionStart[progressId] = localStorage.getItem(key);
            } else if (key.startsWith(WRONG_PREFIX)) {
                const progressId = key.slice(WRONG_PREFIX.length);
                const questions = readJson(key, []);
                if (Array.isArray(questions)) data.wrong[progressId] = questions;
            } else if (key.startsWith(HISTORY_PREFIX) &&
                normalizeEmail(key.slice(HISTORY_PREFIX.length)) === normalizedEmail) {
                const records = readJson(key, []);
                if (Array.isArray(records)) data.history.push(...records);
            }
        });

        if (!data.deletedProgress || typeof data.deletedProgress !== 'object' || Array.isArray(data.deletedProgress)) {
            data.deletedProgress = {};
        }
        if (!data.progressUpdatedAt || typeof data.progressUpdatedAt !== 'object' || Array.isArray(data.progressUpdatedAt)) {
            data.progressUpdatedAt = {};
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
        if (!localProgress && !driveProgress) {
            return progressUpdatedAt(localData, progressId) >= progressUpdatedAt(driveData, progressId)
                ? 'local'
                : 'drive';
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
        return 'local';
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
            updatedAt: ''
        };
        const local = { ...defaults, ...(localData || {}) };
        const drive = { ...defaults, ...(driveData || {}) };
        ['progress', 'sessionStart', 'wrong', 'deletedProgress', 'progressUpdatedAt'].forEach(key => {
            if (!local[key] || typeof local[key] !== 'object' || Array.isArray(local[key])) local[key] = {};
            if (!drive[key] || typeof drive[key] !== 'object' || Array.isArray(drive[key])) drive[key] = {};
        });
        if (!Array.isArray(local.history)) local.history = [];
        if (!Array.isArray(drive.history)) drive.history = [];
        const merged = {
            progress: {},
            sessionStart: {},
            wrong: {},
            history: [],
            deletedProgress: {},
            progressUpdatedAt: {},
            updatedAt: local.updatedAt || drive.updatedAt || ''
        };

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

        Object.keys(localStorage).forEach(key => {
            if (key.startsWith(PROGRESS_PREFIX) && !currentProgressIds.has(key.slice(PROGRESS_PREFIX.length))) {
                localStorage.removeItem(key);
            } else if (key.startsWith(SESSION_START_PREFIX) &&
                !currentSessionIds.has(key.slice(SESSION_START_PREFIX.length))) {
                localStorage.removeItem(key);
            } else if (key.startsWith(WRONG_PREFIX) &&
                !currentWrongIds.has(key.slice(WRONG_PREFIX.length))) {
                localStorage.removeItem(key);
            } else if (key.startsWith(HISTORY_PREFIX) &&
                normalizeEmail(key.slice(HISTORY_PREFIX.length)) === normalizedEmail &&
                key !== `${HISTORY_PREFIX}${normalizedEmail}`) {
                localStorage.removeItem(key);
            }
        });

        Object.entries(data.progress || {}).forEach(([progressId, progress]) => {
            localStorage.setItem(`${PROGRESS_PREFIX}${progressId}`, JSON.stringify(progress));
        });
        Object.entries(data.sessionStart || {}).forEach(([progressId, value]) => {
            localStorage.setItem(`${SESSION_START_PREFIX}${progressId}`, String(value));
        });
        Object.entries(data.wrong || {}).forEach(([progressId, questions]) => {
            localStorage.setItem(`${WRONG_PREFIX}${progressId}`, JSON.stringify(questions));
        });
        localStorage.setItem(`${HISTORY_PREFIX}${normalizedEmail}`, JSON.stringify(data.history || []));
        localStorage.setItem(localKey(email, 'deleted_progress'), JSON.stringify(data.deletedProgress || {}));
        localStorage.setItem(localKey(email, 'sync_updated'), JSON.stringify(data.progressUpdatedAt || {}));
        if (data.updatedAt) localStorage.setItem(localKey(email, 'sync_updated_at'), data.updatedAt);
    }

    function driveFileCacheKey(email) {
        return `nuqthah_quiz_drive_file_${normalizeEmail(email)}`;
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
        const token = window.NuqthahGoogleAuth.getDriveAccessToken(email);
        if (!token) {
            setStatus('needs_reconnect');
            return null;
        }
        const response = await fetch(url, {
            ...options,
            headers: {
                ...(options?.headers || {}),
                Authorization: `Bearer ${token}`
            }
        });
        if (response.status === 401 || response.status === 403) {
            window.NuqthahGoogleAuth.clearDriveAccessToken();
            setStatus('needs_reconnect');
            return null;
        }
        if (!response.ok) throw await parseError(response);
        return response;
    }

    async function findDriveFile(email) {
        const cacheKey = driveFileCacheKey(email);
        const cachedId = sessionStorage.getItem(cacheKey);
        if (cachedId) {
            try {
                const cachedResponse = await requestDrive(
                    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cachedId)}?alt=media`,
                    { method: 'GET' },
                    email
                );
                if (cachedResponse) return { id: cachedId, data: await cachedResponse.json() };
                if (status === 'needs_reconnect') return null;
            } catch (error) {
                if (error.status !== 404) throw error;
            }
            sessionStorage.removeItem(cacheKey);
        }

        const params = new URLSearchParams({
            spaces: 'appDataFolder',
            q: `name='${FILE_NAME}' and trashed=false`,
            fields: 'files(id,modifiedTime)',
            pageSize: '1'
        });
        const listResponse = await requestDrive(
            `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
            { method: 'GET' },
            email
        );
        if (!listResponse) return null;
        const listing = await listResponse.json();
        const fileId = listing.files?.[0]?.id;
        if (!fileId) return { id: null, data: null };
        sessionStorage.setItem(cacheKey, fileId);
        const contentResponse = await requestDrive(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
            { method: 'GET' },
            email
        );
        if (!contentResponse) return null;
        return { id: fileId, data: await contentResponse.json() };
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
        sessionStorage.setItem(driveFileCacheKey(email), result.id);
        return true;
    }

    async function performSync(email, forcePush) {
        const normalizedEmail = normalizeEmail(email);
        if (!normalizedEmail) return { status: 'guest' };
        if (!window.NuqthahGoogleAuth.getDriveAccessToken(normalizedEmail)) {
            setStatus('needs_reconnect');
            return { status: 'needs_reconnect' };
        }

        setStatus('syncing');
        try {
            const localData = readLocalData(normalizedEmail);
            const file = await findDriveFile(normalizedEmail);
            if (!file && status === 'needs_reconnect') return { status };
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
                stableStringify(merged) !== stableStringify(driveData);
            if (changed || forcePush) {
                merged.updatedAt = new Date().toISOString();
                const written = await writeDriveFile(normalizedEmail, file?.id || null, merged);
                if (!written) return { status };
            }
            persistLocalData(normalizedEmail, merged);
            setStatus('synced');
            return { status: 'synced' };
        } catch (error) {
            console.error('Gagal menyinkronkan data kuis ke Google Drive:', error);
            setStatus('error');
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
        const progressKey = `${PROGRESS_PREFIX}${progressId}`;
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

    window.NuqthahQuizDriveSync = {
        syncFromDrive: email => sync(email, false),
        schedulePush,
        pushNow,
        markReset,
        getStatus: () => status,
        onStatusChange
    };
})();
