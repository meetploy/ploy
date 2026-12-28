import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	db,
	DnsManagementMode,
	DnsRecordType,
	DomainVerificationStatus,
	EmailDomainKind,
	eq,
	OrganizationPlan,
	OrganizationRole,
	tables,
} from "@meetploy/db";

import { dnsRecords } from "./dns-records.js";

import type { ServerTypes } from "@/vars.js";
import type * as Dns from "@meetploy/dns";

vi.mock("@meetploy/dns", async (importOriginal) => ({
	...(await importOriginal<typeof Dns>()),
	queueDomainSync: vi.fn(),
}));

const USER_ID = "dnsrecords-spec-user";
const ORG_ID = "dnsrecords-spec-org";
const ZONE_ID = "dnsrecords-spec-zone";
const ZONE = "dnsrecords-spec.example.test";
const EMAIL_DOMAIN_ID = "dnsrecords-spec-email";
const DMARC_NAME = "_dmarc.mail";
const PLOY_DMARC = "v=DMARC1; p=none;";
const REJECT = "v=DMARC1; p=reject; sp=reject; adkim=r; aspf=r";

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	const record = await db.query.user.findFirst({ where: { id: USER_ID } });
	c.set("user", record ? { ...record, name: record.name ?? "" } : null);
	await next();
});
app.route("/orgs", dnsRecords);

const recordsPath = `/orgs/${ORG_ID}/domains/${ZONE_ID}/records`;

async function send(method: string, path: string, body?: unknown) {
	return await app.request(path, {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

async function dmarcRecords() {
	const records = await db.query.dnsRecord.findMany({
		where: {
			organizationDomainId: { eq: ZONE_ID },
			name: { eq: DMARC_NAME },
			type: DnsRecordType.TXT,
		},
	});
	return records.map(({ content, emailDomainId }) => ({
		content,
		emailDomainId,
	}));
}

async function ployDmarcId() {
	const record = await db.query.dnsRecord.findFirst({
		where: { organizationDomainId: { eq: ZONE_ID }, name: { eq: DMARC_NAME } },
	});
	if (!record) {
		throw new Error("DMARC record missing");
	}
	return record.id;
}

async function cleanup() {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, ORG_ID));
	await db.delete(tables.user).where(eq(tables.user.id, USER_ID));
}

describe("DMARC records on Ploy DNS", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await cleanup();
		await db.insert(tables.user).values({
			id: USER_ID,
			name: "DNS owner",
			email: "dnsrecords-spec@example.com",
			emailVerified: true,
		});
		await db.insert(tables.organization).values({
			id: ORG_ID,
			name: "DNS records spec",
			plan: OrganizationPlan.PRO,
		});
		await db.insert(tables.userOrganization).values({
			userId: USER_ID,
			organizationId: ORG_ID,
			role: OrganizationRole.OWNER,
		});
		await db.insert(tables.organizationDomain).values({
			id: ZONE_ID,
			organizationId: ORG_ID,
			domain: ZONE,
			verificationToken: "token",
			verificationStatus: DomainVerificationStatus.VERIFIED,
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			nsVerified: true,
		});
		await db.insert(tables.emailDomain).values({
			id: EMAIL_DOMAIN_ID,
			organizationId: ORG_ID,
			domain: `mail.${ZONE}`,
			kind: EmailDomainKind.CUSTOM,
			dkimTokens: ["tok1"],
			mailFromDomain: `bounce.mail.${ZONE}`,
			// The policy alone, without Ploy's report address.
			dmarcReportsEnabled: false,
		});
		await db.insert(tables.dnsRecord).values({
			organizationDomainId: ZONE_ID,
			emailDomainId: EMAIL_DOMAIN_ID,
			name: DMARC_NAME,
			type: DnsRecordType.TXT,
			content: PLOY_DMARC,
			ttl: 3600,
		});
	});

	afterAll(cleanup);

	it("lets a customer DMARC record replace Ploy's default", async () => {
		const response = await send("POST", recordsPath, {
			name: DMARC_NAME,
			type: "TXT",
			content: REJECT,
		});

		expect(response.status).toBe(201);
		expect(await dmarcRecords()).toEqual([
			{ content: REJECT, emailDomainId: null },
		]);
	});

	it("rejects a second customer DMARC record at the same name", async () => {
		await send("POST", recordsPath, {
			name: DMARC_NAME,
			type: "txt",
			content: REJECT,
		});
		const response = await send("POST", recordsPath, {
			name: DMARC_NAME,
			type: "txt",
			content: "v=DMARC1; p=quarantine;",
		});

		expect(response.status).toBe(409);
		expect(await dmarcRecords()).toEqual([
			{ content: REJECT, emailDomainId: null },
		]);
		const other = await send("POST", recordsPath, {
			name: DMARC_NAME,
			type: "txt",
			content: "not a policy",
		});
		expect(other.status).toBe(201);
	});

	it("hands Ploy's DMARC record to the customer when they edit it", async () => {
		const response = await send(
			"PATCH",
			`${recordsPath}/${await ployDmarcId()}`,
			{ content: REJECT },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			record: { content: REJECT, emailDomainId: null },
		});
		expect(await dmarcRecords()).toEqual([
			{ content: REJECT, emailDomainId: null },
		]);
	});

	it("brings back Ploy's default when the customer deletes theirs", async () => {
		await send("PATCH", `${recordsPath}/${await ployDmarcId()}`, {
			content: REJECT,
		});
		const response = await send(
			"DELETE",
			`${recordsPath}/${await ployDmarcId()}`,
		);

		expect(response.status).toBe(200);
		expect(await dmarcRecords()).toEqual([
			{ content: REJECT, emailDomainId: EMAIL_DOMAIN_ID },
		]);
	});

	async function createRecord(body: Record<string, unknown>) {
		const response = await send("POST", recordsPath, body);
		expect(response.status).toBe(201);
		const { record } = (await response.json()) as { record: { id: string } };
		return record.id;
	}

	const ployDmarcIs = async (content: string) => {
		expect(await dmarcRecords()).toEqual([
			{ content, emailDomainId: EMAIL_DOMAIN_ID },
		]);
	};

	it("lowers Ploy's DMARC record to none for Google MX and raises it again once removed", async () => {
		await createRecord({ name: "www", type: "a", content: "203.0.113.10" });
		await ployDmarcIs(REJECT);

		const mx = await createRecord({
			name: "mail",
			type: "MX",
			content: "aspmx.l.google.com",
			priority: 1,
		});
		await ployDmarcIs(PLOY_DMARC);

		const response = await send("DELETE", `${recordsPath}/${mx}`);
		expect(response.status).toBe(200);
		await ployDmarcIs(REJECT);
	});

	it("lowers Ploy's DMARC record when an SPF include is edited in", async () => {
		const spf = await createRecord({
			name: "mail",
			type: "TXT",
			content: "v=spf1 -all",
		});
		await ployDmarcIs(REJECT);

		const response = await send("PATCH", `${recordsPath}/${spf}`, {
			content: "v=spf1 include:_spf.google.com ~all",
		});
		expect(response.status).toBe(200);
		await ployDmarcIs(PLOY_DMARC);
	});

	it("lowers Ploy's DMARC record when a DKIM key is imported", async () => {
		const response = await send("POST", `${recordsPath}/import`, {
			records: [
				{
					name: "google._domainkey.mail",
					type: "TXT",
					content: "v=DKIM1; k=rsa; p=MIIB",
				},
			],
		});

		expect(response.status).toBe(201);
		await ployDmarcIs(PLOY_DMARC);
	});

	it("leaves a DMARC record the customer owns alone when senders change", async () => {
		await send("PATCH", `${recordsPath}/${await ployDmarcId()}`, {
			content: REJECT,
		});
		await createRecord({
			name: "mail",
			type: "MX",
			content: "aspmx.l.google.com",
			priority: 1,
		});

		expect(await dmarcRecords()).toEqual([
			{ content: REJECT, emailDomainId: null },
		]);
	});

	it("imports a DMARC record in place of Ploy's default", async () => {
		const response = await send("POST", `${recordsPath}/import`, {
			records: [{ name: DMARC_NAME, type: "TXT", content: REJECT }],
		});

		expect(response.status).toBe(201);
		expect(await dmarcRecords()).toEqual([
			{ content: REJECT, emailDomainId: null },
		]);
	});
});
