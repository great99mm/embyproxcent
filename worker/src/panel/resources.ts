import {z} from 'zod';
import {
  body,
  check,
  now,
  one,
  parseJson,
  readBytes,
  rows,
  stmt,
  success,
  type Env,
  type Row,
} from '../shared/base';
import {
  siteSchema,
  nodeSchema,
  ruleSchema,
  encode,
  identifier,
  publicItem,
  settings,
  snapshot,
  type Table,
} from '../shared/config';
import {base64, randomSecret, wrap, unwrap} from '../shared/crypto';
import {schedule} from '../shared/scheduler';

export const schemas = {sites: siteSchema, nodes: nodeSchema, routing_rules: ruleSchema};
export function insert(
  db: D1Database,
  table: Table,
  id: string,
  values: Record<string, unknown>,
  merge = false,
) {
  const columns = Object.keys(values);
  const conflict = merge
    ? ' ON CONFLICT(id) DO UPDATE SET ' + columns.map((k) => k + '=excluded.' + k).join(',')
    : '';
  return stmt(
    db,
    `INSERT INTO ${table}(id,${columns.join(',')}) VALUES(?,${columns.map(() => '?').join(',')})${conflict} RETURNING *`,
    id,
    ...Object.values(values),
  );
}
async function provisioning(env: Env, row: Row, req: Request) {
  const raw = await unwrap(env.MASTER_KEY, String(row.id), String(row.secret_enc));
  const previous =
    row.prev_secret_enc && Number(row.secret_grace_until) > now()
      ? await unwrap(env.MASTER_KEY, String(row.id), String(row.prev_secret_enc))
      : '';
  const cfg = await settings(env.DB);
  const upstreamRepo = cfg.upstream_repo || 'great99mm/embyproxcent';
  const url = new URL(String(row.endpoint_url));
  const config_toml = `[server]
mode = "managed"
listen = "0.0.0.0:${url.port || 2083}"
data_dir = "data"
allow_private_targets = false

[tls]
mode = "cloudflare"
domains = [${JSON.stringify(url.hostname)}]
# 如未设置环境变量 CF_API_TOKEN，请在此填入拥有 DNS 编辑权限的 Token
# api_token = ""

[control]
node_id = ${JSON.stringify(row.id)}
control_url = ${JSON.stringify(new URL('/control/v1/heartbeat', req.url).href)}
secret = "${raw}"
${previous ? 'prev_secret = "' + previous + '"\n' : ''}heartbeat_interval_secs = 30
idle_heartbeat_secs = 60
`;
  // 自动识别 CPU 架构并从仓库 Release 拉取对应静态二进制，再写入配置并注册系统服务。
  const encoded = base64(new TextEncoder().encode(config_toml));
  const baseUrl = `https://github.com/${upstreamRepo}/releases/download/node-latest`;
  const install_cmd = `(set -e; umask 077; ARCH=$(uname -m); case "$ARCH" in x86_64|amd64) ARCH=x86_64;; aarch64|arm64) ARCH=aarch64;; *) echo "不支持的架构: $ARCH" >&2; exit 1;; esac; BIN=/tmp/emby-proxy-install; curl -fsSL "${baseUrl}/emby-proxy-linux-\${ARCH}" -o "$BIN" && chmod +x "$BIN" && mkdir -p /etc/emby-proxy && echo '${encoded}' | base64 -d > /etc/emby-proxy/config.toml && "$BIN" service install -c /etc/emby-proxy/config.toml --start && rm -f "$BIN")`;
  return {config_toml, install_cmd};
}
async function nodeAction(req: Request, env: Env, row: Row, action: string) {
  const id = String(row.id),
    t = now();
  if (action === 'config' && req.method === 'GET')
    return success(await provisioning(env, row, req));
  if (req.method !== 'POST') return null;
  if (action === 'rotate-secret') {
    const rawBody = await readBytes(req.body, 65536);
    const {grace_hours} = z
      .object({grace_hours: z.number().min(0).max(168).default(24)})
      .parse(rawBody.length ? parseJson(new TextDecoder().decode(rawBody)) : {});
    const raw_secret = randomSecret(),
      enc = await wrap(env.MASTER_KEY, id, raw_secret);
    const [changed] = await env.DB.batch([
      stmt(
        env.DB,
        'UPDATE nodes SET prev_secret_enc=secret_enc,secret_enc=?,secret_grace_until=?,key_version=key_version+1 WHERE id=? RETURNING *',
        enc,
        t + Math.floor(grace_hours * 3600),
        id,
      ),
      stmt(
        env.DB,
        "INSERT INTO security_events(created_at,type,node_id) VALUES(?,'secret_rotation',?)",
        t,
        id,
      ),
    ]);
    const updated = changed.results[0] as Row;
    return success({
      item: publicItem(updated),
      raw_secret,
      ...(await provisioning(env, updated, req)),
    });
  }
  if (action === 'reset-quota' || action === 'revoke-tokens') {
    const change =
      action === 'reset-quota'
        ? "used_bytes_cycle=0,cycle_start=unixepoch(),status=CASE WHEN last_heartbeat_at>=unixepoch()-90 THEN 'online' ELSE 'offline' END"
        : 'revoked_before=unixepoch()+1';
    const item = await one(env.DB, 'UPDATE nodes SET ' + change + ' WHERE id=? RETURNING *', id);
    return success({item: publicItem(item!)});
  }
  return null;
}
async function siteAction(req: Request, env: Env, row: Row, action: string) {
  if (req.method !== 'POST') return null;
  if (action === 'purge-cache')
    return success(
      await one(
        env.DB,
        'UPDATE sites SET cache_version=cache_version+1 WHERE id=? RETURNING cache_version',
        row.id,
      ),
    );
  if (action !== 'test') return null;
  const start = Date.now();
  try {
    const resp = await fetch(String(row.upstream_url).replace(/\/$/, '') + '/System/Info/Public', {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    const info = resp.ok ? await resp.json<{ServerName?: string}>().catch(() => null) : null;
    return success({
      reachable: resp.ok,
      status: resp.status,
      server_name: info?.ServerName,
      latency_ms: Date.now() - start,
    });
  } catch {
    return success({reachable: false, error: '无法连接源站', latency_ms: Date.now() - start});
  }
}
export async function resources(req: Request, env: Env, path: string) {
  const [kind, id, action, ...rest] = path.split('/');
  if (!['sites', 'nodes', 'routing-rules'].includes(kind) || rest.length) return null;
  const table = kind.replace('-', '_') as Table,
    schema = schemas[table],
    db = env.DB;
  if (path === 'routing-rules/simulate' && req.method === 'POST') {
    const loc = z
      .object({
        site_id: identifier.nullish(),
        country: z.string(),
        region: z.string().optional(),
        asn: z.preprocess(
          (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)),
          z.number().int().positive().optional(),
        ),
        continent: z.string().optional(),
      })
      .parse(await body(req));
    return success(schedule(await snapshot(db), {...loc, site_id: loc.site_id ?? undefined}));
  }
  if (!id && req.method === 'GET') {
    const order =
      table === 'routing_rules'
        ? 'CASE WHEN site_id IS NULL THEN 1 ELSE 0 END,priority,id'
        : 'name,id';
    return success({
      items: (await rows(db, 'SELECT * FROM ' + table + ' ORDER BY ' + order)).map(publicItem),
    });
  }
  if (!id && req.method === 'POST') {
    const fields = encode(schema.parse(await body(req))),
      key = crypto.randomUUID();
    const secret = table === 'nodes' ? randomSecret() : null;
    if (secret) fields.secret_enc = await wrap(env.MASTER_KEY, key, secret);
    const row = (await insert(db, table, key, fields).first<Row>())!;
    return success({
      item: publicItem(row),
      ...(secret && {raw_secret: secret, ...(await provisioning(env, row, req))}),
    });
  }
  if (!id) return null;
  const row = await one(db, 'SELECT * FROM ' + table + ' WHERE id=?', id);
  check(row, '记录不存在', 404);
  if (action) {
    if (table === 'sites') return siteAction(req, env, row, action);
    if (table === 'nodes') return nodeAction(req, env, row, action);
    return null;
  }
  if (req.method === 'GET') return success({item: publicItem(row)});
  if (req.method === 'DELETE') {
    await stmt(db, 'DELETE FROM ' + table + ' WHERE id=?', id).run();
    return success({deleted: true});
  }
  if (req.method === 'PUT') {
    const values = encode(schema.partial().parse(await body(req)));
    check(Object.keys(values).length, '缺少可修改字段');
    const set = Object.keys(values)
      .map((k) => k + '=?')
      .join(',');
    const updated = await one(
      db,
      'UPDATE ' + table + ' SET ' + set + ' WHERE id=? RETURNING *',
      ...Object.values(values),
      id,
    );
    check(updated, '记录不存在', 404);
    return success({item: publicItem(updated)});
  }
  return null;
}
