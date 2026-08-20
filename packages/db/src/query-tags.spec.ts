import { trace, TraceFlags } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	getQueryTagComment,
	patchClientQuery,
	setQueryTags,
	withQueryTags,
} from "./query-tags.js";

import type { PoolClient } from "pg";

afterEach(() => {
	setQueryTags({});
	vi.restoreAllMocks();
});

describe("query tags", () => {
	it("serializes static tags in sqlcommenter format", () => {
		setQueryTags({
			application: "api",
			db_driver: "pg",
			framework: "drizzle",
		});

		expect(getQueryTagComment()).toBe(
			"/*application='api',db_driver='pg',framework='drizzle'*/",
		);
	});

	it("adds scoped route and action tags without leaking them", () => {
		setQueryTags({ application: "api" });

		const comment = withQueryTags(
			{ action: "list", route: "/orgs/:id" },
			getQueryTagComment,
		);

		expect(comment).toBe(
			"/*action='list',application='api',route='%2Forgs%2F%3Aid'*/",
		);
		expect(getQueryTagComment()).toBe("/*application='api'*/");
	});

	it("adds the active sampled trace context", () => {
		const span = trace.wrapSpanContext({
			traceId: "0123456789abcdef0123456789abcdef",
			spanId: "0123456789abcdef",
			traceFlags: TraceFlags.SAMPLED,
		});
		vi.spyOn(trace, "getActiveSpan").mockReturnValue(span);

		const comment = getQueryTagComment();

		expect(comment).toBe(
			"/*traceparent='00-0123456789abcdef0123456789abcdef-0123456789abcdef-01'*/",
		);
	});
});

describe("patchClientQuery", () => {
	function makeClient() {
		const spy = vi.fn(() => Promise.resolve({ rows: [] }));
		const client = { query: spy } as unknown as PoolClient;
		return { client, spy };
	}

	it("tags string and config queries while preserving values", async () => {
		setQueryTags({ application: "api" });
		const { client, spy } = makeClient();
		patchClientQuery(client);

		await client.query("SELECT 1");
		await client.query({ text: "SELECT $1", values: ["secret"] });

		expect(spy).toHaveBeenNthCalledWith(1, "SELECT 1 /*application='api'*/");
		expect(spy).toHaveBeenNthCalledWith(2, {
			text: "SELECT $1 /*application='api'*/",
			values: ["secret"],
		});
	});

	it("keeps contextual tags out of named prepared statements", async () => {
		setQueryTags({ application: "api" });
		const { client, spy } = makeClient();
		patchClientQuery(client);

		await withQueryTags({ route: "/orgs/:id" }, () =>
			client.query({ name: "find-org", text: "SELECT $1", values: ["id"] }),
		);

		expect(spy).toHaveBeenCalledWith({
			name: "find-org",
			text: "SELECT $1 /*application='api'*/",
			values: ["id"],
		});
	});

	it("does not modify commented or submittable statements", async () => {
		setQueryTags({ application: "api" });
		const { client, spy } = makeClient();
		patchClientQuery(client);

		await client.query("SELECT 1 /*existing*/");
		const submittable = { text: "SELECT 1", submit: () => undefined };
		await client.query(submittable as never);

		expect(spy).toHaveBeenNthCalledWith(1, "SELECT 1 /*existing*/");
		expect(spy).toHaveBeenNthCalledWith(2, submittable);
	});
});
