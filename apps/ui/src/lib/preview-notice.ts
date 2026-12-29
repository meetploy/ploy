import type { paths } from "@/lib/api/v1";

export type PreviewNotice = NonNullable<
	paths["/projects/{id}/preview-notice"]["get"]["responses"]["200"]["content"]["application/json"]["notice"]
>;

const REACH_LABELS: Record<PreviewNotice["reaches"][number], string> = {
	database: "database",
	databases: "databases",
	files: "files",
	state: "state",
	cache: "cache",
	auth: "sign-in data",
	secrets: "secrets",
	environment: "environment variables",
};

const listFormat = new Intl.ListFormat("en-GB", { type: "conjunction" });

export function describePreviewNotice(notice: PreviewNotice): {
	title: string;
	description: string;
	consequences: string[];
} {
	const reaches = notice.reaches.length
		? listFormat.format(notice.reaches.map((reach) => REACH_LABELS[reach]))
		: null;

	const texts = notice.hasPreviews
		? {
				title: "This project's previews are public",
				description: `Anyone with the link can open this project's previews. ${
					reaches
						? `Previews run unreviewed code with this project's production ${reaches}.`
						: "Previews show work that nobody has reviewed yet."
				}`,
			}
		: {
				title: "Older versions of this project are public",
				description: `This project has no previews, but every version you deploy has its own commit URL. Anyone with the link can open it, also after a newer version has replaced it. Ploy treats these URLs as previews.${
					reaches
						? ` Older versions run with this project's production ${reaches}.`
						: ""
				}`,
			};

	return {
		...texts,
		consequences: [
			"Preview links you shared with people outside this organization stop working. Members open them after signing in to Ploy.",
			"Automatic tests, webhooks and other programs that call preview addresses get a 401 error.",
			notice.hasCustomDomain
				? "The live site and its domains stay public."
				: "The live site stays public. If it uses PLOY_URL, deploy it again afterwards: until then PLOY_URL can still be its branch address.",
		],
	};
}
