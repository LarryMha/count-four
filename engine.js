/* Count Four audio engine. Runs on the browser's audio thread.
   One playhead drives every stem, the click, the voice cues and the section jumps,
   so nothing can drift apart. Positions are whole samples; jumps happen on bar lines. */
const CHUNK = 48000, AHEAD = 10, PIN = 3, TAIL = 2400;
const mod = (a, b) => ((a % b) + b) % b;

class CountFour extends AudioWorkletProcessor {
  constructor() {
    super();
    this.stems = []; this.gen = 0; this.voices = {};
    this.g = { offset: 0, beat: 40000, beats: 4, secs: [], end: 0, after: 'stop' };
    this.m = { songGain: 1, click: .8, cue: .9, clickOn: true, cueOn: true, sub: false, tone: 'beep', pitch: 1, long: 1, accent: 1, only: 0, countBy: 'both', countLvl: 1, earMusic: 0, master: 1 };
    this.r = { music: [0, 1], ears: [0, 1], mono: false };
    this.playing = false; this.pos = 0; this.h = 0; this.pre = null;
    this.q = null; this.loop = false; this.hold = false; this.holdReq = false; this.holdBar = 0;
    this.mg = 1; this.mgT = 1; this.mgS = 1; this.fading = false; this.inG = 1;
    this.tail = null; this.ck = { a: 0, p: 0, f: 1000, d: .99, w: 0 }; this.vo = null;
    this.pads = []; this.test = null; this.limM = 1; this.limE = 1;
    this.miss = 0; this.nBlock = 0; this.want = null; this.wantKey = ''; this.flight = new Map();
    this.pk = { m: 0, e: 0 };
    this.buf = {}; for (const k of ['mL', 'mR', 'eL', 'eR', 'tL', 'tR']) this.buf[k] = new Float32Array(1024);
    this.direct = [];
    this.sine = new Float32Array(4097); for (let i = 0; i < 4097; i++) this.sine[i] = Math.sin(i / 4096 * 2 * Math.PI);
    this.port.onmessage = e => this.on(e.data);
  }

  on(d) {
    switch (d.t) {
      case 'song':
        this.gen = d.gen; this.halt(false); this.flight.clear(); this.miss = 0;
        this.stems = d.stems.map(s => ({ ...s, c: new Map(), g: s.mute ? 0 : s.gain, pk: 0, n: Math.ceil(s.len / CHUNK) }));
        this.g = d.grid; this.loop = false; this.q = null; this.cue(d.bar || 0); break;
      case 'grid': {
        this.g = d.grid; this.wantKey = '';
        this.h = Math.ceil((this.pos - this.g.offset) / (this.g.beat / 2) - 1e-6);
        if (!this.playing) this.cue(d.bar || 0);
        if (this.q && this.q.i >= this.g.secs.length) this.q = null;
        break;
      }
      case 'chunk': {
        if (d.gen !== this.gen) return;
        const s = this.stems[d.s]; this.flight.delete(d.s * 1e5 + d.i);
        if (s) s.c.set(d.i, d.data); break;
      }
      case 'voices': this.voices = d.v; break;
      case 'mix':
        Object.assign(this.m, d.m);
        if (d.stems) for (const s of this.stems) { const x = d.stems[s.id]; if (x) { s.gain = x.gain; s.mute = x.mute; s.out = x.out; } }
        break;
      case 'route': this.r = d.r; break;
      case 'cue': if (!this.playing) this.cue(d.bar); break;
      case 'play': this.start(d.bar, d.count); break;
      case 'stop': this.halt(true); break;
      case 'jump':
        if (!this.playing) { this.cue(this.g.secs[d.i].bar); break; }
        if (this.pre != null) { this.start(this.g.secs[d.i].bar, d.count || 1); break; }
        this.q = (d.when === 'end' && !this.hold) ? { i: d.i, end: true } : { i: d.i, n: 2 };
        if (this.fading) { this.fading = false; this.mgT = 1; this.mgS = 1 / this.g.beat; }
        this.holdReq = false; break;
      case 'unjump': if (this.q && !this.hold) this.q = null; break;
      case 'loop': this.loop = d.on; break;
      case 'hold':
        if (!this.playing) break;
        if (d.on) { if (!this.hold) this.holdReq = true; }
        else if (this.hold) { if (!this.q) this.q = { i: -1, n: 2 }; }
        else this.holdReq = false;
        break;
      case 'fade': if (this.playing) { this.q = null; this.loop = this.holdReq = false; this.fading = true; this.mgT = 0; this.mgS = 1 / (d.sec * sampleRate); } break;
      case 'pad': this.pad(d.on, d.midi, d.sec || 3); break;
      case 'say': if (!this.playing) this.say(d.w); break;
      case 'try': if (!this.playing) this.trial = { beat: d.beat / 2, n: d.beats, pre: d.bars * d.beats * 2, h: 0, i: 0 }; break;
      case 'test': this.test = { bus: d.bus, i: 0 }; break;
    }
    this.post();
  }

  /* ---------- musical grid: h counts half-beats from bar 0 ---------- */
  f(h) { return Math.ceil(this.g.offset + h * this.g.beat / 2 - 1e-6); }
  B() { return this.g.beats * 2; }
  curBar() { return Math.floor((this.h - (this.playing ? 1 : 0)) / this.B()); }
  secAt(bar) { let r = -1; const s = this.g.secs; for (let i = 0; i < s.length; i++) if (s[i].bar <= bar) r = i; return r; }
  secEnd(i) { return i + 1 < this.g.secs.length ? this.g.secs[i + 1].bar : this.g.end; }

  /* the first bar at or after this line that is still in the song: sections cut out are stepped over */
  onward(bar) { const s = this.g.secs; for (let i = 0; i < s.length; i++) if (s[i].cut && s[i].bar === bar) bar = this.secEnd(i); return bar; }

  cue(bar) { this.soon = false; /* until stream() has looked at the new place */ bar = this.onward(bar); this.h = bar * this.B(); this.pos = this.f(this.h); this.pre = null; }
  start(bar, count) {
    bar = this.onward(bar);
    if (this.playing) this.setTail();
    else for (const s of this.stems) s.g = s.mute ? 0 : s.gain * (s.role === 'music' ? this.m.songGain : 1);
    this.playing = true; this.hold = this.holdReq = false; this.fading = false; this.q = null;
    this.h = (bar - count) * this.B(); this.pos = this.f(this.h);
    this.pre = count ? bar : null; this.preN = count;
    this.mg = this.mgT = 1; this.inG = 0; this.miss = 0; this.fresh = !count;
  }
  halt(fade) {
    if (this.playing && fade) this.setTail(1440);
    this.playing = false; this.hold = this.holdReq = false; this.q = null; this.pre = null; this.fading = false; this.vo = null;
  }
  setTail(n = TAIL) { if (this.pre == null && this.mg > 0) this.tail = { p: this.pos, n, i: 0, mg: this.mg }; }

  tick() {
    const B = this.B(); let h = this.h;
    if (mod(h, B) === 0) {
      const bar = h / B, nb = this.barline(bar);
      if (!this.playing) return;
      if (nb !== bar) { this.setTail(); this.inG = 0; h = nb * B; this.pos = this.f(h); }
    }
    this.onBeat(h, B); this.h = h + 1;
  }
  barline(bar) {
    if (this.fresh) { this.fresh = false; return bar; } // starting on this line: nothing to loop or end yet
    if (this.pre != null) { if (bar >= this.pre) { this.pre = null; this.inG = 0; } return bar; }
    const back = () => { this.hold = false; this.mg = this.mgT = 1; };
    if (this.q) {
      const q = this.q;
      if (q.end ? bar === this.secEnd(this.secAt(bar - 1)) : --q.n === 0) {
        this.q = null; const was = this.hold;
        const to = q.i < 0 ? this.holdBar : this.g.secs[q.i].bar;
        if (was) { this.mg = 0; } // nothing audible to tail out of
        if (was || to !== bar) { this.setTail(); this.tailDone = true; }
        back(); this.loop = false; return to;
      }
    }
    if (this.holdReq) { this.holdReq = false; this.hold = true; this.holdBar = this.onward(bar); this.mgT = 0; this.mgS = 1 / this.g.beat; return bar; }
    if (this.hold) return this.holdBar;
    if (this.loop) { const s = this.secAt(bar - 1); if (s >= 0 && bar === this.secEnd(s)) return this.g.secs[s].bar; }
    bar = this.onward(bar);
    if (bar >= this.g.end) {
      this.port.postMessage({ t: 'ended', after: this.g.after });
      if (this.g.after === 'click') { this.hold = true; this.holdBar = bar; this.mgT = 0; this.mgS = 1 / this.g.beat; return bar; }
      this.halt(true);
    }
    return bar;
  }
  /* what starts at the next bar line, if anything: its spoken name, or '' for a bare count */
  coming(bar) {
    const s = this.g.secs, q = this.q;
    if (q) {
      if (q.end ? bar + 1 === this.secEnd(this.secAt(bar)) : q.n === 1) return q.i < 0 ? '' : s[q.i].word || '';
      if (!q.end) return null;
    }
    if (this.hold || this.holdReq) return null;
    if (this.loop) { const c = this.secAt(bar); if (c >= 0) return bar + 1 === this.secEnd(c) ? s[c].word || '' : null; }
    const to = this.onward(bar + 1), n = s.find(x => x.bar === to); return n ? n.word || '' : null;
  }
  onBeat(h, B) {
    const half = mod(h, B), bar = Math.floor(h / B), odd = half & 1, b = half >> 1, n = this.g.beats;
    const forced = this.hold || this.pre != null;
    const pre = this.pre != null, voiced = this.m.cueOn && this.m.cue > .02, spokenOnly = pre && this.m.countBy === 'voice' && voiced; // never a silent count
    if ((this.m.clickOn || forced) && !spokenOnly && (!odd || this.m.sub) && (forced || !this.m.only || this.kept(b, n))) this.clickNow(b, n, odd, pre);
    if (odd || !this.m.cueOn) return;
    if (pre) {
      if (this.m.countBy === 'click') return;
      const left = this.pre - bar;
      if (left === 1) this.say(b + 1); else if (left === 2 && n === 4 && !(b & 1)) this.say(b / 2 + 1);
      return;
    }
    const w = this.coming(bar); if (w == null) return;
    if (b === 0) { if (w) this.say(w); }
    else if (b >= (n >= 6 ? n - 3 : 2)) this.say(b + 1);
  }
  /* the thinner patterns: only the first beat, or every other one */
  kept(b, n) { return b === 0 || this.m.only === 2 && (n === 6 ? b === 3 : n === 4 && b === 2); }
  clickNow(b, n, odd, pre) {
    const strong = !odd && b === 0, mid = !odd && n === 6 && b === 3, m = this.m, A = m.accent;
    const T = { beep: [1760, 1175, .9975, 0], wood: [2100, 1500, .9915, .5], low: [880, 587, .9975, 0], stick: [3300, 2700, .984, .9], bell: [1130, 845, .9989, .55], tick: [4600, 3600, .965, .3] }[m.tone] || [1760, 1175, .9975, 0], half = (T[0] + T[1]) / 2;
    const f = A === 0 ? T[1] : strong ? (A < 1 ? half : T[0]) : mid && A === 1 ? half : T[1], a = odd ? .35 : A === 0 ? .8 : strong ? (A < 1 ? .85 : 1) : mid ? .85 : .7;
    this.ck = { a: a * (pre ? m.countLvl : 1), p: 0, f: f * m.pitch, d: T[2] ** (1 / m.long), w: T[3] };
  }
  say(w) { const d = this.voices[w]; if (d) this.vo = { d, i: 0 }; }

  /* ---------- sound ---------- */
  read(s, p, n) {
    const { tL, tR } = this.buf; let i = 0, any = false;
    while (i < n) {
      const q = p + i; let m;
      if (q < 0 || q >= s.len) { m = q < 0 ? Math.min(n - i, -q) : n - i; tL.fill(0, i, i + m); tR.fill(0, i, i + m); i += m; continue; }
      const ci = Math.floor(q / CHUNK), off = q - ci * CHUNK; m = Math.min(n - i, CHUNK - off, s.len - q);
      const c = s.c.get(ci);
      if (!c) { this.miss += m; tL.fill(0, i, i + m); tR.fill(0, i, i + m); }
      else {
        any = true;
        if (s.ch === 1) for (let j = 0; j < m; j++) tL[i + j] = tR[i + j] = c[off + j] / 32768;
        else { const w = c.length >> 1; for (let j = 0; j < m; j++) { tL[i + j] = c[off + j] / 32768; tR[i + j] = c[w + off + j] / 32768; } }
      }
      i += m;
    }
    return any;
  }
  seg(o, n) {
    const { mL, mR, eL, eR, tL, tR } = this.buf, live = this.playing && this.pre == null;
    for (const pass of [0, 1]) {
      if (pass ? !this.tail : !live) continue;
      const T = this.tail, p = pass ? T.p + T.i : this.pos;
      for (const s of this.stems) {
        const music = s.role === 'music';
        const target = s.mute || (!music && this.hold) ? 0 : s.gain * (music ? this.m.songGain : 1);
        if (target === 0 && s.g < 1e-4) { s.g = 0; continue; }
        if (!this.read(s, p, n)) continue;
        let g = s.g, mg = pass ? T.mg : this.mg, ig = pass ? 1 : this.inG, pk = s.pk;
        const own = music && Array.isArray(s.out), L = own ? this.dir(s.out[0]) : music ? mL : eL, R = own ? this.dir(s.out[1]) : music ? mR : eR;
        const both = L === R;
        for (let j = 0; j < n; j++) {
          g += (target - g) * .002;
          let a = g;
          if (pass) a *= Math.max(0, 1 - (T.i + j) / T.n);
          else { if (ig < 1) ig = Math.min(1, ig + 1 / 96); a *= ig; }
          if (music) { a *= mg; if (!pass && mg !== this.mgT) mg = mg < this.mgT ? Math.min(this.mgT, mg + this.mgS) : Math.max(this.mgT, mg - this.mgS); }
          const x = tL[j] * a, y = tR[j] * a, ab = Math.abs(x); if (ab > pk) pk = ab;
          if (both) L[o + j] += (x + y) * .5; else { L[o + j] += x; R[o + j] += y; }
        }
        s.pk = pk; if (!pass) s.g = g;
      }
      if (pass) { T.i += n; if (T.i >= T.n) this.tail = null; }
    }
    if (live && this.inG < 1) this.inG = Math.min(1, this.inG + n / 96);
    if (live && this.mg !== this.mgT) {
      const d = this.mgS * n; this.mg = this.mg < this.mgT ? Math.min(this.mgT, this.mg + d) : Math.max(this.mgT, this.mg - d);
    }
    if (this.playing && this.fading && this.mg <= 0) { this.halt(false); this.port.postMessage({ t: 'faded' }); }
    const c = this.ck;
    if (c.a > 1e-4) { const w = 2 * Math.PI * c.f / sampleRate; for (let j = 0; j < n; j++) { const y = (Math.sin(c.p) + c.w * Math.sin(c.p * 2.7)) * c.a * this.m.click * .6; c.p += w; c.a *= c.d; eL[o + j] += y; eR[o + j] += y; } }
    const v = this.vo;
    if (v) { const e = Math.min(n, v.d.length - v.i); for (let j = 0; j < e; j++) { const y = v.d[v.i + j] * this.m.cue; eL[o + j] += y; eR[o + j] += y; } v.i += e; if (v.i >= v.d.length) this.vo = null; }
  }
  dir(ch) { return this.direct[ch] || (this.direct[ch] = new Float32Array(1024)); }

  pad(on, midi, sec) {
    for (const p of this.pads) { p.t = 0; p.s = 1 / (sec * sampleRate); }
    if (!on) return;
    const voices = [];
    for (const [iv, lv] of [[-12, .8], [0, 1], [7, .7], [12, .55], [19, .25]])
      for (const [hm, hl] of [[1, 1], [2, .32], [3, .12]])
        for (const side of [0, 1]) voices.push({ f: 440 * 2 ** ((midi + iv - 69) / 12) * hm * (1 + (side ? 1 : -1) * .0014) / sampleRate, p: (iv * 7 + hm * 3 + side) * .137 % 1, l: lv * hl * .05, side, lf: (.05 + hm * .021 + (iv + 12) * .003) / sampleRate, lp: (iv * .11 + hm * .3) % 1 });
    this.pads.push({ v: voices, g: 0, t: 1, s: 1 / (sec * sampleRate) });
  }
  pads2(n) {
    const { mL, mR } = this.buf, S = this.sine;
    for (const p of this.pads) {
      for (const v of p.v) {
        const am = v.l * (.7 + .3 * S[mod(v.lp, 1) * 4096 | 0]); v.lp += v.lf * n;
        const B = v.side ? mR : mL, C = v.side ? mL : mR; let g = p.g;
        for (let j = 0; j < n; j++) { if (g !== p.t) g = g < p.t ? Math.min(p.t, g + p.s) : Math.max(p.t, g - p.s); const y = S[v.p * 4096 | 0] * am * g; B[j] += y; C[j] += y * .35; v.p += v.f; if (v.p >= 1) v.p -= 1; }
      }
      p.g = p.g < p.t ? Math.min(p.t, p.g + p.s * n) : Math.max(p.t, p.g - p.s * n);
    }
    this.pads = this.pads.filter(p => p.t > 0 || p.g > 0);
  }
  limit(L, R, n, g) {
    for (let j = 0; j < n; j++) { const a = Math.max(Math.abs(L[j]), Math.abs(R[j])), t = a > .94 ? .94 / a : 1; g = t < g ? t : g + (t - g) * .0002; L[j] *= g; R[j] *= g; }
    return g;
  }

  process(_, outs) {
    const out = outs[0], N = out.length, n = out[0].length, { mL, mR, eL, eR } = this.buf;
    for (const b of [mL, mR, eL, eR, ...this.direct.filter(Boolean)]) b.fill(0, 0, n);
    if (this.trial) this.tryOut(n);
    let o = 0;
    while (o < n) {
      let r = n - o;
      if (this.playing) {
        let guard = 0; while (this.playing && this.pos >= this.f(this.h) && guard++ < 4) this.tick();
        if (this.playing) r = Math.max(1, Math.min(r, this.f(this.h) - this.pos));
      }
      const p = this.playing; this.seg(o, r); if (p && this.playing) this.pos += r; o += r;
    }
    if (this.pads.length) this.pads2(n);
    if (this.test) {
      const t = this.test, A = t.bus === 'music' ? [mL, mR] : [eL, eR], f = t.bus === 'music' ? [392, 494] : [880, 880];
      for (let j = 0; j < n; j++, t.i++) { const s = t.i / sampleRate, y = Math.sin(2 * Math.PI * (s < .4 ? f[0] : f[1]) * s) * .3 * Math.max(0, 1 - s / .9); A[0][j] += y; A[1][j] += y; }
      if (t.i > sampleRate) this.test = null;
    }
    const em = this.m.earMusic; if (em) for (let j = 0; j < n; j++) { eL[j] += mL[j] * em; eR[j] += mR[j] * em; }
    const ms = this.m.master; if (ms !== 1) for (let j = 0; j < n; j++) { mL[j] *= ms; mR[j] *= ms; }
    this.limM = this.limit(mL, mR, n, this.limM); this.limE = this.limit(eL, eR, n, this.limE);
    const put = (pair, L, R, mono) => {
      const a = out[pair[0]], b = out[pair[1]];
      if (mono || pair[0] === pair[1]) { for (let j = 0; j < n; j++) { const y = (L[j] + R[j]) * .5; if (a) a[j] += y; if (b && b !== a) b[j] += y; } }
      else { if (a) for (let j = 0; j < n; j++) a[j] += L[j]; if (b) for (let j = 0; j < n; j++) b[j] += R[j]; }
    };
    put(this.r.music, mL, mR, this.r.mono); put(this.r.ears, eL, eR, false);
    for (let c = 0; c < this.direct.length; c++) { const d = this.direct[c]; if (d && out[c]) for (let j = 0; j < n; j++) out[c][j] += Math.max(-1, Math.min(1, d[j])); }
    for (let c = 0; c < N; c++) for (let j = 0; j < n; j++) { const x = out[c][j]; if (x > 1) out[c][j] = 1; else if (x < -1) out[c][j] = -1; }
    for (let j = 0; j < n; j += 2) { const a = Math.abs(mL[j]), b = Math.abs(eL[j]); if (a > this.pk.m) this.pk.m = a; if (b > this.pk.e) this.pk.e = b; }
    if (++this.nBlock % 12 === 0) { this.stream(); this.post(); }
    return true;
  }

  /* the settings page: the count-in, then one bar as it would sound under the song */
  tryOut(n) {
    const t = this.trial, B = t.n * 2; if (this.playing) { this.trial = null; return; }
    if (t.i >= t.h * t.beat) {
      if (t.h >= t.pre + B) { this.trial = null; return; }
      const half = t.h % B, odd = half & 1, b = half >> 1, pre = t.h < t.pre, left = (t.pre - t.h) / B, voiced = this.m.cueOn && this.m.cue > .02;
      if ((pre || this.m.clickOn) && !(pre && this.m.countBy === 'voice' && voiced) && (!odd || this.m.sub) && (pre || !this.m.only || this.kept(b, t.n))) this.clickNow(b, t.n, odd, pre);
      if (pre && !odd && this.m.cueOn && this.m.countBy !== 'click') { if (left <= 1) this.say(b + 1); else if (left <= 2 && t.n === 4 && !(b & 1)) this.say(b / 2 + 1); }
      t.h++;
    }
    t.i += n;
  }

  /* ---------- keep the next seconds, and the start of every section, in memory ---------- */
  stream() {
    const base = Math.max(0, Math.floor(Math.max(this.pos, this.pre != null ? this.f(this.pre * this.B()) : 0) / CHUNK));
    const key = this.gen + ':' + base;
    if (key !== this.wantKey) {
      const w = []; for (let i = 0; i <= AHEAD; i++) w.push(base + i);
      for (const s of this.g.secs) { const c = Math.max(0, Math.floor(this.f(s.bar * this.B()) / CHUNK)); for (let i = 0; i < PIN; i++) w.push(c + i); }
      this.want = [...new Set(w)]; this.wantKey = key;
      const keep = new Set(this.want); keep.add(base - 1); if (this.tail) keep.add(Math.floor(this.tail.p / CHUNK));
      for (const s of this.stems) for (const i of s.c.keys()) if (!keep.has(i)) s.c.delete(i);
    }
    const now = currentTime, ask = []; this.missing = 0; this.total = 0;
    for (const [k, t] of this.flight) if (now - t > 4) this.flight.delete(k);
    for (const i of this.want) for (let s = 0; s < this.stems.length; s++) {
      const S = this.stems[s]; if (i >= S.n) continue; this.total++;
      if (S.c.has(i)) continue; this.missing++;
      const k = s * 1e5 + i; if (this.flight.has(k) || this.flight.size >= 32) continue;
      this.flight.set(k, now); ask.push([s, i]);
    }
    if (ask.length) this.port.postMessage({ t: 'need', gen: this.gen, ask });
    this.soon = this.stems.every(S => [0, 1].every(d => base + d >= S.n || S.c.has(base + d)));
  }
  post() {
    const n = this.g.beats, half = this.playing ? this.h - 1 : this.h, bar = Math.floor(half / this.B());
    this.port.postMessage({
      t: 'st', gen: this.gen, playing: this.playing, pos: this.pos, bar, beat: Math.floor(mod(half, this.B()) / 2), sec: this.secAt(this.pre != null ? this.pre : bar),
      pre: this.pre, q: this.q, loop: this.loop, hold: this.hold, holdReq: this.holdReq, fading: this.fading, miss: this.miss, pad: this.pads.some(p => p.t > 0),
      soon: this.soon, loaded: this.total ? 1 - this.missing / this.total : 0, pk: this.stems.map(s => { const p = s.pk; s.pk *= .75; return p; }), m: this.pk.m, e: this.pk.e, lim: this.limM
    });
    this.pk.m *= .75; this.pk.e *= .75;
  }
}
registerProcessor('count-four', CountFour);
