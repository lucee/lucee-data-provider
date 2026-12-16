# Maven bridge worker

Cloudflare Worker that serves the Maven repository layout behind
`maven.lucee-services.com`. It serves the same paths the retired CFML Cloud Run
app used to, without a JVM and without Cloud Run, and it can serve artifacts
straight from Cloudflare R2.

It serves **`maven.lucee-services.com`** and the test hostname **`mvn.lucee-services.com`**.

## What it does

| Path | Answer |
|------|--------|
| `/` | landing page (groups, artifacts, latest versions) |
| `/health`, `/healthcheck`, `/health.cfm` | JSON status, artifact count and providers |
| `/{group}/`, `/{group}/maven-metadata.xml` | group index / group metadata |
| `/{group}/{artifact}/maven-metadata.xml` | versions of an artifact |
| `/{group}/{artifact}/{version}/…` | version index, version metadata, pom, artifact files |

Two kinds of groups, configured in `EXTENSION_PROVIDERS`:

- **REST provider groups** (`io.forgebox`): the provider's `/rest/extension/provider/info` index is
  translated into Maven metadata; `.lex` files redirect (302) to the provider download URL; poms are
  generated.
- **Upstream mirror groups** (`org.lucee` → `https://cdn-s3.lucee.org/`): metadata and indexes are passed
  through from the upstream; files redirect (302) to the upstream. Lucee core files (`org.lucee:lucee`)
  are looked up in this order: GitHub Releases (7.1+ final/RC jar, lco, war, light, zero, express),
  the Maven layout on the CDN (`org/lucee/lucee/8.0.1.12-SNAPSHOT/lucee-8.0.1.12-SNAPSHOT.pom`, also
  every pom and snapshot), then the legacy flat CDN names (`lucee-light-6.2.0.321.jar`,
  `6.2.0.321.lco`, …) for older builds. Existence checks are HEAD requests; hits are cached.

#### Checksums

`.sha1`, `.md5`, `.sha256` and `.sha512` files (plain hex digest, as Maven expects):

- Upstream mirror groups redirect to the upstream checksum file when there is one (core files: Maven
  layout first, then the legacy name, e.g. `lucee-6.2.0.321.jar.sha1`, `6.2.0.321.lco.sha1`).
- Otherwise (core poms, RCs and snapshots have none on the CDN) the checksum is computed from the
  artifact the bridge serves (R2 object, GitHub Release asset or CDN file): streamed, never buffered,
  only for artifacts up to `CHECKSUM_MAX_MB`. One download yields all four checksum types (native
  `crypto.DigestStream`, read in 1 MiB blocks into one reused buffer). Artifacts over
  `CHECKSUM_INLINE_MAX_MB` (core jars) are hashed in the background (`waitUntil`, same download):
  the request answers 404 right away (`cache-control: no-store`), which Maven only warns about, and
  the next request after the hash is cached gets it; a KV marker (`checksum-pending:…`, 5 minutes)
  keeps parallel and repeated requests from downloading the artifact again meanwhile. Background work
  shares the invocation's CPU and memory limits and must finish within 30 s of the response; runs
  ended early are counted (`checksum-attempts:…`) and logged, and after 3 the artifact is left alone
  for a day. A download that ends short of its `content-length` is never cached. Results
  are cached in KV for 30 days, snapshots included (every file name, SNAPSHOT builds too, keeps its
  content); with fill-on-miss, computed checksums are also stored in R2 next to the artifact.
  With fill-on-miss, an artifact that is not in R2 yet is downloaded once into R2 and hashed from there
  (R2 reads are not billed as egress), so a later request for the file is not a second download; without
  R2 the artifact is downloaded once per 30 days at most (until the KV entry expires).
- REST provider groups have no checksum files: pom checksums are computed from the generated pom,
  `.lex` checksums from the provider download. Anything else answers 404, never the artifact.

### R2

With `R2_MODE = "serve"` every artifact file request first looks in the `ARTIFACTS` bucket. A hit is
streamed by the worker (content type, ETag, Last-Modified, Content-Length, `Range` → 206,
`If-None-Match`/`If-Modified-Since` → 304, `HEAD`). A miss falls back to the redirect logic above, or with fill on miss is fetched from the
source and stored (see below). `R2_HOSTS` limits R2 to some hostnames (comma separated, empty = all);
the other hostnames keep the plain redirects.
`METADATA_SOURCE` controls where `org.lucee` artifact and group `maven-metadata.xml` files and the
`/org/lucee/` index come from (see [Generated metadata](#generated-metadata)). Other listings
(per-artifact and per-version `index.html`, version-level `maven-metadata.xml`) are still read from
the upstream first when `METADATA_SOURCE` is `upstream` or `merge`; a copy in R2 is only used when the
upstream does not have the file or cannot be reached. With `METADATA_SOURCE = "r2"` they are built
from the objects in R2 instead: the artifact listing lists the version directories in R2, the version
listing lists the files stored for that version, and the version-level `maven-metadata.xml` (+
checksums) of a SNAPSHOT version lists those files as `snapshotVersions` (release versions answer 404,
as the upstream does).

`mcp-extension` is retired: it is left out of the generated group metadata and `/org/lucee/` index, and
every request below `org/lucee/mcp-extension/` answers 404 without an upstream fetch.

Object keys use the Maven layout of the upstream, so a copy of `cdn.lucee.org` can be used as is:

- `org/lucee/redis-extension/3.0.0.1/redis-extension-3.0.0.1.lex`, `org/lucee/lucee/7.1.0.10/lucee-7.1.0.10.jar`
- core files are also looked up under their legacy flat CDN name at the bucket root
  (`lucee-light-6.2.0.321.jar`, `6.2.0.321.lco`) when the Maven-layout key is missing; fill on miss
  always writes the Maven-layout key.
- `SNAPSHOT` files the worker stores go below `R2_SNAPSHOT_PREFIX` (default `snapshots/`), e.g.
  `snapshots/org/lucee/lucee/7.1.0.10-SNAPSHOT/lucee-7.1.0.10-SNAPSHOT.jar`, so a lifecycle rule can
  expire them (see [SNAPSHOT expiry](#snapshot-expiry)). The plain Maven-layout key is still looked up
  after that.

`R2_PREFIX` is prepended to every key (before `R2_SNAPSHOT_PREFIX`).

#### Fill on miss (lazy migration)

With `R2_MODE = "serve"` and `R2_FILL_ON_MISS = "true"`, a miss for an upstream-mirror file is fetched
from its source (GitHub Releases or the CDN) and stored in R2 under its Maven-layout key (SNAPSHOT files
below `R2_SNAPSHOT_PREFIX`). The next request is
served from R2; the redirect is only the fallback.

- Files up to `R2_FILL_STREAM_MAX_MB` (default 32) are streamed to the client and stored at the same
  time (`waitUntil`).
- Larger files (core jars, express zips) are stored first and then served from R2, so a slow client
  never makes the worker hold a large file in memory.
- Answers without a usable length are read completely when they are not larger than
  `R2_FILL_STREAM_MAX_MB`, then stored with their real length and served. That covers compressed answers:
  the CDN sends text files such as `.pom` gzip-compressed, without `Content-Length` and with a weak ETag
  (`W/"..."`); `fetch` hands over the decoded body, which is what is stored (without `Content-Encoding`).
  Larger answers without a usable length are streamed to the client without being stored.
- If the source cannot be reached, or the store fails, the request falls back to the redirect.

Only a `200` answer for a plain `GET` (no `Range`) is stored; a `404` (or any other answer) of the
source is never stored. `maven-metadata.xml*` and `index.html` are never stored. Checksum files
(`.sha1`, `.md5`, ...) the source has are stored like any other file; checksums the source does not
have are computed as before. Stored objects carry `customMetadata.source`, `filledAt` and the
source's `ETag` / `Last-Modified` (`sourceEtag`, `sourceLastModified`).

A file is fetched from its source once, and only when a client asks for it: a stored file (SNAPSHOT
files included) is served from R2 and never fetched or revalidated again, no cron or listing
downloads artifacts, and parallel requests for the same missing file share one download (per isolate).
This holds because artifact file names are immutable: a new SNAPSHOT build is published under a new
file name (it carries its own build number), never under the name of an older one. A SNAPSHOT copy under its plain Maven-layout key (bulk copy, legacy keys) is
served as it is too. Files that were not stored yet answer from the source: the redirect is the
fallback when the source cannot be reached or does not state a size.

Listings, `maven-metadata.xml` and existence checks only use `HEAD` or small text requests (cached, see
`METADATA_CACHE_TTL_MINUTES`). A `404` of the source is remembered per location for
`NEGATIVE_CACHE_TTL_MINUTES` (default 5), so crawlers asking for files that do not exist do not reach
the source on every request; other errors are never remembered, and a flush clears the memory.

#### SNAPSHOT expiry

`scripts/provision.mjs` sets a lifecycle rule on the bucket (id `lucee-maven-bridge-snapshot-expiry`)
that deletes objects below `R2_PREFIX` + `R2_SNAPSHOT_PREFIX` `R2_SNAPSHOT_RETENTION_DAYS` (default 90)
days after they were stored. An expired SNAPSHOT file is fetched from its source again on the next
request for it (once more, then stored for another retention period). Release files are never expired. `R2_SNAPSHOT_RETENTION_DAYS = "0"` removes the rule.
The provision script reads the bucket's rules first and keeps all other rules (the lifecycle API
replaces the whole list); it only writes when the rule differs.

#### Pre-release expiry (ALPHA, BETA, RC)

R2 lifecycle rules can only match a key prefix, so ALPHA, BETA and RC artifacts (which live in the
normal Maven folders next to releases, and as flat files at the bucket root) are expired by a daily
cron (`15 3 * * *`) instead. The job lists the bucket, skips `R2_PREFIX` + `R2_SNAPSHOT_PREFIX`
(already covered by the snapshot lifecycle rule), and deletes objects whose keys contain a version
qualifier `-ALPHA`, `-BETA` or `-RC` and whose upload time is older than
`R2_PRERELEASE_RETENTION_DAYS` (default 90). `0` disables the job. Group and artifact
`maven-metadata.xml` files are left in place; metadata inside an expired pre-release version
directory is removed with that version. A run that cannot finish stores a cursor in KV and continues
the next day. `R2_PRERELEASE_CLEANUP_DRY_RUN = "true"` logs matches without deleting. A later request
for a deleted file may store it again while an origin fallback is still enabled.

ForgeBox downloads are not filled (they are served by ForgeBox, not mirrored).

### Caching

The CFML bridge kept everything in the server scope. Here:

- **KV (`BRIDGE_CACHE`)**: REST provider indexes (`index:<groupId>`), refreshed by the **hourly cron**. The daily pre-release cleanup also stores a resume cursor here (`prerelease-cleanup:resume`) when a run cannot finish.
  Entries older than `CACHE_TTL_MINUTES` are served while a refresh runs in the background; if the
  provider is down the last good copy is used. Upstream group files (`upstream:<url>`, the group
  `maven-metadata.xml` and listing) are kept in KV too, written by the cron and whenever they change,
  but only served from there when the upstream cannot be reached.
  Computed checksums (`checksum:<generation>:<type>:<source>`) are kept in KV too, with an expiration,
  next to the short-lived markers of background computations (`checksum-pending:<generation>:<source>`)
  and their attempt counts (`checksum-attempts:<generation>:<source>`, 1 day).
- **KV (`generated-metadata:<generation>:<path>`)**: generated `org.lucee` metadata and the group
  index, keyed without the request hostname so every hostname shares the same entry. Rebuilt by the
  hourly cron and by the R2 object-created queue. Entries older than `METADATA_GENERATE_TTL_MINUTES`
  (default 60) are rebuilt on the next request. `?flush=metadata` bumps the generation, so the next
  request rebuilds them.
- **Cache API**: upstream directory listings and `maven-metadata.xml` files for
  `METADATA_CACHE_TTL_MINUTES` (default 5), so new releases show up within minutes, and positive `HEAD`
  checks on the upstream for `CACHE_TTL_MINUTES`, keyed by a cache generation that a flush bumps.
  Generated metadata uses a fixed Cache API key (not the request origin).
  The Cache API is per Cloudflare location, and a zone purge by URL does not reach these entries
  (the Worker uses its own cache keys); use `?flush=metadata` (below) instead.

### Flush

`?flush=true` (also `1`, `yes`, `force`) on any path empties KV, bumps the cache generation (which also drops
computed checksums cached in KV; checksums stored in R2 stay) and resyncs,
like `health.cfm?flush=true`. It needs the `FLUSH_TOKEN` secret, sent as `X-Flush-Token: <token>` or
`Authorization: Bearer <token>`. Without the secret flushing is disabled (403).

```sh
curl -H "X-Flush-Token: $FLUSH_TOKEN" "https://mvn.lucee-services.com/health?flush=true"
```

`?flush=metadata` (same token) only drops the cached directory listings and `maven-metadata.xml`
files, in all locations, so a release shows up right after it is uploaded instead of after up to
`METADATA_CACHE_TTL_MINUTES`. Artifacts, checksums and provider indexes stay cached and nothing is
resynced. It bumps a generation counter in KV (`metadata-generation`) that is part of the cache keys;
KV changes can take about a minute to reach every location. The request is then answered as usual,
so the listing of the new release comes back fresh:

```sh
curl -H "X-Flush-Token: $FLUSH_TOKEN" "https://mvn.lucee-services.com/org/lucee/tasks-extension/?flush=metadata"
```

## Configuration

`wrangler.toml` `[vars]` (no secrets in the file):

| Variable | Default | Meaning |
|----------|---------|---------|
| `EXTENSION_PROVIDERS` | ForgeBox + extension.lucee.org/cdn | `provider\|groupId[\|upstream]`, comma separated, or a JSON array of `{provider, groupId, upstream}` |
| `CACHE_TTL_MINUTES` | `60` | age after which KV entries are refreshed |
| `METADATA_CACHE_TTL_MINUTES` | `5` | how long directory listings and `maven-metadata.xml` are cached per location (`0` = not cached) |
| `METADATA_SOURCE` | `merge` | where org.lucee artifact/group `maven-metadata.xml` and `/org/lucee/` come from: `upstream` (fetch the configured upstream), `merge` (generate from R2 listings, unioned with the upstream file until the S3 history has been copied into R2), `r2` (generate from R2 only, after that copy) |
| `METADATA_GENERATE_TTL_MINUTES` | `60` | how long a generated metadata file is reused from KV (`0` = rebuild on every request); the hourly cron also rebuilds everything |
| `NEGATIVE_CACHE_TTL_MINUTES` | `5` | how long a 404 of the upstream (existence checks, listings, metadata) is remembered per location (`0` = not remembered) |
| `TIMEOUT` | `300` | upstream/provider timeout in seconds |
| `GITHUB_RELEASES_URL` | `https://github.com/lucee/Lucee/releases/download/` | 7.1+ core builds; empty disables |
| `R2_MODE` | `off` | `off` or `serve` |
| `R2_FILL_ON_MISS` | `false` | store upstream files in R2 on first request and never fetch them again (serve mode only) |
| `R2_HOSTS` | empty | hostnames that use R2, comma separated; empty = all hostnames |
| `CHECKSUM_MAX_MB` | `128` | checksums the upstream does not have are computed for artifacts up to this size; larger ones answer 404 (`0` = never compute) |
| `CHECKSUM_INLINE_MAX_MB` | `16` | computed checksums of larger artifacts are hashed in the background and answer 404 until cached (`0` = always in the background) |
| `R2_FILL_STREAM_MAX_MB` | `32` | fill-on-miss files up to this size are streamed while stored; larger ones are stored first (`0` = always store first). Answers without a usable length (e.g. compressed) are only stored up to this size |
| `R2_PREFIX` | empty | key prefix in the bucket |
| `R2_SNAPSHOT_PREFIX` | `snapshots/` | key prefix (after `R2_PREFIX`) of the SNAPSHOT files the worker stores; never empty |
| `S3_UPSTREAM_BUCKET` | `lucee-downloads` | S3 bucket behind the CDN origin; see [S3 upstream](#s3-upstream) |
| `S3_UPSTREAM_REGION` | `eu-west-1` | AWS region of that bucket |
| `S3_UPSTREAM_URL` | `https://cdn-s3.lucee.org/` | origin the bucket is served at; only URLs below it are read from S3 |
| `R2_SNAPSHOT_RETENTION_DAYS` | `90` | stored SNAPSHOT files are deleted by an R2 lifecycle rule this many days after they were stored (`0` = never); applied by `scripts/provision.mjs` on deploy |
| `R2_PRERELEASE_RETENTION_DAYS` | `90` | ALPHA, BETA and RC objects outside the snapshot prefix are deleted by the daily cron this many days after they were stored (`0` = disable the job) |
| `R2_PRERELEASE_QUALIFIERS` | `ALPHA,BETA,RC` | Maven version qualifiers expired by that cron, comma separated |
| `R2_PRERELEASE_CLEANUP_DRY_RUN` | `false` | `true`: the daily cron logs matching keys but does not delete them |

Secrets: `FLUSH_TOKEN` (`wrangler secret put FLUSH_TOKEN`; CI sets it from the
`MAVEN_BRIDGE_FLUSH_TOKEN` secret when that exists), and `S3_UPSTREAM_ACCESS_KEY_ID` /
`S3_UPSTREAM_SECRET_ACCESS_KEY` (set in the Cloudflare dashboard, see [S3 upstream](#s3-upstream)).

Bindings: KV `BRIDGE_CACHE` (namespace `lucee-maven-bridge-cache`), R2 `ARTIFACTS`
(bucket `lucee-artifacts`, read in serve mode, written with fill on miss). Queue consumer
`lucee-artifacts-object-created` (see below). Custom domains: `maven.lucee-services.com`, `mvn.lucee-services.com`.

### S3 upstream

Everything the worker fetches from the CDN upstream (`https://cdn-s3.lucee.org/`) can be read straight
from the S3 bucket behind it with AWS Signature Version 4 requests, without going through CloudFront:
existence and metadata checks, the R2 fill on a miss (`GET`) and the downloads for computed checksums.
Existence checks and client `HEAD` requests are a signed `GET` with `Range: bytes=0-0` (the size comes
from `Content-Range`, the body is discarded); a client `HEAD` still answers `200`/`404` with no body.
A full `GET` stays a `GET`. `Range` and other forwarded request headers are included in the signature.
It is used when both secrets `S3_UPSTREAM_ACCESS_KEY_ID` and `S3_UPSTREAM_SECRET_ACCESS_KEY` are set
(an IAM user that may `s3:GetObject`, and `s3:ListBucket` so that a missing key answers 404 instead of 403).
Without them everything works as before, through the CDN URL.

- **Keys:** the S3 key is the path of the CDN URL: `org/lucee/<artifact>/<version>/<file>` and the flat
  legacy names at the bucket root (`lucee-light-6.2.0.321.jar`, `6.2.0.321.lco`). `R2_SNAPSHOT_PREFIX`
  only exists in R2: SNAPSHOT files are read from S3 under their plain key and stored in R2 below `snapshots/`.
  Only URLs below `S3_UPSTREAM_URL` are mapped; GitHub Release assets and directory listings are fetched as before.
- **Answers:** `200`/`206`/`304`/`404`/`416` of S3 are used; the answer is rebuilt from `content-type`,
  `content-length`, `content-encoding`, `etag`, `last-modified`, `accept-ranges` and `content-range`, so no
  `x-amz-*` header and no S3 error XML ever reaches a client or R2. A `404` is remembered like any other
  upstream 404 (`NEGATIVE_CACHE_TTL_MINUTES`). A `403 AccessDenied` (a missing key when the IAM user has no
  `s3:ListBucket`) is treated as a 404 and is not retried against the CDN.
- **Fallback:** any other S3 answer (`403 SignatureDoesNotMatch`, other `403`s, `5xx`, a redirect, a network
  error) is logged and the request is repeated against the CDN URL, so a signing problem or an S3 outage
  does not take the bridge down.
- **Logs** (Workers Logs, one line per fetched miss; neither key nor secret is ever logged):
  `maven-bridge upstream=s3 GET [<key>] HTTP 200` (served from S3),
  `maven-bridge upstream=cdn GET [<key>] (S3 not configured)` (secrets missing),
  `maven-bridge upstream=cdn GET [<key>] (S3 fallback)` plus a warning `upstream=s3 <METHOD> [<key>] HTTP 403 [SignatureDoesNotMatch (...)], falling back to the CDN`.
  A `403 AccessDenied` logs `HTTP 403 [AccessDenied (...)], treated as missing`. Only the error code and
  message are logged, never the credentials.
- **Cost of signing:** one SHA-256 and one HMAC per request; the derived signing key is cached per day.

### Generated metadata

The worker builds these files from the objects in the `ARTIFACTS` bucket, instead of fetching them
from the upstream:

- `org/lucee/<artifactId>/maven-metadata.xml` (and `.sha1` / `.md5` / `.sha256` / `.sha512` of that file)
- `org/lucee/maven-metadata.xml` (group listing of `*-extension` artifacts, same format as today)
- `/org/lucee/` (`org/lucee/index.html`)

`<latest>` is the highest version (including SNAPSHOT, RC, BETA and ALPHA). `<release>` is the
highest non-SNAPSHOT version; RC, BETA and ALPHA count as a release, matching the files the
current upstream already publishes. Versions are listed in Maven order, oldest first.

`METADATA_SOURCE` defaults to `merge`: versions found in R2 are unioned with the versions in the
upstream file. That keeps older releases visible until the one-off copy of the S3 Maven layout
into R2 has been run (`scripts/copy-s3-maven-to-r2.mjs` in this repository). After that copy,
set `METADATA_SOURCE = "r2"` and redeploy so the worker no longer reads metadata from the
upstream. `upstream` keeps the previous fetch-from-upstream behaviour.

A new object in the bucket should trigger a rebuild of that artifact's metadata and of the group
files through an R2 event notification into the `lucee-artifacts-object-created` queue. The
hourly cron rebuilds everything as a safety net.

#### Cloudflare setup (do this before deploying this change)

These steps are done in the Cloudflare dashboard (or API), not by the deploy. Creating the queue
first is required: a deploy of the queue consumer fails if the queue does not exist.

1. **Create the queue.** Open **Workers & Pages → Queues → Create queue**. Name it exactly
   `lucee-artifacts-object-created`. Leave the default settings.
2. **Event notification on the bucket.** Open **R2 → lucee-artifacts → Settings → Event
   notifications → Add notification**. Add two rules (one for releases, one for SNAPSHOTs), both
   sending to the queue created above, for the **Object creation** actions (`PutObject`,
   `CopyObject`, `CompleteMultipartUpload`):
   - prefix `org/lucee/`
   - prefix `snapshots/org/lucee/`
3. **Deploy the worker** (merge this pull request, or `wrangler deploy` from
   `apps/maven-bridge-worker`). The consumer binding is already in `wrangler.toml`. Confirm
   **Workers → lucee-maven-bridge → Settings → Queues** shows the consumer, and that a test
   publish of a jar updates `/org/lucee/<artifact>/maven-metadata.xml` within a few seconds.
4. **Copy the S3 history** (once, after a dry run). From the repository root, with the S3 and R2
   credentials in the environment (see the script header):

   ```sh
   node scripts/copy-s3-maven-to-r2.mjs --dry-run
   node scripts/copy-s3-maven-to-r2.mjs
   ```

   The script copies `org/lucee/**` from the `lucee-downloads` bucket, skips objects that already
   exist in R2 with the same size, and does not copy `maven-metadata.xml*` or `index.html`.
   SNAPSHOT keys are written under `snapshots/`. Planning HEADs and copies run concurrently
   (`COPY_CONCURRENCY`, default 32) and log progress every 500 objects. Each HEAD, GET and PUT
   uses `COPY_TIMEOUT_MS` (default 30000) with up to 3 retries and backoff on network errors,
   5xx responses and timeouts.
5. **Publish the bundle jars that only exist inside a .lex** (once, after the copy). The update
   provider answers `/rest/update/provider/download/<bundle>/<version>` with a 302 to a jar or a
   404; it does not extract a jar from a .lex. The script reads `jars/*.jar` of every .lex in R2 and
   writes each OSGi bundle as `org/lucee/<Bundle-SymbolicName>/<Bundle-Version>/<Bundle-SymbolicName>-<Bundle-Version>.jar`
   (plus a pom) when that key is missing, SNAPSHOT versions too (outside `snapshots/`, so the
   lifecycle rule does not expire them):

   ```sh
   node scripts/publish-lex-bundles-to-r2.mjs --dry-run
   node scripts/publish-lex-bundles-to-r2.mjs
   ```

   `--lex <regex>` and `--bundle <regex>` limit a run; `SOURCE=s3` with `S3_BUCKET`, `S3_REGION`
   and `S3_PREFIX` reads the .lex files from an S3 bucket instead.
6. **Switch to R2 only.** After the copy and a check that a known old version still appears in
   `maven-metadata.xml`, set `METADATA_SOURCE = "r2"` in `wrangler.toml` (or as a Worker variable)
   and redeploy.

`?flush=metadata` (with `FLUSH_TOKEN`) forces the next request to rebuild generated files.

## Develop and test

Node 22+.

```sh
cd apps/maven-bridge-worker
npm ci
npm test            # vitest in the Workers runtime (@cloudflare/vitest-plugin), no network
npm run typecheck
npm run dry-run     # wrangler deploy --dry-run --outdir dist
npm run dev         # local worker on http://localhost:8787 with local KV/R2
```

The tests mock `fetch`, so they never reach ForgeBox, the CDN or GitHub. `test/fixtures` holds a real
ForgeBox provider answer and the pom production generates for it.

## Deploy

`.github/workflows/maven-bridge-worker.yml`:

- pull requests touching `apps/maven-bridge-worker/**`: typecheck, tests, dry run — no deploy
- push to `main` touching the folder, or a manual run on `main`: tests, then
  `scripts/provision.mjs` creates the KV namespace and the R2 bucket if missing, sets the bucket's
  SNAPSHOT lifecycle rule (all idempotent) and writes the KV id into `wrangler.toml`, then
  `cloudflare/wrangler-action` deploys

It uses the org secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; they are passed only to the
provision, deploy and secret steps. Token permissions:

- Account: Workers Scripts Edit, Workers KV Storage Edit, Workers R2 Storage Edit (bucket and lifecycle rule)
- Zone `lucee-services.com`: Workers Routes Edit (custom domain), DNS Edit

Cloudflare creates the DNS record of each custom domain. A deploy from CI (non-interactive) replaces an
existing DNS record on that hostname; an interactive `wrangler deploy` asks first.

Rollback for `maven.lucee-services.com`: remove it from `routes` and deploy (this removes the custom domain
and its record), then restore the DNS-only CNAME `maven` → `ghs.googlehosted.com` (Cloud Run).

## Compare with production

```sh
npm run compare -- --prod https://maven.lucee-services.com --target https://mvn.lucee-services.com
npm run compare -- --paths my-paths.txt --method HEAD
```

`scripts/compare.mjs` requests each path on both hosts without following redirects and compares status,
`Location` and a SHA-256 of the body (generated timestamps normalized; `--strict` disables that).
It exits with 1 when anything differs.

## Cutover plan

1. **Test host**: deploy to `mvn.lucee-services.com` with `R2_MODE = "off"` (pure port, same redirects).
2. **Compare**: run `scripts/compare.mjs` against `maven.lucee-services.com` with a path list taken
   from real traffic; point a Lucee 7 test instance at `https://mvn.lucee-services.com/` and install
   extensions/core updates.
3. **Flip `maven.lucee-services.com`**: move the hostname from Cloud Run to this worker (add it as a
   second custom domain), keep Cloud Run running for a quick rollback, then retire it.
4. **Move artifacts to R2**, then set `R2_MODE = "serve"`:
   - **Bulk copy**: [Super Slurper](https://developers.cloudflare.com/r2/data-migration/super-slurper/)
     for a one-off copy of the bucket behind `cdn.lucee.org`, or
     [Sippy](https://developers.cloudflare.com/r2/data-migration/sippy/) on the `lucee-artifacts`
     bucket, which copies objects from the source bucket into R2 on first access. Both need the
     source to be an S3-compatible or GCS bucket and keep its key layout, which is the layout
     the worker expects.
   - **Lazy alternative**: `R2_FILL_ON_MISS = "true"` fills R2 from whatever the worker would
     redirect to (CDN or GitHub Releases), without access to the source bucket; files nobody asks
     for are never copied.
   - Once R2 has everything, the upstream redirects remain only as a fallback.
   - `wrangler.toml` enables serve mode and fill on miss for `maven.lucee-services.com` and
     `mvn.lucee-services.com` (`R2_HOSTS`), so production serves from R2 and downloads each
     artifact from its source once, on the first request. Rollback: remove `maven.lucee-services.com`
     from `R2_HOSTS` and deploy; that hostname goes back to the upstream redirects.

## Differences from the retired CFML bridge

- Health is also served on `/health` and `/healthcheck`; the CFML `describe` output is not served.
- Unknown (non-Maven) paths answer a plain text 404 instead of the Tomcat error page.
- When a provider or the upstream fails, the last good copy from KV is served instead of an error.
- Positive upstream `HEAD` checks are cached (Cache API); the CFML bridge checked on each request.
- Content types always come from the path's extension.
- Flushing requires `FLUSH_TOKEN`.
- Optional R2 serving and fill-on-miss (not in the CFML bridge).
- Checksums missing upstream are computed; the CFML bridge answered 404 (upstream groups) or
  redirected them to the `.lex` download (REST provider groups).
