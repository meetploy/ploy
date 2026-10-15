---
id: "5"
slug: "analytics"
date: "2026-01-16"
title: "Project and Organization Analytics"
summary: "Every project now has an Analytics page with requests, unique visitors, pageviews, errors, bandwidth, and top paths over the last 6 hours to 30 days. An organization-wide view adds the same numbers up across all your projects."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

Knowing whether a deployment is getting traffic, or started throwing errors, used to mean adding a third-party analytics script or digging through logs. **Analytics** is now built into the dashboard for every project, with no script to add and no code changes.

## What you see

| Metric          | How it is counted                                                           |
| --------------- | --------------------------------------------------------------------------- |
| Total requests  | Every request served by the project                                         |
| Unique visitors | Distinct visitors, identified by a salted hash of IP address and user agent |
| Pageviews       | Successful HTML responses to browsers, with bots and crawlers excluded      |
| Errors          | `5xx` responses plus errors logged by your code                             |
| Bandwidth       | Data transferred                                                            |

Each metric has a summary card and a chart over time, and a **Top paths** list shows which routes get the most traffic.

## Pick a time range

Switch between the last **6 hours**, **24 hours**, **7 days**, and **30 days**.

## Across your organization

The organization **Analytics** page shows the same metrics summed across every project in the organization, so you can see total traffic and errors at a glance.

---

**[Get started →](https://meetploy.com/signup)** | **[Compare plans →](https://meetploy.com/#pricing)**
