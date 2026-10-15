---
id: "11"
slug: "deploy-to-ploy-button"
date: "2026-08-18"
title: "Deploy to Ploy Button"
summary: "Add a Deploy to Ploy button to any public GitHub template. Users sign in, get their own copy of the repository, enter the secrets your template needs, and start the first deployment in one guided flow."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

Getting someone from your README to a running copy of your template took a list of steps: fork or clone, create a project, connect the repository, find the right environment variables. The **Deploy to Ploy button** turns that into one link.

## Add the button

Point the link at your public GitHub template, URL-encoded:

```md
[![Deploy to Ploy](https://meetploy.com/button.svg)](https://meetploy.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Facme%2Fmy-template)
```

The repository must be public, marked as a template on GitHub, and contain at least one valid `ploy.yaml`. If it has several, the user picks which one to deploy.

## Customize the link

| Parameter         | Description                                                  |
| ----------------- | ------------------------------------------------------------ |
| `repository-url`  | Required. Public GitHub template repository URL              |
| `repository-name` | Default name for the new repository                          |
| `project-name`    | Default name for the Ploy project                            |
| `ploy-config`     | Path to the `ploy.yaml` to use when the template has several |
| `env`             | Comma-separated environment variable names, up to 20         |
| `envDescription`  | Instructions shown above the secret fields                   |
| `envLink`         | HTTPS link to instructions for finding the secret values     |

**Only put variable names in the link, never values.** Ploy asks for the values after the repository is connected and stores them as secret project variables before the first build.

## What users see

1. They sign in with GitHub and choose an organization, repository name, project name, and visibility. New repositories are private by default.
2. Ploy creates the repository in their GitHub account and, if needed, opens GitHub so they can grant the Ploy GitHub App access.
3. They enter any secrets the template declares and start the first deployment.

If the repository was created, the flow can be resumed later.

---

**[Deploy to Ploy docs →](https://docs.meetploy.com/platform/deploy-to-ploy)** | **[Get started →](https://meetploy.com/signup)**
