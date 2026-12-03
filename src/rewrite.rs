use crate::{
    cap::{self, Claim, Codec, DispatchClaimV2, Headers, Kind, ManagedCodec},
    config::{Site, http_url},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value};
use std::{collections::BTreeMap, ops::Range};
use url::Url;
pub fn manifest(path: &str) -> Option<&'static str> {
    let p = path.to_ascii_lowercase();
    if p.ends_with(".mpd") {
        Some("dash")
    } else if p.ends_with(".m3u8") || p.ends_with(".m3u") {
        Some("hls")
    } else {
        None
    }
}
/// 两种入口共享清单解析器，签发上下文决定子链接的路径与授权范围。
pub enum Issuer<'a> {
    Standalone(&'a Codec, &'a Site),
    Managed(&'a ManagedCodec, &'a DispatchClaimV2),
}
pub struct Rewrite<'a> {
    pub issuer: Issuer<'a>,
    pub depth: u8,
    pub budget: usize,
    pub learned: Vec<(String, Kind)>,
    pub variables: BTreeMap<String, String>,
}
// 探测前限量解压。借用明文缓冲区，保留上游原始字节供非 JSON 响应直接返回。
pub fn decoded<'a>(
    raw: &'a [u8],
    encoding: &str,
    limit: usize,
) -> Result<std::borrow::Cow<'a, [u8]>> {
    use std::{borrow::Cow, io::Read};
    if encoding.eq_ignore_ascii_case("identity") {
        return Ok(Cow::Borrowed(raw));
    }
    ensure!(
        encoding.eq_ignore_ascii_case("gzip"),
        "不支持的结构化压缩编码"
    );
    let mut clear = Vec::new();
    flate2::read::MultiGzDecoder::new(raw)
        .take(limit as u64 + 1)
        .read_to_end(&mut clear)?;
    ensure!(clear.len() <= limit, "解压响应过大");
    Ok(Cow::Owned(clear))
}
impl Rewrite<'_> {
    pub fn body(
        &mut self,
        base: &Url,
        h: &Headers,
        buf: &[u8],
        format: Option<&str>,
        kind: Kind,
    ) -> Result<Vec<u8>> {
        let limit = self.budget;
        let text = std::str::from_utf8(buf)?;
        let data = match format {
            Some("hls") => hls(self, base, text, h)?.into_bytes(),
            Some("dash") => crate::dash::rewrite(self, base, text, h)?.into_bytes(),
            _ if text
                .trim_start_matches('\u{feff}')
                .trim_start()
                .starts_with("#EXTM3U") =>
            {
                hls(self, base, text, h)?.into_bytes()
            }
            _ if kind == Kind::Manifest => crate::dash::rewrite(self, base, text, h)?.into_bytes(),
            _ => {
                // serde_json 的数组元素有固定内存开销。解析前限制字符串外的结构记号数，
                // 避免很短的标量组成巨大数组，导致内存远大于输入的字节数。
                let mut quoted = false;
                let mut escaped = false;
                let mut tokens = 0usize;
                for &b in buf {
                    if escaped {
                        escaped = false;
                        continue;
                    }
                    match b {
                        b'\\' if quoted => escaped = true,
                        b'"' => quoted = !quoted,
                        b',' | b'[' | b'{' | b':' if !quoted => tokens += 1,
                        _ => {}
                    }
                }
                ensure!(tokens <= 250_000, "PlaybackInfo 节点过多");
                let mut value = serde_json::from_slice(buf)?;
                self.json(base, &mut value, h)?;
                serde_json::to_vec(&value)?
            }
        };
        ensure!(data.len() <= limit, "重写结果超限");
        Ok(data)
    }

    pub fn route(
        &mut self,
        base: &Url,
        raw: &str,
        kind: Kind,
        headers: &Headers,
        slots: Vec<String>,
    ) -> Result<String> {
        let u = base.join(raw)?;
        http_url(&u)?;
        ensure!(u.as_str().len() <= 8192, "媒体地址过长");
        let kind = if manifest(u.path()).is_some() {
            Kind::Manifest
        } else {
            kind
        };
        let depth = self.depth + u8::from(kind == Kind::Manifest);
        ensure!(depth <= 3, "清单嵌套超过三层");
        let suffix = cap::suffix(&slots);
        let variables = if kind == Kind::Manifest {
            self.variables.clone()
        } else {
            BTreeMap::new()
        };
        let path = match self.issuer {
            Issuer::Standalone(codec, site) => {
                let c = Claim {
                    site: site.identity(),
                    url: u,
                    kind,
                    headers: headers.clone(),
                    depth,
                    expires: cap::now() + 86400,
                    slots,
                    variables,
                };
                format!("{}/_ep/d/{}{suffix}", site.path_prefix, codec.seal(&c)?)
            }
            Issuer::Managed(codec, parent) => {
                // 绝对分片地址也可能跨源，按重定向规则剥离父清单的源站凭证。
                let mut child_headers = headers.clone();
                if u.origin() != base.origin() {
                    child_headers.retain(|k, _| cap::allowed(k));
                }
                let c = DispatchClaimV2 {
                    url: u,
                    kind,
                    headers: child_headers,
                    depth,
                    slots,
                    vars: variables,
                    ..parent.clone()
                };
                format!("/_ep/s/{}{suffix}", codec.seal(&c)?)
            }
        };
        self.budget = self
            .budget
            .checked_sub(path.len())
            .context("重写结果超限")?;
        Ok(path)
    }
    pub fn json(&mut self, base: &Url, v: &mut Value, inherited: &Headers) -> Result<()> {
        match v {
            Value::Array(a) => {
                for x in a {
                    self.json(base, x, inherited)?;
                }
            }
            Value::Object(obj) => {
                let mut headers = inherited.clone();
                if let Some(map) = field(obj, "RequiredHttpHeaders").and_then(Value::as_object) {
                    for (k, v) in map {
                        let k = k.to_ascii_lowercase();
                        if cap::allowed(&k)
                            && let Some(v) = v.as_str()
                        {
                            ensure!(
                                v.len() <= 2048
                                    && reqwest::header::HeaderValue::from_str(v).is_ok(),
                                "无效的媒体请求头"
                            );
                            headers.insert(k, v.into());
                        }
                    }
                }
                let is_http = field(obj, "Protocol")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.eq_ignore_ascii_case("http"));
                let sub = field(obj, "TranscodingSubProtocol")
                    .and_then(Value::as_str)
                    .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "dash" | "hls"));
                let external_sub =
                    field(obj, "IsExternalUrl").and_then(Value::as_bool) == Some(true);
                for (k, v) in obj {
                    let key = k.to_ascii_lowercase();
                    if key == "requiredhttpheaders" {
                        continue;
                    }
                    if let Value::String(s) = v {
                        if s.is_empty() {
                            continue;
                        }
                        if key == "path" && !is_http && s.starts_with("//") {
                            continue;
                        }
                        let absolute = absolute(s);
                        let stream = matches!(&*key, "directstreamurl" | "transcodingurl");
                        let kind = if key == "transcodingurl" && sub {
                            Kind::Manifest
                        } else {
                            Kind::Media
                        };
                        if (stream || key == "deliveryurl")
                            && let Ok(target) = base.join(s)
                            && let Issuer::Standalone(_, site) = self.issuer
                            && target.origin() == site.upstream.origin()
                            && base.origin() == target.origin()
                        {
                            crate::config::http_url(&target)?;
                            if stream
                                && !absolute
                                && self.learned.len() < 4096
                                && target.path().len() <= 2048
                            {
                                self.learned.push((target.path().into(), kind));
                            }
                            // 同源播放和字幕链接必须允许客户端追加 seek、会话及认证参数。
                            if headers.is_empty() && !(key == "deliveryurl" && external_sub) {
                                if absolute || s.starts_with('/') {
                                    let path = site.client_path(target.path());
                                    *s = format!("{path}{}", &target[url::Position::AfterPath..]);
                                }
                                continue;
                            }
                        }
                        if absolute || stream || key == "deliveryurl" || (key == "path" && is_http)
                        {
                            *s = self.route(base, s, kind, &headers, vec![])?;
                        }
                    } else {
                        self.json(base, v, &headers)?;
                    }
                }
            }
            Value::String(s) if absolute(s) => {
                *s = self.route(base, s, Kind::Media, inherited, vec![])?
            }
            _ => {}
        }
        Ok(())
    }
}
fn field<'a>(m: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    m.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v)
}
fn absolute(s: &str) -> bool {
    s.starts_with("//")
        || s.get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
        || s.get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
}

// 属性跨度基于原始行，倒序替换即可保留引号、逗号和原有换行。
fn attributes(line: &str) -> Result<Vec<(&str, Range<usize>)>> {
    let Some((tag, _)) = line.split_once(':') else {
        return Ok(vec![]);
    };
    let mut i = tag.len() + 1;
    let bytes = line.as_bytes();
    let mut attrs = vec![];
    while i < bytes.len() {
        let start = i;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            break;
        }
        let key = &line[start..i];
        i += 1;
        let quoted = bytes.get(i) == Some(&b'"');
        i += usize::from(quoted);
        let start = i;
        while i < bytes.len() && bytes[i] != if quoted { b'"' } else { b',' } {
            i += 1;
        }
        ensure!(!quoted || i < bytes.len(), "HLS 属性引号未闭合");
        ensure!(attrs.len() < 128, "HLS 行属性过多");
        attrs.push((key, start..i));
        i += usize::from(quoted);
        if i < bytes.len() {
            ensure!(bytes[i] == b',', "HLS 属性分隔符无效");
            i += 1;
        }
    }
    Ok(attrs)
}
fn expand(raw: &str, vars: &BTreeMap<String, String>) -> Result<String> {
    let mut rest = raw;
    let mut out = String::new();
    while let Some((a, b)) = rest.split_once("{$") {
        let (name, tail) = b.split_once('}').context("HLS 变量未闭合")?;
        out.push_str(a);
        out.push_str(vars.get(name).context("未定义 HLS 变量")?);
        ensure!(out.len() <= 8192, "HLS 地址过长");
        rest = tail;
    }
    out.push_str(rest);
    Ok(out)
}
pub fn hls(ctx: &mut Rewrite<'_>, base: &Url, text: &str, h: &Headers) -> Result<String> {
    ensure!(
        text.trim_start_matches('\u{feff}').starts_with("#EXTM3U"),
        "无效的 HLS 清单"
    );
    let parent_vars = std::mem::take(&mut ctx.variables);
    let mut variant = false;
    let mut out = String::new();
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    for part in text.split_inclusive('\n') {
        let line = part.trim_end_matches(['\r', '\n']);
        let tag = line.split(':').next().unwrap_or("");
        let mut updated = line.to_owned();
        if line.starts_with('#') {
            let attrs = attributes(line)?;
            if tag == "#EXT-X-DEFINE" {
                let get = |k| {
                    attrs
                        .iter()
                        .find(|(name, _)| *name == k)
                        .map(|(_, r)| &line[r.clone()])
                };
                if let (Some(k), Some(v)) = (get("NAME"), get("VALUE")) {
                    ctx.variables.insert(k.into(), v.into());
                } else if let Some(k) = get("QUERYPARAM")
                    && let Some((_, v)) = base.query_pairs().find(|(name, _)| name == k)
                {
                    ctx.variables.insert(k.into(), v.into_owned());
                } else if let Some(k) = get("IMPORT") {
                    ctx.variables.insert(
                        k.to_owned(),
                        parent_vars
                            .get(k)
                            .context("HLS 父清单未定义该变量")?
                            .clone(),
                    );
                }
                ensure!(
                    ctx.variables.len() <= 128
                        && ctx
                            .variables
                            .iter()
                            .map(|(k, v)| k.len() + v.len())
                            .sum::<usize>()
                            <= 8192,
                    "HLS 变量表过大"
                );
                continue;
            } else {
                for (key, r) in attrs.into_iter().rev() {
                    let is_uri = key == "URI" || key.ends_with("-URI");
                    let original = &line[r.clone()];
                    if !is_uri && !original.contains("{$") {
                        continue;
                    }
                    let raw = expand(original, &ctx.variables)?;
                    if !is_uri || raw.starts_with("data:") {
                        if original != raw {
                            // DEFINE 删除后，GROUP-ID 等属性和内联 URI 也必须完全展开。
                            ensure!(!raw.contains(['"', '\r', '\n']), "HLS 变量包含非法属性字符");
                            ctx.budget = ctx
                                .budget
                                .checked_sub(raw.len().saturating_sub(original.len()))
                                .context("重写结果超限")?;
                            updated.replace_range(r, &raw);
                        }
                        continue;
                    }
                    let kind = if key == "URI"
                        && matches!(
                            tag,
                            "#EXT-X-MEDIA"
                                | "#EXT-X-I-FRAME-STREAM-INF"
                                | "#EXT-X-IMAGE-STREAM-INF"
                                | "#EXT-X-RENDITION-REPORT"
                        ) {
                        Kind::Manifest
                    } else {
                        Kind::Media
                    };
                    updated.replace_range(r, &ctx.route(base, &raw, kind, h, vec![])?);
                }
                if tag == "#EXT-X-STREAM-INF" {
                    variant = true;
                }
            }
        } else if !line.trim().is_empty() {
            let raw = expand(line.trim(), &ctx.variables)?;
            updated = ctx.route(
                base,
                &raw,
                if variant { Kind::Manifest } else { Kind::Media },
                h,
                vec![],
            )?;
            variant = false;
        }
        out.push_str(&updated);
        out.push_str(&part[line.len()..]);
    }
    Ok(out)
}
