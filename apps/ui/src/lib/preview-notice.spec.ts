import { describe, expect, test } from "vitest";

import { describePreviewNotice } from "./preview-notice";

describe("the notice about public previews", () => {
	test("says plainly what a preview can reach", () => {
		const notice = describePreviewNotice({
			hasPreviews: true,
			reaches: ["database", "files", "auth", "secrets"],
			hasCustomDomain: true,
		});
		expect(notice.title).toBe("This project's previews are public");
		expect(notice.description).toBe(
			"Anyone with the link can open this project's previews. Previews run unreviewed code with this project's production database, files, sign-in data and secrets.",
		);
	});

	test("names one thing, or nothing, when the project has no more", () => {
		const describeReaches = (reaches: ["databases"] | []) =>
			describePreviewNotice({
				hasPreviews: true,
				reaches,
				hasCustomDomain: false,
			}).description;
		expect(describeReaches(["databases"])).toContain(
			"with this project's production databases.",
		);
		expect(describeReaches([])).not.toContain("production");
	});

	test("speaks of older versions when there are no previews", () => {
		const notice = describePreviewNotice({
			hasPreviews: false,
			reaches: ["environment"],
			hasCustomDomain: false,
		});
		expect(notice.title).toBe("Older versions of this project are public");
		expect(notice.description).toContain("its own commit URL");
		expect(notice.description).toContain(
			"Older versions run with this project's production environment variables.",
		);
	});

	test("says before the click what stops working", () => {
		const consequences = (hasCustomDomain: boolean) =>
			describePreviewNotice({
				hasPreviews: true,
				reaches: [],
				hasCustomDomain,
			}).consequences.join("\n");
		expect(consequences(true)).toContain("outside this organization");
		expect(consequences(true)).toContain("webhooks");
		expect(consequences(true)).toContain("401");
		expect(consequences(true)).toContain(
			"live site and its domains stay public",
		);
		expect(consequences(true)).not.toContain("PLOY_URL");
		expect(consequences(false)).toContain("PLOY_URL");
	});
});
