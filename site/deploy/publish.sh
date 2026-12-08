#!/usr/bin/env bash
# Publish from the repo, each part by an atomic swap: the site (site/public)
# -> /srv/deloan/www, served at deloan.xyz; the app (web/) -> /srv/deloan/app,
# served at app.deloan.xyz; and the signup service -> /srv/deloan/signup.
# Run as root on the server.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
# Both rely on the repo's nginx config: the app on its own
# Content-Security-Policy, and both on files being revalidated rather than
# kept for a week.
NGINX_SITE=${NGINX_SITE:-/etc/nginx/sites-available/deloan.xyz}
if ! cmp -s "$REPO/site/deploy/nginx-deloan.xyz.conf" "$NGINX_SITE"; then
  echo "publish: $NGINX_SITE is not the repo's site/deploy/nginx-deloan.xyz.conf. Install it first:" >&2
  echo "  install -m 644 $REPO/site/deploy/nginx-deloan.xyz.conf $NGINX_SITE && nginx -t && systemctl reload nginx" >&2
  exit 1
fi
install -d -m 755 /srv/deloan
SITE=/srv/deloan/www.new.$$
APP=/srv/deloan/app.new.$$
trap 'rm -rf "$SITE" "$APP"' EXIT

# Puts directory $2 in place of $1 at once and drops the old copy.
swap() {
  find "$2" -type d -exec chmod 755 {} + ; find "$2" -type f -exec chmod 644 {} +
  if [ -d "$1" ]; then mv "$1" "$1.old.$$"; fi
  mv "$2" "$1"
  rm -rf "$1".old.*
}

rm -rf "$SITE" "$APP"
cp -r "$REPO/site/public" "$SITE"
rm -f "$SITE/_headers"  # Cloudflare Pages only; nginx sets these headers itself

# The app: its page, styles and modules, nothing else. web/dev (the headless
# wallet shim for local tests) and web/test never ship, and build.js becomes
# the published build's (DEV = false): the onyx testnet by default, no preview
# networks, no shim. nginx has every file revalidated on every load, so no
# file needs a versioned name.
install -d -m 755 "$APP"
cp -r "$REPO/web/index.html" "$REPO/web/css" "$REPO/web/js" "$APP/"
printf '%s\n' '// Written by site/deploy/publish.sh: the published copy.' 'export const DEV = false;' > "$APP/js/build.js"
if [ -e "$APP/dev" ] || ! grep -qx 'export const DEV = false;' "$APP/js/build.js"; then
  echo "publish: the app copy is not a published build" >&2; exit 1
fi

swap /srv/deloan/www "$SITE"
swap /srv/deloan/app "$APP"

install -d -m 755 /srv/deloan/signup
if ! cmp -s "$REPO/site/server/signup.py" /srv/deloan/signup/signup.py; then
  install -m 644 "$REPO/site/server/signup.py" /srv/deloan/signup/signup.py
  # The running service keeps the old code until it restarts.
  systemctl try-restart deloan-signup.service
  sleep 2
  if systemctl is-enabled --quiet deloan-signup.service && ! systemctl is-active --quiet deloan-signup.service; then
    echo "publish: deloan-signup did not come back up: journalctl -u deloan-signup" >&2; exit 1
  fi
fi
echo "published $(git -C "$REPO" describe --always --dirty)"
