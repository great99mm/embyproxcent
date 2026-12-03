-- 时间均为 UTC Unix 秒；流量均为字节。心跳插入和统计更新共享同一事务。
CREATE TABLE admin_config (
 id INTEGER PRIMARY KEY CHECK(id=1), password_hash TEXT, salt TEXT, totp_secret TEXT,
 session_version INTEGER NOT NULL DEFAULT 1, config_version INTEGER NOT NULL DEFAULT 1
);
INSERT INTO admin_config(id) VALUES(1);
CREATE TABLE login_rate_limits(ip TEXT PRIMARY KEY, failures INTEGER NOT NULL, window_start INTEGER NOT NULL, locked_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE api_keys(id TEXT PRIMARY KEY,name TEXT NOT NULL,key_hash TEXT UNIQUE NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','readonly')),enabled INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,last_used_at INTEGER);
CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL CHECK(json_valid(value)));
CREATE TABLE sites(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL COLLATE NOCASE UNIQUE,
 upstream_url TEXT NOT NULL, insecure_tls INTEGER NOT NULL DEFAULT 0, fallback_mode TEXT NOT NULL DEFAULT 'worker',
 cache_enabled INTEGER NOT NULL DEFAULT 1,cache_ttl_sec INTEGER NOT NULL DEFAULT 0,
 cache_version INTEGER NOT NULL DEFAULT 1,antihotlink_json TEXT NOT NULL DEFAULT '{}',
 enabled INTEGER NOT NULL DEFAULT 1,last_play_at INTEGER
);
CREATE TABLE nodes(
 id TEXT PRIMARY KEY,name TEXT NOT NULL, endpoint_url TEXT NOT NULL,region_tag TEXT NOT NULL DEFAULT '',
 secret_enc TEXT NOT NULL,prev_secret_enc TEXT,secret_grace_until INTEGER NOT NULL DEFAULT 0,
 retired_report_seq INTEGER NOT NULL DEFAULT -1,key_version INTEGER NOT NULL DEFAULT 1,monthly_quota_bytes INTEGER NOT NULL DEFAULT 0,
 used_bytes_cycle INTEGER NOT NULL DEFAULT 0,quota_reset_day INTEGER NOT NULL DEFAULT 1,
 cycle_start INTEGER NOT NULL DEFAULT (unixepoch()), billing_mode TEXT NOT NULL DEFAULT 'egress',
 warn_pct INTEGER NOT NULL DEFAULT 80,cutoff_pct INTEGER NOT NULL DEFAULT 95,weight INTEGER NOT NULL DEFAULT 1,
 status TEXT NOT NULL DEFAULT 'offline',last_heartbeat_at INTEGER NOT NULL DEFAULT 0,last_rtt_ms INTEGER,
 active_conns INTEGER NOT NULL DEFAULT 0,revoked_before INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE node_heartbeats(
 node_id TEXT NOT NULL REFERENCES nodes ON DELETE CASCADE,report_seq INTEGER NOT NULL,nonce TEXT NOT NULL,
 reported_at INTEGER NOT NULL,body TEXT NOT NULL,rtt_ms INTEGER,PRIMARY KEY(node_id,report_seq), UNIQUE(node_id,nonce)
);
CREATE INDEX heartbeat_expiry ON node_heartbeats(reported_at);
CREATE TABLE routing_rules(
 id TEXT PRIMARY KEY, site_id TEXT REFERENCES sites ON DELETE CASCADE,name TEXT NOT NULL,priority INTEGER NOT NULL DEFAULT 100,
 match_country TEXT NOT NULL DEFAULT '',match_region TEXT NOT NULL DEFAULT '',match_continent TEXT NOT NULL DEFAULT '',
 match_asns TEXT NOT NULL DEFAULT '[]',primary_node_ids_json TEXT NOT NULL DEFAULT '[]',
 fallback_node_ids_json TEXT NOT NULL DEFAULT '[]',strategy TEXT NOT NULL DEFAULT 'priority', enabled INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX routing_order ON routing_rules(site_id,priority);
CREATE TABLE traffic_hourly(
 bucket_hour INTEGER NOT NULL,scope_type TEXT NOT NULL CHECK(scope_type IN ('worker','site','node','country')),scope_id TEXT NOT NULL,
 egress_bytes INTEGER NOT NULL DEFAULT 0,ingress_bytes INTEGER NOT NULL DEFAULT 0,requests INTEGER NOT NULL DEFAULT 0,
 errors_5xx INTEGER NOT NULL DEFAULT 0,img_hits INTEGER NOT NULL DEFAULT 0,img_misses INTEGER NOT NULL DEFAULT 0,
 stream_dispatches INTEGER NOT NULL DEFAULT 0,worker_fallbacks INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(bucket_hour,scope_type,scope_id)
);
CREATE INDEX traffic_scope ON traffic_hourly(scope_type,bucket_hour);
CREATE TABLE playback_sessions(
 site_id TEXT NOT NULL,psid TEXT NOT NULL,item_id TEXT NOT NULL DEFAULT '',item_name TEXT NOT NULL DEFAULT '',
 user_hash TEXT NOT NULL DEFAULT '',device_id TEXT NOT NULL DEFAULT '',client_name TEXT NOT NULL DEFAULT '',
 node_id TEXT NOT NULL DEFAULT '',play_method TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '',asn INTEGER NOT NULL DEFAULT 0,
 started_at INTEGER NOT NULL,last_seen_at INTEGER NOT NULL,ended_at INTEGER,duration_sec INTEGER NOT NULL DEFAULT 0,
 total_bytes INTEGER NOT NULL DEFAULT 0,confirmed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(site_id,psid)
);
CREATE INDEX playback_dedup ON playback_sessions(site_id,user_hash,device_id,item_id,started_at);
CREATE INDEX playback_recent ON playback_sessions(confirmed,started_at);
CREATE TABLE playback_heatmap(site_id TEXT NOT NULL, day_date TEXT NOT NULL,hour_of_day INTEGER NOT NULL,plays INTEGER NOT NULL,PRIMARY KEY(site_id,day_date,hour_of_day));
CREATE TABLE devices(site_id TEXT NOT NULL,device_id TEXT NOT NULL,client_name TEXT NOT NULL,device_name TEXT NOT NULL DEFAULT '',
 version TEXT NOT NULL DEFAULT '',ip_subnet TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '',plays INTEGER NOT NULL DEFAULT 0,last_seen_at INTEGER NOT NULL,PRIMARY KEY(site_id,device_id));
CREATE INDEX device_activity ON devices(last_seen_at);
CREATE TABLE quota_history(scope_id TEXT NOT NULL,cycle_start INTEGER NOT NULL,reset_at INTEGER NOT NULL,used_bytes INTEGER NOT NULL,PRIMARY KEY(scope_id,cycle_start));
CREATE TABLE security_events(id INTEGER PRIMARY KEY,created_at INTEGER NOT NULL,type TEXT NOT NULL,site_id TEXT,node_id TEXT,ip TEXT,detail TEXT NOT NULL DEFAULT '');
CREATE INDEX security_recent ON security_events(created_at);
-- 只在首次确认时累计热力图。外部播放器心跳和 Emby 播放信号竞争时也只计一次。
CREATE TRIGGER playback_confirmation AFTER UPDATE OF confirmed ON playback_sessions
WHEN OLD.confirmed=0 AND NEW.confirmed=1 BEGIN
 INSERT INTO playback_heatmap VALUES(NEW.site_id,date(NEW.started_at,'unixepoch'),CAST(strftime('%H',NEW.started_at,'unixepoch') AS INTEGER),1)
 ON CONFLICT DO UPDATE SET plays=plays+1;
 UPDATE sites SET last_play_at=max(coalesce(last_play_at,0),NEW.started_at) WHERE id=NEW.site_id;
 INSERT INTO devices(site_id,device_id,client_name,plays,last_seen_at)
 SELECT NEW.site_id,NEW.device_id,NEW.client_name,1,NEW.last_seen_at WHERE NEW.device_id!=''
 ON CONFLICT DO UPDATE SET plays=plays+1;
END;
-- 忽略重复的序号不会触发此触发器，所有增量与幂等记录原子提交。
CREATE TRIGGER heartbeat_accounting AFTER INSERT ON node_heartbeats BEGIN
 UPDATE nodes SET last_heartbeat_at=NEW.reported_at,active_conns=NEW.body->>'active_conns',
 last_rtt_ms=coalesce(NEW.rtt_ms,NEW.body->>'rtt_ms',last_rtt_ms),
 used_bytes_cycle=used_bytes_cycle + CASE billing_mode
 WHEN 'max' THEN max(NEW.body->>'delta_egress_bytes',NEW.body->>'delta_ingress_bytes')
 WHEN 'bidirectional' THEN (NEW.body->>'delta_egress_bytes')+(NEW.body->>'delta_ingress_bytes')
 WHEN 'both' THEN (NEW.body->>'delta_egress_bytes')+(NEW.body->>'delta_ingress_bytes')
 WHEN 'ingress' THEN NEW.body->>'delta_ingress_bytes' ELSE NEW.body->>'delta_egress_bytes' END
 WHERE id=NEW.node_id;
 UPDATE nodes SET status= CASE WHEN monthly_quota_bytes>0 AND used_bytes_cycle>=monthly_quota_bytes*cutoff_pct/100.0 THEN 'exhausted' ELSE 'online' END WHERE id=NEW.node_id;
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
CREATE TRIGGER quota_event AFTER UPDATE OF status ON nodes WHEN NEW.status='exhausted' AND OLD.status!='exhausted' BEGIN
 INSERT INTO security_events(created_at,type,node_id) VALUES(unixepoch(),'quota_exhausted',NEW.id);
END;
-- 源站迁移后旧海报不得再被新的同站点配置命中。
CREATE TRIGGER site_origin_change AFTER UPDATE OF upstream_url ON sites
WHEN NEW.upstream_url!=OLD.upstream_url BEGIN
 UPDATE sites SET cache_version=max(cache_version,OLD.cache_version+1) WHERE id=NEW.id;
END;
