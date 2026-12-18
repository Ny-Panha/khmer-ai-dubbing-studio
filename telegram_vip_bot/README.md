# Dragon Town Telegram VIP Bot & Mini App

Telegram VIP subscription bot with KHQR payment verification, single-use invite links, automated expiry alerts/kick, and a built-in mobile-first **Telegram Mini App (WebApp)** for visual VIP member management.

---

## 1. Setup & Run

1. Copy `.env.example` to `.env` and fill in `BOT_TOKEN`, `ADMIN_CHAT_ID`, and `VIP_CHANNEL_ID`.
2. Start the bot (this automatically starts the Mini App server on `WEBAPP_PORT`, default `3050`):

```bash
cd telegram_vip_bot
npm start
```

### Preview the Mini App with local data

```bash
npm run preview
```

The preview loads `data/db.json` into a temporary copy, so preview actions do not change the local database. Set `PREVIEW_DB_PATH` to preview another database or backup file; its users and payments are also copied to a temporary database. The source file must exist and contain `users` and `payments` objects. The default preview port is `3055`; set `PREVIEW_PORT` to use another port if needed.

PowerShell example for a backup file:

```powershell
$env:PREVIEW_DB_PATH = "$env:USERPROFILE\Downloads\Telegram Desktop\vip-db-backup-2026-12-09T19-12-54.json"
$env:PREVIEW_PORT = "3056"
npm run preview
```

---

## 2. Enable Telegram Mini App (`WEBAPP_URL`) Locally with HTTPS

Telegram requires **HTTPS** for Mini App (`web_app`) buttons. For free instant HTTPS locally:

1. Open a second terminal and run:

```bash
cloudflared tunnel --url http://localhost:3050
```

2. Copy the generated `https://<random>.trycloudflare.com` URL.
3. Put it in `telegram_vip_bot/.env`:

```env
WEBAPP_PORT=3050
WEBAPP_URL=https://<random>.trycloudflare.com
```

4. Restart the bot (`npm start`).
5. Send `/start`, `/admin`, or `/webapp` in Telegram — you will see the **`📱 បើក VIP Mini App`** button automatically.

### Optional: Set Menu Button in `@BotFather`
- Open `@BotFather` → `/mybots` → select your bot → **Bot Settings** → **Menu Button** → **Configure menu button** → paste your `https://...` `WEBAPP_URL` and title `VIP App`.

> **Note:** On production hosting (e.g., Render), `WEBAPP_URL` automatically falls back to `RENDER_EXTERNAL_URL` (`https://your-service.onrender.com`).

---

## 3. Deploy 24/7 on Render

Use [render.yaml](render.yaml) or create a **Web Service** on Render Dashboard:

- **Root Directory:** `telegram_vip_bot`
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Health Check Path:** `/health` (also supports `/healthz`)
- **Persistent Disk:** Mount at `/data` and set `DATA_DIR=/data` so `db.json` survives redeploys.
- **Environment Variables:** `BOT_TOKEN`, `ADMIN_CHAT_ID` (or `ADMIN_IDS`), `VIP_CHANNEL_ID`, `DATA_DIR=/data` (`PORT` and `RENDER_EXTERNAL_URL` are injected automatically by Render).
- **Free Tier Keep-Alive:** Ping `https://<your-service>.onrender.com/health` every 5 minutes (e.g., UptimeRobot) if running on Render Free Tier.

---

## 4. Drama Request Feature (`/request` + Mini App)

- **User Side:** Submit drama requests via `/request` in Telegram or the **"សុំរឿង / Request Drama"** tab in the Mini App (title required, optional TikTok/Facebook/YouTube URL, optional note up to 500 chars) and track own request statuses (`កំពុងរង់ចាំ`, `អនុម័ត`, `រួចរាល់`, `បដិសេធ`).
- **Rate Limits & Validation:** Max 3 pending requests per user, 1 submit per minute, duplicate pending title check, URL validation, and strict HTML escaping in Telegram messages.
- **Admin Side:** Receives instant Telegram notifications with inline buttons (`[✅ អនុម័ត]`, `[🎬 រួចរាល់]`, `[❌ បដិសេធ]`) and manages all requests from the Mini App **"សំណើរឿង"** tab (filter by status, update status with user Telegram notification, delete).
- **Endpoints:** `POST /api/webapp/requests`, `GET /api/webapp/requests/me`, `GET /api/webapp/admin/requests`, `POST /api/webapp/admin/requests/:id/status`, `DELETE /api/webapp/admin/requests/:id`.

---

## 5. Security Notes

- Every `/api/webapp/*` request validates Telegram's `X-Telegram-Init-Data` header using **HMAC-SHA256 (`WebAppData`)** with `BOT_TOKEN` and checks `auth_date` freshness.
- Admin endpoints (`/api/webapp/admin/*`) strictly verify `user.id` against `ADMIN_CHAT_ID` / `ADMIN_ID` / `ADMIN_IDS` from `.env` and return `403` for non-admin users.

---

## 6. Run Tests

```bash
cd telegram_vip_bot
npm test
```
