-- 推流机新增日流量上限与当日计数；0 表示不限制日流量。
ALTER TABLE nodes ADD COLUMN daily_quota_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE nodes ADD COLUMN used_bytes_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE nodes ADD COLUMN day_start INTEGER NOT NULL DEFAULT 0;

-- 重建心跳计量触发器：在同一事务内同步累计周期流量与当日流量，任一达熔断线即置 exhausted。
DROP TRIGGER IF EXISTS heartbeat_accounting;
CREATE TRIGGER heartbeat_accounting AFTER INSERT ON node_heartbeats BEGIN
 UPDATE nodes SET
  last_heartbeat_at = NEW.reported_at,
  active_conns = NEW.body->>'active_conns',
  last_rtt_ms = coalesce(NEW.rtt_ms, NEW.body->>'rtt_ms', last_rtt_ms),
  used_bytes_cycle = used_bytes_cycle + CASE billing_mode
   WHEN 'max' THEN max(NEW.body->>'delta_egress_bytes', NEW.body->>'delta_ingress_bytes')
   WHEN 'bidirectional' THEN (NEW.body->>'delta_egress_bytes') + (NEW.body->>'delta_ingress_bytes')
   WHEN 'both' THEN (NEW.body->>'delta_egress_bytes') + (NEW.body->>'delta_ingress_bytes')
   WHEN 'ingress' THEN NEW.body->>'delta_ingress_bytes'
   ELSE NEW.body->>'delta_egress_bytes' END,
  used_bytes_today = CASE
   WHEN day_start < (NEW.reported_at / 86400 * 86400) THEN
    CASE billing_mode
     WHEN 'max' THEN max(NEW.body->>'delta_egress_bytes', NEW.body->>'delta_ingress_bytes')
     WHEN 'bidirectional' THEN (NEW.body->>'delta_egress_bytes') + (NEW.body->>'delta_ingress_bytes')
     WHEN 'both' THEN (NEW.body->>'delta_egress_bytes') + (NEW.body->>'delta_ingress_bytes')
     WHEN 'ingress' THEN NEW.body->>'delta_ingress_bytes'
     ELSE NEW.body->>'delta_egress_bytes' END
   ELSE
    used_bytes_today + CASE billing_mode
     WHEN 'max' THEN max(NEW.body->>'delta_egress_bytes', NEW.body->>'delta_ingress_bytes')
     WHEN 'bidirectional' THEN (NEW.body->>'delta_egress_bytes') + (NEW.body->>'delta_ingress_bytes')
     WHEN 'both' THEN (NEW.body->>'delta_egress_bytes') + (NEW.body->>'delta_ingress_bytes')
     WHEN 'ingress' THEN NEW.body->>'delta_ingress_bytes'
     ELSE NEW.body->>'delta_egress_bytes' END
   END,
  day_start = max(day_start, NEW.reported_at / 86400 * 86400)
 WHERE id = NEW.node_id;

 UPDATE nodes SET status = CASE
  WHEN (monthly_quota_bytes > 0 AND used_bytes_cycle >= monthly_quota_bytes * cutoff_pct / 100.0)
    OR (daily_quota_bytes > 0 AND used_bytes_today >= daily_quota_bytes * cutoff_pct / 100.0)
  THEN 'exhausted'
  ELSE 'online'
 END WHERE id = NEW.node_id;

 INSERT INTO traffic_hourly(bucket_hour,scope_type,scope_id,egress_bytes,ingress_bytes,requests,errors_5xx)
 VALUES(NEW.reported_at/3600*3600,'node',NEW.node_id,NEW.body->>'delta_egress_bytes',NEW.body->>'delta_ingress_bytes',NEW.body->>'delta_requests',NEW.body->>'delta_errors_5xx')
 ON CONFLICT DO UPDATE SET egress_bytes=egress_bytes+excluded.egress_bytes,ingress_bytes=ingress_bytes+excluded.ingress_bytes,requests=requests+excluded.requests,errors_5xx=errors_5xx+excluded.errors_5xx;

 INSERT INTO traffic_hourly(bucket_hour,scope_type,scope_id,egress_bytes,ingress_bytes,requests)
 SELECT NEW.reported_at/3600*3600,'site',value->>'site_id',value->>'egress_bytes',value->>'ingress_bytes',value->>'requests' FROM json_each(NEW.body,'$.by_site') WHERE true
 ON CONFLICT DO UPDATE SET egress_bytes=egress_bytes+excluded.egress_bytes,ingress_bytes=ingress_bytes+excluded.ingress_bytes,requests=requests+excluded.requests;

 INSERT INTO playback_sessions(site_id,psid,node_id,started_at,last_seen_at,total_bytes)
 SELECT value->>'site_id',value->>'psid',NEW.node_id,NEW.reported_at,NEW.reported_at,value->>'bytes' FROM json_each(NEW.body,'$.active_sessions') WHERE true
 ON CONFLICT DO UPDATE SET last_seen_at=excluded.last_seen_at,total_bytes=total_bytes+excluded.total_bytes;

 UPDATE playback_sessions SET confirmed=1 WHERE confirmed=0 AND total_bytes>=2097152 AND (site_id,psid) IN
 (SELECT value->>'site_id',value->>'psid' FROM json_each(NEW.body,'$.active_sessions'));
END;
