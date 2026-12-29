#!/bin/bash
# 生成/更新 NEON STRIKE 局域网 HTTPS 自签证书（放在游戏目录之外，避免被静态服务器公开）
set -e
DIR="${NEON_TLS_DIR:-/sdcard/dsh/neon-lan-certs}"
mkdir -p "$DIR"
NODE_BIN="/opt/node-v22.23.2-linux-arm64/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
IPS=$("$NODE_BIN" -e "const os=require('os');const a=[];for(const k in os.networkInterfaces())for(const n of (os.networkInterfaces()[k]||[]))if(n.family==='IPv4'&&!n.internal&&!n.address.startsWith('169.254.'))a.push(n.address);console.log([...new Set(a)].sort().join(' '))" 2>/dev/null)
SAN="DNS:localhost,IP:127.0.0.1"
for ip in $IPS; do SAN="$SAN,IP:$ip"; done
NEED=0
if [ ! -s "$DIR/cert.pem" ] || [ ! -s "$DIR/key.pem" ]; then NEED=1; fi
if [ "$NEED" = "0" ]; then
  for ip in $IPS; do
    if ! openssl x509 -in "$DIR/cert.pem" -noout -ext subjectAltName 2>/dev/null | grep -q "IP Address:$ip"; then NEED=1; break; fi
  done
fi
if [ "$NEED" = "1" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$DIR/key.pem" -out "$DIR/cert.pem" \
    -days 825 -subj "/CN=NEON STRIKE LAN" \
    -addext "subjectAltName=$SAN" >/dev/null 2>&1
  chmod 600 "$DIR/key.pem"
  echo "generated cert for: $SAN" >&2
fi
exit 0
