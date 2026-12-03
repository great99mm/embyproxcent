//! 真正启动带手工证书的节点。模拟主控在已收到载荷后拒绝确认，检查重试和停机两次边界。
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use emby_proxy::cap::{DispatchClaimV2, Kind, ManagedCodec, now};
use futures_util::{StreamExt, stream};
use http_body_util::{BodyExt, Full, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    HeaderMap, Method, Request, Response,
    body::{Frame, Incoming},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use ring::{digest, hmac};
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    fs,
    future::Future,
    net::SocketAddr,
    process::{Child, Command},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
    time::{sleep, timeout},
};

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

type Body = UnsyncBoxBody<Bytes, Infallible>;
fn full(bytes: impl Into<Bytes>) -> Body {
    Full::new(bytes.into()).boxed_unsync()
}

async fn mock<F, Fut>(handler: F) -> Result<SocketAddr>
where
    F: Fn(Request<Incoming>) -> Fut + Send + Clone + 'static,
    Fut: Future<Output = Result<Response<Body>>> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let svc = service_fn(handler.clone());
            tokio::spawn(async move {
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), svc)
                    .await;
            });
        }
    });
    Ok(addr)
}

const MASTER: &str = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nsub.m3u8\n";
const SUB: &str = "#EXTM3U\n#EXTINF:1,\nsegment\n";
const DASH: &str = r#"<MPD><Period><AdaptationSet><Representation id="r"><SegmentTemplate media="chunk-$Number%03d$.m4s"/></Representation></AdaptationSet></Period></MPD>"#;

async fn origin(req: Request<Incoming>) -> Result<Response<Body>> {
    let r = Response::builder();
    Ok(match req.uri().path() {
        "/play" => r
            .status(302)
            .header("location", "/hls/opaque")
            .body(full(""))?,
        "/hls/opaque" => r
            .header("content-type", "application/octet-stream")
            .body(full(MASTER))?,
        "/hls/sub.m3u8" => r.body(full(SUB))?,
        "/hls/segment" if req.method() == Method::HEAD => {
            r.header("content-length", 7).body(full(""))?
        }
        "/hls/segment" if req.headers().get("range").is_some_and(|v| v == "bytes=0-2") => r
            .status(206)
            .header("content-range", "bytes 0-2/7")
            .body(full("seg"))?,
        "/dash.mpd" => r.body(full(DASH))?,
        "/chunk-003.m4s" => r.body(full("dash"))?,
        "/live" => {
            let frames = stream::iter([Ok(Frame::data(Bytes::from_static(b"live")))])
                .chain(stream::pending());
            r.header("content-type", "video/mp4")
                .body(StreamBody::new(frames).boxed_unsync())?
        }
        path => anyhow::bail!("意外的回源路径 {path}"),
    })
}

struct Heartbeat {
    raw: Bytes,
    nonce: String,
    report: Value,
    respond: oneshot::Sender<(u16, bool)>,
}
impl Heartbeat {
    async fn next(rx: &mut mpsc::Receiver<Self>) -> Result<Self> {
        timeout(Duration::from_secs(9), rx.recv())
            .await?
            .context("心跳服务已退出")
    }
    fn ack(self, status: u16, exhausted: bool) {
        self.respond.send((status, exhausted)).unwrap();
    }
}
fn unhex(hex: &str) -> Result<Vec<u8>> {
    (0..hex.len())
        .step_by(2)
        .map(|i| Ok(u8::from_str_radix(&hex[i..i + 2], 16)?))
        .collect()
}
async fn control(req: Request<Incoming>, tx: mpsc::Sender<Heartbeat>) -> Result<Response<Body>> {
    assert_eq!(req.method(), Method::POST);
    assert_eq!(req.uri().path(), "/control/v1/heartbeat");
    let (parts, body) = req.into_parts();
    let h = parts.headers;
    assert_eq!(h["x-ep-node-id"], "n1");
    assert_eq!(h["content-type"], "application/json");
    let ts = h["x-ep-ts"].to_str()?;
    assert!(now().abs_diff(ts.parse()?) < 60);
    let nonce = h["x-ep-nonce"].to_str()?;
    assert!(
        (16..=32).contains(&nonce.len())
            && nonce
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    );
    let raw = body.collect().await?.to_bytes();
    let hash = digest::digest(&digest::SHA256, &raw)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    // 用 Web Crypto 向量中的控制密钥和实际线上请求字节独立验签。
    let vector: Value = serde_json::from_str(include_str!("managed-vector.json"))?;
    let key = hmac::Key::new(
        hmac::HMAC_SHA256,
        &unhex(vector["ctrl_key_hex"].as_str().unwrap())?,
    );
    hmac::verify(
        &key,
        format!("{ts}\n{nonce}\n{hash}").as_bytes(),
        &unhex(h["x-ep-sig"].to_str()?)?,
    )
    .map_err(|_| anyhow::anyhow!("心跳签名错误"))?;
    let (respond, ack) = oneshot::channel();
    tx.send(Heartbeat {
        report: serde_json::from_slice(&raw)?,
        raw,
        nonce: nonce.to_owned(),
        respond,
    })
    .await?;
    let (status, exhausted) = ack.await?;
    let out = json!({"ok":status==200,"server_time":now(),"status":"online","quota_exhausted":exhausted,
        "node_disabled":false,"revoked_before":0,"heartbeat_interval_sec":5,"idle_heartbeat_sec":10,"key_version":1});
    Ok(Response::builder()
        .status(status)
        .body(full(out.to_string()))?)
}
fn child_path(text: &str) -> Result<&str> {
    text.lines()
        .find(|s| s.starts_with("/_ep/s/"))
        .context("缺少续签的 HLS 地址")
}

#[tokio::test]
async fn playback_reports_retries_quota_and_final_flush() -> Result<()> {
    let (tx, mut reports) = mpsc::channel(4);
    let panel = mock(move |r| control(r, tx.clone())).await?;
    let upstream = mock(origin).await?;
    let dir = tempfile::tempdir()?;
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()])?;
    fs::write(dir.path().join("cert.pem"), cert.cert.pem())?;
    fs::write(dir.path().join("key.pem"), cert.signing_key.serialize_pem())?;
    let ingress = TcpListener::bind("127.0.0.1:0").await?.local_addr()?;
    let cfg = dir.path().join("config.toml");
    let secret = std::array::from_fn(|i| i as u8);
    fs::write(
        &cfg,
        format!(
            r#"
[server]
mode = "managed"
listen = "{ingress}"
allow_private_targets = true
[tls]
mode = "manual"
fullchain = "cert.pem"
privkey = "key.pem"
[control]
node_id = "n1"
control_url = "http://{panel}/control/v1/heartbeat"
heartbeat_interval_secs = 300
idle_heartbeat_secs = 600
"#
        ),
    )?;
    let mut app = Process(
        Command::new(env!("CARGO_BIN_EXE_emby-proxy"))
            .arg("-c")
            .arg(&cfg)
            .env("EP_NODE_SECRET", STANDARD.encode(secret))
            .env("EP_NODE_PREV_SECRET", STANDARD.encode([7; 32]))
            .spawn()?,
    );
    let first = Heartbeat::next(&mut reports).await?;
    assert_eq!(first.report["report_seq"], 1);
    first.ack(200, false);
    let client = reqwest::Client::builder()
        .no_proxy()
        .http1_only()
        .user_agent("Player/1")
        .add_root_certificate(reqwest::Certificate::from_der(cert.cert.der())?)
        .timeout(Duration::from_secs(20))
        .build()?;
    let base = format!("https://localhost:{}", ingress.port());
    let old = ManagedCodec::new("n1", &[7; 32], None);
    let current = ManagedCodec::new("n1", &secret, None);
    let claim = DispatchClaimV2 {
        v: 2,
        nid: "n1".into(),
        sid: "site".into(),
        url: format!("http://{upstream}/play").parse()?,
        kind: Kind::Media,
        depth: 0,
        iat: now(),
        exp: now() + 120,
        ip: "127.0.0.0/8".into(),
        ua: "player".into(),
        psid: "session".into(),
        uid: "user".into(),
        headers: Default::default(),
        slots: vec![],
        vars: Default::default(),
        ref_hosts: vec!["watch.test".into()],
    };
    let play = format!("{base}/emby/_ep/s/{}", old.seal(&claim)?);
    for path in ["/", "/emby/System/Info", "/_ep/d/old", "/_ep/s/bad"] {
        assert_eq!(
            client.get(format!("{base}{path}")).send().await?.status(),
            403
        );
    }
    assert_eq!(client.post(&play).send().await?.status(), 403);
    assert_eq!(client.get(&play).body("x").send().await?.status(), 403);
    assert_eq!(
        client
            .get(&play)
            .header("origin", "https://other.test")
            .send()
            .await?
            .status(),
        403
    );
    let master = client
        .get(&play)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let sub_path = child_path(&master)?;
    let mut headers = HeaderMap::new();
    headers.insert("user-agent", "Player/1".parse()?);
    let token = sub_path.trim_start_matches("/_ep/s/");
    let child = current.open(token, "127.0.0.1".parse()?, &headers, 0)?;
    assert!(old.open(token, "127.0.0.1".parse()?, &headers, 0).is_err());
    assert_eq!(
        (
            &child.sid,
            &child.ip,
            &child.ua,
            &child.psid,
            &child.uid,
            &child.ref_hosts,
            child.exp,
            child.iat
        ),
        (
            &claim.sid,
            &claim.ip,
            &claim.ua,
            &claim.psid,
            &claim.uid,
            &claim.ref_hosts,
            claim.exp,
            claim.iat
        )
    );
    let sub = client
        .get(format!("{base}/jellyfin{sub_path}"))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let segment = format!("{base}{}", child_path(&sub)?);
    let range = client
        .get(&segment)
        .header("range", "bytes=0-2")
        .send()
        .await?;
    assert_eq!(range.status(), 206);
    assert_eq!(range.headers()["content-range"], "bytes 0-2/7");
    assert_eq!(range.bytes().await?.as_ref(), b"seg");
    let route = |path: &str| -> Result<String> {
        let child = DispatchClaimV2 {
            url: claim.url.join(path)?,
            ..claim.clone()
        };
        Ok(format!("{base}/_ep/s/{}", current.seal(&child)?))
    };
    let dash = client
        .get(route("/dash.mpd")?)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let template = dash
        .split_once("media=\"")
        .context("缺少 DASH 模板")?
        .1
        .split('"')
        .next()
        .unwrap();
    assert!(template.ends_with("/v0-$Number%03d$"));
    let chunk = client
        .get(format!("{base}{}", template.replace("$Number%03d$", "003")))
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    assert_eq!(chunk.as_ref(), b"dash");
    let mut live = client
        .get(route("/live")?)
        .send()
        .await?
        .error_for_status()?;
    assert_eq!(live.chunk().await?.unwrap().as_ref(), b"live");
    let busy = Heartbeat::next(&mut reports).await?;
    assert_eq!(busy.report["report_seq"], 2);
    assert_eq!(busy.report["active_conns"], 1);
    let input = MASTER.len() + SUB.len() + DASH.len() + 3 + 4 + 4;
    let output = master.len() + sub.len() + dash.len() + 3 + 4 + 4;
    assert_eq!(busy.report["delta_ingress_bytes"], input);
    assert_eq!(busy.report["delta_egress_bytes"], output);
    assert_eq!(busy.report["delta_errors_5xx"], 0);
    assert_eq!(busy.report["delta_requests"], 13);
    assert_eq!(
        busy.report["by_site"],
        json!([{"site_id":"site","requests":6,"ingress_bytes":input,"egress_bytes":output}])
    );
    assert_eq!(
        busy.report["active_sessions"],
        json!([{"site_id":"site","psid":"session","bytes":output}])
    );
    let raw = busy.raw.clone();
    let nonce = busy.nonce.clone();
    busy.ack(500, false);
    drop(live);
    let head = client.head(&segment).send().await?.error_for_status()?;
    assert!(head.bytes().await?.is_empty());
    // 首次上报失败期间仍在播放，重试正文保持不变，新产生的字节留给下一序号。
    let late = client
        .get(&segment)
        .header("range", "bytes=0-2")
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    assert_eq!(late.as_ref(), b"seg");
    let retry = Heartbeat::next(&mut reports).await?;
    assert_eq!(retry.raw, raw);
    assert_ne!(retry.nonce, nonce);
    retry.ack(200, true);
    // 等主控确认落盘，精确断言随后的 503 没有产生新回源。
    let data = dir.path().join("data");
    timeout(Duration::from_secs(2), async {
        loop {
            let ready = fs::read_dir(&data)?.filter_map(Result::ok).any(|e| {
                fs::read(e.path())
                    .ok()
                    .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                    .is_some_and(|v| v["decisions"]["quota_exhausted"] == true)
            });
            if ready {
                return Ok::<_, anyhow::Error>(());
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    assert_eq!(client.get(&segment).send().await?.status(), 503);
    ensure!(
        Command::new("kill")
            .args(["-TERM", &app.0.id().to_string()])
            .status()?
            .success()
    );
    let tail = Heartbeat::next(&mut reports).await?;
    assert_eq!(tail.report["report_seq"], 3);
    assert_eq!(tail.report["active_conns"], 0);
    assert_eq!(tail.report["delta_requests"], 3);
    assert_eq!(tail.report["delta_errors_5xx"], 1);
    assert_eq!(tail.report["delta_egress_bytes"], late.len());
    assert_eq!(tail.report["delta_ingress_bytes"], late.len());
    tail.ack(200, true);
    let status = timeout(Duration::from_secs(5), async {
        loop {
            if let Some(status) = app.0.try_wait()? {
                return Ok::<_, std::io::Error>(status);
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    assert!(status.success());
    Ok(())
}
