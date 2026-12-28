import {
	guideMetadata,
	GuidePage,
	guideStaticParams,
} from "@/components/marketing/guide-page";

interface LearnPageProps {
	params: Promise<{ slug: string }>;
}

export function generateStaticParams() {
	return guideStaticParams("learn");
}

export async function generateMetadata({ params }: LearnPageProps) {
	return await guideMetadata("learn", (await params).slug);
}

export default async function LearnPage({ params }: LearnPageProps) {
	return <GuidePage section="learn" slug={(await params).slug} />;
}
