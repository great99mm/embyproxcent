//! 给独立代理进程发停止信号，同时保持一个尚未完成的上游请求。
use anyhow::{Context, Result, ensure};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{Response, service::service_fn};
use hyper_util::rt::TokioIo;
use std::{
    convert::Infallible,
    process::{Child, Command},
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::Notify,
    time::{sleep, timeout},
};

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn signals_drain_requests_and_exit_successfully() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()])?;
    std::fs::write(dir.path().join("cert.pem"), cert.cert.pem())?;
    std::fs::write(dir.path().join("key.pem"), cert.signing_key.serialize_pem())?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .add_root_certificate(reqwest::Certificate::from_der(cert.cert.der())?)
        .timeout(Duration::from_secs(8))
        .build()?;
    for signal in ["-TERM", "-INT"] {
        let backend = TcpListener::bind("127.0.0.1:0").await?;
        let addr = backend.local_addr()?;
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let ready = entered.clone();
        let resume = release.clone();
        tokio::spawn(async move {
            let (s, _) = backend.accept().await.unwrap();
            let svc = service_fn(move |_| {
                let ready = ready.clone();
                let resume = resume.clone();
                async move {
                    ready.notify_one();
                    resume.notified().await;
                    Ok::<_, Infallible>(Response::new(Full::new(Bytes::from_static(b"finished"))))
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(s), svc)
                .await;
        });
        let ingress = TcpListener::bind("127.0.0.1:0").await?.local_addr()?;
        let cfg = dir.path().join("config.toml");
        std::fs::write(
            &cfg,
            format!(
                "[server]\nlisten='{ingress}'\n[tls]\nmode='manual'\nfullchain='cert.pem'\nprivkey='key.pem'\n[[sites]]\nupstream='http://{addr}'\n"
            ),
        )?;
        let mut app = Process(
            Command::new(env!("CARGO_BIN_EXE_emby-proxy"))
                .arg("-c")
                .arg(&cfg)
                .spawn()?,
        );
        timeout(Duration::from_secs(6), async {
            while TcpStream::connect(ingress).await.is_err() {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await?;
        let request = client.get(format!("https://localhost:{}/System/Info", ingress.port()));
        let response = tokio::spawn(async move { request.send().await?.text().await });
        timeout(Duration::from_secs(5), entered.notified()).await?;
        ensure!(
            Command::new("kill")
                .args([signal, &app.0.id().to_string()])
                .status()?
                .success(),
            "发送停止信号失败"
        );
        timeout(Duration::from_secs(5), async {
            while TcpStream::connect(ingress).await.is_ok() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        assert!(app.0.try_wait()?.is_none());
        release.notify_one();
        assert_eq!(response.await??, "finished");
        let status = timeout(Duration::from_secs(5), async {
            loop {
                if let Some(status) = app.0.try_wait()? {
                    return Ok::<_, std::io::Error>(status);
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await??;
        assert_eq!(status.code().context("未正常退出")?, 0);
    }
    Ok(())
}
