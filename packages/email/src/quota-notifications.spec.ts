import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
	EmailAccessStatus,
	EmailPurpose,
	OrganizationRole,
	OrganizationStatus,
} from "@meetploy/db";

import { sendEmail, sendRawEmail } from "./send.js";

import type * as Database from "@meetploy/db";
import type * as Logger from "@meetploy/logger";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	domain: vi.fn(),
	organization: vi.fn(),
	memberships: vi.fn(),
	users: vi.fn(),
	suppressed: vi.fn(),
	daily: vi.fn(),
	reserve: vi.fn(),
	recipient: vi.fn(),
	slot: vi.fn(),
	send: vi.fn(),
	warn: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof Database>()),
	db: {
		query: {
			emailAccess: { findFirst: mocks.access },
			emailDomain: { findFirst: mocks.domain },
			organization: { findFirst: mocks.organization },
			userOrganization: { findMany: mocks.memberships },
			user: { findMany: mocks.users },
			emailSuppression: { findFirst: vi.fn(), findMany: mocks.suppressed },
		},
	},
}));
vi.mock("@meetploy/cache", () => ({ redisClient: { set: mocks.slot } }));
vi.mock("@meetploy/logger", async (original) => ({
	...(await original<typeof Logger>()),
	logger: { warn: mocks.warn, error: vi.fn() },
}));
vi.mock("./providers/index.js", () => ({
	emailProvider: () => ({ send: mocks.send }),
}));
vi.mock("./quotas.js", () => ({
	consumeDailyQuota: mocks.daily,
	reserveDailyQuota: mocks.reserve,
	consumeRecipientQuota: mocks.recipient,
}));

const input = {
	organizationId: "org-quota",
	projectId: "project-quota",
	purpose: EmailPurpose.AUTH,
	from: "sender@quota.ploy.email",
	to: "customer@example.com",
	subject: "Private customer subject",
	text: "Private reset token",
	html: "",
};
beforeEach(() => {
	vi.resetAllMocks();
	mocks.access.mockResolvedValue({
		status: EmailAccessStatus.APPROVED,
		organizationDailyLimit: 100,
		projectDailyLimit: 50,
	});
	mocks.domain.mockResolvedValue({
		id: "domain-quota",
		status: "verified",
		receiveOnlyStatus: null,
	});
	mocks.organization.mockResolvedValue({
		id: input.organizationId,
		status: OrganizationStatus.ACTIVE,
	});
	mocks.memberships.mockResolvedValue([{ userId: "owner" }]);
	mocks.users.mockResolvedValue([{ email: "owner@example.com" }]);
	mocks.suppressed.mockResolvedValue([]);
	mocks.daily.mockResolvedValue(false);
	mocks.reserve.mockResolvedValue({ allowed: false, retryAfter: 100 });
	mocks.recipient.mockResolvedValue(false);
	const claimed = new Set<string>();
	mocks.slot.mockImplementation(async (key: string) => {
		if (claimed.has(key)) {
			return null;
		}
		claimed.add(key);
		return "OK";
	});
	mocks.send.mockResolvedValue({
		messageId: "alert",
		headerMessageId: "<alert>",
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});
async function blocked() {
	await expect(sendEmail(input)).rejects.toMatchObject({
		code: "quota_exceeded",
		status: 429,
	});
}
test("notifies verified organization owners outside the exhausted customer budget", async () => {
	await blocked();
	expect(mocks.send).toHaveBeenCalledTimes(1);
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({
			to: ["owner@example.com"],
			tenant: null,
			subject: "Your Ploy Email daily limit has been reached",
			disableRetries: true,
		}),
	);
	const notice = mocks.send.mock.calls[0][0];
	expect(notice.text).toContain("100");
	expect(notice.text).toContain("00:00 UTC");
	expect(JSON.stringify(notice)).not.toContain(input.text);
	expect(JSON.stringify(notice)).not.toContain(input.to);
	expect(JSON.stringify(notice)).not.toContain(input.subject);
	expect(mocks.memberships).toHaveBeenCalledWith(
		expect.objectContaining({
			where: {
				organizationId: input.organizationId,
				role: { in: [OrganizationRole.OWNER] },
			},
		}),
	);
	expect(mocks.users).toHaveBeenCalledWith(
		expect.objectContaining({
			where: { id: { in: ["owner"] }, emailVerified: true },
		}),
	);
});
test("deduplicates concurrent rejections across projects and raw sends for the UTC day", async () => {
	await Promise.all(Array.from({ length: 8 }, () => blocked()));
	await expect(
		sendRawEmail({
			...input,
			projectId: "another-project",
			to: [input.to],
			raw: new TextEncoder().encode("test"),
		}),
	).rejects.toMatchObject({ code: "quota_exceeded" });
	expect(mocks.send).toHaveBeenCalledTimes(1);
});
test("can notify again the next UTC day", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-04T23:59:00Z"));
	await blocked();
	vi.setSystemTime(new Date("2026-11-05T00:00:00Z"));
	await blocked();
	expect(mocks.send).toHaveBeenCalledTimes(2);
});
test("also notifies when the project budget is exhausted", async () => {
	mocks.daily.mockResolvedValueOnce(true);
	mocks.reserve.mockResolvedValueOnce({ allowed: true, retryAfter: 100 });
	await blocked();
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({ text: expect.stringContaining("project") }),
	);
	expect(mocks.send.mock.calls[0][0].text).toContain("50");
});
test("does not report a Redis outage as genuine quota exhaustion", async () => {
	mocks.reserve.mockResolvedValue({
		allowed: false,
		retryAfter: 86400,
		unavailable: true,
	});
	await blocked();
	expect(mocks.send).not.toHaveBeenCalled();
});
test("does not alert for per-recipient rate limits", async () => {
	mocks.daily.mockResolvedValue(true);
	mocks.reserve.mockResolvedValue({ allowed: true, retryAfter: 100 });
	await expect(sendEmail(input)).rejects.toMatchObject({
		code: "recipient_rate_limited",
	});
	expect(mocks.send).not.toHaveBeenCalled();
});
test("normalizes and deduplicates trusted recipients and honors suppression", async () => {
	mocks.users.mockResolvedValue([
		{ email: "OWNER@EXAMPLE.COM" },
		{ email: "owner@example.com" },
		{ email: "blocked@example.com" },
		{ email: "invalid" },
	]);
	mocks.suppressed.mockResolvedValue([{ email: "blocked@example.com" }]);
	await blocked();
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({ to: ["owner@example.com"] }),
	);
});
test.each(["no owners", "all suppressed", "inactive organization"])(
	"skips notifications for %s",
	async (scenario) => {
		if (scenario === "no owners") {
			mocks.memberships.mockResolvedValue([]);
		}
		if (scenario === "all suppressed") {
			mocks.suppressed.mockResolvedValue([{ email: "owner@example.com" }]);
		}
		if (scenario === "inactive organization") {
			mocks.organization.mockResolvedValue(undefined);
		}
		await blocked();
		expect(mocks.send).not.toHaveBeenCalled();
	},
);
test("notification failures never bypass or replace the original quota rejection", async () => {
	mocks.send.mockRejectedValue(new Error("provider down"));
	await blocked();
	await blocked();
	expect(mocks.send).toHaveBeenCalledTimes(1);
	expect(mocks.warn).toHaveBeenCalled();
});
test("fails closed on an unavailable notification deduplication counter", async () => {
	mocks.slot.mockRejectedValue(new Error("Redis down"));
	await blocked();
	expect(mocks.send).not.toHaveBeenCalled();
});
