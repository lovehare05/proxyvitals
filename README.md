# ProxyVitals 🩺

**[Live demo (sample data)](https://muse.ai/s/proxyvitals-gh6xjxf81lxfpxi/uwhL-fd_QrGrnH7rousMHSuCpLRG7rjABGTTy9em1vQ)** · [中文说明](README.zh-CN.md)

The demo shows clearly labeled sample data only — it cannot test your nodes.
Real testing runs locally (Docker below), so credentials never leave your machine.

A **local-first proxy node health checker** for self-hosters who maintain their own
proxy nodes. Import a Clash/mihomo YAML config, run a health check from your own
machine and network, see a transparent 0–100 health score with reasons for every
node, and export a cleaned config with dead nodes removed.

> Built for NERDCONF Merry Shipmas (Open Build). Why local-first? Real configs
> contain credentials that should never be uploaded to someone else's server, and
> latency measured from a cloud server says nothing about latency from your home.

## Quickstart (Docker, recommended)

```bash
docker compose up -d --build
# open http://127.0.0.1:8787
```

The compose file maps the UI to **127.0.0.1 only** on your host. Do not publish
this port to your LAN or the internet: anyone who can reach the UI could import
configs and run tests through your nodes.

Stop it with `docker compose down`.

## Quickstart (without Docker)

Requires Node.js ≥ 18 and a [mihomo](https://github.com/MetaCubeX/mihomo) binary.

```bash
MIHOMO_BIN=/path/to/mihomo npm start
# open http://127.0.0.1:8787
```

Environment variables:

| Variable     | Default     | Meaning                                  |
|--------------|-------------|------------------------------------------|
| `HOST`       | `127.0.0.1` | Bind address (keep it loopback!)         |
| `PORT`       | `8787`      | UI/API port                              |
| `MIHOMO_BIN` | `mihomo`    | Path to the mihomo binary                |

## How it works

1. **Import** — paste or upload a Clash/mihomo YAML. Only the top-level
   `proxies:` list is tested; other sections (`rules`, `dns`, …) are preserved
   for the cleaned export. Validation reports duplicate names, missing fields,
   invalid ports and unsafe settings per node. Server addresses are masked by
   default; credentials are shown only as *present/missing*.
2. **Health check** — the backend generates a temporary mihomo config
   (0600 permissions, deleted after the run), starts mihomo with its
   external-controller bound to 127.0.0.1 behind a random secret, and measures
   latency per node: **2 rounds, 5 s timeout each, Dead only if both fail**.
   Then, for alive nodes, it switches a selector group one node at a time and
   looks up exit IP / country / city / ASN / ISP **through that node**
   (ip-api.com, fallback ipwho.is).
3. **Score** — transparent formula, every point explained in the UI:
   stability 35 · latency 25 (≤200 ms full, 0 at 1000 ms) · exit quality 25 ·
   config safety 15. Dead = 0. Results show a **last checked** timestamp, so
   stale results are obvious.
4. **Export** — download or **copy** the full cleaned config (dead nodes and
   their `proxy-groups` references removed, other sections preserved) or just
   the `proxies:` list. Copied text contains your credentials — paste it only
   into your own client.

Try it without real nodes: the UI has a **live-test sample** (a DIRECT node +
a dead node) plus valid/broken import examples with placeholder credentials.

## Privacy model

- No accounts, no telemetry, no subscription fetching, no cloud anything.
- Imported configs live **in server memory only** (30-minute session expiry);
  nothing is written to disk except the temporary mihomo config (0600, in a
  0700 temp dir, deleted when the run ends — including on errors).
- Credentials are never logged. They leave the server only in the cleaned
  config **you** download or copy from your own local page.
- Outside calls, all sent through the node being tested: the latency test URL
  (`http://www.gstatic.com/generate_204` by default) and the exit-IP lookup.
  Note the exit-IP service therefore sees each node's exit IP — that's the
  point of the lookup. You can disable exit lookup per run in the UI.
- The mihomo controller and mixed-port bind 127.0.0.1 with a random secret.

## Exit quality: an honest limitation

The free exit-IP sources used here can positively flag **hosting/datacenter**
exits, but "not flagged as hosting" does **not** prove an exit is residential
(corporate and CDN ranges also report `hosting: false`). ProxyVitals therefore
labels such exits **unknown** (half marks) instead of guessing "residential".
The scoring formula already supports a residential classification if a source
that actually confirms it is added later.

## Other limitations

- YAML support is a subset: block/flow styles, quotes, comments and nesting
  work; anchors/aliases, tags and multi-line flow values do not. The
  `proxies:` and `proxy-groups:` sections are re-serialized on export (field
  order and comments there are not preserved); other sections are kept verbatim.
- If mihomo rejects a node (unknown type, bad field), the whole run fails with
  mihomo's error — fix or remove that entry and re-import. Entries that fail
  ProxyVitals' own validation are excluded from testing automatically.
- Exit lookup is sequential (one selector switch per alive node), so large
  pools take a while: worst case ≈ 2×5 s latency window (concurrency 8) +
  up to ~8 s per alive node for exit lookup.
- Latency is measured to one test URL; if that host is blocked on some node,
  a live node can look dead. The test URL is shown in the results.

## Development

Zero runtime dependencies (Node built-ins only).

```bash
npm test                                   # parser / validation / scoring / export unit tests
MIHOMO_BIN=/path/to/mihomo npm run test:e2e # end-to-end smoke test with fake nodes
```

The e2e test imports a DIRECT node and a dead node, runs the full pipeline
against a real mihomo binary, and verifies alive/dead detection, scoring,
cleaned export, that the export passes `mihomo -t`, and temp-dir cleanup.

## Docker image

Multi-arch (amd64/arm64): downloads the pinned mihomo release
(v1.19.33) from GitHub and verifies its SHA-256 before installing.
Runs as the non-root `node` user with a healthcheck on `/api/health`.

## License

MIT
