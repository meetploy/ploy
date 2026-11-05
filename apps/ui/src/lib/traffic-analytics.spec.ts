import { readFileSync } from "node:fs";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const trafficPages = [
	"../app/dashboard/[orgId]/[projectId]/analytics/page.tsx",
	"../app/dashboard/[orgId]/analytics/analytics-client.tsx",
] as const;

function parsePage(path: string) {
	return ts.createSourceFile(
		path,
		readFileSync(new URL(path, import.meta.url), "utf8"),
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TSX,
	);
}

function findNodes<T extends ts.Node>(
	root: ts.Node,
	predicate: (node: ts.Node) => node is T,
): T[] {
	const matches: T[] = [];
	function visit(node: ts.Node) {
		if (predicate(node)) {
			matches.push(node);
		}
		ts.forEachChild(node, visit);
	}
	visit(root);
	return matches;
}

function requestedMetrics(root: ts.Node) {
	return findNodes(root, ts.isPropertyAssignment)
		.filter((node) => node.name.getText() === "metric")
		.map((node) => node.initializer.getText().replaceAll('"', ""));
}

export const trafficAnalyticsTests =
	describe("Traffic and Web analytics separation", () => {
		for (const path of trafficPages) {
			it(`${path} renders only operational traffic metrics`, () => {
				const source = parsePage(path);
				const titles = findNodes(source, ts.isJsxSelfClosingElement)
					.filter((node) => node.tagName.getText() === "AnalyticsMetricCard")
					.flatMap((node) => node.attributes.properties)
					.filter(ts.isJsxAttribute)
					.filter((node) => node.name.getText() === "title")
					.map((node) => node.initializer?.getText());
				expect(titles).toEqual([
					'"Total Requests"',
					'"Errors"',
					'"Bandwidth"',
					'"Avg Response Time"',
					'"Avg CPU Time"',
					'"Total CPU Time"',
				]);
				expect(requestedMetrics(source)).toEqual([
					"requests",
					"errors",
					"responseTime",
					"cpuTime",
				]);
				const charts = findNodes(source, ts.isJsxSelfClosingElement)
					.filter((node) => node.tagName.getText() === "AnalyticsChart")
					.flatMap((node) => node.attributes.properties)
					.filter(ts.isJsxAttribute)
					.filter((node) => node.name.getText() === "title")
					.map((node) => node.initializer?.getText());
				expect(charts).toEqual([
					'"Requests Over Time"',
					'"Errors Over Time"',
					'"Response Time Over Time"',
					'"CPU Time Over Time"',
				]);
			});
		}

		it("does not prefetch legacy audience metrics on the organization server page", () => {
			const source = parsePage("../app/dashboard/[orgId]/analytics/page.tsx");
			expect(requestedMetrics(source)).toEqual(["requests", "errors"]);
			expect(source.getText()).not.toMatch(/initialVisitors|initialPageviews/);
		});

		it("keeps the project overview request-only and links to browser analytics separately", () => {
			const source = parsePage("../components/dashboard/dashboard-content.tsx");
			const text = source.getText();
			const labels = findNodes(source, ts.isPropertyAssignment)
				.filter((node) => node.name.getText() === "label")
				.map((node) => node.initializer.getText());
			for (const label of ["Requests", "Errors", "Bandwidth"]) {
				expect(labels).toContain(`"${label}"`);
			}
			expect(text).not.toMatch(
				/uniqueVisitors|\.pageviews|label: "Visitors"|label: "Pageviews"/,
			);
			expect(text).toContain("Traffic Overview");
			expect(text).toContain("/analytics?view=web");
		});

		it("keeps browser audience metrics in the opt-in Web analytics panel", () => {
			const source = parsePage("../components/analytics/web-analytics.tsx");
			const text = source.getText();
			for (const title of [
				"Estimated visitors",
				"Pageviews",
				"Sessions",
				"Bounce rate",
			]) {
				expect(text).toContain(`title="${title}"`);
			}
			expect(text).toContain('"/projects/{id}/web-analytics/summary"');
		});
	});
