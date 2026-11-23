use crate::{
    cap::{self, Codec, Headers, Kind},
    config::{Config, Site},
    network::{Network, matches_name},
    rewrite::{self, Rewrite},
};
use anyhow::{Context, Result, ensure};
use bytes::Bytes;
use futures_util::{StreamExt, TryStreamExt};
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Body, Frame, Incoming},
    header::{HeaderMap, HeaderName, HeaderValue},
    service::service_fn,
};
use hyper_util::{
    rt::{TokioExecutor, TokioIo, TokioTimer},
    server::conn::auto::Builder,
};
use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    io,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::Semaphore,
    time::{Instant, timeout, timeout_at},
};
use tokio_rustls::TlsAcceptor;

type Output = UnsyncBoxBody<Bytes, io::Error>;
fn full(bytes: impl Into<Bytes>) -> Output {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed_unsync()
}
fn error(code: StatusCode, msg: &'static str) -> Response<Output> {
    let mut r = Response::new(full(msg));
    *r.status_mut() = code;
    r
}
type LearnedPaths = HashMap<(usize, String), (Instant, Kind)>;
pub struct Proxy {
    config: Arc<Config>,
    network: Network,
    codec: Codec,
    parse: Arc<Semaphore>,
    learned: Mutex<LearnedPaths>,
}
fn header<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    h.get(k)?.to_str().ok()
}
fn clean(h: &mut HeaderMap) {
    let tokens = h
        .get_all("connection")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .filter_map(|s| HeaderName::from_bytes(s.trim().as_bytes()).ok())
        .collect::<Vec<_>>();
    for k in tokens {
        h.remove(k);
    }
    for k in [
        "host",
        "connection",
        "proxy-connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        h.remove(k);
    }
}
fn external(h: &HeaderMap, replay: bool) -> HeaderMap {
    let mut out = HeaderMap::new();
    for k in [
        "accept",
        "accept-language",
        "user-agent",
        "range",
        "if-range",
        "if-modified-since",
        "if-none-match",
    ] {
        if let Some(v) = h.get(k) {
            out.insert(k, v.clone());
        }
    }
    if replay && let Some(v) = h.get("content-type") {
        out.insert("content-type", v.clone());
    }
    out
}

fn clear_representation_headers(h: &mut HeaderMap) {
    for key in [
        "etag",
        "last-modified",
        "content-length",
        "content-encoding",
        "content-md5",
        "digest",
        "accept-ranges",
    ] {
        h.remove(key);
    }
}

// 每个 Set-Cookie 是独立头字段。只改属性 Path，保留 cookie 值、Expires 逗号与其他属性。
fn scope_cookies(headers: &mut HeaderMap, site: &Site) -> Result<()> {
    if site.path_prefix.is_empty() {
        return Ok(());
    }
    let cookies = headers
        .get_all("set-cookie")
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    headers.remove("set-cookie");
    for cookie in cookies {
        let mut value = Vec::new();
        for (i, part) in cookie.as_bytes().split(|&b| b == b';').enumerate() {
            if i > 0 {
                value.push(b';');
                if let Some(pos) = part.iter().position(|&b| b == b'=')
                    && part[..pos].trim_ascii().eq_ignore_ascii_case(b"path")
                    && let Ok(raw) = std::str::from_utf8(part[pos + 1..].trim_ascii())
                {
                    let quoted = raw.starts_with('"') && raw.ends_with('"');
                    let path = raw.trim_matches('"');
                    if path.starts_with('/') {
                        value.extend_from_slice(&part[..=pos]);
                        if quoted {
                            value.push(b'"');
                        }
                        value.extend_from_slice(site.client_path(path).as_bytes());
                        if quoted {
                            value.push(b'"');
                        }
                        continue;
                    }
                }
            }
            value.extend_from_slice(part);
        }
        headers.append("set-cookie", HeaderValue::from_bytes(&value)?);
    }
    Ok(())
}

fn ws_headers(h: &mut HeaderMap) {
    h.insert("connection", HeaderValue::from_static("upgrade"));
    h.insert("upgrade", HeaderValue::from_static("websocket"));
}
fn playback(path: &str) -> bool {
    let path = path
        .strip_prefix("/emby/")
        .or_else(|| path.strip_prefix("/jellyfin/"))
        .unwrap_or(path.trim_start_matches('/'));
    let mut p = path.trim_end_matches('/').split('/');
    p.next() == Some("items")
        && p.next().is_some_and(|s| !s.is_empty())
        && p.next() == Some("playbackinfo")
        && p.next().is_none()
}
fn media_path(path: &str) -> bool {
    let p = path
        .strip_prefix("/emby")
        .or_else(|| path.strip_prefix("/jellyfin"))
        .unwrap_or(path);
    p.starts_with("/videos/")
        || p.starts_with("/audio/")
        || p.starts_with("/livetv/")
        || p == "/emya/video"
        || p.starts_with("/items/")
            && p.split('/')
                .skip(3)
                .any(|s| matches!(s, "file" | "download"))
        || rewrite::manifest(p).is_some()
}
impl Proxy {
    pub fn new(config: Arc<Config>) -> Result<Self> {
        Ok(Self {
            network: Network::new(&config)?,
            codec: Codec::load(&config.server)?,
            parse: Arc::new(Semaphore::new(config.server.parse_concurrency)),
            config,
            learned: Mutex::default(),
        })
    }
    fn site(&self, host: &str, path: &str) -> Option<(usize, &Site)> {
        self.config
            .sites
            .iter()
            .enumerate()
            .filter(|(_, s)| {
                (s.host.is_empty() || matches_name(&s.host, host))
                    && path
                        .strip_prefix(&s.path_prefix)
                        .is_some_and(|p| p.is_empty() || p.starts_with('/'))
            })
            .max_by_key(|(_, s)| (!s.host.is_empty(), s.path_prefix.len()))
    }
    fn learn(&self, id: usize, paths: Vec<(String, Kind)>) {
        if paths.is_empty() {
            return;
        }
        let mut m = self.learned.lock().unwrap();
        let now = Instant::now();
        m.retain(|_, (expires, _)| *expires > now);
        for (p, kind) in paths {
            if m.len() == 4096
                && let Some(old) = m.keys().next().cloned()
            {
                m.remove(&old);
            }
            m.insert((id, p), (now + Duration::from_secs(3600), kind));
        }
    }
    async fn handle(
        self: &Arc<Self>,
        mut req: Request<Incoming>,
        peer: SocketAddr,
    ) -> Result<Response<Output>> {
        let authority = req
            .uri()
            .authority()
            .cloned()
            .or_else(|| header(req.headers(), "host")?.parse().ok())
            .context("缺少 Host")?;
        let host = authority.host();
        let Some((id, site)) = self.site(host, req.uri().path()) else {
            return Ok(error(StatusCode::NOT_FOUND, "站点不存在"));
        };
        let mut path = req.uri().path()[site.path_prefix.len()..].to_owned();
        if path.is_empty() {
            path.push('/');
        }
        let query = req.uri().query().map(str::to_owned);
        let cap_path = ["/_ep/d/", "/emby/_ep/d/", "/jellyfin/_ep/d/"]
            .iter()
            .find_map(|p| path.strip_prefix(p));
        let mut method = req.method().clone();
        let mut h = req.headers().clone();
        if method == Method::CONNECT {
            return Ok(error(StatusCode::METHOD_NOT_ALLOWED, "不支持此方法"));
        }
        let websocket = header(&h, "upgrade").is_some_and(|s| s.eq_ignore_ascii_case("websocket"))
            && method == Method::GET
            && cap_path.is_none();
        if (websocket || cap_path.is_some())
            && !req.body().is_end_stream()
            && req.body().size_hint().exact() != Some(0)
        {
            return Ok(error(
                StatusCode::BAD_REQUEST,
                "升级或能力请求不能携带请求体",
            ));
        }
        let downstream = websocket.then(|| hyper::upgrade::on(&mut req));
        clean(&mut h);
        for k in [
            "forwarded",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
            "x-real-ip",
        ] {
            h.remove(k);
        }
        let mut claim_headers = Headers::new();
        let mut variables = Default::default();
        let mut depth = 0;

        let mut url = site.upstream.clone();
        let root = url.path().trim_end_matches('/').to_owned();
        url.set_path(&format!("{root}{path}"));
        url.set_query(query.as_deref());
        let lower = path.to_ascii_lowercase();
        let info = playback(&lower) && matches!(method, Method::GET | Method::POST | Method::HEAD);
        let learned = self
            .learned
            .lock()
            .unwrap()
            .get(&(id, url.path().into()))
            .filter(|(expires, _)| *expires > Instant::now())
            .map(|(_, kind)| *kind);
        let mut kind = learned.unwrap_or(Kind::Media);
        let follow = info || media_path(&lower) || learned.is_some() || cap_path.is_some();
        if let Some(route) = cap_path {
            if !matches!(method, Method::GET | Method::HEAD) {
                return Ok(error(StatusCode::METHOD_NOT_ALLOWED, "能力路由仅支持读取"));
            }
            let end = route.find('/').unwrap_or(route.len());
            let Ok(c) = self.codec.open(&route[..end], &site.identity()) else {
                return Ok(error(StatusCode::FORBIDDEN, "能力令牌无效或已过期"));
            };
            url = c.expand(&route[end..])?;
            depth = c.depth;
            kind = c.kind;
            claim_headers = c.headers;
            variables = c.variables;
            if kind == Kind::Manifest && rewrite::manifest(url.path()) != Some("dash") {
                cap::directives(&mut url, query.as_deref().unwrap_or(""))?;
            }
        }
        if url.origin() != site.upstream.origin() {
            h = external(&h, false);
        } else {
            h.insert("x-forwarded-host", authority.as_str().parse()?);
            h.insert("x-forwarded-proto", HeaderValue::from_static("https"));
            let ip: HeaderValue = peer.ip().to_canonical().to_string().parse()?;
            h.insert("x-forwarded-for", ip.clone());
            h.insert("x-real-ip", ip);
        }
        for (k, v) in &claim_headers {
            h.insert(HeaderName::from_bytes(k.as_bytes())?, v.parse()?);
        }
        if websocket {
            ws_headers(&mut h);
        }
        let structured = info || kind == Kind::Manifest || rewrite::manifest(&lower).is_some();
        let limit = self.config.server.structured_limit_mb * 1024 * 1024;
        let incoming = req.into_body();
        let mut stream = None;
        let mut replay = None;
        let mut replay_permit = None;
        if !incoming.is_end_stream() {
            if follow {
                replay_permit = Some(self.parse.try_acquire().context("重放缓冲繁忙")?);
                replay = Some(
                    timeout(
                        Duration::from_secs(30),
                        Limited::new(incoming, limit).collect(),
                    )
                    .await?
                    .map_err(|_| anyhow::anyhow!("请求体超限"))?
                    .to_bytes(),
                );
            } else {
                stream = Some(reqwest::Body::wrap_stream(incoming.into_data_stream()));
            }
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut seen = HashSet::new();
        let mut retried = false;
        let mut resp = loop {
            ensure!(
                seen.insert((method.clone(), url.clone())) && seen.len() <= 11,
                "重定向成环或跳数超限"
            );
            if follow {
                h.insert("accept-encoding", HeaderValue::from_static("identity"));
            }
            if structured || rewrite::manifest(url.path()).is_some() {
                for k in ["range", "if-range", "if-modified-since", "if-none-match"] {
                    h.remove(k);
                }
            }
            let client = self.network.client(&url, site, host, websocket)?;
            let mut b = client
                .request(method.clone(), url.clone())
                .headers(h.clone());
            if websocket {
                b = b.version(hyper::Version::HTTP_11);
            }
            if let Some(body) = stream.take() {
                b = b.body(body);
            } else if let Some(body) = &replay {
                b = b.body(body.clone());
            }
            let r = timeout_at(deadline, b.send())
                .await?
                .map_err(reqwest::Error::without_url)?;
            if !follow || !matches!(r.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                break r;
            }
            let Some(loc) = header(r.headers(), "location") else {
                break r;
            };
            let mut next = url.join(loc)?;
            next.set_fragment(None);
            if !retried
                && h.contains_key("x-forwarded-host")
                && next.host_str().is_some_and(|n| matches_name(host, n))
                && next.origin() != site.upstream.origin()
            {
                h.remove("x-forwarded-host");
                seen.remove(&(method.clone(), url.clone()));
                retried = true;
                continue;
            }
            if next.origin() != url.origin() {
                h = external(&h, replay.is_some());
                for (k, v) in &claim_headers {
                    h.insert(HeaderName::from_bytes(k.as_bytes())?, v.parse()?);
                }
            }
            if (r.status() == 303 && method != Method::HEAD)
                || (matches!(r.status().as_u16(), 301 | 302) && method == Method::POST)
            {
                method = Method::GET;
                replay = None;
                for k in ["content-type", "content-length", "content-encoding"] {
                    h.remove(k);
                }
            }
            url = next;
        };
        drop(replay);
        drop(replay_permit);
        let mut headers = resp.headers().clone();
        clean(&mut headers);
        let status = resp.status();
        if url.origin() != site.upstream.origin() {
            headers.remove("set-cookie");
        } else {
            scope_cookies(&mut headers, site)?;
            if !follow
                && status.is_redirection()
                && let Some(raw) = header(&headers, "location")
                && let Ok(target) = url.join(raw)
                && target.origin() == site.upstream.origin()
            {
                let public = format!(
                    "{}{}",
                    site.client_path(target.path()),
                    &target[url::Position::AfterPath..]
                );
                headers.insert("location", public.parse()?);
            }
        }
        let body = if status == StatusCode::SWITCHING_PROTOCOLS {
            let down = downstream.context("上游意外升级协议")?;
            ensure!(
                header(resp.headers(), "upgrade")
                    .is_some_and(|s| s.eq_ignore_ascii_case("websocket")),
                "上游升级协议错误"
            );
            ws_headers(&mut headers);
            let mut up = resp.upgrade().await?;
            tokio::spawn(async move {
                if let Ok(io) = down.await {
                    let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(io), &mut up).await;
                }
            });
            full(Bytes::new())
        } else {
            let ct = header(&headers, "content-type")
                .unwrap_or("")
                .to_ascii_lowercase();
            let mut format = if ct.contains("mpegurl") {
                Some("hls")
            } else if ct.contains("dash+xml") {
                Some("dash")
            } else {
                rewrite::manifest(url.path()).or_else(|| rewrite::manifest(&lower))
            };
            // 某些存储后端对无扩展名的清单使用通用 MIME。只探测重定向后响应的短前缀，
            // 对普通视频按原顺序交还预读的 Bytes，不会等待整个响应结束。
            let mut prefix = vec![];
            if seen.len() > 1
                && format.is_none()
                && method != Method::HEAD
                && status == StatusCode::OK
                && !headers.contains_key("content-encoding")
                && (ct.is_empty()
                    || ct.contains("octet-stream")
                    || ct.starts_with("text/")
                    || ct.contains("/xml"))
            {
                (format, prefix) =
                    timeout(Duration::from_secs(30), probe_manifest(&mut resp)).await??;
            }
            if method == Method::HEAD && (structured || format.is_some()) {
                clear_representation_headers(&mut headers);
            }
            let sniff_json = info
                && status == StatusCode::OK
                && !ct.contains("json")
                && (ct.is_empty() || ct.starts_with("text/plain"));
            let json = info && status == StatusCode::OK && (ct.contains("json") || sniff_json);
            if method != Method::HEAD
                && status.is_success()
                && status != StatusCode::NO_CONTENT
                && (json || format.is_some() || kind == Kind::Manifest)
            {
                ensure!(status != StatusCode::PARTIAL_CONTENT, "无法解析局部清单");
                let permit =
                    timeout(Duration::from_secs(30), self.parse.clone().acquire_owned()).await??;
                let buf = read_bounded(&mut resp, limit, prefix).await?;
                let encoding = header(&headers, "content-encoding")
                    .unwrap_or("identity")
                    .to_owned();
                if cap_path.is_some() && kind == Kind::Media && format.is_some() {
                    depth += 1;
                    ensure!(depth <= 3, "清单嵌套超过三层");
                }
                // 解析和加解密在阻塞线程池执行，避免长清单占用视频转发的异步线程。
                // 即使下游中途断开，许可也会一直保留到后台解析实际结束。
                let proxy = self.clone();
                let (data, rewritten) = tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    let mut ctx = Rewrite {
                        codec: &proxy.codec,
                        site: &proxy.config.sites[id],
                        depth,
                        budget: limit,
                        learned: vec![],
                        variables,
                    };
                    let clear = rewrite::decoded(&buf, &encoding, limit)?;
                    if sniff_json
                        && format.is_none()
                        && kind != Kind::Manifest
                        && !clear.trim_ascii_start().starts_with(b"{")
                    {
                        return Ok((buf, false));
                    }
                    let data = ctx.body(&url, &claim_headers, &clear, format, kind)?;
                    proxy.learn(id, ctx.learned);
                    Ok::<_, anyhow::Error>((data, true))
                })
                .await??;
                if rewritten {
                    clear_representation_headers(&mut headers);
                    headers.insert("content-length", data.len().into());
                }
                if let Some(fmt) = format {
                    headers.insert(
                        "content-type",
                        HeaderValue::from_static(if fmt == "dash" {
                            "application/dash+xml"
                        } else {
                            "application/vnd.apple.mpegurl"
                        }),
                    );
                }
                full(data)
            } else {
                StreamBody::new(
                    futures_util::stream::iter(prefix.into_iter().map(Ok))
                        .chain(resp.bytes_stream())
                        .map_ok(Frame::data)
                        .map_err(io::Error::other),
                )
                .boxed_unsync()
            }
        };
        let mut out = Response::new(body);
        *out.headers_mut() = headers;
        *out.status_mut() = status;
        Ok(out)
    }
}
async fn probe_manifest(
    resp: &mut reqwest::Response,
) -> Result<(Option<&'static str>, Vec<Bytes>)> {
    let mut chunks = vec![];
    let mut sample = Vec::with_capacity(512);
    while sample.len() < 512 {
        let Some(chunk) = resp.chunk().await.map_err(reqwest::Error::without_url)? else {
            break;
        };
        if chunk.is_empty() {
            continue;
        }
        sample.extend_from_slice(&chunk[..(512 - sample.len()).min(chunk.len())]);
        chunks.push(chunk);
        let text = sample
            .strip_prefix(b"\xef\xbb\xbf")
            .unwrap_or(&sample)
            .trim_ascii_start();
        if text.starts_with(b"#EXTM3U") {
            return Ok((Some("hls"), chunks));
        }
        if text.starts_with(b"<") && text.windows(4).any(|s| s == b"<MPD") {
            return Ok((Some("dash"), chunks));
        }
        if !(text.starts_with(b"<")
            || b"#EXTM3U".starts_with(text)
            || b"\xef\xbb\xbf".starts_with(text))
        {
            break;
        }
    }
    Ok((None, chunks))
}
async fn read_bounded(
    resp: &mut reqwest::Response,
    limit: usize,
    prefix: Vec<Bytes>,
) -> Result<Vec<u8>> {
    ensure!(
        resp.content_length().is_none_or(|n| n <= limit as u64),
        "结构化响应体过大"
    );
    timeout(Duration::from_secs(30), async {
        let mut buf = Vec::new();
        for b in prefix {
            ensure!(buf.len() + b.len() <= limit, "结构化响应体过大");
            buf.extend_from_slice(&b);
        }
        while let Some(b) = resp.chunk().await.map_err(reqwest::Error::without_url)? {
            ensure!(buf.len() + b.len() <= limit, "结构化响应体过大");
            buf.extend_from_slice(&b);
        }
        Ok(buf)
    })
    .await?
}
pub async fn serve(listener: TcpListener, acceptor: TlsAcceptor, proxy: Arc<Proxy>) -> Result<()> {
    tracing::info!("HTTPS 服务监听 {}", listener.local_addr()?);
    use hyper_util::server::graceful::GracefulShutdown;
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let drain = GracefulShutdown::new();
    loop {
        let accepted = tokio::select! {
            biased;
            _=term.recv()=>break,
            _=interrupt.recv()=>break,
            accepted=listener.accept()=>accepted
        };
        let (socket, peer) = match accepted {
            Ok(pair) => pair,
            Err(e) => {
                tracing::warn!("接受连接失败，稍后重试: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let watcher = drain.watcher();
        let a = acceptor.clone();
        let p = proxy.clone();
        tokio::spawn(async move {
            let Ok(Ok(tls)) = timeout(Duration::from_secs(10), a.accept(socket)).await else {
                return;
            };
            let svc = service_fn(move |req| {
                let p = p.clone();
                async move {
                    Ok::<_, Infallible>(p.handle(req, peer).await.unwrap_or_else(|e| {
                        tracing::warn!("代理请求失败: {}", e);
                        error(StatusCode::BAD_GATEWAY, "代理请求失败")
                    }))
                }
            });
            let mut builder = Builder::new(TokioExecutor::new());
            builder
                .http1()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(15));
            let conn = builder.serve_connection_with_upgrades(TokioIo::new(tls), svc);
            let _ = watcher.watch(conn).await;
        });
    }
    drop(listener);
    tracing::info!("已停止接受连接，等待在途请求完成");
    if timeout(Duration::from_secs(30), drain.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("连接排空超时");
    }
    Ok(())
}
