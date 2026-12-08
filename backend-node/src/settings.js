// 站点设置：meta 读写、公共视图、应用（与 Go settings/settings.go 对应）。
import { getMeta, upsertMeta, getDb } from './db.js';

const DEFAULT_ACCENT = '#0b57d0';
const DEFAULT_SITE_NAME = 'Elysian Blog';
const DEFAULT_STORAGE_MODE = 'disk';

const SOCIAL_KEYS = ['github', 'telegram', 'email', 'qq'];

function runes(s) {
  return [...s].length;
}

function getOr(key, def) {
  const v = getMeta(key);
  return v === null ? def : v;
}

function boolMeta(b) {
  return b ? '1' : '0';
}

function isHexColor(s) {
  return /^#[0-9a-fA-F]{6}$/.test(s);
}

// load 读取全部设置，缺键回落。
export function load(fb) {
  let siteName = fb.siteName || '';
  if (siteName === '') siteName = DEFAULT_SITE_NAME;
  let accent = fb.siteAccent || '';
  if (accent === '') accent = DEFAULT_ACCENT;
  const s = {
    siteName: getOr('site_name', siteName),
    siteAccent: getOr('site_accent', accent),
    storageMode: getOr('storage_mode', DEFAULT_STORAGE_MODE),
    tgBotToken: getOr('tg_bot_token', ''),
    tgChatID: getOr('tg_chat_id', ''),
    setupCompleted: getOr('setup_completed', '0') === '1',
    profileName: getOr('profile_name', ''),
    profileBio: getOr('profile_bio', ''),
    profileAvatar: getOr('profile_avatar_url', ''),
    socials: {},
  };
  for (const k of SOCIAL_KEYS) {
    s.socials[k] = {
      url: getOr(`site_social_${k}_url`, ''),
      on: getOr(`site_social_${k}_on`, '0') === '1',
    };
  }
  return s;
}

// view 转对外视图（token 只出掩码 hint）。
export function view(s) {
  const token = s.tgBotToken.trim();
  let hint = '';
  if (token.length > 6) {
    hint = '••••••' + Buffer.from(token).subarray(-4).toString('utf8');
  } else if (token !== '') {
    hint = '••••••';
  }
  const socials = {};
  for (const k of SOCIAL_KEYS) socials[k] = { url: s.socials[k].url, on: s.socials[k].on };
  return {
    site_name: s.siteName,
    accent: s.siteAccent,
    storage_mode: s.storageMode,
    tg_chat_id: s.tgChatID,
    tg_bot_token_set: token !== '',
    tg_bot_token_hint: hint,
    setup_completed: s.setupCompleted,
    socials,
    profile_name: s.profileName,
    profile_bio: s.profileBio,
    profile_avatar_url: s.profileAvatar,
  };
}

// ensureSiteDefaults 首次启动写入缺省值（不覆盖）。
export function ensureSiteDefaults(fb) {
  if (getMeta('site_name') === null) {
    upsertMeta('site_name', fb.siteName !== '' ? fb.siteName : DEFAULT_SITE_NAME);
  }
  if (getMeta('site_accent') === null) {
    upsertMeta('site_accent', fb.siteAccent !== '' ? fb.siteAccent : DEFAULT_ACCENT);
  }
  if (getMeta('storage_mode') === null) upsertMeta('storage_mode', DEFAULT_STORAGE_MODE);
}

function validateSocialURL(input) {
  const v = input.trim();
  if (runes(v) > 300) throw new Error('社交链接过长（最多 300 字符）');
  const pos = v.indexOf('://');
  if (pos >= 0) {
    const scheme = v.slice(0, pos);
    if (!['http', 'https', 'mailto', 'tencent', 'tg'].includes(scheme)) {
      throw new Error('社交链接只支持 http(s)://、mailto:、tencent://、tg://（或直接填邮箱地址）');
    }
  }
  return v;
}

function validateAvatar(input) {
  const v = input.trim();
  if (v === '') return '';
  if (runes(v) > 300) throw new Error('头像地址过长（最多 300 字符）');
  const okInternal = v.startsWith('/api/media/');
  let okRemote = false;
  const pos = v.indexOf('://');
  if (pos >= 0) okRemote = ['http', 'https'].includes(v.slice(0, pos));
  if (!okInternal && !okRemote) {
    throw new Error('头像只支持 /api/media/ 内部路径或 http(s):// 外链（或清空恢复默认）');
  }
  return v;
}

// apply 校验并写入全部设置（全部合法才统一写库），返回合并后的设置。
export function apply(fb, input) {
  const cur = load(fb);

  if (input.site_name !== undefined && input.site_name !== null) {
    const name = String(input.site_name).trim();
    if (name === '' || runes(name) > 80) throw new Error('站点名不能为空且不超过 80 个字符');
    cur.siteName = name;
  }
  if (input.accent !== undefined && input.accent !== null) {
    const accent = String(input.accent).trim().toLowerCase();
    if (!isHexColor(accent)) throw new Error('主题色需要 #RRGGBB 形式');
    cur.siteAccent = accent;
  }
  if (input.storage_mode !== undefined && input.storage_mode !== null) {
    const m = String(input.storage_mode).trim().toLowerCase();
    if (m !== 'disk' && m !== 'telegram') throw new Error('storage_mode 只能是 disk 或 telegram');
    cur.storageMode = m;
  }
  if (input.tg_bot_token !== undefined && input.tg_bot_token !== null) cur.tgBotToken = String(input.tg_bot_token).trim();
  if (input.tg_chat_id !== undefined && input.tg_chat_id !== null) cur.tgChatID = String(input.tg_chat_id).trim();
  if (input.setup_completed !== undefined && input.setup_completed !== null) cur.setupCompleted = !!input.setup_completed;
  if (input.profile_name !== undefined && input.profile_name !== null) {
    const name = String(input.profile_name).trim();
    if (runes(name) > 40) throw new Error('名字最多 40 个字符');
    cur.profileName = name;
  }
  if (input.profile_bio !== undefined && input.profile_bio !== null) {
    const bio = String(input.profile_bio).trim();
    if (runes(bio) > 140) throw new Error('简介最多 140 个字符');
    cur.profileBio = bio;
  }
  if (input.profile_avatar_url !== undefined && input.profile_avatar_url !== null) {
    cur.profileAvatar = validateAvatar(String(input.profile_avatar_url));
  }
  // 页脚社交链接
  for (const k of SOCIAL_KEYS) {
    const urlKey = `social_${k}_url`;
    const onKey = `social_${k}_on`;
    if (input[urlKey] !== undefined && input[urlKey] !== null) {
      cur.socials[k].url = validateSocialURL(String(input[urlKey]));
    }
    if (input[onKey] !== undefined && input[onKey] !== null) {
      cur.socials[k].on = !!input[onKey];
    }
  }
  if (cur.storageMode === 'telegram' && (cur.tgBotToken === '' || cur.tgChatID === '')) {
    throw new Error('Telegram 存储需要 Bot Token 和 Chat ID');
  }

  // 全部校验通过 → 统一写库
  const db = getDb();
  db.exec('BEGIN');
  try {
    const writes = [
      ['site_name', cur.siteName],
      ['site_accent', cur.siteAccent],
      ['storage_mode', cur.storageMode],
      ['tg_bot_token', cur.tgBotToken],
      ['tg_chat_id', cur.tgChatID],
      ['setup_completed', boolMeta(cur.setupCompleted)],
      ['profile_name', cur.profileName],
      ['profile_bio', cur.profileBio],
      ['profile_avatar_url', cur.profileAvatar],
    ];
    const stmt = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [k, v] of writes) stmt.run(k, v);
    for (const k of SOCIAL_KEYS) {
      stmt.run(`site_social_${k}_url`, cur.socials[k].url);
      stmt.run(`site_social_${k}_on`, boolMeta(cur.socials[k].on));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return cur;
}

// telegramConfigured 返回 (token, chat, ok)。
export function telegramConfigured() {
  const token = getOr('tg_bot_token', '');
  const chat = getOr('tg_chat_id', '');
  return { token, chat, ok: token !== '' && chat !== '' };
}

export function getMetaStr(key) {
  return getOr(key, '');
}

export function setMetaStr(key, value) {
  upsertMeta(key, value);
}
