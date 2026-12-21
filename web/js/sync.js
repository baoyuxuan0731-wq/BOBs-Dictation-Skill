/**
 * GitHub Private Gist bidirectional cloud sync engine for BOBs-Dictation-Skill.
 *
 * Security & privacy:
 * - Token & Gist ID stay strictly in browser localStorage (never included in JSON backup exports).
 * - Uses a Private/Secret Gist (`public: false`) with file `bobs-dictation-sync.json`.
 * - Pairing URL puts `{ t, g }` inside `#sync=...` URL fragment (never sent to servers) and clears
 *   the hash immediately upon page load.
 */

import { STORAGE_KEYS } from './config.js';
import { store } from './store.js';

export const SYNC_GIST_FILENAME = 'bobs-dictation-sync.json';
export const SYNC_GIST_DESCRIPTION = 'BOBs-Dictation-Skill Cloud Sync (Private)';
export const GITHUB_TOKEN_CREATE_URL =
  'https://github.com/settings/tokens/new?description=BOBs-Dictation-Sync&scopes=gist';

const API_BASE = 'https://api.github.com';
const AUTO_PULL_MIN_INTERVAL_MS = 30 * 1000;

function readConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.syncConfig);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.token && parsed.gistId) {
      return {
        token: String(parsed.token).trim(),
        gistId: String(parsed.gistId).trim(),
        login: String(parsed.login || ''),
        autoSync: parsed.autoSync !== false,
      };
    }
  } catch {
    // Ignore corrupt config
  }
  return null;
}

function writeConfig(cfg) {
  try {
    if (!cfg) {
      localStorage.removeItem(STORAGE_KEYS.syncConfig);
    } else {
      localStorage.setItem(STORAGE_KEYS.syncConfig, JSON.stringify(cfg));
    }
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Extract a bare Gist ID even if the user pasted a full gist.github.com URL.
 */
export function normalizeGistId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const match = raw.match(/([a-f0-9]{16,40})(?:\/?#?.*)?$/i);
  if (match) return match[1];
  return raw.replace(/[^a-zA-Z0-9_-]/g, '');
}

function encodeBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(b64url) {
  const pad = b64url.length % 4 === 0 ? '' : '='.repeat(4 - (b64url.length % 4));
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Simple deterministic FNV-1a hex fingerprint for fast remote change checks.
 */
function quickHash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${str.length.toString(16)}-${h.toString(16).padStart(8, '0')}`;
}

export function createSyncManager({ fetchImpl = null, storeRef = store } = {}) {
  const getFetch = () => fetchImpl || globalThis.fetch.bind(globalThis);
  const listeners = new Set();

  let config = readConfig();
  let status = config ? (storeRef.getSyncMeta().dirty ? 'dirty' : 'idle') : 'unconfigured';
  let message = config ? (status === 'dirty' ? '有本机改动待同步' : '已配置云端同步') : '未连接云端';
  let lastError = '';
  let inFlightPromise = null;
  let queuedRetry = false;
  let debounceTimer = null;

  function emit(extra = {}) {
    const snap = getState();
    for (const fn of listeners) {
      try {
        fn({ ...snap, ...extra });
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  function setStatus(nextStatus, nextMessage, { error = '', extra = {} } = {}) {
    status = nextStatus;
    message = nextMessage;
    lastError = error;
    emit(extra);
  }

  function getState() {
    const meta = storeRef.getSyncMeta();
    return {
      configured: Boolean(config?.token && config?.gistId),
      status,
      message,
      lastError,
      login: config?.login || '',
      gistId: config?.gistId || '',
      autoSync: config?.autoSync !== false,
      dirty: Boolean(meta.dirty),
      lastSyncedAt: Number(meta.lastSyncedAt || 0),
    };
  }

  async function ghRequest(path, token, { method = 'GET', body = null, timeoutMs = 15000 } = {}) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const headers = {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      };
      if (body !== null) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await getFetch()(`${API_BASE}${path}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        signal: controller?.signal,
      });

      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }

      if (!res.ok) {
        const apiMsg = data?.message || `HTTP ${res.status}`;
        const err = new Error(apiMsg);
        err.status = res.status;
        err.scopes = res.headers?.get?.('x-oauth-scopes') || '';
        throw err;
      }
      return { data, headers: res.headers };
    } catch (err) {
      if (err?.name === 'AbortError') {
        const timeoutErr = new Error('连接 GitHub 超时，请稍后重试');
        timeoutErr.isNetwork = true;
        throw timeoutErr;
      }
      if (!err?.status) {
        err.isNetwork = true;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function readGistContent(gistObj, token) {
    const file = gistObj?.files?.[SYNC_GIST_FILENAME];
    if (!file) return null;
    let rawText = file.content || '';
    if (file.truncated && file.raw_url) {
      const res = await getFetch()(file.raw_url, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`读取大同步文件失败 (HTTP ${res.status})`);
      rawText = await res.text();
    }
    const trimmed = rawText.trim();
    if (!trimmed || trimmed === '{}') return null;
    return JSON.parse(trimmed);
  }

  async function findExistingSyncGist(token) {
    const { data } = await ghRequest('/gists?per_page=100', token);
    if (!Array.isArray(data)) return null;
    // Prefer secret/private gists first
    const matches = data.filter((g) => g?.files && Boolean(g.files[SYNC_GIST_FILENAME]));
    if (!matches.length) return null;
    matches.sort((a, b) => {
      if (Boolean(a.public) !== Boolean(b.public)) return a.public ? 1 : -1;
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });
    return matches[0];
  }

  async function createSyncGist(token, payloadObj) {
    const content = JSON.stringify(payloadObj);
    const { data } = await ghRequest('/gists', token, {
      method: 'POST',
      body: {
        description: SYNC_GIST_DESCRIPTION,
        public: false,
        files: {
          [SYNC_GIST_FILENAME]: { content },
        },
      },
    });
    return data;
  }

  async function patchSyncGist(token, gistId, payloadObj) {
    const content = JSON.stringify(payloadObj);
    const { data } = await ghRequest(`/gists/${encodeURIComponent(gistId)}`, token, {
      method: 'PATCH',
      body: {
        description: SYNC_GIST_DESCRIPTION,
        files: {
          [SYNC_GIST_FILENAME]: { content },
        },
      },
    });
    return data;
  }

  /**
   * Connect (or reconnect) to GitHub Private Gist using a Token (and optional Gist ID).
   * Automatically discovers an existing sync gist or creates a new private one.
   */
  async function connect({ token, gistId = '' }) {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) {
      throw new Error('请输入 GitHub Token');
    }
    const cleanGistId = normalizeGistId(gistId);
    setStatus('syncing', '正在验证 GitHub 身份…');

    try {
      const { data: user, headers } = await ghRequest('/user', cleanToken);
      const login = user?.login || '';
      const scopes = headers?.get?.('x-oauth-scopes') || '';
      // Classic PAT exposes x-oauth-scopes; fine-grained PAT returns empty header
      if (scopes && !scopes.split(',').map((s) => s.trim()).includes('gist')) {
        throw new Error('该 Token 缺少 gist 权限，请勾选 gist 后重新生成');
      }

      let targetGistId = cleanGistId;
      let createdNew = false;

      if (targetGistId) {
        setStatus('syncing', '正在检查指定的云端存档…');
        await ghRequest(`/gists/${encodeURIComponent(targetGistId)}`, cleanToken);
      } else {
        setStatus('syncing', '正在查找已有云端存档…');
        const existing = await findExistingSyncGist(cleanToken);
        if (existing?.id) {
          targetGistId = existing.id;
        } else {
          setStatus('syncing', '正在创建私有云端存档…');
          const initialPayload = storeRef.exportCloudPayload();
          const created = await createSyncGist(cleanToken, initialPayload);
          targetGistId = created.id;
          createdNew = true;
          const canon = storeRef.getCloudContentCanonical(initialPayload);
          storeRef.updateSyncMeta({
            dirty: false,
            lastSyncedAt: Date.now(),
            lastRemoteUpdatedAt: created.updated_at || '',
            lastRemoteHash: quickHash(canon),
          });
        }
      }

      config = {
        token: cleanToken,
        gistId: targetGistId,
        login,
        autoSync: true,
      };
      writeConfig(config);

      if (createdNew) {
        setStatus('synced', `已创建私有存档 (@${login || 'GitHub'})`);
        return { login, gistId: targetGistId, createdNew: true, changedLocal: false, pushed: true };
      }

      const res = await syncNow({ reason: 'connect' });
      return { login, gistId: targetGistId, createdNew: false, ...res };
    } catch (err) {
      const msg = formatSyncError(err);
      const nextStatus = err?.status === 401 || err?.status === 403 ? 'auth_error' : 'error';
      setStatus(config ? nextStatus : 'unconfigured', config ? msg : '未连接云端', { error: msg });
      throw new Error(msg);
    }
  }

  function formatSyncError(err) {
    if (!err) return '云同步失败';
    if (err.status === 401) return 'Token 无效或已过期，请重新生成 gist Token';
    if (err.status === 403) return '权限不足或触发 GitHub 限流，请检查 gist 权限';
    if (err.status === 404) return '云端 Gist 存档不存在（可能已在 GitHub 删除）';
    if (err.isNetwork) return '网络连接 GitHub 失败，进度已安全保存在本机';
    return err.message || '云同步失败';
  }

  async function runSyncOnce({ reason = 'manual', forcePush = false } = {}) {
    if (!config?.token || !config?.gistId) {
      setStatus('unconfigured', '未连接云端');
      return { skipped: true, changedLocal: false, pushed: false };
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setStatus('offline', '当前离线，进度已保存在本机');
      return { offline: true, changedLocal: false, pushed: false };
    }

    setStatus('syncing', forcePush ? '正在覆盖云端存档…' : '云端同步中…');

    try {
      const now = Date.now();

      if (forcePush) {
        const localPayload = storeRef.exportCloudPayload();
        const patched = await patchSyncGist(config.token, config.gistId, localPayload);
        const canon = storeRef.getCloudContentCanonical(localPayload);
        storeRef.updateSyncMeta({
          dirty: false,
          lastSyncedAt: now,
          lastRemoteUpdatedAt: patched?.updated_at || '',
          lastRemoteHash: quickHash(canon),
        });
        setStatus('synced', '已用本机进度覆盖云端', {
          extra: { syncCompleted: true, changedLocal: false, pushed: true, reason },
        });
        return { changedLocal: false, pushed: true };
      }

      // 1. Pull remote gist
      const { data: gistObj } = await ghRequest(`/gists/${encodeURIComponent(config.gistId)}`, config.token);
      if (gistObj?.owner?.login && gistObj.owner.login !== config.login) {
        config = { ...config, login: gistObj.owner.login };
        writeConfig(config);
      }

      const remoteObj = await readGistContent(gistObj, config.token);
      let changedLocal = false;
      let needsPush = false;
      let mergedPayload = null;
      let mergedCanonical = '';

      if (!remoteObj) {
        // Empty or missing file in gist -> push local state
        mergedPayload = storeRef.exportCloudPayload();
        mergedCanonical = storeRef.getCloudContentCanonical(mergedPayload);
        needsPush = true;
      } else {
        const mergeRes = storeRef.mergeCloudSnapshot(remoteObj, { now });
        changedLocal = mergeRes.changedLocal;
        needsPush = mergeRes.needsPush;
        mergedPayload = mergeRes.mergedPayload;
        mergedCanonical = mergeRes.mergedCanonical;
      }

      let pushed = false;
      let remoteUpdatedAt = gistObj?.updated_at || '';

      // 2. Push ONLY when merged state differs from remote content
      if (needsPush) {
        const patched = await patchSyncGist(config.token, config.gistId, mergedPayload);
        pushed = true;
        remoteUpdatedAt = patched?.updated_at || remoteUpdatedAt;
      }

      storeRef.updateSyncMeta({
        dirty: false,
        lastSyncedAt: now,
        lastRemoteUpdatedAt: remoteUpdatedAt,
        lastRemoteHash: quickHash(mergedCanonical),
      });

      const okLabel = changedLocal && pushed
        ? '已双向合并并同步'
        : changedLocal
        ? '已拉取云端最新进度'
        : pushed
        ? '已推送至云端'
        : '云端已是最新';

      setStatus('synced', okLabel, {
        extra: { syncCompleted: true, changedLocal, pushed, reason },
      });
      return { changedLocal, pushed };
    } catch (err) {
      const msg = formatSyncError(err);
      if (err?.status === 401 || err?.status === 403) {
        setStatus('auth_error', msg, { error: msg });
      } else if (err?.isNetwork) {
        setStatus('offline', msg, { error: msg });
      } else {
        setStatus('error', msg, { error: msg });
      }
      throw new Error(msg);
    }
  }

  /**
   * Serialized bidirectional sync. If called while another sync is in flight,
   * queues one follow-up pass so latest mutations are never dropped.
   */
  async function syncNow(opts = {}) {
    if (inFlightPromise) {
      queuedRetry = true;
      return inFlightPromise;
    }
    inFlightPromise = (async () => {
      try {
        const first = await runSyncOnce(opts);
        if (queuedRetry) {
          queuedRetry = false;
          return await runSyncOnce({ reason: 'queued_followup' });
        }
        return first;
      } finally {
        inFlightPromise = null;
      }
    })();
    return inFlightPromise;
  }

  function scheduleAutoSync(reason = 'change') {
    if (!config?.token || !config?.gistId || !config.autoSync) return;
    if (status === 'auth_error') return;

    if (status !== 'syncing') {
      setStatus('dirty', '有本机改动，即将同步…');
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    const delayMs = reason === 'settings' ? 2800 : 1400;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      syncNow({ reason }).catch(() => {});
    }, delayMs);
  }

  function maybePullOnFocus() {
    if (!config?.token || !config?.gistId || !config.autoSync) return;
    if (status === 'auth_error' || inFlightPromise) return;
    const meta = storeRef.getSyncMeta();
    const elapsed = Date.now() - Number(meta.lastSyncedAt || 0);
    if (meta.dirty || elapsed >= AUTO_PULL_MIN_INTERVAL_MS) {
      syncNow({ reason: 'focus' }).catch(() => {});
    }
  }

  function disconnect() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    config = null;
    writeConfig(null);
    setStatus('unconfigured', '已断开本机云同步');
  }

  /**
   * Generate a one-click pairing URL using URL `#hash` fragment (never sent to web servers).
   */
  function buildPairingUrl(baseUrl = null) {
    if (!config?.token || !config?.gistId) {
      throw new Error('请先连接云端同步');
    }
    const base =
      baseUrl ||
      (typeof window !== 'undefined'
        ? `${window.location.origin}${window.location.pathname}`
        : 'https://baoyuxuan0731-wq.github.io/BOBs-Dictation-Skill/');
    const encoded = encodeBase64Url(JSON.stringify({ t: config.token, g: config.gistId }));
    return `${base}#sync=${encoded}`;
  }

  /**
   * Parse and immediately scrub `#sync=...` pairing payload from URL hash.
   */
  function consumePairingHash(hashStr = null) {
    const rawHash =
      hashStr !== null
        ? String(hashStr)
        : typeof window !== 'undefined'
        ? window.location.hash || ''
        : '';

    if (!rawHash.startsWith('#sync=')) return null;

    // Immediately scrub secret hash from browser address bar & history
    if (hashStr === null && typeof window !== 'undefined' && window.history?.replaceState) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }

    try {
      const encoded = rawHash.slice('#sync='.length).trim();
      const parsed = JSON.parse(decodeBase64Url(encoded));
      if (parsed && typeof parsed.t === 'string' && typeof parsed.g === 'string' && parsed.t && parsed.g) {
        return { token: parsed.t.trim(), gistId: normalizeGistId(parsed.g) };
      }
    } catch {
      return { invalid: true };
    }
    return { invalid: true };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function reloadConfig() {
    config = readConfig();
    status = config ? (storeRef.getSyncMeta().dirty ? 'dirty' : 'idle') : 'unconfigured';
    message = config ? '已配置云端同步' : '未连接云端';
    emit();
  }

  return {
    subscribe,
    getState,
    isConfigured: () => Boolean(config?.token && config?.gistId),
    connect,
    syncNow,
    scheduleAutoSync,
    maybePullOnFocus,
    disconnect,
    buildPairingUrl,
    consumePairingHash,
    reloadConfig,
  };
}

export const syncManager = createSyncManager();
