/* Dot2API neon field: theme switching, particle density and pointer interaction.
 * Self-contained; no network, no dependency on app.js. Preferences live in localStorage
 * (visual settings only — never credentials). */
(() => {
  'use strict';

  const THEMES = ['cyber', 'aqua', 'matrix', 'paper', 'ink'];
  const DENSITY = { off: 0, low: 0.5, medium: 1, high: 1.7 };
  const KEY_THEME = 'dot2api.fx.theme';
  const KEY_DENSITY = 'dot2api.fx.density';
  const MAX_PARTICLES = 170;
  const AREA_PER_PARTICLE = 16000;
  const LINK_DISTANCE = 120;
  const POINTER_RADIUS = 150;
  const POINTER_FORCE = 0.55;

  /** @param {string} key @param {string[]} allowed @param {string} fallback @returns {string} */
  function readPref(key, allowed, fallback) {
    try {
      const value = localStorage.getItem(key);
      return allowed.includes(value) ? value : fallback;
    } catch {
      return fallback;
    }
  }

  /** @param {string} key @param {string} value */
  function writePref(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Storage blocked (private mode / policy): the choice still applies for this page.
    }
  }

  const root = document.documentElement;
  const prefs = {
    theme: readPref(KEY_THEME, THEMES, 'cyber'),
    density: readPref(KEY_DENSITY, Object.keys(DENSITY), 'medium'),
  };
  // Applied before first paint (script is not deferred) to avoid a theme flash.
  root.dataset.theme = prefs.theme;

  function init() {
    const canvas = document.getElementById('neon-field');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const pointer = { x: 0, y: 0, active: false };
    let particles = [];
    let colors = readColors();
    let width = 0;
    let height = 0;
    let frame = 0;
    let resizeQueued = false;

    function readColors() {
      const style = getComputedStyle(root);
      return {
        a: style.getPropertyValue('--neon-a').trim() || '#ff2bd6',
        b: style.getPropertyValue('--neon-b').trim() || '#22f0ff',
      };
    }

    function makeParticle() {
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.08 + Math.random() * 0.28;
      const baseVx = Math.cos(angle) * speed;
      const baseVy = Math.sin(angle) * speed;
      return {
        x: Math.random() * width,
        y: Math.random() * height,
        vx: baseVx,
        vy: baseVy,
        baseVx,
        baseVy,
        radius: 0.7 + Math.random() * 1.8,
        tone: Math.random() < 0.5 ? 'a' : 'b',
        phase: Math.random() * Math.PI * 2,
      };
    }

    function targetCount() {
      const raw = (width * height / AREA_PER_PARTICLE) * DENSITY[prefs.density];
      return Math.min(MAX_PARTICLES, Math.round(raw));
    }

    function seed() {
      const count = targetCount();
      const missing = Math.max(0, count - particles.length);
      particles = [...particles.slice(0, count), ...Array.from({ length: missing }, makeParticle)];
    }

    function resize() {
      resizeQueued = false;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      seed();
      if (!frame) draw(0);
    }

    // Per-frame physics mutates particle positions in place on purpose: allocating
    // new objects 60x per second would create needless GC pressure.
    function step(p) {
      if (pointer.active) {
        const dx = p.x - pointer.x;
        const dy = p.y - pointer.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 0.01 && dist < POINTER_RADIUS) {
          const force = (1 - dist / POINTER_RADIUS) * POINTER_FORCE;
          p.vx += (dx / dist) * force;
          p.vy += (dy / dist) * force;
        }
      }
      p.vx += (p.baseVx - p.vx) * 0.03;
      p.vy += (p.baseVy - p.vy) * 0.03;
      p.x += p.vx;
      p.y += p.vy;
      if (p.x < -10) p.x = width + 10;
      else if (p.x > width + 10) p.x = -10;
      if (p.y < -10) p.y = height + 10;
      else if (p.y > height + 10) p.y = -10;
    }

    function drawLinks() {
      ctx.lineWidth = 0.7;
      ctx.strokeStyle = colors.a;
      for (let i = 0; i < particles.length; i += 1) {
        const p = particles[i];
        for (let j = i + 1; j < particles.length; j += 1) {
          const q = particles[j];
          const dist = Math.hypot(p.x - q.x, p.y - q.y);
          if (dist < LINK_DISTANCE) {
            ctx.globalAlpha = (1 - dist / LINK_DISTANCE) * 0.32;
            ctx.beginPath();
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(q.x, q.y);
            ctx.stroke();
          }
        }
      }
    }

    function drawPointerLinks() {
      if (!pointer.active) return;
      const reach = POINTER_RADIUS * 1.25;
      ctx.lineWidth = 0.9;
      ctx.strokeStyle = colors.b;
      for (const p of particles) {
        const dist = Math.hypot(p.x - pointer.x, p.y - pointer.y);
        if (dist < reach) {
          ctx.globalAlpha = (1 - dist / reach) * 0.55;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(pointer.x, pointer.y);
          ctx.stroke();
        }
      }
    }

    function drawParticles(time) {
      for (const p of particles) {
        const twinkle = 0.6 + 0.4 * Math.sin(time * 0.0015 + p.phase);
        ctx.fillStyle = colors[p.tone];
        ctx.globalAlpha = 0.12 * twinkle;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius * 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = twinkle;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function draw(time) {
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, width, height);
      drawLinks();
      drawPointerLinks();
      drawParticles(time);
      ctx.globalAlpha = 1;
    }

    function loop(time) {
      for (const p of particles) step(p);
      draw(time);
      frame = window.requestAnimationFrame(loop);
    }

    function stop() {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
    }

    function start() {
      stop();
      if (prefs.density === 'off') {
        ctx.clearRect(0, 0, width, height);
        canvas.hidden = true;
        return;
      }
      canvas.hidden = false;
      seed();
      if (reducedMotion.matches || document.hidden) {
        draw(0);
        return;
      }
      frame = window.requestAnimationFrame(loop);
    }

    function setTheme(value) {
      if (!THEMES.includes(value)) return;
      prefs.theme = value;
      root.dataset.theme = value;
      writePref(KEY_THEME, value);
      colors = readColors();
      if (!frame && !canvas.hidden) draw(0);
    }

    function setDensity(value) {
      if (!(value in DENSITY)) return;
      prefs.density = value;
      writePref(KEY_DENSITY, value);
      start();
    }

    function bindControls() {
      const themeSelect = document.getElementById('fx-theme');
      const densitySelect = document.getElementById('fx-density');
      if (themeSelect) {
        themeSelect.value = prefs.theme;
        themeSelect.addEventListener('change', () => setTheme(themeSelect.value));
      }
      if (densitySelect) {
        densitySelect.value = prefs.density;
        densitySelect.addEventListener('change', () => setDensity(densitySelect.value));
      }
    }

    window.addEventListener('resize', () => {
      if (resizeQueued) return;
      resizeQueued = true;
      window.requestAnimationFrame(resize);
    }, { passive: true });
    window.addEventListener('pointermove', (event) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.active = true;
    }, { passive: true });
    document.addEventListener('pointerleave', () => { pointer.active = false; });
    window.addEventListener('blur', () => { pointer.active = false; });
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
    reducedMotion.addEventListener('change', start);

    bindControls();
    resize();
    start();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
