(() => {
  'use strict';

  /* ═════════ Константы и мелкие помощники ═════════ */

  const CHAMBERS = 6;
  const STEP = 360 / CHAMBERS;
  const MIN_PLAYERS = 2;
  const NAME_MAX = 16;
  const COMPACT_FROM = 13;   // больше 12 игроков: компактные карточки и поиск
  const CHUNK = 200;         // длинные списки дорисовываются порциями
  const MODES = { caught: 'Поймали на лжи', catcher: 'Поймал лжеца' };
  const KEY_LOBBY = 'bar-lzhecov.lobby';
  const KEY_GAME = 'bar-lzhecov.game';
  const KEY_SOUND = 'bar-lzhecov.sound';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const $ = (id) => document.getElementById(id);
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const easeOut = (k) => 1 - (1 - k) ** 3;
  const easeInOut = (k) => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs, parent) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    if (parent) parent.append(node);
    return node;
  }

  /** «3 пули»: число и слово с неразрывным пробелом. */
  const counted = (n, one, few, many) => `${n}\u00A0${plural(n, one, few, many)}`;

  function plural(n, one, few, many) {
    const tens = n % 100;
    const units = n % 10;
    if (tens > 10 && tens < 20) return many;
    if (units === 1) return one;
    return units > 1 && units < 5 ? few : many;
  }

  /** Покадровая анимация: step получает долю от 0 до 1. */
  function tween(ms, step) {
    return new Promise((done) => {
      const start = performance.now();
      const frame = (now) => {
        const k = clamp((now - start) / ms, 0, 1);
        step(k);
        if (k < 1) requestAnimationFrame(frame);
        else done();
      };
      requestAnimationFrame(frame);
    });
  }

  /* ═════════ Хранилище ═════════ */

  let noticeTimer = 0;
  function notify(text) {
    $('notice').textContent = text;
    $('notice').hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 7000);
  }

  function readStore(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  }

  function writeStore(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      // Устаревшая запись позволила бы «откатить» выстрел, поэтому убираем её.
      dropStore(key);
      return false;
    }
  }

  function dropStore(key) {
    try {
      localStorage.removeItem(key);
    } catch { /* хранилище недоступно, удалять нечего */ }
  }

  /* ═════════ Случайность без смещения ═════════ */

  const pool = new Uint8Array(4096);
  let poolAt = pool.length;

  function randomByte() {
    if (poolAt === pool.length) {
      crypto.getRandomValues(pool);
      poolAt = 0;
    }
    return pool[poolAt++];
  }

  /** Целое от 0 до n − 1. Хвост диапазона отбрасывается, поэтому исходы равновероятны. */
  function randomInt(n) {
    const limit = 256 - (256 % n);
    let byte;
    do byte = randomByte(); while (byte >= limit);
    return byte % n;
  }

  /* ═════════ Револьвер и правила ═════════ */

  /** Раскладывает патроны случайно: mask — биты камор с патронами, at — текущая камора. */
  function scatterRounds(player, rounds) {
    const order = [0, 1, 2, 3, 4, 5];
    let mask = 0;
    for (let i = 0; i < rounds; i++) {
      const j = i + randomInt(CHAMBERS - i);
      [order[i], order[j]] = [order[j], order[i]];
      mask |= 1 << order[i];
    }
    player.mask = mask;
    player.at = randomInt(CHAMBERS);
  }

  function roundsLeft(player) {
    let count = 0;
    for (let i = 0; i < CHAMBERS; i++) count += (player.mask >> i) & 1;
    return count;
  }

  /** Полная зарядка до количества пуль из лобби. */
  function loadGun(player, bullets) {
    scatterRounds(player, bullets);
    player.shots = 0;
  }

  function createGame({ names, bullets, mode, show, spin }) {
    const players = names.map((name) => {
      const player = { name, alive: true, shots: 0, mask: 0, at: 0 };
      loadGun(player, bullets);
      return player;
    });
    return { mode, bullets, show, spin, players, alive: players.length, spun: null, pending: null };
  }

  function canShoot(state, shooter, target) {
    const s = state.players[shooter];
    const t = state.players[target];
    if (!s || !t || !s.alive || !t.alive || state.pending || state.alive < 2) return false;
    return state.mode === 'catcher' || shooter === target;
  }

  /**
   * Прокрутка по желанию стрелка, один раз перед выстрелом. Перемешивает только
   * оставшиеся патроны: израсходованные не возвращаются, счётчик не меняется.
   */
  function spinGun(state, shooter, target) {
    if (!state.spin || state.spun || !canShoot(state, shooter, target)) return false;
    const player = state.players[shooter];
    scatterRounds(player, roundsLeft(player));
    state.spun = { shooter, target };
    return true;
  }

  /** Единственное место, где решается исход. Анимация только показывает его. */
  function resolveShot(state, shooter, target) {
    const s = state.players[shooter];
    const t = state.players[target];
    const live = ((s.mask >> s.at) & 1) === 1;
    let reload = false;

    s.mask &= ~(1 << s.at);
    s.at = (s.at + 1) % CHAMBERS;
    s.shots += 1;

    if (live) {
      t.alive = false;
      state.alive -= 1;
      if (state.mode === 'catcher' && s.alive && state.alive > 1 && roundsLeft(s) === 0) {
        loadGun(s, state.bullets);
        reload = true;
      }
    }
    state.spun = null;
    state.pending = { shooter, target, live, reload };
    return state.pending;
  }

  /* ═════════ Сохранение партии ═════════ */

  let game = null;
  let storeWarned = false;

  function saveGame() {
    const ok = writeStore(KEY_GAME, {
      mode: game.mode,
      bullets: game.bullets,
      show: game.show,
      spin: game.spin,
      spun: game.spun,
      pending: game.pending,
      players: game.players.map((p) => [p.name, p.alive ? 1 : 0, p.shots, p.mask, p.at]),
    });
    if (!ok && !storeWarned) {
      storeWarned = true;
      notify('Партия не сохраняется в этом браузере. Не обновляйте страницу до конца игры.');
    }
  }

  function restoreGame() {
    const raw = readStore(KEY_GAME);
    const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
    try {
      if (!raw || !Object.hasOwn(MODES, raw.mode) || !int(raw.bullets, 1, CHAMBERS - 1)) return null;
      if (!Array.isArray(raw.players) || raw.players.length < MIN_PLAYERS) return null;

      // В сохранениях без этой настройки прокрутка запрещена.
      const spin = raw.spin === true;
      const maxShots = spin ? Number.MAX_SAFE_INTEGER : CHAMBERS;
      const players = raw.players.map(([name, alive, shots, mask, at]) => {
        const ok = typeof name === 'string' && name && int(alive, 0, 1) && int(shots, 0, maxShots)
          && int(mask, 0, 63) && int(at, 0, CHAMBERS - 1);
        if (!ok) throw new Error('bad player');
        return { name, alive: alive === 1, shots, mask, at };
      });
      const alive = players.filter((p) => p.alive).length;
      if (alive < 1) return null;

      let pending = null;
      if (raw.pending) {
        const { shooter, target, live, reload } = raw.pending;
        const last = players.length - 1;
        if (!int(shooter, 0, last) || !int(target, 0, last)) return null;
        pending = { shooter, target, live: live === true, reload: reload === true };
      }
      const state = {
        mode: raw.mode, bullets: raw.bullets, show: raw.show === true, spin, players, alive, spun: null, pending,
      };
      if (raw.spun && !pending) {
        const { shooter, target } = raw.spun;
        if (!canShoot(state, shooter, target)) return null;
        state.spun = { shooter, target };
      }
      return state;
    } catch {
      return null;
    }
  }

  /* ═════════ Звук ═════════ */

  const sound = (() => {
    let on = readStore(KEY_SOUND) !== false;
    let ctx = null;
    let master = null;
    let noise = null;

    /** Браузер разрешает звук только после действия человека. */
    function wake() {
      try {
        if (!ctx) {
          const Ctx = window.AudioContext || window.webkitAudioContext;
          if (!Ctx) return;
          ctx = new Ctx();
          master = ctx.createGain();
          master.gain.value = on ? 0.9 : 0;
          const limiter = ctx.createDynamicsCompressor();
          master.connect(limiter).connect(ctx.destination);
          noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
          const data = noise.getChannelData(0);
          for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
        }
        if (ctx.state !== 'running') ctx.resume().catch(() => {});
      } catch {
        ctx = null;
      }
    }

    function envelope(at, length, peak) {
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(peak, at);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
      gain.connect(master);
      return gain;
    }

    function hiss({ delay = 0, length, type = 'bandpass', from, to = from, q = 1, peak }) {
      const at = ctx.currentTime + delay;
      const source = ctx.createBufferSource();
      const filter = ctx.createBiquadFilter();
      source.buffer = noise;
      filter.type = type;
      filter.Q.value = q;
      filter.frequency.setValueAtTime(from, at);
      filter.frequency.exponentialRampToValueAtTime(to, at + length);
      source.connect(filter).connect(envelope(at, length, peak));
      source.start(at, Math.random());
      source.stop(at + length);
    }

    function tone({ delay = 0, length, type = 'sine', from, to = from, peak }) {
      const at = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(from, at);
      osc.frequency.exponentialRampToValueAtTime(to, at + length);
      osc.connect(envelope(at, length, peak));
      osc.start(at);
      osc.stop(at + length);
    }

    const effects = {
      insert() {
        hiss({ length: 0.05, from: 1500, q: 3, peak: 0.5 });
        tone({ delay: 0.02, length: 0.09, type: 'triangle', from: 1900, to: 1300, peak: 0.1 });
      },
      tick() {
        hiss({ length: 0.025, from: 2700 + Math.random() * 500, q: 4, peak: 0.45 });
      },
      lock() {
        hiss({ length: 0.07, from: 1100, q: 2, peak: 0.9 });
        tone({ length: 0.09, type: 'square', from: 190, to: 90, peak: 0.14 });
      },
      cock() {
        hiss({ length: 0.04, from: 2100, q: 3, peak: 0.6 });
        hiss({ delay: 0.12, length: 0.06, from: 1300, q: 3, peak: 0.85 });
      },
      pulse() {
        tone({ length: 0.2, from: 62, to: 40, peak: 0.55 });
        tone({ delay: 0.19, length: 0.22, from: 54, to: 36, peak: 0.4 });
      },
      dry() {
        hiss({ length: 0.035, from: 3300, q: 2, peak: 1 });
        hiss({ delay: 0.018, length: 0.07, from: 1500, q: 4, peak: 0.8 });
        tone({ length: 0.05, type: 'square', from: 420, to: 180, peak: 0.12 });
      },
      bang() {
        hiss({ length: 0.05, type: 'highpass', from: 2500, peak: 1.2 });
        hiss({ length: 0.55, type: 'lowpass', from: 7000, to: 160, peak: 1.9 });
        tone({ length: 0.42, from: 150, to: 34, peak: 1.5 });
        hiss({ delay: 0.08, length: 1.7, type: 'lowpass', from: 900, to: 110, peak: 0.4 });
      },
      win() {
        [293.66, 369.99, 440, 587.33, 739.99].forEach((from, i) => {
          tone({ delay: i * 0.13, length: 1.5, type: 'triangle', from, peak: 0.26 });
          tone({ delay: i * 0.13, length: 0.7, from: from * 2, peak: 0.07 });
        });
      },
    };

    return {
      wake,
      get on() { return on; },
      toggle() {
        on = !on;
        writeStore(KEY_SOUND, on);
        wake();
        if (master) master.gain.value = on ? 0.9 : 0;
      },
      play(name) {
        if (!on || !ctx || ctx.state !== 'running') return;
        try {
          effects[name]();
        } catch { /* без звука игра продолжается */ }
      },
    };
  })();

  /* ═════════ Рисунок барабана и револьвера ═════════ */

  const ORBIT = 56;

  function chamberPoint(index, radius) {
    const angle = ((index * STEP - 90) * Math.PI) / 180;
    return [Math.cos(angle) * radius, Math.sin(angle) * radius];
  }

  /** Барабан с торца: 6 камор, патроны, смазанный при вращении круг. */
  function buildDrum(svg, withPointer) {
    if (withPointer) {
      svgEl('path', { d: 'M-9 -112H9L0 -97Z', fill: 'url(#g-brass)' }, svg);
    }
    const wheel = svgEl('g', {}, svg);
    // Контур с шестью желобками между каморами
    let outline = '';
    for (let i = 0; i < CHAMBERS; i++) {
      const from = chamberPoint(i + 0.36, 94).join(' ');
      const to = chamberPoint(i + 0.64, 94).join(' ');
      outline += i ? `A94 94 0 0 1 ${from}` : `M${from}`;
      outline += `A17 17 0 0 0 ${to}`;
    }
    svgEl('path', {
      d: `${outline}A94 94 0 0 1 ${chamberPoint(0.36, 94).join(' ')}Z`,
      fill: 'url(#g-drum)', stroke: '#120e0b', 'stroke-width': 3,
    }, wheel);
    const rounds = [];
    for (let i = 0; i < CHAMBERS; i++) {
      const [x, y] = chamberPoint(i, ORBIT);
      svgEl('circle', {
        cx: x, cy: y, r: 23, fill: 'url(#g-hole)', stroke: '#8d8372', 'stroke-width': 2.5,
      }, wheel);
    }
    for (let i = 0; i < CHAMBERS; i++) {
      const round = svgEl('g', { visibility: 'hidden' }, wheel);
      svgEl('circle', { r: 21, fill: 'url(#g-round)', stroke: '#5d3e15', 'stroke-width': 1.5 }, round);
      svgEl('circle', { r: 15, fill: 'none', stroke: '#8a6226', 'stroke-width': 1.5 }, round);
      svgEl('circle', { r: 7, fill: '#a9803a', stroke: '#5d3e15', 'stroke-width': 1.5 }, round);
      rounds.push(round);
    }
    svgEl('circle', { r: 19, fill: '#2a2623', stroke: '#8d8372', 'stroke-width': 2 }, wheel);
    for (let i = 0; i < CHAMBERS; i++) {
      const [x, y] = chamberPoint(i, 12);
      svgEl('circle', { cx: x, cy: y, r: 3.4, fill: '#8d8372' }, wheel);
    }
    const blur = svgEl('circle', {
      r: ORBIT, fill: 'none', stroke: '#54493c', 'stroke-width': 50, opacity: 0,
    }, svg);
    svgEl('circle', { r: 78, fill: 'url(#g-gloss)' }, svg);

    function placeRound(index, radius, scale, opacity) {
      const [x, y] = chamberPoint(index, radius);
      rounds[index].setAttribute('transform', `translate(${x} ${y}) scale(${scale})`);
      rounds[index].setAttribute('opacity', opacity);
      rounds[index].setAttribute('visibility', 'visible');
    }

    return {
      turn: (deg) => wheel.setAttribute('transform', `rotate(${deg})`),
      setBlur: (value) => blur.setAttribute('opacity', value),
      placeRound,
      clear: () => rounds.forEach((round) => round.setAttribute('visibility', 'hidden')),
    };
  }

  const lobbyDrum = buildDrum($('lobby-drum'), false);
  const sceneDrum = buildDrum($('scene-drum'), true);

  /** Револьвер сбоку. Барабан вращается как цилиндр: желобки едут по проекции. */
  const gun = (() => {
    const body = $('gun-body');
    const hammer = $('gun-hammer');
    const trigger = $('gun-trigger');
    const flash = $('gun-flash');
    const flutes = [];
    const notches = [];
    for (let i = 0; i < CHAMBERS; i++) {
      flutes.push(svgEl('rect', { x: 254, width: 90, fill: 'url(#g-flute)' }, $('gun-flutes')));
      notches.push(svgEl('rect', { x: 229, width: 11, rx: 2, fill: '#0f0d0c' }, $('gun-flutes')));
    }
    let angle = 0;

    function turn(deg) {
      angle = deg;
      sceneDrum.turn(deg);
      const place = (rect, at, half) => {
        const rad = (at * Math.PI) / 180;
        const front = Math.cos(rad);
        const height = Math.max(0, front) * half * 2;
        rect.setAttribute('visibility', front > 0.05 ? 'visible' : 'hidden');
        rect.setAttribute('y', 142 + Math.sin(rad) * 47 - height / 2);
        rect.setAttribute('height', height);
        return height;
      };
      for (let i = 0; i < CHAMBERS; i++) {
        const height = place(flutes[i], deg + i * STEP, 11);
        flutes[i].setAttribute('rx', height / 2);
        place(notches[i], deg + i * STEP + STEP / 2, 4);
      }
    }

    const api = {
      get angle() { return angle; },
      turn,
      hammer: (deg) => hammer.setAttribute('transform', `rotate(${deg} 192 172)`),
      trigger: (deg) => trigger.setAttribute('transform', `rotate(${deg} 252 204)`),
      move: (x, y, deg) => body.setAttribute('transform', `translate(${x} ${y}) rotate(${deg} 190 250)`),
      flash(opacity, scale) {
        flash.setAttribute('opacity', opacity);
        flash.setAttribute('transform', `translate(612 111) scale(${scale})`);
      },
      reset() {
        turn(0);
        api.hammer(0);
        api.trigger(0);
        api.move(0, 0, 0);
        api.flash(0, 1);
        sceneDrum.clear();
        sceneDrum.setBlur(0);
      },
    };
    return api;
  })();

  /* ═════════ Частицы: дым, искры, золотая пыль ═════════ */

  const fx = (() => {
    const canvas = $('fx');
    const pen = canvas.getContext('2d');
    let items = [];
    let running = false;
    let last = 0;
    let dustUntil = 0;

    const puff = document.createElement('canvas');
    puff.width = puff.height = 128;
    const puffPen = puff.getContext('2d');
    const shade = puffPen.createRadialGradient(64, 64, 4, 64, 64, 64);
    shade.addColorStop(0, 'rgba(214,200,182,.55)');
    shade.addColorStop(0.5, 'rgba(176,160,142,.24)');
    shade.addColorStop(1, 'rgba(150,135,118,0)');
    puffPen.fillStyle = shade;
    puffPen.fillRect(0, 0, 128, 128);

    const rnd = (min, max) => min + Math.random() * (max - min);

    function resize() {
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(innerWidth * ratio);
      canvas.height = Math.round(innerHeight * ratio);
      pen.setTransform(ratio, 0, 0, ratio, 0, 0);
    }

    function draw(p, k) {
      if (p.kind === 'smoke') {
        const size = p.size * (1 + 2.6 * easeOut(k));
        pen.globalAlpha = (1 - k) * Math.min(1, k * 12) * p.alpha;
        pen.drawImage(puff, p.x - size / 2, p.y - size / 2, size, size);
      } else if (p.kind === 'spark') {
        pen.globalAlpha = 1 - k;
        pen.strokeStyle = p.color;
        pen.lineWidth = p.size;
        pen.beginPath();
        pen.moveTo(p.x, p.y);
        pen.lineTo(p.x - p.vx * 0.022, p.y - p.vy * 0.022);
        pen.stroke();
      } else {
        // Чешуйка латуни: переворачивается в воздухе и ловит свет
        const flip = Math.cos(p.spin + p.age * p.turn);
        pen.globalAlpha = Math.min(1, (1 - k) * 4);
        pen.fillStyle = flip > 0 ? '#f3d899' : '#a87a33';
        pen.fillRect(p.x - p.size / 2, p.y - (p.size * Math.abs(flip)) / 2, p.size, Math.max(1, p.size * Math.abs(flip)));
      }
    }

    function frame(now) {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (now < dustUntil && items.length < 150) spawnDust();
      pen.clearRect(0, 0, innerWidth, innerHeight);
      items = items.filter((p) => {
        p.age += dt;
        if (p.age >= p.life) return false;
        p.vx *= 1 - p.drag * dt;
        p.vy = p.vy * (1 - p.drag * dt) + p.pull * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        draw(p, p.age / p.life);
        return true;
      });
      pen.globalAlpha = 1;
      running = items.length > 0 || now < dustUntil;
      if (running) requestAnimationFrame(frame);
      else pen.clearRect(0, 0, innerWidth, innerHeight);
    }

    function run() {
      if (running) return;
      running = true;
      resize();
      last = performance.now();
      requestAnimationFrame(frame);
    }

    function spawnDust() {
      items.push({
        kind: 'dust', x: rnd(0, innerWidth), y: -12, vx: rnd(-18, 18), vy: rnd(50, 120),
        drag: 0.1, pull: 14, size: rnd(4, 9), spin: rnd(0, 6), turn: rnd(2, 6), age: 0, life: rnd(5, 8),
      });
    }

    window.addEventListener('resize', () => { if (running) resize(); });

    return {
      shot(x, y, scale) {
        for (let i = 0; i < 26; i++) {
          items.push({
            kind: 'smoke', x, y: y + rnd(-5, 5), vx: rnd(10, 560) * scale, vy: rnd(-110, 60) * scale,
            drag: 2.3, pull: -34, size: rnd(34, 76) * scale, alpha: rnd(0.25, 0.65), age: 0, life: rnd(1.1, 2.7),
          });
        }
        for (let i = 0; i < 22; i++) {
          items.push({
            kind: 'spark', x, y, vx: rnd(160, 760) * scale, vy: rnd(-250, 230) * scale,
            drag: 2.6, pull: 330, size: rnd(1.4, 3), color: i % 3 ? '#ffc45e' : '#fff0c0', age: 0, life: rnd(0.2, 0.6),
          });
        }
        run();
      },
      dust(ms) {
        dustUntil = performance.now() + ms;
        run();
      },
      clear() {
        items = [];
        dustUntil = 0;
      },
    };
  })();

  /* ═════════ Анимации револьвера ═════════ */

  /** Разгон, долгое замедление. Скорость непрерывна в точке перехода. */
  const spinCurve = (() => {
    const a = 0.2;
    const n = 2.6;
    const b = 1 / ((1 - a) ** (n - 1) * ((n * a) / 2 + 1 - a));
    const c = (n * b * (1 - a) ** (n - 1)) / (2 * a);
    return (k) => (k < a ? c * k * k : 1 - b * (1 - k) ** n);
  })();

  async function animateLoad(bullets) {
    // Места патронов на рисунке всегда одни и те же и не связаны с настоящей зарядкой.
    const spots = [0, 3, 1, 4, 2].slice(0, bullets);
    gun.reset();

    if (calm.matches) {
      spots.forEach((spot) => sceneDrum.placeRound(spot, ORBIT, 1, 1));
      sound.play('insert');
      await sleep(500);
      sceneDrum.clear();
      await animateSpin();
      return;
    }

    await Promise.all(spots.map(async (spot, i) => {
      await sleep(i * 130);
      await tween(260, (k) => {
        const e = easeOut(k);
        sceneDrum.placeRound(spot, 150 - (150 - ORBIT) * e, 1.7 - 0.7 * e, Math.min(1, k * 3));
      });
      sound.play('insert');
    }));

    await animateSpin();
  }

  /** Прокрутка: разгон, замедление, чёткая остановка. Не зависит от исхода. */
  async function animateSpin() {
    if (calm.matches) {
      await tween(500, (k) => gun.turn(easeInOut(k) * STEP));
      sound.play('lock');
      return;
    }

    const total = 360 * 4;
    let before = 0;
    let beforeAt = performance.now();
    let hidden = false;
    let tickAt = 0;
    await tween(1900, (k) => {
      const now = performance.now();
      const angle = spinCurve(k) * total;
      const speed = ((angle - before) / Math.max(1, now - beforeAt)) * 1000;
      if (Math.floor(angle / STEP) !== Math.floor(before / STEP) && now - tickAt > 32) {
        sound.play('tick');
        tickAt = now;
      }
      before = angle;
      beforeAt = now;
      gun.turn(angle);
      sceneDrum.setBlur(k >= 1 ? 0 : clamp((speed - 380) / 620, 0, 1));
      // Каморы закрываются на полной скорости, пока круг смазан.
      if (!hidden && k > 0.2) {
        hidden = true;
        sceneDrum.clear();
      }
    });
    sound.play('lock');
    await tween(170, (k) => gun.turn(total + Math.sin(k * Math.PI * 2) * 3.5 * (1 - k)));
    gun.turn(total);
  }

  /** Взвод и пауза. Одинаковы для любого исхода. */
  async function animateTension() {
    const quick = calm.matches;
    sound.play('cock');
    await tween(quick ? 200 : 380, (k) => {
      gun.hammer(-30 * easeInOut(k));
      gun.trigger(7 * easeInOut(k));
    });
    $('scene').classList.add('tense');
    if (!quick) sound.play('pulse');
    await sleep(quick ? 600 : 1000);
    await tween(70, (k) => {
      gun.trigger(7 + 13 * k);
      gun.hammer(-30 * (1 - k * k));
    });
  }

  async function animateBlank() {
    sound.play('dry');
    if (calm.matches) return;
    await tween(320, (k) => {
      const swing = Math.sin(k * Math.PI * 3) * (1 - k);
      gun.move(-5 * swing, 0, -1.4 * swing);
      gun.trigger(20 * (1 - k));
    });
  }

  async function animateBang() {
    const scene = $('scene');
    scene.classList.add('hit');
    sound.play('bang');
    if (calm.matches) return;

    const muzzle = $('gun-muzzle').getBoundingClientRect();
    fx.shot(muzzle.left, muzzle.top, clamp($('gun').getBoundingClientRect().width / 560, 0.5, 1));
    scene.classList.add('flash', 'shake');
    await tween(820, (k) => {
      const kick = k < 0.1 ? k / 0.1 : (1 - (k - 0.1) / 0.9) ** 2.4;
      gun.move(-46 * kick, -8 * kick, -17 * kick);
      gun.flash(k < 0.16 ? 1 - (k / 0.16) ** 2 : 0, 0.7 + k * 3.4);
      gun.trigger(20 * (1 - k));
    });
    scene.classList.remove('flash', 'shake');
  }

  async function animateAdvance() {
    const from = gun.angle;
    await tween(calm.matches ? 200 : 380, (k) => gun.turn(from + STEP * easeInOut(k)));
    gun.trigger(0);
    sound.play('tick');
  }

  /* ═════════ Экраны и окна ═════════ */

  let busy = false;       // идёт анимация, нажатия не принимаются
  let openLayer = null;   // открытое окно поверх стола

  function setBusy(value) {
    busy = value;
    $('fire').disabled = $('fire-next').disabled = value;
    // После прокрутки остаётся только выстрел.
    $('spin').disabled = $('fire-cancel').disabled = value || Boolean(game?.spun);
    syncInert();
  }

  function syncInert() {
    $('app').inert = busy || openLayer !== null;
    document.documentElement.classList.toggle('locked', openLayer !== null);
  }

  function showScreen(id) {
    for (const name of ['lobby', 'game', 'winner']) $(name).hidden = name !== id;
    window.scrollTo(0, 0);
  }

  function openOverlay(id, focusNode) {
    if (openLayer && openLayer !== $(id)) openLayer.hidden = true;
    openLayer = $(id);
    openLayer.hidden = false;
    openLayer.scrollTop = 0;
    syncInert();
    (focusNode || openLayer).focus({ preventScroll: true });
  }

  function closeOverlay() {
    if (openLayer) openLayer.hidden = true;
    openLayer = null;
    syncInert();
  }

  /** Список, который рисуется порциями: сотни и тысячи строк не подвешивают страницу. */
  function lazyList(box, make) {
    const tail = el('div');
    tail.style.height = '1px';
    box.after(tail);
    let length = 0;

    const watcher = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) grow(box.children.length + CHUNK);
    }, { rootMargin: '900px' });

    function grow(upTo) {
      const part = document.createDocumentFragment();
      const end = Math.min(length, upTo);
      for (let i = box.children.length; i < end; i++) part.append(make(i));
      box.append(part);
      watcher.unobserve(tail);
      if (box.children.length < length) watcher.observe(tail);
    }

    return {
      set(count, fresh) {
        length = count;
        if (fresh) box.replaceChildren();
        while (box.children.length > length) box.lastElementChild.remove();
        grow(Math.max(CHUNK, box.children.length));
      },
      get(index) {
        if (index >= box.children.length) grow(index + 1);
        return box.children[index];
      },
      get rendered() { return [...box.children]; },
    };
  }

  const fold = (text) => text.toLocaleLowerCase('ru');

  function searchPlayers(indices, query) {
    const needle = fold(query.trim());
    return needle ? indices.filter((i) => fold(game.players[i].name).includes(needle)) : indices;
  }

  /* ═════════ Экран 1. Лобби ═════════ */

  const lobby = { count: MIN_PLAYERS, names: [], bullets: 1, mode: 'caught', show: true, spin: false };

  function cleanName(raw) {
    const text = String(raw ?? '')
      .replace(/[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length <= NAME_MAX ? text : [...text].reduce(
      (kept, char) => (kept.length + char.length <= NAME_MAX ? kept + char : kept), '',
    ).trim();
  }

  const defaultName = (index) => `Игрок ${index + 1}`;
  const finalName = (index) => cleanName(lobby.names[index]) || defaultName(index);

  function loadLobby() {
    const raw = readStore(KEY_LOBBY);
    if (!raw || typeof raw !== 'object') return;
    if (Number.isInteger(raw.count) && raw.count >= MIN_PLAYERS && raw.count <= 999999) lobby.count = raw.count;
    if (Array.isArray(raw.names)) lobby.names = raw.names.map(cleanName);
    if (Number.isInteger(raw.bullets) && raw.bullets >= 1 && raw.bullets < CHAMBERS) lobby.bullets = raw.bullets;
    if (Object.hasOwn(MODES, raw.mode)) lobby.mode = raw.mode;
    if (typeof raw.show === 'boolean') lobby.show = raw.show;
    if (typeof raw.spin === 'boolean') lobby.spin = raw.spin;
  }

  const saveLobby = () => writeStore(KEY_LOBBY, lobby);

  const nameList = lazyList($('names'), (index) => {
    const row = el('li', 'name-row');
    const input = el('input');
    input.type = 'text';
    input.maxLength = NAME_MAX;
    input.autocomplete = 'off';
    input.enterKeyHint = 'next';
    input.placeholder = defaultName(index);
    input.value = lobby.names[index] || '';
    input.dataset.index = index;
    input.setAttribute('aria-label', `Имя игрока ${index + 1}`);
    row.append(el('span', 'name-num', String(index + 1)), input);
    return row;
  });

  /** Возвращает карту «номер поля → номер игрока, у которого уже есть это имя». */
  function findDuplicates() {
    const clashes = new Map();
    const seen = new Map();
    const limit = Math.min(lobby.count, lobby.names.length);
    for (let i = 0; i < limit; i++) {
      const name = cleanName(lobby.names[i]);
      if (!name) continue;
      const key = fold(name);
      if (seen.has(key)) {
        clashes.set(i, seen.get(key));
        continue;
      }
      seen.set(key, i);
      // «Игрок 5», вписанный вручную, совпадёт с пустым полем пятого игрока.
      const auto = /^игрок ([1-9]\d*)$/.exec(key);
      const other = auto ? Number(auto[1]) - 1 : i;
      if (other !== i && other < lobby.count && !cleanName(lobby.names[other])) clashes.set(i, other);
    }
    return clashes;
  }

  function checkNames() {
    const clashes = findDuplicates();
    nameList.rendered.forEach((row, index) => {
      const input = row.querySelector('input');
      const old = row.querySelector('.error');
      if (!clashes.has(index)) {
        if (old) {
          old.remove();
          input.removeAttribute('aria-invalid');
          input.removeAttribute('aria-describedby');
        }
        return;
      }
      const note = old || el('p', 'error');
      note.id = `name-error-${index}`;
      note.textContent = `Такое имя уже у игрока ${clashes.get(index) + 1}`;
      if (!old) row.append(note);
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', note.id);
    });
    if (!clashes.size) $('lobby-error').textContent = '';
    $('names-clear').hidden = !lobby.names.some(Boolean);
    return clashes;
  }

  function setCount(count, keepField) {
    lobby.count = clamp(count, MIN_PLAYERS, 999999);
    if (!keepField) $('count').value = lobby.count;
    $('count-minus').disabled = lobby.count <= MIN_PLAYERS;
    nameList.set(lobby.count);
    checkNames();
    saveLobby();
  }

  function showBullets() {
    lobbyDrum.clear();
    for (let i = 0; i < lobby.bullets; i++) lobbyDrum.placeRound(i, ORBIT, 1, 1);
    const empty = CHAMBERS - lobby.bullets;
    $('bullets-note').textContent = `${counted(lobby.bullets, 'пуля', 'пули', 'пуль')}, `
      + counted(empty, 'пустая камора', 'пустые каморы', 'пустых камор');
  }

  function openLobby() {
    game = null;
    dropStore(KEY_GAME);
    fx.clear();
    showScreen('lobby');
    document.querySelector(`input[name="bullets"][value="${lobby.bullets}"]`).checked = true;
    document.querySelector(`input[name="mode"][value="${lobby.mode}"]`).checked = true;
    $('show-shots').checked = lobby.show;
    $('allow-spin').checked = lobby.spin;
    showBullets();
    nameList.set(0, true);
    setCount(lobby.count);
  }

  function startFromLobby() {
    if (busy || game) return;
    const clashes = checkNames();
    if (clashes.size) {
      $('lobby-error').textContent = 'Имена не должны повторяться.';
      const input = nameList.get(clashes.keys().next().value).querySelector('input');
      checkNames();
      input.focus();
      return;
    }
    startGame({
      names: Array.from({ length: lobby.count }, (_, i) => finalName(i)),
      bullets: lobby.bullets,
      mode: lobby.mode,
      show: lobby.show,
      spin: lobby.spin,
    });
  }

  /* ═════════ Экран 2. Стол ═════════ */

  let visible = [];   // номера игроков, которые проходят поиск

  const cardList = lazyList($('cards'), (position) => {
    const index = visible[position];
    const item = el('li');
    const card = el('button', 'card');
    card.type = 'button';
    card.dataset.index = index;
    const name = el('span', 'card-name');
    name.append(el('span', 'strike', game.players[index].name));
    card.append(name, el('span', 'card-status'));
    if (game.show) card.append(el('span', 'card-shots'));
    item.append(card);
    paintCard(card);
    return item;
  });

  function paintCard(card) {
    const player = game.players[Number(card.dataset.index)];
    card.disabled = !player.alive;
    card.classList.toggle('dead', !player.alive);
    card.querySelector('.card-status').textContent = player.alive ? 'Жив' : 'Мёртв';
    if (game.show) {
      // С прокруткой выстрелов из одного револьвера бывает больше шести.
      const limit = game.spin ? '' : `/${CHAMBERS}`;
      card.querySelector('.card-shots').textContent = `Выстрелов: ${player.shots}${limit}`;
    }
  }

  function filterCards() {
    visible = searchPlayers([...game.players.keys()], $('game-search').value);
    cardList.set(visible.length, true);
    $('cards-empty').hidden = visible.length > 0;
  }

  function paintAlive() {
    $('game-alive').textContent = `В живых: ${game.alive} из ${game.players.length}`;
  }

  function openTable() {
    const large = game.players.length >= COMPACT_FROM;
    showScreen('game');
    $('game').classList.toggle('compact', large);
    $('game-search-row').hidden = !large;
    $('game-search').value = '';
    $('game-mode').textContent = MODES[game.mode];
    $('game-hint').textContent = game.mode === 'caught'
      ? 'Нажмите на игрока, которого поймали на лжи.'
      : 'Нажмите на игрока, который поймал лжеца.';
    paintAlive();
    filterCards();
  }

  function focusCard(index) {
    const position = visible.indexOf(index);
    const card = position >= 0 ? cardList.get(position).firstElementChild : null;
    (card && !card.disabled ? card : $('game-hint')).focus({ preventScroll: true });
  }

  async function startGame(settings) {
    if (busy) return;
    game = createGame(settings);
    saveGame();
    fx.clear();
    setBusy(true);
    openTable();
    await playLoad('Револьверы заряжаются', '',
      `У каждого свой револьвер, в барабане ${counted(game.bullets, 'пуля', 'пули', 'пуль')}.`);
    closeOverlay();
    setBusy(false);
    $('game-hint').focus({ preventScroll: true });
  }

  function pickCard(index) {
    if (busy || openLayer || !game || game.pending || game.spun || game.alive < 2) return;
    if (!game.players[index]?.alive) return;
    if (game.mode === 'caught') openShot(index, index);
    else openPicker(index);
  }

  /* ═════════ Выбор цели ═════════ */

  let pickerShooter = -1;
  let targets = [];

  const targetList = lazyList($('targets'), (position) => {
    const item = el('li');
    const button = el('button', 'target', game.players[targets[position]].name);
    button.type = 'button';
    button.dataset.index = targets[position];
    item.append(button);
    return item;
  });

  function filterTargets() {
    const others = [...game.players.keys()].filter((i) => i !== pickerShooter && game.players[i].alive);
    targets = searchPlayers(others, $('picker-search').value);
    targetList.set(targets.length, true);
    $('targets-empty').hidden = targets.length > 0;
  }

  function openPicker(shooter) {
    pickerShooter = shooter;
    const name = game.players[shooter].name;
    $('picker-title').textContent = `Стреляет ${name}`;
    $('picker-self-name').textContent = name;
    $('picker-search').value = '';
    $('picker-search-row').hidden = game.alive < COMPACT_FROM;
    openOverlay('picker');
    filterTargets();
  }

  function cancelPicker() {
    closeOverlay();
    focusCard(pickerShooter);
  }

  function pickTarget(index) {
    if (busy || openLayer !== $('picker')) return;
    if (canShoot(game, pickerShooter, index)) openShot(pickerShooter, index);
  }

  /* ═════════ Сцена ═════════ */

  let aim = null;   // выбранные, но ещё не выстрелившие { shooter, target }

  function setupScene({ title, role, shooter, target, note, loading }) {
    const scene = $('scene');
    scene.classList.remove('tense', 'hit', 'flash', 'shake');
    scene.classList.toggle('loading', Boolean(loading));
    $('scene-title').textContent = title;
    $('duel').hidden = !shooter;
    $('duel').classList.toggle('solo', !target);
    $('duel-role').textContent = role || '';
    $('duel-shooter').textContent = shooter || '';
    $('duel-target').textContent = target || '';
    $('duel-to').hidden = !target;
    $('duel-arrow').toggleAttribute('hidden', !target);
    for (const id of ['duel-shooter', 'duel-target']) $(id).classList.remove('struck', 'fresh');
    $('scene-note').textContent = note || '';
    $('result').className = 'result';
    $('result-word').textContent = '';
    $('result-text').textContent = '';
    $('scene-actions').hidden = Boolean(loading);
    $('fire').hidden = $('fire-cancel').hidden = false;
    $('spin').hidden = !game.spin;
    scene.classList.toggle('can-spin', game.spin && !loading);
    $('fire-next').hidden = true;
    gun.reset();
  }

  function setupShot(shooter, target) {
    const self = shooter === target;
    setupScene({
      title: MODES[game.mode],
      role: self ? 'Стреляет в себя' : 'Стреляет',
      shooter: game.players[shooter].name,
      target: self ? '' : game.players[target].name,
    });
  }

  async function playLoad(title, name, note) {
    setupScene({ title, role: 'Стрелок', shooter: name, note, loading: true });
    openOverlay('scene');
    await sleep(calm.matches ? 100 : 220);
    await animateLoad(game.bullets);
    await sleep(700);
  }

  function aimNote() {
    if (game.spun) return 'Патроны перемешаны. Осталось нажать.';
    return game.spin
      ? 'Прокрутите барабан или стреляйте сразу.'
      : 'Барабан уже остановился. Осталось нажать.';
  }

  /** Сцена перед выстрелом. После обновления страницы открывается и с уже прокрученным барабаном. */
  function openShot(shooter, target) {
    if (busy || !canShoot(game, shooter, target)) return;
    aim = { shooter, target };
    setupShot(shooter, target);
    $('scene-note').textContent = aimNote();
    setBusy(false);
    openOverlay('scene');
  }

  async function spinBeforeShot() {
    if (busy || !aim || !spinGun(game, aim.shooter, aim.target)) return;
    saveGame();   // новое положение записано до первого кадра анимации
    setBusy(true);
    $('scene').focus({ preventScroll: true });
    $('scene-note').textContent = '';
    await animateSpin();
    $('scene-note').textContent = aimNote();
    setBusy(false);
    $('fire').focus({ preventScroll: true });
  }

  function cancelShot() {
    if (busy || !aim || game.spun) return;
    const { shooter } = aim;
    aim = null;
    if (game.mode === 'catcher') {
      openPicker(shooter);
      return;
    }
    closeOverlay();
    focusCard(shooter);
  }

  function showResult({ target, live, shooter }, fresh) {
    const name = game.players[target].name;
    $('scene-note').textContent = '';
    $('result').classList.add(live ? 'live' : 'blank');
    $('result-word').textContent = live ? 'БОЕВОЙ' : 'ХОЛОСТОЙ';
    $('result-text').textContent = live ? `${name} выбывает из игры` : `${name} остаётся за столом`;
    if (live) {
      const label = $(shooter === target ? 'duel-shooter' : 'duel-target');
      label.classList.add('struck');
      label.classList.toggle('fresh', fresh);
    }
  }

  function offerNext() {
    $('fire').hidden = $('fire-cancel').hidden = $('spin').hidden = true;
    $('fire-next').hidden = false;
    setBusy(false);
    $('fire-next').focus({ preventScroll: true });
  }

  async function fire() {
    if (busy || !aim || !canShoot(game, aim.shooter, aim.target)) return;
    const { shooter, target } = aim;
    aim = null;
    setBusy(true);
    const shot = resolveShot(game, shooter, target);
    saveGame();   // исход записан до первого кадра анимации
    $('scene').focus({ preventScroll: true });
    $('scene-note').textContent = '';

    await animateTension();
    showResult(shot, true);
    await (shot.live ? animateBang() : animateBlank());
    await animateAdvance();
    $('scene').classList.remove('tense');
    await sleep(200);
    offerNext();
  }

  /** После обновления страницы посреди выстрела сразу показываем записанный исход. */
  function resumeShot() {
    const { shooter, target, live } = game.pending;
    setupShot(shooter, target);
    if (live) $('scene').classList.add('hit');
    showResult(game.pending, false);
    openOverlay('scene');
    offerNext();
  }

  async function finishShot() {
    if (busy || !game?.pending) return;
    const { shooter, target, live, reload } = game.pending;
    game.pending = null;
    saveGame();
    setBusy(true);
    fx.clear();

    if (reload) {
      await playLoad('Револьвер перезаряжается', game.players[shooter].name,
        `Снова ${counted(game.bullets, 'пуля', 'пули', 'пуль')} в барабане.`);
    }

    closeOverlay();
    if ($('game-search').value) {
      $('game-search').value = '';
      filterCards();
    } else {
      for (const index of new Set([shooter, target])) paintCard(cardList.get(index).firstElementChild);
    }
    paintAlive();

    if (live) {
      const card = cardList.get(target).firstElementChild;
      card.classList.add('just-died');
      card.scrollIntoView({ block: 'center', behavior: calm.matches ? 'auto' : 'smooth' });
      setTimeout(() => card.classList.remove('just-died'), 1600);
    }
    if (game.alive === 1) {
      await sleep(1700);
      setBusy(false);
      openWinner();
      return;
    }
    setBusy(false);
    focusCard(shooter);
  }

  /* ═════════ Конец игры ═════════ */

  function openWinner() {
    showScreen('winner');
    $('winner-name').textContent = game.players.find((p) => p.alive).name;
    $('winner-name').focus({ preventScroll: true });
    sound.play('win');
    if (!calm.matches) fx.dust(7000);
  }

  function playAgain() {
    if (busy || !game) return;
    startGame({
      names: game.players.map((p) => p.name),
      bullets: game.bullets,
      mode: game.mode,
      show: game.show,
      spin: game.spin,
    });
  }

  function cancelConfirm() {
    closeOverlay();
    $('end').focus({ preventScroll: true });
  }

  /* ═════════ События ═════════ */

  document.addEventListener('pointerdown', sound.wake, { passive: true });
  document.addEventListener('pointerup', sound.wake, { passive: true });
  document.addEventListener('keydown', sound.wake);

  function paintSound() {
    $('sound').setAttribute('aria-pressed', String(sound.on));
    $('sound').title = sound.on ? 'Выключить звук' : 'Включить звук';
  }
  $('sound').addEventListener('click', () => {
    sound.toggle();
    paintSound();
  });

  $('count-minus').addEventListener('click', () => setCount(lobby.count - 1));
  $('count-plus').addEventListener('click', () => setCount(lobby.count + 1));
  $('count').addEventListener('input', () => {
    const field = $('count');
    field.value = field.value.replace(/\D/g, '');
    // «1» может быть началом «12», поэтому меньшие числа ждут конца ввода.
    if (Number(field.value) >= MIN_PLAYERS) setCount(Number(field.value), true);
  });
  $('count').addEventListener('change', () => {
    const typed = $('count').value;
    setCount(typed === '' ? lobby.count : Number(typed));
  });
  $('count').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') $('count').blur();
  });

  $('names').addEventListener('input', (event) => {
    const index = Number(event.target.dataset.index);
    while (lobby.names.length < index) lobby.names.push('');
    lobby.names[index] = event.target.value.slice(0, NAME_MAX);
    checkNames();
    saveLobby();
  });
  $('names').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    const next = Number(event.target.dataset.index) + 1;
    if (next < lobby.count) nameList.get(next).querySelector('input').focus();
    else $('start').focus();
    event.preventDefault();
  });
  $('names-clear').addEventListener('click', () => {
    lobby.names = [];
    nameList.set(lobby.count, true);
    checkNames();
    saveLobby();
    nameList.get(0).querySelector('input').focus();
  });

  $('bullets').addEventListener('change', (event) => {
    lobby.bullets = Number(event.target.value);
    showBullets();
    saveLobby();
  });
  document.querySelectorAll('input[name="mode"]').forEach((input) => {
    input.addEventListener('change', () => {
      lobby.mode = input.value;
      saveLobby();
    });
  });
  $('show-shots').addEventListener('change', (event) => {
    lobby.show = event.target.checked;
    saveLobby();
  });
  $('allow-spin').addEventListener('change', (event) => {
    lobby.spin = event.target.checked;
    saveLobby();
  });
  $('start').addEventListener('click', startFromLobby);

  $('cards').addEventListener('click', (event) => {
    const card = event.target.closest('.card');
    if (card) pickCard(Number(card.dataset.index));
  });
  $('game-search').addEventListener('input', filterCards);
  $('end').addEventListener('click', () => {
    if (!busy && !openLayer) openOverlay('confirm', $('confirm-no'));
  });
  $('confirm-no').addEventListener('click', cancelConfirm);
  $('confirm-yes').addEventListener('click', () => {
    closeOverlay();
    openLobby();
  });

  $('picker-self').addEventListener('click', () => pickTarget(pickerShooter));
  $('targets').addEventListener('click', (event) => {
    const button = event.target.closest('.target');
    if (button) pickTarget(Number(button.dataset.index));
  });
  $('picker-search').addEventListener('input', filterTargets);
  $('picker-cancel').addEventListener('click', cancelPicker);

  $('spin').addEventListener('click', spinBeforeShot);
  $('fire').addEventListener('click', fire);
  $('fire-cancel').addEventListener('click', cancelShot);
  $('fire-next').addEventListener('click', finishShot);

  $('again').addEventListener('click', playAgain);
  $('new-lobby').addEventListener('click', openLobby);

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || busy || !openLayer) return;
    if (openLayer === $('picker')) cancelPicker();
    else if (openLayer === $('confirm')) cancelConfirm();
    else cancelShot();
  });

  /* ═════════ Запуск ═════════ */

  paintSound();
  loadLobby();
  game = restoreGame();
  if (!game) {
    openLobby();
  } else if (game.pending) {
    openTable();
    resumeShot();
  } else if (game.spun) {
    openTable();
    openShot(game.spun.shooter, game.spun.target);
  } else if (game.alive === 1) {
    openWinner();
  } else {
    openTable();
  }
})();
