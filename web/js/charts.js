import {
  MS_PER_DAY,
  addLocalDays,
  computeRetrievability,
  daysBetweenLocal,
  getLocalDayKey,
  getWordRetrievability,
  isWordDue,
} from './srs.js';

const TIER_COLORS = {
  red: 'var(--tier-red)',
  yellow: 'var(--tier-yellow)',
  green: 'var(--tier-green)',
  blue: 'var(--tier-blue)',
};

const TIER_LABELS = {
  red: '红·错词',
  yellow: '黄·巩固',
  green: '绿·掌握',
  blue: '蓝·真会',
};

const DEFAULT_STABILITY = {
  red: 0.5,
  yellow: 2.2,
  green: 5.5,
  blue: 24.0,
};

function formatShortDate(ts) {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function niceCeil(maxVal, minCeiling = 5) {
  const v = Math.max(minCeiling, maxVal || 0);
  if (v <= 5) return 5;
  if (v <= 10) return 10;
  if (v <= 20) return 20;
  const step = v <= 50 ? 10 : v <= 150 ? 25 : 50;
  return Math.ceil(v / step) * step;
}

function buildSmoothPath(points) {
  if (!points.length) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const loY = Math.min(p1.y, p2.y);
    const hiY = Math.max(p1.y, p2.y);
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = Math.max(loY, Math.min(hiY, p1.y + (p2.y - p0.y) / 6));
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = Math.max(loY, Math.min(hiY, p2.y - (p3.y - p1.y) / 6));
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

// =====================================================================
// Chart 1: Upcoming 14-Day Due Forecast (Stacked Bar by Color Tier)
// =====================================================================

export function buildForecastData(records, { days = 14, now = Date.now() } = {}) {
  const buckets = [];
  for (let i = 0; i < days; i += 1) {
    const ts = addLocalDays(now, i);
    buckets.push({
      dayOffset: i,
      dayKey: getLocalDayKey(ts),
      dateLabel: formatShortDate(ts),
      axisLabel: i === 0 ? '今天' : i === 1 ? '明天' : `+${i}天`,
      red: 0,
      yellow: 0,
      green: 0,
      blue: 0,
      total: 0,
    });
  }

  let beyondCount = 0;
  for (const rec of records || []) {
    if (!rec || !TIER_COLORS[rec.tier]) continue;
    let offset = 0;
    if (rec.tier === 'red' || isWordDue(rec, now)) {
      offset = 0;
    } else {
      offset = Math.max(0, daysBetweenLocal(now, rec.nextDueAt || now));
    }
    if (offset >= days) {
      beyondCount += 1;
      continue;
    }
    buckets[offset][rec.tier] += 1;
    buckets[offset].total += 1;
  }

  const maxDayTotal = buckets.reduce((m, b) => Math.max(m, b.total), 0);
  const peakBucket = buckets.reduce((best, b) => (b.total > best.total ? b : best), buckets[0]);
  const next7Total = buckets.slice(0, 7).reduce((s, b) => s + b.total, 0);

  return { buckets, maxDayTotal, peakBucket, next7Total, beyondCount };
}

export function renderForecastChart(records, { selectedDay = 0, now = Date.now() } = {}) {
  const { buckets, maxDayTotal, peakBucket, next7Total, beyondCount } = buildForecastData(records, { days: 14, now });
  const activeIdx = Math.max(0, Math.min(buckets.length - 1, selectedDay));
  const active = buckets[activeIdx];

  const W = 680;
  const H = 250;
  const pad = { top: 26, right: 16, bottom: 44, left: 36 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const yMax = niceCeil(maxDayTotal, 5);
  const yTicks = 4;

  const colW = plotW / buckets.length;
  const barW = Math.min(26, Math.max(12, colW * 0.56));
  const toY = (val) => pad.top + plotH - (val / yMax) * plotH;

  let gridHtml = '';
  for (let t = 0; t <= yTicks; t += 1) {
    const val = Math.round((yMax / yTicks) * t);
    const y = toY(val);
    gridHtml += `
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" class="chart-grid-line ${t === 0 ? 'baseline' : ''}" />
      <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="chart-axis-text">${val}</text>
    `;
  }

  let barsHtml = '';
  const stackOrder = ['red', 'yellow', 'green', 'blue'];

  buckets.forEach((b, i) => {
    const cx = pad.left + i * colW + colW / 2;
    const x = cx - barW / 2;
    const isSel = i === activeIdx;
    const isToday = i === 0;

    let acc = 0;
    let segsHtml = '';
    for (const tier of stackOrder) {
      const cnt = b[tier];
      if (!cnt) continue;
      const yBottom = toY(acc);
      acc += cnt;
      const yTop = toY(acc);
      const segH = Math.max(2, yBottom - yTop);
      segsHtml += `
        <rect
          x="${x.toFixed(1)}"
          y="${yTop.toFixed(1)}"
          width="${barW.toFixed(1)}"
          height="${segH.toFixed(1)}"
          rx="3"
          fill="${TIER_COLORS[tier]}"
          opacity="${isSel ? '1' : '0.88'}"
        />
      `;
    }

    const topLabelY = Math.max(pad.top - 6, toY(b.total) - 6);
    const showDateSub = i === 0 || i === 1 || i === 3 || i === 7 || i === 13 || isSel;

    barsHtml += `
      <g class="chart-hit-col ${isSel ? 'selected' : ''}" data-chart-day="${i}" role="button" tabindex="0" aria-label="${b.axisLabel} 到期 ${b.total} 词">
        <rect
          x="${(pad.left + i * colW + 2).toFixed(1)}"
          y="${pad.top - 4}"
          width="${(colW - 4).toFixed(1)}"
          height="${plotH + 6}"
          rx="8"
          class="chart-col-bg ${isToday ? 'today' : ''} ${isSel ? 'active' : ''}"
        />
        ${b.total === 0 ? `<rect x="${x.toFixed(1)}" y="${(pad.top + plotH - 3).toFixed(1)}" width="${barW.toFixed(1)}" height="3" rx="1.5" fill="var(--border-strong)" opacity="0.55" />` : segsHtml}
        ${b.total > 0 ? `<text x="${cx.toFixed(1)}" y="${topLabelY.toFixed(1)}" text-anchor="middle" class="chart-bar-val ${isSel ? 'active' : ''}">${b.total}</text>` : ''}
        <text x="${cx.toFixed(1)}" y="${H - 22}" text-anchor="middle" class="chart-axis-text ${isSel || isToday ? 'strong' : ''}">${b.axisLabel}</text>
        ${showDateSub ? `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" class="chart-axis-sub">${b.dateLabel}</text>` : ''}
      </g>
    `;
  });

  const readoutHtml = `
    <div class="chart-readout">
      <div class="chart-readout-main">
        <strong>${active.axisLabel}（${active.dateLabel}）</strong>
        <span>预计到期 <b>${active.total}</b> 词</span>
      </div>
      <div class="chart-readout-pills">
        <span class="legend-dot red"><i></i>红 ${active.red}</span>
        <span class="legend-dot yellow"><i></i>黄 ${active.yellow}</span>
        <span class="legend-dot green"><i></i>绿 ${active.green}</span>
        <span class="legend-dot blue"><i></i>蓝 ${active.blue}</span>
      </div>
    </div>
  `;

  const footerHtml = `
    <div class="chart-kpi-strip">
      <span>未来 7 天共到期 <strong>${next7Total}</strong> 词</span>
      <span>峰值在 <strong>${peakBucket.axisLabel}</strong>（${peakBucket.total} 词）</span>
      ${beyondCount > 0 ? `<span>14 天以后到期 <strong>${beyondCount}</strong> 词（已稳定）</span>` : ''}
    </div>
  `;

  return `
    ${readoutHtml}
    <div class="chart-svg-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="未来 14 天各色单词到期预测柱状图">
        ${gridHtml}
        ${barsHtml}
      </svg>
    </div>
    ${footerHtml}
  `;
}

// =====================================================================
// Chart 2: Ebbinghaus x FSRS Forgetting Curves (X-axis: 0..30 Days)
// =====================================================================

export function buildForgettingCurvesData(records, { now = Date.now() } = {}) {
  const byTier = { red: [], yellow: [], green: [], blue: [] };
  for (const rec of records || []) {
    if (rec && byTier[rec.tier]) byTier[rec.tier].push(rec);
  }

  const curves = {};
  for (const tier of ['red', 'yellow', 'green', 'blue']) {
    const list = byTier[tier];
    const hasReal = list.length > 0;
    const avgS = hasReal
      ? list.reduce((sum, r) => sum + Math.max(0.4, r.stability || DEFAULT_STABILITY[tier]), 0) / list.length
      : DEFAULT_STABILITY[tier];
    curves[tier] = {
      tier,
      count: list.length,
      hasReal,
      stability: Number(avgS.toFixed(2)),
    };
  }

  // Real word scatter points placed at (elapsedDays clamped to 30, current R(t))
  const dots = [];
  for (const rec of records || []) {
    if (!rec || !TIER_COLORS[rec.tier]) continue;
    const elapsed = Math.min(30, Math.max(0, (now - (rec.lastReviewAt || now)) / MS_PER_DAY));
    const r = getWordRetrievability(rec, now);
    dots.push({
      tier: rec.tier,
      word: rec.meta?.word || rec.wordId || '',
      day: Number(elapsed.toFixed(2)),
      ret: r,
    });
  }

  return { curves, dots: dots.slice(0, 120) };
}

export function renderForgettingChart(records, { inspectDay = 3, now = Date.now() } = {}) {
  const { curves, dots } = buildForgettingCurvesData(records, { now });
  const maxDay = 30;
  const activeDay = Math.max(0, Math.min(maxDay, Number(inspectDay) || 0));

  const W = 680;
  const H = 258;
  const pad = { top: 22, right: 20, bottom: 42, left: 42 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const toX = (d) => pad.left + (d / maxDay) * plotW;
  const toY = (r) => pad.top + plotH - Math.max(0, Math.min(1, r)) * plotH;

  // Grid lines (Y: 0%, 25%, 50%, 75%, 90%, 100%)
  let gridHtml = '';
  for (const pct of [0, 25, 50, 75, 100]) {
    const y = toY(pct / 100);
    gridHtml += `
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" class="chart-grid-line ${pct === 0 ? 'baseline' : ''}" />
      <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="chart-axis-text">${pct}%</text>
    `;
  }

  // X ticks at Ebbinghaus milestones
  const xTicks = [0, 1, 3, 7, 14, 21, 30];
  for (const d of xTicks) {
    const x = toX(d);
    gridHtml += `
      <line x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${pad.top + plotH}" class="chart-grid-v" />
      <text x="${x.toFixed(1)}" y="${H - 18}" text-anchor="middle" class="chart-axis-text ${d === activeDay ? 'strong' : ''}">${d === 0 ? '0天' : `${d}天`}</text>
    `;
  }

  // 90% golden review line
  const y90 = toY(0.9);
  const thresholdHtml = `
    <line x1="${pad.left}" y1="${y90.toFixed(1)}" x2="${W - pad.right}" y2="${y90.toFixed(1)}" class="chart-threshold-line" />
    <text x="${W - pad.right - 4}" y="${(y90 - 5).toFixed(1)}" text-anchor="end" class="chart-threshold-label">90% 最佳复习临界线</text>
  `;

  // Smooth FSRS curves for all 4 tiers
  const sampleDays = [0, 0.25, 0.5, 1, 1.5, 2, 3, 4, 5, 7, 10, 14, 18, 22, 26, 30];
  let curvesHtml = '';
  const tierOrder = ['red', 'yellow', 'green', 'blue'];

  for (const tier of tierOrder) {
    const c = curves[tier];
    const pts = sampleDays.map((d) => ({
      x: toX(d),
      y: toY(computeRetrievability(d, c.stability)),
    }));
    const linePath = buildSmoothPath(pts);
    const areaPath = `${linePath} L ${toX(maxDay).toFixed(1)} ${(pad.top + plotH).toFixed(1)} L ${toX(0).toFixed(1)} ${(pad.top + plotH).toFixed(1)} Z`;

    const rAtActive = computeRetrievability(activeDay, c.stability);
    const cx = toX(activeDay);
    const cy = toY(rAtActive);

    curvesHtml += `
      <path d="${areaPath}" fill="${TIER_COLORS[tier]}" opacity="${c.hasReal ? '0.09' : '0.04'}" />
      <path
        d="${linePath}"
        fill="none"
        stroke="${TIER_COLORS[tier]}"
        stroke-width="${c.hasReal ? '2.8' : '2'}"
        stroke-dasharray="${c.hasReal ? 'none' : '5 4'}"
        stroke-linecap="round"
        opacity="${c.hasReal ? '0.96' : '0.55'}"
      />
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="var(--surface)" stroke="${TIER_COLORS[tier]}" stroke-width="2.5" />
    `;
  }

  // Real word scatter dots
  const dotsHtml = dots
    .map(
      (pt) => `
        <circle
          cx="${toX(pt.day).toFixed(1)}"
          cy="${toY(pt.ret).toFixed(1)}"
          r="3.2"
          fill="${TIER_COLORS[pt.tier]}"
          stroke="var(--surface)"
          stroke-width="1"
          opacity="0.82"
        ><title>${pt.word}（已过 ${pt.day} 天 · 记忆度 ${Math.round(pt.ret * 100)}%）</title></circle>
      `
    )
    .join('');

  // Vertical inspection cursor line
  const cursorX = toX(activeDay);
  const cursorHtml = `
    <line x1="${cursorX.toFixed(1)}" y1="${pad.top}" x2="${cursorX.toFixed(1)}" y2="${pad.top + plotH}" class="chart-cursor-line" />
  `;

  // Clickable milestone chips for effortless mobile day picking
  const dayChipsHtml = [0, 1, 3, 7, 14, 21, 30]
    .map(
      (d) => `
        <button type="button" class="chart-day-chip ${d === activeDay ? 'active' : ''}" data-curve-day="${d}">
          ${d === 0 ? '当天' : `第 ${d} 天`}
        </button>
      `
    )
    .join('');

  const pctAt = (tier) => Math.round(computeRetrievability(activeDay, curves[tier].stability) * 100);

  const readoutHtml = `
    <div class="chart-readout">
      <div class="chart-readout-main">
        <strong>间隔第 ${activeDay} 天 · 记忆留存率预测</strong>
        <span>${dots.length > 0 ? `图上圆点为你当前 ${dots.length} 个已学词的位置` : '实线=你的数据 · 虚线=FSRS 标准模型'}</span>
      </div>
      <div class="chart-readout-pills">
        <span class="legend-dot red"><i></i>红 ${pctAt('red')}%${curves.red.hasReal ? '' : '(参考)'}</span>
        <span class="legend-dot yellow"><i></i>黄 ${pctAt('yellow')}%${curves.yellow.hasReal ? '' : '(参考)'}</span>
        <span class="legend-dot green"><i></i>绿 ${pctAt('green')}%${curves.green.hasReal ? '' : '(参考)'}</span>
        <span class="legend-dot blue"><i></i>蓝 ${pctAt('blue')}%${curves.blue.hasReal ? '' : '(参考)'}</span>
      </div>
    </div>
  `;

  return `
    ${readoutHtml}
    <div class="chart-svg-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="艾宾浩斯与 FSRS 4 色遗忘曲线图">
        ${gridHtml}
        ${thresholdHtml}
        ${cursorHtml}
        ${curvesHtml}
        ${dotsHtml}
      </svg>
    </div>
    <div class="chart-day-picker">
      <span class="chart-picker-label">查看间隔天数：</span>
      <div class="chart-day-chips">${dayChipsHtml}</div>
    </div>
  `;
}

// =====================================================================
// Chart 3: Past 14-Day Study Activity & Mastery Growth (X-axis: Past 14 Days)
// =====================================================================

export function buildGrowthData(historyMap, records, { bookId = 'all', days = 14, now = Date.now() } = {}) {
  const series = [];
  let lastKnownTiers = { red: 0, yellow: 0, green: 0, blue: 0 };

  // Current real tier counts as fallback for today
  const liveTiers = { red: 0, yellow: 0, green: 0, blue: 0 };
  for (const r of Array.isArray(records) ? records : []) {
    if (r && liveTiers[r.tier] !== undefined) liveTiers[r.tier] += 1;
  }

  for (let i = days - 1; i >= 0; i -= 1) {
    const ts = addLocalDays(now, -i);
    const key = getLocalDayKey(ts);
    const h = historyMap?.[key] || null;
    const isToday = i === 0;

    let tiers = null;
    if (bookId && bookId !== 'all') {
      tiers = h?.byBook?.[bookId] || null;
    } else {
      tiers = h?.tiers || null;
    }

    if (tiers) {
      lastKnownTiers = { ...tiers };
    } else if (isToday && (liveTiers.red + liveTiers.yellow + liveTiers.green + liveTiers.blue > 0)) {
      lastKnownTiers = { ...liveTiers };
    }

    const reviewed = h?.reviewed || 0;
    const right = h?.right || 0;
    const wrong = Math.max(0, reviewed - right);
    const promoted = h?.promoted || 0;
    const accuracy = reviewed > 0 ? Math.round((right / reviewed) * 100) : null;

    series.push({
      idx: days - 1 - i,
      dayKey: key,
      dateLabel: formatShortDate(ts),
      axisLabel: isToday ? '今天' : i === 1 ? '昨天' : formatShortDate(ts),
      reviewed,
      right,
      wrong,
      promoted,
      accuracy,
      tiers: { ...lastKnownTiers },
      mastered: lastKnownTiers.green + lastKnownTiers.blue,
    });
  }

  const total14Reviewed = series.reduce((s, d) => s + d.reviewed, 0);
  const activeDays = series.filter((d) => d.reviewed > 0).length;
  const maxReviewed = series.reduce((m, d) => Math.max(m, d.reviewed), 0);
  const maxMastered = series.reduce((m, d) => Math.max(m, d.mastered), 0);

  return { series, total14Reviewed, activeDays, maxReviewed, maxMastered };
}

export function renderGrowthChart(historyMap, records, { bookId = 'all', selectedIdx = 13, now = Date.now() } = {}) {
  const { series, total14Reviewed, activeDays, maxReviewed, maxMastered } = buildGrowthData(historyMap, records, {
    bookId,
    days: 14,
    now,
  });

  const activeIdx = Math.max(0, Math.min(series.length - 1, selectedIdx));
  const active = series[activeIdx];

  const W = 680;
  const H = 250;
  const pad = { top: 26, right: 38, bottom: 42, left: 36 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const yLeftMax = niceCeil(Math.max(maxReviewed, maxMastered), 10);
  const colW = plotW / series.length;
  const barW = Math.min(22, Math.max(10, colW * 0.48));
  const toY = (val) => pad.top + plotH - (val / yLeftMax) * plotH;
  const toAccY = (pct) => pad.top + plotH - (pct / 100) * plotH;

  let gridHtml = '';
  for (let t = 0; t <= 4; t += 1) {
    const val = Math.round((yLeftMax / 4) * t);
    const y = toY(val);
    gridHtml += `
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" class="chart-grid-line ${t === 0 ? 'baseline' : ''}" />
      <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="chart-axis-text">${val}</text>
      <text x="${W - pad.right + 6}" y="${(y + 4).toFixed(1)}" text-anchor="start" class="chart-axis-sub">${t * 25}%</text>
    `;
  }

  let colsHtml = '';
  const masteredPts = [];
  const accPts = [];

  series.forEach((d, i) => {
    const cx = pad.left + i * colW + colW / 2;
    const x = cx - barW / 2;
    const isSel = i === activeIdx;
    const isToday = i === series.length - 1;

    masteredPts.push({ x: cx, y: toY(d.mastered) });
    if (d.accuracy !== null) {
      accPts.push({ x: cx, y: toAccY(d.accuracy), acc: d.accuracy, isSel });
    }

    const rightY = toY(d.right);
    const totalY = toY(d.reviewed);
    const rightH = Math.max(0, pad.top + plotH - rightY);
    const wrongH = Math.max(0, rightY - totalY);
    const showLabel = isToday || i === 0 || i === 4 || i === 9 || isSel;

    colsHtml += `
      <g class="chart-hit-col ${isSel ? 'selected' : ''}" data-growth-day="${i}" role="button" tabindex="0" aria-label="${d.dateLabel} 听写 ${d.reviewed} 词">
        <rect
          x="${(pad.left + i * colW + 2).toFixed(1)}"
          y="${pad.top - 4}"
          width="${(colW - 4).toFixed(1)}"
          height="${plotH + 6}"
          rx="8"
          class="chart-col-bg ${isToday ? 'today' : ''} ${isSel ? 'active' : ''}"
        />
        ${d.right > 0 ? `<rect x="${x.toFixed(1)}" y="${rightY.toFixed(1)}" width="${barW.toFixed(1)}" height="${rightH.toFixed(1)}" rx="3" fill="var(--tier-green)" opacity="${isSel ? '0.92' : '0.68'}" />` : ''}
        ${d.wrong > 0 ? `<rect x="${x.toFixed(1)}" y="${totalY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, wrongH).toFixed(1)}" rx="3" fill="var(--tier-red)" opacity="${isSel ? '0.95' : '0.78'}" />` : ''}
        ${d.reviewed > 0 ? `<text x="${cx.toFixed(1)}" y="${Math.max(pad.top - 6, totalY - 5).toFixed(1)}" text-anchor="middle" class="chart-bar-val ${isSel ? 'active' : ''}">${d.reviewed}</text>` : ''}
        ${showLabel ? `<text x="${cx.toFixed(1)}" y="${H - 18}" text-anchor="middle" class="chart-axis-text ${isSel || isToday ? 'strong' : ''}">${d.axisLabel}</text>` : ''}
      </g>
    `;
  });

  // Cumulative mastered (Green + Blue) smooth area & line
  const masteredPath = buildSmoothPath(masteredPts);
  const masteredArea = `${masteredPath} L ${masteredPts[masteredPts.length - 1].x.toFixed(1)} ${(pad.top + plotH).toFixed(1)} L ${masteredPts[0].x.toFixed(1)} ${(pad.top + plotH).toFixed(1)} Z`;

  // Accuracy dashed line (right axis 0..100%)
  const accPath = accPts.length >= 2 ? buildSmoothPath(accPts) : '';
  const accDotsHtml = accPts
    .map(
      (p) =>
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.isSel ? '4.5' : '3.2'}" fill="var(--surface)" stroke="var(--warm)" stroke-width="2.2" />`
    )
    .join('');

  const readoutHtml = `
    <div class="chart-readout">
      <div class="chart-readout-main">
        <strong>${active.axisLabel}（${active.dateLabel}）</strong>
        <span>听写 <b>${active.reviewed}</b> 词${active.accuracy !== null ? ` · 正确率 <b>${active.accuracy}%</b>` : ' · 当日未打卡'}</span>
      </div>
      <div class="chart-readout-pills">
        <span class="legend-dot blue"><i></i>绿+蓝掌握 ${active.mastered}</span>
        <span class="legend-dot green"><i></i>写对 ${active.right}</span>
        <span class="legend-dot red"><i></i>标错 ${active.wrong}</span>
      </div>
    </div>
  `;

  const footerHtml = `
    <div class="chart-kpi-strip">
      <span>近 14 天打卡 <strong>${activeDays}</strong> 天 · 累计听写 <strong>${total14Reviewed}</strong> 词</span>
      <span><b style="color: var(--tier-blue);">━</b> 绿+蓝掌握词数（左轴） · <b style="color: var(--warm);">┄●</b> 正确率%（右轴）</span>
    </div>
  `;

  return `
    ${readoutHtml}
    <div class="chart-svg-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="近 14 天听写量与掌握度成长曲线">
        ${gridHtml}
        <path d="${masteredArea}" fill="var(--tier-blue)" opacity="0.11" />
        <path d="${masteredPath}" fill="none" stroke="var(--tier-blue)" stroke-width="2.6" stroke-linecap="round" />
        ${colsHtml}
        ${accPath ? `<path d="${accPath}" fill="none" stroke="var(--warm)" stroke-width="2" stroke-dasharray="4 3" />` : ''}
        ${accDotsHtml}
      </svg>
    </div>
    ${footerHtml}
  `;
}
