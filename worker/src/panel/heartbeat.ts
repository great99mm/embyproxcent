import {z} from 'zod';
import {check, now, stmt, one, readBytes, parseJson, type Env, type Row} from '../shared/base';
import {dailyRollover, rollover} from '../shared/quota';
import {identifier} from '../shared/config';
import {sha, sign, equal, unwrap} from '../shared/crypto';
const count = z.number().int().nonnegative().safe();
const report = z.object({
  report_seq: count,
  uptime_sec: count,
  version: z.string().max(128),
  active_conns: count,
  rtt_ms: count.optional(),
  delta_egress_bytes: count,
  delta_ingress_bytes: count,
  delta_requests: count,
  delta_errors_5xx: count,
  by_site: z
    .array(
      z.object({site_id: identifier, egress_bytes: count, ingress_bytes: count, requests: count}),
    )
    .max(1024),
  active_sessions: z
    .array(z.object({psid: z.string().min(1).max(256), site_id: identifier, bytes: count}))
    .max(2048),
});
export async function heartbeat(req: Request, env: Env) {
  check(req.method === 'POST', '仅支持 POST', 405);
  const get = (k: string) => req.headers.get('X-EP-' + k) || '';
  const id = get('Node-Id'),
    ts = get('Ts'),
    nonce = get('Nonce'),
    sig = get('Sig'),
    time = now();
  check(
    /^\d+$/.test(ts) &&
      Math.abs(time - Number(ts)) <= 60 &&
      /^[0-9a-f]{16,32}$/i.test(nonce) &&
      /^[0-9a-f]{64}$/.test(sig),
    '签名头无效或已过期',
    401,
  );
  const n = await one(env.DB, 'SELECT * FROM nodes WHERE id=?', id);
  check(n, '节点认证失败', 401);
  const bytes = await readBytes(req.body, 1024 * 1024);
  const msg = [ts, nonce, await sha(bytes)].join('\n');
  const valid = async (enc: string) =>
    equal(await sign(await unwrap(env.MASTER_KEY, id, enc), 'control-hmac:' + id, msg), sig);
  const signed =
    (await valid(String(n.secret_enc))) ||
    (!!n.prev_secret_enc &&
      Number(n.secret_grace_until) > time &&
      (await valid(String(n.prev_secret_enc))));
  check(signed, '节点认证失败', 401);
  const data = report.parse(parseJson(new TextDecoder().decode(bytes)));
  const payload = JSON.stringify(data);
  // 网络超时可重试同一报告；同一序号携带不同内容或跨报告复用 nonce 均拒绝。
  const reset = [
    ...rollover(env.DB, id, Number(n.quota_reset_day), Number(n.cycle_start), time),
    ...dailyRollover(env.DB, id, Number(n.day_start || 0), time),
  ];
  const batch = await env.DB.batch<Row>([
    ...reset,
    stmt(
      env.DB,
      'INSERT INTO node_heartbeats SELECT id,?,?,?,?,? FROM nodes WHERE id=? AND retired_report_seq<? ON CONFLICT DO NOTHING',
      data.report_seq,
      nonce,
      time,
      payload,
      Number(req.cf?.clientTcpRtt) || null,
      id,
      data.report_seq,
    ),
    stmt(
      env.DB,
      'SELECT report_seq,body FROM node_heartbeats WHERE node_id=? AND (report_seq=? OR nonce=?)',
      id,
      data.report_seq,
      nonce,
    ),
    stmt(env.DB, 'SELECT * FROM nodes WHERE id=?', id),
  ]);
  const [insert, existing, current] = batch.slice(reset.length);
  check(
    data.report_seq <= Number(current.results[0].retired_report_seq) ||
      insert.meta.changes ||
      (existing.results.length === 1 && existing.results[0].body === payload),
    '报告序号或随机数冲突',
    409,
  );
  const node = current.results[0];
  return Response.json({
    ok: true,
    server_time: time,
    status: node.status,
    quota_exhausted: node.status === 'exhausted',
    node_disabled: !node.enabled,
    revoked_before: node.revoked_before,
    heartbeat_interval_sec: 30,
    idle_heartbeat_sec: 60,
    key_version: node.key_version,
  });
}
