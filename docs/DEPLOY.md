# Put the full app online

About 20 minutes. You need three free accounts. At the time of writing (December 2026) none of the plans below costs anything, and as long as you add no payment card, going over a free limit stops the service instead of costing money. If a sign-up page asks for a card, stop and decide whether you want that.

| Part | Service | What it does | Free limit |
|---|---|---|---|
| Models | [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/) | writes answers, and turns code into vectors | 10,000 "neurons" a day |
| Database | [Neon](https://neon.com/docs/introduction/plans) | keeps projects, code, vectors and the queue | 1 GB, sleeps after 5 idle minutes |
| App | [Render](https://render.com/docs/free) | runs this repo | 512 MB of memory, sleeps after 15 idle minutes, about a minute to wake |

Keep the three secret values below in your password manager. Paste them only into Render. Never put them in this repo or in a chat.

## 1. Cloudflare: the models

1. Sign up at [dash.cloudflare.com](https://dash.cloudflare.com).
2. Open **Workers AI**, then **Use REST API**.
3. Choose **Create a Workers AI API Token**, then **Create API Token**, and copy it. This is `AI_KEY`.
4. Copy the **Account ID** on the same page and put it into this address. The result is `AI_URL`:
   `https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1`

## 2. Neon: the database

1. Sign up at [neon.com](https://neon.com) and create a project. Pick the region **AWS Asia Pacific (Singapore)**, next to the app.
2. Press **Connect**, turn **Connection pooling** off, and copy the address that starts with `postgresql://`. This is `DATABASE_URL`.

The app creates its own tables.

## 3. Render: the app

1. Sign up at [render.com](https://render.com) with GitHub, and give it access to this repo only.
2. Choose **New**, then **Blueprint**, and pick this repo. Render reads [`render.yaml`](../render.yaml).
3. Paste `AI_URL`, `AI_KEY` and `DATABASE_URL` when it asks. Check that the plan says **Free**, then apply.

After the build, the app is at an address ending in `.onrender.com`. Every push to `main` deploys again.

## 4. Vercel: the page (optional)

The app works at its Render address. But while Render's server sleeps, nothing can be shown there. So the page is also served by [Vercel](https://vercel.com), which never sleeps, and [`vercel.json`](../vercel.json) passes everything under `/api` on to Render. To set it up, put your Render address into `vercel.json` and import this repo in Vercel. Then make up a long random value and save it as `PROXY_SECRET` in both Vercel and Render. It lets the app believe the visitor addresses Vercel reports; without it, everybody who comes through Vercel shares the limits of a few addresses. Then share the Vercel address. The two addresses do not share projects, because each has its own cookie.

## Check it

1. Open the address, add `pallets/itsdangerous`, and wait for its map.
2. Ask a question in Quick mode, then one in Agent mode.
3. Open the address in a private window. Your project must **not** be there.

If something fails, open **Logs** in Render. "AI service: 401" means `AI_KEY` or `AI_URL` is wrong.

## What is different online

- **Private projects.** Each browser gets a secret id in a cookie. Clearing cookies loses access to its projects. There are no accounts.
- **Daily limits.** 25 questions per visitor, 50 per network address and 100 in total, where an agent answer counts as 3 and a repeated question as 0. Opening a new project uses 2, for its summary. 5 projects per visitor, 10 per network address and 30 in total. They are in [`app/config.py`](../app/config.py).
- **Smaller projects.** Up to 1,000 text files, 3 MB of text and 5,000 pieces.
- **Old projects go away** after 7 days without a visit, or sooner if the database is nearly full.
- **Code leaves the computer.** It is stored at Neon and sent to Cloudflare, which says it [does not train on it](https://developers.cloudflare.com/workers-ai/platform/data-usage/). The page tells visitors this.
- **Other answers.** The model that writes them is a different one, so the scores in the README are not about the online version.

Any service that speaks the OpenAI format works: change `AI_URL`, `AI_KEY`, `CHAT_MODEL` and `EMBED_MODEL`. The embedding model must give 1,024 numbers.
