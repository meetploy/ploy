import { describe, expect, it } from "vitest";

import {
	analyticsIdentitySchema,
	analyticsPseudonym,
	identityLookup,
} from "./analytics-identity.js";
import { incomingBatchSchema } from "./product-analytics-validation.js";

const config = { projectId: "project-a", pseudonymSecret: "secret-a" };

describe("analytics identity", () => {
	it("normalizes identify traits and rejects extra or malformed values", () => {
		expect(
			analyticsIdentitySchema.parse({
				distinctId: " user-1 ",
				email: " Ada@Example.TEST ",
				organizationId: " org-1 ",
			}),
		).toEqual({
			distinctId: "user-1",
			email: "ada@example.test",
			organizationId: "org-1",
		});
		for (const value of [
			{ distinctId: "" },
			{ distinctId: "a\u0000b" },
			{ distinctId: "x".repeat(129) },
			{ distinctId: "u", email: "not-an-email" },
			{ distinctId: "u", name: "Ada" },
		]) {
			expect(analyticsIdentitySchema.safeParse(value).success).toBe(false);
		}
	});

	it("keys lookups by project and kind, separately from context pseudonyms", () => {
		const person = identityLookup(config, "person", "user-1");
		expect(person).toMatch(/^[a-f0-9]{64}$/);
		expect(identityLookup(config, "person", " user-1 ")).toBe(person);
		expect(identityLookup(config, "email", "A@B.test")).toBe(
			identityLookup(config, "email", "a@b.test"),
		);
		expect(identityLookup(config, "organization", "user-1")).not.toBe(person);
		expect(
			identityLookup({ ...config, projectId: "project-b" }, "person", "user-1"),
		).not.toBe(person);
		expect(
			identityLookup(
				{ ...config, pseudonymSecret: "secret-b" },
				"person",
				"user-1",
			),
		).not.toBe(person);
		expect(analyticsPseudonym(config, "$person\0user-1")).not.toBe(person);
		expect(analyticsPseudonym(config, "user-1")).not.toBe(person);
	});

	it("rejects control characters in anonymous contexts", () => {
		const event = {
			id: "4f8b7c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e",
			name: "signup",
			version: 1,
			timestamp: new Date().toISOString(),
		};
		const batch = (anonymousId: string) =>
			incomingBatchSchema.safeParse({
				version: 1,
				consent: true,
				events: [{ ...event, anonymousId }],
			}).success;
		expect(batch("$person\0u")).toBe(false);
		expect(batch("ctx\u0007")).toBe(false);
		expect(batch("ctx-1")).toBe(true);
	});
});
