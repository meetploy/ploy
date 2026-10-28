import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Only immutable prerendered images are populated. Other caching remains disabled.
export default defineCloudflareConfig({
	incrementalCache: {
		name: "ploy-prerendered-images",
		get: staticAssetsCache.get.bind(staticAssetsCache),
		async set() {},
		async delete() {},
	},
});
