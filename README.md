# vu-movie

**Turn a movie/series streaming page into one file VLC can play — and publish it to your VU+ Duo2.**

`vu-movie` runs on a Synology DS918+ (or any Docker host) and does three things:

1. **Scrapes** a stream from a supported site — either by searching the site for a
   title, or by pasting the page/player URL — and merges the chunks into **one
   continuous stream** that VLC, a browser, or the Duo2 can play directly.
   CDNs that end a chunked transfer after a few minutes can't cut the movie
   short: the relay pulls the source itself in small ranged requests (the
   MovieBox-TUI mechanism — headers replayed on every request, every request
   retried, DASH/HLS objects cached) and feeds ffmpeg locally (`UPSTREAM_PROXY`).
   HLS playlists go through it too, including DASH→HLS bridges: against a CDN
   that ends a transfer at a fixed byte offset, ffmpeg's own HLS demuxer
   reconnects at the same offset forever instead of playing, while the relay
   turns the cut into a retried ranged request. `UPSTREAM_PROXY_HLS=false`
   restores direct ffmpeg HLS fetching.
2. **Transcodes** that stream on the NAS with Intel VAAPI hardware when the source
   is too big for the target (4K HEVC → 1080p H.264, 1 concurrent stream), with a
   full profile editor: resolution, aspect ratio, video/audio bitrate, fps, container.
3. **Publishes** what you scraped as an **Enigma2 bouquet** on the receiver, so a
   film shows up in the channel list next to the normal satellites — plus Dutch/English
   **subtitles** searched and pushed to the box.

The UI is a single page with live logs (SSE), a job list, a live ffmpeg command
preview and a settings editor — no build step, no CDN, everything served from `/`.

```
                    ┌────────────────────────────┐
  browse site  ───▶ │ Chromium sniffer (Layer 2) │ ──┐
  or search         └────────────────────────────┘   │  manifest URL + headers
                                                      ▼
  ┌──────────────┐   ┌───────────────────┐   ┌──────────────────────┐
  │ source recipe │──▶│   registry        │──▶│  ffmpeg relay        │
  │ (Layer 1)     │   │ probe + rank      │   │  copy / VAAPI trans- │
  └──────────────┘   └───────────────────┘   │  code → TS / MKV /HLS│
  external extractor (Layer 3, optional) ────┘        │
                                                      ▼
                                   http://nas:8080/s/<token>/<title>.ts
                                     ├─ VLC · browser · M3U playlist
                                     ├─ Enigma2 bouquet entry (4097 / 5001 / 5002)
                                     └─ /dl/… download · subtitles
```

---

## Quick start (Synology DS918+)

```bash
# 1. put the project somewhere on the NAS
sudo mkdir -p /volume1/docker/vu-movie && cd /volume1/docker/vu-movie
#    (copy this repository here — Container Manager → Project also works)

# 2. configuration
cp .env.example .env
vi .env                      # set ENIGMA2_HOST + ENIGMA2_PASSWORD; keep ENIGMA2_FTP=true

# 3. build and start
docker compose up -d --build

# 4. open the UI
#    http://<nas-ip>:8080
```

First run: the app creates its config, runs the database migrations, detects
whether `/dev/dri` works, and tells you in the log exactly what hardware it found.

Read **[docs/SYNO.md](docs/SYNO.md)** for the DSM-specific details (VAAPI
permissions, Container Manager project import, firewall, where the data lives).

---

## What you get

### Search & scrape
* One search box that fans out over the enabled sources, plus a **paste-URL** mode
  for a page or player URL.
* Built-in browser recipes for `overlook.cx`, `cinevo.nl`, `cinejoy.pk`,
  `flixhub.studio`, `redflix.club`, `1flex.org`, `cinezo.st`, `flixer.gd`,
  `flixer.su`, `vidbox.vc`, `nunflix.cx`, `moviewiser.com`, `purehd.cc`,
  `fmovieshd.one`, `filmween.net`, `pc.netmovie.site`, `1tube.org` and
  `nippleflix.org` (18 recipes total). Flixer.gd and Flixer.su remain separate
  entries because an exact shared redirect destination could not be verified.
  The source selector is available on Mobile and Search; direct site links are
  also in Mobile, Search → Open a source and Dashboard. A source is switched on
  or off in **one** place — `sources.disabled` in config — whatever does the
  switching: clicking a source name (ticking a disabled one switches it back
  on), **✓ enable all** / **✕ disable all** on the Search tab, and the source
  check (scheduled or **🧪 Test now**). A small external-link
  control beside each Search/Mobile source chip opens that source's homepage.
  Custom recipes can
  be added in Settings → Sources. **MovieBox** uses its own signed REST client (the
  same protocol the [MovieBox-TUI](https://github.com/mesamirh/MovieBox-TUI) reference client speaks;
  see [docs/MOVIEBOX-TUI-COMPARISON.md](docs/MOVIEBOX-TUI-COMPARISON.md) for a
  line-by-line comparison of how both apps select a title versus how they fetch and
  play it). When the `api*.aoneroom.com` edge is filtered and no host answers at
  all, the same search is retried on MovieBox's **web** backend
  (`/wefeed-h5api-bff` on `h5-api.aoneroom.com` and the public site mirrors) —
  different hosts, so it survives blocks that target the mobile API
  (`MOVIEBOX_TRANSPORT=auto|h5|mobile`, see §6 of that document).
* Search pages are treated as live documents, not static HTML: the browser layer
  waits for the **result cards** instead of guessing with `networkidle` (the flixer
  clones ship an empty shell and fetch their results over XHR), and a site that
  fires an ad pop-under (1flex redirects its own tab to `youtube.com`) has the
  redirect blocked and the search retried once in a fresh tab. A source that still
  comes back empty says *why* — in the log line and in the UI's error row: how many
  links the page exposed, how long we waited, and a sample of the links the recipe
  pattern rejected. Per-source waits live in the recipe (`search.waitMs`), the
  global budget in `SEARCH_WAIT_MS`.
* Only hits that are about the query are listed. A scraped search page also
  carries the site's "trending now" rail, "you may also like" cards and the
  genre menu (Comedy, Animation, Crime, …), all linking to the same detail
  routes as real results; a row is kept only when its title, URL slug or own
  card text shares the query's words (one typo and plurals allowed; a
  multi-word query needs at least half of its words). Genre/category/year
  listing links are never titles. Structured providers (API recipes, MovieBox)
  run a real search and keep their answer, except that recommendations padded
  behind title matches are dropped. Side effect: a site that matched a title by
  an alternative-language name (searching the Dutch title of an English film)
  is kept only when the provider is structured or the site's card shows that
  name.
* Results arrive **per provider**: the Search tab reads the search as a stream
  (`GET /api/find/search/stream`, Server-Sent Events) and lists each
  provider's hits the moment that provider answers, with "n of m sources
  answered" in the hint; MovieBox is searched alongside the sites rather than
  after them. The final event carries the merged, de-duplicated and sorted list
  (identical to `GET /api/find/search`), which replaces the partial lists. If
  the stream cannot be read (a proxy that buffers it), the plain request is used.
  The Mobile pane still uses the plain request.
* Floating ↑ / ↓ buttons on the Search tab jump to the top or bottom of the
  page; they appear only while the page is taller than the window.
* Result cards show available release year, rating, genres and runtime; the
  selected-title panel adds the synopsis, release date and language when a source
  provides them. Missing fields can be filled from an exact title/year/type match
  from another source.
* The result list says what it does: one card per title, one chip per provider.
  Clicking the **card** resolves the formats of *every* provider on it; clicking a
  **provider chip** (in the card, in the Selected-title panel — where “all
  providers” goes back to the whole card — or on the Mobile tab) resolves only
  that source, so a missing quality is never mistaken for “the source has
  nothing else”. Four filters narrow the list and nothing else: the free-text
  **Title filter**, **Filter found title** (one exact title), **Provider** and
  **Kind** (*All / movie / series*) — none of them selects or resolves a title.
  Starting a search drops the
  previous answer — cards, counts, filters, the selected title and its formats —
  before the request goes out and shows what is running, so a fan-out that takes
  half a minute cannot look like it answered with the old titles (the Mobile
  tab's panes do the same).
* Candidates are **probed with ffprobe**, ranked by resolution/codec/bitrate and
  deduplicated, so you choose a stream instead of a URL soup. Broken mirrors are
  marked, not offered.
* Every result card (Search and Mobile) has a **▶ preview** button: it races the
  title's providers, takes the best playable format of the first one that answers
  (S1E1 for a series), and plays it in the preview web player — without adding
  anything to the playlist. The backing stream is ephemeral: deleted when the
  player closes, swept after 60 minutes if the browser is closed mid-preview.
* **Series are picked per season.** Below the selected title, one card per
  season: its checkbox selects the *whole* season (there is no per-episode
  pick — a season in the playlist means all of its episodes), **+ add season**
  waits for the background loader to finish the season (every episode, not
  only the open one) and adds each in **Full HD**: 1080p when the episode
  has it, otherwise the highest format *below* 1080p; a higher one (4K) only
  when nothing at or under 1080p exists (the per-episode “+ add 1080p” button
  follows the same rule), and the
  episode pills only show status (loaded, seen, ✓ in the playlist). The season
  list comes from MovieBox when the title has it, else from TMDB (needs the
  key below), else from manual season/episode numbers. Formats resolve **in the
  background**: ticking a season (or opening a series, for its default
  selection) starts a loader that works through every selected episode two
  at a time in episode order — the season card shows *3 loaded · 2 loading ·
  3 queued*; unticking a season drops it from the queue, expanding an
  episode group still fetches that one at once, and “load selected” waits
  for everything ticked — and a **quality-coverage matrix**
  combines everything loaded into one row per quality (episodes covered,
  providers, bulk “add all in 1080p” — an episode is listed in every row it
  has a format for). Movies keep the flat format list. The
  Mobile tab shows the same season cards, matrix and episode groups for a
  series (with its provider-scope chips). Episodes are stored as `Title
  S01E02` streams with their season/episode on the stream; **on the Playlist
  tab a season is one line** (`Show (year) · Season 1`, *8 episodes (E01–E08)*)
  with one switch, one FFmpeg template and one remove/delete for every
  episode, and a ▸ that opens the episode rows underneath. The server keeps a
  season's episodes together and in episode order whatever the order they were
  added in; drag or ▲▼ moves the season as a block. `PATCH|DELETE
  /api/playlist/groups/:key`, `POST /api/playlist/groups/:key/template` and
  `DELETE /api/playlist/groups/:key/streams` apply to every episode at once
  (`key` is the `group.key` the items carry, e.g. `season:the wire|2002|s1`).
* **Discover titles** opens a Trending now / Top 10 / For you popup on Search
  and Mobile. Picking a title runs the normal source search. The first two lists
  use TMDB; For you uses every playlist-add event as its recommendation signal,
  retaining removed/deleted titles and never consulting playback history. Add a
  free TMDB API key in **Settings → Metadata** to enable the lists.
* **Nothing twice.** Movies that are already in the playlist, or that were
  removed from it earlier, are left out of the search results and of the
  Trending / Top 10 / For you lists; the panel says how many were hidden
  (“3 hidden — 1 in the playlist, 2 removed earlier”) and a switch shows them
  again, tagged *in playlist* / *removed 2026-10-12*. A series in the playlist
  is usually one episode of it, so series are tagged but never hidden. The
  match is by TMDB/IMDb id when the result has one, otherwise by title (accents
  and punctuation ignored) and year (±1).
* **Removal history.** Every title that leaves the playlist — removed by you,
  or dropped because the stream was deleted or expired — is kept with a title
  snapshot (`playlist.removalHistory` in the config, `GET
  /api/playlist/removals`). The **History** tab lists them with when, why and
  whether they were seen; **show in search** lifts the search hiding for one
  title, the record stays. Adding the title back to the playlist takes
  precedence over its earlier removal.
* **History tab.** One row per title the app knows the fate of (`GET
  /api/playlist/viewing`): views **Seen**, **Played, not finished**,
  **Removed** and **All titles**, a title filter, a progress bar with
  *✓ seen 89 %* / *played 21 %* / *played 40 min* (length unknown), the
  state (*in playlist*, *removed by you 2026-10-12*, *hidden from search*),
  and per row **⌕ search** (runs the source search with known titles shown),
  **↺ not seen** (forgets the plays) and **👁 show in search**.
* **Seen or not.** The relay measures every play: when a session ends it
  records how far the play head got (ffmpeg's `out_time` plus the resume
  offset) against the movie's length (`playlist.playHistory`, `GET
  /api/playlist/plays`). A title is **seen** once its furthest play head
  reached `playlist.watchedPercent` (75 %) of the length — across evenings and
  across re-resolved streams of the same title; the Playlist row shows *✓ seen
  82 %* or *played 41 %* (tooltip: minutes, sessions, last play). Plays shorter
  than 30 s (a zap-through) are not counted; `DELETE
  /api/playlist/plays/<streamId>` forgets a title's plays. Measured is what
  flows through vu-movie: the box, VLC on the `.ts`/`.mkv` URL, the browser
  preview and HLS. A paused player stops reading and ffmpeg is held while
  nobody reads, so a pause does not advance the play head. Not measured: the *direct upstream link* (it never
  touches the app) and the length of a movie ffprobe could not read (the row
  then says *played 93 min*, never *seen*).
* **Seen → out of the playlist, by itself.** A movie or episode that is seen
  (play head past `watchedPercent`) is removed from the playlist once it has
  **stopped playing** — the relay session ended and, after a grace period of
  `playlist.autoRemoveWatchedDelaySec` (60 s; zapping away and straight back
  does not lose it), no session is playing it. On by default; **Settings →
  Playlist availability & watched items → Remove watched items** or
  `PLAYLIST_AUTO_REMOVE_WATCHED=false` turns it off, the watched share and the
  grace period sit next to it. Every output follows (the Enigma2 bouquet with
  *Auto push*); the stream stays in the library, the title is listed under
  Watched with reason *watched* and tagged in Search like any removed title.
  An episode goes on its own — the rest of its season stays. Status under
  `GET /api/playlist/autoremove` and on the Settings card.
* **Series grow by themselves: the schedule, season progression and the
  season status.** **Settings → Playlist → Series schedule**
  (`PLAYLIST_SERIES_SCHEDULE`, off by default) checks every series in the
  Playlist on the interval (`seriesScheduleIntervalMinutes`, 6 h by default)
  for **new seasons and new episodes** and adds them automatically **in the
  same quality as the series' existing episodes** — the episodes already in
  the Playlist decide the quality, and the picker's Full-HD-first fallback
  applies when the series has nothing to measure. Episodes removed by hand
  are never re-added. When a season's every episode is **watched** and the
  season leaves the Playlist (the watched removal above), **the next season
  is loaded automatically**, in the same quality as before; when it was the
  **last season** and **TVDB** says the series has **ended**, a **message is
  shown on the Enigma2 box** (the EPG helper's MessageBox, one acknowledgement
  per message). TVDB (`TVDB_API_KEY`, or Settings → Metadata) is what answers
  "does the series still continue or is it ended"; the same fact, with the
  episode and season counts, rides the **season status line** the EPG shows
  for every series entry — `Season 1 · complete · 10 episodes · 2 seasons ·
  series continues` (without a TVDB key the line shows what the Playlist
  knows). Status and a **↻ run series check now** button on the Settings card,
  `GET /api/playlist/series-schedule` and `POST
  /api/playlist/series-schedule/run`.
* **Watcharr two-way sync** (Settings → Watcharr). A self-hosted
  [Watcharr](https://github.com/sbondCo/Watcharr) keeps the one watched list
  for everything you see; vu-movie talks to it with the same login the web UI
  uses (`POST /api/auth/`, then the whole list from `GET /api/watched`). Enter
  the URL as the container sees it — Watcharr in another Docker stack means the
  NAS IP and the published port, `http://192.168.1.10:3080`, not a service
  name — plus username and password (a local Watcharr account, stored as a
  secret), press **⇄ test connection**, tick **Enabled**, save.
  *vu-movie → Watcharr:* a title that becomes **seen** here is marked
  **FINISHED** there, dated with the last play (a DROPPED/HOLD you set in
  Watcharr after that play is respected); a title added to the playlist that
  Watcharr does not know becomes **PLANNED** — once, so deleting it in
  Watcharr does not bring it back. *Watcharr → vu-movie:* titles FINISHED or
  DROPPED there are hidden from Search and Discover like removed titles, tagged
  *seen (Watcharr)* in the Playlist and History (its own **Watcharr** view
  lists them, also the ones vu-movie never had); a playlist item FINISHED there
  can be left alone, disabled or removed (**Playlist item FINISHED in
  Watcharr**, applied once per title, the removal shows as *finished
  (Watcharr)*); and what is PLANNED there is the **☑ Watcharr watchlist** button
  in Search (and a tab of the Discover dialog) — click a title to search the
  sources for it; what is already in the playlist (for a show: any episode of
  it) or was removed from it is left out until you tick **Show titles I
  already have**. With **Sync automatically** on, a pass runs 3 s after
  start, every *N* minutes (0 = timer off) and a few seconds after a title is
  seen or added; off means *manual only*. Either way **👁 preview** lists what
  a pass would do (FINISHED/PLANNED pushes, playlist items to disable/remove,
  what is skipped and why) without changing anything, **↻ sync now** runs it
  (also **⇄ sync Watcharr** on the History tab), and the card shows the last
  result and the titles it could not match. *No duplicates, either side:*
  Watcharr keeps one entry per TMDB id, and vu-movie groups its playlist by
  title before pushing — two streams of one film (two sources, two
  qualities) are one FINISHED/PLANNED there, and an "already on watched
  list" answer is turned into an update, never an error. In vu-movie itself,
  adding a film that is already in the playlist through another stream asks
  first (the server answers 409 unless `allowDuplicate` is set; previews are
  exempt); a second copy you do want is tagged *duplicate ×2* on the
  Playlist tab, counted in the summary line and listed by `GET
  /api/playlist/duplicates`. Same title + year, or the same TMDB id, counts
  as the same film; an episode (season + episode) is its own title. Matching
  is by TMDB id: a title that came from a source without one is looked up by
  title and year with the TMDB key from Metadata (an exact, unambiguous hit
  only), and stays on the *not matched* list otherwise. *Series, per
  episode:* a series stream is an episode of a show (the `season`/`episode`
  fields, else `S01E02` / `1x02` in the title; the show is looked up as TMDB
  `tv` with the episode code stripped). An episode seen here is ticked
  **FINISHED** under the show in Watcharr (`POST /api/watched/episode`; the
  show is added as WATCHING when Watcharr does not have it, PLANNED becomes
  WATCHING), and when every episode TMDB lists is finished the show itself
  becomes FINISHED. The other way, an episode FINISHED there — on its own,
  through its season, or because the show is FINISHED/DROPPED — leaves the
  playlist (same **Playlist item FINISHED in Watcharr** setting) while the
  show stays findable: series are never hidden from Search, they are tagged
  (*in playlist S01E03*, *seen (Watcharr)*, or *next S01E04 (Watcharr)* for
  a show you are watching there). The **☑ Watcharr watchlist** also lists
  the shows WATCHING there with *n of m episodes seen · next S02E01*; pick one
  and the episode picker opens on that season with the seen episodes struck
  out and the unseen ones selected (`GET /api/find/series` carries a
  `watcharr` block, `GET /api/watcharr/series?title|tmdbId` answers alone).
  Season/episode counts come from TMDB (cached a day); without a TMDB key
  the next episode is the one after the last finished and marked *?*.
  `GET /api/watcharr/status`, `POST /api/watcharr/sync` (`{ dryRun:
  true }` = preview), `POST /api/watcharr/test`, `GET
  /api/discovery/watchlist`; env `WATCHARR_ENABLED`, `WATCHARR_URL`,
  `WATCHARR_USERNAME`, `WATCHARR_PASSWORD` seed the settings.

### One stream for VLC
* `http://<nas>:8080/s/<token>/<title>.ts` — a single continuous MPEG-TS.
  The token never expires (until you delete the stream), so it can live in a
  playlist, in VLC's history, or on the receiver.
* Ports of the same stream: `.m3u8` (segmented live HLS, seekable, works in
  browsers), `.mkv` (Matroska for downloads/archival), `.m3u` playlist,
  `/dl/…` download, `/watch/…` simple player page, and `/s/<token>/direct`
  which 302s to the upstream URL if you prefer to let VLC fetch it itself.
* **Remux by default**: if the source is already 1080p H.264 it is copied, not
  re-encoded — a J3455 happily relays several of those.
* **Pause and resume**: a player that stops reading (a paused VLC) holds the
  source instead of being dropped, so the movie continues from the same point.
  When the last player leaves, the session is kept for `PAUSE_KEEP_SECONDS`
  (900 s). A session that ends without anyone choosing it (the idle stop) keeps
  its play head for `RESUME_HOURS` (12 h), and the next play of that movie
  resumes there. A player that never reads again is dropped after
  `CLIENT_STALL_SECONDS` (1800 s). When a player comes back after another one
  left, the movie restarts 10 s earlier: the data the relay had sent but the
  player had not shown yet is lost with the connection, so it is sent again
  rather than skipped.
* **Enigma2 box, playlist and Xtream** zap between titles, and are handled the
  same way. Pausing keeps the connection open, so the movie continues from the
  same point. Zapping to another stream (or stopping) closes that connection:
  the session stops at once, nothing is kept, and zapping back starts at the
  beginning. If the next title starts before the previous connection has closed,
  the previous session is stopped as soon as the new one starts, so a fast zap
  back still starts at 0:00. A client the relay drops for stalling after a long
  pause keeps its place, like any pause. If another player is still watching the
  same movie, the movie keeps running for it, and nothing is kept once that
  player leaves too. A direct VLC or browser link (`/s/<token>/<title>.ts`, the
  web preview) keeps the pause window and resume memory described above.
  Playlist and Xtream links are that same stream with `.playlist.` or `.xtream.`
  before the media extension (`…/Title.playlist.ts`), so IPTV apps still see a
  `.ts` or `.mkv` URL. Refresh the playlist or Xtream catalogue so the app picks
  up the new links; an Xtream app that plays `/xtream/…/<id>.ts` follows the
  redirect and gets the behaviour without a catalogue refresh.
* **Stop all sessions** (Mobile tab, *Live sessions* card at the top): stops
  every running relay session, web previews included, after a confirmation that
  lists the titles. It is a deliberate stop, so nothing is kept and the next play
  of each movie starts at 0:00. Players attached to those sessions are
  disconnected. Download jobs are not touched. The button is disabled while
  nothing is running. The same stop is `POST /api/sessions/stop-all`.
* **Seeking**: a progressive file's `direct` link (`/s/<token>/direct.mp4`) seeks
  in VLC. The link carries the file's own extension (taken from the source URL,
  else `mp4`), because IPTV players such as SFVIP and OwnTV classify a URL by
  its extension and refuse one without it; the bare `/s/<token>/direct`
  spelling keeps working for playlists saved earlier. For a file that needs no
  headers the link redirects to the CDN; for one that needs a signed cookie or
  referer, the relay serves it with Range support. The `.ts` relay output is a
  live stream and cannot seek. The VLC playlist (`/pl/<token>/vlc.m3u`)
  therefore has a second, `(seekable)` entry for each file movie, next to the
  `.ts` entry.
* **Paced at 1×** (ffmpeg `-re`, on by default for live outputs): the relay
  hands the stream to the player at the source's native rate instead of reading
  the upstream as fast as it can be served. Clients are real-time players that
  drain ~1–3 MB/s, so bursting a 2-hour movie at 50× only fills their socket
  buffer. A player that stops reading holds the source instead of being
  dropped (see *Pause and resume* below). Downloads (`/dl/…`) and
  template test runs stay unpaced. Switch: `REALTIME_PLAYBACK=false` or
  `transcode.realtime` in `/config/vumovie.json`; a single stream can opt out
  with `"realtime": false` in its profile.

### Complete playlist and Xtream IPTV output

The **Stream** tab exposes the Xtream **server address**, the Xtream
`player_api.php` API URL and the **complete M3U+ playlist**
(`get.php?type=m3u_plus`). All are built from the Playlist tab: every
**enabled** item is included in playlist order; disabled items stay out of all
public outputs. The Xtream API also advertises enabled movies as VOD and groups
enabled series episodes by season. Each catalogue item has a token-protected
Xtream playback URL that relays through vu-movie rather than exposing the
upstream source.

The **server address** is `http://<nas>:8080/xtream/<token>` — paste that into
TiviMate, IPTV Smarters, SFVIP, OwnTV or another Xtream-compatible player,
together with the displayed username/password; the playlist token remains part
of the address. Most apps append `/player_api.php` (and `/get.php`,
`/xmltv.php`, `/live/<user>/<pass>/<id>.ts`) themselves, so enter the address
**without** `/player_api.php`. The server tolerates the other spelling too: an
address that already ends in `/player_api.php` is collapsed instead of answered
with "access denied".

An IPTV app builds its playback URL from the `container_extension` field of the
catalogue and picks its demuxer from that extension **before** it follows a
redirect or reads a header — so the extension follows the same rule as the
complete playlist: it names what the VLC output slot really writes (`.mkv` when
a bound template writes Matroska, `.ts` otherwise). A `.ts` Xtream link saved
in an app before that switch keeps working: it relays to the `.ts` URL, which
is labelled with the container it really delivers.

The `enigma2` slot is the one exception by design: the Duo2 expects a
`.ts.enigma2` service reference, so that link cannot be renamed to match.
Whether a Matroska template bound to that slot plays at all is decided by the
box's **service type** — see [Enigma2 bouquet](#enigma2-bouquet). With
GStreamer (4097 / 5001) it is a misconfiguration and the relay logs a warning
naming the template; with exteplayer3 (5002) it is the supported way to give
the box a soft subtitle track, and the same line is logged as information.

The account itself is set in **Settings → Xtream Codes** (or with
`XTREAM_USERNAME` / `XTREAM_PASSWORD`, which win over a saved value). The
password may be left empty: the playlist token then doubles as the password,
which is the default. Values that cannot travel inside a playback URL — a
space, `/`, `?`, `#`, `%`, `&` — are refused on save, because an IPTV app would
store a link it cannot fetch. Changing the account invalidates the links already
saved in your IPTV app; the Stream tab always shows the current credentials.

### Web player — the complete playlist in the browser

The **Web player** entry in the menu (or **▶ web player** on the Playlist tab)
opens `/player`: the whole enabled playlist as a grid of poster cards — every
title on one page, one click to play or switch, no dropdown. It is modelled on
the browser player of stalker-proxy-manager and reuses the existing browser
slot: the browser reports which codecs it can decode (Media Source
Extensions), the relay copies what it can and transcodes the rest, exactly
like the per-title `/watch/<token>` page. Search, Movies/Series filters,
prev/next, auto-play-next, fullscreen and a "copy VLC link" button (the VLC
`.ts` keeps the subtitles the browser slot drops) are built in; opened from
the admin UI it also offers **🔥 prepare all** so the next titles start
instantly.

The same page answers on the shareable playlist link at
`/pl/<token>/player` (data: `/pl/<token>/player.json`), so a household member
with the playlist link can watch in a browser without the admin login — the
token guards the data, and only the player's plain script assets and the
signed poster images are reachable without credentials. Deep links work too:
`/pl/<token>/player#<streamId>` opens straight on a title.

Widths travel with every title: resolutions are shown as **width×height**
(`1920×1080`, `1440×1080`, a cropped `1920×800`) wherever they are known — the
player cards, Search formats, Playlist, Stream and Mobile tabs, the public
playlist page/JSON and the `[…]` tag in `.m3u` titles — instead of the
vertical-only `1080p` shorthand, which now only appears when no probe or HLS
master ever revealed the width. The `1080p` value itself is unchanged and
still drives grouping and sorting.

### Hardware transcoding that respects the J3455
* VAAPI via `/dev/dri/renderD128` with the exact command family from the
  requirements (`-init_hw_device vaapi=intel:… -hwaccel vaapi -hwaccel_output_format
  vaapi -vf scale_vaapi=… -c:v h264_vaapi … -f mpegts -mpegts_flags +resend_headers`).
* The truth about Apollo Lake, shown in the UI: **decode** H.264/HEVC/VP9/VC-1,
  **encode H.264 only** — one 1080p stream at a time. HEVC output is offered for
  downloads (CPU, slow) and labelled as such.
* Automatic fps-variant detection: if your ffmpeg build cannot run the `fps`
  filter on VAAPI surfaces, the framerate conversion moves to the output stage
  (`-fps_mode cfr -r N`) instead of failing.
* Software fallback (`libx264 -preset veryfast`) whenever `/dev/dri` is missing —
  the app says so loudly instead of producing a broken stream.

### Subtitles (Dutch + English by default)
| Provider | Type | Key needed |
|---|---|---|
| OpenSubtitles.org | XML-RPC, hash matching, fps/length facts | no |
| Podnapisi | scrape | no |
| TVsubtitles.net | scrape (series only) | no |
| TVsubs.net | scrape (series only), ZIP archives | no |
| SubDL | REST API | free key, 2000 req/day |
| OpenSubtitles.com | REST API, hash matching, fps/HI/translation flags | free key, 5–20 downloads/day (the automatic check downloads at most one candidate from here per search) |
| Addic7ed | scrape (series only) | free account (`ADDIC7ED_USER`/`ADDIC7ED_PASS`) — anonymous downloads are throttled to nothing |
| *your own* | template (URL + regex), added in the UI | — |

Of the six sites in the requirements, **JustSubtitles.com has no dedicated
provider**: its search and downloads run entirely in page JavaScript against a
Cloudflare-fronted API, so there is no server-side endpoint to scrape. Use a
custom template if you have one, or any of the providers above.

Search, preview the cues, **shift the timing** (+/− ms), download the `.srt`, or
push it to the receiver (`/media/hdd/movie/vumovie`, configurable) so the Duo2
picks it up next to the recording.

**Only this film.** Keyword providers answer "Heat" with *Heat Wave*, *Dead
Heat* and *Casino* too. A hit is offered only when its name carries the words
of the wanted title (all of them for short titles, most of them for long ones
— "Dead Reckoning" without the "Part One" still passes) **and** its year
agrees within one year of the film's; a title that says more than was asked
for (*Heat Wave*) needs an agreeing year to vouch for it. Series compare
`SxxEyy` instead of the year; an exact file-hash match is kept whatever it is
called. The result header counts the hidden hits (`12 unrelated hits hidden
(title/year did not match)`; hover for examples). Next to the title the
video's own facts are shown — `1h 50m · 1920×1080 · h264 High · 23.976 fps ·
6.3 Mb/s · eac3 5.1 · matroska` — so a hit's `25 fps` or `ends 1:42` can be
read against the file it is meant for.

**Nothing found? It looks again, looser.** When the strict search leaves no
hit, the query is widened one step at a time until something matches: the
same title without the year (a release-vs-production year is a hard filter
at some providers), then looser spellings of the title — no punctuation or
accents, no "Part One", the part before the colon (`Léon: The Professional
(Director's Cut)` → `Leon The Professional` → `Leon`) — and, for films, as a
last resort the title alone with the year no longer required of the hits. The
title check never loosens, so *Heat Wave* stays out even then. The header
says which step found the results (`nothing matched Léon: The Professional
(1994) exactly — searched again as "Leon"`; hover for every step tried).
Between those steps the dotted release form is tried too —
`Leon.The.Professional.1994`, then without the year — for providers that
index file names rather than titles.

**What you see per hit.** Every fact the provider gave is shown as chips —
file name, format, encoding, size, CDs, the fps it was timed on, the
uploader's video length and last cue, downloads, rating, votes, uploader and
rank, upload date, matched-by, and the flags (exact file match, trusted,
SDH, foreign parts only, machine/AI translated, flagged bad) — with an *all
fields* fold-out for the raw key/value pairs and links. The subtitle that is
**already attached** to the item is shown at the top of its block (provider,
release, when, how its timing measured, any rescale) and marked `✓ attached
to this title` in the list, so a second search tells you what you have
before you replace it. The hits the title/year filter hid are one click
away: **show N hidden subtitles** lists them dimmed with the reason (`2022 is
not 1995`), and they can still be attached when the filter was wrong about a
renamed release.

**Picking the one that fits.** When the search runs for a playlist item the
stream's ffprobe facts take part — its length and average frame rate — and
each hit shows *why* it ranks where it does (tags such as `exact file match`,
`25 fps ✓`, `timed for 25 fps, video is 23.976 — drift likely`, `ends 0:52 of
1:45 — part of a multi-CD set?`, `SDH`, `machine translated`):

* **Provider facts** (OpenSubtitles.org/.com send them): the frame rate the
  file was timed on, its last timestamp and the uploader's video length are
  compared with the probe; multi-CD, foreign-parts-only, machine-translated
  and "bad"-flagged files drop, trusted uploads rise.
* **Exact-file hash** — for a plain file on a CDN that honours `Range`, two
  64 KiB requests compute the OpenSubtitles *moviehash*; a subtitle uploaded
  for that very file comes first (HLS/DASH have no file to hash). Setting
  *Exact-file hash* / `SUBTITLE_MOVIEHASH=false` switches it off.
* **Download and measure** — the automatic search (and *Candidates to check* /
  `SUBTITLE_VERIFY_CANDIDATES`, default 3) downloads the ranked hits in turn
  and measures each against the video: the first whose cues end near the end
  of the film is attached; a file covering half the film, one far longer than
  the video, or a forced track with two cues a minute is skipped. A manual
  attach reports the same verdict in its confirmation.
* **Frame-rate drift** — a file timed for 25 fps on a 23.976 fps video (or
  the reverse) is 4.3 % out by the end; when that is *certain* (the file runs
  past the end of the video by exactly that ratio, or the provider's fps
  confirms the pair) the timestamps are rescaled on attach and the UI says so
  (`timing rescaled ×1.0427`). An early end alone is **not** corrected —
  credits without dialogue look the same — it is only ranked lower. *Fix
  frame-rate drift* / `SUBTITLE_AUTO_RESCALE=false` turns the correction off;
  the measurement still runs.

### Getting a subtitle onto the Duo2 (4097 / 5001 / 5002)
The receiver reads subtitles out of the *stream*, so which container you play
decides whether it can show them at all. Per playlist item, **▤ subtitle → How
the box gets it** picks the mode:

| Mode | NAS cost | What happens | Plays on |
|---|---|---|---|
| **copy the .srt to the box** | **none** — no encode, no mux | uploads the `.srt` to the receiver directory (FTP, or a copy into a mounted share), named after the movie | Enigma2/EMC/MediaPlayer auto-load it next to a recording of the same name (e.g. a timer recording of the bouquet entry). It does not appear while zapping a live stream |
| **soft track** (default) | none — container remux only | a real `subrip` track inside the Matroska `.mkv` (`.srt` attached via the Playlist tab); when source subtitle tracks are known, the attachment is muxed after them and marked as the only `default` track with its language tag, so players do not auto-select a partial/forced source track instead | VLC/Kodi, and Enigma2 **4097** (the track appears in the subtitle menu). gstplayer **5001** shows it when ServiceApp's *embedded subtitles* switch is on. exteplayer3 **5002** plays embedded text tracks itself, but Enigma2's subtitle menu stays empty (external players do not publish their track list) — the `default` flag is what makes it show without pressing anything |
| **burn into the picture** | an encode (VAAPI on the DS918+, libx264 otherwise) | `subtitles=filename=…` filter spliced into the video chain | every player, including service type **1** (DVB) and a 5002 box whose player ignores soft tracks. Cannot be switched off during playback |
| **off** | nothing (the `.srt` stays on the NAS) | — |

Two hard limits worth knowing:

* **MPEG-TS/HLS cannot carry a text subtitle.** ffmpeg refuses to convert text
  to the DVB bitmaps those containers need ("Subtitle encoding currently only
  possible from text to text or bitmap to bitmap"). The relay therefore leaves
  an attached `.srt` out of `.ts` output instead of dying on it, and says so in
  the log — use the `.mkv` URL or burn in. *Transcode → template → Subtitles =
  DVB bitmap* only works when the **source** already carries DVB/PGS subtitles
  (`-c:s copy`).
* **Burn-in is rendered by the guided profile builder.** If an FFmpeg template
  is bound to the output the box plays (`enigma2`, `vlcMkv`, or the global
  default), that template owns the filter chain and no subtitle is burned in —
  unbind it for that output or use the soft track. The relay logs both cases
  (`the subtitle nld attached to this item is not in this Matroska output …`).

The relay logs one line per session when it muxes an attached subtitle and a
warning when it cannot, so "the box shows nothing" is answerable from the Logs
page instead of from guesswork.

### Enigma2 bouquet
* Generates **two bouquets** — movies and series never share a file, so the
  box reads a clean folder for each: **`vu-movie`** (`ENIGMA2_BOUQUET`) for
  the movies and **`vu-series`** (`ENIGMA2_SERIES_BOUQUET`) for the series
  episodes, both registered in `bouquets.tv`. Each has `#SERVICE <type>:…`
  entries and `#DESCRIPTION` lines; movies are one service each, in playlist
  order. **Series are nested season bouquets** (Settings → Enigma2 → *Series
  layout* = `seasons`, `ENIGMA2_SERIES_LAYOUT`, the default), the structure
  [stalker-proxy-manager](https://github.com/birdy1974/stalker-proxy-manager)
  writes: on the box it reads

  ```
  vu-series (TV)
  ├─ Trinity S01            → subbouquet.vu-series.trinity-s01.tv
  │   ├─ Trinity S01E01
  │   └─ Trinity S01E02
  └─ Trinity S02            → subbouquet.vu-series.trinity-s02.tv
  ```

  Episodes are written **oldest first** — S01E01 on top, seasons in season
  order. Classification follows the stream's kind: even a series entry whose
  season/episode number could not be parsed goes to `vu-series (TV)`, never to
  the root of `vu-movie (TV)`.

  Every show + season gets its own file `subbouquet.<series-name>.<show>-sNN.tv` (`subbouquet.`, not `userbouquet.`: Enigma2 promotes every `userbouquet.*` file missing from `bouquets.tv` to the top-level bouquet list on reload, which put season folders at the root; `subbouquet.*` is its nesting convention and is left alone)
  (`#NAME Trinity S01`, episodes `Trinity S01E01` in episode order), and the
  main bouquet points at it with a `1:7:1:…:FROM BOUQUET "…" ORDER BY
  bouquet` entry at the place the show first appears in the playlist — a show
  is one block wherever its episodes sit. A push uploads the season files
  before the main bouquet, and removes season files of ours that the playlist
  no longer has; **both bouquets** are listed in `bouquets.tv`. The
  **preview** shows every file. With `markers` everything is one file: a
  marker (`1:64:…`) with the show's name, a marker `Show - Season N` per
  season, then the episodes — markers get no EPG entry. In both layouts the
  EPG mapping follows the written order (main file, then the season files),
  and every series entry carries its **season status** — `Season 1 · complete
  · 10 episodes · 2 seasons · series continues` — in the EPG title and the
  bouquet description (see the series schedule for where the
  continues/ended fact comes from). Each episode's EPG description is its
  **own** overview from TMDB (`/tv/{id}/season/{n}`, one season lookup shared
  by all its episodes) or OMDB (`Season`/`Episode`), cached per episode —
  falling back to the show's overview when the provider has no episode text.
* **Push automatically on playlist changes** (Settings → Enigma2,
  `ENIGMA2_AUTO_PUSH=true`, off by default): every change to the playlist —
  a title added or removed, the order changed, an item enabled or disabled,
  another template or subtitle, a stream deleted — pushes the updated bouquet
  and its EPG to the box by itself, through the same code path as the
  **push bouquet** button (FTP or a mounted `/etc/enigma2` is needed just the
  same). A burst of edits is collected for **Auto push delay** seconds
  (`ENIGMA2_AUTO_PUSH_DELAY_SEC`, 5 by default, 0 = at once) and pushed
  once; a change that lands while a push is running queues one more push, so
  the box always ends on the latest list. Turning the option on pushes the
  current list once, as does changing the service type, bouquet or playlist
  name. The links in the bouquet use **Settings → Application → Base URL**
  when set, otherwise the URL the browser last used to reach vu-movie (at
  boot, before any request: the host's LAN address and port). The Enigma2
  settings card shows the last automatic push, what is scheduled and a
  **⇪ push bouquet now** button; `GET /api/playlist/autopush` has the same.

**The service type picks the player that opens the stream on the box**, and
that player decides what the `enigma2` output may write. Set it in **Settings →
Enigma2 → Service type** (or `ENIGMA2_SERVICE_TYPE`), then re-push the bouquet —
the entries already on the box keep the old number:

| Service type | Player on the box | Containers it plays from the bouquet |
|---|---|---|
| **4097** (default) | Enigma2's own `servicemp3` (GStreamer) | **MPEG-TS.** Matroska arriving on the `.ts.enigma2` reference is a black screen: the box leaves the movie after a few seconds, which the relay logs as `receiver left …` |
| **5001** | ServiceApp → `gstplayer` (GStreamer) | MPEG-TS, like 4097. Shows a soft subtitle track when ServiceApp's *embedded subtitles* switch is on |
| **5002** | ServiceApp → `exteplayer3` | **MPEG-TS and Matroska** — exteplayer3 carries its own ffmpeg demuxers. This is the player to choose for a Matroska `enigma2` template, and the only one that shows a `default`-flagged soft subtitle track |
| **1** | DVB service (tuner) | Nothing over HTTP — only useful for a recording played back later |

5001/5002 need the **ServiceApp** plugin installed on the receiver. An unknown
number is refused by the Settings save (and falls back to 4097 anywhere else),
because a service type no player answers to produces entries that zap to a
black screen with nothing in the log to explain it.

vu-movie keeps the two settings honest instead of guessing:

* the bouquet preview and the push report say which player the entries were
  written for, and warn when an enabled item's `enigma2` output writes a
  container that player cannot demux;
* binding a Matroska template to the Enigma2 output — per stream, per item or as
  the global output default — answers the same warning at save time, while the
  operator is still looking at the checkbox that caused it. It is advice, not a
  refusal: ServiceApp can be configured to hand 4097 references to exteplayer3,
  which vu-movie cannot see from the NAS.
* Writes bouquet files over **FTP** (OpenWebif has no portable file-upload API),
  using a temporary file + same-directory rename. Before changing `bouquets.tv`
  it saves one restore point and patches the existing index without removing
  satellite/favourites bouquets.
* Uses **OpenWebif only to reload** the bouquet list (`mode=2`) and verify the
  services. The receiver's FTP service must be enabled and able to write to
  `/etc/enigma2` (normally the root login on port 21). FTP is plaintext, so keep
  it on a trusted LAN. FTP is enabled by default for fresh installs; after
  upgrading an older config, enable **Settings →
  Enigma2 → use FTP for bouquet/subtitle files**.
* Preview the exact file in the UI before anything is uploaded.

#### Movie plots in the OpenPLi EPG

The **Stream → push bouquet to Enigma2** action also publishes the enabled
playlist's movie descriptions as XMLTV and requests an immediate import. This
works independently of the 5002 playback stream: the EPG times are synthetic
six-hour slots, not the actual movie start time or playback progress.

One-time setup on the receiver:

1. Install OpenPLi **EPGImport** from the receiver's package feed. The receiver
   must have writable `/etc/epgimport` and FTP access to that folder and
   `/usr/lib/enigma2/python/Plugins/Extensions/`. FTP credentials are the same
   as for bouquet pushes; the existing bouquet-only mount is not enough.
2. Push the playlist. vu-movie uploads its `VuMovieEpg` helper and its own
   `vumovie.*` files. **Restart the Enigma2 GUI once** (not automatically) so
   OpenPLi loads the helper. The queued import runs after the restart. No shell
   commands, new network listener or additional password are used by the helper;
   its frequently updated status is kept in `/tmp` rather than flash.
3. Use **Stream → check EPG import** to see the receiver's response. An
   `importing` or `queued` result is not an import success; `finished` reports
   the number of events EPGImport processed, not proof that each service mapping
   is visible. Check a movie with the box's EPG/Info button. If EPGImport reports
   zero events, check its log and its service filtering settings.

Subsequent successful playlist pushes refresh the helper's mapping and request a
new import. The helper waits for any existing EPGImport run and refreshes its
synthetic schedule daily; it targets only the vu-movie source for its automatic
runs. Leave the vu-movie source unselected in EPGImport's separate scheduled
imports: those runs do not use the helper's request marker and could read files
while a push is replacing them. The helper does not require the source to be
selected there. It never triggers an import while EPGImport's **clear old EPG
before import** setting is enabled, because that setting could remove other
services' EPG; disable it and retry/check the status. A missing or failed EPG update does
not undo a successfully pushed bouquet. A dry run never writes or imports.

Plots are stored on the stream record, so a push does not depend on live
metadata lookups:

- When a title is added to the playlist, vu-movie looks up its plot once with
  the configured TMDB/OMDB keys and stores it. If you opened the title's meta
  details first, the plot shown there is reused as-is (same lookup, no second
  request), so the EPG shows what the UI showed.
- Streams that still lack a stored plot (added before this version, or while
  no metadata key was configured) are filled in by a background backfill: once
  after startup and after every push, one lookup at a time and without a push
  deadline. The push itself only runs a short, bounded lookup as a last
  resort and stores whatever it finds, so no lookup is ever repeated.
- The push result reports how many plots are still missing; push again later to
  publish them. Unattended lookups accept only a result whose title and year
  match; a stored metadata plot takes precedence over the scraper's
  description, and titles without any match show `No plot available.`

Updating playlist membership requires another playlist push. Generated times, the number of processed events and EPG display
vary by receiver image; the actual VU+ must be tested. EPG metadata and channel
mappings contain service URLs/tokens, so restrict FTP access to a trusted LAN.
Existing non-vu-movie EPG sources and bouquet files are not replaced. Before
import, both vu-movie and the helper check for SID/TSID/ONID collisions with
other bouquet files and refuse to import rather than overwrite a different
service's EPG. If the bouquet was edited separately, push it again. Stale events
for removed titles expire normally; the helper does not clear the global EPG.

### Operations
* **Jobs** for every long action, with progress, logs and a cancel button
  (cancelling kills the underlying Chromium/ffmpeg process).
* **Full HD first, never “the highest there is”.** Wherever vu-movie picks a
  format *for* you — the automatic repair of a dead stream, keep-warm, the ▶
  preview on a search result, “+ add season” — it takes **1080p**, else the
  closest resolution below it, a higher one (4K) only when nothing at or
  under 1080p exists; a repair keeps the resolution the item already had
  when the provider still offers it. Picking a format by hand (the per-format
  buttons, “+ add all 3840×2160”) always does exactly what it says.
* **Playlist availability and recovery:** the Playlist tab's **Check streams**
  action probes each upstream with ffprobe and reports **working**, **not
  working**, **token expired**, **unverified** or **skipped**. Broken/expired
  items are automatically re-resolved: vu-movie searches the current provider
  first, then other enabled providers for the same title/year/type. A successful
  candidate replaces the saved upstream URL, headers and probe in place; the
  stable stream id/token and every existing output URL remain unchanged. Rows
  identify auto-refreshed items and update their source/quality. The scheduled
  check runs every six hours by default (first pass shortly after startup), and
  playback, download and relay-session starts perform an availability check
  before using an upstream. If recovery fails, playback returns an actionable
  503 instead of starting ffmpeg against a known-dead link. Set **Settings →
  Playlist availability** or `PLAYLIST_AUTO_CHECK`,
  `PLAYLIST_CHECK_INTERVAL_MINUTES` (15–10080) and `PLAYLIST_AUTO_REPAIR` to
  adjust it. API: `POST /api/playlist/check` accepts optional
  `{ "streamIds": ["…"], "autoRepair": false }`; omit `streamIds` to check the
  whole list. `GET /api/playlist/check/schedule` reports schedule state.
* **Ready before you press play (keep-warm + Prepare):** an availability check
  that only runs at zap time makes the box wait out the probe — and, for a
  rotted link, the whole multi-provider re-resolve — before the first frame.
  So every successful check is remembered as a proof, trusted for
  `PLAYLIST_PREWARM_TRUST_MINUTES` (default 30, capped by the signed URL's own
  `exp` when it carries one, nested bridge URLs included), and two things
  keep those proofs fresh *ahead* of playback: the **keep-warm** loop
  re-proves every enabled playlist item shortly before its trust runs out
  (serially, never against a stream somebody is watching, with exponential
  backoff after failed repairs), and the Playlist/Mobile **🔥 prepare**
  buttons start that proof on demand — tap prepare on your phone, walk to
  the TV, zap, and a row tagged **ready ▶ instant** starts without any
  re-probe. Preparing also happens automatically when a title is added to
  the playlist, when a bouquet is pushed, and for a just-created stream
  (its resolve-time probe is the first proof). If a trusted link dies
  mid-window anyway, the failed relay session forgets the proof, so the
  next play re-checks instead of repeating the failure. Toggle with
  **Settings → Playlist availability** or `PLAYLIST_PREWARM` /
  `PLAYLIST_PREWARM_TRUST_MINUTES` (2–240). API: `POST /api/playlist/prepare`
  and `POST /api/playlist/items/<id>/prepare` (plus
  `POST /api/streams/<id>/prepare`) answer `202` immediately and work in the
  background (`{"wait":true}` blocks until ready);
  `GET /api/playlist/readiness` reports each item's
  `ready | preparing | stale | failed` state, when it was proved, and how
  long it stays trusted.
* **Live log view** in the UI (`/api/events`, SSE) with level/component filters —
  made for "why is this film not playing" debugging.
* **Detailed, levelled, component-tagged logging** in the container log too
  (`docker logs -f vu-movie`), including the full ffmpeg command for every stream.
* Postgres (with migrations) or **in-memory mode** when no database is reachable —
  the app degrades instead of refusing to start, and `REQUIRE_DB=true` flips that
  to a hard failure if you prefer.
* **"Nothing resolved — why?" answered in one line.** When a resolve ends with zero
  candidates the app probes a control host and compares the container's DNS answers
  with public resolvers, then reports a verdict: `no-egress`, `tls-intercepted`
  (a proxy re-signing TLS), `dns-filtered`, `tls-or-ip-block` (SNI/JA3 filtering) or
  `service-unreachable`. Set `DIAGNOSE_ON_FAILURE=false` to skip the ~4 s probe.

---

## Daily use

1. **Search** a title, pick the site result, press **Scrape stream**.
2. Pick a candidate (quality/mirror) → **Create stream**.
3. Copy the **play URL** into VLC, or press **Open in VLC**.
   The transcode profile on the right changes the URL's behaviour live
   (`?q=720&bw=1500` overrides work too) and shows the resulting ffmpeg command.
4. Press **Subtitles**, search NL/EN, attach or download — or push it to the Duo2.
5. Press **Push to Duo2** to add the title to the bouquet (it appears in the
   channel list without a reboot).

### Per-output transcode templates

The **Transcode templates** tab holds a library of named FFmpeg commands. Each
template can be assigned to one of the seven output slots independently, so a
single title can hand out a 1080p HEVC pass-through to VLC, a 720p H.264
re-encode to the VU+ Duo2, an HLS playlist to the browser, and a passthrough
Matroska to the download button — all from the same upstream. The relay picks
the right template per request URL:

| Slot           | URL                                | Typical use                              |
| -------------- | ---------------------------------- | ---------------------------------------- |
| `vlcTs`        | `/s/{token}/{slug}.ts`             | Desktop VLC / generic TS player          |
| `vlcMkv`       | `/s/{token}/{slug}.mkv`            | Desktop VLC, MKV                         |
| `m3u8`         | `/s/{token}/{slug}.m3u8`           | Browser HLS                              |
| `m3u`          | `/s/{token}/{slug}.m3u`            | M3U playlist                             |
| `enigma2`      | `/s/{token}/{slug}.ts.enigma2`     | VU+ Duo2 (bouquet service-ref)           |
| `direct`       | `/s/{token}/direct.{ext}`          | 302 to the upstream URL when safe        |
| `download`     | `/dl/{token}/{slug}.{ext}`         | Saved-to-disk copy                       |

**The template decides the container, and the server follows it.** A Matroska
template (`-f matroska`) bound to the `vlcTs` slot makes `/s/{token}/{slug}.ts`
deliver Matroska — that is a supported choice, not a mistake. Two things keep
players honest about it:

- the response is labelled with what FFmpeg really writes, so a `.ts` link you
  already saved in VLC keeps working (`Content-Type: video/x-matroska`);
- the **complete playlist** publishes the matching extension — the entry is
  `…/{slug}.mkv` when the VLC output writes Matroska — because IPTV apps (and
  VLC itself, when it sniffs) trust the extension more than the header.

The same rule applies to the direct/seekable link and to downloads: their
`Content-Type` comes from the file's own magic bytes (or from the finished
FFmpeg command), never from the extension in the URL. A Matroska file announced
as MPEG-TS is the failure that looks like "VLC loads the playlist, sweeps its
seek bar for ten seconds and then sits at 00:00 without ever showing a frame".

A stream can also override any individual slot from the Stream tab
("FFmpeg template per output") without changing the others. The bouquet builder
writes `.ts.enigma2` URLs (not a query parameter) because `encodeE2Url` strips
the query string when it builds the service reference — a 720p H.264 template
bound to the `enigma2` slot is what actually runs on the Duo2.

That slot is also the one whose **container must suit the box's player**, since
it cannot be renamed to `.mkv` the way the slots above can: a Matroska template
plays on service type 5002 (exteplayer3, which demuxes it itself) and shows a
black screen on 4097/5001 (GStreamer). Both the template editor and the
Settings save say so when it happens — see
[Enigma2 bouquet](#enigma2-bouquet).

The **browser preview is an eighth output** (`web`, URL `/s/{token}/{slug}.ts.web`).
It is the one slot no template can be assigned to — see below.

#### The web preview (the browser player)

The ▶ **preview** button in the Playlist tab (and the `/watch/{token}` page) does
not play an FFmpeg template's output. The player is
[mpegts.js](https://github.com/xqq/mpegts.js): it transmuxes MPEG-TS into
fragmented MP4 and feeds that to Media Source Extensions, so what can be played
is decided by **the browser in front of the stream** — not by VLC, not by the
Duo2, and not by the template the item carries.

Before playback starts the page asks its own browser what it can decode
(`MediaSource.isTypeSupported` over H.264/HEVC/AV1/VP9 and
AAC/AC-3/E-AC-3/Opus/MP3) and hands that report to the relay as a query string —
a query, because a plain `<video src>` fallback can carry it too:

```
/s/{token}/{slug}.ts.web?codecs=1&vcodecs=avc1,hvc1&acodecs=mp4a,ac-3
```

The relay answers with a session that

* **drops every subtitle** — no sidecar `.srt`, no source track, no
  `-c:s dvbsub`: the command always carries `-sn -dn`. A text track cannot be
  muxed into TS at all, a DVB bitmap track makes the browser transmuxer fail, and
  the preview player has no subtitle UI;
* **ignores the item's and the global templates** for every other slot (they are
  written for the receiver — DVB subtitles, HEVC, AC-3). The guided profile
  builder runs instead, so the item's resolution cap and bitrates still apply;
* **copies what the browser can play and re-encodes the rest**: H.264 video plus
  a supported audio track is a plain remux (no CPU at all), anything else becomes
  H.264 + AAC (VAAPI when the NAS has it, libx264 otherwise). HEVC/AV1/VP9 always
  transcode, even in a browser whose MediaSource claims support, because
  mpegts.js only transmuxes H.264 reliably.

The modal prints the verdict under the video — `playing — web preview: transcode
hevc → h264 + transcode eac3 → aac, subtitles dropped (… support)` — together
with the exact preview URL, so a surprise transcode is explained in the player
instead of in the log. `GET /api/streams/{id}` returns the same as
`session.webDecisions` (`{ copy, reported, video: { source, family, supported,
action }, audio: { … }, subtitles: 'dropped', reasons }`).

Subtitles therefore never show in the web preview, by design, and the relay says
so once per session (`web preview profile for stream …: … subtitles dropped`).
The `.ts`/`.mkv` URLs are unaffected: the same modal's **open in VLC** plays the
`.ts` URL with the item's template and its subtitle track, and *Watch in browser*
in the URLs panel shows the preview URL for a bug report.

#### Building the command from fields

The template editor is not just a text area: it carries the same structured
parameter set as the sibling project
[stalker-proxy-manager](https://github.com/birdy1974/stalker-proxy-manager), so
a template can be assembled from dropdowns instead of memory. Every control
rewrites the command live, and editing the command by hand fills the controls
back in — an old hand-written template opens editable:

| Group | Parameters |
| ----- | ---------- |
| Video | `hw_accel` (none/VAAPI/QSV), `device`, `resolution` (source, 360p–4320p, `WIDTHxHEIGHT`, `900p`), `aspect`, `video_codec`, `vf_preset` (17 deinterlace / diagnostics filters) |
| Rate control & VAAPI tuning | `video_bitrate`, `maxrate`, `bufsize`, `fps`, `gop`, `profile`, `level`, `rc_mode` (AUTO/CQP/CBR/VBR/ICQ/QVBR/AVBR), `global_quality`, `low_power`, `async_depth` |
| Audio | `audio_codec`, `audio_bitrate`, `audio_channels`, `audio_rate`, `audio_gain` (volume change, -12 to +12 dB) |
| Subtitles | `subs` (drop / DVB bitmap — copies the source's own DVB/PGS bitmaps into TS / copy all — Matroska only) |
| Output | `output_format` (mpegts / matroska / hls — the template's container) |
| Extra | `extra_input`, `extra_output` raw flag boxes |
| Advanced | one row per flag: `-rw_timeout`, `-reconnect*`, `-probesize`, `-analyzeduration`, `-thread_queue_size`, `-fflags`, `-err_detect`, `-user_agent`, `-referer`, `-preset`, `-crf`, `-tune`, `-threads`, `-fps_mode`, `-max_muxing_queue_size`, `-muxdelay`, `-flush_packets`, `-mpegts_flags`, `-hls_time`, `-hls_init_time`, `-hls_list_size`, `-hls_flags`, `-live`, `-metadata`, `-bsf:v`, or any custom flag with its own value |

**Volume change** (`audio_gain`) is a slider in dB for the audio of that
template: +6 is about twice as loud, -6 about half. It re-encodes the audio, so
the encoder cannot be `copy` (AC-3 suits the box), and that costs a little CPU
on the NAS. A boost is followed by a limiter just under full scale, so peaks do
not clip. With the audio copied or removed the level is not applied, and the
editor says why. A template whose extra flags already carry an audio filter
(`-af`) keeps that filter as written, and the level change is not added.

The fields are stored next to the command they produced, and the server renders
the command from them, so what the editor shows is exactly what the relay runs.
A disabled template ("Available for playback" off) stays in the library but is
never picked for an output — every lookup falls through to the next binding.

Two pure endpoints back the editor (and are handy from `curl`):

```bash
# fields → command
curl -s localhost:8080/api/ffmpeg/templates/build -H 'content-type: application/json' \
  -d '{"container":"mpegts","options":{"video_codec":"h264_vaapi","hw_accel":"vaapi","resolution":"720p","video_bitrate":"4000k"}}'
# command → fields
curl -s localhost:8080/api/ffmpeg/templates/parse -H 'content-type: application/json' \
  -d '{"command":"ffmpeg -i <url> -vf scale=640:360 -c:v libx264 -c:a aac -f mpegts pipe:1"}'
```

`GET /api/ffmpeg/templates` returns the parameter `schema` as well, which is
what the browser draws the form from — the field list lives in exactly one
place (`src/core/ffmpeg-options.js`).

Hand-editing `/config/vumovie.json`? A template record looks like this — the
`options` object is the same parameter set the editor shows, and the stored
`command` is re-rendered from it on the next save:

```jsonc
"transcode": {
  "ffmpegTemplates": [
    {
      "id": "vaapi-720",
      "name": "VAAPI 720p H.264",
      "container": "mpegts",
      "description": "what the VU+ Duo2 gets",
      "enabled": true,
      "output": { "enigma2": "vaapi-720" },
      "options": {
        "hw_accel": "vaapi", "device": "/dev/dri/renderD128", "resolution": "720p",
        "aspect": "16:9", "video_codec": "h264_vaapi", "video_bitrate": "4000k",
        "maxrate": "4400k", "bufsize": "8000k", "fps": "25", "gop": "50",
        "profile": "high", "level": "4.0", "rc_mode": "VBR", "low_power": true,
        "async_depth": "4", "audio_codec": "ac3", "audio_bitrate": "384k",
        "audio_channels": "2", "subs": "dvb", "output_format": "mpegts",
        "advanced": [{ "flag": "-rw_timeout", "value": "10000000", "side": "input" }]
      },
      "command": "ffmpeg … -f mpegts pipe:1"
    }
  ],
  "defaultFfmpegTemplateId": "vaapi-720",
  "ffmpegDefaults": { "vlcTs": "vaapi-720", "enigma2": "vaapi-720" }
}
```

---

## Configuration

Precedence: **environment** (`.env` / compose) → `/config/vumovie.json` (written by
the Settings page) → built-in defaults. Everything can be changed in the UI; the
docs for each knob are in [.env.example](.env.example) and
[config/vumovie.example.json](config/vumovie.example.json).

### Editing `/config/vumovie.json` by hand

* **Options are nested, never dotted.** Write
  `"scraper": { "flaresolverrUrl": "http://flaresolverr:8192" }` — not
  `"scraper.flaresolverrUrl": "…"`. JSON has no dotted paths and nothing reads a
  flat `"a.b"` key, so the dotted spelling was silently ignored (and, worse,
  unmasked: `publicConfig()` masks secrets by path, so a flat `"db.url"` printed
  the Postgres password in the log banner). Such keys are now folded into the
  nested objects when that spot is empty, kept out when it is already set, and
  **named in a warning at boot** either way; unknown keys are dropped with a
  warning too. Saving from the Settings page rewrites the file in the correct
  shape, so the warning disappears after the first save.
* **Only ask for a URL where a URL belongs.** A copied example line kept as the
  *value* (e.g. `"flaresolverrUrl": "# e.g. http://flaresolverr:8191 (profile: cf)"`)
  is not a URL; the app reports it as *"the configured FlareSolverr URL is a
  comment, not a URL"* instead of pretending the variable is unset.
* **Types are forgiving.** `"8080"` / `"true"` in a hand-edited file are coerced
  to the type the option's default has, so they cannot end up compared or added
  as strings.
* A broken file never stops the container: it is logged and defaults + env win.

### Password-protecting the UI (Settings → Application)

`APP_USERNAME` + `APP_PASSWORD` — or the *Application* card in Settings — put the
web interface and every `/api/…` call behind HTTP basic auth. The playable
endpoints stay open on purpose: VLC, the Duo2 and IPTV apps cannot send a
password, so they carry an unguessable token in the path instead
(`/s/<token>/…`, `/hls/…`, `/dl/…`, `/pl/<token>/…`, `/xtream/<token>/…`, and
`/api/health` for the container healthcheck).

* **The login applies the moment it is saved.** The server reads the credentials
  from the live configuration on every request, so there is no
  `docker compose restart` between entering a password and being asked for it —
  the browser's own login dialog appears on the next request. (The *port* on the
  same card does need a restart; nothing can re-bind the listening socket.)
* **Both fields are needed.** A username with an empty password is treated as
  *no login* rather than as a locked one: an empty password cannot be typed, so
  enforcing it would lock everybody out of the only screen that can undo it.
  The same goes for a password without a username. Either field empty leaves
  the UI open — and because the browser then never asks for a password, both
  the boot log and the Settings save point that out.
* Clearing the username switches the login off and leaves the stored password
  alone; emptying the password does the same and keeps the username.

The ones that matter most on a DS918+:

| Variable | Default | Why |
|---|---|---|
| `TRANSCODE_MODE` | `auto` | `copy` never encodes; `vaapi` forces hardware encode |
| `ALWAYS_TRANSCODE` | `false` | `true` re-encodes even a perfect source |
| `MAX_CONCURRENT_TRANSCODES` | `1` | the J3455 cannot do two 1080p encodes |
| `DEFAULT_RESOLUTION` / `DEFAULT_VIDEO_BITRATE` | `1080` / `8000` | the requested 1080p H.264 VAAPI target is 8 Mbit/s |
| `DEFAULT_AUDIO_BITRATE` / `DEFAULT_AUDIO_CHANNELS` | `192` / `6` | AAC audio target from the supplied MPEG-TS command |
| `DEFAULT_FPS` | `25` | fixed output rate for the requested live-transcode profile |
| `VAAPI_DEVICE` | `/dev/dri/renderD128` | passed through by `docker-compose.yml` |
| `BROWSER_CONCURRENCY` | `1` | one headless Chromium is ~300 MB |
| `SOURCE_CHECK_INTERVAL_MINUTES` | `15` | every N minutes **every** source — disabled ones included — is tested once: it passes only when it hands out a **playable stream** (one of its search results resolves to a candidate that ffprobe finds video in), not merely when its search page answers. A pass enables it, a miss disables it until a later test gets a playable stream (a source that errors during a normal search also sits out the next one). `0` turns the periodic check off. The Search tab's **🧪 Test now** button runs the same test on the sources you ticked. Also in Settings → Scraper |
| `SEARCH_WAIT_MS` | `12000` | how long a search page may take to render its result cards (recipes can override it per source with `search.waitMs`); the search stops as soon as the cards stop growing |
| `DB_SLOW_QUERY_MS` | `1500` | warns when one query is slower; the first read after a start is cold-disk I/O, not a database fault |
| `ENIGMA2_HOST` | — | your Duo2, e.g. `192.168.1.50` |

---

## Docker

* `Dockerfile` — multi-stage, `node:22-bookworm-slim`, **system Chromium**
  (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`, so no 300 MB browser download), ffmpeg,
  VA-API drivers (iHD with i965 fallback), `vainfo`, `tini`, `unzip`/`7z`/`unrar`.
  contrib + non-free are enabled in both apt source formats (`debian.sources` and
  classic `*.list`), which is what makes the non-free iHD driver and the
  RAR4/RAR5-capable `unrar` installable; optional packages are installed through a
  tolerant helper so a package rename cannot break the build, and the build then
  **verifies** `ffmpeg`/`ffprobe`/`chromium`/`tini` are present. The build also
  **fails loudly if `public/` is missing** and falls back to `npm install` with a
  warning if `package-lock.json` is absent; `package-lock.json` is committed, so
  `npm ci` is the normal path.
* `docker-compose.yml` — the app, `postgres:16-alpine`, and an always-started
  FlareSolverr service. Its API listens on port `8192` inside the container and
  is published on NAS port `8193` by default (`FLARESOLVERR_HOST_PORT` in
  `.env`); containers on the Compose network
  use `http://flaresolverr:8192`. Browser searches that hit a Cloudflare/security
  challenge automatically retry through the configured `FLARESOLVERR_URL`; the
  solved page is parsed as static HTML and its cookies are imported into that
  site's browser context. Do not forward this unauthenticated API to the public
  Internet.
  If `FLARESOLVERR_URL` is empty or malformed, vu-movie says so at startup and
  in `GET /api/health` (`flaresolverr`: configured / reachable / version / hint)
  instead of only complaining on the first Cloudflare page.
  It is a **sidecar, not a dependency**: the app starts without it (only
  Cloudflare-protected sources degrade, with a "FlareSolverr is not reachable"
  log line). The service runs with `shm_size: 512m` and a 1.2 GB memory limit
  because Chromium cannot start in Docker's 64 MB `/dev/shm` default — the
  symptom when it can't is `Error getting browser User-Agent … Read timed out`
  and a container that restart-loops. `sh scripts/doctor.sh` section 6 checks
  all of that (restart count, `/dev/shm` size, reachable API) for you; to pin a
  known-good image set `FLARESOLVERR_IMAGE=flaresolverr/flaresolverr:v3.3.21`.
* Health: `GET /api/health` (also wired into the container healthcheck). It
  also reports process memory (`memory`), live sessions with their upstream
  cache sizes, and every upstream proxy — see
  [docs/MEMORY.md](docs/MEMORY.md) for what a movie costs, what is released
  when it stops, and how to tell a real leak from Linux page cache and the
  allocator's high-water mark on DSM.
  The receiver is **not** contacted by this endpoint — it reports the last known
  state only. The container healthcheck (every 30 s) and the dashboard (every
  15 s) both read `/api/health`, and a VU+ should not be woken up that often for
  a value that changes roughly never. The box is checked on demand
  (`GET /api/enigma2/status`, the *test connection* button) and before every
  bouquet push (FTP is checked first; OpenWebif reachability is advisory because
  it is only used for reload/verification); reachability is logged when it
  **changes**, not per poll.

```bash
docker compose logs -f vu-movie          # structured app logs
docker compose logs -f flaresolverr      # Cloudflare solver logs
docker compose exec vu-movie vainfo      # what the GPU actually supports
docker compose exec vu-movie ffmpeg -hwaccels
```

## Verifying your NAS's hardware after deployment

```bash
sh scripts/doctor.sh                                      # ← start here: one command, every check
docker compose exec vu-movie vainfo                       # driver + codecs
curl -s localhost:8080/api/diagnostics/ffmpeg             # timed report (also a button in the UI)
curl -s localhost:8080/api/health | jq .health.hwaccel    # what the app detected
curl -s "localhost:8080/api/config/hwaccel/test" -X POST  # runs a 2 s VAAPI self-test
```

`scripts/doctor.sh` checks the container, `/dev/dri` on the NAS *and* in the
container, how long `ffmpeg -version` takes, which VA-API driver (iHD/i965)
really encodes, and prints what the app itself reports.

If `vaapi` shows `false`, check `docs/SYNO.md` → *VAAPI permissions*. The app
keeps working either way (software encoding) — unless the log says ffmpeg is
unusable, in which case nothing can be transcoded *or* copied:

| Log line | Meaning | What to do |
|---|---|---|
| `ffmpeg did not answer in time — this is a TIMEOUT, not a missing binary` | the binary exists but a cold/busy NAS volume was too slow for the probe (30 s ceiling, `FFMPEG_PROBE_TIMEOUT_MS`) | nothing: the check is retried automatically and hardware detection re-runs. Never cached as "missing" |
| `ffmpeg is not usable … /usr/bin/ffmpeg was not found inside the container (ENOENT)` | the process is **not running in the vu-movie image** — the image cannot even be built without ffmpeg. The log's `why:` field says which case it is: the app runs on the host (no `/.dockerenv`), a container of another image (plain `node`, or Container Manager started the wrong image — `docker inspect -f '{{.Config.Image}}' vu-movie`), or a damaged/partly pulled copy | recreate it from `docker-compose.yml` (`docker compose up -d --build`, or `docker compose pull && docker compose up -d`); `sh scripts/doctor.sh` §3 prints the verdict |
| `GET flaresolverr failed … getaddrinfo EAI_AGAIN flaresolverr` / `ENOTFOUND flaresolverr` | DNS does not know the name `flaresolverr`: it only exists for containers on the compose network `vu-movie`. Together with the ENOENT line above it means the app is running outside the compose project | run it from the project (`docker compose up -d`), or set `FLARESOLVERR_URL=http://<NAS-IP>:8193` (the published port). `ECONNREFUSED` instead means the name resolved and the sidecar is down or still starting |
| `iHD cannot encode on this box — trying the next driver` | normal on a DS918+: iHD installs but does not initialise on Apollo Lake | nothing: the app self-tests i965 and pins it (`LIBVA_DRIVER_NAME` may stay empty) |
| `no vaapi encode pipeline worked — using software encoding` | no driver could encode | `sh scripts/doctor.sh`, then check permissions on `/dev/dri` in `docs/SYNO.md` §2 |

A failed ffmpeg check is **never** written into `/config/hwaccel.json` as the
truth: negative results are re-tested (and ignored on startup), positive ones are
cached for a week.

---

## Development

```bash
npm install          # express + pg + playwright-core only
npm test             # unit tests, 8 files in parallel (mostly waiting on timers/sockets, so ~25 s)
npm run check        # node --check on every source file
npm run dev          # nodemon-style watch with debug logging
LOG_LEVEL=debug npm start
```

See [docs/MOVIEBOX-TUI-COMPARISON.md](docs/MOVIEBOX-TUI-COMPARISON.md) for how this
app's title selection and stream fetching compare to the MovieBox-TUI reference client,
and for the failure-verdict table (`no-egress` / `tls-intercepted` / `dns-filtered` /
`tls-or-ip-block`) that tells you which layer is broken when a resolve fails.

CI (`.github/workflows/docker-publish.yml`) runs the same `npm run check` +
`npm test`, then builds the image. The ~350 MB apt/Chromium/ffmpeg layer is
cached in two places: `ghcr.io/birdy1974/vu-movie:buildcache` (written on every
push to `main`, read by every run including PRs — never evicted) and the
per-branch GitHub Actions cache. Only a `Dockerfile` change rebuilds that layer.

Useful endpoints while debugging: `GET /api/health`, `GET /api/logs?level=warn`,
`GET /api/events` (SSE), `POST /api/find/resolve`, `GET /api/streams/:id/command`
(prints the exact ffmpeg command line the relay would run).

### Repo layout

```
src/core/       log, config, db+repo, job queue, media (ffmpeg probing + VAAPI),
                ffmpeg-options (template fields → command → fields)
src/scrapers/   http, headless-Chromium sniffer, recipes, registry, MovieBox client,
                failure diagnostics (DNS/egress/TLS verdicts)
src/streams/    stream store (tokens/URLs), relay (ffmpeg sessions), downloads, M3U
src/subtitles/  7 providers + custom templates, SRT/VTT/encoding tools, fit ranking + moviehash, receiver push
src/enigma2/    bouquet builder + atomic FTP writes; OpenWebif reload/verification
src/http/       REST API + server (static UI, playable /s, /dl, /hls, /watch)
public/         the entire UI (no build step): index.html, app.js, style.css
migrations/     SQL schema (applied automatically at startup)
test/           unit tests
```

## Legal / etiquette

`vu-movie` is a personal proxy for streams you are allowed to watch. It does not
host or index anything, it has no catalogue, and it stores no video. Scraping and
transcoding rules differ per jurisdiction — make sure what you do with it is legal
where you live, and respect the terms of the sites you point it at. The Docker
image contains no credentials; API keys stay in your own `/config`.

## Licence

MIT.
