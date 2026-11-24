import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { OrganizationRole } from "@meetploy/db";

import {
	notifyEmailAccessSuspended,
	notifyEmailBounceWarning,
} from "./suspension-notifications.js";

import type { EmailReputation } from "./reputation.js";
import type * as Database from "@meetploy/db";
import type * as Logger from "@meetploy/logger";

const mocks = vi.hoisted(() => ({
	organization: vi.fn(),
	memberships: vi.fn(),
	users: vi.fn(),
	suppressed: vi.fn(),
	send: vi.fn(),
	warn: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof Database>()),
	db: {
		query: {
			organization: { findFirst: mocks.organization },
			userOrganization: { findMany: mocks.memberships },
			user: { findMany: mocks.users },
			emailSuppression: { findMany: mocks.suppressed },
		},
	},
}));
vi.mock("@meetploy/logger", async (original) => ({
	...(await original<typeof Logger>()),
	logger: { warn: mocks.warn, error: vi.fn(), info: vi.fn() },
}));
vi.mock("./providers/index.js", () => ({
	emailProvider: () => ({ send: mocks.send }),
}));

const reputation: EmailReputation = {
	since: new Date("2026-11-17T00:00:00Z"),
	windowDays: 7,
	sent: 140,
	bounced: 5,
	complained: 0,
	bounceRate: 5 / 140,
	complaintRate: 0,
	maxBounceRate: 0.1,
	maxComplaintRate: 0.0005,
	minSendsForBounceRate: 50,
};

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", "Ops@Ploy.example, not-an-address");
	vi.stubEnv("ADMIN_URL", "https://admin.ploy.example");
	vi.stubEnv("UI_URL", "https://ploy.example");
	mocks.organization.mockResolvedValue({ name: "Acme" });
	mocks.memberships.mockResolvedValue([{ userId: "owner" }]);
	mocks.users.mockResolvedValue([{ email: "owner@acme.example" }]);
	mocks.suppressed.mockResolvedValue([]);
	mocks.send.mockResolvedValue({ messageId: "m", headerMessageId: "<m>" });
});
afterEach(() => {
	vi.unstubAllEnvs();
});

test("tells the organization's owners and Ploy's admins in separate emails", async () => {
	await notifyEmailAccessSuspended("org-1", "bounce rate 3.6%", reputation);

	expect(mocks.memberships).toHaveBeenCalledWith(
		expect.objectContaining({
			where: expect.objectContaining({
				role: { in: [OrganizationRole.OWNER, OrganizationRole.ADMIN] },
			}),
		}),
	);
	expect(mocks.send).toHaveBeenCalledTimes(2);
	const emails = mocks.send.mock.calls.map(([email]) => email);
	const owner = emails.find((email) => email.to.includes("owner@acme.example"));
	const admin = emails.find((email) => email.to.includes("ops@ploy.example"));
	expect(owner).toMatchObject({
		to: ["owner@acme.example"],
		subject: "Email sending is paused for Acme",
		tenant: null,
		disableRetries: true,
	});
	expect(owner.text).toContain("bounce rate 3.6%");
	expect(owner.text).toContain("https://ploy.example/dashboard/org-1/email");
	expect(owner.text).not.toContain("admin.ploy.example");
	expect(admin).toMatchObject({
		to: ["ops@ploy.example"],
		subject: "[Ploy admin] Email paused for Acme: bounce rate 3.6%",
	});
	expect(admin.text).toContain("org-1");
	expect(admin.text).toContain("5 bounced (3.6%, limit 10%)");
	expect(admin.text).toContain("https://admin.ploy.example/email");
});

test("still tells the admins when the owners cannot be emailed", async () => {
	mocks.suppressed.mockResolvedValue([{ email: "owner@acme.example" }]);
	await notifyEmailAccessSuspended("org-1", "bounce rate 3.6%", reputation);
	expect(mocks.send).toHaveBeenCalledTimes(1);
	expect(mocks.send.mock.calls[0][0].to).toEqual(["ops@ploy.example"]);
});

test("never throws when sending fails", async () => {
	mocks.send.mockRejectedValue(new Error("SES down"));
	await expect(
		notifyEmailAccessSuspended("org-1", "bounce rate 3.6%", reputation),
	).resolves.toBeUndefined();
	expect(mocks.warn).toHaveBeenCalledTimes(2);
	expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(
		"owner@acme.example",
	);
});

test("warns owners and admins that sending still works below the pause", async () => {
	await notifyEmailBounceWarning("org-1", 0.02, reputation);

	expect(mocks.send).toHaveBeenCalledTimes(2);
	const emails = mocks.send.mock.calls.map(([email]) => email);
	const owner = emails.find((email) => email.to.includes("owner@acme.example"));
	const admin = emails.find((email) => email.to.includes("ops@ploy.example"));
	expect(owner).toMatchObject({
		subject: "Email bounce rate warning for Acme: 3.6%",
		tenant: null,
	});
	expect(owner.text).toContain("More than 2% of the emails");
	expect(owner.text).toContain("still being sent");
	expect(owner.text).toContain("more than 10% of emails bounce");
	expect(owner.text).not.toContain("admin.ploy.example");
	expect(admin.subject).toBe("[Ploy admin] Email bounce rate 3.6% for Acme");
	expect(admin.text).toContain("https://admin.ploy.example/email");
});
