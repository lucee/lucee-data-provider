# Maven-only REST update and extension provider (Cloud Run)

This is a **completely separate** app from [`apps/updateserver`](../updateserver),
which stays the Pixl8 deployment (`update.lucee.org` / `extension.lucee.org`
via `endpoint.pixl8.cloud`). Do not change `apps/updateserver`,
`devops/Dockerfile.update`, or the `deploy-to-update` job in
`.github/workflows/ci.yml` for this service.

This app serves the same REST endpoints (`/rest/extension/provider/*`,
`/rest/update/provider/*` including `info`, `list`, download redirects,
`update-for`, and `/healthcheck/`) but talks **only** to the Maven
repositories (Maven Central, Sonatype snapshots, and
`https://maven.lucee-services.com/`). The image is Lucee 8 (same tag as
download8). Core versions come from `LuceeVersionsList()` /
`LuceeVersionsDetail()`; extensions are listed from the group-level
`maven-metadata.xml` of `org.lucee` and `io.forgebox` (artifactIds ending
in `-extension`), with versions and detail from `LuceeExtension()`. There is no S3 code path, the
image does not install the S3 extension, and the service needs no
secrets (no S3 credentials, no Sentry).

Expected differences versus Pixl8 (`https://update.lucee.org` /
`https://extension.lucee.org`):

- `/rest/update/provider/list` has the versions of the Maven layout (no
  4.x, fewer old snapshots, but the newest releases)
- core and extension downloads redirect to `maven.lucee-services.com` or
  Maven Central instead of `cdn.lucee.org` / `ext.lucee.org`
- `expressTemplates` only exists against S3 and answers **501**
- `forgebox/{version}` (`?light=true` for Lucee Light) redirects to the CommandBox
  engine package of that version (`FORGEBOX_ENGINE_URL`) instead of building one
- `buildLatest` and `cleanupForgeboxSnapshots` answer **200** and do nothing,
  `list-missing` answers **200** with `{}` (there are no flat files)

## Health check

`GET /healthcheck/` returns `OK` (200) immediately. It is a **separate
Lucee application** (`this.name=lucee-provider-maven-healthcheck`) and is
the liveness probe. `/healthcheck` without the trailing slash 302s to
`/healthcheck/`.

## Readiness

`GET /ready/` is the startup probe. It is also a separate application
(`this.name=lucee-provider-maven-ready`) and answers immediately:
`503 STARTING` until the provider services are loaded, then `200 READY`.
With it as the startup probe, a new revision only gets traffic once it
can serve it, and the previous revision keeps serving until then.

While the services are not loaded, every `/rest/` request is answered
with `503` and `Retry-After: 30` (`NOT_READY_RETRY_AFTER_SECONDS`) right
away instead of waiting for the load.

The first health-check request also fires a background warmup of the
main app (`/warmup/`). Service loading runs in a background thread.
Once `CACHE_DIR` (default `/download/provider`) holds a warm listing cache, list/info endpoints are
served from those JSON files while services finish starting.

## Shared cache with download8

This service and `download.lucee.org` (`apps/download8`) share the same
on-disk cache for core versions and extensions. Both write one JSON file
per key (`luceeVersionsList.json`, `extArtifacts_<groupId>.json`,
`extver_<groupId>_<artifactId>.json`, `extdata_<groupId>_<artifactId>_<version>.json`,
`luceeVerDetail_<version>.json`) into the folder named by
`CACHE_DIRECTORY`, using the same value shapes, stale-while-revalidate
windows, and never-cache-empty rules as download8's `Util.cfc`
(`dlCacheGet` / `dlCachePut`).

Both Cloud Run services must mount the same bucket at the same path and
set `CACHE_DIRECTORY` to that folder:

- bucket: `lucee_downloads`
- mount path: `/download`
- `CACHE_DIRECTORY=/download`

Whichever service is warm first fills the cache for the other. Empty
results are never cached. The image already sets `CACHE_DIRECTORY=/download`.

App-specific files (REST listing JSON, extension meta, Jira issues, Maven
indexes) go under `CACHE_DIR` (default `/download/provider`) so they cannot
collide with download8's `{key}.json` files in the shared folder.

## Listing cache

These responses are kept in memory as the serialised JSON and served as
they are (`services.InfoListingCache`):

- `/rest/update/provider/info/{version}` (one entry per version and language)
- `/rest/update/provider/list` (short and extended, per `type`)
- `/rest/update/provider/changelog/{from}/{to}` and `changelogDetailed/{from}/{to}`
- `/rest/extension/provider/info`

An entry is valid as long as the data it was built from has not changed
(its generation), not for a fixed time:

- core `info` and `list`: the core versions (`CoreVersions.getGeneration()`,
  changes when a read of the Maven metadata gives other versions). The
  versions are read again in the background once they are older than
  `UPDATES_MAVEN_CACHE_SECONDS`. `info` also depends on the Jira issues of
  the changelog (`JiraChangelogService.getIssuesGeneration()`, refreshed in
  the background every 15 minutes).
- core `changelog` and `changelogDetailed`: only the Jira issues
  (`JiraChangelogService.getIssuesGeneration()`).
- extension `info`: the extension meta (`ExtensionMetadataReader.getMetaGeneration()`).

Once the generation changed, the old entry is still served and rebuilt in
a background thread (one per entry). A miss is built on the request;
concurrent requests for the same entry wait for that one build. An error
answer is not cached. `?flush=true` is accepted and ignored.

JSON responses send a weak `ETag`, `Last-Modified` (when the entry was
built), `Cache-Control: public, max-age=INFO_CACHE_SECONDS` and
`Vary: Accept, Accept-Encoding`, and answer `If-None-Match` /
`If-Modified-Since` with `304`. A client that asks for another format
(`Accept`, or a format extension in the url) gets the REST layer's
serialisation as before. The core entries are bounded by
`CORE_LISTING_CACHE_ENTRIES` (default 2000).

List and info requests are answered with `503` until the Maven services
are ready (see Readiness) and then rebuild a missing listing. They do not
return a cached copy while startup is still running. `GET /healthcheck/`
and `GET /ready/` are separate applications and answer immediately.

Storage errors on the shared mount (for example "Stale file handle"
after another instance replaced a file while it was open) never leave
the service broken:

- A cache file that cannot be read is read again with a fresh open
  (after 100, 400 and 1000 ms). The extension meta, the extension Maven
  state and the Jira issues also keep a local copy of the last good
  content under the container's temp directory, which is used when the
  shared file still cannot be read. Otherwise it is a cache miss and is
  rebuilt from Maven / Jira.
- Writing a cache file is best effort: a failed write is logged and
  never fails the services load or a request.
- A failed services load is tried again right away (3 attempts), then
  by the next request after `SERVICES_RETRY_SECONDS`. Services that were
  loaded before are kept and still served.
- `/healthcheck/` answers `503` once the services have been failing for
  `HEALTH_FAIL_AFTER_SECONDS` (default 300). It never fails during the
  first load. Add a liveness probe so Cloud Run replaces such a
  container (the startup probe alone only runs at startup):
  `--liveness-probe=httpGetPath=/healthcheck/,periodSeconds=30,timeoutSeconds=5,failureThreshold=3`

The extension listings are built from the extension meta, which is
rebuilt in the background once it is older than
`EXTENSIONS_META_CACHE_SECONDS` (default `LISTING_CACHE_SECONDS`): the
listing cache's refresh brings it up to date first, so a refreshed
listing has the versions published since. The maven-metadata.xml reads
behind it are shared by the instances under `CACHE_DIR/maven/` for
`MAVEN_METADATA_CACHE_SECONDS` (default 300), with the HEAD results of
the download redirects (`maven-head.json`).

Other on-disk caches also live under `CACHE_DIR`: `maven-index/`,
`maven-detail/`, `maven-artifacts/`, `extensions/`, `jira/`.

## Missing artifacts

Whenever a requested artifact cannot be provided (a core version, an
extension, a jar/lex, or any other 404/not-found download path), the
app writes **one WARN line** to the console, prefixed with
`ARTIFACT_NOT_FOUND`, so it can be filtered in Cloud Logging:

```text
ARTIFACT_NOT_FOUND type=core path=/rest/update/provider/download/9.9.9.9 version=9.9.9.9 qualifier=lco id= ip=1.2.3.4 ua="Lucee (CFML Engine)"
```

Fields (space-separated `key=value`; `ua` is quoted):

| Field | Meaning |
|-------|---------|
| `type` | `core`, `extension` or `bundle` |
| `path` | request path and query string |
| `id` | extension id or bundle name (empty for core) |
| `version` | requested version |
| `qualifier` | file kind (`lco`, `jar`, `lex`, `war`, …) |
| `ip` | `X-Forwarded-For` (first hop) or `REMOTE_ADDR` |
| `ua` | `User-Agent` |

Cloud Logging filter:

```text
ARTIFACT_NOT_FOUND
```

## Bundle downloads and the bundle cache

`/rest/update/provider/download/{bundleName}/{bundleVersion}`:

1. Maven lookup (Maven Central, the Lucee repository): a `302` to the jar.
2. The bundle cache: the object `{BUNDLE_CACHE_PREFIX}{Bundle-SymbolicName}-{Bundle-Version}.jar`
   in the Cloud Storage bucket `BUNDLE_CACHE_BUCKET` (default
   `lucee_downloads`, prefix `provider/bundles/`, for example
   `provider/bundles/org.lucee.axis.extension-1.4.0.27-SNAPSHOT.jar`).
   With `BUNDLE_CACHE_PUBLIC_URL` set (a bucket with public read access) the
   answer is a `302` to the object, otherwise the jar is read from the bucket
   and sent by the instance (`Cache-Control: public, max-age=2592000`).
3. The `.lex` fallback: the extension `.lex` files that can contain the
   bundle (`org.lucee:<dashed-name>:<version>.lex`, for `org.lucee.*` names
   without the `org.lucee.` prefix, the extension listing by file name, and
   `services/legacy/lexBundles.json` for a bundle that ships in an extension
   of another name, e.g. `mssqljdbc4` in `mssql-jdbc-extension`). The `.lex`
   is downloaded, every `jars/*.jar` with a `Bundle-SymbolicName` and
   `Bundle-Version` is uploaded to the bundle cache under that name (the
   requested one first, `ifGenerationMatch=0`: an object that is there is never
   overwritten), and the download is answered from the cache (step 2).
4. Otherwise `404`, remembered per instance for `BUNDLE_NOT_FOUND_CACHE_SECONDS`
   (default 600 seconds), so repeated requests for a bundle that is not hosted do not walk through
   the repositories again. A jar published right after a miss is found once that time has passed.
   The `404` is sent with `Cache-Control: public, max-age=` `NOT_FOUND_CACHE_SECONDS` (default 300).

Costs and load:

- found objects are remembered per instance for good (a jar of a bundle
  version does not change), misses for `BUNDLE_CACHE_NEGATIVE_SECONDS`;
- a `.lex` is unpacked at most once per instance; requests for the jars of one
  `.lex` wait for that one unpack (named lock), and the other jars of it are in
  the bucket for every instance afterwards;
- nothing is kept on the disk of the instance; the `.lex` download has a
  timeout (`BUNDLE_LEX_TIMEOUT`) and a size limit (`BUNDLE_LEX_MAX_MB`);
- `latest` is not looked up in the bundle cache or in `.lex` files.

The service talks to the Cloud Storage JSON API with the token of its own
service account (metadata server, no key file). That account already writes to
`lucee_downloads` for the `/download` mount, so the default needs no new
permission. Without a metadata server (a local run) the cache and the fallback
are skipped (a `404` as before).

### Bundle lookup log

Each bundle lookup (one per `download/{bundleName}/{bundleVersion}` request) writes one single-line JSON record to
stdout when it is done. `BUNDLE_LOOKUP_LOG=false` turns it off.

```json
{"event":"bundleLookup","bundle":"org.example.bundle","version":"1.0.0","hit":"none","ms":4120,"steps":{"cache":{"ms":0},"simple":{"ms":310},"raw":{"ms":2900},"rename":{"ms":850},"bundleCache":{"ms":12},"lex":{"ms":48}}}
```

- `hit`: the step that found the bundle (`bucket`, `simple`, `raw`, `alias`, `rename`, `bundleCache`, `lex`),
  `cache` (answered from the in-memory lookup cache), `cache-miss` (a remembered 404) or `none` (not found, a new 404).
- `ms`: the whole lookup. `steps`: only the steps that were run, in order, with their time in milliseconds.
  `alias` and `rename` run the whole lookup again under another name; all of that counts in their own `ms`,
  there are no extra lines or steps for it. The number of remote checks per step is not counted.
- The record has no IP, header or other request data.

To tune the lookup, let it run for a while and aggregate the lines (in Cloud Logging, filter on
`jsonPayload.event="bundleLookup"`): look for steps with a high total time and no `hit`. Such a step can be
switched off with `BUNDLE_LOOKUP_SKIP`, e.g. `BUNDLE_LOOKUP_SKIP=rename,lex`. A skipped step is skipped in the
nested alias and rename lookups too. `bundleCache` is the lookup of a jar that an earlier `.lex` unpack put into
the bundle cache; the `lex` step reads that cache as well after it has unpacked an extension. The default
(empty) runs every step. A bundle that only a skipped step can find answers `404`.

## Local

From this directory:

```sh
docker compose up --build
# http://localhost:8080/healthcheck/  (should be "OK" right away)
# http://localhost:8080/rest/extension/provider/info
# http://localhost:8080/rest/update/provider/list
```

From the repository root:

```sh
docker build -f apps/updateserver-maven/Dockerfile -t lucee-update-maven .
docker run --rm -p 8080:8080 \
  -e CACHE_DIRECTORY=/download \
  -e CACHE_DIR=/download/provider \
  -e LUCEE_LOGGING_FORCE_APPENDER=console \
  lucee-update-maven
```

## Cloud Run (project `fine-way-396107`, region `europe-west1`)

`download.lucee.org` already runs in this project and region. Create or
update the sibling service `lucee-update` with this image. Do not deploy
or map domains from CI.

### 1. Secrets

None. Do not set `S3_EXTENSION_ACCESS_KEY_ID`, `S3_EXTENSION_SECRET_KEY`
or `SENTRY_DSN`. The image does not install the S3 or Sentry extensions.

### 2. Cloud Build trigger

The existing trigger
[`b40e43f4-fd52-45bf-800e-31657819f623`](https://console.cloud.google.com/cloud-build/triggers;region=global/edit/b40e43f4-fd52-45bf-800e-31657819f623?project=fine-way-396107)
used to build `apps/updateserver/Dockerfile` (which produces the same
image) and deploy with steps that live only in the GCP console, so a
manual `--cpu-throttling` on the service was not pinned in git. Point
the trigger at `apps/updateserver-maven/cloudbuild.yaml` so every deploy
from `main` sets request-based billing explicitly.

`cloudbuild.yaml` builds the image and then runs:

```sh
gcloud run services update lucee-update \
  --region europe-west1 \
  --image "$IMG" \
  --cpu-throttling \
  --min-instances=0
```

`--cpu-throttling` is request-based billing (CPU only while a request is
handled). `--min-instances=0` lets the service scale to zero. The update
command only changes the image and those two flags; probes, env vars, the
`/download` volume, CPU, memory and `--cpu-boost` stay as they are on
the service. Never use `--no-cpu-throttling` or
`gcloud run services replace` for this service: a full YAML replace can
drop the volume, the probes and this billing setting.

One-time console steps (this repository cannot edit the trigger):

1. Open the trigger link above (Cloud Build → Triggers → `b40e43f4` → Edit).
2. Under **Configuration**, choose **Cloud Build configuration file (yaml or json)**.
3. Set the file location to `apps/updateserver-maven/cloudbuild.yaml` (repository root).
4. If there is a separate "Deploy to Cloud Run" checkbox, or an inline
   `gcloud run deploy` / `services replace` step, remove it, otherwise
   each push would roll out twice. This file already updates the service.
5. Leave the **included files** filter as:

```text
apps/updateserver-maven/**
apps/updateserver/Dockerfile
devops/.CFconfig-update.json5
```

6. Save the trigger. The next merge to `main` that matches the filter
   will deploy with the flags. To pin billing immediately, without
   waiting for a merge:

```sh
gcloud run services update lucee-update \
  --project fine-way-396107 \
  --region europe-west1 \
  --cpu-throttling \
  --min-instances=0
```

After the first deploy from this file, confirm:

```sh
gcloud run services describe lucee-update \
  --region europe-west1 --project fine-way-396107 \
  --format="value(status.latestReadyRevisionName,spec.template.metadata.annotations)"
```

You should see `run.googleapis.com/cpu-throttling=true` and
`autoscaling.knative.dev/minScale=0`.

Background refreshes (`ext-meta-refresh`, listing-cache refresh,
core-versions refresh, Jira `fetch-issues`) already start from a
request, serve the stale copy, and finish in a thread. They do not run
on a timer while the instance is idle. With request-based billing those
threads only get CPU while a request (or a probe) is in flight. A long
refresh under only short requests could then still be running when the
15-minute "dead thread" timeout fires and a new refresh is started. If
listings stay stale for more than 15 minutes, add a Cloud Scheduler GET
of a `/rest/` path (not `/healthcheck/` or `/ready/`, which are a
separate Lucee application) every five minutes, or switch the stale path
to a synchronous refresh on the request. Neither is in this change.

Manual build from the repo root, after this PR is on `main`. This
command also deploys (`_DEPLOY` defaults to `true`); add `_DEPLOY=false`
to the substitutions to only build and push the image:

```sh
PROJECT=fine-way-396107
REGION=europe-west1
REPO=cloud-run-source-deploy
SERVICE=lucee-update
IMG="${REGION}-docker.pkg.dev/${PROJECT}/${REPO}/${SERVICE}:$(git rev-parse --short HEAD)"

gcloud builds submit --project "$PROJECT" --region "$REGION" \
  --config apps/updateserver-maven/cloudbuild.yaml \
  --substitutions=_IMAGE="$IMG" \
  .
```

### 3. Create or update the service

`/healthcheck/` answers immediately, so the startup probe can stay
short. The first request that needs Maven metadata can still take a
couple of minutes when the cache is empty; later revisions are fast
because listings, the shared download8 cache and Maven indexes live on the bucket. `--min-instances 0`
is the production setting (scale to zero, with request-based billing).
`--min-instances 1` would avoid a cold start on a Lucee "check for
updates", but it keeps an instance reserved; leave it at 0 unless that
is wanted.

```sh
gcloud run deploy "$SERVICE" \
  --project "$PROJECT" \
  --region "$REGION" \
  --image "$IMG" \
  --port 8080 \
  --allow-unauthenticated \
  --cpu 2 \
  --memory 2Gi \
  --timeout 300 \
  --cpu-boost \
  --cpu-throttling \
  --min-instances 0 \
  --max-instances 4 \
  --startup-probe=httpGetPath=/ready/,periodSeconds=10,timeoutSeconds=5,failureThreshold=23,initialDelaySeconds=10 \
  --liveness-probe=httpGetPath=/healthcheck/,periodSeconds=30,timeoutSeconds=5,failureThreshold=3 \
  --set-env-vars=CACHE_DIRECTORY=/download,CACHE_DIR=/download/provider,ALLOW_RELOAD=false,LUCEE_LOGGING_FORCE_APPENDER=console,LISTING_CACHE_SECONDS=300
```

Mount Cloud Storage bucket `lucee_downloads` at `/download` (volume type
Cloud Storage FUSE, the same mapping as the download8 service) so the
shared version/extension cache, listing JSON, Maven indexes and extension
meta survive restarts and are shared with download8 and between instances.
Both services must point `CACHE_DIRECTORY` at that same folder.
`cloudbuild.yaml` builds the image and updates the service with
`--cpu-throttling` and `--min-instances=0`. The volume, the environment
variables, the probes, CPU, memory and `--cpu-boost` are set on the
service and are left as they are.

The image sets `LUCEE_JAVA_OPTS=-Xms256m -Xmx1200m` (Tomcat's `setenv.sh`
copies that into `CATALINA_OPTS`). The base Lucee image defaults to a
512m heap, which is tight for a 2GiB service. A cold start reads
extension `.lex` files with `java.util.zip.ZipFile` so Lucee's `zip://`
resource does not extract whole archives (including large bundled jars)
into `{lucee-config}/temp/compress`. That extract folder previously grew
to several gigabytes and the Cloud Run container was SIGKILL'd with an
out-of-memory event, even though the JVM heap itself was only 512m.

Recommended probe settings (also in the snippet above):

| Setting | Value | Why |
|---------|-------|-----|
| Startup path | `/ready/` | separate app, `503` until the services are loaded |
| Initial delay | 10s | Tomcat start |
| Period | 10s | |
| Timeout | 5s | the probe does not load the main app |
| Failure threshold | 23 | 10s + 23 x 10s = 240s, the most a startup probe can wait; a revision that is not ready by then does not get traffic |
| Liveness path | `/healthcheck/` | `503` only after the services failed to load for `HEALTH_FAIL_AFTER_SECONDS` |

### 4. Test the `run.app` URL

```sh
URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')
curl -fsS "$URL/healthcheck/"
curl -fsS -o /dev/null -w '%{http_code}\n' "$URL/rest/extension/provider/info"
curl -fsS "$URL/rest/update/provider/list" | head
curl -fsS "$URL/rest/update/provider/info/7.0.0.395" | head
```

Compare those answers with `https://extension.lucee.org` and
`https://update.lucee.org` before touching DNS. See the expected
differences at the top of this file.

## Flood control

Each instance keeps a short in-memory count of requests by client IP and
path (the query string is not part of the key). Cloud Run sets
`X-Forwarded-For`; the first hop is used as the client IP, with
`REMOTE_ADDR` as the fallback.

If one IP asks for the same path more than `FLOOD_MAX_REQUESTS` times in
`FLOOD_WINDOW_SECONDS`, further requests for that path from that IP are
answered with `429` and `Retry-After` for `FLOOD_BLOCK_SECONDS`. Other
paths from the same IP are not affected. `/healthcheck/`, `/ready/` and
`/warmup/` are not counted.

The counts live only in the instance's memory, are bounded by
`FLOOD_MAX_ENTRIES`, and are dropped when the instance stops. A line
`FLOOD_CONTROL blocked ip=... path=...` is written once per block (not
once per blocked request). Query strings are never logged.

Defaults: 10 requests per 60 seconds, then a 3600 second block.
`FLOOD_CONTROL_ENABLED=false` turns it off.

### Blocked client IPs

`BLOCKED_IPS` is a comma-separated list of client IPs that are answered
with `403` before any other processing. IPv4 and IPv6 addresses are
matched exactly, and IPv4 CIDR ranges (for example `192.0.2.0/24`) are
supported too. The client IP is the one of the flood control. The list is
read and parsed once when the application starts; empty by default, and
then the check returns right away. It is set on the Cloud Run service as
an env var; `cloudbuild.yaml` does not set env vars, and a deploy keeps
the ones on the service. `/healthcheck/` and `/ready/` are separate
applications and are not affected.

### Repeated bundle 404s

Each instance also counts the bundle downloads
(`/rest/update/provider/download/{bundlename}/{bundleversion}`) that answered
`404`, per client IP and path (the query string is not part of the key, the
client IP is the one of the flood control). When one IP gets more than
`NOT_FOUND_LIMIT_MAX` bundle 404s for the same path within
`NOT_FOUND_LIMIT_WINDOW_SECONDS`, further requests for that path from that IP
are answered with `429`, `Retry-After` and `Cache-Control: no-store` for
`NOT_FOUND_LIMIT_BLOCK_SECONDS`. The `429` is answered before any bundle
lookup. Other paths and other IPs are not affected.

The counts live only in the instance's memory, expired entries are dropped,
the map is bounded by `NOT_FOUND_LIMIT_MAX_ENTRIES` (a new key past the cap is
not tracked), and everything is dropped when the instance stops. A line
`NOT_FOUND_LIMIT blocked ip=... path=...` is written once per block. Query
strings are never logged.

Defaults: more than 3 bundle 404s in 3600 seconds, then a 3600 second block.
`NOT_FOUND_LIMIT_ENABLED=false` turns it off.

## Environment variables

No secrets. All of these are optional (the image already sets the Cloud
Run defaults):

| Name | Default |
|------|---------|
| `CACHE_DIRECTORY` | `/download` in the image. Shared with download8 (same keys, same JSON files). Both services must set this to the same folder (the `lucee_downloads` bucket mounted at `/download`). Falls back to `CACHE_DIR`, then `/download`. |
| `CACHE_DIR` | `/download/provider` in the image. App-specific caches (listing JSON, Maven indexes, extension meta, Jira issues) go under this folder so they cannot collide with download8's shared `{key}.json` files. If unset, defaults to `CACHE_DIRECTORY/provider`. |
| `LOCAL_CACHE_DIR` | fallback alias for `CACHE_DIR` when `CACHE_DIR` is not set |
| `LISTING_CACHE_SECONDS` | `300` (five minutes). Default of `EXTENSIONS_META_CACHE_SECONDS`. |
| `CORE_LISTING_CACHE_ENTRIES` | `2000`. Most core `/info/{version}` and `/list` answers kept in memory, see Listing cache. |
| `LISTING_LOGO_MAX_SIZE` | empty (off). Opt-in, for example `260x100`: logos in the `/info` listing (`withLogo=true`) that are larger are scaled to fit and served as PNG when that is smaller. The Lucee Administrator scales them to 130x50 itself. `/info/{id}` keeps the original logo. |
| `ARTIFACTS_URL` | `https://artifacts.lucee.org/`. Public base URL for hosted extension logos (`{base}{group}-{artifact}.png`, dots become dashes). A trailing slash is added when missing. See `docs/artifacts-lucee-org.md`. Core jar/lco fallbacks are not affected. |
| `INFO_CACHE_SECONDS` | `300`. `Cache-Control: public, max-age=` of `/rest/extension/provider/info` and `/info/{id}`, and of `/rest/update/provider/info/{version}` and `/list`. They send a weak `ETag` and answer `If-None-Match` with 304; all but `/info/{id}` also send `Last-Modified`. JSON responses are gzip-compressed by Tomcat (set up in `docker-entrypoint.sh`). |
| `DOWNLOAD_CACHE_SECONDS` / `LATEST_CACHE_SECONDS` / `NOT_FOUND_CACHE_SECONDS` | `86400` / `300` / `300`. `Cache-Control: public, max-age=` of the `/full/{id}` and `/trial/{id}` answers: a redirect to an explicitly given version, a redirect to the latest version (no `version`), and a 404. |
| `LUCEE_LOGGING_FORCE_APPENDER` | `console` in the image (needed so `ARTIFACT_NOT_FOUND` and `FLOOD_CONTROL` lines show up in Cloud Logging) |
| `LUCEE_JAVA_OPTS` | `-Xms256m -Xmx1200m` in the image (a 2GiB Cloud Run container; the base image default is `-Xms64m -Xmx512m`) |
| `ALLOW_RELOAD` | unset/false (`?fwreinit` only works when this is true) |
| `HEALTH_FAIL_AFTER_SECONDS` | `300`. `/healthcheck/` answers `503` once the services have been failing to load this long, so a liveness probe replaces the container. `0` disables it. |
| `REQUEST_TIMEOUT_SECONDS` | `240`. Lucee request timeout, kept below the Cloud Run request timeout (`--timeout 300`). Background work (service load, meta and listing refreshes) has its own timeout. |
| `DEPENDENCIES_WAIT_SECONDS` | `180`. How long a `/rest/update/provider/dependencies/{version}` or `dependencies-read/{version}` request waits for the zip or the list to be built. The first request can then return the result itself. If the wait is exceeded, the request answers `503` with `Retry-After: 30` and the build goes on in the background. Capped at 10 seconds below `REQUEST_TIMEOUT_SECONDS`. |
| `DEPENDENCIES_STALE_SECONDS` | `600`. A build left in `running` for this long, or whose worker thread has died, is started again instead of answering `503` forever. |
| `NOT_READY_RETRY_AFTER_SECONDS` | `30`. `Retry-After` of the `503` a `/rest/` request gets while the services are not loaded yet. |
| `FLOOD_CONTROL_ENABLED` | `true`. In-memory request limits per client IP and path, see Flood control. `false` turns them off. |
| `FLOOD_MAX_REQUESTS` | `10`. How many times one IP may ask for the same path in `FLOOD_WINDOW_SECONDS` before it is blocked. |
| `FLOOD_WINDOW_SECONDS` | `60`. The window the request count is measured over. |
| `FLOOD_BLOCK_SECONDS` | `3600`. How long a blocked IP and path is answered with `429` and `Retry-After`. |
| `FLOOD_MAX_ENTRIES` | `20000`. Most IP and path keys kept in memory on one instance. Expired keys are dropped; a new key past the cap is allowed and not stored. |
| `BLOCKED_IPS` | empty. Comma-separated client IPs (or IPv4 CIDR ranges) answered with `403` before any other processing, see Blocked client IPs. |
| `NOT_FOUND_LIMIT_ENABLED` | `true`. In-memory limit for repeated bundle 404s per client IP and path, see Repeated bundle 404s. `false` turns it off. |
| `NOT_FOUND_LIMIT_MAX` | `3`. How many bundle 404s one IP may get for the same path in `NOT_FOUND_LIMIT_WINDOW_SECONDS`; the next one starts the block. |
| `NOT_FOUND_LIMIT_WINDOW_SECONDS` | `3600`. The window the bundle 404s are counted over. |
| `NOT_FOUND_LIMIT_BLOCK_SECONDS` | `3600`. How long a blocked IP and path is answered with `429` and `Retry-After`. |
| `NOT_FOUND_LIMIT_MAX_ENTRIES` | `20000`. Most IP and path keys kept in memory on one instance. |
| `SERVICES_RETRY_SECONDS` | `30`. When loading the provider services fails (for example an IO error on the shared cache folder), the next request after this many seconds starts a new load. The failure is never kept for the life of the instance. |
| `PORT` | Cloud Run sets this to `8080` |
| `FORGEBOX_ENGINE_URL` | `https://downloads.ortussolutions.com/lucee/lucee/`. Base of the `forgebox/{version}` redirect: `{base}{version}/cf-engine-{version}[-light].zip` |
| `EXTENSIONS_MAVEN_REPOS_RELEASES` / `LUCEE_MVN_REPO_RELEASES` | Maven Central |
| `EXTENSIONS_MAVEN_REPOS_SNAPSHOTS` / `LUCEE_MVN_REPO_SNAPSHOTS` | Sonatype snapshots |
| `EXTENSIONS_MAVEN_REPOS_MIXED` / `LUCEE_MVN_REPO_MIXED` | `https://maven.lucee-services.com/` |
| `EXTENSIONS_MAVEN_TIMEOUT` | `20` |
| `EXTENSIONS_MAVEN_DOWNLOAD_TIMEOUT` | `120` |
| `EXTENSIONS_MAVEN_THREADS` | `4` |
| `EXTENSIONS_META_CACHE_SECONDS` | `LISTING_CACHE_SECONDS` (300). Age at which the extension meta is rebuilt in the background |
| `MAVEN_METADATA_CACHE_SECONDS` | `300`. maven-metadata.xml reads shared under `CACHE_DIR/maven/` |
| `EXTENSIONS_MAVEN_FETCH_THREADS` | `5` |
| `EXTENSIONS_MAVEN_ONLY_MIN_CORE` | empty |
| `EXTENSIONS_PACKAGING_BACKFILL_MAX` | `200` |
| `UPDATES_VERSION_FILTER` | `major` |
| `UPDATES_MAVEN_CACHE_SECONDS` | `300` |
| `BUNDLE_CACHE_BUCKET` | `lucee_downloads`. Cloud Storage bucket of the bundle cache (jars extracted from extension `.lex` files). `none` switches the cache and the `.lex` fallback off. See Bundle downloads. |
| `BUNDLE_CACHE_PREFIX` | `provider/bundles/`. Objects are `{prefix}{Bundle-SymbolicName}-{Bundle-Version}.jar` |
| `BUNDLE_CACHE_PUBLIC_URL` | empty. Public base URL of the bucket (e.g. `https://storage.googleapis.com/<bucket>/`): a `302` to the object instead of sending the jar. Only for a bucket with public read access. |
| `BUNDLE_CACHE_TIMEOUT` | `20`. Seconds per Cloud Storage request |
| `BUNDLE_CACHE_NEGATIVE_SECONDS` | `600`. How long a missing object is remembered per instance |
| `BUNDLE_LEX_FALLBACK` | `true`. Look for a bundle that is on no Maven repository inside the extension `.lex` files |
| `BUNDLE_LEX_MAX_MB` | `100`. Largest `.lex` that is downloaded for it |
| `BUNDLE_LEX_TIMEOUT` | `60`. Download timeout of a `.lex` in seconds |
| `BUNDLE_NOT_FOUND_CACHE_SECONDS` | `600`. How long a bundle download that was not found is remembered per instance (no new lookup until then). `0`: not remembered |
| `BUNDLE_LOOKUP_LOG` | `true`. One JSON line per bundle download lookup (`"event":"bundleLookup"`) with the step that found the bundle and the time of each step, see Bundle lookup log. `false` turns it off |
| `BUNDLE_LOOKUP_SKIP` | empty (all steps run). Comma separated steps of the bundle lookup that are not run: `bucket`, `simple`, `raw`, `alias`, `rename`, `bundleCache`, `lex` (case insensitive). `cache` cannot be skipped, an unknown name is ignored with one warning at startup. See Bundle lookup log |

Jira changelogs are read from the public Jira Cloud API and cached under
`CACHE_DIR/jira/` (default `/download/provider/jira/`); no Jira token is required. The live Jira fetch runs in the background after the provider is ready and never blocks startup.
