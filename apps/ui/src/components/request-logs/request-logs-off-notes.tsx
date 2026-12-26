"use client";

import {
	ProjectsWithLogsOffNotice,
	RequestLogsOffNotice,
} from "./request-logs-off-notice";

import type { Project } from "@/lib/types";

const NOTES = {
	logs: "there are no single requests, and console lines have the full hour instead of their exact time, without a URL or trace ID.",
	queues:
		"messages have the full hour instead of their exact time. Messages of the same hour have no order.",
	workflows:
		"finished runs have the full hour instead of their exact time, and no duration. Steps keep theirs.",
	crons:
		"runs have the full hour instead of their exact time. Their duration is exact.",
	runLogs:
		"a finished run has the full hour instead of its exact times, and its console lines cannot be told apart from those of other runs. Find them in the logs of the project.",
	email:
		"emails have the full hour instead of their exact time. Emails of the same hour have no order.",
	auth: "accounts and sessions have the full hour instead of their exact time, sign-in limits are weaker, and abusive IP addresses cannot be blocked.",
	alerts:
		"an alert can arrive up to about 65 minutes after the error, and rules that ignore a path never match.",
	webAnalytics:
		"web analytics cannot be used, because it stores the time of each visit.",
	productAnalytics:
		"product analytics cannot be used, because it stores the time of each event.",
} as const;

type Place = keyof typeof NOTES;

/** What is missing in one place of the dashboard, for the project it shows. */
export function RequestLogsOffNote({
	place,
	project,
}: {
	place: Place;
	/** Defaults to the project of the page. */
	project?: Pick<Project, "id" | "requestLogs"> | null;
}) {
	const note = NOTES[place];
	return (
		<RequestLogsOffNotice project={project}>
			{note.charAt(0).toUpperCase() + note.slice(1)}
		</RequestLogsOffNotice>
	);
}

/** The same in a list of an organization, which can hold several projects. */
export function OrganizationLogsOffNote({
	place,
	projects,
	selectedId,
}: {
	place: Place;
	projects: Pick<Project, "id" | "name" | "requestLogs">[];
	selectedId: string | null | undefined;
}) {
	const shown = projects.filter(
		({ id, requestLogs }) =>
			requestLogs === "off" &&
			(!selectedId || selectedId === "all" || id === selectedId),
	);
	return (
		<ProjectsWithLogsOffNotice projects={shown}>
			There, {NOTES[place]}
		</ProjectsWithLogsOffNotice>
	);
}
