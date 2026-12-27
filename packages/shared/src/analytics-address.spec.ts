import { describe, expect, it } from "vitest";

import { cleanAddress, cleanAnalyticsEvent } from "./analytics-address.js";

const MARKER = "made-up-marker";
const SITE = "https://app.example.test";

describe("cleanAddress", () => {
	it.each([
		[`${SITE}/`, `${SITE}/`],
		[SITE, SITE],
		[`${SITE}/login?callbackUrl=%2Fx&email=${MARKER}`, `${SITE}/login`],
		[`${SITE}/login?`, `${SITE}/login`],
		[`${SITE}/pricing#${MARKER}`, `${SITE}/pricing`],
		[`${SITE}/pricing?a=1#?utm_source=${MARKER}`, `${SITE}/pricing`],
		[`https://${MARKER}:${MARKER}@app.example.test/a`, `${SITE}/a`],
		[`https://${MARKER}@app.example.test:8443/a`, `${SITE}:8443/a`],
		[`mailto:hi@example.test?body=${MARKER}`, "mailto:hi@example.test"],
	])("reduces %s", (address, expected) => {
		expect(cleanAddress(address)).toBe(expected);
	});

	it.each([
		"utm_source",
		"utm_medium",
		"utm_campaign",
		"utm_term",
		"utm_content",
		"utm_id",
		"gclid",
		"gbraid",
		"wbraid",
		"fbclid",
		"msclkid",
		"ttclid",
		"twclid",
		"li_fat_id",
		"ref",
		"gad_source",
		"gclsrc",
		"dclid",
		"igshid",
		"rdt_cid",
		"epik",
		"qclid",
		"sccid",
		"irclid",
		"mc_cid",
	])("keeps %s", (name) => {
		expect(cleanAddress(`${SITE}/?token=${MARKER}&${name}=a+b%20c&x=1`)).toBe(
			`${SITE}/?${name}=a+b+c`,
		);
	});

	it("leaves an address with nothing to remove exactly as it is", () => {
		const address = `${SITE}/a%20b?utm_source=x%20y&gclid=Z`;
		expect(cleanAddress(address)).toBe(address);
	});

	it.each([
		"UTM_SOURCE",
		"xutm_source",
		"utm",
		"gclid2",
		"Ref",
		"_kx",
		"source",
	])("does not keep %s", (name) => {
		expect(cleanAddress(`${SITE}/?${name}=${MARKER}`)).toBe(`${SITE}/`);
	});

	it("keeps every value of a repeated name", () => {
		expect(
			cleanAddress(
				`${SITE}/?utm_source=a&token=${MARKER}&utm_source=b&token=c`,
			),
		).toBe(`${SITE}/?utm_source=a&utm_source=b`);
	});

	it("reads encoded names", () => {
		expect(
			cleanAddress(`${SITE}/?utm%5Fsource=a&%74oken=${MARKER}&utm_x%26y=b`),
		).toBe(`${SITE}/?utm_source=a&utm_x%26y=b`);
	});

	it.each([
		[
			`ref=${encodeURIComponent(`https://u:${MARKER}@x.test/p?t=${MARKER}#z`)}`,
			"https://x.test/p",
		],
		[`ref=${encodeURIComponent(`/join/${MARKER}?t=1`)}`, "/join/redacted"],
		[
			`ref=${encodeURIComponent("https://x.test/p?utm_source=a")}`,
			"https://x.test/p",
		],
		["ref=Ready%3F+%231", "Ready? #1"],
	])("cleans an address in a kept value: %s", (query, expected) => {
		const cleaned = new URL(cleanAddress(`${SITE}/?${query}`));
		expect(cleaned.searchParams.get("ref")).toBe(expected);
	});

	it.each([
		["/join/made-up-marker", "/join/redacted"],
		["/join/made-up-marker/", "/join/redacted/"],
		["/invitations/made-up-marker/accept", "/invitations/redacted/accept"],
		["/auth/reset-password/made-up-marker", "/auth/reset-password/redacted"],
		["/auth/verify-email/made%2Dup'marker", "/auth/verify-email/redacted"],
		["/reset-password", "/reset-password"],
		["/blog/join-us/today", "/blog/join-us/today"],
		[
			"/_next/static/chunks/app/join/%5Btoken%5D/page-0123456789abcdef.js",
			"/_next/static/chunks/app/join/%5Btoken%5D/page-0123456789abcdef.js",
		],
		[
			"/_next/static/chunks/app/reset-password/page-0123456789abcdef.js",
			"/_next/static/chunks/app/reset-password/page-0123456789abcdef.js",
		],
	])("hides a secret path segment: %s", (path, expected) => {
		expect(cleanAddress(`${SITE}${path}?token=${MARKER}`)).toBe(
			`${SITE}${expected}`,
		);
	});

	it.each([
		"",
		" ",
		"$direct",
		"/login?token=x",
		"not an address",
		"https://",
		"https://[",
		"https://a b/",
		"//x.test/",
		"%",
	])("turns %j into an empty string", (address) => {
		expect(cleanAddress(address)).toBe("");
	});

	it("does not throw on broken or hostile input", () => {
		for (const address of [
			`${SITE}/?utm_source=%zz&%=%&=&&&`,
			`${SITE}/%zz?%E0%A4%A=${MARKER}`,
			`${SITE}/?${"ref=/?".repeat(20_000)}`,
			`${SITE}/?ref=${"https://x.test/?ref=".repeat(20_000)}`,
			`${SITE}/?utm_source=\uD800`,
			undefined as unknown as string,
			null as unknown as string,
			{} as unknown as string,
		]) {
			expect(cleanAddress(address)).not.toContain(MARKER);
		}
	});
});

function clean(
	event: string,
	properties: Record<string, unknown>,
	rest: {
		$set?: Record<string, unknown>;
		$set_once?: Record<string, unknown>;
	} = {},
) {
	const cleaned = cleanAnalyticsEvent({
		uuid: "u",
		event,
		properties,
		timestamp: new Date(0),
		...rest,
	});
	expect(JSON.stringify(cleaned)).not.toContain(MARKER);
	return cleaned!;
}

describe("cleanAnalyticsEvent", () => {
	it("passes a rejected event on", () => {
		expect(cleanAnalyticsEvent(null)).toBeNull();
	});

	it("cleans a page view and its person properties", () => {
		const page = `${SITE}/join/${MARKER}?token=${MARKER}&utm_source=news#${MARKER}`;
		const cleaned = clean(
			"$pageview",
			{
				token: "phc_project",
				$current_url: page,
				$pathname: `/join/${MARKER}`,
				$host: "app.example.test",
				$referrer: `https://search.example.test/?q=${MARKER}`,
				$referring_domain: "search.example.test",
				$session_entry_url: page,
				$session_entry_pathname: `/join/${MARKER}`,
				$session_entry_referrer: "$direct",
				$session_entry_utm_source: "news",
				$prev_pageview_pathname: `/join/${MARKER}`,
				ph_keyword: MARKER,
				$session_entry_ph_keyword: MARKER,
				_kx: MARKER,
				utm_source: "news",
				gclid: "G1",
				title: "Join",
				$screen_width: 1200,
				$prev_pageview_id: null,
			},
			{
				$set: { email: "a@example.test", name: "A / B?", page },
				$set_once: {
					$initial_current_url: page,
					$initial_pathname: `/join/${MARKER}`,
					$initial_ph_keyword: MARKER,
					$initial__kx: MARKER,
					$initial_utm_source: "news",
					$initial_gclid: null,
				},
			},
		);
		const address = `${SITE}/join/redacted?utm_source=news`;
		expect(cleaned).toEqual({
			uuid: "u",
			event: "$pageview",
			timestamp: new Date(0),
			properties: {
				token: "phc_project",
				$current_url: address,
				$pathname: "/join/redacted",
				$host: "app.example.test",
				$referrer: "https://search.example.test/",
				$referring_domain: "search.example.test",
				$session_entry_url: address,
				$session_entry_pathname: "/join/redacted",
				$session_entry_referrer: "$direct",
				$session_entry_utm_source: "news",
				$prev_pageview_pathname: "/join/redacted",
				utm_source: "news",
				gclid: "G1",
				title: "Join",
				$screen_width: 1200,
				$prev_pageview_id: null,
			},
			$set: { email: "a@example.test", name: "A / B?", page: address },
			$set_once: {
				$initial_current_url: address,
				$initial_pathname: "/join/redacted",
				$initial_utm_source: "news",
				$initial_gclid: null,
			},
		});
	});

	it("cleans an autocaptured click", () => {
		const cleaned = clean("$autocapture", {
			$external_click_url: `https://x.test/?t=${MARKER}`,
			$el_text: `Open ${SITE}/join/${MARKER} or (/login?a=${MARKER}) now?`,
			$elements: [
				{ tag_name: "a", attr__href: `?token=${MARKER}`, nth_child: 1 },
				{ tag_name: "a", attr__href: `reset?token=${MARKER}#x` },
				{ tag_name: "a", attr__href: `//u:${MARKER}@x.test/a?b=${MARKER}` },
				{ tag_name: "form", attr__action: `/save?key=${MARKER}&ref=x` },
			],
			$elements_chain: [
				`a.flex.hover:x:attr__href="/login?redirect=/join/${MARKER}"href="/login?redirect=/join/${MARKER}"nth-child="1"text="Sign in"`,
				`a:attr__href="?q=\\"${MARKER} ${MARKER}"nth-child="2"`,
				`a:attr__data-x="ends\\"attr__href="/a?b=${MARKER}"nth-child="3"`,
				`form:attr__action="save?key=${MARKER}"attr__title="Really? #1"`,
			].join(";"),
		});
		expect(cleaned.properties).toEqual({
			$external_click_url: "https://x.test/",
			$el_text: `Open ${SITE}/join/redacted or (/login now?`,
			$elements: [
				{ tag_name: "a", attr__href: "", nth_child: 1 },
				{ tag_name: "a", attr__href: "reset" },
				{ tag_name: "a", attr__href: "//x.test/a" },
				{ tag_name: "form", attr__action: "/save?ref=x" },
			],
			$elements_chain: [
				`a.flex.hover:x:attr__href="/login"href="/login"nth-child="1"text="Sign in"`,
				`a:attr__href=""nth-child="2"`,
				`a:attr__data-x="ends\\"attr__href="/a"nth-child="3"`,
				`form:attr__action="save"attr__title="Really? #1"`,
			].join(";"),
		});
	});

	it("cleans web vitals, exceptions and heatmaps", () => {
		const vitals = clean("$web_vitals", {
			$web_vitals_LCP_value: 12.5,
			$web_vitals_LCP_event: {
				$current_url: `${SITE}/a?token=${MARKER}`,
				attribution: { url: `${SITE}/i.png?sig=${MARKER}` },
				entries: [{ name: `${SITE}/b#${MARKER}`, startTime: 3 }],
			},
		});
		expect(vitals.properties).toEqual({
			$web_vitals_LCP_value: 12.5,
			$web_vitals_LCP_event: {
				$current_url: `${SITE}/a`,
				attribution: { url: `${SITE}/i.png` },
				entries: [{ name: `${SITE}/b`, startTime: 3 }],
			},
		});

		const exception = clean("$exception", {
			$exception_list: [
				{
					value: `Failed to fetch "${SITE}/invitations/${MARKER}/accept?a=${MARKER}"`,
					stacktrace: {
						frames: [{ filename: `${SITE}/_next/a.js?x=${MARKER}`, lineno: 3 }],
					},
				},
			],
		});
		expect(exception.properties).toEqual({
			$exception_list: [
				{
					value: `Failed to fetch "${SITE}/invitations/redacted/accept"`,
					stacktrace: {
						frames: [{ filename: `${SITE}/_next/a.js`, lineno: 3 }],
					},
				},
			],
		});

		const heatmap = clean("$$heatmap", {
			$heatmap_data: {
				[`${SITE}/a?token=${MARKER}`]: [{ x: 1 }],
				[`${SITE}/a?tab=2`]: [{ x: 2 }],
			},
		});
		expect(heatmap.properties).toEqual({
			$heatmap_data: { [`${SITE}/a`]: [{ x: 1 }, { x: 2 }] },
		});
	});

	it("cleans the page and request addresses of a replay, not its DOM", () => {
		const dom = { type: 2, cv: "2024-10", data: "\u001f\u008b/a?b#c" };
		const styles = { type: 3, data: { source: 8, text: `url("/f.woff?v=1")` } };
		const cleaned = clean("$snapshot", {
			$session_id: "s",
			$snapshot_data: [
				{ type: 4, data: { href: `${SITE}/join/${MARKER}?a=${MARKER}` } },
				{ type: 5, data: { payload: { href: `${SITE}/b?a=${MARKER}` } } },
				{
					type: 6,
					data: { payload: { requests: [{ name: `${SITE}/c?a=${MARKER}` }] } },
				},
				dom,
				styles,
			],
		});
		expect(cleaned.properties).toEqual({
			$session_id: "s",
			$snapshot_data: [
				{ type: 4, data: { href: `${SITE}/join/redacted` } },
				{ type: 5, data: { payload: { href: `${SITE}/b` } } },
				{ type: 6, data: { payload: { requests: [{ name: `${SITE}/c` }] } } },
				dom,
				styles,
			],
		});
	});

	it("leaves text without addresses alone and stays fast on long text", () => {
		const properties = {
			feature: "and/or 50% off? #1",
			source_repository: "owner/repo",
			$raw_user_agent: "Mozilla/5.0 (compatible; +http://bot.example.test/a)",
			$time: 1.5,
			$active: ["a", true, undefined],
		};
		expect(clean("x", properties).properties).toEqual(properties);

		const started = performance.now();
		for (const text of ["a-", "a", '="', "/", " /", "a://", "/join/", "?"]) {
			const long = text.repeat(65_000 / text.length);
			clean("x", { text: long, $elements_chain: long, attr__href: long });
		}
		expect(performance.now() - started).toBeLessThan(5000);
	});
});
