import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.toml" },
			miniflare: {
				// tests set credentials and the upstream themselves
				bindings: { CDN_UPSTREAM_URL: "https://origin.example.org/", S3_UPSTREAM_ACCESS_KEY_ID: "", S3_UPSTREAM_SECRET_ACCESS_KEY: "" }
			}
		})
	]
});
