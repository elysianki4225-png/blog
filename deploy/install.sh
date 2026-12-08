#!/usr/bin/env bash
# =============================================================================
# 自托管博客 · 一键部署脚本（Ubuntu / Debian）
#
# 用法（推荐）：
#   curl -fsSL https://raw.githubusercontent.com/elysianki4225-png/blog/main/deploy/install.sh | sudo bash
#
# 常用参数：
#   --domain example.com       指定域名（默认交互式询问）
#   --cf yes|no                域名是否套了 Cloudflare 橙色云（默认交互式询问）
#   --nip yes|no               无域名时是否使用 随机前缀.IP.nip.io（默认交互式询问）
#   --reset-password PW        部署后把管理员密码重置为 PW（≥8 位）
#   --admin-password PW        首次部署使用指定管理员密码（≥8 位，默认随机生成）
#   --name NAME                博客名字（RSS / 前后台显示，默认“我的博客”）
#   --update                   已安装时直接走更新流程（保留数据与配置，不询问）
#   --reinstall                已安装时先卸载再全新安装（数据默认保留；加 --purge 连数据一起删）
#   --uninstall [--purge]      仅卸载（--purge 连同数据一起删除）
#   -y, --yes                  全部使用默认值，不交互（已安装→更新，全新→安装；数据绝不自动删除）
#   -h, --help                 显示帮助
#
# 检测到已安装过（存在 /opt/blog、/usr/local/bin/blog-backend、blog 服务或数据目录）时，
# 脚本会明确提示「更新」还是「卸载并全新安装」；全新 VPS 则直接安装。流程全程带进度条。
# 过程：依赖安装 → Rust 工具链 → 拉取源码 → 编译后端 → systemd 守护
#      → Nginx 反代 → HTTPS（certbot 自动签发 / CF 自签 / 裸 IP 纯 HTTP）
# =============================================================================

set -euo pipefail

# ---------- 常量 ----------
REPO="elysianki4225-png/blog"
REPO_URL="https://github.com/${REPO}.git"
INSTALL_DIR="/opt/blog"
DATA_DIR="/var/lib/blog"
CONF_DIR="/etc/blog"
ENV_FILE="${CONF_DIR}/blog.env"
APP_USER="blog"
BIN_PATH="/usr/local/bin/blog-backend"
SERVICE_NAME="blog"
NGINX_SITE="/etc/nginx/sites-available/blog"
NGINX_LINK="/etc/nginx/sites-enabled/blog"
CRED_FILE="/root/blog-credentials.txt"
TS="$(date +%Y%m%d%H%M%S)"

# ---------- 默认值（可被参数/环境变量覆盖） ----------
OPT_DOMAIN="${BLOG_DOMAIN:-}"
OPT_CF="${BLOG_CF:-ask}"          # ask|yes|no
OPT_NIP="${BLOG_NIP:-ask}"        # ask|yes|no
OPT_ADMIN_PASSWORD="${BLOG_ADMIN_PASSWORD:-}"
OPT_RESET_PASSWORD="${BLOG_RESET_PASSWORD:-}"
OPT_NAME="${BLOG_NAME:-}"
ASSUME_YES=0
UNINSTALL=0
PURGE=0
FORCE_UPDATE=0
FORCE_REINSTALL=0

# ---------- 终端颜色 ----------
if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_RED=$'\033[31m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_CYAN=$'\033[36m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_CYAN=""
fi
log()  { printf '%s[%s]%s %s\n' "$C_CYAN" "$(date +%H:%M:%S)" "$C_RESET" "$*"; }
ok()   { printf '%s  ✔ %s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn() { printf '%s  ⚠ %s%s\n' "$C_YELLOW" "$*" "$C_RESET"; }
err()  { printf '%s  ✖ %s%s\n' "$C_RED" "$*" "$C_RESET" >&2; }
die()  { err "$*"; exit 1; }

# ---------- 部署进度条（全程可见，WebSSH 也能看到） ----------
STEP_TOTAL=8
progress() { # progress <当前步> <描述>
  local cur="$1" label="$2"
  local pct=$(( cur * 100 / STEP_TOTAL ))
  local filled=$(( pct / 5 ))
  local bar="" i
  for (( i = 0; i < 20; i++ )); do
    if (( i < filled )); then bar="${bar}█"; else bar="${bar}░"; fi
  done
  printf '\n%s[%s]%s %s%2d/%d · %d%%%s 第 %d 步 · %s\n' "$C_CYAN" "$bar" "$C_RESET" "$C_BOLD" "$cur" "$STEP_TOTAL" "$pct" "$C_RESET" "$cur" "$label"
}

# 长步骤（apt/编译）心跳：每秒原地刷新耗时，避免看起来像卡死
heartbeat_run() { # heartbeat_run <显示名> <日志文件> <命令...>
  local label="$1" logf="$2"; shift 2
  local start=$SECONDS pid rc
  "$@" >"$logf" 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    printf '\r  %s⏳ %s：已用时 %ss（在跑，别急）%s' "$C_DIM" "$label" "$(( SECONDS - start ))" "$C_RESET"
    sleep 1
  done
  wait "$pid"; rc=$?
  printf '\r%*s\r' 72 ''
  return $rc
}

# 交互式询问：默认给 180 秒，超时按默认值继续（WebSSH 无法输入时也不会永远卡住）
ASK_TIMEOUT="${BLOG_ASK_TIMEOUT:-180}"
have_tty() { ( : < /dev/tty ) 2>/dev/null; }
noninteractive() { [[ $ASSUME_YES -eq 1 ]] || ! have_tty; }

ask_yn() { # ask_yn "问题" "默认(y/n)" -> 返回 0=yes 1=no
  local question="$1" default="${2:-y}" answer
  if noninteractive; then [[ "$default" == "y" ]]; return; fi
  local hint="[Y/n]"; [[ "$default" == "n" ]] && hint="[y/N]"
  printf '%s❓ %s%s %s' "$C_YELLOW" "$question" "$C_RESET" "$hint " >&2
  if ! read -r -t "${ASK_TIMEOUT:-180}" answer < /dev/tty 2>/dev/null; then
    printf '\n' >&2; warn "等待输入超时（${ASK_TIMEOUT:-180}s），按默认「${default}」继续。"
    answer="$default"
  fi
  answer="${answer:-$default}"
  [[ "$answer" =~ ^[Yy](es)?$ ]]
}

ask_text() { # ask_text "问题" "默认值"
  local question="$1" default="${2:-}" answer
  if noninteractive; then printf '%s' "$default"; return; fi
  printf '%s❓ %s%s ' "$C_YELLOW" "$question" "$C_RESET"${default:+（默认 ${default}） } >&2
  if ! read -r -t "${ASK_TIMEOUT:-180}" answer < /dev/tty 2>/dev/null; then
    printf '\n' >&2; warn "等待输入超时（${ASK_TIMEOUT:-180}s），按默认「${default:-空}」继续。"
    answer="$default"
  fi
  printf '%s' "${answer:-$default}"
}

trap 'err "脚本在第 ${LINENO} 行失败，详见上方输出。"' ERR

banner() {
  cat <<'EOF'

  _   __      __    __       __
 | \ | \ ___ |  \  /  | __ _| |__  _   _  __ _
 |  \| |/ _ \| |\/| |/ _` | '_ \| | | |/ _` |
 | |\  |  __/| |  | | (_| | |_) | |_| | (_| |
 |_| \_|\___||_|  |_|\__,_|_.__/ \__,_|\__, |
                                        |___/
   自托管博客 · 一键部署

EOF
}

usage() { sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }

# ---------- 参数解析 ----------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)         OPT_DOMAIN="${2:?--domain 需要一个值}"; shift 2 ;;
    --cf)             OPT_CF="${2:?--cf 需要 yes|no}"; shift 2 ;;
    --nip)            OPT_NIP="${2:?--nip 需要 yes|no}"; shift 2 ;;
    --reset-password) OPT_RESET_PASSWORD="${2:?--reset-password 需要一个值}"; shift 2 ;;
    --admin-password) OPT_ADMIN_PASSWORD="${2:?--admin-password 需要一个值}"; shift 2 ;;
    --name)           OPT_NAME="${2:?--name 需要一个值}"; shift 2 ;;
    --uninstall)      UNINSTALL=1; shift ;;
    --purge)          PURGE=1; shift ;;
    --update)         FORCE_UPDATE=1; shift ;;
    --reinstall)      FORCE_REINSTALL=1; shift ;;
    -y|--yes)         ASSUME_YES=1; shift ;;
    -h|--help)        usage ;;
    *) die "未知参数: $1（--help 查看用法）" ;;
  esac
done

# ---------- 预检 ----------
[[ $EUID -eq 0 ]] || die "请用 root 运行（或 sudo bash）。"

# shellcheck source=/dev/null
. /etc/os-release
case "${ID:-}" in
  ubuntu|debian) ;;
  *) die "暂只支持 Ubuntu / Debian（检测到 ID=${ID:-unknown}）。" ;;
esac

# =============================================================================
# 卸载函数（--uninstall 与「卸载并全新安装」共用）
# =============================================================================
do_uninstall() {
  log "开始卸载……"
  systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
  systemctl daemon-reload || true
  rm -f "$NGINX_SITE" "$NGINX_LINK"
  nginx -t 2>/dev/null && systemctl reload nginx || true
  rm -f "$BIN_PATH"
  rm -f /usr/local/bin/blog-domain-apply /etc/sudoers.d/blog-domain-apply
  rm -rf "$INSTALL_DIR"
  rm -rf /etc/ssl/blog   # 本脚本生成的自签源站证书（cf 模式）
  if [[ $PURGE -eq 1 ]]; then
    rm -rf "$DATA_DIR" "$CONF_DIR" "$CRED_FILE"
    userdel "$APP_USER" 2>/dev/null || true
    ok "已卸载（含数据）。"
  else
    warn "已卸载，但保留了数据目录 ${DATA_DIR} 与配置 ${CONF_DIR}（--purge 可一并删除）。"
  fi
}

if [[ $UNINSTALL -eq 1 ]]; then
  banner
  do_uninstall
  exit 0
fi

banner

# =============================================================================
# 已安装检测 → 全新安装 / 更新 / 卸载并全新安装（避免 WebSSH 场景下看不出脚本在等什么）
# =============================================================================
PREV_FOUND=()
[[ -x "$BIN_PATH" ]]                 && PREV_FOUND+=("$BIN_PATH")
[[ -d "$INSTALL_DIR/.git" ]]         && PREV_FOUND+=("$INSTALL_DIR")
[[ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]] && PREV_FOUND+=("systemd 服务 ${SERVICE_NAME}")
[[ -d "$DATA_DIR" && -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ]] && PREV_FOUND+=("数据目录 ${DATA_DIR}")

DEPLOY_MODE="fresh"   # fresh | update | reinstall
if [[ $FORCE_REINSTALL -eq 1 ]]; then
  DEPLOY_MODE="reinstall"
elif [[ $FORCE_UPDATE -eq 1 ]]; then
  DEPLOY_MODE="update"
elif (( ${#PREV_FOUND[@]} )); then
  if noninteractive; then
    DEPLOY_MODE="update"
    log "检测到已安装过（${PREV_FOUND[*]}），当前为非交互模式 → 默认走「更新」（保留数据与配置）。"
  else
    echo
    warn "检测到这台机器已安装过自托管博客："
    for f in "${PREV_FOUND[@]}"; do echo "      - ${f}"; done
    echo
    echo "  请选择："
    echo "    1) 更新（推荐）：保留数据库/上传/配置，拉取最新代码重新编译并重启"
    echo "    2) 卸载后全新安装：删除程序、服务与配置；数据目录是否保留也会再确认"
    answer=""
    read -r -t "${ASK_TIMEOUT:-180}" -p "$(printf '%s❓ 输入 1 或 2（默认 1，%ss 无输入自动取默认）: ' "$C_YELLOW" "${ASK_TIMEOUT:-180}")${C_RESET}" answer < /dev/tty 2>/dev/null || answer="1"
    answer="${answer:-1}"
    case "$answer" in
      1) DEPLOY_MODE="update" ;;
      2) DEPLOY_MODE="reinstall" ;;
      *) warn "无法识别的输入「${answer}」，按默认走「更新」。"; DEPLOY_MODE="update" ;;
    esac
  fi
fi

if [[ "$DEPLOY_MODE" == "reinstall" ]]; then
  warn "即将卸载现有安装（程序 / 服务 / 配置）。"
  if [[ $PURGE -eq 0 ]] && ! noninteractive; then
    if ask_yn "数据目录 ${DATA_DIR}（数据库 / 上传文件 / secret.key）也一并删除吗？不可恢复" "n"; then
      PURGE=1
    fi
  fi
  do_uninstall
  echo
  log "已卸载，继续全新安装……"
fi
case "$DEPLOY_MODE" in
  fresh)     ok "模式：全新安装" ;;
  update)    ok "模式：更新（保留数据与配置）" ;;
  reinstall) ok "模式：全新安装（已卸载旧版本）" ;;
esac
echo

# =============================================================================
# 第 1 步：网络探测 + 决定对外地址
# =============================================================================
progress 1 "探测公网地址"
PUBLIC_IPV4="$(curl -fsS --max-time 8 https://api.ipify.org 2>/dev/null || curl -fsS --max-time 8 https://ifconfig.me 2>/dev/null || true)"
[[ -n "${PUBLIC_IPV4:-}" ]] || PUBLIC_IPV4="$(hostname -I 2>/dev/null | awk '{print $1}')"
[[ -n "${PUBLIC_IPV4:-}" ]] && ok "检测到 IPv4: ${PUBLIC_IPV4}" || warn "未能自动检测 IPv4（将使用 127.0.0.1 占位，Nginx 仍可正常工作）"

DOMAIN=""
CF_PROXIED=0
USE_NIP=0
STATE_FILE="${CONF_DIR}/.deploy-state"   # 上次部署选择，保证重跑不换域名
STATE_DOMAIN=""; STATE_CF="0"; STATE_IP_MODE=""; STATE_NAME=""
if [[ -f "$STATE_FILE" ]]; then
  STATE_DOMAIN="$(sed -n 's/^DOMAIN=//p' "$STATE_FILE" | head -1)"
  STATE_CF="$(sed -n 's/^CF_PROXIED=//p' "$STATE_FILE" | head -1 || echo 0)"
  STATE_IP_MODE="$(sed -n 's/^IP_MODE=//p' "$STATE_FILE" | head -1)"
  STATE_NAME="$(sed -n 's/^NAME=//p' "$STATE_FILE" | head -1)"
fi

if [[ -n "$OPT_DOMAIN" ]]; then
  DOMAIN="$OPT_DOMAIN"
  ok "使用指定域名: ${DOMAIN}"
elif [[ -n "$STATE_DOMAIN" ]]; then
  DOMAIN="$STATE_DOMAIN"
  CF_PROXIED="${STATE_CF:-0}"
  ok "沿用上次部署域名: ${DOMAIN}（需要更换域名请显式传 --domain）"
elif [[ "$STATE_IP_MODE" == "1" && "$OPT_NIP" != "yes" ]]; then
  : # 上次就是裸 IP 模式，继续裸 IP
else
  echo
  log "这台机器的公网地址是：${C_BOLD}${PUBLIC_IPV4:-未知}${C_RESET}"
  if [[ "$OPT_NIP" != "yes" ]]; then
    if ask_yn "你有域名吗？（A 记录 / CNAME 已解析到本机也可以）" "n"; then
      DOMAIN="$(ask_text '请输入域名（例如 blog.example.com）' '')"
      [[ -n "$DOMAIN" ]] || die "域名不能为空（或者选择无域名模式）。"
    fi
  fi
fi

# 无域名：按需生成 nip.io
if [[ -n "$DOMAIN" ]]; then :; elif [[ "$OPT_NIP" == "no" ]]; then
  : # 明确选择裸 IP
elif [[ "$OPT_NIP" == "yes" ]]; then
  USE_NIP=1
elif [[ -z "$STATE_IP_MODE" ]]; then
  # ask 模式：询问是否使用 nip.io（非交互环境自动取默认 yes）
  if ask_yn "没有域名 —— 用「随机前缀.你的IP.nip.io」免费域名代替？（可被 Let's Encrypt 正常签发证书）" "y"; then
    USE_NIP=1
  fi
fi
if [[ $USE_NIP -eq 1 && -z "$DOMAIN" ]]; then
  [[ -n "${PUBLIC_IPV4:-}" ]] || die "无法获取公网 IPv4，不能使用 nip.io 模式。"
  PREFIX="blog-$(openssl rand -hex 3)"
  DOMAIN="${PREFIX}.${PUBLIC_IPV4}.nip.io"
  ok "已生成 nip.io 域名: ${DOMAIN}"
fi

# 域名需要询问 CF 橙色云时才询问（state 沿用 / --cf 显式给定则不重复问）
if [[ -n "$DOMAIN" ]]; then
  if [[ -z "$OPT_DOMAIN" && "$DOMAIN" == "$STATE_DOMAIN" ]]; then
    : # 沿用上次部署，CF 设置也随 state 沿用
  else
    case "$OPT_CF" in
      yes) CF_PROXIED=1 ;;
      no)  CF_PROXIED=0 ;;
      ask) ask_yn "域名套了 Cloudflare 橙色云（小黄云）吗？" "n" && CF_PROXIED=1 || CF_PROXIED=0 ;;
    esac
  fi
fi

# 对外访问地址 & 反代目标
if [[ -n "$DOMAIN" ]]; then
  if [[ $CF_PROXIED -eq 1 ]]; then
    PUBLIC_BASE_URL="https://${DOMAIN}"
    COOKIE_SECURE=true
    TLS_MODE="cf"        # 源站自签 443 + 80，CF 负责边缘 TLS
  else
    PUBLIC_BASE_URL="https://${DOMAIN}"
    COOKIE_SECURE=true
    TLS_MODE="acme"      # certbot HTTP-01 签发受信证书
  fi
  ok "对外地址: ${PUBLIC_BASE_URL}（HTTPS）"
else
  PUBLIC_BASE_URL="http://${PUBLIC_IPV4:-127.0.0.1}"
  COOKIE_SECURE=false
  TLS_MODE="http"        # 纯 IP，裸 HTTP
  warn "将以纯 HTTP 提供服务（http://${PUBLIC_IPV4}）。Cookie 不加 Secure，介意请绑一个域名。"
fi

# =============================================================================
# 站点名（RSS 标题、前后台显示；可用 --name 覆盖，重跑沿用上次）
# =============================================================================
if [[ -n "$OPT_NAME" ]]; then
  SITE_NAME="$OPT_NAME"
elif [[ -n "$STATE_NAME" ]]; then
  SITE_NAME="$STATE_NAME"
  ok "沿用上次部署的站点名: ${SITE_NAME}（需要更换请显式传 --name）"
else
  SITE_NAME="$(ask_text '博客的名字是' '我的博客')"
fi
SITE_NAME="${SITE_NAME//$'\n'/}"; SITE_NAME="${SITE_NAME//$'\r'/}"   # EnvironmentFile 不允许换行
[[ -n "$SITE_NAME" ]] || SITE_NAME="我的博客"

# =============================================================================
# 第 2 步：系统依赖
# =============================================================================
progress 2 "安装系统依赖（apt）"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >>/tmp/blog-apt.log 2>&1 &
_aptpid=$!
while kill -0 "$_aptpid" 2>/dev/null; do printf '\r  %s⏳ apt-get update 进行中……%s' "$C_DIM" "$C_RESET"; sleep 1; done
wait "$_aptpid" || { tail -n 20 /tmp/blog-apt.log >&2; die "apt-get update 失败，详见 /tmp/blog-apt.log"; }
printf '\r%*s\r' 50 ''
heartbeat_run "apt-get install" /tmp/blog-apt.log apt-get install -y -qq \
  ca-certificates curl git openssl sqlite3 sudo \
  build-essential pkg-config libssl-dev \
  nginx certbot python3-certbot-nginx \
  || { tail -n 20 /tmp/blog-apt.log >&2; die "apt 安装失败，详见 /tmp/blog-apt.log"; }
ok "系统依赖就绪"

# =============================================================================
# 第 3 步：Rust 工具链
# =============================================================================
progress 3 "检查 / 安装 Rust 工具链"
if ! command -v cargo >/dev/null 2>&1 && [[ ! -x "$HOME/.cargo/bin/cargo" ]]; then
  log "未检测到 cargo，正在通过 rustup 安装（stable, minimal）……"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
fi
export PATH="$HOME/.cargo/bin:/usr/local/cargo/bin:$PATH"
command -v cargo >/dev/null 2>&1 || die "Rust 安装失败：找不到 cargo"
CARGO_BIN="$(command -v cargo)"
ok "Rust: $($CARGO_BIN --version)"

# =============================================================================
# 第 4 步：拉取源码
# =============================================================================
progress 4 "拉取源码（${REPO_URL}）"
if [[ -d "${INSTALL_DIR}/.git" ]]; then
  git -C "$INSTALL_DIR" fetch --depth 1 origin main
  git -C "$INSTALL_DIR" reset --hard origin/main
  ok "源码已更新"
else
  rm -rf "$INSTALL_DIR"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  ok "源码已克隆到 ${INSTALL_DIR}"
fi

# =============================================================================
# 第 5 步：编译后端
# =============================================================================
progress 5 "编译 Rust 后端（release，首次约 3~8 分钟）"
mkdir -p "$INSTALL_DIR/target"
: > /tmp/blog-cargo.log
heartbeat_run "cargo build --release" /tmp/blog-cargo.log bash -c 'cd "$1" && "$2" build --release --locked 2>>/tmp/blog-cargo.log || "$2" build --release' _ "$INSTALL_DIR/backend" "$CARGO_BIN" \
  || { tail -n 30 /tmp/blog-cargo.log >&2; die "cargo build 失败，详见 /tmp/blog-cargo.log"; }
cp "$INSTALL_DIR/backend/target/release/blog-backend" "$BIN_PATH"
chmod 755 "$BIN_PATH"
ok "后端已编译并安装到 ${BIN_PATH}"

# =============================================================================
# 第 6 步：用户、目录、配置文件（幂等）
# =============================================================================
progress 6 "写入用户与配置"
if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin --user-group "$APP_USER"
  ok "已创建系统用户 ${APP_USER}"
fi
mkdir -p "$DATA_DIR" "$CONF_DIR"
chown -R "$APP_USER:$APP_USER" "$DATA_DIR"
chmod 700 "$CONF_DIR"

# 管理员密码：已有配置则复用；--reset-password 强制重置；首次部署随机生成
GENERATED_PASSWORD=""
if [[ -n "$OPT_RESET_PASSWORD" ]]; then
  [[ ${#OPT_RESET_PASSWORD} -ge 8 ]] || die "--reset-password 至少 8 个字符"
  RESET_PW="$OPT_RESET_PASSWORD"
elif [[ ! -f "$ENV_FILE" ]]; then
  if [[ -n "$OPT_ADMIN_PASSWORD" ]]; then
    [[ ${#OPT_ADMIN_PASSWORD} -ge 8 ]] || die "--admin-password 至少 8 个字符"
    ADMIN_PW="$OPT_ADMIN_PASSWORD"
  else
    ADMIN_PW="$(openssl rand -base64 18 | tr -d '=+/' | cut -c1-20)"
    GENERATED_PASSWORD="$ADMIN_PW"
  fi
fi

{
  echo "# 博客运行时配置 —— 由 install.sh 生成于 ${TS}"
  echo "# 修改后执行：systemctl restart ${SERVICE_NAME}"
  echo "BIND=127.0.0.1:8080"
  echo "DATABASE_URL=sqlite:${DATA_DIR}/blog.db"
  echo "STATIC_DIR=${INSTALL_DIR}/docs"
  echo "PUBLIC_BASE_URL=${PUBLIC_BASE_URL}"
  echo "SITE_NAME=${SITE_NAME}"
  echo "COOKIE_SECURE=${COOKIE_SECURE}"
  echo "UPLOAD_DIR=${DATA_DIR}/uploads"
  echo "SECRET_FILE=${DATA_DIR}/secret.key"
  echo "RUST_LOG=info"
  if [[ -n "${ADMIN_PW:-}" ]]; then
    echo "ADMIN_PASSWORD=${ADMIN_PW}"   # 仅首次写入，用于初始化；见下方清理逻辑
  fi
  if [[ -n "${RESET_PW:-}" ]]; then
    echo "RESET_ADMIN_PASSWORD=${RESET_PW}"
  fi
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"
chown root:root "$ENV_FILE"

# 密文上传目录（blog 可写）与证书就位目录（仅 root 写，blog 只需 exists 检查）
mkdir -p "${DATA_DIR}/uploads" "${DATA_DIR}/certs" /var/www/certbot
chown "$APP_USER:$APP_USER" "${DATA_DIR}/uploads"
chown root:root "${DATA_DIR}/certs"
chmod 755 "${DATA_DIR}" "${DATA_DIR}/certs"
chmod 755 /var/www/certbot

# 「应用域名更改」特权助手 + sudoers 白名单（幂等安装）
install -m 0755 -o root -g root "${INSTALL_DIR}/deploy/blog-domain-apply" /usr/local/bin/blog-domain-apply
cat > /etc/sudoers.d/blog-domain-apply.tmp <<SUDOEOF
# 博客：仅放行「带固定参数的特权域名应用助手」；NOPASSWD 非交互
${APP_USER} ALL=(root) NOPASSWD: /usr/local/bin/blog-domain-apply ${DATA_DIR}/domain-request.json
SUDOEOF
install -m 0440 -o root -g root /etc/sudoers.d/blog-domain-apply.tmp /etc/sudoers.d/blog-domain-apply
rm -f /etc/sudoers.d/blog-domain-apply.tmp
visudo -cf /etc/sudoers.d/blog-domain-apply >/dev/null || die "sudoers 校验失败：/etc/sudoers.d/blog-domain-apply（未应用，请检查语法）"
ok "已安装域名应用助手 /usr/local/bin/blog-domain-apply（sudoers 白名单已生效）"

# =============================================================================
# 第 7 步：systemd 单元
# =============================================================================
progress 7 "配置 systemd 服务"
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=Self-hosted Blog (Rust + SQLite)
After=network.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
EnvironmentFile=${ENV_FILE}
Environment=HOME=/nonexistent
ExecStart=${BIN_PATH}
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=${DATA_DIR}
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null
systemctl restart "$SERVICE_NAME"

# 等待健康检查
log "等待后端就绪（/api/health）……"
for i in $(seq 1 40); do
  if curl -fsS --max-time 2 http://127.0.0.1:8080/api/health >/dev/null 2>&1; then
    ok "后端健康检查通过"
    break
  fi
  if [[ $i -eq 40 ]]; then
    journalctl -u "$SERVICE_NAME" -n 40 --no-pager >&2 || true
    die "后端 80 秒内未就绪，日志见上。"
  fi
  sleep 2
done

# 首个健康启动后：清理一次性 ADMIN_PASSWORD / RESET_ADMIN_PASSWORD（更卫生）
if grep -qE '^(ADMIN_PASSWORD|RESET_ADMIN_PASSWORD)=' "$ENV_FILE"; then
  sed -i -E '/^(ADMIN_PASSWORD|RESET_ADMIN_PASSWORD)=/d' "$ENV_FILE"
  ok "已从配置文件移除一次性密码字段（密码已哈希入库）"
fi

# =============================================================================
# 第 8 步：Nginx 反代 + HTTPS
# =============================================================================
progress 8 "配置 Nginx 反向代理 / HTTPS"
SKIP_NGINX_WRITE=0

write_nginx_http_block() {
  cat <<EOF
server {
    listen 80;
    ${2:-}
    server_name ${1:-_};
    client_max_body_size 16m;

    # 静态资源长缓存（带 hash 的文件由 no-cache 兜底 HTML）
    location ~* \\.(?:css|js|svg|woff2?|png|jpg|jpeg|webp|ico)$ {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host \$host;
        add_header Cache-Control "public, max-age=604800";
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }
}
EOF
}

rm -f /etc/nginx/sites-enabled/default
mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled


case "$TLS_MODE" in
  http)
    write_nginx_http_block "_" "listen [::]:80;" > "$NGINX_SITE"
    ;;
  acme)
    if [[ -d "/etc/letsencrypt/live/${DOMAIN}" ]]; then
      # 已有证书：保留 certbot 管理下的 443 配置，不覆盖
      SKIP_NGINX_WRITE=1
      ok "检测到已有 Let's Encrypt 证书（/etc/letsencrypt/live/${DOMAIN}），保留现有 HTTPS 配置"
    else
      # 先放行 HTTP 给 certbot，签到证书后再强制 HTTPS
      write_nginx_http_block "$DOMAIN" > "$NGINX_SITE"
      ln -sf "$NGINX_SITE" "$NGINX_LINK"
      nginx -t && systemctl reload nginx
      log "调用 certbot 签发 Let's Encrypt 证书（HTTP-01）……"
      if certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect; then
        ok "HTTPS 证书签发成功"
      else
        warn "certbot 签发失败（常见原因：域名未解析到本机 / 80 端口未放行 / LE 频率限制）。已回退为 HTTP。"
        TLS_MODE="acme-failed"
        # 回退后 RSS 等链接与 Cookie 安全标记也要换成 http，避免指向不可用的 https
        sed -i -E "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=http://${DOMAIN}|; s|^COOKIE_SECURE=.*|COOKIE_SECURE=false|" "$ENV_FILE"
        systemctl restart "$SERVICE_NAME"
      fi
    fi
    ;;
  cf)
    mkdir -p /etc/ssl/blog
    if [[ ! -f /etc/ssl/blog/origin.pem ]]; then
      openssl req -x509 -newkey rsa:2048 -nodes \
        -keyout /etc/ssl/blog/origin.key -out /etc/ssl/blog/origin.pem \
        -days 3650 -subj "/CN=${DOMAIN}" -addext "subjectAltName=DNS:${DOMAIN}" >/dev/null 2>&1
      chmod 600 /etc/ssl/blog/origin.key
    fi
    cat > "$NGINX_SITE" <<EOF
# Cloudflare 橙色云：源站 443 使用自签证书，边缘由 CF 提供受信证书
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};
    client_max_body_size 16m;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name ${DOMAIN};
    ssl_certificate     /etc/ssl/blog/origin.pem;
    ssl_certificate_key /etc/ssl/blog/origin.key;
    client_max_body_size 16m;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}
EOF
    ;;
esac

if [[ "$TLS_MODE" != "acme" && "$SKIP_NGINX_WRITE" != "1" ]]; then
  ln -sf "$NGINX_SITE" "$NGINX_LINK"
  nginx -t && systemctl reload nginx || systemctl restart nginx
fi
ok "Nginx 已生效"

# 持久化部署选择（下次重跑沿用，IP/nip 不再失忆）
{
  printf 'DOMAIN=%s\n' "$DOMAIN"
  printf 'CF_PROXIED=%s\n' "$CF_PROXIED"
  printf 'IP_MODE=%s\n' "$([[ -z "$DOMAIN" ]] && echo 1 || echo 0)"
  printf 'TLS_MODE=%s\n' "$TLS_MODE"
  printf 'NAME=%s\n' "$SITE_NAME"
} > "$STATE_FILE"
chmod 600 "$STATE_FILE"

# =============================================================================
# 收尾：凭据文件 + 总结
# =============================================================================
if [[ -n "$GENERATED_PASSWORD" || -n "${RESET_PW:-}" ]]; then
  if [[ -n "$GENERATED_PASSWORD" ]]; then
    PW_LINE="$GENERATED_PASSWORD"          # 随机生成的密码：写入文件方便取用
  else
    PW_LINE="（您通过 --reset-password 指定，出于安全未记录）"
  fi
  umask 077
  {
    echo "博客 · 部署凭据（$(date '+%F %T')）"
    echo "────────────────────────────"
    echo "站点名:     ${SITE_NAME}"
    echo "博客前台:   ${PUBLIC_BASE_URL}/"
    echo "管理员面板: ${PUBLIC_BASE_URL}/admin"
    echo "管理员密码: ${PW_LINE}"
    echo "数据库:     ${DATA_DIR}/blog.db"
    echo "配置:       ${ENV_FILE}"
    echo "服务管理:   systemctl {status,restart} ${SERVICE_NAME}"
    echo "日志:       journalctl -u ${SERVICE_NAME} -f"
  } > "$CRED_FILE"
  chmod 600 "$CRED_FILE"
fi

echo
progress 8 "完成"
log "${C_GREEN}${C_BOLD}部署完成！${C_RESET}（模式：$(case "$DEPLOY_MODE" in fresh) echo "全新安装";; update) echo "更新（保留数据）";; *) echo "重装后全新安装";; esac)）"
echo "  ${C_BOLD}博客前台${C_RESET}   ${PUBLIC_BASE_URL}/"
echo "  ${C_BOLD}管理员面板${C_RESET} ${PUBLIC_BASE_URL}/admin"
[[ -n "$GENERATED_PASSWORD" ]] && echo "  ${C_BOLD}管理员密码${C_RESET} ${C_YELLOW}${GENERATED_PASSWORD}${C_RESET}  (已保存到 ${CRED_FILE})"
[[ -n "${RESET_PW:-}" ]] && echo "  ${C_BOLD}管理员密码${C_RESET} ${C_YELLOW}已重置为您指定的密码${C_RESET}"
echo
echo "  ${C_BOLD}站点名  ${C_RESET} ${SITE_NAME}"
if [[ "$TLS_MODE" == "cf" ]]; then
  warn "Cloudflare 橙色云模式：请在 CF 控制台把 SSL/TLS 模式设为「Full」（或「灵活 Flexible」也可）。"
  warn "源站已监听 443（自签证书）与 80，Full 模式可正常回源；Full (Strict) 则需要可信证书（可改用 CF Origin CA）。"
elif [[ "$TLS_MODE" == "acme-failed" ]]; then
  warn "HTTPS 未能自动签发：请确认域名 A 记录指向 ${PUBLIC_IPV4}，80/443 端口放行后，重新运行本脚本或手动执行："
  echo "    certbot --nginx -d ${DOMAIN}"
elif [[ -z "$DOMAIN" ]]; then
  warn "当前为裸 IP 的 HTTP 模式。推荐之后绑定域名并重跑本脚本，即可自动升级 HTTPS。"
fi
warn "如果外部无法访问，请检查云厂商安全组 / 防火墙是否放行 80 和 443 端口。"
echo
