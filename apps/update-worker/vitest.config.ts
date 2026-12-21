import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.toml" },
			miniflare: {
				bindings: {
					LEGACY_FALLBACK_ENABLED: "true",
					LEGACY_FALLBACK_ORIGIN: "https://lucee-update-712327080957.europe-west1.run.app",
					BUNDLE_INDEX_TTL_SECONDS: "0",
					CORE_EXISTENCE_CACHE_SECONDS: "0"
				}
			}
		})
	]
});
