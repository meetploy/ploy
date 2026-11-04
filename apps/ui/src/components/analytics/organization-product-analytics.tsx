"use client";

import { ArrowUpRight, BarChart3, Search } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { projectAnalyticsHref } from "@/lib/analytics-navigation";
import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Label,
} from "@meetploy/storybook";

export function OrganizationProductAnalytics({ orgId }: { orgId: string }) {
	const [search, setSearch] = useState("");
	const [offset, setOffset] = useState(0);
	const api = useApi();
	const projects = api.useQuery("get", "/orgs/{id}/projects", {
		params: {
			path: { id: orgId },
			query: {
				search: search || undefined,
				sort: "name",
				order: "asc",
				limit: "25",
				offset: String(offset),
			},
		},
	});
	const retryProjects = () => {
		void projects.refetch();
	};
	return (
		<div className="space-y-6">
			<div>
				<h2 className="text-xl font-semibold">Product analytics</h2>
				<p className="text-muted-foreground mt-2 text-sm">
					Choose a project to explore product events, acquisition, audiences,
					conversion, retention, and verified revenue.
				</p>
			</div>
			<div className="border-border rounded-lg border p-4 text-sm">
				<p className="font-medium">Project-scoped by design</p>
				<p className="text-muted-foreground mt-1">
					Event schemas and anonymous IDs belong to individual projects. Actor
					counts are never added across projects or presented as unique people.
				</p>
			</div>
			<Card>
				<CardHeader>
					<CardTitle>Projects</CardTitle>
					<CardDescription>
						Product activity is separate from request traffic and infrastructure
						usage.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-5">
					<div className="max-w-sm space-y-2">
						<Label htmlFor="analytics-project-search" className="sr-only">
							Search projects
						</Label>
						<div className="relative">
							<Search className="text-muted-foreground absolute top-2.5 left-3 h-4 w-4" />
							<Input
								id="analytics-project-search"
								placeholder="Search projects…"
								className="pl-9"
								value={search}
								onChange={(event) => {
									setSearch(event.target.value);
									setOffset(0);
								}}
							/>
						</div>
					</div>
					{projects.isError ? (
						<div
							role="alert"
							className="flex items-center justify-between gap-3"
						>
							<p className="text-destructive text-sm">
								Unable to load projects.
							</p>
							<Button variant="outline" onClick={retryProjects}>
								Try again
							</Button>
						</div>
					) : projects.isPending ? (
						<p className="text-muted-foreground py-8 text-center text-sm">
							Loading projects…
						</p>
					) : projects.data?.projects.length === 0 ? (
						<p className="text-muted-foreground py-8 text-center text-sm">
							No projects match this search.
						</p>
					) : (
						<div className="divide-y">
							{projects.data?.projects.map((project) => (
								<div
									key={project.id}
									className="flex flex-wrap items-center gap-4 py-5"
								>
									<BarChart3 className="text-primary h-5 w-5 shrink-0" />
									<div className="min-w-0 flex-1">
										<Link
											className="font-medium hover:underline"
											href={projectAnalyticsHref(orgId, project.id, "product")}
										>
											{project.name}
										</Link>
										<p className="text-muted-foreground mt-1 text-xs">
											Explicit event collection · Project-scoped queries
										</p>
									</div>
									<div className="flex flex-wrap gap-2">
										<Button
											variant="ghost"
											size="sm"
											render={
												<Link
													href={projectAnalyticsHref(orgId, project.id, "web")}
												/>
											}
										>
											Web analytics
										</Button>
										<Button
											variant="outline"
											size="sm"
											render={
												<Link
													href={projectAnalyticsHref(
														orgId,
														project.id,
														"product",
													)}
												/>
											}
										>
											Product analytics
											<ArrowUpRight className="ml-2 h-4 w-4" />
										</Button>
									</div>
								</div>
							))}
						</div>
					)}
					<div className="flex justify-end gap-2 border-t pt-4">
						<Button
							size="sm"
							variant="outline"
							disabled={offset === 0 || projects.isFetching}
							onClick={() => setOffset(Math.max(0, offset - 25))}
						>
							Previous
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={
								projects.isFetching ||
								(projects.data?.projects.length ?? 0) < 25
							}
							onClick={() => setOffset(offset + 25)}
						>
							Next
						</Button>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
