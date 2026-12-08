//! 共享：主题色（accent）推导与运行时应用。
//!
//! 管理后台可改主题主色；这里把一个 #RRGGBB 推导成 light / dark 两套 M3 令牌，
//! 通过注入 <style id="accent-override"> 覆盖 tokens.css 里的默认蓝。
//! 博客前台与管理后台都引用本脚本；两端保证一致。

(function () {
  'use strict';

  var PREFER_FADE = 'blog-accent';

  function clamp01(v) { return Math.min(1, Math.max(0, v)); }

  function hexToHsl(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return null;
    var n = parseInt(m[1], 16);
    var r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b);
    var l = (max + min) / 2;
    var h = 0, s = 0;
    var d = max - min;
    if (d > 0) {
      s = d / (1 - Math.abs(2 * l - 1));
      switch (max) {
        case r: h = 60 * (((g - b) / d) % 6); break;
        case g: h = 60 * ((b - r) / d + 2); break;
        default: h = 60 * ((r - g) / d + 4);
      }
    }
    h = ((h % 360) + 360) % 360;
    return { h: h, s: s, l: l };
  }

  function hslToRgb(h, s, l) {
    h = (((h % 360) + 360) % 360) / 360;
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    var p = 2 * l - q;
    var f = function (t) {
      t = (((t % 1) + 1) % 1);
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map(function (v) { return Math.round(clamp01(v) * 255); });
  }

  function hslToHex(h, s, l) {
    return '#' + hslToRgb(h, clamp01(s), clamp01(l)).map(function (v) {
      return v.toString(16).padStart(2, '0');
    }).join('');
  }

  function triplet(h, s, l) {
    return hslToRgb(h, clamp01(s), clamp01(l)).join(' ');
  }

  /// 由一个种子色推导两套完整令牌
  function deriveAccent(hex) {
    var hsl = hexToHsl(hex);
    if (!hsl) return null;
    var h = hsl.h, s = Math.min(Math.max(hsl.s, 0.35), 0.8);
    var TH = (h + 18) % 360; // 相邻色相（而非对比色相），避免蓝种子派生出紫色
    var light = {
      primary: hslToHex(h, s, 0.34),
      onPrimary: '#ffffff',
      primaryContainer: hslToHex(h, Math.min(s + 0.06, 0.9), 0.88),
      onPrimaryContainer: hslToHex(h, s, 0.16),
      tertiary: hslToHex(TH, Math.min(s, 0.58), 0.42),
      tertiaryContainer: hslToHex(TH, Math.min(s, 0.48), 0.9),
      onTertiaryContainer: hslToHex(TH, Math.min(s, 0.52), 0.18),
      shadowTint: triplet(h, s, 0.16)
    };
    var dark = {
      primary: hslToHex(h, Math.min(s + 0.08, 0.88), 0.77),
      onPrimary: hslToHex(h, s, 0.13),
      primaryContainer: hslToHex(h, Math.min(s + 0.02, 0.75), 0.28),
      onPrimaryContainer: hslToHex(h, Math.min(s + 0.12, 0.95), 0.87),
      tertiary: hslToHex(TH, Math.min(s, 0.55), 0.73),
      tertiaryContainer: hslToHex(TH, Math.min(s, 0.46), 0.25),
      onTertiaryContainer: hslToHex(TH, Math.min(s, 0.5), 0.86),
      shadowTint: '0 0 0'
    };
    return { light: light, dark: dark };
  }

  function block(vars) {
    return Object.keys(vars).map(function (k) { return '  ' + k + ': ' + vars[k] + ';'; }).join('\n');
  }

  function tokens(v) {
    return {
      '--md-primary': v.primary,
      '--md-on-primary': v.onPrimary,
      '--md-primary-container': v.primaryContainer,
      '--md-on-primary-container': v.onPrimaryContainer,
      '--md-tertiary': v.tertiary,
      '--md-tertiary-container': v.tertiaryContainer,
      '--md-on-tertiary-container': v.onTertiaryContainer,
      '--shadow-tint': v.shadowTint
    };
  }

  function applyAccent(hex) {
    var derived = deriveAccent(hex);
    if (!derived) return false;
    // 双 :root 提升特异性，确保覆盖 tokens.css（经 @import 引入，位置在本 <style> 之后）
    var css = ':root:root{\n' + block(tokens(derived.light)) + '\n}\n:root:root[data-theme="dark"]{\n' + block(tokens(derived.dark)) + '\n}\n';
    var el = document.getElementById('accent-override');
    if (!el) {
      el = document.createElement('style');
      el.id = 'accent-override';
      document.head.appendChild(el);
    }
    el.textContent = css;
    try { localStorage.setItem(PREFER_FADE, hex); } catch (e) { /* ignore */ }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', derived.light.primary);
    return true;
  }

  /// 尽早应用缓存色（避免首屏闪蓝）
  function applyCachedAccent() {
    try {
      var cached = localStorage.getItem(PREFER_FADE);
      if (cached && hexToHsl(cached)) applyAccent(cached);
    } catch (e) { /* ignore */ }
  }

  window.BlogAccent = {
    apply: applyAccent,
    applyCached: applyCachedAccent,
    derive: deriveAccent,
  };
})();
