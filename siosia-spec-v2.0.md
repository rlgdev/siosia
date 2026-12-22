# Siosia 2.0 — Service Catalog Specification

**Created**: 2026-10-20 · **Author**: Roman · **Status**: Draft v2.0 for review · **Builds on**: [`siosia-spec-v0.1.md`](siosia-spec-v0.1.md) and the v1 code as of commit `619544e`

Siosia 2.0 turns the ride-hailing app into an app for sharing services with your Siosia. A client asks for a service from a catalog — learning, childcare, a ride — for a date, a start time and a duration; the Siosia accepts or declines, and when she accepts she can add a ride to the appointment (she needs to get there, or back). Both sides keep the appointment in their schedule, and both are reminded one day and two hours before, with the status of the appointment and of its ride (confirmed or still pending). A lesson can repeat every week, and any appointment goes into Apple or Google Calendar with one tap. The app opens on three buttons: **Siosia** (the catalog), **Planned** (the schedule) and **History**. Everything v1 does — rides now or booked, dispatch, live tracking, drivers, notifications, master profiles, the iPhone app — stays and becomes one entry of the catalog.

## 1. Scope

2.0 delivers the service loop — request, answer, ride as part of the service, reminders, schedule, history — on top of the complete v1 ride loop, for the same bounded pilot group, at the same zero running cost. Status: draft for review. Section numbers in this document refer to this document; v1 sections are cited as *v0.1 §n*.

**Goal.** One link, one app, three buttons. A client opens the app, taps *Siosia*, picks a service, a time and how long, and sends the request. The Siosia sees it in *Planned*, accepts, adds the ride she needs, and both of them are reminded the day before and two hours before with "ride: confirmed" or "ride: no driver yet". Nothing else to install, nothing to pay for.

**Who uses it**

| Role | Wants | Gets in 2.0 |
| --- | --- | --- |
| Client (receives the service; v1 rider) | Help at a known time: a lesson, someone with the kids, a ride | The catalog, a request form with date, start, duration, place and a note, the answer as a notification, the appointment in *Planned*, reminders with the ride status, history |
| Siosia (provides the service; v1 driver generalised) | To see what is asked of her, answer, get there and back, keep her schedule | Requests to answer in *Planned*, Accept with a ride attached, her schedule in both roles, the same reminders, history |
| Driver (v1, unchanged) | To take rides ahead or on demand | Rides to take in *Planned*, Go online from the catalog, the v1 driver screens |
| Operator | No new cost or maintenance | The catalog as configuration (one SQL call or the demo config file), the same free tiers, an idempotent database upgrade |

A person may hold several roles: Toria is a client, Roman drives, a Siosia may offer childcare and also need rides. The two sides of one appointment are always two different users.

**Scale ceiling** (adds to *v0.1 §1*): ≤ 200 appointments per month, ≤ 10 providers, ≤ 10 open appointments per client. The free-tier budget of *v0.1 §10* holds with room to spare (section 10).

**In scope for 2.0**

- Start screen with *Siosia*, *Planned*, *History* (section 3)
- A configurable service catalog; *Ride* is one of its entries and opens the v1 rider flow (section 4)
- Service requests with type, date, start time, duration, place and note, addressed to one provider; accept and decline (sections 5, 6)
- A ride attached to an accepted appointment, there and back, by either party, run by the v1 booking machinery (section 7)
- Reminders 1 day and 2 hours before, to both parties, with the appointment and ride status; event notifications for every step (section 8)
- *Planned* as the schedule of both roles, *History* as the merged past (section 9)
- Recurring appointments: a request may repeat weekly or every two weeks as a series the Siosia answers as a whole; her rides repeat with it (sections 6, 7)
- *Add to calendar*: any confirmed appointment, series or booked ride into Apple Calendar (.ics) or Google Calendar, with the reminders as alarms (section 8)
- Profile additions: *My place* and *Services I offer* (section 9)
- Demo mode with a robot Siosia; EN and PL; docs and guide updated

**Out of scope for 2.0** (recorded so nobody adds them by accident)

- Payments, invoices, hourly billing — a price may be shown, money changes hands outside the app (as *v0.1* FR-053)
- Availability calendars, working hours (a Siosia declines what she cannot do)
- Chat, calls, photos, documents
- A subscription feed of the whole schedule (webcal); 2.0 adds calendar events one at a time
- Counting late cancellations of appointments (decision of 2026-10-20, section 16); the v1 ride counters stay
- Requests broadcast to every provider offering a type (a request goes to one chosen Siosia; see Q13)
- Admin UI; the operator edits the catalog with one SQL call

## 2. From v1 to 2.0

What carries over and what changes. The v1 ride loop is kept as is; 2.0 wraps it.

| Topic | v1 (*v0.1*) | 2.0 |
| --- | --- | --- |
| Start screen | S1: *Ride* / *Drive* mode cards, mode remembered per device | S1: *Siosia* / *Planned* / *History*; no sticky mode; an active ride or an online driver reopens where it was (FR-082) |
| Roles | Rider, driver | Client, provider ("Siosia") and driver; rider = client of the *Ride* entry, driver = provider of the *Ride* entry |
| What can be asked for | A ride now or booked for later | Any catalog entry for a date, start and duration; *Ride* keeps the v1 form |
| Who answers | Every driver in range (dispatch), first accept wins | One chosen Siosia accepts or declines; rides still go to dispatch |
| Schedule | *My bookings* / *Booked rides* panels | *Planned*: appointments and rides, both roles, grouped by day |
| History | *Ride history*, *Earnings & history* | *History*: appointments and rides merged; earnings on top for drivers |
| Notifications | Booking and ride events | Plus appointment events and two reminders per appointment, both sides |
| Profile | Nickname, language, vehicle, account | Plus *My place* and *Services I offer*; *Switch mode* removed |
| Master profiles | One role: rider (fixed fare, default places) or driver (preset car) | Same for rides; a master profile also presets what it offers |
| Data | Rides, offers, ratings | Plus appointments and series; a ride may belong to an appointment |
| Recurring | — | A request may repeat weekly or every two weeks; one answer covers the series; rides repeat with it |
| Calendar | — | *Add to calendar* on appointments, series and booked rides: Apple Calendar (.ics) or Google Calendar |
| Server rules | Engine in the browser = SQL twin | Same rule, same tests, extended |

## 3. Start screen and navigation

**S1 Home** shows a greeting with the nickname (as today), the demo banner and the app hint when they apply, and three large buttons:

| Button | Opens | Badge (from the user's live state) |
| --- | --- | --- |
| **Siosia** | C1 the catalog | Providers: "N to answer" while requests wait for them |
| **Planned** | P1 the schedule | Count of upcoming items and the next one: "Next: Childcare, today 14:00" |
| **History** | H1 the past | — |

Below them the v1 footer stays: language, *How it works*, profile / sign-in. The *Ride* and *Drive* mode cards are gone from S1; *Ride* is the first catalog entry and *Drive* is the provider's *Ride — Go online* card in the catalog.

**Opening rules**

1. The app opens on S1.
2. If the user has an active ride in either role (requested … in\_progress) or an offer card, it opens on that ride screen (R2–R4, D2–D4), as the v1 "screen follows the active ride" rule.
3. If the user is online as a driver, it opens on D1. Leaving D1 (offline) returns to S1.
4. `?mode=ride` opens R1 and `?mode=drive` opens D1 (kept from v1); `?open=siosia|planned|history` opens that screen. A notification tap opens `?open=planned`.
5. Browser back always leads back towards S1; no screen is a dead end.

**Screen list** (new ids; v1 ids R1–R5 and D1–D6 keep their meaning, S2–S4 are extended)

| Id | Screen | Who | Shows / lets the user do |
| --- | --- | --- | --- |
| S1 | Home | all | *Siosia*, *Planned*, *History*; language, guide, profile |
| S2 | Profile | all | v1 fields plus *My place* (label + pin or address) and *Services I offer* (toggles); *Switch mode* removed |
| C1 | Catalog ("Siosia") | all | Entries with icon, name, description, duration hint, price if set, who offers it; *Ride* opens R1; providers see *You offer* first: *Ride — Go online* (D1) with the count of rides to take, and their other offered entries |
| C2 | Request form | client | Provider (preselected when only one offers it), date and start time, duration, repeat (none, weekly, every 2 weeks; until a date or a number of times), place (default *My place*), note, price preview, *Send request* |
| C3 | Appointment | both | Everything the viewer may see: service, time range, the other party, place, note, status, attached rides with status; actions: *Accept* / *Decline* (provider, while requested), *Add ride there* / *Add ride back* (for a series: *for all remaining*), *Remove ride* (passenger), *Add to calendar*, *Cancel* (for a series: *This one* / *All remaining*) |
| C4 | Accept sheet | provider | Opens on *Accept*: optional *I need a ride there* / *… back* with prefilled places and times (section 7); on a series the ticks apply to every occurrence; *Confirm* |
| P1 | Planned | all | *To answer* (providers), *Rides to take (N)* (drivers), then upcoming items grouped by day with status chips and actions |
| P2 | Rides to take | drivers | The v1 open-bookings list (distance from here, *Take this ride*) inside P1 |
| H1 | History | all | Finished appointments and rides, newest first; earnings today / this month for drivers |
| R1–R5, D1–D6 | v1 rider and driver screens | — | Unchanged; reached from C1 (R1, D1), from P1 (bookings) and by the opening rules |

## 4. Service catalog

The catalog is deployment configuration, not code. The operator sets it once; clients read it with the rest of the deployment config.

**Catalog entry**

| Field | Meaning | Rule |
| --- | --- | --- |
| `id` | Stable key, e.g. `learning` | `^[a-z][a-z0-9_]{1,23}$`; never reused; an entry is disabled, not deleted, so old appointments still resolve |
| `kind` | `ride` or `time` | Exactly one entry has kind `ride` (id `ride`): it opens the v1 rider flow and is provided by drivers. `time` entries create appointments |
| `name`, `description` | `{en, pl}` | Shown in the user's language; ≤ 40 / ≤ 160 characters |
| `icon` | One emoji or a profile-icon id | Shown on C1, P1, H1 and in reminders |
| `duration` | `{default, min, max, step}` minutes | `15 ≤ min ≤ default ≤ max ≤ 1440`, step 15 or 30; `time` entries only |
| `price` | `null`, `{perHour}` or `{fixed}` in the deployment currency | Optional; shown on C1 and C2 and frozen on the appointment; never charged |
| `needsPlace` | Whether a place is required | Default true (childcare happens somewhere); false allows an online lesson |
| `enabled` | Shown and requestable | Disabled entries stay resolvable for history |

**Defaults seeded on first run** (the operator edits them):

| id | kind | name EN / PL | duration (default, min–max, step) | price |
| --- | --- | --- | --- | --- |
| `ride` | ride | Ride / Przejazd | — (v1 form: now or booked) | v1 tariff or the master profile's fixed fare |
| `learning` | time | Learning / Nauka | 60, 30–240, 30 | none |
| `childcare` | time | Childcare / Opieka nad dziećmi | 180, 60–720, 30 | none |

At most 12 entries. The operator sets the catalog with `siosia_set_services(jsonb)` (SQL editor, service role), the demo backend reads `deployment.services` from `config.json`; `siosia_config()` returns the enabled entries to clients.

**Who offers what.** A provider turns entries on under *Services I offer* on S2 (`profiles.offers`). *Ride* is offered by having a vehicle and going online (v1 FR-004), not by a toggle. A master profile presets `offers` for every phone that uses it: the driver master (Roman) offers `ride`, the rider master (Toria) offers nothing; the operator changes this with `siosia_set_master`. C1 shows under each entry who offers it — nickname, icon and rating, never a user id (FR-143) — and disables an entry nobody offers ("Nobody offers this yet").

**Price.** When an entry has a price, C2 shows the resulting amount for the chosen duration ("2 h · 80 PLN"), the appointment freezes it, and P1/H1 show it. No entry has a price by default (Q10). Money is settled outside the app.

## 5. User stories and acceptance scenarios

Numbered on from *v0.1* US1–US8. P1 stories are 2.0's MVP.

### US9 — Client requests a service from the catalog (P1)

A client opens the app, taps *Siosia*, picks *Childcare*, sees that Siosia offers it, chooses tomorrow 14:00 for 3 hours at *My place*, writes "Kids back from school at 14:30", and sends. The request shows in *Planned* as "Waiting for Siosia", and Siosia gets a notification.

**Independent test**: two tabs on the demo backend; the request appears in both *Planned* lists within 1 s with the right time range and status.

1. **Given** the catalog shows *Childcare* offered by one provider, **When** the client opens it, **Then** C2 preselects that provider, defaults the duration to 3 h and the place to *My place*, and *Send request* is disabled until the time is at least 30 min ahead.
2. **Given** a valid form, **When** the client taps *Send request*, **Then** the appointment is `requested`, P1 lists it under tomorrow with "Waiting for Siosia", and the provider receives *New request: Childcare, Wed 22 Oct, 14:00–17:00*.
3. **Given** the client already has 10 open appointments, **When** they send one more, **Then** the server refuses with `too_many` and the form says so.
4. **Given** an entry nobody offers, **When** C1 shows it, **Then** it is disabled with "Nobody offers this yet".

### US10 — Siosia answers; the appointment lands in both schedules (P1)

Siosia opens *Planned*, sees *To answer: 1*, reads the request and taps *Accept*. The client is notified; both see "Confirmed" in *Planned*. Had she tapped *Decline*, the client would see "Declined" in *History* and could ask someone else or another time.

**Independent test**: accept in one tab; the other tab's P1 shows "Confirmed" within 1 s; decline another request; it moves to H1 as "Declined".

1. **Given** a `requested` appointment, **When** the provider taps *Accept*, **Then** C4 opens (ride options, section 7); on *Confirm* the appointment is `accepted`, the client is notified *Siosia accepted*, and both P1 lists show "Confirmed".
2. **Given** the provider already has an accepted appointment or a taken booking overlapping the time, **When** she accepts, **Then** the server refuses with `overlap` and names the clash.
3. **Given** a `requested` appointment, **When** the provider taps *Decline*, **Then** it is `declined`, the client is notified, and it leaves both P1 lists.
4. **Given** a `requested` appointment whose start time passes without an answer, **When** the server sweeps, **Then** it is `expired` and the client is notified *No answer from Siosia*.

### US11 — A ride as part of the service (P1)

On *Accept*, Siosia ticks *I need a ride there*. The sheet prefills pickup = her *My place*, dropoff = the appointment place, pickup time = 14:00 minus the route time minus 10 minutes. The ride is a normal booking: Roman sees it under *Rides to take* and takes it. Both Siosia and the client now see "Ride there 13:20 · Roman ✓"; before that they saw "no driver yet".

**Independent test**: three tabs (client, Siosia, driver) or the robot drivers; the ride line on the client's P1 goes from "no driver yet" to the driver's name within 1 s of *Take this ride*.

1. **Given** an `accepted` appointment, **When** the passenger adds a *there* ride, **Then** a `scheduled` ride linked to the appointment exists with pickup time before the start, the fare frozen, and drivers are notified *New booking* as in v1.
2. **Given** an attached ride without a driver, **When** a driver takes it, **Then** the passenger gets *Roman will drive you* (v1) and the other party gets *Ride confirmed: Roman*; P1 shows the driver's name on both sides.
3. **Given** an attached ride, **When** the non-passenger looks at C3, **Then** they see leg, pickup time, status and driver — not the passenger's pickup or dropoff.
4. **Given** an attached ride whose derived pickup time is less than 30 min ahead, **When** the sheet opens, **Then** *Add ride* is disabled with "Too soon to book — request a ride from *Siosia → Ride* when it's time".
5. **Given** an appointment with rides, **When** either party cancels the appointment, **Then** rides not yet in progress are cancelled, their drivers notified, and the appointment shows "Cancelled" in H1.

### US12 — Reminders one day and two hours before, with the ride status (P1)

The day before at 14:00 and again at 12:00, both the client and Siosia receive *Tomorrow 14:00–17:00: Childcare* / *In 2 hours: Childcare* with "Confirmed · Ride there: Roman ✓" or "Ride there: no driver yet". A client whose request is still unanswered reads "Waiting for an answer from Siosia"; the provider reads "Please answer".

**Independent test**: engine and SQL tests with a faked clock: exactly one reminder per party per slot, correct words for every status combination, none after cancel.

1. **Given** an `accepted` appointment with a confirmed ride, **When** the clock reaches start − 24 h, **Then** both parties are queued one reminder each within 1 min, naming the service, the range, the other party, the place, "Confirmed" and "Ride there: Roman ✓".
2. **Given** the same appointment at start − 2 h with the ride still without a driver, **When** the sweep runs, **Then** the reminders say "Ride there: no driver yet".
3. **Given** an appointment requested 20 h before its start, **When** start − 24 h is already past, **Then** no day-before reminder is sent; the 2 h one is.
4. **Given** a cancelled or declined appointment, **When** a reminder moment passes, **Then** nothing is sent.
5. **Given** a user without notifications on, **When** they open *Planned*, **Then** the item carries the same words ("Tomorrow", "In 2 h", ride status) in the list.

### US13 — Planned and History are the schedule (P1)

*Planned* shows, day by day, everything coming up in both roles: appointments as client or as Siosia, rides booked as rider or taken as driver, the active ride. *History* shows what is finished, newest first, with earnings for drivers.

**Independent test**: a user with one appointment as client, one as provider, one booking as rider and one taken booking as driver sees four items in P1 under the right days; after they finish, four items in H1.

1. **Given** items in both roles, **When** P1 opens, **Then** they are grouped Today / Tomorrow / weekday date, soonest first, an in-progress appointment on top as "Now until 17:00".
2. **Given** a driver with bookings to take, **When** P1 opens, **Then** *Rides to take (N)* lists them with the distance from here and *Take this ride*, as the v1 panel did.
3. **Given** a finished appointment and a completed ride, **When** H1 opens, **Then** both are listed with date, type, the other party, status and price or fare, and a driver sees today / this month totals above.

### US14 — My place and Services I offer (P2)

A client saves *My place* once, so every request starts there. A Siosia turns *Learning* and *Childcare* on under *Services I offer* and appears in the catalog.

1. **Given** no *My place*, **When** C2 opens, **Then** the place field is empty and the client sets it by pin or address; saving offers to keep it as *My place*.
2. **Given** a provider turns an entry off, **When** C1 refreshes, **Then** she no longer appears under it; her accepted appointments stay.
3. **Given** a rider master profile, **When** its S2 opens, **Then** *My place* is the master's default pickup and *Services I offer* is hidden.

### US15 — Changes and cancellations (P2)

Either side can cancel; attached rides follow; nothing is counted against anyone.

1. **Given** an `accepted` appointment 3 h ahead, **When** the client cancels, **Then** the provider is notified at once and the appointment is `cancelled` by client; no cancellation counter changes (decision of 2026-10-20).
2. **Given** a `requested` appointment, **When** the client cancels, **Then** nothing is counted and the provider is notified.
3. **Given** a provider cancels an `accepted` appointment, **When** attached rides exist, **Then** the passenger's rides are cancelled and their drivers hear *Booking cancelled*.

### US16 — Rating a service (P3)

Both parties may rate a `done` appointment once within 24 h; the stars feed the same per-user rating as rides.

1. **Given** a `done` appointment, **When** H1 opens within 24 h, **Then** it offers 1–5 stars and a comment; a second rating is refused with `already_rated`.

### US17 — A lesson every week (P2)

A client asks for *Learning* every Tuesday at 16:00 for an hour, eight times. Siosia accepts once; eight appointments land in both schedules, each with its own reminders, and her ride there repeats with them. Either side can cancel one occurrence or all remaining ones.

**Independent test**: two tabs; one request with *Repeat: weekly, 8 times* produces eight items on both P1 lists and one notification each way.

1. **Given** C2 with *Repeat* weekly and *Times* 8, **When** the client sends, **Then** the provider gets one *New request* naming "every Tuesday 16:00–17:00 from 28 Oct, 8 times" and P1 shows eight items with a repeat marker on both sides.
2. **Given** one occurrence clashes with a booking Siosia took, **When** she accepts, **Then** seven occurrences are `accepted`, the clashing one is `declined`, and both sides are told which date.
3. **Given** she ticked *I need a ride there* on *Accept*, **When** occurrences come within the booking horizon, **Then** each gets its booking without anyone touching the app — at once for the first ones, by the sweep for the rest.
4. **Given** the client cancels *All remaining* from the fifth occurrence, **When** they confirm, **Then** occurrences 5–8 are `cancelled`, their rides too, and Siosia gets one notification.
5. **Given** an unanswered series, **When** its first occurrence's start passes, **Then** the whole series expires with one notification to the client.

### US18 — Add to calendar (P2)

From an appointment, a series or a booked ride, *Add to calendar* puts the event into Apple Calendar or Google Calendar with the time, the place, the other party and the reminders as alarms.

**Independent test**: the Google link carries the right title, times, timezone, location and details; the `.ics` carries UID, alarms, RRULE for a series and STATUS:CANCELLED after cancellation.

1. **Given** an `accepted` appointment, **When** the client taps *Add to calendar → Google Calendar*, **Then** Google Calendar opens prefilled and the client taps *Save* there.
2. **Given** the same on an iPhone, **When** *Apple Calendar* is chosen, **Then** the `.ics` opens with *Add All*; the event carries alarms at the reminder slots and a link back to Siosia.
3. **Given** a series, **When** it is exported, **Then** the calendar gets one repeating event with cancelled and declined dates excluded.
4. **Given** a cancelled appointment, **When** its `.ics` link is opened again, **Then** the file marks the event cancelled, so adding it again removes it from the calendar.
5. **Given** the demo backend, **When** *Apple Calendar* is chosen, **Then** the `.ics` is built in the browser and downloaded.

## 6. Appointment lifecycle

Six statuses; two on the happy path, four terminal. Every transition is validated on the server by status and caller, exactly like rides (*v0.1 §5*).

```mermaid
stateDiagram-v2
    [*] --> requested : Send request · client
    requested --> accepted : Accept · Siosia
    requested --> declined : Decline · Siosia
    requested --> cancelled : Cancel · client
    requested --> expired : start time passes · system
    accepted --> cancelled : Cancel · client or Siosia
    accepted --> done : end time passes · system
    accepted --> cancelled : profile deleted · system
    declined --> [*]
    cancelled --> [*]
    expired --> [*]
    done --> [*]
```

"In progress" is not a stored status: an `accepted` appointment whose start has passed and whose end has not is shown as *Now*.

| From | To | Trigger | Who | Guard and side effects |
| --- | --- | --- | --- | --- |
| — | requested | *Send request* | client | Provider offers the entry and it is enabled; provider ≠ client; start ≥ now + 30 min and ≤ now + 30 days; duration within the entry's range and step; place given unless the entry allows none; note ≤ 200; ≤ 10 open and ≤ 20 new per day per client. Price frozen. Provider notified; both schedules updated. |
| requested | accepted | *Accept* | provider | No overlap with the provider's accepted appointments or taken bookings (`overlap`). Rides from C4 are created right after (section 7). Client notified. |
| requested | declined | *Decline* | provider | Client notified. Not counted. |
| requested | cancelled | *Cancel* | client | Provider notified. Not counted. |
| requested | expired | start time passes | system | Client notified *No answer*. |
| accepted | cancelled | *Cancel* | client or provider | Confirmation step. Other party notified. Attached rides not in progress are cancelled, their drivers notified. Nothing is counted (section 16). |
| accepted | done | end time passes | system | Rating window 24 h. Moves to H1. |
| requested / accepted | cancelled | profile of either party deleted | system | Reason `user_gone`; the other party notified; rides as above. |

**Series (recurring appointments).** A request with *Repeat* creates a series: one `appointment_series` row (rule weekly or every 2 weeks, 2–12 occurrences, the first start within `booking.maxDays`, the last within `appointment.seriesMaxDays`, default 91) and one appointment per occurrence, each living the lifecycle above with `series_id` and `seq`. The series is answered as a whole: *Accept* on any requested occurrence accepts every occurrence that does not clash with the provider's accepted appointments or taken bookings and declines the clashing ones; both parties are told the result in one notification each ("7 of 8 confirmed; declined: 11 Nov"). *Decline* declines all. An unanswered series expires as a whole, with one notification, when its first occurrence starts. After the answer, occurrences live on their own: done at their end, reminders per occurrence, rides per occurrence. *Cancel* on an occurrence offers *This one* or *All remaining* (every future requested or accepted occurrence; one notification to the other party). A cancelled or declined occurrence stays in the series as a gap, so the calendar export can exclude it.

**Timeline of one appointment** (defaults; every number is deployment configuration)

```
send ── T−24 h ── T−2 h ── pickup "there" ── T start ── T+duration end ── pickup "back"
        reminder  reminder  ride starts for    expired     done; rating       ride starts
        both      both      its driver         if still    24 h
                            (30 min before)    requested
```

Times are wall-clock times as picked, stored and shown exactly as picked (the v1 booking rule); the server clock decides when a moment has come.

## 7. Rides as part of a service

A ride attached to an appointment is a v1 advance booking with two extra fields: the appointment it belongs to and its leg. Nothing in dispatch, taking, starting, driving or paying changes.

**Rules**

1. Only an `accepted` appointment may have rides. Either party may add one; the party who adds it is the passenger (the ride's rider).
2. Two legs: *there* (arrive by the start) and *back* (leave at the end). At most one ride per (appointment, passenger, leg) — so at most four per appointment.
3. Prefill (C4 for the provider on *Accept*; C3 *Add ride* for either party later): *there* — pickup = passenger's *My place*, dropoff = the appointment place, pickup time = start − route duration − 10 min, floored to 5 min; *back* — the reverse places, pickup time = end + 5 min. The passenger may change places and time. Route duration comes from the routing service with the v1 straight-line fallback.
4. Server guards on top of the v1 booking rules (lead ≥ 30 min, ≤ 30 days, no overlap with the passenger's other bookings, fare frozen, master fixed fare): a *there* ride's pickup time is before the start; a *back* ride's pickup time is at or after the start; the passenger is a party of the appointment; the leg is free; the appointment is `accepted`.
5. When the derived pickup time is less than 30 min ahead, the sheet refuses to book and points to *Siosia → Ride → Now* at the time (FR-112).
6. The ride then lives the v1 booking life: drivers take it in P2 ahead of time; untaken, it opens to dispatch 20 min before its pickup time and gives up 15 min after; a taken one starts its driver 30 min before. The passenger gets the v1 notifications (*New booking* to drivers, *Roman will drive you*, *Driver is on the way*, *Time to go*).
7. **Ride status** on the appointment, for both parties: *none* (no ride), *pending* (scheduled, no driver), *confirmed* (driver assigned: scheduled with a driver, accepted, arrived, in\_progress), *done* (completed), *failed* (expired or cancelled). Every change from pending to confirmed and back, and to failed, notifies the *other* party (`appt_ride_taken`, `appt_ride_lost`, `appt_ride_failed`), and the words reach the reminders (section 8).
8. The non-passenger party sees of the ride only its leg, pickup time, status and the driver's nickname and icon — not the passenger's pickup or dropoff (a *there* ride's dropoff is the appointment place they know anyway). The driver sees the ride as any booking — rider nickname, places, time — and nothing about the appointment.
9. The passenger may remove the ride (cancel the booking) without touching the appointment; cancelling the appointment cancels every attached ride that is not yet `in_progress`, reason `appointment_cancelled`, drivers notified with the v1 *Booking cancelled*.
10. An attached ride that fails does not fail the appointment: both parties are told *No driver found* and the appointment stays confirmed.
11. **Series.** The ride ticks on C4, and *Add ride … for all remaining* on C3, store a ride template on the series (passenger, leg, pickup, dropoff, time offset from the start or the end). Bookings are created from the template for every accepted occurrence whose pickup time is within `booking.maxDays`: at once for the first ones, then by the sweep (daily) as later occurrences enter the horizon. Each booking is a normal ride. The passenger may remove one occurrence's ride (the template stays) or end the template (*No more rides for this series*). Occurrences beyond the horizon show "ride: booked when within 30 days". To make room, the v1 cap of 5 open bookings per rider becomes `booking.maxOpen` (default 12), and template-created bookings do not count against the 10-new-per-day limit.

## 8. Reminders and notifications

Notifications are Web Push as in v1 (`push_outbox` → Edge Function `push-dispatch`, texts in `push-text.ts` shared with the demo backend, queued only for users with a subscription, in the recipient's language and the deployment's timezone). 2.0 adds ten kinds; the v1 kinds stay.

**Reminders.** For every `requested` or `accepted` appointment and each party, one reminder at start − 24 h and one at start − 2 h (`appointment.reminderMin`, default `[1440, 120]`), each at most once, queued by the server sweep within 1 min of the moment (the sweep already runs every 10 s under pg\_cron and on every API call). A reminder whose moment had already passed when the appointment was requested is skipped — no catch-up. Nothing is sent for declined, cancelled, expired or done appointments. The reminder words are the words P1 shows:

| Appointment status | Client reads | Provider reads |
| --- | --- | --- |
| accepted | Confirmed | Confirmed |
| requested | Waiting for an answer from {provider} | Please answer |

| Ride (per attached ride) | Both read |
| --- | --- |
| confirmed | Ride there: {driver} ✓ |
| pending | Ride there: no driver yet |
| failed | Ride there: no driver found |
| none | (no ride line) |

**Kinds and texts** (EN / PL; `{range}` = "Wed 22 Oct, 14:00–17:00", `{when}` = "Wed 22 Oct, 14:00", `{lead}` = "Tomorrow" / "In 2 hours" from the slot, `{leg}` = there / back, `{status}` and `{rides}` from the tables above)

| Kind | To | Title | Body |
| --- | --- | --- | --- |
| `appt_new` | provider | New request: {service} {when} / Nowa prośba: {service} {when} | {client} asks for {service}, {range}. Answer in Siosia → Planned. / {client} prosi o: {service}, {range}. Odpowiedz w Siosi → Zaplanowane. |
| `appt_accepted` | client | {provider} accepted / {provider} potwierdza | {service} {range} is confirmed. / {service} {range} — potwierdzone. |
| `appt_declined` | client | {provider} can't make it / {provider} nie może | {service} {range} was declined. / {service} {range} — odrzucone. |
| `appt_cancelled` | other party | {service} {when} cancelled / {service} {when} odwołane | Cancelled by {who}: {service} {range}. / Odwołane przez: {who}. {service} {range}. |
| `appt_expired` | client | No answer from {provider} / Brak odpowiedzi od {provider} | {service} {range} got no answer and expired. / {service} {range} — bez odpowiedzi, prośba wygasła. |
| `appt_reminder` | both | {lead}: {service} {range} / {lead}: {service} {range} | With {other} · {place}. {status}. {rides} / Z {other} · {place}. {status}. {rides} |
| `appt_ride_added` | other party | {who} added a ride / {who} dodaje przejazd | {service} {when}: ride {leg} at {time}, looking for a driver. / {service} {when}: przejazd {leg} o {time}, szukamy kierowcy. |
| `appt_ride_taken` | other party | Ride confirmed: {driver} / Przejazd potwierdzony: {driver} | {service} {when}: the ride {leg} has a driver. / {service} {when}: przejazd {leg} ma kierowcę. |
| `appt_ride_lost` | other party | Ride needs a driver / Przejazd szuka kierowcy | {service} {when}: the ride {leg} has no driver again. / {service} {when}: przejazd {leg} znów bez kierowcy. |
| `appt_ride_failed` | both | No driver found / Nie znaleziono kierowcy | {service} {when}: the ride {leg} didn't happen. / {service} {when}: przejazd {leg} nie doszedł do skutku. |

Polish legs: *there* = "tam", *back* = "powrotny" ("przejazd tam" / "przejazd powrotny"). `{lead}` in Polish: "Jutro" / "Za 2 godziny"; any other configured slot reads "In {n} h" / "Za {n} godz.". Tags are `<kind>:<appointment id>` so a newer notification replaces an older one of the same kind and appointment; every payload opens `./?open=planned`. The passenger of an attached ride keeps the v1 ride notifications and does not get the `appt_ride_*` ones (no doubles).

For a series, `{range}` reads "every Tue 16:00–17:00, 28 Oct – 16 Dec (8×)" / "co wtorek 16:00–17:00, 28 paź – 16 gru (8×)"; an answer with clashes adds "7 of 8 confirmed; declined: 11 Nov" / "7 z 8 potwierdzone; odrzucone: 11 lis"; *All remaining* sends one `appt_cancelled` with "from 25 Nov, 4 left" / "od 25 lis, 4 pozostałe". Reminders stay per occurrence.

**In the app.** The demo backend shows every notification as the v1 toast; the real app shows the same information in P1 regardless of notifications: "Tomorrow" / "In 2 h" markers on the item, the status chips and the ride line. S1's *Planned* button names the next item.

**Add to calendar.** Every `accepted` appointment (C3 and the P1 item), every series and every booked ride offers *Add to calendar* with two choices:

- *Google Calendar*: opens the Google Calendar event template (`https://calendar.google.com/calendar/render?action=TEMPLATE&…`) prefilled with the title ("{service} with {other}"; rides: "Ride: {pickup} → {dropoff}"), start and end in the deployment timezone (`ctz`), location (the place label), details (the other party, the note, the ride lines the viewer may see, a link to Siosia) and, for a series, the repeat rule (`recur=RRULE:FREQ=WEEKLY;INTERVAL=1|2;COUNT=n`). The user taps *Save* there. It works on any phone and Siosia stores nothing.
- *Apple Calendar* (and any app that reads `.ics`): opens a per-event `.ics` served by a small Edge Function `calendar` next to `push-dispatch` (same free tier): `<calendarUrl>?a=<appointment id>&u=<viewer public id>&t=<token>` (series: `s=<series id>`; rides: `r=<ride id>`). The token is an HMAC of the ids with the deployment's `push_secret`, so only the two parties, who get the link inside the app, can fetch it. On iPhone the link opens the event preview with *Add All*; on Android it opens in the calendar app. The file carries `UID` = the record id (adding again updates instead of duplicating), `SUMMARY` as above, `DTSTART`/`DTEND` in UTC, `LOCATION` and `GEO` from the place, `DESCRIPTION` with the note and the ride lines the viewer may see (FR-114), a `URL` back to Siosia (`?open=planned`), one `VALARM` per configured reminder slot (rides: one, 30 min before), `RRULE` plus an `EXDATE` per cancelled or declined occurrence for a series, and `STATUS:CANCELLED` once cancelled so a re-import removes it.
- The demo backend has no server: it builds the `.ics` in the browser from the same shared module and offers it as a download; the Google link is the same. When the deployment has no `calendarUrl`, only the Google choice shows.

The calendar entry is a copy: later changes in Siosia do not reach the phone's calendar (a subscription feed is out of scope); the action says so once ("Added events don't update by themselves — open the link again after a change").

## 9. Functional requirements

Numbered on from *v0.1* FR-076; gaps are room for additions. Every requirement is testable without knowing the stack.

**Start screen and navigation**

- **FR-080**: S1 MUST show three primary buttons — *Siosia*, *Planned*, *History* — with the v1 footer (language, guide, profile / sign-in); the v1 *Ride* and *Drive* mode cards MUST NOT appear on S1.
- **FR-081**: *Siosia* MUST open C1, *Planned* P1, *History* H1; each MUST have a Back to S1 and MUST honour browser back.
- **FR-082**: On launch the app MUST open S1, except: with an active ride or an offer card in either role it opens that ride screen; with the driver online it opens D1. Going offline on D1 and finishing or leaving a ride return to S1. No "last mode" is remembered.
- **FR-083**: S1 MUST badge *Siosia* with the number of requests waiting for the user's answer and *Planned* with the number of upcoming items and the next one ("Next: Childcare, today 14:00"); the counts come from the user's live state and refresh on realtime changes.
- **FR-084**: `?mode=ride` MUST open R1 and `?mode=drive` D1 (v1 FR-001 kept); `?open=siosia|planned|history` MUST open that screen; both parameters are removed from the URL once used.
- **FR-085**: Master-profile restrictions apply to the *Ride* entry only: a rider master cannot offer rides (`rider_only`), a driver master cannot request rides (`driver_only`); both MAY request and offer other entries as the master's `offers` preset allows.

**Catalog**

- **FR-090**: C1 MUST list every enabled catalog entry with icon, name, description, duration hint and price when set, and who offers it (nickname, icon, rating); an entry nobody offers MUST be shown disabled with "Nobody offers this yet"; the viewer never appears under an entry as a provider of their own request.
- **FR-091**: The catalog MUST be deployment configuration with the fields of section 4; defaults `ride`, `learning`, `childcare` MUST be seeded on first run; at most 12 entries; entries MUST be disabled, never deleted.
- **FR-092**: The *Ride* entry MUST open R1 unchanged (now or later, bookings, master default places and fixed fare); for a user with a vehicle C1 MUST show *You offer* first with *Ride — Go online* opening D1 and the number of rides to take.
- **FR-093**: Providers MUST choose what they offer on S2 (*Services I offer*: one toggle per `time` entry), stored on the profile; a master profile's `offers` MUST apply to every phone using it and hide the toggles.
- **FR-094**: Tapping a `time` entry MUST open C2 with: provider (preselected when exactly one offers it, otherwise a choice), date and start time (step 15 min, at least `booking.minLeadMin` ahead, at most `booking.maxDays` ahead), duration (the entry's min…max by step, default preset), repeat (none, weekly, every 2 weeks; *Until* a date or *Times* 2–12), place (default *My place*; pin or address like R1; may be empty only when the entry allows), note ≤ 200 characters, the price for the chosen duration when set (per occurrence for a series), and *Send request* disabled until valid.

**Appointments**

- **FR-100**: *Send request* MUST create a `requested` appointment addressed to one provider; the server MUST validate the entry, the provider's offer, the time window, the duration, the place, the note and the limits (≤ 10 open single appointments and ≤ 3 open series per client, ≤ 20 new requests per day with a series counting once), MUST freeze the price, MUST notify the provider (`appt_new`) and MUST make the item appear in both P1 lists at once.
- **FR-101**: The provider MUST be able to *Accept* (via C4) or *Decline* a `requested` appointment from P1 and C3; *Accept* MUST fail with `overlap` when the time overlaps another accepted appointment or a taken booking of the provider; the client MUST be notified of either answer.
- **FR-102**: Either party MUST be able to cancel a `requested` or `accepted` appointment until its start, with a confirmation step once accepted; the other party MUST be notified; attached rides not yet `in_progress` MUST be cancelled with reason `appointment_cancelled` and their drivers notified; the appointment MUST record who cancelled and when, and MUST NOT count on anyone's profile (the v1 ride counters of FR-064 are untouched).
- **FR-103**: A `requested` appointment unanswered at its start time MUST become `expired` server-side with the client notified; an `accepted` one MUST become `done` at its end time; "in progress" MUST be derived (accepted, start ≤ now < end) and shown as *Now* in P1.
- **FR-104**: Every transition MUST be validated server-side by current status and caller role; the server clock decides; both backends MUST implement the same rules (the engine is the SQL's twin, tested alike).
- **FR-105**: An appointment MUST store only: both parties, the entry id, start (wall-clock as picked), duration, place (lat, lng, label) or none, note, price snapshot, timestamps, who cancelled and why, and which reminders went out — nothing else about location.
- **FR-106**: Both parties MAY rate a `done` appointment once within 24 h (1–5 stars, comment ≤ 140); the rating MUST feed the same per-user summary as rides (v1 FR-060, FR-061).
- **FR-107**: C2 MUST offer *Repeat* (none, weekly, every 2 weeks) with *Until* a date or *Times* 2–12; a repeating request MUST create one series and one appointment per occurrence, the first start within `booking.maxDays`, the last within `appointment.seriesMaxDays` (default 91), at most `appointment.seriesMaxCount` (default 12) occurrences, all with the same provider, duration, place, note and price; the provider MUST get one `appt_new` naming the rule, the first date and the count.
- **FR-108**: *Accept* on a requested series MUST accept every occurrence that does not overlap the provider's accepted appointments or taken bookings and MUST decline the clashing ones, telling both parties which dates in one notification each; *Decline* MUST decline all; an unanswered series MUST expire as a whole when its first occurrence starts; after the answer each occurrence MUST follow FR-103.
- **FR-109**: *Cancel* on an occurrence of a series MUST offer *This one* and *All remaining* (every future `requested` or `accepted` occurrence); either MUST notify the other party once and MUST cascade to the occurrences' rides as FR-102; P1 MUST mark occurrences with the repeat rule and C3 MUST show the series line (rule, remaining, until).

**Rides as part of a service**

- **FR-110**: Either party of an `accepted` appointment MUST be able to attach rides with leg *there* and leg *back*, at most one per leg per passenger; the party who adds it is the passenger; the ride MUST be a v1 advance booking linked to the appointment and its leg.
- **FR-111**: The ride sheet MUST prefill places and pickup times as section 7 rule 3; the passenger MAY change them; the server MUST enforce *there* before the start, *back* at or after the start, the passenger being a party, the leg being free, the appointment being `accepted`, and every v1 booking rule.
- **FR-112**: When the derived pickup time is less than `booking.minLeadMin` ahead, the sheet MUST refuse to book and MUST tell the user to request a ride from *Siosia → Ride* at the time.
- **FR-113**: Attached rides MUST follow the v1 booking lifecycle unchanged; the appointment MUST summarise each as *none*, *pending*, *confirmed*, *done* or *failed* (section 7 rule 7) for both parties.
- **FR-114**: The non-passenger party MUST see of an attached ride only its leg, pickup time, status and the driver's nickname and icon; the driver MUST see the ride as a plain booking and nothing about the appointment.
- **FR-115**: The passenger MUST be able to remove an attached ride without affecting the appointment; drivers are notified as in v1.
- **FR-116**: A change of an attached ride's status between *pending*, *confirmed* and *failed* MUST notify the non-passenger party (`appt_ride_taken`, `appt_ride_lost`, `appt_ride_failed`); the passenger keeps the v1 ride notifications and gets no doubles.
- **FR-117**: On a series, the C4 ride ticks and *Add ride … for all remaining* MUST store a ride template (passenger, leg, places, time offset) on the series; the server MUST create the booking of every `accepted` occurrence whose pickup time is within `booking.maxDays` — at once, then daily by the sweep as occurrences enter the horizon; the passenger MUST be able to remove one occurrence's ride or end the template; `booking.maxOpen` (default 12) MUST replace the v1 cap of 5 open bookings per rider, and template bookings MUST NOT count against the daily limit.

**Reminders and notifications**

- **FR-120**: For every `requested` or `accepted` appointment, both parties MUST get a reminder at start − 24 h and at start − 2 h (`appointment.reminderMin`, default `[1440, 120]`), each at most once per party per slot, queued server-side within 1 min of the moment and delivered as Web Push to the user's subscribed devices.
- **FR-121**: A reminder MUST name the service, the time range, the other party, the place, the appointment status in the words of section 8 and the status of every attached ride in the words of section 8 — identical to what P1 shows.
- **FR-122**: A reminder whose moment had already passed when the appointment was requested MUST be skipped; no reminder MUST be sent for a declined, cancelled, expired or done appointment.
- **FR-123**: Users without notifications MUST see the same information in P1 (*Tomorrow* / *In 2 h* markers, status chips, ride line) and on S1's *Planned* badge; the notifications-off hint on S2 MUST mention appointment reminders.
- **FR-124**: Event notifications MUST follow the table of section 8: right recipient only, recipient's language, deployment timezone, tag `<kind>:<appointment id>`; the demo backend MUST show them in the page as v1 does.
- **FR-125**: A notification tap MUST open the app on P1.

**Planned and History**

- **FR-130**: P1 MUST list every upcoming item of the user in both roles — appointments (`requested`, `accepted`, in progress first) and rides (`scheduled` bookings as rider or as the driver who took them, active rides) — grouped Today / Tomorrow / weekday date, soonest first, each with status chips, the ride line and the actions the viewer may take.
- **FR-131**: For providers P1 MUST start with *To answer* (requested appointments addressed to them, with *Accept* / *Decline*); for drivers P1 MUST include *Rides to take (N)* — the v1 open-bookings list with distance and *Take this ride* — and *Give back* on taken ones.
- **FR-132**: Tapping an appointment MUST open C3 with everything the viewer may see (FR-114) and the actions; tapping a ride MUST open the v1 booking card.
- **FR-133**: H1 MUST merge finished appointments (`done`, `declined`, `cancelled`, `expired`) and finished rides (`completed`, `cancelled`, `expired`) in both roles, newest first, the last 50 of each, with date, type, the other party, status and price or fare; drivers MUST see today / this month earnings on top (v1 FR-027); the v1 *Ride history* and *Earnings & history* panels are replaced by H1.
- **FR-134**: P1 and H1 MUST refresh on realtime changes and every 30 s while open and MUST show loading, empty and error states in EN and PL.
- **FR-135**: C3, the P1 appointment item and the P1 booking card MUST offer *Add to calendar* with *Google Calendar* (the prefilled event template link of section 8 with title, start, end, timezone, location, details and the repeat rule for a series) and *Apple Calendar / .ics* (the per-event `.ics` link of section 8; hidden when the deployment has no `calendarUrl`; built in the browser and downloaded on the demo backend), and MUST say once that added events do not update by themselves.
- **FR-136**: The `.ics` MUST contain only what the viewer may see (FR-114), MUST be served only with a valid token for that viewer, MUST carry UID = record id, one alarm per reminder slot (one at −30 min for rides), `RRULE` with `EXDATE`s for a series, `STATUS:CANCELLED` after cancellation and a link back to Siosia, and MUST never contain positions or another user's id; the same module MUST produce the file on the server and in the demo browser.

**Profile**

- **FR-140**: S2 MUST add *My place* (label plus pin or address, set like an R1 field), used as the default appointment place for clients and the default ride pickup for passengers; a rider master's default pickup is its *My place*; and *Services I offer* (FR-093).
- **FR-141**: *Switch to Ride* / *Switch to Drive* MUST be removed from S2; vehicle, notifications, app install, account, privacy and delete stay.
- **FR-142**: Deleting a profile MUST cancel its upcoming appointments in both roles (system, `user_gone`) with the other parties notified, and MUST anonymise finished ones as v1 does with rides.
- **FR-143**: The catalog and the request MUST identify a provider by a random per-profile public id, never by the auth user id (v1 NFR-06, NFR-07 unchanged).

**Configuration, demo, platform**

- **FR-150**: The catalog and the appointment settings (`reminderMin`, `seriesMaxDays`, `seriesMaxCount`, `booking.maxOpen`, `calendarUrl`) MUST be deployment configuration: `app_config.services` and columns set by the operator with `siosia_set_services(jsonb)` and plain updates; the demo backend MUST read `deployment.services` and `deployment.appointment` from `config.json`; `siosia_config()` MUST return the enabled catalog and the settings.
- **FR-151**: Demo mode MUST include a robot provider "Siosia" offering `learning` and `childcare` who accepts a request within 5 s and attaches a *there* ride when the start is at least 1 h ahead, so one tab can run the whole loop; two tabs MUST still be able to play client and provider.
- **FR-152**: Every new string MUST exist in EN and PL (`pl.ts` typed against `en.ts`); catalog names and descriptions MUST come from the catalog in both languages.
- **FR-153**: The in-app guide, `docs/USER-GUIDE.md`, `docs/ARCHITECTURE.md`, `docs/TRACEABILITY.md`, `docs/SETUP.md` (catalog) and `README.md` MUST describe 2.0.

## 10. Non-functional requirements

All of *v0.1 §8* stays. Additions:

| Id | Area | Requirement |
| --- | --- | --- |
| NFR-15 | Reminder timeliness | A reminder is queued within 1 min of its moment and delivered within 2 min on a deployment with pg\_cron (sweep every 10 s, sender every minute or on insert); without pg\_cron it is queued on the next API call of anyone, and the setup guide says so. |
| NFR-16 | Consistency | The words for appointment and ride status are one source in the client and one in `push-text.ts`, with a test that they match in both languages. |
| NFR-17 | Budget | At the scale ceiling (200 appointments/month, 10 notifications each) notifications add ≤ 2 000 pushes and ≤ 1 MB of rows per month; no new realtime channels; realtime messages grow by two `changed` events per appointment transition; the calendar function answers only user taps (hundreds of invocations per month at most, far inside the free function quota). |
| NFR-18 | Compatibility | A cached v1 client (PWA) keeps working against the 2.0 database until it updates: v1 server functions keep their names and signatures; new shapes get new names (section 12). |
| NFR-19 | Privacy | The note and the place of an appointment are visible to its two parties only, never to drivers (who see the ride) or to other members; a provider's *My place* never reaches a client (FR-114). The nickname remains the only profile field beyond *My place*, which the user sets knowingly. |
| NFR-20 | Calendar links | An `.ics` link is unguessable (record id plus an HMAC token bound to the viewer), is shown only inside the app to its two parties, answers with that viewer's view only, and the function logs no content; a link of a cancelled record still answers (with `STATUS:CANCELLED`) until retention deletes the record. A series exports as one event with exclusions, never as one file per occurrence. |

## 11. Data model

Durable records as in *v0.1 §9*; live positions stay ephemeral and unchanged.

**New and changed entities**

| Entity | Key attributes | Rules |
| --- | --- | --- |
| Appointment (`appointments`) | id, client id, provider id, service id, status (`requested`, `accepted`, `declined`, `cancelled`, `expired`, `done`), starts at, duration min, place (lat, lng, label) or null, note ≤ 200, price and currency or null, requested at, answered at, ended at, cancelled by (`client`, `provider`, `system`), cancel reason, reminded (array of slot minutes already sent), series id and seq (nullable) | Transitions as section 6, enforced server-side. Index on (provider id, status), (client id, status), (starts at) where status in (requested, accepted). RLS: readable by its two parties only; all writes through functions. |
| Series (`appointment_series`) | id, client id, provider id, service id, rule (`weekly`, `biweekly`), first start, duration min, count 2–12, until, place, note, price and currency, status (`requested`, `answered`, `cancelled`, `expired`), ride templates (jsonb: passenger, leg, pickup, dropoff, offset min), requested at, answered at | One row per repeating request; occurrences are `appointments` rows with `series_id` and `seq`; templates materialise bookings within the booking horizon (section 7 rule 11). RLS as appointments. |
| Ride (`rides`) | + appointment id (nullable), leg (`there`, `back`) | Unique (appointment id, rider id, leg). Cascade on appointment cancel (section 7 rule 9). A ride without an appointment is a v1 ride. |
| Profile (`profiles`) | + offers (entry ids), home (place jsonb or null), public id (random, unique) | `offers` only `time` entries; `public_id` is the only profile reference that reaches other clients; no appointment cancellation counters (section 16). |
| Master profile (`master_profiles`) | + offers (entry ids or null) | null = default by role (driver → `{ride}`, rider → `{}`); copied to the phone's profile on join, as the vehicle is. |
| Catalog (`app_config.services`) | jsonb array of entries (section 4) | Validated by `siosia_set_services`: ids unique and well-formed, one `ride`, ≤ 12, duration rules. |
| Appointment settings (`app_config`) | `appt_reminder_min int[]` default `{1440,120}`, `appt_series_max_days` default 91, `appt_series_max_count` default 12, `booking_max_open` default 12, `calendar_function_url` (null until the function is deployed) | Reminder slots 15…10080, at most 4, distinct; series count 2…12; horizon 30…365 days. |
| Rating (`ratings`) | + appointment id (nullable); ride id becomes nullable | Exactly one of ride id / appointment id; at most one per direction per ride or appointment; immutable. |
| Notification queue (`push_outbox`) | + appointment id (nullable) | Tag source for appointment kinds. |

**Derived, not stored**: in-progress state, ride status summary, P1 and H1 lists, S1 badges, the next item, earnings, displayed ratings.

**Realtime**: an insert or update on `appointments` sends the data-less `changed` event on `user:<id>` of both parties (as the rides trigger does); the client refetches. No new channels.

**Retention**: appointments and series follow rides — deleted 12 months after their end or last start by the daily retention job; `push_outbox` rows after 2 days. A deleted profile anonymises its finished appointments ("Deleted user") and cancels upcoming ones.

**Deployment config** (`siosia_config()` / demo `config.json`): `services` (enabled entries), `appointment: { reminderMin, seriesMaxDays, seriesMaxCount }`, `calendarUrl` (null = Google only), `booking.maxOpen`; `booking` (v1) also governs appointment lead time and the first start of a series.

## 12. Backend interface and server functions

Every screen talks to `Backend` (`src/backend/types.ts`); both the mock (engine) and Supabase implement every addition (*v0.1* D-02). New or changed members:

| Member | Shape | Server function (Supabase) |
| --- | --- | --- |
| `getConfig()` | `DeploymentConfig` + `services: CatalogEntry[]`, `appointment: { reminderMin: number[]; seriesMaxDays: number; seriesMaxCount: number }`, `calendarUrl: string \| null`, `booking.maxOpen` | `siosia_config()` |
| `catalog()` | `CatalogEntry[]` with `providers: PublicProvider[]` (`publicId`, nickname, icon, rating), excluding the caller | `siosia_catalog()` |
| `requestService(input)` | `{ serviceId, providerId (public), startsAt, durationMin, place: Place \| null, note, repeat?: { every: 1 \| 2; count?: number; until?: number } }` → `AppointmentView` (the first occurrence, with `series` set) | `siosia_request_service(text, text, timestamptz, int, jsonb, text, jsonb)` |
| `answerAppointment(id, "accept" \| "decline")` | → `AppointmentView`; on a series answers the whole series and lists the declined dates in `series.declined` | `siosia_answer_appointment(uuid, text)` |
| `cancelAppointment(id, reason?, scope?)` | `scope: "one" \| "series"` (default `one`) → void | `siosia_cancel_appointment(uuid, text, text)` |
| `setRideTemplate(seriesId, template)` | `{ leg, pickup, dropoff, offsetMin }` → `AppointmentView`; creates the bookings within the horizon at once | `siosia_set_ride_template(uuid, jsonb)` |
| `dropRideTemplate(seriesId, leg)` | → void; existing bookings stay | `siosia_drop_ride_template(uuid, text)` |
| `planned()` | `{ appointments: AppointmentView[]; rides: RideView[] }`, upcoming, both roles (replaces `bookings()` in the UI; `bookings()` stays) | `siosia_planned()` |
| `timeline()` | `HistoryItem[]` merged, ≤ 50 of each kind (replaces `history()` in the UI; `history()` stays) | `siosia_timeline()` |
| `openBookings(pos)` | unchanged | `siosia_open_bookings` |
| `bookRide(input)` | `BookingInput` + `appointmentId?`, `leg?: "there" \| "back"` | `siosia_book_ride(…, uuid, text)` — new overload, v1 signature kept |
| `setOffers(ids)` | → `Profile` | `siosia_set_offers(text[])` |
| `saveHome(place \| null)` | → `Profile` | `siosia_save_home(jsonb)` |
| `rateAppointment(id, stars, comment)` | → void | `siosia_rate_appointment(uuid, int, text)` |
| `myState()` | `MyState` + `toAnswer: number`, `planned: number`, `nextPlanned: { kind: "appointment" \| "ride"; at: number; title: string } \| null` | `siosia_my_state()` (extended JSON; v1 fields unchanged) |
| calendar links | `AppointmentView.calendar` and `RideView.calendar`: `{ google: string; ics: string \| null }`, built from the record (Google: in the client from the view; ics: the tokenised function link, null without `calendarUrl`) | `siosia_appointment_json` / `siosia_ride_json` add `calendar.ics` using pgcrypto `hmac(id ‖ viewer, push_secret, 'sha256')` |
| Edge Function `calendar` | `GET <calendarUrl>?a=<id>&u=<public id>&t=<token>` (`s=` series, `r=` ride) → `text/calendar`; 404 on a bad token; shares `supabase/functions/_shared/ics.ts` with the demo backend | Deno, service role, next to `push-dispatch` |
| operator | — | `siosia_set_services(jsonb)`, `siosia_set_master(…, offers text[])`; `app_config.calendar_function_url`, `booking_max_open` by plain update |

`AppointmentView`: id, status, `role: "client" | "provider"`, serviceId, startsAt, durationMin, endsAt, place or null, note, price or null, client and provider as `PublicParty`, requestedAt, answeredAt, endedAt, cancelledBy, cancelReason, `rides: AttachedRide[]` (rideId, leg, `passenger: "client" | "provider"`, scheduledFor, `status: "pending" | "confirmed" | "done" | "failed"`, driver as `PublicParty` or null; pickup and dropoff only when the viewer is the passenger), `reminders: number[]` (slots sent), myRating, `series: { id; rule: "weekly" | "biweekly"; seq; count; until; remaining; declined: number[]; rideTemplates: RideTemplate[] } | null`, `calendar: { google; ics }`. `RideView` gains `appointmentId`, `leg` and `calendar`.

**New error codes**: `bad_service` (unknown or disabled entry), `not_offered` (provider does not offer it), `no_provider` (public id unknown or gone), `bad_duration`, `not_accepted` (ride on a non-accepted appointment), `bad_leg`, `ride_exists`, `bad_repeat` (rule, count or horizon out of range). Reused: `bad_time`, `too_many`, `overlap`, `illegal_transition`, `not_found`, `forbidden`, `rider_only`, `driver_only`, `already_rated`, `window_closed`.

**Sweep additions** (`siosia_sweep()` and the engine's sweep, in this order before the v1 steps): cancel appointments of deleted users (`user_gone`); expire `requested` ones at their start; finish `accepted` ones at their end; expire an unanswered series as a whole when its first occurrence starts; queue reminders per slot and party (atomic mark, section 8); create template bookings for occurrences that entered the booking horizon (once a day per series, `FOR UPDATE SKIP LOCKED`); keep the v1 booking steps for attached rides, and after an attached ride's status changes queue the `appt_ride_*` events for the other party.

**Guarantees** (as *v0.1 §10* and `docs/ARCHITECTURE.md`): atomic answer (`UPDATE … WHERE id = … AND status = 'requested' AND provider_id = …`), guarded sweeps (`FOR UPDATE SKIP LOCKED`), reminders marked in the same statement that queues them so overlapping sweeps never double-send, no table readable across users, no user id across users.

## 13. Testing and acceptance

2.0 is accepted when the automated suite is green in CI and the field test passes on real phones, as v1.

| Level | What it covers | Runs where |
| --- | --- | --- |
| Unit (engine) | Appointment lifecycle, every legal and illegal transition and caller (§6); request validation and limits (FR-100); overlap on accept (FR-101); reminders with a faked clock — one per party per slot, skip when requested late, none after cancel, words per status combination (FR-120–122); attached rides — guards, prefill times, visibility, cascade, status summary and `appt_ride_*` events (FR-110–116); done / expired by the clock (FR-103); delete cascade (FR-142); series — creation and limits, answer with clashes, cancel scopes, expiry as a whole, template bookings materialised across the horizon with a faked clock, `maxOpen` (FR-107–109, FR-117); the shared `.ics` module — UID, alarms, RRULE/EXDATE, STATUS:CANCELLED, viewer visibility; the Google link builder (FR-135–136) | CI, every push |
| Backend rules (SQL in PGlite) | The same cases against the real migration; RLS: a third user cannot read an appointment; a driver cannot read it through the ride; `siosia_catalog()` never returns a user id; v1 function signatures still present | CI, every push |
| Component | S1 three buttons and badges; C1 entries EN/PL, disabled entry; C2 validation; P1 groups, chips, *To answer*, *Rides to take*; H1 merged list; C4 prefill | CI, every push |
| End-to-end (mock backend) | Three browser contexts: client requests childcare → provider accepts with a *there* ride → driver takes it → both see "Roman ✓"; cancel cascades; a weekly series request → accept → eight items → *All remaining*; *Add to calendar* → the Google link's parameters and the demo `.ics` download; the robot Siosia loop in one context; S1 opening rules; `?open=planned`; every v1 e2e test still passes | CI, every push, no credentials |
| Live (opt-in) | `tests/unit/supabase-live.test.ts` extended: catalog, one request round trip, cleanup | On demand with credentials |
| Field test | Two phones plus the operator's: the canonical test below, screen lock on the provider's phone, reminders received on the iPhone app at the configured moments (shorten the slots in `app_config` for the test), ride status words on both phones | Before release, checklist filed |

**Traceability** (rows to add to `docs/TRACEABILITY.md`)

| FR | Verified by |
| --- | --- |
| 080–085 | components (S1), e2e (opening rules, `?open=`), engine + sql (master rules on *Ride* only) |
| 090–094 | components (C1, C2), sql (`siosia_catalog`, `siosia_set_services` validation), e2e |
| 100–106 | engine + sql (lifecycle, limits, overlap, expiry, done, rating), e2e (request → accept) |
| 107–109 | engine + sql (series creation, clashes on accept, cancel scopes, expiry as a whole), components (C2 repeat, P1 marker, C3 series line), e2e (weekly series) |
| 110–116 | engine + sql (guards, visibility, cascade, events), e2e (driver takes the attached ride) |
| 117 | engine + sql with faked clock (templates materialised as occurrences enter the horizon, `maxOpen`, daily limit exemption) |
| 120–125 | engine + sql with faked clock (slots, words, skip, none after cancel), push.test.ts (texts EN/PL), e2e (`?open=planned`) |
| 130–134 | components (P1, H1), e2e |
| 135–136 | ics.test.ts (shared module), sql (token in the view, no id of another user), function test (bad token → 404), e2e (Google link, demo download), field (iPhone *Add All*, Android) |
| 140–143 | components (S2), engine + sql (offers, home, delete cascade, public id) |
| 150–153 | sql (config), e2e (robot Siosia), services (i18n completeness), docs review |

**Canonical acceptance test (two phones plus one)**

1. Operator: catalog seeded; the Siosia phone has *Learning* and *Childcare* on under *Services I offer* and *My place* set; the client phone has *My place* set; notifications on in the iPhone app on both.
2. Client: *Siosia* → *Childcare* → tomorrow 14:00, 3 h, *My place*, a note → *Send request*. P1 shows "Waiting for Siosia".
3. Siosia: notification *New request* → *Planned* → *To answer* → *Accept* → *I need a ride there* (prefilled from her place, 13:20) → *Confirm*. Client: notification *Siosia accepted*; P1 "Confirmed · Ride there 13:20 · no driver yet".
4. Driver phone: *Planned* → *Rides to take (1)* → *Take this ride*. Both other phones: "Roman ✓" within 1 s; client gets *Ride confirmed: Roman*.
5. Operator: set `appt_reminder_min` to `{30, 10}` for the test. Both phones receive the two reminders at the right minutes with "Confirmed · Ride there: Roman ✓".
6. Driver: *Give back*. Both phones: "no driver yet"; client gets *Ride needs a driver*. Driver takes it again.
7. Siosia: the ride starts for the driver 30 min before 13:20 (*Time to go*), runs as a v1 ride; the appointment shows *Now* from 14:00 and moves to *History* at 17:00 on both phones; both rate.
8. Client: a second request; Siosia *Decline*. Client: notification; the item is in *History* as "Declined".
9. Client: a third request accepted, then *Cancel* 2 h before: Siosia notified; her attached ride cancelled, the driver gets *Booking cancelled*; no counter on either S2 changes.
10. Client: *Learning*, *Repeat* weekly, *Times* 4. Siosia: one *New request* naming the rule; *Accept* with *I need a ride there*. Both phones: four items with the repeat marker; the first rides exist, the rest appear as their dates come within 30 days. Client: *Cancel → All remaining* on the third: items 3–4 and their rides gone, one notification to Siosia.
11. Both phones: *Add to calendar* on the confirmed appointment — *Google Calendar* opens prefilled on the Android phone; *Apple Calendar* opens the `.ics` with *Add All* in the iPhone Home Screen app; both events show the alarms. Then the same on the series: one repeating event with the cancelled dates excluded.
12. Operator: inspect `appointments`, `appointment_series` and `rides` — parties, times, place, note, statuses, reminders sent, templates; no positions.

**Definition of done for 2.0**

- [ ] Every FR-08x…FR-15x traced to a test or a field-test step in `docs/TRACEABILITY.md`
- [ ] CI green: lint, type check, unit (engine + SQL), component, e2e; every v1 test still green
- [ ] Field test passed on one Android and one iPhone (Home Screen app), checklist filed
- [ ] Live database upgraded by re-running the migration; `npm run smoke` and the live test green; the push function redeployed; the calendar function deployed and its URL set in `app_config`
- [ ] Guide, user guide, architecture, setup and README describe 2.0; the catalog documented for the operator
- [ ] Demo mode from the deployed link with `?backend=mock` runs the robot-Siosia loop

## 14. Edge cases

| Situation | Expected behaviour |
| --- | --- |
| Request sent less than 24 h before its start | No day-before reminder; the 2 h one is sent if still ahead. Sent less than 2 h before: no reminders; the acceptance notification is the information. |
| Siosia accepts after the day-before reminder went out as "Waiting for an answer" | The acceptance notification tells the client; the 2 h reminder reads "Confirmed". |
| Siosia never answers | Reminders say "Waiting for an answer" / "Please answer"; at the start time the request expires and the client is told. |
| Attached ride nobody takes | 20 min before its pickup time it goes to dispatch like any booking; if it expires 15 min after, both parties get *No driver found*; the appointment stays confirmed. |
| Ride needed sooner than 30 min ahead | The sheet refuses to book and points to *Siosia → Ride → Now*; the appointment is unaffected. |
| Appointment cancelled while its *there* ride is in progress | The ride finishes as a normal ride (the driver is already driving); other attached rides are cancelled; the appointment is `cancelled`. |
| A driver gives an attached ride back | Only the passenger can remove a ride; a driver gives back a booking as in v1, which notifies the passenger (v1) and the other party (`appt_ride_lost`). |
| Provider deletes her profile | Her `requested` and `accepted` appointments are cancelled by the system (`user_gone`), clients notified, her rides cancelled; she disappears from the catalog. |
| Client holds overlapping appointments with two providers | Allowed (a lesson for one child while another is minded). Provider overlaps are refused on accept. |
| Provider is also the driver of the client's ride | Allowed; the appointment and the ride are independent records. |
| Provider is online as a driver during an appointment | Allowed; nothing blocks it (she may be driving the children). |
| Catalog entry disabled while appointments exist | Existing appointments keep working and show the entry's name; no new requests. |
| Entry removed from a provider's offers | Accepted appointments stay; she leaves the catalog for that entry. |
| Two phones, one profile (master link) | The appointment and reminders belong to the profile; both phones with notifications get the pushes (v1 subscription per device). |
| Demo mode, one tab | The robot Siosia accepts within 5 s and adds a *there* ride; robot drivers take it; the toasts show the notifications. |
| Clock skew, DST | Moments are computed on the server; start times are wall-clock as picked; a DST change between request and start keeps the picked wall-clock time. |
| Device language neither EN nor PL | English, as v1. Catalog names fall back to EN. |
| Old PWA client after the database upgrade | v1 functions still answer; the client updates on next launch (v1 "new versions activate immediately"). |
| Series with a clashing occurrence | *Accept* takes the rest and declines the clash; both are told the date; the client may request that date alone. |
| Series rides beyond the booking horizon | Bookings exist only within 30 days of their pickup; the sweep adds the next ones daily; the item reads "ride: booked when within 30 days" until then. |
| Provider cancels one occurrence of a series | Only that occurrence and its rides; the template still creates the next rides. |
| Client cancels *All remaining* while an occurrence is in progress | The running occurrence finishes; future ones are cancelled; one notification. |
| Series longer than the open-bookings cap allows | `booking.maxOpen` (12) covers two legs over the 30-day horizon of a weekly series; a denser series gets its rides as earlier ones complete. |
| Calendar event added, then the appointment changes or is cancelled | The phone's copy does not update; opening the `.ics` link again gives the current state, `STATUS:CANCELLED` removes it; the action said so once. |
| `.ics` preview does not open in the iPhone Home Screen app | The action falls back to the Share sheet with the `.ics` file (Web Share with a file); verified in the field test. |
| Deployment without the calendar function | Only *Google Calendar* is offered; the demo backend builds the file in the browser. |

## 15. Migration from v1

**Database** (idempotent, appended to `supabase/migrations/0001_siosia.sql`; the operator re-runs the whole file as today):

1. New columns and tables of section 11 (`appointments`, `appointment_series`, the ride link, the config columns, `booking_max_open` default 12 replacing the constant 5); `public_id` generated for every existing profile; `offers` = `{ride}` for profiles with a vehicle and for driver masters, `{}` otherwise. No cancellation counters for appointments.
2. Catalog seeded only when `app_config.services` is null.
3. New functions, triggers, grants; the sweep extended; retention extended.
4. v1 functions unchanged in name and signature (`siosia_bookings`, `siosia_history`, `siosia_book_ride(jsonb, jsonb, float8, float8, boolean, timestamptz)` kept next to the new overload).

**Edge Functions**: `push-text.ts` gains the ten kinds; `npm run push:bundle` and redeploy `push-dispatch` (dashboard editor), as `docs/SETUP.md` describes. New function `calendar` (`supabase/functions/calendar/`, bundled by `npm run calendar:bundle`, deployed the same way with JWT verification off); then set `app_config.calendar_function_url`. Until it is set, the app offers Google Calendar only.

**Client**: `AppStore.mode` becomes a screen stack rooted at S1; the per-device `mode.<uid>` preference is read once for the `?mode=` compatibility and then dropped; `Panel` gains `planned`, `catalog`, `appointment`; `BookingsPanel` becomes P2 inside P1; `HistoryPanel` becomes H1. The engine (`src/core/engine.ts`) and its tests change together with the SQL (the twin rule in `docs/ARCHITECTURE.md`).

**Docs and guide**: new sections *Siosia, Planned, History*, *Asking for a service*, *Answering as Siosia*, *A ride as part of the service*, *Reminders*; operator section *The catalog*.

**Rollout**: build and tests locally → re-run the migration on the live project → redeploy the push function, deploy the calendar function and set its URL → push `main` (Pages deploys) → smoke and live test → field test with shortened reminder slots → restore the slots.

## 16. Assumptions and open questions

**Assumptions**

- "Siosia" is both the app's name and the name of the catalog button; the provider is the person who helps (childcare, learning) and is called by her nickname everywhere else.
- A deployment is one family or group of invited members (v1 FR-007); clients, providers and drivers are all members, and the two sides of an appointment are two different users.
- Every phone of a deployment is in the deployment's timezone (the v1 wall-clock rule for booked times).
- Providers manage their own availability by declining; there is no calendar of free slots.
- The v1 free-tier budget and privacy model hold; 2.0 adds records, not channels.

**Decided on 2026-10-20** (were open questions Q9, Q11 and Q17)

| # | Question | Decision |
| --- | --- | --- |
| Q9 | Recurring appointments (a lesson every Tuesday)? | Yes: weekly or every 2 weeks, 2–12 times, requested and answered as a series, rides via templates (sections 6, 7; FR-107–109, FR-117) |
| Q11 | Late-cancellation window for appointments? | None: cancellations are recorded (who, when, why), never counted; the v1 ride counters stay as they are |
| Q17 | Calendar export from P1? | Yes: *Add to calendar* into Apple Calendar (.ics via the `calendar` function) or Google Calendar (prefilled link) on appointments, series and booked rides (section 8; FR-135–136); no subscription feed |

**Open questions** (decide before building; defaults apply if left open)

| # | Question | Default if not decided |
| --- | --- | --- |
| Q8 | Should a provider have working hours or an availability calendar that greys out slots in C2? | No; she declines what she cannot do |
| Q10 | Prices for learning and childcare in the first deployment? | None shown; the catalog field exists |
| Q12 | May the driver master (Roman) request services other than rides, and offer services? | Yes; the master rule restricts the *Ride* entry only |
| Q13 | Request to one chosen Siosia, or broadcast to every provider offering the entry (first accept wins, like rides)? | One chosen Siosia; an "any Siosia" option can be added behind the same appointment entity |
| Q14 | May the client attach a ride for themselves (e.g. the children driven to the lesson) and not only the provider? | Yes; either party, each as the passenger of their own ride |
| Q15 | Third reminder at the start ("starting now") or a configurable third slot? | No; two slots, configurable |
| Q16 | Should the Siosia's attached ride show its pickup time to the client? | Yes (time, leg, status, driver) — never her pickup place |
| Q18 | In-app banner at launch for users without notifications when a reminder slot passed? | No; P1 markers and the S1 badge only |

## Amendment 2.1 (2026-10-21): open requests and the car colour

Operator request of 2026-10-21: a request must be possible even when nobody offers the service; it
then reaches the other members as something they can do. And a driver can change the car's colour
by tapping the car icon.

**Changed.** FR-090: an entry nobody offers is no longer disabled — C1 says *Nobody offers this
yet — ask anyway: everyone in the group sees it*. FR-094: the provider choice adds *Anyone who can*,
preselected when nobody offers the entry (one provider is still preselected when exactly one offers
it). FR-100: a request is addressed to one provider **or open** to anyone.

**New.**

- **FR-160**: An open request MUST be an appointment in status `requested` with no provider; it
  follows every other rule of FR-100–FR-109 (limits, time window, place, note, repeat, expiry at
  its start, withdraw by the client).
- **FR-161**: Every other member MUST see open requests they could take — service, time range,
  duration, the client with rating, place label, note, the repeat rule and the price — in P1 under
  *You could help (N)*, soonest first, a series once; S1 MUST badge the number. C2 MUST tell the
  client that everyone in the group sees the request until someone takes it.
- **FR-162**: Creating an open request MUST notify every other member once (`appt_open`, in the
  recipient's language, opening P1); members are told nothing more when it is taken.
- **FR-163**: *I can do it* MUST make the caller the provider and accept the request atomically —
  the first taker wins (`taken` for the others); for a series the whole series (dates clashing with
  the taker's schedule declined, FR-108); a single request clashing with the taker's accepted
  appointments or taken bookings MUST fail with `overlap`; the client cannot take their own. The
  taker MAY tick rides there / back as in C4. The client MUST be notified as for an accept.
- **FR-164**: While open, the client sees *Waiting for someone to take it*; an open request
  unanswered at its start MUST expire with the client told *Nobody took it*; reminders go to the
  client only.
- **FR-170**: Tapping the car icon (a driver profile's icon) MUST offer the car colours (green,
  black, white, silver, grey, blue, red, yellow, orange, brown); choosing one MUST set the vehicle's
  colour name (in the driver's language) and paint, and the car icon MUST be drawn in that paint
  wherever it appears — for the driver and for riders (driver card, booking card).

## Amendment 2.2 (2026-10-22): the car sets off, Google Maps, info icons

Operator request of 2026-10-22.

- **FR-180**: For a booked ride, the rider MUST be told when the driver's car starts moving
  towards the pickup — not only when the booking starts 30 min before. The driver's phone detects
  it (the car has moved 150 m from where the ride began on that phone) and reports it once
  (`siosia_depart`); the server records `departed_at`, notifies the rider (`driver_departed`:
  "{driver} has set off") and R3 reads *Your driver has set off*. Repeats and other statuses
  change nothing; a ride requested right now (no booking) needs no such step — the driver was
  already on the move when accepting.
- **FR-181**: *Navigate* (driver) and *Walk to pickup* (rider) MUST open Google Maps on every
  phone — the universal link `google.com/maps/dir/?api=1&destination=…` opens the Google Maps app
  when installed, else Google Maps on the web. Apple Maps is no longer used.
- **FR-190**: Explanatory text on screens (how a setting works, what a state means) MUST NOT sit
  on the screen as a paragraph; it sits behind a round *i* icon next to the heading or control and
  pops up when tapped and stays until a second tap, a tap elsewhere or Escape (2.15, FR-363: no 5 s
  timer any more; the circle is 22 px, its tap area 44 × 44 px). The words are unchanged; one-line
  facts (counts, times, states) stay on the screen.

## Amendment 2.3 (2026-10-22): kids, kid ratings, photos, chat

Operator request of 2026-10-22. This amendment widens NFR-06 ("nickname is the only personal
field") on purpose: a member may add their children and photos. Everything below is visible only to
the two people involved; nothing reaches the group, the catalog or drivers.

**Kids (FR-200–204)**

- **FR-200**: A member MAY keep *kids' profiles* under S2 → *My kids*: a first name (1–30
  characters), an optional photo, an optional year of birth and an optional note (≤ 200, e.g.
  allergies) — stored only on the owner's account (`kids`); at most 8 per member. Deleting a profile
  deletes its kids and their photos.
- **FR-201**: On C2 and on C3 of an appointment the *client* MAY attach any of their kids to the
  appointment (several); the attachment MUST be saved per appointment (a series: per occurrence,
  set on request for all of them) and MAY be changed by the client until the appointment ends.
- **FR-202**: The *provider* of an appointment MUST see the attached kids — name, photo, age, note —
  on C3 and in P1's item and reminders ("with Zosia and Kuba"); a candidate of an open request MUST
  see only the number of kids ("2 kids"); drivers of attached rides and other members MUST see
  nothing.
- **FR-203**: After an appointment is `done`, the provider MAY *rate each attached kid* once within
  24 h (1–5 stars, comment ≤ 140) — `kid_ratings` — and the owner MUST be able to read every rating
  of their kid (who, when, stars, comment) on the kid's card; the kid's summary (mean, count) MUST
  show on the kid's card and to the provider of a later appointment with that kid. A kid rating
  MUST NOT change the owner's own rating (FR-060).
- **FR-204**: `kids` and `kid_ratings` follow the 12-month retention of their appointments
  (ratings), and a kid is removable by its owner at any time (its past ratings go with it).

**Photos (FR-210–212)**

- **FR-210**: Every profile (S2) and every kid MAY carry a photo: picked from the phone's camera or
  gallery, resized in the browser to at most 512 px on the long side and JPEG ≤ 150 KB before it
  leaves the phone; stored in a private Storage bucket `photos` (Supabase) or as a data URL in the
  demo. One photo per profile / per kid; replacing deletes the old one.
- **FR-211**: A profile photo MUST be shown wherever the nickname is shown to someone who may see
  that person (catalog chips, appointment parties, driver card, booking cards, chat) — the existing
  icon stays as the fallback; a kid's photo only where FR-202 allows the kid.
- **FR-212**: Photos MUST be served only through short-lived signed URLs (≤ 1 h) issued by the
  server to a viewer allowed to see that person / kid; the bucket MUST have no public access; the
  URL MUST never be stored in the app's tables (only the object path).

**Chat (FR-220–225)**

- **FR-220**: Every ride with an assigned driver and every `accepted` appointment MUST have a chat
  between its two parties (`messages`: room, sender, text ≤ 500, sent at, read at); for a ride the
  room is `ride:<id>` and opens when the driver is assigned; for an appointment `appt:<id>` opens on
  acceptance (a series: one room per occurrence).
- **FR-221**: A chat is open from the ride screens (R3, D3 — a 💬 button with an unread count) and
  from C3 / the P1 item; messages MUST appear live on both sides (realtime) and MUST be stored so a
  reload shows them; the thread shows the other party's nickname and photo.
- **FR-222**: A new message MUST notify the recipient (`chat_message`: "{sender}: {text…}", tag per
  room so later messages replace the notification, opening the chat) unless the recipient has that
  chat open; while a ride is `in_progress` the driver MUST NOT be notified (no phone while driving)
  — the message waits in the thread.
- **FR-223**: Sending MUST be possible while the ride or appointment is live and up to 24 h after it
  ended (questions about a forgotten item); after that the thread is read-only; it is deleted with
  the ride / appointment (retention). Nobody outside the two parties can read a room (RLS + server
  checks), including after a re-dispatch (the old driver loses the room).
- **FR-224**: Each party MUST see which of their messages were read; the app MUST mark messages read
  when the thread is open and visible.
- **FR-225**: Rate limit: at most 30 messages per room per sender per 10 minutes; `too_many`
  beyond.

**Demo**: the robot Siosia attaches no kids and answers a chat message once ("Thanks, I will be
there on time 🙂" / Polish) a few seconds after the first message in a room.

## Amendment 2.5 (2026-10-23): session updates, photos from the session, heading home

Operator request of 2026-10-23. During time with the kids the person looking after them tells the
parent how it goes — in words and pictures, about everyone or one kid at a time — and the parent
answers in the same place and says when they are on the way back. Everything below is visible only
to the two parties of the appointment.

**Session updates (FR-230–235)**

- **FR-230**: Either party of an `accepted` appointment MAY post a *session update*: a text (≤ 500
  characters) and/or one photo (the FR-210 rules: resized on the phone, JPEG ≤ 150 KB), optionally
  *about one attached kid* (FR-201) or about everyone; any number of them, from 30 minutes before
  the start until 7 days after the end — also once the appointment is `done` (a photo sent later,
  a note the next morning). Stored in `appointment_updates` (appointment, author, kid, the kid's
  name as it was when posted — a kid removed later keeps its name here — text, photo path, created
  at). The provider's updates are the nanny's news; the client's are the parent's
  notes, "in chat mode": the same feed, oldest first. Rate limit: 60 per author per appointment
  per hour (`too_many`).
- **FR-231**: C3 shows the feed as a *Session* section: each update with its author (nickname and
  photo), time, the kid's name when it is about one kid, the text and the photo (a thumbnail; tap
  → full size). New updates MUST appear live on both sides (realtime refetch) and MUST be stored so
  a reload shows them. The author MAY delete their own update while the feed takes posts (its photo
  object goes with it).
- **FR-232**: Each update MUST notify the other party (`session_update`: title "{sender} · {kid}" or
  "{sender} · {service}", body = the first words of the text, "📷 Photo" without text; tag
  `update:<appointment>` so a later update replaces the notification; the tap opens C3 of that
  appointment, `./?appointment=<id>`) — unless the recipient has that feed in front (seen within
  45 s), and never a driver with a ride `in_progress` (FR-222).
- **FR-233**: H1 History MUST show, on a done appointment that has updates, an expandable *Session ·
  N updates* section with the same feed (read-only there; posting stays on C3 while FR-230 allows).
  P1's item shows the count ("3 updates").
- **FR-234**: Only the two parties read a feed and its photos (RLS + server checks; signed URLs ≤
  1 h, FR-212); a candidate of an open request, drivers of attached rides and other members MUST
  see nothing, not even the count. Photo objects live at `update/<author's public id>/<appointment
  id>/<key>.jpg`; ownership is the row's (V49).
- **FR-235**: Updates and their photos go with the appointment (12-month retention); deleting a
  profile deletes that person's updates and photos; the account move re-keys them (V49).

**Heading home (FR-240–242)**

- **FR-240**: While a session is live — `accepted` (or just marked `done`), from 30 minutes before
  the start until 2 hours after the end — the *client* MAY tell the provider they are *heading home*. The app takes the
  phone's location (or an address the client searches for when location is off), computes the
  *driving* time to the appointment's place (road route, FR-031; straight-line fallback, FR-032),
  shows "About N min — around HH:MM" and sends it on confirmation (`siosia_coming_home(appointment,
  minutes)`, 0–600). Without a place, or without any location, the client picks the minutes
  (15 / 30 / 45 / 60 / 90); a straight-line fallback is marked "(estimate)" and the picker stays
  available. Repeating it updates the estimate (the latest wins; a repeat within a minute rings the
  provider no second time). Only the minutes travel to the server — never a position (FR-043).
- **FR-241**: The provider MUST be notified (`client_coming`: "{client} is heading home" / "About
  N min — around HH:MM", tag `coming:<appointment>`, tap → C3) and MUST see it on C3 and in P1's
  item ("{client} is on the way home · ~N min (HH:MM)") until 2 hours after the end or a newer
  notice; the client sees their own notice on C3 ("You told {provider} at HH:MM: about N min").
- **FR-242**: The notice is kept on the appointment (`coming_at`, `eta_at`) and goes with it; a
  cancelled or expired appointment takes none and shows none.

**Demo**: the robot Siosia (as provider) answers the parent's first note in a feed once ("All good
here 🙂 — playing outside" / Polish) a few seconds later, and a heading-home notice once ("Great,
see you soon 🙂" / Polish); she posts no photos.

## Amendment 2.6 (2026-10-25): family, contracts, cost summaries, weekly reports

Operator request of 2026-10-25. Two people who look after the same kids (a couple) use Siosia as one
*family*: they share their kids and see each other's appointments. A family and a provider may
agree on *contract rates* per service (e.g. childcare 40 PLN an hour); every finished appointment
then shows what it cost, and every Monday each person gets a *weekly report* of what they spent and
earned. Prices stay informational — Siosia never charges anything (§4).

**Family (FR-250–256)**

- **FR-250**: A member MAY invite another member who already uses Siosia to their family (S2 →
  *Family & contracts* → *Invite*), picking the person from the list of members (nickname, photo
  per FR-211). Inviting without a family creates one with the inviter. A family has at most 6
  members; a member belongs to at most one family. An invitation waits 7 days, then lapses; the
  inviter MAY withdraw it. The invitee is notified (`family_invite`, tap → the Family panel) and
  answers *Join* / *Decline*; S1 shows "Family invitation" while one waits.
- **FR-251**: Joining is refused (`in_family`) while the invitee is in a family with someone else;
  a family of one person only (made for a contract, FR-260) is merged into the new family: its
  contracts move along unless the new family already has a contract with that provider (then the
  moving one ends, FR-263). The other members are notified (`family_joined`).
- **FR-252**: Any member MAY *leave* their family at any time; the family and its contracts stay
  with whoever is left; a family nobody is left in is deleted and its contracts end. Nobody removes
  anyone else (a member leaves themself).
- **FR-253**: *Shared kids*: every member of a family sees, edits (name, year, note, photo),
  removes and attaches to their own requests (C2, C3) every kid of the family — the kids of all its
  members — and reads every rating they got (FR-203). Each kid keeps its owner (the member who added
  it); leaving the family takes one's own kids along. At most 8 kids per owner (FR-200).
- **FR-254**: *Shared appointments*: every member of a family sees the appointments of the other
  members — as client and as provider — in P1 Planned and H1 History, marked with the member's
  name ("Anna's"), and opens them on C3 with role `family`: what that member sees (kids, the ride
  lines as a non-passenger (FR-114), the session feed, the heading-home notice, the cost summary)
  but none of the actions — answering, cancelling, attaching kids or rides, rating and the chat stay
  with the two parties. An open request a family member made shows as theirs (no candidate role).
- **FR-255**: On an appointment whose *client* is in the family, the other family members MAY
  post to the session feed (FR-230 rules, the parent's side); a provider's update reaches the
  client and every family member (`session_update`, FR-232, each recipient's own presence and
  driving check), a family member's reaches the provider and the client.
- **FR-256**: Every change of an appointment, a kid, the family or a contract refreshes every
  family member's screens live (`user:<uid>` changed). S1 counters (to answer, planned, next)
  stay personal.

**Contracts (FR-260–264)**

- **FR-260**: A *contract* binds a family (the client side) and a provider (one member) on
  per-hour *rates* per service: 1–12 lines {catalog entry of kind time the provider offers, rate
  per hour 0–10 000 in the deployment currency, two decimals} and an optional note (≤ 200).
  Either side MAY propose: a family member to a provider (one of the catalog's providers), or a
  provider to a member (who stands for their family; a member without a family gets a family of
  one). Nobody contracts with their own family (`forbidden`).
- **FR-261**: A proposal binds only once the other side *accepts* it — the provider, or any member
  of the family; the proposing side MAY withdraw it while it waits; the other side MAY decline.
  At most one active and one waiting contract per family and provider; a newer proposal replaces a
  waiting one (withdrawn). Accepting while a contract is active *replaces* it (version + 1); the
  replaced one stays readable. Notifications: `contract_proposed` to the other side (every family
  member, or the provider), `contract_accepted` / `contract_declined` to the proposing side,
  `contract_ended` to the other side; tap → the Family panel.
- **FR-262**: While a contract is active, every new request from a member of that family to that
  provider for a service on the contract takes the contract's rate: price = rate × duration (to
  the cent), frozen on the appointment with the rate and the contract (V3); a series takes it once
  for all its dates. An open request takes the catalog price; when a provider with a contract takes
  it (FR-163) it is repriced at the contract rate. C2 shows "Contract rate: 40.00 PLN/h" in place
  of the catalog price.
- **FR-263**: Either side MAY *end* an active contract at any time; appointments already requested
  keep their frozen price. A provider who deletes their profile, or a family left by everyone
  (FR-252), ends its contracts.
- **FR-264**: S2 → *Family & contracts* lists the contracts of my family and the ones I hold as a
  provider: waiting (Accept / Decline, or Withdraw), active (rates, since, End), ended (last 10).

**Cost summary (FR-270–273)**

- **FR-270**: Every appointment carries its rate (per hour — the contract's, or the catalog's
  perHour; null for a fixed price) and its contract (if any). Once `done`, C3 shows a *Summary*:
  the time (the booked duration, or the provider's correction), the rate, the total and where the
  price came from ("contract" / "price list"); without a price: the time and "no price agreed".
- **FR-271**: When an appointment becomes `done` with a price, the client, the client's family
  members and the provider are notified once (`appt_summary`: "{service}: {time} · {total}"; tag
  `summary:<appt>`, tap → C3).
- **FR-272**: Within 24 h after the end the provider MAY *correct the time* (15–1440 minutes, on
  the quarter hour) — e.g. the parents came back an hour late. With a rate the total becomes rate ×
  time; a fixed price stays. The client side is notified again (`appt_summary`, "corrected"); C3
  and H1 say "time corrected".
- **FR-273**: H1 shows the total on every done appointment that has one.

**Weekly reports (FR-280–284)**

- **FR-280**: A *weekly report* (H1 → *Weekly report*; `?open=report`) shows one week, Monday to
  Sunday in the deployment's timezone, any of the last 52: **Spent** — services as a client (per
  provider and service: count, time, total) and rides as a passenger (count, total); **Earned** —
  services as a provider (per client and service) and rides as a driver; the **net**. Done
  appointments count in the week they started, completed rides in the week they ended; an
  appointment without a price counts its time with 0.
- **FR-281**: A member of a family MAY switch the report to *Family*: the same sums over all its
  current members, with one line per member (spent, earned).
- **FR-282**: Every Monday from 08:00 (deployment timezone) each member who had anything in the
  previous week gets one `weekly_report` notification ("Last week: spent 240.00 PLN · earned 90.00
  PLN"; tag `report:<week>`; tap → the report of that week). Sent once per member per week.
- **FR-283**: The report reads only rows the member may see (their own, their family's); the
  other side appears by nickname only.
- **FR-284**: Retention unchanged: reports are computed from appointments and rides, which go
  after 12 months.

**Demo**: the robot Siosia accepts a contract proposal a few seconds after it is sent and proposes
nothing herself; families form only between the demo's people the user adds.

## Amendment 2.7 (2026-10-28): test accounts

Operator request of 2026-10-28: the live smoke tests left "Smoke …" and "Live …" users in the
member list. Tests keep running against the live project, but in a sandbox real members never see.

- **FR-290**: The operator MAY set a *test invite code* (`siosia_set_test_invite_code`, different
  from the invite code). An account that joins with it is a *test account*; it stays one (a move
  to another phone keeps it) until the operator moves it out (`siosia_set_sandbox`).
- **FR-291**: Real and test accounts MUST NOT find or reach each other: the member list, the
  catalog's providers, a request to a provider, open requests (list, badge, notification, taking),
  family invitations, contracts, ride offers and nearby counts, booking notifications and open
  bookings only match accounts of the same kind. Nothing else changes for either.
- **FR-292**: The live smoke script and the live adapter test join with the test code and delete
  their accounts at the end.
- **FR-293**: A master profile (one link, one account per phone) MUST appear once in the member
  list and among the catalog's providers — as its newest phone's account — and not at all to its
  own other phones (2026-10-28: "Toria" showed ten times).

## Amendment 2.8 (2026-10-28): contracts with anyone, invite links, YOLO

Operator request of 2026-10-28: "In the contracts section there is no Toria on the list" (she
offers no service, so the form left her out); invite someone new to Siosia from the Family section
with a link shared through the phone's share sheet; a **YOLO** section of special events around the
year, approved like any service and priced from the contract's hourly rate.

- **FR-300**: A contract MAY be proposed to any member (not only to someone who offers a service),
  for any enabled service. An active contract line lets that family ask that person for the service
  even if they do not offer it to everyone; the catalog shows them to that family under the service
  with the contract rate.
- **FR-301**: Family & contracts → *Invite someone new*: the app makes a personal link (valid 14
  days, works once) and opens the phone's share sheet (Messages, WhatsApp, e-mail…); where there is
  none it copies the link and shows it.
- **FR-302**: Opening the link on a new phone admits it like the invite code (no code to type; a
  pasted link works on the invite screen too) and, once the newcomer has chosen a nickname, they get
  a family invitation from the person who invited them (the FR-250 rules). A used, expired or wrong
  link says so; ten wrong tries an hour are the limit (as for codes).
- **FR-303**: A test account's link admits a test account (V66).
- **FR-304**: The catalog has a **YOLO** section: special days around the year, each like Childcare
  (place, duration, kids, series, approval, session updates, cost summary) — Halloween, St
  Nicholas' Day, Christmas, New Year's Eve, winter holidays, date night (Valentine's), carnival,
  Easter, Children's Day, summer holidays, back to school, birthday party, kids' party, sleepover,
  wedding and family celebrations.
- **FR-305**: Whoever offers Childcare offers the YOLO events; the price comes from the contract's
  rate for that event if it has one, else from its Childcare rate, else from the price list.
- **FR-306**: C1 shows YOLO as its own section with an icon per event; dated events come in the
  order of their next date ("in 12 days" within two months), the rest after them.

## Amendment 2.9 (2026-10-28): one person on many phones, notifications, tips

Operator request of 2026-10-28: a contract proposal never reached Toria (her master link made one
account per phone; the proposal went to a phone she does not use); a notifications list on every
screen; tips at the end of every service; a clearer profile entry on S1; the same event icons for
both parties.

- **FR-310**: All phones of one master profile are one person for contracts and family
  invitations: any of them sees a proposal or invitation, answers it, and is notified. New requests
  go to the phone used most recently.
- **FR-311**: Every notification Siosia sends a member (except chat messages, which have their own
  badge) is kept for 60 days, whether or not notifications are turned on.
- **FR-312**: Every screen shows a bell with the unread count; tapping it opens the list, newest
  first (Facebook-style), and marks it read; tapping an item opens what it is about — the
  appointment, Planned, the family panel, the weekly report…
- **FR-313**: Only the member sees their own list.
- **FR-314**: After an appointment is done, the client (or someone of the client's family) MAY leave
  a tip once within 7 days (1–1000, to the cent); the provider is notified (`appt_tip`).
- **FR-315**: After a completed ride the rider MAY leave a tip once within 24 hours (1–500); the
  driver is notified (`ride_tip`).
- **FR-316**: Tips show apart from the price and count in the weekly report (spent and earned).
- **FR-317**: S1 has a fourth card *My profile* (gear) under History; language and the guide sit
  below it.
- **FR-318**: An appointment shows the same icon to both parties: its service's icon in a tile
  and the other party drawn alike — their photo, else their icon in its paint (FR-170), else their
  initial, never an empty spot on one side only. Phones pick up a
  new version of the app on start and whenever it is brought back to the front (at most every
  5 minutes), so both parties run the same version.

## Amendment 2.10 (2026-10-29): a contract for past appointments; the bell on small phones

Operator request of 2026-10-29: an existing, accepted contract should also price the appointments
already behind us, from a date the user picks; on smaller iPhones the notifications list slid off
the left edge.

- **FR-319**: On an active contract either side MAY *Apply to past appointments* from a date
  (today or up to 12 months back): every done appointment from that day until now between that
  family (its current members as clients) and that provider (any of their phones), for a service
  the contract has a rate for (or, for a YOLO event, its base), takes the contract's rate — its
  price, cost summary and the weekly reports follow. The result says how many changed; the other
  side is notified (`contract_applied`). Appointments not done (open, waiting, cancelled) and
  services without a rate stay as they are.
- **FR-320**: The notifications list always fits the screen: 12 px from both edges at most, just
  under the bell, whatever header the bell sits in.

## Amendment 2.11 (2026-10-29): settling up on the weekly report — dobry Pancio

Operator request of 2026-10-29: on the weekly report one should be able to ask the other party to
pay, and mark a payment as done, after which it is no longer due; a driver too, for the rides they
gave the nanny. The button is labelled **dobry Pancio**, asks for a confirmation, then brings the
balance with the other side to zero and notifies them, who may answer with a comment.

- **FR-321**: The weekly report shows **To settle**: for each other side, what is still unpaid
  between it and mine — services (cost and tip of done appointments) and rides (fare and tip of
  completed rides nobody marked paid or collected on the receipt), both ways, and the net; from
  every week the report can show (52 weeks back). A *side* is a family, else one person (all the
  phones of a master profile). Each week's lines also say how much of them is still to pay.
- **FR-322**: When the other side owes mine (net above zero), **Ask to pay** notifies all of them
  (`pay_remind`, with the amount and since when) — once per 12 hours per pair of sides.
- **FR-323**: **dobry Pancio** — either side, after a confirmation naming the amount — marks
  everything still unpaid between the two sides as paid (both ways): the balance drops to zero for
  both, the weekly lines stop showing it as due, and the other side is notified (`pay_settled`:
  received, paid, or settled both ways). What happens afterwards is due again — also a later
  change to a settled item (a tip, a corrected time, a contract applied): only the difference,
  which is owed back when the amount went down. Test accounts never owe real members (V66), and
  every phone of one person is on one side.
- **FR-324**: The report lists the dobry Pancios of the last 90 days (10 at most) to both sides; the
  side that got one MAY answer it with a comment (1–280 characters, once, within 30 days), which
  notifies the side that pressed it (`pay_comment`). The notifications open the weekly report.
- **FR-325**: Siosia moves no money: these are marks both sides agree on, like the rest of the
  report.

## Amendment 2.14 (2026-11-03): proposing a change — move, extend, shorten

Operator request of 2026-11-03: a planned appointment should be movable to another time by
agreement — either party proposes, the other accepts — and its rides move with it; the proposal may
also carry a new pickup. A session under way (or just over) can be extended or shortened the same
way. The price follows by itself. (2.13 stays the accounts lockdown.)

- **FR-334 — Propose a move.** On an `accepted` appointment before its start, either party (the
  client or the provider themselves — not their families, V60) MAY propose a new start, length and
  place, plus a new pickup for each of **their own** attached rides (with the phone's route
  estimate), and an optional note (≤ 200). The new start obeys the request rules: ≥ now +
  `booking.minLeadMin`, ≤ now + `booking.maxDays`; the length the entry's min / max / step; the place
  the entry's needsPlace and the stored-place rule (V33). Nothing different from now → `no_change`.
  A pickup for a ride that is not mine → `forbidden`; for a leg I have no live ride on → `bad_leg`.
- **FR-335 — Propose a new length.** On an `accepted` appointment under way (start ≤ now < end), or a
  `done` one within 24 h of its end, either party MAY propose a new length in minutes (15–1440, a
  multiple of 15 — the 2.6 correction rule); start and place stay. Same as now → `no_change`.
- **FR-336 — One pending change per appointment.** Proposing while my own is pending replaces it
  (`replaced`); proposing while the other party's is pending is a counter-proposal: theirs becomes
  `declined` (its proposer is told), mine stands. The proposer MAY withdraw it (`withdrawn`). It
  lapses (`expired`, nobody told) at the moment fixed when it is proposed (`expires_at`, stored):
  a move when it could no longer be accepted — the current start, or `booking.minLeadMin` before
  the proposed start, whichever is first; a length change when its window closes (end + 24 h, the
  end being the later of the current and the proposed one; done: `ended_at` + 24 h). Until then it
  can be accepted (a length proposed during the session stays acceptable after the session ends,
  up to that moment). Cancelling the appointment or deleting a party's profile ends it
  (`withdrawn`). Answering: only the other party, only while pending; anyone else `not_found`; a
  lapsed or answered one `illegal_transition`.
- **FR-337 — Accept.** Everything is checked again at the moment of acceptance (the rules of
  FR-334/335 against now; `overlap` with the provider's other accepted appointments and taken
  bookings as a driver, V5, the appointment itself excepted; `ride_started` below), then in one
  transaction:
  - *move*: `starts_at`, `duration_min`, `place` take the proposal; `reminded` keeps only the slots
    whose moment (new start − slot) has already passed, so there is no burst and the remaining
    reminders go out for the new time.
  - *length*, accepted appointment: `duration_min` = minutes (an end already past makes it done on
    the same sweep); *length*, done appointment: `actual_min` = minutes (null when equal to the
    booked length) and the cost summary goes out again as corrected (V63).
  - **Price**: `rate` ≠ null → `price = round2(rate × length / 60)` (done: the cost follows
    `actual_min` as in V63); a fixed price stays. The contract and rate are never re-read (V62). A
    settled appointment leaves the difference due again (V78).
  - **Rides follow** (only rides still `scheduled`; done, failed, in-progress rides never move): a
    *there* ride moves by the start's shift, a *back* ride by the end's shift. A ride whose new
    pickup time would be < now + `booking.minLeadMin` is cancelled instead (reason
    `appointment_changed`, its driver gets `booking_cancelled`) — the proposal shows this
    beforehand (effect `cancel`). A change that would move a ride already dispatched (`requested`,
    `accepted`, `arrived`) is refused with `ride_started` (when proposing and when accepting). The
    proposer's new pickups are applied to their rides with their estimates; when the place
    changes, a ride whose *there* dropoff / *back* pickup was within 150 m of the old place follows
    the new place. A ride whose places changed gets its distance and fare again by the booking
    rules (straight-line minimum, `too_far`, service area, a master's fixed fare); without a phone
    estimate (the place followed) the estimate keeps the old route's ratio to the straight line
    (clamped 1–3) and is marked an estimate. A ride with a driver keeps the driver when the new
    time still fits the driver's other bookings (the claim rule) and their accepted appointments,
    and the driver gets `booking_moved` (new time, new pickup); otherwise the driver is dropped
    (`booking_moved`, dropped) and the ride is offered to drivers again (`booking_new`) — the other
    party sees *no driver yet*.
  - The proposer gets `appt_change_accepted`; both households refresh.
- **FR-338 — Notifications.** `appt_change_proposed` to the other party ("{who} proposes {new
  range} instead of {old range}", the new place when it changes, the note);
  `appt_change_accepted` / `appt_change_declined` to the proposer; all tagged `change:<appt>`,
  opening C3 (`./?appointment=<id>`). Drivers get `booking_moved` (tag per ride, opens Planned).
- **FR-339 — The app.** C3 offers **Propose a change**: for a planned appointment the start, length,
  place, my rides' pickups and a note — showing the new price and what each ride will do; for a
  live one or one done within 24 h, the new length with the new price or cost. A pending change is
  a card above everything with old → new and **Accept** / **Decline** (the other party) or
  **Withdraw** (the proposer). P1 *To answer* lists appointments with a change awaiting me (chip
  *Change proposed*), and the S1 badge counts them (`toAnswer`). The provider's one-sided *Correct
  the time* (2.6) gives way to proposing a new length; its server function stays for cached apps.
- **FR-340 — Calendar.** A moved date of a series is exported as an override of that date
  (`RECURRENCE-ID` = the rule's own slot, with its own start, end and place); a cancelled moved date
  is excluded at its rule slot; the series' DTSTART and length come from the rule (first start,
  series length), not from the first occurrence. A single appointment's `.ics` shows the new time.
- **FR-341 — Demo.** Robot Siosia accepts a change proposed to her after a moment.

**Decisions taken while building and reviewing 2.14 (2026-11-03, B15).** Both twins (Engine and
SQL) implement each of these identically:

- A length change on a `done` appointment has no ride effects (`rides: []`).
- A ride the change cancels shows `to: null` in the view; it is hidden from the appointment's ride
  summary (reason `appointment_changed`, like `appointment_cancelled`), so nobody gets
  `appt_ride_failed` and the rider reads "cancelled because the appointment changed".
- The proposer's new pickup and the place-follow are **independent**: a *there* ride with a new
  pickup still drops off at the moved place when its dropoff was within 150 m of the old one; a
  *back* ride's explicit pickup wins over the place-follow (both write its pickup). The phone's
  route estimate in the sheet goes to that new place.
- The rides are applied first and the drivers judged afterwards, at the final times: a driver who
  took both legs keeps both when they still fit each other. The ride's own appointment never
  counts against its driver (a provider driving their own client's kid), and at acceptance the
  provider's overlap check leaves out the appointment's own rides (they follow the change).
- A dropped driver is included in the new `booking_new` broadcast (it goes to every eligible
  driver, as for a fresh booking); the other party hears `appt_ride_lost`.
- The proposer trying to answer, or the other party trying to withdraw, gets `not_found`.
- `ChangeView.minutes` is set only for a length change on a `done` appointment (else null); for a
  done appointment `durationMin` stays the booked length and `endsAt` = start + minutes; while
  live, `durationMin` = the proposed minutes. Both twins derive these from the appointment's status
  at read time.
- P1 *To answer* also lists a `done` appointment with a pending change, to its two parties only.
- The note is trimmed of all whitespace (as every other text input); pickup estimates are checked
  and stored like a ride template's (3 decimals, numeric — no input raises a server error), and
  `fareIsEstimate` counts only when it is `true`.
- On accept, an `overlap` seen by the client is the provider's clash and is shown as such
  ("{name} is no longer free at that time"), not as "you already have a booking".
- The live server locks the appointment's live rides before computing the effects at
  acceptance, so a ride the cron sweep is starting at that moment is seen as dispatched
  (`ride_started`) instead of being left at the old time.
- A change notification names the new place whenever the place changed, also when the
  appointment had none before.
- The series view carries the series' own place; the calendar's repeating event uses it (a moved
  date keeps its own place in its override).

## Amendment 2.14.1 (2026-11-03): moving an appointment into the past

Operator request of 2026-11-03: someone busy may need to record that the appointment really
happened at another time — earlier, even already behind us. That must be possible when the other
party accepts; until now a move was refused once the appointment had started or for any start in the
past.

- **FR-342 — Moves into the past.** A move (FR-334) MAY be proposed on an `accepted` appointment at
  any time (before, during or after its booked time while it is still accepted) and on a `done` one
  until 30 days after its end. The new start lies within [now − 30 days, now + `booking.maxDays`];
  a start still ahead keeps the booking lead (≥ now + `booking.minLeadMin`); a `done` appointment
  stays in the past (its new end ≤ now), else `bad_time`. Moves of a `done` appointment touch no
  rides. Older appointments, or later than 30 days after the end → `window_closed`.
- **FR-343 — Accepting it.** Checked again at acceptance. An `accepted` appointment whose new end is
  already past becomes `done` in the same step (ended at the new end, the cost summary goes out as
  for any finished appointment); its scheduled rides that cannot follow (pickup < now + lead) are
  cancelled as in FR-337. A `done` appointment takes the new start, length and place, its time
  correction is cleared (`actual_min` null — the new length is what counts), the price follows the
  rate (FR-337) and the cost summary goes out again as corrected. Overlap with the provider's
  schedule is checked only for a target still ahead or under way. The weekly reports and To settle
  follow the new date (a settled one leaves the difference due, V78).
- **FR-344 — Lapse.** A move whose new start is ahead lapses as before (FR-336); one into the past
  (new start ≤ now + lead at proposing) lapses 7 days after it was proposed.
- **FR-345 — The app.** Propose a change offers the start (date and time, as far back as 30 days),
  length and place on a planned, live or done (≤ 30 days) appointment; where a length-only change is
  also allowed (live, or done ≤ 24 h), the sheet offers both: *Time and place* or *Length only*. A
  short hint says the time may be in the past. On a done appointment the length starts at the one
  that counts (an agreed correction), when the service allows it, and the preview shows the old
  length and total next to the new. The app offers all this only once the database announces
  `pastMoves` in `siosia_config.features`; before that it keeps the 2.14 rules (V89).

## Amendment 2.14.2 (2026-11-04): a ride under way warns instead of blocking; one Payment section

Operator request of 2026-11-04: during an appointment a change could not be sent because one of its
rides was already on its way (`ride_started`) — that should be a warning, not a blocker. And on a
finished appointment the cost, proposing another time frame and the tip belong together in one
**Payment** section.

- **FR-346 — A ride under way never blocks a change.** An attached ride already handed to drivers
  (`requested`, `accepted`, `arrived`) or being driven (`in_progress`) that the change would move or
  re-place stays exactly as booked: not moved, not cancelled, its driver not told — and the change
  goes through. Such a ride shows with effect `underway` (V97) in the proposal sheet, on the change
  card for both parties, and is judged again at acceptance: a ride dispatched between proposing and
  accepting is then left as booked (never a refusal). The warning reads "Ride {leg} is already on its
  way — it stays as booked; agree any change with the driver (chat)". Only a new pickup asked for a
  ride that is already under way is refused (`ride_started`; the sheet offers pickups only for rides
  still booked ahead) — when proposing only: at acceptance a pickup whose ride has since been
  dispatched, driven, expired or cancelled is simply not applied. Scheduled rides keep the 2.14 rules
  (follow, or cancel when too soon) — a booking held past its window while its rider or driver is
  still busy is still scheduled. The sheet takes "under way" from the server (each attached ride's
  `underway`), never from the clock.
- **FR-347 — Payment.** On a finished (`done`) appointment — however it is opened (History, the
  bell, a link) — C3 shows one card **Payment** for the two parties and their families (family:
  read-only), in this order:
  1. what counts: the time counted (and "booked: …" when it differs), the rate with its source or the
     set amount, the total (or "no price agreed");
  2. a pending change of this appointment, here instead of above the details: old → new time frame
     and total, Accept / Decline (the other party) or Withdraw (the proposer);
  3. the tip: given (amount, by whom — "You left a tip" only to the one who gave it), or for the
     client side within 7 days the tip choices;
  4. "Total with tip" when there is a tip;
  5. **Propose another time frame** while a change may be proposed (FR-342/FR-339 kinds), opening
     the change sheet inside the section.
  Before it is done nothing moves: the price in the header, the change card on top, *Propose a
  change* among the actions. Without the `changes` feature (V89) item 5 is the 2.6 *Correct the time*
  for the provider.
- **FR-348 — History row.** H1's row of a done appointment shows the total with the tip ("120.00 +
  20.00 tip") next to the change chip.

## Amendment 2.15 (2026-11-28): nothing leads nowhere

Review of 2026-11-27 (`docs/plans/2026-11-27-review-fix-evolution-plan.md` §1.2, §3.1, §4 phase 1):
every badge, notification and thread must lead to the thing it is about.

- **FR-349 — Messages.** `siosia_chats()` / `Backend.chats()` (feature `chats`): the rooms I am a
  party to now (a re-dispatched driver is none, a family member never is) with at least one message,
  grouped by the other person (the phones of one master profile are one person), newest first, at
  most 50 people. Each: `party` (public id, null once their profile is gone), `other`, `unread` (sum),
  `last` {text, at, mine, room, topic}, `rooms` [{room, topic, at, unread, open}] newest first; topic =
  {kind appt | ride, serviceId, at}, worded by the app ("Childcare · Tue 3 Nov", "Ride · …"). No user
  id. Panel **Messages**: people → a person's chats → the thread.
- **FR-350 — Chat where the item is.** H1 appointment rows carry Chat (unread) when the room exists;
  C3 shows Chat next to the other party (not below the feed) and, in the ride section, "Chat with
  {driver}" for each of my attached rides that has a driver (`AttachedRide.unread`, passenger only).
- **FR-351 — Ways in.** With `chats`, S1's unread messages are their own line opening Messages, and a
  chat icon with the unread count sits next to the bell on every header but the map’s top bar (R/D:
  no room on a 375 px phone beside Keep screen on). Without it: as 2.3.
- **FR-352 — A past ride opens.** An H1 ride that had a driver opens panel *ride*: when, status,
  route, the other party, Chat; a completed one its receipt — fare, rating given, tip, paid /
  collected — with Mark as paid / Collected, Rate and Tip while the server takes them (24 h after the
  end), read-only after. The H1 ride row shows its tip ("+ 5.00 tip").
- **FR-353 — "Can you help?"** (`appt_open`) is not sent to the client's own family.
- **FR-354 — Booking cancelled says why.** `booking_cancelled` carries `reason` = rider |
  appointment_cancelled | appointment_changed, each with its words; without one the words are neutral.
- **FR-355 — Notification targets.** Every `appt_*` kind with an appointment id opens that
  appointment (C3) — declined, cancelled and expired ones too; a candidate takes an open request from
  C3. Planned only without an id. Bell and push share `pushUrl`.
- **FR-356 — Held screens and gone rooms.** During a ride (or with an offer card) an appointment link
  opens C3 over the ride screen, History opens as its panel, Planned / Siosia say "Open Planned after
  your ride" (a toast). An online driver is asked to go offline as before (History: its panel). A
  driver merely on standby launched from a link gets the link, not D1. The service worker prefers the
  app's window over the guide page, else navigates the guide to the link, else opens a window. A chat
  link whose room is gone says so in one sentence — a ride’s, an appointment’s, or a neutral one for a
  link that names no room — offers Messages, and stops retrying. Opening another room over an open
  one starts that chat afresh (no draft or thread of the first).
- **FR-357 — No reload under the user.** A new version reloads the page only when it is hidden, or on
  S1 with nothing open and no ride; the screen, panel and argument shown before come back once after
  the reload (sessionStorage, 10 min) — a panel on the entry the page reloaded on, nothing pushed, so
  the history keeps one entry per panel. The bell keeps the "new" mark of what was unread when it opened.
- **FR-358 — Push health.** The push subscription is checked (and re-saved) after boot and on return
  to the front, at most every 10 min; "Turn on notifications" shows on S1 and Planned too — never after
  Profile → Turn off on this phone, and it only reads the state (no re-save on every visit).

**Part B — cheap guards and operator jobs** (plan §3.0, §3.1 "Cheap guards"):

- **FR-359 — A requested series is one card.** Planned → To answer shows a requested series once
  ("Childcare · every week · 8 dates, 3 Nov – 22 Dec"), so its count is the start screen's.
  **Accept** opens the accept sheet, which says that it accepts every date that fits and declines
  the clashing ones; **Decline all 8** asks first, naming the number of dates. On the appointment,
  Decline of a series asks the same; a single request — and the last open date of a series — keeps its
  one-tap Decline.
- **FR-360 — Remove ride asks first.** "Remove ride" on an appointment asks like a booking's Cancel
  and is not offered while that ride is already under way. Switching the appointment panel to another
  appointment (a bell item, a notification) starts it afresh — no sheet of the previous one survives.
- **FR-361 — dobry Pancio settles what it showed.** With feature `settleCheck` the app sends the
  amount and count the dialog showed (`siosia_settle_up(p_party, p_expect_net, p_expect_count)`;
  the one-argument function stays for older apps). The server locks the items, sums them again and,
  when either differs, settles nothing and answers `changed`; the app reloads the report and says
  "The amount changed to X — check and confirm again" (kept by the side, so it survives the reload
  naming another person of that side; a line gone on the reload says nothing was settled). After a settle the note names the amount and
  how many items were marked paid, as the server settled them.
- **FR-362 — Features without a relaunch; links in the invite field.** The app fetches the
  deployment config again when it comes back to the front (at most every 10 minutes). The invite-code
  field takes a whole pasted invitation link (up to 300 characters) and uses its token.
- **FR-363 — Words that say what is true.** The kids, request-kids and session-update hints say who
  sees them: the person asked and the people in both families (plan §6 decision 7, its alternative:
  the texts change, the rule does not — not yet confirmed by the owner; the recommended narrowing
  would come in 2.16). The privacy summaries (guide, USER-GUIDE, the photo hint) say the same of
  photos. Info tips stay open until closed (FR-190). "Seats: 1", "Characters
  left: 1", "tomorrow" for a YOLO day one day away, Polish counts in the "label: n" style, dates in
  the app's locale (no AM/PM), and one Polish word for an appointment: *termin*.
- **FR-364 — Operator jobs in the repository.** `siosia_retention` deletes the pg_cron run history
  of Siosia's own jobs (`siosia-*`; other jobs' history stays) older than a day, at most 200,000
  rows a night, and the migration does it once, at most 50,000 rows (both guarded: no pg_cron, no
  privilege → a notice; the bound keeps the migration's delete short, since a cancel or a statement
  timeout would roll the whole file back). The accounts ops script snapshots and restores
  `appointment_changes` (a test checks every table). The demo's built-in profiles use made-up
  nicknames (Lena, Marek), made-up places (Plac Defilad 1, Krakowskie Przedmieście 26, Warszawa)
  and a generic grey Skoda Octavia; the unit-test fixtures use made-up places too (rewriting git
  history: still the owner's call). The in-app guide (EN, PL) covers accounts and
  sign-in, proposing a change, Payment, settling up, Messages and past rides.

## Amendment 2.16 (2026-11-28): settle a chosen period

Review of 2026-11-27 (`docs/plans/2026-11-27-review-fix-evolution-plan.md` §1.4, §3.2 first
bullets, §5; findings PAY-1, PAY-3, PAY-5, PAY-11, PAY-12, PAY-13), the owner's point 4: dobry
Pancio did not mark the period it settled. Part 1 of 2 of the release. Owner decision 4: the
default period ends with the last full week. All of it is gated by the server's features
`settlePeriod` and `paidUndo` (V89): without them the app behaves as 2.15.

- **FR-365 — The week, per other side.** The weekly report adds `weekDue`: one line per other side
  for the week shown — what of that week is still to pay, both ways ("this week: 240 to pay"),
  opening Settle up with that week; an earlier week's line names its dates ("3–9 Nov: 240 to pay",
  review). The week's "to pay" marks include the tips, so they add up to what is due (PAY-3); a
  correction owed back after a dobry Pancio counts against its line (signed, shown only above 0).
- **FR-366 — dobry Pancio up to a day.** `siosia_settle_up(p_party, p_until, p_expect_net,
  p_expect_count)` / `Backend.settleUp(party, expect, until)`: only what is dated up to the end of
  `p_until` in the deployment's timezone (appointments by their start, rides by their end — the
  report's own rule); null = everything. The item rows are locked before they are summed (PAY-12);
  with an expectation (both values, or neither = unchecked) a different net or count is `changed`.
  The balance after is the total minus the period's net, and received / paid / even is the
  period's. The settlement records its period (`period_from` = the oldest item covered,
  `period_to` = the chosen day), both ways before netting (`amount_in`, `amount_out`) and one
  `settlement_items` row per item with the amount settled then — a remainder settled later (a tip
  after a dobry Pancio) is a row of its own. The answer names the period and what stays open. The
  one-argument (2.11) and three-argument (2.15) functions stay for cached apps, answer as before
  and record a period too; none has defaults, so PostgREST's named arguments pick exactly one.
- **FR-367 — The ledger.** `siosia_due_items(p_party)` / `Backend.dueItems(party)`: every item still
  to pay with that side, oldest first — date, kind (appointment / ride), service, amount due, tip,
  direction, week (Monday, local) and *changed after settling*.
- **FR-368 — A reminder names its period.** `siosia_remind_payment(p_party, p_until)`: the period
  up to that day, which the push names ("400 to pay for 3–16 Nov"). One per pair of sides and 12
  hours, whatever the period. Settle up's Ask to pay sends the sheet's default period when that
  period's net is owed to my side, else everything; the button and the note name the amount and the
  period ("Ask to pay 222 for 27 Oct – 8 Nov"), so it is never offered for a request the server
  refuses (review).
- **FR-369 — Item marks.** An appointment's Payment card and a ride's receipt show **To pay**
  while something of it is due between two sides, else **Settled 16 Nov** once a dobry Pancio
  settled it (`pay` {due, settledAt} on the appointment and ride views, parties and families).
- **FR-370 — Due until settled.** An unpaid item stays due whenever it happened (no 52-week window,
  PAY-11), and the retention keeps an appointment or ride still to pay between two sides until it
  is settled; its settled rows stay after it goes.
- **FR-371 — Settle up, the panel.** Its own panel (`settle`, argument party@week; links
  `./?open=settle&party=&week=`; every `pay_*` notification carries the presser's public id and
  opens `./?open=report&settle=<party>` — an older app opens the report from it), opened from the
  report's To settle and week lines and from the notifications. Not from Home (a decision of the
  build, narrowing plan §5.1: Home has no money line; History → Weekly report is the way in). A link
  or week line may name another person of a side than its To settle line does: each due line lists
  every public id of its side (`members`), and the panel finds the side by any of them (review). For
  each other side: the net, a
  ledger by week ("3–9 Nov · 3 items · +240", "this week so far · 1 item · +80"), a week opening to
  its items (date, service or ride, amount, tip, changed after settling), Ask to pay, and dobry
  Pancio, which opens a sheet: "Settle with Roman, Anna up to: ◉ Sun 16 Nov ○ Sun 9 Nov ○ today —
  everything" (the Sundays ending weeks with unpaid items, at most three, plus the default), what it
  covers ("They pay you 400 for 3–16 Nov (5 items)") and the button "dobry Pancio · 400". The
  default: the end of the week the user came from (the week in progress: today), else the end of
  the last full week if anything up to it is unpaid, else today. The other side reads "Roman marked
  3–16 Nov as paid: 400 (5 items). 80 from this week is still open." (the open part only when
  something remains). Recent settlements read "3–16 Nov · 5 items · 400 · dobry Pancio from Roman,
  2 days ago" and open to their items; one from before 2.16 reads as before.
- **FR-372 — Mark as paid tells the driver.** The rider's Mark as paid on a ride notifies the
  driver (`ride_paid`, push and bell) once; with `paidUndo` the rider may take it back for 24 h
  from pressing it (`siosia_unmark_paid`, `Backend.unmarkPaid`; the driver hears `ride_unpaid`), and
  the fare is due again (PAY-5). Review: only while the ride can be marked paid again (24 h from its
  end) and once per ride (`rides.unpaid_at`, `RideView.paidUndone`) — no toggling that pushes to
  the driver each time.
- **FR-373 — One rounding rule.** The engine, the request form's price and the change sheet's
  preview round money as Postgres' `round(numeric, 2)` does — decimal digits, half a cent away from
  zero (10.70/h × 45 min = 8.03, PAY-13).

### Amendment 2.16, part 2 (2026-11-28): money and families around settling a period

The rest of the review's §3.2 (findings PAY-7, PAY-8, PAY-9, PAY-10, SEC-4, CH-15, FAM-2, FAM-3,
APP-2). The new questions are gated by the server's features `familyPreview` and `contractPreview`
(V89): without them Join, Leave and Apply to past appointments act at once, as in 2.15.

- **FR-374 — Settlements follow a side (PAY-8).** When a person's side changes — they get a family
  (also merely by being proposed a contract), join another, or the family of one they leave is gone
  — the settlements filed under the old side (dobry Pancios and reminders) move to the new one at
  that moment, so the people they were between keep seeing them, the right to comment and the
  12-hour reminder limit included. A family others stay in keeps its own history; the person who
  leaves it no longer sees it. Chosen over matching on member sets when reading: one change in the
  few places a side changes, and every reader (report, comment, reminder limit) stays as it was.
  The migration once files what a person had before 2.16 under the family they are in now (a family
  of one left before 2.16 is gone with its id and cannot be recovered). Review: a settlement between
  a person and the family they then join (or two accounts merged) ends up filed under that family on
  both ends — it is kept as history, never listed or answered.
- **FR-375 — Joining or leaving says first what it means (PAY-7, FAM-2).** `siosia_family_preview`
  / `Backend.familyPreview(invite | null)`: for an invitation, the family, what is still to settle
  between my side and it (it becomes work inside the family and leaves To settle) and the
  contracts my joining ends (my family of one's contract with someone in that family or with a
  provider it already has one with; that family's contract with me as its provider); with null,
  leaving: the contracts that end when I am the last one, and (review) what leaving turns into money
  — the done appointments and completed rides between me and the members who stay, owed between two
  sides once I am out (net, my view, and count). The last member's question has words of its own
  (no "the others keep theirs"). The app asks with those words before it
  joins or leaves; nothing to say — it joins at once. The other side of every contract that ends
  this way (or proposal withdrawn) is told: `contract_closed` with the reason (`joined`,
  `joined_you`, `left`), push and bell, EN and PL.
- **FR-376 — Apply to past appointments asks first (PAY-9).** `siosia_contract_preview(p_id, p_from)`
  / `Backend.contractPreview(id, from)`: how many done appointments since that day would change,
  their total difference and how many of them were already settled (their difference becomes due
  again); the app shows it and asks; nothing to change — it says so without asking. The other side
  is told, as since 2.10.
- **FR-377 — Notifications land on what they are about (CH-15).** A ride's tip (and "paid" / "taken
  back") opens that ride's panel with its receipt, which shows the tip (`./?open=history&ride=<id>`;
  an older app opens History). "Contract applied to N appointments" opens the Family panel on that
  contract (`./?open=family&contract=<id>`), whose card lists what its last application changed:
  each appointment's day, service and cost before → after (`contracts.applied_*`,
  `ContractView.applied`).
- **FR-378 — Inside the family (PAY-10).** The Family scope of the weekly report counts work between
  two people of the family neither as Spent nor as Earned; it shows on a line of its own ("Inside
  the family: 55", with how many items). Me and the per-person lines are unchanged.
- **FR-379 — Kids let go of a request that ends unanswered (SEC-4).** A request declined, withdrawn
  (cancelled before anyone accepted it) or expired detaches its kids at once, whatever path ended it
  (a trigger in SQL); the provider or a candidate no longer sees them. The migration lets go of
  such rows left from before, once.
- **FR-380 — A merged account's own sign-in (FAM-3).** After "Merge another account here", the
  merged account's sign-in (email or Google) no longer loops on "sign in the same way as before":
  the sign-in screen says that this sign-in now belongs to that person's account (`whoami.mergedName`)
  and how to continue there, and offers Sign out on this phone.
- **FR-381 — The weekly report's latest answer wins (APP-2).** Quick taps on ‹ › or Me / Family
  show only the answer to the last question; an older one arriving later is dropped.

## Amendment 2.17 (2026-11-28): one conversation per person

Review of 2026-11-27 (`docs/plans/2026-11-27-review-fix-evolution-plan.md` §1.3, §3.3, §4 phase 2),
the owner's point 3: all chat with one person in one place, events as topics. Part 1 of 2 of the
release: the server and the `Backend` methods; the conversation view comes in part 2. Owner
decisions: (1) the 24 h writing window per event stays, and a General thread with an "about" tag
lets one always write; (2) a General thread only between two members of the same realm who share an
appointment, a completed ride or a contract within the last 12 months, or a family; (3) Messages keeps
its own icon and badge — chat stays out of the bell. Gated by the server's features `conversations`
and `direct` (V89): without them the app behaves as 2.16.

- **FR-382 — The General thread.** Two people have at most one General thread (room `dm:<id>`,
  table `direct_threads`): it belongs to the PERSON, so every phone of a master profile reads and
  writes it, and its messages from any of my phones are mine. It never closes (no 24 h window); the
  rest is as in every room — 500 characters, 30 messages in 10 minutes, read marks, presence (no
  notification for what is on screen), reactions, and one notification per message to every phone of
  the other person (none while driving or looking at it). A link `./?chat=dm:<id>` opens it.
- **FR-383 — Who may start one.** `siosia_direct_room(p_party)` / `Backend.directRoom(party)` gives
  the General thread with that person, made on first use: allowed between two people of the same
  realm (never a test account with a real one) who share an appointment (an accepted one, that ended
  within 12 months or is still to come), a ride completed within 12 months (a driver who was
  replaced, or a ride not yet done, does not count), a contract between one's family and the other
  (active, or ended within 12 months; a proposal does not count), or a family. Anyone else:
  `no_thread` ("You can write to this person once you share an appointment, a completed ride, a
  contract or a family."). A thread once made stays while it is used.
- **FR-384 — About an event.** `Backend.sendMessage(room, text, about)`: a General message may name
  the appointment or ride it is about (`appt:<id>` / `ride:<id>`), one that I and that person are the
  two parties of; anything else is refused (`bad_input`). This is how one answers after an event's
  own thread closed: the message is shown under that event as a later reply. An app before 2.17
  keeps its two-argument call.
- **FR-385 — One conversation.** `siosia_conversation(p_party, p_before, p_limit, p_mark_read, p_focus)` /
  `Backend.conversation(party, {before, limit, markRead, focus})`: every room I share with that person (all
  their phones) as topics — each appointment and each ride with a room, and General — each with what
  its header needs (service or ride, date, a status chip Planned / Now / Done / Cancelled, the
  appointment or ride it opens), whether one may write in it now, its unread count and its messages.
  Paged by time across topics: the newest 50 messages, then "Show earlier" (`more`, `before`);
  the first page lists every open topic even when empty, so one can start writing, and the topic
  I came from (`focus`: the room a chat button or a link named) even when closed and empty — only
  when it is one of the rooms shared; any other room named is ignored. A driver
  replaced on a ride loses that ride's topic; family members do not read each other's chats; a
  person of the other realm is not found. Opening it read (`markRead`) marks every room read and
  stamps my presence in each.
- **FR-386 — The notification.** A message in General reads "Roman" / its first words, like any
  chat; about an event it names the event after the sender ("Roman · Childcare 20 Nov", "Roman ·
  Ride 20 Nov"). Tag and link stay per room (`chat:<room>`, `./?chat=<room>`).
- **FR-387 — Messages.** The Messages list (2.15, same shape) includes General threads: one line per
  person, the last line with its topic (General, or the event a General message is about), the
  unread sum over all their rooms. The Home badge (`unreadChats`) counts General too.
- **Retention, accounts.** General messages are deleted after 12 months, like the rest; a thread
  left empty that long goes. A merged or moved account brings its General threads; two threads with
  the same person become one (the messages join); a thread between the two merged accounts goes.
  Deleting a profile deletes its General threads.

### Amendment 2.17, part 2 (2026-11-28): the conversation view

Plan §4.1, §4.4, §4.6 phases 2 and 3, plus APT-14 and APP-5. Gated by `conversations` (the view and
every chat entry point), `direct` (General, Reply on a closed topic, Message on a person) and the new
`historyPages` (History in pages); without them the app behaves as 2.16 (V89).

- **FR-388 — One conversation, topics.** Every Chat button, every `./?chat=<room>` link or chat
  notification and every person in Messages opens one panel: the conversation with that person,
  scrolled to the topic it came from. One scroll, oldest on top, grouped into topics — each
  appointment and ride shared with them, and General. A topic header reads like an email subject:
  icon, "Childcare · Tue 3 Nov 16:00–19:00" (a ride: its time; General: "General"), a status chip
  (Planned / Now / Done / Cancelled), the unread count, Reply, and an arrow that opens the
  appointment or the ride over the conversation. A finished topic with nothing written in it for a
  day is folded to one line ("Childcare · 3 Nov — 5 messages, 2 photos") and opens on tap. "Show
  earlier" pages back by time. New messages in the rooms one can write in appear live; while the
  conversation is in front every room is marked read and my presence stamped (every 20 s), and the
  app answers the service worker's "is this room in front?" with yes for any of its rooms — no
  notification for what is on screen. The topic header's end time and the folded line's counts come
  with each topic (`endsAt`, `count`, `updates`, `photos`).
- **FR-389 — Writing.** The input carries a topic chip ("Re: Childcare · today 16:00"): the topic I
  came from when it can be written in; when it is closed, General about it; else the open topic
  nearest to now; else General. Tapping it lists the open topics and General. Reply on an open topic
  switches to it; on a closed one it writes into General with the about tag, and the message shows
  under that topic as a later reply ("later, in General"). General is made on first use
  (`directRoom`); where the server does not allow it (`no_thread`), or without `direct`, one line
  says why one cannot write.
- **FR-390 — What happened, inside a topic.** Besides the messages: thin read-only lines —
  requested (with the request's note), accepted, each change proposed / accepted / declined with its
  note ("Moved to Wed 4 Nov, 16:00 “bus is late”"), cancelled (by whom, why), settled ("Settled 16
  Nov", with the comment the other side answered the dobry Pancio with: "“cash, thanks”" — review
  of 2.17, plan §3.3) — from `siosia_conversation` (`events`, both twins); and the session notes and photos of an
  appointment, fetched from its 2.5 feed (`Backend.updates`) when the topic shows. Choice: events on
  the server (their history — past changes — is not in any other answer), notes and photos on the
  client (the feed exists, with its signed photo URLs). A search box filters what is loaded
  (messages, notes, event notes); "Search everything" fetches the older pages first.
- **FR-391 — Entry points.** `store.openChat(room)` everywhere a chat used to open; a room names its
  person (`siosia_chat` answers `party`); a room whose person is gone keeps its 2.15 thread, a gone
  room says so. "Message" on a family member and on an active contract card opens General with them.
- **FR-392 — History in pages (APP-5).** `siosia_timeline_page(p_before, p_limit)` /
  `Backend.timelinePage`: the newest 50 finished appointments and rides together, "Show more" for
  older ones (never split inside one millisecond). A search box over service, person and place;
  "Search everything" loads the rest first. A reload refreshes the pages shown and keeps the older
  ones.
- **FR-393 — Panels stay put (APT-14).** A panel opened over another (the chat or a bell item over an
  appointment) leaves the one beneath mounted but hidden: a draft there survives, and ← shows it as
  it was. A hidden chat or conversation marks nothing read.

## Amendment 2.18 (2026-11-28): rides and the push pipeline

Review of 2026-11-27 (`docs/plans/2026-11-27-review-fix-evolution-plan.md` §2.4, §3.4 first bullets):
findings RIDE-1 … RIDE-6, OPS-2, OPS-3. Part 1 of 2 of the release; the change-proposal fixes (PAY-6 /
APT-2, CH-12, APT-6 … APT-12) come in part 2. The one new screen action, the rider's End ride, is gated
by the server's feature `riderEnd` (V89): without it the app behaves as 2.17. Everything else is
server-side or works with a 2.17 database as it is.

- **FR-394 — A live ride's news reaches the people it affects (RIDE-1).** A push and a bell entry,
  tagged per ride (`ride:<id>`, the newest news of a ride replaces the older), EN/PL:
  - cancelled by the rider → the driver ("Ola cancelled the ride — no need to go there");
  - cancelled by the driver as a no-show → the rider;
  - cancelled by Siosia for any other reason → both (a cancel that comes from the appointment itself
    already tells the driver, `booking_cancelled`);
  - expired with nobody taking it → the rider ("No driver found"); a booking that lapsed while its
    rider was still on another ride → the rider, and its driver;
  - back to searching because the driver gave up → the rider ("can't take your ride … we offer it to
    other drivers"); because the driver's phone was silent for 15 minutes → the rider, and the
    dropped driver ("Ride no longer yours");
  - a booking whose driver was still on another ride at its time → that driver ("Booking no longer
    yours").
  A cancelled, expired or ended ride opens that ride (`./?open=history&ride=<id>`); a ride that is
  searching again or was taken away opens the app. The passenger of an appointment's ride hears a
  failure once, as "No driver found" for the appointment (`appt_ride_failed`) — also when its driver
  ends it as a no-show. A booking that lapsed because its rider was still on another ride says so
  ("Booking lapsed"), never "Nobody took your ride". New kinds:
  `ride_cancelled`, `ride_searching`, `ride_expired`, `ride_taken_away`, `ride_ended`.
- **FR-395 — A ride in progress never holds its rider for good (RIDE-2).** A ride in progress whose
  driver's phone has said nothing for max(3 × the estimated minutes, 60 min) since the trip started
  ends by itself. It ends as **completed** — the trip did start and the fare was agreed when it was
  requested, so the receipt, the driver's earnings, the weekly report and settling up count it like
  any finished ride; no distance or time is recorded, and the receipt says it ended by itself. It is
  dated the moment it became overdue, so a ride stuck in progress since before 2.18 lands in its own
  day and week; both are told (`ride_ended`, the driver in words about their own phone) unless that
  moment is over 24 hours ago. After the same time the rider also sees **End ride** on the ride screen
  (the driver's app may still be open and only Complete forgotten): it asks first, ends the ride the
  same way, says so on the receipt, and tells the driver ("Ola ended the ride"). `siosia_rider_end` /
  `Backend.riderEnd`; errors `not_found`, `illegal_transition`, `too_early` (said in the ride's own
  words: "It is too early to end this ride"). A driver's Complete that lands after the ride already
  ended (rider or system) is no error: the trip closes into its summary.
- **FR-396 — A booking given back is offered again (RIDE-3).** When a driver gives a booking back (or
  deletes their profile), every driver who could take it hears "New booking", as for a new booking —
  but not the driver who gave it back, and never a driver the ride excludes. The rider's "we offer it
  to other drivers again" is now true.
- **FR-397 — Standby can always be stopped (RIDE-5).** While standby is on and the driver is offline,
  the drive screen says new-request notifications are still on and offers **Stop notifications**
  (no need to go online first). Standby that a booked ride switched on (its start puts the driver on
  duty before their app is open) ends when that ride is cancelled, expires or is taken away; standby
  the driver started by going online is theirs and stays — also when a booking of theirs starts while
  it runs. Opening the drive screen with a booked ride's standby on does not put the driver online by
  itself (it shows the row: Stop notifications or Go online); the driver's own standby is resumed as
  before, the row waiting while the location comes.
- **FR-398 — The offer card is never covered (RIDE-4).** The card is drawn over the panels, so a panel
  opened while it is up (a notification, the chat) never hides it or its countdown; a new offer no
  longer closes the open panels (a draft under it is kept). It takes the focus, so VoiceOver reaches
  Accept and Decline.
- **FR-399 — A stopped GPS looks stopped (RIDE-6).** Positions go out with the age of their fix (on the
  sender's own clock, so the two phones' clocks never matter), so a keep-alive that repeats an old fix
  shows on the rider's map as "Last seen n min ago" (no ETA, a grey car) once the fix is older than 2
  minutes. A phone standing still is asked for a fresh fix first, so only a GPS that cannot answer
  looks stopped. The rider's "share my location" choice for a ride stays
  after a reload.
- **Notifications that are too old are not sent (OPS-2).** Each kind has a maximum age — "the driver is
  here" and other on-the-way news 10 minutes, rides to take 15 minutes, a ride's cancel or expiry
  1 hour, chat, reactions and a ride's end 24 hours, the rest 72 hours — and one about a moment that
  has passed (a reminder after the start, a booking's news after its ride time) whatever its age. A
  push-dispatch from before 2.12.3 is given only the kinds it can word, and the per-minute retry no
  longer calls push-dispatch for kinds it leaves waiting. An older one is dropped with
  its reason (`dropped = 'too_old'`), never sent; the bell keeps it as before. The push service is told
  to keep an undelivered message only as long as it is still worth showing.
- **One failure costs one notification (OPS-3).** Between attempts a notification waits longer each time
  (2, 4, 8, 16, 30 minutes); one that fails, or whose lookup fails, costs only itself an attempt; a send
  that hangs is given up after 10 seconds and tried again later; what a run had no time left for goes
  back without costing an attempt.
- **A re-run of the migration never blocks for long.** The file starts with `set lock_timeout = '5s'`
  and ends with `reset lock_timeout`: a statement that cannot get its lock within 5 seconds fails, and
  the SQL editor rolls the whole run back — run it again a moment later.

### Amendment 2.18, part 2 (2026-11-28): "it did not take place" and change proposals

Review of 2026-11-27 (plan §3.4, last two bullets; findings PAY-6, APT-2, APT-3, APT-6 … APT-12, CH-12
in §2.2/§2.3). Owner decision 8: add "it did not take place", agreed by both parties like a change.
New screen parts are gated by the server's features `notHeld` (It did not take place) and `changeId`
(Accept by the proposal's id) (V89); without them the app behaves as part 1.

- **FR-400 — It did not take place (PAY-6, APT-2).** On C3, from the start of an accepted appointment
  (while it runs, or once it is over and done) until 30 days after its end, either party may say **It
  did not take place**, with an optional note — a change proposal of its own kind (`not_held`) that the
  other party accepts (**Yes, it did not take place**) or declines (**It took place**), on C3 or in
  Planned. A pending proposal of the other side is declined by it, as by any counter-proposal. It
  lapses after 7 days, never later than those 30 days. Accepted, the appointment's status is
  **Did not take place**: it is left out of its cost, the weekly report, To settle and the ledger; one
  a dobry Pancio already settled shows what was paid for it as owed back (2.16: it is a correction to
  0), and settling that clears it. Its rides stay exactly as they are — C3 says so; cancel or settle
  them on their own. History lists it (no price), the calendar shows it cancelled, its chat stays, the
  conversation's event line says "Agreed: it did not take place". The other side hears each step
  (`appt_change_proposed` / `_accepted` / `_declined` with `change = not_held`, their own words).
- **FR-401 — A move proposed while it runs lapses at the booked end (APT-2).** A move to a later time
  proposed during the session lapses at the booked end at the latest (then it is done, and a done
  appointment moves only within the past) — never again stuck failing Accept. Re-running the migration
  applies this to such proposals already pending.
- **FR-402 — The passenger hears that a change cancelled their ride (APT-3).** When accepting a change
  cancels an attached ride because its new pickup falls inside the 30-minute lead, its passenger gets
  a notification and a bell entry ("The appointment changed and left too little time for your ride …
  Book it again if you still need it."); its driver, if any, still gets `booking_cancelled`.
- **FR-403 — What became of a proposal is told and kept (CH-12).** A proposal that lapses unanswered
  is told to its proposer (`appt_change_lapsed`: "Your proposal lapsed"); one its proposer withdraws is
  told to the other party (`appt_change_withdrawn`). A proposal that ends because its appointment was
  cancelled tells nothing more (the cancel does). While nothing is pending, C3 shows one line about the
  newest proposal when it lapsed or was withdrawn ("Siosia's proposal to move to Wed 4 Nov · 16:00–19:00
  lapsed"), so an old notification about it opens to a trace of it.
- **FR-404 — Accept answers the proposal on screen (APT-6).** Accept and Decline carry the proposal's id;
  when another one is pending by then the server answers `changed` and C3 says "The proposal changed in
  the meantime — look at it again". The old call without an id still answers the pending one (cached
  apps) — but never "it did not take place", which such an app cannot show: its Accept gets
  `changed`, its Decline works.
- **FR-405 — Two checks that refused too much (APT-7, APT-8).** A change that leaves the start as it is
  skips the 30-days-ahead check (a new place for a series date six weeks out); the appointment's current
  length is always allowed, also when it is off the entry's steps (after a live +15 min change).
- **FR-406 — Windows of an appointment moved into the past (APT-9).** When an accepted move puts an
  appointment wholly in the past, its rating, the kids' ratings, the length correction (a proposed new
  length) and its chat count their 24 hours from that moment, not from its new end.
- **FR-407 — A series expires by its earliest date still asked for (APT-10).** An unanswered series
  expires when the earliest of its dates still requested starts — a first date the client withdrew is
  no deadline.
- **FR-408 — Series rides follow a moved date (APT-11).** A series date moved to another place gets its
  template ride to that place (the end at the series' place goes to the date's place; distance scaled
  as an estimate). A place change that would make a ride start and end in the same place cancels that
  ride with a notice (the card says so beforehand) instead of keeping it booked. "Heading home" ends
  with an accepted move.
- **FR-409 — A series ride not booked is said (APT-12).** When a series ride cannot be booked because
  its passenger already has the most open bookings (12), that date's C3 shows them "Your ride there was
  not booked: you already have 12 bookings open. Cancel one you no longer need — Siosia tries again
  tomorrow." and they get one notification (`appt_ride_skipped`); once booked, the line goes.

## Amendment 2.19 (2026-11-28): one plain chat, and a map you can see while waiting

The owner, after using 2.17: "dividing it via events is too complex, just add date by day to chats
and labels in the chat when event is starting; when there is a set of events, keep it as main one";
and "when the passenger is waiting for the ride, they should be able to minimise and maximise the
panel, now the map is 90% covered".

- **FR-410 — The conversation is one chat (supersedes FR-388's topic headers, folds and topic chip,
  and FR-390's event lines in the conversation).** A person's conversation shows every message of
  every room shared with them in time order, oldest on top. A divider with the date starts each day
  (*Today*, *Yesterday*, *Tue 3 Nov*; the year when it is not this one). Where an appointment or a ride
  started, a small label says what it is and when ("Childcare · 16:00–19:00", "Ride · 15:30"); a tap
  opens it. An event not started yet, or cancelled, has no label; a search shows matching messages
  only. A series — its appointments and the rides attached to them — is labelled once, as its main
  event, at its first started date ("Learning · series · 16:00–17:00"). The server names each topic's
  series (`seriesId`: an appointment's own, a ride's through its appointment); without it (a database
  before 2.19) every date is labelled. Where a message goes is unchanged (FR-389), without the picker:
  the room one came from while open, else the open event nearest to now, else General (about the
  closed event one came from). What happened to an appointment (request note, changes, settled,
  session notes and photos) stays on the appointment itself.
- **FR-411 — The waiting sheet lowers to one line.** While the rider waits (searching, the driver on
  the way, arrived) and on the ride, the handle at the top of the sheet lowers it to one line —
  searching and the time, or the status, arrival time, driver and plate — and the map refits to the
  whole screen; a tap on the line or the handle raises it. A new status raises it by itself. The ride
  form, a receipt and an expired search are unchanged.

## Amendment 2.20 (2026-11-29): the family acts for its side

The owner, after a childcare session booked by someone else in the family: "when I returned earlier
home I was unable to edit the event to make it shorter with other party agreement and ride Toria
home. I should be able to do that from current event, even if its not mine but from family. Also
when returning home from family event I was unable to send notification that I am on my way."

- **FR-412 — A party's family proposes and answers changes for that side (supersedes FR-254's "none
  of the actions" and V60 for change proposals).** Someone in the client's family, or in the
  provider's, may — from the appointment itself — propose a change (a new length, a move, "it did not
  take place"), answer one the other side proposed, and withdraw one their own side proposed. Nothing
  changes until the other side agrees: the client's side answers the provider's side and the other
  way round, never its own. A new proposal replaces one of its own side (no one is told) and declines
  the other side's (its proposer is told). The other party hears who proposed ("Roman proposes a
  change"); the card says whose it is ("Roman's proposal — waiting for Ewa"); To answer counts it for
  the other side's party and family. Someone in both families acts for neither. Rides, kids, ratings,
  cancelling and the series stay the parties' own. The app turns this on only once the database does
  (`familyActs`, V89).
- **FR-413 — Heading home from the family.** Whoever of the client's family goes home may say so
  (FR-240): the provider hears that person's name ("Roman is heading home"), and everyone else on the
  appointment reads who is coming; the sender reads what they told. The provider's family may not.

## Amendment 2.21 (2026-11-29): a ride home for the carer

The same request's other half: "… and ride Toria home".

- **FR-414 — The client's side books the provider's ride home.** On an accepted appointment that is
  not over, the client — or someone in the client's family — may tap *Book a ride home for {name}*:
  the ride back from the appointment's place to where the provider goes (picked), at a chosen time
  (by default at the end), with every rule of a booking (at least the booking lead ahead, one ride
  back per passenger). The provider is the passenger: the ride is hers — she sees its places and fare,
  may remove it, pays the driver as for her own rides and chats with them — and she is told who booked
  it ("Roman added a ride"); the appointment shows "Roman booked this ride for Ewa". Not offered while
  she already has a ride back. The app turns this on only once the database does (`rideFor`, V89).

## Amendment 2.22 (2026-11-29): the driver sees the whole map

Owner: "when going online as a driver I can't minimize the panel with options and rides to view the map".

- **FR-415 — The driver's panel lowers.** Like the rider's (FR-411), the driving screen's panel (D1:
  online / offline, requests, bookings, earnings) and the trip panel (D3) lower to one line with the
  handle — D1: online or offline and the requests nearby; D3: the next step, distance and time — so
  the whole map shows; the line or the handle raises it. The offer card still comes up over it. A trip,
  each new trip step and the summary come back raised; so does the panel when a notice or an error
  shows. App only — no database change.

## Amendment 2.23 (2026-12-02): dobry Pancio clears ride prices; History says when it was paid

Owner, after a 28 Nov settlement netted three rides against the lessons: "the settle was at 280, dobry
pancio needs to cancel the ride prices. history should also confirm when the payment was done."

- **FR-416 — Ride prices are cleared, not netted.** What dobry Pancio settles, asks for (*Ask to pay*)
  and shows as the amount to pay is the services only (their costs and tips, both ways). Open ride
  prices between the two sides are still listed, and a dobry Pancio over their dates clears them: they
  stop being due and nothing is paid for them (the settlement lists them at 0). A period with rides
  only is even. The app turns this on only once the database does (`ridesCleared`, V89).
- **FR-417 — History says when it was paid.** Each finished appointment and ride in History shows
  *Paid 28 Nov* once a dobry Pancio settled it (or the rider marked the ride paid), *To pay* while it
  is still owed, and nothing when there is nothing to pay between the two.

## Amendment 2.24 (2026-12-22): heading home ends the childcare and moves the ride home

Owner: childcare booked till 21:00; at 19:40 the parent says they are home in 20 minutes — "current
event should automatically be modified till 20 (8PM) and scheduled ride back home will adjust to be in
10 minutes after event is finished. No approvals, just notification for both parties."

- **FR-418 — Heading home ends a running childcare.** While a confirmed Childcare appointment (or a
  YOLO event) is running, *I'm heading home* ends it at the expected arrival, rounded up to the next
  5 minutes. The end only moves within the booked time, never past it (and it lasts at least 15
  minutes); a later estimate moves it back, up to the booked end, unless the carer is busy by then. The
  price follows the new length. A ride home booked with it and not yet on its way moves to 10 minutes
  after the new end; it is not cancelled for being soon. No approval: both sides are told. A pending
  length or time proposal is dropped (the other side's is declined). Before the start, after the end,
  and for every other service it stays a notice only.

## Amendment 2.25 (2026-12-22): the driver is free to look around; a later pickup by agreement

Owner: "when there is incoming ride and I am the driver i cant go back to main app screen to go check
other events as I am online driver. this should be possible, even to modify the upcoming ride if other
party accepts. rider should be also able to change pickup time with a slider if he wants later ride, up
to 15 minutes - driver should get this notification and click accept."

- **FR-419 — An online driver, also with a ride, uses the whole app (supersedes the driver's half of
  FR-082 / V1 and the "go offline and leave?" question).** ← from Drive opens S1; Siosia, Planned,
  History, Messages and every panel work. The driver stays online, keeps getting requests, and the rider
  keeps seeing the car. A bar on every other screen says what is going on — *Online*, or the ride's step
  and who it is — and a tap goes back to Drive. A new ride opens Drive once, by itself; after that the
  driver goes where they like. The app still opens on Drive while online or with a ride. A request card
  shows over any screen. When a ride ends without the driver (the rider cancelled, the system ended it)
  while they are elsewhere, a message says so. Only ordering a ride (*Ride*) still needs going offline
  first (asked), and is not open during a ride one drives. A rider's own active ride holds its screen as
  before.
- **FR-420 — A later pickup, asked by the rider.** While a ride has a driver and has not started (booked
  and taken, driver on the way, driver waiting), the rider taps *Change pickup time* and picks 1–15
  minutes later on a slider; the new time is shown while sliding. The driver gets a notification and a
  card on whatever screen they are on: old and new time, **Accept** or **Decline**. Nothing changes until
  Accept; then the ride has the new time (the no-show wait counts from it). The rider is told either way.
  Each ask is up to 15 minutes from the time agreed now. A ride ordered for now has no agreed time: the
  minutes count from the expected arrival shown. A booking nobody took yet changes at once.
- **FR-421 — The driver may ask too**, on the slider from 15 minutes earlier to 15 later (never in the
  past); the rider accepts or declines the same way.
- **FR-422 — One ask at a time per ride.** The asker sees "waiting for {name}" and may take it back; the
  other side may answer with a time of their own (it replaces the ask). An ask ends by itself once its
  time passes, the ride starts, ends, changes driver, or its time changes another way (an appointment
  change, heading home). A new time that would run into another ride or appointment the driver has taken
  is refused. The app turns this on only once the database does (`rideTime`, V89).

## Amendment 2.26 (2026-12-22): late is said, silence is said

Owner: "ok do you see any other improvements points around this functionality?" → "Build 2.26" (points
1, 2, 3, 6 and 7 of the list).

- **FR-423 — A later pickup that makes someone late says so.** When a ride *there* belongs to a confirmed
  appointment and its new time would bring the passenger after the start, the slider and the passenger's
  Accept card say "You'd arrive about {n} min after the start". Only the passenger sees it: a driver never
  learns about the appointment (FR-114). Nothing is forbidden. Once the new time counts (accepted, or at
  once for a booking nobody took), the other person of the appointment is told how late the passenger will
  be — or that they are on time again — unless they are the driver, who agreed to it.
- **FR-424 — The driver says "running late" with one tap.** On the way to a pickup, the driver taps +5,
  +10 or +15 min; the rider gets a notification and sees it on the ride's screen. The agreed time does not
  change and nobody has to accept. Another tap replaces it. It ends by itself when the driver arrives, the
  ride changes driver or its time changes. A driver who said so is given that much longer before the ride
  goes to somebody else for silence.
- **FR-425 — No answer is an answer.** An ask for a new pickup time waits 5 minutes when the pickup is
  within the hour (or the ride is for now), else up to 12 hours and never into the last 30 minutes before
  the pickup. Half-way (after an hour at most) the other side is reminded once. When nobody answered, the
  asker is told that the old time stands.
- **FR-426 — Several asks at once.** With asks on more than one ride, answering or hiding one card shows
  the next; the card says how many more wait.
- **FR-427 — The header fits narrow phones.** On S1's screens the title gives way, the menu button never
  leaves the screen (320 px and up, EN and PL). On the map screens "Keep the screen on" stays inside its
  pill, clear of the bell.
