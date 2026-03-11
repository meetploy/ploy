import { describe, expect, test } from "vitest";

import { getDeploymentResolverCacheKeys } from "./deployment-resolver-cache.js";

describe("getDeploymentResolverCacheKeys", () => {
	test("includes production, branch, sha, and custom domain hostnames", () => {
		const keys = getDeploymentResolverCacheKeys(
			"ploybot",
			"abcdef1234567890",
			"main",
			["bot.example.com"],
			"ploy.example.com",
		);

		expect(keys.sort()).toEqual(
			[
				"deployment-resolver:bot.example.com",
				"deployment-resolver:ploybot---main.ploy.example.com",
				"deployment-resolver:ploybot--abcdef1.ploy.example.com",
				"deployment-resolver:ploybot.ploy.example.com",
			].sort(),
		);
	});
});
