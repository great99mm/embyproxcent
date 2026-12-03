use crate::config::{Config, Site, http_url};
use anyhow::{Result, ensure};
use ipnet::IpNet;
use reqwest::{
    Client,
    dns::{Addrs, Name, Resolve, Resolving},
};
use std::{
    net::{IpAddr, SocketAddr},
    sync::{Arc, LazyLock},
    time::Duration,
};
use url::Url;
static BLOCKED: LazyLock<Vec<IpNet>> = LazyLock::new(|| {
    "0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.31.196.0/24 192.52.193.0/24 192.88.99.0/24 192.168.0.0/16 192.175.48.0/24 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4 2001::/23 2001:db8::/32 2002::/16 3fff::/20 2620:4f:8000::/48".split_whitespace().map(|v|v.parse().unwrap()).collect()
});
fn public(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    if let IpAddr::V6(v) = ip
        && v.segments()[0] >> 13 != 1
    {
        return false;
    }
    !BLOCKED.iter().any(|net| net.contains(&ip))
}
// 检查与连接使用同一批 IP；TLS 握手仍使用原 URL 域名校验服务器。
struct Resolver;
fn checked(ips: &[SocketAddr]) -> Result<()> {
    let local = if_addrs::get_if_addrs()?;
    ensure!(
        !ips.is_empty()
            && ips.iter().all(|s| public(s.ip())
                && !local
                    .iter()
                    .any(|l| l.ip().to_canonical() == s.ip().to_canonical())),
        "动态地址不允许"
    );
    Ok(())
}
impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let ips: Vec<_> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            checked(&ips)?;
            Ok(Box::new(ips.into_iter()) as Addrs)
        })
    }
}
pub struct Network {
    trusted: Client,
    guarded: Client,
    websocket: Client,
    insecure: Option<(Client, Client)>,
    names: Vec<String>,
    private: bool,
}
pub fn matches_name(pattern: &str, host: &str) -> bool {
    let host = host.trim_end_matches('.');
    let pattern = pattern.trim_end_matches('.');
    if let Some(p) = pattern.strip_prefix("*.") {
        host.split_once('.')
            .is_some_and(|(_, rest)| rest.eq_ignore_ascii_case(p))
    } else {
        pattern.eq_ignore_ascii_case(host)
    }
}
impl Network {
    pub fn new(c: &Config) -> Result<Self> {
        let builder = || {
            Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .pool_max_idle_per_host(4)
        };
        Ok(Self {
            insecure: if c.sites.iter().any(|site| site.insecure_tls) {
                Some((
                    builder().danger_accept_invalid_certs(true).build()?,
                    builder()
                        .danger_accept_invalid_certs(true)
                        .http1_only()
                        .build()?,
                ))
            } else {
                None
            },
            trusted: builder().build()?,
            websocket: builder().http1_only().build()?,
            guarded: builder().dns_resolver(Arc::new(Resolver)).build()?,
            names: c
                .tls
                .domains
                .iter()
                .chain(c.sites.iter().map(|s| &s.host))
                .cloned()
                .collect(),
            private: c.server.allow_private_targets,
        })
    }
    pub fn client(
        &self,
        url: &Url,
        site: &Site,
        ingress: &str,
        websocket: bool,
    ) -> Result<&Client> {
        http_url(url)?;
        if url.origin() == site.upstream.origin() {
            if site.insecure_tls
                && let Some((http, upgrade)) = &self.insecure
            {
                return Ok(if websocket { upgrade } else { http });
            }
            return Ok(if websocket {
                &self.websocket
            } else {
                &self.trusted
            });
        }
        self.dynamic_client(url, ingress)
    }
    /// 托管令牌中的首跳也属于动态目标，禁止享受显式配置源站的内网豁免。
    pub fn dynamic_client(&self, url: &Url, ingress: &str) -> Result<&Client> {
        http_url(url)?;
        let host = url.host_str().unwrap();
        ensure!(
            !matches_name(ingress, host) && !self.names.iter().any(|name| matches_name(name, host)),
            "拒绝代理自身域名"
        );
        if self.private {
            return Ok(&self.trusted);
        }
        if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
            checked(&[SocketAddr::new(ip, 0)])?;
        }
        Ok(&self.guarded)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reserved() {
        for s in [
            "127.0.0.1",
            "10.2.3.4",
            "169.254.1.1",
            "100.64.0.1",
            "::1",
            "fd00::5",
            "::ffff:127.0.0.1",
            "64:ff9b::1",
            "2002::1",
            "2001:db8::1",
        ] {
            assert!(!public(s.parse().unwrap()), "{s}");
        }
        assert!(public("1.1.1.1".parse().unwrap()));
    }
}
