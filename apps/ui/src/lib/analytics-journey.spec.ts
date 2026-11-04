import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
	SENSITIVE_ANALYTICS_CLASS,
	journeyTimeline,
	personAssertionLabel,
	productEventIdentityLabel,
	type JourneyProductEvent,
} from "./analytics-journey";

const productEvent = (
	overrides: Partial<JourneyProductEvent> = {},
): JourneyProductEvent => ({
	eventId: "p1",
	name: "signup_completed",
	occurredAt: "2026-11-01T10:00:02.000Z",
	source: "browser",
	actorId: null,
	anonymousId: "anon",
	properties: {
		plan: "pro",
		seats: 3,
		trial: false,
		coupon: null,
		items: ["a"],
	},
	dimensions: { country: "DE" },
	...overrides,
});

describe("journeyTimeline", () => {
	it("merges product, web and request activity newest first", () => {
		const items = journeyTimeline({
			product: [productEvent()],
			web: [
				{
					eventId: "w1",
					path: "/pricing",
					occurredAt: "2026-11-01T10:00:00.000Z",
					sessionId: "s1",
					device: "desktop",
					browser: "Firefox",
				},
			],
			requests: [
				{
					id: "r1",
					requestId: null,
					traceId: "t1",
					timestamp: "2026-11-01T10:00:01.000Z",
					method: "POST",
					path: "/api/signup",
					statusCode: 502,
					wallTime: 120,
				},
				{
					id: "r2",
					requestId: "req-2",
					traceId: null,
					timestamp: null,
					method: null,
					path: null,
					statusCode: null,
					wallTime: null,
				},
			],
		});
		expect(items.map((item) => item.id)).toEqual([
			"product:p1",
			"request:r1",
			"web:w1",
			"request:r2",
		]);
		expect(items[1]).toMatchObject({
			title: "POST /api/signup",
			label: "502",
			tone: "error",
		});
		expect(items[1]?.details).toContainEqual(["Request ID", "r1"]);
		expect(items[3]).toMatchObject({ title: "Request", label: "No status" });
		expect(items[0]?.details).toEqual([
			["plan", "pro"],
			["seats", "3"],
			["trial", "false"],
			["coupon", "null"],
			["items", '["a"]'],
			["dimension.country", "DE"],
			["Event ID", "p1"],
		]);
	});

	it("keeps verified Ploy Auth actors separate from asserted identities", () => {
		expect(productEventIdentityLabel(productEvent())).toBe("Browser event");
		expect(productEventIdentityLabel(productEvent({ source: "server" }))).toBe(
			"Server event",
		);
		const verified = productEvent({ actorId: "actor_1" });
		expect(productEventIdentityLabel(verified)).toBe(
			"Verified Ploy Auth actor",
		);
		expect(
			journeyTimeline({ product: [verified], web: [], requests: [] })[0]
				?.details,
		).toContainEqual(["Verified actor", "actor_1"]);
		expect(personAssertionLabel("browser")).toBe("Browser-asserted profile");
		expect(personAssertionLabel("server")).toBe("Server-asserted profile");
	});
});

describe("sensitive analytics surfaces", () => {
	const source = (path: string) =>
		readFileSync(new URL(path, import.meta.url), "utf8");

	it("opts identity views out of platform autocapture and replay", () => {
		expect(SENSITIVE_ANALYTICS_CLASS.split(" ")).toEqual(
			expect.arrayContaining(["ph-no-capture", "ph-mask"]),
		);
		const people = source("../components/analytics/analytics-people.tsx");
		expect(
			people.match(
				/className=\{`space-y-6 \$\{SENSITIVE_ANALYTICS_CLASS\}`\}/g,
			),
		).toHaveLength(2);
		expect(
			source("../components/analytics/product-analytics-settings.tsx"),
		).toContain("<DialogContent className={SENSITIVE_ANALYTICS_CLASS}>");
	});
});
