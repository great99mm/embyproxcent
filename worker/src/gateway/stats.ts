import {now, stmt, type Env} from '../shared/base';
import {clientInfo, matchesIp, subnet} from '../shared/network';

export type Client = ReturnType<typeof clientInfo>;
const columns = [
  'requests',
  'egress_bytes',
  'img_hits',
  'img_misses',
  'stream_dispatches',
  'worker_fallbacks',
] as const;
export type Metrics = Partial<Record<(typeof columns)[number], number>>;
interface Counter {
  hour: number;
  scope: string;
  id: string;
  values: Metrics;
}
interface Device {
  site: string;
  id: string;
  name: string;
  app: string;
  version: string;
  ip: string;
  country: string;
  time: number;
}
interface Denial {
  site: string;
  detail: string;
  time: number;
  count: number;
}
interface Buffer {
  counts: Map<string, Counter>;
  devices: Map<string, Device>;
  denials: Map<string, Denial>;
  requests: number;
  timer?: ReturnType<typeof setTimeout>;
  wake?: () => void;
}
const buffers = new WeakMap<D1Database, Buffer>();
function merge(buffer: Buffer, c: Counter) {
  const key = JSON.stringify([c.hour, c.scope, c.id]),
    old = buffer.counts.get(key);
  if (!old) {
    buffer.counts.set(key, c);
    return;
  }
  for (const k of columns) old.values[k] = (old.values[k] ?? 0) + (c.values[k] ?? 0);
}
export async function flush(db: D1Database) {
  const buf = buffers.get(db);
  if (!buf) return;
  buffers.delete(db);
  clearTimeout(buf.timer);
  buf.wake?.();
  // json_each 将整批聚合值映射为多行。一批最多三条 SQL，避免按设备消耗 D1 子请求配额。
  const changes = [
    stmt(
      db,
      `INSERT INTO traffic_hourly(bucket_hour,scope_type,scope_id,${columns.join(',')})
    SELECT value->>'hour',value->>'scope',value->>'id',${columns.map((k) => "coalesce(json_extract(value,'$.values." + k + "'),0)").join(',')}
    FROM json_each(?) WHERE true ON CONFLICT DO UPDATE SET ${columns.map((k) => k + '=' + k + '+excluded.' + k).join(',')}`,
      JSON.stringify([...buf.counts.values()]),
    ),
  ];
  if (buf.devices.size)
    changes.push(
      stmt(
        db,
        `INSERT INTO devices(site_id,device_id,client_name,device_name,version,ip_subnet,country,last_seen_at)
    SELECT value->>'site',value->>'id',value->>'app',value->>'name',value->>'version',value->>'ip',value->>'country',value->>'time' FROM json_each(?) WHERE true
    ON CONFLICT DO UPDATE SET client_name=excluded.client_name,device_name=excluded.device_name,version=excluded.version,
    ip_subnet=excluded.ip_subnet,country=excluded.country,last_seen_at=excluded.last_seen_at WHERE last_seen_at<=excluded.last_seen_at`,
        JSON.stringify([...buf.devices.values()]),
      ),
    );
  if (buf.denials.size)
    changes.push(
      stmt(
        db,
        `INSERT INTO security_events(created_at,type,site_id,detail)
    SELECT value->>'time','access_denied',value->>'site', (value->>'detail') || '（' || (value->>'count') || ' 次）' FROM json_each(?)`,
        JSON.stringify([...buf.denials.values()]),
      ),
    );
  await db.batch(changes);
}
export function record(
  env: Env,
  ctx: ExecutionContext,
  site: string,
  req: Request,
  client: Client,
  metrics: Metrics,
  denied?: string,
) {
  const db = env.DB,
    time = now(),
    country = String(req.cf?.country || 'ZZ');
  let buf = buffers.get(db);
  if (!buf) {
    buf = {counts: new Map(), devices: new Map(), denials: new Map(), requests: 0};
    buffers.set(db, buf);
    const current = buf;
    // 定时任务附属于当前请求。提前满批时唤醒等待者，避免旧定时器刷掉新批次。
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        current.wake = resolve;
        current.timer = setTimeout(resolve, 25000);
      }).then(() => {
        if (buffers.get(db) === current) return flush(db);
      }),
    );
  }
  for (const [scope, id] of [
    ['site', site],
    ['worker', '__worker__'],
    ['country', country],
  ]) {
    merge(buf, {scope, id, hour: time - (time % 3600), values: {...metrics}});
  }
  if (denied) {
    const key = JSON.stringify([site, denied]),
      event = buf.denials.get(key) ?? {site, detail: denied, time, count: 0};
    event.count++;
    buf.denials.set(key, event);
  } else if (client.device_id) {
    const ip = req.headers.get('CF-Connecting-IP') || '';
    buf.devices.set(JSON.stringify([site, client.device_id]), {
      site,
      id: client.device_id,
      app: client.client_name,
      name: client.device_name,
      version: client.version,
      ip: matchesIp(ip, ip) ? subnet(ip, 'subnet') : '',
      country,
      time,
    });
  }
  if (++buf.requests >= 100) ctx.waitUntil(flush(db));
}
