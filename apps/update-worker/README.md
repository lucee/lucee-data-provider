# Lucee Update Worker (`update.lucee.org`)

Cloudflare Worker replacing the Cloud Run `lucee-update` service across all five update-provider hostnames:

- `update.lucee.org`
- `extension.lucee.org`
- `release.lucee.org`
- `snapshot.lucee.org`
- `stable.lucee.org`

## What runs natively on Cloudflare

- **Static routes & probes:** `/`, `/index.cfm`, `/robots.txt`, `/extension-provider.png`, `/extension/extension-provider.png`, `/favicon.ico`, `/healthcheck/`, `/ready/`, `/warmup/`.
- **OSGi bundle downloads:** `GET|HEAD|OPTIONS /rest/update/provider/download/{bundle}/{version}[/]` served directly from the frozen bundle lookup index (`bundles/index.json`, Central-all format) in the `lucee-artifacts` R2 bucket with in-memory + ETag caching.
  - Supports case-insensitive bundle names, exact case-sensitive versions, case-insensitive `latest`, aliases (`jtds`/`net.sourceforge.jtds`, `image.extension`/`org.lucee.image.extension`, `hibernate.extension`/`org.lucee.hibernate.extension`), `-`/`.` rename fallback (without re-applying aliases), `lucee.core` delegation, `allowRedirect=false` streaming, and known 404s without touching Cloud Run.
  - Query strings are never logged (older 5.4/6.2 clients include `serverSecurityKey` / `webSecurityKey`).
- **Core downloads & ForgeBox redirects:** `download/{version}`, `core/{version}`, `loader/{version}`, `loader-all/{version}`, `light/{version}`, `zero/{version}`, `war/{version}`, `express/{version}`, `forgebox/{version}` (`?light=true`).
- **Pre-generated R2 JSON (when present):** `list` (`update/list.json`, `update/list-extended.json`), `changelogLastUpdated` (`update/changelog-last-updated.json`), `getdate/{version}` (`update/release-dates.json`).
- **Deprecated / no-op / echo routes:** `expressTemplates` (501), `list-missing` (`{}`), `buildLatest` (200), `cleanupForgeboxSnapshots` (GET/POST 200), `reset` (200), `get/{version}` (501), `extension/provider/updateCache` (200), `extension/provider/reset` (200), `echoGet`/`echoPost`/`echoPut`/`echoDelete` (native JSON echo for Lucee core HTTP tests).

## Legacy Cloud Run Fallback (`LEGACY_FALLBACK_ENABLED`)

During cutover, unknown/pending OSGi bundles and dynamic routes not yet migrated to R2 (`info/{version}`, `update-for/{version}`, `changelog*`, `latest/*`, `dependencies*`, and `/rest/extension/provider/{info,full,trial}`) proxy to `LEGACY_FALLBACK_ORIGIN` (default `https://lucee-update-712327080957.europe-west1.run.app`) when `LEGACY_FALLBACK_ENABLED = "true"`.

Every fallback request emits a structured JSON log line (without query strings):

```json
{"event":"legacy_fallback","hostname":"update.lucee.org","method":"GET","path":"/rest/update/provider/download/foo/1.0","reason":"bundle_unknown","route":"update/provider/download/{bundle}/{version}","bundle":"foo","version":"1.0","upstreamStatus":404}
```

Once logs show zero `legacy_fallback` events, set `LEGACY_FALLBACK_ENABLED = "false"` in `wrangler.toml` and retire the Cloud Run service.

## Test hostname

`update-test.lucee.org` is attached as a Worker custom domain so the worker can be compared side-by-side with the old Cloud Run `update.lucee.org` before DNS cutover. The worker does not branch on the request hostname, so `update-test.lucee.org` is served exactly like `update.lucee.org` (only `x-forwarded-host` sent to the legacy fallback differs). The five production hostnames stay disabled until cutover.

## Cutover steps

1. Confirm Cloud Run's default URL (`https://lucee-update-712327080957.europe-west1.run.app`) is reachable (no extra DNS setup required).
2. Upload the Central-all bundle index to R2: `wrangler r2 object put lucee-artifacts/bundles/index.json --file bundle-index.central-all.json --content-type application/json`.
3. Uncomment `routes` in `wrangler.toml` and deploy via GitHub Actions (`main` branch) or `npm run deploy`.
4. Monitor Cloudflare Workers logs for `event: "legacy_fallback"`.
5. Once fallback traffic drops to zero, flip `LEGACY_FALLBACK_ENABLED = "false"` and retire Cloud Run.

## Development & Tests

```bash
npm ci
npm run typecheck
npm test
npm run dry-run
```
