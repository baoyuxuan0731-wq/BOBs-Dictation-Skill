export const STORAGE_KEYS = {
  settings: 'bobs_dictation_v1_settings',
  mistakes: 'bobs_dictation_v1_mistakes',
  stats: 'bobs_dictation_v1_stats',
  theme: 'bobs_dictation_v1_theme',
  memoryV2: 'bobs_dictation_v2_memory',
  memory: 'bobs_dictation_v3_lex_memory',
  history: 'bobs_dictation_v2_history',
  tombstones: 'bobs_dictation_v3_tombstones',
  syncMeta: 'bobs_dictation_v1_sync_meta',
  syncConfig: 'bobs_dictation_v1_sync_config',
};

export const DEFAULT_SETTINGS = {
  shuffle: true,
  accent: 'us', // 'us' | 'uk'
  repeatCount: 2, // 1 | 2 | 3
  repeatGapSec: 1.4,
  rate: 1.0, // 0.75 | 0.85 | 1.0 | 1.15
  pauseMode: 'dynamic', // 'dynamic' | 'fixed'
  dynamicPace: 'standard', // 'fast' | 'standard' | 'relaxed'
  fixedPauseSec: 6, // 3..20
  chimeEnabled: true,
  endTickEnabled: true,
  announceNumber: false,
  hintMode: 'confusable', // 'none' | 'confusable' | 'pos' | 'meaning'
  autoPauseHidden: true,
  limitCount: 0, // 0 = all words
  reviewBatchSize: 50, // 20 | 30 | 50 | 'due'
  reviewCramMode: false,
};

const PACE_MULTIPLIERS = {
  fast: 0.78,
  standard: 1.0,
  relaxed: 1.35,
};

/**
 * Compute writing pause duration (ms) for a given English word or phrase.
 */
export function computeWritingPauseMs(wordText, settings) {
  if (settings.pauseMode === 'fixed') {
    const sec = Math.max(3, Math.min(25, Number(settings.fixedPauseSec) || 6));
    return sec * 1000;
  }

  const clean = String(wordText || '').replace(/\([^)]*\)/g, '').trim();
  const letters = (clean.match(/[a-zA-Z]/g) || []).length || Math.max(4, clean.length);
  const words = clean.split(/\s+/).filter(Boolean).length || 1;
  const mult = PACE_MULTIPLIERS[settings.dynamicPace] || 1.0;

  const rawSec = (3.2 + letters * 0.34 + Math.max(0, words - 1) * 0.85) * mult;
  const clamped = Math.max(3.5, Math.min(16.0, rawSec));
  const roundedHalf = Math.round(clamped * 2) / 2;
  return roundedHalf * 1000;
}

/**
 * Resolve data directory base URL cleanly across GitHub Pages, serve.py, and /web/ direct preview.
 */
export async function resolveDataBase() {
  const candidates = ['./data', '../data'];
  for (const base of candidates) {
    try {
      const res = await fetch(`${base}/index.json`, { cache: 'no-store' });
      if (res.ok) {
        return { base, index: await res.json() };
      }
    } catch {
      // Try next candidate
    }
  }
  throw new Error('找不到词库索引 data/index.json，请先运行 python scripts/build_index.py 或检查部署路径。');
}

/**
 * Canonical cross-book word ID (matches scripts/lexicon.py:make_lex_id).
 */
export function makeLexId(word, ttsText = '') {
  let raw = String(ttsText || '').trim() || String(word || '').trim();
  if (raw.includes('/')) {
    const first = raw.split('/').map((s) => s.trim()).find(Boolean);
    if (first) raw = first;
  }
  raw = raw
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[’‘]/g, "'")
    .replace(/[‐–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  let slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) {
    let hash = 0;
    const src = String(word || ttsText || 'word');
    for (let i = 0; i < src.length; i += 1) {
      hash = (hash * 31 + src.charCodeAt(i)) >>> 0;
    }
    slug = `w${hash.toString(16)}`;
  }
  if (slug.length > 64) {
    slug = slug.slice(0, 55).replace(/-+$/, '');
  }
  return `lex-${slug}`;
}

export function resolveLexId(item) {
  if (!item) return '';
  if (item.lexId && typeof item.lexId === 'string') return item.lexId;
  return makeLexId(item.word || item.id || '', item.tts_text || '');
}

/**
 * Derive shared global audio pool relative path (matches scripts/lexicon.py).
 */
export function audioPoolRelPath(accent, lexId) {
  const body = lexId.startsWith('lex-') ? lexId.slice(4) : lexId;
  const first = body[0] || '_';
  const bucket = first >= 'a' && first <= 'z' ? first : '_';
  return `audio_pool/${accent}/${bucket}/${lexId}.mp3`;
}

/**
 * Fisher-Yates unbiased shuffle returning a new array.
 */
export function shuffleArray(items) {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
