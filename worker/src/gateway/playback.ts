import {now, one, stmt} from '../shared/base';
import {sha} from '../shared/crypto';
import type {Client} from './stats';

export interface Playback {
  psid?: string;
  item?: string;
  name?: string;
  method?: string;
  node?: string;
  confirmed?: boolean;
  stopped?: boolean;
}
// 同一站点、设备、用户及媒体的近期会话共用 psid，推流机与 Emby 双方都可确认。
// 先建未确认记录，再将状态从 0 置 1，让热力图触发器有唯一的写入入口。
export async function track(
  db: D1Database,
  site: string,
  req: Request,
  client: Client,
  p: Playback,
) {
  const t = now(),
    user = client.user ? (await sha(client.user)).slice(0, 12) : '',
    item = p.item || '',
    device = client.device_id;
  const proposed = p.psid || crypto.randomUUID();
  const row = await one(
    db,
    `INSERT INTO playback_sessions(site_id,psid,item_id,item_name,user_hash,device_id,client_name,node_id,play_method,country,asn,started_at,last_seen_at)
    VALUES(?,coalesce((SELECT psid FROM playback_sessions WHERE site_id=? AND psid=?),
    (SELECT psid FROM playback_sessions WHERE site_id=? AND item_id=? AND device_id=? AND user_hash=? AND item_id!='' AND device_id!='' AND started_at>=?
    ORDER BY started_at DESC LIMIT 1),?),?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT DO UPDATE SET last_seen_at=excluded.last_seen_at,
    item_id=coalesce(nullif(excluded.item_id,''),item_id),item_name=coalesce(nullif(excluded.item_name,''),item_name),
    node_id=coalesce(nullif(excluded.node_id,''),node_id),play_method=coalesce(nullif(excluded.play_method,''),play_method)
    RETURNING psid`,
    site,
    site,
    proposed,
    site,
    item,
    device,
    user,
    t - 1800,
    proposed,
    item,
    p.name || '',
    user,
    device,
    client.client_name,
    p.node || '',
    p.method || '',
    String(req.cf?.country || ''),
    Number(req.cf?.asn) || 0,
    t,
    t,
  );
  const psid = String(row!.psid);
  if (p.confirmed || p.stopped)
    await stmt(
      db,
      `UPDATE playback_sessions SET confirmed=max(confirmed,?),
    ended_at=CASE WHEN ? THEN ? ELSE ended_at END,duration_sec=max(duration_sec,?-started_at) WHERE site_id=? AND psid=?`,
      Number(!!p.confirmed),
      Number(!!p.stopped),
      t,
      t,
      site,
      psid,
    ).run();
  return {psid, uid: user};
}
