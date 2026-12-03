//! 托管节点控制面。热路径只更新会话原子计数；心跳任务独占待确认队列。
use crate::{
    cap::{self, ManagedCodec},
    config::{self, Control},
};
use anyhow::{Context, Result, ensure};
use arc_swap::ArcSwap;
use ring::{digest, hmac};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    fmt::Write,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::Duration,
};
use tokio::{
    sync::{Notify, oneshot},
    time::{Instant, sleep_until},
};

#[derive(Default)]
struct Counters {
    egress: AtomicU64,
    ingress: AtomicU64,
    requests: AtomicU64,
    errors: AtomicU64,
}

#[derive(Default, Serialize, Deserialize)]
struct SiteDelta {
    site_id: String,
    egress_bytes: u64,
    ingress_bytes: u64,
    requests: u64,
}
#[derive(Serialize, Deserialize)]
struct SessionDelta {
    psid: String,
    site_id: String,
    bytes: u64,
}
#[derive(Default, Serialize, Deserialize)]
struct Report {
    report_seq: u64,
    uptime_sec: u64,
    version: String,
    active_conns: u64,
    delta_egress_bytes: u64,
    delta_ingress_bytes: u64,
    delta_requests: u64,
    delta_errors_5xx: u64,
    by_site: Vec<SiteDelta>,
    active_sessions: Vec<SessionDelta>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct Decisions {
    quota_exhausted: bool,
    node_disabled: bool,
    revoked_before: u64,
}
#[derive(Deserialize)]
struct Ack {
    ok: bool,
    #[serde(flatten)]
    decisions: Decisions,
    heartbeat_interval_sec: u64,
    idle_heartbeat_sec: u64,
}
/// 原子发布的检查点同时保存序号与冻结载荷，超时或重启后可以重放相同的字节。
#[derive(Default, Serialize, Deserialize)]
struct Journal {
    last_seq: u64,
    total_egress: u64,
    pending: VecDeque<Report>,
    decisions: Decisions,
}

pub struct Node {
    pub codec: ManagedCodec,
    decisions: ArcSwap<Decisions>,
    sessions: Mutex<BTreeMap<(String, String), Arc<Counters>>>,
    active: AtomicU64,
    rejected: AtomicU64,
    total: AtomicU64,
    limit: u64,
    activity: Notify,
    started: Instant,
}
/// 守卫的最后一个引用随响应体释放，取消回源或下游提前断开也能归还连接计数。
pub struct Meter {
    node: Arc<Node>,
    counters: Arc<Counters>,
}
impl Drop for Meter {
    fn drop(&mut self) {
        self.node.active.fetch_sub(1, Relaxed);
    }
}
impl Meter {
    pub fn ingress(&self, n: usize) {
        self.counters.ingress.fetch_add(n as u64, Relaxed);
    }
    pub fn error(&self) {
        self.counters.errors.fetch_add(1, Relaxed);
    }
    pub fn egress(&self, n: usize) -> usize {
        // 多个响应并发争用最后一帧的额度时，只有实际获准发送的字节才记账。
        let mut used = self.node.total.load(Relaxed);
        let limit = if self.node.limit == 0 {
            u64::MAX
        } else {
            self.node.limit
        };
        loop {
            let bytes = (n as u64).min(limit.saturating_sub(used));
            match self
                .node
                .total
                .compare_exchange_weak(used, used + bytes, Relaxed, Relaxed)
            {
                Ok(_) => {
                    self.counters.egress.fetch_add(bytes, Relaxed);
                    return bytes as usize;
                }
                Err(current) => used = current,
            }
        }
    }
}
impl Node {
    // 未通过鉴权的请求没有可信站点标识，只计入节点级总请求数。
    pub fn reject(&self) {
        if self.rejected.fetch_add(1, Relaxed) == 0 {
            self.activity.notify_one();
        }
    }
    pub fn revoked_before(&self) -> u64 {
        self.decisions.load().revoked_before
    }
    pub fn blocked(&self) -> bool {
        let d = self.decisions.load();
        d.quota_exhausted
            || d.node_disabled
            || (self.limit > 0 && self.total.load(Relaxed) >= self.limit)
    }
    pub fn begin(self: &Arc<Self>, site: &str, session: &str) -> Arc<Meter> {
        let mut sessions = self.sessions.lock().unwrap();
        let counters = sessions
            .entry((site.into(), session.into()))
            .or_default()
            .clone();
        counters.requests.fetch_add(1, Relaxed);
        if self.active.fetch_add(1, Relaxed) == 0 {
            self.activity.notify_one();
        }
        Arc::new(Meter {
            node: self.clone(),
            counters,
        })
    }
    fn snapshot(&self, seq: u64) -> Report {
        let mut sites = BTreeMap::new();
        let mut report = Report {
            report_seq: seq,
            delta_requests: self.rejected.swap(0, Relaxed),
            uptime_sec: self.started.elapsed().as_secs(),
            version: env!("CARGO_PKG_VERSION").into(),
            active_conns: self.active.load(Relaxed),
            ..Default::default()
        };
        self.sessions.lock().unwrap().retain(|(site, psid), c| {
            // 先判断守卫是否全部释放，再提取增量；反过来会漏掉并发断开时的最后一帧。
            let live = Arc::get_mut(c).is_none();
            let output = c.egress.swap(0, Relaxed);
            let input = c.ingress.swap(0, Relaxed);
            let requests = c.requests.swap(0, Relaxed);
            report.delta_errors_5xx += c.errors.swap(0, Relaxed);
            report.delta_requests += requests;
            report.delta_egress_bytes += output;
            report.delta_ingress_bytes += input;
            let row = sites.entry(site.clone()).or_insert_with(|| SiteDelta {
                site_id: site.clone(),
                ..Default::default()
            });
            row.egress_bytes += output;
            row.ingress_bytes += input;
            row.requests += requests;
            if !psid.is_empty() && (live || output > 0) {
                report.active_sessions.push(SessionDelta {
                    site_id: site.clone(),
                    psid: psid.clone(),
                    bytes: output,
                });
            }
            live
        });
        report.by_site = sites.into_values().collect();
        report
    }
}

pub fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(out, "{b:02x}").unwrap();
    }
    out
}
pub fn signature(key: &hmac::Key, ts: u64, nonce: &str, body: &[u8]) -> String {
    let hash = hex(digest::digest(&digest::SHA256, body).as_ref());
    hex(hmac::sign(key, format!("{ts}\n{nonce}\n{hash}").as_bytes()).as_ref())
}

pub struct Reporter {
    node: Arc<Node>,
    id: String,
    url: url::Url,
    key: hmac::Key,
    client: reqwest::Client,
    journal: Journal,
    path: PathBuf,
    busy: u64,
    idle: u64,
}
impl Reporter {
    pub fn new(cfg: &Control, dir: &Path) -> Result<(Arc<Node>, Self)> {
        let active = config::key_bytes(cfg.secret.as_deref().context("缺少节点密钥")?)?;
        let previous = cfg
            .prev_secret
            .as_deref()
            .map(config::key_bytes)
            .transpose()?;
        let key = cap::derive_key(&active, &format!("control-hmac:{}", cfg.node_id));
        // 文件名取摘要，节点标识可包含 Unicode 或路径分隔符。
        let name = hex(digest::digest(&digest::SHA256, cfg.node_id.as_bytes()).as_ref());
        let path = dir.join(format!("heartbeat-{name}.json"));
        let journal: Journal = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Journal::default(),
            Err(e) => return Err(e.into()),
        };
        let node = Arc::new(Node {
            codec: ManagedCodec::new(&cfg.node_id, &active, previous.as_ref()),
            decisions: ArcSwap::from_pointee(journal.decisions.clone()),
            sessions: Mutex::default(),
            active: AtomicU64::default(),
            rejected: AtomicU64::default(),
            total: AtomicU64::new(journal.total_egress),
            limit: cfg.local_quota_hard_gb.saturating_mul(1 << 30),
            activity: Notify::new(),
            started: Instant::now(),
        });
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .danger_accept_invalid_certs(cfg.insecure_tls)
            .build()?;
        Ok((
            node.clone(),
            Self {
                node,
                id: cfg.node_id.clone(),
                url: cfg.control_url.clone(),
                key: hmac::Key::new(hmac::HMAC_SHA256, &key),
                client,
                journal,
                path,
                busy: cfg.heartbeat_interval_secs,
                idle: cfg.idle_heartbeat_secs,
            },
        ))
    }
    fn freeze(&mut self) {
        self.journal.last_seq += 1;
        let report = self.node.snapshot(self.journal.last_seq);
        self.journal.total_egress += report.delta_egress_bytes;
        self.journal.pending.push_back(report);
    }
    fn save(&self) -> Result<()> {
        config::atomic(&self.path, &serde_json::to_vec(&self.journal)?, true)
    }
    async fn deliver(&mut self) -> Result<()> {
        self.save()?;
        while let Some(report) = self.journal.pending.front() {
            let body = serde_json::to_vec(report)?;
            let ts = cap::now();
            let mut nonce = [0; 16];
            cap::random(&mut nonce)?;
            let nonce = hex(&nonce);
            let sig = signature(&self.key, ts, &nonce, &body);
            let response = self
                .client
                .post(self.url.clone())
                .header("content-type", "application/json")
                .header("x-ep-node-id", &self.id)
                .header("x-ep-ts", ts)
                .header("x-ep-nonce", nonce)
                .header("x-ep-sig", sig)
                .body(body)
                .send()
                .await?;
            ensure!(
                response.status() == reqwest::StatusCode::OK,
                "心跳响应 {}",
                response.status()
            );
            let ack: Ack = response.json().await?;
            ensure!(ack.ok, "主控未确认心跳");
            self.busy = ack.heartbeat_interval_sec.clamp(5, 300);
            self.idle = ack.idle_heartbeat_sec.clamp(10, 600);
            self.journal.decisions = ack.decisions.clone();
            self.node.decisions.store(Arc::new(ack.decisions));
            self.journal.pending.pop_front();
            self.save()?;
        }
        Ok(())
    }
    pub async fn run(mut self, mut shutdown: oneshot::Receiver<()>) {
        loop {
            if self.journal.pending.is_empty() {
                self.freeze();
            }
            tokio::select! {
                biased;
                _ = &mut shutdown => break,
                result = self.deliver() => if let Err(e) = result { tracing::warn!("心跳待重试: {e}"); }
            }
            let start = Instant::now();
            let active = self.node.active.load(Relaxed) > 0 || !self.journal.pending.is_empty();
            let delay = if active { self.busy } else { self.idle };
            tokio::select! {
                _ = &mut shutdown => break,
                _ = sleep_until(start + Duration::from_secs(delay)) => {},
                _ = self.node.activity.notified(), if !active => {
                    tokio::select! {
                        _ = &mut shutdown => break,
                        _ = sleep_until(start + Duration::from_secs(self.busy.min(self.idle))) => {},
                    }
                }
            }
        }
        // 连接排空后另取一次快照；先补发旧序号，再提交停机时新增的流量。
        self.freeze();
        match tokio::time::timeout(Duration::from_secs(5), self.deliver()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => tracing::warn!("最终心跳待重试: {e}"),
            Err(_) => tracing::warn!("最终心跳超时，待下次启动重试"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};

    fn config() -> Result<Control> {
        Ok(toml::from_str(&format!(
            "node_id='n1'\ncontrol_url='http://localhost/control/v1/heartbeat'\nlocal_quota_hard_gb=1\nsecret='{}'",
            STANDARD.encode([42; 32])
        ))?)
    }

    #[test]
    fn session_deltas_and_hard_limit_survive_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let config = config()?;
        let (node, mut reporter) = Reporter::new(&config, dir.path())?;
        let a = node.begin("a", "same-session");
        let b = node.begin("b", "same-session");
        a.ingress(4);
        assert_eq!(a.egress(12), 12);
        b.ingress(7);
        assert_eq!(b.egress(1 << 30), (1 << 30) - 12);
        assert_eq!(a.egress(1), 0);
        assert!(node.blocked());
        b.error();
        drop(b);
        reporter.freeze();
        let first = &reporter.journal.pending[0];
        assert_eq!(first.delta_requests, 2);
        assert_eq!(first.delta_egress_bytes, 1 << 30);
        assert_eq!(first.delta_errors_5xx, 1);
        assert_eq!(first.active_conns, 1);
        assert_eq!(first.by_site.len(), 2);
        assert_eq!(first.by_site[0].ingress_bytes, 4);
        assert_eq!(first.by_site[1].ingress_bytes, 7);
        assert_eq!(first.active_sessions[0].bytes, 12);
        assert_eq!(first.active_sessions[1].bytes, (1 << 30) - 12);
        let frozen = serde_json::to_vec(first)?;
        a.ingress(5);
        drop(a);
        reporter.freeze();
        assert_eq!(reporter.journal.pending[1].active_conns, 0);
        reporter.save()?;
        drop(reporter);
        let (again, restored) = Reporter::new(&config, dir.path())?;
        assert!(again.blocked());
        assert_eq!(restored.journal.last_seq, 2);
        assert_eq!(serde_json::to_vec(&restored.journal.pending[0])?, frozen);
        assert_eq!(restored.journal.pending[1].delta_ingress_bytes, 5);
        assert_eq!(again.snapshot(3).delta_requests, 0);
        Ok(())
    }
}
