import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const SKILL_NAMES = ["ploy"];

async function readSkill(name: string) {
	const content = await readFile(
		join(process.cwd(), "skills", name, "SKILL.md"),
		"utf8",
	);
	const description = /^description: (.+)$/m.exec(content)?.[1];
	if (!description) {
		throw new Error(`Skill ${name} has no description`);
	}
	return { name, content, description };
}

/**
 * Files under /.well-known/agent-skills/, the address where agents and
 * `npx skills add https://docs.meetploy.com` look for a site's skills. They are read at
 * build time only.
 */
export async function agentSkillFiles(): Promise<Map<string, string>> {
	const skills = await Promise.all(SKILL_NAMES.map(readSkill));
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
