import { expect, test } from "vitest";

import { app } from "./index.js";

test("/", async () => {
	const res = await app.request("/");
	expect(res.status).toBe(200);
	const data = (await res.json()) as {
		message: string;
		health: { status: string; database: string };
	};
	expect(data).toHaveProperty("message", "OK");
	expect(data).toHaveProperty("health");
	expect(data.health).toHaveProperty("status");
	expect(data.health).toHaveProperty("database");
});

test.each(["/livez", "/readyz"])("%s", async (path) => {
	const res = await app.request(path);
	expect(res.status).toBe(200);
	await expect(res.json()).resolves.toEqual({ status: "ok" });
});

test("/user/me", async () => {
	const res = await app.request("/user/me");
	expect(res.status).toBe(401);
	const text = await res.text();
	expect(text).toMatch(/Unauthorized/);
});
