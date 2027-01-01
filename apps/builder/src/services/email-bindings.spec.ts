import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { addLogEntry } from "@/utils/add-log-entry.js";

import {
	BuildLogLevel,
	db,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	tables,
} from "@meetploy/db";

import { syncEmailBinding } from "./email-bindings.js";

vi.mock("@/utils/add-log-entry.js", () => ({ addLogEntry: vi.fn() }));

const suffix = randomBytes(4).toString("hex");
const platform = `routes-${suffix}.ploy.email`;
const custom = `in-${suffix}.example.com`;
let organizationId: string;
let support: { id: string; organizationId: string };
let sales: { id: string; organizationId: string };

async function patterns(projectId: string) {
	const routes = await db.query.emailRoute.findMany({
		where: { projectId: { eq: projectId } },
		orderBy: { pattern: "asc" },
	});
	return routes.map((route) => route.pattern);
}

beforeAll(async () => {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Email routes ${suffix}` })
		.returning();
	organizationId = organization.id;
	const projects = await db
		.insert(tables.project)
		.values(
			["support", "sales"].map((name) => ({
				name: `${name}-${suffix}`,
				organizationId,
				deploymentUrl: `${name}-${suffix}.example.test`,
			})),
		)
		.returning();
	support = { id: projects[0].id, organizationId };
	sales = { id: projects[1].id, organizationId };
	await db.insert(tables.emailDomain).values([
		{
			organizationId,
			domain: platform,
			kind: EmailDomainKind.PLATFORM,
			status: EmailDomainStatus.VERIFIED,
		},
		{
			organizationId,
			domain: custom,
			kind: EmailDomainKind.CUSTOM,
			status: EmailDomainStatus.VERIFIED,
		},
	]);
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe("syncEmailBinding receive routes", () => {
	test("stores normalized patterns for the project", async () => {
		await syncEmailBinding("dep", support, {
			receive: [`Support@${platform}`, `*@${platform}`],
		});
		expect(await patterns(support.id)).toEqual([
			`*@${platform}`,
			`support@${platform}`,
		]);
		const binding = await db.query.projectEmailBinding.findFirst({
			where: { projectId: { eq: support.id } },
		});
		expect(binding?.bindingName).toBeNull();
	});

	test("fails when another project already receives at a pattern", async () => {
		await expect(
			syncEmailBinding("dep", sales, { receive: [`support@${platform}`] }),
		).rejects.toThrow(`already receives email for project 'support-${suffix}'`);
		expect(await patterns(sales.id)).toEqual([]);
	});

	test("fails for custom domains that do not receive", async () => {
		await expect(
			syncEmailBinding("dep", sales, { receive: [`*@${custom}`] }),
		).rejects.toThrow("does not receive email yet");

		await db
			.update(tables.emailDomain)
			.set({ receivingEnabled: true })
			.where(eq(tables.emailDomain.domain, custom));
		await syncEmailBinding("dep", sales, { receive: [`*@${custom}`] });
		expect(await patterns(sales.id)).toEqual([`*@${custom}`]);
	});

	test("fails for domains of other organizations", async () => {
		await expect(
			syncEmailBinding("dep", sales, { receive: ["hi@elsewhere.example.org"] }),
		).rejects.toThrow("is not an email domain of this organization");
	});

	test("a deploy without email removes the routes", async () => {
		await syncEmailBinding("dep", support, undefined);
		expect(await patterns(support.id)).toEqual([]);
		expect(
			await db.query.projectEmailBinding.findFirst({
				where: { projectId: { eq: support.id } },
			}),
		).toBeUndefined();
	});
});

describe("syncEmailBinding receive-only domains", () => {
	const receiveOnly = `only-${suffix}.example.com`;

	beforeAll(async () => {
		await db.insert(tables.emailDomain).values({
			organizationId,
			domain: receiveOnly,
			kind: EmailDomainKind.CUSTOM,
			receiveOnlyStatus: EmailDomainStatus.VERIFIED,
			receivingEnabled: true,
		});
	});

	test("accepts a wildcard receive pattern next to a sending domain", async () => {
		await syncEmailBinding("dep", support, {
			binding: "EMAIL",
			from: `hello@${platform}`,
			allowed_from: [`*@${platform}`],
			receive: [`*@${receiveOnly}`],
		});
		expect(await patterns(support.id)).toEqual([`*@${receiveOnly}`]);
	});

	test.each([
		["from", { from: `Alias <alias@${receiveOnly}>` }],
		["allowed_from", { allowed_from: [`*@${receiveOnly}`] }],
		[
			"compose.from",
			{
				compose: {
					receive: `compose@${platform}`,
					from: `alias@${receiveOnly}`,
					senders: ["owner@example.net"],
				},
				receive: [`alias@${receiveOnly}`],
			},
		],
		[
			"compose.receive",
			{
				compose: {
					receive: `alias@${receiveOnly}`,
					from: `hello@${platform}`,
					senders: ["owner@example.net"],
				},
				receive: [`hello@${platform}`],
			},
		],
	])("fails the deployment for %s", async (_, email) => {
		await expect(
			syncEmailBinding("dep", support, { binding: "EMAIL", ...email }),
		).rejects.toThrow(`${receiveOnly} only receives email`);
		expect(await patterns(support.id)).toEqual([`*@${receiveOnly}`]);
	});

	test("does not route before the domain is verified", async () => {
		await db
			.update(tables.emailDomain)
			.set({ receiveOnlyStatus: EmailDomainStatus.PENDING })
			.where(eq(tables.emailDomain.domain, receiveOnly));
		await expect(
			syncEmailBinding("dep", support, { receive: [`*@${receiveOnly}`] }),
		).rejects.toThrow("does not receive email yet");
		await syncEmailBinding("dep", support, undefined);
	});
});

describe("syncEmailBinding reply warning", () => {
	test("warns when email.from does not receive replies", async () => {
		vi.mocked(addLogEntry).mockClear();
		await syncEmailBinding("dep", sales, {
			binding: "EMAIL",
			from: `Sales <hello@${platform}>`,
		});
		expect(addLogEntry).toHaveBeenCalledWith(
			"dep",
			BuildLogLevel.WARNING,
			expect.stringContaining(`hello@${platform} does not receive email`),
		);

		vi.mocked(addLogEntry).mockClear();
		await syncEmailBinding("dep", sales, {
			binding: "EMAIL",
			from: `Sales <hello@${platform}>`,
			receive: [`hello@${platform}`],
		});
		expect(addLogEntry).not.toHaveBeenCalledWith(
			"dep",
			BuildLogLevel.WARNING,
			expect.anything(),
		);
		await syncEmailBinding("dep", sales, undefined);
	});
});

describe("syncEmailBinding inbox", () => {
	async function inboxAddress(projectId: string) {
		const binding = await db.query.projectEmailBinding.findFirst({
			where: { projectId: { eq: projectId } },
			columns: { inboxAddress: true },
		});
		return binding?.inboxAddress ?? null;
	}

	test("creates a random address and keeps it across deploys", async () => {
		await syncEmailBinding("dep", sales, { inbox: true });
		const address = await inboxAddress(sales.id);
		expect(address).toMatch(/^[0-9a-f]{20}@in\.ploy\.email$/);

		await syncEmailBinding("dep", sales, {
			inbox: true,
			receive: [`*@${platform}`],
		});
		expect(await inboxAddress(sales.id)).toBe(address);
		expect(await patterns(sales.id)).toEqual([`*@${platform}`]);
	});

	test("turning the inbox off releases the address", async () => {
		await syncEmailBinding("dep", sales, { inbox: true });
		const address = await inboxAddress(sales.id);
		await syncEmailBinding("dep", sales, { inbox: false });
		expect(await inboxAddress(sales.id)).toBeNull();

		await syncEmailBinding("dep", sales, { inbox: true });
		const renewed = await inboxAddress(sales.id);
		expect(renewed).not.toBeNull();
		expect(renewed).not.toBe(address);
	});
});

test("compose is separately opted in, reserves its exact route and can be disabled", async () => {
	const compose = {
		receive: `compose@${platform}`,
		from: `Support <support@${platform}>`,
		senders: ["owner@example.com"],
	};
	await syncEmailBinding("dep", support, {
		receive: [`support@${platform}`],
		compose,
	});
	expect(await patterns(support.id)).toEqual([
		`compose@${platform}`,
		`support@${platform}`,
	]);
	expect(
		(
			await db.query.projectEmailBinding.findFirst({
				where: { projectId: support.id },
			})
		)?.compose,
	).toEqual(compose);
	await syncEmailBinding("dep", support, { receive: [`support@${platform}`] });
	expect(await patterns(support.id)).toEqual([`support@${platform}`]);
	expect(
		(
			await db.query.projectEmailBinding.findFirst({
				where: { projectId: support.id },
			})
		)?.compose,
	).toBeNull();
	await syncEmailBinding("dep", support, undefined);
});
