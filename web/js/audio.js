// Minimal silent WAV (44 bytes) used once inside a click gesture to unlock HTMLAudioElement on iOS Safari.
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

export class DictationAudio {
  constructor() {
    this.audioCtx = null;
    this.player = new Audio();
    this.player.preload = 'auto';
    this.dataBase = './data';
    this.blobCache = new Map();
    this.wakeLock = null;
    this.activeAbort = null;
    this.voices = [];

    if ('speechSynthesis' in window) {
      const loadVoices = () => {
        this.voices = window.speechSynthesis.getVoices() || [];
      };
      loadVoices();
      window.speechSynthesis.onvoiceschanged = loadVoices;
    }
  }

  /**
   * Call synchronously inside the user's "Start Dictation" click handler
   * to keep autoplay unlocked across mobile Safari and Chrome for the entire session.
   */
  unlock() {
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (AudioContextCtor) {
        if (!this.audioCtx) {
          this.audioCtx = new AudioContextCtor();
        }
        if (this.audioCtx.state === 'suspended') {
          this.audioCtx.resume().catch(() => {});
        }
      }
    } catch {
      // Ignore audio context init failure
    }

    try {
      this.player.src = SILENT_WAV_DATA_URI;
      this.player.volume = 0.01;
      const p = this.player.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          this.player.pause();
          this.player.volume = 1.0;
        }).catch(() => {
          this.player.volume = 1.0;
        });
      }
    } catch {
      this.player.volume = 1.0;
    }
  }

  async acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => {
          this.wakeLock = null;
        });
      }
    } catch {
      // Wake Lock may be unavailable or denied; fail silently
    }
  }

  async releaseWakeLock() {
    try {
      if (this.wakeLock) {
        await this.wakeLock.release();
        this.wakeLock = null;
      }
    } catch {
      this.wakeLock = null;
    }
  }

  stopCurrent() {
    if (this.activeAbort) {
      const abort = this.activeAbort;
      this.activeAbort = null;
      abort();
    }
    try {
      this.player.pause();
      this.player.currentTime = 0;
    } catch {
      // Ignore
    }
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
  }

  setDataBase(dataBase) {
    if (dataBase) this.dataBase = dataBase;
  }

  resolveAudioUrl(item, bookBaseUrl, accent) {
    const rel = item?.audio?.[accent];
    if (!rel) return null;
    if (rel.startsWith('audio_pool/')) {
      const root = (item?._dataBase || this.dataBase || './data').replace(/\/$/, '');
      return `${root}/${rel.replace(/^\//, '')}`;
    }
    const base = item?._bookBaseUrl || bookBaseUrl || '';
    return `${base.replace(/\/$/, '')}/${rel.replace(/^\//, '')}`;
  }

  async preload(url) {
    if (!url || this.blobCache.has(url)) return;
    try {
      const res = await fetch(url);
      if (!res.ok) return;
      const blob = await res.blob();
      if (blob.size < 200) return;
      const objUrl = URL.createObjectURL(blob);
      // Keep cache bounded to ~60 items
      if (this.blobCache.size >= 60) {
        const oldestKey = this.blobCache.keys().next().value;
        URL.revokeObjectURL(this.blobCache.get(oldestKey));
        this.blobCache.delete(oldestKey);
      }
      this.blobCache.set(url, objUrl);
    } catch {
      // Preload is best-effort
    }
  }

  async playWord(item, bookBaseUrl, { accent = 'us', rate = 1.0 } = {}) {
    this.stopCurrent();
    const url = this.resolveAudioUrl(item, bookBaseUrl, accent);
    if (url) {
      const ok = await this.playMp3Url(url, rate);
      if (ok) return { source: 'mp3' };
    }
    const text = (item.tts_text || item.word || '').trim();
    const ok = await this.speakWebSpeech(text, { accent, rate });
    return { source: ok ? 'tts' : 'none' };
  }

  async playMp3Url(url, rate = 1.0) {
    let playSrc = this.blobCache.get(url);
    if (!playSrc) {
      await this.preload(url);
      playSrc = this.blobCache.get(url) || url;
    }

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        this.player.onended = null;
        this.player.onerror = null;
        clearTimeout(safetyTimer);
        if (this.activeAbort === abort) this.activeAbort = null;
      };
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      };
      const abort = () => {
        try {
          this.player.pause();
        } catch {
          // Ignore
        }
        finish(true);
      };

      this.activeAbort = abort;
      const safetyTimer = setTimeout(() => finish(false), 12000);

      this.player.onended = () => finish(true);
      this.player.onerror = () => finish(false);
      this.player.volume = 1.0;
      this.player.src = playSrc;
      this.player.playbackRate = Math.max(0.6, Math.min(1.5, Number(rate) || 1.0));

      const playPromise = this.player.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => finish(false));
      }
    });
  }

  pickEnglishVoice(accent = 'us') {
    if (!('speechSynthesis' in window)) return null;
    const voices = this.voices.length ? this.voices : window.speechSynthesis.getVoices();
    const targetLang = accent === 'uk' ? 'en-gb' : 'en-us';

    const exact = voices.filter((v) => v.lang.toLowerCase().replace('_', '-').startsWith(targetLang));
    const preferred =
      exact.find((v) => /natural|neural|aria|andrew|jenny|sonia|ryan|samantha|daniel|google/i.test(v.name)) ||
      exact[0];
    if (preferred) return preferred;

    const anyEn = voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
    return anyEn[0] || null;
  }

  speakWebSpeech(text, { accent = 'us', rate = 1.0 } = {}) {
    if (!text || !('speechSynthesis' in window)) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        if (this.activeAbort === abort) this.activeAbort = null;
        resolve(ok);
      };
      const abort = () => {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore
        }
        finish(true);
      };

      this.activeAbort = abort;
      const safetyTimer = setTimeout(() => finish(true), 8000);

      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = accent === 'uk' ? 'en-GB' : 'en-US';
        utter.rate = Math.max(0.65, Math.min(1.35, Number(rate) || 1.0));
        const voice = this.pickEnglishVoice(accent);
        if (voice) utter.voice = voice;
        utter.onend = () => finish(true);
        utter.onerror = () => finish(false);
        window.speechSynthesis.speak(utter);
      } catch {
        finish(false);
      }
    });
  }

  async speakNumber(num, accent = 'us') {
    await this.speakWebSpeech(`Number ${num}`, { accent, rate: 1.05 });
  }

  playTone(freq, durationMs, gainPeak = 0.08, delaySec = 0, type = 'sine') {
    if (!this.audioCtx) return;
    try {
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      const now = this.audioCtx.currentTime + delaySec;
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationMs / 1000);

      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      osc.start(now);
      osc.stop(now + durationMs / 1000 + 0.02);
    } catch {
      // Ignore tone failure
    }
  }

  playWordCue() {
    this.playTone(587.33, 140, 0.06, 0, 'sine');
    this.playTone(880.0, 170, 0.045, 0.07, 'sine');
  }

  playEndTick() {
    this.playTone(440.0, 75, 0.04, 0, 'triangle');
  }

  playCompleteChord() {
    this.playTone(523.25, 280, 0.06, 0, 'sine');
    this.playTone(659.25, 280, 0.055, 0.09, 'sine');
    this.playTone(783.99, 420, 0.06, 0.18, 'sine');
  }
}
