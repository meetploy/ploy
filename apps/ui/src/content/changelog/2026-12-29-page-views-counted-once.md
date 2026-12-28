---
id: "12"
slug: "page-views-counted-once"
date: "2026-12-29"
title: "Page Views Are Counted Once"
summary: "When a Next.js or Nuxt app reads one of its own files to answer a page view, Ploy no longer counts that as a second request. Your request numbers and the usage for them go down, although your traffic is the same."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

A Next.js or Nuxt app often reads one of its own files while it answers a page view. Until now Ploy recorded that as a request of its own, sometimes as an extra 404. **Ploy no longer counts these reads as requests.**

## What changes in your numbers

From the day of this release, projects with such an app show fewer requests, although their traffic is the same. The average response time and the bandwidth no longer include the second entry, and the request logs no longer show an extra line for them. You are charged for fewer requests. The price of a request stays the same, and earlier numbers are not changed.

---

**[Request logs →](https://docs.meetploy.com/platform/request-logs)** | **[Pricing →](https://meetploy.com/pricing)**
