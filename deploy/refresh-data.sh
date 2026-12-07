#!/usr/bin/env bash
# Fetches fresh IP data with the leaktest image, swaps it in and restarts leaktest.
# Rolls back to the previous data if the service does not come back healthy.
# Installed as /usr/local/sbin/leaktest-refresh and run by leaktest-refresh.timer. See README.md.
set -euo pipefail

base=/opt/leaktest
data=$base/data
prev=$base/data.prev
staging=$base/data.new
image=localhost/leaktest:latest
# REFRESH_TEST_FAIL=validate or health forces that step to fail, to exercise the failure paths.
test_fail=${REFRESH_TEST_FAIL:-}

# Floors well below the real sizes, only there to catch empty or truncated files.
# 5 MB for the mmdb also allows DBIP_EDITION=country.
declare -A min_bytes=(
  [ip2asn-combined.tsv.gz]=5000000
  [dbip-lite.mmdb]=5000000
  [cloudflare-ips-v4.txt]=100
  [cloudflare-ips-v6.txt]=50
  [SOURCES.txt]=100
)

exec 9>/run/leaktest-refresh.lock
flock -n 9 || { echo "another refresh is running"; exit 1; }
trap 'rm -rf "$staging"' EXIT

# /readyz turns 200 only after the first DNS self-check has run on loaded data, so poll until then.
healthy() {
  local deadline=$((SECONDS + 120))

  while (( SECONDS < deadline )); do
    sleep 3
    if podman healthcheck run leaktest >/dev/null 2>&1 \
      && [[ $(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/readyz 2>/dev/null) == 200 ]]; then
      [[ $test_fail == health ]] && return 1
      return 0
    fi
  done

  return 1
}

rm -rf "$staging"
install -d -o 10001 -g 10001 -m 755 "$staging"
echo "fetching into $staging"
# Host network because the forward chain drops container traffic. No log driver, the output already reaches the journal through this script.
# The fetch peaks at about 600 MB RSS.
podman run --rm --log-driver=none --network=host --memory=700m --memory-swap=700m \
  --user 10001:10001 --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  -e DATA_DIR=/out -v "$staging:/out:Z" "$image" node scripts/fetch-data.ts

for name in "${!min_bytes[@]}"; do
  size=$(stat -c %s "$staging/$name" 2>/dev/null || echo 0)

  if (( size < min_bytes[$name] )) || [[ $test_fail == validate ]]; then
    echo "validation failed: $name is $size bytes, expected at least ${min_bytes[$name]}"
    exit 1
  fi
done

chown -R root:root "$staging"
find "$staging" -type d -exec chmod 755 {} +
find "$staging" -type f -exec chmod 644 {} +

rm -rf "$prev"
mv "$data" "$prev"
mv "$staging" "$data"
echo "new data in place, restarting leaktest"
systemctl restart leaktest || true

if healthy; then
  echo "leaktest healthy on the new data"
  grep -h dbip "$data/SOURCES.txt" || true
  exit 0
fi

echo "leaktest unhealthy on the new data, rolling back"
rm -rf "$base/data.failed"
mv "$data" "$base/data.failed"
mv "$prev" "$data"
test_fail=
systemctl restart leaktest || true

if healthy; then
  echo "rolled back, leaktest healthy on the previous data. Failed data kept in $base/data.failed"
else
  echo "rolled back, but leaktest is still unhealthy"
fi

exit 1
