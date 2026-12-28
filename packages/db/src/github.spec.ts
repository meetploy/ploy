import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
	getGitHubConnectionStatus,
	getGitHubToken,
	resolveGitHubToken,
} from "./github.js";

interface Row {
	id: string;
	accessToken: string | null;
	refreshToken: string | null;
	accessTokenExpiresAt: Date | null;
}

const state = vi.hoisted(() => ({
	rows: [] as Row[],
	current: null as Row | null,
	updates: [] as Record<string, unknown>[],
}));

vi.mock("node:timers/promises", () => ({
	setTimeout: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./db.js", () => ({
	db: {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: () => Promise.resolve([state.rows.shift() ?? state.current]),
				}),
			}),
		}),
		update: () => ({
			set: (values: Record<string, unknown>) => ({
				where: () => {
					state.updates.push(values);
					return Promise.resolve();
				},
			}),
		}),
	},
}));

const expired: Row = {
	id: "account",
	accessToken: "old-access",
	refreshToken: "refresh-1",
	accessTokenExpiresAt: new Date(Date.now() - 60_000),
};
const fetchMock = vi.fn();

beforeEach(() => {
	vi.stubEnv("GITHUB_CLIENT_ID", "client");
	vi.stubEnv("GITHUB_CLIENT_SECRET", "secret");
	vi.stubGlobal("fetch", fetchMock);
	state.rows = [];
	state.current = expired;
	state.updates = [];
});

afterEach(() => {
	fetchMock.mockReset();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

test("shares one refresh between concurrent callers", async () => {
	fetchMock.mockResolvedValue(
		Response.json({
			access_token: "new-access",
			refresh_token: "refresh-2",
			expires_in: 28_800,
		}),
	);

	const results = await Promise.all([
		resolveGitHubToken("user"),
		resolveGitHubToken("user"),
	]);

	expect(results).toEqual([
		{ token: "new-access", status: "connected" },
		{ token: "new-access", status: "connected" },
	]);
	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(state.updates).toHaveLength(1);
});

test("uses a token another replica refreshed with the same refresh token", async () => {
	fetchMock.mockResolvedValue(Response.json({ error: "bad_refresh_token" }));
	state.rows = [expired, expired];
	state.current = {
		id: "account",
		accessToken: "replica-access",
		refreshToken: "refresh-2",
		accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
	};

	await expect(resolveGitHubToken("user")).resolves.toEqual({
		token: "replica-access",
		status: "connected",
	});
	expect(state.updates).toHaveLength(0);
});

test("requires reconnecting when no concurrent refresh lands", async () => {
	fetchMock.mockResolvedValue(Response.json({ error: "bad_refresh_token" }));

	await expect(resolveGitHubToken("user")).resolves.toEqual({
		token: null,
		status: "reconnect_required",
	});
});

test("a repository without a user has no GitHub connection", async () => {
	state.current = {
		...expired,
		accessToken: "someone-elses",
		accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
	};

	await expect(getGitHubToken(null)).resolves.toBeNull();
	await expect(getGitHubConnectionStatus(null)).resolves.toBe("not_connected");
	expect(fetchMock).not.toHaveBeenCalled();
});
