import {
	ArrowDown,
	ArrowUp,
	ArrowUpDown,
	ChevronLeft,
	ChevronRight,
	Search,
} from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";

import { createServerApiClient, tryFetch } from "@/lib/server-api";

import {
	Badge,
	Button,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

type SortBy = "name" | "createdAt" | "plan" | "status" | "credits";
type SortOrder = "asc" | "desc";

const PAGE_SIZE = 25;

const numberFormatter = new Intl.NumberFormat("en-US");

function buildHref(params: {
	page: number;
	search: string;
	sortBy: SortBy;
	sortOrder: SortOrder;
}) {
	const query = new URLSearchParams({
		page: String(params.page),
		sortBy: params.sortBy,
		sortOrder: params.sortOrder,
	});

	if (params.search) {
		query.set("search", params.search);
	}

	return `/organizations?${query.toString()}`;
}

function SortableHeader({
	label,
	sortKey,
	sortBy,
	sortOrder,
	search,
}: {
	label: string;
	sortKey: SortBy;
	sortBy: SortBy;
	sortOrder: SortOrder;
	search: string;
}) {
	const isActive = sortBy === sortKey;
	const nextOrder: SortOrder = isActive && sortOrder === "asc" ? "desc" : "asc";

	return (
		<Link
			prefetch={true}
			href={buildHref({
				page: 1,
				search,
				sortBy: sortKey,
				sortOrder: nextOrder,
			})}
			// Not `cn()`: @meetploy/storybook is bundled with a "use client"
			// banner, so calling any of its exports from a server component throws.
			className={`hover:text-foreground flex items-center gap-1 transition-colors ${
				isActive ? "text-foreground" : "text-muted-foreground"
			}`}
		>
			{label}
			{isActive ? (
				sortOrder === "asc" ? (
					<ArrowUp className="h-3.5 w-3.5" />
				) : (
					<ArrowDown className="h-3.5 w-3.5" />
				)
			) : (
				<ArrowUpDown className="h-3.5 w-3.5 opacity-50" />
			)}
		</Link>
	);
}

function formatDate(value: string) {
	return new Date(value).toLocaleDateString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
	});
}

export default async function OrganizationsPage({
	searchParams,
}: {
	searchParams?: Promise<{
		page?: string;
		search?: string;
		sortBy?: string;
		sortOrder?: string;
	}>;
}) {
	const params = await searchParams;
	const page = Math.max(1, parseInt(params?.page ?? "1", 10) || 1);
	const search = params?.search ?? "";
	const sortBy = (params?.sortBy as SortBy | undefined) ?? "createdAt";
	const sortOrder = (params?.sortOrder as SortOrder | undefined) ?? "desc";
	const offset = (page - 1) * PAGE_SIZE;

	const $api = await createServerApiClient();
	const data = await tryFetch(() =>
		$api.GET("/admin/organizations", {
			params: {
				query: {
					limit: String(PAGE_SIZE),
					offset: String(offset),
					search,
					sortBy,
					sortOrder,
				},
			},
		}),
	);

	async function handleSearch(formData: FormData) {
		"use server";

		const searchValue = (formData.get("search") as string | null) ?? "";
		redirect(
			buildHref({
				page: 1,
				search: searchValue,
				sortBy: (formData.get("sortBy") as SortBy | null) ?? "createdAt",
				sortOrder: (formData.get("sortOrder") as SortOrder | null) ?? "desc",
			}),
		);
	}

	if (!data) {
		return (
			<div className="mx-auto w-full max-w-[1600px] px-4 py-8 md:px-8">
				<p className="text-muted-foreground text-sm">
					Could not load organizations.
				</p>
			</div>
		);
	}

	const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));

	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
				<div>
					<h1 className="text-3xl font-semibold tracking-tight">
						Organizations
					</h1>
					<p className="text-muted-foreground mt-1 text-sm">
						{numberFormatter.format(data.total)} organizations · read-only
					</p>
				</div>
				<form
					action={handleSearch}
					className="flex w-full items-center gap-2 sm:w-auto"
				>
					<input type="hidden" name="sortBy" value={sortBy} />
					<input type="hidden" name="sortOrder" value={sortOrder} />
					<div className="relative flex-1 sm:flex-initial">
						<Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
						<input
							type="text"
							name="search"
							placeholder="Search by name, ID, or member email..."
							defaultValue={search}
							className="border-border bg-background placeholder:text-muted-foreground focus:ring-ring h-9 w-full rounded-md border pr-3 pl-9 text-sm focus:ring-2 focus:outline-none sm:w-72"
						/>
					</div>
					<Button type="submit" size="sm">
						Search
					</Button>
				</form>
			</header>

			<div className="border-border bg-card overflow-x-auto rounded-lg border">
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>
								<SortableHeader
									label="Organization"
									sortKey="name"
									sortBy={sortBy}
									sortOrder={sortOrder}
									search={search}
								/>
							</TableHead>
							<TableHead>
								<SortableHeader
									label="Plan"
									sortKey="plan"
									sortBy={sortBy}
									sortOrder={sortOrder}
									search={search}
								/>
							</TableHead>
							<TableHead>
								<SortableHeader
									label="Status"
									sortKey="status"
									sortBy={sortBy}
									sortOrder={sortOrder}
									search={search}
								/>
							</TableHead>
							<TableHead>Members</TableHead>
							<TableHead>Projects</TableHead>
							<TableHead>
								<SortableHeader
									label="Credits"
									sortKey="credits"
									sortBy={sortBy}
									sortOrder={sortOrder}
									search={search}
								/>
							</TableHead>
							<TableHead>
								<SortableHeader
									label="Created"
									sortKey="createdAt"
									sortBy={sortBy}
									sortOrder={sortOrder}
									search={search}
								/>
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{data.organizations.length === 0 ? (
							<TableRow>
								<TableCell
									colSpan={7}
									className="text-muted-foreground h-24 text-center"
								>
									No organizations found
								</TableCell>
							</TableRow>
						) : (
							data.organizations.map((org) => (
								<TableRow key={org.id}>
									<TableCell>
										<Link
											prefetch={true}
											href={`/organizations/${org.id}`}
											className="text-foreground font-medium hover:underline"
										>
											{org.name}
										</Link>
										<p className="text-muted-foreground text-xs">{org.id}</p>
									</TableCell>
									<TableCell>
										<Badge variant="secondary">{org.plan}</Badge>
									</TableCell>
									<TableCell>
										<Badge
											variant={
												org.status === "active" ? "secondary" : "outline"
											}
										>
											{org.status}
										</Badge>
									</TableCell>
									<TableCell className="tabular-nums">
										{numberFormatter.format(org.memberCount)}
									</TableCell>
									<TableCell className="tabular-nums">
										{numberFormatter.format(org.projectCount)}
									</TableCell>
									<TableCell className="tabular-nums">{org.credits}</TableCell>
									<TableCell className="text-muted-foreground">
										{formatDate(org.createdAt)}
									</TableCell>
								</TableRow>
							))
						)}
					</TableBody>
				</Table>
			</div>

			{totalPages > 1 ? (
				<div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
					<p className="text-muted-foreground text-sm">
						Showing {offset + 1} to {Math.min(offset + PAGE_SIZE, data.total)}{" "}
						of {numberFormatter.format(data.total)}
					</p>
					<div className="flex items-center gap-2">
						<Button
							variant="outline"
							size="sm"
							className={page <= 1 ? "pointer-events-none opacity-50" : ""}
							render={
								<Link
									prefetch={true}
									href={buildHref({
										page: page - 1,
										search,
										sortBy,
										sortOrder,
									})}
								/>
							}
						>
							<ChevronLeft className="h-4 w-4" />
							Previous
						</Button>
						<span className="text-muted-foreground text-sm">
							Page {page} of {totalPages}
						</span>
						<Button
							variant="outline"
							size="sm"
							className={
								page >= totalPages ? "pointer-events-none opacity-50" : ""
							}
							render={
								<Link
									prefetch={true}
									href={buildHref({
										page: page + 1,
										search,
										sortBy,
										sortOrder,
									})}
								/>
							}
						>
							Next
							<ChevronRight className="h-4 w-4" />
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}
