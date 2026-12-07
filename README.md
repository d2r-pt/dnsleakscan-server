# leaktest

The backend of [DNS Leak Scan](https://dnsleakscan.com). It finds out which DNS resolvers a browser's lookups really go through, which is how you tell whether a VPN or an encrypted DNS setting is leaking queries to your ISP.

## How it works

The service is one Node process with two listeners.

- An **authoritative DNS server** for a test zone, for example `t.example.com`. The parent zone delegates it to this server, so every lookup of a name in the zone ends up here, sent by whichever recursive resolver did the work for the visitor.
- An **HTTP API** the web page talks to.

A test runs like this:

1. The page calls `POST /v1/tests`. The service creates a test with a random 100-bit ID and returns a list of unique hostnames such as `<id>-1.t.example.com` (6 for a standard test, 36 for an extended one).
2. The page makes the browser resolve those names, for example by loading a tiny image from each. The browser's resolver, or the resolvers behind it, query this server.
3. For every query, the DNS server records the source address of the resolver that asked against the test ID in the name. It answers with `ANSWER_V4` / `ANSWER_V6` and a TTL of 0, so nothing is cached and every name has to be resolved.
4. The page polls `GET /v1/tests/<id>`. The response lists each resolver with its network (ASN and operator from iptoasn.com), its location (DB-IP Lite) and whether it belongs to a well-known public resolver such as Cloudflare, Google or Quad9. Comparing those networks with the visitor's own shows where the queries really went.

The DNS server only answers for its own zone. Everything else is refused, recursion is never offered, and per-source and global rate limits keep it from being useful for reflection attacks.

## Privacy

- Tests live only in memory. The service writes nothing to disk at runtime. The only file writes are in `scripts/fetch-data.ts`, which downloads the IP databases.
- A test expires 10 minutes after it is created. An expired test is never returned again, and a sweep every 30 seconds removes it from memory. The page can also delete a test straight away with `DELETE /v1/tests/<id>`.
- Client and resolver IP addresses are never logged. The only log line is the startup summary.
- The example quadlet turns core dumps off, because a dump would write test data held in memory to disk.

## Requirements

- Node.js 26 or later. The service runs its TypeScript sources directly with Node's type stripping, so there is no build step.
- A server with a public IP address that can receive traffic on port 53 (UDP and TCP).
- A domain where you can delegate a subdomain to that server with an NS record.

## Running it

```bash
npm install
npm run fetch-data   # downloads the IP databases into data/, about 600 MB RSS at peak
npm run dev          # DNS on 127.0.0.1:5300, API on 127.0.0.1:8787
```

Try it locally:

```bash
curl -s -X POST 'http://127.0.0.1:8787/v1/tests?type=standard'
dig @127.0.0.1 -p 5300 <id>-1.t.dnsleakscan.com A
curl -s http://127.0.0.1:8787/v1/tests/<id>
```

`npm run dev` keeps the default zone, so use your own `ZONE` for anything beyond a local check. `npm run check` type-checks the project and `npm test` runs the tests, which use fixtures and need neither network access nor the IP data.

For production, `deploy/` has a Containerfile, a Podman quadlet, a monthly data refresh timer and a [deployment guide](deploy/README.md) covering DNS records, the firewall, health checks and memory.

## Configuration

Everything is set through environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `ANSWER_V4` | required | Comma-separated IPv4 addresses the test names resolve to, normally this server's. |
| `ANSWER_V6` | empty | Comma-separated IPv6 addresses the test names resolve to. |
| `ZONE` | `t.dnsleakscan.com` | The delegated test zone. |
| `NS_NAME` | `ns1.dnsleakscan.com` | Name server returned for the zone's NS and SOA records. |
| `HOSTMASTER` | `hostmaster.dnsleakscan.com` | SOA contact, in DNS name form. |
| `DNS_HOST` | `0.0.0.0,::` | Comma-separated addresses the DNS server binds to, UDP and TCP on each. |
| `DNS_PORT` | `53` | DNS port. |
| `API_HOST` | `127.0.0.1` | Address the HTTP API binds to. |
| `API_PORT` | `8787` | HTTP API port. |
| `ALLOWED_ORIGINS` | `https://dnsleakscan.com` | Comma-separated origins allowed by CORS. Set this to the origin of your page. |
| `TRUST_PROXY` | `cloudflare-ranges` | Which peer may set `CF-Connecting-IP`: `cloudflare-ranges` (peer is in Cloudflare's published ranges), `loopback` (peer is `cloudflared` on the same host) or `none` (always use the peer address). |
| `DATA_DIR` | `data/` in the project | Where the IP databases live. |
| `DBIP_EDITION` | `city` | For `fetch-data` only. `country` loads about 125 MB less but shows the country without the city. |

## API

| Method and path | Description |
|---|---|
| `POST /v1/tests?type=standard\|extended` | Creates a test. Returns its ID, hostnames, expiry and a description of the caller's own address. |
| `GET /v1/tests/<id>` | The resolvers seen so far for a test, or 404 once it has expired. |
| `DELETE /v1/tests/<id>` | Deletes a test now. |
| `GET /v1/me` | A description of the caller's own address. |
| `GET /healthz` | Liveness: 503 once a DNS listener is gone. |
| `GET /readyz` | Readiness: DNS self-check, data loaded and spare capacity. |

The `/v1` endpoints are rate limited per client. At most 5,000 tests are alive at once, each records at most 32 resolvers, and `POST /v1/tests` returns 503 while the store is full.

## Data sources

- [iptoasn.com](https://iptoasn.com/) for IP to ASN mapping, public domain (PDDL v1.0).
- [DB-IP](https://db-ip.com) IP to City Lite or Country Lite for location, CC BY 4.0. Any page that shows the results must credit it with a link: "IP Geolocation by DB-IP".
- Cloudflare's published IP ranges, used to decide when to trust `CF-Connecting-IP`.

The data is not in this repository. `npm run fetch-data` downloads it.

## Contact

Questions and bug reports go to GitHub issues. Report a security problem privately to info@dev2rev.pt instead of opening an issue.

## License

MIT, see [LICENSE](LICENSE). The IP data keeps its own licences, listed above.
