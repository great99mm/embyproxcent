use crate::config::{Server, atomic, http_url, key_bytes};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    time::{SystemTime, UNIX_EPOCH},
};
use url::Url;
pub type Headers = BTreeMap<String, String>;
pub fn allowed(name: &str) -> bool {
    matches!(
        name,
        "accept" | "accept-language" | "origin" | "referer" | "user-agent"
    )
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Media,
    Manifest,
}
#[derive(Serialize, Deserialize)]
pub struct Claim {
    pub site: String,
    pub url: Url,
    pub kind: Kind,
    pub depth: u8,
    pub expires: u64,
    pub headers: Headers,
    pub slots: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub variables: BTreeMap<String, String>,
}
pub struct Codec(aead::LessSafeKey);
pub(crate) fn random(buf: &mut [u8]) -> Result<()> {
    SystemRandom::new()
        .fill(buf)
        .map_err(|_| anyhow::anyhow!("系统随机数不可用"))
}
impl Codec {
    pub fn load(c: &Server) -> Result<Self> {
        if let Some(s) = &c.capability_key {
            return Self::new(&key_bytes(s)?);
        }
        let path = c.data_dir.join("capability.key");
        if !path.try_exists()? {
            let mut key = [0; 32];
            random(&mut key)?;
            if let Err(err) = atomic(&path, &key, false)
                && !path.try_exists()?
            {
                return Err(err);
            }
        }
        Self::new(&fs::read(path)?)
    }
    pub fn new(key: &[u8]) -> Result<Self> {
        Ok(Self(aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, key)
                .map_err(|_| anyhow::anyhow!("密钥长度错误"))?,
        )))
    }
    pub fn seal(&self, c: &Claim) -> Result<String> {
        let mut nonce = [0; 12];
        random(&mut nonce)?;
        let mut body = serde_json::to_vec(c)?;
        ensure!(body.len() <= 16384, "能力参数过长");
        self.0
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(b"emby-proxy/1"),
                &mut body,
            )
            .map_err(|_| anyhow::anyhow!("无法签发令牌"))?;
        Ok(B64.encode([nonce.as_slice(), &body].concat()))
    }
    pub fn open(&self, s: &str, site: &str) -> Result<Claim> {
        ensure!(s.len() <= 22000, "令牌过长");
        let mut data = B64.decode(s)?;
        ensure!(data.len() >= 28, "无效令牌");
        let (nonce, body) = data.split_at_mut(12);
        let clear = self
            .0
            .open_in_place(
                aead::Nonce::assume_unique_for_key(nonce.try_into()?),
                aead::Aad::from(b"emby-proxy/1"),
                body,
            )
            .map_err(|_| anyhow::anyhow!("令牌认证失败"))?;
        let c: Claim = serde_json::from_slice(clear)?;
        ensure!(
            c.site == site && c.expires > now() && c.depth <= 3,
            "令牌已失效"
        );
        Ok(c)
    }
}
// 将动态字段改为保留标记。客户端只提交指定进制的数字，无法改变目标的主机、端口或路径结构。
pub const MARK: &str = "epdashslot";
// 同一解析器用于签发和兑换，旧令牌中保存的原始占位符也按相同规则校验。
struct NumberFormat {
    width: usize,
    style: u8,
}
impl NumberFormat {
    fn parse(key: &str) -> Result<(&str, Self)> {
        let Some((name, spec)) = key.split_once('%') else {
            return Ok((
                key,
                Self {
                    width: 1,
                    style: b'd',
                },
            ));
        };
        let (&style, padding) = spec.as_bytes().split_last().context("DASH 格式为空")?;
        ensure!(b"diuoxX".contains(&style), "未知 DASH 格式");
        let width = if padding.is_empty() {
            1
        } else {
            let digits = padding.strip_prefix(b"0").context("需要 %0N 格式")?;
            ensure!(
                !digits.is_empty() && digits.iter().all(u8::is_ascii_digit),
                "无效的 DASH 宽度"
            );
            let n = std::str::from_utf8(digits)?.parse()?;
            ensure!((1..=20).contains(&n), "DASH 宽度超限");
            n
        };
        Ok((name, Self { width, style }))
    }
    fn format(&self, value: u64) -> String {
        let width = self.width;
        match self.style {
            b'o' => format!("{value:0width$o}"),
            b'x' => format!("{value:0width$x}"),
            b'X' => format!("{value:0width$X}"),
            _ => format!("{value:0width$}"),
        }
    }
    fn valid(&self, s: &str) -> bool {
        let (radix, max) = match self.style {
            b'o' => (8, 22),
            b'x' | b'X' => (16, 20),
            _ => (10, 20),
        };
        (self.width..=max).contains(&s.len())
            && s.bytes().all(|b| match self.style {
                b'x' => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
                b'X' => b.is_ascii_digit() || (b'A'..=b'F').contains(&b),
                _ => b.is_ascii_digit(),
            })
            && u64::from_str_radix(s, radix).is_ok()
    }
}
pub fn template(raw: &str, id: &str, bandwidth: &str) -> Result<(String, Vec<String>)> {
    ensure!(!raw.contains(MARK), "模板包含保留标记");
    let mut rest = raw;
    let mut out = String::new();
    let mut slots = vec![];
    while let Some((before, tail)) = rest.split_once('$') {
        out.push_str(before);
        let (key, after) = tail.split_once('$').context("DASH 模板未闭合")?;
        let (name, format) = NumberFormat::parse(key)?;
        match name {
            "" if key.is_empty() => out.push('$'),
            "RepresentationID" if key == name => {
                ensure!(
                    !id.is_empty()
                        && !id.contains(MARK)
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                        && !matches!(id, "." | ".."),
                    "无效的表示层变量"
                );
                out.push_str(id);
            }
            "Bandwidth" => out.push_str(&format.format(bandwidth.parse().context("无效的带宽值")?)),
            "Number" | "Time" | "SubNumber" => {
                ensure!(slots.len() < 16, "DASH 变量过多");
                out.push_str(&format!("{MARK}{}x", slots.len()));
                slots.push(format!("${key}$"));
            }
            _ => bail!("未知 DASH 变量"),
        }
        rest = after;
    }
    out.push_str(rest);
    Ok((out, slots))
}
pub fn suffix(slots: &[String]) -> String {
    slots
        .iter()
        .enumerate()
        .map(|(i, k)| format!("/v{i}-{k}"))
        .collect()
}
impl Claim {
    pub fn expand(&self, tail: &str) -> Result<Url> {
        expand(&self.url, &self.slots, tail)
    }
}
fn expand(base: &Url, slots: &[String], tail: &str) -> Result<Url> {
    let mut rest = tail;
    let mut url = base.to_string();
    for (i, slot) in slots.iter().enumerate() {
        let s = rest
            .strip_prefix(&format!("/v{i}-"))
            .context("DASH 参数缺失")?;
        let end = s.find('/').unwrap_or(s.len());
        let digits = &s[..end];
        let (_, format) = NumberFormat::parse(slot.trim_matches('$'))?;
        ensure!(format.valid(digits), "无效的 DASH 分片序号或宽度");
        url = url.replace(&format!("{MARK}{i}x"), digits);
        rest = &s[end..];
    }
    ensure!(rest.is_empty(), "多余的路由参数");
    let u = Url::parse(&url)?;
    ensure!(u.origin() == base.origin(), "禁止动态模板修改来源");
    http_url(&u)?;
    Ok(u)
}
fn decimal(value: &str, max: usize) -> bool {
    (1..=max).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit())
}
fn hls_decimal(value: &str) -> bool {
    match value.split_once('.') {
        Some((whole, fraction)) => decimal(whole, 20) && decimal(fraction, 6),
        None => decimal(value, 20),
    }
}
pub fn directives(url: &mut Url, query: &str) -> Result<()> {
    ensure!(query.len() <= 8192, "查询参数过长");
    let mut seen = std::collections::HashSet::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        let ok = match k.as_ref() {
            "_HLS_skip" => matches!(v.as_ref(), "YES" | "v2"),
            "_HLS_part" | "_HLS_msn" => decimal(&v, 20),
            "_HLS_throughput" => hls_decimal(&v),
            "_HLS_start_offset" => hls_decimal(v.strip_prefix('-').unwrap_or(&v)),
            "_HLS_pathway" | "_HLS_interstitial_id" | "_HLS_primary_id" => {
                (1..=128).contains(&v.len())
                    && !v.contains("..")
                    && v.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
            }
            _ => continue,
        };
        if !ok || !seen.insert(k.to_string()) || url.query_pairs().any(|(name, _)| name == k) {
            bail!("无效或重复的 LL-HLS 参数");
        }
        url.query_pairs_mut().append_pair(&k, &v);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn claim() -> Claim {
        Claim {
            site: "s".into(),
            url: Url::parse("https://cdn.test/f").unwrap(),
            kind: Kind::Media,
            depth: 0,
            expires: now() + 60,
            slots: vec![],
            variables: Default::default(),
            headers: Headers::new(),
        }
    }
    #[test]
    fn authentication() {
        let c = Codec::new(&[42; 32]).unwrap();
        let mut data = claim();
        let s = c.seal(&data).unwrap();
        assert_eq!(c.open(&s, "s").unwrap().url, data.url);
        assert!(c.open(&s, "x").is_err());
        let mut bytes = B64.decode(&s).unwrap();
        bytes[15] ^= 1;
        assert!(c.open(&B64.encode(bytes), "s").is_err());
        data.expires = now();
        assert!(c.open(&c.seal(&data).unwrap(), "s").is_err());
    }
    #[test]
    fn dash_slots() {
        let mut c = claim();
        let (s, slots) = template(
            "/$RepresentationID$/$Bandwidth$/$$/$Number%05d$-$Time$-$SubNumber$",
            "hd",
            "100",
        )
        .unwrap();
        c.url = c.url.join(&s).unwrap();
        c.slots = slots;
        assert_eq!(
            c.expand("/v0-00003/v1-4/v2-1").unwrap().path(),
            "/hd/100/$/00003-4-1"
        );
        assert!(c.expand("/v0-../v1-4/v2-1").is_err());
    }
    #[test]
    fn dash_format_radix_and_minimum_width() -> Result<()> {
        for (style, digits) in [
            ("d", "0026"),
            ("i", "0026"),
            ("u", "0026"),
            ("o", "0032"),
            ("x", "001a"),
            ("X", "001A"),
        ] {
            let mut c = claim();
            let (raw, slots) = template(
                &format!("/$Bandwidth%04{style}$/seg-$SubNumber%04{style}$"),
                "v",
                "26",
            )?;
            c.url = c.url.join(&raw)?;
            c.slots = slots;
            assert_eq!(
                c.expand(&format!("/v0-{digits}"))?.path(),
                format!("/{digits}/seg-{digits}")
            );
            assert!(c.expand("/v0-1").is_err());
            assert!(c.expand("/v0-0/../").is_err());
            assert!(c.expand("/v0-012g").is_err());
            if style == "o" {
                assert!(c.expand("/v0-0008").is_err());
            }
        }
        for invalid in [
            "$Number%000d$",
            "$Time%09s$",
            "$Bandwidth%021d$",
            "$Number%0-2i$",
        ] {
            assert!(template(invalid, "v", "26").is_err());
        }
        Ok(())
    }
    #[test]
    fn llhls() {
        let mut u = claim().url;
        directives(&mut u, "api_key=x&_HLS_skip=v2&_HLS_msn=4").unwrap();
        assert_eq!(u.query(), Some("_HLS_skip=v2&_HLS_msn=4"));
        assert!(directives(&mut u, "_HLS_part=-2").is_err());
        assert!(directives(&mut u, "_HLS_msn=8").is_err());
    }
}

/// 与网关共用的明文契约。子令牌沿用首次签发时间，使吊销也覆盖整棵清单。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DispatchClaimV2 {
    pub v: u8,
    pub nid: String,
    pub sid: String,
    pub url: Url,
    pub kind: Kind,
    pub depth: u8,
    pub iat: u64,
    pub exp: u64,
    pub ip: String,
    pub ua: String,
    pub psid: String,
    pub uid: String,
    pub headers: Headers,
    pub slots: Vec<String>,
    pub vars: BTreeMap<String, String>,
    pub ref_hosts: Vec<String>,
}
impl DispatchClaimV2 {
    pub fn expand(&self, tail: &str) -> Result<Url> {
        expand(&self.url, &self.slots, tail)
    }
}

/// 用不同的用途标签隔离播放与控制面密钥；节点标识按原始 UTF-8 字节参与派生。
pub fn derive_key(secret: &[u8; 32], info: &str) -> [u8; 32] {
    use ring::hkdf::{HKDF_SHA256, Salt};
    let prk = Salt::new(HKDF_SHA256, b"emby-proxy-v2").extract(secret);
    let mut key = [0; 32];
    prk.expand(&[info.as_bytes()], HKDF_SHA256)
        .unwrap()
        .fill(&mut key)
        .unwrap();
    key
}

pub struct ManagedCodec {
    node_id: String,
    active: aead::LessSafeKey,
    previous: Option<aead::LessSafeKey>,
}
impl ManagedCodec {
    pub fn new(node_id: &str, active: &[u8; 32], previous: Option<&[u8; 32]>) -> Self {
        let derive = |secret| {
            let key = derive_key(secret, &format!("stream-cap:{node_id}"));
            aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, &key).unwrap())
        };
        Self {
            node_id: node_id.into(),
            active: derive(active),
            previous: previous.map(derive),
        }
    }
    pub fn seal(&self, claim: &DispatchClaimV2) -> Result<String> {
        let mut nonce = [0; 12];
        random(&mut nonce)?;
        self.seal_with_nonce(claim, nonce)
    }
    fn seal_with_nonce(&self, claim: &DispatchClaimV2, nonce: [u8; 12]) -> Result<String> {
        let mut bytes = serde_json::to_vec(claim)?;
        ensure!(bytes.len() <= 16384, "调度参数过长");
        self.active
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(b"emby-proxy/2"),
                &mut bytes,
            )
            .map_err(|_| anyhow::anyhow!("无法签发调度令牌"))?;
        Ok(B64.encode([nonce.as_slice(), &bytes].concat()))
    }
    pub fn open(
        &self,
        token: &str,
        peer: std::net::IpAddr,
        headers: &hyper::HeaderMap,
        revoked_before: u64,
    ) -> Result<DispatchClaimV2> {
        ensure!(token.len() <= 22000, "调度令牌过长");
        let data = B64.decode(token)?;
        ensure!(data.len() >= 28, "调度令牌过短");
        let (nonce, body) = data.split_at(12);
        let mut claim = None;
        for key in std::iter::once(&self.active).chain(&self.previous) {
            // ring 验证失败后缓冲区内容未定义，旧密钥必须从原始密文重试。
            let mut buf = body.to_vec();
            if let Ok(raw) = key.open_in_place(
                aead::Nonce::assume_unique_for_key(nonce.try_into()?),
                aead::Aad::from(b"emby-proxy/2"),
                &mut buf,
            ) {
                claim = Some(serde_json::from_slice(raw)?);
                break;
            }
        }
        let c: DispatchClaimV2 = claim.context("调度令牌认证失败")?;
        ensure!(
            c.v == 2
                && c.nid == self.node_id
                && c.exp > now()
                && c.iat >= revoked_before
                && c.depth <= 3,
            "调度令牌失效"
        );
        if !c.ip.is_empty() {
            let net: ipnet::IpNet = c.ip.parse()?;
            let ip = peer.to_canonical();
            // 同时接受契约中的 IPv4 网段和等价的 IPv4-mapped IPv6 网段。
            let matches = match (net, ip) {
                (ipnet::IpNet::V6(net), std::net::IpAddr::V4(v4)) => {
                    net.prefix_len() >= 96
                        && net.addr().to_ipv4_mapped().is_some()
                        && net.contains(&v4.to_ipv6_mapped())
                }
                _ => net.contains(&ip),
            };
            ensure!(matches, "客户端地址不匹配");
        }
        if !c.ua.is_empty() {
            ensure!(
                headers
                    .get("user-agent")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.to_ascii_lowercase().contains(&c.ua)),
                "客户端家族不匹配"
            );
        }
        if !c.ref_hosts.is_empty() {
            for value in headers
                .get_all("referer")
                .iter()
                .chain(headers.get_all("origin"))
            {
                let origin = Url::parse(value.to_str()?)?;
                http_url(&origin)?;
                ensure!(
                    c.ref_hosts
                        .iter()
                        .any(|p| crate::network::matches_name(p, origin.host_str().unwrap())),
                    "来源域名不匹配"
                );
            }
        }
        Ok(c)
    }
}

#[cfg(test)]
mod managed_tests {
    use super::*;
    use crate::control::{hex, signature};
    use hyper::HeaderMap;
    use serde_json::Value;
    use std::net::IpAddr;

    fn vector() -> Value {
        serde_json::from_str(include_str!("../tests/managed-vector.json")).unwrap()
    }
    fn claim() -> DispatchClaimV2 {
        serde_json::from_str(vector()["plaintext"].as_str().unwrap()).unwrap()
    }

    // 固定向量由 Web Crypto 独立生成，同时锁定字段名、JSON 字节和 GCM 标签布局。
    #[test]
    fn web_crypto_vector() -> Result<()> {
        let v = vector();
        let field = |k: &str| v[k].as_str().unwrap();
        let secret = key_bytes(field("node_secret"))?;
        let id = field("node_id");
        let cap = derive_key(&secret, &format!("stream-cap:{id}"));
        let ctrl = derive_key(&secret, &format!("control-hmac:{id}"));
        assert_eq!(hex(&cap), field("cap_key_hex"));
        assert_eq!(hex(&ctrl), field("ctrl_key_hex"));
        let codec = ManagedCodec::new(id, &secret, None);
        let nonce = std::array::from_fn(|i| i as u8);
        assert_eq!(hex(&nonce), field("nonce_hex"));
        assert_eq!(codec.seal_with_nonce(&claim(), nonce)?, field("token"));
        let decoded = codec.open(field("token"), "127.0.0.1".parse()?, &HeaderMap::new(), 0)?;
        assert_eq!(serde_json::to_string(&decoded)?, field("plaintext"));
        let body = field("body").as_bytes();
        assert_eq!(
            hex(ring::digest::digest(&ring::digest::SHA256, body).as_ref()),
            field("body_sha256")
        );
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &ctrl);
        assert_eq!(
            signature(&key, v["ts"].as_u64().unwrap(), field("nonce"), body),
            field("sig")
        );
        Ok(())
    }

    #[test]
    fn rotation_and_bindings() -> Result<()> {
        let old = ManagedCodec::new("n1", &[1; 32], None);
        let current = ManagedCodec::new("n1", &[2; 32], Some(&[1; 32]));
        let other = ManagedCodec::new("n2", &[2; 32], Some(&[1; 32]));
        let peer: IpAddr = "::ffff:203.0.113.42".parse()?;
        let mut headers = HeaderMap::new();
        headers.insert("user-agent", "Player INFUSE/8".parse()?);
        let mut c = claim();
        c.ip = "203.0.113.0/24".into();
        c.ua = "infuse".into();
        c.ref_hosts = vec!["watch.local".into(), "*.example.com".into()];
        let token = old.seal(&c)?;
        current.open(&token, peer, &headers, c.iat)?;
        assert!(other.open(&token, peer, &headers, 0).is_err());
        assert!(current.open(&token, peer, &headers, c.iat + 1).is_err());
        assert!(
            current
                .open(&token, "203.0.114.1".parse()?, &headers, 0)
                .is_err()
        );
        assert!(current.open(&token, peer, &HeaderMap::new(), 0).is_err());
        assert!(old.open(&current.seal(&c)?, peer, &headers, 0).is_err());
        headers.insert("referer", "https://watch.local/play".parse()?);
        headers.insert("origin", "https://A.example.com:2083".parse()?);
        current.open(&token, peer, &headers, 0)?;
        for bad in [
            "https://example.com",
            "https://notexample.com",
            "https://a.example.com.attacker.test",
            "null",
        ] {
            headers.insert("origin", bad.parse()?);
            assert!(current.open(&token, peer, &headers, 0).is_err());
        }
        headers.remove("origin");
        headers.insert("referer", "https://elsewhere.invalid/".parse()?);
        assert!(current.open(&token, peer, &headers, 0).is_err());
        headers.remove("referer");
        let invalid = |c: &DispatchClaimV2| {
            current
                .open(&current.seal(c).unwrap(), peer, &headers, 0)
                .is_err()
        };
        assert!(invalid(&DispatchClaimV2 {
            nid: "n2".into(),
            ..c.clone()
        }));
        assert!(invalid(&DispatchClaimV2 { v: 1, ..c.clone() }));
        assert!(invalid(&DispatchClaimV2 {
            depth: 4,
            ..c.clone()
        }));
        assert!(invalid(&DispatchClaimV2 {
            exp: now(),
            ..c.clone()
        }));
        c.ip = "::ffff:203.0.113.0/120".into();
        current.open(&current.seal(&c)?, peer, &headers, 0)?;
        Ok(())
    }
}
