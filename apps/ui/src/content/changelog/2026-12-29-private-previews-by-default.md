---
id: "13"
slug: "private-previews-by-default"
date: "2026-12-29"
title: "New Projects Start with Private Previews"
summary: "Branch and commit URLs of new projects now open only for signed-in members of your organization. The live site stays public. Existing projects keep their setting and can switch with one click."
image:
  src: "/changelog/private-previews-by-default.png"
  alt: "A Ploy project dashboard with a notice that its previews are public and a button to make them private"
  width: 1440
  height: 900
---

A preview runs code that may not have been reviewed yet, and it runs with your project's production secrets, databases, files and sign-in data. Until now, anyone with the link could open it. New projects now start with **Private previews**.

## What changes for new projects

| URL                                           | Who can open it                                |
| --------------------------------------------- | ---------------------------------------------- |
| Production URL and custom domains             | Everyone                                       |
| Branch URLs, such as `my-app---feature`       | Members of your organization, after signing in |
| Commit URLs, such as `my-app--abc1234`        | Members of your organization, after signing in |
| Service bindings, crons, queues and workflows | Not affected, they never ask for a sign-in     |

It does not matter how you create the project: in the dashboard, from a GitHub or Vercel import, with a Deploy button, through the API, or with the CLI. The GitHub comment on a pull request and the CLI now say when a preview is private.

## Existing projects keep their setting

Nothing changes for a project you already have. If its previews are public, owners and admins see a notice on the project's dashboard. It names what those previews can reach, says what stops working, and has a **Make previews private** button.

Before you click it, check two things. Preview links you shared outside your organization stop working, and automatic tests, webhooks and other programs that call a preview address get `401`.

A small change applies if you already use private previews: without a custom domain, `PLOY_URL` on the live site is now its production URL. It was the branch URL, which asks visitors for a sign-in.

## How to switch

Owners and admins choose under **Project → Settings → Preferences → Deployment Protection**:

- **Private previews**: the live site is public, previews need a sign-in. The new default.
- **Public**: every URL is open to anyone who has the link, as before.
- **Private**: every URL needs a sign-in, the live site too.

All three settings are available on every plan.

## If you host Ploy yourself

The new default applies to your server too, and this release fixes the sign-in for private previews in the Docker images. Update your Compose file along with the images, and check `UI_URL` and `PUBLIC_PROTOCOL` as described in the [self-hosting guide](https://docs.meetploy.com/self-host#private-previews).

---

**[Deployment protection docs →](https://docs.meetploy.com/platform/deployment-protection)** | **[Start a project →](https://meetploy.com/dashboard)**
