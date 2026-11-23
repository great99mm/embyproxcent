# emby-proxy

Linux 单文件 Emby HTTPS 反向代理。播放器只需连接部署机的 `https://域名:2083`。代理在服务端跟随播放重定向，将 PlaybackInfo、HLS 和 DASH 中的后端地址改写为本站播放链接。视频、字幕和 WebSocket 数据流按需转发。

## 快速启动

```sh
cargo build --release --locked
./target/release/emby-proxy init -c config.toml
```

编辑 `config.toml`，将 `tls.domains` 改为自己的域名，将 `sites[].upstream` 指向 Emby。域名的 A 或 AAAA 记录应能将客户端导向部署机。把对应 Cloudflare 区域的 API Token 写入 `tls.api_token`，或通过服务进程的 `CF_API_TOKEN` 或 `CLOUDFLARE_API_TOKEN` 环境变量提供。Token 需要读取区域和编辑 DNS 记录的权限。

```sh
./target/release/emby-proxy check -c config.toml
./target/release/emby-proxy run -c config.toml
```

也可以直接运行 `emby-proxy -c config.toml`。默认监听 `0.0.0.0:2083`，配置校验拒绝监听 80、443。首次签发需要出站 HTTPS 访问 ACME、Cloudflare API 和 DoH 服务。程序逐级查找区域，创建 DNS-01 TXT，优先查询 Cloudflare DoH，未命中或失败时查询 Google DoH，确认传播后通知 CA 验证，随后按记录 ID 清理。删除重试耗尽会记录警告，并保留 CA 验证结果。运行时每小时复查，剩余有效期进入默认 30 天窗口即续期，新连接自动使用新证书。

```sh
emby-proxy cert status -c config.toml
emby-proxy cert renew -c config.toml
emby-proxy cert renew -c config.toml --force
```

手工证书可用以下配置。设置 `domains` 时会同时检查 SAN 覆盖。相对文件路径均以配置文件目录为基准。

```toml
[tls]
mode = "manual"
domains = ["media.example.com"]
fullchain = "cert/fullchain.pem"
privkey = "cert/privkey.pem"

[[sites]]
upstream = "http://127.0.0.1:8096"
```

## 多站点

每个站点使用一个 `[[sites]]`。省略 `host` 和 `path_prefix` 即为兜底站点。域名匹配优先，其次选择最长的完整路径前缀。转发时去掉入口前缀，签发播放链接时加回前缀。多个域名可共享 `tls.domains = ["*.example.com"]` 和同一监听端口。

```toml
[[sites]]
host = "home.example.com"
upstream = "http://127.0.0.1:8096"

[[sites]]
host = "home.example.com"
path_prefix = "/cinema"
upstream = "http://192.168.1.20:8096"
```

## 播放和资源边界

- 普通 Emby 请求按原方法转发。播放重定向链最多跟随 10 跳，取得最终响应头的总预算为 30 秒。跨源请求按白名单传递头部，支持 Range 和 206。HTTP/1.1 Upgrade 用于 WebSocket，常规 HTTPS 支持 HTTP/1.1 和 HTTP/2。
- 动态目标通过与目标主机名绑定的 DNS 解析器连接。默认拦截私网、回环、链路本地、保留地址、本机接口和代理域名。显式上游可以在内网。若源站使用自签证书，可在对应 `[[sites]]` 设置 `insecure_tls = true`。此选项仅为该站点显式上游关闭 TLS 证书校验，外部媒体连接仍校验证书。确需代理其他受信内网媒体源时可以设置 `server.allow_private_targets = true`。
- 外部媒体和需要专用请求头的播放链接携带 AES-256-GCM 密封的站点、目标、到期时间、类型和必要头部。新增分片链接不会增加常驻令牌表。链接有效期为 24 小时。请保留 `data/capability.key`，或在多个实例上配置同一个 Base64 编码的 32 字节 `server.capability_key`。支持 `/emby/_ep/d/` 和 `/jellyfin/_ep/d/`。
- 同源相对播放和字幕地址支持播放器追加 `StartTimeTicks`、`api_key` 等参数。使用路径前缀时，同源跳转和 Cookie 的 Path 同步映射到公网入口。
- HLS 保留换行，展开变量并移除 DEFINE 声明，重写子清单、分片、密钥及 URI 属性。清单能力最多嵌套 3 层。DASH 将继承的分片地址落实到 Representation。同层出现多个候选 BaseURL 时采用第一个。Bandwidth 支持固定格式化，动态参数支持 d、i、u、o、x、X 及零填充宽度，兑换时按进制和最小宽度校验。
- 结构化响应默认限制为 8 MiB，同时最多解析 8 份。gzip 解压和改写输出同样受限。超限返回 502。相对播放路径学习表最多保存 4096 项，有效期一小时。常规媒体响应按流转发。
- 自动签发的证书对位于 `data/certs/{fullchain.pem,privkey.pem}`，证书、密钥和 ACME 账号文件权限为 0600。更换证书对通过原子切换目录链接完成。
- `log.level` 默认为 `info`，支持 `error`、`warn`、`info`、`debug`、`trace`。默认日志文件为 `logs/proxy.log`，最多四个编号归档。每份最多 10 MiB，总量最多 50 MiB。调低配额后，下一次启动会检查并裁剪已有日志。

## systemd

```sh
sudo ./target/release/emby-proxy service install -c /etc/emby-proxy/config.toml
# 编辑自动生成的配置，填写域名、凭据和上游后启动
sudo systemctl start emby-proxy
emby-proxy service status
sudo emby-proxy service uninstall
```

安装会将当前二进制复制到 `/usr/local/bin/emby-proxy`，建立配置、数据、日志目录，写入 unit 并执行 `daemon-reload` 和 `enable`。unit 的文件描述符上限为 65536。运行中的代理收到 SIGTERM 或 SIGINT 时停止接收连接，给在途 HTTP 请求最多 30 秒完成。已有可用配置时可直接加 `--start`。可用 `--bin`、`--name` 和 `--user` 指定路径、服务名和已有系统账户。指定账户须能读取配置和手工证书。systemd 服务的环境变量可通过 unit drop-in 设置。

卸载默认停止、禁用并移除 unit。`--purge` 额外移除安装器登记的二进制副本与新建配置，保留证书、数据和日志。

## 验证

```sh
cargo test --locked
cargo clippy --all-targets -- -D warnings
cargo build --release --locked
ldd target/release/emby-proxy
```

集成测试使用 rcgen 生成本地证书，通过真实 HTTPS 访问代理、模拟 Emby 和独立媒体源。DNS 测试使用本地 Cloudflare API 和 DoH 模拟服务。

