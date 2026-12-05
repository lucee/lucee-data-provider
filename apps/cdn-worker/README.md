# CDN worker

Cloudflare Worker that serves the Lucee download files in the bucket layout of `cdn.lucee.org`
(flat names such as `lucee-light-6.2.0.321.jar`, `6.2.0.321.lco`, `lucee-express-6.2.0.321.zip`, and the
Maven layout below `org/`) from Cloudflare R2, with the same redirects and answers.

It runs on the test hostname **`cdn-r2.lucee.org`**. Once it answers like the current host, the same
worker can serve `cdn.lucee.org` without code changes: add it to `routes` and `SERVED_HOSTS` in
`wrangler.toml` and move the DNS record.

## What it does

| Request | Answer |
|---------|--------|
| `/artifacts/<path>` | `301` to `https://artifacts.lucee.org/<path>`, `cache-control: max-age=31536000` |
| `org/lucee/lucee/<v>/lucee-<v>[-light\|-zero].jar`, Lucee 7+, not a SNAPSHOT | `302` to the GitHub Release asset: tag `<v>` without qualifier, asset with the flat name (`lucee-light-<v>.jar`) |
| the same for older versions, when Maven Central has the file | `302` to `https://repo1.maven.org/maven2/<same path>` |
| `lucee-express-<v>.zip`, when GitHub Release `<v>` has that asset | `302` to the asset |
| `/` | the bucket listing (first page, as before), cached for an hour |
| any other key | the file, from R2; on a miss from the S3 bucket, then stored in R2 |
| a key nobody has | `404`, `application/xml`, `<Error><Code>NoSuchKey</Code>…` |
| a method other than GET / HEAD | `403` |

The `302` answers carry `cache-control: public, max-age=86400` and no body. Query strings are ignored, as
before. Files support `HEAD`, `Range` and conditional requests (`If-None-Match`, `If-Modified-Since`).
Answers carry `content-type`, `content-length`, `etag`, `last-modified` and `accept-ranges`; files in the
bucket root keep their old content type (`application/zip` for jars, `.lco`, `.war` and zips).
Existence checks for the conditional redirects (Maven Central, GitHub) are cached: hits for a day,
misses for an hour.

## Storage

The worker uses the R2 bucket **`lucee-artifacts`**, the one the [Maven bridge worker](../maven-bridge-worker)
serves, so a file is stored once for both hosts:

- **Core build files** are stored under their Maven-layout key. The flat name is translated with
  [`core-file-names.ts`](../maven-bridge-worker/src/core-file-names.ts), the module the bridge uses for the
  opposite direction:

  | flat name | R2 key |
  |-----------|--------|
  | `lucee-<v>.jar`, `lucee-<v>.war` | `org/lucee/lucee/<v>/lucee-<v>.jar` / `.war` |
  | `lucee-light-<v>.jar`, `lucee-zero-<v>.jar` | `org/lucee/lucee/<v>/lucee-<v>-light.jar` / `-zero.jar` |
  | `<v>.lco` | `org/lucee/lucee/<v>/lucee-<v>.lco` |
  | `lucee-express-<v>.zip` | `org/lucee/lucee/<v>/lucee-<v>-express.zip` |
  | `forgebox-<v>.zip`, `forgebox-light-<v>.zip` | `org/lucee/lucee/<v>/lucee-<v>-forgebox.zip` / `-forgebox-light.zip` |

- **SNAPSHOT files** go below `R2_SNAPSHOT_PREFIX` (`snapshots/`), like the bridge stores them, so the
  bucket's lifecycle rule expires them; they are filled again on the next request.
- **Everything else** (checksum files, installers, poms, extension files below `org/`, …) is stored once
  under its own key. Checksum files are never shared: their content names the file
  (`<hash>  6.2.0.321.lco`), so the two layouts differ.
- **Files that can change** (`maven-metadata.xml*`, `*.html`, names without a version such as
  `robots.txt`, folder keys) are never stored: they come from the upstream, cached for
  `PASSTHROUGH_CACHE_TTL_MINUTES`.
- **`src/divergent-keys.ts`** lists the flat names whose Maven-layout twin holds other bytes (older
  ForgeBox zips, some rebuilt files, and 7.1+ files whose GitHub Release asset differs). Those keep
  their own key. Regenerate it with `npm run divergent-keys` (reads the public bucket listing and the
  GitHub Release assets).

Lookup order in R2: the key the worker writes, the plain Maven key (bulk copies of SNAPSHOT files),
then the flat key (bulk copies of the bucket root).

## Upstream

On an R2 miss the file is read by its original key:

1. from the S3 bucket `S3_UPSTREAM_BUCKET` with signed read-only requests (the Maven bridge's
   [`s3-upstream.ts`](../maven-bridge-worker/src/s3-upstream.ts)), when both secrets are set;
2. if that fails (or there are no secrets), from `CDN_UPSTREAM_URL`.

A redirect of the HTTP upstream to another host (for example one of the rules above) is treated as a
miss. Every upstream request carries the header `x-lucee-cdn-hop`; a request with that header is
refused with `508`, and `CDN_UPSTREAM_URL` is ignored when it points at a host in `SERVED_HOSTS` or at
`cdn.lucee.org`, so the worker can never ask itself.

## Configuration

| Name | Default | Meaning |
|------|---------|---------|
| `SERVED_HOSTS` | `cdn-r2.lucee.org` | hostnames routed to this worker |
| `S3_UPSTREAM_ACCESS_KEY_ID`, `S3_UPSTREAM_SECRET_ACCESS_KEY` | – | secrets: the read-only IAM user (the same one the Maven bridge uses) |
| `S3_UPSTREAM_BUCKET`, `S3_UPSTREAM_REGION` | `lucee-downloads`, `eu-west-1` | the S3 bucket |
| `CDN_UPSTREAM_URL` | see `wrangler.toml` | HTTP origin serving the same bucket, used when the signed S3 read fails; never a hostname of this worker |
| `R2_FILL_ON_MISS` | `true` | store files fetched on a miss |
| `R2_SNAPSHOT_PREFIX` | `snapshots/` | must match the Maven bridge |
| `R2_FILL_STREAM_MAX_MB` | `32` | larger files are stored first, then served |
| `TIMEOUT` | `300` | seconds the upstream has to answer |
| `ARTIFACTS_REDIRECT_URL`, `MAVEN_CENTRAL_URL`, `GITHUB_RELEASES_URL` | see above | redirect targets |
| `NEGATIVE_CACHE_TTL_MINUTES` | `5` | how long a 404 is remembered |
| `PASSTHROUGH_CACHE_TTL_MINUTES` | `5` | cache time of files that can change |

## Development

```sh
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run --outdir dist
```

Compare the worker with the current host (status, location, length, type, body hash):

```sh
node scripts/compare.mjs                      # cdn.lucee.org vs cdn-r2.lucee.org, built-in paths
node scripts/compare.mjs --head /lucee-light-6.2.0.321.jar /6.2.0.321.lco
```

## Deployment

`.github/workflows/cdn-worker.yml` tests every pull request and deploys on a push to `main` (or a manual
run), with the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The custom domain
in `routes` is created by the deploy. The S3 secrets are set once:

```sh
npx wrangler secret put S3_UPSTREAM_ACCESS_KEY_ID
npx wrangler secret put S3_UPSTREAM_SECRET_ACCESS_KEY
```
