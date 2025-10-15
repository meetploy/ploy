import { redirect } from "next/navigation";

interface OrgPageProps {
	params: Promise<{ orgId: string }>;
}

export default async function OrgPage({ params }: OrgPageProps) {
	const { orgId } = await params;
	redirect(`/dashboard/${orgId}/overview`);
}
