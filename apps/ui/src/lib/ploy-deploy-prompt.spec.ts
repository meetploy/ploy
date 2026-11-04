import { execFileSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { buildPloyDeployPrompt } from "./ploy-deploy-prompt";

describe("AI deployment prompt", () => {
	it("targets the created project and production branch without a push credential", () => {
		const prompt = buildPloyDeployPrompt("project-123", "production");
		expect(prompt).toContain(
			"npx @meetploy/cli push HEAD --project 'project-123' --remote-branch 'production'",
		);
		expect(prompt).toContain("npx @meetploy/cli login");
		expect(prompt).toContain("Do not create or connect a GitHub");
		expect(prompt).toContain("never commit secrets or .env files");
		expect(prompt).toContain(
			"Private source code does not make the deployed website private",
		);
		expect(prompt).not.toContain("https://");
	});

	it("quotes shell arguments without interpreting branch names", () => {
		const branch = "release'$(printf injected)";
		const prompt = buildPloyDeployPrompt("project-123", branch);
		const command = prompt
			.split("\n\n")
			.find((line) => line.startsWith("npx @meetploy/cli push"));
		expect(command).toBeDefined();
		const output = execFileSync(
			"sh",
			["-c", command!.replace("npx @meetploy/cli push", "printf '%s\\n'")],
			{ encoding: "utf8" },
		);
		expect(output.split("\n")).toEqual([
			"HEAD",
			"--project",
			"project-123",
			"--remote-branch",
			branch,
			"",
		]);
	});
});
