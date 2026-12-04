# Emby Proxy Center (EmbyProxCent)

**让所有 Emby 客户端只填一个永久域名，后台自由调度多台 VPS 推流机，实现三网分流、流量池接力熔断与 Cloudflare 自动兜底。**

- **客户端永远只配一个地址**：无需在 Hills、Infuse 等客户端维护一堆线路，后台换机、切线、扩容，家人和用户全程无感。
- **控制面与推流彻底分离**：登录、首页与海报走稳定的 Cloudflare 边缘网络（单台 VPS 挂掉也不会首页变红）；真正的大流量视频由 VPS 推流机直连 Emby 源站拉取，不经 Cloudflare、不占免费额度。
- **三网优化与防梯子烧流量**：按国家、地区与运营商 ASN 自动匹配线路（如电信 CN2、联通 9929、移动快乐鸡）；用户挂梯子或位于海外时可定向分流至海外节点（或结合源站节点池与 Workers 兜底），避免浪费贵价优化机流量。
- **流量池自动接力 + CF 终极兜底**：单机支持月/日双维度配额与自动熔断，达到阈值或离线自动切下一台；全部节点耗尽时可自动切换为 Cloudflare Workers 兜底推流。
- **开箱即用，零成本上手**：控制面板与调度网关适配 Cloudflare 免费版（无需额外开通 CF Pages），VPS 推流机为轻量级 Rust 单文件静态程序，提供交互式一键脚本 `epc-node`。

---

## 为什么做这个项目？

如果你给家人或朋友搭过 Emby 反代，大概率踩过这些坑：

1. **客户端要填一堆线路，家人根本不会切**
   `de.example.com` 给联通、`fr.example.com` 给移动……一旦某条线路卡顿或某个 IP 被封，就得一个个通知大家去客户端里切换域名，家里长辈往往根本搞不懂怎么改。
2. **单机反代一挂全红**
   如果把登录、海报、API 和视频推流全部放在一台 VPS 上，只要这台机器重启、停机或 IP 异常，客户端整个首页直接变红打不开。
3. **多台小鸡没法自动接力**
   手上有 3 台 9929 小鸡（比如分别有 100G、200G、300G 流量），靠手动切 DNS 既麻烦又不及时，稍不注意就超流量停机。
4. **挂着梯子看片，白白浪费好线路**
   用户忘了关代理软件，明明出口已经在海外，流量还是走到了花高价买的香港/CN2/9929 优化机上。

**Emby Proxy Center 的初衷很简单**：把复杂的线路运维全部收进后台面板。客户端从始至终只需要填一个固定域名，背后是 1 台机还是 10 台机、哪台流量满了、哪台被墙了、给谁切哪条线，都在面板里自动或手动完成。

---

## 它是怎么工作的？

本系统采用 **「Cloudflare 边缘控制面 + 分布式 VPS 推流数据面」** 架构，两个层面各司其职：

```mermaid
flowchart LR
    Client["Emby 客户端（仅填单一域名 emby.example.com）"]
    CF["Cloudflare Workers 网关（登录 / 首页 / 海报缓存 / 调度）"]
    Origin["Emby 源站"]
    Node1["VPS 推流机 A（如电信 CN2）"]
    Node2["VPS 推流机 B（如联通 9929）"]
    Node3["VPS 推流机 C（如移动优化）"]

    Client -->|"1. 登录 / 浏览 / 海报 API"| CF
    CF -->|"轻量 API 与海报回源（边缘缓存）"| Origin
    Client -->|"2. 点击播放（PlaybackInfo）"| CF
    CF -.->|"3. 按地区 / ASN / 剩余流量选机并签发加密链接"| Client
    Client ==>|"4. 播放器直连选中的推流机拉流"| Node1
    Client -.->|"故障或熔断时无缝切换"| Node2
    Client -.->|"按运营商自动分流"| Node3
    Node1 ==>|"5. 推流机直连回源拉取视频（不经过 CF）"| Origin
    CF -.->|"仅在所有推流机离线或耗尽时兜底推流"| Origin
```

### 三步看懂一次播放的真实路径

1. **平时浏览走 Cloudflare**：打开客户端、登录、刷海报墙和媒体库列表时，请求由 Cloudflare Workers 转发回源，并对海报图片做边缘缓存（默认缓存 1 天）。哪怕所有 VPS 推流机此刻全部关机，Emby 首页依然秒开不掉线。
2. **点击播放时智能选机**：当客户端请求播放（`PlaybackInfo` 或直链）时，网关实时读取访客的国家、地区、运营商 ASN，结合你的调度规则、各节点心跳状态和剩余月/日配额，选出最优推流机，将返回给播放器的视频流地址改写为该推流机的专属加密链接。
3. **大流量视频由 VPS 直连源站推送**：播放器拿到改写后的地址后，直接向选中的 VPS 推流机拉取视频流；推流机校验加密令牌后，**直接连接 Emby 源站拉取视频（自动跟随 302 与改写 HLS/DASH）并推送给播放器**，大流量全程不走 Cloudflare。

### 常见误解说明

| 常见问题 | 真实机制 |
| :--- | :--- |
| 是不是“推流机再去反代 Cloudflare”？ | **不是。** 推流机收到合法加密令牌后直接回源 Emby 源站（或源站 302 指向的真实媒体直链），大流量不经过 CF。 |
| 这是端口转发（如 realm / nftables）吗？ | **不是。** 本质是应用层 `PlaybackInfo` / 播放链路的动态调度与受控反代，一台推流机可同时承接多个 Emby 源站的推流，且不暴露源站地址。 |
| 为什么不让一台 VPS 把首页和推流全包了？ | 单台 VPS 既承载首页又推流，一旦这台机掉线或 IP 异常，整个入口就挂了；且无法把 10 台机器聚合成同一个入口域名做弹性调度。 |
| 如果所有推流机都挂了或流量用完了怎么办？ | 网关支持自动切换为 **Cloudflare Workers 零拷贝兜底推流**（也可按源站设为拒绝），尽量保证不断流。 |

---

## 典型玩法与核心能力

- **三网分流 + 挂梯子省流量**
  支持按国家码（如 `CN`、`HK,TW,MO`、通配符 `*`）、省份地区、大洲与运营商 ASN（内置电信 `4134`、联通 `4837`、移动 `9808` 快捷选项）精准分流。例如国内三网分别指派对应的优化线路，海外流量或误开梯子的请求可定向分流至海外大流量节点（或配合源站节点池限制与 Workers 兜底），避免消耗贵价线路。
- **多机流量池与双维度自动熔断**
  每个推流机可配置**月流量配额 + 日流量配额**、账单重置日、计费口径（仅出站 / 仅入站 / 双向合计 / 取较大值）、预警比例与熔断比例（默认 95%）。同线路放多台机器，按优先级、权重、剩余配额或最低延迟自动调度；某台触发熔断或心跳超时，后续播放自动切往池内下一台机器。
- **调度模拟器（所见即所得）**
  面板内置「调度模拟器」，输入目标源站、国家码、地区和 ASN 即可实时演练命中规则、候选节点状态与耗尽后的降级路径，无需等真实用户踩坑。
- **多 Emby 源站独立管控**
  一套面板统一反代多个 Emby 源站，每个源站分配独立一级子域名，支持单独配置可用推流机池、海报缓存 TTL、防盗链策略与 Workers 兜底开关。
- **可视化监控与真实播放分析**
  提供双端（推流机集群 vs CF Workers）流量与请求趋势、图片边缘缓存命中率、7 天 × 24 小时播放热力图、真实观影会话与客户端设备分布统计。
- **四层防盗链与零直连门禁**
  推流机采用“一机一密”托管模式，仅放行带有有效 AES-256-GCM 能力令牌的请求（拒绝直接访问或扫描）；支持 IP/网段绑定（默认子网级绑定，兼容家庭 IPv4/IPv6 双栈波动）、UA 校验、Referer/Origin 白名单、国家与 IP 黑白名单，以及零停机密钥轮换。
- **在线升级与配置备份**
  管理面板支持在线检查更新与一键触发同步升级；支持导出与恢复完整站点、规则和系统配置。

---

## 快速开始：部署到 Cloudflare（推荐，免本地环境）

本系统采用「**面板 Worker (`emby-panel`) + 网关 Worker (`emby-gateway`) 共享同一个 D1 数据库**」架构：

- 面板 Worker 通过 Workers Static Assets 免费托管 React 管理界面（静态资源不消耗每天 10 万次免费请求额度），同时接收推流机心跳和执行定时配额巡检。
- 网关 Worker 专注处理所有 Emby 子域名的反代、缓存与推流调度，与面板路径完全隔离、互不冲突。

> **一键部署前注意**：请确保你的 GitHub 仓库为 **Public（公开）**，或在 Cloudflare 授权 GitHub 时已勾选本仓库权限。

### 准备工作（1 分钟）

1. **一个托管在 Cloudflare DNS 的域名**
   Cloudflare 免费版 Universal SSL 仅覆盖一级子域名（`*.example.com`），因此管理面板和每个 Emby 源站都请使用一级子域名（例如 `panel.example.com`、`emby1.example.com`）。
2. **生成一个 32 字节标准 Base64 主密钥 `MASTER_KEY`**（下面两个 Worker **必须填完全相同的值**）：
   - Linux / macOS：`openssl rand -base64 32`
   - Windows PowerShell：`[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }) -as [byte[]])`
   - 浏览器控制台（按 F12）：`btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))`
3. **准备一个面板初始管理员密码 `ADMIN_BOOTSTRAP_PASSWORD`**（至少 8 位，登录后可在面板内修改）。

---

### 第一步：一键部署管理面板与主控（`emby-panel`）

点击下方按钮，Cloudflare 会自动构建 React 前端、创建名为 `emby-proxy` 的 D1 数据库并自动建表：

[![Deploy Panel to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/great99mm/embyproxcent)

在跳转后的 Cloudflare 页面按提示操作：

1. 授权 GitHub 账号后，在环境变量 / Secrets 中填入：
   - `MASTER_KEY`：粘贴准备好的 32 字节 Base64 主密钥
   - `ADMIN_BOOTSTRAP_PASSWORD`：设置首次登录密码（至少 8 位）
2. 保持默认构建与部署命令不变，点击 **Create and Deploy** 等待部署完成。
3. 进入 Cloudflare 控制台 -> **Workers & Pages** -> `emby-panel` -> **Settings** -> **Domains & Routes** -> **Add** -> 选择 **Custom domain**，绑定面板一级子域名（例如 `panel.example.com`）。

---

### 第二步：一键部署 Emby 调度网关（`emby-gateway`）

点击下方按钮部署 Emby 代理与智能调度网关：

[![Deploy Gateway to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/great99mm/embyproxcent/tree/main/worker)

按提示操作：

1. 在 Secrets 中填入与第一步**完全一致的 `MASTER_KEY`**，点击 **Create and Deploy**。
2. **【关键】共享同一个 D1 数据库**：部署完成后，进入 `emby-gateway` -> **Settings** -> **Bindings**，编辑 D1 绑定 `DB`，将其指向 **第一步 `emby-panel` 正在使用的同一个 `emby-proxy` 数据库**（如自动多建了空库，切过去后可删掉多余的空库）。
3. **绑定 Emby 源站子域名**：进入 `emby-gateway` -> **Settings** -> **Domains & Routes** -> **Add** -> **Custom domain**，为每个要反代的 Emby 源站添加一个一级子域名（例如 `emby1.example.com`）。

---

### 第三步：登录面板、接入源站与 VPS 推流机

1. **添加 Emby 源站**
   打开 `https://panel.example.com` 登录面板，进入 **「Emby 源站」-> 新增源站**，填入刚在网关绑定的子域名（如 `emby1.example.com`）和真实上游地址，保存后点击「连通性测试」确认连通。
   *此时即使还没接入任何 VPS 推流机，客户端也已可直接连接 `https://emby1.example.com`，由 Workers 默认兜底推流。*
2. **一键接入 VPS 反代推流机（推荐）**
   - 先把推流机域名（如 `node-hk1.example.com`）的 A / AAAA 记录解析到你的 VPS 公网 IP（**不要开启 Cloudflare 小云朵代理，保持灰云直连**）。
   - 在面板进入 **「反代推流机」-> 新增推流机**，填写节点名称、公网 HTTPS 地址（如 `https://node-hk1.example.com:2083`）、月/日流量配额、熔断阈值与权重。
   - 创建后会展示该节点的**一键交互式安装命令**；在 VPS 上以 `root` 身份直接粘贴执行即可：
     - 自动识别 `x86_64` / `aarch64` 架构并从 GitHub Releases 下载预编译静态二进制；
     - 自动引导签发 HTTPS 证书（80 端口空闲时优先自动 HTTP-01 签发，占用时支持 Cloudflare / DNSPod / 阿里云等主流 DNS API 或手动 DNS TXT 认证）；
     - 自动写入配置、安装为 systemd / OpenRC 系统服务并上线汇报心跳。
   - 后续在 VPS 终端随时输入 `epc-node` 即可呼出管理菜单，进行证书续签、一键升级二进制、密钥轮换、查看实时日志等运维操作。
3. **配置地区与运营商调度规则**
   进入 **「地区调度」** 新增规则（可指定全局或单个源站生效），搭配页面底部的 **「调度模拟器」** 实时验证命中效果与熔断降级路径。

---

## 进阶：命令行手动部署到 Cloudflare

如果你习惯在本地使用 Wrangler CLI 部署，可执行以下步骤：

```sh
# 1. 安装依赖并构建管理面板静态资源
npm run build

# 2. 创建共享 D1 数据库（记下输出的 database_id）
./worker/node_modules/.bin/wrangler d1 create emby-proxy

# 3. 复制配置模板，填入你的 database_id 与 custom_domain
cp worker/wrangler.panel.toml.example worker/wrangler.panel.toml
cp worker/wrangler.gateway.toml.example worker/wrangler.gateway.toml

# 4. 执行 D1 建表迁移，并写入一致的 MASTER_KEY 与初始密码
cd worker
npx wrangler d1 migrations apply emby-proxy --remote -c wrangler.panel.toml
npx wrangler secret put MASTER_KEY -c wrangler.panel.toml
npx wrangler secret put ADMIN_BOOTSTRAP_PASSWORD -c wrangler.panel.toml
npx wrangler secret put MASTER_KEY -c wrangler.gateway.toml

# 5. 分别部署面板 Worker 与网关 Worker
npx wrangler deploy -c wrangler.panel.toml
npx wrangler deploy -c wrangler.gateway.toml
```

---

## 进阶：Rust 单机独立反代模式（Standalone）

如果你暂时不需要 Cloudflare 控制面板与多机调度，只需要一台开箱即用、支持自动 HTTPS 证书与 302 / HLS / DASH 改写的轻量级 Emby 反代机，可以直接使用本仓库的 Rust 二进制以独立模式运行。

### 编译与快速启动

```sh
cargo build --release --locked
./target/release/emby-proxy init -c config.toml
```

编辑 `config.toml`，将 `tls.domains` 改为你的域名、将 `sites[].upstream` 指向 Emby 地址。域名 A / AAAA 记录指向部署机后，通过 `tls.api_token` 或环境变量 `CF_API_TOKEN` / `CLOUDFLARE_API_TOKEN` 提供具备区域读取和 DNS 编辑权限的 Cloudflare Token，然后校验并启动：

```sh
./target/release/emby-proxy check -c config.toml
./target/release/emby-proxy run -c config.toml
```

- 默认监听 `0.0.0.0:2083`（为安全起见配置校验拒绝直接监听 80 / 443），客户端直接连接 `https://你的域名:2083`。
- 自动证书基于 DNS-01 签发并保存在 `data/certs/{fullchain.pem,privkey.pem}`（权限 `0600`），运行时每小时复查，进入默认 30 天到期窗口自动无感续期。支持 `emby-proxy cert status` 与 `emby-proxy cert renew [--force]`。

如需使用手工证书（支持检查 SAN 覆盖，相对路径以配置文件目录为基准）：

```toml
[tls]
mode = "manual"
domains = ["media.example.com"]
fullchain = "cert/fullchain.pem"
privkey = "cert/privkey.pem"

[[sites]]
upstream = "http://127.0.0.1:8096"
```

### 多站点配置（Standalone）

每个站点对应一个 `[[sites]]`，省略 `host` 和 `path_prefix` 即为兜底站点。优先匹配域名，其次选择最长的完整路径前缀；多个域名可共享泛域名证书（`tls.domains = ["*.example.com"]`）与同一监听端口：

```toml
[[sites]]
host = "home.example.com"
upstream = "http://127.0.0.1:8096"

[[sites]]
host = "home.example.com"
path_prefix = "/cinema"
upstream = "http://192.168.1.20:8096"
```

### 注册为系统服务

以 `root` 执行（自动识别 systemd 与 OpenRC，Alpine x86_64 可直接使用 `x86_64-unknown-linux-musl` 静态产物）：

```sh
./emby-proxy service install -c /etc/emby-proxy/config.toml
/usr/local/bin/emby-proxy check -c /etc/emby-proxy/config.toml
```

- 启动与状态：Debian / Ubuntu 使用 `systemctl start emby-proxy`，Alpine 使用 `rc-service emby-proxy start`；均可使用 `emby-proxy service status` 查看状态（已有可用配置时安装阶段可直接加 `--start`）。
- 卸载：`emby-proxy service uninstall`（加 `--purge` 同步清理二进制和配置，保留证书、数据和日志）。

---

## 技术架构与运行边界

### 仓库目录结构

- **`src/`**：Rust `emby-proxy` 核心反代程序，同时支持 `managed`（受控推流机模式：零直连门禁、AES-256-GCM 令牌验签、精确字节计量与 HMAC 幂等心跳上报）和 `standalone`（单机模式）。
- **`worker/`**：Cloudflare 双 Worker 后端（`panel-entry.ts` 控制面板与主控、`gateway-entry.ts` 反代与调度网关），共享同一 D1 数据库与 `MASTER_KEY`。
- **`web/`**：React 19 + TypeScript + Vite + Tailwind CSS 管理面板前端。
- **`install.sh`**：推流机交互式安装与 `epc-node` 运维管理脚本。

### 播放改写与安全边界

- **协议与格式兼容**：兼容 Emby 4.9 / Jellyfin 路径前缀与非标准 Content-Type 的 `PlaybackInfo` 响应（支持 gzip 解压后改写）；常规 HTTPS 支持 HTTP/1.1 与 HTTP/2，支持 Range / 206 与 WebSocket Upgrade。
- **重定向与清单处理**：播放重定向最多跟随 10 跳（响应头总预算 30 秒）；HLS 展开变量并重写子清单、分片与密钥（最多 3 层嵌套）；DASH 落实继承的分片地址并校验动态模板参数。
- **SSRF 防护与能力令牌**：动态目标通过绑定主机名的 DNS 解析器连接，默认拦截私网、回环、链路本地、保留地址与本机接口；单机模式如需对自签证书显式上游放行可设 `insecure_tls = true`，确需代理受信内网媒体源可设 `server.allow_private_targets = true`。跨源播放链接以 AES-256-GCM 密封，默认有效 24 小时，无需维护常驻令牌表。
- **资源与日志有界**：结构化响应解析默认上限 8 MiB（并发最多 8 份），超限返回 502；常规媒体流全程流式转发。默认日志为 `logs/proxy.log`，单文件上限 10 MiB、最多 4 个归档、总量上限 50 MiB。

---

## 本地构建与验证

```sh
# Rust 推流机测试、检查与编译
cargo test --locked
cargo clippy --all-targets -- -D warnings
cargo build --release --locked

# 前端面板与 Worker 类型检查 / 构建
npm run build
```
