import { computeWritingPauseMs, resolveDataBase, resolveLexId, shuffleArray } from './config.js';
import { store } from './store.js';
import { GITHUB_TOKEN_CREATE_URL, syncManager } from './sync.js';
import { renderQrSvg } from './qr.js';
import { DictationAudio } from './audio.js';
import { DictationEngine } from './engine.js';
import {
  buildSmartReviewQueue,
  computeUrgencyScore,
  evaluateWordReview,
  formatDueText,
  formatTierBadge,
  formatTransitionPreview,
  getWordRetrievability,
  isLeech,
  isWordDue,
} from './srs.js';
import {
  renderForecastChart,
  renderForgettingChart,
  renderGrowthChart,
} from './charts.js';

const RING_RADIUS = 92;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const appRoot = document.getElementById('appRoot');
const toastRegion = document.getElementById('toastRegion');
const globalMistakeBadge = document.getElementById('globalMistakeBadge');
const globalDueBadge = document.getElementById('globalDueBadge');
const navSmartReviewBtn = document.getElementById('navSmartReviewBtn');
const navMemoryBtn = document.getElementById('navMemoryBtn');
const backupModal = document.getElementById('backupModal');
const backupTextarea = document.getElementById('backupTextarea');
const syncBtn = document.getElementById('syncBtn');
const syncStatusDot = document.getElementById('syncStatusDot');
const syncStatusLabel = document.getElementById('syncStatusLabel');
const cloudSyncPanel = document.getElementById('cloudSyncPanel');
const localBackupPanel = document.getElementById('localBackupPanel');
const modalTabCloudBtn = document.getElementById('modalTabCloudBtn');
const modalTabBackupBtn = document.getElementById('modalTabBackupBtn');

const audio = new DictationAudio();

const state = {
  dataBase: './data',
  index: null,
  booksCache: new Map(), // bookId -> bookJson
  view: 'home', // home | book | dictation | review | smart_review | memory
  activeBook: null,
  selectedSectionIds: new Set(),
  collapsedUnits: new Set(),
  collapsedLessons: new Set(),
  settings: store.getSettings(),

  // Smart review & memory notebook filters
  smartReviewBookId: 'all',
  chartTab: 'forecast', // forecast | forgetting | growth
  chartTabUserPicked: false,
  chartForecastDay: 0,
  chartCurveDay: 3,
  chartGrowthDay: 13,
  memoryFilterBookId: 'all',
  memoryFilterTier: 'all', // all | red | yellow | green | blue | leech
  memorySort: 'urgency', // urgency | recent | lapses

  // Active dictation / review session
  sessionContext: null, // { bookId, bookTitle, bookBaseUrl, sectionIds, label, mode: 'section'|'smart_review'|'memory_drill' }
  peeking: false,
  lastReview: null,

  // Cloud sync modal UI state
  syncModalTab: 'cloud', // 'cloud' | 'backup'
  showPairingQr: false,
  showTokenPlain: false,
};

const engine = new DictationEngine(audio, {
  onStateChange: (snap) => {
    if (state.view === 'dictation') {
      updateDictationStage(snap);
    }
  },
  onCountdown: ({ remainingMs, totalMs, progress }) => {
    if (state.view === 'dictation') {
      updateCountdownRing(remainingMs, totalMs, progress);
    }
  },
  onComplete: (result) => {
    openReview(result);
  },
});

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  toastRegion.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 2400);
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}分${String(rem).padStart(2, '0')}秒` : `${rem}秒`;
}

function getBookBaseUrl(bookId) {
  return `${state.dataBase}/books/${encodeURIComponent(bookId)}`;
}

function getItemKey(item) {
  if (item._key) return item._key;
  return resolveLexId(item);
}

function normalizeQueueItem(item, bookId, bookTitle) {
  const bid = item.bookId || bookId || 'default';
  const bTitle = item.bookTitle || bookTitle || bid;
  const wid = item.wordId || item.id || '';
  const lexId = resolveLexId(item);
  return {
    ...item,
    lexId,
    bookId: bid,
    bookTitle: bTitle,
    id: wid || lexId,
    wordId: wid || lexId,
    _key: lexId,
    _dataBase: state.dataBase,
    _bookBaseUrl: item._bookBaseUrl || getBookBaseUrl(bid),
  };
}

function updateGlobalBadges() {
  const redCount = store.getMistakeCount();
  const dueCount = store.getDueCount();

  if (globalMistakeBadge) {
    globalMistakeBadge.textContent = String(redCount);
    globalMistakeBadge.classList.toggle('zero', redCount === 0);
  }
  if (globalDueBadge) {
    globalDueBadge.textContent = String(dueCount);
    globalDueBadge.classList.toggle('zero', dueCount === 0);
  }
  navSmartReviewBtn?.classList.toggle('active-nav', state.view === 'smart_review');
  navMemoryBtn?.classList.toggle('active-nav', state.view === 'memory');
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const icon = document.getElementById('themeIcon');
  if (icon) icon.textContent = theme === 'dark' ? '☀' : '☾';
}

function getBookTitleById(bookId) {
  const fromIndex = state.index?.books?.find((b) => b.id === bookId)?.title;
  if (fromIndex) return fromIndex;
  const sample = store.getMemoryList({ bookId })[0];
  return sample?.meta?.bookTitle || bookId;
}

async function loadBook(bookId) {
  if (state.booksCache.has(bookId)) {
    return state.booksCache.get(bookId);
  }
  const meta = state.index?.books?.find((b) => b.id === bookId);
  const relPath = meta?.path || `books/${bookId}/book.json`;
  const res = await fetch(`${state.dataBase}/${relPath}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`无法加载词库 ${bookId}`);
  const data = await res.json();
  state.booksCache.set(bookId, data);
  store.registerBookLexicon(data);
  return data;
}

let hydrationPromise = null;
async function hydrateReferencedBooks() {
  if (hydrationPromise) return hydrationPromise;
  const needed = store.getUnhydratedBookIds();
  const availableIds = new Set((state.index?.books || []).map((b) => b.id));
  const toLoad = needed.filter((bid) => availableIds.has(bid) && !state.booksCache.has(bid));
  if (!toLoad.length) return false;

  hydrationPromise = (async () => {
    let loadedAny = false;
    await Promise.all(
      toLoad.map(async (bid) => {
        try {
          await loadBook(bid);
          loadedAny = true;
        } catch {
          // Ignore unreachable book while offline
        }
      })
    );
    return loadedAny;
  })().finally(() => {
    hydrationPromise = null;
  });

  const changed = await hydrationPromise;
  if (changed && state.view !== 'dictation') {
    render();
  }
  return changed;
}

function formatSyncTime(ts) {
  if (!ts) return '尚未同步';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return `今天 ${hh}:${mm}`;
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function updateSyncIndicator(snap = syncManager.getState()) {
  if (!syncStatusDot || !syncStatusLabel || !syncBtn) return;
  syncStatusDot.dataset.status = snap.status;

  let shortLabel = '云同步';
  if (snap.status === 'syncing') shortLabel = '同步中';
  else if (snap.status === 'synced') shortLabel = '已同步';
  else if (snap.status === 'dirty') shortLabel = '待同步';
  else if (snap.status === 'offline') shortLabel = '离线';
  else if (snap.status === 'auth_error' || snap.status === 'error') shortLabel = '同步异常';
  else if (snap.configured) shortLabel = '已连接';

  syncStatusLabel.textContent = shortLabel;
  const timeTip = snap.lastSyncedAt ? ` · 上次同步 ${formatSyncTime(snap.lastSyncedAt)}` : '';
  syncBtn.title = `${snap.message}${timeTip}`;
  syncBtn.classList.toggle('is-syncing', snap.status === 'syncing');
}

function setSyncModalTab(tab) {
  state.syncModalTab = tab === 'backup' ? 'backup' : 'cloud';
  const isCloud = state.syncModalTab === 'cloud';
  modalTabCloudBtn?.classList.toggle('active', isCloud);
  modalTabCloudBtn?.setAttribute('aria-selected', String(isCloud));
  modalTabBackupBtn?.classList.toggle('active', !isCloud);
  modalTabBackupBtn?.setAttribute('aria-selected', String(!isCloud));
  if (cloudSyncPanel) cloudSyncPanel.hidden = !isCloud;
  if (localBackupPanel) localBackupPanel.hidden = isCloud;
  if (isCloud) {
    renderCloudSyncModal();
  } else if (backupTextarea) {
    backupTextarea.value = store.exportBackupJson();
  }
}

function renderCloudSyncModal() {
  if (!cloudSyncPanel) return;
  const snap = syncManager.getState();

  if (!snap.configured) {
    const prevToken = document.getElementById('syncTokenInput')?.value || '';
    const prevGistId = document.getElementById('syncGistIdInput')?.value || '';
    const isBusy = snap.status === 'syncing';

    cloudSyncPanel.innerHTML = `
      <div class="sync-setup-steps">
        <div class="sync-step">
          <span class="sync-step-num">1</span>
          <div class="sync-step-body">
            <strong>生成专用 GitHub Token（只需一次）</strong>
            <p>点下方按钮已自动预填名称并只勾选 <code>gist</code> 权限（不接触任何仓库），拉到底点 <strong>Generate token</strong> 并复制。</p>
            <a class="btn btn-secondary btn-sm sync-ext-link" href="${GITHUB_TOKEN_CREATE_URL}" target="_blank" rel="noopener noreferrer">
              前往 GitHub 一键生成 gist Token ↗
            </a>
          </div>
        </div>
        <div class="sync-step">
          <span class="sync-step-num">2</span>
          <div class="sync-step-body">
            <strong>粘贴 Token 自动建档并同步</strong>
            <p>首次连接会自动创建你的私有（Secret）Gist 存档；之后电脑可弹出二维码，手机一扫即永久绑定。</p>
          </div>
        </div>
      </div>

      ${snap.lastError ? `<div class="sync-alert error">${escapeHtml(snap.lastError)}</div>` : ''}

      <div class="sync-form">
        <label class="sync-field">
          <span>GitHub Token（仅需 <code>gist</code> 权限）</span>
          <div class="sync-input-row">
            <input
              id="syncTokenInput"
              class="sync-input"
              type="${state.showTokenPlain ? 'text' : 'password'}"
              autocomplete="off"
              spellcheck="false"
              placeholder="粘贴 ghp_... 或 github_pat_..."
              value="${escapeHtml(prevToken)}"
            />
            <button class="btn btn-ghost btn-sm" id="syncToggleTokenBtn" type="button">
              ${state.showTokenPlain ? '隐藏' : '显示'}
            </button>
          </div>
        </label>

        <details class="sync-advanced">
          <summary>高级选项：手动指定已有 Gist ID（通常留空自动识别）</summary>
          <div class="sync-advanced-body">
            <input
              id="syncGistIdInput"
              class="sync-input"
              type="text"
              autocomplete="off"
              spellcheck="false"
              placeholder="留空则自动查找或创建私有存档"
              value="${escapeHtml(prevGistId)}"
            />
          </div>
        </details>

        <button class="btn btn-primary sync-connect-btn" id="syncConnectBtn" type="button" ${isBusy ? 'disabled' : ''}>
          ${isBusy ? '正在连接 GitHub…' : '连接并自动同步'}
        </button>

        <p class="sync-privacy-note">
          🔒 Token 仅保存在你当前浏览器本地，不会随 JSON 备份导出；进度保存在你的 GitHub 私有 Gist 中，外界不可见。
        </p>
      </div>
    `;

    document.getElementById('syncToggleTokenBtn')?.addEventListener('click', () => {
      state.showTokenPlain = !state.showTokenPlain;
      const input = document.getElementById('syncTokenInput');
      if (input) input.type = state.showTokenPlain ? 'text' : 'password';
      const btn = document.getElementById('syncToggleTokenBtn');
      if (btn) btn.textContent = state.showTokenPlain ? '隐藏' : '显示';
    });

    document.getElementById('syncConnectBtn')?.addEventListener('click', async () => {
      const tokenVal = document.getElementById('syncTokenInput')?.value.trim() || '';
      const gistVal = document.getElementById('syncGistIdInput')?.value.trim() || '';
      if (!tokenVal) {
        showToast('请先粘贴 GitHub Token');
        document.getElementById('syncTokenInput')?.focus();
        return;
      }
      try {
        const res = await syncManager.connect({ token: tokenVal, gistId: gistVal });
        state.showPairingQr = false;
        showToast(
          res.createdNew
            ? `云同步已开启 (@${res.login})，已创建私有存档`
            : `已绑定 @${res.login} 并合并云端进度`
        );
        await hydrateReferencedBooks();
        renderCloudSyncModal();
        if (state.view !== 'dictation') render();
      } catch (err) {
        showToast(err.message);
        renderCloudSyncModal();
      }
    });
    return;
  }

  // Connected Dashboard
  const trackedCount = Object.keys(store.getAllMemory()).length;
  const isBusy = snap.status === 'syncing';
  const gistShort = snap.gistId.length > 12 ? `${snap.gistId.slice(0, 6)}…${snap.gistId.slice(-4)}` : snap.gistId;
  const gistUrl = `https://gist.github.com/${encodeURIComponent(snap.gistId)}`;

  let qrHtml = '';
  let pairUrl = '';
  if (state.showPairingQr) {
    try {
      pairUrl = syncManager.buildPairingUrl();
      qrHtml = renderQrSvg(pairUrl, { level: 'L', quietZone: 4, sizePx: 206 });
    } catch (err) {
      qrHtml = `<p class="sync-alert error">${escapeHtml(err.message)}</p>`;
    }
  }

  cloudSyncPanel.innerHTML = `
    <div class="sync-status-card" data-status="${escapeHtml(snap.status)}">
      <div class="sync-status-top">
        <div class="sync-status-title">
          <span class="sync-dot" data-status="${escapeHtml(snap.status)}"></span>
          <strong>${escapeHtml(snap.message)}</strong>
        </div>
        <span class="sync-time-tag">${escapeHtml(formatSyncTime(snap.lastSyncedAt))}</span>
      </div>
      <div class="sync-meta-grid">
        <div>
          <small>GitHub 账号</small>
          <span>${snap.login ? `@${escapeHtml(snap.login)}` : '已授权'}</span>
        </div>
        <div>
          <small>已同步词条</small>
          <span>${trackedCount} 词</span>
        </div>
        <div>
          <small>私有 Gist</small>
          <a href="${gistUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(gistShort)} ↗</a>
        </div>
      </div>
      <p class="sync-auto-hint">打开网页自动拉取合并 · 每次批改自动推送 · 断网自动排队补推</p>
    </div>

    ${snap.lastError ? `<div class="sync-alert error">${escapeHtml(snap.lastError)}</div>` : ''}

    <div class="modal-actions-row">
      <button class="btn btn-primary" id="syncNowBtn" type="button" ${isBusy ? 'disabled' : ''}>
        ${isBusy ? '同步中…' : '立即双向同步'}
      </button>
      <button class="btn btn-secondary" id="syncToggleQrBtn" type="button">
        ${state.showPairingQr ? '收起手机二维码' : '手机扫码绑定'}
      </button>
    </div>

    ${
      state.showPairingQr
        ? `
      <div class="sync-qr-box" id="syncPairingBox">
        <div class="sync-qr-frame">${qrHtml}</div>
        <div class="sync-qr-info">
          <strong>用手机相机或浏览器扫码直接绑定</strong>
          <p>扫码打开后会自动合并本机与云端进度，并立即从地址栏清除密钥。</p>
          <div class="modal-actions-row">
            <button class="btn btn-secondary btn-sm" id="syncCopyPairLinkBtn" type="button">
              复制配对链接（发微信文件传输助手）
            </button>
          </div>
          <p class="sync-qr-warn">⚠ 二维码与链接含你的 Gist 密钥，请仅用于自己的设备，勿发给他人。</p>
        </div>
      </div>
    `
        : ''
    }

    <div class="sync-footer-bar">
      <button class="btn btn-ghost btn-sm" id="syncDisconnectBtn" type="button">断开本机同步</button>
      <details class="sync-danger-details">
        <summary>更多操作</summary>
        <div class="sync-danger-body">
          <button class="btn btn-ghost btn-sm danger-text" id="syncForcePushBtn" type="button" ${isBusy ? 'disabled' : ''}>
            用本机进度强制覆盖云端
          </button>
        </div>
      </details>
    </div>
  `;

  document.getElementById('syncNowBtn')?.addEventListener('click', async () => {
    try {
      const res = await syncManager.syncNow({ reason: 'manual' });
      if (res.changedLocal) {
        await hydrateReferencedBooks();
        if (state.view !== 'dictation') render();
      }
      showToast(syncManager.getState().message);
      renderCloudSyncModal();
    } catch (err) {
      showToast(err.message);
      renderCloudSyncModal();
    }
  });

  document.getElementById('syncToggleQrBtn')?.addEventListener('click', () => {
    state.showPairingQr = !state.showPairingQr;
    renderCloudSyncModal();
  });

  document.getElementById('syncCopyPairLinkBtn')?.addEventListener('click', async () => {
    try {
      const url = pairUrl || syncManager.buildPairingUrl();
      await navigator.clipboard.writeText(url);
      showToast('已复制配对链接，可在手机浏览器打开自动绑定');
    } catch {
      showToast('复制失败，请使用手机直接扫码');
    }
  });

  document.getElementById('syncDisconnectBtn')?.addEventListener('click', () => {
    if (!window.confirm('确认断开本机的云端同步吗？（不会删除本机进度，也不会删除 GitHub 私有存档）')) return;
    state.showPairingQr = false;
    syncManager.disconnect();
    showToast('已断开本机云同步');
    renderCloudSyncModal();
  });

  document.getElementById('syncForcePushBtn')?.addEventListener('click', async () => {
    if (!window.confirm('⚠️ 确认用当前设备的进度【强制覆盖】云端存档吗？云端里本机没有的词条记录将被替换。')) return;
    try {
      await syncManager.syncNow({ reason: 'force_push', forcePush: true });
      showToast('已用本机进度覆盖云端存档');
      renderCloudSyncModal();
    } catch (err) {
      showToast(err.message);
      renderCloudSyncModal();
    }
  });
}

/**
 * Render a 5-color stacked mastery bar (blue / green / yellow / red / unseen).
 */
function renderMasteryBar(summary, { size = '', showLegend = true, compact = false } = {}) {
  const total = summary.blue + summary.green + summary.yellow + summary.red + summary.unseen;
  if (total <= 0) return '';

  const pct = (n) => `${((n / total) * 100).toFixed(2)}%`;
  const barHtml = `
    <div class="mastery-bar ${size}" title="蓝 ${summary.blue} · 绿 ${summary.green} · 黄 ${summary.yellow} · 红 ${summary.red} · 未听 ${summary.unseen}">
      ${summary.blue > 0 ? `<span class="mastery-seg blue" style="width:${pct(summary.blue)}"></span>` : ''}
      ${summary.green > 0 ? `<span class="mastery-seg green" style="width:${pct(summary.green)}"></span>` : ''}
      ${summary.yellow > 0 ? `<span class="mastery-seg yellow" style="width:${pct(summary.yellow)}"></span>` : ''}
      ${summary.red > 0 ? `<span class="mastery-seg red" style="width:${pct(summary.red)}"></span>` : ''}
      ${summary.unseen > 0 ? `<span class="mastery-seg unseen" style="width:${pct(summary.unseen)}"></span>` : ''}
    </div>
  `;

  if (!showLegend) return barHtml;

  const legendItems = [];
  if (summary.blue > 0) legendItems.push(`<span class="legend-dot blue"><i></i>蓝 ${summary.blue}</span>`);
  if (summary.green > 0) legendItems.push(`<span class="legend-dot green"><i></i>绿 ${summary.green}</span>`);
  if (summary.yellow > 0) legendItems.push(`<span class="legend-dot yellow"><i></i>黄 ${summary.yellow}</span>`);
  if (summary.red > 0) legendItems.push(`<span class="legend-dot red"><i></i>红 ${summary.red}</span>`);
  if (!compact && summary.unseen > 0) {
    legendItems.push(`<span class="legend-dot unseen"><i></i>未听 ${summary.unseen}</span>`);
  }

  return `
    <div class="mastery-block">
      ${barHtml}
      ${legendItems.length ? `<div class="mastery-legend">${legendItems.join('')}</div>` : ''}
    </div>
  `;
}

// ==========================================
// Views Router
// ==========================================

function render() {
  updateGlobalBadges();
  if (state.view === 'home') renderHome();
  else if (state.view === 'book') renderBookSetup();
  else if (state.view === 'dictation') renderDictationShell();
  else if (state.view === 'review') renderReview();
  else if (state.view === 'smart_review') renderSmartReview();
  else if (state.view === 'memory') renderMemoryNotebook();
}

// ==========================================
// Home Bookshelf
// ==========================================

function renderHome() {
  const books = state.index?.books || [];
  const globalSummary = store.getSummary();

  const cardsHtml = books.length
    ? books
        .map((book) => {
          const summary = store.getSummary({ bookId: book.id, totalWords: book.wordCount });
          const accents = (book.accentsAvailable || []).map((a) => (a === 'uk' ? '英音' : '美音'));
          const accentChips = accents.length
            ? accents.map((lbl) => `<span class="chip accent">${lbl}音频</span>`).join('')
            : `<span class="chip">浏览器语音</span>`;
          const dueChip =
            summary.dueTotal > 0 ? `<span class="chip warm">到期 ${summary.dueTotal}</span>` : '';
          const redChip =
            summary.red > 0 ? `<span class="chip danger">红词 ${summary.red}</span>` : '';
          const structureChips =
            book.unitCount > 0 && book.lessonCount > 0
              ? `<span class="chip">${book.unitCount} 单元</span><span class="chip">${book.lessonCount} 课</span>`
              : `<span class="chip">${book.sectionCount} 节</span>`;
          const footerSummary =
            book.unitTitles && book.unitTitles.length
              ? `${book.unitTitles.slice(0, 3).join(' · ')}${book.unitTitles.length > 3 ? ' …' : ''}`
              : `${(book.sectionTitles || []).slice(0, 2).join(' · ')}${book.sectionCount > 2 ? ' …' : ''}`;

          return `
            <button class="card book-card" type="button" data-open-book="${escapeHtml(book.id)}">
              <div class="book-card-top">
                <div>
                  <h2>${escapeHtml(book.title)}</h2>
                  <p>${escapeHtml(book.subtitle || book.sourceNote || '英语听写词库')}</p>
                </div>
              </div>
              <div class="chip-row">
                ${structureChips}
                <span class="chip">${book.wordCount} 词</span>
                ${accentChips}
                ${dueChip}
                ${redChip}
              </div>
              ${summary.tracked > 0 ? renderMasteryBar(summary, { compact: false }) : ''}
              <div class="book-card-footer">
                <span>${escapeHtml(footerSummary)}</span>
                <strong>进入选节 →</strong>
              </div>
            </button>
          `;
        })
        .join('')
    : `
      <div class="card empty-state">
        <h3>当前还没有入库词表</h3>
        <p>把英语词表 PDF 放到 <code>inbox_pdfs/</code>，通过 BOBs-Dictation-Skill 提取并生成后就会出现在这里。</p>
      </div>
    `;

  const heroCta =
    globalSummary.dueTotal > 0
      ? `<button class="btn btn-warm" type="button" id="homeSmartReviewBtn">今日智能复习 (${globalSummary.dueTotal} 词到期)</button>`
      : globalSummary.tracked > 0
        ? `<button class="btn btn-secondary" type="button" id="homeSmartReviewBtn">智能复习与记忆图表 (${globalSummary.tracked} 词)</button>`
        : `<button class="btn btn-secondary" type="button" id="homeSmartReviewBtn">查看遗忘曲线与智能复习</button>`;

  appRoot.innerHTML = `
    <section class="page-header">
      <div>
        <h1 class="page-title">英语听写书架</h1>
        <p class="page-subtitle">选一本书与小节即可低头手写听写；批改后自动生成红/黄/绿/蓝 5 色记忆曲线，按艾宾浩斯间隔智能复习。</p>
      </div>
      <div class="hero-actions">${heroCta}</div>
    </section>

    <div class="books-grid">${cardsHtml}</div>
  `;

  appRoot.querySelectorAll('[data-open-book]').forEach((btn) => {
    btn.addEventListener('click', () => openBook(btn.dataset.openBook));
  });
  document.getElementById('homeSmartReviewBtn')?.addEventListener('click', () => {
    state.smartReviewBookId = 'all';
    state.view = 'smart_review';
    render();
  });
}

// ==========================================
// Book Setup (3-Level Tree + Settings)
// ==========================================

async function openBook(bookId) {
  appRoot.innerHTML = `<div class="loading-card"><div class="spinner"></div><p>正在加载词库章节…</p></div>`;
  try {
    const book = await loadBook(bookId);
    state.activeBook = book;
    state.selectedSectionIds = new Set(book.sections.length ? [book.sections[0].id] : []);
    state.collapsedUnits = new Set();
    state.collapsedLessons = new Set();
    const tree = buildSectionTree(book.sections || []);
    if (tree && tree.length > 3) {
      tree.slice(1).forEach((u) => state.collapsedUnits.add(u.name));
    }
    state.view = 'book';
    render();
  } catch (err) {
    showToast(err.message || '加载词库失败');
    state.view = 'home';
    render();
  }
}

function isExpandedSection(sec) {
  return /拓展|扩|ext/i.test(`${sec.category || ''} ${sec.id || ''}`);
}

function buildSectionTree(sections) {
  if (!sections.some((s) => s.unit)) return null;
  const units = [];
  const unitMap = new Map();

  for (const sec of sections) {
    const unitName = sec.unit || '其他';
    let unitNode = unitMap.get(unitName);
    if (!unitNode) {
      unitNode = { name: unitName, sections: [], lessons: [], lessonMap: new Map(), directSections: [] };
      unitMap.set(unitName, unitNode);
      units.push(unitNode);
    }
    unitNode.sections.push(sec);

    if (sec.lesson) {
      let lessonNode = unitNode.lessonMap.get(sec.lesson);
      if (!lessonNode) {
        lessonNode = {
          key: `${unitName}::${sec.lesson}`,
          name: sec.lesson,
          sections: [],
        };
        unitNode.lessonMap.set(sec.lesson, lessonNode);
        unitNode.lessons.push(lessonNode);
      }
      lessonNode.sections.push(sec);
    } else {
      unitNode.directSections.push(sec);
    }
  }
  return units;
}

function getSelectedWords(book) {
  const list = [];
  for (const sec of book.sections || []) {
    if (!state.selectedSectionIds.has(sec.id)) continue;
    for (const w of sec.words || []) {
      list.push(
        normalizeQueueItem(
          {
            ...w,
            sectionId: sec.id,
            sectionTitle: sec.title,
          },
          book.id,
          book.title
        )
      );
    }
  }
  return list;
}

function estimateSessionSeconds(words, settings) {
  if (!words.length) return 0;
  const count = settings.limitCount > 0 ? Math.min(words.length, settings.limitCount) : words.length;
  const sample = words.slice(0, count);
  let totalSec = 1;
  for (const w of sample) {
    const readSec = (1.15 / (settings.rate || 1)) * (settings.repeatCount || 2);
    const gapSec = Math.max(0, (settings.repeatCount || 2) - 1) * (settings.repeatGapSec || 1.4);
    const writeSec = computeWritingPauseMs(w.word, settings) / 1000;
    const cueSec = settings.announceNumber ? 1.1 : 0.3;
    totalSec += readSec + gapSec + writeSec + cueSec;
  }
  return Math.round(totalSec);
}

function renderBookSetup() {
  const book = state.activeBook;
  if (!book) {
    state.view = 'home';
    render();
    return;
  }

  const s = state.settings;
  const selectedWords = getSelectedWords(book);
  const effectiveCount = s.limitCount > 0 ? Math.min(selectedWords.length, s.limitCount) : selectedWords.length;
  const estSec = estimateSessionSeconds(selectedWords, s);
  const allBookLexIds = (book.sections || []).flatMap((sec) => (sec.words || []).map((w) => resolveLexId(w)));
  const bookSummary = store.getLexIdsSummary(allBookLexIds);
  const bookMistakes = store.getMistakeList(book.id);
  const tree = buildSectionTree(book.sections || []);
  const hasCategories = (book.sections || []).some((sec) => sec.category);

  const renderLeafItem = (sec, compact = false) => {
    const checked = state.selectedSectionIds.has(sec.id);
    const st = store.getSectionStat(book.id, sec.id);
    const secLexIds = (sec.words || []).map((w) => resolveLexId(w));
    const secSummary = store.getLexIdsSummary(secLexIds);
    const statText = st ? `已练 ${st.sessions} 次 · 最近 ${st.lastAccuracy}%` : '尚未听写';
    const isExt = isExpandedSection(sec);
    const labelText = compact ? sec.category || sec.title : sec.title;
    const catPill =
      compact && sec.category
        ? `<span class="chip ${isExt ? 'warm' : 'accent'}">${isExt ? '拓展' : '核心'}</span>`
        : '';

    const rightBadge =
      secSummary.red > 0
        ? `<span class="chip danger">红 ${secSummary.red}</span>`
        : secSummary.yellow > 0
          ? `<span class="tier-pill yellow">黄 ${secSummary.yellow}</span>`
          : secSummary.tracked > 0
            ? `<span class="tier-pill ${secSummary.blue === secLexIds.length ? 'blue' : 'green'}">${secSummary.blue + secSummary.green}/${secLexIds.length}</span>`
            : `<span class="chip">${sec.words.length} 词</span>`;

    return `
      <label class="${compact ? 'tree-cat-item' : 'section-item'} ${checked ? 'selected' : ''}">
        <input type="checkbox" data-sec-id="${escapeHtml(sec.id)}" ${checked ? 'checked' : ''} />
        <div class="section-meta">
          <strong class="cat-title-row">${catPill}<span>${escapeHtml(labelText)}</span></strong>
          <small>${sec.words.length} 词 · ${statText}</small>
          ${secSummary.tracked > 0 ? `<div style="margin-top:6px;">${renderMasteryBar(secSummary, { size: 'sm', showLegend: false })}</div>` : ''}
        </div>
        ${rightBadge}
      </label>
    `;
  };

  let selectorHtml = '';
  if (tree) {
    selectorHtml = `<div class="tree-root">${tree
      .map((unitNode) => {
        const unitCollapsed = state.collapsedUnits.has(unitNode.name);
        const unitLexIds = unitNode.sections.flatMap((item) => (item.words || []).map((w) => resolveLexId(w)));
        const unitSummary = store.getLexIdsSummary(unitLexIds);
        const unitSelectedCount = unitNode.sections.filter((item) => state.selectedSectionIds.has(item.id)).length;
        const unitAllChecked = unitSelectedCount === unitNode.sections.length && unitNode.sections.length > 0;
        const unitPartial = unitSelectedCount > 0 && !unitAllChecked;

        const lessonsHtml = unitNode.lessons
          .map((lessonNode) => {
            const lessonCollapsed = state.collapsedLessons.has(lessonNode.key);
            const lessonLexIds = lessonNode.sections.flatMap((item) => (item.words || []).map((w) => resolveLexId(w)));
            const lessonSummary = store.getLexIdsSummary(lessonLexIds);
            const lessonSelectedCount = lessonNode.sections.filter((item) => state.selectedSectionIds.has(item.id)).length;
            const lessonAllChecked = lessonSelectedCount === lessonNode.sections.length && lessonNode.sections.length > 0;
            const lessonPartial = lessonSelectedCount > 0 && !lessonAllChecked;

            return `
              <div class="tree-lesson">
                <div class="tree-lesson-head">
                  <input
                    type="checkbox"
                    data-lesson-toggle="${escapeHtml(lessonNode.key)}"
                    data-partial="${lessonPartial ? '1' : '0'}"
                    ${lessonAllChecked ? 'checked' : ''}
                    aria-label="选择 ${escapeHtml(unitNode.name)} ${escapeHtml(lessonNode.name)}"
                  />
                  <button class="tree-toggle-btn" type="button" data-collapse-lesson="${escapeHtml(lessonNode.key)}">
                    <span class="tree-chevron">${lessonCollapsed ? '▸' : '▾'}</span>
                    <strong class="tree-lesson-name">${escapeHtml(lessonNode.name)}</strong>
                    <span class="tree-meta-right">
                      ${lessonSummary.red > 0 ? `<span class="tier-pill red">红 ${lessonSummary.red}</span>` : ''}
                      <span class="tree-count">${lessonLexIds.length} 词</span>
                    </span>
                  </button>
                </div>
                ${
                  lessonCollapsed
                    ? ''
                    : `<div class="tree-cat-list">${lessonNode.sections.map((sec) => renderLeafItem(sec, true)).join('')}</div>`
                }
              </div>
            `;
          })
          .join('');

        const directHtml = unitNode.directSections.length
          ? `<div class="tree-cat-list">${unitNode.directSections.map((sec) => renderLeafItem(sec, true)).join('')}</div>`
          : '';

        return `
          <div class="tree-unit">
            <div class="tree-unit-head">
              <input
                type="checkbox"
                data-unit-toggle="${escapeHtml(unitNode.name)}"
                data-partial="${unitPartial ? '1' : '0'}"
                ${unitAllChecked ? 'checked' : ''}
                aria-label="选择 ${escapeHtml(unitNode.name)} 全部内容"
              />
              <button class="tree-toggle-btn" type="button" data-collapse-unit="${escapeHtml(unitNode.name)}">
                <span class="tree-chevron">${unitCollapsed ? '▸' : '▾'}</span>
                <strong class="tree-unit-name">${escapeHtml(unitNode.name)}</strong>
                <span class="tree-meta-right">
                  ${unitSummary.tracked > 0 ? `<span class="tier-pill green">已听 ${unitSummary.tracked}/${unitLexIds.length}</span>` : ''}
                  <span class="tree-count">${unitNode.lessons.length ? `${unitNode.lessons.length} 课 · ` : ''}${unitLexIds.length} 词</span>
                </span>
              </button>
            </div>
            ${unitCollapsed ? '' : `<div class="tree-unit-body">${lessonsHtml}${directHtml}</div>`}
          </div>
        `;
      })
      .join('')}</div>`;
  } else {
    selectorHtml = `<div class="section-list">${book.sections.map((sec) => renderLeafItem(sec, false)).join('')}</div>`;
  }

  const dynamicPreview = `短词约 ${(computeWritingPauseMs('core', s) / 1000).toFixed(1)}s · 长词约 ${(
    computeWritingPauseMs('electromagnetism', s) / 1000
  ).toFixed(1)}s`;

  appRoot.innerHTML = `
    <button class="back-link" type="button" id="backHomeBtn">← 返回书架</button>
    <section class="page-header">
      <div style="flex:1; min-width: 240px;">
        <h1 class="page-title">${escapeHtml(book.title)}</h1>
        <p class="page-subtitle">${escapeHtml(book.subtitle || book.sourceNote || '')}</p>
        ${bookSummary.tracked > 0 ? `<div style="margin-top: 12px; max-width: 520px;">${renderMasteryBar(bookSummary)}</div>` : ''}
      </div>
      ${
        bookSummary.tracked > 0
          ? `<button class="btn ${bookSummary.dueTotal > 0 ? 'btn-warm' : 'btn-secondary'}" type="button" id="bookSmartReviewBtn">
              本书智能复习${bookSummary.dueTotal > 0 ? ` (${bookSummary.dueTotal} 到期)` : ''}
            </button>`
          : ''
      }
    </section>

    <div class="setup-grid">
      <section class="card panel">
        <div class="panel-header">
          <h2 class="panel-title">1. ${tree ? '按单元 / 课次选词' : '选择听写小节'}</h2>
          <div class="text-actions">
            ${hasCategories ? '<button class="text-btn" type="button" id="selectCoreOnlyBtn">只选核心</button>' : ''}
            <button class="text-btn" type="button" id="selectAllSecBtn">全选</button>
            <button class="text-btn" type="button" id="clearSecBtn">清空</button>
          </div>
        </div>
        ${selectorHtml}
      </section>

      <section class="card panel">
        <div class="panel-header">
          <h2 class="panel-title">2. 听写节奏设置</h2>
        </div>

        <div class="settings-stack">
          <div class="setting-group">
            <div class="setting-label">
              <span>播报顺序</span>
              <span class="setting-value">${s.shuffle ? '每次随机乱序' : '按词表原顺序'}</span>
            </div>
            <div class="segmented" data-setting="shuffle">
              <button type="button" class="seg-btn ${s.shuffle ? 'active' : ''}" data-val="true">乱序（推荐）</button>
              <button type="button" class="seg-btn ${!s.shuffle ? 'active' : ''}" data-val="false">按原序</button>
            </div>
          </div>

          <div class="setting-group">
            <div class="setting-label">
              <span>口音 & 朗读遍数</span>
            </div>
            <div class="segmented" data-setting="accent">
              <button type="button" class="seg-btn ${s.accent === 'us' ? 'active' : ''}" data-val="us">美音 US</button>
              <button type="button" class="seg-btn ${s.accent === 'uk' ? 'active' : ''}" data-val="uk">英音 UK</button>
            </div>
            <div class="segmented" data-setting="repeatCount">
              <button type="button" class="seg-btn ${s.repeatCount === 1 ? 'active' : ''}" data-val="1">读 1 遍</button>
              <button type="button" class="seg-btn ${s.repeatCount === 2 ? 'active' : ''}" data-val="2">读 2 遍</button>
              <button type="button" class="seg-btn ${s.repeatCount === 3 ? 'active' : ''}" data-val="3">读 3 遍</button>
            </div>
          </div>

          <div class="setting-group">
            <div class="setting-label">
              <span>朗读语速</span>
              <span class="setting-value">${s.rate.toFixed(2).replace(/0$/, '')}x</span>
            </div>
            <div class="segmented" data-setting="rate">
              <button type="button" class="seg-btn ${s.rate === 0.75 ? 'active' : ''}" data-val="0.75">0.75x</button>
              <button type="button" class="seg-btn ${s.rate === 0.85 ? 'active' : ''}" data-val="0.85">0.85x</button>
              <button type="button" class="seg-btn ${s.rate === 1.0 ? 'active' : ''}" data-val="1">1.0x</button>
              <button type="button" class="seg-btn ${s.rate === 1.15 ? 'active' : ''}" data-val="1.15">1.15x</button>
            </div>
          </div>

          <div class="setting-group">
            <div class="setting-label">
              <span>说完停顿（留时间写）</span>
              <span class="setting-value">${s.pauseMode === 'fixed' ? `固定 ${s.fixedPauseSec} 秒` : dynamicPreview}</span>
            </div>
            <div class="segmented" data-setting="pauseMode">
              <button type="button" class="seg-btn ${s.pauseMode === 'dynamic' ? 'active' : ''}" data-val="dynamic">按词长动态</button>
              <button type="button" class="seg-btn ${s.pauseMode === 'fixed' ? 'active' : ''}" data-val="fixed">固定秒数</button>
            </div>
            ${
              s.pauseMode === 'dynamic'
                ? `
                  <div class="segmented" data-setting="dynamicPace">
                    <button type="button" class="seg-btn ${s.dynamicPace === 'fast' ? 'active' : ''}" data-val="fast">紧凑写</button>
                    <button type="button" class="seg-btn ${s.dynamicPace === 'standard' ? 'active' : ''}" data-val="standard">标准（推荐）</button>
                    <button type="button" class="seg-btn ${s.dynamicPace === 'relaxed' ? 'active' : ''}" data-val="relaxed">宽松慢写</button>
                  </div>
                `
                : `
                  <input type="range" class="range-slider" id="fixedPauseSlider" min="3" max="20" step="1" value="${s.fixedPauseSec}" />
                `
            }
          </div>

          <div class="setting-group">
            <div class="setting-label">
              <span>题量抽考</span>
            </div>
            <div class="segmented segmented-wrap" data-setting="limitCount">
              <button type="button" class="seg-btn ${s.limitCount === 0 ? 'active' : ''}" data-val="0">全部</button>
              <button type="button" class="seg-btn ${s.limitCount === 10 ? 'active' : ''}" data-val="10">抽 10 词</button>
              <button type="button" class="seg-btn ${s.limitCount === 20 ? 'active' : ''}" data-val="20">抽 20 词</button>
              <button type="button" class="seg-btn ${s.limitCount === 30 ? 'active' : ''}" data-val="30">抽 30 词</button>
            </div>
          </div>

          <div class="setting-group">
            <div class="setting-label">
              <span>听写时屏幕提示</span>
            </div>
            <div class="segmented segmented-wrap" data-setting="hintMode">
              <button type="button" class="seg-btn ${s.hintMode === 'confusable' ? 'active' : ''}" data-val="confusable">仅同音词</button>
              <button type="button" class="seg-btn ${s.hintMode === 'none' ? 'active' : ''}" data-val="none">纯盲写</button>
              <button type="button" class="seg-btn ${s.hintMode === 'pos' ? 'active' : ''}" data-val="pos">仅词性</button>
              <button type="button" class="seg-btn ${s.hintMode === 'meaning' ? 'active' : ''}" data-val="meaning">显示中文</button>
            </div>
          </div>

          <div class="toggle-list">
            <label class="toggle-row">
              <span>换词提示音与最后 1 秒提醒<small>低头写字时靠声音知道何时切下一题</small></span>
              <input class="switch" type="checkbox" data-toggle="chimeEnabled" ${s.chimeEnabled ? 'checked' : ''} />
            </label>
            <label class="toggle-row">
              <span>语音报题号（Number 1, 2…）<small>完全不看屏幕也能对齐草稿纸序号</small></span>
              <input class="switch" type="checkbox" data-toggle="announceNumber" ${s.announceNumber ? 'checked' : ''} />
            </label>
            <label class="toggle-row">
              <span>切换后台自动暂停<small>防止回消息时后台把词全部念完</small></span>
              <input class="switch" type="checkbox" data-toggle="autoPauseHidden" ${s.autoPauseHidden ? 'checked' : ''} />
            </label>
          </div>
        </div>

        <div class="start-dock">
          <div class="summary-note">
            <span>已选 <strong>${state.selectedSectionIds.size}</strong> 节 · <strong>${effectiveCount}</strong> 词</span>
            <span>预计约 <strong>${formatDuration(estSec)}</strong></span>
          </div>
          <button class="btn btn-primary btn-lg" type="button" id="startDictationBtn" ${effectiveCount === 0 ? 'disabled' : ''}>
            开始听写（${s.shuffle ? '乱序' : '按原序'} · ${effectiveCount} 词）
          </button>
          ${
            bookMistakes.length > 0
              ? `<button class="btn btn-secondary" type="button" id="startBookMistakesBtn">只听本书红词（${bookMistakes.length} 词乱序）</button>`
              : ''
          }
        </div>
      </section>
    </div>
  `;

  document.getElementById('backHomeBtn')?.addEventListener('click', () => {
    state.view = 'home';
    render();
  });

  document.getElementById('bookSmartReviewBtn')?.addEventListener('click', () => {
    state.smartReviewBookId = book.id;
    state.view = 'smart_review';
    render();
  });

  document.getElementById('selectCoreOnlyBtn')?.addEventListener('click', () => {
    state.selectedSectionIds = new Set(
      book.sections.filter((sec) => !isExpandedSection(sec)).map((sec) => sec.id)
    );
    renderBookSetup();
  });

  document.getElementById('selectAllSecBtn')?.addEventListener('click', () => {
    state.selectedSectionIds = new Set(book.sections.map((sec) => sec.id));
    renderBookSetup();
  });
  document.getElementById('clearSecBtn')?.addEventListener('click', () => {
    state.selectedSectionIds = new Set();
    renderBookSetup();
  });

  appRoot.querySelectorAll('[data-partial="1"]').forEach((cb) => {
    cb.indeterminate = true;
  });

  appRoot.querySelectorAll('[data-unit-toggle]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const unitName = cb.dataset.unitToggle;
      const unitSections = book.sections.filter((sec) => (sec.unit || '其他') === unitName);
      for (const sec of unitSections) {
        if (cb.checked) state.selectedSectionIds.add(sec.id);
        else state.selectedSectionIds.delete(sec.id);
      }
      renderBookSetup();
    });
  });

  appRoot.querySelectorAll('[data-lesson-toggle]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.dataset.lessonToggle;
      const lessonSections = book.sections.filter((sec) => `${sec.unit || '其他'}::${sec.lesson || ''}` === key);
      for (const sec of lessonSections) {
        if (cb.checked) state.selectedSectionIds.add(sec.id);
        else state.selectedSectionIds.delete(sec.id);
      }
      renderBookSetup();
    });
  });

  appRoot.querySelectorAll('[data-collapse-unit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = btn.dataset.collapseUnit;
      if (state.collapsedUnits.has(u)) state.collapsedUnits.delete(u);
      else state.collapsedUnits.add(u);
      renderBookSetup();
    });
  });

  appRoot.querySelectorAll('[data-collapse-lesson]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.collapseLesson;
      if (state.collapsedLessons.has(k)) state.collapsedLessons.delete(k);
      else state.collapsedLessons.add(k);
      renderBookSetup();
    });
  });

  appRoot.querySelectorAll('[data-sec-id]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = cb.dataset.secId;
      if (cb.checked) state.selectedSectionIds.add(id);
      else state.selectedSectionIds.delete(id);
      renderBookSetup();
    });
  });

  appRoot.querySelectorAll('[data-setting]').forEach((group) => {
    const key = group.dataset.setting;
    group.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        let val = btn.dataset.val;
        if (val === 'true') val = true;
        else if (val === 'false') val = false;
        else if (['repeatCount', 'rate', 'limitCount'].includes(key)) val = Number(val);
        state.settings = store.saveSettings({ [key]: val });
        renderBookSetup();
      });
    });
  });

  document.getElementById('fixedPauseSlider')?.addEventListener('input', (e) => {
    state.settings = store.saveSettings({ fixedPauseSec: Number(e.target.value) });
    renderBookSetup();
  });

  appRoot.querySelectorAll('[data-toggle]').forEach((sw) => {
    sw.addEventListener('change', () => {
      const key = sw.dataset.toggle;
      const patch = { [key]: sw.checked };
      if (key === 'chimeEnabled') patch.endTickEnabled = sw.checked;
      state.settings = store.saveSettings(patch);
    });
  });

  document.getElementById('startDictationBtn')?.addEventListener('click', () => {
    const words = getSelectedWords(book);
    if (!words.length) return;
    let queue = state.settings.shuffle ? shuffleArray(words) : words;
    if (state.settings.limitCount > 0) {
      queue = queue.slice(0, state.settings.limitCount);
    }
    const secTitles = book.sections
      .filter((sec) => state.selectedSectionIds.has(sec.id))
      .map((sec) => sec.title);

    launchDictation(queue, {
      bookId: book.id,
      bookTitle: book.title,
      bookBaseUrl: getBookBaseUrl(book.id),
      sectionIds: Array.from(state.selectedSectionIds),
      label: secTitles.length === 1 ? secTitles[0] : `${book.title}（${secTitles.length} 节联考）`,
      mode: 'section',
      returnView: 'book',
    });
  });

  document.getElementById('startBookMistakesBtn')?.addEventListener('click', () => {
    const queue = shuffleArray(bookMistakes.map((m) => normalizeQueueItem(m, m.bookId, m.bookTitle)));
    launchDictation(queue, {
      bookId: book.id,
      bookTitle: book.title,
      bookBaseUrl: getBookBaseUrl(book.id),
      sectionIds: [],
      label: `${book.title} · 红词专项`,
      mode: 'memory_drill',
      returnView: 'book',
    });
  });
}

function launchDictation(queue, context) {
  if (!queue.length) {
    showToast('没有可听写的单词');
    return;
  }
  const normalized = queue.map((item) => normalizeQueueItem(item, context.bookId, context.bookTitle));
  audio.unlock();
  state.sessionContext = context;
  state.peeking = false;
  state.view = 'dictation';
  renderDictationShell();
  engine.start(normalized, context.bookBaseUrl || '', state.settings);
}

// ==========================================
// Live Dictation Player
// ==========================================

function renderDictationShell() {
  const ctx = state.sessionContext;
  appRoot.innerHTML = `
    <div class="player-shell">
      <div class="player-topbar">
        <button class="btn btn-ghost" type="button" id="exitDictationBtn">← 退出</button>
        <span class="chip accent">${state.settings.accent === 'uk' ? '英音 UK' : '美音 US'} · ${ctx?.mode === 'smart_review' ? '智能混抽' : state.settings.shuffle ? '乱序' : '原序'}</span>
        <button class="btn btn-ghost" type="button" id="finishEarlyBtn">提前对答案</button>
      </div>

      <div class="progress-track">
        <div class="progress-fill" id="playerProgressFill" style="width: 0%"></div>
      </div>

      <section class="card player-stage">
        <div class="stage-meta">
          <span id="stageSectionLabel">${escapeHtml(ctx?.label || '')}</span>
          <span class="word-counter" id="stageCounter">1 / 1</span>
        </div>

        <div class="ring-wrap">
          <svg class="ring-svg" viewBox="0 0 216 216" aria-hidden="true">
            <circle class="ring-track" cx="108" cy="108" r="${RING_RADIUS}" />
            <circle
              class="ring-progress"
              id="ringProgress"
              cx="108"
              cy="108"
              r="${RING_RADIUS}"
              stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}"
              stroke-dashoffset="0"
            />
          </svg>
          <div class="ring-center">
            <span class="phase-pill" id="phasePill">准备开始</span>
            <div class="ring-big" id="ringCenterMain">…</div>
            <div class="ring-sub" id="ringCenterSub">请拿好笔，即将播报</div>
          </div>
        </div>

        <div class="hint-box" id="hintBox">
          <span class="hint-muted">盲写模式 · 听音手写，长按下方「偷看」可核对当前词</span>
        </div>

        <div class="controls-primary">
          <button class="ctrl-btn" type="button" id="prevWordBtn">← 上一题</button>
          <button class="ctrl-btn primary" type="button" id="pauseResumeBtn">⏸ 暂停</button>
          <button class="ctrl-btn" type="button" id="nextWordBtn">下一题 →</button>
        </div>

        <div class="controls-secondary">
          <button class="ctrl-btn" type="button" id="replayWordBtn">🔊 重读</button>
          <button class="ctrl-btn" type="button" id="peekWordBtn">👁 长按偷看</button>
          <button class="ctrl-btn" type="button" id="flagWordBtn">☆ 犹豫标星</button>
        </div>
      </section>

      <div class="kbd-legend">
        <span><kbd>Space</kbd> 暂停 / 继续</span>
        <span><kbd>R</kbd> 重读</span>
        <span><kbd>←</kbd> <kbd>→</kbd> 切题</span>
        <span><kbd>M</kbd> 犹豫标星</span>
        <span>长按 <kbd>P</kbd> 偷看</span>
      </div>
    </div>
  `;

  document.getElementById('exitDictationBtn')?.addEventListener('click', () => {
    engine.stop();
    state.view = ctx?.returnView || (state.activeBook ? 'book' : 'home');
    render();
  });

  document.getElementById('finishEarlyBtn')?.addEventListener('click', () => {
    engine.finishEarly();
  });

  document.getElementById('prevWordBtn')?.addEventListener('click', () => engine.prev());
  document.getElementById('nextWordBtn')?.addEventListener('click', () => engine.next());
  document.getElementById('pauseResumeBtn')?.addEventListener('click', () => engine.togglePause());
  document.getElementById('replayWordBtn')?.addEventListener('click', () => engine.replay());
  document.getElementById('flagWordBtn')?.addEventListener('click', () => engine.toggleFlag());

  const peekBtn = document.getElementById('peekWordBtn');
  if (peekBtn) {
    const startPeek = (e) => {
      e.preventDefault();
      state.peeking = true;
      updateHintBox(engine.getSnapshot());
    };
    const endPeek = () => {
      if (!state.peeking) return;
      state.peeking = false;
      updateHintBox(engine.getSnapshot());
    };
    peekBtn.addEventListener('pointerdown', startPeek);
    peekBtn.addEventListener('pointerup', endPeek);
    peekBtn.addEventListener('pointerleave', endPeek);
    peekBtn.addEventListener('pointercancel', endPeek);
  }
}

function updateHintBox(snap) {
  const box = document.getElementById('hintBox');
  if (!box || !snap.currentItem) return;
  const item = snap.currentItem;

  if (state.peeking) {
    const ipa = state.settings.accent === 'uk' ? item.phonetic_uk || item.phonetic_us : item.phonetic_us || item.phonetic_uk;
    box.innerHTML = `
      <span class="hint-word">${escapeHtml(item.word)}</span>
      <span class="hint-detail">${escapeHtml(ipa || '')} ${escapeHtml(item.pos || '')} ${escapeHtml(item.meaning || '')}</span>
    `;
    return;
  }

  const mode = state.settings.hintMode;
  if (mode === 'meaning') {
    box.innerHTML = `<span class="hint-detail"><strong>${escapeHtml(item.pos || '')}</strong> ${escapeHtml(item.meaning || '')}</span>`;
  } else if (mode === 'pos' && item.pos) {
    box.innerHTML = `<span class="hint-detail">词性提示：<strong>${escapeHtml(item.pos)}</strong></span>`;
  } else if (mode === 'confusable' && /同音|辨析|易混|homophone/i.test(item.note || '')) {
    box.innerHTML = `<span class="hint-detail">同音词提示：<strong>${escapeHtml(item.pos || '')} ${escapeHtml(item.meaning || '')}</strong></span>`;
  } else {
    box.innerHTML = `<span class="hint-muted">盲写模式 · 拿不准可按「犹豫标星」，长按「偷看」核对</span>`;
  }
}

function updateDictationStage(snap) {
  const counterEl = document.getElementById('stageCounter');
  const secLabelEl = document.getElementById('stageSectionLabel');
  const progressFill = document.getElementById('playerProgressFill');
  const phasePill = document.getElementById('phasePill');
  const centerMain = document.getElementById('ringCenterMain');
  const centerSub = document.getElementById('ringCenterSub');
  const ring = document.getElementById('ringProgress');
  const pauseBtn = document.getElementById('pauseResumeBtn');
  const flagBtn = document.getElementById('flagWordBtn');

  if (!counterEl || !snap.currentItem) return;

  counterEl.textContent = `${snap.index + 1} / ${snap.total}`;
  if (secLabelEl) {
    const mem = store.getWordMemoryByLexId(resolveLexId(snap.currentItem));
    const tierTag = mem ? `${formatTierBadge(mem)} · ` : '';
    secLabelEl.textContent = `${tierTag}${snap.currentItem.sectionTitle || state.sessionContext?.label || ''}`;
  }
  const pct = snap.total > 0 ? ((snap.index + (snap.phase === 'writing' ? 0.5 : 0.15)) / snap.total) * 100 : 0;
  progressFill.style.width = `${Math.min(100, pct).toFixed(1)}%`;

  if (pauseBtn) {
    pauseBtn.textContent = snap.phase === 'paused' ? '▶ 继续' : '⏸ 暂停';
  }
  if (flagBtn) {
    flagBtn.textContent = snap.isFlagged ? '★ 已标犹豫' : '☆ 犹豫标星';
    flagBtn.classList.toggle('active-flag', snap.isFlagged);
  }

  ring.classList.remove('writing', 'urgent', 'paused');
  phasePill.classList.remove('writing', 'paused');

  if (snap.phase === 'ready') {
    phasePill.textContent = '准备开始';
    centerMain.textContent = `#${snap.index + 1}`;
    centerSub.textContent = '拿起笔，马上报词';
    ring.style.strokeDashoffset = '0';
  } else if (snap.phase === 'announcing' || snap.phase === 'speaking' || snap.phase === 'repeat_gap') {
    phasePill.textContent =
      snap.phase === 'announcing'
        ? `播报第 ${snap.index + 1} 题`
        : snap.phase === 'repeat_gap'
          ? '短暂停顿'
          : `第 ${snap.repeatIndex}/${snap.repeatCount} 遍朗读`;
    centerMain.innerHTML = `<div class="wave-bars"><span></span><span></span><span></span><span></span><span></span></div>`;
    centerSub.textContent = `本题留白 ${(snap.writingTotalMs / 1000).toFixed(1)} 秒`;
    ring.style.strokeDashoffset = '0';
  } else if (snap.phase === 'writing') {
    phasePill.textContent = '请低头书写';
    phasePill.classList.add('writing');
    ring.classList.add('writing');
    centerMain.textContent = `${(snap.writingRemainingMs / 1000).toFixed(1)}s`;
    centerSub.textContent = '写完可按 → 直接切题';
  } else if (snap.phase === 'paused') {
    phasePill.textContent = '已暂停';
    phasePill.classList.add('paused');
    ring.classList.add('paused');
    centerMain.textContent = '暂停';
    centerSub.textContent = '按 Space 或点继续恢复';
  }

  updateHintBox(snap);
}

function updateCountdownRing(remainingMs, totalMs, progress) {
  const ring = document.getElementById('ringProgress');
  const centerMain = document.getElementById('ringCenterMain');
  if (!ring || !centerMain) return;

  const offset = RING_CIRCUMFERENCE * progress;
  ring.style.strokeDashoffset = offset.toFixed(2);
  centerMain.textContent = `${(remainingMs / 1000).toFixed(1)}s`;
  ring.classList.toggle('urgent', remainingMs <= 1400 && totalMs >= 2500);
}

// ==========================================
// Ordered Review Answer Sheet & SRS Commit
// ==========================================

function openReview(result) {
  const snapshots = new Map();
  const normalizedQueue = result.queue.map((item) =>
    normalizeQueueItem(item, state.sessionContext?.bookId, state.sessionContext?.bookTitle)
  );
  for (const item of normalizedQueue) {
    const key = getItemKey(item);
    const existing = store.getWordMemoryByLexId(item.lexId);
    snapshots.set(key, existing ? JSON.parse(JSON.stringify(existing)) : null);
  }

  state.lastReview = {
    queue: normalizedQueue,
    flaggedKeys: new Set(result.flaggedIds || []),
    wrongKeys: new Set(),
    preCommitSnapshots: snapshots,
    committed: false,
    commitNow: 0,
    commitReport: null,
    durationSec: result.durationSec,
    context: state.sessionContext,
  };
  state.view = 'review';
  render();
}

function getReviewItemGrade(rev, key) {
  if (rev.wrongKeys.has(key)) return 'again';
  if (rev.flaggedKeys.has(key)) return 'hard';
  return 'good';
}

function recomputeReviewCounters(rev, nowTs) {
  const counters = {
    total: rev.queue.length,
    right: 0,
    wrong: 0,
    hesitant: 0,
    unseenToGreen: 0,
    redToYellow: 0,
    yellowAdvance: 0,
    yellowToGreen: 0,
    greenToBlue: 0,
    droppedToRed: 0,
    earlyPractice: 0,
    stayedBlue: 0,
  };
  for (const item of rev.queue) {
    const key = getItemKey(item);
    const grade = getReviewItemGrade(rev, key);
    const prev = rev.preCommitSnapshots.get(key) || null;
    const { transition } = evaluateWordReview(prev, grade, nowTs);
    if (grade === 'again') {
      counters.wrong += 1;
      if (transition.fromTier !== 'red') counters.droppedToRed += 1;
    } else {
      counters.right += 1;
      if (grade === 'hard') counters.hesitant += 1;
      if (transition.earlyPractice) counters.earlyPractice += 1;
      else if (transition.fromTier === 'unseen' && transition.toTier === 'green') counters.unseenToGreen += 1;
      else if (transition.fromTier === 'red' && transition.toTier === 'yellow') counters.redToYellow += 1;
      else if (transition.fromTier === 'yellow' && transition.toTier === 'yellow' && transition.promoted) counters.yellowAdvance += 1;
      else if (transition.fromTier === 'yellow' && transition.toTier === 'green') counters.yellowToGreen += 1;
      else if (transition.fromTier === 'green' && transition.toTier === 'blue') counters.greenToBlue += 1;
      else if (transition.fromTier === 'blue' && transition.toTier === 'blue') counters.stayedBlue += 1;
    }
  }
  return counters;
}

function commitCurrentReview({ silent = false } = {}) {
  const rev = state.lastReview;
  if (!rev || rev.committed) return;

  const nowTs = Date.now();
  const entries = rev.queue.map((item) => {
    const key = getItemKey(item);
    return {
      key,
      lexId: item.lexId,
      bookId: item.bookId,
      bookTitle: item.bookTitle,
      item,
      grade: getReviewItemGrade(rev, key),
      baseSnapshot: rev.preCommitSnapshots.get(key) || null,
    };
  });

  const { counters } = store.commitSessionBatch(entries, { now: nowTs, recordHistory: true });
  rev.committed = true;
  rev.commitNow = nowTs;
  rev.commitReport = counters;

  const accuracy = rev.queue.length > 0 ? Math.round(((rev.queue.length - rev.wrongKeys.size) / rev.queue.length) * 100) : 100;
  if (rev.context?.mode === 'section' && rev.context.sectionIds?.length) {
    store.recordSectionPractice(rev.context.bookId, rev.context.sectionIds, accuracy);
  }

  updateGlobalBadges();
  if (!silent) {
    showToast('已保存批改结果并更新红/黄/绿/蓝记忆曲线');
  }
}

function renderReportChips(counters) {
  const chips = [];
  if (counters.greenToBlue > 0) chips.push(`<span class="transition-pill blue">🟢→🔵 晋升真会 +${counters.greenToBlue}</span>`);
  if (counters.yellowToGreen > 0) chips.push(`<span class="transition-pill green">🟡→🟢 错词转绿 +${counters.yellowToGreen}</span>`);
  if (counters.unseenToGreen > 0) chips.push(`<span class="transition-pill green">⚪→🟢 新词掌握 +${counters.unseenToGreen}</span>`);
  if (counters.yellowAdvance > 0) chips.push(`<span class="transition-pill yellow">🟡 升阶 2/3 +${counters.yellowAdvance}</span>`);
  if (counters.redToYellow > 0) chips.push(`<span class="transition-pill yellow">🔴→🟡 错词初纠 +${counters.redToYellow}</span>`);
  if (counters.stayedBlue > 0) chips.push(`<span class="transition-pill blue">🔵 蓝词稳固 ${counters.stayedBlue}</span>`);
  if (counters.hesitant > 0) chips.push(`<span class="transition-pill yellow">★ 犹豫写对 ${counters.hesitant}</span>`);
  if (counters.earlyPractice > 0) chips.push(`<span class="transition-pill muted">⏱ 提前巩固 ${counters.earlyPractice}</span>`);
  if (counters.wrong > 0) chips.push(`<span class="transition-pill red">🔴 计入错词 ${counters.wrong}</span>`);
  return chips.join('') || `<span class="transition-pill muted">已完成本轮核对</span>`;
}

function renderReview() {
  const rev = state.lastReview;
  if (!rev) {
    state.view = 'home';
    render();
    return;
  }

  const evalNow = rev.committed ? rev.commitNow : Date.now();
  const total = rev.queue.length;
  const wrongCount = rev.wrongKeys.size;
  const accuracy = total > 0 ? Math.round(((total - wrongCount) / total) * 100) : 100;
  const accent = state.settings.accent;
  const liveCounters = rev.committed ? rev.commitReport : recomputeReviewCounters(rev, evalNow);

  const reportBannerHtml = rev.committed
    ? `
      <section class="card report-card" id="reviewReportCard">
        <div class="report-title">
          <span>✅ 本轮颜色跃迁战报（已同步至艾宾浩斯记忆曲线）</span>
          <small style="color: var(--ink-muted); font-weight: 600;">若发现漏改，仍可直接点击下方按钮修正</small>
        </div>
        <div class="report-chips">${renderReportChips(liveCounters)}</div>
      </section>
    `
    : `
      <section class="card report-card pending" id="reviewReportCard">
        <div class="report-title">
          <span>📝 待确认批改 · 预计本轮颜色变化</span>
          <small style="color: var(--ink-muted); font-weight: 600;">只需把写错的词点「标错」，完成后点底部蓝色按钮保存</small>
        </div>
        <div class="report-chips">${renderReportChips(liveCounters)}</div>
      </section>
    `;

  const rowsHtml = rev.queue
    .map((item, idx) => {
      const key = getItemKey(item);
      const isWrong = rev.wrongKeys.has(key);
      const isHesitant = !isWrong && rev.flaggedKeys.has(key);
      const grade = getReviewItemGrade(rev, key);
      const prevRec = rev.preCommitSnapshots.get(key) || null;
      const { transition } = evaluateWordReview(prevRec, grade, evalNow);
      const preview = formatTransitionPreview(transition);
      const prevTierClass = prevRec?.tier || 'unseen';
      const ipa = accent === 'uk' ? item.phonetic_uk || item.phonetic_us : item.phonetic_us || item.phonetic_uk;

      return `
        <div class="answer-row ${isWrong ? 'is-wrong' : isHesitant ? 'is-hesitant' : ''}" data-row-key="${escapeHtml(key)}">
          <span class="answer-index">${idx + 1}</span>
          <div class="answer-body">
            <div class="answer-head">
              <span class="answer-word">${escapeHtml(item.word)}</span>
              ${ipa ? `<span class="answer-ipa">${escapeHtml(ipa)}</span>` : ''}
              <span class="tier-pill ${prevTierClass}">${escapeHtml(formatTierBadge(prevRec))}</span>
              <span class="transition-pill ${preview.kind}" data-preview-pill="${escapeHtml(key)}">${escapeHtml(preview.text)}</span>
            </div>
            <div class="answer-meaning">
              ${item.pos ? `<strong>${escapeHtml(item.pos)}</strong> ` : ''}${escapeHtml(item.meaning || '')}
            </div>
            ${item.note ? `<div class="answer-note">注：${escapeHtml(item.note)}</div>` : ''}
          </div>
          <div class="answer-actions">
            <button class="icon-btn" type="button" data-play-idx="${idx}" title="再听一遍发音" aria-label="再听一遍发音">🔊</button>
            <button
              class="hesitant-toggle ${rev.flaggedKeys.has(key) && !isWrong ? 'active' : ''}"
              type="button"
              data-toggle-hesitant="${escapeHtml(key)}"
              title="写对了但有犹豫/重听多次：保级不跌红，暂缓升阶"
            >
              ${rev.flaggedKeys.has(key) && !isWrong ? '★ 犹豫' : '☆ 犹豫'}
            </button>
            <button class="wrong-toggle ${isWrong ? 'marked' : ''}" type="button" data-toggle-wrong="${escapeHtml(key)}">
              ${isWrong ? '已标错' : '标错'}
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  const rightStickyActions = rev.committed
    ? `
      <button class="btn btn-secondary" type="button" id="replayAllShuffleBtn">再来一轮（新乱序）</button>
      ${
        wrongCount > 0
          ? `<button class="btn btn-warm" type="button" id="drillWrongBtn">仅重听本次错词 (<span id="drillWrongCount">${wrongCount}</span>)</button>`
          : `<button class="btn btn-primary" type="button" id="goSmartReviewAfterBtn">进入智能复习</button>`
      }
    `
    : `
      ${
        wrongCount > 0
          ? `<button class="btn btn-warm" type="button" id="drillWrongBtn">保存并重听错词 (<span id="drillWrongCount">${wrongCount}</span>)</button>`
          : ''
      }
      <button class="btn btn-primary" type="button" id="commitReviewBtn">确认批改并更新记忆曲线</button>
    `;

  appRoot.innerHTML = `
    <section class="page-header">
      <div>
        <h1 class="page-title">本次听写核对单</h1>
        <p class="page-subtitle">
          ${escapeHtml(rev.context?.label || '')} · 严格按刚才播报的 <strong>1 ~ ${total}</strong> 顺序排列；未标错的词默认按「写对」计入记忆曲线。
        </p>
      </div>
    </section>

    ${reportBannerHtml}

    <section class="card review-summary">
      <div class="stat-box">
        <small>听写词数</small>
        <strong>${total}</strong>
      </div>
      <div class="stat-box">
        <small>当前正确率</small>
        <strong id="reviewAccuracyVal">${accuracy}%</strong>
      </div>
      <div class="stat-box">
        <small>标记错词</small>
        <strong id="reviewWrongVal" class="${wrongCount > 0 ? 'danger-text' : ''}">${wrongCount}</strong>
      </div>
      <div class="stat-box">
        <small>听写用时</small>
        <strong>${formatDuration(rev.durationSec)}</strong>
      </div>
    </section>

    <div class="answer-list">${rowsHtml}</div>

    <div class="sticky-bar">
      <div class="sticky-bar-inner">
        <div class="sticky-actions">
          <button class="btn btn-secondary" type="button" id="copySheetBtn">复制核对单</button>
          <button class="btn btn-secondary" type="button" id="reviewBackBtn">返回</button>
        </div>
        <div class="sticky-actions">${rightStickyActions}</div>
      </div>
    </div>
  `;

  appRoot.querySelectorAll('[data-play-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      audio.unlock();
      const item = rev.queue[Number(btn.dataset.playIdx)];
      if (item) {
        audio.playWord(item, item._bookBaseUrl || rev.context?.bookBaseUrl || '', {
          accent: state.settings.accent,
          rate: state.settings.rate,
        });
      }
    });
  });

  const handleGradeChange = (key) => {
    const item = rev.queue.find((w) => getItemKey(w) === key);
    if (!item) return;

    if (rev.committed) {
      const grade = getReviewItemGrade(rev, key);
      const snapshot = rev.preCommitSnapshots.get(key) || null;
      store.regradeWordFromSnapshot(item.bookId, item.bookTitle, item, grade, snapshot, rev.commitNow);
      rev.commitReport = recomputeReviewCounters(rev, rev.commitNow);

      const newAcc = total > 0 ? Math.round(((total - rev.wrongKeys.size) / total) * 100) : 100;
      if (rev.context?.mode === 'section' && rev.context.sectionIds?.length) {
        store.updateLastAccuracy(rev.context.bookId, rev.context.sectionIds, newAcc);
      }
      updateGlobalBadges();
    }
    renderReview();
  };

  appRoot.querySelectorAll('[data-toggle-wrong]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleWrong;
      if (rev.wrongKeys.has(key)) rev.wrongKeys.delete(key);
      else rev.wrongKeys.add(key);
      handleGradeChange(key);
    });
  });

  appRoot.querySelectorAll('[data-toggle-hesitant]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleHesitant;
      if (rev.wrongKeys.has(key)) {
        rev.wrongKeys.delete(key);
        rev.flaggedKeys.add(key);
      } else if (rev.flaggedKeys.has(key)) {
        rev.flaggedKeys.delete(key);
      } else {
        rev.flaggedKeys.add(key);
      }
      handleGradeChange(key);
    });
  });

  document.getElementById('commitReviewBtn')?.addEventListener('click', () => {
    commitCurrentReview();
    renderReview();
  });

  document.getElementById('copySheetBtn')?.addEventListener('click', async () => {
    const lines = rev.queue.map((item, i) => {
      const key = getItemKey(item);
      const tag = rev.wrongKeys.has(key) ? ' [错]' : rev.flaggedKeys.has(key) ? ' [犹豫]' : '';
      return `${i + 1}. ${item.word}${tag}  ${item.pos || ''} ${item.meaning || ''}`.trim();
    });
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showToast('已复制按序号排列的核对单');
    } catch {
      showToast('浏览器未授权剪贴板复制');
    }
  });

  document.getElementById('reviewBackBtn')?.addEventListener('click', () => {
    if (!rev.committed) {
      const discard = window.confirm('本次批改结果尚未保存到红/黄/绿/蓝记忆曲线。\n点击「确定」直接返回并放弃保存；点击「取消」留在当前页先点保存。');
      if (!discard) return;
    }
    state.view = rev.context?.returnView || (state.activeBook ? 'book' : 'home');
    render();
  });

  document.getElementById('replayAllShuffleBtn')?.addEventListener('click', () => {
    if (!rev.committed) commitCurrentReview({ silent: true });
    launchDictation(shuffleArray(rev.queue), rev.context);
  });

  document.getElementById('drillWrongBtn')?.addEventListener('click', () => {
    if (!rev.committed) {
      commitCurrentReview({ silent: true });
      showToast('已保存本轮记忆曲线，开始重听错词');
    }
    const wrongWords = rev.queue.filter((w) => rev.wrongKeys.has(getItemKey(w)));
    if (!wrongWords.length) return;
    launchDictation(shuffleArray(wrongWords), {
      ...rev.context,
      label: `${rev.context?.label || ''} · 错词重听`,
      mode: 'memory_drill',
      sectionIds: [],
    });
  });

  document.getElementById('goSmartReviewAfterBtn')?.addEventListener('click', () => {
    state.smartReviewBookId = rev.context?.bookId && rev.context.bookId !== 'smart_review' ? rev.context.bookId : 'all';
    state.view = 'smart_review';
    render();
  });
}

// ==========================================
// Smart Review Studio (Ebbinghaus x FSRS)
// ==========================================

function buildTrackedBookMap(records) {
  const bookMap = new Map();
  for (const rec of records) {
    for (const bid of Object.keys(rec.books || {})) {
      if (!bookMap.has(bid)) bookMap.set(bid, getBookTitleById(bid));
    }
    if (rec.bookId && !bookMap.has(rec.bookId)) {
      bookMap.set(rec.bookId, getBookTitleById(rec.bookId));
    }
  }
  for (const b of state.index?.books || []) {
    if (!bookMap.has(b.id) && store.getMemoryList({ bookId: b.id }).length > 0) {
      bookMap.set(b.id, b.title || b.id);
    }
  }
  return bookMap;
}

function renderSmartReview() {
  const allTracked = store.getMemoryList();
  const bookMap = buildTrackedBookMap(allTracked);

  if (state.smartReviewBookId !== 'all' && !bookMap.has(state.smartReviewBookId)) {
    state.smartReviewBookId = 'all';
  }
  if (!state.chartTabUserPicked) {
    state.chartTab = allTracked.length === 0 ? 'forgetting' : 'forecast';
  }
  const scopeBookId = state.smartReviewBookId;
  const now = Date.now();
  const scopedRecords = scopeBookId === 'all' ? allTracked : store.getMemoryList({ bookId: scopeBookId, now });
  const summary = store.getSummary({ bookId: scopeBookId === 'all' ? null : scopeBookId, now });
  const todayHist = store.getTodayHistory(now);

  const batchSize = state.settings.reviewBatchSize ?? 50;
  const cramMode = Boolean(state.settings.reviewCramMode);
  const preview = buildSmartReviewQueue(scopedRecords, {
    targetCount: batchSize,
    cramMode,
    now,
    shuffle: false,
  });

  const bd = preview.breakdown;
  const previewCount = preview.selected.length;
  const previewBarSummary = {
    blue: bd.blue,
    green: bd.green,
    yellow: bd.yellow,
    red: bd.red,
    unseen: 0,
  };

  const todayAccuracy = todayHist.reviewed > 0 ? Math.round((todayHist.right / todayHist.reviewed) * 100) : 0;

  const bookScopeHtml =
    bookMap.size > 1
      ? `
        <div class="setting-group">
          <div class="setting-label"><span>词书范围</span></div>
          <div class="filter-tabs" style="margin-bottom:0;">
            <button type="button" class="filter-tab ${scopeBookId === 'all' ? 'active' : ''}" data-sr-book="all">
              全部词库 (${allTracked.length})
            </button>
            ${Array.from(bookMap.entries())
              .map(([bid, title]) => {
                const cnt = store.getMemoryList({ bookId: bid, now }).length;
                return `
                  <button type="button" class="filter-tab ${scopeBookId === bid ? 'active' : ''}" data-sr-book="${escapeHtml(bid)}">
                    ${escapeHtml(title)} (${cnt})
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
      `
      : '';

  const previewSectionHtml =
    allTracked.length === 0
      ? `
        <div class="card empty-state">
          <h3>还没有听写记忆记录</h3>
          <p>先回到书架选一节词开始听写并完成批改，系统会自动为每个词建立红/黄/绿/蓝艾宾浩斯复习计划。</p>
          <div style="margin-top: 16px;">
            <button class="btn btn-primary" type="button" id="srGoHomeBtn">去书架选节听写</button>
          </div>
        </div>
      `
      : `
        <section class="card review-studio-panel">
          ${bookScopeHtml}

          <div class="setting-group">
            <div class="setting-label">
              <span>本轮目标题量</span>
              <span class="setting-value">${batchSize === 'due' ? '全部今日到期词' : `默认 ${batchSize} 词`}</span>
            </div>
            <div class="segmented segmented-wrap" id="srBatchSizeGroup">
              <button type="button" class="seg-btn ${batchSize === 20 ? 'active' : ''}" data-sr-size="20">20 词</button>
              <button type="button" class="seg-btn ${batchSize === 30 ? 'active' : ''}" data-sr-size="30">30 词</button>
              <button type="button" class="seg-btn ${batchSize === 50 ? 'active' : ''}" data-sr-size="50">50 词（推荐）</button>
              <button type="button" class="seg-btn ${batchSize === 'due' ? 'active' : ''}" data-sr-size="due">仅今日到期 (${summary.dueTotal})</button>
            </div>
          </div>

          <label class="toggle-row">
            <span>
              考前突击模式（提前加练未到期词）
              <small>关闭时严格只抽今日到期词；开启后若到期词不足目标题量，自动按遗忘风险从高到低补抽黄/绿/蓝词（仍守跨天晋级规则防虚高）</small>
            </span>
            <input class="switch" type="checkbox" id="srCramToggle" ${cramMode ? 'checked' : ''} ${batchSize === 'due' ? 'disabled' : ''} />
          </label>

          <div class="bucket-preview-box">
            <div class="bucket-preview-head">
              <span>本次四桶动态配比预览</span>
              <span class="setting-value">${previewCount} 词${bd.cramCount > 0 ? `（到期 ${bd.dueCount} + 突击 ${bd.cramCount}）` : `（全部到期）`}</span>
            </div>
            ${
              previewCount > 0
                ? `
                  ${renderMasteryBar(previewBarSummary, { size: 'lg', showLegend: true, compact: true })}
                  <div class="summary-note">
                    <span>四桶凑齐后会进行 <strong>Fisher-Yates 真乱序</strong> 交错播报</span>
                    <span>预计约 <strong>${formatDuration(estimateSessionSeconds(preview.selected.map((r) => r.meta), { ...state.settings, limitCount: 0 }))}</strong></span>
                  </div>
                `
                : `
                  <div class="summary-note" style="color: var(--tier-green); font-weight: 700;">
                    <span>🎉 当前范围今日到期词已全部清零！如需继续刷词，可打开上方「考前突击模式」。</span>
                  </div>
                `
            }
          </div>

          ${
            previewCount > 0
              ? `
                <button class="btn btn-primary btn-lg" type="button" id="startSmartReviewBtn">
                  开始智能混合听写（真乱序 · ${previewCount} 词）
                </button>
              `
              : `
                <button class="btn btn-warm btn-lg" type="button" id="enableCramQuickBtn">
                  开启「考前突击」提前加练（最多 ${batchSize === 'due' ? 50 : batchSize} 词）
                </button>
              `
          }
        </section>
      `;

  appRoot.innerHTML = `
    <button class="back-link" type="button" id="srBackBtn">← 返回书架</button>
    <section class="page-header">
      <div>
        <h1 class="page-title">智能复习 · 艾宾浩斯 × FSRS</h1>
        <p class="page-subtitle">自动按 FSRS 记忆可提取概率 R(t) 从红、黄、绿、蓝四桶动态配比抽词，真乱序交错听写。</p>
      </div>
      ${
        todayHist.reviewed > 0
          ? `<span class="chip ok">今日已听 ${todayHist.reviewed} 词 · 正确率 ${todayAccuracy}% · 晋级 ${todayHist.promoted}</span>`
          : ''
      }
    </section>

    <div class="tier-cards-grid">
      <button type="button" class="tier-stat-card red" data-open-tier="red">
        <div class="tier-stat-head"><span>🔴 错词本</span><span>到期 ${summary.dueRed}</span></div>
        <div class="tier-stat-num">${summary.red}</div>
        <div class="tier-stat-sub">写对 1 次进入黄 1/3${summary.leech > 0 ? ` · 顽固词 ${summary.leech}` : ''}</div>
      </button>

      <button type="button" class="tier-stat-card yellow" data-open-tier="yellow">
        <div class="tier-stat-head"><span>🟡 巩固中</span><span>到期 ${summary.dueYellow}</span></div>
        <div class="tier-stat-num">${summary.yellow}</div>
        <div class="tier-stat-sub">跨天再过 2 阶（+1天→+3天）变绿</div>
      </button>

      <button type="button" class="tier-stat-card green" data-open-tier="green">
        <div class="tier-stat-head"><span>🟢 已掌握</span><span>到期 ${summary.dueGreen}</span></div>
        <div class="tier-stat-num">${summary.green}</div>
        <div class="tier-stat-sub">隔 ≥3 天复查写对升蓝，错则回红</div>
      </button>

      <button type="button" class="tier-stat-card blue" data-open-tier="blue">
        <div class="tier-stat-head"><span>🔵 真会了</span><span>到期 ${summary.dueBlue}</span></div>
        <div class="tier-stat-num">${summary.blue}</div>
        <div class="tier-stat-sub">长时记忆熟词，低频抽检防退化</div>
      </button>
    </div>

    <section class="card chart-card" id="smartReviewChartCard">
      <div class="chart-header">
        <div class="chart-title-wrap">
          <h2>记忆趋势与遗忘预测</h2>
          <small>横坐标为天数 · 点击任意柱子或天数可查看分色详情</small>
        </div>
        <div class="chart-tabs" role="tablist" aria-label="图表切换">
          <button type="button" class="chart-tab-btn ${state.chartTab === 'forecast' ? 'active' : ''}" data-chart-tab="forecast">未来14天到期</button>
          <button type="button" class="chart-tab-btn ${state.chartTab === 'forgetting' ? 'active' : ''}" data-chart-tab="forgetting">遗忘曲线</button>
          <button type="button" class="chart-tab-btn ${state.chartTab === 'growth' ? 'active' : ''}" data-chart-tab="growth">近14天成长</button>
        </div>
      </div>
      <div id="smartReviewChartBody"></div>
    </section>

    ${previewSectionHtml}

    <details class="science-details">
      <summary>
        <span>📘 5 色记忆曲线与四桶抽词原理说明</span>
        <span style="font-size: 0.78rem; color: var(--ink-muted);">展开查看 ▾</span>
      </summary>
      <div class="science-details-body">
        <ul>
          <li><strong>⚪ 新词首听写对 → 🟢 绿词</strong>（+3 天后进入冲蓝检验）；若听写时标了「犹豫」则先入 <strong>🟡 黄 2/3</strong>（+1 天）。</li>
          <li><strong>🔴 红词（错词）3 阶跨天康复</strong>：第 1 次写对 → <strong>🟡 黄 1/3</strong>（+1 天）；到期写对 → <strong>🟡 黄 2/3</strong>（+3 天）；再次到期写对 → <strong>🟢 绿词</strong>（+7 天）。当天反复刷不会跳过跨天门控，杜绝短期记忆假象。</li>
          <li><strong>🟢 绿词 → 🔵 蓝词（真会了）</strong>：绿词到期（至少间隔 3 天）再听写干脆写对，晋升蓝色并按 FSRS 稳定性拉长到 14→30→60+ 天；绿词或蓝词一旦没听出来，直接跌回 <strong>🔴 红词</strong>。</li>
          <li><strong>50 词四桶动态配比</strong>：默认目标配比 <strong>红 30%（软上限 40% 保护心态）· 黄 30% · 绿 30% · 蓝 10%</strong>，某桶不足自动递补，桶内优先抽遗忘风险最高（可提取概率最低）的词，最后真乱序播报。</li>
          <li><strong>⚠ 顽固词（Leech）</strong>：累计出错 ≥ 3 次会自动标记，建议抽 10 秒看词根/读音规律再听写。</li>
        </ul>
      </div>
    </details>
  `;

  const renderChartBody = () => {
    const bodyEl = document.getElementById('smartReviewChartBody');
    if (!bodyEl) return;
    const chartNow = Date.now();
    if (state.chartTab === 'forgetting') {
      bodyEl.innerHTML = renderForgettingChart(scopedRecords, {
        inspectDay: state.chartCurveDay,
        now: chartNow,
      });
      bodyEl.querySelectorAll('[data-curve-day]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.chartCurveDay = Number(btn.dataset.curveDay);
          renderChartBody();
        });
      });
      // Allow clicking anywhere along the forgetting curve SVG X-axis to inspect any day 0..30
      const svgEl = bodyEl.querySelector('.chart-svg');
      svgEl?.addEventListener('click', (e) => {
        const rect = svgEl.getBoundingClientRect();
        if (!rect.width) return;
        const relX = ((e.clientX - rect.left) / rect.width) * 680;
        const day = Math.round(((relX - 42) / (680 - 42 - 20)) * 30);
        if (day >= 0 && day <= 30) {
          state.chartCurveDay = day;
          renderChartBody();
        }
      });
    } else if (state.chartTab === 'growth') {
      bodyEl.innerHTML = renderGrowthChart(store.getHistoryMap(), scopedRecords, {
        bookId: scopeBookId,
        selectedIdx: state.chartGrowthDay,
        now: chartNow,
      });
      bodyEl.querySelectorAll('[data-growth-day]').forEach((col) => {
        col.addEventListener('click', () => {
          state.chartGrowthDay = Number(col.dataset.growthDay);
          renderChartBody();
        });
      });
    } else {
      bodyEl.innerHTML = renderForecastChart(scopedRecords, {
        selectedDay: state.chartForecastDay,
        now: chartNow,
      });
      bodyEl.querySelectorAll('[data-chart-day]').forEach((col) => {
        col.addEventListener('click', () => {
          state.chartForecastDay = Number(col.dataset.chartDay);
          renderChartBody();
        });
      });
    }
  };

  renderChartBody();

  appRoot.querySelectorAll('[data-chart-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chartTabUserPicked = true;
      state.chartTab = btn.dataset.chartTab;
      appRoot.querySelectorAll('[data-chart-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.chartTab === state.chartTab);
      });
      renderChartBody();
    });
  });

  document.getElementById('srBackBtn')?.addEventListener('click', () => {
    state.view = 'home';
    render();
  });

  document.getElementById('srGoHomeBtn')?.addEventListener('click', () => {
    state.view = 'home';
    render();
  });

  appRoot.querySelectorAll('[data-open-tier]').forEach((card) => {
    card.addEventListener('click', () => {
      state.memoryFilterTier = card.dataset.openTier;
      state.memoryFilterBookId = scopeBookId;
      state.view = 'memory';
      render();
    });
  });

  appRoot.querySelectorAll('[data-sr-book]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.smartReviewBookId = btn.dataset.srBook;
      renderSmartReview();
    });
  });

  appRoot.querySelectorAll('[data-sr-size]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const raw = btn.dataset.srSize;
      const val = raw === 'due' ? 'due' : Number(raw);
      state.settings = store.saveSettings({ reviewBatchSize: val });
      renderSmartReview();
    });
  });

  document.getElementById('srCramToggle')?.addEventListener('change', (e) => {
    state.settings = store.saveSettings({ reviewCramMode: e.target.checked });
    renderSmartReview();
  });

  document.getElementById('enableCramQuickBtn')?.addEventListener('click', () => {
    const nextSize = batchSize === 'due' ? 50 : batchSize;
    state.settings = store.saveSettings({ reviewCramMode: true, reviewBatchSize: nextSize });
    renderSmartReview();
  });

  document.getElementById('startSmartReviewBtn')?.addEventListener('click', () => {
    const fresh = buildSmartReviewQueue(scopedRecords, {
      targetCount: batchSize,
      cramMode,
      now: Date.now(),
      shuffle: true,
    });
    if (!fresh.selected.length) {
      showToast('当前没有可复习的词');
      return;
    }
    const queue = fresh.selected.map((rec) =>
      normalizeQueueItem(rec.meta, rec.bookId, rec.meta?.bookTitle || getBookTitleById(rec.bookId))
    );
    const scopeLabel = scopeBookId === 'all' ? '全库智能复习' : `${getBookTitleById(scopeBookId)} · 智能复习`;
    launchDictation(queue, {
      bookId: scopeBookId === 'all' ? 'smart_review' : scopeBookId,
      bookTitle: scopeLabel,
      bookBaseUrl: scopeBookId === 'all' ? '' : getBookBaseUrl(scopeBookId),
      sectionIds: [],
      label: `${scopeLabel}（${queue.length} 词混抽）`,
      mode: 'smart_review',
      returnView: 'smart_review',
    });
  });
}

// ==========================================
// 5-Color Memory Notebook (Upgraded Mistake Book)
// ==========================================

function renderMemoryNotebook() {
  const now = Date.now();
  const allList = store.getMemoryList({ now });
  const bookMap = buildTrackedBookMap(allList);

  const filterBookId =
    state.memoryFilterBookId !== 'all' && !bookMap.has(state.memoryFilterBookId)
      ? 'all'
      : state.memoryFilterBookId;
  state.memoryFilterBookId = filterBookId;

  const bookScoped = filterBookId === 'all' ? allList : store.getMemoryList({ bookId: filterBookId, now });
  const tabCounts = {
    all: bookScoped.length,
    red: bookScoped.filter((r) => r.tier === 'red').length,
    yellow: bookScoped.filter((r) => r.tier === 'yellow').length,
    green: bookScoped.filter((r) => r.tier === 'green').length,
    blue: bookScoped.filter((r) => r.tier === 'blue').length,
    leech: bookScoped.filter((r) => isLeech(r)).length,
  };

  let visibleList = bookScoped.filter((rec) => {
    if (state.memoryFilterTier === 'all') return true;
    if (state.memoryFilterTier === 'leech') return isLeech(rec);
    return rec.tier === state.memoryFilterTier;
  });

  if (state.memorySort === 'recent') {
    visibleList.sort((a, b) => (b.lastReviewAt || 0) - (a.lastReviewAt || 0));
  } else if (state.memorySort === 'lapses') {
    visibleList.sort((a, b) => (b.lapses || 0) - (a.lapses || 0) || computeUrgencyScore(b, now) - computeUrgencyScore(a, now));
  } else {
    visibleList.sort((a, b) => computeUrgencyScore(b, now) - computeUrgencyScore(a, now));
  }

  const accent = state.settings.accent;

  const tierTabsHtml = `
    <div class="filter-tabs">
      <button type="button" class="filter-tab ${state.memoryFilterTier === 'all' ? 'active' : ''}" data-m-tier="all">全部 (${tabCounts.all})</button>
      <button type="button" class="filter-tab red ${state.memoryFilterTier === 'red' ? 'active' : ''}" data-m-tier="red">🔴 错词 (${tabCounts.red})</button>
      <button type="button" class="filter-tab yellow ${state.memoryFilterTier === 'yellow' ? 'active' : ''}" data-m-tier="yellow">🟡 巩固 (${tabCounts.yellow})</button>
      <button type="button" class="filter-tab green ${state.memoryFilterTier === 'green' ? 'active' : ''}" data-m-tier="green">🟢 掌握 (${tabCounts.green})</button>
      <button type="button" class="filter-tab blue ${state.memoryFilterTier === 'blue' ? 'active' : ''}" data-m-tier="blue">🔵 真会 (${tabCounts.blue})</button>
      ${
        tabCounts.leech > 0
          ? `<button type="button" class="filter-tab red ${state.memoryFilterTier === 'leech' ? 'active' : ''}" data-m-tier="leech">⚠ 顽固词 (${tabCounts.leech})</button>`
          : ''
      }
    </div>
  `;

  const bookFilterHtml =
    bookMap.size > 1
      ? `
        <div class="chip-row">
          <button type="button" class="filter-tab ${filterBookId === 'all' ? 'active' : ''}" data-m-book="all">全部词书</button>
          ${Array.from(bookMap.entries())
            .map(
              ([bid, title]) => `
                <button type="button" class="filter-tab ${filterBookId === bid ? 'active' : ''}" data-m-book="${escapeHtml(bid)}">
                  ${escapeHtml(title)}
                </button>
              `
            )
            .join('')}
        </div>
      `
      : '<div></div>';

  const rowsHtml = visibleList.length
    ? visibleList
        .map((rec, idx) => {
          const item = rec.meta || {};
          const ipa = accent === 'uk' ? item.phonetic_uk || item.phonetic_us : item.phonetic_us || item.phonetic_uk;
          const retPct = Math.round(getWordRetrievability(rec, now) * 100);
          const dueText = formatDueText(rec, now);
          const dueCls = rec.tier === 'red' || dueText.startsWith('已超期') ? 'overdue' : dueText === '今日到期' ? 'today' : '';
          const lexId = rec.lexId;
          const bookEntries = Object.values(rec.books || {});
          const sourceText = bookEntries.length > 1
            ? bookEntries.map((b) => b.bookTitle || getBookTitleById(b.bookId)).join(' · ')
            : `${item.bookTitle || rec.bookId}${item.sectionTitle ? ` · ${item.sectionTitle}` : ''}`;

          return `
            <div class="answer-row">
              <span class="answer-index">${idx + 1}</span>
              <div class="answer-body">
                <div class="answer-head">
                  <span class="answer-word" title="全局词条号：${escapeHtml(lexId)}">${escapeHtml(item.word || lexId)}</span>
                  ${ipa ? `<span class="answer-ipa">${escapeHtml(ipa)}</span>` : ''}
                  <span class="tier-pill ${rec.tier}">${escapeHtml(formatTierBadge(rec))}</span>
                  ${isLeech(rec) ? `<span class="leech-chip">⚠ 顽固词 (错 ${rec.lapses} 次)</span>` : ''}
                </div>
                <div class="answer-meaning">
                  ${item.pos ? `<strong>${escapeHtml(item.pos)}</strong> ` : ''}${escapeHtml(item.meaning || '')}
                </div>
                <div class="mem-meta-row">
                  <span class="due-tag ${dueCls}">${escapeHtml(dueText)}</span>
                  <span>记忆度 ${retPct}%</span>
                  <span>稳定性 ${(rec.stability || 0).toFixed(1)}天</span>
                  <span>练 ${rec.reps || 0} 次 · 错 ${rec.lapses || 0} 次</span>
                  <span>${escapeHtml(sourceText)}</span>
                </div>
              </div>
              <div class="answer-actions">
                <button class="icon-btn" type="button" data-m-play="${idx}" title="听发音">🔊</button>
                ${
                  rec.tier !== 'red'
                    ? `<button class="btn btn-secondary" type="button" data-m-demote="${escapeHtml(lexId)}" style="padding: 7px 10px; font-size: 0.78rem;">降为红词</button>`
                    : ''
                }
                <button class="btn btn-secondary" type="button" data-m-reset="${escapeHtml(lexId)}" style="padding: 7px 10px; font-size: 0.78rem;">
                  重置
                </button>
              </div>
            </div>
          `;
        })
        .join('')
    : `
      <div class="card empty-state">
        <h3>当前筛选下还没有单词</h3>
        <p>${allList.length === 0 ? '完成一轮听写并点击「确认批改」后，所有单词的红/黄/绿/蓝记忆状态会自动归档到这里。' : '切换上方颜色标签可查看其他层级的单词。'}</p>
      </div>
    `;

  const tierTitleMap = {
    all: '全部已听词',
    red: '红词（错词本）',
    yellow: '黄词（巩固中）',
    green: '绿词（已掌握）',
    blue: '蓝词（真会了）',
    leech: '顽固词',
  };

  appRoot.innerHTML = `
    <button class="back-link" type="button" id="memoryBackBtn">← 返回书架</button>
    <section class="page-header">
      <div>
        <h1 class="page-title">5 色记忆本 & 错词本</h1>
        <p class="page-subtitle">按红/黄/绿/蓝追踪每个词的 FSRS 稳定性与到期时间，支持一键抽任意颜色专项乱序听写。</p>
      </div>
      <div class="hero-actions">
        <button class="btn btn-secondary" type="button" id="memGoSmartReviewBtn">去智能复习</button>
        <button class="btn btn-warm" type="button" id="drillFilteredMemoryBtn" ${visibleList.length === 0 ? 'disabled' : ''}>
          乱序听写当前筛选 (${visibleList.length})
        </button>
      </div>
    </section>

    ${tierTabsHtml}

    ${
      allList.length > 0
        ? `
          <div class="toolbar-row">
            ${bookFilterHtml}
            <select class="sort-select" id="memorySortSelect" aria-label="排序方式">
              <option value="urgency" ${state.memorySort === 'urgency' ? 'selected' : ''}>按遗忘风险最高排序</option>
              <option value="recent" ${state.memorySort === 'recent' ? 'selected' : ''}>按最近听写排序</option>
              <option value="lapses" ${state.memorySort === 'lapses' ? 'selected' : ''}>按历史出错最多排序</option>
            </select>
          </div>
        `
        : ''
    }

    <div class="answer-list">${rowsHtml}</div>
  `;

  document.getElementById('memoryBackBtn')?.addEventListener('click', () => {
    state.view = 'home';
    render();
  });

  document.getElementById('memGoSmartReviewBtn')?.addEventListener('click', () => {
    state.smartReviewBookId = filterBookId;
    state.view = 'smart_review';
    render();
  });

  appRoot.querySelectorAll('[data-m-tier]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.memoryFilterTier = btn.dataset.mTier;
      renderMemoryNotebook();
    });
  });

  appRoot.querySelectorAll('[data-m-book]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.memoryFilterBookId = btn.dataset.mBook;
      renderMemoryNotebook();
    });
  });

  document.getElementById('memorySortSelect')?.addEventListener('change', (e) => {
    state.memorySort = e.target.value;
    renderMemoryNotebook();
  });

  appRoot.querySelectorAll('[data-m-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      audio.unlock();
      const rec = visibleList[Number(btn.dataset.mPlay)];
      if (rec) {
        audio.playWord(rec.meta, getBookBaseUrl(rec.bookId), {
          accent: state.settings.accent,
          rate: state.settings.rate,
        });
      }
    });
  });

  appRoot.querySelectorAll('[data-m-demote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.demoteWordToRed(btn.dataset.mDemote);
      updateGlobalBadges();
      showToast('已降回 🔴 错词本');
      renderMemoryNotebook();
    });
  });

  appRoot.querySelectorAll('[data-m-reset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.resetWordMemory(btn.dataset.mReset);
      updateGlobalBadges();
      showToast('已重置为未听写状态');
      renderMemoryNotebook();
    });
  });

  document.getElementById('drillFilteredMemoryBtn')?.addEventListener('click', () => {
    if (!visibleList.length) return;
    const queue = shuffleArray(
      visibleList.map((rec) =>
        normalizeQueueItem(rec.meta, rec.bookId, rec.meta?.bookTitle || getBookTitleById(rec.bookId))
      )
    );
    const tierName = tierTitleMap[state.memoryFilterTier] || '专项';
    launchDictation(queue, {
      bookId: filterBookId === 'all' ? 'memory_drill' : filterBookId,
      bookTitle: filterBookId === 'all' ? '记忆本专项' : getBookTitleById(filterBookId),
      bookBaseUrl: filterBookId === 'all' ? '' : getBookBaseUrl(filterBookId),
      sectionIds: [],
      label: `${tierName}专项听写（${queue.length} 词）`,
      mode: 'memory_drill',
      returnView: 'memory',
    });
  });
}

// ==========================================
// Global Events, Shortcuts & Backup Modal
// ==========================================

function setupGlobalEvents() {
  document.getElementById('brandHomeBtn')?.addEventListener('click', () => {
    engine.stop();
    state.view = 'home';
    render();
  });

  navSmartReviewBtn?.addEventListener('click', () => {
    engine.stop();
    state.view = 'smart_review';
    render();
    hydrateReferencedBooks();
  });

  navMemoryBtn?.addEventListener('click', () => {
    engine.stop();
    state.view = 'memory';
    render();
    hydrateReferencedBooks();
  });

  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    store.saveTheme(next);
    applyTheme(next);
  });

  // Cloud Sync & Backup modal
  syncBtn?.addEventListener('click', () => {
    setSyncModalTab(state.syncModalTab || 'cloud');
    backupModal.showModal();
  });
  modalTabCloudBtn?.addEventListener('click', () => setSyncModalTab('cloud'));
  modalTabBackupBtn?.addEventListener('click', () => setSyncModalTab('backup'));
  document.getElementById('closeBackupModalBtn')?.addEventListener('click', () => {
    state.showPairingQr = false;
    backupModal.close();
  });
  backupModal?.addEventListener('click', (e) => {
    if (e.target === backupModal) {
      state.showPairingQr = false;
      backupModal.close();
    }
  });

  // Auto-sync hooks on store changes and sync status updates
  store.subscribe(({ reason }) => {
    if (reason === 'cloud_merge' || reason === 'local_clear') return;
    syncManager.scheduleAutoSync(reason);
  });

  syncManager.subscribe((snap) => {
    updateSyncIndicator(snap);
    if (backupModal?.open && state.syncModalTab === 'cloud' && snap.configured) {
      renderCloudSyncModal();
    }
    if (snap.syncCompleted && snap.changedLocal) {
      state.settings = store.getSettings();
      updateGlobalBadges();
      hydrateReferencedBooks();
      if (state.view !== 'dictation') {
        render();
      }
    }
  });

  window.addEventListener('online', () => {
    syncManager.maybePullOnFocus();
  });

  document.getElementById('exportCopyBtn')?.addEventListener('click', async () => {
    backupTextarea.value = store.exportBackupJson();
    try {
      await navigator.clipboard.writeText(backupTextarea.value);
      showToast('已复制备份 JSON');
    } catch {
      showToast('请全选文本框手动复制');
    }
  });

  document.getElementById('exportDownloadBtn')?.addEventListener('click', () => {
    const blob = new Blob([store.exportBackupJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bobs-dictation-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('importFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    backupTextarea.value = await file.text();
    showToast('已载入文件，点击「导入并合并记录」生效');
  });

  document.getElementById('importApplyBtn')?.addEventListener('click', () => {
    try {
      store.importBackupJson(backupTextarea.value);
      state.settings = store.getSettings();
      backupModal.close();
      showToast('记忆曲线与错词记录已合并导入');
      render();
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    }
  });

  document.getElementById('clearLocalDataBtn')?.addEventListener('click', () => {
    const cloudHint = syncManager.isConfigured()
      ? '\n\n（注意：只会清空本机浏览器记录，不会删除你的 GitHub 云端存档。）'
      : '';
    if (!window.confirm(`确认清空本机所有记忆曲线、错词记录、练习统计和自定义偏好吗？${cloudHint}`)) return;
    store.clearAll();
    state.settings = store.getSettings();
    backupModal.close();
    showToast('已清空本机记录');
    render();
  });

  document.addEventListener('visibilitychange', () => {
    if (state.view === 'dictation') {
      if (document.hidden) {
        if (state.settings.autoPauseHidden && engine.phase !== 'paused' && engine.phase !== 'finished') {
          engine.pause();
          showToast('切到后台已自动暂停');
        }
      } else if (engine.phase !== 'paused' && engine.phase !== 'finished') {
        audio.acquireWakeLock();
      }
      return;
    }
    if (!document.hidden) {
      syncManager.maybePullOnFocus();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (state.view !== 'dictation') return;
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

    if (e.code === 'Space') {
      e.preventDefault();
      engine.togglePause();
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      engine.replay();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      engine.next();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      engine.prev();
    } else if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      engine.toggleFlag();
    } else if ((e.key === 'p' || e.key === 'P') && !e.repeat) {
      state.peeking = true;
      updateHintBox(engine.getSnapshot());
    }
  });

  document.addEventListener('keyup', (e) => {
    if (state.view !== 'dictation') return;
    if (e.key === 'p' || e.key === 'P') {
      state.peeking = false;
      updateHintBox(engine.getSnapshot());
    }
  });
}

async function init() {
  applyTheme(store.getTheme());
  const pairing = syncManager.consumePairingHash();
  setupGlobalEvents();
  updateSyncIndicator();

  if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  try {
    const resolved = await resolveDataBase();
    state.dataBase = resolved.base;
    state.index = resolved.index;
    audio.setDataBase(state.dataBase);
    render();

    if (pairing?.invalid) {
      showToast('扫码配对链接格式无效，请在已绑定设备上重新生成');
    } else if (pairing?.token && pairing?.gistId) {
      showToast('已识别扫码配对，正在连接云端并合并进度…');
      syncManager
        .connect({ token: pairing.token, gistId: pairing.gistId })
        .then(async (res) => {
          showToast(`已绑定 @${res.login || 'GitHub'}，多端进度已自动合并`);
          await hydrateReferencedBooks();
          if (state.view !== 'dictation') render();
        })
        .catch((err) => {
          showToast(`扫码绑定失败：${err.message}`);
        });
    } else if (syncManager.isConfigured()) {
      syncManager
        .syncNow({ reason: 'startup' })
        .then((res) => {
          if (res?.changedLocal) {
            hydrateReferencedBooks();
          }
        })
        .catch(() => {});
    }
  } catch (err) {
    appRoot.innerHTML = `
      <div class="card empty-state">
        <h3>无法加载词库目录</h3>
        <p>${escapeHtml(err.message)}</p>
        <p style="margin-top: 12px; font-size: 0.85rem;">如果是在本地预览，请运行 <code>python scripts/serve.py</code> 后通过浏览器打开。</p>
      </div>
    `;
  }
}

init();
