import { DEFAULT_SETTINGS, STORAGE_KEYS } from './config.js';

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

  /**
   * Mistake structure:
   * { [bookId]: { [wordId]: { bookId, bookTitle, sectionId, sectionTitle, wordId, word, tts_text, phonetic_us, phonetic_uk, pos, meaning, note, audio, wrongCount, lastWrongAt } } }
   */
  getAllMistakes() {
    return readJson(STORAGE_KEYS.mistakes, {});
  },

  getMistakeList(bookId = null) {
    const all = this.getAllMistakes();
    const list = [];
    const bookIds = bookId ? [bookId] : Object.keys(all);
    for (const bid of bookIds) {
      const map = all[bid] || {};
      for (const entry of Object.values(map)) {
        list.push(entry);
      }
    }
    list.sort((a, b) => (b.lastWrongAt || 0) - (a.lastWrongAt || 0));
    return list;
  },

  getMistakeCount(bookId = null) {
    return this.getMistakeList(bookId).length;
  },

  isMistake(bookId, wordId) {
    const all = this.getAllMistakes();
    return Boolean(all[bookId]?.[wordId]);
  },

  markWrong(bookId, bookTitle, item) {
    const all = this.getAllMistakes();
    if (!all[bookId]) all[bookId] = {};
    const existing = all[bookId][item.id];
    all[bookId][item.id] = {
      bookId,
      bookTitle,
      sectionId: item.sectionId || '',
      sectionTitle: item.sectionTitle || '',
      wordId: item.id,
      id: item.id,
      word: item.word,
      tts_text: item.tts_text || item.word,
      phonetic_us: item.phonetic_us || '',
      phonetic_uk: item.phonetic_uk || '',
      pos: item.pos || '',
      meaning: item.meaning || '',
      note: item.note || '',
      audio: item.audio || {},
      wrongCount: (existing?.wrongCount || 0) + 1,
      lastWrongAt: Date.now(),
    };
    writeJson(STORAGE_KEYS.mistakes, all);
  },

  unmarkWrong(bookId, wordId) {
    const all = this.getAllMistakes();
    if (all[bookId]?.[wordId]) {
      delete all[bookId][wordId];
      if (Object.keys(all[bookId]).length === 0) {
        delete all[bookId];
      }
      writeJson(STORAGE_KEYS.mistakes, all);
    }
  },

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
    }
    writeJson(STORAGE_KEYS.stats, stats);
  },

  exportBackupJson() {
    return JSON.stringify(
      {
        app: 'BOBs-Dictation-Skill',
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        settings: this.getSettings(),
        mistakes: this.getAllMistakes(),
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
    if (parsed.mistakes && typeof parsed.mistakes === 'object') {
      const current = this.getAllMistakes();
      for (const [bid, words] of Object.entries(parsed.mistakes)) {
        if (!current[bid]) current[bid] = {};
        for (const [wid, entry] of Object.entries(words || {})) {
          const prev = current[bid][wid];
          if (!prev || (entry.lastWrongAt || 0) >= (prev.lastWrongAt || 0)) {
            current[bid][wid] = {
              ...entry,
              wrongCount: Math.max(prev?.wrongCount || 0, entry.wrongCount || 1),
            };
          }
        }
      }
      writeJson(STORAGE_KEYS.mistakes, current);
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
    localStorage.removeItem(STORAGE_KEYS.stats);
    localStorage.removeItem(STORAGE_KEYS.settings);
  },
};
