use crate::{
    config::{Config, atomic},
    dns::Dns,
    network::matches_name,
};
use anyhow::{Context, Result, bail, ensure};
use arc_swap::ArcSwap;
use instant_acme::{
    Account, AuthorizationStatus, ChallengeType, Identifier, NewAccount, NewOrder, OrderStatus,
    RetryPolicy,
};
use rustls::{
    ServerConfig,
    server::{ClientHello, ResolvesServerCert},
    sign::CertifiedKey,
};
use std::{
    fs,
    io::BufReader,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::time::{sleep, timeout};
use tokio_rustls::TlsAcceptor;
use x509_parser::{extensions::GeneralName, parse_x509_certificate};

#[derive(Debug)]
struct Resolver(ArcSwap<CertifiedKey>);
impl ResolvesServerCert for Resolver {
    fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.load_full())
    }
}
pub struct Certificate {
    pub key: Arc<CertifiedKey>,
    pub remaining: i64,
}
fn decode(chain: &[u8], key: &[u8], domains: &[String]) -> Result<Certificate> {
    let chain =
        rustls_pemfile::certs(&mut BufReader::new(chain)).collect::<std::io::Result<Vec<_>>>()?;
    let private =
        rustls_pemfile::private_key(&mut BufReader::new(key))?.context("缺少 TLS 私钥")?;
    let leaf = chain.first().context("证书链为空")?;
    let (_, cert) = parse_x509_certificate(leaf.as_ref())
        .map_err(|_| anyhow::anyhow!("无法解析 X.509 证书"))?;
    ensure!(cert.validity().is_valid(), "证书尚未生效或已经过期");
    let san = cert.subject_alternative_name()?;
    for d in domains {
        ensure!(
            san.as_ref().is_some_and(|s| s
                .value
                .general_names
                .iter()
                .any(|n| matches!(n,GeneralName::DNSName(name) if matches_name(name,d)))),
            "证书未覆盖 {d}"
        );
    }
    let remaining = cert.validity().not_after.timestamp() - crate::cap::now() as i64;
    let key = CertifiedKey::from_der(chain, private, &rustls::crypto::ring::default_provider())?;
    Ok(Certificate {
        key: Arc::new(key),
        remaining,
    })
}
pub fn read(c: &Config) -> Result<Certificate> {
    let (cert, key) = if c.tls.mode == "manual" {
        (
            c.tls.fullchain.clone().context("缺少证书路径")?,
            c.tls.privkey.clone().context("缺少私钥路径")?,
        )
    } else {
        let dir = c.server.data_dir.join("certs").canonicalize()?;
        (dir.join("fullchain.pem"), dir.join("privkey.pem"))
    };
    decode(&fs::read(cert)?, &fs::read(key)?, &c.tls.domains)
}
async fn account(c: &Config) -> Result<Account> {
    let dir = &c.tls.directory_url;
    let hash = ring::digest::digest(&ring::digest::SHA256, dir.as_bytes());
    let tag = hash.as_ref()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let path = c.server.data_dir.join(format!("account-{tag}.json"));
    let builder = Account::builder()?;
    if path.try_exists()? {
        return Ok(builder
            .from_credentials(serde_json::from_slice(&fs::read(path)?)?)
            .await?);
    }
    let mail = c.tls.email.as_ref().map(|s| format!("mailto:{s}"));
    let contact = mail.as_deref().into_iter().collect::<Vec<_>>();
    let (acct, creds) = builder
        .create(
            &NewAccount {
                contact: &contact,
                terms_of_service_agreed: true,
                only_return_existing: false,
            },
            dir.clone(),
            None,
        )
        .await?;
    atomic(&path, &serde_json::to_vec(&creds)?, false)?;
    Ok(acct)
}
pub fn install_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
async fn issue(c: &Config) -> Result<(String, String)> {
    let token = c
        .tls
        .api_token
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            ["CF_API_TOKEN", "CLOUDFLARE_API_TOKEN"]
                .into_iter()
                .find_map(|name| std::env::var(name).ok().filter(|s| !s.is_empty()))
        })
        .context("请提供 Cloudflare API Token")?;
    let dns = Dns::new(token)?;
    let acct = account(c).await?;
    let names = c
        .tls
        .domains
        .iter()
        .cloned()
        .map(Identifier::Dns)
        .collect::<Vec<_>>();
    let mut order = acct.new_order(&NewOrder::new(&names)).await?;
    let order_url = order.url().to_string();
    let mut authorizations = order.authorizations();
    while let Some(r) = authorizations.next().await {
        let mut auth = r?;
        if auth.status == AuthorizationStatus::Valid {
            continue;
        }
        ensure!(
            auth.status == AuthorizationStatus::Pending,
            "ACME 授权状态异常"
        );
        let auth_url = auth.url().to_owned();
        let mut challenge = auth
            .challenge(ChallengeType::Dns01)
            .context("CA 未提供 DNS-01")?;
        let domain = challenge.identifier().to_string();
        let value = challenge.key_authorization().dns_value();
        dns.verify(&domain, &value, async {
            timeout(Duration::from_secs(180), async {
                challenge.set_ready().await?;
                let mut copy = acct.order(order_url.clone()).await?;
                let mut auths = copy.authorizations();
                while let Some(a) = auths.next().await {
                    let mut a = a?;
                    if a.url() != auth_url {
                        continue;
                    }
                    loop {
                        match a.refresh().await?.status {
                            AuthorizationStatus::Valid => return Ok(()),
                            AuthorizationStatus::Pending => sleep(Duration::from_secs(3)).await,
                            _ => bail!("ACME 拒绝 DNS 验证"),
                        }
                    }
                }
                bail!("找不到授权")
            })
            .await?
        })
        .await?;
    }
    ensure!(
        order.poll_ready(&RetryPolicy::default()).await? == OrderStatus::Ready,
        "ACME 订单未就绪"
    );
    let key = order.finalize().await?;
    let chain = order.poll_certificate(&RetryPolicy::default()).await?;
    Ok((chain, key))
}
// 每次签发产生一对独立的 PEM 文件，校验后原子替换目录链接，掉电不会产生证书与私钥混搭。
fn publish(dir: &Path, chain: &str, key: &str) -> Result<()> {
    let current = dir.join("certs");
    let old = fs::read_link(&current).ok();
    let stage = tempfile::Builder::new()
        .prefix("cert-gen-")
        .tempdir_in(dir)?;
    atomic(&stage.path().join("fullchain.pem"), chain.as_bytes(), false)?;
    atomic(&stage.path().join("privkey.pem"), key.as_bytes(), false)?;
    let target = PathBuf::from(stage.path().file_name().unwrap());
    let scratch = tempfile::tempdir_in(dir)?;
    let link = scratch.path().join("current");
    symlink(&target, &link)?;
    fs::rename(link, current)?;
    let _ = stage.keep();
    fs::File::open(dir)?.sync_all()?;
    if let Some(old) = old
        && old.components().count() == 1
        && old.to_string_lossy().starts_with("cert-gen-")
    {
        fs::remove_dir_all(dir.join(old))?;
    }
    Ok(())
}
pub async fn renew(c: &Config, force: bool) -> Result<Certificate> {
    install_provider();
    if c.tls.mode == "manual" {
        ensure!(!force, "手工模式请自行替换 PEM 文件");
        return read(c);
    }
    fs::create_dir_all(&c.server.data_dir)?;
    let lock = fs::File::create(c.server.data_dir.join(".acme.lock"))?;
    lock.try_lock().context("已有证书任务正在运行")?;
    if !force
        && let Ok(cert) = read(c)
        && cert.remaining > i64::from(c.tls.renew_before_days) * 86400
    {
        return Ok(cert);
    }
    let (chain, key) = issue(c).await?;
    let cert = decode(chain.as_bytes(), key.as_bytes(), &c.tls.domains)?;
    publish(&c.server.data_dir, &chain, &key)?;
    Ok(cert)
}
pub async fn acceptor(c: Arc<Config>) -> Result<TlsAcceptor> {
    let first = match renew(&c, false).await {
        Ok(cert) => cert,
        Err(e) => {
            let cert = read(&c).with_context(|| format!("启动证书检查失败: {e:#}"))?;
            tracing::warn!("续期失败，继续使用有效证书: {e}");
            cert
        }
    };
    let resolver = Arc::new(Resolver(ArcSwap::from(first.key)));
    let mut tls = ServerConfig::builder()
        .with_no_client_auth()
        .with_cert_resolver(resolver.clone());
    tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(3600)).await;
            match renew(&c, false).await {
                Ok(cert) => resolver.0.store(cert.key),
                Err(e) => tracing::error!("证书检查失败: {e:#}"),
            }
        }
    });
    Ok(TlsAcceptor::from(Arc::new(tls)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    #[tokio::test]
    async fn certificate_pair_and_renewal_window() -> Result<()> {
        let mut c: Config = toml::from_str(crate::config::EXAMPLE)?;
        let dir = tempfile::tempdir()?;
        c.server.data_dir = dir.path().into();
        let names = vec!["*.example.com".to_owned()];
        let first = rcgen::generate_simple_self_signed(names.clone())?;
        let next = rcgen::generate_simple_self_signed(names)?;
        let pem = first.cert.pem();
        let key = first.signing_key.serialize_pem();
        assert!(
            decode(
                pem.as_bytes(),
                next.signing_key.serialize_pem().as_bytes(),
                &c.tls.domains
            )
            .is_err()
        );
        assert!(decode(pem.as_bytes(), key.as_bytes(), &["a.b.example.com".into()]).is_err());
        publish(dir.path(), &pem, &key)?;
        // 已覆盖域名且有效期足够时，本地检查即可完成，无需 Cloudflare 凭据。
        let active = renew(&c, false).await?;
        assert_eq!(active.key.cert[0], *first.cert.der());
        publish(
            dir.path(),
            &next.cert.pem(),
            &next.signing_key.serialize_pem(),
        )?;
        assert_eq!(read(&c)?.key.cert[0], *next.cert.der());
        for f in ["fullchain.pem", "privkey.pem"] {
            assert_eq!(
                fs::metadata(dir.path().join("certs").join(f))?
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        Ok(())
    }
}
