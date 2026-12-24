import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it, vi } from "vitest";

import { MoveProjectSettings } from "./move-project-settings";

const mutation = vi.hoisted(() => ({ error: null as unknown }));

vi.mock("@/lib/fetch-client", () => ({
	useApi: () => ({
		useMutation: () => ({ isPending: false, error: mutation.error }),
	}),
}));
vi.mock("@/lib/analytics", () => ({
	useAnalytics: () => ({ capture: vi.fn() }),
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: vi.fn() }));

beforeAll(() => {
	vi.stubGlobal("React", React);
});

function render(error: unknown): string {
	mutation.error = error;
	return renderToStaticMarkup(
		React.createElement(MoveProjectSettings, {
			orgId: "org",
			projectId: "project",
			projectName: "shop",
			organizations: [],
		}),
	);
}

it("says which projects cannot be moved and what to do instead", () => {
	const html = render(null).replace(/\s+/g, " ");

	expect(html).toContain("Projects with their own data cannot be moved");
	expect(html).toContain("create a new project in the other organization");
	expect(html).toContain("copied to a repository of that organization first");
	expect(html).toContain("Keep ploy.yaml with its other settings");
	expect(html).toContain("Removing sign-in permanently deletes its settings");
	expect(html).toContain(
		"remove their migration files in the same change, or the deployment fails and the running version loses its database.",
	);
	expect(html).toContain(
		"still waiting are not cancelled. They may run later if you add these sections again.",
	);
	expect(html).not.toContain('role="alert"');
});

it("shows why a project was not moved", () => {
	expect(render({ message: "This project uses databases." })).toMatch(
		/role="alert"[^>]*>This project uses databases\.</,
	);
	expect(render({})).toMatch(/role="alert"[^>]*>Failed to move project</);
});
