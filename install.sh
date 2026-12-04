#!/usr/bin/env bash
# EmbyProxCent 推流反代机交互式安装与运维管理脚本
# 支持架构自动识别、80 端口自动 HTTP-01（acme.sh+socat / certbot）、主流 DNS API（CF/DNSPod/阿里云等）及手动 DNS TXT 认证。

set -euo pipefail

DEFAULT_REPO="great99mm/embyproxcent"
CONFIG_DIR="/etc/emby-proxy"
CONFIG_FILE="${CONFIG_DIR}/config.toml"
CERT_DIR="${CONFIG_DIR}/cert"
CERT_FULLCHAIN="${CERT_DIR}/fullchain.pem"
CERT_PRIVKEY="${CERT_DIR}/privkey.pem"
BIN_PATH="/usr/local/bin/emby-proxy"
MENU_BIN="/usr/local/bin/epc-node"
SERVICE_NAME="emby-proxy"
ACME_SH="${HOME}/.acme.sh/acme.sh"

# 终端颜色定义
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[信息]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[成功]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[提示]${NC} $*"; }
log_err()   { echo -e "${RED}[错误]${NC} $*" >&2; }

# 统一从终端读取用户输入，兼容管道执行与直接执行
prompt_input() {
  local prompt_text="$1"
  local default_val="${2:-}"
  local reply=""
  if [ -n "${default_val}" ]; then
    printf "%b [%s]: " "${prompt_text}" "${default_val}" >/dev/tty
  else
    printf "%b: " "${prompt_text}" >/dev/tty
  fi
  IFS= read -r reply </dev/tty || true
  if [ -z "${reply}" ]; then
    reply="${default_val}"
  fi
  printf "%s" "${reply}"
}

prompt_secret() {
  local prompt_text="$1"
  local reply=""
  printf "%b: " "${prompt_text}" >/dev/tty
  IFS= read -rs reply </dev/tty || true
  printf "\n" >/dev/tty
  printf "%s" "${reply}"
}

prompt_pause() {
  printf "\n按回车键继续..." >/dev/tty
  IFS= read -r _ </dev/tty || true
}

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    log_err "请使用 root 权限运行本脚本（例如 sudo bash $0）"
    exit 1
  fi
}

detect_pkg_mgr() {
  if command -v apt-get >/dev/null 2>&1; then
    echo "apt"
  elif command -v apk >/dev/null 2>&1; then
    echo "apk"
  elif command -v dnf >/dev/null 2>&1; then
    echo "dnf"
  elif command -v yum >/dev/null 2>&1; then
    echo "yum"
  else
    echo "unknown"
  fi
}

install_packages() {
  local pkgs=("$@")
  local mgr
  mgr=$(detect_pkg_mgr)
  log_info "安装依赖包: ${pkgs[*]}"
  case "${mgr}" in
    apt)
      DEBIAN_FRONTEND=noninteractive apt-get update -y >/dev/null
      DEBIAN_FRONTEND=noninteractive apt-get install -y "${pkgs[@]}" >/dev/null
      ;;
    apk)
      apk add --no-cache "${pkgs[@]}" >/dev/null
      ;;
    dnf)
      dnf install -y "${pkgs[@]}" >/dev/null
      ;;
    yum)
      yum install -y "${pkgs[@]}" >/dev/null
      ;;
    *)
      log_warn "未识别的包管理器，请确保已手动安装: ${pkgs[*]}"
      ;;
  esac
}

ensure_base_tools() {
  local missing=()
  command -v curl >/dev/null 2>&1 || missing+=(curl)
  command -v openssl >/dev/null 2>&1 || missing+=(openssl)
  if [ "${#missing[@]}" -gt 0 ]; then
    install_packages "${missing[@]}"
  fi
}

detect_arch() {
  local arch
  arch=$(uname -m)
  case "${arch}" in
    x86_64|amd64) echo "x86_64" ;;
    aarch64|arm64) echo "aarch64" ;;
    *)
      log_err "暂不支持当前 CPU 架构: ${arch}（目前提供 x86_64 与 aarch64 静态二进制）"
      exit 1
      ;;
  esac
}

detect_init_system() {
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    echo "systemd"
  elif command -v rc-service >/dev/null 2>&1; then
    echo "openrc"
  else
    echo "unknown"
  fi
}

service_reload_cmd() {
  local init_sys
  init_sys=$(detect_init_system)
  if [ "${init_sys}" = "systemd" ]; then
    echo "systemctl restart ${SERVICE_NAME}"
  elif [ "${init_sys}" = "openrc" ]; then
    echo "rc-service ${SERVICE_NAME} restart"
  else
    echo "true"
  fi
}

service_control() {
  local action="$1"
  local init_sys
  init_sys=$(detect_init_system)
  if [ "${init_sys}" = "systemd" ]; then
    systemctl "${action}" "${SERVICE_NAME}"
  elif [ "${init_sys}" = "openrc" ]; then
    rc-service "${SERVICE_NAME}" "${action}"
  else
    log_warn "未检测到 systemd 或 OpenRC，无法执行服务 ${action}"
    return 1
  fi
}

service_status_short() {
  local init_sys
  init_sys=$(detect_init_system)
  if [ "${init_sys}" = "systemd" ]; then
    if systemctl is-active --quiet "${SERVICE_NAME}" 2>/dev/null; then
      echo -e "${GREEN}运行中${NC} (systemd)"
    elif [ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]; then
      echo -e "${YELLOW}已停止${NC} (systemd)"
    else
      echo -e "${RED}未安装${NC}"
    fi
  elif [ "${init_sys}" = "openrc" ]; then
    if rc-service "${SERVICE_NAME}" status >/dev/null 2>&1; then
      echo -e "${GREEN}运行中${NC} (OpenRC)"
    elif [ -f "/etc/init.d/${SERVICE_NAME}" ]; then
      echo -e "${YELLOW}已停止${NC} (OpenRC)"
    else
      echo -e "${RED}未安装${NC}"
    fi
  else
    echo -e "${YELLOW}未知服务管理器${NC}"
  fi
}

# 将当前脚本安装到 /usr/local/bin/epc-node，方便日后直接运行 epc-node 呼出菜单
install_self_menu() {
  local self_path="${BASH_SOURCE[0]:-$0}"
  if [ -f "${self_path}" ] && [ "$(realpath "${self_path}" 2>/dev/null || echo "${self_path}")" != "${MENU_BIN}" ]; then
    cp "${self_path}" "${MENU_BIN}"
    chmod 755 "${MENU_BIN}"
  fi
}

# 从 GitHub Release 下载对应架构的静态二进制，支持失败时填写加速镜像前缀
download_binary() {
  local repo="${1:-${DEFAULT_REPO}}"
  local arch
  arch=$(detect_arch)
  local url="https://github.com/${repo}/releases/download/node-latest/emby-proxy-linux-${arch}"
  local tmp="/tmp/emby-proxy-download.$$"

  log_info "正在下载推流机静态二进制（${arch}）：${url}"
  if ! curl -fL --progress-bar --connect-timeout 15 "${url}" -o "${tmp}"; then
    log_warn "直连 GitHub 下载失败（可能是网络受限，或仓库尚未完成首次 Release 编译）。"
    local mirror
    mirror=$(prompt_input "可输入 GitHub 加速前缀重试（如 https://ghfast.top/），或留空取消" "")
    if [ -z "${mirror}" ]; then
      rm -f "${tmp}"
      return 1
    fi
    mirror="${mirror%/}/"
    log_info "尝试通过加速地址下载：${mirror}${url}"
    curl -fL --progress-bar --connect-timeout 20 "${mirror}${url}" -o "${tmp}"
  fi

  chmod 755 "${tmp}"
  if ! "${tmp}" --version >/dev/null 2>&1; then
    log_err "下载的文件校验失败，可能不是有效的可执行二进制"
    rm -f "${tmp}"
    return 1
  fi

  mv -f "${tmp}" "${BIN_PATH}"
  log_ok "已安装二进制至 ${BIN_PATH}（$("${BIN_PATH}" --version)）"
}

# 检测 80 端口是否被占用；返回 0 表示已被占用，返回 1 表示空闲可用
port80_occupied() {
  if command -v ss >/dev/null 2>&1; then
    ss -tln 2>/dev/null | awk '{print $4}' | grep -Eq '(^|:)80$'
    return $?
  elif command -v netstat >/dev/null 2>&1; then
    netstat -tln 2>/dev/null | awk '{print $4}' | grep -Eq '(^|:)80$'
    return $?
  elif command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:80 -sTCP:LISTEN -n -P >/dev/null 2>&1
    return $?
  else
    grep -Eq '^[[:space:]]*[0-9]+:[[:space:]]+[0-9A-Fa-f]+:0050[[:space:]]+[0-9A-Fa-f]+:0000[[:space:]]+0A' /proc/net/tcp /proc/net/tcp6 2>/dev/null
    return $?
  fi
}

port80_owner_info() {
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp 2>/dev/null | grep -E '(:80\b|\[::\]:80\b)' | head -n 2 || true
  elif command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:80 -sTCP:LISTEN -n -P 2>/dev/null | head -n 3 || true
  fi
}

# 校验邮箱是否合法且不包含 Let's Encrypt 禁止的占位域名
is_forbidden_or_invalid_email() {
  local e="$1"
  if [[ ! "${e}" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; then
    return 0
  fi
  local dom="${e##*@}"
  dom="${dom,,}"
  if [[ "${dom}" =~ (^|\.)(example\.(com|org|net)|localhost|invalid|test)$ ]]; then
    return 0
  fi
  return 1
}

# 交互获取真实邮箱；直接回车表示留空匿名向 Let's Encrypt 注册，绝不使用占位默认邮箱
prompt_valid_email_or_empty() {
  local reply=""
  while true; do
    reply=$(prompt_input "请输入证书通知邮箱（留空直接回车则无邮箱匿名注册，切勿填 example.com）" "")
    if [ -z "${reply}" ]; then
      printf ""
      return 0
    fi
    if is_forbidden_or_invalid_email "${reply}"; then
      log_warn "邮箱格式无效或使用了被 CA 禁用的占位域名（如 example.com），请重新输入真实邮箱或直接回车跳过。" >/dev/tty
      continue
    fi
    printf "%s" "${reply}"
    return 0
  done
}

# 确保 acme.sh 已安装且账户配置中不含无效/禁用占位邮箱（每次运行均自检，支持失败后干净重跑）
ensure_acme_sh() {
  ensure_base_tools
  local conf="${HOME}/.acme.sh/account.conf"

  if [ ! -x "${ACME_SH}" ]; then
    local email
    email=$(prompt_valid_email_or_empty)
    log_info "正在安装 acme.sh..."
    if [ -n "${email}" ]; then
      curl -fsSL https://get.acme.sh | sh -s email="${email}"
    else
      curl -fsSL https://get.acme.sh | sh -s
    fi
    "${ACME_SH}" --set-default-ca --server letsencrypt
    log_ok "acme.sh 安装完成（默认 CA 已设为 Let's Encrypt）"
  else
    "${ACME_SH}" --set-default-ca --server letsencrypt >/dev/null 2>&1 || true
  fi

  # 自检上次失败可能遗留的 example.com 占位邮箱：发现后立刻清理并重新询问
  if [ -f "${conf}" ]; then
    local saved_email
    saved_email=$(grep -E "^[[:space:]]*ACCOUNT_EMAIL=" "${conf}" | tail -n 1 | sed -E "s/^[^=]+=['\"]?([^'\"]*)['\"]?$/\1/" || true)
    if [ -n "${saved_email}" ] && is_forbidden_or_invalid_email "${saved_email}"; then
      log_warn "检测到上次残留的无效占位邮箱（${saved_email}），已自动清理，将重新配置账户邮箱。"
      sed -i.bak '/^[[:space:]]*ACCOUNT_EMAIL=/d' "${conf}" 2>/dev/null || true
      rm -rf "${HOME}/.acme.sh/ca/acme-v02.api.letsencrypt.org" 2>/dev/null || true
      local fresh_email
      fresh_email=$(prompt_valid_email_or_empty)
      if [ -n "${fresh_email}" ]; then
        echo "ACCOUNT_EMAIL='${fresh_email}'" >> "${conf}"
      fi
    fi
  fi
}

install_cert_files_from_acme() {
  local domain="$1"
  local reload_cmd
  reload_cmd=$(service_reload_cmd)
  mkdir -p "${CERT_DIR}"
  chmod 700 "${CERT_DIR}"
  "${ACME_SH}" --install-cert -d "${domain}" --ecc \
    --fullchain-file "${CERT_FULLCHAIN}" \
    --key-file "${CERT_PRIVKEY}" \
    --reloadcmd "${reload_cmd}" || \
  "${ACME_SH}" --install-cert -d "${domain}" \
    --fullchain-file "${CERT_FULLCHAIN}" \
    --key-file "${CERT_PRIVKEY}" \
    --reloadcmd "${reload_cmd}"
  chmod 600 "${CERT_FULLCHAIN}" "${CERT_PRIVKEY}"
  log_ok "证书已安装到 ${CERT_DIR}，并配置了自动续签重载命令：${reload_cmd}"
}

# HTTP-01：80 端口空闲时使用 acme.sh + socat 或 certbot 自动签发
issue_cert_http80() {
  local domain="$1"
  local pub_v4 pub_v6
  pub_v4=$(curl -4 -fsSL --max-time 5 https://api.ipify.org 2>/dev/null || echo "未知")
  pub_v6=$(curl -6 -fsSL --max-time 5 https://api64.ipify.org 2>/dev/null || echo "")

  echo ""
  log_ok "检测到 80 端口空闲，可直接通过域名 A/AAAA 解析走 HTTP-01 自动签发！"
  echo -e "  目标域名 : ${CYAN}${domain}${NC}"
  echo -e "  本机 IPv4: ${CYAN}${pub_v4}${NC}"
  [ -n "${pub_v6}" ] && echo -e "  本机 IPv6: ${CYAN}${pub_v6}${NC}"
  echo -e "  ${YELLOW}请确保 ${domain} 的 A/AAAA 记录已直接解析到本机 IP（不要开 Cloudflare 橙云代理）。${NC}"
  echo ""
  echo "  1) 使用 acme.sh + socat 80 端口自动签发（推荐，轻量且自动续签）"
  echo "  2) 使用 certbot --standalone 80 端口自动签发"
  echo "  3) 改为使用 DNS 解析认证（支持主流 DNS API 或手动 TXT）"
  local choice
  choice=$(prompt_input "请选择签发方式" "1")

  case "${choice}" in
    1)
      if ! command -v socat >/dev/null 2>&1; then
        install_packages socat
      fi
      ensure_acme_sh
      log_info "正在通过 acme.sh + socat 监听 80 端口申请证书..."
      if "${ACME_SH}" --issue -d "${domain}" --standalone --keylength ec-256; then
        install_cert_files_from_acme "${domain}"
        TLS_RESULT_MODE="manual"
      else
        log_warn "80 端口 HTTP-01 验证未通过（可能因 A 记录未指向本机、开启了 CDN 代理或防火墙拦截了 80 端口）。"
        local fallback
        fallback=$(prompt_input "是否立即切换为 DNS 解析认证？(y/n)" "y")
        if [ "${fallback}" = "y" ] || [ "${fallback}" = "Y" ]; then
          issue_cert_dns "${domain}"
        else
          return 1
        fi
      fi
      ;;
    2)
      if ! command -v certbot >/dev/null 2>&1; then
        install_packages certbot
      fi
      local email
      email=$(prompt_valid_email_or_empty)
      log_info "正在通过 certbot --standalone 监听 80 端口申请证书..."
      local certbot_args=(certonly --standalone --non-interactive --agree-tos -d "${domain}")
      if [ -n "${email}" ]; then
        certbot_args+=(-m "${email}")
      else
        certbot_args+=(--register-unsafely-without-email)
      fi
      if certbot "${certbot_args[@]}"; then
        mkdir -p "${CERT_DIR}"
        chmod 700 "${CERT_DIR}"
        ln -sf "/etc/letsencrypt/live/${domain}/fullchain.pem" "${CERT_FULLCHAIN}"
        ln -sf "/etc/letsencrypt/live/${domain}/privkey.pem" "${CERT_PRIVKEY}"
        local hook_dir="/etc/letsencrypt/renewal-hooks/deploy"
        mkdir -p "${hook_dir}"
        cat > "${hook_dir}/emby-proxy-reload.sh" <<EOF
#!/usr/bin/env sh
$(service_reload_cmd)
EOF
        chmod 755 "${hook_dir}/emby-proxy-reload.sh"
        log_ok "certbot 证书签发完成并已配置自动续签重载钩子"
        TLS_RESULT_MODE="manual"
      else
        log_warn "certbot 80 端口验证未通过，自动转入 DNS 解析认证..."
        issue_cert_dns "${domain}"
      fi
      ;;
    3)
      issue_cert_dns "${domain}"
      ;;
    *)
      log_err "无效选择"
      return 1
      ;;
  esac
}

# 手动 DNS TXT 认证：明确打印主机记录与 TXT 值，待客户添加后继续完成验证
issue_cert_dns_manual() {
  local domain="$1"
  ensure_acme_sh
  log_info "正在向 Let's Encrypt 请求手动 DNS TXT 校验值..."

  local out_file="/tmp/acme-manual.$$"
  set +e
  "${ACME_SH}" --issue --dns -d "${domain}" --keylength ec-256 --yes-I-know-dns-manual-mode-enough-go-ahead-please >"${out_file}" 2>&1
  local rc=$?
  set -e

  if [ "${rc}" -eq 0 ] && grep -q "Cert success" "${out_file}"; then
    rm -f "${out_file}"
    install_cert_files_from_acme "${domain}"
    TLS_RESULT_MODE="manual"
    return 0
  fi

  local txt_host txt_val
  txt_host=$(grep -E "Domain:" "${out_file}" | head -n 1 | sed -E "s/.*Domain:[[:space:]]*'?([^']+)'?.*/\1/" || true)
  txt_val=$(grep -E "TXT value:" "${out_file}" | head -n 1 | sed -E "s/.*TXT value:[[:space:]]*'?([^']+)'?.*/\1/" || true)

  if [ -z "${txt_host}" ] || [ -z "${txt_val}" ]; then
    echo ""
    log_err "获取 DNS TXT 校验值失败，Let's Encrypt / acme.sh 返回如下错误："
    echo -e "${RED}----------------------------------------------------------------${NC}"
    cat "${out_file}"
    echo -e "${RED}----------------------------------------------------------------${NC}"
    rm -f "${out_file}"
    return 1
  fi

  echo ""
  echo -e "${CYAN}================================================================${NC}"
  echo -e "${BOLD}  请前往你的域名 DNS 控制台，添加以下 TXT 解析记录：${NC}"
  echo -e "${CYAN}----------------------------------------------------------------${NC}"
  echo -e "  记录类型（Type）        : ${GREEN}TXT${NC}"
  echo -e "  完整主机记录（Name）    : ${YELLOW}${txt_host}${NC}"
  echo -e "  记录值（Value / 内容）  : ${GREEN}${txt_val}${NC}"
  echo -e "${CYAN}----------------------------------------------------------------${NC}"
  echo -e "  提示：不同厂商后台填法不同，如只需填前缀请去掉主域名后缀。"
  echo -e "${CYAN}================================================================${NC}"
  rm -f "${out_file}"

  echo ""
  log_warn "添加保存 TXT 记录后，通常需要 30~60 秒生效。"
  while true; do
    local act
    act=$(prompt_input "记录添加完成后按回车开始验证签发（输入 q 放弃）" "")
    if [ "${act}" = "q" ] || [ "${act}" = "Q" ]; then
      return 1
    fi
    if [ -n "${txt_host}" ]; then
      log_info "正在通过公共 DoH 预检查 TXT 记录生效情况..."
      local doh_res
      doh_res=$(curl -fsSL --max-time 6 -H "accept: application/dns-json" \
        "https://cloudflare-dns.com/dns-query?name=${txt_host}&type=TXT" 2>/dev/null || true)
      if [ -n "${txt_val}" ] && ! echo "${doh_res}" | grep -q "${txt_val}"; then
        log_warn "公共 DNS 暂未查到该 TXT 值，可能仍在传播中；将继续尝试由 CA 验证..."
      else
        log_ok "已检测到 TXT 记录生效！"
      fi
    fi

    if "${ACME_SH}" --renew -d "${domain}" --ecc --yes-I-know-dns-manual-mode-enough-go-ahead-please; then
      install_cert_files_from_acme "${domain}"
      log_warn "注意：手动 DNS 模式 90 天到期后需再次执行 epc-node 选「续签证书」；如需全自动续签可改用 DNS API。"
      TLS_RESULT_MODE="manual"
      return 0
    fi
    log_err "验证尚未通过，请确认 TXT 主机记录和值无误并等待 30 秒后重试。"
  done
}

# DNS 认证子菜单：覆盖主流 DNS API 厂商 + 手动 DNS TXT + 已有证书
issue_cert_dns() {
  local domain="$1"
  echo ""
  echo -e "${CYAN}---------------- DNS 解析认证方式 ----------------${NC}"
  echo "  1) Cloudflare DNS API（dns_cf · 推荐，支持自动续签）"
  echo "  2) 腾讯云 DNSPod（传统 Token：dns_dp / 新版 API：dns_tencent · 自动续签）"
  echo "  3) 阿里云 AliDNS（dns_ali · 自动续签）"
  echo "  4) 华为云 DNS（dns_huaweicloud · 自动续签）"
  echo "  5) AWS Route53（dns_aws · 自动续签）"
  echo "  6) Porkbun（dns_porkbun · 自动续签）"
  echo "  7) 其他 acme.sh 支持的 DNS API（手动输入 dns_xxx 名称与密钥变量）"
  echo "  8) 手动添加 DNS TXT 记录认证（免 API 密钥，输出需解析的内容）"
  echo "  9) 使用本机已有证书文件（手动输入 fullchain / privkey 路径）"
  echo -e "${CYAN}--------------------------------------------------${NC}"

  local choice
  choice=$(prompt_input "请选择 DNS 认证方式" "1")

  case "${choice}" in
    1)
      local cf_token
      cf_token=$(prompt_secret "请输入 Cloudflare API Token（需 Zone:Read 与 DNS:Edit 权限）")
      if [ -z "${cf_token}" ]; then
        log_err "Token 不能为空"
        return 1
      fi
      local cf_mode
      cf_mode=$(prompt_input "使用方式：1=交给 emby-proxy 原生内置自动续签(推荐) / 2=通过 acme.sh 签发" "1")
      if [ "${cf_mode}" = "1" ]; then
        TLS_RESULT_MODE="cloudflare"
        TLS_CF_API_TOKEN="${cf_token}"
        log_ok "已配置使用 emby-proxy 原生 Cloudflare DNS-01 自动签发与续签"
      else
        ensure_acme_sh
        export CF_Token="${cf_token}"
        "${ACME_SH}" --issue --dns dns_cf -d "${domain}" --keylength ec-256
        install_cert_files_from_acme "${domain}"
        TLS_RESULT_MODE="manual"
      fi
      ;;
    2)
      ensure_acme_sh
      local dp_mode
      dp_mode=$(prompt_input "请选择 DNSPod 密钥类型：1=传统 DNSPod Token(DP_Id/DP_Key) / 2=新版腾讯云 API(SecretId/SecretKey)" "1")
      if [ "${dp_mode}" = "2" ]; then
        local tc_id tc_key
        tc_id=$(prompt_input "请输入腾讯云 SecretId (Tencent_SecretId)" "")
        tc_key=$(prompt_secret "请输入腾讯云 SecretKey (Tencent_SecretKey)")
        export Tencent_SecretId="${tc_id}" Tencent_SecretKey="${tc_key}"
        "${ACME_SH}" --issue --dns dns_tencent -d "${domain}" --keylength ec-256
      else
        local dp_id dp_key
        dp_id=$(prompt_input "请输入 DNSPod API Token ID (DP_Id)" "")
        dp_key=$(prompt_secret "请输入 DNSPod API Token Key (DP_Key)")
        export DP_Id="${dp_id}" DP_Key="${dp_key}"
        "${ACME_SH}" --issue --dns dns_dp -d "${domain}" --keylength ec-256
      fi
      install_cert_files_from_acme "${domain}"
      TLS_RESULT_MODE="manual"
      ;;
    3)
      ensure_acme_sh
      local ali_key ali_secret
      ali_key=$(prompt_input "请输入阿里云 AccessKey ID (Ali_Key)" "")
      ali_secret=$(prompt_secret "请输入阿里云 AccessKey Secret (Ali_Secret)")
      export Ali_Key="${ali_key}" Ali_Secret="${ali_secret}"
      "${ACME_SH}" --issue --dns dns_ali -d "${domain}" --keylength ec-256
      install_cert_files_from_acme "${domain}"
      TLS_RESULT_MODE="manual"
      ;;
    4)
      ensure_acme_sh
      local hw_user hw_pass hw_domain
      hw_user=$(prompt_input "请输入华为云 IAM 用户名 (HUAWEICLOUD_Username)" "")
      hw_pass=$(prompt_secret "请输入华为云 IAM 密码 (HUAWEICLOUD_Password)")
      hw_domain=$(prompt_input "请输入华为云账号名/租户名 (HUAWEICLOUD_DomainName)" "")
      export HUAWEICLOUD_Username="${hw_user}" HUAWEICLOUD_Password="${hw_pass}" HUAWEICLOUD_DomainName="${hw_domain}"
      "${ACME_SH}" --issue --dns dns_huaweicloud -d "${domain}" --keylength ec-256
      install_cert_files_from_acme "${domain}"
      TLS_RESULT_MODE="manual"
      ;;
    5)
      ensure_acme_sh
      local aws_id aws_secret
      aws_id=$(prompt_input "请输入 AWS_ACCESS_KEY_ID" "")
      aws_secret=$(prompt_secret "请输入 AWS_SECRET_ACCESS_KEY")
      export AWS_ACCESS_KEY_ID="${aws_id}" AWS_SECRET_ACCESS_KEY="${aws_secret}"
      "${ACME_SH}" --issue --dns dns_aws -d "${domain}" --keylength ec-256
      install_cert_files_from_acme "${domain}"
      TLS_RESULT_MODE="manual"
      ;;
    6)
      ensure_acme_sh
      local pb_key pb_secret
      pb_key=$(prompt_input "请输入 Porkbun API Key (PORKBUN_API_KEY)" "")
      pb_secret=$(prompt_secret "请输入 Porkbun Secret API Key (PORKBUN_SECRET_API_KEY)")
      export PORKBUN_API_KEY="${pb_key}" PORKBUN_SECRET_API_KEY="${pb_secret}"
      "${ACME_SH}" --issue --dns dns_porkbun -d "${domain}" --keylength ec-256
      install_cert_files_from_acme "${domain}"
      TLS_RESULT_MODE="manual"
      ;;
    7)
      ensure_acme_sh
      local dns_plugin env_pairs
      dns_plugin=$(prompt_input "请输入 acme.sh DNS 插件名（例如 dns_gd / dns_namecheap / dns_tencent / dns_dpi）" "")
      if [ -z "${dns_plugin}" ]; then
        log_err "插件名不能为空"
        return 1
      fi
      log_info "请逐行输入该插件所需的环境变量（格式 KEY=VALUE，直接回车结束输入）："
      while true; do
        env_pairs=$(prompt_input "环境变量 KEY=VALUE（留空结束）" "")
        [ -z "${env_pairs}" ] && break
        if [[ "${env_pairs}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
          export "${env_pairs?}"
        else
          log_warn "格式不正确，跳过: ${env_pairs}"
        fi
      done
      "${ACME_SH}" --issue --dns "${dns_plugin}" -d "${domain}" --keylength ec-256
      install_cert_files_from_acme "${domain}"
      TLS_RESULT_MODE="manual"
      ;;
    8)
      issue_cert_dns_manual "${domain}"
      ;;
    9)
      local fc pk
      fc=$(prompt_input "请输入 fullchain.pem 绝对路径" "${CERT_FULLCHAIN}")
      pk=$(prompt_input "请输入 privkey.pem 绝对路径" "${CERT_PRIVKEY}")
      if [ ! -f "${fc}" ] || [ ! -f "${pk}" ]; then
        log_err "证书或私钥文件不存在"
        return 1
      fi
      mkdir -p "${CERT_DIR}"
      chmod 700 "${CERT_DIR}"
      if [ "${fc}" != "${CERT_FULLCHAIN}" ]; then cp "${fc}" "${CERT_FULLCHAIN}"; fi
      if [ "${pk}" != "${CERT_PRIVKEY}" ]; then cp "${pk}" "${CERT_PRIVKEY}"; fi
      chmod 600 "${CERT_FULLCHAIN}" "${CERT_PRIVKEY}"
      TLS_RESULT_MODE="manual"
      log_ok "已载入本地证书"
      ;;
    *)
      log_err "无效选项"
      return 1
      ;;
  esac
}

# 智能证书主流程：优先检查 80 端口是否空闲；空闲走自动 HTTP-01，占用则直接进 DNS 认证
smart_issue_cert() {
  local domain="$1"
  TLS_RESULT_MODE="manual"
  TLS_CF_API_TOKEN=""

  if [[ "${domain}" == \** ]]; then
    log_warn "检测到泛域名 ${domain}，泛域名必须使用 DNS 解析认证。"
    issue_cert_dns "${domain}"
    return $?
  fi

  if port80_occupied; then
    log_warn "检测到本机 80 端口已被占用，无法使用 80 端口自动验证，自动转入 DNS 解析认证："
    port80_owner_info | sed 's/^/  /'
    issue_cert_dns "${domain}"
  else
    issue_cert_http80 "${domain}"
  fi
}

# 从已有的 config.toml 读取字段值（简单 TOML 键值对解析）
read_toml_field() {
  local file="$1"
  local key="$2"
  if [ ! -f "${file}" ]; then return 0; fi
  grep -E "^[[:space:]]*${key}[[:space:]]*=" "${file}" | head -n 1 | sed -E 's/^[^=]+=[[:space:]]*"?([^"#]+)"?.*/\1/' | tr -d '[:space:]' || true
}

read_toml_domain() {
  local file="$1"
  if [ ! -f "${file}" ]; then return 0; fi
  grep -E '^[[:space:]]*domains[[:space:]]*=' "${file}" | head -n 1 | sed -E 's/.*"([^"]+)".*/\1/' || true
}

# 生成最终托管模式 config.toml
write_managed_config() {
  local listen_port="$1"
  local domain="$2"
  local node_id="$3"
  local control_url="$4"
  local secret="$5"
  local prev_secret="${6:-}"
  local tls_mode="$7"
  local cf_token="${8:-}"

  umask 077
  mkdir -p "${CONFIG_DIR}"
  {
    echo "[server]"
    echo 'mode = "managed"'
    echo "listen = \"0.0.0.0:${listen_port}\""
    echo 'data_dir = "data"'
    echo "allow_private_targets = false"
    echo ""
    echo "[tls]"
    if [ "${tls_mode}" = "cloudflare" ]; then
      echo 'mode = "cloudflare"'
      echo "domains = [\"${domain}\"]"
      if [ -n "${cf_token}" ]; then
        echo "api_token = \"${cf_token}\""
      fi
    else
      echo 'mode = "manual"'
      echo "domains = [\"${domain}\"]"
      echo "fullchain = \"${CERT_FULLCHAIN}\""
      echo "privkey = \"${CERT_PRIVKEY}\""
    fi
    echo ""
    echo "[control]"
    echo "node_id = \"${node_id}\""
    echo "control_url = \"${control_url}\""
    echo "secret = \"${secret}\""
    if [ -n "${prev_secret}" ]; then
      echo "prev_secret = \"${prev_secret}\""
    fi
    echo "heartbeat_interval_secs = 30"
    echo "idle_heartbeat_secs = 60"
  } > "${CONFIG_FILE}"
  chmod 600 "${CONFIG_FILE}"
  log_ok "配置文件已写入 ${CONFIG_FILE}"
}

# 完整交互式安装 / 接入主控流程
flow_install() {
  local prefill_b64="${1:-}"
  local repo="${2:-${DEFAULT_REPO}}"
  ensure_base_tools

  local domain="" port="2083" node_id="" control_url="" secret="" prev_secret=""
  if [ -n "${prefill_b64}" ]; then
    local tmp_cfg="/tmp/emby-prefill.$$"
    echo "${prefill_b64}" | base64 -d > "${tmp_cfg}"
    domain=$(read_toml_domain "${tmp_cfg}")
    local listen_val
    listen_val=$(read_toml_field "${tmp_cfg}" "listen")
    [ -n "${listen_val}" ] && port="${listen_val##*:}"
    node_id=$(read_toml_field "${tmp_cfg}" "node_id")
    control_url=$(read_toml_field "${tmp_cfg}" "control_url")
    secret=$(read_toml_field "${tmp_cfg}" "secret")
    prev_secret=$(read_toml_field "${tmp_cfg}" "prev_secret")
    rm -f "${tmp_cfg}"
    log_ok "已从面板一键命令自动解析节点配置（域名: ${domain}，端口: ${port}，节点 ID: ${node_id}）"
  elif [ -f "${CONFIG_FILE}" ]; then
    domain=$(read_toml_domain "${CONFIG_FILE}")
    local listen_val
    listen_val=$(read_toml_field "${CONFIG_FILE}" "listen")
    [ -n "${listen_val}" ] && port="${listen_val##*:}"
    node_id=$(read_toml_field "${CONFIG_FILE}" "node_id")
    control_url=$(read_toml_field "${CONFIG_FILE}" "control_url")
    secret=$(read_toml_field "${CONFIG_FILE}" "secret")
    prev_secret=$(read_toml_field "${CONFIG_FILE}" "prev_secret")
  fi

  if [ -z "${prefill_b64}" ]; then
    echo ""
    log_info "请输入面板「反代推流机」页面下发的节点接入信息："
    domain=$(prompt_input "推流机对外域名（如 node-hk1.example.com）" "${domain}")
    port=$(prompt_input "HTTPS 监听端口（禁止 80/443，默认 2083）" "${port}")
    node_id=$(prompt_input "节点 ID (node_id)" "${node_id}")
    control_url=$(prompt_input "主控心跳地址 (control_url)" "${control_url}")
    if [ -n "${secret}" ]; then
      local new_sec
      new_sec=$(prompt_secret "节点根密钥 secret（留空保持当前配置不变）")
      [ -n "${new_sec}" ] && secret="${new_sec}"
    else
      secret=$(prompt_secret "节点根密钥 secret（32 字节 Base64）")
    fi
  fi

  if [ -z "${domain}" ] || [ -z "${node_id}" ] || [ -z "${control_url}" ] || [ -z "${secret}" ]; then
    log_err "域名、节点 ID、主控地址与密钥均不能为空"
    return 1
  fi

  # 1. 下载推流机静态二进制
  download_binary "${repo}"

  # 2. 智能证书签发（80 端口未占用自动走 HTTP-01，占用自动转 DNS 认证）
  smart_issue_cert "${domain}"

  # 3. 写入配置并校验
  write_managed_config "${port}" "${domain}" "${node_id}" "${control_url}" "${secret}" "${prev_secret}" "${TLS_RESULT_MODE}" "${TLS_CF_API_TOKEN}"

  log_info "正在校验配置文件..."
  "${BIN_PATH}" check -c "${CONFIG_FILE}"

  # 4. 安装快捷菜单命令与系统服务
  install_self_menu
  log_info "正在注册并启动 ${SERVICE_NAME} 系统服务..."
  "${BIN_PATH}" service install -c "${CONFIG_FILE}" --bin "${BIN_PATH}" --name "${SERVICE_NAME}" --start
  log_ok "推流机已安装并启动！随时输入 ${CYAN}epc-node${NC} 可打开交互管理菜单。"
}

# 单独更新/重签证书
flow_renew_cert() {
  if [ ! -f "${CONFIG_FILE}" ]; then
    log_err "尚未找到配置文件 ${CONFIG_FILE}，请先执行「1. 安装 / 接入主控」"
    return 1
  fi
  local domain port node_id control_url secret prev_secret listen_val
  domain=$(read_toml_domain "${CONFIG_FILE}")
  listen_val=$(read_toml_field "${CONFIG_FILE}" "listen")
  port="${listen_val##*:}"
  [ -z "${port}" ] && port="2083"
  node_id=$(read_toml_field "${CONFIG_FILE}" "node_id")
  control_url=$(read_toml_field "${CONFIG_FILE}" "control_url")
  secret=$(read_toml_field "${CONFIG_FILE}" "secret")
  prev_secret=$(read_toml_field "${CONFIG_FILE}" "prev_secret")

  domain=$(prompt_input "请输入要签发/更新证书的域名" "${domain}")
  smart_issue_cert "${domain}"
  write_managed_config "${port}" "${domain}" "${node_id}" "${control_url}" "${secret}" "${prev_secret}" "${TLS_RESULT_MODE}" "${TLS_CF_API_TOKEN}"
  "${BIN_PATH}" check -c "${CONFIG_FILE}"
  service_control restart
  log_ok "证书与配置已更新，服务已重启"
}

# 更新节点密钥（支持平滑轮换）
flow_rotate_secret() {
  if [ ! -f "${CONFIG_FILE}" ]; then
    log_err "尚未找到配置文件 ${CONFIG_FILE}"
    return 1
  fi
  local cur_sec new_sec keep_old
  cur_sec=$(read_toml_field "${CONFIG_FILE}" "secret")
  new_sec=$(prompt_secret "请输入面板轮换生成的新密钥 (secret)")
  if [ -z "${new_sec}" ]; then
    log_err "新密钥不能为空"
    return 1
  fi
  keep_old=$(prompt_input "是否将旧密钥保留为 prev_secret 以实现过渡期零中断播放？(y/n)" "y")
  local domain port node_id control_url tls_mode cf_token listen_val
  domain=$(read_toml_domain "${CONFIG_FILE}")
  listen_val=$(read_toml_field "${CONFIG_FILE}" "listen")
  port="${listen_val##*:}"
  [ -z "${port}" ] && port="2083"
  node_id=$(read_toml_field "${CONFIG_FILE}" "node_id")
  control_url=$(read_toml_field "${CONFIG_FILE}" "control_url")
  tls_mode=$(read_toml_field "${CONFIG_FILE}" "mode")
  # 第二个 mode 字段是 [tls] 下的 mode
  tls_mode=$(awk '/^\[tls\]/{f=1;next}/^\[/{f=0}f && /^[[:space:]]*mode[[:space:]]*=/{gsub(/.*=[[:space:]]*"?|".*/,"");print;exit}' "${CONFIG_FILE}")
  cf_token=$(read_toml_field "${CONFIG_FILE}" "api_token")

  local prev=""
  if [ "${keep_old}" = "y" ] || [ "${keep_old}" = "Y" ]; then
    prev="${cur_sec}"
  fi
  write_managed_config "${port}" "${domain}" "${node_id}" "${control_url}" "${new_sec}" "${prev}" "${tls_mode:-manual}" "${cf_token}"
  "${BIN_PATH}" check -c "${CONFIG_FILE}"
  service_control restart
  log_ok "节点密钥已更新并重启服务"
}

flow_view_logs() {
  local log_file="${CONFIG_DIR}/logs/proxy.log"
  if [ -f "${log_file}" ]; then
    log_info "显示最近 80 行运行日志（Ctrl+C 退出实时追踪）：${log_file}"
    tail -n 80 -f "${log_file}" || true
  elif command -v journalctl >/dev/null 2>&1; then
    journalctl -u "${SERVICE_NAME}" -n 80 -f || true
  else
    log_warn "未找到日志文件 ${log_file}"
  fi
}

flow_uninstall() {
  local confirm
  confirm=$(prompt_input "确认卸载 ${SERVICE_NAME} 系统服务？(yes/no)" "no")
  if [ "${confirm}" != "yes" ]; then
    log_info "已取消卸载"
    return 0
  fi
  local purge
  purge=$(prompt_input "是否同时删除二进制与配置文件（保留证书与日志）？(y/n)" "n")
  if [ -x "${BIN_PATH}" ]; then
    if [ "${purge}" = "y" ] || [ "${purge}" = "Y" ]; then
      "${BIN_PATH}" service uninstall --name "${SERVICE_NAME}" --purge || true
    else
      "${BIN_PATH}" service uninstall --name "${SERVICE_NAME}" || true
    fi
  fi
  rm -f "${MENU_BIN}"
  log_ok "卸载完成"
}

cert_status_summary() {
  if [ -f "${CERT_FULLCHAIN}" ] && command -v openssl >/dev/null 2>&1; then
    local end_date
    end_date=$(openssl x509 -enddate -noout -in "${CERT_FULLCHAIN}" 2>/dev/null | cut -d= -f2 || true)
    if [ -n "${end_date}" ]; then
      echo -e "${GREEN}有效${NC} (到期: ${end_date})"
      return
    fi
  fi
  if [ -x "${BIN_PATH}" ] && [ -f "${CONFIG_FILE}" ]; then
    local out
    out=$("${BIN_PATH}" cert status -c "${CONFIG_FILE}" 2>/dev/null | head -n 1 || true)
    if [ -n "${out}" ]; then
      echo -e "${GREEN}${out}${NC}"
      return
    fi
  fi
  echo -e "${YELLOW}未配置或待签发${NC}"
}

show_menu() {
  local repo="${1:-${DEFAULT_REPO}}"
  while true; do
    clear 2>/dev/null || true
    local domain port listen_val
    domain=$(read_toml_domain "${CONFIG_FILE}")
    listen_val=$(read_toml_field "${CONFIG_FILE}" "listen")
    port="${listen_val##*:}"

    echo -e "${CYAN}======================================================${NC}"
    echo -e "${BOLD}  EmbyProxCent 推流反代机管理菜单 (epc-node)${NC}"
    echo -e "${CYAN}======================================================${NC}"
    echo -e "  服务状态 : $(service_status_short)"
    echo -e "  节点地址 : ${domain:-未配置}${port:+:${port}}"
    echo -e "  证书状态 : $(cert_status_summary)"
    echo -e "  程序路径 : ${BIN_PATH}"
    echo -e "${CYAN}------------------------------------------------------${NC}"
    echo "  1. 安装 / 重新接入主控（80端口自动签发 / DNS认证）"
    echo "  2. 申请 / 更换 / 续签 HTTPS 证书（含主流 DNS API & 手动 TXT）"
    echo "  3. 查看服务详细状态与配置校验"
    echo "  4. 查看实时运行日志"
    echo "  5. 一键升级推流机二进制（从仓库拉取最新版）"
    echo "  6. 更新 / 轮换节点密钥（支持过渡旧密钥）"
    echo "  7. 重启推流服务"
    echo "  8. 停止 / 启动推流服务"
    echo "  9. 卸载推流机与系统服务"
    echo "  0. 退出"
    echo -e "${CYAN}======================================================${NC}"

    local opt
    opt=$(prompt_input "请输入功能编号" "0")
    case "${opt}" in
      1) flow_install "" "${repo}" || true; prompt_pause ;;
      2) flow_renew_cert || true; prompt_pause ;;
      3)
        [ -x "${BIN_PATH}" ] && "${BIN_PATH}" check -c "${CONFIG_FILE}" || true
        [ -x "${BIN_PATH}" ] && "${BIN_PATH}" service status --name "${SERVICE_NAME}" || true
        prompt_pause
        ;;
      4) flow_view_logs ;;
      5)
        if download_binary "${repo}"; then
          service_control restart || true
          log_ok "升级完成并已重启服务"
        fi
        prompt_pause
        ;;
      6) flow_rotate_secret || true; prompt_pause ;;
      7) service_control restart && log_ok "服务已重启" || true; prompt_pause ;;
      8)
        local sub
        sub=$(prompt_input "请输入操作：1=启动 / 2=停止" "1")
        if [ "${sub}" = "1" ]; then
          service_control start && log_ok "服务已启动" || true
        else
          service_control stop && log_ok "服务已停止" || true
        fi
        prompt_pause
        ;;
      9) flow_uninstall || true; prompt_pause ;;
      0) exit 0 ;;
      *) log_warn "无效选项"; sleep 1 ;;
    esac
  done
}

main() {
  require_root
  local prefill_b64=""
  local repo="${DEFAULT_REPO}"

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --config-b64)
        prefill_b64="${2:-}"
        shift 2
        ;;
      --repo)
        repo="${2:-${DEFAULT_REPO}}"
        shift 2
        ;;
      *)
        shift
        ;;
    esac
  done

  if [ -n "${prefill_b64}" ]; then
    flow_install "${prefill_b64}" "${repo}"
    exit 0
  fi

  install_self_menu
  show_menu "${repo}"
}

main "$@"
