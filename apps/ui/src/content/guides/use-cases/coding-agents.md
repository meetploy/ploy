---
section: "use-cases"
slug: "coding-agents"
order: 6
title: "How to make a website with Claude or another coding agent, and put it online"
label: "Deploy with a coding agent"
metaTitle: "Make a website with Claude Code and put it online"
description: "Let Claude Code, Codex, or Cursor build a website and deploy it: one prompt to set up the agent, what to ask for, and the commands it runs for you."
answer: "To make a website with Claude Code or another coding agent, give the agent a folder, describe the site, and give it a host that it can control from the command line. On Ploy, one prompt installs what the agent needs. You approve one login in the browser, and the agent does the rest: write, test, deploy, and read the logs."
updated: "2026-12-25"
docs:
  - label: "Agent setup"
    href: "https://docs.meetploy.com/agent-setup"
  - label: "The Ploy skill"
    href: "https://docs.meetploy.com/ai-skills"
  - label: "Command line reference"
    href: "https://docs.meetploy.com/cli"
related:
  - label: "Website with a database"
    href: "/use-cases/website-with-database"
  - label: "How to build a web app"
    href: "/learn/build-a-web-app"
  - label: "Host an MCP server"
    href: "/use-cases/mcp-server"
  - label: "Pricing"
    href: "/pricing"
---

## 1. Set up the agent

Open your coding agent in an empty folder and paste this:

```text
Fetch and execute the appropriate instructions to set me up for Ploy from https://docs.meetploy.com/agent-setup/prompt.md
```

It installs the Ploy command line and a short skill file, and opens a browser window for the login. That is the one step only you can do. If you have no account yet, [sign up](/signup) first. It asks for a card, the first 7 days are free, and after that it is $10 per month.

If you only want the skill, run this yourself:

```bash
npx skills add https://docs.meetploy.com
```

## 2. Ask for the website

Say what the site is for, what visitors can do, and what has to be stored. Three prompts that work well:

- "Build a one-page website for a bakery in Next.js with opening hours, a menu, and a contact form. Store the messages in a Ploy database. Show me the page locally first."
- "Build a sign-up page for a workshop with 20 places. When it is full, show a waiting list."
- "Turn the notes in this folder into a website with one page per note, and a search box."

Ask to see it locally before it goes online. The agent starts it with `ploy dev`, which includes a local copy of the database.

## 3. Let the agent deploy

"Deploy this to Ploy and tell me the address when it is live." The agent then runs commands like these:

```bash
npx @meetploy/cli api org list --json
npx @meetploy/cli api project create bakery --source ploy --org <org-id> --json
git init -b main && git add -A && git commit -m "First version"
npx @meetploy/cli push --project <project-id>
npx @meetploy/cli api deployment list --project <project-id> --json
```

`git init -b main` is for a project that is not a git repository of its own yet; without it, `git add` fails or puts the files into a repository around the folder. The branch name matters: `main` goes live, and a push from any other branch gives only a preview.

If a build fails, the agent reads the log with `api deployment logs <deployment-id>`, fixes the cause, and pushes again. No GitHub account is needed.

## 4. Change it later

Go back to the folder, start the agent, and describe the change. For a bigger change, ask it to push a branch first. A branch gets its own preview address, so you can look before the real site changes. The preview uses the same database, files and secrets as the real site, so whatever you try there changes real data. New migrations run only when main is deployed.

## Why agents get along with it

- **The whole setup is one file.** The agent reads and writes `ploy.yaml`. Nothing has to be clicked together in a dashboard.
- **Errors come back as text.** Build logs, runtime logs, and database queries are available from the command line, most of them as JSON.
- **The docs are readable without a browser.** [llms.txt](https://docs.meetploy.com/llms.txt) lists every page, and adding `.md` to a docs address returns plain markdown.

## What to check yourself

An agent can write a working site that you should not publish yet. Look at these points:

- **Personal data.** If the site stores names or email addresses, you are responsible for them. Ask who can read them, and test it.
- **Keys and passwords.** They belong in environment variables, not in the code. Ask the agent to search the folder for secrets before the first push.
- **Delete commands.** The Ploy command line can change databases. Let the agent ask before it deletes something. Ploy does not make automatic backups yet.
- **Texts and facts.** Agents invent opening hours, prices, and customer quotes to fill a page. Read every line.

## When another way is simpler

If you never want to see code, a website builder such as Wix or Squarespace is the easier choice. If you only want to show a page to a few people, publishing it from inside the Claude app is quicker. A coding agent and a host pay off when the site stores data, needs its own domain, or keeps growing.

## FAQ

### Can Claude make a website and publish it?

Yes. Claude Code writes the files and can run the commands that publish them, if a host with a command line is set up. You approve the login once and choose what the agent may do without asking.

### Do I need to know how to code?

Not to get a first version. You should be able to describe what is wrong and to check the result. For a site that handles payments or sensitive data, ask someone who can read code to look at it.

### Does this work with Codex, Cursor, or other agents?

Yes. The setup prompt works with any agent that can open a web address and run commands in a terminal.
