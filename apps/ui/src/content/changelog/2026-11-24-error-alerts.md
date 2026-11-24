---
id: "5"
slug: "error-alerts"
date: "2026-11-24"
title: "Email Alerts for New Errors"
summary: "Ploy can now email you the first time your project throws an error it has not thrown before. Each error alerts once, new errors arrive together in one email, and a daily limit and ignore rules keep alerts quiet. In beta on every plan."
image:
  src: "/changelog/error-alerts.png"
  alt: "The Alerts tab of a project's Errors page, with email recipients, the daily limit, ignore rules and the list of detected errors"
  width: 1440
  height: 900
---

The Issues tab groups your project's errors by where they came from, but you still had to open it to find out that a deploy had broken something. **Error alerts** email you the first time a new error appears, and stay quiet after that.

## Only new errors, once

An error is new when no earlier error of the project had the same group: the same type thrown from the same place in your code, or the same message with ids and numbers masked when there is no stack trace. Errors the project already threw when you turn alerts on are recorded as known and never reported.

- Each error alerts once. The same error recurring a thousand times sends nothing more.
- A new error waits up to two minutes for others, so a deploy that breaks several things sends one email that lists them all.
- Alerts are checked from stored logs about once a minute, never while your requests run.

## Turn them on

Open a project's **Errors** page, choose **Alerts**, switch on **Alert on new errors** and save. Owners and admins can change the settings; every member can see them.

| Setting          | What it does                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| Email recipients | Organization members to email; the organization's owners when nobody is selected               |
| Daily limit      | Alert emails per UTC day, 1 to 10, default 5. Errors past the limit are listed but not emailed |
| Ignore rules     | Case-insensitive patterns on the message, stack trace or request path, with `*` and `?`        |

When the limit is reached, the last email of the day says so, and the next one says how many new errors were held back. Every detected error stays visible under **Detected errors**, with whether it was emailed, ignored or held back by the limit.

The same settings work from the CLI:

```bash
ploy api project error-alerts set <projectId> --enable --daily-limit 5 \
  --ignore 'message:ResizeObserver loop*'
ploy api project error-alerts test <projectId>
```

Error alerts are in beta, off by default, and available on every plan. Email is the first channel; others will follow. Self-hosted instances send alerts through their configured email provider.

---

**[Error alerts docs →](https://docs.meetploy.com/platform/error-alerts)** | **[Feature overview →](https://meetploy.com/features/error-alerts)**
