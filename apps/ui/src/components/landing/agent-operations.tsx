import { Fragment } from "react";

import { AgentSetupPill } from "@/components/shared/agent-setup-pill";

import { SectionHeading } from "./section-heading";

const operations = [
	{
		goal: "Start a project",
		command: "ploy api project create help-center --source ploy --org <id>",
		note: "Ploy hosts the repository, so no GitHub account is needed.",
	},
	{
		goal: "Ship it",
		command: "ploy push",
		note: "Builds, migrates the database, and deploys.",
	},
	{
		goal: "Find out what broke",
		command: "ploy api logs <project-id> --json",
		note: "Runtime, request, and build logs in a format it can parse.",
	},
	{
		goal: "Check the data",
		command: 'ploy api db query <database> "SELECT ..." --org <id>',
		note: "SQL that writes asks for confirmation first.",
	},
	{
		goal: "Add a secret",
		command: "ploy api project env set <project-id> API_KEY --stdin",
		note: "Stored as a secret, and never printed back.",
	},
	{
		goal: "Look something up",
		command: "curl https://docs.meetploy.com/llms.txt",
		note: "Every docs page is also available as plain markdown.",
	},
];

export function AgentOperations() {
	return (
		<section className="border-t border-border py-16 md:py-24">
			<div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
				<SectionHeading title="Your coding agent can run all of it">
					Paste one prompt into Claude Code, Codex, Cursor, or Copilot. It
					installs the CLI and learns how Ploy works. You approve the login, and
					from there it can build, ship, and debug from the terminal.
				</SectionHeading>

				<AgentSetupPill location="features" className="-mt-4 mb-12" />

				<dl className="border-t border-border">
					{operations.map((operation) => (
						<div
							key={operation.goal}
							className="grid gap-x-8 gap-y-2 border-b border-border py-5 lg:grid-cols-[12rem_minmax(0,1fr)_20rem] lg:items-baseline"
						>
							<dt className="font-semibold">{operation.goal}</dt>
							<dd className="min-w-0 font-mono text-[0.8125rem] leading-6">
								{operation.command.split(" ").map((word, index) => (
									<Fragment key={index}>
										<span className="whitespace-nowrap">{word}</span>{" "}
									</Fragment>
								))}
							</dd>
							<dd className="text-pretty text-sm leading-relaxed text-muted-foreground">
								{operation.note}
							</dd>
						</div>
					))}
				</dl>
			</div>
		</section>
	);
}
