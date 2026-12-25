import { createHash } from "node:crypto";

// `next.config.mjs` puts the text of skills/ploy/SKILL.md in here at build time.
const SKILLS = { ploy: process.env.PLOY_SKILL };

/**
 * Files under /.well-known/agent-skills/, the address where agents and
 * `npx skills add https://docs.meetploy.com` look for a site's skills.
 */
export function agentSkillFiles(): Map<string, string> {
	const skills = Object.entries(SKILLS).map(([name, content = ""]) => {
		const description = /^description: (.+)$/m.exec(content)?.[1];
		if (!description) {
			throw new Error(`Skill ${name} has no description`);
		}
		return { name, content, description };
	});
	const index = {
		$schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
		skills: skills.map(({ name, description, content }) => ({
			name,
			type: "skill-md",
			description,
			url: `/.well-known/agent-skills/${name}/SKILL.md`,
			digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
		})),
	};

	return new Map([
		["index.json", `${JSON.stringify(index, null, 2)}\n`],
		...skills.map(
			({ name, content }) => [`${name}/SKILL.md`, content] as const,
		),
	]);
}
