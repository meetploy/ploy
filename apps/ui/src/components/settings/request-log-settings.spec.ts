import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { REQUEST_LOGS_OFF_SECTIONS } from "@meetploy/shared";

import {
	RequestLogSettingsView,
	type RequestLogSetting,
} from "./request-log-settings";

vi.mock("@/lib/fetch-client", () => ({ useApi: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: vi.fn() }));

beforeAll(() => {
	vi.stubGlobal("React", React);
});

const full: RequestLogSetting = {
	requestLogs: "full",
	available: true,
	analyticsInUse: [],
	appliesAt: null,
	changes: [],
	cleanup: null,
};

function render(setting: Partial<RequestLogSetting>, canManage = true) {
	return renderToStaticMarkup(
		React.createElement(RequestLogSettingsView, {
			setting: { ...full, ...setting },
			canManage,
			pending: false,
			onTurnOff: vi.fn(),
			onTurnOn: vi.fn(),
			restarting: false,
			onRestart: vi.fn(),
		}),
	).replaceAll("&#x27;", "'");
}

describe("the request logs setting", () => {
	it("lists every exception and cost above the button", () => {
		const html = render({});
		const button = html.indexOf("Turn request logs off<");
		for (const { items } of REQUEST_LOGS_OFF_SECTIONS) {
			for (const { text } of items) {
				expect(html).toContain(text);
				expect(html.indexOf(text)).toBeLessThan(button);
			}
		}
	});

	it("offers only what is possible", () => {
		expect(render({ available: false })).toContain("on this installation yet");
		expect(render({ available: false })).not.toContain("<button");
		expect(render({}, false)).toContain("Only organization owners and admins");
		expect(render({}, false)).not.toContain("<button");
		const off = render({ requestLogs: "off", available: false });
		expect(off).toContain("Turn request logs on<");
		expect(off).not.toContain("Turn request logs off<");
	});

	it("shows who changed it and until when it takes effect", () => {
		const at = "2026-12-26T10:00:00.000Z";
		const html = render({
			requestLogs: "off",
			appliesAt: at,
			changes: [
				{
					id: "2",
					createdAt: at,
					oldValue: "full",
					newValue: "off",
					user: { id: "u", name: "Test User" },
				},
				{
					id: "1",
					createdAt: at,
					oldValue: "off",
					newValue: "full",
					user: null,
				},
			],
		});
		expect(html).toContain("Test User changed Full to Off");
		expect(html).toContain("A deleted user changed Off to Full");
		expect(html).toContain("takes effect by");
	});

	it("shows how far the deletion is, and starts it again only once it is done", () => {
		const cleanup = {
			status: "running" as const,
			startedAt: "2026-12-26T10:00:00.000Z",
			completedAt: null,
			rows: 1234,
			lastError: "The last attempt failed. It is tried again.",
		};
		expect(render({})).not.toContain("Deletion of stored request data");
		const running = render({ requestLogs: "off", cleanup });
		expect(running).toContain("is being deleted");
		expect(running).toContain("1,234 entries");
		expect(running).toContain(cleanup.lastError);
		expect(running).not.toContain("Delete again");

		const completed = {
			...cleanup,
			status: "completed" as const,
			completedAt: cleanup.startedAt,
			lastError: null,
		};
		expect(render({ requestLogs: "off", cleanup: completed })).toContain(
			"Delete again",
		);
		expect(
			render({ requestLogs: "off", cleanup: completed }, false),
		).not.toContain("Delete again");
		expect(render({ cleanup: completed })).not.toContain("Delete again");
	});
});
