# Architecture

Static PWA + managed backend on free tiers, exactly the class of system Rubber proved (spec §2,
§10). This page records the decisions that are not obvious from the code.

## One interface, two backends

`src/backend/types.ts` defines `Backend`. Every screen talks only to it.

| | Mock (`src/backend/mock`) | Supabase (`src/backend/supabase`) |
| --- | --- | --- |
| Server rules | `Engine` (`src/core/engine.ts`) run in the browser | SQL functions (`supabase/migrations/0001_siosia.sql`) |
| Durable state | one JSON document in `localStorage`, every call under a Web Lock (atomic across tabs) | Postgres tables, RLS, all writes through `SECURITY DEFINER` functions |
| Realtime | `BroadcastChannel` + in-tab bus with presence TTL | private Realtime channels, Broadcast from Database |
| Identity | per tab (`sessionStorage`) → two tabs = two users | 2.12: one account per person — a 6-digit email code or Google; anonymous sessions only during the migration window |
| Used by | demo deployments (`?backend=mock`), unit/integration/e2e tests | production |

The `Engine` is the reference implementation; the SQL is its twin. Both are tested: the engine by
`tests/unit/engine.test.ts`, the SQL by `tests/unit/sql-backend.test.ts` (the real migration in
PGlite). Change a rule → change both.

## Dispatch without storing positions: ping + pull

The spec wants broadcast dispatch to every idle driver within 8 km (§6) **and** no stored
positions (FR-043). The server therefore never learns where drivers are except for an instant:

1. `request_ride` inserts the ride; a trigger sends a **data-less `ping`** on the `drivers` topic.
2. Every online driver's phone answers immediately with `heartbeat(coarse lat, lng)`.
3. The function computes the distance to each open request's pickup, creates an offer when the
   driver is eligible (online, fresh, idle, not the rider, not excluded, ≤ 8 km) and forgets the
   position. Offers reach the driver as a `changed` event on `user:<id>`.

Heartbeats also run every 4 s while online, so a driver who comes online or finishes a trip pulls
open requests (§6 rule 4) and liveness is known:

| Silence | Effect |
| --- | --- |
| > 12 s | the driver's cards are withdrawn; a request from the same user is no longer refused (FR-005 applies to live sessions only) |
| > 60 s, idle | the driver is set offline (a short screen lock is tolerated) |
| > 15 min, accepted/arrived (booked: also not before 15 min after the booked time) | the ride is re-dispatched without them (§12 says 60 s; iPhones pause the app — see the deviations); an `in_progress` ride waits |

A card withdrawn for a driver-side reason (went offline, went silent, won another ride) is offered
again once the driver is eligible; a lapsed countdown comes back after `offer_retry_s`
(0 = never); a decline holds for the rest of that online session. Going online (offline → online)
and **Show requests** (`siosia_refresh_offers`) clear the driver's declined/lapsed cards on open
requests, so every pending request in range is offered again at once (one card, the rest queued).
Only a driver who cancelled after accepting stays excluded from that ride. Heartbeats and Show
requests also return `nearbyRequests` — open requests within the dispatch radius of the coarse
position sent with that call (counted, never stored).
`driver_status` holds only `online` and `last_seen` — no coordinates. Dispatch pings are never
dropped on the client: a ping that arrives while a heartbeat is in flight triggers one more.

## Server-side guarantees

- **Atomic claim**: `UPDATE rides SET status='accepted', driver_id=… WHERE id=… AND status='requested' AND round=…`.
  The loser gets `taken`. Partial unique indexes: one active ride per rider and per driver, one
  `offered` card per driver.
- **Lifecycle**: every transition checks the current status and the caller (§5 table).
- **Fare** computed in SQL from the estimate (never shorter than the straight line), frozen on the
  row; re-dispatch keeps it.
- **Expiry** "on read": every API call runs `siosia_sweep()` (offer timeouts, request expiry,
  stale and lost drivers); `pg_cron` also runs it every 10 s when available.
- **Clock skew**: countdowns use `serverNow` returned with every state (smoothed offset).
- **Access**: clients cannot read or write any table directly (RLS is enabled as a second line);
  the functions return only what each party may see, so no other user's id ever reaches a client.
  Realtime topics are private — `ride:<id>:<round>` only for that assignment's two parties while
  active (a re-dispatch opens a new topic, so a removed driver hears nothing more), `user:<id>`
  only for that user, `drivers` presence writable only by online drivers.
- **Race-safe sweep**: expiry and lost-driver re-dispatch lock their candidate rows
  (`FOR UPDATE SKIP LOCKED`) and update only if the ride is still in the expected status, so a
  concurrent Accept, Start or Cancel always wins.
- **Presence privacy**: nearby-car presence uses a random key per idle period, never the user id,
  so a rider cannot follow one driver over time.

## Client cadences (budget levers, `src/core/defaults.ts`)

| Stream | Cadence |
| --- | --- |
| Live position to the other party | every 3 s or 25 m, keep-alive 5 s, immediate resend when the peer joins. A peer that leaves the channel loses its marker within 10 s; a silent rider's pin is also dropped after 10 s, while a silent driver stays as a greyed "last seen" car (§12 screen lock) |
| Nearby-cars presence (coarse ~100 m) | every 30 s or 200 m, idle drivers only |
| Driver heartbeat | every 4 s while online |
| Rider state poll (backs up realtime, runs expiry) | every 5 s during an active request/ride |
| Routing | ≤ 1 req/s; during a trip re-route only on > 100 m deviation, ≤ 1 per 10 s |
| Geocoding | explicit Search / pin drop only, ≤ 1 req/s, cached per session |

## Deviations from the spec, on purpose

- **Requests stay open 20 minutes** (spec: 3 min), set per deployment by
  `app_config.request_expiry_s` (30 s – 2 h) — operator decision of 2026-10-10. Because requests
  live that long, a card a driver *let lapse* is offered to them again after
  `app_config.offer_retry_s` (default 120 s, 0 = never) while the request is open. The rider's
  screen shows until when it keeps looking.
- **Declines are not permanent** (spec §6: final) — operator decision of 2026-10-10. A driver who
  goes online reviews every pending request nearby again, including ones they declined or missed
  earlier, and **Show requests** on the driver screen does the same on demand, next to a live
  count of pending requests nearby. Within one online session a Decline holds until the driver
  taps Show requests.

- **Master profiles** (operator decisions of 2026-10-11; the spec has one profile per device): a
  shared identity opened by a link `#master=<token>` (`master_profiles`, token stored as SHA-256,
  `siosia_join_master`). The link replaces the invite code; the phone's own anonymous user joins
  the profile (`profiles.master_id`) and takes its nickname and icon in one `role`: a **rider**
  profile cannot drive (`rider_only`), rides at `fixed_fare` and starts from
  `default_pickup` / `default_dropoff`; a **driver** profile cannot ride (`driver_only`) and gets
  its preset `vehicle`. The other party sees the icon next to the nickname and as the map marker.
  The fragment never reaches the web server and is removed from the address bar on arrival.

- **Home Screen app on iOS** (operator request of 2026-10-11): iOS gives a Home Screen web app its
  own storage, so the browser's anonymous session is not there. A one-time **move code**
  (`account_transfers`, SHA-256, 30 min, rate-limited like invite codes) moves the profile, history,
  ratings, vehicle and master link to the app's account (`siosia_redeem_transfer`). Web apps get no
  background execution on iOS; drivers keep the app open while on duty.
- **A driver's app going quiet on a ride** (fix of 2026-10-20, after a rider lost a booked ride's
  driver twice): an iPhone pauses Siosia whenever its screen locks or another app (Apple Maps from
  *Navigate*) is in front, and that drops the realtime connection exactly like a closed app. So (1)
  an *accepted* / *arrived* ride is re-dispatched only after **15 min** without contact (spec §12:
  60 s; `SERVER.rideDriverLostS`, a booked ride also not before 15 min after its time); (2) the
  rider keeps the driver's car greyed at its last position with *last seen … ago* and a note that
  the ride is still on (spec §12 "driver's screen locks") — it disappears only on an explicit stop
  or when the ride ends; (3) a rider's cancellation is not counted once Siosia has given up on the
  driver (the ride searches again with `cancel_reason = 'driver_lost'`); before that it counts as
  usual.
- **Rides booked in advance** (operator request of 2026-10-11): status `scheduled` with
  `scheduled_for`; drivers take bookings (`driver_id` while still scheduled, no overlaps); the sweep
  starts a taken booking (`accepted`, driver on duty) `booking_lead_min` before, opens an untaken one
  to normal dispatch `booking_open_min` before, and gives up 15 min after the booked time.
- **Driver standby**: iOS gives web apps no background execution, so an online driver whose
  app went quiet stays on standby (`driver_status.standby_until`, extended by heartbeats,
  `driver_standby_h` hours, ended by explicit offline) and gets a `request_new` push for each new
  or re-opened request (no position needed — positions are never stored); opening the app brings
  them back online. Drivers whose app is in front (heartbeat < 6 s ago) are skipped.
- **Notifications** (Web Push): `push_subscriptions` per device, events queued in `push_outbox` by
  the server functions and the sweep (only for users with a subscription), sent by the Edge Function
  `push-dispatch` (VAPID secrets there) every minute or on insert. Texts EN/PL live in
  `supabase/functions/_shared/push-text.ts`, shared with the demo backend, which shows its events in
  the page.

- Rider position is sent from **acceptance** (not while still `requested`): nobody can receive it
  before a driver is assigned, so sending earlier would only spend budget and widen exposure.
- An extra offer status `queued` implements "one card at a time, others queue" (§6 rule 5).
- A driver cancelling after *I've arrived* for a reason other than no-show re-dispatches the ride
  (same as before arrival) — the diagram only lists no-show; the reason list of FR-024 implies it.
- Membership is enforced per user server-side; the per-device invite prompt is enforced by the
  client (the device id is not part of the JWT).

## 2.0: a schedule of services next to the rides

Siosia 2.0 (`siosia-spec-v2.0.md`) adds appointments — *Learning*, *Childcare* — between people
of the group, with rides as part of them. The ride engine of 1.x is unchanged; everything new sits
beside it and reuses its bookings.

**Screens.** The start screen S1 is *Siosia* (catalog C1) / *Planned* (P1) / *History* (H1); the
v1 rider and driver screens are reached from the catalog. Navigation is a screen stack in the
store (`home | catalog | planned | history | ride | drive`, browser back returns to S1); requests,
appointments, the profile and the vehicle are panels over it. An active ride, an offer card or an
online driver *holds* its screen (V1): links and buttons that would leave it are ignored, and
leaving D1 online asks to go offline first. Launch opens S1 unless a held screen applies; `?open=`
(planned / history / siosia) and `?mode=` open a screen once and are removed from the address bar.
A notification tapped while the app is open reaches it as a `siosia-open` message from the
service worker.

**Catalog.** `app_config.services` (jsonb, set by the operator with `siosia_set_services`; entries
are disabled, never deleted) holds `ride` (kind `ride`) and the `time` entries with names and
descriptions in EN and PL, icon, duration rule, optional price and whether a place is needed.
Providers turn `time` entries on in `profiles.offers` (a master profile's preset in
`master_profiles.offers` wins). The catalog lists who offers what by **public id**
(`profiles.public_id`, random) — no user id ever reaches a client (FR-143).

**Appointments and series.** `appointments` (client, provider, entry, wall-clock start, duration,
place, note, frozen price, status `requested → accepted | declined | expired → done`, `cancelled`
with who and why, reminders sent) and `appointment_series` (rule weekly / every 2 weeks, count,
ride templates). A repeating request creates the series and every occurrence at once, wall-clock
in the deployment's time zone (`siosia_add_weeks` / `addWeeksWallClock`: a weekly 16:00 stays
16:00 across the DST change). Accept on a series accepts every occurrence that doesn't clash with
the provider's accepted appointments or taken bookings and declines the others, in one
notification each way. *All remaining* cancels every future occurrence (FR-109). "In progress" is
derived; `done` and `expired` are set by the sweep (`siosia_sweep_appointments`, first thing in
`siosia_sweep`).

**Rides as part of a service.** An attached ride is a v1 advance booking with `appointment_id`,
`leg` (there / back) and the passenger being one of the two parties
(`siosia_book_ride` 8-argument overload, at most one live ride per leg and passenger). It lives
the v1 booking life untouched; the appointment shows a summary per ride — pending, confirmed,
done, failed — and the rides trigger tells the *other* party when it changes
(`appt_ride_taken` / `_lost` / `_failed`). Drivers see a plain booking. On a series the ride is a
**template** (passenger, leg, places, offset from the start or end); the sweep books it for every
accepted occurrence once its pickup is within `booking.maxDays` (`siosia_materialize_templates`,
bookings marked `auto_booked`, outside the daily booking limit). Cancelling an appointment cancels
its rides that have not started, with reason `appointment_cancelled`.

**Reminders.** The sweep queues one `appt_reminder` per party per slot of
`app_config.appt_reminder_min` (default `{1440,120}`) once `now ≥ start − slot`, skipping slots
already past when the appointment was requested, and records them in `appointments.reminded`.
The words of every notification — and of the status chips and ride lines in Planned — come from
one module, `supabase/functions/_shared/push-text.ts` (V8), so the app shows exactly what the
reminder says.

**Calendar.** `supabase/functions/_shared/ics.ts` writes the `.ics` of an appointment, a series
or a booked ride as one viewer may see it, and the Google Calendar template link; the app, the
demo download and the Edge Function `calendar` all use it. The server gives each party a link
`<calendar_function_url>?a|s|r=<id>&u=<public id>&t=<token>`, the token being an HMAC of the id
and the viewer keyed with `push_secret` (`siosia_ics_token`); the function reads through
`siosia_calendar_view` (service role only: checks the token and the party, returns that viewer's
view) and answers `text/calendar` or 404, logging nothing. The calendar entry is a copy; there is
no subscription feed.

**Demo.** The mock backend runs a robot **Siosia** next to the robot drivers
(`src/backend/mock/siosiaRobot.ts`, one tab per browser under a Web Lock): she offers Learning and
Childcare, accepts within 5 s and books a ride there when the start is at least 1 h ahead.
`?siosia=0` turns her off.

**Tests.** The engine's appointment rules (`tests/unit/appointments.test.ts`) and the SQL twin
(`tests/unit/sql-v2.test.ts`, the real migration in PGlite) run the same cases; `ics.test.ts`
covers the calendar module and function; `screens-v2.test.tsx` the new screens;
`tests/e2e/v2.spec.ts` the flows across three pages.

**2.1: open requests and the car colour** (2026-10-21, `siosia-spec-v2.0.md` "Amendment 2.1",
SPEC.md V34–V38). A request may have no provider (`appointments.provider_id` and
`appointment_series.provider_id` nullable): it is *open*. Every other member sees it as a
*candidate* (`siosia_planned().open`, `MyState.openRequests`; the candidate view carries no rides,
ratings or calendar links, and never anyone's My place or user id) and gets one `appt_open`
notification. `siosia_take_request` claims and accepts in one transaction: the first taker wins
(`taken` for the rest), the client cannot take their own, a clash with the taker's accepted
appointments or taken bookings fails with `overlap` and leaves the request open — for a series only
when no date is free (SPEC B6); otherwise the series is taken as a whole with clashing dates
declined. Locks are taken series-first everywhere (take, answer, cancel) so a take racing a withdraw
cannot deadlock. The accept body moved into the internal `siosia_answer_as`; the public
`siosia_answer_appointment` keeps its signature. Open requests expire and remind the client only.
`vehicles.paint` (`#rrggbb`, set with `siosia_set_car_colour`) travels in every public party as
`paint`, so a car icon is drawn in that colour wherever the person appears; the icon's SVG derives
its shades from the paint (`src/components/profileIcons.ts`). The demo's robot Siosia takes open
requests for her services after 15 s, so a person in another tab sees them first.

**2.2: the car sets off, Google Maps, info icons** (2026-10-22, "Amendment 2.2", SPEC.md V40–V42).
The server never sees a driver's live position during a ride (it travels rider-ward over the
private channel), so "the car started moving" is detected on the driver's phone: once the fix is
150 m from where the ride began there (`DEPART_M`, `src/state/runtime.ts`), the phone calls
`siosia_depart` once; the server sets `rides.departed_at`, pushes `driver_departed` to the rider
and R3 reads "Your driver has set off". Repeats are no-ops, so a reload simply measures again.
Directions open Google Maps on every phone (`navigationUrl`). Explanations live behind a round *i*
(`src/components/InfoTip.tsx`: 5 s popup, closes on a second tap or a tap elsewhere).

**2.3: kids, kid ratings, photos, chat** (2026-10-22, "Amendment 2.3", SPEC.md V44–V48). This
widens the 1.x "nickname is the only personal field" rule on purpose, member by member: `kids`
rows belong to their owner and reach only the provider of an appointment they are attached to
(`appointment_kids`; a candidate of an open request sees a count, drivers nothing); the provider
rates each attached kid once after the appointment (`kid_ratings`, never touching the owner's own
rating). Photos are resized on the phone (`src/components/photo.ts`) and uploaded by their owner to
the private bucket `photos`; tables keep only the object path, and every view that may show a
person or a kid turns the path into a signed URL (≤ 1 h) in the adapter — the mock keeps data URLs.
Chat rooms are `ride:<id>` (rider + current driver; a re-dispatch drops the old driver) and
`appt:<id>` (client + provider): `messages` rows written through `siosia_send_message` (party
check, 24 h after the end, 30 per 10 min), delivered live over the existing private per-user
channel and pushed as `chat_message` (tag per room) unless the recipient is driving an
`in_progress` ride. Read marks are set when the thread is visible.

**2.5: session updates and heading home** (2026-10-23, "Amendment 2.5", SPEC.md V54–V57).
`appointment_updates` rows (author, an optional kid — its name copied at post time — a text and/or
a photo path under `update/<author's public id>/<appointment id>/`) are written through
`siosia_post_update` by the two parties of an accepted or done appointment, from 30 min before the
start until 7 days after the end, and read through `siosia_updates`, which also stamps the reader's
presence (`chat_presence`, room `feed:<id>`) so a `session_update` push skips a feed that is in
front — the chat's mechanics, reused. Photo ownership stays row-based (V49): the Storage policies
accept the new path shape for a party of that appointment. "Heading home" stores only two
timestamps on the appointment (`coming_at`, `eta_at`): the phone computes the driving minutes
(`services/routing.ts`: OSRM with the straight-line fallback) from its own fix or a searched
address, and `siosia_coming_home` turns them into the notice and one `client_coming` push. The
engine mirrors all of it; the demo robot answers a parent's first note and a heading-home notice.

### 2.0 deviations, on purpose

- **A series in the calendar is written in local time** (spec V27 said UTC): `DTSTART`, `DTEND`
  and `EXDATE` carry `TZID=<deployment time zone>` with a `VTIMEZONE` built from the zone's real
  offset changes, because a weekly rule on a UTC start would move every date after a DST change
  by an hour (SPEC.md B1 → V29). Single events stay in UTC. The Google link uses local dates with
  `ctz`.
- **An online driver keeps D1** (V1) yet still has the v1 *Booked rides → Browse* and *Earnings &
  history* links: they open the same Rides-to-take list and History as panels over D1 instead of
  leaving it, so going online never hides them.
- **Rider's own attached rides** appear inside the appointment's ride line in Planned rather than
  as separate booking cards, to show each item once; Remove ride is on the appointment.

## 2.6: family, contracts, cost summaries, weekly reports

- **Family** = `families` + `family_members` (user_id is the key: one family each) + `family_invites`.
  Everything "for my family" goes through three helpers, twins in the engine: `siosia_household(uid)`
  (me and everyone in my family, first joined first), `siosia_same_family(a, b)` and
  `siosia_sees(uid, appointment)` (a party, or in the family of one). Planned, History, C3, the feed,
  the kids and the photo policies use them; the appointments trigger notifies both parties' households.
  A contract always belongs to a family: a provider proposing to someone without one gives them a
  family of one, which merges into a family they join later.
- **Role `family`** on AppointmentView: party data (kids, rides as a non-passenger, feed, notice,
  cost) with no actions — the existing guards (`client_id = uid` / `provider_id = uid`) already refuse
  them; the UI hides the buttons. A family member of the *client* may post to the feed.
- **Contracts** (`contracts`, one active + one proposed per family and provider by partial unique
  indexes) only set the rate at request time: `appointments.rate` + `contract_id` are frozen with the
  price; ending or replacing a contract never touches booked appointments.
- **Cost** is derived (`siosia_cost_json`): rate × (provider's `actual_min` ?? duration), else the
  fixed price; `summary_sent` makes the done-transition notification once.
- **Weekly report** is computed on read (`siosia_report` / `siosia_week_json`), nothing stored; the
  Monday push is a sweep step gated by `app_config.report_week` (the migration sets it to the current
  Monday, so an upgraded deployment starts next week). `siosia_sweep_family(p_now)` takes the clock
  as an argument so the PGlite test can move it.

## 2.12: accounts — one person, one account, every phone

- **Sign-in** is a 6-digit **email code typed in the app** (`signInWithOtp` + `verifyOtp` type
  `email`; the templates carry `{{ .Token }}` and no link — an iPhone opens links from Mail in Safari,
  whose storage is not the Home Screen app's) or **Google** (`signInWithOAuth`, the implicit flow
  pinned in `createClient`, so the session comes back in the address and needs no verifier from
  another storage). `main.tsx` keeps what Google left in the address (`captureAuthReturn`) before
  supabase-js reads it. Sign-out is `scope: "local"`: the person's other phones stay signed in.
- **Switches** in `app_config`, read through the anon-granted `siosia_config` before any session:
  `email_sign_in`, `google_sign_in` (`off | no_standalone | no_ios | on`), `auth_mode`
  (`anonymous` = a phone may still start anonymously; `accounts` = `siosia_guard` answers
  `sign_in_required` to an anonymous JWT, `auth.jwt() ->> 'is_anonymous'`, and the app never makes up
  an anonymous session), `membership_mode` (`invite` | `open` = every signed-in account is a member).
- **Membership is the person's**: `siosia_is_member(p_device)` keeps its signature for installed apps
  but answers for the user; `siosia_whoami(p_device)` routes every session (member, anonymous,
  sign-in required, merged into) and records the phone as one of the member's devices.
- **Taking a phone's old account along** (`siosia_absorb`): before signing in, the app parks a
  transfer code of the phone's anonymous account (`siosia_create_transfer`, which uses the lenient
  `siosia_guard_any` so a straggler can still do it) in `localStorage['siosia.absorb']`, bound to the
  email typed (or to Google in the same page load). After the reload the signed-in account takes it
  in — never for a different sign-in, so a shared phone never hands one person's account to another.
- **The merge** `siosia_merge_accounts(from, into, mode)` (internal; twin `Engine.mergeAccounts`)
  keeps both sides: into an account without a profile the whole profile row moves (public id, photo
  folders, master profile, family seat); into one with a profile, `from`'s rows join it and `from`'s
  profile stays as a deleted row with `merged_into`. Either way `from` is left with a merged-away row:
  `siosia_guard` freezes it (`account_merged`) and `whoami.mergedInto` sends its phone to sign in —
  never an auth ban (a ban is one-way on the phone). Two families, two master profiles, two realms
  or a clashing ride leg refuse before anything changes; the operator merges phones gone with
  `siosia_merge_into(public id, public id)`.
- **Master profiles** stay as presets (fixed fare, role, car; `p:<master>` settlement sides keep
  their keys because `master_id` moves with the profile). `master_profiles.joinable = false` closes
  the link without touching the phones on it: its own phone gets a silent no-op, anyone else
  `bad_link` without counting a failed attempt (old bookmarks must not lock anyone out).

## 2.15: nothing leads nowhere

- **Messages** is computed, nothing stored: `siosia_chats()` (twin `Engine.chats`) walks the rooms the
  caller is a party to *now* (`siosia_room`'s rules), keeps those with a message, and groups them by
  the other person — `master_id` when they are on a master profile, else the user — so a person with
  several phones is one entry, addressed by a public id. The app words each room's topic itself
  (service name in the viewer's language + date), so the SQL formats no dates. Feature `chats` (V89).
- **Links** all go through `pushUrl` (push, bell, demo toast): every `appt_*` kind with an id opens
  C3. A held screen (ride, offer card) takes C3 / chat / History as panels and answers Planned /
  Siosia with `heldNotice`; standby no longer overrides a launch link.
- **Updates** reload only when quiet (`services/update.ts` `reloadWhenQuiet` from vite-plugin-pwa's
  `onNeedReload`): hidden, or S1 with nothing open; the store saves `{screen, panel, arg}` in
  `sessionStorage['siosia.resume']` and `initialScreen` restores it once.
- **dobry Pancio checks what it showed** (part B, V104): `siosia_settle_up(p_party, p_expect_net,
  p_expect_count)` (twin `Engine.settleUp(uid, party, expect)`) locks the item rows inside the pair
  lock, sums the net the way the To settle line does, and answers `changed` without settling when
  the net or count moved. The one-argument function stays for cached clients; the app sends the
  numbers only with feature `settleCheck` (V89). The error carries no payload (`siosia_err` is a
  code), so the client reloads the report and words the new amount from it.
- **A config that follows the database** (V106): `refreshConfig()` fetches `siosia_config` again on
  return to the front, at most every 10 minutes, so features switched on by a migration show up
  without a relaunch.

### 2.16 — settle a chosen period (part 1)

- **One settle body, three signatures** (V107, V109): `siosia_settle_core(uid, party, until, check,
  net, count)` (never granted) holds the dobry Pancio; `siosia_settle_up(text)` (2.11),
  `(text, numeric, int)` (2.15) and `(text, date, numeric, int)` (2.16) are thin wrappers, so cached
  apps keep their answers while every settlement records its period and items. None has defaults on
  purpose: PostgREST chooses an overload by the names of the arguments sent, and a default would make
  two match one call. The engine has one `settleUp(uid, party, expect?, until?)`; `until === undefined`
  is the old answer `{count, net}`.
- **`settlement_items`** (one row per item and dobry Pancio, the amount signed like the
  settlement's) has no foreign key to appointments or rides: the retention may remove an old item
  and its history stays. RLS on, no grants (read through `siosia_report`'s settlements only).
- **The ledger is computed** (`siosia_due_items`, the report's `weekDue`) from the same
  `siosia_owing(user, side, until)` the settling uses, so the sheet's numbers are the ones the
  server compares; the sheet's choices and default are worked out by the app from the items.
- **Pay marks** (`pay` on the appointment and ride views) are added with `||` only when there is
  one, so views of unpaid-free items keep their 2.15 shape. They are plpgsql helpers
  (`siosia_appt_pay`, `siosia_ride_pay`) because the owing rules are defined later in the file.
- **Money** is rounded in one place (`src/core/money.ts`): `cents`/`round2` as `round(numeric, 2)`,
  and `priceFor` computes rate × minutes / 60 exactly (BigInt), so the engine, the request form and
  the change sheet agree with the server to the cent.

### 2.16 — part 2: families, contracts and settling

- **Sides are re-keyed at the change** (V114, PAY-8), not matched on member sets when reading:
  `siosia_follow_side(before, user)` (engine `followSide`) runs where a side can change —
  `siosia_new_family`, `siosia_family_answer`, `siosia_leave_family`, `siosia_merge_accounts` — and
  moves the settlements filed under the old key once nobody stands for it any more. One rule in four
  places, and every reader (the report, the comment right, the reminder limit) keeps reading
  `from_party` / `to_party` as before. A family others are still in keeps its own history.
- **One list of what a join ends** (V115): `siosia_join_ends` (engine `joinEnds`) feeds both the join
  and its preview, so the question never names other contracts than the join ends. The previews
  (`siosia_family_preview`, `siosia_contract_preview`) return the same errors as their actions.
- **Applying a contract to the past** prices from `siosia_contract_pricing` (engine `pastPricing`),
  shared by the preview and the action; the last application that changed something is kept on the
  contract (`applied_*`, items as JSON with their cost before and after) for its card.
- **Kids leave an unanswered request by trigger** (V118): `siosia_appointments_kids` fires on any
  status change to declined / expired or requested → cancelled, so every path (answer, cancel,
  sweep, profile deletion) lets go; the engine calls `detachKids` at the same transitions.

### 2.16 deviations, on purpose

- **Retention keeps what is owed** (V110): appointments and rides older than 12 months stay while
  something of them is still to pay between two sides (PAY-11); the 52-week window of what is due is
  gone. An unsettled item can thus outlive the 12-month promise of §9 until someone settles it.
- **The pay_* link** is `./?open=report&settle=<party>` rather than `./?open=settle`: an app from
  before 2.16 that gets it (cached, or a bell entry) still opens the report. Likewise a ride's tip
  opens `./?open=history&ride=<id>` and a contract applied `./?open=family&contract=<id>`.
- **Leaving a family others stay in** leaves that family's settlements with it (V114): the person
  who left no longer sees the dobry Pancios their family made while they were in it.
- **Leaving a family of one** now tells the provider `contract_closed` (reason "left"), also for a
  proposal it withdraws, instead of 2.6's `contract_ended`.
- **A settlement of a side with itself** (someone joined the family they settled with, or two
  accounts merged) is kept as history but never listed or answered (`from_party <> to_party` in
  `siosia_settlements_json` and `siosia_comment_settlement`) — what it covered stays covered, as
  that is tied to the settlement id, not to the parties.
- **dobry Pancio reads once** (PAY-12, review): `siosia_settle_core` locks the owing rows, then reads
  `siosia_owing` once more for those rows only into one JSON set; the totals, the count, the
  `settlement_items` rows and the settled marks (`settled_amount` = before + what was counted) all
  come from it, so a commit between statements (READ COMMITTED: each statement its own snapshot)
  cannot make them disagree. An item that started owing after the first read waits for the next one.

### 2.16 live upgrade — the order and the risks

- **Paste the new push-dispatch `dist-bundle.ts` first, then re-run the SQL.** `siosia_claim_push`
  hands out only the kinds the running dispatcher lists, and the 2.15 one lists no
  `contract_closed`, `ride_paid` or `ride_unpaid`. With the SQL first, leaving a family of one —
  which used to push `contract_ended` — would leave its push waiting in `push_outbox` (dropped by
  the retention after 2 days); the new dispatcher works against the old SQL too (it only adds
  `row.ride_id`, which the outbox already has).
- **Cached 2.15 apps** show `contract_closed`, `ride_paid` and `ride_unpaid` in the bell with the
  generic "Something new for you" line, and their Family-scope report leaves out work between two
  members (it moved to `inside`, which they do not render) until they update themselves.

### 2.15 deviations, on purpose

- **pg_cron's run history** (`cron.job_run_details`, OPS-1, V105) of Siosia's own jobs
  (`siosia-sweep`, `siosia-retention`, `siosia-push`; any other job's history is left alone) is
  purged after a day by `siosia_retention` (at most 200,000 oldest rows a night) and once by the
  migration itself (at most 50,000 oldest rows, so a backlog drains over a few nights). SQL only —
  there is no engine twin, since the demo has no pg_cron; both deletes are guarded (`to_regclass`, an
  exception block) so a missing table or privilege only gives a notice. A cancel or a
  `statement_timeout` (QUERY_CANCELED) is not caught by `when others`: in the migration it would roll
  the whole file back, which is why that delete is bounded.

## 2.17: one conversation per person (part 1, the server)

- **Data model.** `direct_threads (id, a, b, created_at)` is the General thread of two people:
  `a`, `b` are accounts (→ `auth.users`, cascade), unique on `(least(a, b), greatest(a, b))`, RLS on
  and no grants. `messages` gains `direct_id` (→ `direct_threads`, cascade), `about_appointment` and
  `about_ride` (→ the event, `on delete set null`, so a General message outlives an event the
  retention removes). The checks became "exactly one of ride, appointment, direct"
  (`messages_target_check`), the room naming its row (`messages_room_check`, `dm:<id>` for the third
  case) and "about only on a General message, at most one" (`messages_about_check`). The 2.3 checks
  had no names; the migration drops every check on `messages` that names both `ride_id` and
  `appointment_id` and adds the named ones, on every run (a short lock on a small table).
- **A General thread belongs to people, not accounts** (V121). Event rooms keep their two accounts;
  for `dm:` rooms `siosia_room_other` (engine `roomOther`) accepts any phone of either person
  (`siosia_same_person`) and `siosia_mine` makes a message of any of my phones mine. So one stored
  pair serves a whole master profile, and nothing changes when a phone joins or leaves it. Threads
  of two people are found by person (`siosia_rooms_with`); there can be several only after two
  people's phones became one person, and the oldest is the one written to — the conversation shows
  the others' messages under the same General topic.
- **The conversation is computed** (`siosia_conversation`, engine `conversation`) from
  `siosia_rooms_with(me, them)`: the same room rules as before for rides and appointments (the
  current driver only; family members are no party), plus the General threads. A General message
  with an about tag is placed under that event when the event is one of the conversation's rooms
  (on another phone of mine it may not be — then it stays under General). Paging cuts by
  millisecond (`date_trunc('milliseconds', sent_at) < p_before`, the page keeping the whole oldest
  millisecond), because the app pages with the `sentAt` it was given, in ms. `p_focus` (the room
  a chat button or a link named) adds that room's topic to the first page, closed and empty or
  not, when it is one of `siosia_rooms_with` — it never widens what is shared.
- **Signatures kept for cached apps.** `siosia_room` grew `direct_id` in its return table, so it is
  dropped and created on each run (only plpgsql functions call it, by name). `siosia_send_message`
  has a three-argument body and the two-argument wrapper, no defaults, as `siosia_settle_up` — one
  overload per PostgREST call; the app sends `p_about` only with a tag.
- **Accounts.** `siosia_move_threads(from, into)` runs in both the move (`siosia_redeem_transfer`)
  and the merge (`siosia_merge_accounts`): it deletes a thread between the two accounts, joins a
  thread `from` has with someone `into` already has one with (messages re-pointed and renamed), and
  re-points the rest. Deleting a profile deletes its threads, the messages by cascade.
- **Push.** The kind stays `chat_message`; a General message about an event adds `aboutKind`,
  `serviceId` (named in the recipient's language by `siosia_push_chat`) and `at`, which push-text
  words as " · Childcare 20 Nov". A dispatcher from before 2.17 sends the same message without that
  topic, so the order of bundle and SQL only changes the words.

## 2.17: one conversation per person (part 2, the app)

- **Panel `conversation`** (`src/screens/Conversation.tsx`), argument `conversationArg(party, room)`:
  `p:<party>`, `p:<party>@<room|general>`, or `r:<room>` — a chat button or a link knows only the
  room, so the view asks `siosia_chat(room, false)` for its `party` first (no person: the 2.15
  `ChatSheet`; `not_found`: the gone sentence). `store.openChat(room)` picks the conversation or the
  old chat panel by the feature `conversations`; ChatButton, `./?chat=` (launch and in-app links,
  the demo banner) and the Messages rooms use it.
- **Pages merged on the client.** The view keeps a map room → topic (the latest header data, every
  message seen); a page merges in (`mergePage`): a message that moved topics (a General reply placed
  under its event once the server says so) leaves the old one; the cursor for "Show earlier" is the
  oldest `sentAt` loaded. Reloads (my state changed, back on top, visibility) ask for the newest page
  with `markRead`; the heartbeat asks for `limit: 1` only to mark read and stamp presence. Live
  messages: `onMessage` for the writable rooms only (the Supabase adapter pulls `siosia_chat` per
  subscribed room on every change event — closed rooms get nothing new).
- **Sources inside topics.** Event lines come with the topic from the server
  (`siosia_topic_events` / `Engine.topicExtras`: the changes' history is in no other answer); the
  session notes and photos come from the 2.5 feed (`Backend.updates`) once per appointment and count,
  when the topic is shown — the feed already signs its photo URLs.
- **Panel stack (APT-14).** `snapshot.under` holds the panels below the open one; `PanelStack` in
  `App.tsx` renders them with the `hidden` attribute and the open one on top, each under a
  `PanelSlotContext` — panels read their argument with `usePanelArg()` (a hidden C3 keeps its own),
  and a chat or conversation marks read only when `usePanelOnTop()`. A step back to a panel entry
  cuts the stack at that panel; closing every panel (a screen change) empties it.
- **Presence.** The open conversation tells the store its rooms (`showRooms`); `roomOnScreen(room)`
  answers the service worker's `siosia-chat-open?` and the demo's banner check. Nothing changes in
  `push-sw.js`: it asks the same question.
- **History pages.** `siosia_timeline_page(before, limit)` over `siosia_history_keys` (both kinds,
  one order by ms), the same "whole oldest millisecond" rule as the conversation; the app reloads
  with `limit = max(50, shown)` (≤ 200) and keeps older pages (`mergeHistory`).

## 2.18: rides and the push pipeline (part 1)

- **Ride news in one place.** `siosia_ride_news(old, new)` runs from `siosia_rides_trigger` whenever a
  ride's status or round changes (inside its own exception block: a failing notification never undoes
  the ride's change); `Engine.rideNews(before, ride)` is its twin, called after `endRide`, `redispatch`,
  `openBooking` and `endUnfinished`. One rule set for every path — the rider's or driver's cancel, the
  sweep's expiry and re-dispatch, a booking that opens without its busy driver — so a new code path that
  changes a ride's status tells people without knowing about it. Its five kinds (`ride_cancelled`,
  `ride_searching`, `ride_expired`, `ride_taken_away`, `ride_ended`) share the tag `ride:<id>`.
- **A ride in progress ends.** Sweep step 7 (and the engine's sweep) completes a ride in progress whose
  driver has been silent for `siosia_ride_overdue(est_min)` = max(3 × estimate, 60 min) —
  `cancelled_by = 'system'`, `cancel_reason = 'driver_silent'`. Completed, not cancelled: the fare was
  frozen at request and the trip did start, so `rideOwing`, earnings, the weekly report and settling
  count it as usual; `actual_km` / `actual_min` stay null (unknown). The rider's End ride
  (`siosia_rider_end`, feature `riderEnd`) does the same once that time has passed, whatever the
  driver's heartbeat (`cancelled_by = 'rider'`, `rider_ended`). `cancelled_by` on a completed ride is
  read only by the receipt line and the driver's notice. A ride the sweep ends is dated the moment it
  became overdue (`least(now, greatest(start, last_seen) + overdue)`), so rides stuck in progress from
  before 2.18 land in their own day and week; one ended over 24 h ago is not announced (no
  `ride_ended`). The rider's End ride is dated now.
- **Standby owned by a ride.** `driver_status.standby_ride` remembers the booked ride whose start put
  the driver on duty; the ride news takes the driver offline (standby ends, offers withdrawn) when that
  ride is cancelled, expires or loses the driver — the start put them online, and a heartbeat of an
  app still open would otherwise turn standby back on as the driver's own. Going online or offline by hand clears the marker — standby is the driver's then; a booking
  that starts while the driver's own standby runs leaves the marker empty (their standby stays theirs).
  The D1 "Stop notifications" is the existing `setOnline(false)`, which already ends standby while
  offline. `my_state.standbyBooked` says the standby is a ride's: the app then does not resume it by
  itself on opening Drive (it would put the driver online with a fresh standby), so the row shows.
- **Outbox: age, backoff, isolation.** `siosia_claim_push` (both overloads, still `language sql`) first
  drops rows past `siosia_push_max_age(kind)` (`dropped = 'too_old'`, twin of `pushMaxAgeMin` in
  push-text.ts), then claims only rows whose `next_attempt_at` (or a pre-2.18 claim's 2-minute lease)
  has passed, setting the next one by `siosia_push_backoff` (2 → 30 min). push-dispatch's `markFailed`
  only clears `claimed_at`, so the backoff holds even with an older dispatcher. `dispatch.ts` handles
  each row in its own try/catch, races every send against `SEND_TIMEOUT_MS` (10 s, AbortController;
  `index.ts` also passes web-push's `timeout`), sets the Web Push TTL to what is left of the row's
  maximum age, and after `RUN_BUDGET_MS` (60 s) gives the remaining rows back with `release` (attempt
  and claim undone). A row about a moment that has passed (`pushEventKey`: a reminder's start, a
  booking's ride time) is dropped whatever its age, in both twins. The 1-argument claim (a dispatcher
  before 2.12.3) takes only that dispatcher's kinds (`siosia_push_kinds_2_12`). The 2-argument claim
  keeps its kinds in `app_config.push_kinds`; the pg_cron kick (`siosia_push_due`) runs only when a
  row of such a kind is due (unknown yet: any), so rows the deployed dispatcher would leave cost no
  call a minute — and every 5th minute for a due row of any kind, because a redeployed dispatcher
  writes its kinds only when it is first called. `appt_ride_lost` is not about a moment: the sweep
  hands a ride back to dispatch after its time while it is still looked for.
  Retention keeps the outbox 3 days.
- **Positions carry their fix's age.** A fix is dated when it reaches the app (not the provider's
  GNSS timestamp, which a hand-set phone clock disagrees with). A position goes out with `t` = now and
  `age` = how old its fix is on the sender's own clock (`fixAge`; a simulated position: 0), so two phones' clocks never
  matter; the rider counts it as seen when it arrived, unless `age` is over 2 minutes (`seenAtOf`: then
  that long ago). A watch that has delivered nothing for 45 s (a phone standing still) is asked for a
  fresh fix (`geo.refresh`, at most one per 30 s) before the keep-alive resends, so only a GPS that
  cannot answer makes a car look stale. The rider's
  sharing choice is kept in `localStorage` (`siosia.rideShareOff` = the ride id; one ride at a time).
- **Offer card over panels.** `.screen` is `position: fixed`, its own stacking context under every
  panel, so the card is rendered on `<body>` (`createPortal`) and styled `body > .offer` (fixed,
  z-index 1550: over panels 1500, under dialogs 2000). A new offer therefore leaves the open panels
  (and their drafts) alone; the card takes the focus (`tabIndex = -1`, `aria-modal`) for VoiceOver.
- **Migration lock timeout.** `0001_siosia.sql` begins with `set lock_timeout = '5s'` and ends with
  `reset lock_timeout`. Plain `SET` rather than `SET LOCAL`: the Supabase SQL editor runs the file as
  one transaction (a failure rolls the SET back with everything else), and `SET LOCAL` would do nothing
  where the file is run statement by statement (psql). A statement that waits more than 5 s for a lock
  (an `alter table` behind a long sweep or a stuck client transaction) fails instead of queueing every
  later query on that table behind it; the editor then rolls the run back and it is simply run again.

### 2.18 live upgrade — the order and the risks

- **Paste the new push-dispatch and calendar `dist-bundle.ts` before re-running the SQL** (the
  calendar one shows `not_held` as cancelled). **Check the live database for rides `in_progress`
  first**: the first sweep completes each as overdue (dated then, quietly if over 24 h ago). The 2.18 SQL queues the
  five `ride_*` kinds; a 2.12.3–2.17 dispatcher claims with its own kind list and leaves them waiting
  (dropped after their maximum age), a pre-2.12.3 one gets the 1-argument claim, which skips them. A
  2.18 dispatcher on a 2.17 database works (no `dropped` column: `markDropped` falls back to done;
  `release` falls back to clearing the claim).
- **The app may go first (V89).** End ride appears only with `riderEnd`; Stop notifications, the
  offer card and the position fixes need no SQL.
- **Behaviour change on upgrade.** Rides already in progress for longer than their overdue time with a
  silent driver are completed by the first sweep after the re-run (and both people notified); queued
  notifications older than their maximum age are dropped at the first claim.

## 2.18: "it did not take place" and change proposals (part 2)

- **`not_held` is a status, not a flag.** Accepting a change of kind `not_held` (`appointment_changes`,
  proposed by either party from the start until 30 days after the end, lapsing after 7 days but never
  after that window) sets `appointments.status = 'not_held'` (`ended_at` kept or now, heading home
  cleared). Every money rule already reads `status = 'done'` — the cost (`siosia_cost_json` /
  `costOf`), the weekly report, Inside the family, Apply to past appointments, ratings, the tip — so
  the appointment leaves them without a check of its own. Only the owing rules name it:
  `siosia_appt_amount` / `apptAmount` is 0 for it (its tip too) and `siosia_appt_owing` / `apptOwing`
  accepts `done` or `not_held`, so one a dobry Pancio settled is due `0 − settled_amount` — owed back,
  exactly as any correction below a settled amount in 2.16 (the ledger item reads "−130, in" from the
  creditor's side), and settling that clears it (`settled_amount` goes to 0). Its rides are untouched
  (the change has no ride effects), the sweep never makes it done, History lists it, the calendar
  (`ics.ts gone`) and the topic chip read it as cancelled, the chat room stays.
- **What a proposal ends as is told.** The sweep's lapse pushes `appt_change_lapsed` to the proposer
  (not for a change withdrawn because its appointment ended: that appointment's own news tells);
  `siosia_withdraw_change` pushes `appt_change_withdrawn` to the other party. `siosia_appt_extra_json`
  (engine `changeTrace`) adds `changeTrace` — the newest proposal when it is expired or withdrawn and
  nothing is pending, on an accepted / done / not_held appointment, parties only — so an old
  `change:<appt>` notification opens to one line about it.
- **Accept by id.** `siosia_answer_change(p_id, p_decision, p_change)` answers `changed` when the
  pending proposal is not `p_change`; the 2-argument form is a `language sql` wrapper passing null, so a
  cached app answers as before. The app sends the id only with feature `changeId` (V89).
- **Checks.** A move proposed while the appointment runs lapses at the booked end at the latest (it is
  done then; a done one moves only within the past). The 30-day horizon is skipped when the start stays
  as it is; the current length is accepted even off the entry's step. A move that ends in the past
  stamps `appointments.recorded_at`; `siosia_appt_window_from` / `windowFrom` =
  greatest(end, recorded_at) is where rating, kid rating, the length correction / proposal and the chat
  count their 24 h from. A requested series expires at the earliest date still requested.
- **Rides and a change.** A ride the change cancels (too soon, or — new — its new places 0 km apart at
  one decimal, `zero` in the effect) is told to its passenger: `ride_cancelled` with `by = system`,
  `reason = appointment_changed | same_place` (pushed by `siosia_change_apply_rides`, not by the ride
  news, which leaves appointment cancels to their callers). A series template books a moved date to
  the date's own place: the end within 150 m of the series' place goes to it, the distance scaled by
  the template's route ratio (an estimate). A template booking refused with `too_many` marks the date
  (`appointments.rides_skipped`, shown to its passenger as `ridesSkipped`) and pushes
  `appt_ride_skipped` once; a later booking of that leg clears the mark.

### 2.18 part 2 live upgrade — the order and the risks

- **Bundle before SQL, as part 1.** The new kinds `appt_change_lapsed`, `appt_change_withdrawn`,
  `appt_ride_skipped` and the `not_held` / `same_place` words are in the 2.18 push-dispatch bundle; an
  older dispatcher leaves the new kinds queued and words `change = not_held` as a move.
- **The app may go first (V89):** It did not take place waits for `notHeld`, Accept by id for
  `changeId`. The SQL may also go first: a cached 2.17 app shows a `not_held` appointment's status
  chip as the raw key until it updates (`appt.status.not_held` is new), shows its planned price in
  History, and words `appt_change_lapsed` / `appt_change_withdrawn` / `appt_ride_skipped` in the bell
  as the generic line.
- **Behaviour change on upgrade.** The constraint `appointments_status_check` is dropped and re-added
  (validated over every row: quick at this size, under the 5 s lock timeout). Pending proposals whose
  moment passes after the re-run now tell their proposer. A pending move proposed while its
  appointment ran gets the new lapse rule too: the file moves every such one to its booked end, so one
  already past it lapses at the next sweep (its proposer told) instead of failing Accept for good.

## 2.19: one plain chat, and the waiting sheet

- **Conversation** (`src/screens/Conversation.tsx`, FR-410, V146): the data is unchanged — pages of
  topics from `siosia_conversation` / `Engine.conversation`, merged by `mergePage` — but the view no
  longer shows topics. `buildTimeline(topics, now, q)` turns them into rows: each message once, by
  time; a start label for each topic whose event started (not cancelled), a series once (by the new
  `topic.seriesId`, both twins: the appointment's `series_id`, a ride's through `rides.appointment_id`);
  a day divider before each day's first row. The writing target is still `defaultTarget` (no picker;
  `chat-input` carries it as `data-target`). Event lines and session notes are no longer fetched here.
- **Scrolling** (2.23.1, V154, B20): the thread (`.conv-thread`) is the conversation's only scroller;
  the head, search, Show earlier and the composer sit outside it, so the composer is a plain footer
  that never covers the newest message or its reactions. The end marker is the thread's last `<li>`
  and the near-the-end observer uses the thread as its root.
- **Waiting sheet** (`Sheet` in `src/components/ui.tsx`, FR-411, V147): `min` / `onMin` give a sheet a
  handle button and a one-line `summary`; the body stays mounted under `hidden` (`display: contents`
  otherwise, so the sheet's layout is unchanged). `RiderApp` keeps the lowered state per ride id +
  status (a new status raises it) and passes a 96 px map inset with a refit key while lowered.
- **Live upgrade:** the app first (V89: no `seriesId` → each date labelled), then the whole
  `0001_siosia.sql` (only `siosia_conversation` changed). No Edge Function changed.

## 2.20: the family acts for its side

- **Sides** (FR-412, V148): `Engine.sideOf(uid, a)` and its twin `siosia_appt_side(a, uid)` say whose
  side someone is on — the party, or someone in the family of exactly one of the two; `null` for
  neither (or both). `proposeChange` / `answerChange` / `withdrawChange`, `toAnswer` and the
  `ChangeView` (`by`, `mine` = my side proposed it, `proposer` = who, when not me) work by side instead
  of by party; pushes go to the other side's party with `{who}` = the sender. `isParty` still guards
  everything else (rides, kids, ratings, the change trace, cancelling).
- **Heading home** (FR-413, V149): `comingHome` / `siosia_coming_home` take the client's side; the new
  `appointments.coming_by` names the sender — the view's `coming.by` / `coming.mine`, and the
  `client_coming` push's `{client}` param (the push text is unchanged, so no Edge Function changed).
- **App** (`src/screens/Appointment.tsx`, `src/components/SessionFeed.tsx`): `actsForSide` lets
  `proposeKind` / `notHeldAllowed` / `ComingHomeBox` include role `family`, only with the database
  feature `familyActs` (V89).
- **Live upgrade:** the app first (no `familyActs` → the family stays read-only), then the whole
  `0001_siosia.sql` (adds `coming_by`, `siosia_appt_side`; changes the change functions,
  `siosia_coming_home`, `siosia_change_json`, `siosia_appointment_json`, `siosia_my_state`,
  `siosia_config`).

## 2.21: the carer's ride home

- `Engine.bookRideFor` / `siosia_book_ride_for` (FR-414, V150): the client's side books leg "back" with
  the provider as the rider — through the provider's own booking path (`bookFor` with a `bookedBy`;
  SQL `siosia_book_core`, `siosia_book_for` stays as its 10-argument wrapper for the existing callers),
  so every booking rule applies to her. `rides.booked_by` names the booker; the attached ride view
  carries `bookedBy` / `bookedByMe`. The `appt_ride_added` push goes to the provider with `{who}` =
  the booker (no Edge Function change). App: `AddRide forProvider`, feature `rideFor` (V89).

## 2.24: heading home ends the childcare

- The rule (FR-418, V155) is pure: `src/core/comingEnd.ts` (engine and the sheet's preview) and its SQL
  twin `siosia_coming_end`. The end only moves within the booked time (`appointments.booked_min` keeps
  it once shortened), never past it.
- `Engine.comingHome` / `siosia_coming_home` (same signature) apply it: settle a pending length / move
  proposal, set length and price, move the scheduled ride home to end + 10 through the change-proposal
  ride machinery (hand-built "move" effects: no booking-lead cancel), push `client_coming` with
  `ended`, `role`, `time` to both sides. Lock order as `siosia_answer_change`: series, appointment,
  change, rides.
- A moved ride that lands inside the open / claim lead window is dispatched at the next sweep; a later
  estimate then no longer moves it (V97). The sheet cannot know the provider is busy, so for a later
  end it may preview a change the server does not make.
- Feature `comingEnd` (V89). Release: `push-dispatch` (its new words fire only on `ended`), then the SQL, then the app.

## 2.25: the driver roams, and a pickup time by agreement

- Driver runtime at app level (FR-419, V156): `DriverRuntimeProvider` (`src/state/driverRuntime.tsx`)
  mounts `useDriverRuntime` once for a member with a car, whatever the screen, so heartbeat, presence,
  ride channel, GPS and wake lock do not restart on navigation. `DriverLayer` (offer card, "the ride
  ended" word) and `DriveBar` (in the sharing banner's container) reach every screen.
- Held vs launch pin: `held()` pins only a rider's active ride. A driver's ride, offer or online state
  holds nothing; launch still lands on Drive, and a new ride pulls there once per ride id.
- `rides.time_ask` (jsonb `{id, to, from, by, driver, at}`, at most one per ride). Live rule
  (`timeAskLive` / `siosia_time_live`): status scheduled, accepted or arrived, same driver, `from`
  still the ride's time, `to` ahead. Every reader and answer goes through it, so cancel, redispatch,
  release, appointment changes and heading home need no edit.
- RPCs `siosia_ask_ride_time(p_ride, p_to)` and `siosia_answer_ride_time(p_ride, p_ask, p_answer)`
  (accept, decline, withdraw). Bounds: `src/core/rideTime.ts` (`timeBounds`), used by engine and
  slider. Views: `RideView.timeAsk`, `AttachedRide.timeAsk` / `canAskTime`, `MyState.timeAsk` (the
  global card).
- Push kinds `ride_time_asked`, `ride_time_accepted`, `ride_time_declined`, event time `to`.
- App: `src/components/RideTime.tsx` (box in a ride's card, slider sheet, global card, and the
  answer toast for the asker where the backend has no in-app push). Feature `rideTime` (V89).
  Release order: Edge Functions, then the SQL, then the app.

### 2.26: late is said, silence is said (FR-423–426, V159–V162)

- Deadline: `askWindow` (`src/core/rideTime.ts`) / `siosia_ask_window` set `until` and `remind` in
  `rides.time_ask` when the ask is made. An ask without `until` (2.25) lasts until `to`; the migration
  silently clears those that no longer stand. Partial index `rides_time_ask_idx`.
- Sweep (`Engine.sweepTimeAsks`, step 0a of `siosia_sweep`, before the bookings): ride moved on →
  cleared silently; deadline passed → cleared, `ride_time_unanswered` to the asker; reminder due →
  `ride_time_asked` with `again` to the other side. Each row isolated, `for update skip locked`.
- Late for the appointment: told from `applyRideTime` / `siosia_apply_ride_time` (`ride_late`, never to
  the ride's driver). `RideView.apptStartsAt` and `AttachedRide.estMin` go to the passenger only
  (FR-114). `lateForStart` is the shared formula for the screens.
- Running late: `rides.late_note` `{min, at, driver, sched}`, RPC `siosia_running_late(p_ride,
  p_minutes)`; live while the same driver is on the way to the same time (`siosia_late_live`), so
  nothing clears it. View `late`, push `driver_late`, and the driver-lost step waits that much longer.
  Feature `runningLate`.
- `MyState.timeAsks`: every live ask awaiting me, oldest first (`timeAsk` = the first).

