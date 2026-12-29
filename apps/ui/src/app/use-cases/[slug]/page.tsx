import {
	guideMetadata,
	GuidePage,
	guideStaticParams,
} from "@/components/marketing/guide-page";

interface UseCasesPageProps {
	params: Promise<{ slug: string }>;
}

export function generateStaticParams() {
	return guideStaticParams("use-cases");
}

export async function generateMetadata({ params }: UseCasesPageProps) {
	return await guideMetadata("use-cases", (await params).slug);
}

export default async function UseCasesPage({ params }: UseCasesPageProps) {
	return <GuidePage section="use-cases" slug={(await params).slug} />;
}
