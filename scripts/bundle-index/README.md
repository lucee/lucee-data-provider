# Bundle index update

Keeps bundles/index.json in the R2 bucket lucee-artifacts up to date. That file is the frozen OSGi bundle lookup
index that the Cloudflare update worker reads for GET /rest/update/provider/download/{bundle}/{version}/, instead of
the lookup chain of the Cloud Run update provider. The format and the update rules are in FORMAT.md.

## Files

| File | Purpose |
|---|---|
| ../bundle-index-update.mjs | reads the index, merges new entries, validates, writes it back |
| ../bundle-index-update.test.mjs | unit tests (node --test scripts/*.test.mjs, also run by ci.yml) |
| bundle-index.seed.json | the approved Central-all index (2026-12-16, the 24 Central-identical 404s redirect to Maven Central); used when R2 has no index yet |
| mavenMappings.json | copy of the provider's mavenMappings.json, for the same lookup order and "latest" rule |
| FORMAT.md | format description |

## Location

R2 key BUNDLE_INDEX_KEY (default bundles/index.json), below R2_PREFIX when that is set, in the bucket of R2_BUCKET.
The update worker in progress uses the same key (BUNDLE_INDEX_KEY = "bundles/index.json").
https://maven.lucee-services.com/bundles/index.json serves the same object, so a dry run without credentials can read it.

## Workflow

.github/workflows/bundle-index-update.yml can be called (workflow_call) or run by hand (workflow_dispatch, dry run by default).

Callers in lucee/Lucee (branch 7.1, the ref the extension workflows use):

- "Upload Maven jar" (upload-maven-jar.yml) calls it after the upload with the uploaded jar, or with the batch list.
- "Extension S3 upload" (extension-s3-upload.yml) calls it after the upload with the published .lex
  (org.lucee:<artifactId>:<version>). Every extension release workflow that calls extension-s3-upload.yml@7.1 is covered.
- The core build does not publish OSGi bundles, so it does not call it.

Inputs: jars, lexes (https URLs or org.lucee:<artifactId>:<version>), batch_url, promote_pending, publish_missing, dry_run.

Required: org variables R2_ENDPOINT, R2_BUCKET (optional R2_PREFIX), and for a real run the org secrets
R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, available to the repository that starts the run.

## What one run does

1. Read the index from R2 with its ETag. If it is not there, start from bundle-index.seed.json.
   An index whose decisions.centralIdenticalLive404 is not "central" is refused.
2. Collect the OSGi bundles of the inputs: Bundle-SymbolicName and Bundle-Version from the jar manifest, or from every
   jars/*.jar and maven/**.jar in a .lex. Plain jars without Bundle-SymbolicName are skipped.
3. For each pair, find the URL the provider would redirect to: the published jar itself, the Maven coordinates of a
   maven/ jar in the .lex, then the raw search paths of the provider (Maven Central, lucee/mvn on GitHub,
   maven.lucee-services.com). If there is none, the jar from the .lex is published as
   org.lucee:<Bundle-SymbolicName>:<Bundle-Version> (never overwriting), and that URL is used.
4. Merge: an existing resolved entry is left alone; a pending-upload entry becomes resolved when the sha1 matches;
   a known miss (notFound) that is now published becomes a hit; otherwise the entry is added.
5. If the bundle has a "latest" entry, recompute it with the provider's rule.
6. With --promote-pending, pending-upload entries whose target is published with the same sha1 become resolved.
7. Validate the schema, update generated and counts, and write with If-Match on the ETag (If-None-Match: * when
   creating). A lost race is retried from step 1, up to 5 times.

The worker caches the index for BUNDLE_INDEX_TTL_SECONDS (300), so a change is visible within 5 minutes.
