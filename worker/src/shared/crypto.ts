import {check, HttpError} from './base';

export interface DispatchClaimV2 {
  v: 2;
  nid: string;
  sid: string;
  url: string;
  kind: 'Media' | 'Manifest';
  depth: number;
  iat: number;
  exp: number;
  ip: string;
  ua: string;
  psid: string;
  uid: string;
  headers: Record<string, string>;
  slots: string[];
  vars: Record<string, string>;
  ref_hosts: string[];
}
const utf = new TextEncoder();
const subtle = crypto.subtle;
export const hex = (data: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(data as ArrayBuffer), (b) => b.toString(16).padStart(2, '0')).join('');
export const base64 = (data: Uint8Array) =>
  btoa(Array.from(data, (n) => String.fromCharCode(n)).join(''));
export const decode64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const randomSecret = () => base64(crypto.getRandomValues(new Uint8Array(32)));
const url64 = (data: Uint8Array) =>
  base64(data).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export const sha = async (input: string | Uint8Array) =>
  hex(await subtle.digest('SHA-256', typeof input === 'string' ? utf.encode(input) : input));
// 固定长度摘要比较；循环不会因为首个不相等的字节提前返回。
export function equal(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export async function derive(secret: string, info: string) {
  const raw = decode64(secret);
  check(raw.length === 32 && base64(raw) === secret, '密钥编码错误', 500);
  const key = await subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits']);
  return subtle.deriveBits(
    {name: 'HKDF', hash: 'SHA-256', salt: utf.encode('emby-proxy-v2'), info: utf.encode(info)},
    key,
    256,
  );
}
// 多分片清单重复使用同一派生密钥。只缓存不可导出的 CryptoKey，不跨请求共享进行中的 I/O。
const keyCache = new Map<string, CryptoKey>();
async function cipherKey(secret: string, info: string) {
  const id = secret + ':' + info;
  const cached = keyCache.get(id);
  if (cached) return cached;
  const key = await subtle.importKey('raw', await derive(secret, info), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
  if (keyCache.size >= 64) keyCache.delete(keyCache.keys().next().value!);
  keyCache.set(id, key);
  return key;
}
// nonce 只在固定向量测试中传入；生产调用每次生成独立的 96 位随机数。
async function seal(
  secret: string,
  info: string,
  aad: string,
  plain: string,
  nonce = crypto.getRandomValues(new Uint8Array(12)),
) {
  const key = await cipherKey(secret, info);
  const cipher = await subtle.encrypt(
    {name: 'AES-GCM', iv: nonce, additionalData: utf.encode(aad)},
    key,
    utf.encode(plain),
  );
  const data = new Uint8Array(12 + cipher.byteLength);
  data.set(nonce);
  data.set(new Uint8Array(cipher), 12);
  return url64(data);
}
async function open(secret: string, info: string, aad: string, token: string) {
  check(token.length <= 22000 && /^[A-Za-z0-9_-]+$/.test(token), '令牌格式错误', 403);
  const key = await cipherKey(secret, info);
  try {
    const data = decode64(token.replaceAll('-', '+').replaceAll('_', '/'));
    if (url64(data) !== token || data.length < 28) throw Error();
    const plain = await subtle.decrypt(
      {name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: utf.encode(aad)},
      key,
      data.subarray(12),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new HttpError(403, '令牌认证失败', 'INVALID_TOKEN');
  }
}
export async function issue(
  secret: string,
  claim: DispatchClaimV2,
  nonce?: Uint8Array<ArrayBuffer>,
) {
  const plain = JSON.stringify(claim);
  check(utf.encode(plain).length <= 16384, '令牌载荷过大');
  return seal(secret, 'stream-cap:' + claim.nid, 'emby-proxy/2', plain, nonce);
}
export async function unseal(secret: string, nid: string, token: string) {
  const claim: DispatchClaimV2 = JSON.parse(
    await open(secret, 'stream-cap:' + nid, 'emby-proxy/2', token),
  );
  check(
    claim.v === 2 &&
      claim.nid === nid &&
      Number.isInteger(claim.depth) &&
      claim.depth >= 0 &&
      claim.depth <= 3,
    '令牌版本或范围错误',
    403,
  );
  return claim;
}
// 节点标识同时参与派生与认证，复制密文到其他节点行无法解封。
export const wrap = (master: string, id: string, raw: string) =>
  seal(master, 'storage:' + id, 'node-secret/1', raw);
export const unwrap = (master: string, id: string, enc: string) =>
  open(master, 'storage:' + id, 'node-secret/1', enc);
export async function sign(secret: string, info: string, message: string) {
  const key = await subtle.importKey(
    'raw',
    await derive(secret, info),
    {name: 'HMAC', hash: 'SHA-256'},
    false,
    ['sign'],
  );
  return hex(await subtle.sign('HMAC', key, utf.encode(message)));
}
export async function passwordHash(password: string, salt: string) {
  const key = await subtle.importKey('raw', utf.encode(password), 'PBKDF2', false, ['deriveBits']);
  // workerd 的 PBKDF2 原生实现允许最多 100000 轮。
  return hex(
    await subtle.deriveBits(
      {name: 'PBKDF2', hash: 'SHA-256', salt: decode64(salt), iterations: 100000},
      key,
      256,
    ),
  );
}
