import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it, vi } from "vitest";

import { MonorepoProjectPicker } from "./monorepo-project-picker";

const query = vi.hoisted(() => ({
	current: {} as { data?: object; error?: object; isLoading: boolean },
}));

vi.mock("@/lib/fetch-client", () => ({
	useApi: () => ({
		useQuery: () => ({ ...query.current, refetch: vi.fn() }),
		useMutation: () => ({ mutateAsync: vi.fn() }),
	}),
}));
vi.mock("@/components/github/github-reconnect", () => ({
	GitHubReconnectActions: () =>
		React.createElement("button", null, "Reconnect GitHub"),
}));

beforeAll(() => {
	vi.stubGlobal("React", React);
});

function render(state: typeof query.current): string {
	query.current = state;
	return renderToStaticMarkup(
		React.createElement(MonorepoProjectPicker, {
			repositoryId: "1",
			repositoryName: "app",
			organizationId: "org",
			onProjectsCreated: vi.fn(),
			onSkip: vi.fn(),
		}),
	);
}

it("shows what GitHub needs and how to reconnect", () => {
	const html = render({
		isLoading: false,
		error: { message: "GitHub account not connected" },
	});

	expect(html).toContain("GitHub account not connected");
	expect(html).toContain("Reconnect GitHub</button>");
	expect(html).toContain("Try again");
	expect(html).not.toContain("Scanning repository");
});

it("offers a single project when the scan fails", () => {
	const html = render({
		isLoading: false,
		error: { error: "Internal server error" },
	});

	expect(html).toContain("Failed to scan repository");
	expect(html).toContain("Create as single project");
	expect(html).not.toContain("Scanning repository");
});

it("shows progress while the scan is running", () => {
	expect(render({ isLoading: true })).toContain("Scanning repository");
});
