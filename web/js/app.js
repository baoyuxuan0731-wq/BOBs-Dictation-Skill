import { computeWritingPauseMs, resolveDataBase, shuffleArray } from './config.js';
import { store } from './store.js';
import { DictationAudio } from './audio.js';
import { DictationEngine } from './engine.js';

const RING_RADIUS = 92;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const appRoot = document.getElementById('appRoot');
const toastRegion = document.getElementById('toastRegion');
const globalMistakeBadge = document.getElementById('globalMistakeBadge');
const backupModal = document.getElementById('backupModal');
const backupTextarea = document.getElementById('backupTextarea');

const audio = new DictationAudio();

const state = {
  dataBase: './data',
  index: null,
  booksCache: new Map(), // bookId -> bookJson
  view: 'home', // home | book | dictation | review | mistakes
  activeBook: null,
  selectedSectionIds: new Set(),
  collapsedUnits: new Set(),
  collapsedLessons: new Set(),
  settings: store.getSettings(),
  mistakeFilterBookId: 'all',

  // Active dictation / review session
  sessionContext: null, // { bookId, bookTitle, bookBaseUrl, sectionIds, label, isMistakeDrill }
  peeking: false,
  lastReview: null, // { queue, flaggedIds, wrongIds: Set, durationSec, context }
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
  }, 2200);
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}分${String(rem).padStart(2, '0')}秒` : `${rem}秒`;
}

function updateGlobalBadges() {
  const count = store.getMistakeCount();
  globalMistakeBadge.textContent = String(count);
  globalMistakeBadge.classList.toggle('zero', count === 0);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const icon = document.getElementById('themeIcon');
  if (icon) icon.textContent = theme === 'dark' ? '☀' : '☾';
}

function getBookBaseUrl(bookId) {
  return `${state.dataBase}/books/${encodeURIComponent(bookId)}`;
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
  return data;
}

// ==========================================
// Views Rendering
// ==========================================

function render() {
  updateGlobalBadges();
  if (state.view === 'home') renderHome();
  else if (state.view === 'book') renderBookSetup();
  else if (state.view === 'dictation') renderDictationShell();
  else if (state.view === 'review') renderReview();
  else if (state.view === 'mistakes') renderMistakes();
}

function renderHome() {
  const books = state.index?.books || [];
  const totalMistakes = store.getMistakeCount();

  const cardsHtml = books.length
    ? books
        .map((book) => {
          const mistakeCount = store.getMistakeCount(book.id);
          const accents = (book.accentsAvailable || []).map((a) => (a === 'uk' ? '英音' : '美音'));
          const accentChips = accents.length
            ? accents.map((lbl) => `<span class="chip accent">${lbl}音频</span>`).join('')
            : `<span class="chip">浏览器语音</span>`;
          const mistakeChip =
            mistakeCount > 0 ? `<span class="chip danger">错词 ${mistakeCount}</span>` : '';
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
                ${mistakeChip}
              </div>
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

  appRoot.innerHTML = `
    <section class="page-header">
      <div>
        <h1 class="page-title">英语听写书架</h1>
        <p class="page-subtitle">选一本书与小节，点「开始听写」即可放下手机低头手写，系统将自动乱序连播并留出书写停顿。</p>
      </div>
      ${
        totalMistakes > 0
          ? `<button class="btn btn-warm" type="button" id="homeMistakeDrillBtn">复习全部错词 (${totalMistakes})</button>`
          : ''
      }
    </section>

    <div class="books-grid">${cardsHtml}</div>
  `;

  appRoot.querySelectorAll('[data-open-book]').forEach((btn) => {
    btn.addEventListener('click', () => openBook(btn.dataset.openBook));
  });
  document.getElementById('homeMistakeDrillBtn')?.addEventListener('click', () => {
    state.view = 'mistakes';
    render();
  });
}

async function openBook(bookId) {
  appRoot.innerHTML = `<div class="loading-card"><div class="spinner"></div><p>正在加载词库章节…</p></div>`;
  try {
    const book = await loadBook(bookId);
    state.activeBook = book;
    // Default select first section (typically Unit 1 Lesson 1 Core) so user can start in one click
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
      list.push({
        ...w,
        sectionId: sec.id,
        sectionTitle: sec.title,
        _bookBaseUrl: getBookBaseUrl(book.id),
      });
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
  const bookMistakes = store.getMistakeList(book.id);
  const tree = buildSectionTree(book.sections || []);
  const hasCategories = (book.sections || []).some((sec) => sec.category);

  const renderLeafItem = (sec, compact = false) => {
    const checked = state.selectedSectionIds.has(sec.id);
    const st = store.getSectionStat(book.id, sec.id);
    const secMistakes = bookMistakes.filter((m) => m.sectionId === sec.id).length;
    const statText = st ? `已练 ${st.sessions} 次 · 最近 ${st.lastAccuracy}%` : '尚未听写';
    const isExt = isExpandedSection(sec);
    const labelText = compact ? sec.category || sec.title : sec.title;
    const catPill =
      compact && sec.category
        ? `<span class="chip ${isExt ? 'warm' : 'accent'}">${isExt ? '拓展' : '核心'}</span>`
        : '';

    return `
      <label class="${compact ? 'tree-cat-item' : 'section-item'} ${checked ? 'selected' : ''}">
        <input type="checkbox" data-sec-id="${escapeHtml(sec.id)}" ${checked ? 'checked' : ''} />
        <div class="section-meta">
          <strong class="cat-title-row">${catPill}<span>${escapeHtml(labelText)}</span></strong>
          <small>${sec.words.length} 词 · ${statText}</small>
        </div>
        ${secMistakes > 0 ? `<span class="chip danger">错 ${secMistakes}</span>` : `<span class="chip">${sec.words.length} 词</span>`}
      </label>
    `;
  };

  let selectorHtml = '';
  if (tree) {
    selectorHtml = `<div class="tree-root">${tree
      .map((unitNode) => {
        const unitCollapsed = state.collapsedUnits.has(unitNode.name);
        const unitTotalWords = unitNode.sections.reduce((acc, item) => acc + item.words.length, 0);
        const unitSelectedCount = unitNode.sections.filter((item) => state.selectedSectionIds.has(item.id)).length;
        const unitAllChecked = unitSelectedCount === unitNode.sections.length && unitNode.sections.length > 0;
        const unitPartial = unitSelectedCount > 0 && !unitAllChecked;

        const lessonsHtml = unitNode.lessons
          .map((lessonNode) => {
            const lessonCollapsed = state.collapsedLessons.has(lessonNode.key);
            const lessonWords = lessonNode.sections.reduce((acc, item) => acc + item.words.length, 0);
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
                    <span class="tree-count">${lessonWords} 词</span>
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
                <span class="tree-count">${unitNode.lessons.length ? `${unitNode.lessons.length} 课 · ` : ''}${unitTotalWords} 词</span>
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
      <div>
        <h1 class="page-title">${escapeHtml(book.title)}</h1>
        <p class="page-subtitle">${escapeHtml(book.subtitle || book.sourceNote || '')}</p>
      </div>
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
            <div class="segmented" data-setting="limitCount">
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
            <div class="segmented" data-setting="hintMode">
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
              ? `<button class="btn btn-secondary" type="button" id="startBookMistakesBtn">只听本书错词（${bookMistakes.length} 词乱序）</button>`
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

  // Apply indeterminate visual state to partial unit/lesson checkboxes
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
      isMistakeDrill: false,
    });
  });

  document.getElementById('startBookMistakesBtn')?.addEventListener('click', () => {
    const queue = shuffleArray(
      bookMistakes.map((m) => ({
        ...m,
        id: m.wordId || m.id,
        _bookBaseUrl: getBookBaseUrl(m.bookId),
      }))
    );
    launchDictation(queue, {
      bookId: book.id,
      bookTitle: book.title,
      bookBaseUrl: getBookBaseUrl(book.id),
      sectionIds: [],
      label: `${book.title} · 错词专项`,
      isMistakeDrill: true,
    });
  });
}

function launchDictation(queue, context) {
  if (!queue.length) {
    showToast('没有可听写的单词');
    return;
  }
  // Synchronously unlock audio inside click gesture for mobile browsers
  audio.unlock();
  state.sessionContext = context;
  state.peeking = false;
  state.view = 'dictation';
  renderDictationShell();
  engine.start(queue, context.bookBaseUrl, state.settings);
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
        <span class="chip accent">${state.settings.accent === 'uk' ? '英音 UK' : '美音 US'} · ${state.settings.shuffle ? '乱序' : '原序'}</span>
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
          <button class="ctrl-btn" type="button" id="flagWordBtn">☆ 标星</button>
        </div>
      </section>

      <div class="kbd-legend">
        <span><kbd>Space</kbd> 暂停 / 继续</span>
        <span><kbd>R</kbd> 重读</span>
        <span><kbd>←</kbd> <kbd>→</kbd> 切题</span>
        <span><kbd>M</kbd> 标星</span>
        <span>长按 <kbd>P</kbd> 偷看</span>
      </div>
    </div>
  `;

  document.getElementById('exitDictationBtn')?.addEventListener('click', () => {
    engine.stop();
    state.view = state.activeBook ? 'book' : 'home';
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
    box.innerHTML = `<span class="hint-muted">盲写模式 · 听音手写，长按下方「偷看」可核对当前词</span>`;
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
  if (snap.currentItem.sectionTitle && secLabelEl) {
    secLabelEl.textContent = snap.currentItem.sectionTitle;
  }
  const pct = snap.total > 0 ? ((snap.index + (snap.phase === 'writing' ? 0.5 : 0.15)) / snap.total) * 100 : 0;
  progressFill.style.width = `${Math.min(100, pct).toFixed(1)}%`;

  if (pauseBtn) {
    pauseBtn.textContent = snap.phase === 'paused' ? '▶ 继续' : '⏸ 暂停';
  }
  if (flagBtn) {
    flagBtn.textContent = snap.isFlagged ? '★ 已标星' : '☆ 标星';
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
// Ordered Review Answer Sheet
// ==========================================

function openReview(result) {
  state.lastReview = {
    queue: result.queue,
    flaggedIds: result.flaggedIds,
    wrongIds: new Set(),
    durationSec: result.durationSec,
    context: state.sessionContext,
  };
  state.view = 'review';
  // Record initial 100% session (updated live whenever user marks wrong words)
  if (state.sessionContext && !state.sessionContext.isMistakeDrill && state.sessionContext.sectionIds?.length) {
    store.recordSectionPractice(state.sessionContext.bookId, state.sessionContext.sectionIds, 100);
  }
  render();
}

function renderReview() {
  const rev = state.lastReview;
  if (!rev) {
    state.view = 'home';
    render();
    return;
  }

  const total = rev.queue.length;
  const wrongCount = rev.wrongIds.size;
  const accuracy = total > 0 ? Math.round(((total - wrongCount) / total) * 100) : 100;
  const accent = state.settings.accent;

  const rowsHtml = rev.queue
    .map((item, idx) => {
      const isWrong = rev.wrongIds.has(item.id);
      const isFlagged = rev.flaggedIds.has(item.id);
      const ipa = accent === 'uk' ? item.phonetic_uk || item.phonetic_us : item.phonetic_us || item.phonetic_uk;

      return `
        <div class="answer-row ${isWrong ? 'is-wrong' : ''}" data-row-id="${escapeHtml(item.id)}">
          <span class="answer-index">${idx + 1}</span>
          <div class="answer-body">
            <div class="answer-head">
              <span class="answer-word">${escapeHtml(item.word)}</span>
              ${ipa ? `<span class="answer-ipa">${escapeHtml(ipa)}</span>` : ''}
              ${isFlagged ? `<span class="chip warm">★ 听写时标星</span>` : ''}
            </div>
            <div class="answer-meaning">
              ${item.pos ? `<strong>${escapeHtml(item.pos)}</strong> ` : ''}${escapeHtml(item.meaning || '')}
            </div>
            ${item.note ? `<div class="answer-note">注：${escapeHtml(item.note)}</div>` : ''}
          </div>
          <div class="answer-actions">
            <button class="icon-btn" type="button" data-play-idx="${idx}" title="再听一遍发音" aria-label="再听一遍发音">🔊</button>
            <button class="wrong-toggle ${isWrong ? 'marked' : ''}" type="button" data-toggle-wrong="${escapeHtml(item.id)}">
              ${isWrong ? '已标错' : '标错'}
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  appRoot.innerHTML = `
    <section class="page-header">
      <div>
        <h1 class="page-title">本次听写核对单</h1>
        <p class="page-subtitle">
          ${escapeHtml(rev.context?.label || '')} · 严格按刚才播报的 <strong>1 ~ ${total}</strong> 顺序排列，直接对照纸面批改，写错的点「标错」自动入错词本。
        </p>
      </div>
    </section>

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
          <button class="btn btn-secondary" type="button" id="reviewBackBtn">返回选节</button>
        </div>
        <div class="sticky-actions">
          <button class="btn btn-secondary" type="button" id="replayAllShuffleBtn">再来一轮（新乱序）</button>
          <button class="btn btn-warm" type="button" id="drillWrongBtn" ${wrongCount === 0 ? 'disabled' : ''}>
            仅重听本次错词 (<span id="drillWrongCount">${wrongCount}</span>)
          </button>
        </div>
      </div>
    </div>
  `;

  appRoot.querySelectorAll('[data-play-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      audio.unlock();
      const item = rev.queue[Number(btn.dataset.playIdx)];
      if (item) {
        audio.playWord(item, rev.context?.bookBaseUrl || '', {
          accent: state.settings.accent,
          rate: state.settings.rate,
        });
      }
    });
  });

  appRoot.querySelectorAll('[data-toggle-wrong]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const wid = btn.dataset.toggleWrong;
      const item = rev.queue.find((w) => w.id === wid);
      if (!item) return;

      const bookId = item.bookId || rev.context?.bookId || 'default';
      const bookTitle = item.bookTitle || rev.context?.bookTitle || bookId;
      const row = btn.closest('.answer-row');

      if (rev.wrongIds.has(wid)) {
        rev.wrongIds.delete(wid);
        btn.classList.remove('marked');
        btn.textContent = '标错';
        row?.classList.remove('is-wrong');
        // Note: only remove from mistake book if user just toggled it off here
        store.unmarkWrong(bookId, wid);
      } else {
        rev.wrongIds.add(wid);
        btn.classList.add('marked');
        btn.textContent = '已标错';
        row?.classList.add('is-wrong');
        store.markWrong(bookId, bookTitle, item);
      }

      const newWrong = rev.wrongIds.size;
      const newAcc = total > 0 ? Math.round(((total - newWrong) / total) * 100) : 100;
      const accEl = document.getElementById('reviewAccuracyVal');
      const wrongEl = document.getElementById('reviewWrongVal');
      const drillBtn = document.getElementById('drillWrongBtn');
      const drillCount = document.getElementById('drillWrongCount');

      if (accEl) accEl.textContent = `${newAcc}%`;
      if (wrongEl) {
        wrongEl.textContent = String(newWrong);
        wrongEl.classList.toggle('danger-text', newWrong > 0);
      }
      if (drillBtn) drillBtn.disabled = newWrong === 0;
      if (drillCount) drillCount.textContent = String(newWrong);
      if (rev.context && !rev.context.isMistakeDrill && rev.context.sectionIds?.length) {
        store.updateLastAccuracy(rev.context.bookId, rev.context.sectionIds, newAcc);
      }
      updateGlobalBadges();
    });
  });

  document.getElementById('copySheetBtn')?.addEventListener('click', async () => {
    const lines = rev.queue.map(
      (item, i) =>
        `${i + 1}. ${item.word}${rev.wrongIds.has(item.id) ? ' [错]' : ''}  ${item.pos || ''} ${item.meaning || ''}`.trim()
    );
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showToast('已复制按序号排列的核对单');
    } catch {
      showToast('浏览器未授权剪贴板复制');
    }
  });

  document.getElementById('reviewBackBtn')?.addEventListener('click', () => {
    state.view = state.activeBook ? 'book' : 'home';
    render();
  });

  document.getElementById('replayAllShuffleBtn')?.addEventListener('click', () => {
    const nextQueue = shuffleArray(rev.queue);
    launchDictation(nextQueue, rev.context);
  });

  document.getElementById('drillWrongBtn')?.addEventListener('click', () => {
    const wrongWords = rev.queue.filter((w) => rev.wrongIds.has(w.id));
    if (!wrongWords.length) return;
    launchDictation(shuffleArray(wrongWords), {
      ...rev.context,
      label: `${rev.context?.label || ''} · 错词重听`,
      isMistakeDrill: true,
    });
  });
}

// ==========================================
// Global Mistake Notebook
// ==========================================

function renderMistakes() {
  const allList = store.getMistakeList();
  const bookMap = new Map();
  for (const item of allList) {
    if (!bookMap.has(item.bookId)) {
      bookMap.set(item.bookId, item.bookTitle || item.bookId);
    }
  }

  const filterId = state.mistakeFilterBookId !== 'all' && !bookMap.has(state.mistakeFilterBookId)
    ? 'all'
    : state.mistakeFilterBookId;
  state.mistakeFilterBookId = filterId;

  const visibleList = filterId === 'all' ? allList : allList.filter((m) => m.bookId === filterId);
  const accent = state.settings.accent;

  const filterChips = `
    <div class="chip-row" style="margin-bottom: 16px;">
      <button type="button" class="btn btn-secondary" data-filter-book="all" style="${filterId === 'all' ? 'border-color: var(--accent); background: var(--accent-soft); color: var(--accent);' : ''}">
        全部 (${allList.length})
      </button>
      ${Array.from(bookMap.entries())
        .map(([bid, title]) => {
          const cnt = allList.filter((m) => m.bookId === bid).length;
          const active = filterId === bid;
          return `
            <button type="button" class="btn btn-secondary" data-filter-book="${escapeHtml(bid)}" style="${active ? 'border-color: var(--accent); background: var(--accent-soft); color: var(--accent);' : ''}">
              ${escapeHtml(title)} (${cnt})
            </button>
          `;
        })
        .join('')}
    </div>
  `;

  const rowsHtml = visibleList.length
    ? visibleList
        .map((item, idx) => {
          const ipa = accent === 'uk' ? item.phonetic_uk || item.phonetic_us : item.phonetic_us || item.phonetic_uk;
          return `
            <div class="answer-row">
              <span class="answer-index">${idx + 1}</span>
              <div class="answer-body">
                <div class="answer-head">
                  <span class="answer-word">${escapeHtml(item.word)}</span>
                  ${ipa ? `<span class="answer-ipa">${escapeHtml(ipa)}</span>` : ''}
                  <span class="chip danger">错 ${item.wrongCount || 1} 次</span>
                </div>
                <div class="answer-meaning">
                  ${item.pos ? `<strong>${escapeHtml(item.pos)}</strong> ` : ''}${escapeHtml(item.meaning || '')}
                </div>
                <div class="answer-note" style="color: var(--ink-muted);">
                  ${escapeHtml(item.bookTitle || item.bookId)}${item.sectionTitle ? ` · ${escapeHtml(item.sectionTitle)}` : ''}
                </div>
              </div>
              <div class="answer-actions">
                <button class="icon-btn" type="button" data-m-play="${idx}" title="听发音">🔊</button>
                <button class="btn btn-secondary" type="button" data-m-remove="${escapeHtml(item.bookId)}::${escapeHtml(item.wordId || item.id)}" style="padding: 8px 12px; font-size: 0.82rem;">
                  移出
                </button>
              </div>
            </div>
          `;
        })
        .join('')
    : `
      <div class="card empty-state">
        <h3>错词本空空如也</h3>
        <p>听写核对时点击「标错」的单词会自动归集到这里，方便集中乱序攻克。</p>
      </div>
    `;

  appRoot.innerHTML = `
    <button class="back-link" type="button" id="mistakesBackBtn">← 返回书架</button>
    <section class="page-header">
      <div>
        <h1 class="page-title">错词本</h1>
        <p class="page-subtitle">集中保存历次听写标错的单词与短语，一键重新乱序听写直到清零。</p>
      </div>
      <button class="btn btn-warm" type="button" id="drillAllMistakesBtn" ${visibleList.length === 0 ? 'disabled' : ''}>
        乱序听写当前错词 (${visibleList.length})
      </button>
    </section>

    ${allList.length > 0 ? filterChips : ''}
    <div class="answer-list">${rowsHtml}</div>
  `;

  document.getElementById('mistakesBackBtn')?.addEventListener('click', () => {
    state.view = 'home';
    render();
  });

  appRoot.querySelectorAll('[data-filter-book]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mistakeFilterBookId = btn.dataset.filterBook;
      renderMistakes();
    });
  });

  appRoot.querySelectorAll('[data-m-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      audio.unlock();
      const item = visibleList[Number(btn.dataset.mPlay)];
      if (item) {
        audio.playWord(item, getBookBaseUrl(item.bookId), {
          accent: state.settings.accent,
          rate: state.settings.rate,
        });
      }
    });
  });

  appRoot.querySelectorAll('[data-m-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [bookId, wordId] = btn.dataset.mRemove.split('::');
      store.unmarkWrong(bookId, wordId);
      updateGlobalBadges();
      showToast('已从错词本移出');
      renderMistakes();
    });
  });

  document.getElementById('drillAllMistakesBtn')?.addEventListener('click', () => {
    const queue = shuffleArray(
      visibleList.map((m) => ({
        ...m,
        id: m.wordId || m.id,
        _bookBaseUrl: getBookBaseUrl(m.bookId),
      }))
    );
    launchDictation(queue, {
      bookId: filterId === 'all' ? 'mistakes' : filterId,
      bookTitle: filterId === 'all' ? '全部错词本' : bookMap.get(filterId) || filterId,
      bookBaseUrl: filterId === 'all' ? '' : getBookBaseUrl(filterId),
      sectionIds: [],
      label: filterId === 'all' ? '错词本专项听写' : `${bookMap.get(filterId)} · 错词专项`,
      isMistakeDrill: true,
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

  document.getElementById('navMistakesBtn')?.addEventListener('click', () => {
    engine.stop();
    state.view = 'mistakes';
    render();
  });

  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    store.saveTheme(next);
    applyTheme(next);
  });

  // Backup modal
  document.getElementById('backupBtn')?.addEventListener('click', () => {
    backupTextarea.value = store.exportBackupJson();
    backupModal.showModal();
  });
  document.getElementById('closeBackupModalBtn')?.addEventListener('click', () => backupModal.close());
  backupModal?.addEventListener('click', (e) => {
    if (e.target === backupModal) backupModal.close();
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
      showToast('学习记录与错词本已合并导入');
      render();
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    }
  });

  document.getElementById('clearLocalDataBtn')?.addEventListener('click', () => {
    if (!window.confirm('确认清空本机所有错词本、练习统计和自定义偏好吗？')) return;
    store.clearAll();
    state.settings = store.getSettings();
    backupModal.close();
    showToast('已清空本机记录');
    render();
  });

  // Visibility auto-pause & WakeLock re-acquire
  document.addEventListener('visibilitychange', () => {
    if (state.view !== 'dictation') return;
    if (document.hidden) {
      if (state.settings.autoPauseHidden && engine.phase !== 'paused' && engine.phase !== 'finished') {
        engine.pause();
        showToast('切到后台已自动暂停');
      }
    } else if (engine.phase !== 'paused' && engine.phase !== 'finished') {
      audio.acquireWakeLock();
    }
  });

  // Keyboard shortcuts during live dictation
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
  setupGlobalEvents();

  if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  try {
    const resolved = await resolveDataBase();
    state.dataBase = resolved.base;
    state.index = resolved.index;
    render();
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
