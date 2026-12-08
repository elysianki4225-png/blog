/**
 * 文章特效运行时（仅文章详情页加载）。
 *
 * 三层结构：
 *   1. 预设（effect_preset）：内置实现，无用户代码。
 *   2. 自定义 CSS（effect_css）：服务端已加 .post-scope 前缀，直接注入 <style>，只影响正文容器。
 *   3. 自定义 JS（effect_js）：不进主文档！iframe sandbox="allow-scripts" + CSP default-src 'none'，
 *      不透明源——永远拿不到父页 DOM/Cookie/localStorage，也不能发起网络请求。
 *
 * 用法：
 *   import { applyPostEffects } from '../../shared/effects.js';
 *   const cleanup = applyPostEffects(post);  // post = /api/posts/{slug} 响应
 */

/* ---------- 通用：画布覆盖层 ---------- */
function createOverlay(host) {
  const overlay = document.createElement('div');
  overlay.className = 'effect-overlay';
  overlay.setAttribute('aria-hidden', 'true');
  host.appendChild(overlay);
  return overlay;
}

function fitCanvas(overlay) {
  const canvas = document.createElement('canvas');
  canvas.className = 'effect-canvas';
  canvas.width = Math.max(1, overlay.clientWidth || 320);
  canvas.height = Math.max(1, overlay.clientHeight || 240);
  overlay.appendChild(canvas);
  return canvas;
}

/** 启动画布循环；draw(ctx, dtSeconds, canvas)；返回 cleanup */
function runCanvas(host, draw) {
  const overlay = createOverlay(host);
  const canvas = fitCanvas(overlay);
  const ctx = canvas.getContext && canvas.getContext('2d');
  if (!ctx) {
    // jsdom / 无 canvas 环境：保留覆盖层 DOM 但不跑循环
    return () => overlay.remove();
  }
  let raf = 0;
  let last = performance.now();
  let disposed = false;
  const step = (now) => {
    if (disposed) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    draw(ctx, dt, canvas);
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
  const onResize = () => {
    canvas.width = Math.max(1, overlay.clientWidth);
    canvas.height = Math.max(1, overlay.clientHeight);
  };
  window.addEventListener('resize', onResize);
  return () => {
    disposed = true;
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', onResize);
    overlay.remove();
  };
}

/* ---------- 预设实现 ---------- */
const PRESETS = {
  sakura(host) {
    const spawn = (h, startY) => ({
      x: Math.random() * (host.clientWidth || 600),
      y: startY ?? -20 - Math.random() * 160,
      vx: (Math.random() - 0.5) * 30,
      vy: 42 + Math.random() * 55,
      r: 4 + Math.random() * 5,
      rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 2.2,
      phase: Math.random() * Math.PI * 2,
      hue: 340 + Math.random() * 20,
    });
    let petals = null;
    return runCanvas(host, (ctx, dt, canvas) => {
      if (!petals) petals = Array.from({ length: 34 }, () => spawn(canvas.height));
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const p of petals) {
        p.y += p.vy * dt;
        p.x += Math.sin(p.y / 46 + p.phase) * 0.6 + p.vx * dt;
        p.rot += p.vr * dt;
        if (p.y > canvas.height + 20) Object.assign(p, spawn(canvas.height, -20));
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = `hsl(${p.hue} 85% 82%)`;
        ctx.beginPath();
        ctx.ellipse(0, 0, p.r, p.r * 0.62, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    });
  },

  fireworks(host) {
    let rockets = [];
    let sparks = [];
    let timer = 0.2;
    return runCanvas(host, (ctx, dt, canvas) => {
      ctx.fillStyle = 'rgba(10, 10, 24, 0.22)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      timer -= dt;
      if (timer <= 0 && rockets.length < 3) {
        rockets.push({
          x: canvas.width * (0.2 + Math.random() * 0.6),
          y: canvas.height,
          vy: -(canvas.height * 0.52 + Math.random() * canvas.height * 0.22),
          hue: (Math.random() * 360) | 0,
        });
        timer = 0.45 + Math.random() * 0.8;
      }
      rockets = rockets.filter((r) => {
        r.y += r.vy * dt;
        r.vy += canvas.height * 0.9 * dt;
        ctx.fillStyle = `hsl(${r.hue} 90% 65%)`;
        ctx.fillRect(r.x - 1.5, r.y, 3, 10);
        if (r.vy > -canvas.height * 0.08) {
          for (let i = 0; i < 44; i++) {
            const a = (Math.PI * 2 * i) / 44;
            const sp = canvas.height * (0.08 + Math.random() * 0.12);
            sparks.push({ x: r.x, y: r.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 1, hue: r.hue });
          }
          return false;
        }
        return true;
      });
      sparks = sparks.filter((s) => {
        s.vy += canvas.height * 0.32 * dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.life -= dt * 0.72;
        if (s.life <= 0) return false;
        ctx.globalAlpha = Math.max(s.life, 0);
        ctx.fillStyle = `hsl(${s.hue} 95% 70%)`;
        ctx.fillRect(s.x - 1.6, s.y - 1.6, 3.2, 3.2);
        ctx.globalAlpha = 1;
        return true;
      });
    });
  },

  confetti(host) {
    const colors = ['#F2B8B5', '#AECBFA', '#C4EED0', '#FDE293', '#E3D3FD', '#F9ABAB'];
    const pieces = Array.from({ length: 56 }, () => ({
      x: Math.random() * 1200,
      y: -40 - Math.random() * 600,
      w: 6 + Math.random() * 8,
      h: 10 + Math.random() * 14,
      vy: 46 + Math.random() * 58,
      vx: (Math.random() - 0.5) * 40,
      color: colors[(Math.random() * colors.length) | 0],
      rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 3,
    }));
    return runCanvas(host, (ctx, dt, canvas) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const p of pieces) {
        p.y += p.vy * dt;
        p.x += p.vx * dt + Math.sin(p.y / 34) * 0.8;
        p.rot += p.vr * dt;
        if (p.y > canvas.height + 30) { p.y = -30; p.x = Math.random() * canvas.width; }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }
    });
  },

  stars(host) {
    const stars = Array.from({ length: 80 }, () => ({
      x: Math.random(), y: Math.random() * 0.65,
      r: Math.random() * 1.5 + 0.4,
      tw: Math.random() * Math.PI * 2,
      sp: 0.6 + Math.random() * 1.4,
    }));
    return runCanvas(host, (ctx, dt, canvas) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const s of stars) {
        s.tw += dt * s.sp;
        ctx.globalAlpha = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(s.tw));
        ctx.fillStyle = '#FFF8E1';
        ctx.beginPath();
        ctx.arc(s.x * canvas.width, s.y * canvas.height, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    });
  },

  matrix(host) {
    const font = 15;
    const glyphs = 'アァカサタナハマヤャラワガザダバパイィキシチニヒミリヰギジヂビピウゥクスツヌフムユュルン01';
    let drops = null;
    return runCanvas(host, (ctx, dt, canvas) => {
      if (!drops) drops = new Array(Math.max(1, Math.floor(canvas.width / font))).fill(0).map(() => Math.random() * (canvas.height / font));
      ctx.fillStyle = 'rgba(6, 18, 10, 0.12)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#2BE080';
      ctx.font = `${font}px ui-monospace, monospace`;
      for (let i = 0; i < drops.length; i++) {
        const ch = glyphs[(Math.random() * glyphs.length) | 0];
        ctx.fillText(ch, i * font, drops[i] * font);
        if (drops[i] * font > canvas.height && Math.random() > 0.975) drops[i] = 0;
        drops[i] += dt * 9;
      }
    });
  },

  fireflies(host) {
    const flies = Array.from({ length: 26 }, () => ({
      x: Math.random(), y: 0.3 + Math.random() * 0.7,
      r: 1.5 + Math.random() * 2.4,
      ph: Math.random() * Math.PI * 2,
      sp: 0.5 + Math.random() * 1.1,
      drift: (Math.random() - 0.5) * 0.5,
    }));
    return runCanvas(host, (ctx, dt, canvas) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const f of flies) {
        f.ph += dt * f.sp * 2;
        f.x += (Math.sin(f.ph * 0.7) * f.drift + Math.sin(f.ph * 0.31) * 0.35) * 0.01;
        f.y -= dt * 0.02;
        if (f.y < -0.05) { f.y = 1.05; f.x = Math.random(); }
        const glow = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(f.ph));
        ctx.globalAlpha = glow;
        ctx.shadowBlur = 12;
        ctx.shadowColor = '#D9F99D';
        ctx.fillStyle = '#EAFFA6';
        ctx.beginPath();
        ctx.arc(f.x * canvas.width, f.y * canvas.height, f.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }
      ctx.globalAlpha = 1;
    });
  },

  neon(host) {
    host.classList.add('neon-frame');
    return () => host.classList.remove('neon-frame');
  },

  ribbon(host) {
    const ribbon = document.createElement('div');
    ribbon.className = 'effect-ribbon';
    ribbon.innerHTML = '<span>本文已启用特效 ✦</span>';
    host.prepend(ribbon);
    return () => ribbon.remove();
  },
};

export const EFFECT_PRESETS = Object.keys(PRESETS);

/* ---------- 主入口 ---------- */

/**
 * @param {{ effect_preset?: string, effect_css?: string, effect_js?: string }} post
 * @returns {() => void} cleanup
 */
export function applyPostEffects(post) {
  const cleanups = [];
  const articleBody = document.getElementById('postContent');
  if (!articleBody) return () => {};
  const host = articleBody.closest('.article') || articleBody.parentElement;
  if (!host) return () => {};
  host.classList.add('effect-host');
  articleBody.classList.add('post-scope');

  // 1) 自定义 CSS（服务端已加 .post-scope 前缀）
  if (post.effect_css) {
    const style = document.createElement('style');
    style.dataset.postEffect = 'custom-css';
    style.textContent = post.effect_css;
    document.head.appendChild(style);
    cleanups.push(() => style.remove());
  }

  // 2) 预设
  const preset = (post.effect_preset || '').trim();
  if (preset && PRESETS[preset]) {
    cleanups.push(PRESETS[preset](host));
  }

  // 3) 自定义 JS（iframe 沙箱）
  if (post.effect_js) {
    const iframe = document.createElement('iframe');
    iframe.className = 'effect-js-frame';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('title', '文章特效');
    iframe.srcdoc = buildSandboxDocument(post.effect_js);
    host.appendChild(iframe);
    cleanups.push(() => iframe.remove());
  }

  return () => {
    for (const fn of cleanups.splice(0)) {
      try { fn(); } catch { /* 特效清理失败不影响阅读 */ }
    }
    host.classList.remove('effect-host');
  };
}

/** iframe 内的 HTML 外壳：CSP default-src 'none'，仅允许内联脚本/样式与 data: 图片 */
function buildSandboxDocument(userJs) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:">
<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}canvas{display:block}</style>
</head><body>
<script>
try {
${userJs}
} catch (e) { console.error('effect js error:', e); }
</script>
</body></html>`;
}
