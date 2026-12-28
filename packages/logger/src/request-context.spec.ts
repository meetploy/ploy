import { Writable } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	createLogger,
	decideRequestLogs,
	getRequestLogContext,
	requestLogMode,
	withRequestLogContext,
} from "./index.js";

import type * as pinoModule from "pino";

const output = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("pino", async (importOriginal) => {
	const { pino } = await importOriginal<typeof pinoModule>();
	const stream = new Writable({
		write(chunk: Buffer, _encoding, done) {
			output.lines.push(chunk.toString());
			done();
		},
	});
	return {
		default: (options: pinoModule.LoggerOptions) => pino(options, stream),
	};
});

const lines = () =>
	output.lines.map((line) => JSON.parse(line) as Record<string, unknown>);

const ids = { requestId: "secret-request", attemptId: "secret-attempt" };
const logger = createLogger({ level: "trace", prettyPrint: false });

function failure(): Error {
	const cause = Object.assign(new Error("connect to secret-host refused"), {
		code: "ECONNREFUSED",
	});
	const error = new Error("Failed query: select 'secret-value'\nsecret-line", {
		cause,
	});
	error.name = "QueryError";
	return error;
}

beforeEach(() => {
	output.lines = [];
});

describe("a line about a request that must not be named", () => {
	it("keeps the message and what failed, and nothing else", () => {
		withRequestLogContext({ ...ids, requestLogs: "off" }, () => {
			expect(getRequestLogContext()).toEqual({});
			logger.error("Lookup failed", {
				err: failure(),
				projectId: "secret-project",
				url: "https://secret-host/secret-path",
				status: 500,
				method: "GET",
				route: "/runtime/:projectId",
			});
			logger.error("Request failed", failure());
		});

		expect(output.lines.join("")).not.toContain("secret");
		expect(lines()[0]).toMatchObject({
			msg: "Lookup failed",
			status: 500,
			method: "GET",
			route: "/runtime/:projectId",
			err: { type: "QueryError", code: "ECONNREFUSED" },
		});
		expect(lines()[1]).toMatchObject({
			err: { type: "QueryError", code: "ECONNREFUSED" },
		});
	});

	it("is left out below warn, where it only says that there was a request", () => {
		withRequestLogContext({ requestLogs: "off" }, () => {
			logger.trace("a");
			logger.debug("b");
			logger.info("c");
			logger.warn("d");
			logger.fatal("e");
		});
		expect(lines().map((line) => line.msg)).toEqual(["d", "e"]);
	});

	it("stays off for work that outlives the request", async () => {
		await withRequestLogContext({ ...ids, requestLogs: "off" }, async () => {
			await new Promise((done) => setTimeout(done, 5));
			logger.warn("later", { projectId: "secret-project" });
		});
		expect(output.lines.join("")).not.toContain("secret");
	});
});

describe("a request whose project is still being looked up", () => {
	const write = (decide: () => void) => {
		withRequestLogContext({ ...ids, requestLogs: "undecided" }, () => {
			logger.info("Resolved", { projectId: "secret-project" });
			logger.warn("Fell back", { projectId: "secret-project" });
			expect(output.lines).toEqual([]);
			decide();
			logger.warn("After", { projectId: "secret-project" });
		});
	};

	it("writes its lines in full and in order once it may be named", () => {
		write(() => decideRequestLogs("full"));
		expect(lines()).toMatchObject(
			["Resolved", "Fell back", "After"].map((msg) => ({
				msg,
				projectId: "secret-project",
				requestId: "secret-request",
			})),
		);
	});

	it("writes them without a name if it must not", () => {
		write(() => decideRequestLogs("off"));
		expect(lines().map((line) => line.msg)).toEqual(["Fell back", "After"]);
		expect(output.lines.join("")).not.toContain("secret");
	});

	it("never becomes nameable again after off", () => {
		withRequestLogContext({ ...ids, requestLogs: "off" }, () => {
			decideRequestLogs("full");
			expect(requestLogMode()).toBe("off");
		});
	});
});

it("changes nothing for other requests and outside of one", () => {
	withRequestLogContext(ids, () => {
		logger.info("in a request", { projectId: "project" });
	});
	logger.info("outside", { projectId: "project" });
	expect(lines()).toMatchObject([
		{ msg: "in a request", projectId: "project", ...ids },
		{ msg: "outside", projectId: "project" },
	]);
	expect(lines()[1]).not.toHaveProperty("requestId");
});
