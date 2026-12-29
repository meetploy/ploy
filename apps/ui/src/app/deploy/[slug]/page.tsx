import {
	guideMetadata,
	GuidePage,
	guideStaticParams,
} from "@/components/marketing/guide-page";

interface DeployPageProps {
	params: Promise<{ slug: string }>;
}

export function generateStaticParams() {
	return guideStaticParams("deploy");
}

export async function generateMetadata({ params }: DeployPageProps) {
	return await guideMetadata("deploy", (await params).slug);
}

export default async function DeployPage({ params }: DeployPageProps) {
	return <GuidePage section="deploy" slug={(await params).slug} />;
}
