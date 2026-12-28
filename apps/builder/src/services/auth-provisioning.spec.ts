import { beforeEach, describe, expect, test, vi } from "vitest";

import {
	prepareAuthDatabase,
	newAuthSettings,
	syncAuthBinding,
} from "./auth-provisioning.js";

const { auth, binding, databases, placement, insert, update, remove } =
	vi.hoisted(() => ({
		auth: vi.fn(),
		binding: vi.fn(),
		databases: vi.fn(),
		placement: vi.fn(),
		insert: vi.fn(),
		update: vi.fn(),
		remove: vi.fn(),
	}));
const project = { id: "project", organizationId: "organization" };
vi.mock("./project-organization.js", () => ({
	writeForOrganization: async (
		_project: unknown,
		write: (tx: unknown) => Promise<void>,
	) => {
		await write({ update });
	},
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			projectAuthBinding: { findFirst: auth },
			projectDatabaseBinding: { findFirst: binding },
			database: { findFirst: databases },
		},
		insert: () => ({
			values: (value: unknown) => ({ returning: () => insert(value) }),
		}),
		update,
		delete: remove,
	},
	tables: { database: {}, projectAuthBinding: {} },
	ensureDatabasePlacement: placement,
	eq: vi.fn(),
}));

beforeEach(() => {
	vi.resetAllMocks();
	auth.mockResolvedValue(undefined);
	binding.mockResolvedValue(undefined);
	const rows = new Map<string, { id: string; name: string }>();
	databases.mockImplementation(async ({ where }) => rows.get(where.name.eq));
	insert.mockImplementation(async (row) => {
		const database = { ...row, id: `db-${String(rows.size)}` };
		rows.set(row.name, database);
		return [database];
	});
});

describe("production auth provisioning", () => {
	test("two projects using AUTH_DB get separate databases; interrupted setup reuses its project database", async () => {
		const first = await prepareAuthDatabase("org", "project-one", "AUTH_DB");
		const second = await prepareAuthDatabase("org", "project-two", "AUTH_DB");
		expect(first).not.toBe(second);
		expect(await prepareAuthDatabase("org", "project-one", "AUTH_DB")).toBe(
			first,
		);
		expect(insert).toHaveBeenCalledTimes(2);
		expect(placement).toHaveBeenCalledTimes(3);
	});

	test.each(["auth", "database"])(
		"retains existing %s binding database IDs",
		async (kind) => {
			(kind === "auth" ? auth : binding).mockResolvedValue({
				databaseId: "legacy-shared",
			});
			expect(await prepareAuthDatabase("org", "project", "AUTH_DB")).toBe(
				"legacy-shared",
			);
			expect(databases).not.toHaveBeenCalled();
			expect(insert).not.toHaveBeenCalled();
		},
	);

	test("seeds closed by default, only explicit true opens new signups", () => {
		expect(newAuthSettings(undefined)).toEqual({
			allowSignups: false,
			requireEmailVerification: true,
			verificationLinkSameBrowser: false,
		});
		expect(
			newAuthSettings({ binding: "AUTH_DB", allow_signups: false }),
		).toMatchObject({ allowSignups: false, requireEmailVerification: true });
		expect(
			newAuthSettings({ binding: "AUTH_DB", allow_signups: true }),
		).toMatchObject({ allowSignups: true, requireEmailVerification: true });
		expect(
			newAuthSettings({ binding: "AUTH_DB", require_email_verification: true }),
		).toMatchObject({ allowSignups: false, requireEmailVerification: true });
	});

	test.each([{ binding: "AUTH_DB", allow_signups: true }, undefined])(
		"previews leave the production auth binding untouched (auth %o)",
		async (config) => {
			await expect(
				syncAuthBinding({
					isProduction: false,
					project,
					auth: config,
					databaseId: "preview-db",
					schemaReady: true,
				}),
			).resolves.toBeUndefined();
			expect(auth).not.toHaveBeenCalled();
			expect(insert).not.toHaveBeenCalled();
			expect(update).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
			expect(placement).not.toHaveBeenCalled();
		},
	);
});

test.each([undefined, { binding: "AUTH_DB" }])(
	"requires email verification by default for new auth (%o)",
	(config) => {
		expect(newAuthSettings(config).requireEmailVerification).toBe(true);
	},
);

test.each([true, false])(
	"preserves explicit verification seed %s",
	(required) => {
		expect(
			newAuthSettings({
				binding: "AUTH_DB",
				require_email_verification: required,
			}).requireEmailVerification,
		).toBe(required);
	},
);

test("seeds the same-browser verification link when set", () => {
	expect(
		newAuthSettings({
			binding: "AUTH_DB",
			verification_link_same_browser: true,
		}).verificationLinkSameBrowser,
	).toBe(true);
});

test.each([true, false])(
	"redeploy preserves stored verification %s despite an opposing seed",
	async (required) => {
		auth.mockResolvedValue({
			id: "existing-auth",
			databaseId: "existing-db",
			schemaReady: true,
			requireEmailVerification: required,
		});
		const set = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
		update.mockReturnValue({ set });
		await syncAuthBinding({
			isProduction: true,
			project,
			auth: { binding: "RENAMED_AUTH", require_email_verification: !required },
			databaseId: "existing-db",
			schemaReady: true,
		});
		expect(set).toHaveBeenCalledWith({
			bindingName: "RENAMED_AUTH",
			databaseId: "existing-db",
			schemaReady: true,
		});
		expect(insert).not.toHaveBeenCalled();
	},
);
