import { rm } from "fs/promises";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	LIVE_LOG_STREAM,
	type QueuedLiveLogEntry,
	streamsRedisClient,
} from "../../packages/cache/src/index.js";
import { groupErrorEvents } from "../../packages/shared/src/error-issues.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

// Errors the way application code really fails, through the real runtime and
// tail pipeline, so the grouping is tested against what workerd reports rather
// than hand-written fixtures.

const SCENARIOS = [
	"cannot-read-undefined/a",
	"cannot-read-undefined/b",
	"not-a-function/resize",
	"reference-error",
	"syntax-error",
	"throw-error/1001",
	"throw-error/1002",
	"custom-error/1999",
	"throw-string",
	"throw-undefined",
	"throw-object",
	"async-throw",
	"unhandled-rejection",
	"console-error/500",
	"console-error-string/wh_1",
	"console-error-string/wh_2",
];

describe("error issues (e2e)", () => {
	const ctx = createE2EContext({
		testSuiteName: "error-issues",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
		await rm(ctx.distDir, { recursive: true, force: true }).catch(() => {});
		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(result.success).toBe(true);
		const upload = await uploadToS3(
			result.outputDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);
		expect(upload.success).toBe(true);
	}, 180000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
		streamsRedisClient.disconnect();
	});

	async function deploymentErrorLogs(
		since: string,
	): Promise<QueuedLiveLogEntry[]> {
		const entries = await streamsRedisClient.xrevrange(
			LIVE_LOG_STREAM,
			"+",
			"-",
			"COUNT",
			1000,
		);
		return entries
			.flatMap(([, fields]) => {
				const index = fields.indexOf("data");
				return index === -1
					? []
					: [JSON.parse(fields[index + 1]) as QueuedLiveLogEntry];
			})
			.filter(
				(entry) =>
					entry.deploymentId === ctx.testConfig.deploymentId &&
					entry.level === "error" &&
					entry.createdAt >= since,
			);
	}

	test("groups what the runtime reports into one issue per bug", async () => {
		const startedAt = new Date().toISOString();
		for (const scenario of SCENARIOS) {
			const response = await fetch(
				`${ctx.testConfig.deploymentBaseUrl}/errors/${scenario}`,
			);
			await response.text();
		}

		// Every scenario logs once from the user worker; wait for all of them.
		let logs: QueuedLiveLogEntry[] = [];
		const deadline = Date.now() + 30000;
		while (Date.now() < deadline) {
			logs = await deploymentErrorLogs(startedAt);
			const workerLogs = logs.filter(
				(entry) =>
					(entry.metadata as { source?: string } | null)?.source === "worker",
			);
			if (workerLogs.length >= SCENARIOS.length) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		const { issues } = groupErrorEvents(
			logs.map((entry) => ({
				id: entry.id,
				timestamp: entry.timestamp,
				deploymentId: entry.deploymentId,
				requestUrl: entry.requestUrl,
				traceId: entry.traceId ?? null,
				message: entry.message,
				metadata: entry.metadata,
			})),
		);
		const summary = issues.map((issue) => ({
			type: issue.type,
			value: issue.value,
			culprit: issue.culprit?.replace(/:\d+\)$/, ")") ?? null,
			mechanism: issue.mechanism,
			nonErrorThrown: issue.nonErrorThrown,
			count: issue.count,
		}));

		const expected = [
			{
				type: "TypeError",
				value: "Cannot read properties of undefined (reading 'profile')",
				culprit: "readUserName (index.js)",
				mechanism: "uncaught",
				nonErrorThrown: false,
				count: 2,
			},
			{
				type: "TypeError",
				value: "plugin is not a function",
				culprit: "callPlugin (index.js)",
				mechanism: "uncaught",
				nonErrorThrown: false,
				count: 1,
			},
			{
				type: "ReferenceError",
				value: "undeclaredFeatureFlag is not defined",
				culprit: "handleErrorRoute (index.js)",
				mechanism: "uncaught",
				nonErrorThrown: false,
				count: 1,
			},
			{
				type: "SyntaxError",
				value:
					"Expected property name or '}' in JSON at position 2 (line 1 column 3)",
				culprit: "parseConfig (index.js)",
				mechanism: "uncaught",
				nonErrorThrown: false,
				count: 1,
			},
			{
				type: "Error",
				value: expect.stringMatching(/^Order 100[12] not found$/),
				culprit: "loadOrder (index.js)",
				mechanism: "uncaught",
				nonErrorThrown: false,
				count: 2,
			},
			{
				type: "PaymentDeclinedError",
				value: "Card declined for 1999 cents (code 51)",
				culprit: "chargeCard (index.js)",
				mechanism: "uncaught",
				nonErrorThrown: false,
				count: 1,
			},
			{
				type: "Error",
				value: "rate limit exceeded",
				culprit: null,
				mechanism: "uncaught",
				nonErrorThrown: true,
				count: 1,
			},
			{
				type: "Error",
				value: "undefined",
				culprit: null,
				mechanism: "uncaught",
				nonErrorThrown: true,
				count: 1,
			},
			{
				type: "Error",
				value: "#<Object>",
				culprit: null,
				mechanism: "uncaught",
				nonErrorThrown: true,
				count: 1,
			},
			// console.error keeps the stack of an Error argument.
			{
				type: "PaymentDeclinedError",
				value: "Card declined for 500 cents (code 51)",
				culprit: "chargeCard (index.js)",
				mechanism: "console",
				nonErrorThrown: false,
				count: 1,
			},
			{
				type: null,
				value: expect.stringMatching(
					/^Webhook wh_[12] rejected: signature mismatch$/,
				),
				culprit: null,
				mechanism: "console",
				nonErrorThrown: false,
				count: 2,
			},
		];
		// A rejection in an awaited promise and one in waitUntil are thrown from
		// the same function. Whether V8 adds async frames to the awaited one
		// varies, so they are one or two issues.
		const isRejection = (issue: (typeof summary)[number]) =>
			issue.culprit === "syncInventory (index.js)";
		const rejections = summary.filter(isRejection);
		expect(rejections.length).toBeGreaterThanOrEqual(1);
		expect(rejections.reduce((sum, issue) => sum + issue.count, 0)).toBe(2);
		for (const rejection of rejections) {
			expect(rejection).toMatchObject({
				type: "Error",
				value: "Inventory sync failed: upstream returned 502",
				mechanism: "uncaught",
				nonErrorThrown: false,
			});
		}

		const others = summary.filter((issue) => !isRejection(issue));
		expect(others).toHaveLength(expected.length);
		expect(others).toEqual(expect.arrayContaining(expected));
	}, 120000);
});
