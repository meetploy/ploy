import {
	GuideHubPage,
	guideHubMetadata,
} from "@/components/marketing/guide-page";

export const metadata = guideHubMetadata("deploy");

export default function DeployHubPage() {
	return <GuideHubPage section="deploy" />;
}
