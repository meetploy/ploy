---
id: "4"
slug: "managed-dns"
date: "2026-01-13"
title: "Organization Domains and Managed DNS"
summary: "Add a domain once to your organization and choose how its DNS is handled: let Ploy be the authoritative nameserver and edit records in the dashboard, or keep your current DNS provider and point records at Ploy. Available on the Pro and Enterprise plans."
image:
  src: "/opengraph.png"
  alt: "Ploy logo on a dark background"
  width: 2400
  height: 1260
---

Running an app on Ploy used to mean managing its domain somewhere else: DNS records at one provider, the app at another, and a verification dance in between. **Organization domains** put the domain and its DNS records in the Ploy dashboard, next to the projects they serve.

## Two ways to connect a domain

Add a domain under **Domains** in your organization, then pick a mode:

| Mode              | What you do                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Ploy-managed DNS  | Update the NS records at your registrar to the two nameservers Ploy assigns to your organization. Ploy becomes the authoritative nameserver. |
| Your DNS provider | Keep your current provider. Verify the domain with a TXT record and add CNAME records to route traffic to Ploy.                              |

Once the records are in place, click verify in the dashboard. Ploy checks the nameservers or the TXT record and marks the domain as verified.

## Edit records in the dashboard

With Ploy-managed DNS, every domain gets a **DNS** page where you create, edit, and delete records. Supported record types:

- `A` and `AAAA`
- `CNAME`
- `TXT`
- `MX`
- `NS`
- `SRV`
- `CAA`

Mail, verification records for other services, and your Ploy projects can all live on the same zone.

Organization domains are available on the **Pro** and **Enterprise** plans.

---

**[Compare plans →](https://meetploy.com/#pricing)** | **[Get started →](https://meetploy.com/signup)**
