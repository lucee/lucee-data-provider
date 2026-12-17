export interface Env {
	/** the R2 bucket shared with the Maven bridge (lucee-artifacts) */
	ARTIFACTS: R2Bucket;
	/** Secret: access key id of the read-only IAM user of the S3 bucket (same user as the Maven bridge). */
	S3_UPSTREAM_ACCESS_KEY_ID?: string;
	/** Secret: secret access key of that IAM user. Without both secrets S3 is skipped. */
	S3_UPSTREAM_SECRET_ACCESS_KEY?: string;
	/** S3 bucket the files come from on an R2 miss. Default "lucee-downloads". */
	S3_UPSTREAM_BUCKET?: string;
	/** AWS region of that bucket. Default "eu-west-1". */
	S3_UPSTREAM_REGION?: string;
	/**
	 * HTTP origin that serves the same bucket with the same keys; asked when the signed S3 read fails.
	 * Must never be a hostname served by this worker (the worker refuses such a setting).
	 */
	CDN_UPSTREAM_URL?: string;
	/** Comma separated hostnames this worker serves; CDN_UPSTREAM_URL must not be one of them. */
	SERVED_HOSTS?: string;
	/** "true" (default): files fetched on an R2 miss are stored in R2. */
	R2_FILL_ON_MISS?: string;
	/** Key prefix of SNAPSHOT files in R2; must match the Maven bridge (default "snapshots/"). */
	R2_SNAPSHOT_PREFIX?: string;
	/** Files up to this size (MB) are streamed to the client while they are stored. Default 32. */
	R2_FILL_STREAM_MAX_MB?: string;
	/** Seconds the upstream has to answer with headers. Default 300. */
	TIMEOUT?: string;
	/** Where /artifacts/<file> redirects to. Default "https://artifacts.lucee.org/". */
	ARTIFACTS_REDIRECT_URL?: string;
	/** Maven Central, target of the redirects of older core jars. Default "https://repo1.maven.org/maven2/". */
	MAVEN_CENTRAL_URL?: string;
	/** GitHub Releases download base. Default "https://github.com/lucee/Lucee/releases/download/". */
	GITHUB_RELEASES_URL?: string;
	/** Minutes a 404 is remembered per path (0 = never). Default 5. */
	NEGATIVE_CACHE_TTL_MINUTES?: string;
	/** Minutes files that can change (maven-metadata.xml, robots.txt, ...) are cached. Default 5. */
	PASSTHROUGH_CACHE_TTL_MINUTES?: string;
	/**
	 * "true" (default): what R2 does not have is read from the S3 bucket (S3_UPSTREAM_* / CDN_UPSTREAM_URL) and,
	 * for files, stored in R2. "false": R2 and the Maven bridge only; a miss answers like the bucket (404 NoSuchKey).
	 */
	S3_FALLBACK?: string;
	/**
	 * Maven bridge that generates org/lucee maven-metadata.xml (+ checksums) and the directory listings from R2.
	 * Default "https://maven.lucee-services.com/"; empty = not used (those files then come from S3 only).
	 */
	MAVEN_BRIDGE_URL?: string;
}
