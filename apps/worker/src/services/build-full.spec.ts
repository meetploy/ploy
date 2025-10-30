import { describe, test } from "vitest";

import { ProjectKind } from "@ploy/db";

import { buildDynamic } from "./build-dynamic.js";

async function _testDynamic() {
	const repositoryId = "";
	const deploymentId = "";
	const commitSha = "";
	const environmentVariables = {};
	const projectKind = ProjectKind.DYNAMIC;
	const exactProjectKind = "nextjs";
	const customBuildCommand = "";
	const customOutDir = "";
	const basePath = "";
	const isMonorepo = false;
	const baseDirectory = "";
	const installBase = "";
	const buildCommandInInstallBase = false;
	await buildDynamic(
		repositoryId,
		deploymentId,
		commitSha,
		environmentVariables,
		projectKind,
		exactProjectKind,
		customBuildCommand,
		customOutDir,
		basePath,
		isMonorepo,
		baseDirectory,
		installBase,
		buildCommandInInstallBase,
	);
}

describe("modifyNextConfigForStandalone", () => {
	test("worker", async () => {
		// todo refactor buildDynamic to separate git clone and production like things into a diff method so that we can just call the function to build a project
		await buildDynamic("");
	});
});
