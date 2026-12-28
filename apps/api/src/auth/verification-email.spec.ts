import { APIError } from "better-auth/api";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { sendVerificationEmail } from "@/utils/email.js";

import {
	sendAccountVerificationEmail,
	VERIFICATION_EMAIL_UNAVAILABLE_MESSAGE,
} from "./config.js";

vi.mock("@/utils/email.js", () => ({
	sendVerificationEmail: vi.fn(),
	sendPasswordReset: vi.fn(),
}));

const send = vi.mocked(sendVerificationEmail);
const user = { id: "user-1", email: "user@example.com" };
const token = "token-value-1234";

describe("sendAccountVerificationEmail", () => {
	beforeEach(() => {
		send.mockReset();
	});

	// Ploy Email paused sending for bounces; every sign-up then logged
	// "Failed to send verification email" as an unhandled background error.
	test("lets sign-up continue when sending is refused", async () => {
		send.mockResolvedValue("failed");

		await expect(
			sendAccountVerificationEmail(
				{ user, token },
				new Request("http://localhost:4002/auth/sign-up/email", {
					method: "POST",
				}),
			),
		).resolves.toBeUndefined();
		expect(send).toHaveBeenCalledWith({
			email: user.email,
			url: expect.stringContaining(`token=${token}`),
		});
	});

	test("returns a 503 with a clear message when a resend is refused", async () => {
		send.mockResolvedValue("failed");

		const error = await sendAccountVerificationEmail(
			{ user, token },
			new Request("http://localhost:4002/auth/send-verification-email", {
				method: "POST",
			}),
		).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(APIError);
		expect((error as APIError).statusCode).toBe(503);
		expect((error as APIError).message).toBe(
			VERIFICATION_EMAIL_UNAVAILABLE_MESSAGE,
		);
	});

	test("resolves when the email was sent", async () => {
		send.mockResolvedValue("sent");

		await expect(
			sendAccountVerificationEmail({ user, token }),
		).resolves.toBeUndefined();
	});
});
