# EmbyProxCent（emby-proxy）

基于 **Cloudflare Workers + D1（边缘控制面与调度网关）** 与 **Rust 单文件 HTTPS 推流反代机（分布式数据面）** 的 Emby 反代与智能调度平台，适配 Cloudflare 免费版（无需额外开通 CF Pages），同时保留原有 Rust 单机独立反代模式。

---

## 一键部署到 Cloudflare（推荐，免本地环境）

本系统采用「**面板 Worker + 网关 Worker 共享同一个 D1 数据库**」架构，既能用 Workers Static Assets 免费托管 React 管理面板（静态资源不扣每天 10 万次免费额度），又能彻底避免面板首页与 Emby 网页端首页的路径冲突。

> **一键部署前注意**：请确保你的 GitHub 仓库为 **Public（公开）**，或在 Cloudflare 授权 GitHub 时勾选了本私有仓库权限。

### 准备工作（只需 1 分钟）

1. **一个已托管在 Cloudflare DNS 的域名**（免费版 Universal SSL 仅覆盖一级子域名 `*.你的域名.com`，因此面板和各个 Emby 源站都请使用一级子域名，如 `panel.example.com`、`emby1.example.com`）。
2. **提前生成一个 32 字节标准 Base64 主密钥 `MASTER_KEY`**（下面两个 Worker **必须填完全相同的值**）：
   - Linux / macOS 终端：`openssl rand -base64 32`
   - Windows PowerShell：`[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }) -as [byte[]])`
   - 浏览器控制台（按 F12）：`btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))`
3. **准备一个初始面板登录密码 `ADMIN_BOOTSTRAP_PASSWORD`**（至少 8 位，部署登录后可在面板内修改）。

---

### 第一步：一键部署管理面板与主控（`emby-panel`）

点击下方按钮，Cloudflare 会自动拉取代码、构建 React 静态面板、自动创建名为 `emby-proxy` 的 D1 数据库并执行建表迁移：

[![Deploy Panel to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/great99mm/embyproxcent)

**在跳转后的 Cloudflare 页面按提示操作**：

1. 连接并授权你的 GitHub 账号（如尚未授权），Cloudflare 会在你的账号下复制部署仓库。
2. 在环境变量 / Secrets 填写框中填入：
   - `MASTER_KEY`：粘贴准备好的 32 字节 Base64 主密钥
   - `ADMIN_BOOTSTRAP_PASSWORD`：填写你的首次登录管理员密码（至少 8 位）
3. 确认构建命令与部署命令（Cloudflare 会自动读取根目录 `package.json` 预填，无需改动），点击 **Create and Deploy** 等待构建完成。
4. 部署成功后，进入 Cloudflare 控制台 -> **Workers & Pages** -> `emby-panel` -> **Settings** -> **Domains & Routes** -> **Add** -> 选择 **Custom domain**，绑定你的面板一级子域名（例如 `panel.你的域名.com`）。

---

### 第二步：一键部署 Emby 代理与智能调度网关（`emby-gateway`）

点击下方按钮部署负责 Emby 子域名反代、地区调度、图片边缘缓存与防盗链的网关 Worker：

[![Deploy Gateway to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/great99mm/embyproxcent/tree/main/worker)

**在跳转后的 Cloudflare 页面及部署后按提示操作**：

1. 在 Secrets 填写框中填入与第一步**完全一致的 `MASTER_KEY`**，点击 **Create and Deploy**。
2. **【关键一步：共享同一个 D1 数据库】** 部署完成后，进入 Cloudflare 控制台 -> **Workers & Pages** -> `emby-gateway` -> **Settings** -> **Bindings**：
   - 找到 D1 数据库绑定 `DB`，点击编辑，将其指向**第一步 `emby-panel` 创建的同一个 D1 数据库**（如果一键部署时多建了一个空的 D1 数据库，把 `emby-gateway` 的 `DB` 切到 `emby-panel` 正在使用的那个，再把多余的空库删掉即可）。
3. **绑定 Emby 源站子域名**：进入 `emby-gateway` -> **Settings** -> **Domains & Routes** -> **Add** -> **Custom domain**，为每个要反代的 Emby 源站添加一个一级子域名（例如 `emby1.你的域名.com`、`emby2.你的域名.com`）。

---

### 第三步：登录面板并接入源站 / 反代推流机

1. 浏览器打开 `https://panel.你的域名.com`，使用第一步设置的密码登录。
2. **添加 Emby 源站**：进入「Emby 源站」-> 新增源站，填入上面在 `emby-gateway` 绑定的子域名（如 `emby1.你的域名.com`）和真实上游地址，保存并点击「连通性测试」确认正常。
   - *此时即使还没添加 VPS 推流机，系统默认也会由 `emby-gateway` 进行零拷贝兜底推流，Emby 客户端已可直接连接 `https://emby1.你的域名.com` 使用。*
3. **接入 VPS 反代推流机（推荐，大流量不占 CF 额度）**：
   - 在面板进入「反代推流机」-> 新增推流机，填写节点名称、节点公网地址（如 `https://node-hk1.你的域名.com:2083`）、月流量配额与熔断阈值。
   - 创建后会一次性展示该节点的专属密钥、自动生成的托管模式 `config.toml` 以及一键安装启动命令；在 VPS 上准备好 `emby-proxy` 二进制并配置 `CF_API_TOKEN`（用于自动签发 HTTPS 证书）后，直接执行面板给出的安装命令即可上线并自动向主控上报心跳与流量。
4. **配置地区预设调度**：进入「地区调度」新增规则（支持国家码如 `CN`、`HK,TW,MO`、通配符 `*` 以及中国电信/联通/移动 ASN 快捷选择），用页面内置的「调度模拟器」即可实时验证命中结果与耗尽降级路径。

---

## 核心功能与架构概览

仓库采用单仓三模块结构：

- **根目录 (`src/`)**：Rust `emby-proxy` 推流反代程序，支持 `standalone`（单机模式）与 `managed`（受控推流机模式：一机一密零直连门禁、AES-256-GCM 能力令牌验签、302 跟随与 HLS/DASH 续签、精确字节流量计量与 HMAC 幂等心跳上报）。
- **`worker/`**：Cloudflare 双 Worker 后端（共用同一个 D1 数据库与 `MASTER_KEY`）：
  - **面板 Worker (`wrangler.toml` / `worker/wrangler.panel.toml.example`)**：通过 Workers Static Assets 免费托管 `web/dist` 静态管理面板，同源提供 `/panel/api/v1/*` 管理接口、`/control/v1/heartbeat` 推流机心跳接收与 Cron 定时巡检/周期配额重置。
  - **网关 Worker (`worker/wrangler.toml` / `worker/wrangler.gateway.toml.example`)**：按独立一级子域名路由各 Emby 源站，提供 `request.cf` 地区/运营商预设调度、流量耗尽自动切换与全节点耗尽默认 Workers 零拷贝兜底、四层防盗链、跨用户共享的图片边缘缓存加速，以及真实播放/设备/访问批量聚合统计。
- **`web/`**：React 19 + TypeScript + Vite + Tailwind CSS 静态管理面板（总览大屏、源站管理、推流机管理与一键配置生成、地区预设调度与模拟器、播放热力图与设备分析、防盗链与备份恢复）。

---

## 命令行手动部署到 Cloudflare（进阶）

如果你更习惯本地通过 Wrangler CLI 部署，也可按以下步骤执行：

```sh
# 1. 构建前端静态资源并安装依赖
npm run build

# 2. 创建共享 D1 数据库（记录输出的 database_id）
./worker/node_modules/.bin/wrangler d1 create emby-proxy

# 3. 准备两份正式配置文件，把 database_id 与 custom_domain 改成你的值
cp worker/wrangler.panel.toml.example worker/wrangler.panel.toml
cp worker/wrangler.gateway.toml.example worker/wrangler.gateway.toml

# 4. 执行 D1 建表迁移并写入一致的 MASTER_KEY 与初始管理员密码
cd worker
npx wrangler d1 migrations apply emby-proxy --remote -c wrangler.panel.toml
npx wrangler secret put MASTER_KEY -c wrangler.panel.toml
npx wrangler secret put ADMIN_BOOTSTRAP_PASSWORD -c wrangler.panel.toml
npx wrangler secret put MASTER_KEY -c wrangler.gateway.toml

# 5. 发布面板 Worker 与网关 Worker
npx wrangler deploy -c wrangler.panel.toml
npx wrangler deploy -c wrangler.gateway.toml
```

---

## 单机模式快速启动（Standalone）

播放器只需连接部署机的 `https://域名:2083`。代理在服务端跟随播放重定向，将 PlaybackInfo、HLS 和 DASH 中的后端地址改写为本站播放链接。视频、字幕和 WebSocket 数据流按需转发。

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

- PlaybackInfo 兼容 Emby 4.9 或 Cloudflare 返回的 `text/plain; charset=utf-8` 和缺失 Content-Type 的响应。代理支持先解压 gzip 再识别 JSON 对象，普通文本保持原样。双栈监听时，上游的 `X-Forwarded-For` 和 `X-Real-IP` 使用规范化的客户端地址。
- 普通 Emby 请求按原方法转发。播放重定向链最多跟随 10 跳，取得最终响应头的总预算为 30 秒。跨源请求按白名单传递头部，支持 Range 和 206。HTTP/1.1 Upgrade 用于 WebSocket，常规 HTTPS 支持 HTTP/1.1 和 HTTP/2。
- 动态目标通过与目标主机名绑定的 DNS 解析器连接。默认拦截私网、回环、链路本地、保留地址、本机接口和代理域名。显式上游可以在内网。若源站使用自签证书，可在对应 `[[sites]]` 设置 `insecure_tls = true`。此选项仅为该站点显式上游关闭 TLS 证书校验，外部媒体连接仍校验证书。确需代理其他受信内网媒体源时可以设置 `server.allow_private_targets = true`。
- 外部媒体和需要专用请求头的播放链接携带 AES-256-GCM 密封的站点、目标、到期时间、类型和必要头部。新增分片链接不会增加常驻令牌表。链接有效期为 24 小时。请保留 `data/capability.key`，或在多个实例上配置同一个 Base64 编码的 32 字节 `server.capability_key`。支持 `/emby/_ep/d/` 和 `/jellyfin/_ep/d/`。
- 同源相对播放和字幕地址支持播放器追加 `StartTimeTicks`、`api_key` 等参数。使用路径前缀时，同源跳转和 Cookie 的 Path 同步映射到公网入口。
- HLS 保留换行，展开变量并移除 DEFINE 声明，重写子清单、分片、密钥及 URI 属性。清单能力最多嵌套 3 层。DASH 将继承的分片地址落实到 Representation。同层出现多个候选 BaseURL 时采用第一个。Bandwidth 支持固定格式化，动态参数支持 d、i、u、o、x、X 及零填充宽度，兑换时按进制和最小宽度校验。
- 结构化响应默认限制为 8 MiB，同时最多解析 8 份。gzip 解压和改写输出同样受限。超限返回 502。相对播放路径学习表最多保存 4096 项，有效期一小时。常规媒体响应按流转发。
- 自动签发的证书对位于 `data/certs/{fullchain.pem,privkey.pem}`，证书、密钥和 ACME 账号文件权限为 0600。更换证书对通过原子切换目录链接完成。
- `log.level` 默认为 `info`，支持 `error`、`warn`、`info`、`debug`、`trace`。默认日志文件为 `logs/proxy.log`，最多四个编号归档。每份最多 10 MiB，总量最多 50 MiB。调低配额后，下一次启动会检查并裁剪已有日志。

## 安装为系统服务

以 root 执行安装。服务管理命令优先识别运行中的 systemd，其次识别 OpenRC。Alpine x86_64 可直接使用 `target/x86_64-unknown-linux-musl/release/emby-proxy` 静态文件。以下示例假定当前目录已有对应架构的二进制。

```sh
./emby-proxy service install -c /etc/emby-proxy/config.toml
# 编辑配置，填写源站、域名和 TLS 凭据
/usr/local/bin/emby-proxy check -c /etc/emby-proxy/config.toml
```

在 Alpine 上用 `rc-service emby-proxy start` 启动，在 Debian 或 Ubuntu 上用 `systemctl start emby-proxy`。已有可用配置时可在安装命令后加 `--start`。两者均可用 `emby-proxy service status` 查看状态。

- 安装器复制二进制到 `/usr/local/bin/emby-proxy`，建立配置、数据和日志目录，保留已有配置。可用 `--bin`、`--name` 和 `--user` 指定路径、服务名和已有系统账户。服务账户须能读取配置和手工证书。
- OpenRC 使用 `/etc/init.d/<name>` 和 default 运行级别，启动前执行配置校验，由 supervise-daemon 监督进程，退出后间隔 5 秒重启。可在 `/etc/conf.d/<name>` 导出服务所需的环境变量。
- systemd 使用 `/etc/systemd/system/<name>.service`，安装时执行 daemon-reload 和 enable。服务环境变量可通过 unit drop-in 设置。
- 两种管理器均设置 65536 的文件描述符上限，程序按 `[log]` 配置写入有界轮转文件。运行中收到 SIGTERM 或 SIGINT 时停止接收连接，给在途 HTTP 请求最多 30 秒完成。

`emby-proxy service uninstall` 会停止服务，移除开机启动项及生成的服务文件。`--purge` 额外清理安装清单登记的二进制和配置文件，保留证书、数据和日志。

## 验证

```sh
cargo test --locked
cargo clippy --all-targets -- -D warnings
cargo build --release --locked
ldd target/release/emby-proxy
```

集成测试使用 rcgen 生成本地证书，通过真实 HTTPS 访问代理、模拟 Emby 和独立媒体源。DNS 测试使用本地 Cloudflare API 和 DoH 模拟服务。

