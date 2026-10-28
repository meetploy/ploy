import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { apiAuth } from "@/auth/config.js";

import { db, eq, tables } from "@meetploy/db";

import { user } from "./user.js";

import type { ServerTypes } from "@/vars.js";

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	const session = await apiAuth.api.getSession({ headers: c.req.raw.headers });
	c.set("user", session?.user ?? null);
	c.set("session", session?.session ?? null);
	await next();
});
app.route("/user", user);

const email = `password-change-${Date.now()}@example.com`;
const password = "Password123!";
const inviteCode = `password-change-code-${Date.now()}`;
let cookie: string;

function changePassword(currentPassword: string, newPassword: string) {
	return app.request("/user/password", {
		method: "PUT",
		headers: { "Content-Type": "application/json", Cookie: cookie },
		body: JSON.stringify({ currentPassword, newPassword }),
	});
}

describe("PUT /user/password", () => {
	beforeAll(async () => {
		await db.insert(tables.inviteCode).values({ code: inviteCode });
		const response = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": `192.168.40.${Math.floor(Math.random() * 255)}`,
					Cookie: `ploy_invite_code=${inviteCode}`,
				},
				body: JSON.stringify({ name: "Password", email, password }),
			}),
		);
		expect(response.status).toBe(200);
		const sessionCookie = response.headers
			.getSetCookie()
			.find((value) => value.startsWith("better-auth.session_token="));
		if (!sessionCookie) {
			throw new Error("Sign-up did not set a session cookie");
		}
		cookie = sessionCookie.split(";")[0];
	});

	afterAll(async () => {
		await db.delete(tables.user).where(eq(tables.user.email, email));
		await db
			.delete(tables.inviteCode)
			.where(eq(tables.inviteCode.code, inviteCode));
	});

	it("rejects a wrong current password as a client error", async () => {
		const response = await changePassword(
			"Wrong-password1!",
			"NewPassword123!",
		);
		expect(response.status).toBe(400);
	});

	it("changes the password with the session cookie", async () => {
		const response = await changePassword(password, "NewPassword123!");
		expect(response.status).toBe(200);

		const signIn = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-in/email", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email, password: "NewPassword123!" }),
			}),
		);
		expect(signIn.status).toBe(200);
	});
});
