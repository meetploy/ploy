import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { requestLogsOffText } from "@meetploy/shared";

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
	retentionDays: 90,
	appliesAt: null,
	changes: [],
};

function render(setting: Partial<RequestLogSetting>, canManage = true) {
	return renderToStaticMarkup(
		React.createElement(RequestLogSettingsView, {
			setting: { ...full, ...setting },
			canManage,
			pending: false,
			onChange: vi.fn(),
		}),
	).replaceAll("&#x27;", "'");
}

describe("the request logs setting", () => {
	it("says everything above the button, with the days of the project", () => {
		const html = render({ retentionDays: 3 });
		const { summary, items } = requestLogsOffText(3);
		const button = html.indexOf("Turn request logs off<");
		for (const text of [summary, ...items.map((item) => item.text)]) {
			expect(html).toContain(text);
			expect(html.indexOf(text)).toBeLessThan(button);
		}
		expect(html).toContain("until they are 3 days old");
		expect(html).toContain("Nothing that is stored is deleted");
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

	it("shows who changed it", () => {
		const at = "2026-12-26T10:00:00.000Z";
		const html = render({
			requestLogs: "off",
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
	});
});
