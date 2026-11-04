import { ArrowLeft, ExternalLink } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { createServerApiClient, tryFetch } from "@/lib/server-api";

import {
	Badge,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

import { OrganizationPlanClient } from "./plan-client";
import { OrganizationRetentionClient } from "./retention-client";

import type { ReactNode } from "react";

const numberFormatter = new Intl.NumberFormat("en-US");

function formatDateTime(value: string) {
	return new Date(value).toLocaleString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function SummaryCard({ label, value }: { label: string; value: ReactNode }) {
	return (
		<Card>
			<CardHeader className="pb-2">
				<CardTitle className="text-muted-foreground text-sm font-medium">
					{label}
				</CardTitle>
			</CardHeader>
			<CardContent>
				<div className="text-2xl font-semibold tabular-nums">{value}</div>
			</CardContent>
		</Card>
	);
}

function ConfigRow({ label, value }: { label: string; value: ReactNode }) {
	return (
		<div className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
			<dt className="text-muted-foreground text-xs tracking-wide uppercase">
				{label}
			</dt>
			<dd className="max-w-[70%] truncate text-right text-sm">
				{value === null || value === "" ? (
					<span className="text-muted-foreground">—</span>
				) : (
					value
				)}
			</dd>
		</div>
	);
}

export default async function OrganizationDetailPage({
	params,
}: {
	params: Promise<{ organizationId: string }>;
}) {
	const { organizationId } = await params;

	const $api = await createServerApiClient();
	const data = await tryFetch(() =>
		$api.GET("/admin/organizations/{organizationId}", {
			params: { path: { organizationId } },
		}),
	);

	if (!data) {
		notFound();
	}

	const { organization } = data;

	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<div>
				<Link
					prefetch={true}
					href="/organizations"
					className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-sm transition-colors"
				>
					<ArrowLeft className="h-3.5 w-3.5" />
					Back to organizations
				</Link>
			</div>

			<header className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
				<div>
					<h1 className="text-3xl font-semibold tracking-tight">
						{organization.name}
					</h1>
					<p className="text-muted-foreground mt-1 font-mono text-xs">
						{organization.id}
					</p>
				</div>
				<div className="flex items-center gap-2">
					<Badge variant="secondary">{organization.plan}</Badge>
					<Badge
						variant={organization.status === "active" ? "secondary" : "outline"}
					>
						{organization.status}
					</Badge>
				</div>
			</header>

			<div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
				<SummaryCard
					label="Members"
					value={numberFormatter.format(organization.memberCount)}
				/>
				<SummaryCard
					label="Projects"
					value={numberFormatter.format(organization.projectCount)}
				/>
				<SummaryCard
					label="Deployments"
					value={numberFormatter.format(organization.deploymentCount)}
				/>
				<SummaryCard label="Credits" value={organization.credits} />
			</div>

			<OrganizationPlanClient
				key={organization.plan}
				organizationId={organization.id}
				plan={organization.plan}
			/>

			<OrganizationRetentionClient
				key={`${organization.logRetention.days}:${organization.logRetention.overrideDays}`}
				organizationId={organization.id}
				logRetention={organization.logRetention}
			/>

			<Card>
				<CardHeader>
					<CardTitle>Configuration</CardTitle>
					<CardDescription>
						Organization-level settings, as stored on the instance.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<dl className="divide-border grid gap-x-10 divide-y sm:grid-cols-2">
						<ConfigRow
							label="Created"
							value={formatDateTime(organization.createdAt)}
						/>
						<ConfigRow
							label="Updated"
							value={formatDateTime(organization.updatedAt)}
						/>
						<ConfigRow label="Plan" value={organization.plan} />
						<ConfigRow label="Status" value={organization.status} />
						<ConfigRow label="Credits" value={organization.credits} />
						<ConfigRow
							label="Assigned nameservers"
							value={organization.assignedNameservers?.join(", ") ?? null}
						/>
					</dl>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Members</CardTitle>
					<CardDescription>
						{numberFormatter.format(organization.members.length)} members
					</CardDescription>
				</CardHeader>
				<CardContent className="px-0">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>User</TableHead>
								<TableHead>Email</TableHead>
								<TableHead>Role</TableHead>
								<TableHead>Verified</TableHead>
								<TableHead>Joined</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{organization.members.length === 0 ? (
								<TableRow>
									<TableCell
										colSpan={5}
										className="text-muted-foreground h-20 text-center"
									>
										No members
									</TableCell>
								</TableRow>
							) : (
								organization.members.map((member) => (
									<TableRow key={member.id}>
										<TableCell className="font-medium">
											{member.user.name ?? "—"}
										</TableCell>
										<TableCell className="text-muted-foreground">
											{member.user.email}
										</TableCell>
										<TableCell>
											<Badge variant="outline">{member.role}</Badge>
										</TableCell>
										<TableCell className="text-muted-foreground">
											{member.user.emailVerified ? "Yes" : "No"}
										</TableCell>
										<TableCell className="text-muted-foreground">
											{formatDateTime(member.createdAt)}
										</TableCell>
									</TableRow>
								))
							)}
						</TableBody>
					</Table>
				</CardContent>
			</Card>

			<section className="flex flex-col gap-4">
				<div>
					<h2 className="text-xl font-semibold tracking-tight">Projects</h2>
					<p className="text-muted-foreground mt-1 text-sm">
						Build and deployment configuration for every project in this
						organization.
					</p>
				</div>

				{organization.projects.length === 0 ? (
					<p className="text-muted-foreground text-sm">No projects yet.</p>
				) : (
					<div className="grid gap-4 xl:grid-cols-2">
						{organization.projects.map((project) => (
							<Card key={project.id}>
								<CardHeader>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<CardTitle className="flex items-center gap-2">
											{project.name}
											<Badge variant="outline">{project.kind}</Badge>
										</CardTitle>
										<Badge
											variant={
												project.status === "active" ? "secondary" : "outline"
											}
										>
											{project.status}
										</Badge>
									</div>
									<CardDescription>
										{project.description ?? project.id}
									</CardDescription>
								</CardHeader>
								<CardContent>
									<dl className="divide-border divide-y">
										<ConfigRow
											label="Deployment URL"
											value={
												<a
													href={`https://${project.deploymentUrl}`}
													target="_blank"
													rel="noreferrer"
													className="inline-flex items-center gap-1 hover:underline"
												>
													{project.deploymentUrl}
													<ExternalLink className="h-3 w-3" />
												</a>
											}
										/>
										<ConfigRow label="Visibility" value={project.visibility} />
										<ConfigRow
											label="Repository"
											value={project.repository?.fullName ?? null}
										/>
										<ConfigRow
											label="Default branch"
											value={project.repository?.defaultBranch ?? null}
										/>
										<ConfigRow label="Base" value={project.base} />
										<ConfigRow
											label="Monorepo"
											value={project.monorepo ? "Yes" : "No"}
										/>
										<ConfigRow
											label="Base directory"
											value={project.baseDirectory}
										/>
										<ConfigRow
											label="Install base"
											value={project.installBase}
										/>
										<ConfigRow
											label="Build command"
											value={
												project.buildCommand ? (
													<code className="font-mono text-xs">
														{project.buildCommand}
													</code>
												) : null
											}
										/>
										<ConfigRow
											label="Build in install base"
											value={project.buildCommandInInstallBase ? "Yes" : "No"}
										/>
										<ConfigRow
											label="Output directory"
											value={project.outputDirectory}
										/>
										<ConfigRow
											label="ploy.yaml path"
											value={project.ployConfigPath}
										/>
										<ConfigRow label="Log level" value={project.logLevel} />
										<ConfigRow
											label="AI enabled"
											value={project.ai ? "Yes" : "No"}
										/>
										<ConfigRow
											label="Latest deployment"
											value={
												project.latestDeployment
													? `${project.latestDeployment.status} · ${project.latestDeployment.branch} · ${project.latestDeployment.commitSha.slice(0, 7)}`
													: null
											}
										/>
										<ConfigRow
											label="Created"
											value={formatDateTime(project.createdAt)}
										/>
									</dl>
								</CardContent>
							</Card>
						))}
					</div>
				)}
			</section>
		</div>
	);
}
