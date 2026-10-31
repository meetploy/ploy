import { ProjectEmailClient } from "@/app/dashboard/[orgId]/email/email-client";

export default async function ProjectEmailPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;
	return <ProjectEmailClient orgId={orgId} projectId={projectId} />;
}
