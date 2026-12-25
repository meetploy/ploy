import {
	GuideHubPage,
	guideHubMetadata,
} from "@/components/marketing/guide-page";

export const metadata = guideHubMetadata("learn");

export default function LearnHubPage() {
	return <GuideHubPage section="learn" />;
}
