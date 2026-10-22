import { redirect } from "next/navigation";

interface Props {
	searchParams: Promise<{ state?: string }>;
}

export default async function GitHubSetupReturnPage({ searchParams }: Props) {
	const { state } = await searchParams;
	redirect(
		state ? `/new/clone?attempt=${encodeURIComponent(state)}` : "/new/clone",
	);
}
