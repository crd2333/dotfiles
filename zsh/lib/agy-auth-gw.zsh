# agy-auth wrapper: adds `agy-auth gateway on|off|status` and a rotate fallback.
#
# gateway on|off|status
#   Flips the `gateway.enabled` boolean in two places:
#     * live config:  ~/.gemini/config/config.json (the Antigravity app 2.30+ /
#       agy GenAI gateway block; url / apiKey / wireProtocol are never touched)
#     * dotfiles override: ~/dotfiles/config/agy/config.local.json, which
#       merge_json.mjs applies AFTER the tracked source, so re-running the
#       dotfiles setup does not reset the toggle. Skipped when that directory
#       does not exist.
#   Override the paths with AGY_GATEWAY_CONFIG / AGY_GATEWAY_LOCAL_OVERRIDE.
#
# rotate
#   Runs the real `agy-auth rotate` unchanged (stdout/stderr/exit code are
#   preserved) and, when it fails with `no_candidate_available` ("no stored
#   accounts have remaining quota"), turns the gateway on. Set
#   AGY_AUTH_GATEWAY_FALLBACK=0 to only print a hint instead.
#
# Verified against agy 1.5.22:
#   * gateway beats OAuth when it is active
#   * a gateway block WITHOUT `enabled` is treated as ACTIVE, so "off" must be
#     written explicitly as `"enabled": false`
#   * an invalid block is ignored by agy (logged as "Ignoring admin settings")
#     and agy silently falls back to OAuth
#   * agy reads the block at startup: restart agy after toggling
#
# Everything other than `gateway` / `gw` / `rotate` is forwarded to the real
# agy-auth. Global flags may precede the subcommand (`agy-auth --json rotate`).
#
# Proxy: agy-auth talks to Google endpoints (login / rotate / usage / switch /
# list ...), so it runs with the system proxy by default, like
# _coding_agent_with_proxy does for the coding agents:
#   * `--no-proxy` / `--no_proxy` anywhere in the args forces a direct run
#     (proxy variables are unset for that call only).
#   * Pure-local subcommands (help, version, path, import/export, ...) and a
#     bare `agy-auth` never touch the network and skip the proxy.
#   * `gateway` / `gw` only edit JSON files and never use the proxy.

_agy_gw() {
  local mode="${1:-status}"
  case "$mode" in
    on|off|status) ;;
    *) print -u2 -- "usage: agy-auth gateway on|off|status"; return 2 ;;
  esac

  if ! command -v python3 >/dev/null 2>&1; then
    print -u2 -- "python3 is required to edit the gateway config"
    return 1
  fi

  python3 - "${AGY_GATEWAY_CONFIG:-$HOME/.gemini/config/config.json}" \
            "${AGY_GATEWAY_LOCAL_OVERRIDE:-$HOME/dotfiles/config/agy/config.local.json}" \
            "$mode" <<'PY'
import json, os, pathlib, sys, tempfile

live = pathlib.Path(sys.argv[1])
local = pathlib.Path(sys.argv[2]) if sys.argv[2] else None
mode = sys.argv[3]


def load(path):
    raw = path.read_bytes()
    bom = raw.startswith(b"\xef\xbb\xbf")
    text = raw.decode("utf-8-sig").strip() or "{}"
    try:
        cfg = json.loads(text)
    except Exception as exc:
        raise SystemExit(f"{path}: not valid JSON: {exc}")
    if not isinstance(cfg, dict):
        raise SystemExit(f"{path}: top level must be a JSON object")
    return cfg, bom


def save(path, cfg, bom):
    data = (json.dumps(cfg, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    if bom:
        data = b"\xef\xbb\xbf" + data
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".agy-gw-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.chmod(tmp, (path.stat().st_mode & 0o777) if path.exists() else 0o600)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def state(gw):
    if not isinstance(gw, dict):
        return "not configured"
    effective = gw.get("enabled", True)  # absent `enabled` counts as active
    label = "ON" if effective else "off"
    note = "  (no `enabled` key: treated as ON)" if "enabled" not in gw else ""
    return f"{label}  url={gw.get('url', '-')}  wireProtocol={gw.get('wireProtocol', '-')}{note}"


if mode == "status":
    if not live.exists():
        print(f"gateway: not configured ({live} does not exist)")
    else:
        cfg, _ = load(live)
        print(f"gateway: {state(cfg.get('gateway'))}")
    if local is not None:
        if local.exists():
            lcfg, _ = load(local)
            lgw = lcfg.get("gateway")
            print(
                "dotfiles override: enabled={}  ({})".format(
                    (lgw or {}).get("enabled", "unset") if isinstance(lgw, dict) else "unset",
                    local,
                )
            )
        elif local.parent.is_dir():
            print(f"dotfiles override: not present ({local})")
    sys.exit(0)

if not live.exists():
    raise SystemExit(f"{live} does not exist; create it with a gateway block first")

cfg, bom = load(live)
gw = cfg.get("gateway")
if not isinstance(gw, dict) or not gw.get("url"):
    raise SystemExit(
        f"{live} has no usable gateway block (url is required). Add one first, e.g.\n"
        '  {"gateway":{"enabled":true,"url":"http://127.0.0.1:37123/gemini",'
        '"apiKey":"<any placeholder>","wireProtocol":"genai"}}'
    )

value = mode == "on"
gw["enabled"] = value
save(live, cfg, bom)
print(
    "gateway -> ON  (agy uses the gateway; restart agy)"
    if value
    else "gateway -> off (agy uses OAuth; restart agy)"
)

if local is not None and local.parent.is_dir():
    lcfg, lbom = load(local) if local.exists() else ({}, False)
    lgw = lcfg.get("gateway")
    if not isinstance(lgw, dict):
        lgw = {}
        lcfg["gateway"] = lgw
    lgw["enabled"] = value
    save(local, lcfg, lbom)
    print(f"dotfiles override updated: {local}")
elif local is not None:
    print(f"dotfiles override skipped (no {local.parent}); a dotfiles merge may reset the toggle")
PY
}

_agy_gw_fallback() {
  print -u2 -- "agy-auth: every stored account is out of quota (no_candidate_available)"
  if [[ "${AGY_AUTH_GATEWAY_FALLBACK:-1}" == "0" ]]; then
    print -u2 -- "  auto-switch disabled (AGY_AUTH_GATEWAY_FALLBACK=0); run: agy-auth gateway on"
    return 0
  fi
  if _agy_gw on >&2; then
    print -u2 -- "  gateway enabled automatically; run 'agy-auth gateway off' once quota is back"
  else
    print -u2 -- "  could not enable the gateway (see the error above)"
  fi
  return 0
}

_agy_auth_rotate() {
  local has_json=0 arg
  local _agy_auth_proxy_quiet=1
  for arg in "$@"; do
    [[ "$arg" == "--json" ]] && has_json=1
  done

  local outfile="" errfile rc exhausted=0
  errfile=$(mktemp) || return 1
  if (( has_json )); then
    outfile=$(mktemp) || { rm -f -- "$errfile"; return 1 }
    _agy_auth_with_proxy rotate "$@" >"$outfile" 2>"$errfile"
    rc=$?
    cat -- "$outfile"
  else
    _agy_auth_with_proxy rotate "$@" 2>"$errfile"
    rc=$?
  fi
  cat -- "$errfile" >&2

  if (( has_json )); then
    # JSON errors go to stdout: {"schema_version":1,"command":"rotate","error":{"code":...}}
    if python3 -c 'import json, sys
try:
    doc = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
sys.exit(0 if (doc.get("error") or {}).get("code") == "no_candidate_available" else 1)' "$outfile"; then
      exhausted=1
    fi
  elif grep -q "no stored accounts have remaining quota" "$errfile"; then
    exhausted=1
  fi

  [[ -n "$outfile" ]] && rm -f -- "$outfile"
  rm -f -- "$errfile"

  (( exhausted )) && _agy_gw_fallback
  return $rc
}

# Run the real agy-auth with the system proxy enabled by default.
# Mirrors _coding_agent_with_proxy in zsh/.zshrc:
#   --no-proxy / --no_proxy  -> run directly (proxy variables unset)
#   local subcommand / no subcommand -> run directly
#   anything else -> run in a subshell with system_proxy exported
_agy_auth_with_proxy() {
  local local_re='^(help|-h|--help|version|-v|--version|path|paths|clean|alias|config|import|export|remove|rm|status)$'
  local force_no_proxy=0 sub="" arg
  local -a args=()
  local i=1

  for arg in "$@"; do
    if [[ $arg == --no-proxy || $arg == --no_proxy ]]; then
      force_no_proxy=1
    else
      args+=("$arg")
    fi
  done

  # Locate the subcommand, skipping leading global flags (--json, --no-color).
  while (( i <= ${#args} )); do
    arg="${args[$i]}"
    case "$arg" in
      -*) (( i++ )); continue ;;
      *) sub="$arg"; break ;;
    esac
  done

  if (( force_no_proxy )); then
    (unset_proxy > /dev/null 2>&1; command agy-auth "${args[@]}")
  elif [[ -z $sub || $sub =~ $local_re ]]; then
    command agy-auth "${args[@]}"
  else
    # _agy_auth_rotate captures stderr and replays it after stdout, so stay quiet there.
    [[ -n "${_agy_auth_proxy_quiet-}" ]] || echo "Setting agy-auth with proxy..." >&2
    (
      system_proxy > /dev/null 2>&1
      # agy-auth is a Node CLI: keep the uppercase names in sync as well.
      export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy" ALL_PROXY="$all_proxy"
      command agy-auth "${args[@]}"
    )
  fi
}

agy-auth() {
  # Locate the subcommand, skipping leading global flags (--json, --no-color).
  local -a all
  all=("$@")
  local i=1 arg sub=""
  while (( i <= ${#all} )); do
    arg="${all[$i]}"
    case "$arg" in
      -*) (( i++ )); continue ;;
      *) sub="$arg"; break ;;
    esac
  done

  case "$sub" in
    gateway|gw)
      shift $i   # drop the leading flags and the subcommand itself
      _agy_gw "$@"
      ;;
    rotate)
      local -a rest
      rest=("${all[@]}")
      rest[$i]=()   # keep every argument except the subcommand token
      _agy_auth_rotate "${rest[@]}"
      ;;
    *)
      _agy_auth_with_proxy "$@"
      ;;
  esac
}
