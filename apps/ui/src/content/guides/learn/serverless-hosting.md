---
section: "learn"
slug: "serverless-hosting"
order: 4
title: "What is serverless hosting, and when is it worth it?"
label: "Serverless hosting"
metaTitle: "Serverless hosting explained: costs and limits"
description: "Serverless hosting runs your code only when a request arrives. How it works, what it costs next to a small server, its limits, and how to try it."
answer: "Serverless hosting runs your code only when something happens: a request, a message, or a schedule. You upload the code, and the provider starts it, runs more copies when traffic grows, and stops it when nobody comes. It suits websites, APIs, and jobs with uneven traffic. It does not suit programs that must run all the time."
updated: "2026-12-25"
docs:
  - label: "Workers on Ploy"
    href: "https://docs.meetploy.com/workers"
  - label: "ploy.yaml reference"
    href: "https://docs.meetploy.com/platform/configuration"
related:
  - label: "Backend hosting"
    href: "/use-cases/backend-hosting"
  - label: "What is a serverless database?"
    href: "/learn/serverless-database"
  - label: "Next.js hosting"
    href: "/deploy/nextjs"
  - label: "Workers on Ploy"
    href: "/features/workers"
---

## How it works

A serverless app is a function that gets a request and returns a response:

```ts
export default {
  async fetch(request: Request) {
    const name = new URL(request.url).searchParams.get("name") ?? "world";
    return new Response(`Hello, ${name}!`);
  },
};
```

There is no port to listen on and no process to keep alive. The provider calls `fetch` for every request. Files, databases, and queues are separate services, because the function forgets everything when it stops.

You can run this function on your machine with Ploy's template:

```bash
npx @meetploy/cli init hello
cd hello
npm install
npm run dev
```

It answers on `http://localhost:8787`. The code is in `src/index.ts`.

## Serverless or a server?

|                             | Serverless                                         | Server or container                |
| --------------------------- | -------------------------------------------------- | ---------------------------------- |
| Costs without traffic       | None, or a flat plan price                         | The full price of the machine      |
| Traffic peaks               | More copies start by themselves                    | You add machines or set up scaling |
| First request after a pause | Slower, because the code has to load               | Same speed as always               |
| Long work                   | Limited time per call, so use queues and workflows | As long as you like                |
| Languages                   | Depends on the provider                            | Any                                |
| Your work                   | Code                                               | Code, updates, and monitoring      |

## What serverless hosting costs

| Provider                                                                          | Smallest paid plan | How it is billed                                                                |
| --------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------- |
| [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/pricing/) | $5 per month       | 10 million requests included, then by requests and CPU time                     |
| [Netlify Personal](https://www.netlify.com/pricing/)                              | $9 per month       | 1,000 credits included, used up by traffic, compute, and deploys                |
| [Ploy Pro](/pricing)                                                              | $10 per month      | Flat price per organization, no meter on requests. CPU time per call is limited |
| [Vercel Pro](https://vercel.com/pricing)                                          | $20 per month      | $20 of usage included, then by use, plus $20 for each extra developer           |

Read from the providers' pages on December 25, 2026. Cloudflare, Netlify, and Vercel also have free plans. Vercel's is for personal, non-commercial use. On Ploy, a new account starts with 7 free days of Pro and a card.

A small server from a hosting company costs about as much as these plans. The difference is the work: with a server, you install updates, renew certificates, and restart things at night.

## Limits you will notice

These are the limits per call on Ploy. Other providers have similar ones with other numbers:

|                            | Free       | Pro        |
| -------------------------- | ---------- | ---------- |
| CPU time per request       | 1 second   | 30 seconds |
| CPU time per queue message | 5 seconds  | 30 seconds |
| CPU time per scheduled run | 10 seconds | 5 minutes  |
| Size of the server code    | 63 MiB     | 63 MiB     |

Only computing counts. Waiting for a database, another API, or a model does not.

Three more things to know about Ploy: apps run in one region in the central United States, only TypeScript and JavaScript are supported, and Docker images are not.

## When you should not use it

- You have an app that listens on a port and works. Move it to a container host, not to functions.
- You need one process with memory shared by all users, for example a game server.
- Your traffic is high and even all day. Then a fixed machine is cheaper.
- You need Python, Go, PHP, or your own GPU.

## FAQ

### Is serverless hosting cheaper than a VPS?

For small and uneven traffic it costs about the same or less, and it saves you the work of running a server. For constant high traffic, a VPS is usually cheaper.

### Can I host a full website on a serverless platform?

Yes. Static files, server-rendered pages, an API, and a database can run together. Next.js and React apps are common examples.

### What is a cold start?

The extra time of the first request after a pause, when the provider has to load your code. Small functions load faster than large ones, so keep the server code small.
