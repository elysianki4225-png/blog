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
#   --admin-password PW        首次部署使用指定管理员密码（≥8 位；不指定则首次进入 /admin 自选）
#   --name NAME                博客名字（RSS / 前后台显示，默认“我的博客”）
#   --backend go|node          后端实现：go（默认，编译单二进制）| node（Node.js ≥22.5，脚本自动装）
#   --update                   已安装时直接走更新流程（保留数据与配置，不询问）
#   --reinstall                已安装时先卸载再全新安装（数据默认保留；加 --purge 连数据一起删）
#   --uninstall                保留卸载：移除程序/服务/Nginx 站点，保留数据(/var/lib/blog)与配置(/etc/blog)
#   --uninstall --purge        干净卸载：按安装快照移除一切（程序/数据/配置/日志/用户/助手/快捷命令），还原系统
#   -y, --yes                  全部使用默认值，不交互（已安装→更新，全新→安装；数据绝不自动删除）
#   -h, --help                 显示帮助
#
# 安装时记录「服务器快照」（/var/log/blog-snapshots.jsonl + /etc/blog/snapshots/）：
#   安装前：dpkg 包清单、nginx 默认站点、现有用户等基线；安装后：新带入的包、创建的路径、域名。
# 干净卸载依据快照删除博客专属的全部内容并恢复安装前的 nginx 默认站点；保留卸载则只拆程序。
# 安装完成后，VPS 上输入 `Wu` 回车进入管理控制台：重启 / 状态 / 日志 / 自检修复 / 更新 / 快照 / 卸载 / 重置密码。
# 日志上限：journald ≤64MB（drop-in + vacuum）；部署/快照日志 ≤4/5MB；vault.jsonl 后端自动 10MB 轮转（BLOG_VAULT_MAX_MB）。
# 检测到已安装过（存在 /opt/blog、/usr/local/bin/blog-backend、blog 服务或数据目录）时，
# 脚本会明确提示「更新」还是「卸载并全新安装」；全新 VPS 则直接安装。流程全程带进度条。
# 过程：依赖安装 → 后端工具链（Go / Node.js，--backend 选择） → 拉取源码 → 编译/安装后端 → systemd 守护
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
LOG_DIR="/var/log"
DEPLOY_LOG="${LOG_DIR}/blog-deploy.log"
APT_LOG="${LOG_DIR}/blog-deploy-apt.log"
GO_BUILD_LOG="${LOG_DIR}/blog-deploy-go.log"
SNAPSHOT_LOG="${LOG_DIR}/blog-snapshots.jsonl"
WU_PATH="/usr/local/bin/Wu"
DOCTOR_PATH="/usr/local/bin/blog-doctor"
WU_CONF="${CONF_DIR}/wu.conf"

# ---------- 默认值（可被参数/环境变量覆盖） ----------
OPT_DOMAIN="${BLOG_DOMAIN:-}"
OPT_CF="${BLOG_CF:-ask}"          # ask|yes|no
OPT_NIP="${BLOG_NIP:-ask}"        # ask|yes|no
OPT_ADMIN_PASSWORD="${BLOG_ADMIN_PASSWORD:-}"
OPT_RESET_PASSWORD="${BLOG_RESET_PASSWORD:-}"
OPT_NAME="${BLOG_NAME:-}"
OPT_BACKEND="${BLOG_BACKEND:-}"   # 空 = 自动（更新时沿用已装的，否则 go）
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
log()  { printf '%s[%s]%s %s\n' "$C_CYAN" "$(date +%H:%M:%S)" "$C_RESET" "$*"; { mkdir -p "$LOG_DIR" && printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$DEPLOY_LOG"; } 2>/dev/null || true; }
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

# 交互且 stdin 不是终端（如 curl | bash）：在 banner 后提示一次「可 Ctrl+C 改用免交互参数重跑」
tip_unattended() {
  if ! noninteractive && [[ ! -t 0 ]]; then
    echo
    warn "检测到安装脚本通过管道运行（curl | bash）。如果在手机/网页版 SSH 里按键无响应："
    warn "  按 Ctrl+C 中断，然后改用免交互参数重跑，例如："
    warn "  curl -fsSL https://raw.githubusercontent.com/elysianki4225-png/blog/main/deploy/install.sh -o /tmp/install.sh"
    warn "  sudo bash /tmp/install.sh -y                  # 全默认（随机 nip.io 域名 + Let's Encrypt）"
    warn "  sudo bash /tmp/install.sh --domain blog.example.com -y   # 自己的域名"
    warn "  sudo bash /tmp/install.sh --nip no -y         # 裸 IP（纯 HTTP）"
    echo
  fi
}

# ---------- 日志截断：任何日志文件都不会增长到爆盘 ----------
cap_file() { # cap_file <path> <max-bytes>
  local f="$1" max="$2"
  [[ -f "$f" ]] || return 0
  local sz; sz=$(stat -c%s "$f" 2>/dev/null || echo 0)
  if [[ "$sz" -gt "$max" ]]; then
    tail -c "$max" "$f" > "${f}.tmp" 2>/dev/null && mv "${f}.tmp" "$f"
  fi
}

# ---------- 部署快照（JSONL，append-only） ----------
append_snapshot() { # append_snapshot <phase> <json-data>
  cap_file "$SNAPSHOT_LOG" 5242880   # 快照日志自身上限 5MB
  printf '{"ts":"%s","phase":"%s","data":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >> "$SNAPSHOT_LOG" 2>/dev/null || true
}

snapshot_pre() {
  # 安装前快照：记录系统基线，供「干净卸载」精确还原
  local snapdir="${CONF_DIR}/snapshots"
  mkdir -p "$snapdir" && chmod 700 "$CONF_DIR"
  dpkg-query -W -f='${Package}\n' 2>/dev/null | sort > "$snapdir/pre-pkgs.txt" || : > "$snapdir/pre-pkgs.txt"
  local default_site="no"
  [[ -e /etc/nginx/sites-enabled/default || -L /etc/nginx/sites-enabled/default ]] && default_site="yes"
  local go_ok="no"
  { command -v go >/dev/null 2>&1; } && go_ok="yes"
  append_snapshot pre "$(printf '{"packages_file":"%s","packages_count":%d,"default_site_enabled":"%s","nginx_installed":"%s","certbot_installed":"%s","go_installed":"%s","blog_user_existed":"%s","install_dir_existed":"%s"}' \
    "$snapdir/pre-pkgs.txt" "$(wc -l < "$snapdir/pre-pkgs.txt" | tr -d ' ')" "$default_site" \
    "$(command -v nginx >/dev/null 2>&1 && echo yes || echo no)" \
    "$(command -v certbot >/dev/null 2>&1 && echo yes || echo no)" \
    "$go_ok" \
    "$(id blog >/dev/null 2>&1 && echo yes || echo no)" \
    "$([[ -d "$INSTALL_DIR" ]] && echo yes || echo no)")"
}

snapshot_post() {
  # 安装后快照：新带入的 apt 包、域名、创建的路径清单
  local snapdir="${CONF_DIR}/snapshots"
  local newpkgs="[]"
  if [[ -f "$snapdir/pre-pkgs.txt" ]]; then
    dpkg-query -W -f='${Package}\n' 2>/dev/null | sort > "$snapdir/post-pkgs.txt"
    newpkgs=$(comm -13 "$snapdir/pre-pkgs.txt" "$snapdir/post-pkgs.txt" \
      | python3 -c 'import json,sys; print(json.dumps([l.strip() for l in sys.stdin if l.strip()]))' 2>/dev/null || echo '[]')
  fi
  local paths
  paths=$(printf '["%s","%s","%s","%s","/etc/systemd/system/%s.service","%s","%s","%s","%s","/usr/local/bin/blog-domain-apply","/etc/sudoers.d/blog-domain-apply"]' \
    "$BIN_PATH" "$INSTALL_DIR" "$DATA_DIR" "$CONF_DIR" "$SERVICE_NAME" "$NGINX_SITE" "$NGINX_LINK" "$WU_PATH" "$DOCTOR_PATH")
  append_snapshot post "$(printf '{"domain":"%s","deploy_mode":"%s","new_packages":%s,"created_paths":%s,"data_dir":"%s","env_file":"%s","vault_log_cap_mb":10}' \
    "${DOMAIN:-}" "$DEPLOY_MODE" "$newpkgs" "$paths" "$DATA_DIR" "$ENV_FILE")"
}

ask_yn() { # ask_yn "问题" "默认(y/n)" -> 返回 0=yes 1=no
  local question="$1" default="${2:-y}" answer
  if noninteractive; then [[ "$default" == "y" ]]; return; fi
  local hint="[y/n]"; [[ "$default" == "y" ]] && hint="[Y/n]" || hint="[y/N]"
  printf '%s❓ %s%s %s（直接按 y 或 n 即可，无需回车；回车 = 默认）' "$C_YELLOW" "$question" "$C_RESET" "$hint" >&2
  answer=""
  local read_done=0
  if stty -g < /dev/tty > /dev/null 2>&1; then
    # 单键读取：手机/网页版 SSH 经常不发回车换行，按单个键立即作答
    local old_stty
    old_stty="$(stty -g < /dev/tty)"
    stty -icanon < /dev/tty 2>/dev/null
    if IFS= read -r -n 1 -t "${ASK_TIMEOUT:-180}" answer < /dev/tty 2>/dev/null; then
      # 吃掉用户随后可能补按的字符（如 yes 的 es \r），避免带到下一个问题
      while IFS= read -r -n 1 -t 0.2 _ < /dev/tty 2>/dev/null; do :; done
    else
      printf '\n' >&2; warn "等待输入超时（${ASK_TIMEOUT:-180}s），按默认「${default}」继续。"
    fi
    stty "$old_stty" < /dev/tty 2>/dev/null
    read_done=1
  fi
  if [[ "$read_done" -eq 0 ]]; then
    if IFS= read -r -t "${ASK_TIMEOUT:-180}" answer < /dev/tty 2>/dev/null; then :; else
      printf '\n' >&2; warn "等待输入超时（${ASK_TIMEOUT:-180}s），按默认「${default}」继续。"
      answer="$default"
    fi
  fi
  answer="$(printf '%s' "$answer" | tr '[:upper:]' '[:lower:]' | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  answer="${answer:-$default}"
  case "$answer" in
    y|yes)   ok "已按「是」继续。"; return 0 ;;
    n|no)    ok "已按「否」继续。";  return 1 ;;
    *)       warn "未识别输入「${answer}」，按默认「${default}」继续。"
             [[ "$default" == "y" ]] ;;
  esac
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

usage() { sed -n '2,33p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }

# ---------- 参数解析 ----------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)         OPT_DOMAIN="${2:?--domain 需要一个值}"; shift 2 ;;
    --cf)             OPT_CF="${2:?--cf 需要 yes|no}"; shift 2 ;;
    --nip)            OPT_NIP="${2:?--nip 需要 yes|no}"; shift 2 ;;
    --reset-password) OPT_RESET_PASSWORD="${2:?--reset-password 需要一个值}"; shift 2 ;;
    --admin-password) OPT_ADMIN_PASSWORD="${2:?--admin-password 需要一个值}"; shift 2 ;;
    --name)           OPT_NAME="${2:?--name 需要一个值}"; shift 2 ;;
    --backend)        OPT_BACKEND="${2:?--backend 需要 go|node}"; shift 2 ;;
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
  append_snapshot uninstall_keep '{"note":"开始保留卸载"}' 2>/dev/null || true
  log "开始卸载（保留数据与配置）……"
  systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
  systemctl daemon-reload || true
  rm -f "$NGINX_SITE" "$NGINX_LINK"
  nginx -t 2>/dev/null && systemctl reload nginx || true
  rm -f "$BIN_PATH" "$WU_PATH" "$DOCTOR_PATH"
  rm -f /usr/local/bin/blog-domain-apply /etc/sudoers.d/blog-domain-apply
  rm -f "$DEPLOY_LOG" "$APT_LOG" "$GO_BUILD_LOG"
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

# 干净卸载：删除程序 + 配置 + 服务 + 数据 + 日志 + 用户，并按安装快照还原系统状态
do_clean_uninstall() {
  log "干净卸载：停止服务并收集快照……"
  systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
  systemctl daemon-reload || true

  # 先把快照里要用到的信息全部读出来，再删文件
  local pre_line post_line cert_domain new_pkgs
  pre_line=$(grep '"phase":"pre"' "$SNAPSHOT_LOG" 2>/dev/null | tail -1)
  post_line=$(grep '"phase":"post"' "$SNAPSHOT_LOG" 2>/dev/null | tail -1)
  cert_domain=$(printf '%s' "$post_line" | sed -n 's/.*"domain":"\([^"]*\)".*/\1/p')
  new_pkgs=$(printf '%s' "$post_line" | python3 -c 'import json,sys
line = sys.stdin.read().strip()
try:
    obj = json.loads(line)
    print(" ".join(obj.get("data", {}).get("new_packages", [])))
except Exception:
    print("")' 2>/dev/null || true)

  local default_site
  default_site=$(printf '%s' "$pre_line" | sed -n 's/.*"default_site_enabled":"\([a-z]*\)".*/\1/p')

  append_snapshot uninstall_clean '{"note":"开始干净卸载"}'

  # 1) nginx：删博客站点；若安装前系统有默认站点则恢复
  rm -f "$NGINX_SITE" "$NGINX_LINK"
  if [[ "$default_site" == "yes" ]] && [[ -f /etc/nginx/sites-available/default ]]; then
    ln -s /etc/nginx/sites-available/default /etc/nginx/sites-enabled/default 2>/dev/null && ok "已恢复安装前的 nginx 默认站点" || ok "安装前存在默认站点（保留现有 sites-enabled/default）"
  fi
  nginx -t >/dev/null 2>&1 && systemctl reload nginx || true

  # 2) 安装期创建的程序/助手/快捷命令
  rm -f "$BIN_PATH" "$WU_PATH" "$DOCTOR_PATH"
  rm -f /usr/local/bin/blog-domain-apply /etc/sudoers.d/blog-domain-apply
  rm -rf "$INSTALL_DIR"
  rm -rf /etc/ssl/blog          # cf 模式自签源站证书（若创建过）
  rm -rf /var/www/certbot       # certbot webroot（若创建过）
  rm -f "$CRED_FILE"

  # 3) Let's Encrypt 域名证书：干净卸载时询问（默认删——这是博客自己的证书）
  if [[ -n "$cert_domain" && -d "/etc/letsencrypt/live/$cert_domain" ]]; then
    if noninteractive; then
      warn "检测到 Let's Encrypt 证书 /etc/letsencrypt/live/${cert_domain}，非交互模式默认保留（certbot delete --cert-name ${cert_domain} 可手动删除）"
    else
      if ask_yn "删除 Let's Encrypt 证书 ${cert_domain} 吗？（恢复到安装前状态）" "y"; then
        certbot delete --cert-name "$cert_domain" --non-interactive >/dev/null 2>&1 && ok "已删除证书 ${cert_domain}" || warn "证书删除失败，请手动执行 certbot delete --cert-name ${cert_domain}"
      fi
    fi
  fi

  # 4) apt：安装期新带入的包，询问是否一并 purge（默认否，避免误伤共享软件）
  if [[ -n "$new_pkgs" ]]; then
    warn "本次安装新带入的 apt 包："
    echo "      $new_pkgs"
    if ! noninteractive; then
      if ask_yn "也卸载这些 apt 包吗？（⚠ 与其它软件共享的包会被一并移除）" "n"; then
        # shellcheck disable=SC2086
        apt-get purge -y $new_pkgs >/dev/null 2>&1 || warn "部分 apt 包未能卸载"
        apt-get autoremove -y >/dev/null 2>&1 || true
        ok "已卸载新带入的 apt 包"
      fi
    else
      warn "非交互模式：apt 包默认保留（不影响干净语义的文件/数据清理）"
    fi
  fi

  # 5) 日志（部署日志 / 快照日志）
  rm -f "$DEPLOY_LOG" "$APT_LOG" "$GO_BUILD_LOG"
  rm -f "$DATA_DIR"/vault.jsonl*

  # 6) 数据 / 配置 / 系统用户（干净卸载必删）
  rm -rf "$DATA_DIR" "$CONF_DIR"
  userdel "$APP_USER" 2>/dev/null || true
  rm -f "$SNAPSHOT_LOG"
  ok "干净卸载完成：程序、配置、数据、日志、用户均已移除，系统已恢复到安装前状态。"
}

if [[ $UNINSTALL -eq 1 ]]; then
  banner
  if [[ $PURGE -eq 1 ]]; then
    do_clean_uninstall
  else
    do_uninstall
  fi
  exit 0
fi

banner
tip_unattended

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
    answer="$(printf '%s' "$answer" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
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

# ---------- 后端实现选择（--backend / BLOG_BACKEND；更新时默认沿用已安装的） ----------
if [[ -z "$OPT_BACKEND" && -f "$ENV_FILE" ]]; then
  OPT_BACKEND="$(grep -E '^BLOG_BACKEND=' "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- || true)"
fi
OPT_BACKEND="${OPT_BACKEND:-go}"
case "$OPT_BACKEND" in
  go|node) ;;
  *) die "--backend 只能是 go 或 node（收到：${OPT_BACKEND}）" ;;
esac
log "后端实现：${OPT_BACKEND}（go=单二进制；node=Node.js 运行时）"

# 安装前快照（失败不阻塞部署）
mkdir -p "${CONF_DIR}/snapshots" 2>/dev/null || true
chmod 700 "$CONF_DIR" 2>/dev/null || true
snapshot_pre || warn "安装前快照写入失败（不影响部署）"
echo

# =============================================================================
# 第 1 步：网络探测 + 决定对外地址
# =============================================================================
progress 1 "探测公网地址"
PUBLIC_IPV4="$(curl -fsS --max-time 8 https://api.ipify.org 2>/dev/null || curl -fsS --max-time 8 https://ifconfig.me 2>/dev/null || true)"
[[ -n "${PUBLIC_IPV4:-}" ]] || PUBLIC_IPV4="$(hostname -I 2>/dev/null | awk '{print $1}')"
[[ -n "${PUBLIC_IPV4:-}" ]] && ok "检测到 IPv4: ${PUBLIC_IPV4}" || warn "未能自动检测 IPv4（将使用 127.0.0.1 占位，Nginx 仍可正常工作）"

DOMAIN=""
ADMIN_DOMAIN=""
CF_PROXIED=0
USE_NIP=0
STATE_FILE="${CONF_DIR}/.deploy-state"   # 上次部署选择，保证重跑不换域名
STATE_DOMAIN=""; STATE_CF="0"; STATE_IP_MODE=""; STATE_NAME=""; STATE_ADMIN_DOMAIN=""
if [[ -f "$STATE_FILE" ]]; then
  STATE_DOMAIN="$(sed -n 's/^DOMAIN=//p' "$STATE_FILE" | head -1)"
  STATE_CF="$(sed -n 's/^CF_PROXIED=//p' "$STATE_FILE" | head -1 || echo 0)"
  STATE_IP_MODE="$(sed -n 's/^IP_MODE=//p' "$STATE_FILE" | head -1)"
  STATE_NAME="$(sed -n 's/^NAME=//p' "$STATE_FILE" | head -1)"
  STATE_ADMIN_DOMAIN="$(sed -n 's/^ADMIN_DOMAIN=//p' "$STATE_FILE" | head -1)"
fi

if [[ -n "$OPT_DOMAIN" ]]; then
  DOMAIN="$OPT_DOMAIN"
  ADMIN_DOMAIN="$OPT_DOMAIN"
  ok "使用指定域名: ${DOMAIN}（博客与管理面板共用同一域名，管理面板通过 /admin 访问）"
elif [[ -n "$STATE_DOMAIN" ]]; then
  DOMAIN="$STATE_DOMAIN"
  ADMIN_DOMAIN="${STATE_ADMIN_DOMAIN:-$STATE_DOMAIN}"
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
      ADMIN_DOMAIN="$DOMAIN"
    fi
  fi
fi

# 无域名：按需生成两个随机前缀的 nip.io 地址（一个博客、一个管理面板）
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
  # 两个独立随机前缀，不带固定前缀（如 blog-），避免泄露用途
  BLOG_PREFIX="$(openssl rand -hex 4)"
  ADMIN_PREFIX="$(openssl rand -hex 4)"
  DOMAIN="${BLOG_PREFIX}.${PUBLIC_IPV4}.nip.io"
  ADMIN_DOMAIN="${ADMIN_PREFIX}.${PUBLIC_IPV4}.nip.io"
  ok "已生成 nip.io 地址：博客 ${DOMAIN} / 管理面板 ${ADMIN_DOMAIN}"
fi

# 域名需要询问 CF 橙色云时才询问（state 沿用 / --cf 显式给定则不重复问）
if [[ -n "$DOMAIN" ]]; then
  if [[ -z "$OPT_DOMAIN" && "$DOMAIN" == "$STATE_DOMAIN" && "$ADMIN_DOMAIN" == "$STATE_ADMIN_DOMAIN" ]]; then
    : # 沿用上次部署，CF 设置也随 state 沿用
  else
    case "$OPT_CF" in
      yes) CF_PROXIED=1 ;;
      no)  CF_PROXIED=0 ;;
      ask) ask_yn "域名套了 Cloudflare 橙色云（小黄云）吗？" "n" && CF_PROXIED=1 || CF_PROXIED=0 ;;
    esac
  fi
fi

# 对外访问地址 & 反代目标（两个独立地址：博客 + 管理面板）
if [[ -n "$DOMAIN" ]]; then
  BLOG_BASE_URL="https://${DOMAIN}"
  if [[ "$ADMIN_DOMAIN" == "$DOMAIN" ]]; then
    ADMIN_BASE_URL="https://${DOMAIN}/admin"
  else
    ADMIN_BASE_URL="https://${ADMIN_DOMAIN}"
  fi
  PUBLIC_BASE_URL="$BLOG_BASE_URL"
  COOKIE_SECURE=true
  if [[ $CF_PROXIED -eq 1 ]]; then
    TLS_MODE="cf"        # 源站自签 443 + 80，CF 模式下边缘 TLS 由 CF 提供，地址立即可用
  else
    TLS_MODE="acme"      # certbot HTTP-01 签发受信证书（签发成功后再给出最终 HTTPS 地址）
  fi
  # 地址在 Nginx/certbot 配置完成后统一打印（见第 8 步）
else
  BLOG_BASE_URL="http://${PUBLIC_IPV4:-127.0.0.1}"
  ADMIN_BASE_URL="http://${PUBLIC_IPV4:-127.0.0.1}/admin"
  PUBLIC_BASE_URL="$BLOG_BASE_URL"
  COOKIE_SECURE=false
  TLS_MODE="http"        # 纯 IP，裸 HTTP
  ok "博客地址: ${BLOG_BASE_URL} / 管理面板: ${ADMIN_BASE_URL}（纯 HTTP，立即可用）"
fi

# =============================================================================
# 站点名（RSS 标题、前后台显示；可用 --name 覆盖，重跑沿用上次）
# =============================================================================
if [[ -n "$OPT_NAME" ]]; then
  SITE_NAME="$OPT_NAME"
elif [[ -n "$STATE_NAME" ]]; then
  SITE_NAME="$STATE_NAME"
  ok "沿用上次部署的站点名: ${SITE_NAME}（需要更换请显式传 --name 或在管理面板→设置中修改）"
else
  SITE_NAME="我的博客"
  log "站点名: ${SITE_NAME}（可在管理员面板 → 设置 中修改，安装时不再询问）"
fi
SITE_NAME="${SITE_NAME//$'\n'/}"; SITE_NAME="${SITE_NAME//$'\r'/}"   # EnvironmentFile 不允许换行
[[ -n "$SITE_NAME" ]] || SITE_NAME="我的博客"

# =============================================================================
# 第 2 步：系统依赖
# =============================================================================
progress 2 "安装系统依赖（apt）"
export DEBIAN_FRONTEND=noninteractive
mkdir -p "$LOG_DIR"
: > "$APT_LOG"

# 清理可能残留的 apt/dpkg 锁（系统自动更新或之前中断的 apt 会留下锁文件）
rm -f /var/lib/apt/lists/lock /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock 2>/dev/null || true
dpkg --configure -a >/dev/null 2>&1 || true

# 合并 update + install 为一个进度步骤，避免两个进度条重叠
{
  apt-get update -qq >>"$APT_LOG" 2>&1 && \
  DEPS_PKGS="ca-certificates curl git openssl sqlite3 sudo nginx certbot python3-certbot-nginx"
  [[ "$OPT_BACKEND" == "go" ]] && DEPS_PKGS="$DEPS_PKGS golang-go"
  # shellcheck disable=SC2086
  apt-get install -y -qq $DEPS_PKGS \
    >>"$APT_LOG" 2>&1
} || { tail -n 30 "$APT_LOG" >&2; die "apt 安装失败（update 或 install 失败），详见 ${APT_LOG}"; }
cap_file "$APT_LOG" 4194304
ok "系统依赖就绪"

# =============================================================================
# 第 3 步：后端工具链（go → Go；node → Node.js ≥22.5）
# =============================================================================
if [[ "$OPT_BACKEND" == "node" ]]; then
progress 3 "检查 / 安装 Node.js 工具链（需要 >= 22.5）"
node_version_ok() { # node_version_ok <node二进制> —— 版本 >= 22.5（node:sqlite 需要）
  local v major minor
  v="$("$1" --version 2>/dev/null | tr -d 'v')"   # 形如 22.22.3
  major="${v%%.*}"; minor="${v#*.}"; minor="${minor%%.*}"
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  (( major > 22 || (major == 22 && minor >= 5) ))
}
NODE_BIN=""
if command -v node >/dev/null 2>&1 && node_version_ok "$(command -v node)"; then
  NODE_BIN="$(command -v node)"
fi
if [[ -z "$NODE_BIN" ]]; then
  log "未检测到满足要求的 Node.js（>= 22.5），安装官方 tarball……"
  NODE_ARCH="$(dpkg --print-architecture 2>/dev/null || uname -m)"
  case "$NODE_ARCH" in
    amd64|x86_64) NODE_ARCH=x64 ;;
    arm64|aarch64) NODE_ARCH=arm64 ;;
    *) die "不支持的 CPU 架构：${NODE_ARCH}（Node 官方 tarball 仅 x64/arm64）" ;;
  esac
  command -v xz >/dev/null 2>&1 || { export DEBIAN_FRONTEND=noninteractive; apt-get install -y -qq xz-utils >/dev/null 2>&1 || true; }
  NODE_TAG="$(curl -fsSL --retry 3 --max-time 20 https://nodejs.org/dist/index.json 2>/dev/null \
    | grep -oE '"version":"v22\.[0-9]+\.[0-9]+"' | head -1 | sed 's/.*:"//;s/"//')"
  NODE_TAG="${NODE_TAG:-v22.14.0}"   # 兜底：已知存在的 v22 LTS
  NODE_TARBALL="${NODE_TAG}-linux-${NODE_ARCH}.tar.xz"
  curl -fsSL --retry 3 "https://nodejs.org/dist/${NODE_TAG}/${NODE_TARBALL}" -o "/tmp/${NODE_TARBALL}" \
    || die "下载 Node.js 工具链失败（https://nodejs.org/dist/${NODE_TAG}/）"
  tar -C /usr/local --strip-components=1 -xJf "/tmp/${NODE_TARBALL}" \
    --wildcards 'bin/*' 'lib/*' 'include/*' 'share/*' || die "解压 Node.js 工具链失败"
  rm -f "/tmp/${NODE_TARBALL}"
  NODE_BIN="$(command -v node || echo /usr/local/bin/node)"
fi
node_version_ok "$NODE_BIN" || die "Node.js 版本过旧（需要 >= 22.5）：$($NODE_BIN --version)"
ok "Node.js: $($NODE_BIN --version)"
else
progress 3 "检查 / 安装 Go 工具链"
# backend-go/go.mod 要求 go >= 1.22；Debian 12 apt 的 golang-go 只有 1.19，
# 版本不足（或缺失）时从官方 tarball 安装到 /usr/local/go（PATH 优先于 apt 旧版）。
GO_MIN_MAJOR=1
GO_MIN_MINOR=22
go_version_ok() { # go_version_ok <go二进制> —— 版本 >= 1.22
  local v major minor
  v="$("$1" version 2>/dev/null | awk '{print $3}')"   # 形如 go1.22.12
  v="${v#go}"
  major="${v%%.*}"; minor="${v#*.}"; minor="${minor%%.*}"
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  (( major > GO_MIN_MAJOR || (major == GO_MIN_MAJOR && minor >= GO_MIN_MINOR) ))
}
GO_BIN=""
if command -v go >/dev/null 2>&1 && go_version_ok "$(command -v go)"; then
  GO_BIN="$(command -v go)"
fi
if [[ -z "$GO_BIN" ]]; then
  log "未检测到满足要求的 Go（>= ${GO_MIN_MAJOR}.${GO_MIN_MINOR}），安装官方 tarball……"
  GO_ARCH="$(dpkg --print-architecture 2>/dev/null || uname -m)"
  case "$GO_ARCH" in
    amd64|x86_64) GO_ARCH=amd64 ;;
    arm64|aarch64) GO_ARCH=arm64 ;;
    *) die "不支持的 CPU 架构：${GO_ARCH}（Go 官方 tarball 仅 amd64/arm64）" ;;
  esac
  GO_TARBALL="go1.22.12.linux-${GO_ARCH}.tar.gz"
  curl -fsSL --retry 3 "https://dl.google.com/go/${GO_TARBALL}" -o "/tmp/${GO_TARBALL}" \
    || die "下载 Go 工具链失败（https://dl.google.com/go/${GO_TARBALL}）"
  rm -rf /usr/local/go
  tar -C /usr/local -xzf "/tmp/${GO_TARBALL}" || die "解压 Go 工具链失败"
  rm -f "/tmp/${GO_TARBALL}"
  ln -sf /usr/local/go/bin/go /usr/local/bin/go
  GO_BIN=/usr/local/go/bin/go
fi
go_version_ok "$GO_BIN" || die "Go 版本过旧（需要 >= ${GO_MIN_MAJOR}.${GO_MIN_MINOR}）：$($GO_BIN version)"
ok "Go: $($GO_BIN version)"

# ---------- Go 编译优化（对低性能 / 小内存 VPS 尤其重要）----------
# 并行编译数：优先环境变量 BLOG_GO_BUILD_JOBS；否则按可用内存估算
#   512MB 以下 → 1 并行；1GB 以下 → 2；否则取 nproc（上限 4）
GO_BUILD_JOBS="${BLOG_GO_BUILD_JOBS:-}"
if [[ -z "$GO_BUILD_JOBS" ]]; then
  mem_kb="$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
  if [[ "$mem_kb" -lt 524288 ]]; then
    GO_BUILD_JOBS=1
  elif [[ "$mem_kb" -lt 1048576 ]]; then
    GO_BUILD_JOBS=2
  else
    nproc_val="$(nproc 2>/dev/null || echo 4)"
    GO_BUILD_JOBS="$(( nproc_val < 4 ? nproc_val : 4 ))"
  fi
fi
export GO_BUILD_JOBS
export GOMAXPROCS="$GO_BUILD_JOBS"
log "go 编译并行数: ${GO_BUILD_JOBS} (GOMAXPROCS=$GOMAXPROCS)"
fi   # [[ "$OPT_BACKEND" == "node" ]] else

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
# 第 5 步：编译 / 安装后端
# =============================================================================
if [[ "$OPT_BACKEND" == "go" ]]; then
progress 5 "编译 Go 后端（release，首次约 1~3 分钟）"
# GOFLAGS=-mod=mod：仓库不带 go.sum（本地可离线 replace 构建），
# 服务器首次构建时联网补全 go.sum。
export GOFLAGS="-mod=mod"
export GOCACHE="$INSTALL_DIR/.cache"
mkdir -p "$INSTALL_DIR/.cache"
: > "$GO_BUILD_LOG"
heartbeat_run "go build" "$GO_BUILD_LOG" bash -c 'cd "$1/backend-go" && exec "$2" build -tags fts5 -ldflags "-s -w" -o "$3" .' _ "$INSTALL_DIR" "$GO_BIN" "$BIN_PATH" "$GO_BUILD_LOG" \
  || { tail -n 30 "$GO_BUILD_LOG" >&2; die "go build 失败，详见 ${GO_BUILD_LOG}"; }
cap_file "$GO_BUILD_LOG" 4194304
chmod 755 "$BIN_PATH"
ok "Go 后端已编译并安装到 ${BIN_PATH}"
else
progress 5 "安装 Node.js 后端依赖（npm ci）"
[[ -f "$INSTALL_DIR/backend-node/package.json" ]] || die "未找到 backend-node/package.json（源码不完整）"
command -v npm >/dev/null 2>&1 || die "npm 未找到（Node.js 官方 tarball 自带 npm；若用系统包请安装 npm）"
NODE_PATH_DIR="$INSTALL_DIR/backend-node"
npm_install_deps() { # npm_install_deps [额外 npm 参数]
  (cd "$NODE_PATH_DIR" && npm ci --omit=dev --no-audit --no-fund "$@")
}
if ! heartbeat_run "npm ci" "$GO_BUILD_LOG" bash -c 'cd "$1" && exec npm ci --omit=dev --no-audit --no-fund' _ "$NODE_PATH_DIR" "$GO_BUILD_LOG"; then
  warn "默认 npm 源安装失败，切换 npmmirror 镜像重试……"
  heartbeat_run "npm ci (npmmirror)" "$GO_BUILD_LOG" bash -c 'cd "$1" && exec npm ci --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com' _ "$NODE_PATH_DIR" "$GO_BUILD_LOG" \
    || { tail -n 30 "$GO_BUILD_LOG" >&2; die "npm ci 失败，详见 ${GO_BUILD_LOG}"; }
fi
cap_file "$GO_BUILD_LOG" 4194304
# 统一入口包装：Wu / doctor / systemd 全部继续用 ${BIN_PATH}
cat > "$BIN_PATH" <<WRAP
#!/bin/sh
# 博客后端启动包装（node 后端）—— 由 install.sh 生成
exec ${NODE_BIN} --experimental-sqlite ${INSTALL_DIR}/backend-node/server.js "\$@"
WRAP
chmod 755 "$BIN_PATH"
ok "Node.js 后端已安装（入口 ${BIN_PATH} → backend-node/server.js）"
fi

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

# 管理员密码：已有配置则复用；--reset-password 强制重置；--admin-password 首次指定
# 全新安装且未指定：不再预生成随机密码 —— 首次进入 /admin 时由面板引导，
#   可选择「不设置密码直接进入」（持续不安全提醒）或「自动生成密码」。
GENERATED_PASSWORD=""
FIRST_RUN_NO_PASSWORD=0
if [[ -n "$OPT_RESET_PASSWORD" ]]; then
  [[ ${#OPT_RESET_PASSWORD} -ge 8 ]] || die "--reset-password 至少 8 个字符"
  RESET_PW="$OPT_RESET_PASSWORD"
elif [[ ! -f "$ENV_FILE" ]]; then
  if [[ -n "$OPT_ADMIN_PASSWORD" ]]; then
    [[ ${#OPT_ADMIN_PASSWORD} -ge 8 ]] || die "--admin-password 至少 8 个字符"
    ADMIN_PW="$OPT_ADMIN_PASSWORD"
  else
    FIRST_RUN_NO_PASSWORD=1
  fi
fi

# =============================================================================
# 网络探测（仅提示，不改变安装行为）：服务器是否位于中国大陆 + Telegram 直连是否可达
#   结果写入 blog.env 的 BLOG_TG_NETWORK / BLOG_TG_DIRECT，供管理面板「Telegram 代理」卡片提示；
#   绝不阻断安装，也不自动安装/配置任何代理。
# =============================================================================
BLOG_TG_NETWORK=unknown
BLOG_TG_DIRECT=unknown
for geo_url in "https://ipinfo.io/json" "https://ipwho.is/json" "http://ip-api.com/json/?fields=countryCode"; do
  geo_body="$(curl -fsS -m 4 "$geo_url" 2>/dev/null || true)"
  [[ -n "$geo_body" ]] || continue
  geo_code="$(printf '%s' "$geo_body" | grep -oE '"(country|country_code|countryCode)"[[:space:]]*:[[:space:]]*"[A-Za-z]{2}"' | head -1 | grep -oE '[A-Za-z]{2}"$' | tr -d '"' | tr 'a-z' 'A-Z' || true)"
  if [[ -n "$geo_code" ]]; then
    if [[ "$geo_code" == "CN" ]]; then BLOG_TG_NETWORK=cn; else BLOG_TG_NETWORK=intl; fi
    log "服务器位置探测：${geo_code}（来源 ${geo_url}）→ ${BLOG_TG_NETWORK}"
    break
  fi
done
if [[ "$BLOG_TG_NETWORK" == "unknown" ]]; then
  warn "服务器位置自动检测失败（三个探测源都不可达），将按「未知」处理"
fi
tg_code="$(curl -sS -o /dev/null -w '%{http_code}' -m 5 https://api.telegram.org/ 2>/dev/null || echo 000)"
if [[ "$tg_code" != "000" && -n "$tg_code" ]]; then
  BLOG_TG_DIRECT=ok
  log "Telegram 直连检测：可达（HTTP ${tg_code}）"
else
  BLOG_TG_DIRECT=fail
  warn "Telegram 直连检测：不可达（api.telegram.org 无法连通）"
fi
if [[ "$BLOG_TG_NETWORK" == "cn" || "$BLOG_TG_DIRECT" == "fail" ]]; then
  printf '%s
'     "⚠ 网络提示（不影响安装）："     "  检测到服务器位于中国大陆，或 Telegram 直连不通。"     "  如需 Telegram 存储 / 通知，请在安装完成后到："     "  管理面板 → 设置 →「Telegram 代理」配置 SOCKS5/HTTP 代理，"     "  或填入境外节点安装 Xray（仅供保障自己博客与 TG 的通信；注意当地法律风险）。" >&2
fi

{
  echo "# 博客运行时配置 —— 由 install.sh 生成于 ${TS}"
  echo "# 修改后执行：systemctl restart ${SERVICE_NAME}"
  echo "BIND=127.0.0.1:8080"
  echo "DATABASE_URL=sqlite:${DATA_DIR}/blog.db"
  echo "STATIC_DIR=${INSTALL_DIR}/docs"
  echo "PUBLIC_BASE_URL=${PUBLIC_BASE_URL}"
  echo "BLOG_BASE_URL=${BLOG_BASE_URL}"
  echo "ADMIN_BASE_URL=${ADMIN_BASE_URL}"
  echo "SITE_NAME=${SITE_NAME}"
  echo "COOKIE_SECURE=${COOKIE_SECURE}"
  echo "UPLOAD_DIR=${DATA_DIR}/uploads"
  echo "SECRET_FILE=${DATA_DIR}/secret.key"
  echo "GOLANG_LOG=info"
  echo "BLOG_BACKEND=${OPT_BACKEND}"
  echo "BLOG_TG_NETWORK=${BLOG_TG_NETWORK}"
  echo "BLOG_TG_DIRECT=${BLOG_TG_DIRECT}"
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

# 「管理面板安装 Xray」特权助手 + sudoers 白名单（幂等安装）
install -m 0755 -o root -g root "${INSTALL_DIR}/deploy/blog-xray-apply" /usr/local/bin/blog-xray-apply
cat > /etc/sudoers.d/blog-xray-apply.tmp <<SUDOEOF
# 博客：仅放行「带固定参数的 Xray 应用助手」；NOPASSWD 非交互
${APP_USER} ALL=(root) NOPASSWD: /usr/local/bin/blog-xray-apply ${DATA_DIR}/xray-request.json
SUDOEOF
install -m 0440 -o root -g root /etc/sudoers.d/blog-xray-apply.tmp /etc/sudoers.d/blog-xray-apply
rm -f /etc/sudoers.d/blog-xray-apply.tmp
visudo -cf /etc/sudoers.d/blog-xray-apply >/dev/null || die "sudoers 校验失败：/etc/sudoers.d/blog-xray-apply（未应用，请检查语法）"
ok "已安装 Xray 助手 /usr/local/bin/blog-xray-apply（sudoers 白名单已生效；Xray 仅按需从管理面板安装）"

# =============================================================================
# 第 7 步：systemd 单元
# =============================================================================
progress 7 "配置 systemd 服务"
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=Self-hosted Blog ($( [[ "$OPT_BACKEND" == "node" ]] && echo "Node.js" || echo "Go" ) + SQLite)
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

# ---------- 安装 Wu 管理控制台 + blog-doctor 自检工具 ----------
cat > "$WU_CONF" <<WUCONF
# Wu 控制台配置 —— 由 install.sh 生成于 ${TS}，勿手改（升级会重写）
SERVICE_NAME=${SERVICE_NAME}
INSTALL_DIR=${INSTALL_DIR}
DATA_DIR=${DATA_DIR}
CONF_DIR=${CONF_DIR}
ENV_FILE=${ENV_FILE}
NGINX_SITE=${NGINX_SITE}
NGINX_LINK=${NGINX_LINK}
DEPLOY_LOG=${DEPLOY_LOG}
SNAPSHOT_LOG=${SNAPSHOT_LOG}
APP_USER=${APP_USER}
BIN_PATH=${BIN_PATH}
DOMAIN=${DOMAIN:-}
ADMIN_DOMAIN=${ADMIN_DOMAIN:-}
WU_PATH=${WU_PATH}
DOCTOR_PATH=${DOCTOR_PATH}
WUCONF
chmod 600 "$WU_CONF"
for pair in "wu:${WU_PATH}" "blog-doctor:${DOCTOR_PATH}"; do
  src="${pair%%:*}"; dst="${pair##*:}"
  if [[ -f "${INSTALL_DIR}/deploy/${src}" ]]; then
    install -m 0755 -o root -g root "${INSTALL_DIR}/deploy/${src}" "$dst"
  else
    warn "未找到 ${INSTALL_DIR}/deploy/${src}，跳过安装 Wu 组件（不影响博客本身）"
  fi
done
bash -n "$WU_PATH" 2>/dev/null && ok "已安装 Wu 控制台（输入 Wu 回车进入；含自检/日志/卸载菜单）" || warn "Wu 语法校验未通过"

# =============================================================================
# 第 8 步：Nginx 反代 + HTTPS
# =============================================================================
progress 8 "配置 Nginx 反向代理 / HTTPS"
SKIP_NGINX_WRITE=0

# 生成一段 nginx server 块（监听 80，代理到后端 8080）
write_nginx_server_block() {
  local name="$1" extra="$2"
  cat <<EOF
server {
    listen 80;
    ${extra:-}
    server_name ${name:-_};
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

# 生成一个或两个 http server 块（博客域名 + 可选的管理面板域名）
write_nginx_http_block() {
  write_nginx_server_block "$1" "${2:-}"
  if [[ -n "${3:-}" && "$3" != "$1" ]]; then
    write_nginx_server_block "$3" "${2:-}"
  fi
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
      write_nginx_http_block "$DOMAIN" "" "$ADMIN_DOMAIN" > "$NGINX_SITE"
      ln -sf "$NGINX_SITE" "$NGINX_LINK"
      nginx -t && systemctl reload nginx
      log "调用 certbot 签发 Let's Encrypt 证书（HTTP-01）……"
      if certbot --nginx -d "$DOMAIN" -d "$ADMIN_DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect; then
        ok "HTTPS 证书签发成功"
      else
        warn "certbot 签发失败（常见原因：域名未解析到本机 / 80 端口未放行 / LE 频率限制）。已回退为 HTTP。"
        TLS_MODE="acme-failed"
        # 回退后 RSS 等链接与 Cookie 安全标记也要换成 http，避免指向不可用的 https
        sed -i -E "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=http://${DOMAIN}|; s|^BLOG_BASE_URL=.*|BLOG_BASE_URL=http://${DOMAIN}|; s|^ADMIN_BASE_URL=.*|ADMIN_BASE_URL=http://${ADMIN_DOMAIN}|; s|^COOKIE_SECURE=.*|COOKIE_SECURE=false|" "$ENV_FILE"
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
EOF
# 管理面板独立域名（80 端口 HTTP，仅当两个域名不同时）
if [[ "$ADMIN_DOMAIN" != "$DOMAIN" ]]; then
cat >> "$NGINX_SITE" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${ADMIN_DOMAIN};
    client_max_body_size 16m;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
fi
cat >> "$NGINX_SITE" <<EOF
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

# 部署完成后统一给出最终可用地址（certbot 签发成功或回退 HTTP 后，地址才真正可用）
if [[ -n "$DOMAIN" ]]; then
  if [[ "$TLS_MODE" == "cf" ]]; then
    echo
    ok "最终地址：博客 ${BLOG_BASE_URL} / 管理面板 ${ADMIN_BASE_URL}（HTTPS，Cloudflare 橙色云）"
  elif [[ "$TLS_MODE" == "acme" ]]; then
    echo
    ok "最终地址：博客 ${BLOG_BASE_URL} / 管理面板 ${ADMIN_BASE_URL}（HTTPS，Let's Encrypt 证书已签发）"
  else
    # acme-failed 或 http
    echo
    ok "最终地址：博客 ${BLOG_BASE_URL} / 管理面板 ${ADMIN_BASE_URL}（HTTP）"
  fi
else
  ok "最终地址：博客 ${BLOG_BASE_URL} / 管理面板 ${ADMIN_BASE_URL}（纯 HTTP）"
fi

ok "Nginx 已生效"

# 持久化部署选择（下次重跑沿用，IP/nip 不再失忆）
{
  printf 'DOMAIN=%s\n' "$DOMAIN"
  printf 'ADMIN_DOMAIN=%s\n' "$ADMIN_DOMAIN"
  printf 'CF_PROXIED=%s\n' "$CF_PROXIED"
  printf 'IP_MODE=%s\n' "$([[ -z "$DOMAIN" ]] && echo 1 || echo 0)"
  printf 'TLS_MODE=%s\n' "$TLS_MODE"
  printf 'NAME=%s\n' "$SITE_NAME"
} > "$STATE_FILE"
chmod 600 "$STATE_FILE"

# ---------- 日志上限：journald 硬上限 + 部署日志截断（防小盘被日志写爆） ----------
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/50-blog.conf <<'JCONF'
[Journal]
SystemMaxUse=64M
RuntimeMaxUse=32M
JCONF
systemctl restart systemd-journald 2>/dev/null || true
journalctl --vacuum-size=64M >/dev/null 2>&1 || true
cap_file "$APT_LOG" 4194304
cap_file "$GO_BUILD_LOG" 4194304
cap_file "$DEPLOY_LOG" 4194304
cap_file "$SNAPSHOT_LOG" 5242880
ok "日志上限已生效（journald ≤64MB；部署/快照日志 ≤4/5MB；vault.jsonl 后端自动 10MB 轮转）"

# ---------- 安装后快照 ----------
snapshot_post || warn "安装后快照写入失败（不影响使用）"

# =============================================================================
# 收尾：凭据文件 + 总结
# =============================================================================
PW_LINE=""
if [[ -n "$GENERATED_PASSWORD" ]]; then
  PW_LINE="$GENERATED_PASSWORD"          # 随机生成的密码：写入文件方便取用
elif [[ -n "${RESET_PW:-}" ]]; then
  PW_LINE="（您通过 --reset-password 指定，出于安全未记录）"
elif [[ $FIRST_RUN_NO_PASSWORD -eq 1 ]]; then
  PW_LINE="（首次进入 /admin 选择：不设置密码直接进入 / 自动生成密码）"
fi
if [[ -n "$PW_LINE" ]]; then
  umask 077
  {
    echo "博客 · 部署凭据（$(date '+%F %T')）"
    echo "────────────────────────────"
    echo "站点名:     ${SITE_NAME}"
    echo "博客前台:   ${BLOG_BASE_URL}/"
    echo "管理员面板: ${ADMIN_BASE_URL}"
    echo "管理员密码: ${PW_LINE}"
    echo "数据库:     ${DATA_DIR}/blog.db"
    echo "配置:       ${ENV_FILE}"
    echo "服务管理:   systemctl {status,restart} ${SERVICE_NAME}"
    echo "日志:       journalctl -u ${SERVICE_NAME} -f"
  } > "$CRED_FILE"
  chmod 600 "$CRED_FILE"
fi

echo
log "${C_GREEN}${C_BOLD}部署完成！${C_RESET}（模式：$(case "$DEPLOY_MODE" in fresh) echo "全新安装";; update) echo "更新（保留数据）";; *) echo "重装后全新安装";; esac)） · 输入 Wu 进入管理控制台"
echo "  ${C_BOLD}博客前台${C_RESET}   ${BLOG_BASE_URL}/"
echo "  ${C_BOLD}管理员面板${C_RESET} ${ADMIN_BASE_URL}"
[[ -n "$GENERATED_PASSWORD" ]] && echo "  ${C_BOLD}管理员密码${C_RESET} ${C_YELLOW}${GENERATED_PASSWORD}${C_RESET}  (已保存到 ${CRED_FILE})"
[[ $FIRST_RUN_NO_PASSWORD -eq 1 ]] && echo "  ${C_BOLD}首次进入 /admin${C_RESET} 可选择：${C_YELLOW}不设置密码直接进入${C_RESET}（持续不安全提示）或 ${C_YELLOW}自动生成密码${C_RESET}"
[[ $FIRST_RUN_NO_PASSWORD -eq 1 ]] && echo "             （也可以直接手动输入密码登录 —— 设置密码后本提示与横幅即消失）"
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
