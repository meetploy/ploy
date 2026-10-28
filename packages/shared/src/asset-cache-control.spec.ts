import { describe, expect, it } from "vitest";

import {
	getAssetCacheControl,
	IMMUTABLE_ASSET_CACHE_CONTROL,
	isImmutableAssetPath,
	MEDIA_ASSET_CACHE_CONTROL,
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
		"/_next/image",
		"/_nuxt/builds/latest.json",
		"/assets/index-BxT3nq9.js",
		"/assets/-BxT3nq9a.js",
		"/static/index-BxT3nq9a.js",
		"/docs/assets/index-BxT3nq9a.js",
		"/robots.txt",
		"/manifest.webmanifest",
		"/data.json",
		"/.png",
	])("revalidates %s", (path) => {
		expect(isImmutableAssetPath(path)).toBe(false);
		expect(getAssetCacheControl(path)).toBe(REVALIDATE_ASSET_CACHE_CONTROL);
	});

	it.each([
		"/favicon.ico",
		"/assets/logo.svg",
		"/assets/logo-darkmode.svg",
		"/assets/hero-background.png",
		"/images/Photo.JPG",
		"/fonts/inter.woff2",
		"/media/intro.mp4",
		"/files/guide.pdf",
	])("caches unhashed media %s for an hour", (path) => {
		expect(isImmutableAssetPath(path)).toBe(false);
		expect(getAssetCacheControl(path)).toBe(MEDIA_ASSET_CACHE_CONTROL);
	});
});
