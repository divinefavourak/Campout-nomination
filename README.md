# Region 63 Campout Nomination

A small nomination site. Each person enters their name and email or phone number. They then nominate **2 Executives** and **2 Coordinators**. Admins log in at `/admin` to watch the results live.

![Nomination form](screenshots/nominate.png)

## Features

**Public page (`/`)**
- Mobile-friendly form: 2 names per category.
- Each person can submit only once. Duplicates are caught by their email or phone number. `0803…` and `+234803…` count as the same number.
- The form rejects picking the same person twice in one category.

**Admin dashboard (`/admin`)**, protected by a password
- Live ranking for each category. The top 2 are highlighted, and it refreshes every 30 seconds.
- Spellings of the same name that differ only in case, spacing or punctuation are merged ("john  doe" = "John Doe"). Other spellings are shown under each name.
- Total submissions, today's submissions and the time of the last one.
- A table of every submission, with search and a delete button for spam or duplicates.
- **Close / reopen** nominations with one click.
- **Export CSV** with every submission plus the final results. It opens in Excel or Google Sheets.

![Admin dashboard](screenshots/admin.png)

## Customising

Edit `config.json`:
- `siteTitle`, `tagline`, `intro`: the text on the page.
- `categories`: add, remove or rename categories. Set `picks` for how many names each person gives.
- `candidates`: leave it as `[]` to let people type any name. Or list names, e.g. `["Jane Doe", "John Smith"]`, to give them a dropdown with only those names.

## Run locally

```bash
npm install
ADMIN_PASSWORD=yourpassword npm start
# open http://localhost:3000 and http://localhost:3000/admin
```

## Environment variables

| Variable | Purpose |
|---|---|
| `ADMIN_PASSWORD` | **Required.** Password for `/admin`. |
| `SESSION_SECRET` | Optional. A long random string used to sign admin logins. |
| `DATA_DIR` | Folder where the database (`nominations.db`) is stored. Default: `./data`. |
| `PORT` | Port to listen on. Hosting platforms set this automatically. |

## Hosting

The data lives in a SQLite file, so the host must keep files between restarts (a "persistent disk" or "volume").

**Railway (easiest)**
1. New Project → Deploy from GitHub repo → pick this repo.
2. Add a **Volume** and mount it at `/data`.
3. Variables: `ADMIN_PASSWORD=...` and `DATA_DIR=/data`.
4. Settings → Networking → Generate Domain.

**Render**
1. New → Web Service → connect this repo. Build: `npm install`. Start: `npm start`.
2. Add a **Disk** mounted at `/data`. Disks need a paid instance.
3. Environment: `ADMIN_PASSWORD=...` and `DATA_DIR=/data`.

**Any VPS**: `npm install && ADMIN_PASSWORD=... npm start`. Run it behind nginx or Caddy for HTTPS.

> Don't deploy to Vercel or Netlify as-is: they don't keep files, so nominations would be lost.

Before you share the link, open it and submit a test nomination. Check that it appears in `/admin`, then delete the test entry.
