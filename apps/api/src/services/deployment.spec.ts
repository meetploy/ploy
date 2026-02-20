import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import { db } from "@meetploy/db";

import { generateUniqueProjectName } from "./deployment.js";

import type * as MeetployDb from "@meetploy/db";

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<typeof MeetployDb>();
	return {
		...actual,
		db: {
			query: {
				project: {
					findFirst: vi.fn(),
				},
			},
		},
	};
});

describe("generateUniqueProjectName", () => {
	const mockOrganizationId = "org-123";

	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("should return the original name if no conflict exists", async () => {
		vi.mocked(db.query.project.findFirst).mockResolvedValueOnce(undefined);

		const result = await generateUniqueProjectName(
			"testnext",
			mockOrganizationId,
		);

		expect(result).toBe("testnext");
		expect(db.query.project.findFirst).toHaveBeenCalledTimes(1);
	});

	it("should append -1 to the name if base name exists", async () => {
		vi.mocked(db.query.project.findFirst)
			.mockResolvedValueOnce({ id: "1", name: "testnext" } as any)
			.mockResolvedValueOnce(undefined);

		const result = await generateUniqueProjectName(
			"testnext",
			mockOrganizationId,
		);

		expect(result).toBe("testnext-1");
		expect(db.query.project.findFirst).toHaveBeenCalledTimes(2);
	});

	it("should increment suffix if name already ends with -N", async () => {
		vi.mocked(db.query.project.findFirst)
			.mockResolvedValueOnce({ id: "1", name: "testnext-1" } as any)
			.mockResolvedValueOnce(undefined);

		const result = await generateUniqueProjectName(
			"testnext-1",
			mockOrganizationId,
		);

		expect(result).toBe("testnext-2");
		expect(db.query.project.findFirst).toHaveBeenCalledTimes(2);
	});

	it("should find next available suffix when multiple conflicts exist", async () => {
		vi.mocked(db.query.project.findFirst)
			.mockResolvedValueOnce({ id: "1", name: "testnext" } as any)
			.mockResolvedValueOnce({ id: "2", name: "testnext-1" } as any)
			.mockResolvedValueOnce({ id: "3", name: "testnext-2" } as any)
			.mockResolvedValueOnce(undefined);

		const result = await generateUniqueProjectName(
			"testnext",
			mockOrganizationId,
		);

		expect(result).toBe("testnext-3");
		expect(db.query.project.findFirst).toHaveBeenCalledTimes(4);
	});

	it("should handle incrementing from -5 to -6", async () => {
		vi.mocked(db.query.project.findFirst)
			.mockResolvedValueOnce({ id: "1", name: "testnext-5" } as any)
			.mockResolvedValueOnce(undefined);

		const result = await generateUniqueProjectName(
			"testnext-5",
			mockOrganizationId,
		);

		expect(result).toBe("testnext-6");
		expect(db.query.project.findFirst).toHaveBeenCalledTimes(2);
	});

	it("should handle names with hyphens in the base name", async () => {
		vi.mocked(db.query.project.findFirst)
			.mockResolvedValueOnce({ id: "1", name: "test-next" } as any)
			.mockResolvedValueOnce(undefined);

		const result = await generateUniqueProjectName(
			"test-next",
			mockOrganizationId,
		);

		expect(result).toBe("test-next-1");
		expect(db.query.project.findFirst).toHaveBeenCalledTimes(2);
	});

	it("should handle names ending with -10", async () => {
		vi.mocked(db.query.project.findFirst)
			.mockResolvedValueOnce({ id: "1", name: "testnext-10" } as any)
			.mockResolvedValueOnce(undefined);

		const result = await generateUniqueProjectName(
			"testnext-10",
			mockOrganizationId,
		);

		expect(result).toBe("testnext-11");
		expect(db.query.project.findFirst).toHaveBeenCalledTimes(2);
	});

	it("should query with correct parameters", async () => {
		vi.mocked(db.query.project.findFirst).mockResolvedValueOnce(undefined);

		await generateUniqueProjectName("testnext", mockOrganizationId);

		expect(db.query.project.findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					organizationId: expect.objectContaining({
						eq: mockOrganizationId,
					}),
					name: expect.objectContaining({
						eq: "testnext",
					}),
					status: expect.anything(),
				}),
			}),
		);
	});
});
