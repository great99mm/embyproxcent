use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs,
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
};
use url::Url;

pub const EXAMPLE: &str = include_str!("../config.example.toml");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default)]
    pub server: Server,
    pub tls: Tls,
    #[serde(default)]
    pub log: Log,
    pub control: Option<Control>,
    #[serde(default)]
    pub sites: Vec<Site>,
}
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Server {
    pub mode: String,
    pub listen: SocketAddr,
    pub data_dir: PathBuf,
    pub allow_private_targets: bool,
    pub capability_key: Option<String>,
    pub structured_limit_mb: usize,
    pub parse_concurrency: usize,
}
impl Default for Server {
    fn default() -> Self {
        Self {
            mode: "standalone".into(),
            listen: ([0, 0, 0, 0], 2083).into(),
            data_dir: "data".into(),
            allow_private_targets: false,
            capability_key: None,
            structured_limit_mb: 8,
            parse_concurrency: 8,
        }
    }
}
/// 仅托管节点需要配置主控。密钥在加载时解析环境变量，避免运行中轮换不一致。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Control {
    pub node_id: String,
    pub control_url: Url,
    pub secret: Option<String>,
    pub prev_secret: Option<String>,
    #[serde(default = "busy_interval")]
    pub heartbeat_interval_secs: u64,
    #[serde(default = "idle_interval")]
    pub idle_heartbeat_secs: u64,
    #[serde(default)]
    pub local_quota_hard_gb: u64,
    #[serde(default)]
    pub insecure_tls: bool,
}
fn busy_interval() -> u64 {
    30
}
fn idle_interval() -> u64 {
    60
}
impl Control {
    fn validate(&mut self) -> Result<()> {
        ensure!(
            !self.node_id.trim().is_empty()
                && self.node_id.trim() == self.node_id
                && reqwest::header::HeaderValue::from_str(&self.node_id).is_ok(),
            "无效的 node_id"
        );
        http_url(&self.control_url)?;
        ensure!(
            (5..=300).contains(&self.heartbeat_interval_secs)
                && (10..=600).contains(&self.idle_heartbeat_secs),
            "心跳间隔超出范围"
        );
        if self.secret.is_none() {
            self.secret = std::env::var("EP_NODE_SECRET").ok();
        }
        if self.prev_secret.is_none() {
            self.prev_secret = std::env::var("EP_NODE_PREV_SECRET").ok();
        }
        key_bytes(self.secret.as_deref().context("缺少节点密钥")?)?;
        if let Some(s) = &self.prev_secret {
            key_bytes(s)?;
        }
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Tls {
    pub mode: String,
    pub domains: Vec<String>,
    pub api_token: Option<String>,
    pub email: Option<String>,
    pub renew_before_days: u32,
    pub fullchain: Option<PathBuf>,
    pub privkey: Option<PathBuf>,
    pub directory_url: String,
}
impl Default for Tls {
    fn default() -> Self {
        Self {
            mode: "cloudflare".into(),
            domains: vec![],
            api_token: None,
            email: None,
            renew_before_days: 30,
            fullchain: None,
            privkey: None,
            directory_url: "https://acme-v02.api.letsencrypt.org/directory".into(),
        }
    }
}
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Log {
    pub level: String,
    pub dir: PathBuf,
    pub max_total_mb: u64,
    pub max_backups: usize,
}
impl Default for Log {
    fn default() -> Self {
        Self {
            level: "info".into(),
            dir: "logs".into(),
            max_total_mb: 50,
            max_backups: 4,
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Site {
    pub upstream: Url,
    #[serde(default)]
    pub insecure_tls: bool,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub path_prefix: String,
}
impl Site {
    // 把同源路径映射回站点入口，同时处理 upstream 自带的挂载目录。
    pub fn client_path(&self, path: &str) -> String {
        let mount = self.upstream.path().trim_end_matches('/');
        let suffix = path
            .strip_prefix(mount)
            .filter(|p| p.is_empty() || p.starts_with('/'))
            .unwrap_or(path);
        format!("{}/{}", self.path_prefix, suffix.trim_start_matches('/'))
    }

    // 令牌绑定路由及上游，使配置重排不影响播放，同时防止换站后重用。
    pub fn identity(&self) -> String {
        // 对三元组编码后取摘要，域名或前缀含分隔符也不会造成站点混淆。
        let tuple = serde_json::to_vec(&(&self.host, &self.path_prefix, &self.upstream))
            .expect("字符串序列化失败");
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(ring::digest::digest(&ring::digest::SHA256, &tuple))
    }
}
pub fn key_bytes(s: &str) -> Result<[u8; 32]> {
    STANDARD
        .decode(s)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("密钥长度必须为 32 字节"))
}
pub fn http_url(u: &Url) -> Result<()> {
    ensure!(
        matches!(u.scheme(), "http" | "https")
            && u.has_host()
            && u.username().is_empty()
            && u.password().is_none(),
        "需要无用户信息的 HTTP(S) 地址"
    );
    Ok(())
}
impl Config {
    pub fn load(path: &Path) -> Result<Self> {
        let mut c: Self = toml::from_str(&fs::read_to_string(path).context("读取配置失败")?)?;
        c.validate()?;
        let base = fs::canonicalize(path)?.parent().unwrap().to_owned();
        for p in [&mut c.server.data_dir, &mut c.log.dir]
            .into_iter()
            .chain(c.tls.fullchain.iter_mut())
            .chain(c.tls.privkey.iter_mut())
        {
            *p = base.join(&*p);
        }
        Ok(c)
    }
    pub fn validate(&mut self) -> Result<()> {
        ensure!(
            !matches!(self.server.listen.port(), 80 | 443),
            "禁止监听 80 和 443 端口，请使用 2083 等端口"
        );
        ensure!(
            (1..=50).contains(&self.log.max_total_mb),
            "日志总量必须在 1 到 50 MB 之间"
        );
        ensure!(self.log.max_backups <= 128, "日志归档数过大");
        ensure!(
            (1..=128).contains(&self.server.structured_limit_mb)
                && (1..=256).contains(&self.server.parse_concurrency),
            "解析大小或并发数超出范围"
        );
        if let Some(s) = &self.server.capability_key {
            key_bytes(s)?;
        }
        self.log
            .level
            .parse::<tracing::Level>()
            .context("日志级别应为 error、warn、info、debug 或 trace")?;
        for entry in &mut self.tls.domains {
            let name = entry
                .trim()
                .strip_suffix('.')
                .unwrap_or(entry.trim())
                .to_ascii_lowercase();
            let domain = name.strip_prefix("*.").unwrap_or(&name);
            ensure!(
                name.len() <= 253
                    && domain
                        .split('.')
                        .all(|label| (1..=63).contains(&label.len())
                            && !label.starts_with('-')
                            && !label.ends_with('-')
                            && label
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || c == b'-')),
                "证书域名格式错误: {entry}"
            );
            *entry = name;
        }
        match self.tls.mode.as_str() {
            "cloudflare" => ensure!(!self.tls.domains.is_empty(), "请配置证书域名"),
            "manual" => ensure!(
                self.tls.fullchain.is_some() && self.tls.privkey.is_some(),
                "手工模式需要 fullchain 和 privkey"
            ),
            _ => anyhow::bail!("未知 TLS 模式"),
        }
        match self.server.mode.as_str() {
            "standalone" => ensure!(!self.sites.is_empty(), "至少需要一个站点"),
            "managed" => self
                .control
                .as_mut()
                .context("托管模式需要 [control]")?
                .validate()?,
            _ => anyhow::bail!("未知的 server.mode"),
        }
        let mut seen = HashSet::new();
        for s in &mut self.sites {
            http_url(&s.upstream)?;
            ensure!(
                s.upstream.query().is_none() && s.upstream.fragment().is_none(),
                "上游地址不能含查询参数或片段"
            );
            s.host = s.host.to_ascii_lowercase();
            ensure!(
                s.path_prefix.is_empty() || s.path_prefix.starts_with('/'),
                "路径前缀须以 / 开头"
            );
            s.path_prefix = s.path_prefix.trim_end_matches('/').into();
            ensure!(
                seen.insert((s.host.clone(), s.path_prefix.clone())),
                "重复的站点路由"
            );
        }
        Ok(())
    }
}
// 临时文件与目标位于同一文件系统。先同步内容，再原子发布，并同步目录项。
pub fn atomic(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    if replace {
        tmp.persist(path)?;
    } else {
        tmp.persist_noclobber(path)?;
    }
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn domains_and_verbosity() {
        let mut c: Config = toml::from_str(EXAMPLE).unwrap();
        c.tls.domains = vec!["  *.Sub.EXAMPLE.org. ".into()];
        c.validate().unwrap();
        assert_eq!(c.tls.domains, ["*.sub.example.org"]);
        for invalid in [
            "https://emby.home",
            "example.org:2083",
            "a..org",
            "a.*.org",
            "-a.org",
            "*.",
            ".",
        ] {
            c.tls.domains = vec![invalid.into()];
            assert!(c.validate().is_err());
        }
        c.tls.domains = vec!["media.example.com".into()];
        for level in ["error", "warn", "info", "debug", "trace"] {
            c.log.level = level.into();
            c.validate().unwrap();
        }
        c.log.level = "noisy".into();
        assert!(c.validate().is_err());
    }
    #[test]
    fn limits() {
        let mut c: Config = toml::from_str(EXAMPLE).unwrap();
        assert_eq!(Server::default().listen.port(), 2083);
        c.validate().unwrap();
        for port in [80, 443] {
            c.server.listen.set_port(port);
            assert!(c.validate().is_err());
        }
        c.server.listen.set_port(2083);
        c.log.max_total_mb = 51;
        assert!(c.validate().is_err());
    }
}

#[cfg(test)]
mod managed_tests {
    use super::*;
    #[test]
    fn modes_and_control_limits() -> Result<()> {
        let mut c: Config = toml::from_str(EXAMPLE)?;
        c.sites.clear();
        assert!(c.validate().is_err());
        c.server.mode = "managed".into();
        assert!(c.validate().is_err());
        c.control = Some(toml::from_str(&format!(
            "node_id='n1'\ncontrol_url='https://panel.test/control/v1/heartbeat'\nsecret='{}'",
            STANDARD.encode([7; 32])
        ))?);
        c.validate()?;
        let ctrl = c.control.as_mut().unwrap();
        assert_eq!(
            (
                ctrl.heartbeat_interval_secs,
                ctrl.idle_heartbeat_secs,
                ctrl.local_quota_hard_gb,
                ctrl.insecure_tls
            ),
            (30, 60, 0, false)
        );
        ctrl.heartbeat_interval_secs = 4;
        assert!(ctrl.validate().is_err());
        ctrl.heartbeat_interval_secs = 300;
        ctrl.idle_heartbeat_secs = 601;
        assert!(ctrl.validate().is_err());
        ctrl.idle_heartbeat_secs = 10;
        ctrl.prev_secret = Some(STANDARD.encode([1; 31]));
        assert!(ctrl.validate().is_err());
        ctrl.prev_secret = Some(STANDARD.encode([1; 32]));
        ctrl.validate()?;
        ctrl.control_url = Url::parse("file:///dev/null")?;
        assert!(ctrl.validate().is_err());
        ctrl.control_url = Url::parse("http://panel.test")?;
        ctrl.node_id.clear();
        assert!(ctrl.validate().is_err());
        ctrl.node_id = "n1".into();
        ctrl.secret = Some("invalid".into());
        assert!(ctrl.validate().is_err());
        c.server.mode = "auto".into();
        assert!(c.validate().is_err());
        Ok(())
    }
}
