import { computeWritingPauseMs } from './config.js';

export class DictationEngine {
  constructor(audio, { onStateChange, onCountdown, onComplete }) {
    this.audio = audio;
    this.onStateChange = onStateChange;
    this.onCountdown = onCountdown;
    this.onComplete = onComplete;

    this.queue = [];
    this.bookBaseUrl = '';
    this.settings = null;
    this.index = 0;
    this.phase = 'idle'; // idle | ready | announcing | speaking | repeat_gap | writing | paused | finished
    this.repeatIndex = 0;
    this.pausedFromPhase = null;
    this.writingTotalMs = 0;
    this.writingRemainingMs = 0;
    this.flaggedIds = new Set();
    this.startedAt = 0;

    this.runToken = 0;
    this.rafId = null;
    this.pendingTimer = null;
    this.endTickPlayed = false;
  }

  getSnapshot() {
    return {
      index: this.index,
      total: this.queue.length,
      currentItem: this.queue[this.index] || null,
      phase: this.phase,
      repeatIndex: this.repeatIndex,
      repeatCount: this.settings?.repeatCount || 2,
      writingTotalMs: this.writingTotalMs,
      writingRemainingMs: this.writingRemainingMs,
      isFlagged: Boolean(this.queue[this.index] && this.flaggedIds.has(this.getItemKey(this.queue[this.index]))),
      flaggedIds: new Set(this.flaggedIds),
      queue: this.queue,
      startedAt: this.startedAt,
    };
  }

  getItemKey(item) {
    if (!item) return '';
    return item._key || item.id;
  }

  emitState() {
    this.onStateChange?.(this.getSnapshot());
  }

  clearTimers() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  sleep(ms, token) {
    return new Promise((resolve) => {
      this.pendingTimer = setTimeout(() => {
        this.pendingTimer = null;
        resolve(token === this.runToken);
      }, ms);
    });
  }

  preloadUpcoming(fromIndex) {
    const accent = this.settings?.accent || 'us';
    for (let offset = 0; offset <= 2; offset += 1) {
      const item = this.queue[fromIndex + offset];
      if (!item) continue;
      const url = this.audio.resolveAudioUrl(item, this.bookBaseUrl, accent);
      if (url) this.audio.preload(url);
    }
  }

  start(queue, bookBaseUrl, settings) {
    this.stop();
    this.queue = queue.slice();
    this.bookBaseUrl = bookBaseUrl;
    this.settings = { ...settings };
    this.index = 0;
    this.flaggedIds = new Set();
    this.startedAt = Date.now();
    this.audio.acquireWakeLock();
    this.runCurrentWord({ initialLeadIn: true });
  }

  async runCurrentWord({ initialLeadIn = false, resumeWritingMs = null } = {}) {
    this.clearTimers();
    this.audio.stopCurrent();
    const token = ++this.runToken;

    if (this.index >= this.queue.length) {
      this.finish();
      return;
    }

    const item = this.queue[this.index];
    this.preloadUpcoming(this.index);

    if (resumeWritingMs !== null) {
      await this.runWritingCountdown(resumeWritingMs, this.writingTotalMs, token);
      if (token !== this.runToken) return;
      this.index += 1;
      this.runCurrentWord();
      return;
    }

    if (initialLeadIn) {
      this.phase = 'ready';
      this.repeatIndex = 0;
      this.writingTotalMs = computeWritingPauseMs(item.word, this.settings);
      this.writingRemainingMs = this.writingTotalMs;
      this.emitState();
      const ok = await this.sleep(900, token);
      if (!ok || token !== this.runToken) return;
    }

    // Cue chime or spoken number
    if (this.settings.announceNumber) {
      this.phase = 'announcing';
      this.emitState();
      await this.audio.speakNumber(this.index + 1, this.settings.accent);
      if (token !== this.runToken) return;
      const ok = await this.sleep(280, token);
      if (!ok || token !== this.runToken) return;
    } else if (this.settings.chimeEnabled) {
      this.audio.playWordCue();
      const ok = await this.sleep(260, token);
      if (!ok || token !== this.runToken) return;
    }

    // Read word 1..repeatCount times
    const repeats = Math.max(1, Math.min(3, Number(this.settings.repeatCount) || 2));
    const gapMs = Math.round((Number(this.settings.repeatGapSec) || 1.4) * 1000);

    for (let r = 1; r <= repeats; r += 1) {
      this.phase = 'speaking';
      this.repeatIndex = r;
      this.writingTotalMs = computeWritingPauseMs(item.word, this.settings);
      this.writingRemainingMs = this.writingTotalMs;
      this.emitState();

      await this.audio.playWord(item, this.bookBaseUrl, {
        accent: this.settings.accent,
        rate: this.settings.rate,
      });
      if (token !== this.runToken) return;

      if (r < repeats) {
        this.phase = 'repeat_gap';
        this.emitState();
        const ok = await this.sleep(gapMs, token);
        if (!ok || token !== this.runToken) return;
      }
    }

    // Silent writing pause countdown
    const totalPauseMs = computeWritingPauseMs(item.word, this.settings);
    this.writingTotalMs = totalPauseMs;
    this.writingRemainingMs = totalPauseMs;
    this.endTickPlayed = false;

    await this.runWritingCountdown(totalPauseMs, totalPauseMs, token);
    if (token !== this.runToken) return;

    this.index += 1;
    this.runCurrentWord();
  }

  runWritingCountdown(remainingStartMs, totalMs, token) {
    this.phase = 'writing';
    this.writingTotalMs = totalMs;
    this.writingRemainingMs = remainingStartMs;
    this.emitState();

    return new Promise((resolve) => {
      const startPerf = performance.now();

      const step = (now) => {
        if (token !== this.runToken) {
          resolve(false);
          return;
        }
        const elapsed = now - startPerf;
        const left = Math.max(0, remainingStartMs - elapsed);
        this.writingRemainingMs = left;

        if (this.settings.endTickEnabled && !this.endTickPlayed && left <= 1150 && left > 0 && totalMs >= 2500) {
          this.endTickPlayed = true;
          this.audio.playEndTick();
        }

        const progress = totalMs > 0 ? Math.min(1, Math.max(0, 1 - left / totalMs)) : 1;
        this.onCountdown?.({
          remainingMs: left,
          totalMs,
          progress,
        });

        if (left <= 0) {
          this.rafId = null;
          resolve(true);
          return;
        }
        this.rafId = requestAnimationFrame(step);
      };

      this.rafId = requestAnimationFrame(step);
    });
  }

  pause() {
    if (this.phase === 'paused' || this.phase === 'idle' || this.phase === 'finished') return;
    this.pausedFromPhase = this.phase;
    this.runToken += 1;
    this.clearTimers();
    this.audio.stopCurrent();
    this.phase = 'paused';
    this.emitState();
  }

  resume() {
    if (this.phase !== 'paused') return;
    const resumePhase = this.pausedFromPhase;
    this.pausedFromPhase = null;
    if (resumePhase === 'writing' && this.writingRemainingMs > 300) {
      this.runCurrentWord({ resumeWritingMs: this.writingRemainingMs });
    } else {
      this.runCurrentWord();
    }
  }

  togglePause() {
    if (this.phase === 'paused') {
      this.resume();
    } else {
      this.pause();
    }
  }

  replay() {
    if (this.phase === 'idle' || this.phase === 'finished') return;
    this.pausedFromPhase = null;
    this.runCurrentWord();
  }

  next() {
    if (this.phase === 'idle' || this.phase === 'finished') return;
    this.pausedFromPhase = null;
    if (this.index + 1 >= this.queue.length) {
      this.finish();
    } else {
      this.index += 1;
      this.runCurrentWord();
    }
  }

  prev() {
    if (this.phase === 'idle' || this.phase === 'finished') return;
    this.pausedFromPhase = null;
    this.index = Math.max(0, this.index - 1);
    this.runCurrentWord();
  }

  toggleFlag() {
    const item = this.queue[this.index];
    if (!item) return;
    const key = this.getItemKey(item);
    if (this.flaggedIds.has(key)) {
      this.flaggedIds.delete(key);
    } else {
      this.flaggedIds.add(key);
    }
    this.emitState();
  }

  finishEarly() {
    if (this.phase === 'idle' || this.phase === 'finished') return;
    const completedCount = Math.max(1, Math.min(this.queue.length, this.index + 1));
    this.queue = this.queue.slice(0, completedCount);
    this.finish();
  }

  finish() {
    this.runToken += 1;
    this.clearTimers();
    this.audio.stopCurrent();
    this.audio.releaseWakeLock();
    this.phase = 'finished';
    if (this.settings?.chimeEnabled) {
      this.audio.playCompleteChord();
    }
    this.emitState();
    this.onComplete?.({
      queue: this.queue.slice(),
      flaggedIds: new Set(this.flaggedIds),
      durationSec: Math.max(1, Math.round((Date.now() - this.startedAt) / 1000)),
    });
  }

  stop() {
    this.runToken += 1;
    this.clearTimers();
    this.audio.stopCurrent();
    this.audio.releaseWakeLock();
    this.phase = 'idle';
  }
}
