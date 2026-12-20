import { DEFAULT_SETTINGS, STORAGE_KEYS, makeLexId, resolveLexId } from './config.js';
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

// Runtime registry of loaded books' canonical lexIds (enables instant cross-book mastery sync on new books)
const bookLexRegistry = new Map(); // bookId -> { title, lexIds: Set<string> }

function buildWordMeta(bookId, bookTitle, item, prevMeta = null) {
  const id = item.wordId || item.id || prevMeta?.id || '';
  const word = item.word || prevMeta?.word || '';
  const ttsText = item.tts_text || prevMeta?.tts_text || word;
  const lexId = item.lexId || prevMeta?.lexId || makeLexId(word, ttsText);
  return {
    lexId,
    bookId: bookId || item.bookId || prevMeta?.bookId || '',
    bookTitle: bookTitle || item.bookTitle || prevMeta?.bookTitle || bookId || '',
    sectionId: item.sectionId || prevMeta?.sectionId || '',
    sectionTitle: item.sectionTitle || prevMeta?.sectionTitle || '',
    id,
    wordId: id,
    word,
    tts_text: ttsText,
    phonetic_us: item.phonetic_us || prevMeta?.phonetic_us || '',
    phonetic_uk: item.phonetic_uk || prevMeta?.phonetic_uk || '',
    pos: item.pos || prevMeta?.pos || '',
    meaning: item.meaning || prevMeta?.meaning || '',
    note: item.note || prevMeta?.note || '',
    audio: item.audio && Object.keys(item.audio).length ? item.audio : (prevMeta?.audio || {}),
  };
}

function mergeBookAppearance(prevBooks, bookId, bookTitle, item) {
  const books = { ...(prevBooks || {}) };
  if (bookId && !['smart_review', 'memory_drill', 'default'].includes(bookId)) {
    books[bookId] = {
      bookId,
      bookTitle: bookTitle || item.bookTitle || books[bookId]?.bookTitle || bookId,
      sectionId: item.sectionId || books[bookId]?.sectionId || '',
      sectionTitle: item.sectionTitle || books[bookId]?.sectionTitle || '',
      wordId: item.wordId || item.id || books[bookId]?.wordId || '',
    };
  }
  return books;
}

function recordBelongsToBook(rec, bookId) {
  if (!bookId || bookId === 'all') return true;
  if (rec.books?.[bookId]) return true;
  if (rec.meta?.bookId === bookId) return true;
  const reg = bookLexRegistry.get(bookId);
  if (reg && reg.lexIds.has(rec.lexId)) return true;
  return false;
}

let migratedAll = false;

function mergeRecordIntoLexMap(lexMap, lexId, candidate) {
  const prev = lexMap[lexId];
  if (!prev) {
    lexMap[lexId] = { ...candidate, lexId };
    return;
  }
  const useCandidate = (candidate.lastReviewAt || 0) >= (prev.lastReviewAt || 0);
  const newer = useCandidate ? candidate : prev;
  const older = useCandidate ? prev : candidate;
  lexMap[lexId] = {
    ...newer,
    lexId,
    reps: Math.max(prev.reps || 0, candidate.reps || 0),
    lapses: Math.max(prev.lapses || 0, candidate.lapses || 0),
    books: { ...(older.books || {}), ...(newer.books || {}) },
    meta: { ...(older.meta || {}), ...(newer.meta || {}), lexId },
  };
}

function ensureMigrated() {
  if (migratedAll) return;
  migratedAll = true;

  const lexMap = readJson(STORAGE_KEYS.memory, {});
  let changed = false;

  // 1. Migrate v2 book-scoped memory -> v3 global lexId memory
  const v2 = readJson(STORAGE_KEYS.memoryV2, null);
  if (v2 && typeof v2 === 'object') {
    for (const [bookId, words] of Object.entries(v2)) {
      if (!words || typeof words !== 'object') continue;
      for (const [wordId, rec] of Object.entries(words)) {
        if (!rec || !rec.tier) continue;
        const metaItem = rec.meta || { id: wordId, word: wordId };
        const lexId = resolveLexId(metaItem);
        const books = mergeBookAppearance({}, bookId, metaItem.bookTitle || bookId, { ...metaItem, id: wordId });
        const normalized = {
          ...rec,
          lexId,
          books,
          meta: buildWordMeta(bookId, metaItem.bookTitle || bookId, { ...metaItem, id: wordId, lexId }),
        };
        if (!lexMap[lexId] || (normalized.lastReviewAt || 0) > (lexMap[lexId].lastReviewAt || 0) || !lexMap[lexId].books?.[bookId]) {
          mergeRecordIntoLexMap(lexMap, lexId, normalized);
          changed = true;
        }
      }
    }
  }

  // 2. Migrate v1 legacy mistakes -> v3 red tier if missing
  const legacy = readJson(STORAGE_KEYS.mistakes, null);
  if (legacy && typeof legacy === 'object') {
    for (const [bookId, words] of Object.entries(legacy)) {
      if (!words || typeof words !== 'object') continue;
      for (const [wordId, entry] of Object.entries(words)) {
        if (!entry) continue;
        const lexId = resolveLexId(entry);
        if (lexMap[lexId]) {
          if (!lexMap[lexId].books?.[bookId]) {
            lexMap[lexId].books = mergeBookAppearance(lexMap[lexId].books, bookId, entry.bookTitle || bookId, { ...entry, id: wordId });
            changed = true;
          }
          continue;
        }
        const wrongCount = Math.max(1, Number(entry.wrongCount) || 1);
        const ts = entry.lastWrongAt || Date.now();
        lexMap[lexId] = {
          lexId,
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
          books: mergeBookAppearance({}, bookId, entry.bookTitle || bookId, { ...entry, id: wordId }),
          meta: buildWordMeta(bookId, entry.bookTitle || bookId, { ...entry, id: wordId, lexId }),
        };
        changed = true;
      }
    }
  }

  if (changed) {
    writeJson(STORAGE_KEYS.memory, lexMap);
  }
}

function countTiersInLexMemory(lexMap, bookId = null) {
  const counts = { red: 0, yellow: 0, green: 0, blue: 0 };
  for (const rec of Object.values(lexMap || {})) {
    if (!rec || counts[rec.tier] === undefined) continue;
    if (bookId && bookId !== 'all' && !recordBelongsToBook(rec, bookId)) continue;
    counts[rec.tier] += 1;
  }
  return counts;
}

function recordTodayTierSnapshot(lexMap, now = Date.now()) {
  const history = readJson(STORAGE_KEYS.history, {});
  const dayKey = getLocalDayKey(now);
  const prevDay = history[dayKey] || { reviewed: 0, right: 0, promoted: 0 };

  const knownBookIds = new Set(bookLexRegistry.keys());
  for (const rec of Object.values(lexMap || {})) {
    for (const bid of Object.keys(rec?.books || {})) knownBookIds.add(bid);
  }
  const byBook = {};
  for (const bid of knownBookIds) {
    byBook[bid] = countTiersInLexMemory(lexMap, bid);
  }

  history[dayKey] = {
    ...prevDay,
    tiers: countTiersInLexMemory(lexMap),
    byBook,
  };
  const keys = Object.keys(history).sort();
  while (keys.length > 90) {
    delete history[keys.shift()];
  }
  writeJson(STORAGE_KEYS.history, history);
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
   * Register a loaded book's full set of lexIds so cross-book mastery bars & filters
   * immediately recognize words mastered in other books.
   */
  registerBookLexicon(book) {
    if (!book?.id) return;
    const lexIds = new Set();
    for (const sec of book.sections || []) {
      for (const w of sec.words || []) {
        lexIds.add(resolveLexId(w));
      }
    }
    bookLexRegistry.set(book.id, { title: book.title || book.id, lexIds });
  },

  // ==========================================
  // Global Lexicon (lexId) 5-Color Memory Store
  // ==========================================

  getAllMemory() {
    ensureMigrated();
    return readJson(STORAGE_KEYS.memory, {});
  },

  saveAllMemory(lexMap) {
    writeJson(STORAGE_KEYS.memory, lexMap);
  },

  getWordMemoryByLexId(lexId) {
    if (!lexId) return null;
    const all = this.getAllMemory();
    return all[lexId] || null;
  },

  getWordMemory(bookId, wordId, lexId = null) {
    if (lexId) return this.getWordMemoryByLexId(lexId);
    const all = this.getAllMemory();
    if (all[wordId]) return all[wordId];
    for (const rec of Object.values(all)) {
      if (rec?.books?.[bookId]?.wordId === wordId) return rec;
    }
    return null;
  },

  getMemoryList({ bookId = null, tier = 'all', leechOnly = false, dueOnly = false, now = Date.now() } = {}) {
    const all = this.getAllMemory();
    const list = [];

    for (const [lexId, rec] of Object.entries(all)) {
      if (!rec || !rec.tier) continue;
      if (bookId && bookId !== 'all' && !recordBelongsToBook(rec, bookId)) continue;
      if (tier && tier !== 'all' && rec.tier !== tier) continue;
      if (leechOnly && !isLeech(rec)) continue;
      if (dueOnly && !isWordDue(rec, now)) continue;
      const primaryBook = (bookId && bookId !== 'all' && rec.books?.[bookId]) || Object.values(rec.books || {})[0] || null;
      list.push({
        ...rec,
        lexId,
        bookId: primaryBook?.bookId || rec.meta?.bookId || '',
        wordId: primaryBook?.wordId || rec.meta?.id || lexId,
        meta: rec.meta || { lexId, id: lexId, word: lexId },
      });
    }
    return list;
  },

  getSummary({ bookId = null, totalWords = null, now = Date.now() } = {}) {
    const list = this.getMemoryList({ bookId, now });
    return summarizeRecords(list, { totalWords, now });
  },

  /**
   * Summarize an exact list of word lexIds (deduplicated) against the global memory store.
   * Works identically across all books—words mastered in Book A immediately light up in Book B!
   */
  getLexIdsSummary(lexIds, now = Date.now()) {
    const all = this.getAllMemory();
    const uniqueIds = Array.from(new Set(lexIds || []));
    const matched = [];
    for (const lid of uniqueIds) {
      if (all[lid]) matched.push(all[lid]);
    }
    return summarizeRecords(matched, { totalWords: uniqueIds.length, now });
  },

  getDueCount(bookId = null, now = Date.now()) {
    return this.getSummary({ bookId, now }).dueTotal;
  },

  /**
   * Commit a batch of dictation word evaluations in a single atomic storage write.
   * entries: [{ key, lexId, bookId, bookTitle, item, grade, baseSnapshot }]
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
      const lexId = entry.lexId || resolveLexId(item);
      if (!lexId) continue;

      const prev = baseSnapshot !== undefined ? baseSnapshot : (memory[lexId] || null);
      const { next, transition } = evaluateWordReview(prev, grade, now);
      next.lexId = lexId;
      next.books = mergeBookAppearance(prev?.books || memory[lexId]?.books, bookId, bookTitle, item);
      next.meta = buildWordMeta(bookId, bookTitle, { ...item, lexId }, prev?.meta || memory[lexId]?.meta);

      memory[lexId] = next;
      resultsByKey.set(key || lexId, { record: next, transition });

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
      const keys = Object.keys(history).sort();
      while (keys.length > 90) {
        delete history[keys.shift()];
      }
      writeJson(STORAGE_KEYS.history, history);
    }

    return { resultsByKey, counters };
  },

  /**
   * Re-evaluate a single word from its pre-commit snapshot (post-commit grade correction).
   */
  regradeWordFromSnapshot(bookId, bookTitle, item, grade, baseSnapshot, now = Date.now()) {
    const memory = this.getAllMemory();
    const lexId = resolveLexId(item);
    const { next, transition } = evaluateWordReview(baseSnapshot, grade, now);
    next.lexId = lexId;
    next.books = mergeBookAppearance(baseSnapshot?.books || memory[lexId]?.books, bookId, bookTitle, item);
    next.meta = buildWordMeta(bookId, bookTitle, { ...item, lexId }, baseSnapshot?.meta || memory[lexId]?.meta);
    memory[lexId] = next;
    this.saveAllMemory(memory);
    recordTodayTierSnapshot(memory, now);
    return { record: next, transition };
  },

  demoteWordToRed(lexId, now = Date.now()) {
    const memory = this.getAllMemory();
    const prev = memory[lexId];
    if (!prev) return null;
    const { next } = evaluateWordReview(prev, 'again', now);
    next.lexId = lexId;
    next.books = prev.books || {};
    next.meta = prev.meta;
    memory[lexId] = next;
    this.saveAllMemory(memory);
    recordTodayTierSnapshot(memory, now);
    return next;
  },

  resetWordMemory(lexId) {
    const memory = this.getAllMemory();
    if (memory[lexId]) {
      delete memory[lexId];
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
  // Mistake helpers (backed by global Red tier)
  // ==========================================

  getMistakeList(bookId = null) {
    const reds = this.getMemoryList({ bookId, tier: 'red' });
    reds.sort((a, b) => (b.lastReviewAt || 0) - (a.lastReviewAt || 0));
    return reds.map((rec) => ({
      ...rec.meta,
      lexId: rec.lexId,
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
  // Backup Export / Import (v1, v2 & v3 compatible)
  // ==========================================

  exportBackupJson() {
    const lexMemory = this.getAllMemory();
    return JSON.stringify(
      {
        app: 'BOBs-Dictation-Skill',
        schemaVersion: 3,
        exportedAt: new Date().toISOString(),
        settings: this.getSettings(),
        lexMemory,
        history: readJson(STORAGE_KEYS.history, {}),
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

    const lexMap = this.getAllMemory();
    let memChanged = false;

    if (parsed.lexMemory && typeof parsed.lexMemory === 'object') {
      // Schema v3: global lexId map
      for (const [lexId, rec] of Object.entries(parsed.lexMemory)) {
        if (!rec || !rec.tier) continue;
        mergeRecordIntoLexMap(lexMap, lexId, rec);
        memChanged = true;
      }
    } else if (parsed.memory && typeof parsed.memory === 'object') {
      // Schema v2: book-scoped map -> merge into global lexId map
      for (const [bid, words] of Object.entries(parsed.memory)) {
        if (!words || typeof words !== 'object') continue;
        for (const [wid, rec] of Object.entries(words)) {
          if (!rec || !rec.tier) continue;
          const metaItem = rec.meta || { id: wid, word: wid };
          const lexId = resolveLexId(metaItem);
          const candidate = {
            ...rec,
            lexId,
            books: mergeBookAppearance(rec.books, bid, metaItem.bookTitle || bid, { ...metaItem, id: wid }),
            meta: buildWordMeta(bid, metaItem.bookTitle || bid, { ...metaItem, id: wid, lexId }),
          };
          mergeRecordIntoLexMap(lexMap, lexId, candidate);
          memChanged = true;
        }
      }
    } else if (parsed.mistakes && typeof parsed.mistakes === 'object') {
      // Schema v1: legacy mistakes -> merge as Red into global lexId map
      for (const [bid, words] of Object.entries(parsed.mistakes)) {
        if (!words || typeof words !== 'object') continue;
        for (const [wid, entry] of Object.entries(words)) {
          if (!entry) continue;
          const lexId = resolveLexId(entry);
          const ts = entry.lastWrongAt || Date.now();
          const wrongCount = Math.max(1, entry.wrongCount || 1);
          const candidate = {
            lexId,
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
            books: mergeBookAppearance({}, bid, entry.bookTitle || bid, { ...entry, id: wid }),
            meta: buildWordMeta(bid, entry.bookTitle || bid, { ...entry, id: wid, lexId }),
          };
          mergeRecordIntoLexMap(lexMap, lexId, candidate);
          memChanged = true;
        }
      }
    }

    if (memChanged) {
      this.saveAllMemory(lexMap);
      recordTodayTierSnapshot(lexMap, Date.now());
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
    localStorage.removeItem(STORAGE_KEYS.memoryV2);
    localStorage.removeItem(STORAGE_KEYS.memory);
    localStorage.removeItem(STORAGE_KEYS.history);
    localStorage.removeItem(STORAGE_KEYS.stats);
    localStorage.removeItem(STORAGE_KEYS.settings);
    migratedAll = false;
  },
};
