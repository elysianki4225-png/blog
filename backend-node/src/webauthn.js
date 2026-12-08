// 通行密钥 / 安全密钥（WebAuthn / FIDO2），与 Go handlers/webauthn.go 对应。
// 挑战一次性、5 分钟失效、内存驻留；存储格式与 Rust webauthn-rs Passkey JSON 兼容（子集）。
import { createHash, randomBytes, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { getDb, getMeta, upsertMeta } from './db.js';
import { badReq, internalErr, conflict, tooMany, writeJSON, readJSONBody } from './http.js';
import { sessionCookie } from './http.js';

const CHALLENGE_TTL_MS = 300 * 1000;

let APP = null;

export function init(app) {
  APP = app;
}

// ---------- 挑战存储 ----------

class ChallengeStore {
  constructor() {
    this.m = new Map();
  }

  sweep(now) {
    for (const [k, v] of this.m) {
      if (now - v.createdAt >= CHALLENGE_TTL_MS) this.m.delete(k);
    }
  }

  put(id, ch) {
    this.sweep(Date.now());
    this.m.set(id, ch);
  }

  consume(id, wantKind) {
    const key = String(id || '').trim();
    this.sweep(Date.now());
    const entry = this.m.get(key);
    if (!entry || entry.kind !== wantKind) {
      return null;
    }
    this.m.delete(key);
    return entry;
  }
}

const challenges = new ChallengeStore();

// ---------- base64url ----------

function b64uEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64uDecode(s) {
  try {
    const t = String(s || '').trim();
    if (!/^[A-Za-z0-9_-]*$/.test(t)) throw new Error('bad');
    return Buffer.from(t, 'base64url');
  } catch {
    throw badReq('安全密钥凭据编码不正确');
  }
}

// ---------- rp / origin ----------

function parseIPLiteral(host) {
  if (host.includes(':')) return true;
  const parts = host.split('.');
  if (parts.length === 4) {
    return parts.every(p => p !== '' && /^\d+$/.test(p));
  }
  return false;
}

function webauthnSite() {
  const disabled = () => badReq('安全密钥未启用：当前站点没有可用于 WebAuthn 的域名（PUBLIC_BASE_URL 需要配置为域名地址，而不是 IP）');
  let u;
  try {
    u = new URL(APP.cfg.publicBaseURL);
  } catch {
    throw disabled();
  }
  const hostname = u.hostname;
  if (!hostname) throw disabled();
  if (hostname.includes(':')) throw disabled();
  if (parseIPLiteral(hostname)) throw disabled();
  const scheme = u.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') throw disabled();
  let originHost = hostname.toLowerCase();
  const port = u.port;
  if (port !== '' && !((scheme === 'http' && port === '80') || (scheme === 'https' && port === '443'))) {
    originHost += `:${port}`;
  }
  return { rpID: hostname.toLowerCase(), origin: `${scheme}://${originHost}` };
}

// ---------- admin 唯一用户 id ----------

function adminUniqueID() {
  const key = 'admin_user_unique_id';
  const raw = getMeta(key);
  if (raw !== null) {
    const hex = raw.replace(/-/g, '');
    if (/^[0-9a-fA-F]{32}$/.test(hex)) {
      return Buffer.from(hex, 'hex');
    }
  }
  const id = randomBytes(16);
  id[6] = 0x40 | (id[6] & 0x0f);
  id[8] = 0x80 | (id[8] & 0x3f);
  upsertMeta(key, uuidString(id));
  return id;
}

function uuidString(b) {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------- 已存凭据 ----------

function coseAlgName(n) {
  const m = {
    '-7': 'ES256', '-35': 'ES384', '-36': 'ES521',
    '-8': 'EDDSA', '-257': 'RS256', '-258': 'RS384', '-259': 'RS512',
  };
  return m[String(n)] || String(n);
}

function parseCoseKeyJSON(raw) {
  if (!raw || typeof raw !== 'object') throw internalErr('安全密钥数据损坏：未知密钥类型');
  if (raw.EC_EC2) {
    const k = raw.EC_EC2;
    return { kty: 2, crv: k.curve, x: b64uDecode(k.x), y: b64uDecode(k.y) };
  }
  if (raw.EC_OKP) {
    const k = raw.EC_OKP;
    return { kty: 1, crv: k.curve, x: b64uDecode(k.x) };
  }
  if (raw.RSA) {
    const k = raw.RSA;
    const e = Array.isArray(k.e) ? Buffer.from(k.e) : Buffer.alloc(0);
    return { kty: 3, n: b64uDecode(k.n), e };
  }
  throw internalErr('安全密钥数据损坏：未知密钥类型');
}

function parseStoredPasskey(raw) {
  let pj;
  try {
    pj = JSON.parse(raw);
  } catch (e) {
    throw internalErr(`安全密钥数据损坏：${e.message}`);
  }
  const inner = pj && pj.cred;
  if (!inner || typeof inner !== 'object') throw internalErr('安全密钥数据损坏：结构无效');
  const credID = b64uDecode(inner.cred_id);
  if (credID.length < 8) throw internalErr('安全密钥数据损坏：cred_id 无效');
  const credWrap = inner.cred;
  if (!credWrap || typeof credWrap !== 'object') throw internalErr('安全密钥数据损坏：cred 无效');
  let alg = '';
  if (typeof credWrap.type_ === 'string') alg = credWrap.type_;
  else if (typeof credWrap.type_ === 'number') alg = coseAlgName(credWrap.type_);
  const key = parseCoseKeyJSON(credWrap.key);
  return {
    credID,
    alg,
    key,
    counter: Number(inner.counter) || 0,
    transports: Array.isArray(inner.transports) ? inner.transports : null,
    raw: pj,
  };
}

function loadPasskeys() {
  const rows = getDb().prepare('SELECT passkey FROM webauthn_credentials ORDER BY created_at, credential_id').all();
  const out = [];
  for (const r of rows) {
    try {
      out.push(parseStoredPasskey(r.passkey));
    } catch {
      // 单行损坏不整体 500（与 Go 一致，偏离 Rust）
    }
  }
  return out;
}

// ---------- CBOR（definite-length 子集） ----------

function cborReadUint(ai, buf, pos) {
  if (ai === 24) {
    if (pos + 1 > buf.length) throw new Error('cbor: 截断');
    return { val: buf[pos], pos: pos + 1 };
  }
  if (ai === 25) {
    if (pos + 2 > buf.length) throw new Error('cbor: 截断');
    return { val: buf.readUInt16BE(pos), pos: pos + 2 };
  }
  if (ai === 26) {
    if (pos + 4 > buf.length) throw new Error('cbor: 截断');
    return { val: buf.readUInt32BE(pos), pos: pos + 4 };
  }
  if (ai === 27) {
    if (pos + 8 > buf.length) throw new Error('cbor: 截断');
    const big = buf.readBigUInt64BE(pos);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('cbor: 整数过大');
    return { val: Number(big), pos: pos + 8 };
  }
  if (ai < 24) return { val: ai, pos };
  throw new Error(`cbor: 不支持的 additional info ${ai}`);
}

function float64FromFloat16(h) {
  const sign = (h & 0x8000) ? -1 : 1;
  const exp = (h >> 10) & 0x1f;
  const frac = h & 0x3ff;
  if (exp === 0) return sign * frac * Math.pow(2, -24);
  if (exp === 31) {
    if (frac === 0) return sign * Infinity;
    return NaN;
  }
  return sign * (frac + 1024) * Math.pow(2, exp - 25);
}

function cborValue(buf, pos) {
  if (pos >= buf.length) throw new Error('cbor: 数据截断');
  const ib = buf[pos];
  const major = ib >> 5;
  const ai = ib & 0x1f;
  pos += 1;
  if (ai === 31) throw new Error('cbor: 不支持不定长编码');
  const { val: uintVal, pos: restPos } = cborReadUint(ai, buf, pos);
  pos = restPos;
  switch (major) {
    case 0:
      return { v: uintVal, pos };
    case 1:
      return { v: -(uintVal + 1), pos };
    case 2: {
      if (pos + uintVal > buf.length) throw new Error('cbor: 字节串越界');
      return { v: buf.subarray(pos, pos + uintVal), pos: pos + uintVal };
    }
    case 3: {
      if (pos + uintVal > buf.length) throw new Error('cbor: 文本串越界');
      return { v: buf.toString('utf8', pos, pos + uintVal), pos: pos + uintVal };
    }
    case 4: {
      const out = [];
      for (let i = 0; i < uintVal; i++) {
        const r = cborValue(buf, pos);
        out.push(r.v);
        pos = r.pos;
      }
      return { v: out, pos };
    }
    case 5: {
      const out = new Map();
      for (let i = 0; i < uintVal; i++) {
        const k = cborValue(buf, pos);
        pos = k.pos;
        const v = cborValue(buf, pos);
        pos = v.pos;
        out.set(k.v, v.v);
      }
      return { v: out, pos };
    }
    case 6:
      throw new Error('cbor: 不支持 tag');
    case 7: {
      if (ai === 20) return { v: false, pos };
      if (ai === 21) return { v: true, pos };
      if (ai === 22 || ai === 23) return { v: null, pos };
      if (ai === 25) {
        if (pos + 2 > buf.length) throw new Error('cbor: float 截断');
        return { v: float64FromFloat16(buf.readUInt16BE(pos)), pos: pos + 2 };
      }
      if (ai === 26) {
        if (pos + 4 > buf.length) throw new Error('cbor: float 截断');
        return { v: buf.readFloatBE(pos), pos: pos + 4 };
      }
      if (ai === 27) {
        if (pos + 8 > buf.length) throw new Error('cbor: float 截断');
        return { v: buf.readDoubleBE(pos), pos: pos + 8 };
      }
      throw new Error(`cbor: 不支持的 simple 值 ${ai}`);
    }
    default:
      throw new Error(`cbor: 未知 major type ${major}`);
  }
}

function cborDecode(data) {
  if (data.length === 0) throw new Error('cbor: 空数据');
  return cborValue(data, 0).v;
}

// ---------- authData / clientData ----------

const FLAG_UP = 0x01;
const FLAG_AT = 0x40;

function parseAuthData(b) {
  if (b.length < 37) throw new Error('authenticatorData 过短');
  const info = {
    rpHash: b.subarray(0, 32),
    flags: b[32],
    signCount: b.readUInt32BE(33),
    credID: null,
    coseRaw: null,
  };
  if ((info.flags & FLAG_AT) !== 0) {
    if (b.length < 55) throw new Error('authenticatorData 缺少凭据数据');
    const credLen = b.readUInt16BE(53);
    if (b.length < 55 + credLen || credLen === 0) throw new Error('authenticatorData 凭据 id 长度无效');
    info.credID = b.subarray(55, 55 + credLen);
    info.coseRaw = b.subarray(55 + credLen);
  }
  return info;
}

function verifyClientData(raw, expectType, challenge, expectOrigin) {
  let cd;
  try {
    cd = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('clientDataJSON 解析失败');
  }
  if (cd.type !== expectType) throw new Error(`clientData type 不匹配（期望 ${expectType}）`);
  let got;
  try {
    got = b64uDecode(cd.challenge);
  } catch {
    throw new Error('challenge 不匹配');
  }
  if (!got.equals(Buffer.from(challenge))) throw new Error('challenge 不匹配');
  if (cd.origin !== expectOrigin) throw new Error(`origin 不匹配（期望 ${expectOrigin}）`);
}

// ---------- COSE 公钥（CBOR） ----------

function cborInt(v) {
  return typeof v === 'number' && Number.isInteger(v) ? { val: v, ok: true } : { val: 0, ok: false };
}

function parseCoseKeyCBOR(data) {
  let v;
  try {
    v = cborDecode(data);
  } catch (e) {
    throw new Error(`COSE 公钥解析失败：${e.message}`);
  }
  if (!(v instanceof Map)) throw new Error('COSE 公钥格式错误');
  const ktyR = cborInt(v.get(1));
  if (!ktyR.ok) throw new Error('COSE 公钥缺少 kty');
  const algR = cborInt(v.get(3));
  const kty = ktyR.val;
  if (kty === 2) {
    const crv = cborInt(v.get(-1));
    const x = v.get(-2);
    const y = v.get(-3);
    if (!crv.ok || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) throw new Error('COSE EC2 字段缺失');
    const curveMap = { 1: 'SECP256R1', 2: 'SECP384R1', 3: 'SECP521R1' };
    const curveName = curveMap[crv.val];
    if (!curveName) throw new Error(`不支持的曲线 ${crv.val}`);
    if (!algR.ok) throw new Error('COSE 公钥缺少 alg');
    return { key: { kty: 2, crv: curveName, x, y }, alg: coseAlgName(algR.val) };
  }
  if (kty === 1) {
    const crv = cborInt(v.get(-1));
    const x = v.get(-2);
    if (!crv.ok || !Buffer.isBuffer(x)) throw new Error('COSE OKP 字段缺失');
    if (crv.val !== 6) throw new Error(`不支持的 OKP 曲线 ${crv.val}`);
    if (!algR.ok) throw new Error('COSE 公钥缺少 alg');
    return { key: { kty: 1, crv: 'ED25519', x }, alg: coseAlgName(algR.val) };
  }
  if (kty === 3) {
    const n = v.get(-1);
    const e = v.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('COSE RSA 字段缺失');
    if (!algR.ok) throw new Error('COSE 公钥缺少 alg');
    return { key: { kty: 3, n, e }, alg: coseAlgName(algR.val) };
  }
  throw new Error(`不支持的 COSE kty ${kty}`);
}

// ---------- 签名验证 ----------

function padTo(buf, size) {
  if (buf.length === size) return buf;
  if (buf.length > size) return buf.subarray(buf.length - size);
  const out = Buffer.alloc(size);
  buf.copy(out, size - buf.length);
  return out;
}

function ecdsaPublicKey(key, curveName) {
  if (key.kty !== 2) throw new Error('不是 EC2 密钥');
  const sizes = { SECP256R1: 32, SECP384R1: 48, SECP521R1: 66 };
  const crv = { SECP256R1: 'P-256', SECP384R1: 'P-384', SECP521R1: 'P-521' };
  const size = sizes[curveName];
  if (!size) throw new Error('不支持的曲线');
  try {
    return createPublicKey({
      key: {
        kty: 'EC',
        crv: crv[curveName],
        x: padTo(key.x, size).toString('base64url'),
        y: padTo(key.y, size).toString('base64url'),
      },
      format: 'jwk',
    });
  } catch (e) {
    throw new Error(`公钥点无效：${e.message}`);
  }
}

function verifyAssertionSig(pk, authData, clientDataHash, sig) {
  const msg = Buffer.concat([Buffer.from(authData), Buffer.from(clientDataHash)]);
  const alg = pk.alg;
  if (alg === 'ES256' || alg === 'ES384' || alg === 'ES521') {
    const curveName = { ES256: 'SECP256R1', ES384: 'SECP384R1', ES521: 'SECP521R1' }[alg];
    const hash = { ES256: 'sha256', ES384: 'sha384', ES521: 'sha512' }[alg];
    const pub = ecdsaPublicKey(pk.key, curveName);
    if (!cryptoVerify(hash, msg, pub, sig)) throw new Error('ECDSA 签名无效');
    return;
  }
  if (alg === 'EDDSA') {
    if (pk.key.kty !== 1 || pk.key.x.length !== 32) throw new Error('Ed25519 公钥无效');
    let pub;
    try {
      pub = createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: pk.key.x.toString('base64url') },
        format: 'jwk',
      });
    } catch (e) {
      throw new Error(`Ed25519 公钥无效：${e.message}`);
    }
    if (!cryptoVerify(null, msg, pub, sig)) throw new Error('EdDSA 签名无效');
    return;
  }
  if (alg === 'RS256') {
    if (pk.key.kty !== 3 || !pk.key.e || pk.key.e.length === 0) throw new Error('不是 RSA 密钥');
    let pub;
    try {
      pub = createPublicKey({
        key: {
          kty: 'RSA',
          n: pk.key.n.toString('base64url'),
          e: pk.key.e.toString('base64url'),
        },
        format: 'jwk',
      });
    } catch (e) {
      throw new Error(`RSA 参数无效：${e.message}`);
    }
    if (!cryptoVerify('sha256', msg, pub, sig)) throw new Error('RSA 签名无效');
    return;
  }
  throw new Error(`不支持的签名算法 ${alg}`);
}

// ---------- 存储序列化 ----------

function marshalStored(pk) {
  let keyObj;
  if (pk.key.kty === 2) {
    keyObj = { EC_EC2: { curve: pk.key.crv, x: b64uEncode(pk.key.x), y: b64uEncode(pk.key.y) } };
  } else if (pk.key.kty === 1) {
    keyObj = { EC_OKP: { curve: pk.key.crv, x: b64uEncode(pk.key.x) } };
  } else {
    keyObj = { RSA: { n: b64uEncode(pk.key.n), e: Array.from(pk.key.e) } };
  }
  return JSON.stringify({
    cred: {
      cred_id: b64uEncode(pk.credID),
      cred: { type_: pk.alg, key: keyObj },
      counter: pk.counter,
      transports: pk.transports ?? null,
    },
  });
}

// ---------- 工具 ----------

function takeRunes(s, n) {
  const arr = [...s];
  return arr.length <= n ? s : arr.slice(0, n).join('');
}

function normalizeTransports(inList) {
  if (!Array.isArray(inList)) return null;
  const out = [];
  for (const t of inList) {
    const v = String(t).trim().toLowerCase();
    if (v !== '') out.push(v);
  }
  return out.length > 0 ? out : null;
}

function newChallengeID() {
  return b64uEncode(randomBytes(18));
}

function newChallengeBytes() {
  return randomBytes(32);
}

function takeChallenge(id, wantKind) {
  const ch = challenges.consume(id, wantKind);
  if (!ch) {
    if (wantKind === 'register') throw badReq('注册已过期或不存在，请重新发起');
    throw badReq('登录已过期或不存在，请重新发起');
  }
  return ch;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest();
}

// ---------- 端点 ----------

export function passkeyRegisterStart(ctx) {
  const { rpID, origin } = webauthnSite();
  const userID = adminUniqueID();
  const existing = loadPasskeys();
  const challenge = newChallengeBytes();
  const challengeID = newChallengeID();
  challenges.put(challengeID, {
    kind: 'register', challenge, rpID, origin, userID, createdAt: Date.now(),
  });

  const exclude = [];
  for (const pk of existing) {
    const item = { type: 'public-key', id: b64uEncode(pk.credID) };
    if (pk.transports && pk.transports.length > 0) item.transports = pk.transports;
    exclude.push(item);
  }
  const publicKey = {
    rp: { id: rpID, name: '博客管理员' },
    user: { id: b64uEncode(userID), name: 'admin', displayName: '博客管理员' },
    challenge: b64uEncode(challenge),
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -8 },
      { type: 'public-key', alg: -257 },
      { type: 'public-key', alg: -35 },
    ],
    timeout: 60000,
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    attestation: 'none',
  };
  if (exclude.length > 0) publicKey.excludeCredentials = exclude;
  writeJSON(ctx.res, 200, { ok: true, id: challengeID, publicKey });
}

export async function passkeyRegisterFinish(ctx) {
  webauthnSite();
  const input = await readJSONBody(ctx.req);
  const ch = takeChallenge(input.id, 'register');

  let cred;
  try {
    cred = typeof input.credential === 'string' ? JSON.parse(input.credential) : input.credential;
    if (!cred || typeof cred !== 'object') throw new Error('credential 不是对象');
  } catch (e) {
    writeJSON(ctx.res, 400, { error: `安全密钥返回的数据格式不对：${e.message}` });
    return;
  }
  const fail = (e) => {
    writeJSON(ctx.res, 400, {
      error: `安全密钥验证未通过：${e && e.message ? e.message : e}（请确认密钥与本站匹配，或重试一次）`,
    });
  };

  try {
    const resp = cred.response || {};
    const clientDataRaw = b64uDecode(resp.clientDataJSON);
    verifyClientData(clientDataRaw, 'webauthn.create', ch.challenge, ch.origin);
    const attObjRaw = b64uDecode(resp.attestationObject);
    let attObj;
    try {
      attObj = cborDecode(attObjRaw);
    } catch (e) {
      throw new Error(`attestationObject 解析失败：${e.message}`);
    }
    if (!(attObj instanceof Map)) throw new Error('attestationObject 格式错误');
    const authDataBytes = attObj.get('authData');
    if (!Buffer.isBuffer(authDataBytes)) throw new Error('attestationObject 缺少 authData');
    const ad = parseAuthData(authDataBytes);
    const wantHash = sha256(Buffer.from(ch.rpID, 'utf8'));
    if (!ad.rpHash.equals(wantHash)) throw new Error('rpIdHash 不匹配');
    if ((ad.flags & FLAG_UP) === 0) throw new Error('缺少用户在场（UP）标志');
    if (!ad.credID) throw new Error('缺少凭据数据（AT 标志）');
    const rawID = b64uDecode(cred.rawId);
    if (!rawID.equals(Buffer.from(ad.credID))) throw new Error('凭据 id 与 attestation 不一致');
    const { key, alg } = parseCoseKeyCBOR(ad.coseRaw);
    if (cred.type !== '' && cred.type !== undefined && cred.type !== 'public-key') {
      throw new Error('凭据类型不是 public-key');
    }

    let label = '安全密钥';
    if (input.label !== undefined && input.label !== null) {
      const t = String(input.label).trim();
      if (t !== '') label = takeRunes(t, 60);
    }
    const pk = {
      credID: Buffer.from(ad.credID), alg, key,
      counter: ad.signCount, transports: normalizeTransports(resp.transports),
    };
    const passkeyJSONStr = marshalStored(pk);
    const credIDStr = b64uEncode(ad.credID);
    const res = getDb().prepare('INSERT INTO webauthn_credentials (credential_id, label, passkey) VALUES (?, ?, ?) ON CONFLICT(credential_id) DO NOTHING')
      .run(credIDStr, label, passkeyJSONStr);
    if (Number(res.changes) === 0) {
      writeJSON(ctx.res, 409, { error: '这枚安全密钥已经注册过了' });
      return;
    }
    writeJSON(ctx.res, 200, { ok: true, id: credIDStr, label });
  } catch (e) {
    if (e && e.status) throw e; // AppError（如编码错误）
    fail(e);
  }
}

export function passkeyLoginStart(ctx) {
  const { rpID, origin } = webauthnSite();
  const keys = loadPasskeys();
  if (keys.length === 0) {
    writeJSON(ctx.res, 400, { error: '还没有注册安全密钥：请先用密码登录，在「设置 → 安全密钥」里注册一枚' });
    return;
  }
  const challenge = newChallengeBytes();
  const challengeID = newChallengeID();
  challenges.put(challengeID, { kind: 'login', challenge, rpID, origin, createdAt: Date.now() });
  const allow = [];
  for (const pk of keys) {
    const item = { type: 'public-key', id: b64uEncode(pk.credID) };
    if (pk.transports && pk.transports.length > 0) item.transports = pk.transports;
    allow.push(item);
  }
  const publicKey = {
    challenge: b64uEncode(challenge),
    timeout: 60000,
    rpId: rpID,
    allowCredentials: allow,
    userVerification: 'preferred',
  };
  writeJSON(ctx.res, 200, { ok: true, id: challengeID, publicKey });
}

export async function passkeyLoginFinish(ctx) {
  if (ctx.app.limiter.isLimited()) throw tooMany();
  webauthnSite();
  const input = await readJSONBody(ctx.req);
  const ch = takeChallenge(input.id, 'login');

  let cred;
  try {
    cred = typeof input.credential === 'string' ? JSON.parse(input.credential) : input.credential;
    if (!cred || typeof cred !== 'object') throw new Error('credential 不是对象');
  } catch (e) {
    writeJSON(ctx.res, 400, { error: `安全密钥返回的数据格式不对：${e.message}` });
    return;
  }
  const fail = (e) => {
    ctx.app.limiter.recordFailure();
    writeJSON(ctx.res, 400, {
      error: `安全密钥验证未通过：${e && e.message ? e.message : e}（请重试一次）`,
    });
  };

  try {
    const resp = cred.response || {};
    const clientDataRaw = b64uDecode(resp.clientDataJSON);
    verifyClientData(clientDataRaw, 'webauthn.get', ch.challenge, ch.origin);
    const authDataRaw = b64uDecode(resp.authenticatorData);
    const ad = parseAuthData(authDataRaw);
    const wantHash = sha256(Buffer.from(ch.rpID, 'utf8'));
    if (!ad.rpHash.equals(wantHash)) throw new Error('rpIdHash 不匹配');
    if ((ad.flags & FLAG_UP) === 0) throw new Error('缺少用户在场（UP）标志');
    const rawID = b64uDecode(cred.rawId);
    const credIDStr = b64uEncode(rawID);
    const row = getDb().prepare('SELECT passkey, label FROM webauthn_credentials WHERE credential_id = ?').get(credIDStr);
    if (!row) throw new Error('凭据不存在');
    const pk = parseStoredPasskey(row.passkey);
    if (!pk.credID.equals(Buffer.from(rawID))) throw new Error('凭据 id 不匹配');
    const sig = b64uDecode(resp.signature);
    const clientDataHash = sha256(clientDataRaw);
    verifyAssertionSig(pk, authDataRaw, clientDataHash, sig);
    // 计数器前进时回写（仅当更大）
    if (ad.signCount > pk.counter) {
      try {
        const raw = pk.raw;
        if (raw && raw.cred) {
          raw.cred.counter = ad.signCount;
          getDb().prepare('UPDATE webauthn_credentials SET passkey = ? WHERE credential_id = ?')
            .run(JSON.stringify(raw), credIDStr);
        }
      } catch { /* best-effort */ }
    }

    ctx.app.limiter.reset();
    // 与密码登录完全一致的会话 Cookie
    issueSession(ctx);
    writeJSON(ctx.res, 200, { ok: true });
  } catch (e) {
    if (e && e.status) throw e;
    fail(e);
  }
}

function issueSession(ctx) {
  const token = randomBytes(32).toString('hex');
  const db = getDb();
  db.prepare("INSERT INTO sessions (token, expires_at) VALUES (?, datetime('now', '+7 days'))").run(token);
  db.exec("DELETE FROM sessions WHERE expires_at <= datetime('now')");
  ctx.res.setHeader('Set-Cookie', sessionCookie(token, ctx.app.cfg.cookieSecure));
}
