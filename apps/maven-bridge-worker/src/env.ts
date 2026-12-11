export interface Env {
	/** KV namespace for provider indexes, upstream group files and the cache generation. */
	BRIDGE_CACHE: KVNamespace;
	/** Optional R2 bucket holding the artifacts (served when R2_MODE = "serve"). */
	ARTIFACTS?: R2Bucket;

	/** Pipe list "provider|groupId|upstream,..." or a JSON array (see README). */
	EXTENSION_PROVIDERS?: string;
	/** Legacy single provider mode. */
	EXTENSION_PROVIDER?: string;
	GROUP_ID?: string;
	CACHE_TTL_MINUTES?: string;
	/**
	 * Directory listings (index.html) and maven-metadata.xml files are cached per location for
	 * this many minutes, then read again from the upstream. Default 5, 0 = not cached.
	 */
	METADATA_CACHE_TTL_MINUTES?: string;
	/**
	 * Where org.lucee maven-metadata.xml and the group index come from:
	 * "upstream" = fetch the current upstream (previous behaviour),
	 * "r2" = generate from R2 listings only,
	 * "merge" = union of R2 listings and the upstream file (default, until the
	 * one-off copy of the S3 history into R2 is done).
	 */
	METADATA_SOURCE?: string;
	/** Minutes a generated metadata file is reused from KV before it is rebuilt. Default 60. */
	METADATA_GENERATE_TTL_MINUTES?: string;
	/** Timeout in seconds for upstream/provider requests. */
	TIMEOUT?: string;
	/** Base URL of the GitHub Release assets for core files; empty disables the lookup. */
	GITHUB_RELEASES_URL?: string;
	/** "off" (default) or "serve": serve artifacts found in the R2 bucket. */
	R2_MODE?: string;
	/**
	 * "true": in serve mode, an immutable artifact that is not in R2 yet is fetched
	 * from its source, streamed to the client and stored in R2 (lazy migration).
	 */
	R2_FILL_ON_MISS?: string;
	/**
	 * Fill-on-miss files up to this size (MB) are streamed to the client while they are
	 * stored; larger files are stored first, then served from R2. Default 32, 0 = always store first.
	 */
	R2_FILL_STREAM_MAX_MB?: string;
	/**
	 * Checksums (.sha1, .md5, ...) the upstream does not have are computed from the artifact,
	 * for artifacts up to this size (MB); larger ones answer 404. Default 128, 0 = never compute.
	 */
	CHECKSUM_MAX_MB?: string;
	/**
	 * Computed checksums of artifacts up to this size (MB) are hashed inside the request; larger
	 * ones are hashed in the background and answer 404 until they are cached. Default 16, 0 = always background.
	 */
	CHECKSUM_INLINE_MAX_MB?: string;
	/**
	 * Minutes a 404 of the upstream (existence checks, listings, metadata) is remembered per location,
	 * so crawlers asking for files that do not exist do not reach the upstream every time.
	 * Default 5, 0 = never.
	 */
	NEGATIVE_CACHE_TTL_MINUTES?: string;
	/**
	 * Comma separated hostnames that use R2 (R2_MODE, R2_FILL_ON_MISS); other hostnames
	 * and the cron behave as with R2_MODE = "off". Empty = every hostname.
	 */
	R2_HOSTS?: string;
	/** Optional key prefix inside the R2 bucket. */
	R2_PREFIX?: string;
	/**
	 * Key prefix (after R2_PREFIX) of the SNAPSHOT files the worker stores, so a lifecycle
	 * rule can expire them. Default "snapshots/".
	 */
	R2_SNAPSHOT_PREFIX?: string;
	/**
	 * Days after which stored SNAPSHOT files are deleted. Only read by scripts/provision.mjs,
	 * which sets the bucket's lifecycle rule. Default 90, 0 = keep forever.
	 */
	R2_SNAPSHOT_RETENTION_DAYS?: string;
	/**
	 * Days after which ALPHA, BETA and RC objects (outside R2_SNAPSHOT_PREFIX) are deleted
	 * by the daily cron. Default 90, 0 = disable the job.
	 */
	R2_PRERELEASE_RETENTION_DAYS?: string;
	/**
	 * Comma-separated Maven version qualifiers expired by the daily cron
	 * (e.g. "ALPHA,BETA,RC"). Default ALPHA,BETA,RC.
	 */
	R2_PRERELEASE_QUALIFIERS?: string;
	/**
	 * "true": the daily cron logs matching keys but does not delete them.
	 */
	R2_PRERELEASE_CLEANUP_DRY_RUN?: string;
	/** Secret: access key id of the IAM user that reads the S3 bucket behind the CDN (see README, "S3 upstream"). */
	S3_UPSTREAM_ACCESS_KEY_ID?: string;
	/** Secret: secret access key of that IAM user. Without both secrets misses are fetched from the CDN URL. */
	S3_UPSTREAM_SECRET_ACCESS_KEY?: string;
	/** S3 bucket behind the CDN origin. Default "lucee-downloads". */
	S3_UPSTREAM_BUCKET?: string;
	/** AWS region of that bucket. Default "eu-west-1". */
	S3_UPSTREAM_REGION?: string;
	/** CDN origin the bucket is served at; its URLs are mapped to S3 keys. Default "https://cdn-s3.lucee.org/". */
	S3_UPSTREAM_URL?: string;
	/** Secret: required for ?flush=true. When unset, flushing is disabled. */
	FLUSH_TOKEN?: string;
}
