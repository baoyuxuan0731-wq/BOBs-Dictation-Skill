import { DEFAULT_SETTINGS, STORAGE_KEYS } from './config.js';
import {
  evaluateWordReview,
  getLocalDayKey,
  isLeech,
  isWordDue,
  summarizeRecords,
} from './srs.js';

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

function buildWordMeta(bookId, bookTitle, item) {
  const id = item.wordId || item.id;
  return {
    bookId,
    bookTitle: bookTitle || item.bookTitle || bookId,
    sectionId: item.sectionId || '',
    sectionTitle: item.sectionTitle || '',
    id,
    wordId: id,
    word: item.word || '',
    tts_text: item.tts_text || item.word || '',
    phonetic_us: item.phonetic_us || '',
    phonetic_uk: item.phonetic_uk || '',
    pos: item.pos || '',
    meaning: item.meaning || '',
    note: item.note || '',
    audio: item.audio || {},
  };
}

let migratedLegacy = false;

function ensureMigrated() {
  if (migratedLegacy) return;
  migratedLegacy = true;

  const legacy = readJson(STORAGE_KEYS.mistakes, null);
  if (!legacy || typeof legacy !== 'object') return;

  const memory = readJson(STORAGE_KEYS.memory, {});
  let changed = false;

  for (const [bookId, words] of Object.entries(legacy)) {
    if (!words || typeof words !== 'object') continue;
    if (!memory[bookId]) memory[bookId] = {};
    for (const [wordId, entry] of Object.entries(words)) {
      if (!entry || memory[bookId][wordId]) continue;
      const wrongCount = Math.max(1, Number(entry.wrongCount) || 1);
      const ts = entry.lastWrongAt || Date.now();
      memory[bookId][wordId] = {
        tier: 'red',
        yellowStep: 0,
        difficulty: Number(Math.min(9.5, 6.0 + wrongCount * 0.45).toFixed(2)),
        stability: 0.5,
        reps: wrongCount,
        lapses: wrongCount,
        streak: 0,
        lastGrade: 'again',
        lastReviewAt: ts,
        nextDueAt: ts,
        lastPromotedDay: '',
        meta: buildWordMeta(bookId, entry.bookTitle || bookId, { ...entry, id: wordId }),
      };
      changed = true;
    }
  }

  if (changed) {
    writeJson(STORAGE_KEYS.memory, memory);
  }
}

function countTiersInMemory(memory, bookId = null) {
  const counts = { red: 0, yellow: 0, green: 0, blue: 0 };
  const bookIds = bookId ? [bookId] : Object.keys(memory || {});
  for (const bid of bookIds) {
    for (const rec of Object.values(memory?.[bid] || {})) {
      if (rec && counts[rec.tier] !== undefined) {
        counts[rec.tier] += 1;
      }
    }
  }
  return counts;
}

function recordTodayTierSnapshot(memory, now = Date.now()) {
  const history = readJson(STORAGE_KEYS.history, {});
  const dayKey = getLocalDayKey(now);
  const prevDay = history[dayKey] || { reviewed: 0, right: 0, promoted: 0 };
  const byBook = {};
  for (const bid of Object.keys(memory || {})) {
    byBook[bid] = countTiersInMemory(memory, bid);
  }
  history[dayKey] = {
    ...prevDay,
    tiers: countTiersInMemory(memory),
    byBook,
  };
  const keys = Object.keys(history).sort();
  while (keys.length > 90) {
    delete history[keys.shift()];
  }
  writeJson(STORAGE_KEYS.history, history);
}

function syncLegacyMistakesShadow(memory) {
  const shadow = {};
  for (const [bookId, words] of Object.entries(memory || {})) {
    for (const [wordId, rec] of Object.entries(words || {})) {
      if (!rec || rec.tier !== 'red' || !rec.meta) continue;
      if (!shadow[bookId]) shadow[bookId] = {};
      shadow[bookId][wordId] = {
        ...rec.meta,
        wrongCount: Math.max(1, rec.lapses || 1),
        lastWrongAt: rec.lastReviewAt || Date.now(),
      };
    }
  }
  writeJson(STORAGE_KEYS.mistakes, shadow);
}

export const store = {
  getSettings() {
    const saved = readJson(STORAGE_KEYS.settings, {});
    return { ...DEFAULT_SETTINGS, ...saved };
  },

  saveSettings(partial) {
    const next = { ...this.getSettings(), ...partial };
    writeJson(STORAGE_KEYS.settings, next);
    return next;
  },

  getTheme() {
    const saved = localStorage.getItem(STORAGE_KEYS.theme);
    if (saved === 'light' || saved === 'dark') return saved;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  },

  saveTheme(theme) {
    localStorage.setItem(STORAGE_KEYS.theme, theme);
  },

  // ==========================================
  // FSRS 5-Color Word Memory Store
  // ==========================================

  getAllMemory() {
    ensureMigrated();
    return readJson(STORAGE_KEYS.memory, {});
  },

  saveAllMemory(memory) {
    writeJson(STORAGE_KEYS.memory, memory);
    syncLegacyMistakesShadow(memory);
  },

  getWordMemory(bookId, wordId) {
    const all = this.getAllMemory();
    return all[bookId]?.[wordId] || null;
  },

  getMemoryList({ bookId = null, tier = 'all', leechOnly = false, dueOnly = false, now = Date.now() } = {}) {
    const all = this.getAllMemory();
    const list = [];
    const bookIds = bookId && bookId !== 'all' ? [bookId] : Object.keys(all);

    for (const bid of bookIds) {
      const map = all[bid] || {};
      for (const [wid, rec] of Object.entries(map)) {
        if (!rec || !rec.tier) continue;
        if (tier && tier !== 'all' && rec.tier !== tier) continue;
        if (leechOnly && !isLeech(rec)) continue;
        if (dueOnly && !isWordDue(rec, now)) continue;
        list.push({
          ...rec,
          bookId: bid,
          wordId: wid,
          meta: rec.meta || { bookId: bid, bookTitle: bid, id: wid, wordId: wid, word: wid },
        });
      }
    }
    return list;
  },

  getSummary({ bookId = null, totalWords = null, now = Date.now() } = {}) {
    const list = this.getMemoryList({ bookId });
    return summarizeRecords(list, { totalWords, now });
  },

  getSectionSummary(bookId, wordIds, now = Date.now()) {
    const all = this.getAllMemory();
    const bookMap = all[bookId] || {};
    const matched = [];
    for (const wid of wordIds || []) {
      if (bookMap[wid]) matched.push(bookMap[wid]);
    }
    return summarizeRecords(matched, { totalWords: (wordIds || []).length, now });
  },

  getDueCount(bookId = null, now = Date.now()) {
    return this.getSummary({ bookId, now }).dueTotal;
  },

  /**
   * Commit a batch of dictation word evaluations in a single atomic storage write.
   * entries: [{ key, bookId, bookTitle, item, grade, baseSnapshot }]
   */
  commitSessionBatch(entries, { now = Date.now(), recordHistory = true } = {}) {
    const memory = this.getAllMemory();
    const resultsByKey = new Map();
    const counters = {
      total: entries.length,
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

    for (const entry of entries) {
      const { key, bookId, bookTitle, item, grade, baseSnapshot } = entry;
      const wordId = item.wordId || item.id;
      if (!bookId || !wordId) continue;

      const prev = baseSnapshot !== undefined ? baseSnapshot : (memory[bookId]?.[wordId] || null);
      const { next, transition } = evaluateWordReview(prev, grade, now);
      next.meta = buildWordMeta(bookId, bookTitle, item);

      if (!memory[bookId]) memory[bookId] = {};
      memory[bookId][wordId] = next;

      resultsByKey.set(key, { record: next, transition });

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

    this.saveAllMemory(memory);
    recordTodayTierSnapshot(memory, now);

    if (recordHistory && entries.length > 0) {
      const history = readJson(STORAGE_KEYS.history, {});
      const dayKey = getLocalDayKey(now);
      const prevDay = history[dayKey] || { reviewed: 0, right: 0, promoted: 0 };
      const promotedCount =
        counters.unseenToGreen +
        counters.redToYellow +
        counters.yellowAdvance +
        counters.yellowToGreen +
        counters.greenToBlue;
      history[dayKey] = {
        ...prevDay,
        reviewed: prevDay.reviewed + counters.total,
        right: prevDay.right + counters.right,
        promoted: prevDay.promoted + promotedCount,
      };
      // Keep last 90 days cleanly
      const keys = Object.keys(history).sort();
      while (keys.length > 90) {
        delete history[keys.shift()];
      }
      writeJson(STORAGE_KEYS.history, history);
    }

    return { resultsByKey, counters };
  },

  /**
   * Re-evaluate a single word from its pre-commit snapshot (used when user adjusts a grade after committing).
   */
  regradeWordFromSnapshot(bookId, bookTitle, item, grade, baseSnapshot, now = Date.now()) {
    const memory = this.getAllMemory();
    const wordId = item.wordId || item.id;
    const { next, transition } = evaluateWordReview(baseSnapshot, grade, now);
    next.meta = buildWordMeta(bookId, bookTitle, item);
    if (!memory[bookId]) memory[bookId] = {};
    memory[bookId][wordId] = next;
    this.saveAllMemory(memory);
    recordTodayTierSnapshot(memory, now);
    return { record: next, transition };
  },

  demoteWordToRed(bookId, wordId, now = Date.now()) {
    const memory = this.getAllMemory();
    const prev = memory[bookId]?.[wordId];
    if (!prev) return null;
    const { next } = evaluateWordReview(prev, 'again', now);
    next.meta = prev.meta;
    memory[bookId][wordId] = next;
    this.saveAllMemory(memory);
    recordTodayTierSnapshot(memory, now);
    return next;
  },

  resetWordMemory(bookId, wordId) {
    const memory = this.getAllMemory();
    if (memory[bookId]?.[wordId]) {
      delete memory[bookId][wordId];
      if (Object.keys(memory[bookId]).length === 0) {
        delete memory[bookId];
      }
      this.saveAllMemory(memory);
      recordTodayTierSnapshot(memory, Date.now());
    }
  },

  getTodayHistory(now = Date.now()) {
    const history = readJson(STORAGE_KEYS.history, {});
    return history[getLocalDayKey(now)] || { reviewed: 0, right: 0, promoted: 0 };
  },

  getHistoryMap() {
    return readJson(STORAGE_KEYS.history, {});
  },

  // ==========================================
  // Backward-compatible Mistake helpers (backed by Red tier)
  // ==========================================

  getMistakeList(bookId = null) {
    const reds = this.getMemoryList({ bookId, tier: 'red' });
    reds.sort((a, b) => (b.lastReviewAt || 0) - (a.lastReviewAt || 0));
    return reds.map((rec) => ({
      ...rec.meta,
      bookId: rec.bookId,
      wordId: rec.wordId,
      id: rec.wordId,
      wrongCount: Math.max(1, rec.lapses || 1),
      lastWrongAt: rec.lastReviewAt || 0,
      _memory: rec,
    }));
  },

  getMistakeCount(bookId = null) {
    return this.getMemoryList({ bookId, tier: 'red' }).length;
  },

  isMistake(bookId, wordId) {
    return this.getWordMemory(bookId, wordId)?.tier === 'red';
  },

  markWrong(bookId, bookTitle, item) {
    const prev = this.getWordMemory(bookId, item.wordId || item.id);
    return this.regradeWordFromSnapshot(bookId, bookTitle, item, 'again', prev, Date.now());
  },

  unmarkWrong(bookId, wordId) {
    this.resetWordMemory(bookId, wordId);
  },

  // ==========================================
  // Section Practice Stats
  // ==========================================

  getStats() {
    return readJson(STORAGE_KEYS.stats, {});
  },

  getSectionStat(bookId, sectionId) {
    const stats = this.getStats();
    return stats[bookId]?.[sectionId] || null;
  },

  recordSectionPractice(bookId, sectionIds, accuracyPct) {
    const stats = this.getStats();
    if (!stats[bookId]) stats[bookId] = {};
    const now = Date.now();
    for (const sid of sectionIds) {
      if (!sid) continue;
      const prev = stats[bookId][sid] || { sessions: 0, bestAccuracy: 0, lastAccuracy: 0, lastPracticedAt: 0 };
      stats[bookId][sid] = {
        sessions: prev.sessions + 1,
        bestAccuracy: Math.max(prev.bestAccuracy, accuracyPct),
        lastAccuracy: accuracyPct,
        lastPracticedAt: now,
      };
    }
    writeJson(STORAGE_KEYS.stats, stats);
  },

  updateLastAccuracy(bookId, sectionIds, accuracyPct) {
    const stats = this.getStats();
    if (!stats[bookId]) return;
    for (const sid of sectionIds) {
      if (!sid || !stats[bookId][sid]) continue;
      stats[bookId][sid].lastAccuracy = accuracyPct;
      stats[bookId][sid].bestAccuracy = Math.max(stats[bookId][sid].bestAccuracy || 0, accuracyPct);
    }
    writeJson(STORAGE_KEYS.stats, stats);
  },

  // ==========================================
  // Backup Export / Import (v1 & v2 compatible)
  // ==========================================

  exportBackupJson() {
    const memory = this.getAllMemory();
    const mistakesShadow = {};
    for (const [bid, words] of Object.entries(memory)) {
      for (const [wid, rec] of Object.entries(words || {})) {
        if (rec?.tier === 'red' && rec.meta) {
          if (!mistakesShadow[bid]) mistakesShadow[bid] = {};
          mistakesShadow[bid][wid] = {
            ...rec.meta,
            wrongCount: Math.max(1, rec.lapses || 1),
            lastWrongAt: rec.lastReviewAt || Date.now(),
          };
        }
      }
    }

    return JSON.stringify(
      {
        app: 'BOBs-Dictation-Skill',
        schemaVersion: 2,
        exportedAt: new Date().toISOString(),
        settings: this.getSettings(),
        memory,
        history: readJson(STORAGE_KEYS.history, {}),
        mistakes: mistakesShadow,
        stats: this.getStats(),
      },
      null,
      2
    );
  },

  importBackupJson(rawText) {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('JSON 格式不正确');
    }
    if (parsed.settings && typeof parsed.settings === 'object') {
      this.saveSettings(parsed.settings);
    }

    const memory = this.getAllMemory();
    let memChanged = false;

    if (parsed.memory && typeof parsed.memory === 'object') {
      for (const [bid, words] of Object.entries(parsed.memory)) {
        if (!words || typeof words !== 'object') continue;
        if (!memory[bid]) memory[bid] = {};
        for (const [wid, rec] of Object.entries(words)) {
          if (!rec || !rec.tier) continue;
          const prev = memory[bid][wid];
          if (!prev || (rec.lastReviewAt || 0) >= (prev.lastReviewAt || 0)) {
            memory[bid][wid] = {
              ...rec,
              reps: Math.max(prev?.reps || 0, rec.reps || 0),
              lapses: Math.max(prev?.lapses || 0, rec.lapses || 0),
            };
            memChanged = true;
          }
        }
      }
    } else if (parsed.mistakes && typeof parsed.mistakes === 'object') {
      // Legacy v1 backup import -> merge into red tier if not already tracked more recently
      for (const [bid, words] of Object.entries(parsed.mistakes)) {
        if (!words || typeof words !== 'object') continue;
        if (!memory[bid]) memory[bid] = {};
        for (const [wid, entry] of Object.entries(words)) {
          const prev = memory[bid][wid];
          const ts = entry.lastWrongAt || Date.now();
          if (!prev || ts >= (prev.lastReviewAt || 0)) {
            const wrongCount = Math.max(prev?.lapses || 0, entry.wrongCount || 1);
            memory[bid][wid] = {
              tier: 'red',
              yellowStep: 0,
              difficulty: Number(Math.min(9.5, 6.0 + wrongCount * 0.45).toFixed(2)),
              stability: 0.5,
              reps: Math.max(prev?.reps || 0, wrongCount),
              lapses: wrongCount,
              streak: 0,
              lastGrade: 'again',
              lastReviewAt: ts,
              nextDueAt: ts,
              lastPromotedDay: '',
              meta: buildWordMeta(bid, entry.bookTitle || bid, { ...entry, id: wid }),
            };
            memChanged = true;
          }
        }
      }
    }

    if (memChanged) {
      this.saveAllMemory(memory);
    }

    if (parsed.history && typeof parsed.history === 'object') {
      const current = readJson(STORAGE_KEYS.history, {});
      for (const [dayKey, h] of Object.entries(parsed.history)) {
        const prev = current[dayKey] || { reviewed: 0, right: 0, promoted: 0 };
        current[dayKey] = {
          ...prev,
          reviewed: Math.max(prev.reviewed || 0, h.reviewed || 0),
          right: Math.max(prev.right || 0, h.right || 0),
          promoted: Math.max(prev.promoted || 0, h.promoted || 0),
          ...(h.tiers ? { tiers: h.tiers } : {}),
          ...(h.byBook ? { byBook: h.byBook } : {}),
        };
      }
      writeJson(STORAGE_KEYS.history, current);
    }

    if (parsed.stats && typeof parsed.stats === 'object') {
      const current = this.getStats();
      for (const [bid, secs] of Object.entries(parsed.stats)) {
        if (!current[bid]) current[bid] = {};
        for (const [sid, st] of Object.entries(secs || {})) {
          const prev = current[bid][sid];
          current[bid][sid] = {
            sessions: Math.max(prev?.sessions || 0, st.sessions || 0),
            bestAccuracy: Math.max(prev?.bestAccuracy || 0, st.bestAccuracy || 0),
            lastAccuracy: (st.lastPracticedAt || 0) >= (prev?.lastPracticedAt || 0) ? st.lastAccuracy : prev?.lastAccuracy || 0,
            lastPracticedAt: Math.max(prev?.lastPracticedAt || 0, st.lastPracticedAt || 0),
          };
        }
      }
      writeJson(STORAGE_KEYS.stats, current);
    }
  },

  clearAll() {
    localStorage.removeItem(STORAGE_KEYS.mistakes);
    localStorage.removeItem(STORAGE_KEYS.memory);
    localStorage.removeItem(STORAGE_KEYS.history);
    localStorage.removeItem(STORAGE_KEYS.stats);
    localStorage.removeItem(STORAGE_KEYS.settings);
    migratedLegacy = false;
  },
};
