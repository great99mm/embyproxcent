import {now, rows, stmt, type Env} from '../shared/base';
import {settings, type Settings} from '../shared/config';
import {unwrap} from '../shared/crypto';

import {cycleBoundary, dailyRollover, rollover} from '../shared/quota';

async function calibrate(env: Env, config: Settings, time: number) {
  if (!config.cf_api_token || !config.cf_account_id || !config.cf_graphql_enabled) return;
  const token = await unwrap(env.MASTER_KEY, 'graphql', config.cf_api_token);
  const start = time - (time % 3600) - 3600;
  const query = `query($account: string!, $start: Time!, $end: Time!){viewer{accounts(filter:{accountTag:$account}){
    workersInvocationsAdaptive(limit:1,filter:{scriptName:"emby-gateway",datetime_geq:$start,datetime_lt:$end}){sum{requests}}}}}`;
  const resp = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      query,
      variables: {
        account: config.cf_account_id,
        start: new Date(start * 1000).toISOString(),
        end: new Date((start + 3600) * 1000).toISOString(),
      },
    }),
  });
  if (!resp.ok) throw new Error('Cloudflare 校准请求失败');
  const payload = await resp.json<{
    errors?: unknown;
    data?: {viewer: {accounts: {workersInvocationsAdaptive: {sum: {requests: number}}[]}[]}};
  }>();
  if (payload.errors) throw new Error('Cloudflare 未返回校准数据');
  const n = payload.data?.viewer.accounts[0]?.workersInvocationsAdaptive[0]?.sum.requests;
  if (n !== undefined)
    await stmt(
      env.DB,
      `INSERT INTO traffic_hourly(bucket_hour,scope_type,scope_id,requests) VALUES(?,'worker','__worker__',?)
    ON CONFLICT DO UPDATE SET requests=max(requests,excluded.requests)`,
      start,
      n,
    ).run();
}
export async function maintain(env: Env, time = now()) {
  const db = env.DB,
    config = await settings(db);
  const statements = [
    stmt(
      db,
      "UPDATE nodes SET status='offline',active_conns=0 WHERE status='online' AND last_heartbeat_at<?",
      time - 90,
    ),
    stmt(
      db,
      'UPDATE nodes SET prev_secret_enc=NULL WHERE secret_grace_until<? AND prev_secret_enc IS NOT NULL',
      time,
    ),
    stmt(
      db,
      'DELETE FROM login_rate_limits WHERE locked_until<? AND window_start<?',
      time,
      time - 900,
    ),
    // Rust 按递增序号依次确认队首报告。删除详细载荷后保留高水位，跨日重试仍可幂等应答。
    stmt(
      db,
      `UPDATE nodes SET retired_report_seq=max(retired_report_seq,(SELECT max(report_seq) FROM node_heartbeats WHERE node_id=nodes.id AND reported_at<?))
      WHERE id IN (SELECT node_id FROM node_heartbeats WHERE reported_at<?)`,
      time - 86400,
      time - 86400,
    ),
    stmt(db, 'DELETE FROM node_heartbeats WHERE reported_at<?', time - 86400),
    stmt(
      db,
      'DELETE FROM security_events WHERE created_at<?',
      time - config.log_retention_days * 86400,
    ),
  ];
  const monthly = cycleBoundary(1, time),
    previous = cycleBoundary(1, monthly - 1);
  statements.push(
    stmt(
      db,
      `INSERT OR IGNORE INTO quota_history SELECT '__worker__',?,?,sum(egress_bytes) FROM traffic_hourly
    WHERE scope_type='worker' AND bucket_hour>=? AND bucket_hour<? HAVING count(*)>0`,
      previous,
      monthly,
      previous,
      monthly,
    ),
  );
  for (const n of await rows(db, 'SELECT id,cycle_start,quota_reset_day,day_start FROM nodes')) {
    statements.push(
      ...rollover(db, String(n.id), Number(n.quota_reset_day), Number(n.cycle_start), time),
      ...dailyRollover(db, String(n.id), Number(n.day_start || 0), time),
    );
  }
  await db.batch(statements);
  await calibrate(env, config, time);
}
