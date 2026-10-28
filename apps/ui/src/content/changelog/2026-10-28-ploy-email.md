---
id: "4"
slug: "ploy-email"
date: "2026-10-28"
title: "Email for Your Apps and Ploy Auth"
summary: "Organizations can now send email through Ploy, from a ploy.email address they get by default or from their own domain. Ploy Auth uses it for email verification, sign-in links, password resets and password change notices, configured per project from the dashboard."
image:
  src: "/changelog/ploy-email.png"
  alt: "The Email page in the Ploy dashboard, showing an organization's ploy.email domain and a custom sending domain with its DNS records"
  width: 1440
  height: 1023
---

Ploy Auth could sign users in, but it couldn't email them: there was no way to verify an address, send a reset link, or sign in without a password. Getting there meant signing up for an email provider, verifying a domain and wiring its API into your app. **Ploy Email** now handles that for every organization, and Ploy Auth sends its emails through it.

## Enable email for your organization

Open **Dashboard → Email** and tell us what your projects will send. Every organization is reviewed by hand before it can send, which keeps deliverability high for everyone on the platform. Once approved:

- Your organization gets its own sending domain, `<name>.ploy.email`. It works immediately, with no DNS setup.
- You can add your own domain, such as `mail.example.com`. The dashboard lists the DNS records to add and checks each one. If the domain is on Ploy DNS, Ploy adds the records for you.
- Each project can send a set number of emails per day. Contact support to raise it.

Bounced addresses and spam complaints are suppressed automatically, and sending is paused for an organization whose bounce or complaint rate climbs too high.

## Auth emails, configured per project

**Dashboard → Auth** now has an Emails section and a new sign-in method:

| Setting                    | What it does                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------- |
| Magic link                 | Emails a one-time sign-in link; creates the account on first use when sign-ups are open |
| Require email verification | Password users must open the link in their verification email before they can sign in   |
| Send from                  | Your `ploy.email` domain or any verified custom domain                                  |
| Address and display name   | The From address, e.g. `Acme <hello@mail.example.com>`                                  |

Users can also reset a forgotten password by email, and change or set a password from their profile. Every change sends a notice to the account's address.

The hosted pages and `@meetploy/auth-react` support all of it: `SignInForm` gets an "Email me a sign-in link" mode, `UserProfile` gets a Password section, and the client adds `sendMagicLink()`, `requestPasswordReset()`, `resetPassword()`, `changePassword()` and `resendVerification()`.

## Test it locally

Under `ploy dev` nothing is sent. Every auth email lands in the **Emails** inbox of the local dashboard, and the link is printed in your terminal, so you can click through verification and sign-in links without a real mailbox.

Ploy Email is available on every plan once your organization is approved. Self-hosted instances can send through their own SMTP server.

---

**[Ploy Email docs →](https://docs.meetploy.com/email)** | **[Auth emails docs →](https://docs.meetploy.com/auth/emails)**
