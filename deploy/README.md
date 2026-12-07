# Deploying leaktest

One Node process with two listeners: an authoritative DNS server for the test zone (UDP and TCP, port 53) and the HTTP API (`127.0.0.1:8787` by default). The files here run it as a rootful Podman quadlet on a Linux host with systemd. Replace `example.com` below with your own domain.

## DNS records in the parent zone

| Name | Type | Value |
|---|---|---|
| `t.example.com` | NS | `ns1.example.com.` |
| `ns1.example.com` | A | server public IPv4 |
| `ns1.example.com` | AAAA | server public IPv6 |
| `api.example.com` | A, AAAA or CNAME | wherever the HTTP API is reachable |

- `t.example.com` is delegated to this server. Resolvers have to reach port 53 directly, so it must never sit behind a proxy, or there is nothing to measure.
- `ns1` is outside the delegated zone, so no glue is needed inside it.
- If the API sits behind Cloudflare, the service trusts `CF-Connecting-IP` only from a peer that can only be Cloudflare: `TRUST_PROXY=loopback` when `cloudflared` on the same host forwards to `127.0.0.1:8787`, or `TRUST_PROXY=cloudflare-ranges` when the API is exposed directly and the peer address is in Cloudflare's published ranges. Without a proxy, use `TRUST_PROXY=none`.
- The NS delegation and the test answers publish the server's IP address.

## Firewall

- 53/udp and 53/tcp open to the world.
- 80/tcp and 443/tcp should reject with a TCP reset, never drop. The test answers its names with this server's address, and the browser then tries to fetch a tiny image from it. A silent drop leaves every one of those requests waiting on retransmissions.
- The API port stays on loopback unless you expose it on purpose.
- The rate limits in the service bound reflection and memory, but a flood on port 53 still uses the server's bandwidth.

## Port 53 without root

The container runs as uid 10001 with every capability dropped except `CAP_NET_BIND_SERVICE`, which is what binding port 53 needs. Podman puts an added capability in the ambient set for a non-root user, so this works with `NoNewPrivileges`. Checked on Podman 5.4.2.

Rootful Podman with `Network=host` is deliberate. Rootless port forwarding can rewrite the source address, which would turn every resolver into the same gateway address.

## Data

The service reads four files (plus `SOURCES.txt`) from `/opt/leaktest/data`, mounted read-only at `/app/data`, and loads them only at start. Fetch them with `npm run fetch-data` (or `DATA_DIR=<dir> node scripts/fetch-data.ts`). `DBIP_EDITION=country` fetches the smaller country-only database.

`SOURCES.txt` records the release and licence of each file. iptoasn.com data is public domain (PDDL v1.0). DB-IP Lite is CC BY 4.0, and any page that shows results must link to https://db-ip.com ("IP Geolocation by DB-IP").

If you copy files fetched elsewhere onto the server, make them root-owned and world-readable (for example `rsync -a --chown=root:root --chmod=D755,F644`) so the container's uid 10001 can read them, then restart the service.

### Monthly refresh

`leaktest-refresh.timer` runs `leaktest-refresh.service` on the 3rd of each month at 04:00 UTC, with up to 30 minutes of random delay. `Persistent=true` catches up a run missed while the server was off. DB-IP publishes during the first days of the month, and the fetch falls back to last month's file if the new one is not out yet.

The service runs `/usr/local/sbin/leaktest-refresh` (`refresh-data.sh` here), which:

1. Runs `scripts/fetch-data.ts` inside the leaktest image as uid 10001 with a 700 MB limit, writing into `/opt/leaktest/data.new`. The fetch peaks at about 600 MB RSS. The script checks the ASN data, the mmdb and the Cloudflare lists before writing anything.
2. Checks every file is there and above a minimum size, then makes them root:root, directories 755, files 644.
3. Moves the current data to `/opt/leaktest/data.prev`, renames `data.new` to `data` and restarts leaktest.
4. Waits up to two minutes for `podman healthcheck run leaktest` to pass and `/readyz` to return 200. If they don't, it moves the new data to `/opt/leaktest/data.failed`, puts `data.prev` back, restarts leaktest and exits non-zero.

A failed fetch or check leaves the live data and the running service untouched.

Install it on the server:

```bash
install -m 0755 deploy/refresh-data.sh /usr/local/sbin/leaktest-refresh
install -m 0644 deploy/leaktest-refresh.service deploy/leaktest-refresh.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now leaktest-refresh.timer
```

`REFRESH_TEST_FAIL=validate` or `REFRESH_TEST_FAIL=health` in front of `/usr/local/sbin/leaktest-refresh` forces that step to fail, to check the failure paths. The `health` one really swaps the data and rolls it back, so leaktest restarts twice.

## Memory

Measured with `node --expose-gc scripts/measure.ts` (real data, store full at the 5,000-test cap, each test at its 32-resolver and 4×N lookup caps):

| DB-IP edition | Data loaded | Store full |
|---|---|---|
| City Lite | 346 MB RSS | 373 MB RSS |
| Country Lite | 233 MB RSS | 260 MB RSS |

The quadlet limits the container to 450 MB.

## Build and start

```bash
# From the repository root
sudo podman build -f deploy/Containerfile --ignorefile deploy/Containerfile.ignore -t localhost/leaktest:latest .
sudo cp deploy/leaktest.container /etc/containers/systemd/   # then fill in the <...> values there
sudo systemctl daemon-reload && sudo systemctl start leaktest
```

The quadlet runs under rootful Podman, which reads root's image store, so build with `sudo` or load the image into root's store.

## Health checks

- `GET /healthz` is liveness. It returns `{"status":"pass"}` with 200, or `{"status":"fail"}` with 503 once any DNS listener (UDP or TCP) is no longer bound. The quadlet's health command fetches it every 30 s. After three failures in a row the container is killed and `Restart=on-failure` brings it back.
- `GET /readyz` is readiness. It returns 200 or 503 with `{"status":"pass"|"fail","checks":{"dns":…,"data":…,"capacity":…}}`. `dns` is a real SOA query for the zone over UDP and TCP to every listener, run every 15 s and cached, so it reads `fail` until the first run after start. `data` checks at start that the ASN table is not empty and the geo database answers a lookup. `capacity` is `fail` while the store is full and new tests get 503.
- A failing readiness check never restarts the container, because a restart doesn't fix bad data or a full store. Point external monitoring at `/readyz`.

Core dumps are off (`LimitCORE=0` and `--ulimit core=0`) and the service never logs IP addresses.

## Acceptance check after delegation

1. `dig +trace x.t.example.com` ends at `ns1.example.com`, and `dig @ns1.example.com example.org` gives `status: REFUSED` with no `ra` flag.
2. Run a test from a browser with and without the browser's secure DNS, on IPv4-only and on dual-stack. The resolver list should match what `dig` from the same machine shows as its resolver's network.
3. `curl -I https://<server IP>/` fails at once with "connection refused" (the reset), not after a timeout.
