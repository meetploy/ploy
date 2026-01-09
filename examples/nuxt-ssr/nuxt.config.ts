export default defineNuxtConfig({
	compatibilityDate: "2025-01-01",
	nitro: {
		preset: "cloudflare-module",
		output: {
			dir: ".output",
		},
	},
});
