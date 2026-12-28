"use client";

import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Eye, Loader2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { describePreviewNotice } from "@/lib/preview-notice";

import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
} from "@meetploy/storybook";

import type { PreviewNotice as Notice } from "@/lib/preview-notice";

interface PreviewNoticeProps {
	orgId: string;
	projectId: string;
	/** Server-rendered, so the page does not move once the query resolves. */
	initialNotice: Notice | null;
}

function errorDetail(error: unknown): string {
	return error &&
		typeof error === "object" &&
		"message" in error &&
		typeof error.message === "string" &&
		error.message
		? ` (${error.message})`
		: "";
}

/**
 * Tells owners and admins what the public previews of a project can reach, and
 * makes them private in one click. The server decides who sees it.
 */
export function PreviewNotice({
	orgId,
	projectId,
	initialNotice,
}: PreviewNoticeProps) {
	const api = useApi();
	const config = useAppConfig();
	const queryClient = useQueryClient();
	const containerRef = useRef<HTMLDivElement>(null);
	const [outcome, setOutcome] = useState<
		"dismissed" | "none" | "previews" | "all" | null
	>(null);
	const [error, setError] = useState<string | null>(null);

	const params = { params: { path: { id: projectId } } };
	const { data } = api.useQuery(
		"get",
		"/projects/{id}/preview-notice",
		params,
		{ initialData: { notice: initialNotice } },
	);
	const makePrivate = api.useMutation(
		"post",
		"/projects/{id}/preview-notice/make-private",
	);
	const dismiss = api.useMutation(
		"post",
		"/projects/{id}/preview-notice/dismiss",
	);
	const isPending = makePrivate.isPending || dismiss.isPending;

	// The button that had the focus is gone, so the result takes it over.
	useEffect(() => {
		if (outcome) {
			containerRef.current?.focus();
		}
	}, [outcome]);

	const hideNotice = () => {
		queryClient.setQueryData(
			api.queryOptions("get", "/projects/{id}/preview-notice", params).queryKey,
			{ notice: null },
		);
	};

	const handleMakePrivate = async () => {
		setError(null);
		try {
			const { deploymentProtection } = await makePrivate.mutateAsync(params);
			setOutcome(deploymentProtection);
			hideNotice();
		} catch (cause) {
			setError(
				`Previews could not be made private${errorDetail(cause)}. Please try again.`,
			);
		}
	};

	const handleDismiss = async () => {
		setError(null);
		try {
			await dismiss.mutateAsync(params);
			setOutcome("dismissed");
			hideNotice();
		} catch (cause) {
			setError(
				`This notice could not be dismissed${errorDetail(cause)}. Please try again.`,
			);
		}
	};

	if (outcome === "dismissed") {
		return (
			<div ref={containerRef} tabIndex={-1} role="status" className="sr-only">
				Notice dismissed
			</div>
		);
	}

	if (outcome) {
		return (
			<div ref={containerRef} tabIndex={-1} className="outline-none">
				<Alert role="status">
					<CheckCircle2 className="text-green-600 dark:text-green-400" />
					<AlertTitle>
						{outcome === "all"
							? "This project is private"
							: "Previews are private"}
					</AlertTitle>
					<AlertDescription>
						{outcome === "all"
							? "Someone made the whole project private in the meantime, so its setting was left as it is. "
							: "Branch and commit URLs now ask for a Ploy sign-in. It can take about 30 seconds until every address does. "}
						You can change this at any time in the{" "}
						<Link
							href={`/dashboard/${orgId}/${projectId}/settings/preferences#deployment-protection`}
						>
							project preferences
						</Link>
						.
					</AlertDescription>
				</Alert>
			</div>
		);
	}

	const notice = data?.notice;
	if (!notice) {
		return null;
	}
	const { title, description, consequences } = describePreviewNotice(notice);

	return (
		<Alert role="region" aria-labelledby="preview-notice-title">
			<Eye />
			<AlertTitle id="preview-notice-title">{title}</AlertTitle>
			<AlertDescription className="space-y-3">
				<p>{description}</p>
				<div>
					<p className="text-foreground font-medium">
						When you make previews private:
					</p>
					<ul className="mt-1 list-disc space-y-1 pl-5">
						{consequences.map((consequence) => (
							<li key={consequence}>{consequence}</li>
						))}
					</ul>
				</div>
				{error && (
					<p role="alert" className="text-destructive">
						{error}
					</p>
				)}
				<div className="flex flex-wrap items-center gap-2 pt-1">
					<Button
						size="sm"
						onClick={() => void handleMakePrivate()}
						disabled={isPending}
						focusableWhenDisabled
					>
						{makePrivate.isPending && <Loader2 className="animate-spin" />}
						Make previews private
					</Button>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => void handleDismiss()}
						disabled={isPending}
						focusableWhenDisabled
					>
						Dismiss
					</Button>
					<Button
						size="sm"
						variant="link"
						className="text-foreground"
						render={
							<a
								href={`${config.docsUrl}/platform/deployment-protection`}
								target="_blank"
								rel="noopener noreferrer"
							/>
						}
					>
						Learn more
					</Button>
				</div>
			</AlertDescription>
		</Alert>
	);
}
