import { describe, expect, test } from "vitest";

import {
	branchFromRef,
	normalizeStorageRepoId,
	parseStoragePushEvent,
	storageWebhookDedupeKey,
} from "./webhook.js";

const after = "a".repeat(40);

describe("parseStoragePushEvent", () => {
	test("reads repository identity from any documented field", () => {
		expect(
			parseStoragePushEvent({
				repository: { repo_name: "org1/app" },
				ref: "refs/heads/main",
				after,
			})?.repoCandidates,
		).toEqual(["org1/app"]);
		expect(
			parseStoragePushEvent({
				repository: { id: "org1/app", url: "https://x.example/org1/app.git" },
				ref: "refs/heads/main",
				before: "b".repeat(40),
				after,
			}),
		).toEqual({
			repoCandidates: ["org1/app"],
			ref: "refs/heads/main",
			before: "b".repeat(40),
			after,
		});
	});

	test("strips import and ephemeral namespaces", () => {
		expect(normalizeStorageRepoId("https://x.example/o/r+import.git")).toBe(
			"o/r",
		);
		expect(normalizeStorageRepoId("o/r+ephemeral")).toBe("o/r");
	});

	test("rejects payloads without a ref, sha or repository", () => {
		expect(parseStoragePushEvent(null)).toBeNull();
		expect(parseStoragePushEvent({ ref: "refs/heads/main", after })).toBeNull();
		expect(
			parseStoragePushEvent({ repository: { id: "o/r" }, after }),
		).toBeNull();
	});
});

describe("webhook helpers", () => {
	test("builds stable dedupe keys", () => {
		expect(
			storageWebhookDedupeKey("push", "o/r", "refs/heads/main", after),
		).toBe(`push:o/r:refs/heads/main:${after}`);
	});

	test("extracts branch names from heads only", () => {
		expect(branchFromRef("refs/heads/feature/x")).toBe("feature/x");
		expect(branchFromRef("refs/tags/v1")).toBeNull();
	});
});
