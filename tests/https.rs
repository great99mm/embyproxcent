//! 在真实 TLS 连接上依次扮演播放器、Emby 和独立媒体源，验证客户端得到的每一级 URL。
use anyhow::{Context, Result, ensure};
use bytes::Bytes;
use emby_proxy::{
    cert,
    config::{Config, EXAMPLE},
    proxy::{Proxy, serve},
};
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper::{Request, Response, body::Incoming, service::service_fn};
use hyper_util::rt::TokioIo;
use reqwest::Client;
use serde_json::{Value, json};
use std::{convert::Infallible, io::Write, net::SocketAddr, sync::Arc, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message, handshake::derive_accept_key, protocol::Role},
};
type Reply = Response<Full<Bytes>>;
fn body(v: impl Into<Bytes>) -> Reply {
    Response::new(Full::new(v.into()))
}
fn redirect(status: u16, to: &str) -> Reply {
    Response::builder()
        .status(status)
        .header("location", to)
        .body(Full::default())
        .unwrap()
}

async fn upstream(mut r: Request<Incoming>, cdn: SocketAddr) -> Reply {
    match r.uri().path() {
        "/system/peer" => body(format!(
            "{} {}",
            r.headers()["x-forwarded-for"].to_str().unwrap(),
            r.headers()["x-real-ip"].to_str().unwrap()
        )),
        "/system/headers" => body(format!(
            "{} {}",
            r.headers()["accept-encoding"].to_str().unwrap(),
            r.headers()["x-real-ip"].to_str().unwrap()
        )),
        "/" | "/jump" | "/away" => {
            let to = match r.uri().path() {
                "/" => "/web/index.html?tab=1#home".into(),
                "/away" => "//elsewhere.example/x".into(),
                _ => format!(
                    "http://{}/web/index.html?tab=1#home",
                    r.headers()["host"].to_str().unwrap()
                ),
            };
            let mut response = redirect(302, &to);
            for cookie in [
                "theme=1; Path=/; HttpOnly",
                "prefs=b; pAtH=/web; Secure",
                "id=7; SameSite=Lax",
            ] {
                response
                    .headers_mut()
                    .append("set-cookie", cookie.parse().unwrap());
            }
            response
        }
        "/items/empty/playbackinfo" => Response::builder()
            .status(204)
            .header("content-type", "application/json")
            .body(Full::default())
            .unwrap(),
        "/items/text/playbackinfo" => body("processing"),
        "/emby/Items/probe/PlaybackInfo" => {
            let mode = r.uri().query().unwrap_or("");
            let bytes = if mode.contains("message") {
                b"  processing\n".to_vec()
            } else {
                format!(
                    " \n\t{{\"MediaSources\":[{{\"DirectStreamUrl\":\"http://{cdn}/movie\"}}]}}"
                )
                .into_bytes()
            };
            let mut reply = Response::builder().header("etag", "original");
            if !mode.contains("absent") {
                reply = reply.header("content-type", "text/plain; charset=utf-8");
            }
            if mode.contains("gzip") {
                let mut zip =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                zip.write_all(&bytes).unwrap();
                reply
                    .header("content-encoding", "gzip")
                    .body(Full::new(zip.finish().unwrap().into()))
                    .unwrap()
            } else {
                reply.body(Full::new(bytes.into())).unwrap()
            }
        }

        "/items/pending/playbackinfo" => Response::builder()
            .status(202)
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from_static(b"pending")))
            .unwrap(),
        "/seek.m3u8" => {
            if r.uri().query() != Some("StartTimeTicks=123&api_key=demo") {
                return body("missing seek query");
            }
            body("#EXTM3U\nsegment.ts\n")
        }
        "/subs/one" => body(r.uri().query().unwrap_or_default().to_owned()),

        "/emby/Items/1/PlaybackInfo" => {
            if ["range", "if-range", "if-none-match", "if-modified-since"]
                .iter()
                .any(|k| r.headers().contains_key(*k))
            {
                return Response::builder()
                    .status(304)
                    .body(Full::default())
                    .unwrap();
            }
            let root = format!("http://{cdn}");
            let v = json!({"MediaSources":[{"Protocol":"Http","Path":format!("{root}/movie"),"DirectStreamUrl":format!("{root}/movie"),"transcodingUrl":format!("{root}/master"),"TranscodingSubProtocol":"hls","RequiredHttpHeaders":{"Referer":"https://origin.test/","Authorization":"forbidden"},"MediaStreams":[{"DeliveryUrl":format!("{root}/sub.vtt")}]},{"Protocol":"File","Path":"/volume/movie.mkv","DirectStreamUrl":"/unusual/play","TranscodingUrl":"/seek.m3u8","TranscodingSubProtocol":"hls","MediaStreams":[{"DeliveryUrl":"/subs/one"},{"deliveryUrl":"/subs/one","isExternalUrl":true}]},{"TranscodingUrl":format!("{root}/show.mpd")}],"extra":[format!("{root}/extra")]});
            let mut zip = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
            zip.write_all(v.to_string().as_bytes()).unwrap();
            Response::builder()
                .header("etag", "old")
                .header("accept-ranges", "bytes")
                .header("content-md5", "old")
                .header("content-encoding", "gzip")
                .header("content-type", "application/json")
                .body(Full::new(zip.finish().unwrap().into()))
                .unwrap()
        }
        "/videos/1/stream" | "/unusual/play" => redirect(302, "/hop"),
        "/hop" => redirect(308, &format!("http://{cdn}/movie")),
        "/items/1/file" => redirect(302, &format!("http://{cdn}/opaque")),
        "/videos/1/hls" => redirect(307, &format!("http://{cdn}/master")),
        "/videos/1/reflect" if r.headers().contains_key("x-forwarded-host") => redirect(
            302,
            &format!(
                "https://{}/videos/1/reflect",
                r.headers()["x-forwarded-host"].to_str().unwrap()
            ),
        ),
        "/videos/1/reflect" => redirect(302, &format!("http://{cdn}/movie")),
        "/videos/1/loop" => redirect(302, "/videos/1/loop"),
        "/videos/1/replay" => redirect(308, &format!("http://{cdn}/method")),
        "/videos/1/convert" => redirect(303, &format!("http://{cdn}/method")),
        "/socket" | "/embywebsocket" => {
            let key = derive_accept_key(r.headers()["sec-websocket-key"].as_bytes());
            let up = hyper::upgrade::on(&mut r);
            tokio::spawn(async move {
                let mut ws = WebSocketStream::from_raw_socket(
                    TokioIo::new(up.await.unwrap()),
                    Role::Server,
                    None,
                )
                .await;
                if let Some(Ok(m)) = ws.next().await {
                    ws.send(m).await.unwrap();
                }
            });
            Response::builder()
                .status(101)
                .header("upgrade", "websocket")
                .header("connection", "upgrade")
                .header("sec-websocket-accept", key)
                .body(Full::default())
                .unwrap()
        }
        _ => body("api"),
    }
}
async fn media(r: Request<Incoming>) -> Reply {
    assert_eq!(r.headers()["accept-encoding"], "identity");
    if r.method() == hyper::Method::GET {
        assert!(!r.headers().contains_key("content-type"));
    }
    for k in [
        "x-real-ip",
        "authorization",
        "x-emby-token",
        "x-emby-authorization",
        "cookie",
        "x-forwarded-host",
    ] {
        if r.headers().contains_key(k) {
            return Response::builder()
                .status(403)
                .body(Full::default())
                .unwrap();
        }
    }
    match r.uri().path() {
        "/method" => {
            let m = r.method().clone();
            if m==hyper::Method::POST {assert_eq!(r.headers()["content-type"],"text/plain");}
            body(format!(
                "{m} {}",
                String::from_utf8(r.into_body().collect().await.unwrap().to_bytes().to_vec())
                    .unwrap()
            ))
        }
        "/movie" if r.headers().get("range").is_some_and(|v| v == "bytes=2-4") => {
            Response::builder()
                .status(206)
                .header("content-range", "bytes 2-4/6")
                .body(Full::new(Bytes::from_static(b"234")))
                .unwrap()
        }
        "/movie" => body("012345"),
        "/opaque"=>body("#EXTM3U\nsegment.ts\n"),
        "/master" if r.headers().contains_key("range") || r.headers().contains_key("if-none-match")=>Response::builder().status(304).body(Full::default()).unwrap(),
        "/master" => Response::builder()
            .header("content-type", "application/vnd.apple.mpegurl")
            .body(Full::new(Bytes::from_static(
                b"#EXTM3U\r\n#EXT-X-DEFINE:NAME=\"dir\",VALUE=\"video\"\r\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO=\"{$dir}\"\r\nchild\r\n",
            )))
            .unwrap(),
        "/child" => {
            if r.uri().query() != Some("_HLS_msn=42") {
                return body("bad query");
            }
            body(
                "#EXTM3U\n#EXT-X-DEFINE:IMPORT=\"dir\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXT-X-MAP:URI=\"init.mp4\"\n{$dir}/seg.ts\n",
            )
        }
        "/show.mpd" => body(
            r#"<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><BaseURL>assets/</BaseURL><Period><AdaptationSet><BaseURL>video/</BaseURL><SegmentTemplate media="$RepresentationID$/seg-$Number%04X$" initialization="$Bandwidth%06d$.init"/><Representation id="HD" bandwidth="200"><SegmentTemplate startNumber="2"/></Representation></AdaptationSet><AdaptationSet><SegmentList><Initialization sourceURL="list.init"/><SegmentURL media="p1"/></SegmentList><Representation id="L"><BaseURL>list/</BaseURL></Representation></AdaptationSet></Period></MPD>"#,
        ),
        _ => body(format!(
            "{} {}",
            r.uri().path(),
            r.headers()
                .get("referer")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("-")
        )),
    }
}
async fn mock(cdn: Option<SocketAddr>) -> Result<SocketAddr> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    tokio::spawn(async move {
        while let Ok((s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let service = service_fn(move |r| async move {
                    Ok::<_, Infallible>(if let Some(cdn) = cdn {
                        upstream(r, cdn).await
                    } else {
                        media(r).await
                    })
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(s), service)
                    .with_upgrades()
                    .await;
            });
        }
    });
    Ok(addr)
}
struct Fixture {
    _dir: tempfile::TempDir,
    client: Client,
    root: String,
    tls: rustls::ClientConfig,
    task: JoinHandle<Result<()>>,
    addr: SocketAddr,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Fixture {
    async fn new() -> Result<Self> {
        let cdn = mock(None).await?;
        let emby = mock(Some(cdn)).await?;
        Self::with_upstream(emby, true, "").await
    }
    async fn with_upstream(emby: SocketAddr, private: bool, prefix: &str) -> Result<Self> {
        Self::configured(format!("http://{emby}").parse()?, private, prefix, false).await
    }
    async fn configured(
        upstream: url::Url,
        private: bool,
        prefix: &str,
        insecure: bool,
    ) -> Result<Self> {
        Self::listening(
            upstream,
            private,
            prefix,
            insecure,
            TcpListener::bind("127.0.0.1:0").await?,
        )
        .await
    }
    async fn listening(
        upstream: url::Url,
        private: bool,
        prefix: &str,
        insecure: bool,
        listener: TcpListener,
    ) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let generated = rcgen::generate_simple_self_signed(vec!["localhost".into()])?;
        let mut c: Config = toml::from_str(EXAMPLE)?;
        c.server.data_dir = dir.path().into();
        c.server.allow_private_targets = private;
        c.sites[0].path_prefix = prefix.into();
        c.sites[0].upstream = upstream;
        if insecure {
            let mut strict: emby_proxy::config::Site =
                toml::from_str("upstream='https://localhost'")?;
            strict.upstream = c.sites[0].upstream.clone();
            strict.path_prefix = "/strict".into();
            c.sites.push(strict);
            c.sites[0].insecure_tls = true;
        }
        c.tls.mode = "manual".into();
        c.tls.domains = vec!["localhost".into()];
        let chain = dir.path().join("chain.pem");
        let key = dir.path().join("key.pem");
        std::fs::write(&chain, generated.cert.pem())?;
        std::fs::write(&key, generated.signing_key.serialize_pem())?;
        c.tls.fullchain = Some(chain);
        c.tls.privkey = Some(key);
        c.validate()?;
        let c = Arc::new(c);
        let proxy = Arc::new(Proxy::new(c.clone())?);
        let accept = cert::acceptor(c).await?;
        let addr = listener.local_addr()?;
        let task = tokio::spawn(serve(listener, accept, proxy));
        let mut roots = rustls::RootCertStore::empty();
        roots.add(generated.cert.der().clone())?;
        let tls = rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let client = Client::builder()
            .no_proxy()
            .add_root_certificate(reqwest::Certificate::from_der(generated.cert.der())?)
            .timeout(Duration::from_secs(6))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            _dir: dir,
            root: format!("https://localhost:{}", addr.port()),
            client,
            tls,
            task,
            addr,
        })
    }
    async fn get(&self, path: &str) -> Result<String> {
        Ok(self
            .client
            .get(format!("{}{path}", self.root))
            .header("x-emby-token", "secret")
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?)
    }
    async fn info(&self) -> Result<Value> {
        Ok(self
            .client
            .post(format!("{}/emby/Items/1/PlaybackInfo", self.root))
            .body("{}")
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
}
#[tokio::test]
async fn api_socket_and_redirects() -> Result<()> {
    let f = Fixture::new().await?;
    let api = f
        .client
        .get(format!("{}/System/Info", f.root))
        .send()
        .await?;
    assert_eq!(api.version(), hyper::Version::HTTP_2);
    assert_eq!(api.text().await?, "api");
    let _ = f.info().await?;
    for p in ["/videos/1/stream", "/unusual/play", "/videos/1/reflect"] {
        let r = f
            .client
            .get(format!("{}{p}", f.root))
            .header("range", "bytes=2-4")
            .header("authorization", "test")
            .header("x-emby-authorization", "test")
            .header("cookie", "test")
            .send()
            .await?;
        assert_eq!(r.status(), 206, "{p}");
        assert_eq!(r.headers()["content-range"], "bytes 2-4/6");
        assert_eq!(r.bytes().await?, b"234"[..]);
    }
    for (p, want) in [("replay", "POST payload"), ("convert", "GET ")] {
        assert_eq!(
            f.client
                .post(format!("{}/videos/1/{p}", f.root))
                .header("content-type", "text/plain")
                .body("payload")
                .send()
                .await?
                .text()
                .await?,
            want
        );
    }
    assert_eq!(
        f.client
            .get(format!("{}/videos/1/loop", f.root))
            .send()
            .await?
            .status(),
        502
    );
    assert!(f.get("/videos/1/hls").await?.contains("/_ep/d/"));
    assert!(f.get("/items/1/file").await?.contains("/_ep/d/"));
    for p in ["/embywebsocket", "/socket"] {
        let io = TcpStream::connect(f.addr).await?;
        let tls = tokio_rustls::TlsConnector::from(Arc::new(f.tls.clone()))
            .connect("localhost".try_into()?, io)
            .await?;
        let (mut ws, _) =
            tokio_tungstenite::client_async(format!("wss://localhost:{}{p}", f.addr.port()), tls)
                .await?;
        ws.send(Message::text("ping")).await?;
        assert_eq!(
            ws.next().await.context("隧道已关闭")??,
            Message::text("ping")
        );
    }
    Ok(())
}
#[tokio::test]
async fn playback_info_and_hls() -> Result<()> {
    let f = Fixture::new().await?;
    let info = f.info().await?;
    let s = &info["MediaSources"][0];
    let sources = &info["MediaSources"];
    assert_eq!(sources[1]["Path"], "/volume/movie.mkv");
    assert_eq!(sources[1]["DirectStreamUrl"], "/unusual/play");
    for k in ["Path", "DirectStreamUrl"] {
        assert_eq!(f.get(s[k].as_str().unwrap()).await?, "012345");
    }
    assert_eq!(f.get(info["extra"][0].as_str().unwrap()).await?, "/extra -");
    let sub = s["MediaStreams"][0]["DeliveryUrl"].as_str().unwrap();
    for prefix in ["/emby", "/jellyfin"] {
        assert_eq!(
            f.get(&format!("{prefix}{sub}")).await?,
            "/sub.vtt https://origin.test/"
        );
    }
    let master = f.get(s["transcodingUrl"].as_str().unwrap()).await?;
    assert_eq!(master.matches("\r\n").count(), 3);
    assert!(!master.contains("#EXT-X-DEFINE"));
    assert!(master.contains("AUDIO=\"video\""));
    let child = f
        .get(&format!(
            "{}?api_key=secret&_HLS_msn=42",
            master.lines().last().unwrap()
        ))
        .await?;
    assert!(!child.contains("#EXT-X-DEFINE"));
    for (line, end) in [(1, "/key.bin"), (2, "/init.mp4"), (3, "/video/seg.ts")] {
        let raw = child.lines().nth(line).unwrap();
        let path = raw.split("URI=\"").last().unwrap().trim_end_matches('"');
        assert_eq!(f.get(path).await?, format!("{end} https://origin.test/"));
    }
    Ok(())
}
#[tokio::test]
async fn dash_template_and_list() -> Result<()> {
    let f = Fixture::new().await?;
    let info = f.info().await?;
    let mpd = f
        .get(info["MediaSources"][2]["TranscodingUrl"].as_str().unwrap())
        .await?;
    ensure!(mpd.contains("startNumber=\"2\""));
    let mut r = quick_xml::Reader::from_str(&mpd);
    let mut checked = vec![];
    loop {
        match r.read_event()? {
            quick_xml::events::Event::Empty(n) => {
                for a in n.attributes() {
                    let a = a?;
                    let key = a.key.as_ref();
                    if matches!(key, b"media" | b"initialization" | b"sourceURL") {
                        let raw = a.unescape_value()?.replace("$Number%04X$", "00AF");
                        checked.push(f.get(&raw).await?);
                    }
                }
            }
            quick_xml::events::Event::Eof => break,
            _ => {}
        }
    }
    checked.sort();
    assert_eq!(
        checked,
        [
            "/assets/list/list.init -",
            "/assets/list/p1 -",
            "/assets/video/000200.init -",
            "/assets/video/HD/seg-00AF -"
        ]
    );
    Ok(())
}

// 测试客户端取得首块数据以后才允许媒体源结束响应，可检测误用 collect 的回归。
#[tokio::test]
async fn video_streams_before_eof() -> Result<()> {
    use hyper::body::Frame;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let proxy = Fixture::with_upstream(listener.local_addr()?, false, "").await?;
    let gate = Arc::new(tokio::sync::Notify::new());
    let backend = gate.clone();
    tokio::spawn(async move {
        let (s, _) = listener.accept().await.unwrap();
        let svc = service_fn(move |_| {
            let end = backend.clone();
            async move {
                let first = futures_util::stream::once(async {
                    Ok::<_, Infallible>(Frame::data(Bytes::from_static(b"first")))
                });
                let last = futures_util::stream::once(async move {
                    end.notified().await;
                    Ok(Frame::data(Bytes::from_static(b"last")))
                });
                Ok::<_, Infallible>(Response::new(http_body_util::StreamBody::new(
                    first.chain(last),
                )))
            }
        });
        let _ = hyper::server::conn::http1::Builder::new()
            .serve_connection(TokioIo::new(s), svc)
            .await;
    });
    let mut response = proxy
        .client
        .get(format!("{}/videos/1/stream", proxy.root))
        .send()
        .await?;
    assert_eq!(response.chunk().await?.unwrap(), "first");
    gate.notify_one();
    assert_eq!(response.bytes().await?, "last");
    Ok(())
}
#[tokio::test]
async fn prefix_and_private_target_policy() -> Result<()> {
    let emby = mock(Some(mock(None).await?)).await?;
    let f = Fixture::with_upstream(emby, false, "/cinema").await?;
    assert_eq!(
        f.client
            .get(format!("{}/api", f.root))
            .send()
            .await?
            .status(),
        404
    );
    assert_eq!(f.get("/cinema/System/Info").await?, "api");
    let info: Value = serde_json::from_str(&f.get("/cinema/emby/Items/1/PlaybackInfo").await?)?;
    let url = info["MediaSources"][0]["DirectStreamUrl"].as_str().unwrap();
    assert!(url.starts_with("/cinema/_ep/d/"));
    assert_eq!(
        f.client
            .get(format!("{}{url}", f.root))
            .send()
            .await?
            .status(),
        502
    );
    assert_eq!(
        f.client
            .get(format!("{}/cinema/videos/1/stream", f.root))
            .send()
            .await?
            .status(),
        502
    );
    let head = f
        .client
        .head(format!("{}/cinema/emby/Items/1/PlaybackInfo", f.root))
        .send()
        .await?;
    assert!(head.status().is_success());
    assert!(head.bytes().await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn seek_subtitles_and_scoped_ui() -> Result<()> {
    let f = Fixture::with_upstream(mock(Some(mock(None).await?)).await?, true, "/cinema").await?;
    let info_url = format!("{}/cinema/emby/Items/1/PlaybackInfo", f.root);
    let request = |m| {
        f.client
            .request(m, &info_url)
            .header("range", "bytes=2-4")
            .header("if-range", "old")
            .header("if-none-match", "old")
            .header("if-modified-since", "yesterday")
    };
    let info: Value = request(hyper::Method::GET).send().await?.json().await?;
    let source = &info["MediaSources"][1];
    assert_eq!(source["TranscodingUrl"], "/cinema/seek.m3u8");
    assert_eq!(source["DirectStreamUrl"], "/cinema/unusual/play");
    let seek = format!(
        "{}?StartTimeTicks=123&api_key=demo",
        source["TranscodingUrl"].as_str().unwrap()
    );
    assert!(f.get(&seek).await?.contains("/cinema/_ep/d/"));
    let subs = &source["MediaStreams"];
    assert_eq!(subs[0]["DeliveryUrl"], "/cinema/subs/one");
    assert_eq!(
        f.get("/cinema/subs/one?api_key=demo").await?,
        "api_key=demo"
    );
    assert!(
        subs[1]["deliveryUrl"]
            .as_str()
            .unwrap()
            .starts_with("/cinema/_ep/d/")
    );

    let head = request(hyper::Method::HEAD).send().await?;
    assert_eq!(head.status(), 200);
    for name in [
        "content-length",
        "content-encoding",
        "etag",
        "accept-ranges",
        "content-md5",
    ] {
        assert!(!head.headers().contains_key(name), "{name}");
    }
    let manifest = info["MediaSources"][0]["transcodingUrl"].as_str().unwrap();
    assert_eq!(
        f.client
            .get(format!("{}{manifest}", f.root))
            .header("range", "bytes=2-4")
            .header("if-none-match", "old")
            .send()
            .await?
            .status(),
        200
    );
    for p in ["/cinema", "/cinema/jump", "/cinema/away"] {
        let redirect = f.client.get(format!("{}{p}", f.root)).send().await?;
        assert_eq!(redirect.status(), 302);
        assert_eq!(
            redirect.headers()["location"],
            if p.ends_with("away") {
                "//elsewhere.example/x"
            } else {
                "/cinema/web/index.html?tab=1#home"
            }
        );
        assert_eq!(
            redirect
                .headers()
                .get_all("set-cookie")
                .iter()
                .map(|v| v.to_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "theme=1; Path=/cinema/; HttpOnly",
                "prefs=b; pAtH=/cinema/web; Secure",
                "id=7; SameSite=Lax"
            ]
        );
    }
    let api = f
        .client
        .get(format!("{}/cinema/system/headers", f.root))
        .header("accept-encoding", "gzip, br")
        .header("x-real-ip", "fake")
        .send()
        .await?;
    assert_eq!(api.text().await?, "gzip, br 127.0.0.1");
    for (id, status, body) in [
        ("empty", 204, ""),
        ("text", 200, "processing"),
        ("pending", 202, "pending"),
    ] {
        let r = f
            .client
            .get(format!("{}/cinema/items/{id}/playbackinfo", f.root))
            .send()
            .await?;
        assert_eq!(r.status(), status);
        assert_eq!(r.text().await?, body);
    }
    Ok(())
}

#[tokio::test]
async fn insecure_tls_is_scoped_to_site_and_origin() -> Result<()> {
    // CDN 和 Emby 都使用本地自签证书。另一个站点甚至指向相同源站，仍须校验证书。
    let cdn = Fixture::new().await?;
    let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()])?;
    let tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.cert.der().clone()],
            rustls::pki_types::PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der()).into(),
        )?;
    let tls = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("https://{}", listener.local_addr()?);
    let cdn_addr = cdn.addr;
    tokio::spawn(async move {
        while let Ok((s, _)) = listener.accept().await {
            let tls = tls.clone();
            tokio::spawn(async move {
                let Ok(s) = tls.accept(s).await else { return };
                let svc = service_fn(move |r: Request<Incoming>| async move {
                    Ok::<_, Infallible>(if r.uri().path() == "/videos/1/stream" {
                        redirect(302, &format!("https://{cdn_addr}/movie"))
                    } else {
                        body("self-signed origin")
                    })
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(s), svc)
                    .await;
            });
        }
    });
    let f = Fixture::configured(origin.parse()?, true, "", true).await?;
    assert_eq!(f.get("/api").await?, "self-signed origin");
    for p in ["/strict/api", "/videos/1/stream"] {
        assert_eq!(
            f.client
                .get(format!("{}{p}", f.root))
                .send()
                .await?
                .status(),
            502,
            "{p}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn playback_info_sniffs_objects_after_decoding() -> Result<()> {
    let f = Fixture::new().await?;
    for mode in ["plain", "gzip", "absent", "absent-gzip"] {
        let response = f
            .client
            .get(format!("{}/emby/Items/probe/PlaybackInfo?{mode}", f.root))
            .send()
            .await?;
        assert_eq!(response.status(), 200);
        assert!(!response.headers().contains_key("content-encoding"));
        assert!(!response.headers().contains_key("etag"));
        let data: Value = response.json().await?;
        let route = data["MediaSources"][0]["DirectStreamUrl"]
            .as_str()
            .context("缺少 DirectStreamUrl")?;
        assert!(route.starts_with("/_ep/d/"));
        assert_eq!(f.get(route).await?, "012345");
    }
    for mode in ["message", "absent-message", "gzip-message"] {
        let response = f
            .client
            .get(format!("{}/emby/Items/probe/PlaybackInfo?{mode}", f.root))
            .send()
            .await?;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["etag"], "original");
        if mode.starts_with("gzip") {
            assert_eq!(response.headers()["content-encoding"], "gzip");
            let mut expected = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
            expected.write_all(b"  processing\n")?;
            assert_eq!(response.bytes().await?, expected.finish()?);
        } else {
            assert_eq!(response.bytes().await?, b"  processing\n"[..]);
        }
    }
    Ok(())
}

#[tokio::test]
async fn ipv4_peer_on_dual_stack_listener() -> Result<()> {
    let backend = mock(Some(mock(None).await?)).await?;
    // 只绑定映射后的本机地址，使测试经过 IPv6 监听套接字但对外不可见。
    let listener = TcpListener::bind("[::ffff:127.0.0.1]:0").await?;
    let f = Fixture::listening(
        format!("http://{backend}").parse()?,
        true,
        "",
        false,
        listener,
    )
    .await?;
    assert_eq!(f.get("/system/peer").await?, "127.0.0.1 127.0.0.1");
    Ok(())
}
