# Frozen bundle lookup index: format

Design for serving GET /rest/update/provider/download/{bundle}/{version}/ from a Cloudflare Worker with one static JSON file, replacing the dynamic findBundle chain in apps/updateserver-maven (lucee/lucee-data-provider, main 26623ad).

Prepared 2026-12-16 (Europe/Zurich). Read-only: nothing was deployed, uploaded or published.

## 1. What the current chain does

findBundle (services/BundleDownloadService.cfc) runs these steps in order:

1. **cache**: in-memory lookup cache. A remembered hit answers "cache", a remembered miss answers "cache-miss".
2. **bucket**: the old S3 bundle bucket. bundleS3Root is empty in the Maven-only mode, so this step does nothing today.
3. **simple**: MavenMatcher.getMatch. Only for names in mavenMappings.json (175 names). It reads the Maven Central maven-metadata.xml of the mapped group:artifact and matches the requested version exactly. If there is no exact match and the requested version ends in ".0", it also accepts the version without that ".0" (OSGi adds a zero). For version "latest" it takes the metadata's <latest>.
4. **raw**: MavenMatcher raw search. It tries a list of Maven paths (rawSearchPaths) in repo1.maven.org, raw.githubusercontent.com/lucee/mvn, maven.lucee-services.com and oss.sonatype.org snapshots. The paths include org/lucee/<Bundle-SymbolicName>/<Bundle-Version>/..., which is where the "Upload Maven jar" workflow writes. The version is used exactly as requested. For "latest" it reads <release> or <latest> from org/lucee/<name>/maven-metadata.xml on maven.lucee-services.com.
5. **alias**: known Bundle-SymbolicName synonyms, from _bundleNameAliases: jtds and net.sourceforge.jtds, image.extension and org.lucee.image.extension, hibernate.extension and org.lucee.hibernate.extension. Each alias runs steps 1 to 4.
6. **rename**: if the name contains "-", replace every "-" with "."; otherwise, if it contains ".", replace every "." with "-". The renamed name runs steps 1 to 4. Aliases are not tried again for the renamed name.
7. **bundleCache**: the jar in GCS lucee_downloads under provider/bundles/<name>-<version>.jar. It answers a 302 only if BUNDLE_CACHE_PUBLIC_URL is set. It is not set, so the provider streams the jar with 200.
8. **lex**: find the extension .lex (extension listing by file name, or MavenMatcher.findLexUrls, which also uses lexBundles.json), unpack it, store its OSGi jars in the bundle cache and answer from there (streamed, 200).
9. **none**: 404 "No jar available for bundle X in Version Y". A miss is remembered for 10 minutes.

download/lucee.core/{version} is the core .lco download, not a bundle lookup.

The index replaces all of this with a table lookup. Every entry records the answer the live provider gives today.

## 2. File

One JSON object, bundle-index.json, stored as one R2 object, for example bundles/index.json. It is about 750 KB (about 90 KB gzipped), so the Worker can keep it in memory or in the Cache API. KV is possible too, but one R2 object is enough.

~~~json
{
  "format": "lucee-bundle-index",
  "formatVersion": 1,
  "generated": "2026-12-16 11:45 (Europe/Zurich)",
  "lookup": { "nameMatch": "case-insensitive", "versionMatch": "exact, case-sensitive; ...", "order": [...] },
  "aliases": { "jtds": ["net.sourceforge.jtds"], "net.sourceforge.jtds": ["jtds"],
               "image.extension": ["org.lucee.image.extension"], "org.lucee.image.extension": ["image.extension"],
               "hibernate.extension": ["org.lucee.hibernate.extension"], "org.lucee.hibernate.extension": ["hibernate.extension"] },
  "lexBundles": { "mssqljdbc4": ["mssql-jdbc-extension"], "...": [] },
  "decisions": { "centralIdenticalLive404": "keep-404" },
  "bundles": {
    "redis.extension": {
      "3.0.0.46": { "status": "resolved", "url": "https://maven.lucee-services.com/org/lucee/redis.extension/3.0.0.46/redis.extension-3.0.0.46.jar",
                    "sha1": "e5449bba...", "size": 95375, "source": "lucee-services", "liveStatus": 302, "step": "raw" }
    },
    "argon2.extension": {
      "1.0.0.5": { "status": "pending-upload", "url": null, "sha1": "3e43c96d...", "source": "bundle-cache", "liveStatus": 200,
                   "target": "https://maven.lucee-services.com/org/lucee/argon2.extension/1.0.0.5/argon2.extension-1.0.0.5.jar",
                   "lex": { "lex": "argon2-extension-1.0.0.5.lex", "lexUrl": "https://...", "jarPath": "jars/argon2-extension-1.0.0.5.jar", "sha1": "...", "size": 5061 },
                   "lexCount": 1 }
    }
  },
  "notFound": {
    "com.mysql.cj": { "8.0.9": { "liveStatus": 404, "reason": "...", "centralUrl": "https://repo1.maven.org/maven2/mysql/mysql-connector-java/8.0.9-rc/...", "centralCoordinates": "mysql:mysql-connector-java:8.0.9-rc" } }
  },
  "skipped": [ { "bundle": "${bundlename}", "version": "2.7.2.1-BETA", "reason": "placeholder name" } ],
  "counts": { }
}
~~~

### Entry fields

| Field | Meaning |
|---|---|
| status | "resolved" (302 to url), or "pending-upload" (the jar is served today from the GCS bundle cache, streamed as 200, but is not on a public Maven URL yet). Known misses live in notFound. |
| url | Redirect target. The URL the live provider redirects to, stored as-is, so snapshot or renamed Maven coordinates stay correct. null while pending. |
| sha1, size | sha1 and size of the bytes the provider serves today. For pending entries this is the sha1 of the streamed jar. |
| source | lucee-services, maven-central, lucee-mvn-github (raw.githubusercontent.com/lucee/mvn), lucee-services-upload (uploaded 2026-12-16 as org.lucee:<BSN>:<BV>), maven-central-identical (one of the 41 byte-identical Central jars), bundle-cache (pending). |
| liveStatus | What the live provider answered on 2026-12-16: 302, 200 (streamed from the bundle cache) or 404. |
| step | The findBundle step that found it in the backfill (simple or raw). |
| target | For pending entries: the lucee-services URL the jar gets after the batch upload, org/lucee/<BSN>/<BV>/<BSN>-<BV>.jar. |
| lex | For pending entries: one .lex that contains the jar, with its URL, the jar path inside it and the sha1 of that jar. |
| lexSha1Differs | The served bytes differ from the jar inside the .lex (see conflicts.md). |
| lexVariants | For pending bundles with several byte variants in .lex files. |
| latest | true on a "latest" entry. |

## 3. Worker lookup

1. Parse {bundle} and {version} from the path. Accept a trailing slash. Ignore the query string completely, and never log it: old 5.4 and 6.2 clients send serverSecurityKey and webSecurityKey there.
2. **Exact**: look up the name case-insensitively and the version exactly. If version is "latest" in any case, use the key "latest".
3. **Alias**: if there is no entry, try each name in aliases[bundle] the same way.
4. **Rename**: if there is still no entry, apply the rename rule (section 1, step 6) and look that name up exactly. Do not apply aliases to the renamed name.
5. If an entry is found:
   - resolved: 302 with Location = url. Cache-Control is public, max-age=86400 for a pinned version and max-age=300 for "latest", as today.
   - pending-upload: while the batch upload is not finished, proxy the request to Cloud Run, which streams the jar. After the upload, the entry becomes resolved with url = target.
6. **Known miss**: if nothing was found, check notFound in the same order (exact, alias, rename). If found, answer 404 with the current text and Cache-Control max-age=300.
7. **Unknown**: the pair is not in the index at all. Until the index is known to be complete (all requested names collected from logs), proxy to Cloud Run. After that, answer 404.

generate_index.py contains this lookup as Index.lookup(), and the log replay uses it.

### Why these matching rules

Checked against the live provider on 2026-12-16:

| Request | Live answer | Rule |
|---|---|---|
| LOG4J/1.2.17, REDIS.EXTENSION/3.0.0.46 | 302, same as lower case | names are case-insensitive |
| org.lucee.commons.logging/1.2.0.0000l | 302 | version case: see below |
| redis.extension/3.0.0.21-beta | 404 | version case is significant on the raw Maven path |
| log4j/Latest, log4j/LATEST | 302 | "latest" is case-insensitive |
| org.apache.commons.logging/1.2 and /1.2.0 | both 302 to commons-logging 1.2 | no version normalization in the index: both requested versions are separate keys, and each is stored only if it was seen |
| net.sourceforge.jtds/1.2.8 | 302 to lucee-services org/lucee/jtds/1.2.8 | alias |
| net-sourceforge-jtds/1.3.1 | 404 | rename gives net.sourceforge.jtds, but aliases are not applied after rename |
| lucee-image-extension/1.0.0.47-SNAPSHOT | 302 to lucee.image.extension | rename |
| image.extension/2.0.0.33 | 302 to org.lucee.image.extension 2.0.0.33 | alias |

Version normalization: the current code does not normalize versions, except for one rule in the simple step. A requested version ending in ".0" also matches the Maven version without that ".0". The raw, bundle cache and lex steps compare exactly. The index stores the requested version as the key and the resolved URL as the value, so this rule is already baked in. For example, org.apache.commons.logging 1.2.0 points at commons-logging-1.2.jar. A request for a version that is not a key is not rewritten.

Version case: the served jar decides. Maven paths are case-sensitive, so a raw hit fails for a different case. The bundle cache and lex steps can still serve it, as with org.lucee.axis.extension/1.4.0.36-snapshot, which returns 200. The index matches versions exactly. The only known gap is a case variant of a bundle-cache entry. Those are rare, and they can be proxied while pending.

## 4. Alias table

- aliases: the six synonyms from _bundleNameAliases, verbatim. They are applied only when the requested name and version have no entry of their own.
- The rename rule is not a table. It is computed, as in the code.
- lexBundles (mssqljdbc4, jtds, net.sourceforge.jtds to the mssql-jdbc-extension or jtds-jdbc-extension .lex) is only used by the lex step to find a .lex. It is kept in the file for reference and is not used by the Worker lookup.
- lucee.image.extension is not an alias of image.extension. image.extension/1.0.0.47-SNAPSHOT is 404 live, while lucee.image.extension/1.0.0.47-SNAPSHOT is 200.

## 5. Known 404s

notFound lists pairs that the live provider answers with 404 today:

- bundles from the lex inventory that are not on Maven and are not served by the bundle cache or lex fallback either (33, not counting the placeholder);
- the 24 byte-identical Central bundles that 404 live, kept as 404 until decided (bundle-index.central-all.json has them as Central redirects instead);
- misses seen in the bundleLookup log (2).

Known 404s let the Worker answer loops cheaply without asking the origin. A pair that is in neither bundles nor notFound is "unknown", not a known miss.

## 6. latest

"latest" is stored as a version key with the URL the provider resolves today. Only the three latest pairs from the log are in this index: bcprov, log4j and org.lucee.oracle. latest changes when a newer version is published, so the release workflow must refresh these entries (section 7). Other latest requests are "unknown" and go to Cloud Run until they are collected from logs and added.

## 7. How a release workflow appends an entry

The next step (release workflows) updates the index whenever a bundle jar or an extension .lex is published:

1. Download bundles/index.json from R2, with its ETag.
2. For each OSGi bundle (Bundle-SymbolicName n, Bundle-Version v) that the release publishes, or that is inside the released .lex:
   1. Work out what the provider would serve. If org/lucee/<n>/<v>/<n>-<v>.jar or another Maven path exists, that is the URL. Otherwise the jar is uploaded as org.lucee:<n>:<v> first (extension-bundles-to-r2 does this), and the URL is https://maven.lucee-services.com/org/lucee/<n>/<v>/<n>-<v>.jar.
   2. If bundles[n][v] is already "resolved", leave it alone. An existing entry keeps the bytes the provider served before, and published jars are not overwritten.
   3. Otherwise set bundles[n][v] = { status: "resolved", url, sha1, size, source }, and remove notFound[n][v] if it is there. A bundle that was a known miss and is now published becomes a hit, as it does today once the 10-minute miss cache expires.
   4. If a "latest" entry exists for n, recompute it with the same rule the provider uses and update its url and sha1.
3. After the batch upload of pending bundles: for every pending-upload entry whose target now exists, check that the uploaded sha1 equals the entry's sha1 (the bytes served today). Then set status "resolved", url = target and source "lucee-services-upload". If the sha1 differs, keep it pending and report it.
4. Write the file back with If-Match on the ETag, so two releases cannot overwrite each other. If the write fails, retry from step 1. Update "generated".
5. Purge the Cache API copy in the Worker, or use a short TTL on the index object.

Never write a query string, and never publish RC, BETA or ALPHA bundles to Maven Central. The index only points at URLs.

## 8. Rebuilding

~~~
python3 generate_index.py                      # offline, from the saved probes in probe/
python3 generate_index.py --probe              # refresh the live probes (read-only GETs)
python3 generate_index.py --central-404 central  # point all 41 Central-identical bundles at Central
~~~

Inputs: /workspace/lucee-bundle-backfill (inventory.json, missing-bundles.csv, uploaded.json), the bundleLookup log export, and probe/ (live-missing.json, live-extra.json, jarsha.json, mismatch-manifests.json).

