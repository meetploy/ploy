import { describe, expect, it } from "vitest";

import {
	getAssetCacheControl,
	IMMUTABLE_ASSET_CACHE_CONTROL,
	isImmutableAssetPath,
	REVALIDATE_ASSET_CACHE_CONTROL,
} from "./asset-cache-control.js";

describe("asset cache control", () => {
	it.each([
		"/_next/static/chunks/main-app.js",
		"/_next/static/abc123/_buildManifest.js",
		"/_nuxt/entry.DlBdRk5x.js",
		"/assets/index-BxT3nq9a.js",
		"/assets/index-a1b2c3d4.css",
		"/assets/my-component-Ck_9-xQz.js",
		"/assets/fonts/inter-D7lq3V0e.woff2",
		"/assets/index-BxT3nq9a.js.map",
	])("treats %s as immutable", (path) => {
		expect(isImmutableAssetPath(path)).toBe(true);
		expect(getAssetCacheControl(path)).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
	});

	it.each([
		"/",
		"/index.html",
		"/404.html",
		"/favicon.ico",
		"/_next/image",
		"/_nuxt/builds/latest.json",
		"/assets/logo.svg",
		"/assets/logo-darkmode.svg",
		"/assets/hero-background.png",
		"/assets/index-BxT3nq9.js",
		"/assets/-BxT3nq9a.js",
		"/static/index-BxT3nq9a.js",
		"/docs/assets/index-BxT3nq9a.js",
	])("revalidates %s", (path) => {
		expect(isImmutableAssetPath(path)).toBe(false);
		expect(getAssetCacheControl(path)).toBe(REVALIDATE_ASSET_CACHE_CONTROL);
	});
});
