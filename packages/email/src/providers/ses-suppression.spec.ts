import {
	DeleteSuppressedDestinationCommand,
	GetSuppressedDestinationCommand,
	SESv2Client,
} from "@aws-sdk/client-sesv2";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSesProvider } from "./ses.js";

const send = vi.fn();

beforeEach(() => {
	vi.spyOn(SESv2Client.prototype, "send").mockImplementation(send);
});

afterEach(() => {
	vi.restoreAllMocks();
	send.mockReset();
});

function serviceError(name: string) {
	return Object.assign(new Error("someone@example.com"), { name });
}

describe("SES suppression list", () => {
	test("deletes the address from the account-level list, with a time limit", async () => {
		send.mockResolvedValueOnce({});
		await createSesProvider().removeSuppression("someone@example.com");
		const [command, options] = send.mock.calls[0] as [
			DeleteSuppressedDestinationCommand,
			{ abortSignal?: AbortSignal },
		];
		expect(command).toBeInstanceOf(DeleteSuppressedDestinationCommand);
		expect(command.input).toEqual({ EmailAddress: "someone@example.com" });
		expect(options.abortSignal).toBeInstanceOf(AbortSignal);
	});

	test("an address that is not on the list is done, other failures are not", async () => {
		const provider = createSesProvider();
		send.mockRejectedValue(serviceError("NotFoundException"));
		await provider.removeSuppression("someone@example.com");
		expect(await provider.getSuppression("someone@example.com")).toBeNull();
		send.mockRejectedValue(serviceError("AccessDeniedException"));
		await expect(
			provider.removeSuppression("someone@example.com"),
		).rejects.toThrow();
		await expect(
			provider.getSuppression("someone@example.com"),
		).rejects.toThrow();
	});

	test("reads why and by which message an address was listed", async () => {
		send.mockResolvedValueOnce({
			SuppressedDestination: {
				Reason: "COMPLAINT",
				Attributes: { MessageId: "message-1" },
			},
		});
		expect(
			await createSesProvider().getSuppression("someone@example.com"),
		).toEqual({ reason: "complaint", messageId: "message-1" });
		expect(send.mock.calls[0]?.[0]).toBeInstanceOf(
			GetSuppressedDestinationCommand,
		);
	});
});
