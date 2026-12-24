#!/bin/sh
#
# Prepares an Ubuntu server (22.04 or 24.04, x64 or arm64) to run the ClipSync
# Node server (apps/server) behind the machine's shared Caddy. Idempotent: run it again after
# changing the domain, or to repair a half-finished setup.
#
#   sudo sh setup.sh <domain> [<deploy public key file>]
#
#   <domain>             the hostname Caddy gets a certificate for; its DNS
#                        A record must already point at this machine
#   <deploy public key>  the key CI deploys with (decisions §39); all it can do
#                        is send a build, which clipsync-deploy installs
#
# What it sets up:
#   /opt/node                    Node 22, from nodejs.org, checksum-verified
#   /usr/bin/caddy               Caddy, from its GitHub release, checksum-verified
#   /opt/clipsync/releases/      one directory per deployed build
#   /opt/clipsync/current        symlink to the live one
#   /var/lib/clipsync            the database, files and admin secret (0700)
#   /var/backups/clipsync        nightly snapshots, 14 kept
#   clipsync-server.service      the server, as the `clipsync` user, on 127.0.0.1:8787
#   clipsync-backup.timer        the nightly snapshot
#   Caddy                        the one proxy for every app on the machine:
#                                /etc/caddy/Caddyfile imports /etc/caddy/sites/*.caddy,
#                                and ClipSync's site is sites/clipsync.caddy
#   iptables                     80 and 443 opened (Oracle's Ubuntu images reject them)
#
# If another proxy already holds 80 or 443, Caddy is installed and configured
# but not started: move that app's site into /etc/caddy/sites/, stop its
# proxy, and start Caddy (decisions §39).
#
# Nothing is deployed here: the first release arrives with clipsync-deploy.

set -eu

NODE_VERSION=v22.22.0
CADDY_VERSION=2.11.4
HERE=$(cd "$(dirname "$0")" && pwd)
# What a deploy does: the build arrives on standard input.
DEPLOY_COMMAND='cat > release.tgz && sudo /usr/local/sbin/clipsync-deploy "$HOME/release.tgz"'

main() {
  [ "$(id -u)" = 0 ] || die "run as root (sudo sh setup.sh ...)"
  [ $# -ge 1 ] || die "usage: sudo sh setup.sh <domain> [<deploy public key file>]"
  domain=$1
  deploy_key=${2:-}

  step "packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q curl ca-certificates sqlite3 iptables-persistent >/dev/null

  install_node
  install_caddy
  create_users "$deploy_key"
  install_files "$domain"
  open_firewall

  step "services"
  systemctl daemon-reload
  systemctl enable clipsync-server.service clipsync-backup.timer >/dev/null
  systemctl start clipsync-backup.timer
  start_caddy
  if [ -e /opt/clipsync/current/clipsync-server.mjs ]; then
    systemctl restart clipsync-server.service
  else
    echo "no release deployed yet: the server starts with the first clipsync-deploy"
  fi

  step "done"
  echo "https://$domain will answer once a release is deployed and DNS points here."
  echo "The admin secret (to enrol the first device) appears in /var/lib/clipsync/admin-secret on first start."
}

step() { printf '\n== %s\n' "$1"; }
die() { echo "setup.sh: $*" >&2; exit 1; }

install_node() {
  step "node $NODE_VERSION"
  if [ -x /opt/node/bin/node ] && [ "$(/opt/node/bin/node --version)" = "$NODE_VERSION" ]; then
    echo "already installed"
    return
  fi
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) die "unsupported CPU $(uname -m)" ;;
  esac
  name="node-$NODE_VERSION-linux-$arch"
  tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$name.tar.xz" -o "$tmp/$name.tar.xz"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  (cd "$tmp" && grep " $name.tar.xz\$" SHASUMS256.txt | sha256sum -c -) || die "node download failed its checksum"
  rm -rf /opt/node.new
  mkdir -p /opt/node.new
  tar -xJf "$tmp/$name.tar.xz" -C /opt/node.new --strip-components=1
  rm -rf /opt/node
  mv /opt/node.new /opt/node
  rm -rf "$tmp"
  /opt/node/bin/node --version
}

# Ubuntu 22.04 does not package Caddy, and Caddy's apt repository is only as
# good as its signing key: when that expired, `apt-get update` failed for the
# whole machine. The release binary, checked like Node, depends on neither.
install_caddy() {
  step "caddy $CADDY_VERSION"
  if [ -x /usr/bin/caddy ] && /usr/bin/caddy version | grep -q "^v$CADDY_VERSION "; then
    echo "already installed"
  else
    case "$(uname -m)" in
      x86_64) arch=amd64 ;;
      aarch64) arch=arm64 ;;
      *) die "unsupported CPU $(uname -m)" ;;
    esac
    name="caddy_${CADDY_VERSION}_linux_$arch.tar.gz"
    base="https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION"
    tmp=$(mktemp -d)
    curl -fsSL "$base/$name" -o "$tmp/$name"
    curl -fsSL "$base/caddy_${CADDY_VERSION}_checksums.txt" -o "$tmp/checksums.txt"
    (cd "$tmp" && grep " $name\$" checksums.txt | sha512sum -c -) || die "caddy download failed its checksum"
    tar -xzf "$tmp/$name" -C "$tmp" caddy
    install -m 0755 "$tmp/caddy" /usr/bin/caddy.new
    mv /usr/bin/caddy.new /usr/bin/caddy
    rm -rf "$tmp"
    /usr/bin/caddy version
  fi
  # Caddy keeps its certificates under its home, /var/lib/caddy.
  id caddy >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy
  install -d -o caddy -g caddy -m 0755 /var/log/caddy
  install -d -m 0755 /etc/caddy
  install -m 0644 "$HERE/caddy.service" /etc/systemd/system/caddy.service
}

create_users() {
  step "users"
  # Runs the server. No shell, no home, owns only its data.
  id clipsync >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin clipsync
  install -d -o clipsync -g clipsync -m 0700 /var/lib/clipsync
  install -d -o root -g root -m 0755 /opt/clipsync /opt/clipsync/releases
  install -d -o root -g root -m 0700 /var/backups/clipsync

  # CI connects as this user to deploy: its key runs DEPLOY_COMMAND whatever
  # it asks for, and sudo lets the user run clipsync-deploy and nothing else.
  id clipsync-deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/sh clipsync-deploy
  # Without a key given, the one already there: an older setup.sh installed it
  # with no limits.
  installed=/home/clipsync-deploy/.ssh/authorized_keys
  key=${1:-$installed}
  if [ -n "$1" ] || [ -f "$installed" ]; then
    [ -f "$key" ] || die "no such public key file: $key"
    limited=$(limit_keys < "$key")
    [ -n "$limited" ] || die "no public key in $key"
    install -d -o clipsync-deploy -g clipsync-deploy -m 0700 /home/clipsync-deploy/.ssh
    printf '%s\n' "$limited" > "$installed.new"
    chown clipsync-deploy:clipsync-deploy "$installed.new"
    chmod 0600 "$installed.new"
    mv "$installed.new" "$installed"
    echo "deploy key installed for clipsync-deploy; it can only deploy"
  fi
  echo 'clipsync-deploy ALL=(root) NOPASSWD: /usr/local/sbin/clipsync-deploy' > /etc/sudoers.d/clipsync-deploy
  chmod 0440 /etc/sudoers.d/clipsync-deploy
  visudo -cf /etc/sudoers.d/clipsync-deploy >/dev/null
}

# Public keys in, authorized_keys lines out: each may only run DEPLOY_COMMAND,
# with no shell, file transfer or port forwarding. Options already on a line
# are replaced.
limit_keys() {
  escaped=$(printf '%s' "$DEPLOY_COMMAND" | sed 's/"/\\"/g')
  sed -n 's/^\(.* \)\{0,1\}\([a-z0-9@.-]* AAAA.*\)$/\2/p' | while read -r line; do
    printf 'restrict,command="%s" %s\n' "$escaped" "$line"
  done
}

install_files() {
  step "files"
  install -m 0755 "$HERE/clipsync-deploy" /usr/local/sbin/clipsync-deploy
  install -m 0755 "$HERE/clipsync-backup" /usr/local/sbin/clipsync-backup
  install -m 0644 "$HERE/clipsync-server.service" /etc/systemd/system/clipsync-server.service
  install -m 0644 "$HERE/clipsync-backup.service" /etc/systemd/system/clipsync-backup.service
  install -m 0644 "$HERE/clipsync-backup.timer" /etc/systemd/system/clipsync-backup.timer
  install -d -m 0755 /etc/clipsync
  [ -e /etc/clipsync/server.env ] || install -m 0644 "$HERE/server.env" /etc/clipsync/server.env
  install_caddy_config "$1"
}

# The Caddyfile is the machine's, not ClipSync's: it is written only when
# there is none or it is still the package's default page, and other apps'
# files in sites/ are never touched.
install_caddy_config() {
  install -d -m 0755 /etc/caddy/sites
  sed "s/__DOMAIN__/$1/g" "$HERE/clipsync.caddy" > /etc/caddy/sites/clipsync.caddy
  if ! grep -qF 'import /etc/caddy/sites/*.caddy' /etc/caddy/Caddyfile 2>/dev/null; then
    if [ ! -e /etc/caddy/Caddyfile ] || grep -q '/usr/share/caddy' /etc/caddy/Caddyfile; then
      install -m 0644 "$HERE/Caddyfile" /etc/caddy/Caddyfile
    else
      die "/etc/caddy/Caddyfile is not the default: add 'import /etc/caddy/sites/*.caddy' to it, then run setup.sh again"
    fi
  fi
  out=$(caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1) || { echo "$out" >&2; die "Caddy rejected /etc/caddy/Caddyfile"; }
  # validate runs as root and may create the log file; Caddy runs as caddy.
  chown -R caddy:caddy /var/log/caddy
}

# Starts or reloads Caddy, unless another process holds 80 or 443. Replacing
# another app's proxy is a step for whoever runs the machine, so Caddy is
# then left disabled: enabled, it would race that proxy for the ports at boot.
start_caddy() {
  step "caddy"
  for port in 80 443; do
    holder=$(ss -ltnpH "sport = :$port" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -n 1)
    if [ -n "$holder" ] && [ "$holder" != caddy ]; then
      systemctl disable --now caddy >/dev/null 2>&1 || true
      echo "port $port is held by $holder, so Caddy is installed but not started."
      echo "Put that app's site in /etc/caddy/sites/, stop its proxy, then: systemctl enable --now caddy"
      return
    fi
  done
  systemctl enable caddy >/dev/null
  systemctl reload-or-restart caddy
}

# Oracle's Ubuntu images ship iptables rules that reject everything but SSH,
# in addition to the cloud security list. Both must allow 80 and 443.
open_firewall() {
  step "firewall"
  # Deleted and inserted again rather than checked with -C: the images end
  # INPUT with a REJECT, and an ACCEPT appended after it exists but never
  # matches. Ports Docker publishes skip INPUT, so they work either way.
  for port in 80 443; do
    while iptables -D INPUT -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; do :; done
    iptables -I INPUT -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT
    echo "opened $port"
  done
  netfilter-persistent save >/dev/null 2>&1 || true
  echo "also allow TCP 80 and 443 in the instance's security list or network security group"
}

main "$@"
