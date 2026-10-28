import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { emailRoutes } from "./index.js";

const { findDeployment, sendWorkerEmail, EmailError } = vi.hoisted(() => {
	class EmailError extends Error {
		public constructor(
			public readonly code: string,
			message: string,
			public readonly status: number,
		) {
			super(message);
		}
	}
	return { findDeployment: vi.fn(), sendWorkerEmail: vi.fn(), EmailError };
});

vi.mock("@meetploy/email", () => ({ sendWorkerEmail, EmailError }));

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<object>();
	return {
		...actual,
		db: { query: { deployment: { findFirst: findDeployment } } },
	};
});

const app = new OpenAPIHono();
app.route("/runtime/:projectId/:deploymentId/email", emailRoutes);

function deployment(emailBinding: unknown) {
	return {
		id: "dep_1",
		project: { id: "prj_1", organizationId: "org_1", emailBinding },
	};
}

const binding = {
	bindingName: "EMAIL",
	fromAddress: "Acme <hello@acme.ploy.email>",
	allowedFrom: ["*@acme.ploy.email"],
};

const message = { to: "jane@example.com", subject: "Hi", text: "Hello" };

function send(
	path = "/runtime/prj_1/dep_1/email/send",
	body: unknown = message,
) {
	return app.request(`http://internal${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	findDeployment.mockReset();
	sendWorkerEmail.mockReset();
});

describe("worker email route", () => {
	it("sends with the project's sender policy", async () => {
		findDeployment.mockResolvedValue(deployment(binding));
		sendWorkerEmail.mockResolvedValue({ id: "msg_1" });

		const response = await send();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: "msg_1" });
		expect(findDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: "dep_1", projectId: "prj_1" },
			}),
		);
		expect(sendWorkerEmail).toHaveBeenCalledWith({
			organizationId: "org_1",
			projectId: "prj_1",
			policy: {
				defaultFrom: "Acme <hello@acme.ploy.email>",
				allowedFrom: ["*@acme.ploy.email"],
				receive: [],
			},
			message,
		});
	});

	it("rejects a deployment of another project", async () => {
		findDeployment.mockResolvedValue(undefined);

		const response = await send("/runtime/prj_2/dep_1/email/send");

		expect(response.status).toBe(404);
		expect(sendWorkerEmail).not.toHaveBeenCalled();
	});

	it("answers email_not_configured without a binding", async () => {
		findDeployment.mockResolvedValue(deployment(null));

		const response = await send();

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "email_not_configured",
		});
		expect(sendWorkerEmail).not.toHaveBeenCalled();
	});

	it("maps refusals to their status and code", async () => {
		findDeployment.mockResolvedValue(deployment(binding));
		sendWorkerEmail.mockRejectedValue(
			new EmailError("quota_exceeded", "The daily email limit...", 429),
		);

		const response = await send();

		expect(response.status).toBe(429);
		expect(await response.json()).toEqual({
			code: "quota_exceeded",
			message: "The daily email limit...",
		});
	});
});
