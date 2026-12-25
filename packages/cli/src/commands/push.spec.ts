import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getApiClient } from "@/lib/api-client.js";

import { push } from "./push.js";

vi.mock("@/lib/api-client.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getApiClient: vi.fn(),
}));
vi.mock("@/lib/git.js", () => ({
	getCurrentBranch: () => Promise.resolve("main"),
	runGit: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
}));

describe("ploy push", () => {
	const output: string[] = [];

	beforeEach(() => {
		output.length = 0;
		vi.spyOn(console, "log").mockImplementation((line: string) => {
			output.push(line);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function serve(deploymentProtection: string | undefined) {
		vi.mocked(getApiClient).mockResolvedValue({
			GET: (path: string) =>
				Promise.resolve({
					response: { status: 200 },
					data:
						path === "/projects/{id}"
							? { project: { repositoryId: "repo1", deploymentProtection } }
							: {
									repository: {
										provider: "ploy",
										name: "app",
										defaultBranch: "main",
									},
								},
				}),
			POST: () =>
				Promise.resolve({
					response: { status: 200 },
					data: { remoteUrl: "https://git.invalid/app.git", expiresAt: "" },
				}),
		} as unknown as Awaited<ReturnType<typeof getApiClient>>);
	}

	it.each([
		["feature", "previews", true],
		["feature", "all", true],
		["feature", "none", false],
		// A server from before the setting was reported.
		["feature", undefined, false],
		["main", "previews", false],
	])(
		"after pushing %s with protection %s, mentions the sign-in: %s",
		async (branch, protection, mentioned) => {
			serve(protection);
			await push(branch, { project: "proj1" });
			const text = output.join("\n");
			expect(text).toContain("Pushed.");
			expect(text.includes("The preview is private")).toBe(mentioned);
		},
	);
});
