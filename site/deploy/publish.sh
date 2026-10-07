#!/usr/bin/env bash
# Publish the site from the repo: site/public -> /srv/deloan/www (atomic swap),
# and the signup service -> /srv/deloan/signup. Run as root on the server.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
NEW=/srv/deloan/www.new.$$
install -d -m 755 /srv/deloan
rm -rf "$NEW"
cp -r "$REPO/site/public" "$NEW"
rm -f "$NEW/_headers"  # Cloudflare Pages only; nginx sets these headers itself
find "$NEW" -type d -exec chmod 755 {} + ; find "$NEW" -type f -exec chmod 644 {} +
[ -d /srv/deloan/www ] && mv /srv/deloan/www /srv/deloan/www.old.$$
mv "$NEW" /srv/deloan/www
rm -rf /srv/deloan/www.old.*
install -d -m 755 /srv/deloan/signup
install -m 644 "$REPO/site/server/signup.py" /srv/deloan/signup/signup.py
echo "published $(git -C "$REPO" rev-parse --short HEAD)"
