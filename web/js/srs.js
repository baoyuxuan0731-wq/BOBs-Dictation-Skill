import { shuffleArray } from './config.js';

export const MS_PER_DAY = 86_400_000;
const FSRS_FACTOR = 19 / 81;
const FSRS_DECAY = -0.5;

export const TIERS = ['red', 'yellow', 'green', 'blue'];

export const TIER_META = {
  unseen: { label: '未听写', short: '未听', dot: '⚪', order: 0 },
  red: { label: '错词本', short: '红·错词', dot: '🔴', order: 1 },
  yellow: { label: '巩固中', short: '黄·巩固', dot: '🟡', order: 2 },
  green: { label: '已掌握', short: '绿·掌握', dot: '🟢', order: 3 },
  blue: { label: '真会了', short: '蓝·熟词', dot: '🔵', order: 4 },
};

export const LEECH_THRESHOLD = 3;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function getLocalDayKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function startOfLocalDay(ts = Date.now()) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function addLocalDays(ts, days) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + Math.round(days));
  return d.getTime();
}

export function daysBetweenLocal(fromTs, toTs) {
  if (!fromTs) return 0;
  return Math.round((startOfLocalDay(toTs) - startOfLocalDay(fromTs)) / MS_PER_DAY);
}

/**
 * FSRS-4.5 power-law forgetting curve:
 * R(t, S) = (1 + (19/81) * (t / S))^(-0.5), where R(S, S) === 0.90.
 */
export function computeRetrievability(elapsedDays, stability) {
  if (!stability || stability <= 0) return 0;
  const t = Math.max(0, elapsedDays);
  return Math.pow(1 + FSRS_FACTOR * (t / stability), FSRS_DECAY);
}

export function getWordRetrievability(rec, now = Date.now()) {
  if (!rec || rec.tier === 'unseen') return 0;
  if (rec.tier === 'red') return 0.15;
  const elapsedDays = Math.max(0, (now - (rec.lastReviewAt || now)) / MS_PER_DAY);
  return computeRetrievability(elapsedDays, rec.stability || 1);
}

/**
 * A word is due if:
 * - tier is 'red' (always ready for immediate/next remediation)
 * - local calendar day >= due calendar day
 */
export function isWordDue(rec, now = Date.now()) {
  if (!rec || rec.tier === 'unseen') return false;
  if (rec.tier === 'red') return true;
  if (!rec.nextDueAt) return true;
  return startOfLocalDay(now) >= startOfLocalDay(rec.nextDueAt);
}

export function isLeech(rec) {
  return Boolean(rec && (rec.lapses || 0) >= LEECH_THRESHOLD);
}

export function formatTierBadge(rec) {
  if (!rec || rec.tier === 'unseen') return '⚪ 未听';
  if (rec.tier === 'red') return '🔴 错词';
  if (rec.tier === 'yellow') return `🟡 巩固 ${rec.yellowStep || 1}/3`;
  if (rec.tier === 'green') return '🟢 已掌握';
  if (rec.tier === 'blue') return '🔵 真会了';
  return '⚪ 未听';
}

export function formatDueText(rec, now = Date.now()) {
  if (!rec || rec.tier === 'unseen') return '尚未听写';
  if (rec.tier === 'red') return '待立刻攻克';
  const diff = daysBetweenLocal(now, rec.nextDueAt || now);
  if (diff < 0) return `已超期 ${Math.abs(diff)} 天`;
  if (diff === 0) return '今日到期';
  if (diff === 1) return '明日到期';
  return `${diff} 天后复习`;
}

/**
 * FSRS DSR stability growth on clean recall ('good').
 * Captures the Spacing Effect: reviewing near R≈0.90 yields much stronger
 * memory consolidation than reviewing 5 minutes later (R≈1.0).
 */
function computeFsrsGoodStability(prevStability, difficulty, retrievability) {
  const s = Math.max(0.5, prevStability || 1);
  const d = clamp(difficulty || 5, 1, 10);
  const r = clamp(retrievability, 0.1, 0.999);
  const gain = 4.2 * (11 - d) * Math.pow(s, -0.2) * (Math.exp(0.9 * (1 - r)) - 1);
  const factor = clamp(1 + gain, 1.15, 3.8);
  return clamp(Number((s * factor).toFixed(2)), 1, 365);
}

/**
 * Evaluate a single dictation result for a word without mutating input.
 *
 * @param {object|null} prev - previous memory record or null (unseen)
 * @param {'good'|'hard'|'again'} grade - clean pass / hesitant (flagged) / wrong
 * @param {number} now - epoch ms
 * @returns {{ next: object, transition: object }}
 */
export function evaluateWordReview(prev, grade, now = Date.now()) {
  const todayKey = getLocalDayKey(now);
  const fromTier = prev?.tier || 'unseen';
  const fromYellowStep = prev?.yellowStep || 0;
  const elapsedDays = prev?.lastReviewAt ? Math.max(0, (now - prev.lastReviewAt) / MS_PER_DAY) : 0;
  const prevR = prev ? getWordRetrievability(prev, now) : 0;
  const dueNow = prev ? isWordDue(prev, now) : true;

  const base = {
    tier: fromTier === 'unseen' ? 'green' : fromTier,
    yellowStep: fromYellowStep,
    difficulty: prev?.difficulty ?? 5.0,
    stability: prev?.stability ?? 3.0,
    reps: (prev?.reps || 0) + 1,
    lapses: prev?.lapses || 0,
    streak: prev?.streak || 0,
    lastGrade: grade,
    lastReviewAt: now,
    nextDueAt: prev?.nextDueAt || now,
    lastPromotedDay: prev?.lastPromotedDay || '',
    meta: prev?.meta || null,
  };

  let promoted = false;
  let demoted = false;
  let earlyPractice = false;
  let intervalDays = 0;

  if (grade === 'again') {
    // Any mistake drops immediately to Red
    base.tier = 'red';
    base.yellowStep = 0;
    base.lapses += 1;
    base.streak = 0;
    base.difficulty = Number(clamp((prev?.difficulty ?? 5.5) + (fromTier === 'unseen' ? 1.3 : 1.0), 1, 10).toFixed(2));
    base.stability = 0.5;
    base.nextDueAt = now; // ready to drill immediately or next day
    intervalDays = 0;
    demoted = fromTier !== 'unseen' && fromTier !== 'red';
  } else if (grade === 'hard') {
    // Hesitant / flagged pass: no drop to red, but conservative scheduling
    base.streak = (prev?.streak || 0) + 1;
    base.difficulty = Number(clamp((prev?.difficulty ?? 5.2) + 0.35, 1, 10).toFixed(2));

    if (fromTier === 'unseen') {
      base.tier = 'yellow';
      base.yellowStep = 2;
      base.stability = 1.0;
      intervalDays = 1;
      base.nextDueAt = addLocalDays(now, intervalDays);
      base.lastPromotedDay = todayKey;
      promoted = true;
    } else if (fromTier === 'red') {
      // Hesitant on a mistake: stay red so it's reinforced again soon
      base.tier = 'red';
      base.yellowStep = 0;
      base.stability = 0.6;
      intervalDays = 0;
      base.nextDueAt = now;
    } else if (fromTier === 'yellow') {
      base.tier = 'yellow';
      base.yellowStep = fromYellowStep || 1;
      base.stability = clamp(Number(((prev?.stability || 1) * 0.9).toFixed(2)), 1, 4);
      intervalDays = Math.max(1, Math.round(base.stability));
      base.nextDueAt = addLocalDays(now, intervalDays);
    } else if (fromTier === 'green') {
      base.tier = 'green';
      base.yellowStep = 0;
      base.stability = clamp(Number(((prev?.stability || 3) * 0.75).toFixed(2)), 2, 10);
      intervalDays = Math.max(2, Math.round(base.stability));
      base.nextDueAt = addLocalDays(now, intervalDays);
    } else if (fromTier === 'blue') {
      // Hesitant on a blue word: gently re-verify as green in ~1 week
      base.tier = 'green';
      base.yellowStep = 0;
      base.stability = clamp(Number(((prev?.stability || 14) * 0.45).toFixed(2)), 5, 14);
      intervalDays = Math.max(5, Math.round(base.stability));
      base.nextDueAt = addLocalDays(now, intervalDays);
      demoted = true;
    }
  } else {
    // Clean pass ('good')
    base.streak = (prev?.streak || 0) + 1;
    // FSRS difficulty mean-reversion avoids SM-2 ease hell
    const prevD = prev?.difficulty ?? 5.0;
    base.difficulty = Number(clamp(prevD - 0.35 + 0.05 * (5.0 - prevD), 1, 10).toFixed(2));

    if (fromTier === 'unseen') {
      // Confirmed user preference A1: first-pass unseen -> Green (due in +3 days to earn Blue)
      base.tier = 'green';
      base.yellowStep = 0;
      base.stability = 3.0;
      intervalDays = 3;
      base.nextDueAt = addLocalDays(now, intervalDays);
      base.lastPromotedDay = todayKey;
      promoted = true;
    } else if (fromTier === 'red') {
      // 1st clean pass on a mistake -> Yellow 1/3, due tomorrow (+1d)
      base.tier = 'yellow';
      base.yellowStep = 1;
      base.stability = 1.0;
      intervalDays = 1;
      base.nextDueAt = addLocalDays(now, intervalDays);
      base.lastPromotedDay = todayKey;
      promoted = true;
    } else if (fromTier === 'yellow') {
      if (dueNow) {
        if ((fromYellowStep || 1) < 2) {
          // 2nd cross-day pass -> Yellow 2/3 (+3 days)
          base.tier = 'yellow';
          base.yellowStep = 2;
          base.stability = Math.max(3.0, computeFsrsGoodStability(prev.stability || 1, base.difficulty, prevR));
          intervalDays = Math.max(3, Math.round(base.stability));
          base.nextDueAt = addLocalDays(now, intervalDays);
          base.lastPromotedDay = todayKey;
          promoted = true;
        } else {
          // 3rd cross-day pass -> Green (+7 days)
          base.tier = 'green';
          base.yellowStep = 0;
          base.stability = Math.max(7.0, computeFsrsGoodStability(prev.stability || 3, base.difficulty, prevR));
          intervalDays = Math.max(7, Math.round(base.stability));
          base.nextDueAt = addLocalDays(now, intervalDays);
          base.lastPromotedDay = todayKey;
          promoted = true;
        }
      } else {
        // Same-day / early cramming: reinforce slightly without skipping cross-day ladder
        earlyPractice = true;
        base.tier = 'yellow';
        base.yellowStep = fromYellowStep || 1;
        base.stability = clamp(Number(((prev.stability || 1) * 1.1).toFixed(2)), 1, base.yellowStep === 1 ? 1.5 : 4.5);
        // Preserve original due date so cross-day cadence stays intact
        base.nextDueAt = prev.nextDueAt || addLocalDays(now, base.yellowStep === 1 ? 1 : 3);
        intervalDays = Math.max(1, daysBetweenLocal(now, base.nextDueAt));
      }
    } else if (fromTier === 'green') {
      if (dueNow) {
        // Crossed >=3 day forgetting window -> Blue ("truly mastered")
        base.tier = 'blue';
        base.yellowStep = 0;
        base.stability = Math.max(14.0, computeFsrsGoodStability(prev.stability || 4, base.difficulty, prevR));
        intervalDays = Math.max(14, Math.round(base.stability));
        base.nextDueAt = addLocalDays(now, intervalDays);
        base.lastPromotedDay = todayKey;
        promoted = true;
      } else {
        // Early practice before Green due date: mild boost, stay Green
        earlyPractice = true;
        base.tier = 'green';
        base.yellowStep = 0;
        base.stability = clamp(Number(((prev.stability || 3) * 1.1).toFixed(2)), 3, 12);
        base.nextDueAt = prev.nextDueAt || addLocalDays(now, 3);
        intervalDays = Math.max(1, daysBetweenLocal(now, base.nextDueAt));
      }
    } else if (fromTier === 'blue') {
      base.tier = 'blue';
      base.yellowStep = 0;
      if (dueNow) {
        base.stability = Math.max(
          (prev.stability || 14) * 1.35,
          computeFsrsGoodStability(prev.stability || 14, base.difficulty, prevR)
        );
        base.stability = clamp(Number(base.stability.toFixed(2)), 14, 365);
        intervalDays = Math.round(base.stability);
        base.nextDueAt = addLocalDays(now, intervalDays);
        base.lastPromotedDay = todayKey;
      } else {
        earlyPractice = true;
        base.stability = clamp(Number(((prev.stability || 14) * 1.08).toFixed(2)), 14, 365);
        base.nextDueAt = prev.nextDueAt || addLocalDays(now, Math.round(base.stability));
        intervalDays = Math.max(1, daysBetweenLocal(now, base.nextDueAt));
      }
    }
  }

  return {
    next: base,
    transition: {
      fromTier,
      fromYellowStep,
      toTier: base.tier,
      toYellowStep: base.yellowStep,
      grade,
      promoted,
      demoted,
      earlyPractice,
      intervalDays,
      elapsedDays: Number(elapsedDays.toFixed(2)),
    },
  };
}

export function formatTransitionPreview(transition) {
  const { fromTier, toTier, toYellowStep, grade, earlyPractice, intervalDays } = transition;
  if (grade === 'again') {
    return {
      text: fromTier === 'red' ? '保持 🔴 错词' : '→ 🔴 跌回错词',
      kind: 'red',
    };
  }
  if (earlyPractice) {
    if (toTier === 'yellow') {
      return { text: `提前巩固 · 保持黄 ${toYellowStep}/3（${intervalDays}天后可晋级）`, kind: 'muted' };
    }
    if (toTier === 'green') {
      return { text: `提前巩固 · 保持绿（${intervalDays}天后复查冲蓝）`, kind: 'muted' };
    }
    return { text: '提前巩固 · 保持 🔵 蓝', kind: 'muted' };
  }
  if (grade === 'hard') {
    if (fromTier === 'unseen') return { text: '犹豫 → 🟡 巩固 2/3（+1天）', kind: 'yellow' };
    if (fromTier === 'blue') return { text: `犹豫 → 🟢 复核（+${intervalDays}天）`, kind: 'green' };
    if (toTier === 'red') return { text: '犹豫 · 保持 🔴 错词', kind: 'red' };
    if (toTier === 'yellow') return { text: `犹豫 · 停留黄 ${toYellowStep}/3`, kind: 'yellow' };
    return { text: `犹豫 · 保持 🟢 绿（+${intervalDays}天）`, kind: 'green' };
  }
  // Clean pass ('good')
  if (fromTier === 'unseen' && toTier === 'green') {
    return { text: `⚪ → 🟢 已掌握（+${intervalDays}天冲蓝）`, kind: 'green' };
  }
  if (fromTier === 'red' && toTier === 'yellow') {
    return { text: `🔴 → 🟡 巩固 1/3（+1天）`, kind: 'yellow' };
  }
  if (fromTier === 'yellow' && toTier === 'yellow') {
    return { text: `🟡 1/3 → 🟡 2/3（+${intervalDays}天）`, kind: 'yellow' };
  }
  if (fromTier === 'yellow' && toTier === 'green') {
    return { text: `🟡 → 🟢 晋升绿词（+${intervalDays}天）`, kind: 'green' };
  }
  if (fromTier === 'green' && toTier === 'blue') {
    return { text: `🟢 → 🔵 晋升真会（+${intervalDays}天）`, kind: 'blue' };
  }
  if (fromTier === 'blue' && toTier === 'blue') {
    return { text: `🔵 稳固（+${intervalDays}天）`, kind: 'blue' };
  }
  return { text: `保持 ${TIER_META[toTier]?.dot || ''}`, kind: toTier };
}

/**
 * Compute urgency score for sorting words within each bucket.
 * Higher score = higher forgetting risk / more overdue.
 */
export function computeUrgencyScore(rec, now = Date.now()) {
  const r = getWordRetrievability(rec, now);
  const overdueDays = Math.max(0, daysBetweenLocal(rec.nextDueAt || now, now));
  const overdueBoost = Math.min(2.5, overdueDays / Math.max(1, rec.stability || 1));
  const leechBoost = isLeech(rec) ? 0.18 : 0;
  const lapseBoost = Math.min(0.4, (rec.lapses || 0) * 0.06);
  return Number(((1 - r) + overdueBoost + leechBoost + lapseBoost).toFixed(4));
}

/**
 * Summarize tier & due counts for any array of memory records, plus unseen count if totalWords given.
 */
export function summarizeRecords(records, { totalWords = null, now = Date.now() } = {}) {
  const counts = {
    unseen: 0,
    red: 0,
    yellow: 0,
    green: 0,
    blue: 0,
    dueRed: 0,
    dueYellow: 0,
    dueGreen: 0,
    dueBlue: 0,
    dueTotal: 0,
    leech: 0,
    tracked: 0,
  };

  for (const rec of records) {
    if (!rec || !TIER_META[rec.tier] || rec.tier === 'unseen') continue;
    counts[rec.tier] += 1;
    counts.tracked += 1;
    if (isLeech(rec)) counts.leech += 1;
    if (isWordDue(rec, now)) {
      counts.dueTotal += 1;
      if (rec.tier === 'red') counts.dueRed += 1;
      else if (rec.tier === 'yellow') counts.dueYellow += 1;
      else if (rec.tier === 'green') counts.dueGreen += 1;
      else if (rec.tier === 'blue') counts.dueBlue += 1;
    }
  }

  if (typeof totalWords === 'number' && totalWords >= 0) {
    counts.unseen = Math.max(0, totalWords - counts.tracked);
  }
  return counts;
}

/**
 * Build a scientifically balanced, interleaved Smart Review dictation queue.
 *
 * Four-bucket dynamic quota (for numeric targetCount, default 50):
 * - Red (mistakes): target ~30% (soft cap 40% to avoid morale burnout)
 * - Yellow (Ebbinghaus ladder): target ~30%
 * - Green (due -> earn Blue): target ~30%
 * - Blue (long-term retention spot-check): target ~10%
 * Unfilled slots spill over to remaining due words; if cramMode is enabled,
 * remaining slots pull lowest-retrievability not-yet-due words.
 */
export function buildSmartReviewQueue(records, { targetCount = 50, cramMode = false, now = Date.now(), shuffle = true } = {}) {
  const valid = records.filter((r) => r && TIERS.includes(r.tier));
  if (!valid.length) {
    return {
      selected: [],
      breakdown: { red: 0, yellow: 0, green: 0, blue: 0, dueCount: 0, cramCount: 0, totalAvailableDue: 0 },
    };
  }

  const byUrgencyDesc = (a, b) => {
    const diff = computeUrgencyScore(b, now) - computeUrgencyScore(a, now);
    if (Math.abs(diff) > 1e-4) return diff;
    return (a.lastReviewAt || 0) - (b.lastReviewAt || 0);
  };

  const due = { red: [], yellow: [], green: [], blue: [] };
  const early = { yellow: [], green: [], blue: [] };

  for (const rec of valid) {
    if (isWordDue(rec, now)) {
      due[rec.tier].push(rec);
    } else if (early[rec.tier]) {
      early[rec.tier].push(rec);
    }
  }

  for (const t of TIERS) due[t].sort(byUrgencyDesc);
  for (const t of ['yellow', 'green', 'blue']) early[t].sort(byUrgencyDesc);

  const totalAvailableDue = due.red.length + due.yellow.length + due.green.length + due.blue.length;

  let chosen = [];
  let duePicked = 0;
  let cramPicked = 0;

  if (targetCount === 'due') {
    chosen = [...due.red, ...due.yellow, ...due.green, ...due.blue];
    duePicked = chosen.length;
  } else {
    const N = Math.max(1, Number(targetCount) || 50);
    const taken = new Set();
    const keyOf = (r) => r.lexId || r.meta?.lexId || `${r.meta?.bookId || ''}::${r.meta?.id || ''}`;

    const takeFrom = (arr, limit, isCram = false) => {
      let count = 0;
      for (const r of arr) {
        if (count >= limit || chosen.length >= N) break;
        const k = keyOf(r);
        if (taken.has(k)) continue;
        taken.add(k);
        chosen.push(r);
        count += 1;
        if (isCram) cramPicked += 1;
        else duePicked += 1;
      }
      return count;
    };

    const redTarget = Math.round(N * 0.3);
    const yellowTarget = Math.round(N * 0.3);
    const greenTarget = Math.round(N * 0.3);
    const blueTarget = Math.max(1, N - redTarget - yellowTarget - greenTarget);

    // Stage 1: Base balanced quotas from due buckets
    takeFrom(due.red, redTarget, false);
    takeFrom(due.yellow, yellowTarget, false);
    takeFrom(due.green, greenTarget, false);
    takeFrom(due.blue, blueTarget, false);

    // Stage 2: Spillover among remaining DUE words (prioritize yellow -> green -> red up to soft cap -> blue -> remaining red)
    if (chosen.length < N) {
      const redSoftExtra = Math.max(0, Math.round(N * 0.4) - redTarget);
      takeFrom(due.yellow, N - chosen.length, false);
      takeFrom(due.green, N - chosen.length, false);
      takeFrom(due.red, redSoftExtra, false);
      takeFrom(due.blue, N - chosen.length, false);
      takeFrom(due.red, N - chosen.length, false);
    }

    // Stage 3: Cram mode pulls lowest-retrievability not-yet-due words if still below N
    if (cramMode && chosen.length < N) {
      takeFrom(early.yellow, N - chosen.length, true);
      takeFrom(early.green, N - chosen.length, true);
      takeFrom(early.blue, N - chosen.length, true);
    }
  }

  const breakdown = {
    red: chosen.filter((r) => r.tier === 'red').length,
    yellow: chosen.filter((r) => r.tier === 'yellow').length,
    green: chosen.filter((r) => r.tier === 'green').length,
    blue: chosen.filter((r) => r.tier === 'blue').length,
    dueCount: duePicked,
    cramCount: cramPicked,
    totalAvailableDue,
  };

  return {
    selected: shuffle ? shuffleArray(chosen) : chosen,
    breakdown,
  };
}
