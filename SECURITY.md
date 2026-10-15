# Security Policy

Ploy runs other people's code and stores their environment variables, databases, and traffic, so we take security reports seriously.

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Email **[contact@meetploy.com](mailto:contact@meetploy.com)** with the subject line `Security report` and include:

- A description of the issue and its impact
- Steps to reproduce, or a proof of concept
- The affected component (for example the hosted platform at meetploy.com, a self-hosted release, the CLI, or an npm package) and version or commit
- Any suggested mitigation

We will acknowledge your report, keep you informed as we investigate, and credit you in the fix if you would like. Please give us a reasonable amount of time to release a fix before disclosing the issue publicly.

When testing, only use accounts, projects, and data that you own. Do not access or modify other users' data, degrade the service for others, or run automated scans against the hosted platform at a volume that affects other users.

## Supported versions

Security fixes are made on the `main` branch and shipped in the latest release. Only the latest release of self-hosted Ploy and the latest versions of the `@meetploy/*` npm packages are supported; please upgrade before reporting an issue that may already be fixed.

| Version        | Supported |
| -------------- | --------- |
| Latest release | Yes       |
| Older releases | No        |
