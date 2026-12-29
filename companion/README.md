# PDF Architect Companion

A small server you run yourself. It shows the PDF Architect gallery, makes the PDF of the planner you
choose and puts it on your reMarkable. No downloading, no cables.

## Read this first

- **It gets access to your whole reMarkable account.** reMarkable does not seem to offer anything narrower.
  The companion looks through your files' names and details, and adds new files. It does not open what
  you wrote, and it has no code to change or delete anything. The access key is kept in the data folder on your server, unencrypted, so anyone who can read
  that folder can reach your account.
- **It is unofficial.** It uses reMarkable's cloud the way their own apps do, through the open-source
  [rmapi-js](https://github.com/hafacc/rmapi). reMarkable has not approved it and could break it
  at any time.
- **Do not put it directly on the internet.** Keep it on your own computer or home network, or behind a
  VPN such as Tailscale or WireGuard.

## Start it

You need Docker and a copy of this repository.

1. Open `companion/compose.example.yml` and set `GALLERY_URL` to the address of the PDF Architect site
   whose gallery you want.
2. From the repository root:

   ```sh
   docker compose -f companion/compose.example.yml up -d --build
   docker compose -f companion/compose.example.yml logs companion
   ```

   Without the Compose plugin:

   ```sh
   docker build -f companion/Dockerfile -t companion .
   docker run -d --name companion --restart unless-stopped -p 127.0.0.1:8080:8080 \
     -v companion-data:/data -e GALLERY_URL=https://example.com companion
   docker logs companion
   ```

3. The log shows a setup code. Open <http://localhost:8080>, enter the code and choose a password.

## Pair and send

1. Choose your tablet and get a one-time code at
   [my.remarkable.com](https://my.remarkable.com/device/browser/connect).
2. Find a planner, choose a version and a folder, and press **Send to tablet**. Versions with the shape of
   your tablet come first.
3. Keep the tab open until the PDF is made. After that the server finishes on its own, and the planner
   appears after the tablet's next sync.

Sending the same planner again always adds a new copy. The one you have written in is never touched.

If a send fails, the **Sent** page keeps the PDF so you can try again or download it. If the connection
broke, the companion may not know whether the planner arrived: **Try again** looks for it first and is
safe, **Send anyway** does not look.

## Reaching it from other devices

By default only the computer it runs on can open it. To use it from a phone, the best way is a VPN or a
reverse proxy with HTTPS. With [Caddy](https://caddyserver.com), for example:

```
companion.home.example {
    reverse_proxy 127.0.0.1:8080
}
```

Then set `SECURE_COOKIE` to `"1"`, so that your sign-in only ever travels over HTTPS.

Changing the port line to `"8080:8080"` opens it to your whole network without HTTPS. Your password then
travels unencrypted, so do that only on a network you trust.

## Settings

| Name | Default | |
| --- | --- | --- |
| `GALLERY_URL` | none, required | Address of the PDF Architect site |
| `SECURE_COOKIE` | `0` | `1` when you use HTTPS |
| `MAX_PDF_MB` | `200` | Largest PDF it accepts |
| `MAX_PROJECT_MB` | `100` | Largest planner it reads from the gallery |
| `PORT` | `8080` | Port inside the container |
| `DATA_DIR` | `/data` | Where it keeps everything |

The page loads fonts from cdn.jsdelivr.net and raw.githubusercontent.com while it makes a PDF. If they are
blocked it warns you before sending.

## Back up, forgotten password, stopping

Everything is in the `/data` volume, including the access key. To back it up, stop the companion and copy
the volume; keep the copy as safe as a password. If you use a folder instead of a volume, it must belong to
user id 1000.

If you forget the password, start again with an empty volume, pair again, and remove the old device at
[my.remarkable.com](https://my.remarkable.com/). Nothing on the tablet changes.

To end its access for good, press **Unpair** and also remove the device at
[my.remarkable.com](https://my.remarkable.com/). It is listed as a desktop app on Linux. Unpairing alone only
makes this server forget its key.

## Working on it

```sh
npm install --legacy-peer-deps
GALLERY_URL=http://localhost:3001 DATA_DIR=/tmp/companion node companion/server/index.js
npx vite -c companion/vite.config.ts
npx vitest run tests/unit/companion
```

The page is then at <http://localhost:3100>. The tests use a stand-in for reMarkable's cloud and never
contact the real one.
