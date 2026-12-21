import { DEFAULT_SETTINGS, STORAGE_KEYS, audioPoolRelPath, makeLexId, resolveLexId } from './config.js';
import {
  evaluateWordReview,
  getLocalDayKey,
  isLeech,
  isWordDue,
  summarizeRecords,
} from './srs.js';

const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const changeListeners = new Set();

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

// Runtime registry of loaded books' canonical lexIds & catalog metadata
const bookLexRegistry = new Map(); // bookId -> { title, lexIds: Set<string> }
const lexCatalog = new Map(); // lexId -> { byBook: Map<bookId, entry>, primary: entry }

function generateDeviceId() {
  try {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    return 'd-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return 'd-' + Math.random().toString(16).slice(2, 10);
  }
}

function readSyncMeta() {
  const raw = readJson(STORAGE_KEYS.syncMeta, null);
  if (raw && typeof raw === 'object' && raw.deviceId) {
    return raw;
  }
  const fresh = {
    deviceId: generateDeviceId(),
    settingsUpdatedAt: 0,
    dirty: false,
    lastSyncedAt: 0,
    lastRemoteUpdatedAt: '',
    lastRemoteHash: '',
  };
  writeJson(STORAGE_KEYS.syncMeta, fresh);
  return fresh;
}

function updateSyncMeta(partial) {
  const next = { ...readSyncMeta(), ...partial };
  writeJson(STORAGE_KEYS.syncMeta, next);
  return next;
}

function notifyChange(reason) {
  if (reason !== 'cloud_merge' && reason !== 'local_clear') {
    updateSyncMeta({ dirty: true });
  }
  for (const fn of changeListeners) {
    try {
      fn({ reason });
    } catch {
      // Ignore listener errors
    }
  }
}

function readTombstones() {
  const raw = readJson(STORAGE_KEYS.tombstones, {});
  return raw && typeof raw === 'object' ? raw : {};
}

function writeTombstones(map, now = Date.now()) {
  const pruned = {};
  for (const [lexId, ts] of Object.entries(map || {})) {
    const n = Number(ts) || 0;
    if (n > 0 && now - n <= TOMBSTONE_TTL_MS) {
      pruned[lexId] = n;
    }
  }
  writeJson(STORAGE_KEYS.tombstones, pruned);
  return pruned;
}

function clearTombstoneIfNewer(lexId, reviewTs) {
  const tombs = readTombstones();
  if (tombs[lexId] && reviewTs >= tombs[lexId]) {
    delete tombs[lexId];
    writeTombstones(tombs, reviewTs);
  }
}

function getDefaultAudioForLex(lexId) {
  if (!lexId) return {};
  return {
    us: audioPoolRelPath('us', lexId),
    uk: audioPoolRelPath('uk', lexId),
  };
}

function hydrateRecordFromCatalog(rec) {
  if (!rec || !rec.lexId) return false;
  const cat = lexCatalog.get(rec.lexId);
  if (!cat) return false;
  let changed = false;

  // Pick best catalog entry matching one of rec.books if available
  let chosen = cat.primary;
  for (const bid of Object.keys(rec.books || {})) {
    if (cat.byBook.has(bid)) {
      chosen = cat.byBook.get(bid);
      break;
    }
  }

  // Enrich rec.books entries where sectionId/wordId were stripped in compact cloud sync
  const books = { ...(rec.books || {}) };
  for (const [bid, entry] of cat.byBook.entries()) {
    if (books[bid] && (!books[bid].sectionId || !books[bid].wordId || books[bid].bookTitle === bid)) {
      books[bid] = {
        bookId: bid,
        bookTitle: entry.bookTitle,
        sectionId: entry.sectionId,
        sectionTitle: entry.sectionTitle,
        wordId: entry.wordId,
      };
      changed = true;
    }
  }
  if (changed) rec.books = books;

  // Enrich rec.meta if missing meaning / phonetics / audio / section info
  const meta = rec.meta || {};
  const needsMeta =
    !meta.meaning ||
    (!meta.phonetic_us && chosen.phonetic_us) ||
    (!meta.pos && chosen.pos) ||
    (!meta.sectionId && chosen.sectionId) ||
    !meta.audio ||
    !Object.keys(meta.audio).length;
  if (needsMeta) {
    rec.meta = buildWordMeta(chosen.bookId, chosen.bookTitle, chosen, meta);
    changed = true;
  }
  return changed;
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalStringify(v)}`);
  }
  return `{${parts.join(',')}}`;
}

function compactLexRecord(lexId, rec) {
  const bookIds = Object.keys(rec.books || {}).filter(
    (bid) => bid && !['smart_review', 'memory_drill', 'default'].includes(bid)
  );
  if (!bookIds.length && rec.meta?.bookId && !['smart_review', 'memory_drill', 'default'].includes(rec.meta.bookId)) {
    bookIds.push(rec.meta.bookId);
  }
  bookIds.sort();

  const out = {
    t: rec.tier,
    d: Number(rec.difficulty ?? 5.0),
    s: Number(rec.stability ?? 1.0),
    r: Number(rec.reps || 0),
    g: rec.lastGrade || 'good',
    lr: Number(rec.lastReviewAt || 0),
    nd: Number(rec.nextDueAt || 0),
  };
  if (rec.yellowStep) out.y = Number(rec.yellowStep);
  if (rec.lapses) out.l = Number(rec.lapses);
  if (rec.streak) out.k = Number(rec.streak);
  if (rec.lastPromotedDay) out.lp = String(rec.lastPromotedDay);
  if (bookIds.length) out.b = bookIds;
  const wordLabel = rec.meta?.word || lexId.replace(/^lex-/, '');
  if (wordLabel) out.w = wordLabel;
  return out;
}

function expandCompactLexRecord(lexId, c, existing = null) {
  const bookIds = Array.isArray(c.b) ? c.b : [];
  const books = { ...(existing?.books || {}) };
  const cat = lexCatalog.get(lexId);

  for (const bid of bookIds) {
    if (!bid) continue;
    if (cat?.byBook.has(bid)) {
      const entry = cat.byBook.get(bid);
      books[bid] = {
        bookId: bid,
        bookTitle: entry.bookTitle,
        sectionId: entry.sectionId,
        sectionTitle: entry.sectionTitle,
        wordId: entry.wordId,
      };
    } else if (!books[bid]) {
      books[bid] = {
        bookId: bid,
        bookTitle: bid,
        sectionId: '',
        sectionTitle: '',
        wordId: '',
      };
    }
  }

  let meta = existing?.meta ? { ...existing.meta, lexId } : null;
  if (!meta) {
    const wordText = c.w || lexId.replace(/^lex-/, '');
    const primaryBid = bookIds[0] || '';
    const catEntry = (primaryBid && cat?.byBook.get(primaryBid)) || cat?.primary || null;
    if (catEntry) {
      meta = buildWordMeta(catEntry.bookId, catEntry.bookTitle, catEntry);
    } else {
      meta = buildWordMeta(primaryBid, primaryBid, {
        lexId,
        id: lexId,
        wordId: lexId,
        word: wordText,
        tts_text: wordText,
        audio: getDefaultAudioForLex(lexId),
      });
    }
  }

  const rec = {
    lexId,
    tier: c.t,
    yellowStep: Number(c.y || 0),
    difficulty: Number(c.d ?? 5.0),
    stability: Number(c.s ?? 1.0),
    reps: Number(c.r || 0),
    lapses: Number(c.l || 0),
    streak: Number(c.k || 0),
    lastGrade: c.g || 'good',
    lastReviewAt: Number(c.lr || 0),
    nextDueAt: Number(c.nd || 0),
    lastPromotedDay: c.lp ? String(c.lp) : '',
    books,
    meta,
  };
  hydrateRecordFromCatalog(rec);
  return rec;
}

function mergeDayHistoryEntry(prev, incoming) {
  if (!prev) return { ...incoming };
  if (!incoming) return { ...prev };

  const mergedDevices = { ...(prev.devices || {}) };
  let hasDevices = Object.keys(mergedDevices).length > 0;
  for (const [devId, dStats] of Object.entries(incoming.devices || {})) {
    hasDevices = true;
    const oldD = mergedDevices[devId] || { reviewed: 0, right: 0, promoted: 0 };
    mergedDevices[devId] = {
      reviewed: Math.max(oldD.reviewed || 0, dStats?.reviewed || 0),
      right: Math.max(oldD.right || 0, dStats?.right || 0),
      promoted: Math.max(oldD.promoted || 0, dStats?.promoted || 0),
    };
  }

  let reviewed = Math.max(prev.reviewed || 0, incoming.reviewed || 0);
  let right = Math.max(prev.right || 0, incoming.right || 0);
  let promoted = Math.max(prev.promoted || 0, incoming.promoted || 0);

  if (hasDevices) {
    let sumRev = 0;
    let sumRight = 0;
    let sumProm = 0;
    for (const dStats of Object.values(mergedDevices)) {
      sumRev += dStats.reviewed || 0;
      sumRight += dStats.right || 0;
      sumProm += dStats.promoted || 0;
    }
    reviewed = Math.max(reviewed, sumRev);
    right = Math.max(right, sumRight);
    promoted = Math.max(promoted, sumProm);
  }

  const out = {
    reviewed,
    right,
    promoted,
  };
  if (hasDevices) out.devices = mergedDevices;
  if (incoming.tiers || prev.tiers) {
    // Prefer snapshot with larger tracked total, or incoming if equal
    const sumObj = (o) => (o ? (o.red || 0) + (o.yellow || 0) + (o.green || 0) + (o.blue || 0) : 0);
    out.tiers = sumObj(incoming.tiers) >= sumObj(prev.tiers) ? (incoming.tiers || prev.tiers) : prev.tiers;
  }
  if (incoming.byBook || prev.byBook) {
    out.byBook = { ...(prev.byBook || {}), ...(incoming.byBook || {}) };
  }
  return out;
}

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
  subscribe(listener) {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  },

  getSyncMeta() {
    return readSyncMeta();
  },

  updateSyncMeta(partial) {
    return updateSyncMeta(partial);
  },

  getSettings() {
    const saved = readJson(STORAGE_KEYS.settings, {});
    return { ...DEFAULT_SETTINGS, ...saved };
  },

  saveSettings(partial, { notify = true, updatedAt = Date.now() } = {}) {
    const next = { ...this.getSettings(), ...partial };
    writeJson(STORAGE_KEYS.settings, next);
    updateSyncMeta({ settingsUpdatedAt: updatedAt });
    if (notify) notifyChange('settings');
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
   * Register a loaded book's full set of lexIds & word metadata so cross-book mastery bars
   * and lean cloud-synced records immediately hydrate full phonetics, meanings, and audio.
   */
  registerBookLexicon(book) {
    if (!book?.id) return;
    const lexIds = new Set();
    const bookTitle = book.title || book.id;

    for (const sec of book.sections || []) {
      const sectionId = sec.id || '';
      const sectionTitle = sec.title || '';
      for (const w of sec.words || []) {
        const lid = resolveLexId(w);
        lexIds.add(lid);
        const entry = {
          lexId: lid,
          bookId: book.id,
          bookTitle,
          sectionId,
          sectionTitle,
          id: w.id || lid,
          wordId: w.id || lid,
          word: w.word || '',
          tts_text: w.tts_text || w.word || '',
          phonetic_us: w.phonetic_us || '',
          phonetic_uk: w.phonetic_uk || '',
          pos: w.pos || '',
          meaning: w.meaning || '',
          note: w.note || '',
          audio: w.audio || getDefaultAudioForLex(lid),
        };
        let cat = lexCatalog.get(lid);
        if (!cat) {
          cat = { byBook: new Map(), primary: entry };
          lexCatalog.set(lid, cat);
        }
        cat.byBook.set(book.id, entry);
      }
    }
    bookLexRegistry.set(book.id, { title: bookTitle, lexIds });

    // Locally hydrate any lean cloud-synced records belonging to this book
    const memory = this.getAllMemory();
    let hydratedAny = false;
    for (const lid of lexIds) {
      if (memory[lid] && hydrateRecordFromCatalog(memory[lid])) {
        hydratedAny = true;
      }
    }
    if (hydratedAny) {
      this.saveAllMemory(memory);
    }
  },

  /**
   * Return bookIds referenced in memory whose word metadata hasn't been hydrated yet.
   */
  getUnhydratedBookIds() {
    const memory = this.getAllMemory();
    const needed = new Set();
    for (const rec of Object.values(memory)) {
      if (!rec || !rec.tier) continue;
      const missingMeta = !rec.meta?.meaning || !rec.meta?.sectionId;
      for (const bid of Object.keys(rec.books || {})) {
        if (!bid || bookLexRegistry.has(bid)) continue;
        if (missingMeta || !rec.books[bid]?.sectionId) {
          needed.add(bid);
        }
      }
    }
    return Array.from(needed);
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
      clearTombstoneIfNewer(lexId, now);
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
      const devId = readSyncMeta().deviceId;
      const devices = { ...(prevDay.devices || {}) };
      const prevDev = devices[devId] || { reviewed: 0, right: 0, promoted: 0 };
      devices[devId] = {
        reviewed: prevDev.reviewed + counters.total,
        right: prevDev.right + counters.right,
        promoted: prevDev.promoted + promotedCount,
      };
      history[dayKey] = {
        ...prevDay,
        reviewed: prevDay.reviewed + counters.total,
        right: prevDay.right + counters.right,
        promoted: prevDay.promoted + promotedCount,
        devices,
      };
      const keys = Object.keys(history).sort();
      while (keys.length > 90) {
        delete history[keys.shift()];
      }
      writeJson(STORAGE_KEYS.history, history);
    }

    notifyChange('commit_session');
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
    clearTombstoneIfNewer(lexId, now);
    this.saveAllMemory(memory);
    recordTodayTierSnapshot(memory, now);
    notifyChange('regrade_word');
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
    clearTombstoneIfNewer(lexId, now);
    this.saveAllMemory(memory);
    recordTodayTierSnapshot(memory, now);
    notifyChange('demote_word');
    return next;
  },

  resetWordMemory(lexId, now = Date.now()) {
    const memory = this.getAllMemory();
    if (memory[lexId]) {
      delete memory[lexId];
      this.saveAllMemory(memory);
      const tombs = readTombstones();
      tombs[lexId] = Math.max(tombs[lexId] || 0, now);
      writeTombstones(tombs, now);
      recordTodayTierSnapshot(memory, now);
      notifyChange('reset_word');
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
    notifyChange('section_stats');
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
    notifyChange('section_stats');
  },

  // ==========================================
  // Lean Cloud Sync Snapshot (schemaVersion: 4)
  // ==========================================

  exportCloudPayload() {
    const lexMemory = this.getAllMemory();
    const compactLex = {};
    for (const lexId of Object.keys(lexMemory).sort()) {
      const rec = lexMemory[lexId];
      if (!rec || !rec.tier) continue;
      compactLex[lexId] = compactLexRecord(lexId, rec);
    }

    const syncMeta = readSyncMeta();
    const tombstones = writeTombstones(readTombstones(), Date.now());

    return {
      app: 'BOBs-Dictation-Skill',
      schemaVersion: 4,
      format: 'cloud-compact',
      updatedAt: new Date().toISOString(),
      settingsUpdatedAt: syncMeta.settingsUpdatedAt || 0,
      settings: this.getSettings(),
      lex: compactLex,
      tombstones,
      history: readJson(STORAGE_KEYS.history, {}),
      stats: this.getStats(),
    };
  },

  /**
   * Canonical content string (excluding volatile updatedAt) for exact change detection.
   */
  getCloudContentCanonical(payload = null) {
    const obj = payload || this.exportCloudPayload();
    const { updatedAt, exportedAt, ...stable } = obj;
    return canonicalStringify(stable);
  },

  /**
   * Bidirectional conflict-free merge of a cloud snapshot (v4 compact, or v3/v2/v1 fallback)
   * into local state. Returns { changedLocal, needsPush, mergedPayload }.
   */
  mergeCloudSnapshot(remoteObj, { now = Date.now() } = {}) {
    if (!remoteObj || typeof remoteObj !== 'object') {
      throw new Error('云端数据格式不正确');
    }

    const beforeLocalCanonical = this.getCloudContentCanonical();
    const remoteCanonical = this.getCloudContentCanonical(remoteObj);

    // 1. Settings: Last-Write-Wins by settingsUpdatedAt
    const localMeta = readSyncMeta();
    const remoteSettingsAt = Number(remoteObj.settingsUpdatedAt || 0);
    if (
      remoteObj.settings &&
      typeof remoteObj.settings === 'object' &&
      remoteSettingsAt > (localMeta.settingsUpdatedAt || 0)
    ) {
      this.saveSettings(remoteObj.settings, { notify: false, updatedAt: remoteSettingsAt });
    }

    // 2. Merge tombstones (max deletedAt per lexId)
    const tombs = readTombstones();
    if (remoteObj.tombstones && typeof remoteObj.tombstones === 'object') {
      for (const [lexId, ts] of Object.entries(remoteObj.tombstones)) {
        const n = Number(ts) || 0;
        if (n > (tombs[lexId] || 0)) {
          tombs[lexId] = n;
        }
      }
    }

    // 3. Merge lexicon memory (v4 compact 'lex', or v3 'lexMemory')
    const lexMap = this.getAllMemory();
    let memTouched = false;

    if (remoteObj.lex && typeof remoteObj.lex === 'object') {
      for (const [lexId, compact] of Object.entries(remoteObj.lex)) {
        if (!compact || !compact.t) continue;
        const expanded = expandCompactLexRecord(lexId, compact, lexMap[lexId] || null);
        mergeRecordIntoLexMap(lexMap, lexId, expanded);
        memTouched = true;
      }
    } else if (remoteObj.lexMemory && typeof remoteObj.lexMemory === 'object') {
      for (const [lexId, rec] of Object.entries(remoteObj.lexMemory)) {
        if (!rec || !rec.tier) continue;
        mergeRecordIntoLexMap(lexMap, lexId, rec);
        memTouched = true;
      }
    }

    // 4. Reconcile tombstones vs lexMap
    for (const [lexId, deletedAt] of Object.entries(tombs)) {
      const rec = lexMap[lexId];
      if (!rec) continue;
      if ((rec.lastReviewAt || 0) <= deletedAt) {
        delete lexMap[lexId];
        memTouched = true;
      } else {
        // Reviewed again strictly after deletion -> clear obsolete tombstone
        delete tombs[lexId];
      }
    }

    writeTombstones(tombs, now);
    if (memTouched || Object.keys(tombs).length > 0) {
      this.saveAllMemory(lexMap);
    }

    // 5. Merge daily history (per-device additive + idempotent max)
    if (remoteObj.history && typeof remoteObj.history === 'object') {
      const current = readJson(STORAGE_KEYS.history, {});
      for (const [dayKey, h] of Object.entries(remoteObj.history)) {
        if (!h || typeof h !== 'object') continue;
        current[dayKey] = mergeDayHistoryEntry(current[dayKey], h);
      }
      const keys = Object.keys(current).sort();
      while (keys.length > 90) {
        delete current[keys.shift()];
      }
      writeJson(STORAGE_KEYS.history, current);
    }

    // Keep today's tier snapshot consistent ONLY if today already has a history entry
    const todayKey = getLocalDayKey(now);
    const curHistAfter = readJson(STORAGE_KEYS.history, {});
    if (curHistAfter[todayKey] && Object.keys(lexMap).length > 0) {
      recordTodayTierSnapshot(lexMap, now);
    }

    // 6. Merge section practice stats
    if (remoteObj.stats && typeof remoteObj.stats === 'object') {
      const current = this.getStats();
      for (const [bid, secs] of Object.entries(remoteObj.stats)) {
        if (!current[bid]) current[bid] = {};
        for (const [sid, st] of Object.entries(secs || {})) {
          if (!st || typeof st !== 'object') continue;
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

    const mergedPayload = this.exportCloudPayload();
    const afterLocalCanonical = this.getCloudContentCanonical(mergedPayload);
    const changedLocal = afterLocalCanonical !== beforeLocalCanonical;
    const needsPush = afterLocalCanonical !== remoteCanonical;

    if (changedLocal) {
      notifyChange('cloud_merge');
    }

    return {
      changedLocal,
      needsPush,
      mergedPayload,
      mergedCanonical: afterLocalCanonical,
    };
  },

  // ==========================================
  // Backup Export / Import (v1, v2, v3 & v4 compatible)
  // ==========================================

  exportBackupJson() {
    const lexMemory = this.getAllMemory();
    return JSON.stringify(
      {
        app: 'BOBs-Dictation-Skill',
        schemaVersion: 3,
        exportedAt: new Date().toISOString(),
        settingsUpdatedAt: readSyncMeta().settingsUpdatedAt || 0,
        settings: this.getSettings(),
        lexMemory,
        tombstones: writeTombstones(readTombstones(), Date.now()),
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

    // If v4 compact cloud payload or v3 with tombstones, reuse full merge logic + notify
    if (parsed.lex && typeof parsed.lex === 'object') {
      this.mergeCloudSnapshot(parsed);
      notifyChange('import_backup');
      return;
    }

    if (parsed.settings && typeof parsed.settings === 'object') {
      this.saveSettings(parsed.settings, { notify: false, updatedAt: parsed.settingsUpdatedAt || Date.now() });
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
        if (!h || typeof h !== 'object') continue;
        current[dayKey] = mergeDayHistoryEntry(current[dayKey], h);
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

    notifyChange('import_backup');
  },

  clearAll() {
    localStorage.removeItem(STORAGE_KEYS.mistakes);
    localStorage.removeItem(STORAGE_KEYS.memoryV2);
    localStorage.removeItem(STORAGE_KEYS.memory);
    localStorage.removeItem(STORAGE_KEYS.history);
    localStorage.removeItem(STORAGE_KEYS.stats);
    localStorage.removeItem(STORAGE_KEYS.settings);
    localStorage.removeItem(STORAGE_KEYS.tombstones);
    updateSyncMeta({ settingsUpdatedAt: 0, dirty: false });
    migratedAll = false;
    notifyChange('local_clear');
  },
};
