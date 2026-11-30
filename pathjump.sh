#!/usr/bin/env bash
# Build and install the pathjump fork of OpenList (backend + the embedded frontend in frontend/).
#
#   ./pathjump.sh install [--data DIR] [--addr ADDR] [--port PORT] [--unit NAME]
#       build, write a systemd user unit (NAME.service, default openlist), start it, and on a fresh
#       data dir ask for the admin name and password. Defaults: --data ~/.local/share/openlist,
#       --addr 127.0.0.1, --port 5244 (only written into a new data dir's config.json).
#   ./pathjump.sh build      tests + frontend build + backend build into bin/openlist
#   ./pathjump.sh deploy     build, then restart openlist.service
#   ./pathjump.sh upstream   merge upstream OpenList (main) and OpenList-Frontend (main, into frontend/)
#
# Needs git, Node.js (pnpm comes through npx at the version package.json pins) and Go (on PATH, or
# through `pixi exec`; GOTOOLCHAIN=auto fetches the version go.mod asks for).
set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
fe="$root/frontend"
unit_name=openlist.service
unit_path="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit_name"

die() { echo "pathjump: $*" >&2; exit 1; }

need_tools() {
  command -v node >/dev/null || die "Node.js is missing (https://nodejs.org, or nvm)"
  pnpm_version=$(node -p 'require(process.argv[1]).packageManager.split("@")[1]' "$fe/package.json")
  pnpm=(npx -y "pnpm@$pnpm_version")
  if command -v go >/dev/null; then
    go=(env GOTOOLCHAIN=auto go)
  elif command -v pixi >/dev/null; then
    go=(env GOTOOLCHAIN=auto pixi exec -s go -- go)
  else
    die "Go is missing (https://go.dev/dl, or pixi)"
  fi
}

build() {
  need_tools
  cd "$fe"
  node --test src/utils/path_jump.test.ts src/utils/workspace.test.ts
  "${pnpm[@]}" install --frozen-lockfile
  "${pnpm[@]}" build

  cd "$root"
  "${go[@]}" test ./internal/db/ ./internal/pathindex/ -run "ViewHistory|UIState|Search|Symlink" -count=1
  "${go[@]}" test ./server/handles/ -run "Pagination" -count=1
  find public/dist -mindepth 1 ! -name README.md -delete
  cp -r "$fe/dist/." public/dist/
  local rev version ldflags
  rev=$(git rev-parse --short HEAD)$(git diff --quiet HEAD || echo -dirty)
  version=$(git describe --tags --abbrev=0 --match 'v*' 2>/dev/null || echo v0)-pathjump
  ldflags="-w -s \
-X 'github.com/OpenListTeam/OpenList/v4/internal/conf.BuiltAt=$(date +'%F %T %z')' \
-X 'github.com/OpenListTeam/OpenList/v4/internal/conf.GitAuthor=DaebangStn' \
-X 'github.com/OpenListTeam/OpenList/v4/internal/conf.GitCommit=$rev' \
-X 'github.com/OpenListTeam/OpenList/v4/internal/conf.Version=$version' \
-X 'github.com/OpenListTeam/OpenList/v4/internal/conf.WebVersion=$rev'"
  mkdir -p bin
  "${go[@]}" build -o bin/openlist.new -ldflags="$ldflags" -tags=jsoniter .
  mv bin/openlist.new bin/openlist
  bin/openlist version
}

install() {
  local data="${XDG_DATA_HOME:-$HOME/.local/share}/openlist" addr=127.0.0.1 port=5244 set_scheme=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --data) data="$2"; shift 2 ;;
      --addr) addr="$2"; set_scheme=1; shift 2 ;;
      --port) port="$2"; set_scheme=1; shift 2 ;;
      --unit) unit_name="$2.service"; unit_path="$(dirname "$unit_path")/$unit_name"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  data="$(mkdir -p "$data" && cd "$data" && pwd)"
  build

  local fresh=0
  if [[ ! -e "$data/config.json" ]]; then
    fresh=1
    # Partial config: OpenList fills every other key with its defaults on first start.
    printf '{\n  "scheme": {\n    "address": "%s",\n    "http_port": %s\n  }\n}\n' "$addr" "$port" > "$data/config.json"
  else
    [[ $set_scheme == 1 ]] && echo "pathjump: $data/config.json exists; its scheme.address / http_port stay as they are" >&2
    addr=$(node -p 'require(process.argv[1]).scheme.address' "$data/config.json")
    port=$(node -p 'require(process.argv[1]).scheme.http_port' "$data/config.json")
  fi

  mkdir -p "$(dirname "$unit_path")"
  [[ -e "$unit_path" ]] && cp "$unit_path" "$unit_path.bak"
  cat > "$unit_path" <<EOF
[Unit]
Description=OpenList (pathjump fork) file viewer
After=network-online.target

[Service]
WorkingDirectory=$data
ExecStart=$root/bin/openlist --data $data server
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable "$unit_name" >/dev/null
  systemctl --user restart "$unit_name"

  local host=$addr
  [[ $host == 0.0.0.0 || $host == "" ]] && host=127.0.0.1
  local url="http://$host:$port"
  for _ in $(seq 50); do curl -fs -o /dev/null "$url/ping" && break; sleep 0.2; done
  curl -fs -o /dev/null "$url/ping" || die "the service did not answer at $url (journalctl --user -u $unit_name)"

  if [[ $fresh == 1 ]]; then
    # A fresh OpenList makes whoever calls /api/public/init/setup first its admin: do it now.
    local user pw
    read -rp "admin name: " user
    read -rsp "admin password (4+ characters): " pw; echo
    node -e 'process.stdout.write(JSON.stringify({username: process.argv[1], password: process.argv[2]}))' "$user" "$pw" |
      curl -fsS -H 'Content-Type: application/json' --data-binary @- "$url/api/public/init/setup" >/dev/null ||
      die "admin setup failed; open $url to finish it"
  fi
  echo "OpenList runs at http://$addr:$port (data $data, unit $unit_path)"
  echo "Add folders in Manage -> Storages (driver Local). To keep it running after logout: loginctl enable-linger $USER"
}

upstream() {
  cd "$root"
  git diff --quiet HEAD || die "commit or stash your changes first"
  git remote get-url upstream >/dev/null 2>&1 || git remote add upstream https://github.com/OpenListTeam/OpenList.git
  git fetch upstream main
  git merge upstream/main
  git subtree pull --prefix=frontend https://github.com/OpenListTeam/OpenList-Frontend.git main
}

case "${1:-}" in
  build) build ;;
  deploy) build; systemctl --user restart "$unit_name"; systemctl --user --no-pager status "$unit_name" | head -5 ;;
  install) shift; install "$@" ;;
  upstream) upstream ;;
  *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
