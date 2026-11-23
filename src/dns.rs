use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Method};
use serde_json::{Value, json};
use std::{future::Future, time::Duration};
use tokio::time::sleep;

// API 与 DoH 使用独立请求，只有 Cloudflare 管理 API 能收到 Bearer 凭据。
pub struct Dns {
    client: Client,
    api: String,
    doh: Vec<String>,
    token: String,
    poll: Duration,
    budget: Duration,
}
impl Dns {
    pub fn new(token: String) -> Result<Self> {
        Ok(Self {
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()?,
            api: "https://api.cloudflare.com/client/v4".into(),
            doh: vec![
                "https://cloudflare-dns.com/dns-query".into(),
                "https://dns.google/resolve".into(),
            ],
            token,
            poll: Duration::from_secs(5),
            budget: Duration::from_secs(180),
        })
    }
    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.api))
            .bearer_auth(&self.token);
        if let Some(v) = body {
            req = req.json(&v);
        }
        let v: Value = req.send().await?.error_for_status()?.json().await?;
        ensure!(
            v["success"] == true,
            "Cloudflare API 返回错误: {}",
            v["errors"]
        );
        Ok(v["result"].clone())
    }
    async fn create(&self, domain: &str, name: &str, value: &str) -> Result<String> {
        let mut candidate = domain;
        while candidate.contains('.') {
            let path = {
                let mut params = url::form_urlencoded::Serializer::new(String::new());
                params
                    .append_pair("name", candidate)
                    .append_pair("status", "active");
                format!("/zones?{}", params.finish())
            };
            if let Some(id) = self
                .call(Method::GET, &path, None)
                .await?
                .as_array()
                .and_then(|a| a.first())
                .and_then(|z| z["id"].as_str())
            {
                let path = format!("/zones/{id}/dns_records");
                let record = self
                    .call(
                        Method::POST,
                        &path,
                        Some(json!({"type":"TXT","name":name,"content":value,"ttl":60})),
                    )
                    .await?;
                return Ok(format!(
                    "{path}/{}",
                    record["id"].as_str().context("缺少记录 ID")?
                ));
            }
            candidate = candidate.split_once('.').unwrap().1;
        }
        bail!("未找到域名所属的 Cloudflare 区域")
    }
    async fn has_txt(&self, endpoint: &str, name: &str, value: &str) -> Result<bool> {
        let v: Value = self
            .client
            .get(endpoint)
            .query(&[("name", name), ("type", "TXT")])
            .header("accept", "application/dns-json")
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(v["Status"] == 0
            && v["Answer"].as_array().is_some_and(|a| {
                a.iter().any(|r| {
                    r["type"] == 16
                        && r["data"]
                            .as_str()
                            .is_some_and(|d| d.trim_matches('"') == value)
                })
            }))
    }
    async fn propagated(&self, name: &str, value: &str) -> Result<()> {
        // 同一轮优先询问 Cloudflare。空结果或网络错误都立即改问下一家。
        tokio::time::timeout(self.budget, async {
            loop {
                for endpoint in &self.doh {
                    if self.has_txt(endpoint, name, value).await.unwrap_or(false) {
                        return;
                    }
                }
                sleep(self.poll).await;
            }
        })
        .await
        .context("DNS TXT 传播超时")
    }
    // 在验证完成后才删除记录。传播、通知 ACME 或授权轮询失败均走同一清理路径。
    pub async fn verify<F: Future<Output = Result<()>>>(
        &self,
        domain: &str,
        value: &str,
        verify: F,
    ) -> Result<()> {
        let domain = domain
            .trim()
            .trim_start_matches("*.")
            .trim_end_matches('.')
            .to_ascii_lowercase();
        let name = format!("_acme-challenge.{domain}");
        let record = self.create(&domain, &name, value).await?;
        let result = async {
            self.propagated(&name, value).await?;
            verify.await
        }
        .await;
        let mut cleanup = self.call(Method::DELETE, &record, None).await;
        for _ in 0..2 {
            if cleanup.is_ok() {
                break;
            }
            sleep(self.poll).await;
            cleanup = self.call(Method::DELETE, &record, None).await;
        }
        if let Err(e) = cleanup {
            tracing::warn!(%name,%record,"清理 DNS 验证记录失败: {e}");
        }
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use hyper::{Request, Response, body::Incoming, service::service_fn};
    use std::sync::{Arc, Mutex};
    #[tokio::test]
    async fn wildcard_zone_poll_and_cleanup() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let delete_fails = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let delete_control = delete_fails.clone();
        let seen = calls.clone();
        tokio::spawn(async move {
            loop {
                let (io, _) = listener.accept().await.unwrap();
                let delete_control = delete_control.clone();
                let seen = seen.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |mut r: Request<Incoming>| {
                        let fail_delete = delete_control.load(std::sync::atomic::Ordering::Relaxed);
                        let seen = seen.clone();
                        async move {
                            let u = r.uri().to_string();
                            if r.method() == Method::POST {
                                use http_body_util::BodyExt;
                                assert_eq!(r.headers()["authorization"], "Bearer test");
                                let payload: Value = serde_json::from_slice(
                                    &r.body_mut().collect().await.unwrap().to_bytes(),
                                )
                                .unwrap();
                                assert_eq!(
                                    payload,
                                    json!({"name":"_acme-challenge.sub.example.com","type":"TXT","ttl":60,"content":"value"})
                                );
                            }
                            let mut seen = seen.lock().unwrap();
                            seen.push(format!("{} {u}", r.method()));
                            let data = if u.starts_with("/doh") {
                                assert!(!r.headers().contains_key("authorization"));
                                if u.starts_with("/doh-primary") {
                                    json!({"Status":0})
                                } else {
                                    json!({"Status":0,"Answer":[{"type":16,"data":"\"value\""}]})
                                }
                            } else {
                                assert_eq!(r.headers()["authorization"], "Bearer test");
                                let v = if u.contains("name=sub.") {
                                    json!([])
                                } else if u.starts_with("/zones?") {
                                    json!([{"id":"zone"}])
                                } else {
                                    json!({"id":"txt"})
                                };
                                json!({"success": !(r.method()==Method::DELETE && fail_delete),"result":v})
                            };
                            Ok::<_, std::convert::Infallible>(Response::new(
                                http_body_util::Full::new(bytes::Bytes::from(data.to_string())),
                            ))
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(hyper_util::rt::TokioIo::new(io), svc)
                        .await;
                });
            }
        });
        let mut d = Dns::new("test".into()).unwrap();
        d.api = base.clone();
        d.doh = vec![
            format!("{base}/doh-primary"),
            format!("{base}/doh-fallback"),
        ];
        d.poll = Duration::from_millis(1);
        for fail_cleanup in [false, true] {
            delete_fails.store(fail_cleanup, std::sync::atomic::Ordering::Relaxed);
            for fail_verify in [false, true] {
                let result = d
                    .verify("*.SUB.example.com.", "value", async {
                        ensure!(!fail_verify, "原始验证错误");
                        Ok(())
                    })
                    .await;
                if fail_verify {
                    assert_eq!(result.unwrap_err().to_string(), "原始验证错误");
                } else {
                    result.unwrap();
                }
            }
        }
        let c = calls.lock().unwrap();
        assert_eq!(
            c.iter()
                .filter(|s| *s == "DELETE /zones/zone/dns_records/txt")
                .count(),
            8
        );
        assert_eq!(c.iter().filter(|s| s.contains("/doh-fallback?")).count(), 4);
        assert!(
            c.iter()
                .any(|s| s.contains("name=sub.example.com&status=active"))
        );
        assert!(
            c.iter()
                .any(|s| s.contains("name=_acme-challenge.sub.example.com"))
        );
        assert!(c.iter().any(|s| s == "POST /zones/zone/dns_records"));
    }
}
