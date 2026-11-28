# Siosia — review of 27 Nov 2026: findings, fix plan, evolution

Reviewed at `03b8b6e` (2.14.2 live). Nothing in the code was changed by this review.

**In short**

1. The four things you reported are all real and each has a clear cause in the code (§1).
2. Chat is tied to one event and to where that event is listed. Once an appointment or ride is over, its thread is hard or impossible to reach, while the unread badge keeps pointing at Planned. That is the "notifications that lead to nothing".
3. dobry Pancio settles a running balance (everything unpaid, up to a year back), but it sits under one week's totals and nothing lets you choose or later see the period it covered.
4. Beyond your four points the review found about 100 issues. The 70 that matter are in §2, each with a proposed release; the rest are listed in §8.
5. Proposed order: **2.15** "nothing leads nowhere" (chat reachability, notification targets, cheap guards) → **2.16** "settle a period" → **2.17** "one conversation per person" → **2.18** rides and change-proposal reliability. A few operator jobs should not wait for a release (§3.0).
6. Nine decisions are yours (§6). Each has a recommended default so work can start without waiting.

---

## 0. How this was done, and how far to trust it

- Five reviewers read the code in parallel (money, security and privacy, appointments and changes, client app, rides and push). Six more looked through narrower lenses (where each notification leads, every badge and counter, numbers whose scope is unclear, what can be done on which screen, family and accounts, docs against behaviour).
- Every finding of the first five, and my own, then went to a separate skeptic whose job was to refute it in the code: **64 checked, 38 confirmed, 26 confirmed with corrections, 0 refuted.** The corrections are folded in below (several findings turned out narrower or milder than first stated).
- The six lenses returned 47 more findings, about a dozen of them repeating ones already checked. The run that was double-checking the rest was interrupted, so only those I re-checked myself are marked as checked.
- The two designs (§4, §5) are mine. A panel of independent designs was started and interrupted before it produced anything; the settle design builds on the money reviewer's map of how settling is stored.
- Baseline: `npm run typecheck` clean, `npm run lint` clean, unit suite 812 passed / 5 skipped. No e2e run, nothing tried on a phone, the live database was not touched.

Marks used in the tables: **✔✔** a skeptic confirmed it · **✔** confirmed with corrections, or re-checked by me in the code · **○** reported by one reviewer, not re-checked. Severity is for a small private group (two or three families, a nanny, drivers).

---

## 1. Your four points — what is really happening

### 1.1 "When browsing history, chat is not available"

- **Rides:** a History ride row is plain text — not a button, no chat (`src/screens/HistoryScreen.tsx:177-196`). The chat button exists only on the live ride screens and on booking cards. After a ride ends, its thread can only be opened by tapping the push of a message; nothing in the app leads to it. ✔✔
- **Appointments:** the History row has no chat button either (Planned rows have one, `src/screens/Planned.tsx:253`). The thread is reachable only by opening the appointment and scrolling past Payment, the session feed and the ride lines to the Chat button (`src/screens/Appointment.tsx:350-355`). A family member gets none (`src/components/apptWords.ts:109-110`). ✔
- **Writing:** a thread turns read-only 24 hours after the end (FR-223, `src/core/engine.ts:3130`). So even where History does reach the thread, the input is greyed out — which reads as "chat not available". An appointment recorded in the past (2.14.1) is read-only from the first second. ✔✔

### 1.2 "Some chat notifications lead to nothing"

Six separate causes, all confirmed:

| # | What happens | Where |
|---|---|---|
| a | The Home badge "N new messages" sits inside the **Planned** card and opens Planned. But it counts unread messages in *every* room, including done appointments and ended rides, which Planned does not list. For an ended ride the message cannot be opened at all, so the badge stays until the ride is deleted after 12 months. | `src/screens/Home.tsx:105-121`, `engine.ts:3270-3275`, SQL `siosia_unread_total` `0001_siosia.sql:1168-1176` |
| b | A rider's ride attached to an appointment has no chat button until it goes live (~30 min before pickup), although the driver can already write from the booking card. Badge, no button. | `Planned.tsx:72`, `Appointment.tsx:270-289` |
| c | Chat messages are never kept in the bell (by design, V73), so a dismissed or missed push leaves no list to tap. A driver on a trip gets no push at all (by design) — and then (a) applies. | `0001_siosia.sql:4698-4710` |
| d | A link to a room that no longer exists (the ride got another driver, a booking was given back) shows "Couldn't load the chat" with a Retry that can never work, and keeps retrying every 20 s. | `src/components/ChatSheet.tsx:61-71, 146-152` |
| e | A notification tapped right after a release: the app loads, opens the thread, then reloads itself for the new version and lands on Home. Once per release per phone. | `src/main.tsx:29-40`, `vite.config.ts:19,47-48`, `store.ts:762-775` |
| f | A notification tapped while a ride is active, or while a driver is on standby, goes nowhere: Planned / History links are dropped silently (standby even puts the driver online instead). Same when the app's window is showing the in-app guide. | `store.ts:798-837, 840-853`, `public/push-sw.js:88-103` |

Related, not chat: notifications about a **declined, cancelled or expired** appointment open Planned, which no longer lists it (`push-text.ts:600`). ✔✔

### 1.3 "Load all previous chat with one person into a single conversation, events as topics"

Nothing like it exists today: a thread belongs to one ride or one appointment, and the only way in is through that item. The data is already there to build it — every message carries its ride or appointment, and both parties are known. The design is in §4; a first version needs no new tables.

### 1.4 "dobry Pancio is not clear — it does not mark the desired time period"

- The weekly report shows **one week**. Directly under that week's totals sits "To settle", and it is identical on every week: it is everything unpaid between your side and the other, from up to 52 weeks back until this minute (`engine.ts:4702-4725`, `0001_siosia.sql:5988-6016`). ✔
- The line does say "Since 3 Nov · 5 unpaid", and the confirmation says "everything between you". But you cannot settle one week or "up to last Sunday", and you cannot see which items the amount is made of.
- Afterwards nothing records the period: the push, and the "Recent settlements" line, show a name and an amount only (`src/i18n/en.ts:779-788`).
- Worse, the amount in the confirmation is not what gets settled. The server settles whatever is unpaid *at that moment*; if an appointment ended meanwhile, it is included, and the app throws away the numbers the server returns (`src/screens/SettleUp.tsx:117-129`). ✔✔
- The week's own "to pay" marks leave out tips, so they never add up to the To settle amount (`engine.ts:4746`). ✔✔

The design for settling a chosen period is in §5.

---

## 2. Findings that matter most

Release column: where §3 proposes to fix it. Items marked "by design" work as specified; they are listed because the specification itself causes the trouble.

### 2.1 Chat, notifications, links

| ID | What happens | Where | Chk | Sev | Rel |
|---|---|---|---|---|---|
| CH-1 | An ended ride's thread has no entry point; History ride rows are inert | `HistoryScreen.tsx:177-196` | ✔✔ | med | 2.15 |
| CH-2 | History appointment rows have no chat; in the appointment panel it is at the bottom; none for family | `Appointment.tsx:350-355` | ✔ | low | 2.15 |
| CH-3 | Home unread badge opens Planned; unread in ended rooms cannot be cleared | `Home.tsx:105-121` | ✔ | med | 2.15 |
| CH-4 | Attached ride: no chat button before it goes live | `Planned.tsx:72`, `Appointment.tsx:270-289` | ✔ | med | 2.15 |
| CH-5 | A link to a vanished room shows a network-style error and retries for ever | `ChatSheet.tsx:61-71` | ✔ | low | 2.15 |
| CH-6 | Declined / cancelled / expired appointment notifications open Planned, not the appointment | `push-text.ts:582-601` | ✔✔ | low | 2.15 |
| CH-7 | A held screen (active ride) or driver standby swallows notification links | `store.ts:798-853` | ✔ | med | 2.15 |
| CH-8 | A tap while the guide page is showing stays on the guide | `push-sw.js:88-103` | ✔ | low | 2.15 |
| CH-9 | A release reloads the page: the tapped target and any half-typed text are lost | `main.tsx:29-40` | ✔✔ | low | 2.15 |
| CH-10 | A phone that lost its push subscription is never told; the "turn on" prompt exists only on the Ride and Drive screens | `AppInstall.tsx:80-94`, `push.ts:21-37` | ✔ | med | 2.15 |
| CH-11 | Bell: the "new" highlight vanishes about a second after opening | `Notifications.tsx:62-81` | ✔ | low | 2.15 |
| CH-12 | Nobody is told when a change proposal lapses or is withdrawn; the old notification then opens an appointment with no trace of it | `0001_siosia.sql:3619-3635` | ○ | med | 2.18 |
| CH-13 | "Can you help?" also goes to the client's own family, who cannot take it | `0001_siosia.sql:3906-3911` | ✔ | low | 2.15 |
| CH-14 | A driver reads "cancelled by the rider" when the appointment was cancelled by someone else | `push-text.ts:276,328` | ✔ | low | 2.15 |
| CH-15 | Tip notification opens History, where a ride's tip is never shown; "contract applied to N appointments" opens Family, which lists none | `push-text.ts:588-589` | ○ | low | 2.16 |

### 2.2 Money and settling up

| ID | What happens | Where | Chk | Sev | Rel |
|---|---|---|---|---|---|
| PAY-1 | dobry Pancio: no period can be chosen, none is recorded, no item list (§1.4) | `SettleUp.tsx`, `0001_siosia.sql:5988` | ✔ | med | 2.16 |
| PAY-2 | It settles what is unpaid at the moment of the call, not the amount confirmed | `SettleUp.tsx:117-129` | ✔✔ | low | 2.15 |
| PAY-3 | A week's "to pay" marks leave out tips and cannot be added up | `engine.ts:4746, 4755` | ✔✔ | low | 2.16 |
| PAY-4 | A finished ride cannot be reopened: after rating, or after 2 h, Mark as paid / Collected / tip have no entry although the server allows 24 h. The ride then stays "to pay" | `Home.tsx:21-30`, `AfterRide.tsx` | ○ | med | 2.15 |
| PAY-5 | The rider's "Mark as paid" alone removes the fare from the driver's To settle: one tap, no notice to the driver, no undo (by design; the gaps are real) | `engine.ts:2027-2032, 4835-4840` | ✔ | low | 2.16 |
| PAY-6 | An appointment that did not take place cannot be voided once its start has passed: it becomes done and owed | `engine.ts:2534, 3434-3438` | ✔ | med | 2.18 |
| PAY-7 | Joining a family hides what was owed between the joiner and that family (and ends their contract without telling anyone); leaving brings it back. Join is one tap | `engine.ts:4805-4808, 3729-3776` | ✔✔ | low | 2.16 |
| PAY-8 | Past settlements, and the right to comment on one, disappear when a person gets a family — which happens merely by being proposed a contract | `engine.ts:4780-4783`, `0001_siosia.sql:5688-5692` | ✔✔ | low | 2.16 |
| PAY-9 | "Apply to past appointments" re-prices up to a year on one tap by either side: no preview, no consent; already settled ones are due again | `Family.tsx:346-415` | ○ | med | 2.16 |
| PAY-10 | The Family report counts work inside the family as both Spent and Earned (by design) | `engine.ts:4758-4759` | ✔✔ | low | 2.16 |
| PAY-11 | Unpaid items silently leave To settle at about one year (window and 12-month retention). First possible in October 2027 | `0001_siosia.sql:4385, 5721` | ✔ | low | 2.16 |
| PAY-12 | SQL only: settling sums the amounts, then writes from the live row without locking — a tip landing in between is marked paid unseen | `0001_siosia.sql:6000-6007` | ✔✔ | low | 2.16 |
| PAY-13 | Engine and SQL round half cents differently (e.g. 10.70/h × 45 min: 8.02 vs 8.03); the app's own price preview uses the engine's rounding | `engine.ts:701` | ✔✔ | low | 2.16 |

### 2.3 Appointments and change proposals

| ID | What happens | Where | Chk | Sev | Rel |
|---|---|---|---|---|---|
| APT-1 | A requested weekly series shows as N cards; **Decline on any one card declines every date**, one tap, no confirmation. Home says "1", Planned says "8" | `Planned.tsx:64, 272-296` | ✔ | high | 2.15 |
| APT-2 | A move to a later time, proposed while the session is under way, cannot be accepted after the booked end: the session becomes done and costed, Accept keeps failing with a ride-pickup error | `engine.ts:4391-4399, 3434-3439` | ✔✔ | med | 2.18 |
| APT-3 | A ride shown as "moves" in a proposal is cancelled at acceptance when its new pickup is inside the 30-minute lead; its passenger is never told | `engine.ts:4545-4548` | ✔✔ | med | 2.18 |
| APT-4 | The appointment panel keeps its open sheet when it switches to another appointment (bell item, notification): the change sheet still holds A's time and Send proposes it for B | `App.tsx:185` | ✔✔ | low | 2.15 |
| APT-5 | "Remove ride" in the appointment panel cancels on one tap, no confirmation; also offered for a ride in progress, where it always fails | `Appointment.tsx:277-283` | ✔ | med | 2.15 |
| APT-6 | Accept answers "the appointment's pending change", not the proposal on screen; after a withdraw-and-repropose a stale screen accepts the new one unseen | `0001_siosia.sql:6899-6916` | ✔✔ | low | 2.18 |
| APT-7 | A series date more than 30 days ahead cannot be changed at all, not even its place | `engine.ts:4426-4432` | ✔✔ | low | 2.18 |
| APT-8 | After a live +15 min change, the appointment can no longer be moved keeping its length | `engine.ts:4433-4435` | ✔✔ | low | 2.18 |
| APT-9 | Recording an appointment in the past closes rating, kid rating, length correction and chat at once | `engine.ts:4319-4322` | ✔✔ | low | 2.18 |
| APT-10 | A requested series whose first date was withdrawn expires as a whole at that date | `engine.ts:3413-3426` | ✔✔ | low | 2.18 |
| APT-11 | Series rides: a moved date's ride is booked to the old address; a place change can leave a 0 km ride booked; "heading home" survives a move | `engine.ts:3382-3400, 4531-4582, 4302-4312` | ✔✔ | low | 2.18 |
| APT-12 | Series rides are silently not booked once the passenger has 12 open bookings; no line, no notice | `0001_siosia.sql:3592-3602` | ✔ | med | 2.18 |
| APT-13 | An attached booked ride shows nowhere with its pickup time, addresses, fare or the driver's car; and the ride screen has no way to its appointment | `Planned.tsx:70-72`, `store.ts:786-792` | ○ | med | 2.15 |
| APT-14 | Opening Chat or a bell item from the appointment panel discards a half-written note or proposal (one panel is mounted at a time) | `App.tsx:182-191` | ✔ | low | 2.17 |

### 2.4 Rides and the push pipeline

| ID | What happens | Where | Chk | Sev | Rel |
|---|---|---|---|---|---|
| RIDE-1 | A live ride that is cancelled, re-dispatched or expires sends **no push and no bell entry**. A driver navigating in Google Maps drives to a cancelled pickup; a rider with a locked phone is never told the driver gave up | `0001_siosia.sql:2997-3020, 1800-1811, 1917-1936` | ✔ | med | 2.18 |
| RIDE-2 | A ride "in progress" can only be ended by the driver's Complete. A forgotten Complete holds the rider on the ride screen, refuses new requests and lets their next booking expire | `0001_siosia.sql:1915-1936, 2998` | ✔✔ | med | 2.18 |
| RIDE-3 | A booking a driver gives back is announced to nobody, although the rider is told "we offer it to other drivers again" | `0001_siosia.sql:2931-2946` | ✔ | med | 2.18 |
| RIDE-4 | An offer card stays hidden behind panels when the driver has two panels open (the chime still plays) | `DriverApp.tsx:89-93` | ✔✔ | low | 2.18 |
| RIDE-5 | Standby is switched on by a booked ride and cannot be ended while offline: "New ride request" pushes for up to 4 h | `0001_siosia.sql:1871-1872` | ✔✔ | low | 2.18 |
| RIDE-6 | A driver whose GPS stopped keeps looking live (the keep-alive resends the old fix with the current time); the rider's "share my location" choice comes back on after a reload | `runtime.ts:58-82, 534` | ✔✔ | low | 2.18 |
| OPS-1 | **pg_cron run history is never purged**: about 10,000 rows a day, on course for the free tier's 500 MB limit around mid-2027; the project then goes read-only | `0001_siosia.sql:7273-7285, 4381-4406` | ✔✔ | med | now |
| OPS-2 | The push outbox has no age limit: after an outage, hour-old "your driver is here" goes out first | `0001_siosia.sql:1616-1638` | ✔✔ | low | 2.18 |
| OPS-3 | One hung send or failed query costs every claimed push an attempt; after five they are dropped. No send timeout | `push-dispatch/dispatch.ts:109-153` | ✔ | low | 2.18 |

### 2.5 Privacy and security

| ID | What happens | Where | Chk | Sev | Rel |
|---|---|---|---|---|---|
| SEC-1 | The scripted 2.13 lockdown sets membership to **open**: anyone with the address who signs in becomes a member, reads every open request's address and note, and can take an open childcare request with the kids' details. Not live yet (T59 is open). The decision recorded on 30 Oct only weighed "member list and catalog" | `scripts/ops/2026-11-accounts.sql:78`, `0001_siosia.sql:6210-6213` | ✔✔ | high | decide |
| SEC-2 | The demo's built-in profiles contain what are real first names, two street addresses with coordinates and a car. They are in the public repository and in every production build | `engine.ts:137-157`, `docs/SETUP.md:96-100` | ✔ | med | now |
| SEC-3 | The app says kids' cards and session photos reach "the person you ask — nobody else" and "only the two of you". In fact the carer's whole Siosia family reads them (since 2.6) | `en.ts:549, 572, 597`, `engine.ts:3854-3856` | ✔ | med | 2.15 |
| SEC-4 | Kids attached to a request stay visible to a provider who declined it, for 12 months; the parent cannot detach them | `0001_siosia.sql:1414, 6102-6108` | ✔✔ | low | 2.16 |
| SEC-5 | Anyone may declare a car and then reads every open booking's addresses (by design since 1.0) | `0001_siosia.sql:2633-2651, 2884-2900` | ✔ | low | later |
| SEC-6 | While anonymous sign-in is on, the invite-code limit (10 per hour) resets with a fresh anonymous session | `0001_siosia.sql:2259-2267` | ✔ | low | lockdown |
| SEC-7 | Calendar links never expire and cannot be reset | `0001_siosia.sql:1234-1249` | ✔ | low | later |

Checked and sound: every table has row security and no direct grants; every function is revoked then granted explicitly, only `siosia_config` to anonymous; no way was found to read or change another member's rides, appointments, kids, chat, proposals, contracts or settlements by passing an id; photos and realtime topics are limited to the right people; no secrets in the repository.

### 2.6 Family, accounts, app quality, docs

| ID | What happens | Where | Chk | Sev | Rel |
|---|---|---|---|---|---|
| FAM-1 | An invite link pasted on the invite-code screen can never work: the field cuts it at 40 characters, and each try counts toward the lockout | `src/screens/Boot.tsx:121` | ✔ | med | 2.15 |
| FAM-2 | "Leave the family" in a family of one silently ends every contract; "Join" silently ends your own contract with the same provider and tells nobody | `engine.ts:3871-3890, 3748-3767` | ○ | med | 2.16 |
| FAM-3 | After "merge another account here", the merged account's own sign-in loops on a screen that says "sign in the same way as before" | `store.ts:443-446` | ○ | low | 2.16 |
| APP-1 | The deployment's feature list is fetched once per page life: a phone that loaded the app before the SQL was upgraded keeps hiding the new feature for days | `store.ts:424` | ✔✔ | low | 2.15 |
| APP-2 | Weekly report: quick taps can leave it on "Loading", or show Family totals under "Me" | `Report.tsx:31-45` | ✔✔ | low | 2.16 |
| APP-3 | Info tips: a 22 px target, and the text disappears after 5 s although some run to 300+ characters. Panels do not move or restore focus | `InfoTip.tsx:8,27` | ✔✔ | low | 2.15 |
| APP-4 | Wording: "za 1 dni" / "in 1 days", "2 czeka", "7 pozostałe", "1 seats"; two English screens show AM/PM; one appointment is "termin", "wizyta" and "spotkanie" | `pl.ts:663, 823`, `RiderHome.tsx:158` | ✔✔ | low | 2.15 |
| APP-5 | History stops at the newest 50 appointments and 50 rides (declined and family items count too); no "older", no search | `0001_siosia.sql:4251-4270` | ✔✔ | low | 2.17 |
| DOC-1 | The in-app guide still describes life without accounts, never mentions change proposals, Payment or settling up, and says the carer corrects the time alone | `public/guide.html` | ○ | med | 2.15 |
| DOC-2 | The operator's snapshot / RESTORE script predates 2.14: a restore would silently wipe every pending change proposal | `scripts/ops/2026-11-accounts.sql:39-42, 98-110` | ✔ | med | now |
| DOC-3 | `package.json` says 2.12.3 (Profile shows it); a stale untracked `tests/unit/zz-upgrade212.tmp.test.ts`; the prose spec has no Amendment 2.12–2.12.3; TRACEABILITY stops at FR-325; the smoke test needs anonymous sign-in, which the lockdown ends | — | ✔ | low | now |

---

## 3. Fix plan

Each release follows the usual recipe: engine and SQL twin together, feature name in `siosia_config` where new UI depends on new SQL (V89), tests on both sides, push bundle rebuilt when `push-text.ts` changes, a review before going live.

### 3.0 Operator jobs — do not wait for a release

| Job | Why now | Size |
|---|---|---|
| Purge pg_cron history: `delete from cron.job_run_details where end_time < now() - interval '1 day'` once by hand, and the same line in `siosia_retention` (OPS-1) | Unbounded growth toward the database limit | minutes |
| Add `appointment_changes` to the three table lists and the counts in `scripts/ops/2026-11-accounts.sql` (DOC-2) | The migration window is open; RESTORE is "the only undo" | minutes |
| Replace the demo's built-in profiles with made-up names, addresses and car (SEC-2); decide whether to rewrite git history | Public repository, shipped in every build | 1 h |
| Decide the lockdown's membership mode before running T59 (SEC-1, §6 decision 6) | The script as written opens the group | a decision |
| Version to 2.14.2, delete the stale temp test (DOC-3) | Profile shows the wrong build | minutes |

### 3.1 Release 2.15 — "nothing leads nowhere"

Goal: every badge, notification and thread leads to the thing it is about. Mostly client work; small additive SQL. Your points 1 and 2.

**Chat reachability (CH-1 … CH-5)**
- A chat button with its unread count on History appointment rows and on History ride rows that had a driver; in the appointment panel it moves up next to the other person's name.
- A chat button on my attached rides that have a driver (appointment panel ride section, Planned item).
- History ride rows open the ride: receipt, rating given, tip, paid / collected, and the actions while their 24 h run (also fixes PAY-4).
- **Messages** panel, version 1 (the first step of §4): a list of my threads grouped by person, newest first, with unread counts. New function `siosia_chats()` and engine twin; no new tables.
- The Home badge becomes its own target and opens Messages. A chat icon with the unread count sits next to the bell on every page.
- A link to a room that is gone opens Messages with one sentence saying why ("This ride got another driver — its chat is closed"), no retry loop.

**Notification targets (CH-6 … CH-11, CH-13, CH-14)**
- `pushUrl`: every `appt_*` kind that carries an appointment id opens that appointment. Planned stays the fallback.
- Held screen: an appointment link opens as a panel over the ride screen; Planned / History links open as panels or wait with a short note ("after your ride"). Standby alone no longer hijacks a link.
- Service worker: prefer an app window over the guide page; fall back to `openWindow` when focus fails.
- Updates: no reload under the user. Pass `onNeedReload`; reload when the app is hidden or idle on Home with no ride, and carry `{screen, panel, arg}` across in `sessionStorage`.
- Push health: run the subscription check at boot and on return to front; show "Turn on notifications" on Home and Planned, not only Ride and Drive.
- Bell: remember which items were unread when the list opened.
- "Can you help?" is not sent to the client's own family. "Booking cancelled" gets a reason and neutral words.

**Cheap guards**
- A requested series is one To-answer card ("8 dates, weekly") with "Accept all free" / "Decline all 8", and a confirmation that names the number of dates (APT-1).
- `key={panelArg}` on the appointment panel (APT-4). Confirmation on "Remove ride", hidden while the ride is in progress (APT-5).
- Invite field: no 40-character cut; a pasted link works (FAM-1).
- dobry Pancio sends the amount and count the dialog showed; the server answers `changed` with fresh numbers when they differ; the note shows what was settled (PAY-2).
- The session-feed and kids hints say who really sees them — or the rule changes, see §6 decision 7 (SEC-3).
- Refetch `siosia_config` on return to front, throttled (APP-1). Info tips: 44 px target, close on tap (APP-3). Wording fixes (APP-4).
- In-app guide: accounts and sign-in, proposing a change, Payment, settling up, in both languages (DOC-1).

Done when: the checklist in §7.1 passes on two phones.

### 3.2 Release 2.16 — "settle a period"

Your point 4, with the money findings around it. Design in §5.

- Settle up to a chosen date, with the period and the items recorded and shown (PAY-1), item rows locked while settling (PAY-12).
- Week marks include tips and are returned per other side, so they add up (PAY-3).
- "Settled on …" / "to pay" shown on the appointment's Payment card and on the ride receipt. The rider's "Mark as paid" tells the driver and can be undone for 24 h (PAY-5).
- Settlement rows follow a side when its key changes (PAY-8). Joining a family with an open balance or a contract asks first and says what it means; leaving a family of one says how many contracts end; the provider is told when a contract ends this way (PAY-7, FAM-2).
- "Apply to past appointments" shows the count, the total difference and how many were already settled, then asks (PAY-9).
- Unpaid items stay due past 52 weeks and are kept out of retention (PAY-11). Family report shows in-family work apart (PAY-10). One rounding rule on both sides (PAY-13).
- Kids are detached from a request once it is declined, withdrawn or expired (SEC-4).
- Tip notification lands on the ride; "contract applied" lists what changed (CH-15). Report: latest answer wins (APP-2).

### 3.3 Release 2.17 — "one conversation per person"

Your point 3. Design in §4 (phases 2 and 3): the conversation view with events as topics, a general thread so one can always write, the other sources (session notes and photos, change notes, settlement comments) in the same view. Also History paging and search (APP-5) and keeping the lower panel mounted so drafts survive (APT-14).

### 3.4 Release 2.18 — rides and change proposals

- Pushes for a live ride that is cancelled, searching again, expired, or taken away from a dropped driver (RIDE-1). A given-back booking is announced again (RIDE-3).
- A ride in progress ends by itself after `max(3 × estimate, 60 min)` of driver silence, or the rider gets "End ride" then (RIDE-2).
- "Stop notifications" whenever standby is on and the driver is offline (RIDE-5). Offer card above panels (RIDE-4). Stale-fix marking (RIDE-6).
- Outbox: per-kind maximum age, backoff, per-row isolation, send timeout (OPS-2, OPS-3). Migration: `set local lock_timeout`.
- "It did not take place": a change both parties agree to, which takes the item out of cost, reports and To settle (PAY-6, APT-2).
- Change proposals: an ahead-move of a session under way lapses at the booked end; the passenger is told when a change cancels their ride; the proposer is told when a proposal lapses (CH-12); Accept carries the proposal id (APT-6); an unchanged start skips the 30-day check (APT-7); the current length is always allowed (APT-8); windows count from the moment a past move was accepted (APT-9); series expiry by the earliest date still requested (APT-10); the rest of APT-11 and APT-12.

If lost rides hurt more than unclear money, 2.18's ride part can go before 2.16 — the two do not touch the same code.

---

## 4. Design — one conversation per person, events as topics

### 4.1 What the user sees

- **Messages** (Home card and the chat icon in every header): people I have threads with — photo, name, the last line with its topic ("Childcare · Tue 3 Nov: See you at four"), time, unread count.
- **A conversation** with one person is a single scroll, oldest on top. It is grouped into **topics**. A topic is one event — an appointment or a ride — or **General**.
  - A topic header reads like an email subject: icon, "Childcare · Tue 3 Nov 16:00–19:00", a status chip (Planned / Now / Done / Cancelled), and an arrow that opens the appointment or the ride.
  - Under it: the messages of that event. From phase 3 also the session notes and photos, the request note, change-proposal notes and thin lines for what happened ("Accepted", "Moved to Wed 16:00", "Settled 16 Nov").
  - Older topics are folded to one line ("Childcare · 3 Nov — 5 messages, 2 photos") and open on tap. That is the tree: person → topics → messages.
- **Writing.** The input carries a topic chip: "Re: Childcare · today 16:00 ▾". It defaults to the topic I came from, else the newest open topic with this person, else General. "Reply" on a topic header switches to it.
- **A closed topic** (24 h after the end) stays read-only. Reply there writes into General with an "about" tag pointing at that event; the message is shown under that topic as a later reply. So one can always write, and old event threads stay closed.
- **Entry points:** History and Planned rows, the appointment panel, ride screens and receipts, Messages, a push. All open the same conversation, scrolled to the topic.

### 4.2 Data model

- **Phase 1 (2.15): nothing new stored.** `messages` already has `room`, `ride_id` / `appointment_id`, `sender` (`0001_siosia.sql:521-535`). The list is computed from the rooms I am a party of.
- **Phase 2 (2.17):**
  - `direct_threads (id uuid pk, a uuid, b uuid, created_at)`, unique on the ordered pair — the General thread of two people.
  - `messages`: add `direct_id uuid references direct_threads on delete cascade`, `about_appointment uuid references appointments on delete set null`, `about_ride uuid references rides on delete set null`. The two check constraints become "exactly one of ride, appointment, direct" and `room = 'dm:' || direct_id` for the third case.
  - `siosia_room` and the client's `chatRoomOf` (`store.ts:52`) accept `dm:<uuid>`.
- Rooms `ride:<id>` and `appt:<id>` keep their rules unchanged, including the reset when a ride gets another driver.

### 4.3 Server functions and `Backend` methods

| Method | Returns | Phase |
|---|---|---|
| `chats()` → `siosia_chats()` | `[{ party, other, last: { text, at, mine, room, title }, unread }]`, newest first, 50 at most | 1 |
| `conversation(party, { before?, limit?, markRead? })` → `siosia_conversation(text, timestamptz, int, boolean)` | `{ other, topics: [{ room, kind, title, open, unread, messages[] }], more, writable: [room…] }` | 2 |
| `sendMessage(room, text, about?)` | the message; `about` only for `dm:` rooms | 2 |
| `directRoom(party)` → `siosia_direct_room(text)` | the room id, created on first use | 2 |

- `party` is a public id; no user id reaches the client. A person with several accounts (phones on a master profile) is one conversation, through `siosia_person_accounts`.
- Paging is by time across topics: the newest 50 messages, then "Show earlier". Open topics are listed even when empty, so one can start writing.
- Feature names: `chats` (phase 1), `conversations` and `direct` (phase 2).

### 4.4 Read marks, presence, push

- A conversation's unread is the sum over its rooms; `MyState.unreadChats` stays the total. Opening a conversation marks all its rooms read and stamps presence for each, so no push arrives for what is on screen. The service worker's question "is this room in front?" is answered yes when its conversation is open.
- Push tag and URL stay per room (`./?chat=<room>`); the app opens the conversation at that topic. Old notifications keep working.
- Chat stays out of the bell; Messages has its own badge.

### 4.5 Privacy

- A driver removed from a ride loses that ride's topic, as today. A General thread with a driver is allowed only after a ride *completed* with them.
- Who may start a General thread: two members of the same realm who share an appointment, a completed ride or a contract within the last 12 months, or a family. (§6 decision 2.)
- Family members do not read each other's chats. (The session feed stays shared with the family, as today.)
- Deleting a profile deletes the messages it sent, as today. An account merge re-points `direct_threads` and joins duplicates. General messages are deleted after 12 months, like the rest.

### 4.6 Phases

1. **2.15** — Messages list, chat buttons everywhere, gone-room handling. No schema change.
2. **2.17a** — the conversation view over the existing rooms; then `direct_threads` and the "about" tag.
3. **2.17b** — other sources inside topics: session notes and photos first, then change notes, settlement comments, event lines. Search within a conversation.

### 4.7 Tests

Engine and SQL twins: grouping by person, a person with two accounts, a re-dispatched driver sees nothing, realms, paging, unread sums, mark-read, who may open a General thread. UI: list, topic headers, folded topics, the input's topic chip, reply to a closed topic. Navigation: a link to a gone room. E2E on two pages: a message after the end → badge → Messages → read → badge gone.

---

## 5. Design — settle a chosen period

### 5.1 What the user sees

- **Settle up** becomes its own panel, opened from the report, from Home and from every `pay_*` notification. The weekly report keeps a line per other side for *that* week ("this week: 240 to pay") with a link to it.
  - *As built in 2.16 (decision recorded at the release review, 2026-11-28):* no entry from Home — the panel opens from the report's To settle and week lines, `./?open=settle` and the `pay_*` notifications (FR-371, V113). Home has no money line today; a Home entry shown only while something is due is left for a later release, the owner's call.
- For each other side, a **ledger by week**: "3–9 Nov · 3 items · 240", "10–16 Nov · 2 items · 160", "this week so far · 1 item · 80". A week opens to its items: date, service or ride, amount, tip, and "changed after settling" where that applies.
- **dobry Pancio** opens a sheet: "Settle with Roman, Anna up to: ◉ Sun 16 Nov ○ Sun 9 Nov ○ today — everything". It shows what that covers: "They pay you 400 for 3–16 Nov (5 items)". The button reads "dobry Pancio · 400".
- Default date: the end of the week the user came from; from the panel itself, the end of the last full week if anything there is unpaid, else today.
- The other side's notification: "Roman marked 3–16 Nov as paid: 400 (5 items). 80 from this week is still open."
- **Recent settlements**: "3–16 Nov · 5 items · 400 · dobry Pancio from Roman, 2 days ago", opening to the items.
- On each item (appointment Payment card, ride receipt): "Settled 16 Nov" or "To pay".

### 5.2 Data model

- `settlements`: add `period_to date` (the chosen date; null = everything), `period_from date` (the oldest item covered), `amount_in numeric`, `amount_out numeric` (the two directions before netting).
- New `settlement_items (settlement_id, appointment_id, ride_id, amount)`. Today the item only remembers its *last* settlement (`settlement_id` is overwritten), so history is lost when a later tip is settled.

### 5.3 Server functions

- `siosia_settle_up(p_party text, p_until date default null, p_expect_net numeric default null, p_expect_count int default null)`.
  - The one-argument call of a cached older app keeps meaning "everything" — exactly what its dialog says.
  - With `p_until`: items dated up to the end of that day in the deployment's time zone (appointments by start, rides by end — the report's own rule).
  - With `p_expect_*`: answer `changed` and the fresh numbers when they differ (PAY-2).
  - Lock the item rows before summing (PAY-12).
- `siosia_due_items(p_party text)` → the ledger: items with date, kind, amount, direction, week.
- `siosia_remind_payment(p_party, p_until)`: the reminder names the same period. The 12-hour limit stays per pair.
- Engine twins `settleUp`, `dueItems`, `remindPayment`. Feature name `settlePeriod`.

### 5.4 Rules to get right

- **The amount** is the net of exactly the items in the period, both directions. Afterwards the balance is the total minus that, not zero. The period's net can point the other way from the total, so "received / paid / even" comes from the period.
- **Changes after settling** (a tip within 7 days, a corrected time, a move, a contract applied to the past) leave a remainder on an already settled item, dated in that item's week. "Up to a date" sweeps these in. This is why the rule is a cut-off date and not "tick this week": ticking single weeks would leave crumbs in older ones. Never store "week W is settled".
- An unsettled appointment moved across the date simply falls on the side its new date says. An appointment and its ride home can fall on different sides of Sunday midnight; the sheet lists the items, so this is visible.
- Rides marked paid or collected on the receipt stay out, as today.
- Sides are today's sides. §3.2 adds the re-key so history follows.

### 5.5 Phases

1. **2.15** — the amount shown is the amount settled (PAY-2). No schema change.
2. **2.16** — the date, the period columns, `settlement_items`, the ledger, the new words in push and history, item marks.
3. **Later, if wanted** — take back a dobry Pancio within 24 h; the other side answers "not received", which reopens the items. Paying a part.

### 5.6 Tests

Twins: a cut-off in the middle of the unpaid items; a remainder on an older settled item is swept in; the period's net against the total's; `changed` on a mismatch; the one-argument call unchanged; an item moved across the date; reminders with a period. UI: the sheet's options and default, the item list, history with a period. E2E: two weeks unpaid → settle the first → the second stays due on both pages.

---

## 6. Decisions for you

| # | Question | Recommended | If you choose otherwise |
|---|---|---|---|
| 1 | Writing after an event is over | Keep 24 h per event; add the General thread with an "about" tag (§4.1) | Simply extend the window (say 30 days): less work, but an old thread per event stays the only place to write |
| 2 | Who may start a General thread | People who share an appointment, a completed ride, a contract or a family | Any member: simpler, anyone in the group can write to anyone |
| 3 | Where unread chat shows | Its own Messages icon and badge; the bell stays for everything else | Chat lines inside the bell: one place, but messages push other news out of its 50 entries |
| 4 | Default period of a dobry Pancio | Up to the end of the last full week | "Everything to today" as the default keeps today's behaviour with the date now visible |
| 5 | Undoing a dobry Pancio | Later phase: take back within 24 h, and "not received" from the other side | Keep comments only |
| 6 | Membership at lockdown (SEC-1) | **Keep invite-only**: the code and `#join=` links already work for signed-in accounts | Open, as decided on 30 Oct: then at least hide open requests' addresses and block "take" for members nobody invited |
| 7 | Who sees kids' cards and the session feed (SEC-3) | The carer and the client's family only; the carer's own family no longer | Keep the rule and correct the three texts that promise otherwise |
| 8 | "It did not take place" (PAY-6) | Add it, agreed by both parties like a change | Leave as is: the only exits stay a dobry Pancio or shortening to 15 minutes |
| 9 | Order after 2.15 | 2.16 settle → 2.17 conversations → 2.18 rides and changes | Rides first, if a lost ride hurts more than unclear money |

**Status after 2.15 (review, 2026-11-27).** Decision 7 is **not yet confirmed** by the owner in this
plan. 2.15 implements its *alternative*: the visibility rule (`Engine.sees` / `siosia_sees`) is
unchanged — the carer's own family still sees the kids' cards and the session feed, as since 2.6 —
and only the texts were corrected to say so (FR-363, V106). If the owner picks the recommended
option, the narrowing of the rule (twins + SQL tests + the texts again) belongs in 2.16. Record the
choice here when it is made.

**SEC-2, open.** The demo's profiles now use made-up nicknames (Lena, Marek), places and car; the
test fixtures no longer carry the two real addresses. Still to decide: whether to rewrite git
history (the old values stay in earlier commits), and the operator files that name the real people
on purpose (`docs/SETUP.md` example ids, `scripts/ops/2026-11-accounts.sql`).

---

## 7. Checks before each release

### 7.1 Release 2.15, on two phones (one iPhone with the installed app)

1. Finish a ride. From History open the ride: receipt, tip and chat are there.
2. Write to the other person after an appointment ended. The other phone: badge on Home → Messages → the thread → badge gone.
3. Have the driver write on a taken booking of an appointment ride. The rider finds a chat button on the appointment.
4. Give a booking back after writing in its chat; tap the old chat notification: one sentence explains, no error loop.
5. Decline an appointment; on the other phone tap the notification, with the app closed and with it open: the appointment opens.
6. During an active ride tap an appointment notification: it opens over the ride screen.
7. Deploy a new build, then tap a notification: the target survives the update.
8. Remove the phone's push subscription row by hand; open the app on Home: it re-subscribes or offers "Turn on notifications".
9. A weekly series of 8: one card; Decline asks and names 8 dates.
10. Paste a full `#join=` link into the invite-code field: it joins.

### 7.2 Every release

`npm run lint`, `npm run typecheck`, `npm test`, `npm run e2e`; `git fetch` and compare `origin/main`; push bundle rebuilt if `push-text.ts` changed; a review of the diff; SQL applied with nobody in a ride.

---

## 8. Smaller findings, kept for reference

Not scheduled above; pick up when the code nearby is open.

- **Lists and load:** during an active ride every open list reloads every 5 s; Planned and History poll every 30 s even when hidden; Planned holds a GPS watch for anyone with a car (`store.ts:1055-1059`, `Bookings.tsx:107`). The session feed is rendered whole above the appointment's actions and refetched whole every 20 s (`Appointment.tsx:268`). The sweep row-locks every appointment of the next 24 h on each run (`0001_siosia.sql:3672-3674`).
- **Failures shown as nothing:** a failed "rides to take" load reads as zero (`Bookings.tsx:177`); "Service unavailable" at launch never recovers when the connection returns (`store.ts:333-336`). There is no error boundary.
- **Counters:** the bell's badge clears only by opening the bell; Home's Planned count and "Next:" ignore the family's appointments that Planned lists; "You could help" lights up for every member, also for services they do not offer.
- **Contracts:** new rates never reach appointments already booked (a 12-week series keeps the old rate) while the line still says "contract rate"; "Stop booking ride for the coming dates" leaves the rides already booked; one message for five different limits, without the number.
- **Family and accounts:** the 11th unused invite link is refused with the bookings wording, and links cannot be listed or revoked; an invitation from someone who then left still seats the invitee; engine and SQL differ when a family of one with both an active contract and a proposal merges.
- **Security, low:** no cap on push subscriptions or photo objects per person; notification loops can flush the bell; nicknames are not unique; test accounts share the drivers' presence topic and can read real members' profile photos; the site shares its web origin with other GitHub Pages projects of the same account; proposing a contract gives the other person a family of one before they answer.
- **Twin drift, tiny:** `est_min` rounds 12.5 to 12 in SQL and 13 in the engine; the SQL heartbeat checks only driver-role rides for "idle"; a series starting 02:00–02:59 on the last Sunday of October differs by an hour.
- **Rating comments** are stored and shown to no one (`AfterRide.tsx:85-94`, `Appointment.tsx:872`).
- **Paperwork:** write Amendments 2.12–2.12.3 into the prose spec; extend TRACEABILITY past FR-325; give the smoke test a signed-in identity before lockdown.

Next ids when this is taken into the spec: FR-349, V99, T73, B17.
