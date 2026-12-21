import type { Env } from "../src/env";

declare module "cloudflare:workers" {
	const env: Env;
}
