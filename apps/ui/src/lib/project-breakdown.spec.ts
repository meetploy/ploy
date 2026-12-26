import { describe, expect, it } from "vitest";

import {
	breakdownChart,
	MAX_CHART_SERIES,
	type ProjectsBreakdownResponse,
} from "./project-breakdown";

type Project = ProjectsBreakdownResponse["projects"][number];

const buckets = ["2026-12-26T10:00:00.000Z"];

function project(id: string, responseTime: number | null): Project {
	return {
		id,
		name: `Project ${id}`,
		requestLogs: responseTime === null ? "off" : "full",
		series: {
			requests: [10],
			bandwidth: [0],
			cpuTime: [0],
			errors: [0],
			responseTime: responseTime === null ? [] : [responseTime],
		},
	} as unknown as Project;
}

function chart(metric: "requests" | "responseTime", projects: Project[]) {
	return breakdownChart({ metric, projects, buckets, colorOf: new Map() });
}

describe("the charts by project", () => {
	it("give a project without request logs no response time instead of 0", () => {
		const projects = [project("a", 40), project("b", null)];
		expect(chart("requests", projects).data[0]).toMatchObject({ a: 10, b: 10 });
		const { series, data } = chart("responseTime", projects);
		expect(series.map(({ key }) => key)).toEqual(["a"]);
		expect(data).toEqual([{ timestamp: buckets[0], a: 40 }]);
	});

	it("leave it out of the average of the other projects too", () => {
		const projects = [
			...Array.from({ length: MAX_CHART_SERIES }, (_, i) =>
				project(String(i), 1),
			),
			project("x", 30),
			project("y", 50),
			project("z", null),
		];
		const time = chart("responseTime", projects);
		expect(time.series.at(-1)?.label).toBe("Other projects (2)");
		expect(time.data[0].__other).toBe(40);
		const requests = chart("requests", projects);
		expect(requests.series.at(-1)?.label).toBe("Other projects (3)");
		expect(requests.data[0].__other).toBe(30);
	});

	it("have no line at all if no project has request logs", () => {
		expect(chart("responseTime", [project("a", null)]).series).toEqual([]);
	});
});
