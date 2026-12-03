import {z} from 'zod';
import {
  body,
  check,
  now,
  stmt,
  rows,
  one,
  success,
  HttpError,
  type Env,
  type Row,
} from '../shared/base';
import {sign, sha, equal, passwordHash, randomSecret} from '../shared/crypto';

// 生产环境强制 Secure；本地 HTTP 调试时自动省略以便浏览器携带同源会话 Cookie。
const cookie = (req: Request, value: string, age: number) => ({
  'Set-Cookie':
    `ep_session=${value}; Max-Age=${age}; Path=/; HttpOnly` +
    (new URL(req.url).protocol === 'https:' ? '; Secure' : '') +
    '; SameSite=Strict',
});
const credentials = z.string().min(1).max(1024);
async function admin(env: Env) {
  let config = (await one(env.DB, 'SELECT * FROM admin_config WHERE id=1'))!;
  if (!config.password_hash && env.ADMIN_BOOTSTRAP_PASSWORD) {
    const salt = randomSecret(),
      hash = await passwordHash(env.ADMIN_BOOTSTRAP_PASSWORD, salt);
    await stmt(
      env.DB,
      'UPDATE admin_config SET password_hash=?,salt=? WHERE id=1 AND password_hash IS NULL',
      hash,
      salt,
    ).run();
    config = (await one(env.DB, 'SELECT * FROM admin_config WHERE id=1'))!;
  }
  return config;
}
async function roleOf(req: Request, env: Env, config: Row) {
  const bearer = req.headers.get('Authorization')?.match(/^Bearer ([^\s]{1,256})$/i)?.[1];
  if (bearer) {
    const hash = await sha(bearer);
    const key = await one(env.DB, 'SELECT * FROM api_keys WHERE key_hash=? AND enabled=1', hash);
    if (!key || !equal(hash, String(key.key_hash))) return null;
    if (Number(key.last_used_at) < now() - 300)
      await stmt(env.DB, 'UPDATE api_keys SET last_used_at=? WHERE id=?', now(), key.id).run();
    return key.role;
  }
  const token = req.headers
    .get('Cookie')
    ?.match(/(?:^|;\s*)ep_session=(\d+\.\d+\.[0-9a-f]{64})(?:;|$)/)?.[1];
  if (!token) return null;
  const [exp, version, sig] = token.split('.');
  if (+exp <= now() || +version !== config.session_version) return null;
  return equal(await sign(env.MASTER_KEY, 'panel-session', exp + '.' + version), sig)
    ? 'admin'
    : null;
}
// TOTP 使用 RFC 6238 的 30 秒步长，兼容相邻时间窗口。
async function totp(secret: string, code: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = Array.from(secret.toUpperCase().replace(/=+$/, ''), (c) =>
    alphabet.indexOf(c).toString(2).padStart(5, '0'),
  ).join('');
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(bits.match(/.{8}/g) ?? [], (s) => parseInt(s, 2)),
    {name: 'HMAC', hash: 'SHA-1'},
    false,
    ['sign'],
  );
  for (const offset of [-1, 0, 1]) {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(Math.floor(now() / 30) + offset));
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
    const n = new DataView(mac.buffer).getUint32(mac[19] & 15) & 0x7fffffff;
    if (equal(String(n % 1000000).padStart(6, '0'), code)) return true;
  }
  return false;
}
async function login(req: Request, env: Env, config: Row) {
  const {password, totp_code} = z
    .object({password: credentials, totp_code: z.string().optional()})
    .parse(await body(req));
  check(
    config.password_hash,
    '请先设置面板 Secret ADMIN_BOOTSTRAP_PASSWORD 初始化管理员',
    409,
    'SETUP_REQUIRED',
  );
  const ip = req.headers.get('CF-Connecting-IP') || 'local',
    t = now();
  // 先原子占用一次尝试，防止并发请求同时读到旧计数从而越过锁定。
  const attempt = await one(
    env.DB,
    `INSERT INTO login_rate_limits VALUES(?,1,?,0)
    ON CONFLICT(ip) DO UPDATE SET failures=CASE WHEN window_start<=?-900 THEN 1 ELSE failures+1 END,
    window_start=CASE WHEN window_start<=?-900 THEN ? ELSE window_start END,
    locked_until=CASE WHEN window_start>?-900 AND failures>=4 THEN ?+900 ELSE 0 END
    WHERE locked_until<=? RETURNING *`,
    ip,
    t,
    t,
    t,
    t,
    t,
    t,
    t,
  );
  check(attempt, '登录尝试过多，请稍后再试', 429, 'RATE_LIMITED');
  const valid = equal(
    await passwordHash(password, String(config.salt)),
    String(config.password_hash),
  );
  if (
    !valid ||
    (config.totp_secret && !(await totp(String(config.totp_secret), totp_code || '')))
  ) {
    await stmt(
      env.DB,
      "INSERT INTO security_events(created_at,type,ip) VALUES(?,'login_failed',?)",
      t,
      ip,
    ).run();
    throw new HttpError(401, '凭证错误', 'UNAUTHORIZED');
  }
  await stmt(env.DB, 'DELETE FROM login_rate_limits WHERE ip=?', ip).run();
  const expires_at = t + 86400,
    msg = expires_at + '.' + config.session_version;
  return success(
    {role: 'admin', expires_at},
    cookie(req, msg + '.' + (await sign(env.MASTER_KEY, 'panel-session', msg)), 86400),
  );
}
export async function authenticate(req: Request, env: Env, path: string) {
  const config = await admin(env),
    method = req.method;
  if (method !== 'GET' && req.headers.has('Origin'))
    check(req.headers.get('Origin') === new URL(req.url).origin, '禁止跨站修改配置', 403);
  if (path === 'auth/login' && method === 'POST') return login(req, env, config);
  const role = await roleOf(req, env, config);
  if (path === 'auth/me' && method === 'GET')
    return success({
      authenticated: !!role,
      role: role ?? undefined,
      needs_setup: !config.password_hash,
      totp_enabled: !!config.totp_secret,
    });
  if (path === 'auth/logout' && method === 'POST') {
    if (role === 'admin' && !req.headers.has('Authorization'))
      await stmt(
        env.DB,
        'UPDATE admin_config SET session_version=session_version+1 WHERE id=1',
      ).run();
    return success({logged_out: true}, cookie(req, '', 0));
  }
  check(role, '请先登录', 401, 'UNAUTHORIZED');
  const sensitive =
    path.startsWith('auth/') ||
    path.endsWith('/config') ||
    path.startsWith('backup/') ||
    path.startsWith('system/') ||
    path === 'settings';
  check(
    role === 'admin' || (!sensitive && (method === 'GET' || path === 'routing-rules/simulate')),
    '权限不足',
    403,
    'FORBIDDEN',
  );
  if (path === 'auth/password' && method === 'PUT') {
    const data = z
      .object({current_password: credentials, new_password: credentials.min(8)})
      .parse(await body(req));
    check(
      equal(
        await passwordHash(data.current_password, String(config.salt)),
        String(config.password_hash),
      ),
      '当前密码不正确',
      403,
    );
    const salt = randomSecret(),
      hash = await passwordHash(data.new_password, salt);
    const updated = await stmt(
      env.DB,
      'UPDATE admin_config SET password_hash=?,salt=?,session_version=session_version+1 WHERE id=1 AND password_hash=?',
      hash,
      salt,
      config.password_hash,
    ).run();
    check(updated.meta.changes, '密码已更改，请重新登录', 409);
    return success({updated: true}, cookie(req, '', 0));
  }
  const cols = 'id,name,role,enabled,created_at,last_used_at';
  if (path === 'auth/api-keys' && method === 'GET')
    return success({
      items: await rows(env.DB, 'SELECT ' + cols + ' FROM api_keys ORDER BY created_at DESC'),
    });
  if (path === 'auth/api-keys' && method === 'POST') {
    const data = z
      .object({name: z.string().trim().min(1).max(200), role: z.enum(['admin', 'readonly'])})
      .parse(await body(req));
    const raw_key = 'ep_' + randomSecret(),
      hash = await sha(raw_key);
    const item = await one(
      env.DB,
      'INSERT INTO api_keys(id,name,role,key_hash,created_at) VALUES(?,?,?,?,?) RETURNING ' + cols,
      crypto.randomUUID(),
      data.name,
      data.role,
      hash,
      now(),
    );
    return success({item, raw_key});
  }
  if (/^auth\/api-keys\/[^/]+$/.test(path) && method === 'DELETE') {
    const r = await stmt(env.DB, 'DELETE FROM api_keys WHERE id=?', path.split('/')[2]).run();
    check(r.meta.changes, '密钥不存在', 404);
    return success({deleted: true});
  }
  return null;
}
