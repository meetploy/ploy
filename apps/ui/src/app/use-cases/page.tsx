import {
	GuideHubPage,
	guideHubMetadata,
} from "@/components/marketing/guide-page";

export const metadata = guideHubMetadata("use-cases");

export default function UseCasesHubPage() {
	return <GuideHubPage section="use-cases" />;
}
