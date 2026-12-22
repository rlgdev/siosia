-- =============================================================================================
-- Siosia — database schema, server rules and access policies (Supabase / Postgres 15+).
-- v1 rides plus 2.0 service catalog and appointments (siosia-spec-v2.0.md, with its Amendments 2.1:
-- open requests and the car colour, 2.2: the car sets off, 2.3: kids, kid ratings, photos, chat).
--
-- Paste the whole file into Supabase → SQL Editor → Run. It is idempotent: re-running it upgrades
-- functions and policies in place. Then set the invite code (see docs/SETUP.md, step 4):
--     select public.siosia_set_invite_code('YOUR-CODE');
--
-- This is the SQL twin of src/core/engine.ts (the reference implementation used by the in-browser
-- mock backend and the unit tests). Rule changes must be made in both places.
--
-- Guarantees enforced HERE, not in the client (NFR-05, NFR-07, FR-006):
--   * every write goes through a SECURITY DEFINER function that validates the caller and the
--     ride lifecycle (spec §5); tables accept no direct writes from clients;
--   * Accept is an atomic claim (UPDATE … WHERE status = 'requested'); one driver per ride;
--   * the fare is computed and frozen server-side at request time and never changes;
--   * no table has a column for live positions (FR-043): drivers send their coarse position only
--     as an argument of siosia_heartbeat(), used for matching and immediately discarded;
--   * the invite code is stored as a bcrypt hash and checked server-side (FR-007).
-- =============================================================================================

-- 2.18 (V134): a re-run on a live database never queues behind a busy table for long — a statement
-- that cannot get its lock within 5 s fails (the SQL editor then rolls the whole file back: run it
-- again a moment later). Plain SET (not SET LOCAL), so it also works when the file is not run as one
-- transaction; reset at the very end of the file.
set lock_timeout = '5s';

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------

-- Deployment configuration (one row). Readable by clients through siosia_config().
create table if not exists public.app_config (
  id                 smallint primary key default 1 check (id = 1),
  currency           text    not null default 'PLN',
  fare_base          numeric(10,2) not null default 5.00,
  fare_per_km        numeric(10,2) not null default 2.50,
  fare_per_min       numeric(10,2) not null default 0.50,
  fare_minimum       numeric(10,2) not null default 10.00,
  offer_timeout_s    int     not null default 20  check (offer_timeout_s between 5 and 120),
  request_expiry_s   int     not null default 1200 check (request_expiry_s between 30 and 7200),
  no_show_wait_s     int     not null default 300 check (no_show_wait_s between 0 and 3600),
  service_lat        double precision,
  service_lng        double precision,
  service_radius_km  double precision,
  dispatch_radius_km double precision not null default 8,
  max_trip_km        double precision not null default 50,
  timezone           text    not null default 'Europe/Warsaw',
  operator_contact   text    not null default ''
);
-- Upgrades for databases created by an earlier version of this file (idempotent):
-- requests stay open 20 min by default (up to 2 h), and a lapsed card is re-offered after 2 min.
alter table public.app_config alter column request_expiry_s set default 1200;
alter table public.app_config drop constraint if exists app_config_request_expiry_s_check;
alter table public.app_config add constraint app_config_request_expiry_s_check check (request_expiry_s between 30 and 7200);
-- One-time data upgrade from the 3-minute version: a database without offer_retry_s still holds
-- the old default 180, which moves to 20 min. Runs once (the column then exists), so a value an
-- operator chooses later is never overwritten by re-running this file.
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'app_config' and column_name = 'offer_retry_s') then
    update public.app_config set request_expiry_s = 1200 where id = 1 and request_expiry_s = 180;
  end if;
end $$;
alter table public.app_config add column if not exists offer_retry_s int not null default 120;
alter table public.app_config drop constraint if exists app_config_offer_retry_s_check;
alter table public.app_config add constraint app_config_offer_retry_s_check check (offer_retry_s between 0 and 3600);
-- Rides booked in advance (minutes / days): earliest and latest booking, when a claimed booking
-- starts (driver sets off) and when an unclaimed one opens to normal dispatch.
alter table public.app_config add column if not exists booking_min_lead_min int not null default 30;
alter table public.app_config add column if not exists booking_max_days int not null default 30;
alter table public.app_config add column if not exists booking_lead_min int not null default 30;
alter table public.app_config add column if not exists booking_open_min int not null default 20;
alter table public.app_config drop constraint if exists app_config_booking_check;
alter table public.app_config add constraint app_config_booking_check check (
  booking_min_lead_min between 0 and 1440 and booking_max_days between 1 and 365
  and booking_lead_min between 5 and 240 and booking_open_min between 0 and 240);
-- Driver standby in hours (0 = off).
alter table public.app_config add column if not exists driver_standby_h int not null default 4;
alter table public.app_config drop constraint if exists app_config_driver_standby_check;
alter table public.app_config add constraint app_config_driver_standby_check check (driver_standby_h between 0 and 24);
-- Where the notification sender lives (https://<project ref>.supabase.co/functions/v1/push-dispatch;
-- null = notifications not set up) and the site address (also the Web Push contact).
alter table public.app_config add column if not exists push_function_url text;
alter table public.app_config add column if not exists site_url text;
-- 2.18 (OPS-3): the kinds the deployed push-dispatch claims (its last claim's list; null = not known
-- yet), so the per-minute cron never calls it for rows it would leave anyway.
alter table public.app_config add column if not exists push_kinds text[];
-- 2.12 (FR-326, FR-329): how people sign in and become members. auth_mode 'anonymous' = every phone
-- may still start with an anonymous session (the migration window); 'accounts' = only a signed-in
-- account (email code or Google) may use Siosia — anonymous sessions get sign_in_required.
-- email_sign_in = the app offers "Send me a code" (switch it on once the mail sender is set up);
-- google_sign_in = where the app offers "Continue with Google" (once the Google provider is set
-- up). With neither, no phone is asked to sign in. membership_mode 'invite' = the invite code or a
-- #join= link makes a member; 'open' = every signed-in account is a member.
alter table public.app_config add column if not exists email_sign_in boolean not null default false;
alter table public.app_config add column if not exists auth_mode text not null default 'anonymous';
alter table public.app_config drop constraint if exists app_config_auth_mode_check;
alter table public.app_config add constraint app_config_auth_mode_check check (auth_mode in ('anonymous', 'accounts'));
alter table public.app_config add column if not exists google_sign_in text not null default 'off';
alter table public.app_config drop constraint if exists app_config_google_sign_in_check;
alter table public.app_config add constraint app_config_google_sign_in_check
  check (google_sign_in in ('off', 'no_standalone', 'no_ios', 'on'));
alter table public.app_config add column if not exists membership_mode text not null default 'invite';
alter table public.app_config drop constraint if exists app_config_membership_mode_check;
alter table public.app_config add constraint app_config_membership_mode_check check (membership_mode in ('invite', 'open'));
insert into public.app_config (id) values (1) on conflict (id) do nothing;

-- Secrets (one row). No policy → unreadable by clients.
create table if not exists public.app_secrets (
  id               smallint primary key default 1 check (id = 1),
  invite_code_hash text
);
insert into public.app_secrets (id) values (1) on conflict (id) do nothing;
-- Notifications need no hand-entered secrets: the database makes the sender's secret (checked on
-- every call to the Edge Function push-dispatch), and the function creates its Web Push (VAPID) key
-- pair on first run and keeps it here. Only the public key ever leaves (siosia_config).
alter table public.app_secrets add column if not exists push_secret text;
-- 2.7 (V66): the test invite code (bcrypt), for the live smoke tests; null = none.
alter table public.app_secrets add column if not exists test_invite_code_hash text;
alter table public.app_secrets add column if not exists vapid_public text;
alter table public.app_secrets add column if not exists vapid_private text;
update public.app_secrets set push_secret = encode(extensions.gen_random_bytes(24), 'hex') where id = 1 and push_secret is null;

-- Profile = basic info only: nickname (the only personal field, NFR-06) and language.
create table if not exists public.profiles (
  user_id        uuid primary key references auth.users (id) on delete cascade,
  nickname       text not null check (char_length(nickname) between 2 and 20),
  language       text not null default 'en' check (language in ('en', 'pl')),
  created_at     timestamptz not null default now(),
  rider_cancels  int not null default 0,
  driver_cancels int not null default 0,
  late_cancels   int not null default 0,
  deleted        boolean not null default false
);

-- Master profiles (operator decision of 2026-10-11): a shared identity opened by a dedicated link
-- …/#master=<token>. Only the SHA-256 of the token is stored. Every device that opens the link
-- becomes this profile (nickname, icon) in one role: a RIDER profile rides only, every ride at
-- fixed_fare, with default pickup/dropoff; a DRIVER profile drives only, with a preset vehicle.
create table if not exists public.master_profiles (
  id         text primary key check (id ~ '^[a-z0-9-]{2,30}$'),
  token_hash text not null unique,
  nickname   text not null check (char_length(nickname) between 2 and 20),
  icon       text check (icon is null or icon ~ '^[a-z0-9-]{1,40}$'),
  fixed_fare numeric(8,2) check (fixed_fare is null or fixed_fare >= 0),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.master_profiles add column if not exists role text not null default 'rider';
alter table public.master_profiles drop constraint if exists master_profiles_role_check;
alter table public.master_profiles add constraint master_profiles_role_check check (role in ('rider', 'driver'));
alter table public.master_profiles add column if not exists default_pickup jsonb;
alter table public.master_profiles add column if not exists default_dropoff jsonb;
-- Driver profiles: {make, model, colour, seats, plate?}; without a plate each phone adds its own.
alter table public.master_profiles add column if not exists vehicle jsonb;
alter table public.profiles add column if not exists master_id text;
-- 2.12 (FR-328): whether the link still lets a phone in. Closing it leaves the profile switched on —
-- its presets (fixed fare, role, car) and the phones already on it keep working — unlike active =
-- false (which voids those phones' memberships) or a new token (which deletes them).
alter table public.master_profiles add column if not exists joinable boolean not null default true;
-- 2.12 (FR-327): set on an account's profile when it was merged into a signed-in account: the old
-- account is frozen (account_merged) and its phone is sent to sign in. The row keeps its public id.
alter table public.profiles add column if not exists merged_into uuid;

create table if not exists public.vehicles (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  make       text not null check (char_length(make) between 1 and 30),
  model      text not null check (char_length(model) between 1 and 30),
  colour     text not null check (char_length(colour) between 1 and 20),
  plate      text not null check (char_length(plate) between 2 and 12),
  seats      int  not null check (seats between 1 and 6),
  updated_at timestamptz not null default now()
);

-- Driver liveness only — deliberately NO coordinates.
create table if not exists public.driver_status (
  user_id   uuid primary key references auth.users (id) on delete cascade,
  online    boolean not null default false,
  last_seen timestamptz not null default now()
);
-- Standby: until then, new requests are notified to this driver even after their app went quiet
-- (phone locked, app closed). Extended by every heartbeat; explicit offline ends it.
alter table public.driver_status add column if not exists standby_until timestamptz;
-- 2.18 (RIDE-5, V137): the booked ride that switched standby on (its start puts the driver on duty
-- before their app is open); standby ends with that ride when it is cancelled, expires or is taken
-- away. Null once the driver goes online or offline themselves.
alter table public.driver_status add column if not exists standby_ride uuid;

-- Proof that the invite code was entered on a device (FR-007).
create table if not exists public.memberships (
  user_id     uuid not null references auth.users (id) on delete cascade,
  device_id   text not null check (char_length(device_id) between 1 and 80),
  accepted_at timestamptz not null default now(),
  primary key (user_id, device_id)
);
-- Set when the device joined through a master link instead of the invite code: such a membership
-- counts only while that master profile is switched on, and ends when its token changes.
alter table public.memberships add column if not exists via_master text;
-- 2.7 (V66): joined with the TEST invite code — a test account, in the sandbox: it meets only other
-- test accounts, and real members never see it (lists, catalog, open requests, rides).
alter table public.memberships add column if not exists sandbox boolean not null default false;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_master_id_fkey') then
    alter table public.profiles add constraint profiles_master_id_fkey
      foreign key (master_id) references public.master_profiles (id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'memberships_via_master_fkey') then
    alter table public.memberships add constraint memberships_via_master_fkey
      foreign key (via_master) references public.master_profiles (id) on delete cascade;
  end if;
end $$;

-- "Move to the app" codes (iOS Home Screen apps have their own storage): one-time, 30 minutes,
-- stored as a SHA-256 of the normalised code.
create table if not exists public.account_transfers (
  code_hash  text primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- Notifications (Web Push). A device that turned them on keeps its subscription here; events are
-- queued in push_outbox and sent by the Edge Function push-dispatch (VAPID keys live there).
create table if not exists public.push_subscriptions (
  endpoint   text primary key check (char_length(endpoint) between 10 and 1000),
  user_id    uuid not null references auth.users (id) on delete cascade,
  p256dh     text not null check (char_length(p256dh) between 10 and 200),
  auth       text not null check (char_length(auth) between 8 and 100),
  created_at timestamptz not null default now()
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);

create table if not exists public.push_outbox (
  id         bigserial primary key,
  user_id    uuid not null,
  kind       text not null,
  ride_id    uuid,
  params     jsonb not null default '{}',
  lang       text not null default 'en',
  tz         text not null default 'Europe/Warsaw',
  created_at timestamptz not null default now(),
  sent_at    timestamptz,
  attempts   int not null default 0
);
create index if not exists push_outbox_pending_idx on public.push_outbox (id) where sent_at is null;
alter table public.push_outbox add column if not exists claimed_at timestamptz;
-- 2.18 (OPS-2, OPS-3, V133): not claimed again before this (the backoff after each attempt), and why a
-- row was done without being sent ('too_old': past its kind's maximum age, siosia_push_max_age).
alter table public.push_outbox add column if not exists next_attempt_at timestamptz;
alter table public.push_outbox add column if not exists dropped text;

create table if not exists public.invite_failures (
  user_id uuid not null,
  at      timestamptz not null default now()
);
create index if not exists invite_failures_user_idx on public.invite_failures (user_id, at);

-- A ride keeps endpoints, totals, timestamps, fare, statuses — nothing else about location (FR-043).
create table if not exists public.rides (
  id                  uuid primary key default gen_random_uuid(),
  rider_id            uuid not null,
  driver_id           uuid,
  status              text not null default 'requested'
                        check (status in ('requested','accepted','arrived','in_progress','completed','cancelled','expired')),
  pickup_lat          double precision not null check (pickup_lat between -90 and 90),
  pickup_lng          double precision not null check (pickup_lng between -180 and 180),
  pickup_label        text not null default '' check (char_length(pickup_label) <= 120),
  dropoff_lat         double precision not null check (dropoff_lat between -90 and 90),
  dropoff_lng         double precision not null check (dropoff_lng between -180 and 180),
  dropoff_label       text not null default '' check (char_length(dropoff_label) <= 120),
  est_km              numeric(8,1) not null,
  est_min             int not null,
  fare                numeric(10,2) not null,
  currency            text not null,
  fare_is_estimate    boolean not null default false,
  actual_km           numeric(8,1),
  actual_min          numeric(8,1),
  requested_at        timestamptz not null default now(),
  dispatch_started_at timestamptz not null default now(),
  accepted_at         timestamptz,
  arrived_at          timestamptz,
  started_at          timestamptz,
  ended_at            timestamptz,
  cancelled_by        text check (cancelled_by in ('rider','driver','system')),
  cancel_reason       text,
  paid                boolean not null default false,
  collected           boolean not null default false,
  notified_count      int not null default 0,
  redispatch_count    int not null default 0,
  round               int not null default 1,
  excluded            uuid[] not null default '{}'
);
-- Rides booked in advance: status 'scheduled' until they start (see siosia_sweep).
alter table public.rides add column if not exists scheduled_for timestamptz;
alter table public.rides drop constraint if exists rides_status_check;
alter table public.rides add constraint rides_status_check
  check (status in ('scheduled','requested','accepted','arrived','in_progress','completed','cancelled','expired'));
create index if not exists rides_scheduled_idx on public.rides (scheduled_for) where status = 'scheduled';
create index if not exists rides_rider_idx  on public.rides (rider_id, requested_at desc);
create index if not exists rides_driver_idx on public.rides (driver_id, requested_at desc);
create index if not exists rides_open_idx   on public.rides (status) where status in ('requested','accepted','arrived','in_progress');
-- NFR-05: at most one active ride per rider and per driver.
create unique index if not exists rides_one_active_rider  on public.rides (rider_id)  where status in ('requested','accepted','arrived','in_progress');
create unique index if not exists rides_one_active_driver on public.rides (driver_id) where driver_id is not null and status in ('accepted','arrived','in_progress');

create table if not exists public.offers (
  id                 uuid primary key default gen_random_uuid(),
  ride_id            uuid not null references public.rides (id) on delete cascade,
  driver_id          uuid not null,
  round              int  not null,
  status             text not null check (status in ('queued','offered','declined','timed_out','withdrawn','won')),
  created_at         timestamptz not null default clock_timestamp(),
  offered_at         timestamptz,
  decided_at         timestamptz,
  driver_distance_km numeric(6,1) not null,
  unique (ride_id, driver_id, round)
);
create index if not exists offers_driver_open_idx on public.offers (driver_id, created_at) where status in ('queued','offered');
create index if not exists offers_ride_idx on public.offers (ride_id);
-- §6 rule 5: a driver holds at most one offered card at a time.
create unique index if not exists offers_one_offered on public.offers (driver_id) where status = 'offered';

create table if not exists public.ratings (
  ride_id    uuid not null references public.rides (id) on delete cascade,
  from_user  uuid not null,
  to_user    uuid not null,
  stars      int  not null check (stars between 1 and 5),
  comment    text not null default '' check (char_length(comment) <= 140),
  created_at timestamptz not null default now(),
  primary key (ride_id, from_user)
);
create index if not exists ratings_to_idx on public.ratings (to_user, created_at desc);

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.0: service catalog, appointments (single and series), rides as part of a service.
-- Appended to the v1 schema; every statement is idempotent.
-- ---------------------------------------------------------------------------------------------

-- Reminder slots (minutes before the start): 15…10080, at most 4, distinct.
create or replace function public.siosia_valid_slots(s int[])
returns boolean language sql immutable as $$
  select s is not null and cardinality(s) <= 4
     and not exists (select 1 from unnest(s) x where x is null or x not between 15 and 10080)
     and (select count(distinct x) from unnest(s) x) = cardinality(s);
$$;

-- The catalog (deployment configuration, set with siosia_set_services) and the appointment settings.
alter table public.app_config add column if not exists services jsonb;
alter table public.app_config add column if not exists appt_reminder_min int[] not null default '{1440,120}';
alter table public.app_config add column if not exists appt_series_max_days int not null default 91;
alter table public.app_config add column if not exists appt_series_max_count int not null default 12;
-- Open bookings per rider (v1 had a fixed 5; series rides need room).
alter table public.app_config add column if not exists booking_max_open int not null default 12;
-- Where the calendar Edge Function lives (null = Google Calendar only).
alter table public.app_config add column if not exists calendar_function_url text;
alter table public.app_config drop constraint if exists app_config_appointment_check;
alter table public.app_config add constraint app_config_appointment_check check (
  siosia_valid_slots(appt_reminder_min) and appt_series_max_days between 30 and 365
  and appt_series_max_count between 2 and 12 and booking_max_open between 1 and 50);
-- Seeded once; the operator edits it with siosia_set_services (entries are disabled, never deleted).
update public.app_config set services = $json$[
  {"id": "ride", "kind": "ride", "name": {"en": "Ride", "pl": "Przejazd"},
   "description": {"en": "A car now or booked for later", "pl": "Samochód teraz albo na później"},
   "icon": "🚗", "duration": null, "price": null, "needsPlace": true, "enabled": true},
  {"id": "learning", "kind": "time", "name": {"en": "Learning", "pl": "Nauka"},
   "description": {"en": "Lessons and help with homework", "pl": "Lekcje i pomoc w nauce"},
   "icon": "📚", "duration": {"default": 60, "min": 30, "max": 240, "step": 30}, "price": null,
   "needsPlace": true, "enabled": true},
  {"id": "childcare", "kind": "time", "name": {"en": "Childcare", "pl": "Opieka nad dziećmi"},
   "description": {"en": "Someone with the kids", "pl": "Ktoś zostanie z dziećmi"},
   "icon": "🧸", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null,
   "needsPlace": true, "enabled": true}
]$json$::jsonb where id = 1 and services is null;
-- 2.8 (FR-304, V70): the YOLO events, appended once each by id (an operator's edits — enabled: false,
-- another name — are never overwritten; twin of src/core/yolo.ts).
update public.app_config c set services = c.services || coalesce((
  select jsonb_agg(y.e order by y.ord) from jsonb_array_elements($yolo$[{"id": "yolo_halloween", "kind": "time", "section": "yolo", "base": "childcare", "date": "10-31", "when": {"en": "31 Oct", "pl": "31 paź"}, "name": {"en": "Halloween", "pl": "Halloween"}, "description": {"en": "Costumes, pumpkins, trick-or-treat round the block", "pl": "Przebrania, dynie i cukierek albo psikus po sąsiedztwie"}, "icon": "🎃", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_nicholas", "kind": "time", "section": "yolo", "base": "childcare", "date": "12-06", "when": {"en": "6 Dec", "pl": "6 gru"}, "name": {"en": "St Nicholas' Day", "pl": "Mikołajki"}, "description": {"en": "Gifts, a red hat and a visit from the saint", "pl": "Prezenty, czerwona czapka i wizyta Mikołaja"}, "icon": "🎁", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_christmas", "kind": "time", "section": "yolo", "base": "childcare", "date": "12-24", "when": {"en": "24 Dec", "pl": "24 gru"}, "name": {"en": "Christmas", "pl": "Boże Narodzenie"}, "description": {"en": "Baking, decorating the tree, kids busy while you cook", "pl": "Pieczenie, ubieranie choinki, dzieci zajęte, gdy gotujesz"}, "icon": "🎄", "duration": {"default": 240, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_new_year", "kind": "time", "section": "yolo", "base": "childcare", "date": "12-31", "when": {"en": "31 Dec", "pl": "31 gru"}, "name": {"en": "New Year's Eve", "pl": "Sylwester"}, "description": {"en": "You celebrate, the kids watch the fireworks and sleep", "pl": "Ty świętujesz, dzieci oglądają fajerwerki i śpią"}, "icon": "🎆", "duration": {"default": 360, "min": 120, "max": 900, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_winter", "kind": "time", "section": "yolo", "base": "childcare", "date": "01-20", "when": {"en": "Jan–Feb", "pl": "sty–lut"}, "name": {"en": "Winter holidays", "pl": "Ferie zimowe"}, "description": {"en": "Sledging, snowmen and hot cocoa", "pl": "Sanki, bałwany i gorące kakao"}, "icon": "❄️", "duration": {"default": 480, "min": 120, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_date_night", "kind": "time", "section": "yolo", "base": "childcare", "date": "02-14", "when": {"en": "14 Feb", "pl": "14 lut"}, "name": {"en": "Date night", "pl": "Randka we dwoje"}, "description": {"en": "Valentine's or any evening just for the two of you", "pl": "Walentynki albo każdy wieczór tylko dla was"}, "icon": "💝", "duration": {"default": 240, "min": 60, "max": 600, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_carnival", "kind": "time", "section": "yolo", "base": "childcare", "date": "02-10", "when": {"en": "Feb", "pl": "luty"}, "name": {"en": "Carnival party", "pl": "Bal karnawałowy"}, "description": {"en": "Fancy dress, masks and doughnuts", "pl": "Przebrania, maski i pączki"}, "icon": "🎭", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_easter", "kind": "time", "section": "yolo", "base": "childcare", "date": "04-01", "when": {"en": "Spring", "pl": "wiosna"}, "name": {"en": "Easter", "pl": "Wielkanoc"}, "description": {"en": "Painting eggs, the Easter basket, the egg hunt", "pl": "Malowanie pisanek, święconka i szukanie zajączka"}, "icon": "🥚", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_childrens_day", "kind": "time", "section": "yolo", "base": "childcare", "date": "06-01", "when": {"en": "1 Jun", "pl": "1 cze"}, "name": {"en": "Children's Day", "pl": "Dzień Dziecka"}, "description": {"en": "Balloons, games and the kids' own day out", "pl": "Balony, zabawy i dzień tylko dla dzieci"}, "icon": "🎈", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_summer", "kind": "time", "section": "yolo", "base": "childcare", "date": "07-01", "when": {"en": "Jul–Aug", "pl": "lip–sie"}, "name": {"en": "Summer holidays", "pl": "Wakacje"}, "description": {"en": "Lake, park and ice cream days while school is out", "pl": "Jezioro, park i lody, gdy szkoła ma przerwę"}, "icon": "🦜", "duration": {"default": 480, "min": 120, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_back_to_school", "kind": "time", "section": "yolo", "base": "childcare", "date": "09-01", "when": {"en": "1 Sep", "pl": "1 wrz"}, "name": {"en": "Back to school", "pl": "Powrót do szkoły"}, "description": {"en": "School supplies, the first day and the first homework", "pl": "Wyprawka, pierwszy dzień i pierwsze lekcje"}, "icon": "🎒", "duration": {"default": 120, "min": 60, "max": 480, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_birthday", "kind": "time", "section": "yolo", "base": "childcare", "date": null, "when": {"en": "Any time", "pl": "kiedy chcesz"}, "name": {"en": "Birthday party", "pl": "Urodziny"}, "description": {"en": "Cake, candles and a room full of guests", "pl": "Tort, świeczki i pokój pełen gości"}, "icon": "🎂", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_party", "kind": "time", "section": "yolo", "base": "childcare", "date": null, "when": {"en": "Any time", "pl": "kiedy chcesz"}, "name": {"en": "Kids' party", "pl": "Impreza dla dzieci"}, "description": {"en": "Music, dancing and games for a crowd of kids", "pl": "Muzyka, tańce i zabawy dla gromadki dzieci"}, "icon": "🎉", "duration": {"default": 180, "min": 60, "max": 720, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_sleepover", "kind": "time", "section": "yolo", "base": "childcare", "date": null, "when": {"en": "Any time", "pl": "kiedy chcesz"}, "name": {"en": "Sleepover", "pl": "Piżama party"}, "description": {"en": "Pyjamas, a film, stories and lights out", "pl": "Piżamy, film, bajki i gasimy światło"}, "icon": "🌙", "duration": {"default": 720, "min": 240, "max": 1440, "step": 30}, "price": null, "needsPlace": true, "enabled": true}, {"id": "yolo_wedding", "kind": "time", "section": "yolo", "base": "childcare", "date": null, "when": {"en": "Any time", "pl": "kiedy chcesz"}, "name": {"en": "Wedding & family do", "pl": "Wesele i rodzinna uroczystość"}, "description": {"en": "The grown-ups celebrate, the kids are looked after", "pl": "Dorośli świętują, dzieci są pod opieką"}, "icon": "💍", "duration": {"default": 480, "min": 120, "max": 900, "step": 30}, "price": null, "needsPlace": true, "enabled": true}]$yolo$::jsonb) with ordinality as y(e, ord)
   where not exists (select 1 from jsonb_array_elements(c.services) o where o ->> 'id' = y.e ->> 'id')), '[]'::jsonb)
 where c.id = 1 and c.services is not null;

-- Profiles: the services a person offers (catalog ids of kind "time"), their place, and a random
-- public id — the only reference to a person that reaches other users (catalog, requests).
alter table public.profiles add column if not exists offers text[] not null default '{}';
alter table public.profiles add column if not exists home jsonb;
alter table public.profiles add column if not exists public_id text;
alter table public.profiles alter column public_id
  set default translate(encode(extensions.gen_random_bytes(9), 'base64'), '+/', '-_');
update public.profiles set public_id = translate(encode(extensions.gen_random_bytes(9), 'base64'), '+/', '-_')
 where public_id is null;
create unique index if not exists profiles_public_id_idx on public.profiles (public_id);
-- A master profile presets what every phone using it offers (null = by role: none besides rides).
alter table public.master_profiles add column if not exists offers text[];

-- A repeating request (weekly / every 2 weeks): one row; its occurrences are appointments.
create table if not exists public.appointment_series (
  id             uuid primary key default gen_random_uuid(),
  client_id      uuid not null,
  provider_id    uuid not null,
  service_id     text not null,
  rule           text not null check (rule in ('weekly', 'biweekly')),
  first_start    timestamptz not null,
  duration_min   int not null check (duration_min between 15 and 1440),
  count          int not null check (count between 2 and 12),
  until          timestamptz not null,
  place_lat      double precision check (place_lat between -90 and 90),
  place_lng      double precision check (place_lng between -180 and 180),
  place_label    text check (char_length(place_label) <= 120),
  note           text not null default '' check (char_length(note) <= 200),
  price          numeric(10,2),
  currency       text not null,
  status         text not null default 'requested' check (status in ('requested', 'answered', 'cancelled', 'expired')),
  -- Rides that repeat with the series: [{passenger, leg, pickup, dropoff, offsetMin, estKm, estMin, fareIsEstimate}]
  ride_templates jsonb not null default '[]',
  templates_at   timestamptz,
  requested_at   timestamptz not null default now(),
  answered_at    timestamptz
);
-- The templates are always a list (every reader takes its elements; siosia_set_ride_template and
-- siosia_drop_ride_template write it), whatever is written behind the functions.
alter table public.appointment_series drop constraint if exists appointment_series_ride_templates_check;
alter table public.appointment_series add constraint appointment_series_ride_templates_check
  check (jsonb_typeof(ride_templates) = 'array');
create index if not exists appointment_series_client_idx on public.appointment_series (client_id, status);
create index if not exists appointment_series_provider_idx on public.appointment_series (provider_id, status);

-- An appointment keeps both parties, the entry, the time, the place and a note — nothing else about
-- location (FR-105). "In progress" is derived (accepted, start ≤ now < end).
create table if not exists public.appointments (
  id            uuid primary key default gen_random_uuid(),
  client_id     uuid not null,
  provider_id   uuid not null,
  service_id    text not null,
  status        text not null default 'requested'
                  check (status in ('requested', 'accepted', 'declined', 'cancelled', 'expired', 'done', 'not_held')),
  starts_at     timestamptz not null,
  duration_min  int not null check (duration_min between 15 and 1440),
  place_lat     double precision check (place_lat between -90 and 90),
  place_lng     double precision check (place_lng between -180 and 180),
  place_label   text check (char_length(place_label) <= 120),
  note          text not null default '' check (char_length(note) <= 200),
  price         numeric(10,2),
  currency      text not null,
  requested_at  timestamptz not null default now(),
  answered_at   timestamptz,
  ended_at      timestamptz,
  cancelled_by  text check (cancelled_by in ('client', 'provider', 'system')),
  cancel_reason text,
  reminded      int[] not null default '{}',
  series_id     uuid references public.appointment_series (id) on delete cascade,
  seq           int
);
create index if not exists appointments_provider_idx on public.appointments (provider_id, status);
create index if not exists appointments_client_idx on public.appointments (client_id, status);
create index if not exists appointments_open_idx on public.appointments (starts_at) where status in ('requested', 'accepted');
create index if not exists appointments_series_idx on public.appointments (series_id, seq);
-- 2.1 (FR-160): an open request has no provider until a member takes it (siosia_take_request).
alter table public.appointment_series alter column provider_id drop not null;
alter table public.appointments alter column provider_id drop not null;
create index if not exists appointments_open_requests_idx on public.appointments (starts_at)
  where provider_id is null and status = 'requested';

-- A ride may belong to an appointment (leg there / back); at most one live ride per passenger and leg.
alter table public.rides add column if not exists appointment_id uuid references public.appointments (id) on delete set null;
alter table public.rides add column if not exists leg text;
alter table public.rides drop constraint if exists rides_leg_check;
alter table public.rides add constraint rides_leg_check check (leg is null or leg in ('there', 'back'));
alter table public.rides add column if not exists auto_booked boolean not null default false;
-- 2.2: when the driver's car first moved towards a booked pickup (FR-180).
alter table public.rides add column if not exists departed_at timestamptz;
create unique index if not exists rides_appointment_leg on public.rides (appointment_id, rider_id, leg)
  where appointment_id is not null and status not in ('cancelled', 'expired');
create index if not exists rides_appointment_idx on public.rides (appointment_id) where appointment_id is not null;

-- Ratings: of a ride or of an appointment (exactly one), one per direction.
alter table public.ratings add column if not exists appointment_id uuid references public.appointments (id) on delete cascade;
alter table public.ratings drop constraint if exists ratings_pkey;
alter table public.ratings alter column ride_id drop not null;
alter table public.ratings drop constraint if exists ratings_one_target;
alter table public.ratings add constraint ratings_one_target check ((ride_id is null) <> (appointment_id is null));
create unique index if not exists ratings_ride_from_idx on public.ratings (ride_id, from_user) where ride_id is not null;
create unique index if not exists ratings_appointment_from_idx on public.ratings (appointment_id, from_user) where appointment_id is not null;

-- Notifications about an appointment carry its id (tag source).
alter table public.push_outbox add column if not exists appointment_id uuid;

-- 2.1 (FR-170): the car's paint (#rrggbb, lowercase) the car icon is drawn in; null = not chosen.
alter table public.vehicles add column if not exists paint text;
alter table public.vehicles drop constraint if exists vehicles_paint_check;
alter table public.vehicles add constraint vehicles_paint_check check (paint is null or paint ~ '^#[0-9a-f]{6}$');

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.3 (Amendment 2.3): kids, kid ratings, photos, chat. Appended; every statement idempotent.
-- ---------------------------------------------------------------------------------------------

-- A kid's profile (FR-200): the owner's row only; at most 8 per member (siosia_add_kid). The photo
-- is the object's PATH in the bucket 'photos', never a URL (FR-212); the viewer's signed URL is
-- made by the app from it. The year of birth is checked against this year in siosia_valid_kid.
create table if not exists public.kids (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references auth.users (id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 30),
  photo_path text,
  born_year  int check (born_year is null or born_year between 1900 and 2100),
  note       text not null default '' check (char_length(note) <= 200),
  created_at timestamptz not null default now()
);
create index if not exists kids_owner_idx on public.kids (owner_id, created_at);

-- The client's kids attached to an appointment (FR-201); they go with the appointment or the kid.
create table if not exists public.appointment_kids (
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  kid_id         uuid not null references public.kids (id) on delete cascade,
  primary key (appointment_id, kid_id)
);
create index if not exists appointment_kids_kid_idx on public.appointment_kids (kid_id);

-- The provider's rating of an attached kid, once per appointment and kid (FR-203). A table of its
-- own: it never touches the owner's rating in ratings (FR-060).
create table if not exists public.kid_ratings (
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  kid_id         uuid not null references public.kids (id) on delete cascade,
  from_user      uuid not null,
  stars          int  not null check (stars between 1 and 5),
  comment        text not null default '' check (char_length(comment) <= 140),
  created_at     timestamptz not null default now(),
  primary key (appointment_id, kid_id)
);
create index if not exists kid_ratings_kid_idx on public.kid_ratings (kid_id, created_at desc);

-- Chat (FR-220): one room per ride with a driver ('ride:<id>') or accepted appointment
-- ('appt:<id>'). The messages go with their ride / appointment (FR-223, 12-month retention).
create table if not exists public.messages (
  id             uuid primary key default gen_random_uuid(),
  room           text not null,
  ride_id        uuid references public.rides (id) on delete cascade,
  appointment_id uuid references public.appointments (id) on delete cascade,
  sender         uuid not null,
  text           text not null check (char_length(text) between 1 and 500),
  sent_at        timestamptz not null default now(),
  read_at        timestamptz
  -- (2.17: the checks on what a message hangs on are below, rewritten for the General thread)
);
create index if not exists messages_room_idx on public.messages (room, sent_at);
create index if not exists messages_unread_idx on public.messages (room, sender) where read_at is null;

-- 2.17 (FR-382, V121): the General thread of two people ('dm:<id>') — one per pair of PERSONS (the
-- phones of one master profile are one person: a thread stored with one phone is every phone's).
-- a, b are accounts; the pair is unique in either order. Started by siosia_direct_room only between
-- two people who share something (V122); RLS on, no grants (read through the functions).
create table if not exists public.direct_threads (
  id         uuid primary key default gen_random_uuid(),
  a          uuid not null references auth.users (id) on delete cascade,
  b          uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  check (a <> b)
);
create unique index if not exists direct_threads_pair_uq on public.direct_threads (least(a, b), greatest(a, b));
create index if not exists direct_threads_b_idx on public.direct_threads (b);
-- A message hangs on exactly one of a ride, an appointment or a General thread, and its room names
-- it; a General message may carry an "about" tag — the event it answers after that event's own thread
-- closed (FR-384). Rewritten idempotently: the 2.3 checks had no names (messages_check, …1).
alter table public.messages add column if not exists direct_id uuid references public.direct_threads (id) on delete cascade;
alter table public.messages add column if not exists about_appointment uuid references public.appointments (id) on delete set null;
alter table public.messages add column if not exists about_ride uuid references public.rides (id) on delete set null;
-- Review of 2.17: once the three named checks are there (an earlier run of this file), a re-run leaves
-- them — no drop and re-add, which re-checked every message under an exclusive lock held to the end
-- of the release script. A later change to one of them takes a new name.
do $$
declare c record;
begin
  if (select count(*) from pg_constraint
       where conrelid = 'public.messages'::regclass and contype = 'c'
         and conname in ('messages_target_check', 'messages_room_check', 'messages_about_check')) = 3 then
    return;
  end if;
  for c in select conname from pg_constraint
            where conrelid = 'public.messages'::regclass and contype = 'c'
              and (conname in ('messages_target_check', 'messages_room_check', 'messages_about_check')
                   or (pg_get_constraintdef(oid) like '%ride_id%' and pg_get_constraintdef(oid) like '%appointment_id%')) loop
    execute format('alter table public.messages drop constraint %I', c.conname);
  end loop;
  alter table public.messages
    add constraint messages_target_check check (num_nonnulls(ride_id, appointment_id, direct_id) = 1),
    add constraint messages_room_check
      check (room = case when ride_id is not null then 'ride:' || ride_id::text
                         when appointment_id is not null then 'appt:' || appointment_id::text
                         else 'dm:' || direct_id::text end),
    add constraint messages_about_check
      check (num_nonnulls(about_appointment, about_ride) = 0 or (direct_id is not null and num_nonnulls(about_appointment, about_ride) = 1));
end $$;
create index if not exists messages_direct_idx on public.messages (direct_id) where direct_id is not null;
-- Review of 2.17: the foreign keys a deleted ride or appointment follows (retention) — no scan of
-- messages per deleted row.
create index if not exists messages_about_appt_idx on public.messages (about_appointment) where about_appointment is not null;
create index if not exists messages_about_ride_idx on public.messages (about_ride) where about_ride is not null;
create index if not exists messages_ride_idx on public.messages (ride_id) where ride_id is not null;
create index if not exists messages_appt_idx on public.messages (appointment_id) where appointment_id is not null;

-- Chat presence (FR-222, V48, V49): when a party last had a room's thread open and visible. The
-- app marks it on every siosia_chat(room, true) — on opening and every 20 s while visible — and a
-- message is not pushed to someone seen in that room within the last 45 s (siosia_send_message).
create table if not exists public.chat_presence (
  user_id uuid not null references auth.users (id) on delete cascade,
  room    text not null,
  seen_at timestamptz not null default now(),
  primary key (user_id, room)
);

-- The profile photo's object path (FR-210); null = none.
alter table public.profiles add column if not exists photo_path text;
-- 2.9 (V72): when this phone last fetched its state (at most once a minute) — which phone of a
-- master profile is in use.
alter table public.profiles add column if not exists seen_at timestamptz;
-- Photo ownership is ROW-based (V49): the row that holds a path owns it. These make the lookups cheap.
create index if not exists profiles_photo_path_idx on public.profiles (photo_path) where photo_path is not null;
create index if not exists kids_photo_path_idx on public.kids (photo_path) where photo_path is not null;

-- 2.5 (FR-230, FR-234, FR-235): session updates — what the person with the kids tells the parent,
-- and the parent's notes — each about everyone or one kid, with a photo or not. They go with the
-- appointment; a kid removed later leaves its name here (kid_name), not its row.
create table if not exists public.appointment_updates (
  id             uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  author         uuid not null,
  kid_id         uuid references public.kids (id) on delete set null,
  kid_name       text check (kid_name is null or char_length(kid_name) between 1 and 30),
  text           text not null default '' check (char_length(text) <= 500),
  photo_path     text,
  created_at     timestamptz not null default now(),
  check (text <> '' or photo_path is not null)
);
create index if not exists appointment_updates_appt_idx on public.appointment_updates (appointment_id, created_at);
create index if not exists appointment_updates_author_idx on public.appointment_updates (author, created_at desc);
create index if not exists appointment_updates_photo_path_idx on public.appointment_updates (photo_path) where photo_path is not null;

-- 2.12.3 (FR-330–332): reactions — one emoji per person per chat message or session update, from a
-- fixed set (the engine's REACTIONS, src/core/reactions.ts — keep both in step). emoji null = taken
-- back: the row stays, so setting one again never notifies the author a second time (FR-331). The
-- item's deletion takes its reactions (cascade); the person's are re-pointed by an account move or
-- merge and deleted with the profile.
create or replace function public.siosia_reaction_set()
returns text[] language sql immutable as $$
  select array['❤️', '👍', '😂', '😮', '😢', '🙏'];
$$;
create or replace function public.siosia_reaction_ok(p_emoji text)
returns boolean language sql immutable set search_path = public as $$
  select p_emoji is null or p_emoji = any (siosia_reaction_set());
$$;
create table if not exists public.reactions (
  id         uuid primary key default gen_random_uuid(),
  message_id uuid references public.messages (id) on delete cascade,
  update_id  uuid references public.appointment_updates (id) on delete cascade,
  user_id    uuid not null references auth.users (id) on delete cascade,
  emoji      text,
  created_at timestamptz not null default now(),
  set_at     timestamptz not null default now(),
  check ((message_id is null) <> (update_id is null))
);
alter table public.reactions drop constraint if exists reactions_emoji_ok;
alter table public.reactions add constraint reactions_emoji_ok check (public.siosia_reaction_ok(emoji));
create unique index if not exists reactions_message_user_uq on public.reactions (message_id, user_id) where message_id is not null;
create unique index if not exists reactions_update_user_uq on public.reactions (update_id, user_id) where update_id is not null;
drop index if exists public.reactions_user_idx;
create index if not exists reactions_user_created_idx on public.reactions (user_id, created_at desc);
-- 2.5 (FR-240–242): the client's heading-home notice — when they said so and when they expect to be there.
alter table public.appointments add column if not exists coming_at timestamptz;
alter table public.appointments add column if not exists eta_at timestamptz;
-- 2.20 (FR-413): who said so — the client or someone in their family (null = the client).
alter table public.appointments add column if not exists coming_by uuid;
-- 2.24 (FR-418, V155): the length before heading home shortened it (null = never shortened).
alter table public.appointments add column if not exists booked_min int;

-- 2.6 (FR-250–252): a family — the people who share kids and see each other's appointments. A
-- member is in at most one (user_id is the key); at most 6 (siosia_family_answer).
create table if not exists public.families (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now()
);
create table if not exists public.family_members (
  user_id   uuid primary key references auth.users (id) on delete cascade,
  family_id uuid not null references public.families (id) on delete cascade,
  joined_at timestamptz not null default now()
);
create index if not exists family_members_family_idx on public.family_members (family_id, joined_at);
-- An invitation into a family (FR-250): pending for 7 days. Kept after the family went (history),
-- hence no foreign key to families.
create table if not exists public.family_invites (
  id          uuid primary key default gen_random_uuid(),
  family_id   uuid not null,
  from_user   uuid not null,
  to_user     uuid not null,
  status      text not null default 'pending' check (status in ('pending', 'joined', 'declined', 'withdrawn', 'expired')),
  created_at  timestamptz not null default now(),
  answered_at timestamptz
);
create index if not exists family_invites_to_idx on public.family_invites (to_user) where status = 'pending';
create index if not exists family_invites_family_idx on public.family_invites (family_id) where status = 'pending';
-- 2.6 (FR-260–263): rates per hour agreed between a family and a provider: [{serviceId, perHour}].
-- At most one active and one waiting per pair; an ended one stays readable (no foreign key to the
-- family, which may go when everyone left).
create table if not exists public.contracts (
  id            uuid primary key default gen_random_uuid(),
  family_id     uuid not null,
  provider_id   uuid not null,
  version       int  not null default 1,
  status        text not null default 'proposed'
                check (status in ('proposed', 'active', 'declined', 'withdrawn', 'ended', 'replaced')),
  rates         jsonb not null,
  note          text not null default '' check (char_length(note) <= 200),
  currency      text not null,
  proposed_by   uuid not null,
  proposed_side text not null check (proposed_side in ('family', 'provider')),
  created_at    timestamptz not null default now(),
  answered_at   timestamptz,
  ended_at      timestamptz,
  ended_by      uuid
);
create unique index if not exists contracts_active_uq on public.contracts (family_id, provider_id) where status = 'active';
create unique index if not exists contracts_proposed_uq on public.contracts (family_id, provider_id) where status = 'proposed';
create index if not exists contracts_provider_idx on public.contracts (provider_id);
-- 2.6 (FR-262, FR-270–272): the rate per hour the price came from (contract or price list), the
-- contract, the provider's correction of the time, and whether the summary went out.
alter table public.appointments add column if not exists rate numeric(10, 2);
alter table public.appointments add column if not exists contract_id uuid;
alter table public.appointments add column if not exists actual_min int;
alter table public.appointments drop constraint if exists appointments_actual_min_check;
alter table public.appointments add constraint appointments_actual_min_check
  check (actual_min is null or (actual_min between 15 and 1440 and actual_min % 15 = 0));
alter table public.appointments add column if not exists summary_sent boolean not null default false;
-- 2.9 (FR-314, FR-315, V74): a tip after a done appointment (from the client side) and after a
-- completed ride (from the rider) — once each.
alter table public.appointments add column if not exists tip numeric(10, 2);
alter table public.appointments add column if not exists tip_by uuid;
alter table public.appointments add column if not exists tip_at timestamptz;
alter table public.rides add column if not exists tip numeric(10, 2);
alter table public.rides add column if not exists tip_at timestamptz;
-- 2.11 (FR-323, V79): a done appointment or a completed ride paid by a dobry Pancio — when, and which.
alter table public.appointments add column if not exists settled_at timestamptz;
alter table public.appointments add column if not exists settlement_id uuid;
alter table public.rides add column if not exists settled_at timestamptz;
alter table public.rides add column if not exists settlement_id uuid;
-- … and how much it came to then: a later tip, corrected time or contract makes the difference due.
alter table public.appointments add column if not exists settled_amount numeric(10, 2);
-- 2.12.2: the price is the client's custom payment for the occurrence — no contract reprices it.
alter table public.appointments add column if not exists price_custom boolean not null default false;
-- 2.12.2: the one-time pricing of coming appointments still without a price has run (end of file):
-- later re-runs of this file never price an agreed appointment from a later price-list change.
alter table public.app_config add column if not exists prices_backfilled boolean not null default false;
alter table public.rides add column if not exists settled_amount numeric(10, 2);
-- 2.8 (FR-301, V69): personal invite links into Siosia (the token's SHA-256 only), 14 days, once.
create table if not exists public.member_invites (
  token_hash  text primary key,
  from_user   uuid not null references auth.users (id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_by     uuid,
  used_at     timestamptz,
  family_sent boolean not null default false
);
create index if not exists member_invites_from_idx on public.member_invites (from_user);
create index if not exists member_invites_used_idx on public.member_invites (used_by) where used_by is not null;
-- 2.6 (FR-282, V65): the Monday whose weekly_report notifications went out.
alter table public.app_config add column if not exists report_week date;

-- 2.9 (FR-311, V73): every notification a member got (but chat messages), kept for the bell —
-- whether or not their phone has notifications on. 60 days, at most 200 per member.
create table if not exists public.notifications (
  id             bigserial primary key,
  user_id        uuid not null references auth.users (id) on delete cascade,
  kind           text not null,
  params         jsonb not null default '{}',
  ride_id        uuid,
  appointment_id uuid,
  created_at     timestamptz not null default now(),
  read_at        timestamptz
);
create index if not exists notifications_user_idx on public.notifications (user_id, id desc);

-- 2.11 (FR-322–324, V78–V80): reminders to pay ('remind') and dobry Pancios ('settle') from one side
-- to another — sides are keys, "f:<family>" or "p:<master profile, else the user>"; amount is the net
-- as the presser's side saw it (above 0: the other side owed them); with_user is who it went to.
create table if not exists public.settlements (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('remind', 'settle')),
  by_user     uuid references auth.users (id) on delete set null,
  with_user   uuid references auth.users (id) on delete set null,
  from_party  text not null,
  to_party    text not null,
  amount      numeric(10, 2) not null,
  item_count  int not null default 0,
  created_at  timestamptz not null default now(),
  comment     text,
  comment_by  uuid references auth.users (id) on delete set null,
  comment_at  timestamptz
);
create index if not exists settlements_from_idx on public.settlements (from_party, created_at desc);
create index if not exists settlements_to_idx on public.settlements (to_party, created_at desc);
-- 2.16 (FR-366, V107, PAY-1): a dobry Pancio's period — the chosen day (null = everything), the oldest
-- item covered — and the two ways before netting (as the presser's side saw them); a reminder's period.
alter table public.settlements add column if not exists period_to date;
alter table public.settlements add column if not exists period_from date;
alter table public.settlements add column if not exists amount_in numeric(10, 2);
alter table public.settlements add column if not exists amount_out numeric(10, 2);
-- … and what it settled, item by item: the amount settled then, signed as the settlement's amount
-- (above 0: the other side owed the presser's). A remainder settled later is a row of its own, so
-- an item's history stays (its settlement_id column only names the last one). No foreign key to the
-- items: the retention may remove an old appointment or ride, its settled rows stay.
create table if not exists public.settlement_items (
  id             bigserial primary key,
  settlement_id  uuid not null references public.settlements (id) on delete cascade,
  appointment_id uuid,
  ride_id        uuid,
  amount         numeric(10, 2) not null,
  constraint settlement_items_one_item check ((appointment_id is null) <> (ride_id is null))
);
create index if not exists settlement_items_settlement_idx on public.settlement_items (settlement_id);
create index if not exists settlement_items_appt_idx on public.settlement_items (appointment_id) where appointment_id is not null;
create index if not exists settlement_items_ride_idx on public.settlement_items (ride_id) where ride_id is not null;
-- 2.16 (FR-372, PAY-5): when the rider marked a ride paid — they may take it back for 24 h.
alter table public.rides add column if not exists paid_at timestamptz;
-- Review of 2.16 (FR-372): when the rider took "paid" back — once per ride.
alter table public.rides add column if not exists unpaid_at timestamptz;
-- 2.21 (FR-414): booked for its passenger (the provider) by someone of the client's side (null = by the passenger)
alter table public.rides add column if not exists booked_by uuid;
-- 2.25 (FR-420, V157): a new pickup time asked — {id, to, from, by, driver, at}, times in ms; live per siosia_time_live.
alter table public.rides add column if not exists time_ask jsonb;
-- 2.26 (FR-425, V159): the sweep looks only at rides with an ask (which may also hold until, remind).
create index if not exists rides_time_ask_idx on public.rides (id) where time_ask is not null;
-- 2.26 (FR-424, V161): "running late" — {min, at, driver, sched}, times in ms; live per siosia_late_live.
alter table public.rides add column if not exists late_note jsonb;
-- 2.16 (FR-377, CH-15): the last "Apply to past appointments" that changed something — when, from
-- which day, by whom, and each appointment's cost before and after ([{id, before, after}]); its card
-- lists them and the contract_applied notification opens it.
alter table public.contracts add column if not exists applied_at timestamptz;
alter table public.contracts add column if not exists applied_from date;
alter table public.contracts add column if not exists applied_by uuid;
alter table public.contracts add column if not exists applied_items jsonb;

-- 2.14 (FR-334–336, V90): a proposed change of an appointment — a move (start, length, place, the
-- proposer's new pickups [{leg, pickup, estKm, estMin, fareIsEstimate}]) or a new length (minutes)
-- of a live or just-finished one. At most one proposed per appointment; the rest is its history.
-- starts_at / duration_min / place are the appointment as it would be (a length change: its own).
create table if not exists public.appointment_changes (
  id             uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  proposed_by    uuid not null,
  kind           text not null,
  starts_at      timestamptz not null,
  duration_min   int not null,
  place          jsonb,
  minutes        int,
  pickups        jsonb not null default '[]',
  note           text not null default '',
  status         text not null default 'proposed',
  created_at     timestamptz not null default now(),
  answered_at    timestamptz,
  expires_at     timestamptz not null
);
alter table public.appointment_changes drop constraint if exists appointment_changes_kind_check;
alter table public.appointment_changes add constraint appointment_changes_kind_check check (kind in ('move', 'length', 'not_held'));
alter table public.appointment_changes drop constraint if exists appointment_changes_status_check;
alter table public.appointment_changes add constraint appointment_changes_status_check
  check (status in ('proposed', 'accepted', 'declined', 'withdrawn', 'expired', 'replaced'));
alter table public.appointment_changes drop constraint if exists appointment_changes_shape_check;
alter table public.appointment_changes add constraint appointment_changes_shape_check
  check (jsonb_typeof(pickups) = 'array' and char_length(note) <= 200
         and duration_min between 15 and 1440 and (minutes is null or minutes between 15 and 1440));
create unique index if not exists appointment_changes_proposed_uq on public.appointment_changes (appointment_id)
  where status = 'proposed';
create index if not exists appointment_changes_appt_idx on public.appointment_changes (appointment_id, created_at desc);
create index if not exists appointment_changes_by_idx on public.appointment_changes (proposed_by);

-- 2.18 (FR-400, PAY-6): "it did not take place" — a change kind both parties agree to; its appointment
-- becomes not_held (out of costs, reports and To settle; its rides stay as they are). FR-406 (APT-9):
-- when an accepted move put it in the past (its 24 h windows count from then). FR-409 (APT-12): the
-- legs of a series ride its passenger had no room for (told once; the next run tries again).
alter table public.appointments drop constraint if exists appointments_status_check;
alter table public.appointments add constraint appointments_status_check
  check (status in ('requested', 'accepted', 'declined', 'cancelled', 'expired', 'done', 'not_held'));
alter table public.appointments add column if not exists recorded_at timestamptz;
alter table public.appointments add column if not exists rides_skipped text[] not null default '{}';

-- ---------------------------------------------------------------------------------------------
-- Row level security: clients may only READ their own rows; all writes go through functions.
-- ---------------------------------------------------------------------------------------------

alter table public.app_config      enable row level security;
alter table public.app_secrets     enable row level security;
alter table public.profiles        enable row level security;
alter table public.vehicles        enable row level security;
alter table public.driver_status   enable row level security;
alter table public.memberships     enable row level security;
alter table public.invite_failures enable row level security;
alter table public.rides           enable row level security;
alter table public.offers          enable row level security;
alter table public.ratings         enable row level security;
alter table public.master_profiles enable row level security;
alter table public.account_transfers enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.push_outbox enable row level security;
alter table public.appointments enable row level security;
alter table public.appointment_series enable row level security;
alter table public.kids enable row level security;
alter table public.appointment_kids enable row level security;
alter table public.kid_ratings enable row level security;
alter table public.messages enable row level security;
alter table public.chat_presence enable row level security;
alter table public.direct_threads enable row level security; -- 2.17
alter table public.appointment_updates enable row level security;
alter table public.reactions enable row level security; -- 2.12.3
alter table public.families enable row level security;
alter table public.family_members enable row level security;
alter table public.family_invites enable row level security;
alter table public.contracts enable row level security;
alter table public.member_invites enable row level security;
alter table public.notifications enable row level security;
alter table public.settlements enable row level security;
alter table public.settlement_items enable row level security; -- 2.16
alter table public.appointment_changes enable row level security;

-- Explicit grants, so the script also works on projects created with "automatically expose new
-- tables" turned off (recommended).
grant usage on schema public to anon, authenticated;

revoke all on public.app_config, public.app_secrets, public.profiles, public.vehicles, public.driver_status,
              public.memberships, public.invite_failures, public.rides, public.offers, public.ratings,
              public.master_profiles, public.account_transfers, public.push_subscriptions, public.push_outbox,
              public.appointments, public.appointment_series,
              public.kids, public.appointment_kids, public.kid_ratings, public.messages, public.chat_presence,
              public.direct_threads,
              public.appointment_updates, public.reactions,
              public.families, public.family_members, public.family_invites, public.contracts,
              public.member_invites, public.notifications, public.settlements, public.settlement_items,
              public.appointment_changes
  from anon, authenticated;
-- The sender (Edge Function, service role) reads the queue and the subscriptions.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, update, delete on public.push_outbox, public.push_subscriptions to service_role;
    grant select, update on public.app_secrets to service_role;
    grant select on public.app_config to service_role;
  end if;
end $$;
-- No direct table access at all: clients use the functions below, which return only what each
-- party may see (raw tables would expose other users' ids, e.g. rides.driver_id / excluded).

drop policy if exists siosia_config_read  on public.app_config;
drop policy if exists siosia_profile_read on public.profiles;
drop policy if exists siosia_vehicle_read on public.vehicles;
drop policy if exists siosia_status_read  on public.driver_status;
drop policy if exists siosia_member_read  on public.memberships;
drop policy if exists siosia_ride_read    on public.rides;
drop policy if exists siosia_offer_read   on public.offers;
drop policy if exists siosia_rating_read  on public.ratings;
drop policy if exists siosia_appointment_read on public.appointments;
drop policy if exists siosia_series_read on public.appointment_series;
drop policy if exists siosia_kids_read on public.kids;
drop policy if exists siosia_appointment_kids_read on public.appointment_kids;
drop policy if exists siosia_kid_ratings_read on public.kid_ratings;
drop policy if exists siosia_messages_read on public.messages;
drop policy if exists siosia_updates_read on public.appointment_updates;
drop policy if exists siosia_family_members_read on public.family_members;
drop policy if exists siosia_contracts_read on public.contracts;
drop policy if exists siosia_changes_read on public.appointment_changes;

create policy siosia_config_read  on public.app_config    for select to authenticated using (true);
create policy siosia_profile_read on public.profiles      for select to authenticated using (user_id = auth.uid());
create policy siosia_vehicle_read on public.vehicles      for select to authenticated using (user_id = auth.uid());
create policy siosia_status_read  on public.driver_status for select to authenticated using (user_id = auth.uid());
create policy siosia_member_read  on public.memberships   for select to authenticated using (user_id = auth.uid());
create policy siosia_ride_read    on public.rides         for select to authenticated using (rider_id = auth.uid() or driver_id = auth.uid());
create policy siosia_offer_read   on public.offers        for select to authenticated using (driver_id = auth.uid());
create policy siosia_rating_read  on public.ratings       for select to authenticated using (from_user = auth.uid() or to_user = auth.uid());
create policy siosia_appointment_read on public.appointments for select to authenticated using (client_id = auth.uid() or provider_id = auth.uid());
create policy siosia_series_read on public.appointment_series for select to authenticated using (client_id = auth.uid() or provider_id = auth.uid());
-- 2.3: the owner's kids; attachments and messages for the two parties; a kid's ratings for its
-- owner and the rater.
create policy siosia_kids_read on public.kids for select to authenticated using (owner_id = auth.uid());
create policy siosia_appointment_kids_read on public.appointment_kids for select to authenticated
  using (exists (select 1 from public.appointments a where a.id = appointment_id and (a.client_id = auth.uid() or a.provider_id = auth.uid())));
create policy siosia_kid_ratings_read on public.kid_ratings for select to authenticated
  using (from_user = auth.uid() or exists (select 1 from public.kids k where k.id = kid_id and k.owner_id = auth.uid()));
create policy siosia_messages_read on public.messages for select to authenticated
  using (sender = auth.uid()
         or exists (select 1 from public.rides r where r.id = ride_id and (r.rider_id = auth.uid() or r.driver_id = auth.uid()))
         or exists (select 1 from public.appointments a where a.id = appointment_id and (a.client_id = auth.uid() or a.provider_id = auth.uid())));
-- 2.5 (FR-234): a session feed for the two parties of its appointment.
create policy siosia_updates_read on public.appointment_updates for select to authenticated
  using (exists (select 1 from public.appointments a where a.id = appointment_id and (a.client_id = auth.uid() or a.provider_id = auth.uid())));
-- 2.6: my own family row; the contracts I hold as a provider. Everything else through the functions.
create policy siosia_family_members_read on public.family_members for select to authenticated using (user_id = auth.uid());
create policy siosia_contracts_read on public.contracts for select to authenticated using (provider_id = auth.uid());
-- 2.14 (V90): a change proposal for the two parties of its appointment.
create policy siosia_changes_read on public.appointment_changes for select to authenticated
  using (exists (select 1 from public.appointments a where a.id = appointment_id and (a.client_id = auth.uid() or a.provider_id = auth.uid())));

-- ---------------------------------------------------------------------------------------------
-- Pure helpers
-- ---------------------------------------------------------------------------------------------

-- Great-circle distance in km (twin of haversineKm in src/core/geo.ts).
create or replace function public.siosia_km(lat1 float8, lng1 float8, lat2 float8, lng2 float8)
returns float8 language sql immutable as $$
  select 2 * 6371.0088 * asin(least(1, sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2))));
$$;

create or replace function public.siosia_ms(t timestamptz)
returns bigint language sql immutable as $$
  select case when t is null then null else floor(extract(epoch from t) * 1000)::bigint end;
$$;

create or replace function public.siosia_ok(v jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('ok', v);
$$;

create or replace function public.siosia_err(code text) returns jsonb language sql immutable as $$
  select jsonb_build_object('error', code);
$$;

-- 2.26: whether the ride is still the one asked about — its stage, driver and time (twin of timeAskMatches).
create or replace function public.siosia_time_matches(r public.rides)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(r.time_ask is not null
    and r.status in ('scheduled', 'accepted', 'arrived')
    and r.driver_id::text = r.time_ask ->> 'driver'
    and siosia_ms(r.scheduled_for) is not distinct from (r.time_ask ->> 'from')::bigint, false);
$$;

-- 2.25 (V157, V159): whether a ride's time ask still stands (twin of timeAskLive in src/core/rideTime.ts):
-- anything that changed the ride's driver, time or stage ends it, and so does its deadline (an ask from
-- 2.25 has none: it lasts until the asked time).
create or replace function public.siosia_time_live(r public.rides)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(siosia_time_matches(r)
    and (r.time_ask ->> 'to')::bigint > siosia_ms(now())
    and coalesce((r.time_ask ->> 'until')::bigint, (r.time_ask ->> 'to')::bigint) > siosia_ms(now()), false);
$$;

-- 2.26 (FR-425, V159): how long an ask made at p_at waits, and when the other side is reminded — times
-- in ms (twin of askWindow in src/core/rideTime.ts).
create or replace function public.siosia_ask_window(p_at bigint, p_from bigint, p_to bigint, p_status text)
returns jsonb language sql immutable as $$
  select jsonb_build_object('until', u.until, 'remind',
           case when u.until - p_at >= 240000 then p_at + least(3600000, (u.until - p_at) / 2) end)
    from (select case when p_status <> 'scheduled' or p_from is null or p_from - p_at <= 3600000
                      -- least() skips a null p_from (a ride for now)
                      then least(p_to, greatest(p_at + 120000, least(p_at + 300000, p_from)))
                      else least(p_to, p_at + 43200000, p_from - 1800000) end as until) u;
$$;

-- 2.26 (FR-424, V161): the note stands while the same driver is still on the way to the same time.
create or replace function public.siosia_late_live(r public.rides)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(r.late_note is not null and r.status = 'accepted'
    and r.driver_id::text = r.late_note ->> 'driver'
    and siosia_ms(r.scheduled_for) is not distinct from (r.late_note ->> 'sched')::bigint, false);
$$;

-- 2.26: when the pickup is now expected, in ms; null for a ride ordered for now.
create or replace function public.siosia_late_eta(r public.rides)
returns bigint language sql stable security definer set search_path = public as $$
  select case when r.late_note ->> 'sched' is null then null
              else greatest((r.late_note ->> 'sched')::bigint, (r.late_note ->> 'at')::bigint) + (r.late_note ->> 'min')::int * 60000 end;
$$;

-- 2.26: the live note as a party sees it, {} for anyone else (twin of Engine.lateView).
create or replace function public.siosia_late_json(r public.rides, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when coalesce(p_viewer = r.rider_id or p_viewer = r.driver_id, false) and siosia_late_live(r) then
    jsonb_build_object('late', jsonb_build_object('min', r.late_note -> 'min', 'at', r.late_note -> 'at', 'eta', siosia_late_eta(r)))
    else '{}'::jsonb end;
$$;

-- 2.25: the live ask as a party sees it, {} for anyone else (twin of Engine.timeAskView).
create or replace function public.siosia_time_ask_json(r public.rides, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when coalesce(p_viewer = r.rider_id or p_viewer = r.driver_id, false) and siosia_time_live(r) then
    jsonb_build_object('timeAsk', jsonb_build_object(
      'id', r.time_ask -> 'id', 'to', r.time_ask -> 'to', 'from', r.time_ask -> 'from', 'by', r.time_ask -> 'by',
      'mine', r.time_ask ->> 'by' = case when p_viewer = r.rider_id then 'rider' else 'driver' end,
      'at', r.time_ask -> 'at')
      || case when r.time_ask ? 'until' then jsonb_build_object('until', r.time_ask -> 'until') else '{}'::jsonb end)
    else '{}'::jsonb end;
$$;

-- 2.26 (V159): an ask left over from 2.25 that no longer stands ends quietly — it never says "no answer".
update public.rides r set time_ask = null
 where r.time_ask is not null and not (r.time_ask ? 'until') and not public.siosia_time_live(r);

create or replace function public.siosia_norm_code(p text) returns text language sql immutable as $$
  select upper(regexp_replace(coalesce(p, ''), '\s+', '', 'g'));
$$;

-- FR-050: base + per km + per min, rounded to 0.50, never below the minimum (twin of computeFare).
create or replace function public.siosia_fare(p_km numeric, p_min numeric)
returns numeric language sql stable set search_path = public as $$
  select greatest(c.fare_minimum,
                  round((c.fare_base + c.fare_per_km * greatest(p_km, 0) + c.fare_per_min * greatest(p_min, 0)) * 2) / 2)
  from app_config c where c.id = 1;
$$;

-- FR-061: mean of the last 20 ratings, null ("New") with fewer than 3 (twin of summarizeRatings).
create or replace function public.siosia_rating(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  with last20 as (select stars from ratings where to_user = p_user order by created_at desc limit 20),
       total  as (select count(*)::int as n from ratings where to_user = p_user)
  select jsonb_build_object(
    'mean',  case when (select n from total) < 3 then null else round((select avg(stars) from last20)::numeric, 1) end,
    'count', (select n from total));
$$;

-- The role ('rider' / 'driver') of the master profile a user joined, switched on or not.
create or replace function public.siosia_master_role(p_user uuid)
returns text language sql stable security definer set search_path = public as $$
  select m.role from profiles p join master_profiles m on m.id = p.master_id
   where p.user_id = p_user and not p.deleted;
$$;

-- The active master profile a user joined through its link (null row when none).
create or replace function public.siosia_master_of(p_user uuid)
returns public.master_profiles language sql stable security definer set search_path = public as $$
  select m.* from profiles p join master_profiles m on m.id = p.master_id and m.active
   where p.user_id = p_user and not p.deleted;
$$;

-- A person as others see them: nickname, rating, icon and (2.1, V38) the paint of their car —
-- null without one — so a car icon is drawn in it everywhere. Nothing else of the vehicle.
create or replace function public.siosia_party(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'nickname', coalesce((select nickname from profiles where user_id = p_user), 'Deleted user'),
    'rating',   siosia_rating(p_user),
    'icon',     (siosia_master_of(p_user)).icon,
    'paint',    (select v.paint from vehicles v where v.user_id = p_user));
$$;

create or replace function public.siosia_vehicle_json(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('make', make, 'model', model, 'colour', colour, 'plate', plate, 'seats', seats, 'paint', paint)
  from vehicles where user_id = p_user;
$$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.0 helpers: catalog lookups, people as others see them, attached rides, calendar links
-- (SQL functions referenced by the views below, so defined first)
-- ---------------------------------------------------------------------------------------------

-- One catalog entry by id (enabled or not), or null.
create or replace function public.siosia_service(p_id text)
returns jsonb language sql stable security definer set search_path = public as $$
  select e from app_config c, jsonb_array_elements(coalesce(c.services, '[]'::jsonb)) e
   where c.id = 1 and e ->> 'id' = p_id limit 1;
$$;

-- 2.12.2: an entry's price-list price — its own, else its base's while the base is enabled (a YOLO
-- event takes Childcare's); null = none. Only {"perHour": n} or {"fixed": n} with a number counts.
create or replace function public.siosia_list_price(e jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when jsonb_typeof(x.p -> 'perHour') = 'number' or jsonb_typeof(x.p -> 'fixed') = 'number' then x.p end
    from (select case when jsonb_typeof(e -> 'price') = 'object' then e -> 'price'
                      when e ->> 'base' is not null and coalesce((siosia_service(e ->> 'base') ->> 'enabled')::boolean, false)
                        then siosia_service(e ->> 'base') -> 'price' end as p) x;
$$;

-- A catalog entry's name in a language (English, then the id, as fallbacks).
create or replace function public.siosia_service_name(p_id text, p_lang text)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select coalesce(e -> 'name' ->> p_lang, e -> 'name' ->> 'en')
                     from app_config c, jsonb_array_elements(coalesce(c.services, '[]'::jsonb)) e
                    where c.id = 1 and e ->> 'id' = p_id limit 1), p_id);
$$;

-- A person as other users see them in 2.0: nickname, rating, icon, paint (2.1) and the random
-- public id — never the auth user id (FR-143). Nobody (an open request's provider, 2.1) is null.
create or replace function public.siosia_public_party(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when p_user is null then null else siosia_party(p_user)
         || jsonb_build_object('publicId', (select public_id from profiles where user_id = p_user and not deleted)) end;
$$;

-- The catalog entries a person offers: a master profile's preset (null = none besides rides,
-- which come with a vehicle), otherwise the person's own toggles.
create or replace function public.siosia_offers_of(p_user uuid)
returns text[] language sql stable security definer set search_path = public as $$
  select case when p.master_id is not null then coalesce(m.offers, '{}'::text[]) else coalesce(p.offers, '{}'::text[]) end
    from profiles p left join master_profiles m on m.id = p.master_id
   where p.user_id = p_user and not p.deleted;
$$;

-- 2.8 (V70): a person offers an entry when they offer it or the entry it takes after (its base:
-- whoever offers Childcare offers the YOLO events). Twin of Engine.offersService.
create or replace function public.siosia_offers_service(p_user uuid, p_service text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(p_service = any (siosia_offers_of(p_user))
                  or (siosia_service(p_service) ->> 'base') = any (siosia_offers_of(p_user)), false);
$$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.3 helpers: kids and their ratings, photos as a viewer may see them, chat counts
-- (SQL functions referenced by the views below, so defined first)
-- ---------------------------------------------------------------------------------------------

-- This year (UTC, as the engine counts it): a kid's age, and the year-of-birth check.
-- 2.7 (V66): a test account (any membership made with the test invite code), and whether two
-- accounts are in the same realm — both real or both test — and so may find and reach each other.
create or replace function public.siosia_sandbox(p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from memberships where user_id = p_user and sandbox);
$$;

create or replace function public.siosia_same_realm(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select siosia_sandbox(p_a) = siosia_sandbox(p_b);
$$;

-- 2.9 (V72): the phones of one master profile are one person (contracts, family invitations).
create or replace function public.siosia_same_person(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(p_a = p_b or exists (
    select 1 from profiles x join profiles y on y.master_id = x.master_id
     where x.user_id = p_a and y.user_id = p_b and x.master_id is not null and not x.deleted and not y.deleted), false);
$$;

-- 2.17 (V121): a message is the viewer's own — in a ride's or an appointment's room when this account
-- sent it, in a General thread (p_direct) when any phone of the viewer did (the thread is the person's).
create or replace function public.siosia_mine(p_sender uuid, p_viewer uuid, p_direct uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select p_sender = p_viewer or (p_direct is not null and siosia_same_person(p_sender, p_viewer));
$$;

-- 2.6 (FR-250): a person's family (null without one), everyone in it (just the person without one,
-- first joined first), whether two people share one, and who sees an appointment (FR-254).
create or replace function public.siosia_family_of(p_user uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select family_id from family_members where user_id = p_user;
$$;

create or replace function public.siosia_household(p_user uuid)
returns uuid[] language sql stable security definer set search_path = public as $$
  select coalesce((select array_agg(m.user_id order by m.joined_at, m.user_id) from family_members m
                    where m.family_id = (select f.family_id from family_members f where f.user_id = p_user)),
                  array[p_user]);
$$;

create or replace function public.siosia_same_family(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(p_a <> p_b and exists (select 1 from family_members x join family_members y on y.family_id = x.family_id
                                          where x.user_id = p_a and y.user_id = p_b), false);
$$;

create or replace function public.siosia_sees(p_user uuid, a public.appointments)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(a.client_id = p_user or a.provider_id = p_user
                  or siosia_same_family(p_user, a.client_id) or siosia_same_family(p_user, a.provider_id), false);
$$;

-- 2.20 (FR-412, V148): whose side someone is on — the party themselves, or someone in the family of
-- exactly one of the two ('client' / 'provider'); null = neither (or both). Twin of Engine.sideOf.
create or replace function public.siosia_appt_side(a public.appointments, p_user uuid)
returns text language sql stable security definer set search_path = public as $$
  select case when p_user is null then null
              when a.client_id = p_user then 'client'
              when a.provider_id = p_user then 'provider'
              when siosia_same_family(p_user, a.client_id) and not siosia_same_family(p_user, a.provider_id) then 'client'
              when siosia_same_family(p_user, a.provider_id) and not siosia_same_family(p_user, a.client_id) then 'provider'
         end;
$$;

-- 2.6 (FR-270): what a done appointment cost — rate × the time counted (the provider's correction,
-- else the booked duration), or its fixed price; null before it is done.
create or replace function public.siosia_cost_json(a public.appointments)
returns jsonb language sql immutable as $$
  select case when a.status <> 'done' then null else jsonb_build_object(
    'minutes', coalesce(a.actual_min, a.duration_min),
    'rate', a.rate,
    'total', case when a.rate is not null then round(a.rate * coalesce(a.actual_min, a.duration_min) / 60.0, 2) else a.price end,
    'currency', a.currency,
    'source', case when a.contract_id is not null then 'contract' when a.rate is not null then 'catalog'
                   when a.price is not null and a.price_custom then 'custom'
                   when a.price is not null then 'fixed' else 'none' end,
    'corrected', a.actual_min is not null) end;
$$;

-- 2.18 (FR-406, APT-9): where an appointment's 24 h windows (rating, kid rating, length, chat) count
-- from — its end, or the moment an accepted move put it in the past, whichever is later (twin of
-- Engine.windowFrom).
create or replace function public.siosia_appt_window_from(a public.appointments)
returns timestamptz language sql immutable as $$
  select greatest(coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)), coalesce(a.recorded_at, '-infinity'::timestamptz));
$$;

create or replace function public.siosia_year()
returns int language sql stable as $$
  select extract(year from now() at time zone 'UTC')::int;
$$;

-- A kid's rating summary (FR-203): the mean of every rating it got (one decimal), null without any.
create or replace function public.siosia_kid_rating(p_kid uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'mean',  case when count(*) = 0 then null else round(avg(stars)::numeric, 1) end,
    'count', count(*)::int)
  from kid_ratings where kid_id = p_kid;
$$;

-- A photo's path, only for a viewer allowed to see it (FR-212): the app turns it into a signed
-- URL (photo); the path itself never reaches a screen. Nothing otherwise.
create or replace function public.siosia_photo_path_json(p_path text, p_allowed boolean)
returns jsonb language sql immutable as $$
  select case when p_path is not null and coalesce(p_allowed, false) then jsonb_build_object('photoPath', p_path)
              else '{}'::jsonb end;
$$;

-- A kid as its owner sees it (Kid, S2 → My kids): every rating it got, with who gave it, newest first.
create or replace function public.siosia_kid_json(k public.kids)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', k.id, 'name', k.name, 'photo', null, 'bornYear', k.born_year, 'note', k.note,
    'rating', siosia_kid_rating(k.id),
    'ratings', coalesce((select jsonb_agg(jsonb_build_object(
                 'appointmentId', g.appointment_id,
                 'by', coalesce((select nickname from profiles where user_id = g.from_user), 'Deleted user'),
                 'stars', g.stars, 'comment', g.comment, 'at', siosia_ms(g.created_at)) order by g.created_at desc)
               from kid_ratings g where g.kid_id = k.id), '[]'::jsonb))
    || siosia_photo_path_json(k.photo_path, true);
$$;

-- The kids attached to an appointment as its two parties see them (AttachedKid, FR-202): name,
-- photo, age, note, the summary, and the viewer's own rating for this appointment. Never the owner's id.
create or replace function public.siosia_attached_kids_json(p_appt uuid, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', k.id, 'name', k.name, 'photo', null,
             'age', case when k.born_year is null then null else siosia_year() - k.born_year end,
             'note', k.note, 'rating', siosia_kid_rating(k.id),
             'myRating', (select g.stars from kid_ratings g
                           where g.appointment_id = p_appt and g.kid_id = k.id and g.from_user = p_viewer))
           || siosia_photo_path_json(k.photo_path, true)
           order by k.created_at, k.id), '[]'::jsonb)
    from appointment_kids ak join kids k on k.id = ak.kid_id where ak.appointment_id = p_appt;
$$;

-- 2.6 (FR-253): a kid as its owner's family sees it — who added it, and whether that is the viewer.
create or replace function public.siosia_kid_json(k public.kids, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select siosia_kid_json(k) || jsonb_build_object(
    'ownerNickname', coalesce((select p.nickname from profiles p where p.user_id = k.owner_id), 'Deleted user'),
    'mine', k.owner_id = p_viewer);
$$;

-- The attached kids' names, for the provider's notifications ("with Zosia and Kuba").
create or replace function public.siosia_kid_names(p_appt uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(k.name order by k.created_at, k.id), '[]'::jsonb)
    from appointment_kids ak join kids k on k.id = ak.kid_id where ak.appointment_id = p_appt;
$$;

-- The caller's family's kids (2.6, FR-253), each once; null when the list names anyone else's or an
-- unknown one (bad_input).
create or replace function public.siosia_own_kids(p_uid uuid, p_kids uuid[])
returns uuid[] language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from unnest(coalesce(p_kids, '{}'::uuid[])) x
                            where x is null or not exists (select 1 from kids k where k.id = x and k.owner_id = any (siosia_household(p_uid)))) then null
              else coalesce((select array_agg(distinct x) from unnest(coalesce(p_kids, '{}'::uuid[])) x), '{}'::uuid[]) end;
$$;

-- A person as a viewer may see them: siosia_party plus their photo's path when the viewer is
-- allowed to see it (FR-212) — the other party of their ride or appointment, a chat partner.
create or replace function public.siosia_party_for(p_user uuid, p_allowed boolean)
returns jsonb language sql stable security definer set search_path = public as $$
  select siosia_party(p_user)
         || siosia_photo_path_json((select p.photo_path from profiles p where p.user_id = p_user and not p.deleted), p_allowed);
$$;

-- siosia_public_party for a viewer: their photo's path when the viewer is allowed to see it (FR-212).
create or replace function public.siosia_public_party(p_user uuid, p_allowed boolean)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when p_user is null then null else siosia_public_party(p_user)
         || siosia_photo_path_json((select p.photo_path from profiles p where p.user_id = p_user and not p.deleted), p_allowed) end;
$$;

-- Chat (FR-224): the other party's messages in a room the viewer has not read yet.
-- 2.17: in a General thread the viewer's other phones' messages are theirs too (siosia_mine).
create or replace function public.siosia_unread(p_room text, p_viewer uuid)
returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from messages m where m.room = p_room and not siosia_mine(m.sender, p_viewer, m.direct_id) and m.read_at is null;
$$;

-- Unread messages across every room the user is a party to (MyState.unreadChats, the S1 badge);
-- 2.17: the General threads of the person too (siosia_room's rules: same realm, nobody deleted).
create or replace function public.siosia_unread_total(p_user uuid)
returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from messages m
    left join rides r on r.id = m.ride_id
    left join appointments a on a.id = m.appointment_id
    left join direct_threads t on t.id = m.direct_id
   where m.read_at is null and not siosia_mine(m.sender, p_user, m.direct_id)
     and ((r.id is not null and r.driver_id is not null and (r.rider_id = p_user or r.driver_id = p_user))
          or (a.id is not null and (a.client_id = p_user or a.provider_id = p_user))
          -- (review of 2.17: not between two phones of one person, nor for a phone of another realm)
          or (t.id is not null and (siosia_same_person(t.a, p_user) or siosia_same_person(t.b, p_user))
              and siosia_same_realm(t.a, t.b) and siosia_same_realm(t.a, p_user) and not siosia_same_person(t.a, t.b)
              and not exists (select 1 from profiles p where p.user_id in (t.a, t.b) and p.deleted)));
$$;

-- 2.12.3 (FR-330): the reactions on a message or an update as one viewer sees them — per emoji in
-- the fixed order: how many, whether I am one, the others by nickname (first come first).
-- (plpgsql: siosia_nick comes later in this file and is looked up when called, not when created)
create or replace function public.siosia_reactions_json(p_message uuid, p_update uuid, p_viewer uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('emoji', g.emoji, 'count', g.n, 'mine', g.mine, 'names', g.names)
                            order by g.ord), '[]'::jsonb)
    from (select r.emoji, array_position(siosia_reaction_set(), r.emoji) as ord, count(*)::int as n,
                 bool_or(r.user_id = p_viewer) as mine,
                 coalesce(jsonb_agg(siosia_nick(r.user_id) order by r.set_at, r.user_id)
                            filter (where r.user_id is distinct from p_viewer), '[]'::jsonb) as names
            from reactions r
           where r.emoji is not null
             and ((p_message is not null and r.message_id = p_message) or (p_update is not null and r.update_id = p_update))
           group by r.emoji) g);
end $$;

-- ChatMessage as one party sees it (FR-224: readAt tells a sender their message was read).
create or replace function public.siosia_message_json(m public.messages, p_viewer uuid)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object('id', m.id, 'room', m.room, 'mine', siosia_mine(m.sender, p_viewer, m.direct_id), 'text', m.text,
                            'sentAt', siosia_ms(m.sent_at), 'readAt', siosia_ms(m.read_at),
                            'reactions', siosia_reactions_json(m.id, null, p_viewer));
$$;


-- `weeks` weeks after `t`, keeping the wall-clock time in the deployment's time zone (DST-safe).
create or replace function public.siosia_add_weeks(t timestamptz, weeks int, tz text)
returns timestamptz language sql immutable as $$
  select ((t at time zone tz) + make_interval(days => 7 * weeks)) at time zone tz;
$$;

-- 2.14 (FR-340, V95): the rule's own moment of a series date (seq 1 = first_start), whatever an
-- accepted change did to that occurrence.
create or replace function public.siosia_series_slot(s public.appointment_series, p_seq int)
returns timestamptz language sql stable security definer set search_path = public as $$
  select siosia_add_weeks(s.first_start, (coalesce(p_seq, 1) - 1) * case when s.rule = 'biweekly' then 2 else 1 end,
                          coalesce((select timezone from app_config where id = 1), 'Europe/Warsaw'));
$$;

-- How an attached ride stands for its appointment (§7 rule 7); null = not shown (removed by its
-- passenger, or cancelled together with the appointment — 2.14: or by an accepted change, too soon to move).
create or replace function public.siosia_ride_summary(p_status text, p_driver uuid, p_by text, p_reason text)
returns text language sql immutable as $$
  select case
    when p_status = 'cancelled' and (p_by = 'rider' or p_reason in ('appointment_cancelled', 'appointment_changed')) then null
    when p_status = 'scheduled' and p_driver is null then 'pending'
    when p_status = 'requested' then 'pending'
    when p_status in ('scheduled', 'accepted', 'arrived', 'in_progress') then 'confirmed'
    when p_status = 'completed' then 'done'
    else 'failed' end;
$$;

-- Calendar links (NFR-20): the record id plus an HMAC bound to the viewer's public id, keyed with
-- the deployment's push_secret. Only the two parties get the link, inside the app.
create or replace function public.siosia_ics_token(p_id uuid, p_public text)
returns text language sql stable security definer set search_path = public, extensions as $$
  select left(encode(hmac(p_id::text || ':' || coalesce(p_public, ''), s.push_secret, 'sha256'), 'hex'), 32)
    from app_secrets s where s.id = 1;
$$;

-- The viewer's .ics link of an appointment ('a'), series ('s') or ride ('r'); null until the
-- calendar function is deployed (app_config.calendar_function_url).
create or replace function public.siosia_ics_link(p_kind text, p_id uuid, p_viewer uuid)
returns text language sql stable security definer set search_path = public, extensions as $$
  select case when c.calendar_function_url is null or p.public_id is null then null
              else c.calendar_function_url || '?' || p_kind || '=' || p_id::text || '&u=' || p.public_id
                   || '&t=' || siosia_ics_token(p_id, p.public_id) end
    from app_config c left join profiles p on p.user_id = p_viewer and not p.deleted
   where c.id = 1;
$$;

-- The rides attached to an appointment as the viewer may see them (FR-114): the latest per
-- passenger and leg. The other party sees leg, time, status and the driver only — never places.
create or replace function public.siosia_attached_json(p_appt uuid, p_viewer uuid, p_client uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'rideId', x.id, 'leg', x.leg,
             'passenger', case when x.rider_id = p_client then 'client' else 'provider' end,
             'mine', x.rider_id = p_viewer,
             'scheduledFor', siosia_ms(x.scheduled_for),
             'status', siosia_ride_summary(x.status, x.driver_id, x.cancelled_by, x.cancel_reason),
             -- 2.14.2 (FR-346, V97): handed to drivers or being driven — a change leaves it as booked
             'underway', x.status in ('requested', 'accepted', 'arrived', 'in_progress'),
             'driver', case when x.driver_id is null then null else jsonb_build_object(
                         'nickname', coalesce((select nickname from profiles where user_id = x.driver_id), 'Deleted user'),
                         'icon', (siosia_master_of(x.driver_id)).icon) end)
           -- 2.21 (FR-414): booked for its passenger by someone of the client's side — who, and whether me
           || case when x.booked_by is not null then jsonb_build_object(
                'bookedBy', coalesce((select nickname from profiles where user_id = x.booked_by), ''),
                'bookedByMe', x.booked_by = p_viewer) else '{}'::jsonb end
           || case when x.rider_id = p_viewer then jsonb_build_object(
                'pickup',  jsonb_build_object('lat', x.pickup_lat,  'lng', x.pickup_lng,  'label', x.pickup_label),
                'dropoff', jsonb_build_object('lat', x.dropoff_lat, 'lng', x.dropoff_lng, 'label', x.dropoff_label),
                'fare', x.fare, 'currency', x.currency,
                -- 2.15 (FR-350): the passenger's own thread with the driver, from the moment one took it
                'unread', case when x.driver_id is not null then siosia_unread('ride:' || x.id::text, p_viewer) else 0 end,
                -- 2.25 (FR-420): may I ask for another pickup time, and the live ask
                'canAskTime', x.status in ('scheduled', 'accepted', 'arrived'))
                || siosia_time_ask_json(x::public.rides, p_viewer)
                -- 2.26 (FR-423): how long the ride takes — whether a later pickup makes me late
                || jsonb_build_object('estMin', x.est_min)
              else '{}'::jsonb end
           order by x.scheduled_for), '[]'::jsonb)
    from (select distinct on (r.rider_id, r.leg) r.* from rides r
           where r.appointment_id = p_appt
             and siosia_ride_summary(r.status, r.driver_id, r.cancelled_by, r.cancel_reason) is not null
           order by r.rider_id, r.leg, r.requested_at desc) x;
$$;

-- A series as one occurrence's viewer sees it: rule, counts, the dates left out (declined or
-- cancelled — calendar EXDATEs), every start, and the ride templates (places only to their owner).
-- A candidate (2.1: a member who could take the open series) gets neither templates nor a link.
create or replace function public.siosia_series_json(p_series uuid, p_seq int, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', s.id, 'rule', s.rule, 'seq', p_seq, 'count', s.count, 'until', siosia_ms(s.until), 'status', s.status,
    'remaining', (select count(*) from appointments a
                   where a.series_id = s.id and a.status in ('requested', 'accepted') and a.starts_at > now()),
    'declined', coalesce((select jsonb_agg(siosia_ms(a.starts_at) order by a.starts_at) from appointments a
                           where a.series_id = s.id and a.status = 'declined'), '[]'::jsonb),
    -- 2.14 (FR-340, V95): the dates left out at their rule slot (a moved date may have been cancelled)…
    'gaps', coalesce((select jsonb_agg(siosia_ms(siosia_series_slot(s, a.seq)) order by a.seq) from appointments a
                       where a.series_id = s.id and a.status in ('declined', 'cancelled')), '[]'::jsonb),
    -- …the rule's start and length, and the dates an accepted change moved: {orig: slot, start, end, place}.
    'first', siosia_ms(s.first_start), 'durationMin', s.duration_min,
    'place', case when s.place_lat is null then null
                  else jsonb_build_object('lat', s.place_lat, 'lng', s.place_lng, 'label', s.place_label) end,
    'moved', coalesce((select jsonb_agg(jsonb_build_object(
                         'orig', siosia_ms(x.slot), 'start', siosia_ms(a.starts_at),
                         'end', siosia_ms(a.starts_at + make_interval(mins => a.duration_min)),
                         'place', case when a.place_lat is null then null
                                       else jsonb_build_object('lat', a.place_lat, 'lng', a.place_lng, 'label', a.place_label) end)
                       order by a.seq)
                         from appointments a cross join lateral (select siosia_series_slot(s, a.seq) as slot) x
                        where a.series_id = s.id and a.status not in ('declined', 'cancelled')
                          and (a.starts_at <> x.slot or a.duration_min <> s.duration_min
                               or (a.place_lat, a.place_lng, a.place_label) is distinct from (s.place_lat, s.place_lng, s.place_label))),
                      '[]'::jsonb),
    'starts', coalesce((select jsonb_agg(siosia_ms(a.starts_at) order by a.seq) from appointments a
                         where a.series_id = s.id), '[]'::jsonb),
    'rideTemplates', coalesce((select jsonb_agg(
        case when t ->> 'passenger' = case when s.client_id = p_viewer then 'client' else 'provider' end
             then t || jsonb_build_object('mine', true)
             else jsonb_build_object('passenger', t ->> 'passenger', 'leg', t ->> 'leg', 'offsetMin', t -> 'offsetMin',
                                     'mine', false) end)
        -- only a list is read as one (as in siosia_materialize_templates): a non-list is no templates
        from jsonb_array_elements(case when v.party and jsonb_typeof(s.ride_templates) = 'array'
                                       then s.ride_templates else '[]'::jsonb end) t), '[]'::jsonb),
    'ics', case when v.party then siosia_ics_link('s', s.id, p_viewer) end)
  from appointment_series s
  cross join lateral (select coalesce(p_viewer = s.client_id or p_viewer = s.provider_id, false) as party) v
  where s.id = p_series;
$$;

-- AppointmentView (§12) for one of its two parties, or (2.1, V34) for a candidate — a member who
-- could take the open request: what is asked, when, where and by whom, never rides, reminders,
-- ratings, calendar links or anyone's user id. An open request has no provider (null).
-- 2.6 (FR-254): role 'family' — a member of the family of one of the parties: what that member sees
-- (kids, ride lines as a non-passenger, the feed, the notice, the cost), no actions, no calendar link.
-- 2.5 (FR-230, V54): the session feed takes posts from 30 min before the start until 7 days after
-- the end, on an accepted or done appointment.
create or replace function public.siosia_feed_open(a public.appointments)
returns boolean language sql stable as $$
  select a.status in ('accepted', 'done')
     and now() >= a.starts_at - interval '30 minutes'
     and now() <= coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)) + interval '7 days';
$$;

-- 2.14: an appointment's place as the API writes it (null = none).
create or replace function public.siosia_appt_place(a public.appointments)
returns jsonb language sql immutable as $$
  select case when a.place_lat is null then null
              else jsonb_build_object('lat', a.place_lat, 'lng', a.place_lng, 'label', a.place_label) end;
$$;

-- 2.14 (FR-339, V93): the pending change as one of the two parties sees it (ChangeView), null when
-- there is none. What each ride would do is the outcome at now, by the rules of acceptance — best
-- effort: a ride whose new places would not pass shows as kept, one already on its way as underway
-- (2.14.2, FR-346), and the view never fails.
create or replace function public.siosia_change_json(a public.appointments, p_viewer uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare ch appointment_changes; v_eff jsonb; v_len int; v_start timestamptz; v_rides jsonb := '[]'::jsonb; e jsonb;
        v_side text := siosia_appt_side(a, p_viewer); v_their text;
begin
  -- 2.20 (FR-412, V148): the two sides — each party and their family
  if v_side is null then return null; end if;
  select * into ch from appointment_changes where appointment_id = a.id and status = 'proposed';
  if ch.id is null then return null; end if;
  v_their := siosia_appt_side(a, ch.proposed_by);
  begin
    v_eff := siosia_change_effects(a, ch, false);
    if jsonb_typeof(v_eff) <> 'array' then v_eff := '[]'::jsonb; end if;
  exception when others then
    v_eff := '[]'::jsonb;
  end;
  for e in select value from jsonb_array_elements(v_eff) loop
    v_rides := v_rides || jsonb_build_array(jsonb_build_object(
      'rideId', e ->> 'rideId', 'leg', e ->> 'leg',
      'passenger', case when (e ->> 'rider')::uuid = a.client_id then 'client' else 'provider' end,
      'mine', (e ->> 'rider')::uuid = p_viewer,
      'from', siosia_ms((e ->> 'from')::timestamptz), 'to', siosia_ms((e ->> 'to')::timestamptz),
      'effect', e ->> 'effect')
      -- 2.18 (FR-408, APT-11): cancelled because it would start and end in the same place
      || case when (e ->> 'zero')::boolean then '{"zero": true}'::jsonb else '{}'::jsonb end
      -- FR-114: the new places and fare to the passenger only, when they change
      || case when (e ->> 'rider')::uuid = p_viewer and (e ->> 'moved')::boolean
              then jsonb_build_object('pickup', e -> 'pickup', 'dropoff', e -> 'dropoff', 'fare', (e ->> 'fare')::numeric)
              else '{}'::jsonb end);
  end loop;
  v_len := case when ch.kind = 'length' then ch.minutes else ch.duration_min end;
  v_start := case when ch.kind = 'length' then a.starts_at else ch.starts_at end;
  return jsonb_build_object(
    'id', ch.id, 'kind', ch.kind,
    'by', coalesce(v_their, case when ch.proposed_by = a.client_id then 'client' else 'provider' end),
    -- 2.20: my side proposed it (one who has left the family since is on neither side)
    'mine', coalesce(v_their = v_side, false),
    -- as the Engine's changeTarget: a done one keeps its booked length; the end counts the new one
    'startsAt', siosia_ms(v_start),
    'durationMin', case when ch.kind = 'length' then (case when a.status = 'done' then a.duration_min else ch.minutes end)
                        else ch.duration_min end,
    'endsAt', siosia_ms(v_start + make_interval(mins => v_len)),
    'place', ch.place,
    'minutes', case when ch.kind = 'length' and a.status = 'done' then ch.minutes end,
    -- 2.18 (FR-400): "did not take place" costs nothing
    'price', case when ch.kind = 'not_held' then 0 when a.rate is not null then round(a.rate * v_len / 60.0, 2) else a.price end,
    'note', ch.note, 'createdAt', siosia_ms(ch.created_at), 'expiresAt', siosia_ms(ch.expires_at),
    'rides', v_rides)
    -- 2.20 (FR-412): who proposed it, when that was not me
    || case when ch.proposed_by is distinct from p_viewer then jsonb_build_object('proposer', siosia_nick(ch.proposed_by))
            else '{}'::jsonb end;
end $$;

-- 2.16 (FR-369, V111): an item's payment mark — {"pay": {due, settledAt}} while it is still to pay
-- (settledAt: an earlier dobry Pancio, a remainder is due) or once a dobry Pancio settled it; {} when
-- neither (one side, nothing settled). plpgsql: the owing rules are defined further down this file.
create or replace function public.siosia_pay_json(p_owing boolean, p_settled timestamptz)
returns jsonb language plpgsql immutable as $$
begin
  if p_owing then return jsonb_build_object('pay', jsonb_build_object('due', true, 'settledAt', siosia_ms(p_settled))); end if;
  if p_settled is not null then return jsonb_build_object('pay', jsonb_build_object('due', false, 'settledAt', siosia_ms(p_settled))); end if;
  return '{}'::jsonb;
end $$;

create or replace function public.siosia_appt_pay(a public.appointments)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  -- 2.18 (FR-400): one that did not take place after a dobry Pancio: what it settled is owed back
  if a.status not in ('done', 'not_held') then return '{}'::jsonb; end if;
  return siosia_pay_json(siosia_appt_owing(a), a.settled_at);
end $$;

create or replace function public.siosia_ride_pay(r public.rides)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if r.status <> 'completed' then return '{}'::jsonb; end if;
  return siosia_pay_json(siosia_ride_owing(r), r.settled_at);
end $$;

-- 2.18: what an appointment says beyond 2.17 (twin of Engine.apptView): FR-403 (CH-12) the newest
-- proposal when it lapsed or was withdrawn and nothing is pending (the two parties; never on a
-- cancelled one), FR-406 (APT-9) when a move put it in the past, FR-409 (APT-12) my series ride legs
-- not booked for want of room (the passenger only, while it is accepted).
create or replace function public.siosia_appt_extra_json(a public.appointments, p_viewer uuid, p_party boolean, p_sees boolean)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v jsonb := '{}'::jsonb; ch appointment_changes; v_role text; v_legs jsonb; v_side text := siosia_appt_side(a, p_viewer);
begin
  -- 2.20 (FR-412): the trace for the two sides, as the pending change
  if v_side is not null and a.status in ('accepted', 'done', 'not_held')
     and not exists (select 1 from appointment_changes x where x.appointment_id = a.id and x.status = 'proposed') then
    select * into ch from appointment_changes x where x.appointment_id = a.id
     order by coalesce(x.answered_at, x.created_at) desc, x.created_at desc limit 1;
    if ch.id is not null and ch.status in ('expired', 'withdrawn') then
      v := v || jsonb_build_object('changeTrace', jsonb_build_object(
        'id', ch.id, 'kind', ch.kind, 'status', ch.status,
        'by', coalesce(siosia_appt_side(a, ch.proposed_by), case when ch.proposed_by = a.client_id then 'client' else 'provider' end),
        'mine', coalesce(siosia_appt_side(a, ch.proposed_by) = v_side, false),
        'startsAt', siosia_ms(ch.starts_at), 'durationMin', ch.duration_min, 'minutes', ch.minutes,
        'at', siosia_ms(coalesce(ch.answered_at, ch.created_at))));
    end if;
  end if;
  if p_sees and a.recorded_at is not null then v := v || jsonb_build_object('recordedAt', siosia_ms(a.recorded_at)); end if;
  if p_party and a.status = 'accepted' and a.series_id is not null and cardinality(a.rides_skipped) > 0 then
    v_role := case when a.client_id = p_viewer then 'client' else 'provider' end;
    select coalesce(jsonb_agg(l order by array_position(a.rides_skipped, l)), '[]'::jsonb) into v_legs
      from unnest(a.rides_skipped) l
     where exists (select 1 from appointment_series s
                     cross join lateral jsonb_array_elements(case when jsonb_typeof(s.ride_templates) = 'array'
                                                                  then s.ride_templates else '[]'::jsonb end) t
                    where s.id = a.series_id and t.value ->> 'passenger' = v_role and t.value ->> 'leg' = l);
    if jsonb_array_length(v_legs) > 0 then v := v || jsonb_build_object('ridesSkipped', v_legs); end if;
  end if;
  return v;
end $$;

create or replace function public.siosia_appointment_json(a public.appointments, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', a.id, 'status', a.status,
    'role', v.role,
    'open', a.provider_id is null and a.status = 'requested',
    'serviceId', a.service_id,
    'service', (select case when e is null then null else jsonb_build_object('name', e -> 'name', 'icon', e ->> 'icon') end
                  from (select siosia_service(a.service_id) e) q),
    'startsAt', siosia_ms(a.starts_at), 'durationMin', a.duration_min,
    'endsAt', siosia_ms(a.starts_at + make_interval(mins => a.duration_min)),
    'place', case when a.place_lat is null then null
                  else jsonb_build_object('lat', a.place_lat, 'lng', a.place_lng, 'label', a.place_label) end,
    'note', a.note, 'price', a.price, 'currency', a.currency,
    -- 2.3 (FR-212): the two parties see each other's photo; a candidate is no party yet.
    'client', siosia_public_party(a.client_id, v.sees), 'provider', siosia_public_party(a.provider_id, v.sees),
    'requestedAt', siosia_ms(a.requested_at), 'answeredAt', siosia_ms(a.answered_at), 'endedAt', siosia_ms(a.ended_at),
    'cancelledBy', a.cancelled_by, 'cancelReason', a.cancel_reason,
    'rides', case when v.sees then siosia_attached_json(a.id, p_viewer, a.client_id) else '[]'::jsonb end,
    'reminders', case when v.sees then to_jsonb(a.reminded) else '[]'::jsonb end,
    'myRating', case when v.party then (select g.stars from ratings g where g.appointment_id = a.id and g.from_user = p_viewer) end,
    'series', case when a.series_id is null then null else siosia_series_json(a.series_id, a.seq, p_viewer) end,
    'calendar', jsonb_build_object('google', null, 'ics', case when v.party then siosia_ics_link('a', a.id, p_viewer) end),
    -- 2.3 (FR-202): the kids' cards for the two parties; a candidate sees how many ("2 kids").
    'kids', case when v.sees then siosia_attached_kids_json(a.id, p_viewer) else '[]'::jsonb end,
    'kidCount', (select count(*)::int from appointment_kids ak where ak.appointment_id = a.id),
    -- 2.3 (FR-221): unread messages in this appointment's room.
    'unread', case when v.party then siosia_unread('appt:' || a.id::text, p_viewer) else 0 end,
    -- 2.5 (FR-230–234, FR-241): the session feed's size and state and the heading-home notice —
    -- the two parties only; a candidate learns nothing of them (V54).
    'updateCount', case when v.sees then (select count(*)::int from appointment_updates u where u.appointment_id = a.id) else 0 end,
    'feedOpen', v.sees and siosia_feed_open(a),
    'coming', case when v.sees and a.coming_at is not null and a.status in ('accepted', 'done')
                    and now() <= a.starts_at + make_interval(mins => a.duration_min) + interval '2 hours'
                   then jsonb_build_object('at', siosia_ms(a.coming_at), 'etaAt', siosia_ms(a.eta_at),
                                           -- 2.20 (FR-413): who is heading home, and whether it was me
                                           'by', coalesce((select p.nickname from profiles p
                                                            where p.user_id = coalesce(a.coming_by, a.client_id)), ''),
                                           'mine', coalesce(a.coming_by, a.client_id) = p_viewer) end,
    -- 2.6 (FR-262, FR-270–272): where the price came from and, once done, what it cost.
    'rate', a.rate,
    'contractId', case when v.sees then a.contract_id end,
    -- 2.12.2: the price is the client's custom payment.
    'customPrice', a.price_custom,
    'actualMin', a.actual_min,
    -- 2.24 (V155): the booked length while heading home has shortened it
    'bookedMin', case when v.sees then a.booked_min end,
    'cost', case when v.sees then siosia_cost_json(a) end,
    -- 2.9 (FR-314): the tip — the parties and their families see it.
    'tip', case when v.sees and a.tip is not null then jsonb_build_object(
             'amount', a.tip, 'by', coalesce((select p.nickname from profiles p where p.user_id = a.tip_by), ''),
             'at', siosia_ms(coalesce(a.tip_at, a.ended_at, a.starts_at)),
             -- 2.14.2: the viewer gave it (a family member may tip for the client)
             'mine', coalesce(a.tip_by = p_viewer, false)) end,
    'family', case when v.role = 'family' then jsonb_build_object(
                'side', case when siosia_same_family(p_viewer, a.client_id) then 'client' else 'provider' end,
                'member', coalesce((select p.nickname from profiles p
                                     where p.user_id = case when siosia_same_family(p_viewer, a.client_id) then a.client_id else a.provider_id end), ''))
                       -- 2.20 (FR-412): in both families — acts for neither side
                       || case when siosia_appt_side(a, p_viewer) is null then '{"both": true}'::jsonb else '{}'::jsonb end end,
    -- 2.14 (FR-339, V93): the pending change proposal — 2.20 (FR-412): the two sides (null for neither).
    'change', case when v.sees then siosia_change_json(a, p_viewer) end)
    -- 2.16 (FR-369): to pay / settled on — the parties and their families
    || case when v.sees then siosia_appt_pay(a) else '{}'::jsonb end
    -- 2.18 (FR-403, FR-406, FR-409): the trace of a lapsed / withdrawn proposal, recordedAt, ridesSkipped
    || siosia_appt_extra_json(a, p_viewer, v.party, v.sees)
  from (select r.role, r.role in ('client', 'provider') as party, r.role <> 'candidate' as sees
          from (select case when a.client_id = p_viewer then 'client' when a.provider_id = p_viewer then 'provider'
                            when siosia_sees(p_viewer, a) then 'family' else 'candidate' end as role) r) v;
$$;

-- 2.1 (FR-161, V34): the open requests of other members a user could take — requested, nobody's
-- yet, not started — soonest first, a series once (its earliest open date); none without a profile.
create or replace function public.siosia_open_rows(p_user uuid)
returns setof public.appointments language sql stable security definer set search_path = public as $$
  select o.* from (select distinct on (coalesce(a.series_id, a.id)) a.* from appointments a
                    where a.provider_id is null and a.status = 'requested' and a.starts_at > now()
                      and a.client_id <> p_user and not siosia_same_family(p_user, a.client_id)
                      and siosia_same_realm(p_user, a.client_id)
                      and exists (select 1 from profiles p where p.user_id = p_user and not p.deleted)
                    order by coalesce(a.series_id, a.id), a.starts_at) o
   order by o.starts_at, o.id;
$$;

-- The same as the candidate sees them (P1 "You could help").
create or replace function public.siosia_open_requests(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(siosia_appointment_json(o, p_user) order by o.starts_at, o.id), '[]'::jsonb)
    from siosia_open_rows(p_user) o;
$$;

create or replace function public.siosia_profile_json(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'userId', user_id, 'nickname', nickname, 'language', language,
    'riderCancels', rider_cancels, 'driverCancels', driver_cancels, 'lateCancels', late_cancels,
    'rating', siosia_rating(user_id),
    'masterId', master_id,
    'masterRole', siosia_master_role(p_user),
    'icon', (siosia_master_of(p_user)).icon,
    'fixedFare', case when (siosia_master_of(p_user)).role = 'rider' then (siosia_master_of(p_user)).fixed_fare end,
    'defaultPickup', case when (siosia_master_of(p_user)).role = 'rider' then (siosia_master_of(p_user)).default_pickup end,
    'defaultDropoff', case when (siosia_master_of(p_user)).role = 'rider' then (siosia_master_of(p_user)).default_dropoff end,
    'masterVehicle', case when (siosia_master_of(p_user)).role = 'driver' then (siosia_master_of(p_user)).vehicle end,
    -- 2.0: the public id (what others see), the services offered, My place (a rider master's
    -- default pickup unless this phone saved its own).
    'publicId', public_id,
    'offers', to_jsonb(siosia_offers_of(p_user)),
    'offersPreset', master_id is not null,
    'home', coalesce(home, case when (siosia_master_of(p_user)).role = 'rider' then (siosia_master_of(p_user)).default_pickup end),
    -- 2.3: my photo — the app signs the path into `photo` (FR-212).
    'photo', null)
    || siosia_photo_path_json(photo_path, true)
  from profiles where user_id = p_user and not deleted;
$$;

-- RideView. FR-044: the driver's vehicle/plate is included only once a driver is assigned.
create or replace function public.siosia_ride_json(r public.rides, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', r.id,
    'status', r.status,
    'role', case when r.rider_id = p_viewer then 'rider' else 'driver' end,
    'pickup',  jsonb_build_object('lat', r.pickup_lat,  'lng', r.pickup_lng,  'label', r.pickup_label),
    'dropoff', jsonb_build_object('lat', r.dropoff_lat, 'lng', r.dropoff_lng, 'label', r.dropoff_label),
    'estKm', r.est_km, 'estMin', r.est_min,
    'fare', r.fare, 'currency', r.currency, 'fareIsEstimate', r.fare_is_estimate,
    'actualKm', r.actual_km, 'actualMin', r.actual_min,
    'requestedAt', siosia_ms(r.requested_at), 'dispatchStartedAt', siosia_ms(r.dispatch_started_at),
    'acceptedAt', siosia_ms(r.accepted_at), 'departedAt', siosia_ms(r.departed_at), 'arrivedAt', siosia_ms(r.arrived_at),
    'startedAt', siosia_ms(r.started_at), 'endedAt', siosia_ms(r.ended_at),
    'cancelledBy', r.cancelled_by, 'cancelReason', r.cancel_reason,
    'paid', r.paid, 'collected', r.collected,
    'notifiedCount', r.notified_count, 'redispatchCount', r.redispatch_count,
    'round', r.round,
    -- When an open request expires (current config, exactly as the sweep applies it).
    'expiresAt', siosia_ms(greatest(r.dispatch_started_at
                                    + make_interval(secs => (select c.request_expiry_s from app_config c where c.id = 1)),
                                    r.scheduled_for + interval '15 minutes')),
    'scheduledFor', siosia_ms(r.scheduled_for),
    -- 2.3 (FR-212): the two parties see each other's photo; a driver browsing bookings is no party yet.
    'rider', siosia_party_for(r.rider_id, v.party),
    'driver', case when r.driver_id is null then null
                   else siosia_party_for(r.driver_id, v.party) || jsonb_build_object('vehicle', siosia_vehicle_json(r.driver_id)) end,
    'myRating', (select g.stars from ratings g where g.ride_id = r.id and g.from_user = p_viewer),
    -- 2.9 (FR-315): the tip, for the two parties.
    'tip', case when v.party then r.tip end,
    -- 2.0: the appointment and leg are the rider's business only (FR-114); booked rides go into calendars.
    'appointmentId', case when r.rider_id = p_viewer then r.appointment_id end,
    'leg', case when r.rider_id = p_viewer then r.leg end,
    'calendar', jsonb_build_object('google', null,
                                   'ics', case when r.scheduled_for is not null then siosia_ics_link('r', r.id, p_viewer) end),
    -- 2.3 (FR-221): unread messages in this ride's room (there is one once a driver is assigned).
    'unread', case when v.party and r.driver_id is not null then siosia_unread('ride:' || r.id::text, p_viewer) else 0 end)
    -- 2.16 (FR-369, FR-372): when it was marked paid (the rider's undo) and its mark — the two parties
    || case when v.party and r.paid and r.paid_at is not null then jsonb_build_object('paidAt', siosia_ms(r.paid_at)) else '{}'::jsonb end
    -- Review of 2.16 (FR-372): "paid" was taken back once already — no second undo
    || case when v.party and r.unpaid_at is not null then jsonb_build_object('paidUndone', true) else '{}'::jsonb end
    || case when v.party then siosia_ride_pay(r) else '{}'::jsonb end
    -- 2.25 (FR-420, V157): the live pickup-time ask — the two parties
    || siosia_time_ask_json(r, p_viewer)
    -- 2.26 (FR-424, V161): "running late" — the two parties
    || siosia_late_json(r, p_viewer)
    -- 2.26 (FR-423, V160): when the confirmed appointment a ride there goes to starts — its rider's only
    || case when r.rider_id = p_viewer and r.leg = 'there' then
         coalesce((select jsonb_build_object('apptStartsAt', siosia_ms(a.starts_at)) from appointments a
                    where a.id = r.appointment_id and a.status = 'accepted'), '{}'::jsonb)
       else '{}'::jsonb end
  from (select coalesce(p_viewer = r.rider_id or p_viewer = r.driver_id, false) as party) v;
$$;

create or replace function public.siosia_offer_json(o public.offers)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', o.id, 'rideId', o.ride_id, 'status', o.status,
    'offeredAt', siosia_ms(coalesce(o.offered_at, o.created_at)),
    'driverDistanceKm', o.driver_distance_km,
    'pickup',  jsonb_build_object('lat', r.pickup_lat,  'lng', r.pickup_lng,  'label', r.pickup_label),
    'dropoff', jsonb_build_object('lat', r.dropoff_lat, 'lng', r.dropoff_lng, 'label', r.dropoff_label),
    'estKm', r.est_km, 'estMin', r.est_min, 'fare', r.fare, 'currency', r.currency,
    'fareIsEstimate', r.fare_is_estimate,
    -- 2.25 (V158): a booking offered again (perhaps retimed) says when
    'scheduledFor', siosia_ms(r.scheduled_for),
    'rider', siosia_party(r.rider_id))
  from rides r where r.id = o.ride_id;
$$;

-- ---------------------------------------------------------------------------------------------
-- Realtime notifications (Broadcast from Database, private topics). Payloads carry NO data:
-- clients refetch through the functions below, which apply the access rules.
-- ---------------------------------------------------------------------------------------------

create or replace function public.siosia_send(p_topic text, p_event text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_sent text := coalesce(current_setting('siosia.sent', true), '');
  v_key  text := p_topic || '/' || p_event || ';';
begin
  if position(v_key in v_sent) > 0 then return; end if;   -- once per topic per transaction
  perform set_config('siosia.sent', v_sent || v_key, true);
  begin
    perform realtime.send(jsonb_build_object('t', siosia_ms(clock_timestamp())), p_event, p_topic, true);
  exception when others then
    null; -- Realtime unavailable: clients still converge through polling.
  end;
end $$;

create or replace function public.siosia_notify(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is not null then perform siosia_send('user:' || p_user::text, 'changed'); end if;
end $$;

-- 2.6 (FR-256): a person and everyone in their family refetch.
create or replace function public.siosia_notify_household(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare m uuid;
begin
  if p_user is null then return; end if;
  foreach m in array siosia_household(p_user) loop
    perform siosia_notify(m);
  end loop;
end $$;

-- 2.9 (V73): keep a notification for the bell (the newest 200 per member) and refetch.
create or replace function public.siosia_keep_notification(p_user uuid, p_kind text, p_ride uuid, p_appt uuid, p_params jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into notifications (user_id, kind, ride_id, appointment_id, params)
  values (p_user, p_kind, p_ride, p_appt, coalesce(p_params, '{}'::jsonb));
  delete from notifications where user_id = p_user
     and id not in (select id from notifications where user_id = p_user order by id desc limit 200);
  perform siosia_notify(p_user);
end $$;

-- Keep a notification for a member (the bell) and queue it for a phone that turned them on (in
-- their language and the deployment's time zone). Sent by the Edge Function push-dispatch.
create or replace function public.siosia_push(p_user uuid, p_kind text, p_ride uuid, p_params jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or not siosia_member_ok(p_user) then return; end if;
  perform siosia_keep_notification(p_user, p_kind, p_ride, null, p_params);
  if not exists (select 1 from push_subscriptions where user_id = p_user) then return; end if;
  insert into push_outbox (user_id, kind, ride_id, params, lang, tz)
  values (p_user, p_kind, p_ride, coalesce(p_params, '{}'::jsonb),
          coalesce((select language from profiles where user_id = p_user), 'en'),
          coalesce((select timezone from app_config where id = 1), 'Europe/Warsaw'));
  perform siosia_kick_push();
end $$;

-- The sender takes a batch atomically (overlapping runs never send a row twice): each claim counts
-- as an attempt; a claim older than 2 minutes (crashed run) is taken again. Service role only.
-- 2.12.3: p_kinds = the kinds the calling push-dispatch can word (it passes its push-text list); a
-- row of another kind waits for a push-dispatch that knows it (2.18: dropped past its maximum age,
-- deleted by the retention after 3 days).
-- 2.18 (OPS-2, V133): how long a queued notification is still worth sending, by kind — minutes, twin of
-- pushMaxAgeMin in supabase/functions/_shared/push-text.ts (the driver is here: 10 min; a ride to take:
-- 15 min; a ride's end: 1 h; chat: 24 h; the rest: 72 h).
create or replace function public.siosia_push_max_age(p_kind text)
returns interval language sql immutable as $$
  select make_interval(mins => case
    when p_kind in ('driver_arrived', 'driver_departed', 'driver_coming', 'client_coming', 'driver_late') then 10
    when p_kind in ('request_new', 'booking_open', 'time_to_go', 'ride_searching', 'ride_taken_away') then 15
    when p_kind in ('ride_cancelled', 'ride_expired', 'ride_time_asked', 'ride_time_accepted', 'ride_time_declined', 'ride_time_unanswered') then 60
    when p_kind in ('chat_message', 'reaction', 'ride_ended') then 24 * 60
    else 72 * 60 end);
$$;

-- 2.18 (OPS-3, V133): the wait before attempt n + 1 after attempt n is claimed — 2, 4, 8, 16, 30 min; never
-- under 2 min, which is also the lease of a claim (a crashed run's rows are taken again after it).
create or replace function public.siosia_push_backoff(p_attempt int)
returns interval language sql immutable as $$
  select make_interval(mins => least(30, greatest(2, power(2, least(greatest(coalesce(p_attempt, 1), 1), 5))::int)));
$$;

-- 2.18 (OPS-2, V133): the kinds about a moment still ahead (a reminder before an appointment, a
-- booking's news before its ride) and the param holding it — twin of pushEventKey in push-text.ts.
-- Not appt_ride_lost: the sweep hands a ride back to dispatch after its time while it is still looked for.
create or replace function public.siosia_push_event_key(p_kind text)
returns text language sql immutable as $$
  select case when p_kind in ('appt_reminder', 'booking_new', 'booking_taken', 'booking_released', 'booking_moved') then 'at'
              when p_kind in ('ride_time_asked', 'ride_time_accepted', 'ride_time_declined') then 'to' -- 2.25
              when p_kind = 'ride_late' then 'etaAt' end; -- 2.26: nothing to say once they are there
$$;

-- Whether that moment has passed (a value that is no time: never).
create or replace function public.siosia_push_event_passed(p_kind text, p_params jsonb)
returns boolean language plpgsql stable set search_path = public as $$
declare v_key text := siosia_push_event_key(p_kind); v text;
begin
  if v_key is null then return false; end if;
  v := p_params ->> v_key;
  if coalesce(v, '') = '' then return false; end if;
  return v::timestamptz < now();
exception when others then
  return false;
end $$;

-- 2.18 (OPS-2): rows past their kind's maximum age, or about a moment that has passed, are done without
-- being sent, with the reason.
create or replace function public.siosia_drop_stale_push()
returns void language sql security definer set search_path = public as $$
  update push_outbox set sent_at = now(), dropped = 'too_old'
   where sent_at is null and (created_at < now() - siosia_push_max_age(kind) or siosia_push_event_passed(kind, params));
$$;

-- 2.18 (OPS-3): each claim counts as an attempt and sets when the row may be claimed again
-- (siosia_push_backoff); releasing it (claimed_at = null, as push-dispatch does after a failure)
-- keeps that wait. A row of a claim before 2.18 (no next_attempt_at) waits its 2-minute lease.
-- The kinds passed are kept (app_config.push_kinds): the siosia-push cron kicks only for those.
create or replace function public.siosia_claim_push(p_limit int, p_kinds text[])
returns setof public.push_outbox language sql security definer set search_path = public as $$
  select siosia_drop_stale_push();
  update app_config set push_kinds = p_kinds where id = 1 and push_kinds is distinct from p_kinds;
  update push_outbox set attempts = attempts + 1, claimed_at = now(), next_attempt_at = now() + siosia_push_backoff(attempts + 1)
   where id in (select id from push_outbox
                 where sent_at is null and attempts < 5 and kind = any (p_kinds)
                   and coalesce(next_attempt_at, claimed_at + interval '2 minutes', '-infinity'::timestamptz) <= now()
                 order by id limit greatest(1, least(coalesce(p_limit, 100), 500))
                 for update skip locked)
  returning *;
$$;

-- The claim of a push-dispatch from before 2.12.3 (no kinds passed): only the kinds it can word (its
-- push-text list); every kind added since ('reaction', the 2.14 change kinds, 2.18's ride news …) would
-- be worded wrongly (as booking_open) and waits for its redeploy instead (or is dropped past its age).
create or replace function public.siosia_push_kinds_2_12()
returns text[] language sql immutable as $$
  select array['booking_new', 'booking_taken', 'booking_released', 'booking_cancelled', 'time_to_go',
               'driver_coming', 'driver_departed', 'driver_arrived', 'booking_open', 'request_new',
               'appt_new', 'appt_open', 'appt_accepted', 'appt_declined', 'appt_cancelled',
               'appt_expired', 'appt_reminder', 'appt_ride_added', 'appt_ride_taken', 'appt_ride_lost',
               'appt_ride_failed', 'chat_message', 'session_update', 'client_coming', 'family_invite',
               'family_joined', 'contract_proposed', 'contract_accepted', 'contract_declined',
               'contract_ended', 'contract_applied', 'appt_summary', 'weekly_report', 'appt_tip',
               'ride_tip', 'pay_remind', 'pay_settled', 'pay_comment', 'sign_in'];
$$;

create or replace function public.siosia_claim_push(p_limit int)
returns setof public.push_outbox language sql security definer set search_path = public as $$
  select * from siosia_claim_push(p_limit, siosia_push_kinds_2_12());
$$;

-- 2.18 (OPS-3): whether the siosia-push cron should call push-dispatch — a row is due (its backoff over)
-- and of a kind the deployed push-dispatch claims (app_config.push_kinds; null = not known yet). Every
-- 5th minute (p_at) a due row of any kind counts: push_kinds is written only by a claim, so after a
-- redeploy that claims new kinds (the functions go out after the SQL) their rows are not left waiting
-- for some other push to call it.
create or replace function public.siosia_push_due(p_at timestamptz default now())
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from push_outbox
                  where sent_at is null and attempts < 5
                    and coalesce(next_attempt_at, claimed_at + interval '2 minutes', '-infinity'::timestamptz) <= now()
                    and (kind = any (coalesce((select push_kinds from app_config where id = 1), array[kind]))
                         or extract(minute from p_at)::int % 5 = 0));
$$;

-- Ask push-dispatch to send now (pg_net, asynchronous, after commit). No-op until
-- app_config.push_function_url is set or where pg_net is missing; once per transaction.
create or replace function public.siosia_kick_push()
returns void language plpgsql security definer set search_path = public as $$
declare v_url text; v_secret text;
begin
  if current_setting('siosia.kicked', true) = '1' then return; end if;
  select push_function_url into v_url from app_config where id = 1;
  if v_url is null or to_regnamespace('net') is null then return; end if;
  select push_secret into v_secret from app_secrets where id = 1;
  perform set_config('siosia.kicked', '1', true);
  begin
    execute 'select net.http_post(url := $1, body := $2, headers := $3)'
      using v_url, '{}'::jsonb, jsonb_build_object('x-push-secret', v_secret, 'content-type', 'application/json');
  exception when others then
    raise warning 'siosia_kick_push: %', sqlerrm; -- never let a notification break the caller
  end;
end $$;

create or replace function public.siosia_nick(p_user uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select nickname from profiles where user_id = p_user), '');
$$;

create or replace function public.siosia_standby_until()
returns timestamptz language sql stable security definer set search_path = public as $$
  select case when c.driver_standby_h > 0 then now() + make_interval(hours => c.driver_standby_h) end
    from app_config c where c.id = 1;
$$;

-- Drivers on standby whose app is not in front (phone locked, app closed) hear about a new request.
create or replace function public.siosia_push_standby(p_ride uuid)
returns void language plpgsql security definer set search_path = public as $$
declare r rides; d record;
begin
  select * into r from rides where id = p_ride;
  if r.id is null then return; end if;
  for d in select s.user_id from driver_status s
            join vehicles v on v.user_id = s.user_id
            join profiles p on p.user_id = s.user_id and not p.deleted
           where s.standby_until > now()
             and not (s.online and s.last_seen > now() - interval '6 seconds') -- app in front: the card shows it
             and s.user_id <> r.rider_id and not (s.user_id = any (r.excluded))
             and siosia_same_realm(s.user_id, r.rider_id)
             and siosia_master_role(s.user_id) is distinct from 'rider'
             and not exists (select 1 from rides x where (x.rider_id = s.user_id or x.driver_id = s.user_id)
                             and x.status in ('requested','accepted','arrived','in_progress')) loop
    perform siosia_push(d.user_id, 'request_new', r.id, jsonb_build_object('pickup', r.pickup_label));
  end loop;
end $$;

-- 2.18 (FR-394, FR-395, RIDE-1, RIDE-2, V132): what happened to a ride, told to the people it affects —
-- a push and a bell entry (siosia_push). Twin of Engine.rideNews. A live ride (requested … in progress)
-- cancelled: by the rider → its driver; by the driver (no-show) → the rider; by the system → both (an
-- appointment's own cancel / change tells the driver itself, booking_cancelled). Expired → the rider
-- (a booking that lapsed while a driver held it: the driver too). Back to searching → the rider; a
-- driver dropped for silence → that driver; a booking whose driver was still busy at its time → that
-- driver. Ended without the driver's Complete → the driver (and the rider when the system ended it).
-- The passenger of an appointment's ride hears a failure as appt_ride_failed instead (the trigger
-- below). RIDE-5 (V137): standby that this ride switched on ends when the ride ends unfinished or
-- loses that driver.
create or replace function public.siosia_ride_news(o public.rides, n public.rides)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_live boolean := o.status in ('requested', 'accepted', 'arrived', 'in_progress');
  v_appt boolean := n.appointment_id is not null;
  v_p jsonb := jsonb_build_object('at', n.scheduled_for, 'pickup', n.pickup_label, 'dropoff', n.dropoff_label,
                                  'rider', siosia_nick(n.rider_id), 'driver', siosia_nick(coalesce(o.driver_id, n.driver_id)));
begin
  if o.driver_id is not null and (n.status in ('cancelled', 'expired') or n.driver_id is distinct from o.driver_id) then
    -- The ride also put the driver online (the booking start), so that ends too: a heartbeat of an app
    -- still open would otherwise turn standby back on as the driver's own.
    if exists (select 1 from driver_status where user_id = o.driver_id and standby_ride = o.id) then
      perform siosia_go_offline(o.driver_id);
    end if;
  end if;
  if n.status = 'cancelled' and o.status <> 'cancelled' and v_live then
    if n.cancelled_by = 'rider' then
      perform siosia_push(o.driver_id, 'ride_cancelled', n.id, v_p || jsonb_build_object('by', 'rider', 'reason', n.cancel_reason));
    elsif n.cancelled_by = 'driver' then
      if not v_appt then -- an appointment's passenger hears appt_ride_failed instead (the trigger)
        perform siosia_push(n.rider_id, 'ride_cancelled', n.id, v_p || jsonb_build_object('by', 'driver', 'reason', n.cancel_reason));
      end if;
    elsif coalesce(n.cancel_reason, '') not in ('appointment_cancelled', 'appointment_changed', 'user_gone') then
      if not v_appt then
        perform siosia_push(n.rider_id, 'ride_cancelled', n.id, v_p || jsonb_build_object('by', 'system', 'reason', n.cancel_reason));
      end if;
      perform siosia_push(o.driver_id, 'ride_cancelled', n.id, v_p || jsonb_build_object('by', 'system', 'reason', n.cancel_reason));
    end if;
  elsif n.status = 'expired' and o.status in ('requested', 'scheduled') then
    if not v_appt then
      perform siosia_push(n.rider_id, 'ride_expired', n.id,
                          v_p || jsonb_build_object('by', 'system', 'reason', case when o.status = 'scheduled' then 'busy' end));
    end if;
    perform siosia_push(o.driver_id, 'ride_cancelled', n.id, v_p || jsonb_build_object('by', 'system', 'reason', 'expired'));
  elsif n.status = 'requested' and o.status in ('accepted', 'arrived') and n.round > o.round then
    perform siosia_push(n.rider_id, 'ride_searching', n.id,
                        v_p || jsonb_build_object('reason', case when n.cancel_reason = 'driver_lost' then 'driver_lost' else 'driver' end));
    if n.cancel_reason = 'driver_lost' then
      perform siosia_push(o.driver_id, 'ride_taken_away', n.id, v_p || jsonb_build_object('reason', 'driver_lost'));
    end if;
  elsif n.status = 'requested' and o.status = 'scheduled' and o.driver_id is not null and n.driver_id is null then
    perform siosia_push(o.driver_id, 'ride_taken_away', n.id, v_p || jsonb_build_object('reason', 'busy'));
  elsif n.status = 'completed' and o.status = 'in_progress' and n.cancelled_by in ('rider', 'system')
        and coalesce(n.ended_at, now()) > now() - interval '24 hours' then -- a backlog ended long ago: quietly
    -- the driver's words name their own phone (reason driver_silent); the rider's name the driver's
    perform siosia_push(n.driver_id, 'ride_ended', n.id, v_p || jsonb_build_object('by', n.cancelled_by)
                        || case when n.cancelled_by = 'system' then jsonb_build_object('reason', 'driver_silent') else '{}'::jsonb end);
    if n.cancelled_by = 'system' then
      perform siosia_push(n.rider_id, 'ride_ended', n.id, v_p || jsonb_build_object('by', 'system'));
    end if;
  end if;
end $$;

create or replace function public.siosia_rides_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
declare a appointments; v_old text; v_new text; v_kind text; v_params jsonb;
begin
  -- 2.18 (V132): the ride's news to the people it affects; a failure never undoes the ride's change.
  if tg_op = 'UPDATE' and (old.status is distinct from new.status or old.round is distinct from new.round) then
    begin
      perform siosia_ride_news(old, new);
    exception when others then
      raise warning 'siosia_ride_news: %', sqlerrm;
    end;
  end if;
  perform siosia_notify(new.rider_id);
  perform siosia_notify(new.driver_id);
  if tg_op = 'UPDATE' and old.driver_id is distinct from new.driver_id then
    perform siosia_notify(old.driver_id);
  end if;
  -- A request opened or re-opened: data-less ping so online drivers heartbeat now (§6).
  if new.status = 'requested' and (tg_op = 'INSERT' or old.status <> 'requested' or old.round <> new.round) then
    perform siosia_send('drivers', 'ping');
    perform siosia_push_standby(new.id);
  end if;
  -- 2.0: a ride that is part of an appointment: both parties refetch; when it gets a driver, loses
  -- it or fails, the other party hears it (V12) — the passenger keeps the v1 ride notifications,
  -- and both hear a failure.
  if new.appointment_id is not null then
    select * into a from appointments where id = new.appointment_id;
    if a.id is not null then
      perform siosia_notify(a.client_id);
      perform siosia_notify(a.provider_id);
      if tg_op = 'UPDATE' then
        v_old := siosia_ride_summary(old.status, old.driver_id, old.cancelled_by, old.cancel_reason);
        v_new := siosia_ride_summary(new.status, new.driver_id, new.cancelled_by, new.cancel_reason);
        if v_old in ('pending', 'confirmed') and v_new is distinct from v_old and v_new in ('pending', 'confirmed', 'failed') then
          v_kind := case v_new when 'confirmed' then 'appt_ride_taken' when 'pending' then 'appt_ride_lost' else 'appt_ride_failed' end;
          v_params := siosia_appt_params(a)
                      || jsonb_build_object('leg', new.leg, 'time', new.scheduled_for, 'driver', siosia_nick(new.driver_id));
          perform siosia_push_appt(case when new.rider_id = a.client_id then a.provider_id else a.client_id end, v_kind, a.id, v_params);
          if v_new = 'failed' then perform siosia_push_appt(new.rider_id, v_kind, a.id, v_params); end if;
        end if;
      end if;
    end if;
  end if;
  return null;
end $$;

drop trigger if exists siosia_rides_notify on public.rides;
create trigger siosia_rides_notify after insert or update on public.rides
  for each row execute function public.siosia_rides_trigger();

create or replace function public.siosia_offers_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform siosia_notify(new.driver_id);
  return null;
end $$;

drop trigger if exists siosia_offers_notify on public.offers;
create trigger siosia_offers_notify after insert or update on public.offers
  for each row execute function public.siosia_offers_trigger();

-- ---------------------------------------------------------------------------------------------
-- Internal dispatch machinery (not callable by clients)
-- ---------------------------------------------------------------------------------------------

-- Give the driver their oldest still-valid queued offer if they hold no card (§6 rule 5).
create or replace function public.siosia_promote(p_driver uuid)
returns void language plpgsql security definer set search_path = public as $$
declare q record;
begin
  if exists (select 1 from offers where driver_id = p_driver and status = 'offered') then return; end if;
  for q in select o.id, o.ride_id, o.round from offers o
           where o.driver_id = p_driver and o.status = 'queued' order by o.created_at loop
    if exists (select 1 from rides r where r.id = q.ride_id and r.status = 'requested' and r.round = q.round) then
      update offers set status = 'offered', offered_at = now() where id = q.id;
      return;
    end if;
    update offers set status = 'withdrawn', decided_at = now() where id = q.id;
  end loop;
end $$;

create or replace function public.siosia_close_offer(p_offer uuid, p_status text)
returns void language plpgsql security definer set search_path = public as $$
declare v_driver uuid;
begin
  update offers set status = p_status, decided_at = now()
   where id = p_offer and status in ('offered','queued')
  returning driver_id into v_driver;
  if v_driver is not null then perform siosia_promote(v_driver); end if;
end $$;

create or replace function public.siosia_withdraw_ride_offers(p_ride uuid)
returns void language plpgsql security definer set search_path = public as $$
declare o record;
begin
  for o in select id from offers where ride_id = p_ride and status in ('offered','queued') loop
    perform siosia_close_offer(o.id, 'withdrawn');
  end loop;
end $$;

drop function if exists public.siosia_end_ride(uuid, text, text, text);
drop function if exists public.siosia_redispatch(uuid, text);

-- Ends a ride only if it is still in one of the expected statuses (a concurrent transition wins).
create or replace function public.siosia_end_ride(p_ride uuid, p_status text, p_by text, p_reason text,
                                                  p_from text[] default array['requested','accepted','arrived'])
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update rides set status = p_status, ended_at = now(), cancelled_by = p_by, cancel_reason = p_reason
   where id = p_ride and status = any (p_from);
  if not found then return false; end if;
  perform siosia_withdraw_ride_offers(p_ride);
  return true;
end $$;

-- accepted/arrived → requested without this driver; expiry restarts; fare unchanged (FR-051).
-- Guarded on the expected driver and status, so it can never undo a concurrent cancel or start.
create or replace function public.siosia_redispatch(p_ride uuid, p_reason text, p_driver uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update rides set
    status = 'requested',
    excluded = case when driver_id = any (excluded) then excluded else array_append(excluded, driver_id) end,
    driver_id = null, accepted_at = null, departed_at = null, arrived_at = null,
    round = round + 1, redispatch_count = redispatch_count + 1,
    dispatch_started_at = now(), notified_count = 0, cancel_reason = p_reason
  where id = p_ride and status in ('accepted','arrived') and driver_id = p_driver;
  return found;
end $$;

create or replace function public.siosia_go_offline(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare o record;
begin
  update driver_status set online = false, standby_until = null, standby_ride = null where user_id = p_user;
  for o in select id from offers where driver_id = p_user and status in ('offered','queued') order by status desc loop
    perform siosia_close_offer(o.id, 'withdrawn');
  end loop;
end $$;

-- 2.18 (RIDE-2, V135): how long a ride may stay in progress without a word from its driver before it
-- ends by itself, and before its rider may end it: max(3 × the estimated minutes, 60 min). Twin of
-- rideOverdueMs in src/core/lifecycle.ts.
create or replace function public.siosia_ride_overdue(p_est_min int)
returns interval language sql immutable as $$
  select make_interval(mins => greatest(3 * coalesce(p_est_min, 0), 60));
$$;

-- Timeouts, expiry, stale drivers, lost drivers. Runs on every call ("expiry check on read",
-- §6 rule 7) and, when pg_cron is available, every 10 seconds.
create or replace function public.siosia_sweep()
returns void language plpgsql security definer set search_path = public as $$
declare c app_config; o record; r record; v_rider_busy boolean; t rides; v_now bigint; v_asker uuid; v_other uuid; v_params jsonb;
begin
  if not pg_try_advisory_xact_lock(727274) then return; end if;
  select * into c from app_config where id = 1;
  -- 2.0: appointments (expiry, done, reminders, series rides) before the v1 steps. Its rows are
  -- isolated one by one; this guard keeps the ride steps below running whatever happens there.
  begin
    perform siosia_sweep_appointments();
  exception when others then
    raise warning 'siosia_sweep: appointments skipped: %', sqlerrm;
  end;
  -- 2.6: lapsed family invitations, the Monday report (V65) — never stopping the ride steps.
  begin
    perform siosia_sweep_family(now());
  exception when others then
    raise warning 'siosia_sweep: family skipped: %', sqlerrm;
  end;
  -- 0a. 2.26 (FR-425, V159): time asks — one whose ride moved on is dropped silently; past its deadline
  --     it ends and the asker is told; half-way the other side is reminded once. Only rows with
  --     something to do are locked (twin of Engine.sweepTimeAsks).
  v_now := siosia_ms(now());
  for t in select x.* from rides x
            where x.time_ask is not null
              and (not siosia_time_matches(x)
                   or coalesce((x.time_ask ->> 'until')::bigint, (x.time_ask ->> 'to')::bigint) <= v_now
                   or (x.time_ask ->> 'remind')::bigint <= v_now)
            for update skip locked loop
    begin
      v_asker := case when t.time_ask ->> 'by' = 'rider' then t.rider_id else (t.time_ask ->> 'driver')::uuid end;
      v_other := case when t.time_ask ->> 'by' = 'rider' then (t.time_ask ->> 'driver')::uuid else t.rider_id end;
      v_params := jsonb_build_object('at', t.scheduled_for, 'to', to_timestamp((t.time_ask ->> 'to')::bigint / 1000.0),
                                     'from', t.scheduled_for, 'booked', t.status = 'scheduled', 'pickup', t.pickup_label);
      if not siosia_time_matches(t) then
        update rides set time_ask = null where id = t.id;
      elsif coalesce((t.time_ask ->> 'until')::bigint, (t.time_ask ->> 'to')::bigint) <= v_now then
        update rides set time_ask = null where id = t.id;
        perform siosia_push(v_asker, 'ride_time_unanswered', t.id, v_params || jsonb_build_object('who', siosia_nick(v_other)));
      else
        update rides set time_ask = jsonb_set(time_ask, '{remind}', 'null'::jsonb) where id = t.id;
        perform siosia_push(v_other, 'ride_time_asked', t.id,
                            v_params || jsonb_build_object('who', siosia_nick(v_asker), 'again', true));
      end if;
    exception when others then
      raise warning 'siosia_sweep: time ask % skipped: %', t.id, sqlerrm;
    end;
  end loop;
  -- 0. bookings: a claimed one starts (driver on the way) booking_lead_min before its time; an
  --    unclaimed one opens to normal dispatch booking_open_min before. Either waits while its
  --    people are busy and gives up 15 minutes after the booked time.
  for r in select * from rides where status = 'scheduled'
           and scheduled_for - make_interval(mins => case when driver_id is null then c.booking_open_min
                                                          else c.booking_lead_min end) <= now()
           order by scheduled_for
           for update skip locked loop
    begin
      -- A booking whose rider no longer exists ends; one whose driver is gone loses its driver.
      if not exists (select 1 from profiles where user_id = r.rider_id and not deleted) then
        perform siosia_end_ride(r.id, 'cancelled', 'system', 'user_gone', array['scheduled']);
        continue;
      end if;
      if r.driver_id is not null and not exists (select 1 from profiles where user_id = r.driver_id and not deleted) then
        update rides set driver_id = null where id = r.id;
        r.driver_id := null;
      end if;
      -- Busy = any active ride in either role (a rider who is driving someone is busy too).
      v_rider_busy := exists (select 1 from rides x where (x.rider_id = r.rider_id or x.driver_id = r.rider_id)
                              and x.status in ('requested','accepted','arrived','in_progress'));
      if r.driver_id is not null and not v_rider_busy
         and not exists (select 1 from rides x where (x.driver_id = r.driver_id or x.rider_id = r.driver_id)
                         and x.status in ('requested','accepted','arrived','in_progress')) then
        update rides set status = 'accepted', accepted_at = now(), dispatch_started_at = now()
         where id = r.id and status = 'scheduled';
        -- The driver is on duty for this ride from now on, even before their app is open. 2.18 (RIDE-5,
        -- V137): this ride switched standby on — it ends with the ride if that is cancelled or taken away.
        -- Standby the driver's own going online started (still running, bound to no ride) stays theirs.
        insert into driver_status (user_id, online, last_seen, standby_until, standby_ride)
        values (r.driver_id, true, now(), siosia_standby_until(), r.id)
        on conflict (user_id) do update set online = true, last_seen = now(), standby_until = siosia_standby_until(),
                                            standby_ride = case when driver_status.standby_until > now()
                                                                 and driver_status.standby_ride is null
                                                                then null else r.id end;
        for o in select id from offers where driver_id = r.driver_id and status in ('offered','queued') order by status desc loop
          perform siosia_close_offer(o.id, 'withdrawn');
        end loop;
        perform siosia_push(r.driver_id, 'time_to_go', r.id,
                            jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'rider', siosia_nick(r.rider_id)));
        perform siosia_push(r.rider_id, 'driver_coming', r.id,
                            jsonb_build_object('at', r.scheduled_for, 'driver', siosia_nick(r.driver_id)));
      elsif r.driver_id is null and not v_rider_busy then
        update rides set status = 'requested', dispatch_started_at = now(), notified_count = 0
         where id = r.id and status = 'scheduled';
        perform siosia_push(r.rider_id, 'booking_open', r.id, jsonb_build_object('at', r.scheduled_for));
      elsif now() > r.scheduled_for + interval '15 minutes' then
        if v_rider_busy then
          perform siosia_end_ride(r.id, 'expired', 'system', null, array['scheduled']);
        else
          update rides set status = 'requested', driver_id = null, dispatch_started_at = now(), notified_count = 0
           where id = r.id and status = 'scheduled';
          perform siosia_push(r.rider_id, 'booking_open', r.id, jsonb_build_object('at', r.scheduled_for));
        end if;
      end if;
    exception when others then
      -- One booking must never stop the sweep (it runs inside every API call): skip it, retry later.
      raise warning 'siosia_sweep: booking % skipped: %', r.id, sqlerrm;
    end;
  end loop;
  -- 1. lapsed offer countdowns
  for o in select id from offers where status = 'offered'
           and offered_at + make_interval(secs => c.offer_timeout_s) <= now() loop
    perform siosia_close_offer(o.id, 'timed_out');
  end loop;
  -- 2. drivers silent for > 12 s lose their cards (tab killed, offline phone)
  for o in select f.id from offers f left join driver_status d on d.user_id = f.driver_id
           where f.status in ('offered','queued')
             and (d.user_id is null or not d.online or d.last_seen < now() - interval '12 seconds')
           order by f.status desc loop
    perform siosia_close_offer(o.id, 'withdrawn');
  end loop;
  -- 3. cards whose ride moved on
  for o in select f.id from offers f join rides x on x.id = f.ride_id
           where f.status in ('offered','queued') and (x.status <> 'requested' or x.round <> f.round) loop
    perform siosia_close_offer(o.id, 'withdrawn');
  end loop;
  -- 4. requests nobody accepted in time. Rows being changed right now (an Accept in flight) are
  --    skipped and re-checked by the next sweep; the guarded update re-checks the status anyway.
  for r in select id from rides where status = 'requested'
           and greatest(dispatch_started_at + make_interval(secs => c.request_expiry_s),
                        scheduled_for + interval '15 minutes') <= now()
           for update skip locked loop
    perform siosia_end_ride(r.id, 'expired', 'system', null, array['requested']);
  end loop;
  -- 5. accepted/arrived rides whose driver has been silent for 15 min are re-dispatched (§12 says
  --    60 s, but an iPhone pauses Siosia whenever its screen locks or Maps is in front, so a driver
  --    on the way is often silent for minutes)
  for r in select x.id, x.driver_id from rides x left join driver_status d on d.user_id = x.driver_id
           where x.status in ('accepted','arrived')
             and (d.user_id is null or d.last_seen < now() - interval '15 minutes')
             -- a booked ride gives its driver until 15 min after the booked time to show up
             and (x.scheduled_for is null or x.scheduled_for + interval '15 minutes' <= now())
             -- 2.26 (V161): a driver who said "running late" is given that much longer
             and not (siosia_late_live(x::public.rides)
                      and now() < greatest(coalesce(x.scheduled_for, to_timestamp((x.late_note ->> 'at')::bigint / 1000.0)),
                                           to_timestamp((x.late_note ->> 'at')::bigint / 1000.0))
                                  + make_interval(mins => (x.late_note ->> 'min')::int + 15))
           for update of x skip locked loop
    if siosia_redispatch(r.id, 'driver_lost', r.driver_id) then
      update driver_status set online = false where user_id = r.driver_id;
      perform siosia_notify(r.driver_id);
    end if;
  end loop;
  -- 6. idle drivers silent for 60 s go offline (a short screen lock is tolerated; a killed tab
  --    must not leave the user "online" for good — FR-005, US4-2)
  for r in update driver_status d set online = false
            where d.online and d.last_seen < now() - interval '60 seconds'
              and not exists (select 1 from rides x where x.driver_id = d.user_id
                              and x.status in ('accepted','arrived','in_progress'))
           returning d.user_id loop
    perform siosia_notify(r.user_id);
  end loop;
  -- 7. 2.18 (RIDE-2, FR-395, V135): a ride in progress whose driver has been silent for
  --    siosia_ride_overdue(est_min) — max(3 × the estimate, 60 min) — since the trip started ends by
  --    itself: completed (the trip did start; the fare was agreed, so costs, earnings and settling up
  --    count it as any completed ride), by 'system', reason 'driver_silent', no actual totals. The rider is
  --    free again; both are told (siosia_ride_news). It ends at the moment it became overdue (never later
  --    than now): a ride stuck from before 2.18 lands in its own day and week, not in the re-run's, and
  --    one that ended over 24 h ago is not announced (siosia_ride_news).
  for r in select x.id,
                  least(now(), greatest(coalesce(x.started_at, x.accepted_at, x.requested_at),
                                        coalesce(d.last_seen, '-infinity'::timestamptz)) + siosia_ride_overdue(x.est_min)) as ended
             from rides x left join driver_status d on d.user_id = x.driver_id
           where x.status = 'in_progress'
             and coalesce(x.started_at, x.accepted_at, x.requested_at) + siosia_ride_overdue(x.est_min) <= now()
             and (d.user_id is null or d.last_seen + siosia_ride_overdue(x.est_min) <= now())
           for update of x skip locked loop
    update rides set status = 'completed', ended_at = r.ended, cancelled_by = 'system', cancel_reason = 'driver_silent',
                     actual_km = null, actual_min = null
     where id = r.id and status = 'in_progress';
  end loop;
end $$;

-- Pull offers for an idle online driver from its current coarse position (never stored).
create or replace function public.siosia_pull_offers(p_driver uuid, p_lat float8, p_lng float8)
returns void language plpgsql security definer set search_path = public as $$
declare c app_config; r record; d float8; v_holding boolean; v_id uuid; v_old uuid; v_old_status text;
        v_old_decided timestamptz;
begin
  select * into c from app_config where id = 1;
  for r in select x.id, x.round, x.pickup_lat, x.pickup_lng from rides x
           where x.status = 'requested' and x.rider_id <> p_driver and not (p_driver = any (x.excluded))
             and siosia_same_realm(p_driver, x.rider_id) -- 2.7 (V66)
           order by x.requested_at loop
    -- A card withdrawn for driver-side reasons (offline, silent, won another ride) is offered again
    -- once the driver is eligible (§6 rule 4). A card the driver let lapse comes back after
    -- offer_retry_s (requests stay open long); a Decline holds until siosia_clear_decisions.
    v_old := null;
    v_old_status := null;
    v_old_decided := null;
    select id, status, decided_at into v_old, v_old_status, v_old_decided from offers
     where ride_id = r.id and driver_id = p_driver and round = r.round;
    continue when v_old is not null
      and not (v_old_status = 'withdrawn'
               or (v_old_status = 'timed_out' and c.offer_retry_s > 0
                   and v_old_decided <= now() - make_interval(secs => c.offer_retry_s)));
    d := siosia_km(p_lat, p_lng, r.pickup_lat, r.pickup_lng);
    continue when d > c.dispatch_radius_km;
    v_holding := exists (select 1 from offers where driver_id = p_driver and status = 'offered');
    if v_old is not null then
      begin
        update offers set status = case when v_holding then 'queued' else 'offered' end,
                          offered_at = case when v_holding then null else now() end,
                          created_at = clock_timestamp(), decided_at = null,
                          driver_distance_km = round(d::numeric, 1)
         where id = v_old;
      exception when unique_violation then
        -- Another transaction gave this driver a card meanwhile: queue this one behind it.
        update offers set status = 'queued', offered_at = null, created_at = clock_timestamp(),
                          decided_at = null, driver_distance_km = round(d::numeric, 1)
         where id = v_old;
      end;
      continue;
    end if;
    v_id := null;
    insert into offers (ride_id, driver_id, round, status, offered_at, driver_distance_km)
    values (r.id, p_driver, r.round,
            case when v_holding then 'queued' else 'offered' end,
            case when v_holding then null else now() end,
            round(d::numeric, 1))
    on conflict do nothing
    returning id into v_id;
    if v_id is not null then
      update rides set notified_count = notified_count + 1 where id = r.id;
    end if;
  end loop;
end $$;

-- p_lat/p_lng: the driver's coarse position sent with this call (heartbeat / Show requests), used
-- only to count pending requests nearby and never stored. Older versions took (uuid) only.
drop function if exists public.siosia_state_json(uuid);
create or replace function public.siosia_state_json(p_user uuid, p_lat float8 default null, p_lng float8 default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r rides; o offers; p rides; c app_config; v_asks jsonb;
begin
  select * into c from app_config where id = 1;
  -- 2.26 (V162): every live time ask waiting for my answer, oldest first
  select coalesce(jsonb_agg(siosia_ride_json(x, p_user) order by (x.time_ask ->> 'at')::bigint, x.id), '[]'::jsonb)
    into v_asks
    from rides x
   where x.time_ask is not null and (x.rider_id = p_user or x.driver_id = p_user)
     and x.time_ask ->> 'by' <> case when x.rider_id = p_user then 'rider' else 'driver' end
     and siosia_time_live(x);
  select * into r from rides
   where status in ('requested','accepted','arrived','in_progress') and (rider_id = p_user or driver_id = p_user)
   order by requested_at desc limit 1;
  select * into o from offers where driver_id = p_user and status = 'offered' limit 1;
  select * into p from rides x
   where x.status = 'completed' and (x.rider_id = p_user or x.driver_id = p_user)
     and x.ended_at > now() - interval '2 hours'
     and not exists (select 1 from ratings g where g.ride_id = x.id and g.from_user = p_user)
   order by x.ended_at desc limit 1;
  return jsonb_build_object(
    'serverNow', siosia_ms(clock_timestamp()),
    'ride', case when r.id is null then null else siosia_ride_json(r, p_user) end,
    'offer', case when o.id is null then null else siosia_offer_json(o) end,
    'queuedOffers', (select count(*) from offers where driver_id = p_user and status = 'queued'),
    'driverOnline', coalesce((select online from driver_status where user_id = p_user), false),
    'hasVehicle', exists (select 1 from vehicles where user_id = p_user),
    'nearbyRequests', case when p_lat is null or p_lng is null then null else
      (select count(*) from rides x
        where x.status = 'requested' and x.rider_id <> p_user and not (p_user = any (x.excluded))
          and siosia_same_realm(p_user, x.rider_id)
          and siosia_km(p_lat, p_lng, x.pickup_lat, x.pickup_lng) <= c.dispatch_radius_km) end,
    'pendingReceipt', case when p.id is null then null else siosia_ride_json(p, p_user) end,
    -- 2.25 (V158): my ride with the oldest live time ask waiting for my answer; 2.26 (V162): all of them
    'timeAsk', v_asks -> 0,
    'timeAsks', v_asks,
    'bookings', (select count(*) from rides x where x.status = 'scheduled' and x.rider_id = p_user),
    'driverBookings', (select count(*) from rides x where x.status = 'scheduled' and x.driver_id = p_user),
    'hasProfile', exists (select 1 from profiles where user_id = p_user and not deleted),
    'standby', coalesce((select standby_until > now() from driver_status where user_id = p_user), false),
    -- 2.18 (RIDE-5, V137): that standby a booked ride switched on (the app does not resume it by itself)
    'standbyBooked', coalesce((select standby_until > now() and standby_ride is not null from driver_status where user_id = p_user), false),
    'openBookings', case when siosia_master_role(p_user) = 'rider'
                           or not exists (select 1 from vehicles where user_id = p_user) then 0 else
      (select count(*) from rides x where x.status = 'scheduled' and x.driver_id is null
          and x.rider_id <> p_user and not (p_user = any (x.excluded)) and siosia_same_realm(p_user, x.rider_id)) end,
    -- 2.0 (V22): requests waiting for my answer (a series counts once), upcoming items, the next one.
    'toAnswer', (select count(distinct coalesce(series_id, id)) from appointments
                  where provider_id = p_user and status = 'requested' and starts_at > now())
                -- 2.14 (FR-339, V93): + changes the other party proposed to me
              -- 2.20 (FR-412): the other side than the proposer's — its party or their family
              + (select count(*) from appointment_changes ch join appointments a on a.id = ch.appointment_id
                  where ch.status = 'proposed' and siosia_appt_side(a, p_user) is not null
                    and siosia_appt_side(a, ch.proposed_by) is distinct from siosia_appt_side(a, p_user)),
    -- 2.1 (FR-161): others' open requests I could take (a series counts once) — the S1 badge.
    'openRequests', (select count(*) from siosia_open_rows(p_user)),
    -- 2.3 (FR-221): unread chat messages across my rooms (the S1 badge).
    'unreadChats', siosia_unread_total(p_user),
    -- 2.9 (FR-312): unread notifications (the bell's badge).
    'unreadNotifications', (select count(*) from notifications n
                             where n.user_id = p_user and n.read_at is null and n.created_at > now() - interval '60 days'),
    -- 2.6: family invitations to me and contract proposals my side should answer (the S1 notice).
    'familyPending', (select count(*) from family_invites i
                       where siosia_same_person(i.to_user, p_user) and i.status = 'pending' and now() < i.created_at + interval '7 days')
                   + (select count(*) from contracts k where k.status = 'proposed' and siosia_contract_answers(p_user, k)),
    'planned', (select count(*) from appointments
                 where (client_id = p_user or provider_id = p_user) and status in ('requested', 'accepted')
                   and starts_at + make_interval(mins => duration_min) > now())
             + (select count(*) from rides x
                 where (x.rider_id = p_user or x.driver_id = p_user)
                   and x.status in ('scheduled', 'requested', 'accepted', 'arrived', 'in_progress')
                   and not (x.appointment_id is not null and x.rider_id = p_user)),
    'nextPlanned', (select jsonb_build_object('kind', n.k, 'at', siosia_ms(n.t), 'serviceId', n.sid,
                                              'title', siosia_service_name(n.sid, coalesce((select language from profiles where user_id = p_user), 'en')))
                      from (select 'appointment' as k, a.starts_at as t, a.service_id as sid from appointments a
                             where (a.client_id = p_user or a.provider_id = p_user) and a.status in ('requested', 'accepted')
                               and a.starts_at + make_interval(mins => a.duration_min) > now()
                            union all
                            select 'ride', x.scheduled_for, 'ride' from rides x
                             where (x.rider_id = p_user or x.driver_id = p_user) and x.status = 'scheduled'
                               and not (x.appointment_id is not null and x.rider_id = p_user)) n
                     order by n.t limit 1));
end $$;

-- Declined / lapsed cards on still-open requests become offerable again (same round).
create or replace function public.siosia_clear_decisions(p_driver uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update offers o set status = 'withdrawn', decided_at = now()
    from rides x
   where o.ride_id = x.id and o.driver_id = p_driver and o.status in ('declined','timed_out')
     and x.status = 'requested' and x.round = o.round;
end $$;

-- Membership: the invite code was entered on a device, or it joined through a master link that is
-- still switched on. p_device null = on any device.
create or replace function public.siosia_member_ok(p_user uuid, p_device text default null)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from memberships mb left join master_profiles m on m.id = mb.via_master
                  where mb.user_id = p_user and (p_device is null or mb.device_id = p_device)
                    and (mb.via_master is null or m.active));
$$;

-- 2.7 (V67): a master profile's phones are one person in the member list and the catalog — its
-- newest account stands for it (created_at, then user_id), and its own other phones do not list it.
create or replace function public.siosia_listed(p_user uuid, p_viewer uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((
    select p.master_id is null
        or (p.master_id is distinct from (select v.master_id from profiles v where v.user_id = p_viewer and not v.deleted)
            and not exists (select 1 from profiles o
                             where o.master_id = p.master_id and not o.deleted and o.user_id <> p.user_id
                               and siosia_member_ok(o.user_id) and siosia_same_realm(p_viewer, o.user_id)
                               -- 2.9 (V72): the phone seen most recently (else the newest) stands for it
                               and (coalesce(o.seen_at, o.created_at), o.created_at, o.user_id)
                                 > (coalesce(p.seen_at, p.created_at), p.created_at, p.user_id)))
      from profiles p where p.user_id = p_user), true);
$$;

-- 2.9 (V72): every phone (account) of a person — the master profile's members, else just them.
-- (siosia_same_person, its pair, is defined with the realm helpers: 2.17's chat helpers use it early.)
create or replace function public.siosia_person_accounts(p_user uuid)
returns uuid[] language sql stable security definer set search_path = public as $$
  select array(select p_user union
               select o.user_id from profiles me join profiles o on o.master_id = me.master_id
                where me.user_id = p_user and me.master_id is not null and not me.deleted and not o.deleted
                  and siosia_member_ok(o.user_id));
$$;

-- 2.12 (FR-329, V86): the caller holds an anonymous session while the deployment asks for accounts.
create or replace function public.siosia_anon_blocked()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
     and coalesce((select auth_mode from app_config where id = 1), 'anonymous') = 'accounts';
$$;

-- 2.12 (FR-327, V85): this account was merged into a signed-in account (frozen: account_merged).
create or replace function public.siosia_merged_away(p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where user_id = p_user and merged_into is not null);
$$;

-- 2.12: at most 20 phones are recorded per person — a device id is the caller's to choose, so a
-- loop of made-up ids must not grow the table. A device already recorded always counts.
create or replace function public.siosia_device_room(p_user uuid, p_device text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from memberships where user_id = p_user and device_id = p_device)
      or (select count(*) from memberships where user_id = p_user) < 20;
$$;

-- Caller checks without the 2.12 account rules: siosia_create_transfer uses it, so an anonymous
-- straggler can still hand its account over to the account it signs in with. Error code or null.
create or replace function public.siosia_guard_any(p_need_profile boolean)
returns text language plpgsql stable security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then return 'forbidden'; end if;
  if not siosia_member_ok(v_uid) then return 'not_member'; end if;
  if p_need_profile and not exists (select 1 from profiles where user_id = v_uid and not deleted) then
    return 'no_profile';
  end if;
  return null;
end $$;

-- Caller checks shared by every client function. Returns an error code or null. 2.12: a merged-away
-- account is frozen, and an anonymous session must sign in once the deployment asks for accounts.
create or replace function public.siosia_guard(p_need_profile boolean)
returns text language plpgsql stable security definer set search_path = public as $$
begin
  if siosia_merged_away(auth.uid()) then return 'account_merged'; end if;
  if siosia_anon_blocked() then return 'sign_in_required'; end if;
  return siosia_guard_any(p_need_profile);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Client API (called through supabase.rpc). Every function returns {ok: …} or {error: code}.
-- ---------------------------------------------------------------------------------------------

create or replace function public.siosia_config()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'tariff', jsonb_build_object('base', fare_base, 'perKm', fare_per_km, 'perMin', fare_per_min,
                                 'minimum', fare_minimum, 'currency', currency),
    'timers', jsonb_build_object('offerS', offer_timeout_s, 'expiryS', request_expiry_s, 'noShowS', no_show_wait_s,
                                 'retryS', offer_retry_s),
    'booking', jsonb_build_object('minLeadMin', booking_min_lead_min, 'maxDays', booking_max_days,
                                  'leadMin', booking_lead_min, 'openMin', booking_open_min, 'maxOpen', booking_max_open),
    'services', coalesce((select jsonb_agg(x.e order by x.ord)
                            from jsonb_array_elements(coalesce(services, '[]'::jsonb)) with ordinality as x(e, ord)
                           where coalesce((x.e ->> 'enabled')::boolean, false)), '[]'::jsonb),
    'appointment', jsonb_build_object('reminderMin', to_jsonb(appt_reminder_min), 'seriesMaxDays', appt_series_max_days,
                                      'seriesMaxCount', appt_series_max_count),
    'calendarUrl', calendar_function_url,
    'serviceArea', case when service_lat is null or service_lng is null or service_radius_km is null then null
                        else jsonb_build_object('lat', service_lat, 'lng', service_lng, 'radiusKm', service_radius_km) end,
    'dispatchRadiusKm', dispatch_radius_km,
    'maxTripKm', max_trip_km,
    'timezone', timezone,
    'standbyHours', driver_standby_h,
    'operatorContact', operator_contact,
    'vapidPublicKey', (select vapid_public from app_secrets where id = 1),
    -- 2.12: read before any session exists (granted to anon), so a phone knows how to sign in
    'authMode', auth_mode,
    'emailSignIn', email_sign_in,
    'googleSignIn', google_sign_in,
    'membershipMode', membership_mode,
    -- What this database can do beyond 2.12.1: the app turns those parts on only then (V89).
    'features', jsonb_build_array('customPrice', 'reactions', 'changes', 'pastMoves', 'chats', 'settleCheck', 'settlePeriod', 'paidUndo',
                                'familyPreview', 'contractPreview', 'conversations', 'direct', 'historyPages',
                                -- 2.18 (FR-395): the rider's End ride (siosia_rider_end)
                                'riderEnd',
                                -- 2.18 (FR-400): the change kind not_held; (FR-404) siosia_answer_change with p_change
                                'notHeld', 'changeId',
                                -- 2.20 (FR-412, FR-413): the family acts for its side (changes, heading home)
                                'familyActs',
                                -- 2.21 (FR-414): the client's side books the provider's ride home (siosia_book_ride_for)
                                'rideFor',
                                -- 2.23 (FR-416): dobry Pancio clears ride prices at 0 (services-only net)
                                'ridesCleared',
                                -- 2.24 (FR-418): heading home ends a running childcare appointment
                                'comingEnd',
                                -- 2.25 (FR-420–422): a new pickup time by agreement (siosia_ask_ride_time)
                                'rideTime',
                                -- 2.26 (FR-424): the driver says "running late" (siosia_running_late)
                                'runningLate'))
  from app_config where id = 1;
$$;

-- Operator only (SQL editor / service role): sets the invite code, stored as a bcrypt hash.
create or replace function public.siosia_set_invite_code(p_code text)
returns text language plpgsql security definer set search_path = public, extensions as $$
begin
  if char_length(siosia_norm_code(p_code)) < 4 then raise exception 'Invite code must have at least 4 characters'; end if;
  update app_secrets set invite_code_hash = crypt(siosia_norm_code(p_code), gen_salt('bf', 8)) where id = 1;
  return 'Invite code set. Share it with your pilot group.';
end $$;

-- Operator only (SQL editor), 2.7 (V66): the test invite code for the live smoke tests; null removes it.
create or replace function public.siosia_set_test_invite_code(p_code text)
returns text language plpgsql security definer set search_path = public, extensions as $$
begin
  if p_code is null then
    update app_secrets set test_invite_code_hash = null where id = 1;
    return 'Test invite code removed.';
  end if;
  if char_length(siosia_norm_code(p_code)) < 4 then raise exception 'Test invite code must have at least 4 characters'; end if;
  if exists (select 1 from app_secrets where id = 1 and crypt(siosia_norm_code(p_code), invite_code_hash) = invite_code_hash) then
    raise exception 'The test invite code must differ from the invite code';
  end if;
  update app_secrets set test_invite_code_hash = crypt(siosia_norm_code(p_code), gen_salt('bf', 8)) where id = 1;
  return 'Test invite code set. Accounts that join with it are test accounts.';
end $$;

-- Operator only, 2.7 (V66): moves an account (by public id) into the sandbox or out of it.
create or replace function public.siosia_set_sandbox(p_public text, p_on boolean)
returns text language plpgsql security definer set search_path = public as $$
declare v_uid uuid;
begin
  select user_id into v_uid from profiles where public_id = p_public;
  if v_uid is null then raise exception 'No profile with public id %', p_public; end if;
  update memberships set sandbox = coalesce(p_on, false) where user_id = v_uid;
  perform siosia_notify(v_uid);
  return case when coalesce(p_on, false) then 'Now a test account.' else 'Now a real account.' end;
end $$;

create or replace function public.siosia_join(p_code text, p_device text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_uid uuid := auth.uid(); v_hash text; v_test text; v_sandbox boolean;
begin
  if v_uid is null then return siosia_err('forbidden'); end if;
  -- 2.12 (V86): an anonymous session cannot join once accounts are required; a merged-away
  -- account is not brought back by the invite code (its phone signs in instead).
  if siosia_anon_blocked() then return siosia_err('sign_in_required'); end if;
  if siosia_merged_away(v_uid) then return siosia_err('already_merged'); end if;
  if coalesce(char_length(p_device), 0) not between 1 and 80 then return siosia_err('bad_input'); end if;
  if (select count(*) from invite_failures where user_id = v_uid and at > now() - interval '1 hour') >= 10 then
    return siosia_err('rate_limited');
  end if;
  select invite_code_hash, test_invite_code_hash into v_hash, v_test from app_secrets where id = 1;
  -- 2.7 (V66): the test code admits too, into the sandbox (once in it, an account stays there).
  v_sandbox := v_test is not null and crypt(siosia_norm_code(p_code), v_test) = v_test;
  if not v_sandbox and (v_hash is null or crypt(siosia_norm_code(p_code), v_hash) <> v_hash) then
    insert into invite_failures (user_id) values (v_uid);
    return siosia_err('bad_invite');
  end if;
  if siosia_device_room(v_uid, p_device) then
    insert into memberships (user_id, device_id, sandbox) values (v_uid, p_device, v_sandbox)
    on conflict (user_id, device_id) do update set sandbox = memberships.sandbox or excluded.sandbox;
  else
    update memberships set sandbox = sandbox or v_sandbox where user_id = v_uid; -- 2.12: 20 phones recorded
  end if;
  return siosia_ok('true'::jsonb);
end $$;

-- A driver master's complete vehicle (with plate) on a user's account.
create or replace function public.siosia_apply_master_vehicle(p_user uuid, v jsonb)
returns void language sql security definer set search_path = public as $$
  insert into vehicles (user_id, make, model, colour, plate, seats)
  values (p_user, v ->> 'make', v ->> 'model', v ->> 'colour', upper(v ->> 'plate'), (v ->> 'seats')::int)
  on conflict (user_id) do update set make = excluded.make, model = excluded.model, colour = excluded.colour,
                                      plate = excluded.plate, seats = excluded.seats, updated_at = now();
$$;

-- A place {lat, lng, label} as stored for default pickups / dropoffs (null is fine). Never null
-- itself: a missing lat or lng is false (a null here used to let such a place through). A
-- coordinate is 0 or at least 1e-300 in size (a smaller one fails its float8 cast); any label
-- that is not blank is fine, however long (geocoded ones can be): siosia_clean_place cuts it.
create or replace function public.siosia_valid_place(p jsonb)
returns boolean language sql immutable as $$
  select p is null or coalesce(jsonb_typeof(p -> 'lat') = 'number' and jsonb_typeof(p -> 'lng') = 'number'
                               and abs((p ->> 'lat')::numeric) <= 90 and abs((p ->> 'lng')::numeric) <= 180
                               and ((p ->> 'lat')::numeric = 0 or abs((p ->> 'lat')::numeric) >= 1e-300)
                               and ((p ->> 'lng')::numeric = 0 or abs((p ->> 'lng')::numeric) >= 1e-300)
                               and btrim(coalesce(p ->> 'label', '')) <> '', false);
$$;

-- A valid place as stored: just {lat, lng, label}, the label trimmed and cut to 120 characters
-- (twin of cleanPlace), never the caller's JSON.
create or replace function public.siosia_clean_place(p jsonb)
returns jsonb language sql immutable as $$
  select jsonb_build_object('lat', (p ->> 'lat')::float8, 'lng', (p ->> 'lng')::float8, 'label', left(btrim(p ->> 'label'), 120));
$$;

-- Opens a master profile from its link: this device's user becomes that profile (nickname, icon,
-- fixed fare, rider only). The link replaces the invite code; wrong tokens count as failed invite
-- attempts (same rate limit).
drop function if exists public.siosia_join_master(text, text, text);
create or replace function public.siosia_join_master(p_token text, p_device text, p_language text, p_replace boolean)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_uid uuid := auth.uid(); m master_profiles; v_old text; v_had boolean; v_keep uuid;
begin
  if v_uid is null then return siosia_err('forbidden'); end if;
  if siosia_anon_blocked() then return siosia_err('sign_in_required'); end if; -- 2.12 (V86)
  if siosia_merged_away(v_uid) then return siosia_err('already_merged'); end if;
  if coalesce(char_length(p_device), 0) not between 1 and 80 then return siosia_err('bad_input'); end if;
  if (select count(*) from invite_failures where user_id = v_uid and at > now() - interval '1 hour') >= 10 then
    return siosia_err('rate_limited');
  end if;
  select * into m from master_profiles
   where token_hash = encode(digest(btrim(coalesce(p_token, '')), 'sha256'), 'hex') and active;
  if m.id is null then
    insert into invite_failures (user_id) values (v_uid);
    return siosia_err('bad_link');
  end if;
  -- 2.12 (FR-328): a closed link. A phone already on this profile (an old bookmark, the Home Screen
  -- launch address) changes nothing and hears nothing; anyone else gets bad_link — never counted as
  -- a failed attempt, so a bookmark cannot lock a person out of joining or moving their account.
  if not m.joinable then
    if exists (select 1 from profiles where user_id = v_uid and not deleted and master_id = m.id) then
      return siosia_ok(siosia_profile_json(v_uid) || '{"noop": true}'::jsonb);
    end if;
    return siosia_err('bad_link');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  if exists (select 1 from rides where driver_id = v_uid and status in ('accepted','arrived','in_progress')) then
    return siosia_err('active_trip');
  end if;
  if exists (select 1 from rides where rider_id = v_uid and status in ('requested','accepted','arrived','in_progress')) then
    return siosia_err('active_ride');
  end if;
  -- Replacing another profile on this account (a nickname of its own, or another master) needs the
  -- user's explicit confirmation.
  if not coalesce(p_replace, false)
     and exists (select 1 from profiles where user_id = v_uid and not deleted and master_id is distinct from m.id) then
    return siosia_err('has_profile');
  end if;
  perform siosia_go_offline(v_uid);
  -- Review of 2.17 (V126): a phone that becomes another person leaves its General threads with the
  -- person it was — another phone of its old master profile takes them (siosia_move_threads); with no
  -- such phone (a profile of its own, or the last phone) they go, as when a profile is deleted. Never
  -- does the new person's other phones read what this account wrote as someone else.
  select p.master_id, true into v_old, v_had from profiles p where p.user_id = v_uid and not p.deleted;
  if coalesce(v_had, false) and v_old is distinct from m.id then
    select p.user_id into v_keep from profiles p
     where v_old is not null and p.master_id = v_old and p.user_id <> v_uid and not p.deleted and siosia_member_ok(p.user_id)
     order by p.created_at, p.user_id limit 1;
    if v_keep is not null then perform siosia_move_threads(v_uid, v_keep);
    else delete from direct_threads d where v_uid in (d.a, d.b); end if;
  end if;
  if siosia_device_room(v_uid, p_device) then
    insert into memberships (user_id, device_id, via_master) values (v_uid, p_device, m.id)
    on conflict (user_id, device_id) do update
      set via_master = case when memberships.via_master is null then null else excluded.via_master end;
  end if;
  insert into profiles (user_id, nickname, language, master_id)
  values (v_uid, m.nickname, case when p_language = 'pl' then 'pl' else 'en' end, m.id)
  on conflict (user_id) do update set nickname = excluded.nickname, master_id = excluded.master_id, deleted = false;
  if m.role = 'driver' and m.vehicle ? 'plate' then perform siosia_apply_master_vehicle(v_uid, m.vehicle); end if;
  perform siosia_notify(v_uid);
  return siosia_ok(siosia_profile_json(v_uid));
end $$;

-- A one-time code (30 min) that lets another app or phone take over this profile. 2.12: also the
-- way an anonymous account hands itself to the account its phone signs in with (siosia_absorb), so
-- it works for an anonymous session even once accounts are required (siosia_guard_any).
create or replace function public.siosia_create_transfer()
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_err text := siosia_guard_any(true); v_uid uuid := auth.uid();
  v_alpha text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; v_raw text := ''; b bytea := gen_random_bytes(8);
  v_exp timestamptz := now() + interval '30 minutes';
begin
  if v_err is not null then return siosia_err(v_err); end if;
  delete from account_transfers where user_id = v_uid or expires_at < now();
  for i in 0..7 loop
    v_raw := v_raw || substr(v_alpha, (get_byte(b, i) % 32) + 1, 1);
  end loop;
  insert into account_transfers (code_hash, user_id, expires_at)
  values (encode(digest(v_raw, 'sha256'), 'hex'), v_uid, v_exp);
  return siosia_ok(jsonb_build_object('code', substr(v_raw, 1, 4) || '-' || substr(v_raw, 5, 4),
                                      'expiresAt', siosia_ms(v_exp)));
end $$;

-- Redeems a code on this app/phone: the old account's profile, vehicle, history, ratings and master
-- link move here (the old app starts fresh). Another profile here is merged into it only when the
-- user confirmed (p_replace). Wrong codes count as failed invite attempts.
create or replace function public.siosia_redeem_transfer(p_code text, p_device text, p_replace boolean)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_uid uuid := auth.uid(); t account_transfers; v_old uuid; v_via text; v_hash text; v_photo text; k kids;
begin
  if v_uid is null then return siosia_err('forbidden'); end if;
  if siosia_anon_blocked() then return siosia_err('sign_in_required'); end if; -- 2.12 (V86)
  if siosia_merged_away(v_uid) then return siosia_err('already_merged'); end if;
  if coalesce(char_length(p_device), 0) not between 1 and 80 then return siosia_err('bad_input'); end if;
  if (select count(*) from invite_failures where user_id = v_uid and at > now() - interval '1 hour') >= 10 then
    return siosia_err('rate_limited');
  end if;
  v_hash := encode(digest(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'sha256'), 'hex');
  select * into t from account_transfers where code_hash = v_hash and expires_at > now();
  v_old := t.user_id;
  -- The old account must still have its profile and a valid membership (a revoked master link
  -- must not turn into a full membership here).
  if v_old is null or not exists (select 1 from profiles where user_id = v_old and not deleted)
     or not siosia_member_ok(v_old) then
    insert into invite_failures (user_id) values (v_uid);
    return siosia_err('bad_transfer');
  end if;
  -- 2.12 (V86): a signed-in account — or one other accounts were merged into — never moves to
  -- another session by a move code (its other phones and merged phones would lose it): this phone
  -- signs in with the same email or Google instead.
  if v_old <> v_uid and (exists (select 1 from auth.users where id = v_old and not coalesce(is_anonymous, true))
                         or exists (select 1 from profiles where merged_into = v_old)) then
    return siosia_err('sign_in_instead');
  end if;
  if v_old = v_uid then
    delete from account_transfers where code_hash = v_hash;
    return siosia_ok(siosia_profile_json(v_uid));
  end if;
  -- 2.12: a signed-in account (shared by its phones, holding what they brought in) never takes a
  -- move code — that would throw its own kids, family seat and bell away; it merges instead
  -- (Profile → "Merge another account here", siosia_absorb keeps both).
  if (auth.jwt() ->> 'is_anonymous') = 'false' or exists (select 1 from profiles where merged_into = v_uid) then
    return siosia_err('use_merge');
  end if;
  -- Both accounts, always in the same order (no deadlock with a concurrent move).
  perform pg_advisory_xact_lock(hashtextextended(least(v_old, v_uid)::text, 7));
  perform pg_advisory_xact_lock(hashtextextended(greatest(v_old, v_uid)::text, 7));
  -- Re-check under the locks: a second tap that waited here finds the code already used.
  select * into t from account_transfers where code_hash = v_hash and expires_at > now() for update;
  if t.user_id is distinct from v_old or not exists (select 1 from profiles where user_id = v_old and not deleted) then
    return siosia_err('bad_transfer');
  end if;
  perform siosia_sweep();
  if exists (select 1 from rides where status in ('requested','accepted','arrived','in_progress')
             and (rider_id in (v_old, v_uid) or driver_id in (v_old, v_uid))) then
    return siosia_err('active_ride');
  end if;
  if not coalesce(p_replace, false) and exists (select 1 from profiles where user_id = v_uid and not deleted) then
    return siosia_err('has_profile');
  end if;
  perform siosia_go_offline(v_old);
  perform siosia_go_offline(v_uid);
  update rides set rider_id = v_uid where rider_id = v_old;
  update rides set booked_by = v_uid where booked_by = v_old; -- 2.21
  update rides set driver_id = v_uid where driver_id = v_old;
  update rides set excluded = array_replace(excluded, v_old, v_uid) where v_old = any (excluded);
  update appointments set client_id = v_uid where client_id = v_old;
  update appointments set provider_id = v_uid where provider_id = v_old;
  update appointments set tip_by = v_uid where tip_by = v_old; -- 2.9
  update appointments set coming_by = v_uid where coming_by = v_old; -- 2.20
  update appointment_series set client_id = v_uid where client_id = v_old;
  update appointment_series set provider_id = v_uid where provider_id = v_old;
  -- Both accounts may hold a card for the same ride, or have rated the same ride: keep the new one.
  delete from offers o using offers n
   where o.driver_id = v_old and n.driver_id = v_uid and n.ride_id = o.ride_id and n.round = o.round;
  delete from ratings g using ratings n
   where g.from_user = v_old and n.from_user = v_uid and n.ride_id = g.ride_id;
  update offers set driver_id = v_uid where driver_id = v_old;
  delete from ratings g using ratings n
   where g.from_user = v_old and n.from_user = v_uid and n.appointment_id = g.appointment_id;
  update ratings set from_user = v_uid where from_user = v_old;
  update ratings set to_user = v_uid where to_user = v_old;
  -- 2.3 (V49): the kid ratings given, the messages sent and the chat presence come along and, like
  -- rides and ratings, a replaced profile's own rows of those merge (its presence yields to the
  -- newer row). The kids (their attachments and ratings hang on them) come along too, but a
  -- replaced profile is a deleted one (FR-200): its own kids go first, photos included, and the
  -- providers who expect them hear about it. The photos follow their rows: the object folders are
  -- keyed by the profile's public id, which moves with the profile row below, and ownership is
  -- read from the row that holds the path (siosia_photo_owner) — nothing to rewrite.
  for k in select * from kids where owner_id = v_uid loop
    perform siosia_notify_kid_providers(k.id); -- while the attachments still say who expects the kid
    if k.photo_path is not null then perform siosia_drop_photo_object(k.photo_path); end if;
  end loop;
  delete from kids where owner_id = v_uid;
  update kids set owner_id = v_uid where owner_id = v_old;
  update kid_ratings set from_user = v_uid where from_user = v_old;
  update messages set sender = v_uid where sender = v_old;
  perform siosia_move_threads(v_old, v_uid); -- 2.17 (V126): the General threads, duplicates joined
  update appointment_updates set author = v_uid where author = v_old; -- 2.5 (FR-235)
  -- 2.12.3: the reactions too; on an item both reacted to, the new account's stays.
  delete from reactions o using reactions n where o.user_id = v_old and n.user_id = v_uid and n.message_id = o.message_id;
  delete from reactions o using reactions n where o.user_id = v_old and n.user_id = v_uid and n.update_id = o.update_id;
  update reactions set user_id = v_uid where user_id = v_old;
  -- 2.6: a replaced profile leaves its family first (as a deleted one would); then the family, the
  -- invitations and the contracts follow the account.
  if exists (select 1 from profiles where user_id = v_uid and not deleted) then perform siosia_drop_from_families(v_uid); end if;
  delete from family_members where user_id = v_uid;
  update family_members set user_id = v_uid where user_id = v_old;
  update family_invites set from_user = v_uid where from_user = v_old;
  update family_invites set to_user = v_uid where to_user = v_old;
  update contracts set provider_id = v_uid where provider_id = v_old;
  update contracts set proposed_by = v_uid where proposed_by = v_old;
  update contracts set ended_by = v_uid where ended_by = v_old;
  update contracts set applied_by = v_uid where applied_by = v_old; -- 2.16
  update appointment_changes set proposed_by = v_uid where proposed_by = v_old; -- 2.14
  update member_invites set from_user = v_uid where from_user = v_old; -- 2.8: links made and used follow the account
  update member_invites set used_by = v_uid where used_by = v_old;
  delete from notifications where user_id = v_uid; -- 2.9: the bell follows the account
  update notifications set user_id = v_uid where user_id = v_old;
  -- 2.11: the settlements follow the account (a person's side is keyed by the user without a master)
  -- (2.16: settlement_items name appointments and rides, never a person — nothing to move)
  update settlements set by_user = v_uid where by_user = v_old;
  update settlements set with_user = v_uid where with_user = v_old;
  update settlements set comment_by = v_uid where comment_by = v_old;
  update settlements set from_party = 'p:' || v_uid::text where from_party = 'p:' || v_old::text;
  update settlements set to_party = 'p:' || v_uid::text where to_party = 'p:' || v_old::text;
  delete from chat_presence o using chat_presence n where o.user_id = v_old and n.user_id = v_uid and n.room = o.room;
  update chat_presence set user_id = v_uid where user_id = v_old;
  -- The replaced profile's row goes, and with it its photo: that object is dropped from the bucket.
  select photo_path into v_photo from profiles where user_id = v_uid;
  delete from profiles where user_id = v_uid;
  update profiles set user_id = v_uid where user_id = v_old;
  if v_photo is not null and v_photo is distinct from (select photo_path from profiles where user_id = v_uid) then
    perform siosia_drop_photo_object(v_photo);
  end if;
  if exists (select 1 from vehicles where user_id = v_old) then
    delete from vehicles where user_id = v_uid;
    update vehicles set user_id = v_uid where user_id = v_old;
  end if;
  delete from driver_status where user_id = v_old;
  -- This device becomes a member the way the old account was: invite code first, else its link.
  select via_master into v_via from memberships where user_id = v_old order by via_master nulls first limit 1;
  -- 2.7 (V66): a test account stays one on the new phone.
  insert into memberships (user_id, device_id, via_master, sandbox) values (v_uid, p_device, v_via, siosia_sandbox(v_old))
  on conflict (user_id, device_id) do update
    set via_master = case when memberships.via_master is null then null else excluded.via_master end,
        sandbox = memberships.sandbox or excluded.sandbox;
  delete from memberships where user_id = v_old;
  delete from account_transfers where user_id = v_old;
  delete from push_subscriptions where user_id = v_old;
  perform siosia_notify(v_old);
  perform siosia_notify(v_uid);
  return siosia_ok(siosia_profile_json(v_uid));
end $$;

-- Operator only (SQL editor): create or update a master profile and (re)set its link token. The
-- link is <app URL>#master=<token>; setting a new token makes the old link stop working.
--   p_role 'rider': p_fixed_fare (null = tariff), p_pickup / p_dropoff {lat, lng, label} defaults.
--   p_role 'driver': p_vehicle {make, model, colour, seats, plate?}.
drop function if exists public.siosia_set_master(text, text, text, text, numeric);
drop function if exists public.siosia_set_master(text, text, text, text, numeric, text, jsonb, jsonb, jsonb);
--   p_offers: catalog ids of kind "time" every phone on this profile offers (null = none; rides come with the vehicle).
create or replace function public.siosia_set_master(p_id text, p_token text, p_nickname text, p_icon text, p_fixed_fare numeric,
                                                    p_role text default 'rider', p_pickup jsonb default null,
                                                    p_dropoff jsonb default null, p_vehicle jsonb default null,
                                                    p_offers text[] default null)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare v_hash text := encode(digest(btrim(coalesce(p_token, '')), 'sha256'), 'hex'); u record;
begin
  if btrim(coalesce(p_token, '')) !~ '^[A-Za-z0-9_-]{16,128}$' then
    raise exception 'The link token must be 16-128 characters: letters, digits, - or _';
  end if;
  if p_role is null or p_role not in ('rider', 'driver') then raise exception 'p_role must be rider or driver'; end if;
  if not siosia_valid_place(p_pickup) or not siosia_valid_place(p_dropoff) then
    raise exception 'A place is {"lat": number, "lng": number, "label": "not blank, kept to 120 characters"}';
  end if;
  if p_vehicle is not null and (
       char_length(coalesce(p_vehicle ->> 'make', '')) not between 1 and 30
       or char_length(coalesce(p_vehicle ->> 'model', '')) not between 1 and 30
       or char_length(coalesce(p_vehicle ->> 'colour', '')) not between 1 and 20
       or jsonb_typeof(p_vehicle -> 'seats') <> 'number' or (p_vehicle ->> 'seats')::numeric not between 1 and 6
       or (p_vehicle ? 'plate' and char_length(coalesce(p_vehicle ->> 'plate', '')) not between 2 and 12)) then
    raise exception 'A vehicle is {"make", "model", "colour", "seats": 1-6, "plate"?: 2-12 characters}';
  end if;
  if p_offers is not null and exists (select 1 from unnest(p_offers) x
                                       where siosia_service(x) is null or siosia_service(x) ->> 'kind' <> 'time') then
    raise exception 'p_offers lists catalog ids of kind "time"';
  end if;
  -- A new token retires the old link: phones that joined only through it must open the new one.
  delete from memberships mb using master_profiles m
   where mb.via_master = m.id and m.id = p_id and m.token_hash <> v_hash;
  insert into master_profiles (id, token_hash, nickname, icon, fixed_fare, active, role, default_pickup, default_dropoff, vehicle, offers)
  values (p_id, v_hash, btrim(p_nickname), nullif(btrim(coalesce(p_icon, '')), ''),
          p_fixed_fare, true, p_role,
          case when p_pickup is null then null else siosia_clean_place(p_pickup) end,
          case when p_dropoff is null then null else siosia_clean_place(p_dropoff) end, p_vehicle, p_offers)
  on conflict (id) do update set token_hash = excluded.token_hash, nickname = excluded.nickname, icon = excluded.icon,
                                  fixed_fare = excluded.fixed_fare, active = true, role = excluded.role,
                                  default_pickup = excluded.default_pickup, default_dropoff = excluded.default_dropoff,
                                  vehicle = excluded.vehicle, offers = excluded.offers;
  update profiles set nickname = btrim(p_nickname) where master_id = p_id and not deleted;
  -- Phones already on this profile follow its role: riders leave the driver seat; drivers get the
  -- preset vehicle when it is complete.
  for u in select user_id from profiles where master_id = p_id and not deleted loop
    if p_role = 'rider' and not exists (select 1 from rides where driver_id = u.user_id
                                         and status in ('accepted','arrived','in_progress')) then
      perform siosia_go_offline(u.user_id);
    elsif p_role = 'driver' and p_vehicle ? 'plate' then
      perform siosia_apply_master_vehicle(u.user_id, p_vehicle);
    end if;
  end loop;
  return format('Master profile %s is ready. Share <app URL>#master=<token>.', p_id);
end $$;

-- 2.12 (FR-007 amended): membership is the person's, on every phone — the device argument stays
-- for installed apps that still send it (v1 signatures kept), but no longer narrows the answer.
-- An anonymous session that must sign in, or a merged-away account, is not a member here.
create or replace function public.siosia_is_member(p_device text)
returns boolean language sql stable security definer set search_path = public as $$
  select siosia_member_ok(auth.uid()) and not siosia_anon_blocked() and not siosia_merged_away(auth.uid());
$$;

create or replace function public.siosia_get_profile()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(false);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(siosia_profile_json(auth.uid()));
end $$;

create or replace function public.siosia_save_profile(p_nickname text, p_language text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(false); v_nick text := btrim(coalesce(p_nickname, ''));
begin
  if v_err is not null then return siosia_err(v_err); end if;
  -- A master profile's nickname is set by the operator; only the language changes here.
  select coalesce(m.nickname, p.nickname, v_nick) into v_nick
    from (select 1) one
    left join profiles p on p.user_id = auth.uid() and not p.deleted and p.master_id is not null
    left join master_profiles m on m.id = p.master_id;
  if char_length(v_nick) not between 2 and 20 then return siosia_err('bad_nickname'); end if;
  insert into profiles (user_id, nickname, language)
  values (auth.uid(), v_nick, case when p_language = 'pl' then 'pl' else 'en' end)
  on conflict (user_id) do update set nickname = excluded.nickname, language = excluded.language, deleted = false;
  perform siosia_link_family_invites(auth.uid()); -- 2.8 (FR-302): who invited me by link asks me into their family
  return siosia_ok(siosia_profile_json(auth.uid()));
end $$;

create or replace function public.siosia_get_vehicle()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(false);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(siosia_vehicle_json(auth.uid()));
end $$;

create or replace function public.siosia_save_vehicle(p_make text, p_model text, p_colour text, p_plate text, p_seats int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true);
  v_make text := btrim(coalesce(p_make, '')); v_model text := btrim(coalesce(p_model, ''));
  v_colour text := btrim(coalesce(p_colour, '')); v_plate text := upper(btrim(coalesce(p_plate, '')));
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if siosia_master_role(auth.uid()) = 'rider' then return siosia_err('rider_only'); end if;
  if char_length(v_make) not between 1 and 30 or char_length(v_model) not between 1 and 30
     or char_length(v_colour) not between 1 and 20 or char_length(v_plate) not between 2 and 12
     or p_seats is null or p_seats not between 1 and 6 then
    return siosia_err('bad_vehicle');
  end if;
  insert into vehicles (user_id, make, model, colour, plate, seats)
  values (auth.uid(), v_make, v_model, v_colour, v_plate, p_seats)
  on conflict (user_id) do update set make = excluded.make, model = excluded.model, colour = excluded.colour,
                                      plate = excluded.plate, seats = excluded.seats, updated_at = now();
  return siosia_ok(siosia_vehicle_json(auth.uid()));
end $$;

-- 2.1 (FR-170, V38): the car's colour from the car icon — its name in the driver's words (riders
-- read it) and the paint the icon is drawn in (#rrggbb, any case, kept lowercase). The rest of the
-- vehicle stays; siosia_save_vehicle keeps the paint.
create or replace function public.siosia_set_car_colour(p_colour text, p_paint text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_colour text := btrim(coalesce(p_colour, ''));
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if siosia_master_role(v_uid) = 'rider' then return siosia_err('rider_only'); end if;
  if not exists (select 1 from vehicles where user_id = v_uid) then return siosia_err('no_vehicle'); end if;
  if char_length(v_colour) not between 1 and 20 or coalesce(p_paint, '') !~* '^#[0-9a-f]{6}$' then
    return siosia_err('bad_vehicle');
  end if;
  update vehicles set colour = v_colour, paint = lower(p_paint), updated_at = now() where user_id = v_uid;
  perform siosia_notify(v_uid);
  return siosia_ok(siosia_vehicle_json(v_uid));
end $$;

-- Delete = anonymise (nickname "Deleted user"), remove vehicle and memberships (§9 retention).
create or replace function public.siosia_delete_profile()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r record; a appointments; v_ids uuid[]; v_given rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if exists (select 1 from rides where status in ('requested','accepted','arrived','in_progress')
             and (rider_id = v_uid or driver_id = v_uid)) then
    return siosia_err('active_ride');
  end if;
  -- 2.0 (FR-142): upcoming appointments in either role end (system, user_gone), their rides follow,
  -- and the other party is told once per appointment or series (an open request has none: 2.1).
  -- Finished ones are anonymised below.
  select array_agg(id) into v_ids from appointments
   where (client_id = v_uid or provider_id = v_uid) and status in ('requested', 'accepted');
  if v_ids is not null then
    update appointments set status = 'cancelled', ended_at = now(), cancelled_by = 'system', cancel_reason = 'user_gone'
     where id = any (v_ids);
    perform siosia_cascade_rides(v_ids);
    for a in select distinct on (coalesce(series_id, id)) * from appointments where id = any (v_ids)
             order by coalesce(series_id, id), starts_at loop
      perform siosia_push_appt(case when a.client_id = v_uid then a.provider_id else a.client_id end, 'appt_cancelled', a.id,
                               siosia_appt_params(a) || jsonb_build_object('who', siosia_nick(v_uid))
                               || case when a.series_id is null then '{}'::jsonb else jsonb_build_object('from', a.starts_at,
                                    'left', (select count(*) from appointments x where x.series_id = a.series_id and x.id = any (v_ids))) end);
    end loop;
  end if;
  update appointment_series set status = 'cancelled'
   where (client_id = v_uid or provider_id = v_uid) and status in ('requested', 'answered');
  -- 2.14 (FR-336): pending changes of my appointments end (a done one's new length too).
  update appointment_changes x set status = 'withdrawn', answered_at = now()
    from appointments y
   where y.id = x.appointment_id and x.status = 'proposed' and (y.client_id = v_uid or y.provider_id = v_uid);
  for r in select id, driver_id, scheduled_for, pickup_label from rides
           where rider_id = v_uid and status = 'scheduled' and driver_id is not null loop
    perform siosia_push(r.driver_id, 'booking_cancelled', r.id,
                        jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'reason', 'rider'));
  end loop;
  for r in select id, rider_id, scheduled_for from rides where driver_id = v_uid and status = 'scheduled' loop
    perform siosia_push(r.rider_id, 'booking_released', r.id, jsonb_build_object('at', r.scheduled_for));
  end loop;
  update rides set status = 'cancelled', ended_at = now(), cancelled_by = 'rider'
   where rider_id = v_uid and status = 'scheduled';
  -- 2.18 (RIDE-3, V136): a booking given back with the profile is offered to the other drivers again.
  for v_given in update rides set driver_id = null where driver_id = v_uid and status = 'scheduled' returning * loop
    perform siosia_announce_booking(v_given, v_uid);
  end loop;
  -- 2.6 (FR-252, FR-263): I leave my family; my contracts as a provider end; my invitations go.
  perform siosia_drop_from_families(v_uid);
  perform siosia_go_offline(v_uid);
  delete from vehicles where user_id = v_uid;
  delete from memberships where user_id = v_uid;
  delete from push_subscriptions where user_id = v_uid;
  delete from notifications where user_id = v_uid; -- 2.9
  -- 2.3 (FR-200, V44, V49): the kids go with the profile — their attachments and ratings by cascade
  -- — so do the messages sent, the chat presence and every photo object of this account: each
  -- object a row holds (a merged account's kid may sit under a former folder), then whatever is
  -- left under this profile's folders (the app removed the files; this drops any row left).
  for r in select photo_path as p from kids where owner_id = v_uid and photo_path is not null
           union all select photo_path from profiles where user_id = v_uid and photo_path is not null
           union all select photo_path from appointment_updates where author = v_uid and photo_path is not null loop
    perform siosia_drop_photo_object(r.p);
  end loop;
  perform siosia_drop_photo_objects(v_uid);
  delete from kids where owner_id = v_uid;
  delete from messages where sender = v_uid;
  delete from direct_threads d where v_uid in (d.a, d.b); -- 2.17 (V126): my General threads, their messages by cascade
  delete from appointment_updates where author = v_uid; -- 2.5 (FR-235): my updates and their photos (dropped above)
  delete from reactions where user_id = v_uid; -- 2.12.3: mine (those on my messages and updates went with them)
  delete from chat_presence where user_id = v_uid;
  update profiles set nickname = 'Deleted user', deleted = true, master_id = null, offers = '{}', home = null, photo_path = null
   where user_id = v_uid;
  return siosia_ok('true'::jsonb);
end $$;

create or replace function public.siosia_my_state()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(false);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  -- 2.9 (V72): this phone is in use (at most once a minute).
  update profiles set seen_at = now()
   where user_id = auth.uid() and not deleted and (seen_at is null or seen_at < now() - interval '1 minute');
  return siosia_ok(siosia_state_json(auth.uid()));
end $$;

create or replace function public.siosia_get_ride(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(false); r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into r from rides where id = p_ride and (rider_id = auth.uid() or driver_id = auth.uid());
  if r.id is null then return siosia_err('not_found'); end if;
  return siosia_ok(siosia_ride_json(r, auth.uid()));
end $$;

create or replace function public.siosia_history()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(false);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(coalesce((
    select jsonb_agg(siosia_ride_json(x, auth.uid()) order by x.requested_at desc)
    from (select * from rides where (rider_id = auth.uid() or driver_id = auth.uid()) and status <> 'scheduled'
          order by requested_at desc limit 50) x), '[]'::jsonb));
end $$;

-- FR-063: completed rides only, in the deployment's timezone.
create or replace function public.siosia_earnings()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(false); c app_config; v_today date; v jsonb;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into c from app_config where id = 1;
  v_today := (now() at time zone c.timezone)::date;
  select jsonb_build_object(
    'todayTotal', coalesce(sum(fare) filter (where (ended_at at time zone c.timezone)::date = v_today), 0),
    'todayCount', count(*) filter (where (ended_at at time zone c.timezone)::date = v_today),
    'monthTotal', coalesce(sum(fare), 0),
    'monthCount', count(*),
    'currency', c.currency)
  into v
  from rides
  where driver_id = auth.uid() and status = 'completed'
    and date_trunc('month', ended_at at time zone c.timezone) = date_trunc('month', now() at time zone c.timezone);
  return siosia_ok(v);
end $$;

create or replace function public.siosia_request_ride(p_pickup jsonb, p_dropoff jsonb, p_est_km float8, p_est_min float8, p_fare_is_estimate boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_err text := siosia_guard(true); v_uid uuid := auth.uid(); c app_config; r rides;
  plat float8; plng float8; dlat float8; dlng float8; v_km float8; v_min float8; v_fixed numeric;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if siosia_master_role(v_uid) = 'driver' then return siosia_err('driver_only'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  if exists (select 1 from rides where status in ('requested','accepted','arrived','in_progress')
             and (rider_id = v_uid or driver_id = v_uid)) then
    return siosia_err('active_ride');
  end if;
  if exists (select 1 from driver_status where user_id = v_uid and online) then
    -- FR-005 applies to a live driver session; a driver tab that died (silent > 12 s, no trip —
    -- checked above) must not block this user from riding, so close that stale session.
    if exists (select 1 from driver_status where user_id = v_uid and online and last_seen >= now() - interval '12 seconds') then
      return siosia_err('online_as_driver');
    end if;
    perform siosia_go_offline(v_uid);
  end if;
  begin
    plat := (p_pickup ->> 'lat')::float8;  plng := (p_pickup ->> 'lng')::float8;
    dlat := (p_dropoff ->> 'lat')::float8; dlng := (p_dropoff ->> 'lng')::float8;
  exception when others then return siosia_err('bad_input');
  end;
  if plat is null or plng is null or dlat is null or dlng is null
     or abs(plat) > 90 or abs(dlat) > 90 or abs(plng) > 180 or abs(dlng) > 180
     or p_est_km is null or p_est_min is null or p_est_km <= 0 or p_est_min < 0
     -- a day at most: a bigger one overflows est_min / the fare (NaN counts as bigger)
     or p_est_min > 1440 or p_est_km = 'Infinity'::float8 then
    return siosia_err('bad_input');
  end if;
  select * into c from app_config where id = 1;
  if c.service_lat is not null and c.service_lng is not null and c.service_radius_km is not null
     and siosia_km(c.service_lat, c.service_lng, plat, plng) > c.service_radius_km then
    return siosia_err('outside_area');
  end if;
  -- Never trust a route shorter than the straight line.
  v_km := greatest(p_est_km, siosia_km(plat, plng, dlat, dlng));
  if v_km > c.max_trip_km then return siosia_err('too_far'); end if;
  v_min := greatest(1, p_est_min);
  -- A master profile rides at its fixed fare, whatever the route.
  v_fixed := case when (siosia_master_of(v_uid)).role = 'rider' then (siosia_master_of(v_uid)).fixed_fare end;
  insert into rides (rider_id, pickup_lat, pickup_lng, pickup_label, dropoff_lat, dropoff_lng, dropoff_label,
                     est_km, est_min, fare, currency, fare_is_estimate)
  values (v_uid, plat, plng, left(btrim(coalesce(p_pickup ->> 'label', '')), 120),
          dlat, dlng, left(btrim(coalesce(p_dropoff ->> 'label', '')), 120),
          round(v_km::numeric, 1), round(v_min)::int,
          coalesce(v_fixed, siosia_fare(v_km::numeric, v_min::numeric)), c.currency,
          v_fixed is null and coalesce(p_fare_is_estimate, false))
  returning * into r;
  return siosia_ok(siosia_ride_json(r, v_uid));
exception when unique_violation then
  return siosia_err('active_ride');
end $$;

-- ---------------------------------------------------------------------------------------------
-- Rides booked in advance
-- ---------------------------------------------------------------------------------------------

create or replace function public.siosia_book_ride(p_pickup jsonb, p_dropoff jsonb, p_est_km float8, p_est_min float8,
                                                   p_fare_is_estimate boolean, p_scheduled_for timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  -- The rules (lead, horizon, booking_max_open open, 10 new a day, fare frozen) live in siosia_book_for.
  return siosia_book_for(v_uid, p_pickup, p_dropoff, p_est_km, p_est_min, p_fare_is_estimate, p_scheduled_for, null, null, false);
end $$;

-- My upcoming bookings, as rider or as the driver who took them, soonest first.
create or replace function public.siosia_bookings()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(false);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  return siosia_ok(coalesce((
    select jsonb_agg(siosia_ride_json(x, auth.uid()) order by x.scheduled_for)
      from rides x where x.status = 'scheduled' and (x.rider_id = auth.uid() or x.driver_id = auth.uid())), '[]'::jsonb));
end $$;

-- Bookings without a driver that this driver could take, soonest first, with the distance from
-- the position sent with the call (used for this answer only, never stored).
create or replace function public.siosia_open_bookings(p_lat float8, p_lng float8)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if siosia_master_role(v_uid) = 'rider' then return siosia_err('rider_only'); end if;
  if not exists (select 1 from vehicles where user_id = v_uid) then return siosia_err('no_vehicle'); end if;
  perform siosia_sweep();
  return siosia_ok(coalesce((
    select jsonb_agg(jsonb_build_object(
             'ride', siosia_ride_json(x, v_uid),
             'distanceKm', case when p_lat is null or p_lng is null or abs(p_lat) > 90 or abs(p_lng) > 180 then null
                                else round(siosia_km(p_lat, p_lng, x.pickup_lat, x.pickup_lng)::numeric, 1) end)
           order by x.scheduled_for)
      from rides x where x.status = 'scheduled' and x.driver_id is null and x.rider_id <> v_uid
                     and not (v_uid = any (x.excluded)) and siosia_same_realm(v_uid, x.rider_id)), '[]'::jsonb));
end $$;

-- A driver takes a booking in advance (atomic: one driver wins); no two overlapping ones.
create or replace function public.siosia_claim_booking(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if siosia_master_role(v_uid) = 'rider' then return siosia_err('rider_only'); end if;
  if not exists (select 1 from vehicles where user_id = v_uid) then return siosia_err('no_vehicle'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  select * into r from rides where id = p_ride;
  if r.id is null or r.rider_id = v_uid or v_uid = any (r.excluded) or not siosia_same_realm(v_uid, r.rider_id) then
    return siosia_err('not_found');
  end if;
  if r.status <> 'scheduled' or r.driver_id is not null then return siosia_err('taken'); end if;
  if exists (select 1 from rides x where x.status = 'scheduled' and x.driver_id = v_uid
             and abs(extract(epoch from x.scheduled_for - r.scheduled_for)) < (greatest(x.est_min, r.est_min) + 30) * 60) then
    return siosia_err('overlap');
  end if;
  update rides set driver_id = v_uid where id = p_ride and status = 'scheduled' and driver_id is null;
  if not found then return siosia_err('taken'); end if;
  -- A new driver starts a fresh thread: a previous driver's words never reach them (FR-223, V47).
  delete from messages where room = 'ride:' || p_ride::text;
  perform siosia_push(r.rider_id, 'booking_taken', r.id,
                      jsonb_build_object('at', r.scheduled_for, 'driver', siosia_nick(v_uid)));
  return siosia_ok('"won"'::jsonb);
end $$;

-- The driver gives a booking back (close to its time this counts as a driver cancellation).
create or replace function public.siosia_release_booking(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into r from rides where id = p_ride for update;
  if r.id is null or r.driver_id is distinct from v_uid then return siosia_err('not_found'); end if;
  if r.status <> 'scheduled' then return siosia_err('illegal_transition'); end if;
  if r.scheduled_for - now() < interval '60 minutes' then
    update profiles set driver_cancels = driver_cancels + 1 where user_id = v_uid;
  end if;
  -- 2.25: taken again by the same driver, an old time ask must not come back
  update rides set driver_id = null, time_ask = null where id = p_ride returning * into r;
  perform siosia_push(r.rider_id, 'booking_released', r.id, jsonb_build_object('at', r.scheduled_for));
  -- 2.18 (RIDE-3, FR-396, V136): offered again, as a new booking is — to everyone who could take it
  -- but the driver who gave it back — so "we offer it to other drivers again" is true.
  perform siosia_announce_booking(r, v_uid);
  return siosia_ok('true'::jsonb);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 2.25 (FR-420–422, V157, V158): a new pickup time by agreement. Twins of Engine.askRideTime /
-- answerRideTime. Lock order: the driver's advisory key (as claim_booking), then the ride's row.
-- ---------------------------------------------------------------------------------------------

-- At p_to the driver would run into another ride or an accepted appointment (not the ride's own) that
-- the ride at its old time (a ride for now: from now) did not. A ride already accepted or arrived keeps
-- both people busy until it ends: a booking of the driver (as driver) or of the rider (either role)
-- before that new end counts too, unless it was before the old one (twin of Engine.timeClash).
create or replace function public.siosia_time_clash(r public.rides, p_to timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from (
      select x.scheduled_for as s, x.scheduled_for + make_interval(mins => greatest(x.est_min, 1)) as e
        from rides x
       where x.id <> r.id and x.driver_id = r.driver_id and x.scheduled_for is not null
         and x.status in ('scheduled', 'accepted', 'arrived', 'in_progress')
      union all
      select a.starts_at, a.starts_at + make_interval(mins => a.duration_min)
        from appointments a
       where a.provider_id = r.driver_id and a.status = 'accepted' and a.id is distinct from r.appointment_id
    ) y, (select make_interval(mins => greatest(r.est_min, 1)) as len) l
    where p_to < y.e and y.s < p_to + l.len
      and not (coalesce(r.scheduled_for, now()) < y.e and y.s < coalesce(r.scheduled_for, now()) + l.len))
  or (r.status in ('accepted', 'arrived') and exists (
    select 1 from rides x
     where x.id <> r.id and x.status = 'scheduled'
       and (x.driver_id = r.driver_id or x.rider_id = r.rider_id or x.driver_id = r.rider_id)
       and x.scheduled_for < p_to + make_interval(mins => greatest(r.est_min, 1))
       and x.scheduled_for >= coalesce(r.scheduled_for, now()) + make_interval(mins => greatest(r.est_min, 1))));
$$;

-- 2.26 (V160): minutes after its appointment's start that a ride there, picked up at p_at, arrives
-- (twin of Engine.lateMin / lateForStart).
create or replace function public.siosia_late_min(r public.rides, p_at timestamptz)
returns int language sql stable security definer set search_path = public as $$
  select coalesce((select greatest(0, ceil(extract(epoch from (p_at + make_interval(mins => r.est_min) - a.starts_at)) / 60.0))::int
                     from appointments a
                    where r.leg = 'there' and a.id = r.appointment_id and a.status = 'accepted' and p_at is not null), 0);
$$;

-- 2.26 (FR-423, V160): the new time counts — the appointment's other person hears how late the passenger
-- will be, or that they are on time again; never the ride's driver, who agreed to it (twin of Engine.tellLate).
create or replace function public.siosia_tell_late(r public.rides, p_old timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare a appointments; v_late int; v_other uuid;
begin
  v_late := siosia_late_min(r, r.scheduled_for);
  if v_late = siosia_late_min(r, p_old) then return; end if;
  select * into a from appointments where id = r.appointment_id;
  v_other := case when r.rider_id = a.client_id then a.provider_id else a.client_id end;
  if v_other is null or v_other = r.rider_id or v_other is not distinct from r.driver_id then return; end if;
  perform siosia_push_appt(v_other, 'ride_late', a.id, siosia_appt_params(a)
    || jsonb_build_object('who', siosia_nick(r.rider_id), 'minutes', v_late,
                          'etaAt', r.scheduled_for + make_interval(mins => r.est_min)));
end $$;

-- V158: the ride takes its new time; status, driver and fare stay. Both callers come through here, so
-- the lateness (V160) is told from here.
create or replace function public.siosia_apply_ride_time(p_ride uuid, p_to timestamptz)
returns public.rides language plpgsql security definer set search_path = public as $$
declare o rides; r rides;
begin
  select * into o from rides where id = p_ride for update;
  update rides set
    -- a ride for now gets a booked time: "will set off" must not be said after it did
    departed_at = case when scheduled_for is null then coalesce(departed_at, accepted_at) else departed_at end,
    dispatch_started_at = case when status = 'scheduled' then p_to else dispatch_started_at end,
    scheduled_for = p_to,
    time_ask = null,
    late_note = null -- 2.26: agreed back to the old time, an old "running late" must not come back
  where id = p_ride
  returning * into r;
  perform siosia_tell_late(r, o.scheduled_for);
  return r;
end $$;

create or replace function public.siosia_ask_ride_time(p_ride uuid, p_to timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides; v_driver uuid; v_role text;
  v_to timestamptz; v_min timestamptz; v_max timestamptz; v_from timestamptz; v_at bigint;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select driver_id into v_driver from rides where id = p_ride and (rider_id = v_uid or driver_id = v_uid);
  if v_driver is not null then perform pg_advisory_xact_lock(hashtextextended(v_driver::text, 7)); end if;
  perform siosia_sweep();
  select * into r from rides where id = p_ride and (rider_id = v_uid or driver_id = v_uid) for update;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.status not in ('scheduled', 'accepted', 'arrived') then return siosia_err('illegal_transition'); end if;
  if p_to is null or not isfinite(p_to) then return siosia_err('bad_time'); end if;
  v_role := case when r.rider_id = v_uid then 'rider' else 'driver' end;
  v_to := date_trunc('minute', p_to);
  -- the bounds: twin of timeBounds
  v_min := date_trunc('minute', now()) + interval '1 minute';
  if r.scheduled_for is null then
    v_max := date_trunc('minute', now() + interval '90 minutes');
  else
    v_min := greatest(v_min, case when v_role = 'rider' then date_trunc('minute', r.scheduled_for) + interval '1 minute'
                                  else date_trunc('minute', r.scheduled_for - interval '15 minutes' + interval '59.999999 seconds') end);
    v_max := date_trunc('minute', greatest(r.scheduled_for, now()) + interval '15 minutes');
  end if;
  if v_to < v_min or v_to > v_max or v_to is not distinct from r.scheduled_for then return siosia_err('bad_time'); end if;
  if siosia_time_clash(r, v_to) then return siosia_err('overlap'); end if;
  if r.driver_id is null then
    r := siosia_apply_ride_time(r.id, v_to);
    return siosia_ok(siosia_ride_json(r, v_uid));
  end if;
  v_from := r.scheduled_for;
  v_at := siosia_ms(clock_timestamp());
  update rides set time_ask = jsonb_build_object('id', gen_random_uuid()::text, 'to', siosia_ms(v_to), 'from', siosia_ms(v_from),
                                                 'by', v_role, 'driver', r.driver_id, 'at', v_at)
                              -- 2.26 (V159): its deadline and reminder
                              || siosia_ask_window(v_at, siosia_ms(v_from), siosia_ms(v_to), r.status)
   where id = r.id returning * into r;
  perform siosia_push(case when v_role = 'rider' then r.driver_id else r.rider_id end, 'ride_time_asked', r.id,
                      jsonb_build_object('at', r.scheduled_for, 'to', v_to, 'from', v_from, 'booked', r.status = 'scheduled',
                                         'pickup', r.pickup_label, 'who', siosia_nick(v_uid)));
  return siosia_ok(siosia_ride_json(r, v_uid));
end $$;

create or replace function public.siosia_answer_ride_time(p_ride uuid, p_ask text, p_answer text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides; v_driver uuid; v_asker uuid; v_to timestamptz;
  v_params jsonb;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if coalesce(p_answer, '') not in ('accept', 'decline', 'withdraw') then return siosia_err('bad_input'); end if;
  select driver_id into v_driver from rides where id = p_ride and (rider_id = v_uid or driver_id = v_uid);
  if v_driver is not null then perform pg_advisory_xact_lock(hashtextextended(v_driver::text, 7)); end if;
  perform siosia_sweep();
  select * into r from rides where id = p_ride and (rider_id = v_uid or driver_id = v_uid) for update;
  if r.id is null then return siosia_err('not_found'); end if;
  if not siosia_time_live(r) or r.time_ask ->> 'id' is distinct from p_ask then return siosia_err('changed'); end if;
  if (p_answer = 'withdraw') <> (r.time_ask ->> 'by' = case when r.rider_id = v_uid then 'rider' else 'driver' end) then
    return siosia_err('forbidden');
  end if;
  v_to := to_timestamp((r.time_ask ->> 'to')::bigint / 1000.0);
  if p_answer = 'accept' and siosia_time_clash(r, v_to) then return siosia_err('overlap'); end if;
  v_asker := case when r.time_ask ->> 'by' = 'rider' then r.rider_id else r.driver_id end;
  v_params := jsonb_build_object('to', v_to, 'from', r.scheduled_for, 'booked', r.status = 'scheduled',
                                 'pickup', r.pickup_label, 'who', siosia_nick(v_uid));
  if p_answer = 'accept' then
    r := siosia_apply_ride_time(r.id, v_to);
  else
    update rides set time_ask = null where id = r.id returning * into r;
  end if;
  if p_answer <> 'withdraw' then
    perform siosia_push(v_asker, case when p_answer = 'accept' then 'ride_time_accepted' else 'ride_time_declined' end, r.id,
                        v_params || jsonb_build_object('at', r.scheduled_for));
  end if;
  return siosia_ok(siosia_ride_json(r, v_uid));
end $$;

-- ---------------------------------------------------------------------------------------------
-- Notifications: this device's Web Push subscription
-- ---------------------------------------------------------------------------------------------

create or replace function public.siosia_save_push(p_endpoint text, p_p256dh text, p_auth text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  -- Only real push services (Apple, Google, Mozilla, Microsoft): the sender posts to this URL.
  if coalesce(p_endpoint, '') !~ '^https://([a-z0-9-]+\.)*(push\.apple\.com|googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)/'
     or char_length(p_endpoint) > 1000
     or char_length(coalesce(p_p256dh, '')) not between 10 and 200 or char_length(coalesce(p_auth, '')) not between 8 and 100 then
    return siosia_err('bad_input');
  end if;
  insert into push_subscriptions (endpoint, user_id, p256dh, auth) values (p_endpoint, auth.uid(), p_p256dh, p_auth)
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
                                       created_at = now();
  return siosia_ok('true'::jsonb);
end $$;

create or replace function public.siosia_delete_push(p_endpoint text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(false);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid();
  return siosia_ok('true'::jsonb);
end $$;

create or replace function public.siosia_cancel_ride(p_ride uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides; c app_config;
  v_reason text := case when p_reason in ('no_show','wrong_pickup','vehicle_problem','other') then p_reason else 'other' end;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into r from rides where id = p_ride for update;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.rider_id = v_uid and r.status = 'scheduled' then
    if r.scheduled_for - now() < interval '60 minutes' then
      update profiles set rider_cancels = rider_cancels + 1 where user_id = v_uid;
    end if;
    perform siosia_end_ride(r.id, 'cancelled', 'rider', null, array['scheduled']);
    perform siosia_push(r.driver_id, 'booking_cancelled', r.id,
                        jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'reason', 'rider'));
    return siosia_ok('true'::jsonb);
  elsif r.driver_id = v_uid and r.status = 'scheduled' then
    return siosia_release_booking(r.id);
  elsif r.rider_id = v_uid then
    if r.status not in ('requested','accepted','arrived') then return siosia_err('illegal_transition'); end if;
    -- Not held against the rider once Siosia gave up on their driver (silent for 15 min).
    if not (r.status = 'requested' and r.cancel_reason is not distinct from 'driver_lost') then
      update profiles set rider_cancels = rider_cancels + 1,
                          late_cancels = late_cancels + case when r.status = 'arrived' then 1 else 0 end
       where user_id = v_uid;
    end if;
    perform siosia_end_ride(r.id, 'cancelled', 'rider', case when r.status = 'arrived' then 'late_cancel' end);
    return siosia_ok('true'::jsonb);
  elsif r.driver_id = v_uid then
    if r.status = 'arrived' and v_reason = 'no_show' then
      select * into c from app_config where id = 1;
      -- A booked ride waits from the booked time, even if the driver came early.
      if r.arrived_at is null or now() < greatest(r.arrived_at, r.scheduled_for) + make_interval(secs => c.no_show_wait_s) then
        return siosia_err('too_early');
      end if;
      perform siosia_end_ride(r.id, 'cancelled', 'driver', 'no_show');
      return siosia_ok('true'::jsonb);
    end if;
    if r.status not in ('accepted','arrived') then return siosia_err('illegal_transition'); end if;
    update profiles set driver_cancels = driver_cancels + 1 where user_id = v_uid;
    perform siosia_redispatch(r.id, v_reason, v_uid);
    return siosia_ok('true'::jsonb);
  end if;
  return siosia_err('forbidden');
end $$;

create or replace function public.siosia_set_online(p_online boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_fresh boolean; v_was boolean;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  if p_online then
    if siosia_master_role(v_uid) = 'rider' then return siosia_err('rider_only'); end if;
    if not exists (select 1 from vehicles where user_id = v_uid) then return siosia_err('no_vehicle'); end if;
    if exists (select 1 from rides where rider_id = v_uid and status in ('requested','accepted','arrived','in_progress')) then
      return siosia_err('active_ride');
    end if;
    select online into v_was from driver_status where user_id = v_uid for update;
    v_fresh := not coalesce(v_was, false);
    -- 2.18 (V137): standby is the driver's own from now on (no booked ride ends it).
    insert into driver_status (user_id, online, last_seen, standby_until, standby_ride) values (v_uid, true, now(), siosia_standby_until(), null)
    on conflict (user_id) do update set online = true, last_seen = now(), standby_until = siosia_standby_until(), standby_ride = null;
    -- A new online session reviews every pending request nearby again — including ones this
    -- driver declined or let lapse earlier.
    if v_fresh then perform siosia_clear_decisions(v_uid); end if;
  else
    if exists (select 1 from rides where driver_id = v_uid and status in ('accepted','arrived','in_progress')) then
      return siosia_err('active_trip');
    end if;
    perform siosia_go_offline(v_uid);
  end if;
  perform siosia_notify(v_uid);
  return siosia_ok('true'::jsonb);
end $$;

-- Heartbeat: liveness + sweep + pull offers. p_lat/p_lng are used for matching ONLY and are
-- never written anywhere (FR-043). Returns the caller's state, like siosia_my_state().
create or replace function public.siosia_heartbeat(p_lat float8, p_lng float8)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_idle boolean := false;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  -- Same per-driver lock as set_online / decide_offer / refresh_offers: one pull at a time.
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  update driver_status set last_seen = now(), standby_until = siosia_standby_until() where user_id = v_uid and online;
  if found then
    perform siosia_sweep();
    if p_lat is not null and p_lng is not null and abs(p_lat) <= 90 and abs(p_lng) <= 180
       -- 2.25 (V156): no offers to anyone in an active ride, in either role (as the engine)
       and not exists (select 1 from rides where (driver_id = v_uid or rider_id = v_uid)
                        and status in ('requested','accepted','arrived','in_progress')) then
      v_idle := true;
      perform siosia_pull_offers(v_uid, p_lat, p_lng);
    end if;
  end if;
  return siosia_ok(case when v_idle then siosia_state_json(v_uid, p_lat, p_lng) else siosia_state_json(v_uid) end);
end $$;

-- "Show requests": re-offer every pending request near the driver, including ones they declined
-- or let lapse (one card at a time, the rest queued). Drivers who cancelled a ride stay excluded.
create or replace function public.siosia_refresh_offers(p_lat float8, p_lng float8)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if p_lat is null or p_lng is null or abs(p_lat) > 90 or abs(p_lng) > 180 then return siosia_err('bad_input'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  update driver_status set last_seen = now() where user_id = v_uid and online;
  if not found then return siosia_err('not_online'); end if;
  perform siosia_sweep();
  if exists (select 1 from rides where driver_id = v_uid and status in ('accepted','arrived','in_progress')) then
    return siosia_err('active_trip');
  end if;
  perform siosia_clear_decisions(v_uid);
  perform siosia_pull_offers(v_uid, p_lat, p_lng);
  perform siosia_notify(v_uid);
  return siosia_ok(siosia_state_json(v_uid, p_lat, p_lng));
end $$;

create or replace function public.siosia_decide_offer(p_offer uuid, p_decision text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); o offers; r rides; c app_config; v_won uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  update driver_status set last_seen = now() where user_id = v_uid and online; -- a sign of life
  perform siosia_sweep();
  select * into o from offers where id = p_offer and driver_id = v_uid;
  if o.id is null then return siosia_err('not_found'); end if;
  select * into r from rides where id = o.ride_id;
  if p_decision = 'accept' then
    if o.status <> 'offered' then
      return siosia_err(case when r.status <> 'requested' and r.driver_id is distinct from v_uid then 'taken' else 'offer_expired' end);
    end if;
    if not exists (select 1 from driver_status where user_id = v_uid and online) then return siosia_err('not_online'); end if;
    if exists (select 1 from rides where status in ('requested','accepted','arrived','in_progress')
               and (rider_id = v_uid or driver_id = v_uid)) then
      return siosia_err('active_trip');
    end if;
    -- Atomic claim (§6 rule 3): succeeds only while the ride is still requested in this round.
    begin
      update rides set status = 'accepted', driver_id = v_uid, accepted_at = now()
       where id = o.ride_id and status = 'requested' and round = o.round
      returning id into v_won;
      -- A new driver starts a fresh thread (FR-223, V47) — as the engine's resetRoom.
      if v_won is not null then delete from messages where room = 'ride:' || v_won::text; end if;
    exception when unique_violation then
      return siosia_err('active_trip'); -- a booking of this driver started at this very moment
    end;
    if v_won is null then
      perform siosia_close_offer(o.id, 'withdrawn');
      return siosia_err('taken');
    end if;
    update offers set status = 'won', decided_at = now() where id = o.id;
    perform siosia_withdraw_ride_offers(o.ride_id);
    perform siosia_drop_cards(v_uid);
    perform siosia_push(r.rider_id, 'driver_coming', r.id, jsonb_build_object('driver', siosia_nick(v_uid)));
    return siosia_ok('"won"'::jsonb);
  elsif p_decision in ('decline','timeout') then
    if o.status in ('offered','queued') then
      select * into c from app_config where id = 1;
      if p_decision = 'timeout' and o.status = 'offered'
         and now() < o.offered_at + make_interval(secs => c.offer_timeout_s - 1) then
        return siosia_ok('"ok"'::jsonb); -- early client timer; the server clock decides
      end if;
      perform siosia_close_offer(o.id, case when p_decision = 'decline' then 'declined' else 'timed_out' end);
      perform siosia_notify(r.rider_id);
    elsif o.status = 'withdrawn' or (o.status = 'timed_out' and p_decision = 'decline') then
      -- Decided after the card left the screen server-side (phone briefly offline, or a Decline
      -- landing just after the countdown): a Decline is recorded as such; a timeout is like any
      -- lapsed card and comes back after offer_retry_s.
      update offers set status = case when p_decision = 'decline' then 'declined' else 'timed_out' end,
                        decided_at = now()
       where id = o.id;
    end if;
    return siosia_ok('"ok"'::jsonb);
  end if;
  return siosia_err('bad_input');
end $$;

-- After winning a ride the driver is busy: their other cards go away (those rides stay open).
create or replace function public.siosia_drop_cards(p_driver uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update offers set status = 'withdrawn', decided_at = now()
   where driver_id = p_driver and status in ('offered','queued');
end $$;

create or replace function public.siosia_advance(p_ride uuid, p_to text, p_actual_km float8)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  update driver_status set last_seen = now() where user_id = v_uid and online; -- a sign of life
  perform siosia_sweep();
  select * into r from rides where id = p_ride for update;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.driver_id is distinct from v_uid then return siosia_err('forbidden'); end if;
  if r.status = 'accepted' and p_to = 'arrived' then
    update rides set status = 'arrived', arrived_at = now() where id = p_ride returning * into r;
    perform siosia_push(r.rider_id, 'driver_arrived', r.id, jsonb_build_object('driver', siosia_nick(v_uid)));
  elsif r.status = 'arrived' and p_to = 'in_progress' then
    update rides set status = 'in_progress', started_at = now() where id = p_ride returning * into r;
  elsif r.status = 'in_progress' and p_to = 'completed' then
    update rides set status = 'completed', ended_at = now(),
                     actual_km = round(least(greatest(coalesce(nullif(p_actual_km, 'NaN'::float8), 0), 0), 1000)::numeric, 1),
                     actual_min = round((extract(epoch from now() - coalesce(started_at, now())) / 60)::numeric, 1)
     where id = p_ride returning * into r;
  else
    return siosia_err('illegal_transition');
  end if;
  return siosia_ok(siosia_ride_json(r, v_uid));
end $$;

-- 2.2 (FR-180): the driver's phone saw the car move towards the pickup. The rider is told once,
-- while the ride is accepted; later calls and other statuses change nothing.
create or replace function public.siosia_depart(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  update driver_status set last_seen = now() where user_id = v_uid and online;
  select * into r from rides where id = p_ride for update;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.driver_id is distinct from v_uid then return siosia_err('forbidden'); end if;
  if r.status = 'accepted' and r.departed_at is null then
    update rides set departed_at = now() where id = p_ride returning * into r;
    perform siosia_push(r.rider_id, 'driver_departed', r.id, jsonb_build_object('driver', siosia_nick(v_uid)));
  end if;
  return siosia_ok(siosia_ride_json(r, v_uid));
end $$;

-- 2.26 (FR-424, V161, feature runningLate): the driver on the way says about how many minutes late. The
-- agreed time stays; the rider is told (the same minutes again within a minute ring no second time).
-- Twin of Engine.runningLate.
create or replace function public.siosia_running_late(p_ride uuid, p_minutes int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides; v_now bigint;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  update driver_status set last_seen = now() where user_id = v_uid and online;
  select * into r from rides where id = p_ride for update;
  if r.id is null or r.driver_id is distinct from v_uid then return siosia_err('not_found'); end if;
  if r.status <> 'accepted' then return siosia_err('illegal_transition'); end if;
  if p_minutes is null or p_minutes not in (5, 10, 15) then return siosia_err('bad_input'); end if;
  v_now := siosia_ms(clock_timestamp());
  if siosia_late_live(r) and (r.late_note ->> 'min')::int = p_minutes and (r.late_note ->> 'at')::bigint > v_now - 60000 then
    return siosia_ok(siosia_ride_json(r, v_uid));
  end if;
  update rides set late_note = jsonb_build_object('min', p_minutes, 'at', v_now, 'driver', v_uid, 'sched', siosia_ms(r.scheduled_for))
   where id = p_ride returning * into r;
  perform siosia_push(r.rider_id, 'driver_late', r.id,
                      jsonb_build_object('at', r.scheduled_for, 'minutes', p_minutes,
                                         'etaAt', to_timestamp(siosia_late_eta(r) / 1000.0), 'driver', siosia_nick(v_uid)));
  return siosia_ok(siosia_ride_json(r, v_uid));
end $$;

-- 2.18 (RIDE-2, FR-395, V135, feature riderEnd): the rider ends a ride still in progress once it has
-- run siosia_ride_overdue(est_min) — the driver forgot Complete (or their phone died). Completed as
-- any finished ride (fare as agreed), by 'rider', reason 'rider_ended', no actual totals; the driver
-- is told (siosia_ride_news). Order: not_found → illegal_transition → too_early. Twin of Engine.riderEnd.
create or replace function public.siosia_rider_end(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into r from rides where id = p_ride for update;
  if r.id is null or r.rider_id is distinct from v_uid then return siosia_err('not_found'); end if;
  if r.status <> 'in_progress' then return siosia_err('illegal_transition'); end if;
  if now() < coalesce(r.started_at, r.accepted_at, r.requested_at) + siosia_ride_overdue(r.est_min) then
    return siosia_err('too_early');
  end if;
  update rides set status = 'completed', ended_at = now(), cancelled_by = 'rider', cancel_reason = 'rider_ended',
                   actual_km = null, actual_min = null
   where id = p_ride returning * into r;
  return siosia_ok(siosia_ride_json(r, v_uid));
end $$;

-- Receipt actions are allowed within 24 h of completion; status unchanged (§5).
create or replace function public.siosia_after_ride(p_ride uuid)
returns rides language plpgsql stable security definer set search_path = public as $$
declare r rides;
begin
  select * into r from rides where id = p_ride and (rider_id = auth.uid() or driver_id = auth.uid());
  return r;
end $$;

create or replace function public.siosia_mark_paid(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); r rides := siosia_after_ride(p_ride);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.rider_id <> auth.uid() then return siosia_err('forbidden'); end if;
  if r.status <> 'completed' then return siosia_err('illegal_transition'); end if;
  if now() > r.ended_at + interval '24 hours' then return siosia_err('window_closed'); end if;
  -- 2.16 (FR-372, PAY-5): when, and the driver is told — once
  if not r.paid then
    update rides set paid = true, paid_at = now() where id = p_ride returning * into r;
    if r.driver_id is not null then
      perform siosia_push(r.driver_id, 'ride_paid', r.id, jsonb_build_object(
        'sender', siosia_nick(r.rider_id), 'total', siosia_ride_amount(r), 'currency', r.currency, 'pickup', r.pickup_label));
    end if;
  end if;
  return siosia_ok('true'::jsonb);
end $$;

-- 2.16 (FR-372, PAY-5, feature paidUndo): the rider takes "Mark as paid" back within 24 h of pressing
-- it — the fare is due again and the driver is told. Review of 2.16: only while it can be marked paid
-- again (24 h from the ride's end, as siosia_mark_paid), and once per ride (unpaid_at: no toggling
-- that pushes to the driver each time). Twin of Engine.unmarkPaid.
create or replace function public.siosia_unmark_paid(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into r from rides where id = p_ride and (rider_id = v_uid or driver_id = v_uid) for update;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.rider_id <> v_uid then return siosia_err('forbidden'); end if;
  if r.status <> 'completed' or not r.paid then return siosia_err('illegal_transition'); end if;
  if r.paid_at is null or now() >= r.paid_at + interval '24 hours' then return siosia_err('window_closed'); end if;
  if now() > r.ended_at + interval '24 hours' then return siosia_err('window_closed'); end if;
  if r.unpaid_at is not null then return siosia_err('illegal_transition'); end if;
  update rides set paid = false, paid_at = null, unpaid_at = now() where id = r.id returning * into r;
  if r.driver_id is not null then
    perform siosia_push(r.driver_id, 'ride_unpaid', r.id, jsonb_build_object(
      'sender', siosia_nick(r.rider_id), 'total', siosia_ride_amount(r), 'currency', r.currency, 'pickup', r.pickup_label));
  end if;
  return siosia_ok('true'::jsonb);
end $$;

create or replace function public.siosia_mark_collected(p_ride uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); r rides := siosia_after_ride(p_ride);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.driver_id is distinct from auth.uid() then return siosia_err('forbidden'); end if;
  if r.status <> 'completed' then return siosia_err('illegal_transition'); end if;
  if now() > r.ended_at + interval '24 hours' then return siosia_err('window_closed'); end if;
  update rides set collected = true where id = p_ride;
  return siosia_ok('true'::jsonb);
end $$;

create or replace function public.siosia_rate(p_ride uuid, p_stars int, p_comment text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides := siosia_after_ride(p_ride); v_to uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.status <> 'completed' then return siosia_err('illegal_transition'); end if;
  if now() > r.ended_at + interval '24 hours' then return siosia_err('window_closed'); end if;
  v_to := case when r.rider_id = v_uid then r.driver_id else r.rider_id end;
  if v_to is null then return siosia_err('forbidden'); end if;
  if p_stars is null or p_stars not between 1 and 5 then return siosia_err('bad_input'); end if;
  insert into ratings (ride_id, from_user, to_user, stars, comment)
  values (p_ride, v_uid, v_to, p_stars, left(btrim(coalesce(p_comment, '')), 140));
  perform siosia_notify(r.rider_id);
  perform siosia_notify(r.driver_id);
  return siosia_ok('true'::jsonb);
exception when unique_violation then
  return siosia_err('already_rated');
end $$;

-- 2.9 (FR-315, V74): the rider thanks the driver with a tip (1–500) — once, within 24 h of the end.
create or replace function public.siosia_tip_ride(p_ride uuid, p_amount numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); r rides; v numeric := round(p_amount, 2);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into r from rides where id = p_ride and (rider_id = v_uid or driver_id = v_uid) for update;
  if r.id is null then return siosia_err('not_found'); end if;
  if r.status <> 'completed' then return siosia_err('illegal_transition'); end if;
  if now() > r.ended_at + interval '24 hours' then return siosia_err('window_closed'); end if;
  if r.rider_id <> v_uid or r.driver_id is null then return siosia_err('forbidden'); end if;
  if v is null or v < 1 or v > 500 then return siosia_err('bad_input'); end if;
  if r.tip is not null then return siosia_err('already_tipped'); end if;
  update rides set tip = v, tip_at = now() where id = r.id returning * into r;
  perform siosia_push(r.driver_id, 'ride_tip', r.id,
    jsonb_build_object('at', r.scheduled_for, 'sender', siosia_nick(v_uid), 'total', v, 'currency', r.currency, 'pickup', r.pickup_label));
  perform siosia_notify(r.rider_id);
  perform siosia_notify(r.driver_id);
  return siosia_ok(siosia_ride_json(r, v_uid));
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.0: the service catalog (deployment configuration)
-- ---------------------------------------------------------------------------------------------

-- The reason a catalog is invalid, or null (V21): ids ^[a-z][a-z0-9_]{1,23}$ unique, exactly one
-- entry of kind "ride" (id "ride"), at most 12, names/descriptions in EN and PL, time entries with
-- 15 ≤ min ≤ default ≤ max ≤ 1440 on a step of 15 or 30, price null | {perHour} | {fixed}.
create or replace function public.siosia_catalog_problem(p jsonb)
returns text language plpgsql immutable as $$
declare e jsonb; d jsonb; v_ids text[] := '{}'; v_rides int := 0;
begin
  if p is null or jsonb_typeof(p) <> 'array' then return 'the catalog is a JSON array'; end if;
  if jsonb_array_length(p) not between 1 and 32 then return 'a catalog has 1 to 32 entries'; end if;
  for e in select value from jsonb_array_elements(p) loop
    if jsonb_typeof(e) <> 'object' or coalesce(e ->> 'id', '') !~ '^[a-z][a-z0-9_]{1,23}$' then
      return format('bad id: %s', e ->> 'id');
    end if;
    if (e ->> 'id') = any (v_ids) then return format('duplicate id: %s', e ->> 'id'); end if;
    v_ids := v_ids || (e ->> 'id');
    if coalesce(e ->> 'kind', '') not in ('ride', 'time') then return format('%s: kind is ride or time', e ->> 'id'); end if;
    if char_length(coalesce(e -> 'name' ->> 'en', '')) not between 1 and 40
       or char_length(coalesce(e -> 'name' ->> 'pl', '')) not between 1 and 40 then
      return format('%s: name {en, pl}, 1-40 characters each', e ->> 'id');
    end if;
    if jsonb_typeof(e -> 'description') <> 'object' or char_length(coalesce(e -> 'description' ->> 'en', '')) > 160
       or char_length(coalesce(e -> 'description' ->> 'pl', '')) > 160 then
      return format('%s: description {en, pl}, up to 160 characters each', e ->> 'id');
    end if;
    if char_length(coalesce(e ->> 'icon', '')) not between 1 and 40 then return format('%s: icon, 1-40 characters', e ->> 'id'); end if;
    if jsonb_typeof(e -> 'enabled') <> 'boolean' or jsonb_typeof(e -> 'needsPlace') <> 'boolean' then
      return format('%s: enabled and needsPlace are true or false', e ->> 'id');
    end if;
    if e -> 'price' is not null and jsonb_typeof(e -> 'price') <> 'null' and not (
         (jsonb_typeof(e -> 'price' -> 'perHour') = 'number' and (e -> 'price' ->> 'perHour')::numeric > 0)
         or (jsonb_typeof(e -> 'price' -> 'fixed') = 'number' and (e -> 'price' ->> 'fixed')::numeric >= 0)) then
      return format('%s: price is null, {"perHour": n} or {"fixed": n}', e ->> 'id');
    end if;
    -- 2.8 (V70): a YOLO event — section "yolo", a base entry of kind time (its own id excluded), a
    -- yearly date "MM-DD" or null, "when" {en, pl} or null.
    if coalesce(e ->> 'section', 'yolo') <> 'yolo' then return format('%s: section is "yolo" or null', e ->> 'id'); end if;
    if e ->> 'base' is not null and (e ->> 'base' = e ->> 'id' or not exists (
         select 1 from jsonb_array_elements(p) b where b ->> 'id' = e ->> 'base' and b ->> 'kind' = 'time' and b ->> 'base' is null)) then
      return format('%s: base is the id of another time entry without a base', e ->> 'id');
    end if;
    if e ->> 'date' is not null and (e ->> 'date' !~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$') then
      return format('%s: date is "MM-DD" or null', e ->> 'id');
    end if;
    if e -> 'when' is not null and jsonb_typeof(e -> 'when') <> 'null' and (jsonb_typeof(e -> 'when') <> 'object'
         or char_length(coalesce(e -> 'when' ->> 'en', '')) not between 1 and 24 or char_length(coalesce(e -> 'when' ->> 'pl', '')) not between 1 and 24) then
      return format('%s: when {en, pl}, 1-24 characters each', e ->> 'id');
    end if;
    if e ->> 'kind' = 'ride' then
      v_rides := v_rides + 1;
      if e ->> 'id' <> 'ride' then return 'the ride entry has the id "ride"'; end if;
    else
      d := e -> 'duration';
      if jsonb_typeof(d) <> 'object' or jsonb_typeof(d -> 'min') <> 'number' or jsonb_typeof(d -> 'max') <> 'number'
         or jsonb_typeof(d -> 'default') <> 'number' or jsonb_typeof(d -> 'step') <> 'number'
         or (d ->> 'step')::int not in (15, 30)
         or not (15 <= (d ->> 'min')::int and (d ->> 'min')::int <= (d ->> 'default')::int
                 and (d ->> 'default')::int <= (d ->> 'max')::int and (d ->> 'max')::int <= 1440)
         or ((d ->> 'default')::int - (d ->> 'min')::int) % (d ->> 'step')::int <> 0 then
        return format('%s: duration {default, min, max, step}: 15 ≤ min ≤ default ≤ max ≤ 1440, step 15 or 30', e ->> 'id');
      end if;
    end if;
  end loop;
  if v_rides <> 1 then return 'exactly one entry has kind "ride"'; end if;
  return null;
end $$;

-- Operator only (SQL editor): replaces the catalog. Entries are disabled, never deleted, so old
-- appointments still resolve their names.
create or replace function public.siosia_set_services(p_services jsonb)
returns text language plpgsql security definer set search_path = public as $$
declare v_problem text := siosia_catalog_problem(p_services); v_missing text;
begin
  if v_problem is not null then raise exception 'Catalog not saved: %', v_problem; end if;
  select string_agg(o ->> 'id', ', ') into v_missing
    from app_config c, jsonb_array_elements(coalesce(c.services, '[]'::jsonb)) o
   where c.id = 1 and not exists (select 1 from jsonb_array_elements(p_services) n where n ->> 'id' = o ->> 'id');
  if v_missing is not null then
    raise exception 'Catalog not saved: keep every entry (set "enabled": false instead of removing): %', v_missing;
  end if;
  update app_config set services = p_services where id = 1;
  return format('Catalog saved: %s entries.', jsonb_array_length(p_services));
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.0: appointments — internal machinery
-- ---------------------------------------------------------------------------------------------

-- Queue an appointment notification for a user who turned them on: in their language, with the
-- service named in that language, tagged with the appointment (§8, V18).
create or replace function public.siosia_push_appt(p_user uuid, p_kind text, p_appt uuid, p_params jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_lang text; v_params jsonb;
begin
  if p_user is null or not siosia_member_ok(p_user) then return; end if;
  v_lang := coalesce((select language from profiles where user_id = p_user), 'en');
  v_params := coalesce(p_params, '{}'::jsonb)
    || case when p_params ? 'serviceId'
            then jsonb_build_object('service', siosia_service_name(p_params ->> 'serviceId', v_lang))
            else '{}'::jsonb end
    -- 2.3 (FR-202): the provider hears who comes ("with Zosia and Kuba"); the client knows their own kids.
    || case when exists (select 1 from appointments a join appointment_kids ak on ak.appointment_id = a.id
                          where a.id = p_appt and a.provider_id = p_user)
            then jsonb_build_object('kids', siosia_kid_names(p_appt)) else '{}'::jsonb end;
  perform siosia_keep_notification(p_user, p_kind, null, p_appt, v_params); -- 2.9 (V73): the bell
  if not exists (select 1 from push_subscriptions where user_id = p_user) then return; end if;
  insert into push_outbox (user_id, kind, ride_id, appointment_id, params, lang, tz)
  values (p_user, p_kind, null, p_appt, v_params,
          v_lang, coalesce((select timezone from app_config where id = 1), 'Europe/Warsaw'));
  perform siosia_kick_push();
end $$;

-- What every appointment notification names: the service, the range, both parties, the place.
create or replace function public.siosia_appt_params(a public.appointments)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'serviceId', a.service_id, 'at', a.starts_at, 'end', a.starts_at + make_interval(mins => a.duration_min),
    'client', siosia_nick(a.client_id), 'provider', siosia_nick(a.provider_id), 'place', coalesce(a.place_label, ''));
$$;

-- A series' rule for "{range}": every Tue 16:00–17:00, 28 Oct – 16 Dec (8×).
create or replace function public.siosia_series_params(p_series uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_build_object('rule', s.rule, 'count', s.count, 'first', s.first_start, 'last', s.until)
                     from appointment_series s where s.id = p_series), '{}'::jsonb);
$$;

-- Attached rides in the words of reminders and P1 (V8): [{leg, status, driver}].
create or replace function public.siosia_ride_lines(p_appt uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('leg', x ->> 'leg', 'status', x ->> 'status', 'driver', x -> 'driver' ->> 'nickname')
                            order by x ->> 'scheduledFor'), '[]'::jsonb)
    from jsonb_array_elements(siosia_attached_json(p_appt, null, (select client_id from appointments where id = p_appt))) x;
$$;

-- A reminder for one party (V7, V8): lead slot, the other party, the status words, the ride lines.
-- An open request (2.1, V37) has only its client, still waiting for someone to take it: "open".
create or replace function public.siosia_reminder_params(a public.appointments, p_slot int, p_role text)
returns jsonb language sql stable security definer set search_path = public as $$
  select siosia_appt_params(a) || jsonb_build_object(
    'lead', p_slot, 'role', p_role,
    'other', siosia_nick(case when p_role = 'client' then a.provider_id else a.client_id end),
    'status', case when a.status = 'accepted' then 'confirmed' when a.provider_id is null then 'open'
                   when p_role = 'client' then 'waiting' else 'answer' end,
    'rides', siosia_ride_lines(a.id));
$$;

-- The provider is busy then: an accepted appointment or a booked ride taken as driver overlaps.
-- The appointment p_except and its own rides do not count (2.14, V91: they follow the change).
create or replace function public.siosia_provider_busy(p_user uuid, p_start timestamptz, p_min int, p_except uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from appointments x
                  where x.provider_id = p_user and x.status = 'accepted' and x.id <> p_except
                    and x.starts_at < p_start + make_interval(mins => p_min)
                    and p_start < x.starts_at + make_interval(mins => x.duration_min))
      or exists (select 1 from rides r
                  where r.driver_id = p_user and r.scheduled_for is not null
                    and r.appointment_id is distinct from p_except
                    and r.status in ('scheduled', 'accepted', 'arrived', 'in_progress')
                    and r.scheduled_for < p_start + make_interval(mins => p_min)
                    and p_start < r.scheduled_for + make_interval(mins => greatest(r.est_min, 1)));
$$;

-- Cancelling appointments cancels their rides that are not under way yet (V10): drivers who took
-- one hear "Booking cancelled"; a ride already in progress finishes as a normal ride.
create or replace function public.siosia_cascade_rides(p_appts uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare r rides;
begin
  for r in select * from rides where appointment_id = any (p_appts)
             and status in ('scheduled', 'requested', 'accepted', 'arrived') for update loop
    if r.driver_id is not null then
      -- 2.15 (FR-354): why — not "the rider cancelled" when nobody in the car did
      perform siosia_push(r.driver_id, 'booking_cancelled', r.id,
                          jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'reason', 'appointment_cancelled'));
    end if;
    perform siosia_end_ride(r.id, 'cancelled', 'system', 'appointment_cancelled',
                            array['scheduled', 'requested', 'accepted', 'arrived']);
  end loop;
end $$;

-- A new booking (or, 2.14, one that lost its driver to a change; 2.18, one a driver gave back) to
-- every driver who could take it — but p_except (the driver who just gave it back).
create or replace function public.siosia_announce_booking(r public.rides, p_except uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_driver uuid; c app_config;
begin
  select * into c from app_config where id = 1;
  -- 2.9 (V73): everyone who can take it finds it in the bell…
  for v_driver in select v.user_id from vehicles v join profiles p on p.user_id = v.user_id and not p.deleted
                   where v.user_id <> r.rider_id and v.user_id is distinct from p_except
                     and not (v.user_id = any (r.excluded))
                     and siosia_master_role(v.user_id) is distinct from 'rider'
                     and siosia_member_ok(v.user_id) and siosia_same_realm(r.rider_id, v.user_id) loop
    perform siosia_keep_notification(v_driver, 'booking_new', r.id, null,
      jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'dropoff', r.dropoff_label));
  end loop;
  -- …and those who turned notifications on hear about it.
  insert into push_outbox (user_id, kind, ride_id, params, lang, tz)
  select distinct s.user_id, 'booking_new', r.id,
         jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'dropoff', r.dropoff_label),
         p.language, c.timezone
    from push_subscriptions s
    join vehicles v on v.user_id = s.user_id
    join profiles p on p.user_id = s.user_id and not p.deleted
   where s.user_id <> r.rider_id and s.user_id is distinct from p_except and not (s.user_id = any (r.excluded))
     and siosia_master_role(s.user_id) is distinct from 'rider' and siosia_member_ok(s.user_id)
     and siosia_same_realm(r.rider_id, s.user_id);
  perform siosia_kick_push();
end $$;

create or replace function public.siosia_announce_booking(r public.rides)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform siosia_announce_booking(r, null);
end $$;

-- A booked ride for p_uid (v1 rules: lead, horizon, open bookings, fare frozen), optionally as
-- part of an appointment (V9): the passenger is a party, the appointment is accepted, the leg is
-- free, "there" before the start and "back" at or after it. Template bookings (series) do not
-- count against the daily limit. No caller checks here: the API wrappers and the sweep call it.
-- 2.21 (FR-414): siosia_book_core — p_booked_by = who booked it for the passenger p_uid (someone of the
-- client's side booking the provider's ride home): stored, and the passenger hears who; null = as before.
create or replace function public.siosia_book_core(p_uid uuid, p_pickup jsonb, p_dropoff jsonb, p_est_km float8, p_est_min float8,
                                                   p_fare_is_estimate boolean, p_scheduled_for timestamptz,
                                                   p_appointment uuid, p_leg text, p_template boolean, p_booked_by uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c app_config; r rides; a appointments;
  plat float8; plng float8; dlat float8; dlng float8; v_km float8; v_min float8; v_fixed numeric;
begin
  if siosia_master_role(p_uid) = 'driver' then return siosia_err('driver_only'); end if;
  begin
    plat := (p_pickup ->> 'lat')::float8;  plng := (p_pickup ->> 'lng')::float8;
    dlat := (p_dropoff ->> 'lat')::float8; dlng := (p_dropoff ->> 'lng')::float8;
  exception when others then return siosia_err('bad_input');
  end;
  if plat is null or plng is null or dlat is null or dlng is null
     or abs(plat) > 90 or abs(dlat) > 90 or abs(plng) > 180 or abs(dlng) > 180
     or p_est_km is null or p_est_min is null or p_est_km <= 0 or p_est_min < 0
     -- a day at most: a bigger one overflows est_min / the fare and, from a series template,
     -- would fail every sweep (NaN counts as bigger)
     or p_est_min > 1440 or p_est_km = 'Infinity'::float8 then
    return siosia_err('bad_input');
  end if;
  select * into c from app_config where id = 1;
  if c.service_lat is not null and c.service_lng is not null and c.service_radius_km is not null
     and siosia_km(c.service_lat, c.service_lng, plat, plng) > c.service_radius_km then
    return siosia_err('outside_area');
  end if;
  v_km := greatest(p_est_km, siosia_km(plat, plng, dlat, dlng));
  if v_km > c.max_trip_km then return siosia_err('too_far'); end if;
  v_min := greatest(1, p_est_min);
  if p_scheduled_for is null or p_scheduled_for < now() + make_interval(mins => c.booking_min_lead_min)
     or p_scheduled_for > now() + make_interval(days => c.booking_max_days) then
    return siosia_err('bad_time');
  end if;
  if p_appointment is not null then
    select * into a from appointments where id = p_appointment and (client_id = p_uid or provider_id = p_uid);
    if a.id is null then return siosia_err('not_found'); end if;
    if a.status <> 'accepted' then return siosia_err('not_accepted'); end if;
    if p_leg is null or p_leg not in ('there', 'back') then return siosia_err('bad_leg'); end if;
    if (p_leg = 'there' and p_scheduled_for >= a.starts_at) or (p_leg = 'back' and p_scheduled_for < a.starts_at) then
      return siosia_err('bad_time');
    end if;
    if exists (select 1 from rides where appointment_id = a.id and rider_id = p_uid and leg = p_leg
               and status not in ('cancelled', 'expired')) then
      return siosia_err('ride_exists');
    end if;
  elsif p_leg is not null then
    return siosia_err('bad_leg');
  end if;
  -- At most booking_max_open open, and 10 new bookings a day (each one notifies drivers);
  -- bookings a series template makes on its own do not count against the daily limit.
  if (select count(*) from rides where rider_id = p_uid and status = 'scheduled') >= c.booking_max_open
     or (not coalesce(p_template, false)
         and (select count(*) from rides where rider_id = p_uid and scheduled_for is not null and not auto_booked
              and requested_at > now() - interval '1 day') >= 10) then
    return siosia_err('too_many');
  end if;
  v_fixed := case when (siosia_master_of(p_uid)).role = 'rider' then (siosia_master_of(p_uid)).fixed_fare end;
  insert into rides (rider_id, status, scheduled_for, dispatch_started_at, pickup_lat, pickup_lng, pickup_label,
                     dropoff_lat, dropoff_lng, dropoff_label, est_km, est_min, fare, currency, fare_is_estimate,
                     appointment_id, leg, auto_booked, booked_by)
  values (p_uid, 'scheduled', p_scheduled_for, p_scheduled_for,
          plat, plng, left(btrim(coalesce(p_pickup ->> 'label', '')), 120),
          dlat, dlng, left(btrim(coalesce(p_dropoff ->> 'label', '')), 120),
          round(v_km::numeric, 1), round(v_min)::int,
          coalesce(v_fixed, siosia_fare(v_km::numeric, v_min::numeric)), c.currency,
          v_fixed is null and coalesce(p_fare_is_estimate, false),
          p_appointment, case when p_appointment is null then null else p_leg end, coalesce(p_template, false), p_booked_by)
  returning * into r;
  perform siosia_announce_booking(r);
  -- The other party hears that a ride was added (a series template tells once, when it is set);
  -- 2.21 (FR-414): one booked for the passenger — the passenger hears who booked it.
  if a.id is not null and p_booked_by is not null then
    perform siosia_push_appt(p_uid, 'appt_ride_added', a.id,
                             siosia_appt_params(a) || jsonb_build_object('leg', p_leg, 'time', r.scheduled_for, 'who', siosia_nick(p_booked_by)));
  elsif a.id is not null and not coalesce(p_template, false) then
    perform siosia_push_appt(case when a.client_id = p_uid then a.provider_id else a.client_id end, 'appt_ride_added', a.id,
                             siosia_appt_params(a) || jsonb_build_object('leg', p_leg, 'time', r.scheduled_for, 'who', siosia_nick(p_uid)));
  end if;
  return siosia_ok(siosia_ride_json(r, p_uid));
exception when unique_violation then
  return siosia_err('ride_exists');
end $$;

-- The v1 helper: a booking by its passenger (no one else booked it).
create or replace function public.siosia_book_for(p_uid uuid, p_pickup jsonb, p_dropoff jsonb, p_est_km float8, p_est_min float8,
                                                  p_fare_is_estimate boolean, p_scheduled_for timestamptz,
                                                  p_appointment uuid, p_leg text, p_template boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  return siosia_book_core(p_uid, p_pickup, p_dropoff, p_est_km, p_est_min, p_fare_is_estimate, p_scheduled_for,
                          p_appointment, p_leg, p_template, null);
end $$;

-- 2.21 (FR-414, V150): someone of the client's side (the client or their family) books the provider's
-- ride home — leg back of an accepted appointment, the provider the passenger (her ride, her rules:
-- lead, horizon, open bookings, ride_exists), booked_by = the caller. Returns the appointment.
create or replace function public.siosia_book_ride_for(p_appointment uuid, p_pickup jsonb, p_dropoff jsonb, p_est_km float8,
                                                       p_est_min float8, p_fare_is_estimate boolean, p_scheduled_for timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; v_res jsonb;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into a from appointments where id = p_appointment;
  if a.id is null or siosia_appt_side(a, v_uid) is distinct from 'client' or a.provider_id is null or a.provider_id = v_uid then
    return siosia_err('not_found');
  end if;
  -- the passenger's lock, as her own booking takes it
  perform pg_advisory_xact_lock(hashtextextended(a.provider_id::text, 7));
  perform siosia_sweep();
  v_res := siosia_book_core(a.provider_id, p_pickup, p_dropoff, p_est_km, p_est_min, p_fare_is_estimate, p_scheduled_for,
                            a.id, 'back', false, v_uid);
  if v_res ? 'error' then return v_res; end if;
  select * into a from appointments where id = p_appointment;
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- Bookings from a series' ride templates (V26): every accepted future occurrence whose pickup time
-- is within the booking horizon gets its booking once; a ride its passenger removed stays removed.
-- 2.18 (FR-408, APT-11): a date an accepted change moved goes to its own place — the end at the
-- series' place (within 150 m: a there ride's dropoff, a back ride's pickup) is the date's place, the
-- distance scaled by the template's route ratio (1–3, an estimate). FR-409 (APT-12): a booking refused
-- because its passenger already has the most open bookings is marked on the date (rides_skipped) and
-- told once (appt_ride_skipped); a later booking of that leg clears the mark. Twin of Engine.materialize.
create or replace function public.siosia_materialize_templates(p_series uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  s appointment_series; t jsonb; a appointments; v_user uuid; v_at timestamptz; c app_config;
  v_res jsonb; v_pu jsonb; v_do jsonb; v_end jsonb; v_km float8; v_min float8; v_ratio float8; v_est boolean;
begin
  select * into c from app_config where id = 1;
  select * into s from appointment_series where id = p_series;
  if s.id is null then return; end if;
  for t in select value from jsonb_array_elements(case when jsonb_typeof(s.ride_templates) = 'array'
                                                      then s.ride_templates else '[]'::jsonb end) loop
    v_user := case when t ->> 'passenger' = 'client' then s.client_id else s.provider_id end;
    for a in select * from appointments where series_id = s.id and status = 'accepted' and starts_at > now() order by starts_at loop
      begin
        v_at := case when t ->> 'leg' = 'there' then a.starts_at else a.starts_at + make_interval(mins => a.duration_min) end
                + make_interval(mins => (t ->> 'offsetMin')::int);
        continue when v_at < now() + make_interval(mins => c.booking_min_lead_min)
                   or v_at > now() + make_interval(days => c.booking_max_days);
        continue when exists (select 1 from rides where appointment_id = a.id and rider_id = v_user and leg = t ->> 'leg');
        v_pu := t -> 'pickup'; v_do := t -> 'dropoff';
        v_km := (t ->> 'estKm')::float8; v_min := (t ->> 'estMin')::float8;
        v_est := coalesce((t ->> 'fareIsEstimate')::boolean, false);
        v_end := case when t ->> 'leg' = 'there' then v_do else v_pu end;
        if s.place_lat is not null and a.place_lat is not null
           and (a.place_lat, a.place_lng, a.place_label) is distinct from (s.place_lat, s.place_lng, s.place_label)
           and siosia_km((v_end ->> 'lat')::float8, (v_end ->> 'lng')::float8, s.place_lat, s.place_lng) <= 0.15 then
          v_ratio := least(3, greatest(1, v_km / greatest(siosia_km((v_pu ->> 'lat')::float8, (v_pu ->> 'lng')::float8,
                                                                    (v_do ->> 'lat')::float8, (v_do ->> 'lng')::float8), 0.1)));
          if t ->> 'leg' = 'there' then v_do := siosia_appt_place(a); else v_pu := siosia_appt_place(a); end if;
          v_km := siosia_km((v_pu ->> 'lat')::float8, (v_pu ->> 'lng')::float8, (v_do ->> 'lat')::float8, (v_do ->> 'lng')::float8) * v_ratio;
          v_min := greatest(1, round(((t ->> 'estMin')::float8 * v_km / greatest((t ->> 'estKm')::float8, 0.1))::numeric));
          v_km := round(v_km::numeric, 3)::float8;
          v_est := true;
        end if;
        v_res := siosia_book_for(v_user, v_pu, v_do, v_km, v_min, v_est, v_at, a.id, t ->> 'leg', true);
        if v_res ->> 'error' = 'too_many' then
          if not ((t ->> 'leg') = any (a.rides_skipped)) then
            update appointments set rides_skipped = rides_skipped || (t ->> 'leg') where id = a.id;
            perform siosia_push_appt(v_user, 'appt_ride_skipped', a.id,
                                     siosia_appt_params(a) || jsonb_build_object('leg', t ->> 'leg', 'time', v_at, 'count', c.booking_max_open));
            perform siosia_notify_household(a.client_id);
            perform siosia_notify_household(a.provider_id);
          end if;
        elsif v_res ->> 'error' is null and (t ->> 'leg') = any (a.rides_skipped) then
          update appointments set rides_skipped = array_remove(rides_skipped, t ->> 'leg') where id = a.id;
        end if;
      exception when others then
        -- A bad template (or booking) must never stop the sweep, which runs inside every API call.
        raise warning 'siosia_materialize_templates: series % occurrence % skipped: %', s.id, a.id, sqlerrm;
      end;
    end loop;
  end loop;
  update appointment_series set templates_at = now() where id = s.id;
end $$;

-- Appointments of the sweep (before the v1 steps, under the same lock): unanswered series and
-- requests expire at their (first) start, accepted ones are done at their end, reminders go out
-- once per party and slot (marked in the same statement), template rides enter the horizon daily.
create or replace function public.siosia_sweep_appointments()
returns void language plpgsql security definer set search_path = public as $$
declare a appointments; s appointment_series; c app_config; v_slot int; v_max int; ch appointment_changes;
begin
  select * into c from app_config where id = 1;
  -- Every row below is handled in its own block: one bad row is skipped with a warning and never
  -- fails the sweep, which runs inside every API call (and every 10 s from pg_cron).
  -- 2.14 (FR-336, V90): a change proposal lapses unanswered (expired) at its moment, and ends
  -- (withdrawn) when its appointment is no longer accepted or done (its own news tells); both refetch.
  -- 2.14.1 (FR-342): a pending move survives its appointment becoming done (moves stay open 30 days).
  -- 2.18 (FR-403, CH-12): a lapse is told to its proposer (appt_change_lapsed).
  for ch in select x.* from appointment_changes x join appointments y on y.id = x.appointment_id
             where x.status = 'proposed' and (now() >= x.expires_at or y.status not in ('accepted', 'done'))
             for update of x skip locked loop
    begin
      select * into a from appointments where id = ch.appointment_id;
      update appointment_changes set status = case when a.status in ('accepted', 'done') then 'expired' else 'withdrawn' end,
                                     answered_at = now()
       where id = ch.id and status = 'proposed';
      if found and a.status in ('accepted', 'done') then
        perform siosia_push_appt(ch.proposed_by, 'appt_change_lapsed', a.id, siosia_change_params(a, ch, ch.proposed_by));
      end if;
      perform siosia_notify_household(a.client_id);
      perform siosia_notify_household(a.provider_id);
    exception when others then
      raise warning 'siosia_sweep_appointments: change % skipped: %', ch.id, sqlerrm;
    end;
  end loop;
  -- An unanswered series expires as a whole when its first occurrence starts (one notification) —
  -- 2.18 (FR-407, APT-10): the earliest date still requested (a withdrawn first date is no deadline).
  for s in select * from appointment_series x where x.status = 'requested'
             and coalesce((select min(y.starts_at) from appointments y where y.series_id = x.id and y.status = 'requested'),
                          x.first_start) <= now()
             for update skip locked loop
    begin
      update appointments set status = 'expired', ended_at = now() where series_id = s.id and status = 'requested';
      update appointment_series set status = 'expired' where id = s.id;
      select * into a from appointments where series_id = s.id order by seq limit 1;
      -- An open series nobody took (2.1, V37): the client is told "nobody took it".
      perform siosia_push_appt(s.client_id, 'appt_expired', a.id, siosia_appt_params(a) || siosia_series_params(s.id)
                               || case when s.provider_id is null then '{"open": true}'::jsonb else '{}'::jsonb end);
    exception when others then
      raise warning 'siosia_sweep_appointments: series % skipped: %', s.id, sqlerrm;
    end;
  end loop;
  -- A request unanswered at its start expires; the client is told.
  for a in select * from appointments where status = 'requested' and series_id is null and starts_at <= now()
           for update skip locked loop
    begin
      update appointments set status = 'expired', ended_at = now() where id = a.id;
      perform siosia_push_appt(a.client_id, 'appt_expired', a.id, siosia_appt_params(a)
                               || case when a.provider_id is null then '{"open": true}'::jsonb else '{}'::jsonb end);
    exception when others then
      raise warning 'siosia_sweep_appointments: appointment % skipped: %', a.id, sqlerrm;
    end;
  end loop;
  -- An accepted appointment is done at its end ("in progress" is derived, never stored); 2.6
  -- (FR-271): with a price, its summary goes out once.
  for a in update appointments set status = 'done', ended_at = starts_at + make_interval(mins => duration_min)
            where status = 'accepted' and starts_at + make_interval(mins => duration_min) <= now() returning * loop
    begin
      perform siosia_announce_cost(a, false);
    exception when others then
      raise warning 'siosia_sweep_appointments: summary of % skipped: %', a.id, sqlerrm;
    end;
  end loop;
  -- Reminders: once per slot for both parties (an open request: its client only, V37); none for a
  -- moment that had passed at the request.
  select coalesce(max(x), 0) into v_max from unnest(c.appt_reminder_min) x;
  for a in select * from appointments where status in ('requested', 'accepted') and starts_at > now()
             and starts_at <= now() + make_interval(mins => v_max) for update skip locked loop
    begin
      foreach v_slot in array c.appt_reminder_min loop
        if now() >= a.starts_at - make_interval(mins => v_slot) and a.requested_at <= a.starts_at - make_interval(mins => v_slot)
           and not (v_slot = any (a.reminded)) then
          update appointments set reminded = reminded || v_slot where id = a.id and not (v_slot = any (reminded));
          if found then
            perform siosia_push_appt(a.client_id, 'appt_reminder', a.id, siosia_reminder_params(a, v_slot, 'client'));
            if a.provider_id is not null then
              perform siosia_push_appt(a.provider_id, 'appt_reminder', a.id, siosia_reminder_params(a, v_slot, 'provider'));
            end if;
          end if;
        end if;
      end loop;
    exception when others then
      raise warning 'siosia_sweep_appointments: reminders of % skipped: %', a.id, sqlerrm;
    end;
  end loop;
  -- Series rides: occurrences that came within the booking horizon (once a day per series).
  for s in select * from appointment_series where status = 'answered' and ride_templates <> '[]'::jsonb
             and (templates_at is null or templates_at < now() - interval '1 day') for update skip locked loop
    begin
      perform siosia_materialize_templates(s.id);
    exception when others then
      raise warning 'siosia_sweep_appointments: templates of series % skipped: %', s.id, sqlerrm;
      -- Still counts as this day's run, so a broken series is not retried on every call.
      update appointment_series set templates_at = now() where id = s.id;
    end;
  end loop;
end $$;

-- Every member with a profile refetches (2.1: an open request is on everyone's list).
create or replace function public.siosia_notify_members()
returns void language plpgsql security definer set search_path = public as $$
declare u record;
begin
  for u in select user_id from profiles where not deleted loop
    perform siosia_notify(u.user_id);
  end loop;
end $$;

-- Realtime: any change of an appointment tells both parties to refetch (no new channels). An open
-- request that appears, is taken or ends (withdrawn, expired, its client gone) changes every
-- member's list and badge (V36); siosia_send keeps it to one message per member and transaction.
create or replace function public.siosia_appointments_trigger()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- 2.6 (FR-256): the families of both parties refetch too.
  perform siosia_notify_household(new.client_id);
  perform siosia_notify_household(new.provider_id);
  if (tg_op = 'INSERT' and new.provider_id is null)
     or (tg_op = 'UPDATE' and old.provider_id is null
         and (new.provider_id is not null or new.status is distinct from old.status)) then
    perform siosia_notify_members();
  end if;
  return null;
end $$;

drop trigger if exists siosia_appointments_notify on public.appointments;
create trigger siosia_appointments_notify after insert or update on public.appointments
  for each row execute function public.siosia_appointments_trigger();

-- 2.16 (FR-379, SEC-4): a request declined, withdrawn (cancelled before anyone accepted it) or
-- expired lets go of its kids — its provider (or a candidate) loses sight of them at once, whichever
-- path changed it. Twin of Engine.detachKids.
create or replace function public.siosia_appt_kids_detach()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from appointment_kids where appointment_id = new.id;
  return null;
end $$;

drop trigger if exists siosia_appointments_kids on public.appointments;
create trigger siosia_appointments_kids after update of status on public.appointments
  for each row when (new.status is distinct from old.status
                     and (new.status in ('declined', 'expired') or (new.status = 'cancelled' and old.status = 'requested')))
  execute function public.siosia_appt_kids_detach();

-- … and what was left attached before 2.16 (once; nothing to do on a later run): a declined or
-- expired request, and one cancelled without ever being accepted.
delete from public.appointment_kids ak using public.appointments a
 where a.id = ak.appointment_id
   and (a.status in ('declined', 'expired') or (a.status = 'cancelled' and a.answered_at is null));

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.0: client API — catalog, requests, answers, cancellations, rides, schedule, history
-- ---------------------------------------------------------------------------------------------

-- The enabled catalog with who offers each "time" entry (public ids, never user ids), without the caller.
create or replace function public.siosia_catalog()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(false); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(coalesce((
    select jsonb_agg(x.e || jsonb_build_object('providers',
             case when x.e ->> 'kind' <> 'time' then '[]'::jsonb else coalesce((
               -- 2.3 (FR-211): a provider's photo is shown in the catalog
               -- 2.6 (FR-262): with the viewer's family's contract rate for this entry
               select jsonb_agg(siosia_public_party(p.user_id, true)
                                || jsonb_build_object('contractRate', (select r.per_hour from siosia_contract_rate(v_uid, p.user_id, x.e ->> 'id') r))
                                order by p.nickname)
                 from profiles p
                where not p.deleted and p.user_id <> v_uid
                  -- 2.8 (V68, V70): who offers it (or its base), or has a contract for it with my family
                  and (siosia_offers_service(p.user_id, x.e ->> 'id')
                       or exists (select 1 from siosia_contract_rate(v_uid, p.user_id, x.e ->> 'id')))
                  and siosia_member_ok(p.user_id) and siosia_same_realm(v_uid, p.user_id)
                  and siosia_listed(p.user_id, v_uid)), '[]'::jsonb) end)
           order by x.ord)
      from app_config c, jsonb_array_elements(coalesce(c.services, '[]'::jsonb)) with ordinality as x(e, ord)
     where c.id = 1 and coalesce((x.e ->> 'enabled')::boolean, false)), '[]'::jsonb));
end $$;

-- Send request (V3, V4, V23): one provider, a time entry they offer, start and duration within the
-- rules, a place unless the entry allows none; optionally repeating weekly / every 2 weeks.
-- 2.1 (FR-160, V34): no provider (p_provider null) = an open request to anyone in the group —
-- every other rule and limit the same, only the checks of a provider skipped.
-- 2.3 (FR-201): p_kids = the client's own kids to attach, to every occurrence of a series (the
-- 2.0 signature below passes none; cached apps keep working).
-- 2.12.2: p_custom_price = the client's custom payment per occurrence (1 … 10000) instead of the
-- rate; null = the rate (a contract's, else the price list's — an entry without a price of its
-- own takes its base's: a YOLO event the Childcare price). The 2.3 signature passes none.
create or replace function public.siosia_request_service(p_service text, p_provider text, p_starts_at timestamptz,
                                                         p_duration int, p_place jsonb, p_note text, p_repeat jsonb,
                                                         p_kids uuid[], p_custom_price numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_err text := siosia_guard(true); v_uid uuid := auth.uid(); c app_config; e jsonb; d jsonb; v_prov uuid; v_kids uuid[];
  v_list jsonb; v_custom numeric := round(p_custom_price, 2);
  v_note text := btrim(coalesce(p_note, '')); v_price numeric; v_rate numeric; v_contract uuid; v_every int; v_count int; v_until timestamptz;
  v_starts timestamptz[] := '{}'; v_t timestamptz; k int; s appointment_series; a appointments; v_first appointments;
  v_place jsonb := case when p_place is null or jsonb_typeof(p_place) = 'null' then null else p_place end; u record;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  select * into c from app_config where id = 1;
  e := siosia_service(p_service);
  if e is null or e ->> 'kind' <> 'time' or not coalesce((e ->> 'enabled')::boolean, false) then
    return siosia_err('bad_service');
  end if;
  if p_provider is not null then
    select user_id into v_prov from profiles where public_id = p_provider and not deleted;
    if v_prov is null or v_prov = v_uid or not siosia_member_ok(v_prov) or not siosia_same_realm(v_uid, v_prov) then
      return siosia_err('no_provider');
    end if;
    -- 2.8 (V68, V70): offered (itself or its base), or on a contract between my family and them.
    if not siosia_offers_service(v_prov, p_service) and not exists (select 1 from siosia_contract_rate(v_uid, v_prov, p_service)) then
      return siosia_err('not_offered');
    end if;
  end if;
  if p_starts_at is null or p_starts_at < now() + make_interval(mins => c.booking_min_lead_min)
     or p_starts_at > now() + make_interval(days => c.booking_max_days) then
    return siosia_err('bad_time');
  end if;
  d := e -> 'duration';
  if p_duration is null or p_duration < (d ->> 'min')::int or p_duration > (d ->> 'max')::int
     or (p_duration - (d ->> 'min')::int) % (d ->> 'step')::int <> 0 then
    return siosia_err('bad_duration');
  end if;
  if (v_place is null and coalesce((e ->> 'needsPlace')::boolean, true))
     or (v_place is not null and (not siosia_valid_place(v_place) or v_place -> 'lat' is null))
     or char_length(v_note) > 200 then
    return siosia_err('bad_input');
  end if;
  -- The kids to attach are the caller's own, each once (bad_input otherwise); none = an empty list.
  v_kids := siosia_own_kids(v_uid, p_kids);
  if v_kids is null then return siosia_err('bad_input'); end if;
  if p_custom_price is not null and (v_custom < 1 or v_custom > 10000) then return siosia_err('bad_input'); end if;
  -- The price list's: the entry's own, else (2.12.2) its enabled base's — a YOLO event takes Childcare's.
  v_list := siosia_list_price(e);
  v_price := case when jsonb_typeof(v_list -> 'perHour') = 'number'
                    then round((v_list ->> 'perHour')::numeric * p_duration / 60, 2)
                  when jsonb_typeof(v_list -> 'fixed') = 'number' then (v_list ->> 'fixed')::numeric end;
  -- 2.6 (FR-262, V62): an active contract between my family and the provider sets the rate.
  select r.contract_id, r.per_hour into v_contract, v_rate from siosia_contract_rate(v_uid, v_prov, p_service) r;
  if p_custom_price is not null then
    -- 2.12.2: the custom payment replaces the rate.
    v_price := v_custom; v_rate := null; v_contract := null;
  elsif v_contract is not null then
    v_price := round(v_rate * p_duration / 60.0, 2);
  else
    v_rate := case when jsonb_typeof(v_list -> 'perHour') = 'number' then (v_list ->> 'perHour')::numeric end;
  end if;
  -- The occurrences: one, or a weekly / every-2-weeks series (2…seriesMaxCount, within seriesMaxDays).
  if p_repeat is null or jsonb_typeof(p_repeat) = 'null' then
    v_starts := array[p_starts_at];
  else
    v_every := case when p_repeat ->> 'every' in ('1', '2') then (p_repeat ->> 'every')::int end;
    if v_every is null then return siosia_err('bad_repeat'); end if;
    if jsonb_typeof(p_repeat -> 'count') = 'number' then
      v_count := (p_repeat ->> 'count')::int;
      if v_count not between 2 and c.appt_series_max_count then return siosia_err('bad_repeat'); end if;
      for k in 0 .. v_count - 1 loop
        v_starts := v_starts || siosia_add_weeks(p_starts_at, k * v_every, c.timezone);
      end loop;
    elsif jsonb_typeof(p_repeat -> 'until') = 'number' then
      v_until := to_timestamp((p_repeat ->> 'until')::float8 / 1000);
      k := 0;
      loop
        v_t := siosia_add_weeks(p_starts_at, k * v_every, c.timezone);
        exit when (v_t at time zone c.timezone)::date > (v_until at time zone c.timezone)::date
               or k > c.appt_series_max_count;
        v_starts := v_starts || v_t;
        k := k + 1;
      end loop;
      if cardinality(v_starts) not between 2 and c.appt_series_max_count then return siosia_err('bad_repeat'); end if;
    else
      return siosia_err('bad_repeat');
    end if;
    if v_starts[cardinality(v_starts)] > now() + make_interval(days => c.appt_series_max_days) then
      return siosia_err('bad_repeat');
    end if;
  end if;
  -- Limits: ≤ 10 open single appointments, ≤ 3 open series, ≤ 20 new a day (a series counts once).
  if cardinality(v_starts) = 1 then
    if (select count(*) from appointments where client_id = v_uid and series_id is null
          and status in ('requested', 'accepted') and starts_at > now()) >= 10 then
      return siosia_err('too_many');
    end if;
  elsif (select count(*) from appointment_series x where x.client_id = v_uid and x.status in ('requested', 'answered')
           and exists (select 1 from appointments y where y.series_id = x.id
                        and y.status in ('requested', 'accepted') and y.starts_at > now())) >= 3 then
    return siosia_err('too_many');
  end if;
  if (select count(*) from appointments where client_id = v_uid and series_id is null and requested_at > now() - interval '1 day')
     + (select count(*) from appointment_series where client_id = v_uid and requested_at > now() - interval '1 day') >= 20 then
    return siosia_err('too_many');
  end if;
  -- The place as siosia_clean_place keeps it: the label trimmed and cut to the columns' 120.
  if cardinality(v_starts) > 1 then
    insert into appointment_series (client_id, provider_id, service_id, rule, first_start, duration_min, count, until,
                                    place_lat, place_lng, place_label, note, price, currency)
    values (v_uid, v_prov, p_service, case when v_every = 1 then 'weekly' else 'biweekly' end, v_starts[1], p_duration,
            cardinality(v_starts), v_starts[cardinality(v_starts)],
            (v_place ->> 'lat')::float8, (v_place ->> 'lng')::float8, left(btrim(v_place ->> 'label'), 120),
            v_note, v_price, c.currency)
    returning * into s;
  end if;
  for k in 1 .. cardinality(v_starts) loop
    insert into appointments (client_id, provider_id, service_id, starts_at, duration_min, place_lat, place_lng, place_label,
                              note, price, currency, series_id, seq, rate, contract_id, price_custom)
    values (v_uid, v_prov, p_service, v_starts[k], p_duration,
            (v_place ->> 'lat')::float8, (v_place ->> 'lng')::float8, left(btrim(v_place ->> 'label'), 120),
            v_note, v_price, c.currency, s.id, case when s.id is null then null else k end, v_rate, v_contract,
            p_custom_price is not null)
    returning * into a;
    insert into appointment_kids (appointment_id, kid_id) select a.id, x from unnest(v_kids) x;
    if k = 1 then v_first := a; end if;
  end loop;
  if v_prov is not null then
    perform siosia_push_appt(v_prov, 'appt_new', v_first.id, siosia_appt_params(v_first) || siosia_series_params(s.id));
  else
    -- Every other member hears of an open request once (V36), tagged with its (first) date; their
    -- lists change (siosia_appointments_trigger).
    -- 2.15 (FR-353): not the client's own family — they cannot take it (FR-254).
    for u in select user_id from profiles where not deleted and user_id <> v_uid and siosia_same_realm(v_uid, user_id)
                                              and not siosia_same_family(v_uid, user_id) loop
      perform siosia_push_appt(u.user_id, 'appt_open', v_first.id,
                               siosia_appt_params(v_first) || siosia_series_params(s.id) || '{"open": true}'::jsonb);
    end loop;
  end if;
  return siosia_ok(siosia_appointment_json(v_first, v_uid));
end $$;

-- The 2.3 call (NFR-18: cached apps): the same request at the rate.
create or replace function public.siosia_request_service(p_service text, p_provider text, p_starts_at timestamptz,
                                                         p_duration int, p_place jsonb, p_note text, p_repeat jsonb,
                                                         p_kids uuid[])
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  return siosia_request_service(p_service, p_provider, p_starts_at, p_duration, p_place, p_note, p_repeat, p_kids, null::numeric);
end $$;

-- The 2.0 call (NFR-18: cached apps): the same request, no kids.
create or replace function public.siosia_request_service(p_service text, p_provider text, p_starts_at timestamptz,
                                                         p_duration int, p_place jsonb, p_note text, p_repeat jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  return siosia_request_service(p_service, p_provider, p_starts_at, p_duration, p_place, p_note, p_repeat, null::uuid[], null::numeric);
end $$;

-- The answer itself (V5, V24), for siosia_answer_appointment and siosia_take_request: only the
-- provider, only while requested (atomic). A series is answered as a whole: Accept takes every
-- occurrence that does not clash and declines the rest. Returns an error code, or null when done;
-- nothing is changed before an error.
create or replace function public.siosia_answer_as(p_uid uuid, p_id uuid, p_decision text)
returns text language plpgsql security definer set search_path = public as $$
declare a appointments; o appointments; v_declined timestamptz[] := '{}'; v_accepted int := 0;
begin
  select * into a from appointments where id = p_id and provider_id = p_uid;
  if a.id is null then return 'not_found'; end if;
  if a.status <> 'requested' then return 'illegal_transition'; end if;
  if a.series_id is null then
    if p_decision = 'accept' then
      if siosia_provider_busy(p_uid, a.starts_at, a.duration_min, a.id) then return 'overlap'; end if;
      update appointments set status = 'accepted', answered_at = now()
       where id = a.id and status = 'requested' and provider_id = p_uid;
      if not found then return 'illegal_transition'; end if;
      perform siosia_push_appt(a.client_id, 'appt_accepted', a.id, siosia_appt_params(a));
    else
      update appointments set status = 'declined', answered_at = now(), ended_at = now()
       where id = a.id and status = 'requested' and provider_id = p_uid;
      if not found then return 'illegal_transition'; end if;
      perform siosia_push_appt(a.client_id, 'appt_declined', a.id, siosia_appt_params(a));
    end if;
  else
    perform 1 from appointment_series where id = a.series_id for update;
    for o in select * from appointments where series_id = a.series_id and status = 'requested' order by seq for update loop
      if p_decision = 'accept' and not siosia_provider_busy(p_uid, o.starts_at, o.duration_min, o.id) then
        update appointments set status = 'accepted', answered_at = now() where id = o.id;
        v_accepted := v_accepted + 1;
      else
        update appointments set status = 'declined', answered_at = now(), ended_at = now() where id = o.id;
        if p_decision = 'accept' then v_declined := v_declined || o.starts_at; end if;
      end if;
    end loop;
    update appointment_series set status = 'answered', answered_at = now() where id = a.series_id;
    perform siosia_push_appt(a.client_id, case when v_accepted > 0 then 'appt_accepted' else 'appt_declined' end, a.id,
                             siosia_appt_params(a) || siosia_series_params(a.series_id)
                             || jsonb_build_object('accepted', v_accepted, 'declined', to_jsonb(v_declined)));
  end if;
  return null;
end $$;

-- Accept / Decline (V5, V24): the provider answers a request addressed to them.
create or replace function public.siosia_answer_appointment(p_id uuid, p_decision text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if p_decision is null or p_decision not in ('accept', 'decline') then return siosia_err('bad_input'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  v_err := siosia_answer_as(v_uid, p_id, p_decision);
  if v_err is not null then return siosia_err(v_err); end if;
  select * into a from appointments where id = p_id;
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- I can do it (2.1, FR-163, V35): the caller takes someone's open request — becomes its provider
-- and accepts it in one transaction. The claim is atomic (… WHERE provider_id IS NULL): the first
-- taker wins, the others get taken. A series is taken as a whole and answered like any series
-- (dates clashing with the taker's schedule declined) — unless every open date clashes (B6): then,
-- as for a single request that clashes, it fails with overlap and stays open, untouched (no claim,
-- no decline, nothing told). The client is told as for an accept; every member's list changes
-- (siosia_appointments_trigger), nothing more is pushed to them.
create or replace function public.siosia_take_request(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; o appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  select * into a from appointments where id = p_id;
  if a.id is null or not siosia_same_realm(v_uid, a.client_id) then return siosia_err('not_found'); end if;
  -- 2.6 (FR-254): my family's open request is ours, not one to take.
  if a.client_id = v_uid or siosia_same_family(v_uid, a.client_id) then return siosia_err('forbidden'); end if;
  if a.provider_id is not null then return siosia_err('taken'); end if;
  if a.status <> 'requested' or a.starts_at <= now() then return siosia_err('illegal_transition'); end if;
  -- Before the claim (twin of takeRequest): the caller is free for the request, or for at least
  -- one open date of the series — otherwise nothing is claimed, changed or told.
  if not exists (select 1 from appointments x
                  where (x.id = a.id or x.series_id = a.series_id)
                    and x.provider_id is null and x.status = 'requested'
                    and not siosia_provider_busy(v_uid, x.starts_at, x.duration_min, x.id)) then
    return siosia_err('overlap');
  end if;
  begin
    -- The claim locks the series row first, then its occurrences (the order of siosia_answer_as
    -- and siosia_cancel_appointment). A concurrent taker waits on the row, then finds it no longer open.
    if a.series_id is null then
      update appointments set provider_id = v_uid where id = a.id and provider_id is null and status = 'requested';
      o := a;
    else
      update appointment_series set provider_id = v_uid where id = a.series_id and provider_id is null and status = 'requested';
      if found then
        update appointments set provider_id = v_uid where series_id = a.series_id and provider_id is null and status = 'requested';
        -- A series row with no open date left: its claim is undone with this block.
        if not found then raise exception using errcode = 'P0001', message = 'illegal_transition'; end if;
        -- The Accept is for a date actually claimed: the one asked for may have been withdrawn meanwhile.
        select * into o from appointments
         where series_id = a.series_id and provider_id = v_uid and status = 'requested' order by seq limit 1;
      end if;
    end if;
    if not found then
      -- Lost to someone faster, or the client withdrew it meanwhile (nothing of ours to undo).
      select * into a from appointments where id = p_id;
      return siosia_err(case when a.provider_id is not null then 'taken' else 'illegal_transition' end);
    end if;
    v_err := siosia_answer_as(v_uid, o.id, 'accept');
    -- overlap (a single request): the claim is undone with this block, the request stays open.
    if v_err is not null then raise exception using errcode = 'P0001', message = v_err; end if;
    -- The second guard for a series (V35): had every open date come to clash since the check above
    -- (a withdrawal racing the claim), nothing was accepted — the claim, the declines and the
    -- notification are undone with this block and the series stays open.
    if a.series_id is not null and not exists (select 1 from appointments
                                                where series_id = a.series_id and provider_id = v_uid and status = 'accepted') then
      raise exception using errcode = 'P0001', message = 'overlap';
    end if;
  exception when raise_exception then
    return siosia_err(sqlerrm);
  end;
  -- 2.6 (FR-262): the taker's contract with the client's family reprices what was accepted —
  -- 2.12.2: not a custom payment, which stays as the client set it.
  update appointments x set rate = r.per_hour, contract_id = r.contract_id, price = round(r.per_hour * x.duration_min / 60.0, 2)
    from siosia_contract_rate(a.client_id, v_uid, a.service_id) r
   where (x.id = a.id or x.series_id = a.series_id) and x.provider_id = v_uid and x.status = 'accepted' and not x.price_custom;
  if a.series_id is not null and not a.price_custom then
    update appointment_series s set price = round(r.per_hour * s.duration_min / 60.0, 2)
      from siosia_contract_rate(a.client_id, v_uid, a.service_id) r where s.id = a.series_id;
  end if;
  -- The date asked for — or, when that one was withdrawn as the claim landed, the first date taken.
  select * into a from appointments where id = p_id;
  if a.provider_id is distinct from v_uid then select * into a from appointments where id = o.id; end if;
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- Cancel (FR-102, V25): the client may withdraw a request; either party may cancel an accepted
-- appointment before it starts. A series offers this one or all remaining (future) occurrences.
-- Rides follow (V10); the other party is told once; nothing is counted (decision Q11).
create or replace function public.siosia_cancel_appointment(p_id uuid, p_reason text, p_scope text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; v_who text;
  v_ids uuid[]; v_from timestamptz; v_series boolean; v_sid uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  -- Locks in the order of siosia_take_request and siosia_answer_as — the series row first, then
  -- the occurrence — so a take of an open series and its client withdrawing it never deadlock.
  select series_id into v_sid from appointments where id = p_id and (client_id = v_uid or provider_id = v_uid);
  if v_sid is not null then perform 1 from appointment_series where id = v_sid for update; end if;
  select * into a from appointments where id = p_id and (client_id = v_uid or provider_id = v_uid) for update;
  if a.id is null then return siosia_err('not_found'); end if;
  v_who := case when a.client_id = v_uid then 'client' else 'provider' end;
  v_series := coalesce(p_scope, 'one') = 'series' and a.series_id is not null;
  if v_series then
    select array_agg(id order by starts_at), min(starts_at) into v_ids, v_from from appointments
     where series_id = a.series_id and starts_at > now()
       and (status = 'accepted' or (status = 'requested' and v_who = 'client'));
    if v_ids is null then return siosia_err('illegal_transition'); end if;
  else
    if now() >= a.starts_at or not (a.status = 'accepted' or (a.status = 'requested' and v_who = 'client')) then
      return siosia_err('illegal_transition');
    end if;
    v_ids := array[a.id];
    v_from := a.starts_at;
  end if;
  update appointments set status = 'cancelled', ended_at = now(), cancelled_by = v_who,
                          cancel_reason = nullif(left(btrim(coalesce(p_reason, '')), 60), '')
   where id = any (v_ids) and status in ('requested', 'accepted');
  perform siosia_cascade_rides(v_ids);
  -- 2.14 (FR-336): a pending change of a cancelled date ends with it (nobody is told).
  update appointment_changes set status = 'withdrawn', answered_at = now()
   where appointment_id = any (v_ids) and status = 'proposed';
  if a.series_id is not null and not exists (select 1 from appointments where series_id = a.series_id
                                               and status in ('requested', 'accepted') and starts_at > now()) then
    update appointment_series set status = 'cancelled' where id = a.series_id and status in ('requested', 'answered');
  end if;
  perform siosia_push_appt(case when v_who = 'client' then a.provider_id else a.client_id end, 'appt_cancelled', a.id,
                           siosia_appt_params(a) || jsonb_build_object('who', siosia_nick(v_uid))
                           || case when v_series then jsonb_build_object('from', v_from, 'left', cardinality(v_ids))
                                   else '{}'::jsonb end);
  return siosia_ok('true'::jsonb);
end $$;

-- A booked ride, now also as part of an appointment (new overload; the v1 signature stays).
create or replace function public.siosia_book_ride(p_pickup jsonb, p_dropoff jsonb, p_est_km float8, p_est_min float8,
                                                   p_fare_is_estimate boolean, p_scheduled_for timestamptz,
                                                   p_appointment uuid, p_leg text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  return siosia_book_for(v_uid, p_pickup, p_dropoff, p_est_km, p_est_min, p_fare_is_estimate, p_scheduled_for,
                         p_appointment, p_leg, false);
end $$;

-- A series ride template (V26): the caller is the passenger; one template per passenger and leg.
-- offsetMin: from the start for "there" (negative), from the end for "back". Bookings within the
-- horizon are made at once; the sweep adds the rest daily.
create or replace function public.siosia_set_ride_template(p_series uuid, p_template jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); s appointment_series; a appointments;
  v_role text; v_leg text := p_template ->> 'leg'; v_off int; t jsonb; c app_config; v_same boolean;
  v_km numeric; v_min numeric;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if siosia_master_role(v_uid) = 'driver' then return siosia_err('driver_only'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  select * into s from appointment_series where id = p_series and (client_id = v_uid or provider_id = v_uid) for update;
  if s.id is null then return siosia_err('not_found'); end if;
  if s.status <> 'answered' or not exists (select 1 from appointments where series_id = s.id and status = 'accepted') then
    return siosia_err('not_accepted');
  end if;
  if v_leg is null or v_leg not in ('there', 'back') then return siosia_err('bad_leg'); end if;
  -- Null-safe: a missing field is a bad template, never a pass (null <> 'number' is not true).
  if jsonb_typeof(p_template -> 'offsetMin') is distinct from 'number' or jsonb_typeof(p_template -> 'estKm') is distinct from 'number'
     or jsonb_typeof(p_template -> 'estMin') is distinct from 'number'
     or jsonb_typeof(p_template -> 'pickup') is distinct from 'object' or jsonb_typeof(p_template -> 'dropoff') is distinct from 'object'
     or not siosia_valid_place(p_template -> 'pickup') or not siosia_valid_place(p_template -> 'dropoff') then
    return siosia_err('bad_input');
  end if;
  -- Bounded like a booking (siosia_book_for): what the sweep books later must never overflow
  -- there. All in numeric (max_trip_km too), so no number however huge or tiny fails a cast: the
  -- estimates are kept to 3 decimals (round3 in the engine) and a trip that rounds to 0 km is none.
  select * into c from app_config where id = 1;
  v_km := (p_template ->> 'estKm')::numeric;
  v_min := (p_template ->> 'estMin')::numeric;
  if round(v_km, 3) <= 0 or v_min < 0 or v_min > 1440 then return siosia_err('bad_input'); end if;
  -- Over the longest trip is too far, as for a booking (not a bad template).
  if v_km > c.max_trip_km::numeric then return siosia_err('too_far'); end if;
  if abs((p_template ->> 'offsetMin')::numeric) > 1440 then return siosia_err('bad_time'); end if;
  -- Whole minutes, cut toward 0 like Math.trunc (a text cast to int refuses -30.5).
  v_off := trunc((p_template ->> 'offsetMin')::numeric)::int;
  if (v_leg = 'there' and v_off not between -1440 and -1) or (v_leg = 'back' and v_off not between -s.duration_min and 1440) then
    return siosia_err('bad_time');
  end if;
  v_role := case when s.client_id = v_uid then 'client' else 'provider' end;
  -- Stored clean (only the known keys, places as siosia_save_home keeps them), never the caller's JSON.
  t := jsonb_build_object('passenger', v_role, 'leg', v_leg,
                          'pickup', siosia_clean_place(p_template -> 'pickup'), 'dropoff', siosia_clean_place(p_template -> 'dropoff'),
                          'offsetMin', v_off, 'estKm', round(v_km, 3)::float8, 'estMin', round(v_min, 3)::float8,
                          'fareIsEstimate', coalesce(p_template -> 'fareIsEstimate' = 'true'::jsonb, false));
  -- The same template again changes nothing and tells nobody (a party cannot flood the other).
  -- (case, not and: only a list is read as one, whatever the planner does)
  v_same := case when jsonb_typeof(s.ride_templates) = 'array'
                 then exists (select 1 from jsonb_array_elements(s.ride_templates) x
                               where x ->> 'passenger' = v_role and x ->> 'leg' = v_leg and x = t)
                 else false end;
  if not v_same then
    update appointment_series
       set ride_templates = coalesce((select jsonb_agg(x)
                                        from jsonb_array_elements(case when jsonb_typeof(ride_templates) = 'array'
                                                                       then ride_templates else '[]'::jsonb end) x
                                       where not (x ->> 'passenger' = v_role and x ->> 'leg' = v_leg)), '[]'::jsonb) || t
     where id = s.id;
  end if;
  perform siosia_materialize_templates(s.id);
  select * into a from appointments where series_id = s.id and status in ('requested', 'accepted') and starts_at > now()
   order by starts_at limit 1;
  if a.id is null then select * into a from appointments where series_id = s.id order by seq desc limit 1; end if;
  if not v_same then
    perform siosia_push_appt(case when v_role = 'client' then s.provider_id else s.client_id end, 'appt_ride_added', a.id,
                             siosia_appt_params(a) || siosia_series_params(s.id)
                             || jsonb_build_object('leg', v_leg, 'who', siosia_nick(v_uid), 'repeat', true));
  end if;
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- No more rides for this series (the caller's template for a leg); existing bookings stay.
create or replace function public.siosia_drop_ride_template(p_series uuid, p_leg text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); s appointment_series; v_role text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into s from appointment_series where id = p_series and (client_id = v_uid or provider_id = v_uid) for update;
  if s.id is null then return siosia_err('not_found'); end if;
  v_role := case when s.client_id = v_uid then 'client' else 'provider' end;
  update appointment_series
     set ride_templates = coalesce((select jsonb_agg(x)
                                      from jsonb_array_elements(case when jsonb_typeof(ride_templates) = 'array'
                                                                     then ride_templates else '[]'::jsonb end) x
                                     where not (x ->> 'passenger' = v_role and x ->> 'leg' = p_leg)), '[]'::jsonb)
   where id = s.id;
  perform siosia_notify(s.client_id);
  perform siosia_notify(s.provider_id);
  return siosia_ok('true'::jsonb);
end $$;

-- Planned (V17): everything upcoming in both roles — appointments (requested / accepted, until
-- their end; my open requests among them) and rides (booked as rider, taken as driver, the active
-- one) — and (2.1, FR-161) the open requests of others I could take.
create or replace function public.siosia_planned()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(false); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  return siosia_ok(jsonb_build_object(
    'appointments', coalesce((select jsonb_agg(siosia_appointment_json(a, v_uid) order by a.starts_at)
                                from appointments a
                               where siosia_sees(v_uid, a)
                                 and ((a.status in ('requested', 'accepted')
                                       and a.starts_at + make_interval(mins => a.duration_min) > now())
                                      -- 2.14 (FR-339): a finished one with a new length pending between its parties
                                      -- (2.20, FR-412: between its two sides — the families too)
                                      or (a.status = 'done' and siosia_appt_side(a, v_uid) is not null
                                          and exists (select 1 from appointment_changes ch
                                                       where ch.appointment_id = a.id and ch.status = 'proposed')))), '[]'::jsonb),
    'rides', coalesce((select jsonb_agg(siosia_ride_json(x, v_uid) order by coalesce(x.scheduled_for, x.requested_at))
                         from rides x
                        where (x.rider_id = v_uid or x.driver_id = v_uid)
                          and x.status in ('scheduled', 'requested', 'accepted', 'arrived', 'in_progress')), '[]'::jsonb),
    'open', siosia_open_requests(v_uid)));
end $$;

-- History (FR-133): finished appointments and rides of both roles, the last 50 of each, newest first.
create or replace function public.siosia_timeline()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(false); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(coalesce((
    select jsonb_agg(item order by at desc) from (
      select a.starts_at as at, jsonb_build_object('kind', 'appointment', 'at', siosia_ms(a.starts_at),
                                                   'appointment', siosia_appointment_json(a, v_uid)) as item
        from (select * from appointments x
               where siosia_sees(v_uid, x) and x.status in ('done', 'not_held', 'declined', 'cancelled', 'expired')
               order by x.starts_at desc limit 50) a
      union all
      select coalesce(x.scheduled_for, x.requested_at), jsonb_build_object('kind', 'ride',
               'at', siosia_ms(coalesce(x.scheduled_for, x.requested_at)), 'ride', siosia_ride_json(x, v_uid))
        from (select * from rides
               where (rider_id = v_uid or driver_id = v_uid) and status in ('completed', 'cancelled', 'expired')
               order by coalesce(scheduled_for, requested_at) desc limit 50) x
    ) t), '[]'::jsonb));
end $$;

-- 2.17 part 2 (FR-392, V129): History in pages — the same items as siosia_timeline (finished
-- appointments I see, my finished rides), newest first: the newest p_limit (default 50, 1–200) dated
-- before p_before (ms, as the app got them; null = the newest), never split inside one millisecond,
-- and `more` when older ones exist. Twin of Engine.timelinePage.
create or replace function public.siosia_history_keys(p_uid uuid, p_before timestamptz)
returns table (kind text, id uuid, at timestamptz)
language sql stable security definer set search_path = public as $$
  select 'appointment'::text, x.id, date_trunc('milliseconds', x.starts_at)
    from appointments x
   where siosia_sees(p_uid, x) and x.status in ('done', 'not_held', 'declined', 'cancelled', 'expired')
     and (p_before is null or date_trunc('milliseconds', x.starts_at) < p_before)
  union all
  select 'ride'::text, r.id, date_trunc('milliseconds', coalesce(r.scheduled_for, r.requested_at))
    from rides r
   where (r.rider_id = p_uid or r.driver_id = p_uid) and r.status in ('completed', 'cancelled', 'expired')
     and (p_before is null or date_trunc('milliseconds', coalesce(r.scheduled_for, r.requested_at)) < p_before);
$$;

create or replace function public.siosia_timeline_page(p_before timestamptz, p_limit int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(false); v_uid uuid := auth.uid();
  v_lim int := least(greatest(coalesce(p_limit, 50), 1), 200); v_edge timestamptz;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select min(k.at) into v_edge from (select h.at from siosia_history_keys(v_uid, p_before) h order by h.at desc, h.kind, h.id limit v_lim) k;
  return siosia_ok(jsonb_build_object(
    'more', v_edge is not null and exists (select 1 from siosia_history_keys(v_uid, v_edge)),
    'items', coalesce((
      select jsonb_agg(case when h.kind = 'appointment'
                              then jsonb_build_object('kind', 'appointment', 'at', siosia_ms(h.at),
                                                      'appointment', (select siosia_appointment_json(a, v_uid) from appointments a where a.id = h.id))
                            else jsonb_build_object('kind', 'ride', 'at', siosia_ms(h.at),
                                                    'ride', (select siosia_ride_json(r, v_uid) from rides r where r.id = h.id)) end
                       order by h.at desc, h.kind, h.id)
        from siosia_history_keys(v_uid, p_before) h
       where v_edge is not null and h.at >= v_edge), '[]'::jsonb)));
end $$;

-- Services I offer (FR-093): enabled "time" entries only; a master profile's preset cannot change here.
create or replace function public.siosia_set_offers(p_ids text[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_id text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if exists (select 1 from profiles where user_id = v_uid and master_id is not null) then return siosia_err('forbidden'); end if;
  foreach v_id in array coalesce(p_ids, '{}'::text[]) loop
    if siosia_service(v_id) is null or siosia_service(v_id) ->> 'kind' <> 'time'
       or not coalesce((siosia_service(v_id) ->> 'enabled')::boolean, false) then
      return siosia_err('bad_service');
    end if;
  end loop;
  update profiles set offers = (select coalesce(array_agg(distinct x), '{}'::text[]) from unnest(coalesce(p_ids, '{}'::text[])) x)
   where user_id = v_uid;
  perform siosia_notify(v_uid);
  return siosia_ok(siosia_profile_json(v_uid));
end $$;

-- My place (FR-140): the default appointment place and ride pickup; null clears it.
create or replace function public.siosia_save_home(p_place jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_place jsonb := case when p_place is null or jsonb_typeof(p_place) = 'null' then null else p_place end;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if v_place is not null and (not siosia_valid_place(v_place) or v_place -> 'lat' is null) then return siosia_err('bad_input'); end if;
  update profiles set home = case when v_place is null then null else siosia_clean_place(v_place) end
   where user_id = auth.uid();
  return siosia_ok(siosia_profile_json(auth.uid()));
end $$;

-- Rate a done appointment once within 24 h (FR-106); feeds the same rating summary as rides.
create or replace function public.siosia_rate_appointment(p_id uuid, p_stars int, p_comment text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into a from appointments where id = p_id and (client_id = v_uid or provider_id = v_uid);
  if a.id is null then return siosia_err('not_found'); end if;
  if a.status <> 'done' then return siosia_err('illegal_transition'); end if;
  -- 2.18 (FR-406, APT-9): 24 h from its end, or from the move that put it in the past
  if now() > siosia_appt_window_from(a) + interval '24 hours' then
    return siosia_err('window_closed');
  end if;
  if p_stars is null or p_stars not between 1 and 5 then return siosia_err('bad_input'); end if;
  insert into ratings (appointment_id, from_user, to_user, stars, comment)
  values (a.id, v_uid, case when a.client_id = v_uid then a.provider_id else a.client_id end, p_stars,
          left(btrim(coalesce(p_comment, '')), 140));
  perform siosia_notify(a.client_id);
  perform siosia_notify(a.provider_id);
  return siosia_ok('true'::jsonb);
exception when unique_violation then
  return siosia_err('already_rated');
end $$;

-- One appointment for one of its parties (C3 opened from a notification or a link), or (2.1, V34)
-- an open request for a member with a profile who could take it (the candidate view).
create or replace function public.siosia_get_appointment(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(false); v_uid uuid := auth.uid(); a appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into a from appointments x
   where x.id = p_id and (siosia_sees(v_uid, x) -- 2.6: my family's too
                          or (x.provider_id is null and x.status = 'requested' and x.starts_at > now()
                              and siosia_same_realm(v_uid, x.client_id)
                              and exists (select 1 from profiles where user_id = v_uid and not deleted)));
  if a.id is null then return siosia_err('not_found'); end if;
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- The calendar function's read (FR-136, NFR-20): one appointment ('a'), series ('s', as its first
-- live occurrence with the series dates) or booked ride ('r') as one of its two parties sees it — only
-- with that viewer's valid token, otherwise null (the function answers 404). Service role only.
create or replace function public.siosia_calendar_view(p_kind text, p_id uuid, p_public text, p_token text)
returns jsonb language plpgsql stable security definer set search_path = public, extensions as $$
declare
  v_viewer uuid; v_lang text; v_view jsonb; a appointments; r rides; s appointment_series; c app_config;
begin
  if p_kind is null or p_kind not in ('a', 's', 'r') or p_id is null
     or coalesce(p_public, '') = '' or coalesce(p_token, '') = '' then return null; end if;
  if siosia_ics_token(p_id, p_public) is distinct from p_token then return null; end if;
  select user_id, language into v_viewer, v_lang from profiles where public_id = p_public and not deleted;
  if v_viewer is null then return null; end if;
  if p_kind = 'a' then
    select * into a from appointments where id = p_id and v_viewer in (client_id, provider_id);
    if a.id is null then return null; end if;
    v_view := siosia_appointment_json(a, v_viewer);
  elsif p_kind = 's' then
    select * into s from appointment_series where id = p_id and v_viewer in (client_id, provider_id);
    if s.id is null then return null; end if;
    -- The first live occurrence stands for the series: a declined / cancelled first date must not
    -- mark every date of a confirmed series as cancelled.
    select * into a from appointments where series_id = s.id
     order by (status in ('declined', 'cancelled', 'expired')), seq limit 1;
    if a.id is null then return null; end if;
    v_view := siosia_appointment_json(a, v_viewer);
  else
    select * into r from rides where id = p_id and v_viewer in (rider_id, driver_id) and scheduled_for is not null;
    if r.id is null then return null; end if;
    v_view := siosia_ride_json(r, v_viewer);
  end if;
  select * into c from app_config where id = 1;
  return jsonb_build_object('kind', p_kind, 'lang', coalesce(v_lang, 'en'), 'timezone', c.timezone,
                            'reminderMin', to_jsonb(c.appt_reminder_min), 'siteUrl', c.site_url, 'view', v_view);
end $$;

-- 12-month retention (§9) + housekeeping. Scheduled daily when pg_cron is available.
create or replace function public.siosia_retention()
returns void language plpgsql security definer set search_path = public as $$
declare r record;
begin
  -- 2.16 (PAY-11, FR-370, V110): an appointment or a ride still to pay between two sides stays until
  -- it is settled (the next run after that takes it); its settled rows in settlement_items stay.
  delete from rides x where coalesce(x.ended_at, x.requested_at) < now() - interval '12 months' and not siosia_ride_owing(x);
  -- 2.5 (FR-235): the photo objects of the updates that go with these appointments.
  for r in select u.photo_path as p from appointment_updates u join appointments a on a.id = u.appointment_id
            where u.photo_path is not null
              and coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)) < now() - interval '12 months'
              and not siosia_appt_owing(a) loop
    perform siosia_drop_photo_object(r.p);
  end loop;
  delete from appointments x where coalesce(x.ended_at, x.starts_at + make_interval(mins => x.duration_min)) < now() - interval '12 months'
     and not siosia_appt_owing(x);
  delete from appointment_series s where s.until < now() - interval '12 months'
     and not exists (select 1 from appointments a where a.series_id = s.id);
  delete from invite_failures where at < now() - interval '1 day';
  -- 2.18 (OPS-2): 3 days, past the longest maximum age (72 h) — older rows are dropped unsent by then.
  delete from push_outbox where created_at < now() - interval '3 days';
  delete from notifications where created_at < now() - interval '60 days'; -- 2.9 (V73)
  delete from account_transfers where expires_at < now();
  -- 2.3: presence matters for 45 s; a day-old mark is noise.
  delete from chat_presence where seen_at < now() - interval '1 day';
  -- 2.17 (V126): General messages after 12 months, like the rooms that go with their event; a thread
  -- left empty that long goes too (starting a new one asks the rules again, V122).
  delete from messages where direct_id is not null and sent_at < now() - interval '12 months';
  delete from direct_threads t where t.created_at < now() - interval '12 months'
     and not exists (select 1 from messages m where m.direct_id = t.id);
  -- 2.6: answered invitations and finished contracts after 12 months.
  delete from family_invites where status <> 'pending' and coalesce(answered_at, created_at) < now() - interval '12 months';
  delete from member_invites where coalesce(used_at, expires_at) < now() - interval '12 months'; -- 2.8
  delete from contracts where status not in ('proposed', 'active')
     and coalesce(ended_at, answered_at, created_at) < now() - interval '12 months';
  -- 2.15 (OPS-1, V105): pg_cron's own run history (~10,000 rows a day from the 10 s sweep) after a
  -- day — only the runs of Siosia's own jobs (siosia-sweep, siosia-retention, siosia-push; another
  -- job's history is not ours to trim), oldest first, at most 200,000 rows a run (a backlog drains over
  -- a few nights, never one long delete). Only where pg_cron is; a missing table or privilege never
  -- stops the retention above.
  if to_regclass('cron.job_run_details') is not null and to_regclass('cron.job') is not null then
    begin
      execute 'delete from cron.job_run_details where runid in (select d.runid from cron.job_run_details d
                 where d.jobid in (select j.jobid from cron.job j where j.jobname like ''siosia-%'')
                   and coalesce(d.end_time, d.start_time) < now() - interval ''1 day''
                 order by d.runid limit 200000)';
    exception when others then
      raise notice 'cron history not purged (%)', sqlerrm;
    end;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.3: kids, kid ratings, photos, chat (siosia-spec-v2.0.md "Amendment 2.3", SPEC.md
-- V44–V48). Twin of the Engine's 2.3 methods; the rules are the same on both sides.
-- ---------------------------------------------------------------------------------------------

-- A kid as the app sends it (FR-200): {name 1–30 (trimmed), bornYear null | 1900…this year, note ≤ 200}.
-- Never null itself: a missing name is false (jsonb_typeof of nothing is null, not 'string').
create or replace function public.siosia_valid_kid(p jsonb)
returns boolean language sql stable as $$
  select coalesce(p is not null and jsonb_typeof(p) = 'object'
     and jsonb_typeof(p -> 'name') = 'string' and char_length(btrim(p ->> 'name')) between 1 and 30
     and (p -> 'bornYear' is null or jsonb_typeof(p -> 'bornYear') = 'null'
          or (jsonb_typeof(p -> 'bornYear') = 'number'
              and (p ->> 'bornYear')::numeric = trunc((p ->> 'bornYear')::numeric)
              and (p ->> 'bornYear')::numeric between 1900 and siosia_year()))
     and (p -> 'note' is null or jsonb_typeof(p -> 'note') = 'null'
          or (jsonb_typeof(p -> 'note') = 'string' and char_length(btrim(p ->> 'note')) <= 200)), false);
$$;

-- The providers of upcoming appointments a kid is attached to refetch (its card changed or went).
create or replace function public.siosia_notify_kid_providers(p_kid uuid)
returns void language plpgsql security definer set search_path = public as $$
declare u record;
begin
  for u in select distinct a.provider_id from appointment_kids ak join appointments a on a.id = ak.appointment_id
            where ak.kid_id = p_kid and a.provider_id is not null and a.status in ('requested', 'accepted') loop
    perform siosia_notify(u.provider_id);
  end loop;
end $$;

-- My kids (S2 → My kids), with every rating they got (FR-200, FR-203).
create or replace function public.siosia_kids()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(coalesce((select jsonb_agg(siosia_kid_json(k, v_uid) order by k.created_at, k.id)
                               from kids k where k.owner_id = any (siosia_household(v_uid))), '[]'::jsonb));
end $$;

-- A new kid (FR-200): valid input, at most 8 per member.
create or replace function public.siosia_add_kid(p_kid jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k kids;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if not siosia_valid_kid(p_kid) then return siosia_err('bad_input'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7)); -- the count below, race-free
  if (select count(*) from kids where owner_id = v_uid) >= 8 then return siosia_err('too_many'); end if;
  insert into kids (owner_id, name, born_year, note)
  values (v_uid, btrim(p_kid ->> 'name'), ((p_kid ->> 'bornYear')::numeric)::int, btrim(coalesce(p_kid ->> 'note', '')))
  returning * into k;
  perform siosia_notify_household(v_uid);
  return siosia_ok(siosia_kid_json(k, v_uid));
end $$;

-- Changes one of my kids (name, year of birth, note); the photo is set with siosia_set_photo.
create or replace function public.siosia_update_kid(p_id uuid, p_kid jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k kids;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into k from kids where id = p_id and owner_id = any (siosia_household(v_uid)) for update;
  if k.id is null then return siosia_err('not_found'); end if;
  if not siosia_valid_kid(p_kid) then return siosia_err('bad_input'); end if;
  update kids set name = btrim(p_kid ->> 'name'), born_year = ((p_kid ->> 'bornYear')::numeric)::int,
                  note = btrim(coalesce(p_kid ->> 'note', ''))
   where id = k.id returning * into k;
  perform siosia_notify_household(k.owner_id);
  perform siosia_notify_kid_providers(k.id);
  return siosia_ok(siosia_kid_json(k, v_uid));
end $$;

-- Removes one of my kids (FR-204): its attachments and ratings go by cascade, and its photo object
-- is dropped here (V49) — nothing of the kid stays readable even if the app never gets to remove
-- the file. Returns the photo's path (or null) so the app removes the file too.
create or replace function public.siosia_remove_kid(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k kids;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into k from kids where id = p_id and owner_id = any (siosia_household(v_uid)) for update;
  if k.id is null then return siosia_err('not_found'); end if;
  perform siosia_notify_kid_providers(k.id);
  delete from kids where id = k.id;
  perform siosia_drop_photo_object(k.photo_path);
  perform siosia_notify_household(v_uid);
  return siosia_ok(to_jsonb(k.photo_path));
end $$;

-- The client attaches (replaces) their kids on an appointment (FR-201): their own kids only
-- (bad_input otherwise), while it is requested or accepted — not once it ended; the provider or
-- anyone else may not (forbidden). A series occurrence: that one.
create or replace function public.siosia_set_appointment_kids(p_id uuid, p_kids uuid[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; v_kids uuid[];
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into a from appointments where id = p_id for update;
  if a.id is null then return siosia_err('not_found'); end if;
  if a.client_id <> v_uid then return siosia_err('forbidden'); end if;
  if a.status not in ('requested', 'accepted') then return siosia_err('illegal_transition'); end if;
  -- A list, possibly empty — never null (the engine's rule: not a list → bad_input).
  if p_kids is null then return siosia_err('bad_input'); end if;
  v_kids := siosia_own_kids(v_uid, p_kids);
  if v_kids is null then return siosia_err('bad_input'); end if;
  delete from appointment_kids where appointment_id = a.id;
  insert into appointment_kids (appointment_id, kid_id) select a.id, x from unnest(v_kids) x;
  perform siosia_notify(a.client_id);
  perform siosia_notify(a.provider_id);
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- The provider rates an attached kid once, within 24 h after a done appointment (FR-203): 1–5
-- stars, a comment kept to 140. The owner's own rating (FR-060) is another table, untouched.
create or replace function public.siosia_rate_kid(p_id uuid, p_kid uuid, p_stars int, p_comment text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into a from appointments where id = p_id and (client_id = v_uid or provider_id = v_uid);
  if a.id is null then return siosia_err('not_found'); end if;
  if a.client_id = v_uid then return siosia_err('forbidden'); end if;
  if not exists (select 1 from appointment_kids where appointment_id = a.id and kid_id = p_kid) then return siosia_err('not_found'); end if;
  if a.status <> 'done' then return siosia_err('illegal_transition'); end if;
  -- 2.18 (FR-406, APT-9): 24 h from its end, or from the move that put it in the past
  if now() > siosia_appt_window_from(a) + interval '24 hours' then
    return siosia_err('window_closed');
  end if;
  if p_stars is null or p_stars not between 1 and 5 then return siosia_err('bad_input'); end if;
  insert into kid_ratings (appointment_id, kid_id, from_user, stars, comment)
  values (a.id, p_kid, v_uid, p_stars, left(btrim(coalesce(p_comment, '')), 140));
  perform siosia_notify(a.client_id);
  perform siosia_notify(a.provider_id);
  return siosia_ok('true'::jsonb);
exception when unique_violation then
  return siosia_err('already_rated');
end $$;

-- A photo object's path (FR-210, V49): profile/<public id>/<file>.jpg or kid/<public id>/<kid>/<file>.jpg
-- — the folder is the owner's PUBLIC id (never the auth uid: a signed URL carries the path and the
-- viewer sees it), the file a random name. The folder key, or null for anything else (a URL, say — V46).
create or replace function public.siosia_photo_folder(p_path text)
returns text language sql immutable as $$
  select case when p_path ~ ('^(profile/' || f || '|kid/' || f || '/' || u || '|update/' || f || '/' || u || ')/[A-Za-z0-9_-]{1,64}\.jpg$')
              then split_part(p_path, '/', 2) end
    from (select '[A-Za-z0-9_-]{10,24}' as f,
                 '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' as u) x;
$$;

-- The kid a kid/ path names (its shape only — whose kid it is, the rows say).
create or replace function public.siosia_photo_kid(p_path text)
returns uuid language sql immutable as $$
  select case when p_path like 'kid/%' and siosia_photo_folder(p_path) is not null then split_part(p_path, '/', 3)::uuid end;
$$;

-- 2.5: the appointment an update/ path names (update/<public id>/<appointment id>/<key>.jpg).
create or replace function public.siosia_photo_appt(p_path text)
returns uuid language sql immutable as $$
  select case when p_path like 'update/%' and siosia_photo_folder(p_path) is not null then split_part(p_path, '/', 3)::uuid end;
$$;

-- Who owns an object (V49): the ROW that holds its path — a profile's photo → that user, a kid's →
-- the kid's owner — so an account that moved to another phone keeps every photo. An object no row
-- holds yet or any more (just uploaded, replaced) belongs to the profile whose public id is its
-- folder. Null for a path of another shape or nobody's.
create or replace function public.siosia_photo_owner(p_path text)
returns uuid language sql stable security definer set search_path = public as $$
  select case when siosia_photo_folder(p_path) is null then null else coalesce(
    (select p.user_id from profiles p where p.photo_path = p_path limit 1),
    (select k.owner_id from kids k where k.photo_path = p_path limit 1),
    (select u.author from appointment_updates u where u.photo_path = p_path limit 1), -- 2.5
    (select p.user_id from profiles p where p.public_id = siosia_photo_folder(p_path) and not p.deleted)) end;
$$;

-- Stores the path of a photo the app uploaded for my profile or one of my kids — or null to clear
-- it (FR-210, FR-212: the path, never a URL; one photo each). Returns the OLD path (or null): the
-- app removes that object. The path must be under my public id's folder, under the right kid.
create or replace function public.siosia_set_photo(p_kind text, p_kid uuid, p_path text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_old text; k kids;
  -- under my public id's folder (false, never null, for a path of another shape or anyone else's folder)
  v_mine boolean := coalesce(siosia_photo_folder(p_path) = (select public_id from profiles where user_id = auth.uid()), false);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if p_kind = 'profile' then
    if p_path is not null and (p_path not like 'profile/%' or not v_mine) then
      return siosia_err('bad_input');
    end if;
    select photo_path into v_old from profiles where user_id = v_uid for update;
    update profiles set photo_path = p_path where user_id = v_uid;
  elsif p_kind = 'kid' then
    select * into k from kids where id = p_kid and owner_id = any (siosia_household(v_uid)) for update;
    if k.id is null then return siosia_err('not_found'); end if;
    if p_path is not null and (not v_mine or siosia_photo_kid(p_path) is distinct from k.id) then
      return siosia_err('bad_input');
    end if;
    v_old := k.photo_path;
    update kids set photo_path = p_path where id = k.id;
    perform siosia_notify_kid_providers(k.id);
  else
    return siosia_err('bad_input');
  end if;
  perform siosia_notify_household(v_uid);
  -- An old object whose folder is nobody's any more (a profile replaced by a move) is beyond the
  -- client's delete policy: the server drops it. The client still removes objects it owns.
  if v_old is not null and v_old is distinct from p_path
     and coalesce(siosia_photo_folder(v_old) = (select public_id from profiles where user_id = v_uid), false) = false then
    perform siosia_drop_photo_object(v_old);
  end if;
  return siosia_ok(to_jsonb(v_old));
end $$;

-- The paths of my photo objects (profile and kids): the app removes them from the bucket before
-- it deletes the profile.
create or replace function public.siosia_my_photo_paths()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(coalesce((select jsonb_agg(x.p) from (
    select photo_path as p from profiles where user_id = v_uid and photo_path is not null
    union all
    select photo_path from kids where owner_id = v_uid and photo_path is not null
    union all
    select photo_path from appointment_updates where author = v_uid and photo_path is not null) x), '[]'::jsonb));
end $$;

-- Drops one photo object's row (siosia_remove_kid, a replaced profile): nothing stays readable even
-- when the app never gets to remove the file. Skipped where there is no Storage (tests); a bucket
-- error must never stop the deletion it is part of.
create or replace function public.siosia_drop_photo_object(p_path text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_path is null or to_regclass('storage.objects') is null then return; end if;
  begin
    execute 'delete from storage.objects where bucket_id = $1 and name = $2' using 'photos', p_path;
  exception when others then
    raise warning 'siosia_drop_photo_object: %', sqlerrm;
  end;
end $$;

-- Drops every photo object row left under an account's folders (siosia_delete_profile): the folders
-- are keyed by the profile's public id (V49; the uid-keyed shape of the first 2.3 builds is covered
-- too). The app removed the files first; this makes sure nothing stays readable.
create or replace function public.siosia_drop_photo_objects(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_key text;
begin
  if to_regclass('storage.objects') is null then return; end if;
  begin
    for v_key in select p_user::text union select public_id from profiles where user_id = p_user and public_id is not null loop
      execute 'delete from storage.objects where bucket_id = $1 and (name like $2 or name like $3 or name like $4)'
        using 'photos', 'profile/' || v_key || '/%', 'kid/' || v_key || '/%', 'update/' || v_key || '/%';
    end loop;
  exception when others then
    raise warning 'siosia_drop_photo_objects: %', sqlerrm; -- the bucket must never stop a deletion
  end;
end $$;

-- A chat room (FR-220, V47) and who may use it: 'ride:<id>' once the ride has a driver (the rider
-- and the CURRENT driver — a re-dispatched driver is no party any more), 'appt:<id>' once accepted
-- (client and provider: an answered one that was not declined). Open while live and for 24 h
-- after the end (FR-223). No row for anything else.
-- 2.17 (FR-382, V121): 'dm:<id>' — a General thread whose two people are in the same realm and both
-- still there; always open (no 24 h window). Its parties are PEOPLE: party_a / party_b are the
-- accounts stored, and every phone of each is a party (siosia_room_other). The return type grew
-- direct_id: dropped first (a re-run recreates it the same).
drop function if exists public.siosia_room(text);
create or replace function public.siosia_room(p_room text)
returns table (ride_id uuid, appointment_id uuid, direct_id uuid, party_a uuid, party_b uuid, open boolean)
language plpgsql stable security definer set search_path = public as $$
declare v_id uuid; r rides; a appointments; t direct_threads;
begin
  -- The id in lower case only, as the rows name their room (messages.room): an upper-case spelling
  -- is no room — not_found, as in the engine, never a check violation on insert.
  if coalesce(p_room, '') !~ '^(ride|appt|dm):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return; end if;
  v_id := split_part(p_room, ':', 2)::uuid;
  if p_room like 'ride:%' then
    select * into r from rides where id = v_id and driver_id is not null;
    if r.id is null then return; end if;
    return query select r.id, null::uuid, null::uuid, r.rider_id, r.driver_id,
                        r.ended_at is null or now() <= r.ended_at + interval '24 hours';
  elsif p_room like 'appt:%' then
    select * into a from appointments
     where id = v_id and provider_id is not null and answered_at is not null and status not in ('declined', 'expired');
    if a.id is null then return; end if;
    return query select null::uuid, a.id, null::uuid, a.client_id, a.provider_id,
                        a.ended_at is null or now() <= siosia_appt_window_from(a) + interval '24 hours';
  else
    select * into t from direct_threads where id = v_id;
    -- (review of 2.17: two accounts that became one person since — a thread with oneself — is none)
    if t.id is null or not siosia_same_realm(t.a, t.b) or siosia_same_person(t.a, t.b)
       or exists (select 1 from profiles p where p.user_id in (t.a, t.b) and p.deleted) then
      return;
    end if;
    return query select null::uuid, null::uuid, t.id, t.a, t.b, true;
  end if;
end $$;

-- 2.17 (V121): the other side of a room for p_uid — the other party's account — or null when p_uid is
-- none of its parties. A ride's or an appointment's room: exactly its two accounts (a re-dispatched
-- driver, a family member: null). A General thread (p_direct): any phone of either person in the
-- thread's realm (review of 2.17, V66: a master profile's test phone never reads a real thread).
create or replace function public.siosia_room_other(p_uid uuid, p_a uuid, p_b uuid, p_direct uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select case when p_uid is null or p_a is null then null
              when p_direct is null then case when p_uid = p_a then p_b when p_uid = p_b then p_a end
              when not siosia_same_realm(p_uid, p_a) then null
              when siosia_same_person(p_uid, p_a) then p_b
              when siosia_same_person(p_uid, p_b) then p_a end;
$$;

-- 2.17: who refetches when a room changes — its two accounts; for a General thread every phone of both.
create or replace function public.siosia_notify_room(p_a uuid, p_b uuid, p_direct uuid)
returns void language plpgsql security definer set search_path = public as $$
declare x uuid;
begin
  if p_direct is null then
    perform siosia_notify(p_a);
    perform siosia_notify(p_b);
  else
    for x in select distinct u from unnest(siosia_person_accounts(p_a) || siosia_person_accounts(p_b)) u loop
      perform siosia_notify(x);
    end loop;
  end if;
end $$;

-- Queues a chat notification (FR-222) for a user who turned them on, tagged with the ride or
-- appointment. The words are the push-text module's; only the params are set here.
create or replace function public.siosia_push_chat(p_user uuid, p_ride uuid, p_appt uuid, p_params jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or not exists (select 1 from push_subscriptions where user_id = p_user)
     or not siosia_member_ok(p_user) then
    return;
  end if;
  -- 2.17 (FR-386): a General message about an event names its service in the recipient's language.
  insert into push_outbox (user_id, kind, ride_id, appointment_id, params, lang, tz)
  values (p_user, 'chat_message', p_ride, p_appt,
          coalesce(p_params, '{}'::jsonb)
            || case when p_params ? 'serviceId'
                    then jsonb_build_object('service', siosia_service_name(p_params ->> 'serviceId',
                                                                           coalesce((select language from profiles where user_id = p_user), 'en')))
                    else '{}'::jsonb end,
          coalesce((select language from profiles where user_id = p_user), 'en'),
          coalesce((select timezone from app_config where id = 1), 'Europe/Warsaw'));
  perform siosia_kick_push();
end $$;

-- A room's thread as one of its parties sees it (FR-221, FR-224): the other party (with their
-- photo), the messages oldest first, whether sending is still allowed, the unread count. With
-- p_mark_read — the thread is open and visible — the other party's messages are marked read now
-- (they refetch their read marks, the reader's other tabs drop the badge) and the reader's presence
-- in the room is stamped (FR-222: no push to someone looking at the thread; the app re-stamps every 20 s).
create or replace function public.siosia_chat(p_room text, p_mark_read boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); rm record; v_other uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into rm from siosia_room(p_room);
  v_other := siosia_room_other(v_uid, rm.party_a, rm.party_b, rm.direct_id); -- 2.17: dm rooms too
  if v_other is null then return siosia_err('not_found'); end if;
  if coalesce(p_mark_read, false) then
    insert into chat_presence (user_id, room, seen_at) values (v_uid, p_room, now())
    on conflict (user_id, room) do update set seen_at = now();
    update messages set read_at = now()
     where room = p_room and not siosia_mine(sender, v_uid, direct_id) and read_at is null;
    if found then perform siosia_notify_room(v_other, v_uid, rm.direct_id); end if;
  end if;
  return siosia_ok(jsonb_build_object(
    'room', p_room,
    'other', siosia_party_for(v_other, true),
    -- 2.17 (FR-391): whose conversation the room belongs to (their public id; null once gone)
    'party', (select pr.public_id from profiles pr where pr.user_id = v_other and not pr.deleted),
    'messages', coalesce((select jsonb_agg(siosia_message_json(m, v_uid) order by m.sent_at, m.id)
                            from messages m where m.room = p_room), '[]'::jsonb),
    'open', rm.open,
    'unread', siosia_unread(p_room, v_uid)));
end $$;

-- Sends to the other party of a room I belong to (FR-221–225): not_found outside the room's two
-- parties, illegal_transition once it is read-only (24 h after the end), bad_input for a blank or
-- over-long text, too_many past 30 messages in 10 minutes. Stored; both parties' screens refetch
-- (realtime); one notification to the other party — unless they are driving right now, or have
-- the thread open (seen in the room within 45 s — FR-222, V48). The notification carries the whole
-- text; the sender (push-text) cuts it to the first words.
-- 2.17 (FR-384, V123): p_about tags a General message ('dm:' rooms only) with the event it answers —
-- 'appt:<id>' / 'ride:<id>', a room the sender (this account) and the other person are the parties of
-- now; anything else is bad_input. A General thread is never read-only; its notification goes to every
-- phone of the other person (each unless driving or looking at it) and names the event it is about.
-- The two-argument function stays for cached apps (no defaults: one overload per call, as settle_up).
create or replace function public.siosia_send_message(p_room text, p_text text, p_about text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); rm record; ab record; v_other uuid; v_to uuid;
  v_text text := btrim(coalesce(p_text, ''), E' \t\n\r\f' || chr(11)); m messages; v_params jsonb;
  v_about_appt uuid; v_about_ride uuid; a appointments; r rides;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into rm from siosia_room(p_room);
  v_other := siosia_room_other(v_uid, rm.party_a, rm.party_b, rm.direct_id);
  if v_other is null then return siosia_err('not_found'); end if;
  if not rm.open then return siosia_err('illegal_transition'); end if;
  if char_length(v_text) not between 1 and 500 then return siosia_err('bad_input'); end if;
  if p_about is not null then
    if rm.direct_id is null or p_about !~ '^(ride|appt):' then return siosia_err('bad_input'); end if;
    select * into ab from siosia_room(p_about);
    if ab.party_a is null or ab.direct_id is not null
       or not siosia_same_person(siosia_room_other(v_uid, ab.party_a, ab.party_b, null), v_other) then
      return siosia_err('bad_input');
    end if;
    v_about_appt := ab.appointment_id;
    v_about_ride := ab.ride_id;
  end if;
  if (select count(*) from messages where room = p_room and sender = v_uid and sent_at > now() - interval '10 minutes') >= 30 then
    return siosia_err('too_many');
  end if;
  insert into messages (room, ride_id, appointment_id, direct_id, sender, text, about_appointment, about_ride)
  values (p_room, rm.ride_id, rm.appointment_id, rm.direct_id, v_uid, v_text, v_about_appt, v_about_ride) returning * into m;
  perform siosia_notify_room(v_other, v_uid, rm.direct_id); -- both parties, my other tabs (and phones)
  v_params := jsonb_build_object('sender', siosia_nick(v_uid), 'text', v_text, 'room', p_room, 'messageId', m.id);
  if v_about_appt is not null then
    select * into a from appointments where id = v_about_appt;
    v_params := v_params || jsonb_build_object('aboutKind', 'appt', 'serviceId', a.service_id, 'at', a.starts_at);
  elsif v_about_ride is not null then
    select * into r from rides where id = v_about_ride;
    v_params := v_params || jsonb_build_object('aboutKind', 'ride', 'at', coalesce(r.scheduled_for, r.requested_at));
  end if;
  -- No phone at the wheel: a driver with a ride under way reads it in the thread later. Someone
  -- looking at the thread right now sees it land live and needs no notification either.
  -- (review of 2.17, V66: a General thread's phones of the thread's realm only)
  for v_to in select x from unnest(case when rm.direct_id is null then array[v_other] else siosia_person_accounts(v_other) end) x
               where rm.direct_id is null or siosia_same_realm(x, v_uid) loop
    if not exists (select 1 from rides x where x.driver_id = v_to and x.status = 'in_progress')
       and not exists (select 1 from chat_presence c where c.user_id = v_to and c.room = p_room
                        and c.seen_at > now() - interval '45 seconds') then
      perform siosia_push_chat(v_to, rm.ride_id, rm.appointment_id, v_params);
    end if;
  end loop;
  return siosia_ok(siosia_message_json(m, v_uid));
end $$;

create or replace function public.siosia_send_message(p_room text, p_text text)
returns jsonb language sql security definer set search_path = public as $$
  select siosia_send_message(p_room, p_text, null::text);
$$;

-- 2.15 (FR-349, V99): the Messages list — the rooms I am a party to now (siosia_room's rules: a
-- re-dispatched driver is none, a family member never is) that have at least one message, grouped by
-- the other person (the phones of one master profile are one person), newest first, at most 50
-- people. Each person: their public id as seen in their newest room (never a user id), the party
-- with their photo, the unread sum, the last message, and every room newest first with what it is
-- about (an appointment's service and start, a ride's booked or request time). Twin of Engine.chats.
-- 2.17 (FR-387, V125): with the General threads too — room 'dm:<id>', topic kind 'general' (at = when
-- the thread began); the last line of a General message about an event names that event's topic.
-- The 2.15 shape is kept, so a cached app still lists the person.
create or replace function public.siosia_chats()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  return siosia_ok(coalesce((
    with mine as (
      select 'ride:' || r.id::text as room, 'ride'::text as kind, null::text as service_id,
             coalesce(r.scheduled_for, r.requested_at) as event_at,
             case when r.rider_id = v_uid then r.driver_id else r.rider_id end as other,
             r.ended_at is null or now() <= r.ended_at + interval '24 hours' as open
        from rides r
       where r.driver_id is not null and (r.rider_id = v_uid or r.driver_id = v_uid)
      union all
      select 'appt:' || a.id::text, 'appt', a.service_id, a.starts_at,
             case when a.client_id = v_uid then a.provider_id else a.client_id end,
             a.ended_at is null or now() <= siosia_appt_window_from(a) + interval '24 hours'
        from appointments a
       where a.provider_id is not null and a.answered_at is not null and a.status not in ('declined', 'expired')
         and (a.client_id = v_uid or a.provider_id = v_uid)
      union all
      select 'dm:' || t.id::text, 'general', null, t.created_at,
             case when siosia_same_person(t.a, v_uid) then t.b else t.a end, true
        from direct_threads t
       where (siosia_same_person(t.a, v_uid) or siosia_same_person(t.b, v_uid))
         and siosia_same_realm(t.a, v_uid) -- (review of 2.17, V66)
         and exists (select 1 from siosia_room('dm:' || t.id::text))
    ), rooms as (
      select x.*, l.text as last_text, l.sent_at as last_at, siosia_mine(l.sender, v_uid, l.direct_id) as last_mine, l.id as last_id,
             coalesce(siosia_about_topic(l.about_appointment, l.about_ride),
                      jsonb_build_object('kind', x.kind, 'serviceId', x.service_id, 'at', siosia_ms(x.event_at))) as last_topic,
             (select count(*) from messages u where u.room = x.room and not siosia_mine(u.sender, v_uid, u.direct_id) and u.read_at is null)::int as unread,
             coalesce((select p.master_id::text from profiles p where p.user_id = x.other and not p.deleted and p.master_id is not null),
                      x.other::text) as person
        from mine x
        join lateral (select m.text, m.sent_at, m.sender, m.id, m.direct_id, m.about_appointment, m.about_ride
                        from messages m where m.room = x.room
                       order by m.sent_at desc, m.id desc limit 1) l on true
    ), ranked as (
      select r.*, row_number() over (partition by r.person order by r.last_at desc, r.last_id desc) as n from rooms r
    ), people as (
      select k.person, k.other, k.last_at, k.last_id from ranked k where k.n = 1
       order by k.last_at desc, k.last_id desc limit 50
    )
    select jsonb_agg(jsonb_build_object(
             'party', (select pr.public_id from profiles pr where pr.user_id = pp.other and not pr.deleted),
             'other', siosia_party_for(pp.other, true),
             'unread', (select sum(k.unread)::int from ranked k where k.person = pp.person),
             'last', (select jsonb_build_object('text', k.last_text, 'at', siosia_ms(k.last_at), 'mine', k.last_mine, 'room', k.room,
                                                'topic', k.last_topic)
                        from ranked k where k.person = pp.person and k.n = 1),
             'rooms', (select jsonb_agg(jsonb_build_object('room', k.room, 'at', siosia_ms(k.last_at), 'unread', k.unread, 'open', k.open,
                                                           'topic', jsonb_build_object('kind', k.kind, 'serviceId', k.service_id, 'at', siosia_ms(k.event_at)))
                                        order by k.n)
                         from ranked k where k.person = pp.person))
           order by pp.last_at desc, pp.last_id desc)
      from people pp), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.17: one conversation per person (siosia-spec-v2.0.md "Amendment 2.17", SPEC.md
-- V121–V126). Twin of the Engine's conversation / directRoom / sendMessage(about).
-- ---------------------------------------------------------------------------------------------

-- What an event a General message is about reads like ({kind, serviceId, at}, as a Messages topic);
-- null without one (or once the event is gone: the tag is set null with it).
create or replace function public.siosia_about_topic(p_appt uuid, p_ride uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when p_appt is not null then
                (select jsonb_build_object('kind', 'appt', 'serviceId', a.service_id, 'at', siosia_ms(a.starts_at))
                   from appointments a where a.id = p_appt)
              when p_ride is not null then
                (select jsonb_build_object('kind', 'ride', 'serviceId', null, 'at', siosia_ms(coalesce(r.scheduled_for, r.requested_at)))
                   from rides r where r.id = p_ride)
         end;
$$;

-- V122: who may START a General thread — two people (all their phones) of the same realm, not one
-- person, who share an appointment (one that had a room: accepted, not declined or expired) that
-- ended within 12 months or is still to come, a ride COMPLETED within 12 months (one driven by
-- someone else, or given back, does not count), a contract between one's family and the other (active,
-- or ended / replaced within 12 months), or a family. Twin of Engine.directOk.
create or replace function public.siosia_direct_ok(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  with pa as (select unnest(siosia_person_accounts(p_a)) as u), pb as (select unnest(siosia_person_accounts(p_b)) as u)
  select siosia_same_realm(p_a, p_b) and not siosia_same_person(p_a, p_b) and (
    exists (select 1 from appointments x
             where x.provider_id is not null and x.answered_at is not null and x.status not in ('declined', 'expired')
               and ((x.client_id in (select u from pa) and x.provider_id in (select u from pb))
                    or (x.client_id in (select u from pb) and x.provider_id in (select u from pa)))
               and coalesce(x.ended_at, x.starts_at + make_interval(mins => x.duration_min)) > now() - interval '12 months')
    or exists (select 1 from rides r
                where r.status = 'completed' and r.ended_at > now() - interval '12 months'
                  and ((r.rider_id in (select u from pa) and r.driver_id in (select u from pb))
                       or (r.rider_id in (select u from pb) and r.driver_id in (select u from pa))))
    or exists (select 1 from contracts c join family_members m on m.family_id = c.family_id
                where (c.status = 'active' or (c.status in ('ended', 'replaced') and c.ended_at > now() - interval '12 months'))
                  and ((c.provider_id in (select u from pa) and m.user_id in (select u from pb))
                       or (c.provider_id in (select u from pb) and m.user_id in (select u from pa))))
    or exists (select 1 from family_members x join family_members y on y.family_id = x.family_id
                where x.user_id in (select u from pa) and y.user_id in (select u from pb)));
$$;

-- V121, V124: every room this account shares with that person now — its rides with them (the CURRENT
-- driver only), its appointments with them (siosia_room's rule), and the person's General threads
-- (any phone of either; several only after phones of two accounts became one person — the oldest is
-- the one written to). `at` = the event's start (a ride: booked, else requested), a thread's start.
-- Family members are no party: nothing of their family's rooms comes here.
create or replace function public.siosia_rooms_with(p_uid uuid, p_q uuid)
returns table (room text, kind text, ride_id uuid, appointment_id uuid, direct_id uuid, open boolean, at timestamptz)
language sql stable security definer set search_path = public as $$
  select 'ride:' || r.id::text, 'ride', r.id, null::uuid, null::uuid,
         r.ended_at is null or now() <= r.ended_at + interval '24 hours', coalesce(r.scheduled_for, r.requested_at)
    from rides r
   where r.driver_id is not null
     and ((r.rider_id = p_uid and siosia_same_person(r.driver_id, p_q)) or (r.driver_id = p_uid and siosia_same_person(r.rider_id, p_q)))
  union all
  select 'appt:' || a.id::text, 'appointment', null::uuid, a.id, null::uuid,
         a.ended_at is null or now() <= siosia_appt_window_from(a) + interval '24 hours', a.starts_at
    from appointments a
   where a.provider_id is not null and a.answered_at is not null and a.status not in ('declined', 'expired')
     and ((a.client_id = p_uid and siosia_same_person(a.provider_id, p_q)) or (a.provider_id = p_uid and siosia_same_person(a.client_id, p_q)))
  union all
  select 'dm:' || t.id::text, 'general', null::uuid, null::uuid, t.id, true, t.created_at
    from direct_threads t
   where ((siosia_same_person(t.a, p_uid) and siosia_same_person(t.b, p_q)) or (siosia_same_person(t.b, p_uid) and siosia_same_person(t.a, p_q)))
     -- (review of 2.17: the thread's realm only — V66 — and never one between two phones of one person)
     and siosia_same_realm(t.a, t.b) and siosia_same_realm(t.a, p_uid) and not siosia_same_person(t.a, t.b)
     and not exists (select 1 from profiles p where p.user_id in (t.a, t.b) and p.deleted);
$$;

-- V124: the topic a message is shown under — its own room; a General message about an event that is
-- one of the conversation's rooms goes under that event (a later reply); any other General message
-- under General (p_general, the thread written to).
create or replace function public.siosia_topic_room(p_direct uuid, p_room text, p_appt uuid, p_ride uuid, p_rooms text[], p_general text)
returns text language sql immutable as $$
  select case when p_direct is null then p_room
              when p_appt is not null and 'appt:' || p_appt::text = any (p_rooms) then 'appt:' || p_appt::text
              when p_ride is not null and 'ride:' || p_ride::text = any (p_rooms) then 'ride:' || p_ride::text
              else p_general end;
$$;

-- V124: a topic's status chip — planned / now / done / cancelled (null for General).
create or replace function public.siosia_topic_status(p_appt uuid, p_ride uuid)
returns text language sql stable security definer set search_path = public as $$
  select case when p_appt is not null then
                (select case when a.status in ('cancelled', 'declined', 'expired', 'not_held') then 'cancelled'
                             when a.status = 'done' or now() >= coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)) then 'done'
                             when now() >= a.starts_at then 'now' else 'planned' end
                   from appointments a where a.id = p_appt)
              when p_ride is not null then
                (select case when r.status in ('cancelled', 'expired') then 'cancelled' when r.status = 'completed' then 'done'
                             when r.status in ('accepted', 'arrived', 'in_progress') then 'now' else 'planned' end
                   from rides r where r.id = p_ride)
         end;
$$;

-- 2.17 part 2 (FR-390, V128): the thin lines of a topic, oldest first — an appointment: requested
-- (by its client, with the request note), accepted (by its provider), each change proposed / accepted
-- / declined (by its proposer, with its note: a move's new start and length, a length's minutes),
-- cancelled (by whom, with the reason; at = its end), settled (by a dobry Pancio, with its comment);
-- a ride: settled.
-- `by` is seen from p_viewer: me / them / system (null: nobody in particular). Twin of Engine.topicExtras.
create or replace function public.siosia_topic_events(p_appt uuid, p_ride uuid, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(e.j order by e.at, e.n), '[]'::jsonb) from (
    select a.requested_at as at, 1 as n,
           jsonb_build_object('kind', 'requested', 'at', siosia_ms(a.requested_at),
                              'by', case when a.client_id = p_viewer then 'me' else 'them' end, 'note', a.note, 'change', null) as j
      from appointments a where a.id = p_appt
    union all
    select a.answered_at, 2,
           jsonb_build_object('kind', 'accepted', 'at', siosia_ms(a.answered_at),
                              'by', case when a.provider_id = p_viewer then 'me' else 'them' end, 'note', '', 'change', null)
      from appointments a where a.id = p_appt and a.answered_at is not null and a.status not in ('declined', 'expired')
    union all
    select coalesce(c.answered_at, c.created_at), 3,
           jsonb_build_object('kind', 'change', 'at', siosia_ms(coalesce(c.answered_at, c.created_at)),
                              'by', case when c.proposed_by = p_viewer then 'me' else 'them' end, 'note', c.note,
                              'change', jsonb_build_object('kind', c.kind, 'status', c.status, 'startsAt', siosia_ms(c.starts_at),
                                                           'durationMin', c.duration_min, 'minutes', c.minutes))
      from appointment_changes c where c.appointment_id = p_appt and c.status in ('proposed', 'accepted', 'declined')
    union all
    select coalesce(a.ended_at, a.starts_at), 4,
           jsonb_build_object('kind', 'cancelled', 'at', siosia_ms(coalesce(a.ended_at, a.starts_at)),
                              'by', case when a.cancelled_by = 'client' then case when a.client_id = p_viewer then 'me' else 'them' end
                                         when a.cancelled_by = 'provider' then case when a.provider_id = p_viewer then 'me' else 'them' end
                                         else 'system' end,
                              'note', coalesce(a.cancel_reason, ''), 'change', null)
      from appointments a where a.id = p_appt and a.status = 'cancelled'
    union all
    -- (review of 2.17, FR-390: with the comment its other side answered the dobry Pancio with)
    select a.settled_at, 5, jsonb_build_object('kind', 'settled', 'at', siosia_ms(a.settled_at), 'by', null,
                                               'note', coalesce((select s.comment from settlements s where s.id = a.settlement_id), ''), 'change', null)
      from appointments a where a.id = p_appt and a.settled_at is not null
    union all
    select r.settled_at, 5, jsonb_build_object('kind', 'settled', 'at', siosia_ms(r.settled_at), 'by', null,
                                               'note', coalesce((select s.comment from settlements s where s.id = r.settlement_id), ''), 'change', null)
      from rides r where p_appt is null and r.id = p_ride and r.settled_at is not null
  ) e;
$$;

-- 2.17 (FR-383, V122): the General thread with a person (p_party: a public id), made on first use —
-- the oldest one when the two people have several. not_found for nobody, myself, a non-member or
-- another realm; no_thread when they may not start one (V122). One per pair of people even when two
-- phones ask at once (a lock on the pair of persons).
create or replace function public.siosia_direct_room(p_party text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_q uuid; v_room text; v_ka text; v_kb text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select user_id into v_q from profiles where public_id = p_party and not deleted;
  if v_q is null or not siosia_member_ok(v_q) or not siosia_same_realm(v_uid, v_q) or siosia_same_person(v_uid, v_q) then
    return siosia_err('not_found');
  end if;
  v_ka := coalesce((select master_id from profiles where user_id = v_uid and not deleted), v_uid::text);
  v_kb := coalesce((select master_id from profiles where user_id = v_q and not deleted), v_q::text);
  perform pg_advisory_xact_lock(hashtextextended(least(v_ka, v_kb) || '|' || greatest(v_ka, v_kb), 17));
  select w.room into v_room from siosia_rooms_with(v_uid, v_q) w where w.kind = 'general' order by w.at, w.room limit 1;
  if v_room is null then
    if not siosia_direct_ok(v_uid, v_q) then return siosia_err('no_thread'); end if;
    insert into direct_threads (a, b) values (v_uid, v_q) on conflict do nothing;
    select w.room into v_room from siosia_rooms_with(v_uid, v_q) w where w.kind = 'general' order by w.at, w.room limit 1;
    if v_room is null then return siosia_err('no_thread'); end if;
  end if;
  return siosia_ok(to_jsonb(v_room));
end $$;

-- 2.17 (FR-385, V124): one conversation with a person (p_party: a public id; all their phones are
-- one) as this account sees it — every room it shares with them (siosia_rooms_with) as topics: an
-- appointment, a ride or General. Paged by time across the topics: the newest p_limit messages
-- (default 50, 1–200) sent before p_before (ms, as the app got them; null = the newest), never split
-- inside one millisecond, then `more`. The first page also lists every open topic, empty or not.
-- Each topic: room, kind, title ({kind, serviceId, at}), status chip, startsAt, appointmentId /
-- rideId (the arrow), open (writable now), unread (over the whole topic), its messages of this page
-- oldest first (`later` = a General reply about this event). `writable` = the rooms open now;
-- `canDirect` = General exists or may be started (V122). p_mark_read marks every room read and
-- stamps my presence in each (no push for what is on screen). not_found for nobody, myself, and
-- (review of 2.17) another realm or a non-member with no room shared; a stranger of my realm gets an
-- empty conversation, their photo only with a room shared or canDirect. Each topic's unreadBefore:
-- its unread as this call began, before its read marks (what the app folds by). p_focus (the room a
-- link or a chat button named; null = none): the first page lists it too when it is one of the rooms
-- shared — closed or open, empty or not (FR-389; a General thread: the General topic); a room not
-- shared is ignored. (2.17 was never live with the 4-argument form: it goes, one function stays.)
drop function if exists public.siosia_conversation(text, timestamptz, int, boolean);
create or replace function public.siosia_conversation(p_party text, p_before timestamptz, p_limit int, p_mark_read boolean, p_focus text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_q uuid; x text; v_x uuid;
  v_lim int := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_rooms text[]; v_general text; v_edge timestamptz; v_more boolean := false; v_page uuid[] := '{}';
  v_marked uuid[] := '{}'; v_can boolean;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select user_id into v_q from profiles where public_id = p_party and not deleted;
  if v_q is null or siosia_same_person(v_uid, v_q) then
    return siosia_err('not_found');
  end if;
  select coalesce(array_agg(w.room), '{}') into v_rooms from siosia_rooms_with(v_uid, v_q) w;
  -- Review of 2.17: another realm or a non-member only with rooms shared still (an appointment or a
  -- ride from before a move to the sandbox, a revoked member's) — their thread opens, nothing more.
  if (not siosia_same_realm(v_uid, v_q) or not siosia_member_ok(v_q)) and cardinality(v_rooms) = 0 then
    return siosia_err('not_found');
  end if;
  select w.room into v_general from siosia_rooms_with(v_uid, v_q) w where w.kind = 'general' order by w.at, w.room limit 1;
  v_can := v_general is not null or (siosia_member_ok(v_q) and siosia_direct_ok(v_uid, v_q));
  if coalesce(p_mark_read, false) and cardinality(v_rooms) > 0 then
    foreach x in array v_rooms loop
      insert into chat_presence (user_id, room, seen_at) values (v_uid, x, now())
      on conflict (user_id, room) do update set seen_at = now();
    end loop;
    -- (review of 2.17: what this call marks read still counts in unreadBefore)
    with u as (update messages set read_at = now()
                where room = any (v_rooms) and read_at is null and not siosia_mine(sender, v_uid, direct_id)
                returning id)
    select coalesce(array_agg(u.id), '{}') into v_marked from u;
    if cardinality(v_marked) > 0 then
      for v_x in select distinct u from unnest(siosia_person_accounts(v_q) || siosia_person_accounts(v_uid)) u loop
        perform siosia_notify(v_x);
      end loop;
    end if;
  end if;
  -- the page: the newest v_lim before p_before, and the rest of the oldest one's millisecond
  select min(t.ms) into v_edge
    from (select date_trunc('milliseconds', m.sent_at) as ms from messages m
           where m.room = any (v_rooms) and (p_before is null or date_trunc('milliseconds', m.sent_at) < p_before)
           order by m.sent_at desc, m.id desc limit v_lim) t;
  if v_edge is not null then
    select coalesce(array_agg(m.id), '{}') into v_page from messages m
     where m.room = any (v_rooms) and date_trunc('milliseconds', m.sent_at) >= v_edge
       and (p_before is null or date_trunc('milliseconds', m.sent_at) < p_before);
    v_more := exists (select 1 from messages m where m.room = any (v_rooms) and date_trunc('milliseconds', m.sent_at) < v_edge);
  end if;
  return siosia_ok(jsonb_build_object(
    'party', p_party,
    -- (review of 2.17, FR-212: the photo only for a party of a shared room or someone one may write to)
    'other', siosia_party_for(v_q, cardinality(v_rooms) > 0 or v_can),
    'more', v_more,
    'canDirect', v_can,
    'writable', coalesce((select jsonb_agg(w.room order by w.at, w.room) from siosia_rooms_with(v_uid, v_q) w
                           where w.open and (w.kind <> 'general' or w.room = v_general)), '[]'::jsonb),
    'topics', coalesce((
      with w as (select * from siosia_rooms_with(v_uid, v_q)),
      placed as (select m.id, m.sent_at, m.sender, m.direct_id, m.read_at,
                        siosia_topic_room(m.direct_id, m.room, m.about_appointment, m.about_ride, v_rooms, v_general) as topic
                   from messages m where m.room = any (v_rooms)),
      shown as (select p.topic as room from placed p where p.id = any (v_page)
                union
                select w.room from w where p_before is null and w.open and (w.kind <> 'general' or w.room = v_general)
                union
                -- (FR-389: the room I came from — only one of the rooms shared)
                select case when w.kind = 'general' then v_general else w.room end from w
                 where p_before is null and p_focus is not null and w.room = p_focus)
      select jsonb_agg(t.j order by t.k, t.room)
        from (select s.room,
                     coalesce((select max(p.sent_at) from placed p where p.topic = s.room and p.id = any (v_page)), w.at) as k,
                     jsonb_build_object(
                       'room', s.room, 'kind', w.kind,
                       'title', jsonb_build_object('kind', case w.kind when 'appointment' then 'appt' else w.kind end,
                                                   'serviceId', (select a.service_id from appointments a where a.id = w.appointment_id),
                                                   'at', siosia_ms(w.at)),
                       'status', siosia_topic_status(w.appointment_id, w.ride_id),
                       'startsAt', case when w.kind = 'general' then null else siosia_ms(w.at) end,
                       'appointmentId', w.appointment_id, 'rideId', w.ride_id,
                       'open', w.open,
                       'unread', (select count(*) from placed p where p.topic = s.room and p.read_at is null
                                    and not siosia_mine(p.sender, v_uid, p.direct_id))::int,
                       -- review of 2.17 (V127): unread when this call began — before its read marks (the fold)
                       'unreadBefore', (select count(*) from placed p where p.topic = s.room
                                          and (p.read_at is null or p.id = any (v_marked))
                                          and not siosia_mine(p.sender, v_uid, p.direct_id))::int,
                       'messages', coalesce((select jsonb_agg(siosia_message_json(m, v_uid)
                                                              || jsonb_build_object('later', m.direct_id is not null and w.kind <> 'general')
                                                              order by m.sent_at, m.id)
                                               from messages m join placed p on p.id = m.id
                                              where p.topic = s.room and m.id = any (v_page)), '[]'::jsonb),
                       -- 2.17 part 2 (FR-388, FR-390, V128): the header's end, the folded line's counts, the event lines
                       'endsAt', (select siosia_ms(a.starts_at + make_interval(mins => a.duration_min)) from appointments a where a.id = w.appointment_id),
                       -- 2.19 (FR-410): the series it belongs to (a ride's through its appointment) — labelled once
                       'seriesId', (select a.series_id from appointments a
                                     where a.id = coalesce(w.appointment_id, (select r.appointment_id from rides r where r.id = w.ride_id))),
                       'count', (select count(*) from placed p where p.topic = s.room)::int,
                       'updates', (select count(*) from appointment_updates u where u.appointment_id = w.appointment_id)::int,
                       'photos', (select count(*) from appointment_updates u where u.appointment_id = w.appointment_id and u.photo_path is not null)::int,
                       'events', siosia_topic_events(w.appointment_id, w.ride_id, v_uid)) as j
                from shown s join w on w.room = s.room) t), '[]'::jsonb)));
end $$;

-- 2.17 (V126): account move / merge — p_from's General threads become p_into's. A thread between the
-- two accounts themselves goes (nobody left to talk to); one p_into already has with the same account
-- takes p_from's messages (its room renamed) and p_from's copy goes.
create or replace function public.siosia_move_threads(p_from uuid, p_into uuid)
returns void language plpgsql security definer set search_path = public as $$
declare t direct_threads; v_other uuid; v_keep uuid;
begin
  delete from direct_threads d where (d.a = p_from and d.b = p_into) or (d.a = p_into and d.b = p_from);
  for t in select * from direct_threads d where p_from in (d.a, d.b) order by d.created_at, d.id loop
    v_other := case when t.a = p_from then t.b else t.a end;
    v_keep := null;
    select d.id into v_keep from direct_threads d
     where d.id <> t.id and ((d.a = p_into and d.b = v_other) or (d.a = v_other and d.b = p_into));
    if v_keep is null then
      update direct_threads d set a = case when d.a = p_from then p_into else d.a end,
                                  b = case when d.b = p_from then p_into else d.b end
       where d.id = t.id;
    else
      update messages m set direct_id = v_keep, room = 'dm:' || v_keep::text where m.direct_id = t.id;
      delete from chat_presence c where c.room = 'dm:' || t.id::text;
      delete from direct_threads d where d.id = t.id;
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.5: session updates and heading home (siosia-spec-v2.0.md "Amendment 2.5", SPEC.md
-- V54–V56). Twin of the Engine's 2.5 methods; the rules are the same on both sides.
-- ---------------------------------------------------------------------------------------------

-- One update as a party sees it (SessionUpdate): the author with their photo, "mine", the kid it is
-- about (the name as it was when posted), the text, the photo (its path, for the app to sign —
-- FR-212) and when.
create or replace function public.siosia_update_json(u public.appointment_updates, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', u.id, 'appointmentId', u.appointment_id,
    'author', siosia_party_for(u.author, true),
    'mine', u.author = p_viewer,
    'kid', case when u.kid_name is null then null else jsonb_build_object('id', u.kid_id, 'name', u.kid_name) end,
    'text', u.text, 'photo', null,
    'createdAt', siosia_ms(u.created_at),
    'reactions', siosia_reactions_json(null, u.id, p_viewer)) -- 2.12.3
    || siosia_photo_path_json(u.photo_path, true);
$$;

-- The appointment behind a feed, for one of its two parties — null for anyone else (an open request
-- has no feed yet; a candidate, a driver, another member see nothing, FR-234).
create or replace function public.siosia_feed_appt(p_appt uuid, p_uid uuid)
returns public.appointments language sql stable security definer set search_path = public as $$
  select a from appointments a
   where a.id = p_appt and a.provider_id is not null and siosia_sees(p_uid, a); -- 2.6: their families read too
$$;

-- The feed of an appointment I am a party of (FR-231, FR-233): the updates oldest first, and whether
-- posting is still allowed. With p_seen — the feed is in front — my presence in it is stamped
-- (FR-232: no notification for what I am looking at; the app re-stamps every 20 s, V55).
create or replace function public.siosia_updates(p_appt uuid, p_seen boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  a := siosia_feed_appt(p_appt, v_uid);
  if a.id is null then return siosia_err('not_found'); end if;
  if coalesce(p_seen, false) then
    insert into chat_presence (user_id, room, seen_at) values (v_uid, 'feed:' || p_appt::text, now())
    on conflict (user_id, room) do update set seen_at = now();
  end if;
  return siosia_ok(jsonb_build_object(
    'appointmentId', a.id,
    'open', siosia_feed_open(a),
    'items', coalesce((select jsonb_agg(siosia_update_json(u, v_uid) order by u.created_at, u.id)
                         from appointment_updates u where u.appointment_id = a.id), '[]'::jsonb)));
end $$;

-- Posts an update to the feed (FR-230, FR-232): not_found outside the two parties,
-- illegal_transition outside the window (30 min before the start … 7 days after the end, accepted or
-- done), bad_input for a blank text without a photo, an over-long text, a kid not attached to this
-- appointment or a photo path not under my folder for this appointment, too_many past 60 in an hour.
-- Stored; both parties' screens refetch; one notification to the other party — unless they have the
-- feed in front or are driving right now (V55). The text is queued whole; push-text cuts it.
create or replace function public.siosia_post_update(p_appt uuid, p_text text, p_kid uuid, p_photo text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; u appointment_updates;
  v_text text := btrim(coalesce(p_text, ''), E' \t\n\r\f' || chr(11)); v_kid_name text; v_other uuid; v_room text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  a := siosia_feed_appt(p_appt, v_uid);
  if a.id is null then return siosia_err('not_found'); end if;
  -- 2.6 (FR-255): of a party's family only the client's posts (the parent's side).
  if a.client_id <> v_uid and a.provider_id <> v_uid and not siosia_same_family(v_uid, a.client_id) then
    return siosia_err('forbidden');
  end if;
  if not siosia_feed_open(a) then return siosia_err('illegal_transition'); end if;
  if char_length(v_text) > 500 or (v_text = '' and p_photo is null) then return siosia_err('bad_input'); end if;
  if p_photo is not null and not (p_photo like 'update/%' and siosia_photo_appt(p_photo) = a.id
       and coalesce(siosia_photo_folder(p_photo) = (select public_id from profiles where user_id = v_uid), false)) then
    return siosia_err('bad_input');
  end if;
  -- One object, one update: deleting either would drop the object under the other.
  if p_photo is not null and exists (select 1 from appointment_updates x where x.photo_path = p_photo) then
    return siosia_err('bad_input');
  end if;
  if p_kid is not null then
    select k.name into v_kid_name from appointment_kids ak join kids k on k.id = ak.kid_id
     where ak.appointment_id = a.id and ak.kid_id = p_kid;
    if v_kid_name is null then return siosia_err('bad_input'); end if;
  end if;
  if (select count(*) from appointment_updates x where x.appointment_id = a.id and x.author = v_uid
       and x.created_at > now() - interval '1 hour') >= 60 then
    return siosia_err('too_many');
  end if;
  insert into appointment_updates (appointment_id, author, kid_id, kid_name, text, photo_path)
  values (a.id, v_uid, p_kid, v_kid_name, v_text, p_photo) returning * into u;
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  v_room := 'feed:' || a.id::text;
  -- 2.6 (V60): everyone on the parent's side and the provider, but the author — each unless driving
  -- or looking at the feed.
  for v_other in select distinct x from unnest(siosia_household(a.client_id) || a.provider_id) x where x <> v_uid loop
    if not exists (select 1 from rides x where x.driver_id = v_other and x.status = 'in_progress')
       and not exists (select 1 from chat_presence c where c.user_id = v_other and c.room = v_room
                        and c.seen_at > now() - interval '45 seconds') then
      perform siosia_push_appt(v_other, 'session_update', a.id,
                               siosia_appt_params(a) || jsonb_build_object('sender', siosia_nick(v_uid), 'text', v_text,
                                                                           'kid', v_kid_name, 'photo', p_photo is not null,
                                                                           'updateId', u.id));
    end if;
  end loop;
  return siosia_ok(siosia_update_json(u, v_uid));
end $$;

-- Removes my own update (FR-231) while the feed is open — the same window as posting (V54): its
-- photo object is dropped here as well (the app removes the file too, best effort — the OLD path
-- comes back for that). Both parties refetch.
create or replace function public.siosia_delete_update(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); u appointment_updates; a appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into u from appointment_updates where id = p_id and author = v_uid;
  if u.id is null then return siosia_err('not_found'); end if;
  select * into a from appointments where id = u.appointment_id;
  if not siosia_feed_open(a) then return siosia_err('illegal_transition'); end if; -- while posting is (V54)
  delete from appointment_updates where id = u.id;
  if u.photo_path is not null then perform siosia_drop_photo_object(u.photo_path); end if;
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  return siosia_ok(to_jsonb(u.photo_path));
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.12.3: reactions (FR-330–332, SPEC V88). Twin of the Engine's reactMessage / reactUpdate.
-- ---------------------------------------------------------------------------------------------

-- Queues a push of a kind to one user with push on, tagged with the ride and/or the appointment —
-- no bell entry (a reaction is a push only, like a chat message: V73).
create or replace function public.siosia_push_item(p_user uuid, p_kind text, p_ride uuid, p_appt uuid, p_params jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or not exists (select 1 from push_subscriptions where user_id = p_user)
     or not siosia_member_ok(p_user) then
    return;
  end if;
  insert into push_outbox (user_id, kind, ride_id, appointment_id, params, lang, tz)
  values (p_user, p_kind, p_ride, p_appt, coalesce(p_params, '{}'::jsonb),
          coalesce((select language from profiles where user_id = p_user), 'en'),
          coalesce((select timezone from app_config where id = 1), 'Europe/Warsaw'));
  perform siosia_kick_push();
end $$;

-- Sets (or with null takes back) p_uid's one reaction on a message or an update (exactly one of
-- p_message / p_update): 'first' = the first ever on it (the one that notifies the author),
-- 'kept' = a change or nothing to do, 'too_many' = more than 60 items reacted to in 10 minutes.
create or replace function public.siosia_set_reaction(p_uid uuid, p_message uuid, p_update uuid, p_emoji text)
returns text language plpgsql security definer set search_path = public as $$
declare r reactions;
begin
  select * into r from reactions x
   where x.user_id = p_uid and ((p_message is not null and x.message_id = p_message) or (p_update is not null and x.update_id = p_update))
   for update;
  if r.id is not null then
    if r.emoji is distinct from p_emoji then
      update reactions set emoji = p_emoji, set_at = now() where id = r.id;
    end if;
    return 'kept';
  end if;
  if p_emoji is null then return 'kept'; end if;
  -- new items only: a change or a take-back never counts (first set = created_at)
  if (select count(*) from reactions x where x.user_id = p_uid and x.created_at > now() - interval '10 minutes') >= 60 then
    return 'too_many';
  end if;
  insert into reactions (message_id, update_id, user_id, emoji) values (p_message, p_update, p_uid, p_emoji)
  on conflict do nothing; -- the same first reaction racing itself: one row, one notification
  return case when found then 'first' else 'kept' end;
end $$;

-- React to a message of a room I am a party to (FR-330): not_found outside it, illegal_transition
-- once the room is read-only (as sending), bad_input for an emoji outside the set, too_many past the
-- rate. Both parties refetch; the author is told once (FR-331) — unless it is me, they are driving
-- or they have the thread open (as a chat message, V48).
create or replace function public.siosia_react_message(p_id uuid, p_emoji text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); m messages; rm record; v_res text; v_to uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into m from messages where id = p_id;
  if m.id is null then return siosia_err('not_found'); end if;
  select * into rm from siosia_room(m.room);
  if siosia_room_other(v_uid, rm.party_a, rm.party_b, rm.direct_id) is null then return siosia_err('not_found'); end if;
  if not rm.open then return siosia_err('illegal_transition'); end if;
  if not siosia_reaction_ok(p_emoji) then return siosia_err('bad_input'); end if;
  v_res := siosia_set_reaction(v_uid, m.id, null, p_emoji);
  if v_res = 'too_many' then return siosia_err('too_many'); end if;
  perform siosia_notify_room(rm.party_a, rm.party_b, rm.direct_id);
  -- Review of 2.17 (FR-386, V121): a General message is its person's — the reaction reaches every
  -- phone of them (of the thread's realm), each unless driving or looking at it; and it is the first
  -- of MY person's (another phone of mine reacted already: nobody is told again).
  if v_res = 'first' and not siosia_mine(m.sender, v_uid, m.direct_id)
     and (m.direct_id is null
          or not exists (select 1 from reactions x where x.message_id = m.id and x.user_id <> v_uid and siosia_same_person(x.user_id, v_uid))) then
    for v_to in select x from unnest(case when m.direct_id is null then array[m.sender] else siosia_person_accounts(m.sender) end) x
                 where m.direct_id is null or siosia_same_realm(x, v_uid) loop
      if not exists (select 1 from rides x where x.driver_id = v_to and x.status = 'in_progress')
         and not exists (select 1 from chat_presence c where c.user_id = v_to and c.room = m.room
                          and c.seen_at > now() - interval '45 seconds') then
        perform siosia_push_item(v_to, 'reaction', rm.ride_id, rm.appointment_id,
                                 jsonb_build_object('sender', siosia_nick(v_uid), 'emoji', p_emoji, 'text', m.text,
                                                    'room', m.room, 'messageId', m.id));
      end if;
    end loop;
  end if;
  return siosia_ok(siosia_message_json(m, v_uid));
end $$;

-- React to a session update (FR-330): who may post may react — the two parties and the client's
-- family (forbidden for the provider's family; not_found for anyone else) — while the feed is open
-- (illegal_transition after); bad_input, too_many as above. Every viewer refetches; the author is
-- told once — unless it is me, they are driving or they have the feed in front (V55).
create or replace function public.siosia_react_update(p_id uuid, p_emoji text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); u appointment_updates; a appointments; v_res text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into u from appointment_updates where id = p_id;
  if u.id is null then return siosia_err('not_found'); end if;
  a := siosia_feed_appt(u.appointment_id, v_uid);
  if a.id is null then return siosia_err('not_found'); end if;
  if a.client_id <> v_uid and a.provider_id <> v_uid and not siosia_same_family(v_uid, a.client_id) then
    return siosia_err('forbidden');
  end if;
  if not siosia_feed_open(a) then return siosia_err('illegal_transition'); end if;
  if not siosia_reaction_ok(p_emoji) then return siosia_err('bad_input'); end if;
  v_res := siosia_set_reaction(v_uid, null, u.id, p_emoji);
  if v_res = 'too_many' then return siosia_err('too_many'); end if;
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  -- (an author who no longer sees this feed — they left the family — is not told)
  if v_res = 'first' and u.author <> v_uid and siosia_sees(u.author, a)
     and not exists (select 1 from rides x where x.driver_id = u.author and x.status = 'in_progress')
     and not exists (select 1 from chat_presence c where c.user_id = u.author and c.room = 'feed:' || a.id::text
                      and c.seen_at > now() - interval '45 seconds') then
    perform siosia_push_item(u.author, 'reaction', null, a.id,
                             jsonb_build_object('sender', siosia_nick(v_uid), 'emoji', p_emoji, 'text', u.text,
                                                'photo', u.photo_path is not null, 'kid', u.kid_name, 'updateId', u.id));
  end if;
  return siosia_ok(siosia_update_json(u, v_uid));
end $$;

-- The client is heading home (FR-240–242): minutes 0–600 — the app computed them from its own
-- location and the road; no position reaches here (FR-043) — give coming_at = now and eta_at. Only
-- while live: accepted (or just done), from 30 min before the start until 2 h after the end
-- (illegal_transition otherwise); repeating replaces the estimate. One client_coming notification
-- to the provider.
-- 2.24 (FR-418, V155): a running childcare one ends where they will be — see siosia_coming_end.

-- The length (minutes from the start) once someone is p_minutes away at p_now; null = not running.
-- ETA down to the whole minute, up to the next 5-minute mark (later than now), at least 15 minutes,
-- at most the booked length: the end only moves within the booked time (twin of comingEndLength).
create or replace function public.siosia_coming_end(p_start timestamptz, p_duration int, p_booked int, p_now timestamptz, p_minutes int)
returns int language sql immutable as $$
  select case when p_now >= p_start and p_now < p_start + make_interval(mins => p_duration)
              then least(coalesce(p_booked, p_duration),
                         greatest(15, ceil((extract(epoch from
                           to_timestamp((e.mark + case when e.mark <= extract(epoch from p_now) then 300 else 0 end)::float8)
                           - p_start) / 60)::numeric)::int))
         end
    from (select ceil(floor(extract(epoch from p_now + make_interval(mins => p_minutes)) / 60) / 5) * 300 as mark) e;
$$;

create or replace function public.siosia_coming_home(p_appt uuid, p_minutes int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; v_prev timestamptz; o appointment_changes;
  v_sid uuid; v_len int; v_booked int; v_to timestamptz; v_eff jsonb; v_ended boolean := false; v_params jsonb; v_user uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  -- Locks in the order of siosia_answer_change: series, appointment, change, rides.
  select series_id into v_sid from appointments x where x.id = p_appt and siosia_appt_side(x, v_uid) = 'client';
  if v_sid is not null then perform 1 from appointment_series where id = v_sid for update; end if;
  select * into a from appointments where id = p_appt for update;
  -- 2.20 (FR-413, V149): the client, or someone in the client's family (whoever goes home)
  if a.id is null or siosia_appt_side(a, v_uid) is distinct from 'client' then return siosia_err('not_found'); end if;
  if p_minutes is null or p_minutes not between 0 and 600 then return siosia_err('bad_input'); end if;
  if a.status not in ('accepted', 'done') or a.provider_id is null or now() < a.starts_at - interval '30 minutes'
     or now() > a.starts_at + make_interval(mins => a.duration_min) + interval '2 hours' then
    return siosia_err('illegal_transition');
  end if;
  v_prev := a.coming_at;
  update appointments set coming_at = now(), eta_at = now() + make_interval(mins => p_minutes), coming_by = v_uid
   where id = a.id returning * into a;
  -- 2.24 (V155): a running childcare one (or a YOLO event) ends where they will be
  if a.status = 'accepted' and (a.service_id = 'childcare' or siosia_service(a.service_id) ->> 'base' = 'childcare') then
    v_len := siosia_coming_end(a.starts_at, a.duration_min, a.booked_min, now(), p_minutes);
  end if;
  if v_len <> a.duration_min
     and not (v_len > a.duration_min and siosia_provider_busy(a.provider_id, a.starts_at, v_len, a.id)) then
    -- a proposed length or move was for the old end: settled as siosia_propose_change does it
    select * into o from appointment_changes where appointment_id = a.id and status = 'proposed' for update;
    if o.id is not null and o.kind in ('length', 'move') then
      update appointment_changes set status = case when siosia_appt_side(a, o.proposed_by) is not distinct from siosia_appt_side(a, v_uid)
                                                   then 'replaced' else 'declined' end,
                                     answered_at = now()
       where id = o.id;
      if siosia_appt_side(a, o.proposed_by) is distinct from siosia_appt_side(a, v_uid) then
        perform siosia_push_appt(o.proposed_by, 'appt_change_declined', a.id, siosia_change_params(a, o, v_uid));
      end if;
    end if;
    perform 1 from rides where appointment_id = a.id and status in ('scheduled', 'requested', 'accepted', 'arrived', 'in_progress')
     order by id for update;
    v_booked := coalesce(a.booked_min, a.duration_min);
    update appointments set duration_min = v_len, booked_min = case when v_len < v_booked then v_booked end,
                            price = case when rate is not null then round(rate * v_len / 60.0, 2) else price end
     where id = a.id returning * into a;
    -- the ride home: absolute, never cancelled for being soon; one already dispatched stays (V97)
    v_to := a.starts_at + make_interval(mins => v_len + 10);
    select coalesce(jsonb_agg(jsonb_build_object(
             'rideId', x.id, 'effect', 'move', 'from', x.scheduled_for, 'to', v_to,
             'pickup', jsonb_build_object('lat', x.pickup_lat, 'lng', x.pickup_lng, 'label', x.pickup_label),
             'dropoff', jsonb_build_object('lat', x.dropoff_lat, 'lng', x.dropoff_lng, 'label', x.dropoff_label),
             'estKm', x.est_km, 'estMin', x.est_min, 'fare', x.fare, 'fareIsEstimate', x.fare_is_estimate)
             order by x.id), '[]'::jsonb)
      into v_eff from rides x
     where x.appointment_id = a.id and x.leg = 'back' and x.status = 'scheduled' and x.scheduled_for is distinct from v_to;
    perform siosia_change_apply_rides(a, v_eff);
    v_ended := true;
  end if;
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  if v_ended then
    -- V155: a changed end always rings, on both sides ('time' only when a ride home moved)
    v_params := siosia_appt_params(a) || jsonb_build_object('ended', true, 'minutes', p_minutes, 'etaAt', a.eta_at,
                                                           'client', siosia_nick(v_uid))
                || case when jsonb_array_length(v_eff) > 0 then jsonb_build_object('time', v_to) else '{}'::jsonb end;
    perform siosia_push_appt(a.provider_id, 'client_coming', a.id, v_params || '{"role": "provider"}'::jsonb);
    for v_user in select distinct u from unnest(array[a.client_id, v_uid]) u loop
      perform siosia_push_appt(v_user, 'client_coming', a.id, v_params || '{"role": "client"}'::jsonb);
    end loop;
    return siosia_ok(siosia_appointment_json(a, v_uid));
  end if;
  -- A notice repeated within a minute replaces the previous one on screen but rings no second time.
  -- 2.20: {client} = who is heading home (the push text is unchanged).
  if v_prev is null or v_prev < now() - interval '60 seconds' then
    perform siosia_push_appt(a.provider_id, 'client_coming', a.id,
                             siosia_appt_params(a) || jsonb_build_object('minutes', p_minutes, 'etaAt', a.eta_at,
                                                                         'client', siosia_nick(v_uid)));
  end if;
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.6: family, contracts, cost summaries, weekly reports (siosia-spec-v2.0.md "Amendment
-- 2.6", SPEC.md V58–V65). Twin of the Engine's 2.6 methods; the rules are the same on both sides.
-- ---------------------------------------------------------------------------------------------

-- The active contract line between the client's family and the provider for a service (V62) —
-- 2.8 (FR-305): else the line of its base (a YOLO event takes the Childcare rate).
create or replace function public.siosia_contract_rate(p_client uuid, p_provider uuid, p_service text)
returns table (contract_id uuid, per_hour numeric) language sql stable security definer set search_path = public as $$
  select k.id, (r ->> 'perHour')::numeric from contracts k, jsonb_array_elements(k.rates) r
   where k.family_id = siosia_family_of(p_client) and siosia_same_person(k.provider_id, p_provider) and k.status = 'active'
     and (r ->> 'serviceId' = p_service or r ->> 'serviceId' = siosia_service(p_service) ->> 'base')
   order by (r ->> 'serviceId' = p_service) desc
   limit 1;
$$;

-- Is p_user on the side that answers this proposal — the provider of a family's proposal, any member
-- of the family of a provider's?
create or replace function public.siosia_contract_answers(p_user uuid, k public.contracts)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(case when k.proposed_side = 'family' then siosia_same_person(k.provider_id, p_user)
                       else k.family_id = siosia_family_of(p_user) and not siosia_same_person(k.provider_id, p_user) end, false);
$$;

create or replace function public.siosia_invite_json(i public.family_invites)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', i.id, 'from', siosia_public_party(i.from_user, true), 'to', siosia_public_party(i.to_user, true),
                            'createdAt', siosia_ms(i.created_at), 'expiresAt', siosia_ms(i.created_at + interval '7 days'));
$$;

-- My family (FamilyView): its people first joined first, the invitations it sent that still wait,
-- and those waiting for me.
create or replace function public.siosia_family_json(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', x.f,
    'members', coalesce((select jsonb_agg(siosia_public_party(m.user_id, true)
                                          || jsonb_build_object('me', m.user_id = p_user, 'joinedAt', siosia_ms(m.joined_at))
                                          order by m.joined_at, m.user_id)
                           from family_members m where m.family_id = x.f), '[]'::jsonb),
    'invites', coalesce((select jsonb_agg(siosia_invite_json(i) order by i.created_at, i.id)
                           from family_invites i where i.family_id = x.f and i.status = 'pending'), '[]'::jsonb),
    'incoming', coalesce((select jsonb_agg(siosia_invite_json(i) order by i.created_at, i.id)
                            from family_invites i where siosia_same_person(i.to_user, p_user) and i.status = 'pending'), '[]'::jsonb))
  from (select siosia_family_of(p_user) as f) x;
$$;

-- A contract as one of its sides sees it (ContractView).
create or replace function public.siosia_contract_json(k public.contracts, p_viewer uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', k.id, 'version', k.version, 'status', k.status, 'side', v.side,
    'provider', siosia_public_party(k.provider_id, true),
    'family', coalesce((select jsonb_agg(coalesce(p.nickname, '') order by m.joined_at, m.user_id)
                          from family_members m left join profiles p on p.user_id = m.user_id
                         where m.family_id = k.family_id), '[]'::jsonb),
    'to', case when v.side = 'family' then (select public_id from profiles where user_id = k.provider_id and not deleted)
               else (select p.public_id from family_members m join profiles p on p.user_id = m.user_id and not p.deleted
                      where m.family_id = k.family_id order by m.joined_at, m.user_id limit 1) end,
    'rates', k.rates, 'note', k.note, 'currency', k.currency,
    'proposedByMe', k.proposed_side = v.side,
    'canAnswer', k.status = 'proposed' and siosia_contract_answers(p_viewer, k),
    'createdAt', siosia_ms(k.created_at), 'answeredAt', siosia_ms(k.answered_at), 'endedAt', siosia_ms(k.ended_at),
    -- 2.16 (FR-377, CH-15): the last application to the past that changed something, each
    -- appointment as it is now (one the retention removed: no date)
    'applied', case when k.applied_at is not null then jsonb_build_object(
      'at', siosia_ms(k.applied_at), 'from', to_char(k.applied_from, 'YYYY-MM-DD'),
      'by', coalesce(nullif(siosia_nick(k.applied_by), ''), 'Deleted user'),
      'items', coalesce((select jsonb_agg(jsonb_build_object('id', i ->> 'id', 'startsAt', siosia_ms(a.starts_at), 'serviceId', a.service_id,
                                                             'before', (i ->> 'before')::numeric, 'after', (i ->> 'after')::numeric) order by o)
                           from jsonb_array_elements(coalesce(k.applied_items, '[]'::jsonb)) with ordinality as x(i, o)
                           left join appointments a on a.id::text = i ->> 'id'), '[]'::jsonb)) end)
  from (select case when siosia_same_person(k.provider_id, p_viewer) then 'provider' else 'family' end as side) v;
$$;

-- A contract's provider and family refetch.
create or replace function public.siosia_notify_contract(k public.contracts)
returns void language plpgsql security definer set search_path = public as $$
declare m uuid;
begin
  foreach m in array siosia_person_accounts(k.provider_id) loop perform siosia_notify(m); end loop;
  for m in select user_id from family_members where family_id = k.family_id loop
    perform siosia_notify(m);
  end loop;
end $$;

-- A family made with its first member.
create or replace function public.siosia_new_family(p_user uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_before text := siosia_side(p_user);
begin
  insert into families default values returning id into v_id;
  insert into family_members (user_id, family_id) values (p_user, v_id);
  perform siosia_follow_side(v_before, p_user); -- 2.16 (FR-374, PAY-8)
  return v_id;
end $$;

-- Takes p_user out of their family (FR-252); a family nobody is left in goes, its waiting invitations
-- are withdrawn and its contracts end (the provider of an active one is told).
-- 2.16 (FR-375, FAM-2): the provider of each contract that ends (a proposal withdrawn) hears why
-- (contract_closed, reason "left"); (FR-374, PAY-8) the family's history becomes the person's.
create or replace function public.siosia_leave_family(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_fid uuid := siosia_family_of(p_user); v_before uuid[]; m uuid; k contracts; v_side text;
begin
  if v_fid is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_fid::text, 7));
  v_side := siosia_side(p_user);
  v_before := siosia_household(p_user);
  delete from family_members where user_id = p_user;
  foreach m in array v_before loop perform siosia_notify(m); end loop;
  if cardinality(v_before) > 1 then return; end if;
  for m in update family_invites set status = 'withdrawn' where family_id = v_fid and status = 'pending' returning to_user loop
    perform siosia_notify(m);
  end loop;
  for k in select * from contracts where family_id = v_fid and status in ('active', 'proposed') order by created_at, id loop
    update contracts set status = case when k.status = 'active' then 'ended' else 'withdrawn' end, ended_at = now(), ended_by = p_user
     where id = k.id;
    foreach m in array siosia_person_accounts(k.provider_id) loop
      perform siosia_push(m, 'contract_closed', null, jsonb_build_object('sender', siosia_nick(p_user), 'reason', 'left')
                          || case when k.status = 'proposed' then jsonb_build_object('proposal', true) else '{}'::jsonb end);
    end loop;
  end loop;
  delete from families where id = v_fid;
  perform siosia_follow_side(v_side, p_user);
end $$;

-- A deleted (or replaced) profile: its invitations go, its contracts as a provider end (the families
-- are told), and it leaves its family.
create or replace function public.siosia_drop_from_families(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare m uuid; k contracts; v_sibling uuid;
begin
  -- 2.9 (V72): another phone of the same master profile takes over what was addressed to this one.
  select x into v_sibling from unnest(siosia_person_accounts(p_user)) x where x <> p_user limit 1;
  if v_sibling is not null then
    update family_invites set to_user = v_sibling where status = 'pending' and to_user = p_user;
    update contracts set provider_id = v_sibling where provider_id = p_user;
  end if;
  for m in update family_invites set status = case when to_user = p_user then 'declined' else 'withdrawn' end, answered_at = now()
            where status = 'pending' and (to_user = p_user or from_user = p_user) returning to_user loop
    perform siosia_notify(m);
  end loop;
  for k in select * from contracts where provider_id = p_user and status in ('active', 'proposed') loop
    update contracts set status = case when k.status = 'active' then 'ended' else 'withdrawn' end, ended_at = now(), ended_by = p_user
     where id = k.id;
    if k.status = 'active' then
      for m in select user_id from family_members where family_id = k.family_id loop
        perform siosia_push(m, 'contract_ended', null, jsonb_build_object('sender', siosia_nick(p_user)));
      end loop;
    end if;
  end loop;
  perform siosia_leave_family(p_user);
end $$;

-- My family (FR-250–252).
create or replace function public.siosia_family()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  return siosia_ok(siosia_family_json(auth.uid()));
end $$;

-- The members I could invite or contract with: everyone else with a profile, by nickname.
create or replace function public.siosia_members()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(coalesce((select jsonb_agg(siosia_public_party(p.user_id, true) order by p.nickname, p.user_id)
                               from profiles p where not p.deleted and p.user_id <> v_uid and siosia_member_ok(p.user_id)
                                and siosia_same_realm(v_uid, p.user_id) and siosia_listed(p.user_id, v_uid)), '[]'::jsonb));
end $$;

-- Invites a member into my family (FR-250): not_found for nobody / myself, in_family for someone
-- already in it, family_full at 6; the same invitation twice is one. Without a family, one is made.
create or replace function public.siosia_family_invite(p_public text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_to uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  perform siosia_sweep();
  select user_id into v_to from profiles where public_id = p_public and not deleted;
  v_err := siosia_family_invite_as(v_uid, v_to);
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(siosia_family_json(v_uid));
end $$;

-- The invitation itself (FR-250, V58), for siosia_family_invite and (2.8) a member who came by an
-- invite link: an error code, or null when invited (or already invited).
create or replace function public.siosia_family_invite_as(p_from uuid, p_to uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_fid uuid; v_to uuid;
begin
  if p_to is null or p_to = p_from or not siosia_member_ok(p_to) or not siosia_same_realm(p_from, p_to)
     or not exists (select 1 from profiles where user_id = p_from and not deleted) then
    return 'not_found';
  end if;
  if siosia_same_family(p_from, p_to) then return 'in_family'; end if;
  v_fid := siosia_family_of(p_from);
  if v_fid is not null then
    perform pg_advisory_xact_lock(hashtextextended(v_fid::text, 7));
    if (select count(*) from family_members where family_id = v_fid) >= 6 then return 'family_full'; end if;
    if exists (select 1 from family_invites where family_id = v_fid and siosia_same_person(to_user, p_to) and status = 'pending') then
      return null;
    end if;
  else
    v_fid := siosia_new_family(p_from);
  end if;
  insert into family_invites (family_id, from_user, to_user) values (v_fid, p_from, p_to);
  foreach v_to in array siosia_person_accounts(p_to) loop -- 2.9 (V72): every phone of that person
    perform siosia_push(v_to, 'family_invite', null, jsonb_build_object('sender', siosia_nick(p_from)));
    perform siosia_notify(v_to);
  end loop;
  perform siosia_notify_household(p_from);
  return null;
end $$;

-- 2.8 (FR-301, V69): a personal link into Siosia — the app shares <site>#join=<token>. 24 random
-- URL-safe characters; only their SHA-256 is kept; 14 days, once; at most 10 open per member.
create or replace function public.siosia_create_member_invite()
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_token text; v_exp timestamptz := now() + interval '14 days';
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 7));
  if (select count(*) from member_invites where from_user = v_uid and used_by is null and expires_at > now()) >= 10 then
    return siosia_err('too_many');
  end if;
  v_token := translate(encode(gen_random_bytes(18), 'base64'), '+/', '-_');
  insert into member_invites (token_hash, from_user, expires_at) values (encode(digest(v_token, 'sha256'), 'hex'), v_uid, v_exp);
  return siosia_ok(jsonb_build_object('token', v_token, 'expiresAt', siosia_ms(v_exp)));
end $$;

-- 2.8 (FR-302, V69): opening a link admits this phone like the invite code — into the inviter's
-- realm (V66) — and spends the link; a member who opens one gets the family invitation at once.
-- A wrong, used or expired link counts as a failed invite attempt (10 an hour).
create or replace function public.siosia_join_link(p_token text, p_device text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_uid uuid := auth.uid(); i member_invites;
begin
  if v_uid is null then return siosia_err('forbidden'); end if;
  if siosia_anon_blocked() then return siosia_err('sign_in_required'); end if; -- 2.12 (V86)
  if siosia_merged_away(v_uid) then return siosia_err('already_merged'); end if;
  if coalesce(char_length(p_device), 0) not between 1 and 80 then return siosia_err('bad_input'); end if;
  if (select count(*) from invite_failures where user_id = v_uid and at > now() - interval '1 hour') >= 10 then
    return siosia_err('rate_limited');
  end if;
  select * into i from member_invites where token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex') for update;
  if i.token_hash is null or i.used_by is not null or i.expires_at <= now()
     or not exists (select 1 from profiles where user_id = i.from_user and not deleted) or not siosia_member_ok(i.from_user) then
    insert into invite_failures (user_id) values (v_uid);
    return siosia_err('bad_link');
  end if;
  update member_invites set used_by = v_uid, used_at = now() where token_hash = i.token_hash;
  if not siosia_member_ok(v_uid) and siosia_device_room(v_uid, p_device) then
    insert into memberships (user_id, device_id, sandbox) values (v_uid, p_device, siosia_sandbox(i.from_user))
    on conflict (user_id, device_id) do update set sandbox = memberships.sandbox or excluded.sandbox;
  end if;
  perform siosia_link_family_invites(v_uid);
  return siosia_ok('true'::jsonb);
end $$;

-- The family invitations owed to someone who joined by link, once they have a profile (silently
-- none when not allowed: in a family already, a full family, a gone inviter).
create or replace function public.siosia_link_family_invites(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare i member_invites;
begin
  if not exists (select 1 from profiles where user_id = p_user and not deleted) then return; end if;
  for i in select * from member_invites where used_by = p_user and not family_sent order by used_at for update loop
    update member_invites set family_sent = true where token_hash = i.token_hash;
    perform siosia_family_invite_as(i.from_user, p_user);
  end loop;
end $$;

-- Join or decline an invitation (FR-250, FR-251). Joining: in_family while in a family with someone
-- else; family_full at 6; a family of me alone merges in — its contracts move along unless the new
-- family has one with that provider, or the provider is in it (then that one ends) — and a contract
-- the new family has with me as its provider ends. Other invitations to me lapse.
create or replace function public.siosia_family_answer(p_id uuid, p_decision text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); i family_invites; v_mine uuid; m uuid;
  v_side text; v_names text; e record; k contracts;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if p_decision is null or p_decision not in ('join', 'decline') then return siosia_err('bad_input'); end if;
  perform siosia_sweep();
  select * into i from family_invites where id = p_id and siosia_same_person(to_user, v_uid) for update;
  if i.id is null then return siosia_err('not_found'); end if;
  if i.status <> 'pending' or not exists (select 1 from families where id = i.family_id) then return siosia_err('illegal_transition'); end if;
  perform pg_advisory_xact_lock(hashtextextended(i.family_id::text, 7));
  if p_decision = 'decline' then
    update family_invites set status = 'declined', answered_at = now() where id = i.id;
    for m in select user_id from family_members where family_id = i.family_id loop perform siosia_notify(m); end loop;
    perform siosia_notify(v_uid);
    return siosia_ok(siosia_family_json(v_uid));
  end if;
  v_mine := siosia_family_of(v_uid);
  v_err := siosia_joinable(v_uid, i.family_id);
  if v_err is not null then return siosia_err(v_err); end if;
  v_side := siosia_side(v_uid);
  v_names := siosia_family_names(i.family_id);
  -- 2.16 (FR-375, PAY-7, FAM-2): the contracts my joining ends, each other side told why
  for e in select * from siosia_join_ends(v_uid, i.family_id) loop
    update contracts set status = case when e.status = 'active' then 'ended' else 'withdrawn' end, ended_at = now(), ended_by = null
     where id = e.id returning * into k;
    foreach m in array e.recipients loop
      perform siosia_push(m, 'contract_closed', null,
        jsonb_build_object('sender', siosia_nick(v_uid), 'reason', e.reason, 'family', v_names)
        || case when e.status = 'proposed' then jsonb_build_object('proposal', true) else '{}'::jsonb end);
    end loop;
    perform siosia_notify_contract(k);
  end loop;
  if v_mine is not null then
    update contracts set family_id = i.family_id where family_id = v_mine;
    update family_invites set status = 'withdrawn' where family_id = v_mine and status = 'pending';
    delete from family_members where user_id = v_uid;
    delete from families where id = v_mine;
  end if;
  for m in select user_id from family_members where family_id = i.family_id loop
    perform siosia_push(m, 'family_joined', null, jsonb_build_object('sender', siosia_nick(v_uid)));
  end loop;
  insert into family_members (user_id, family_id) values (v_uid, i.family_id);
  update family_invites set status = 'joined', answered_at = now() where id = i.id;
  update family_invites set status = 'declined' where siosia_same_person(to_user, v_uid) and status = 'pending';
  perform siosia_follow_side(v_side, v_uid); -- 2.16 (FR-374, PAY-8)
  perform siosia_notify_household(v_uid);
  return siosia_ok(siosia_family_json(v_uid));
end $$;

-- Whether p_user may join that family: an error code (in_family while in a family with someone else
-- or in that one; family_full at 6) or null.
create or replace function public.siosia_joinable(p_user uuid, p_family uuid)
returns text language sql stable security definer set search_path = public as $$
  select case
    when siosia_family_of(p_user) = p_family
         or (siosia_family_of(p_user) is not null and (select count(*) from family_members where family_id = siosia_family_of(p_user)) > 1)
      then 'in_family'
    when (select count(*) from family_members where family_id = p_family) >= 6 then 'family_full'
  end;
$$;

-- A family's members' names, first joined first ("Roman, Anna"; nobody: 'Deleted user').
create or replace function public.siosia_family_names(p_family uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce(nullif(string_agg(nullif(siosia_nick(m.user_id), ''), ', ' order by m.joined_at, m.user_id), ''), 'Deleted user')
    from family_members m where m.family_id = p_family;
$$;

-- 2.16 (FR-375): the contracts p_user's joining p_family ends or withdraws, and whom each is told —
-- p_user's family of one's contract with someone in p_family or with a provider p_family already
-- has a live contract with (reason 'joined': the provider's phones), and p_family's contract with
-- p_user as its provider ('joined_you': p_family's members). Oldest first. Twin of Engine.joinEnds.
create or replace function public.siosia_join_ends(p_user uuid, p_family uuid)
returns table (id uuid, status text, reason text, recipients uuid[], with_name text, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select q.* from (
    select k.id, k.status, 'joined'::text as reason, siosia_person_accounts(k.provider_id) as recipients,
           coalesce(nullif(siosia_nick(k.provider_id), ''), 'Deleted user') as with_name, k.created_at
      from contracts k
     where siosia_family_of(p_user) is not null and siosia_family_of(p_user) <> p_family
       and k.family_id = siosia_family_of(p_user) and k.status in ('active', 'proposed')
       and (exists (select 1 from family_members fm where fm.family_id = p_family and siosia_same_person(fm.user_id, k.provider_id))
            or exists (select 1 from contracts x where x.family_id = p_family and siosia_same_person(x.provider_id, k.provider_id)
                        and x.status in ('active', 'proposed')))
    union all
    select k.id, k.status, 'joined_you'::text,
           coalesce((select array_agg(m.user_id order by m.joined_at, m.user_id) from family_members m where m.family_id = p_family), '{}'),
           siosia_family_names(p_family), k.created_at
      from contracts k
     where k.family_id = p_family and siosia_same_person(k.provider_id, p_user) and k.status in ('active', 'proposed')) q
  order by q.reason, q.created_at, q.id;
$$;

-- 2.16 (FR-375, PAY-7, FAM-2, feature familyPreview): what joining that family (an invitation to me,
-- p_invite) or, with null, leaving mine means, before it is done — the family, what is still to
-- settle between my side and it (net as the To settle line sums it, my view), and the contracts that
-- end. The same errors as the action. Twin of Engine.familyPreview.
create or replace function public.siosia_family_preview(p_invite uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); i family_invites; v_fid uuid; v_cur text;
  v_n int; v_net numeric;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select currency into v_cur from app_config where id = 1;
  if p_invite is null then
    v_fid := siosia_family_of(v_uid);
    if v_fid is null then return siosia_err('not_found'); end if;
    -- Review of 2.16 (PAY-7): what leaving turns into money — the work between my phones and those of
    -- the members who stay (inside the family until now) is owed between two sides once I am out.
    with mine as (select unnest(siosia_person_accounts(v_uid)) as u),
    stay as (select distinct x as u from family_members m cross join lateral unnest(siosia_person_accounts(m.user_id)) x
              where m.family_id = v_fid and x not in (select u from mine)),
    live as (select p.user_id as u from profiles p where not p.deleted and siosia_same_realm(v_uid, p.user_id)),
    items as (
      select a.provider_id in (select u from mine) as they_owe, false as rides, siosia_appt_due(a) as amount
        from appointments a
       where a.status in ('done', 'not_held') and a.provider_id is not null and a.starts_at >= siosia_due_from() and siosia_appt_due(a) <> 0
         and ((a.client_id in (select u from mine) and a.provider_id in (select u from stay))
              or (a.client_id in (select u from stay) and a.provider_id in (select u from mine)))
         and a.client_id in (select u from live) and a.provider_id in (select u from live)
      union all
      select r.driver_id in (select u from mine), true, siosia_ride_due(r)
        from rides r
       where r.status = 'completed' and r.driver_id is not null and r.ended_at is not null and r.ended_at >= siosia_due_from()
         and not r.paid and not r.collected and siosia_ride_due(r) <> 0
         and ((r.rider_id in (select u from mine) and r.driver_id in (select u from stay))
              or (r.rider_id in (select u from stay) and r.driver_id in (select u from mine)))
         and r.rider_id in (select u from live) and r.driver_id in (select u from live))
    select count(*)::int,
           round(round(coalesce(sum(o.amount) filter (where o.they_owe and not o.rides), 0), 2)
                 + round(coalesce(sum(o.amount) filter (where o.they_owe and o.rides), 0), 2)
                 - round(coalesce(sum(o.amount) filter (where not o.they_owe and not o.rides), 0), 2)
                 - round(coalesce(sum(o.amount) filter (where not o.they_owe and o.rides), 0), 2), 2)
      into v_n, v_net from items o;
    return siosia_ok(jsonb_build_object(
      'action', 'leave',
      'family', coalesce((select jsonb_agg(siosia_nick(m.user_id) order by m.joined_at, m.user_id) from family_members m where m.family_id = v_fid), '[]'::jsonb),
      'due', case when v_n > 0 then jsonb_build_object('net', v_net, 'count', v_n) end,
      'ends', case when (select count(*) from family_members where family_id = v_fid) > 1 then '[]'::jsonb else coalesce((
                select jsonb_agg(jsonb_build_object('id', k.id, 'with', coalesce(nullif(siosia_nick(k.provider_id), ''), 'Deleted user'), 'status', k.status)
                                 order by k.created_at, k.id)
                  from contracts k where k.family_id = v_fid and k.status in ('active', 'proposed')), '[]'::jsonb) end,
      'currency', v_cur));
  end if;
  select * into i from family_invites where id = p_invite and siosia_same_person(to_user, v_uid);
  if i.id is null then return siosia_err('not_found'); end if;
  if i.status <> 'pending' or not exists (select 1 from families where id = i.family_id) then return siosia_err('illegal_transition'); end if;
  v_err := siosia_joinable(v_uid, i.family_id);
  if v_err is not null then return siosia_err(v_err); end if;
  select count(*)::int,
         round(round(coalesce(sum(o.amount) filter (where o.they_owe and not o.rides), 0), 2)
               + round(coalesce(sum(o.amount) filter (where o.they_owe and o.rides), 0), 2)
               - round(coalesce(sum(o.amount) filter (where not o.they_owe and not o.rides), 0), 2)
               - round(coalesce(sum(o.amount) filter (where not o.they_owe and o.rides), 0), 2), 2)
    into v_n, v_net
    from siosia_owing(v_uid, 'f:' || i.family_id::text) o;
  return siosia_ok(jsonb_build_object(
    'action', 'join',
    'family', coalesce((select jsonb_agg(siosia_nick(m.user_id) order by m.joined_at, m.user_id) from family_members m where m.family_id = i.family_id), '[]'::jsonb),
    'due', case when v_n > 0 then jsonb_build_object('net', v_net, 'count', v_n) end,
    'ends', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'with', e.with_name, 'status', e.status) order by e.reason, e.created_at, e.id)
                        from siosia_join_ends(v_uid, i.family_id) e), '[]'::jsonb),
    'currency', v_cur));
end $$;

-- The family takes back an invitation that still waits.
create or replace function public.siosia_family_withdraw(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); i family_invites;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into i from family_invites where id = p_id and family_id = siosia_family_of(v_uid) for update;
  if i.id is null then return siosia_err('not_found'); end if;
  if i.status <> 'pending' then return siosia_err('illegal_transition'); end if;
  update family_invites set status = 'withdrawn', answered_at = now() where id = i.id;
  perform siosia_notify_household(v_uid);
  perform siosia_notify(i.to_user);
  return siosia_ok(siosia_family_json(v_uid));
end $$;

-- I leave my family (FR-252): my kids leave with me (they stay mine).
create or replace function public.siosia_family_leave()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if siosia_family_of(v_uid) is null then return siosia_err('not_found'); end if;
  perform siosia_leave_family(v_uid);
  return siosia_ok(siosia_family_json(v_uid));
end $$;

-- My family's contracts and mine as a provider (FR-264): waiting first, then active (newest first),
-- then the last 10 others.
create or replace function public.siosia_contracts()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_fid uuid := siosia_family_of(auth.uid());
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(coalesce((select jsonb_agg(siosia_contract_json(k, v_uid) order by q.grp, q.at desc, k.version desc) from (
      select x.id, case when x.status = 'proposed' then 0 else 1 end as grp, x.created_at as at from contracts x
       where (siosia_same_person(x.provider_id, v_uid) or x.family_id = v_fid) and x.status in ('proposed', 'active')
      union all
      (select x.id, 2, coalesce(x.ended_at, x.answered_at, x.created_at) from contracts x
        where (siosia_same_person(x.provider_id, v_uid) or x.family_id = v_fid) and x.status not in ('proposed', 'active')
        order by coalesce(x.ended_at, x.answered_at, x.created_at) desc, x.version desc limit 10)) q
      join contracts k on k.id = q.id), '[]'::jsonb));
end $$;

-- Proposes rates (FR-260, FR-261, V61): as 'family' to a provider, or as 'provider' to a member (who
-- gets a family of one without one). 1–12 lines, each a different time entry the provider offers
-- (not_offered), 0–10 000 per hour to the cent, a note ≤ 200; not with my own family (forbidden). A
-- newer proposal withdraws the waiting one of the pair.
create or replace function public.siosia_propose_contract(p_to text, p_as text, p_rates jsonb, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_other uuid; v_provider uuid; v_client uuid; v_fid uuid;
  v_note text := btrim(coalesce(p_note, ''), E' \t\n\r\f' || chr(11)); r jsonb; v_rate numeric; v_seen text[] := '{}';
  v_rates jsonb := '[]'::jsonb; e jsonb; k contracts; m uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  if p_as is null or p_as not in ('family', 'provider') then return siosia_err('bad_input'); end if;
  select user_id into v_other from profiles where public_id = p_to and not deleted;
  if v_other is null or v_other = v_uid or not siosia_member_ok(v_other) or not siosia_same_realm(v_uid, v_other) then
    return siosia_err('not_found');
  end if;
  if siosia_same_family(v_uid, v_other) then return siosia_err('forbidden'); end if;
  v_provider := case when p_as = 'family' then v_other else v_uid end;
  v_client := case when p_as = 'family' then v_uid else v_other end;
  if char_length(v_note) > 200 then return siosia_err('bad_input'); end if;
  if p_rates is null or jsonb_typeof(p_rates) <> 'array' or jsonb_array_length(p_rates) not between 1 and 12 then
    return siosia_err('bad_input');
  end if;
  for r in select x from jsonb_array_elements(p_rates) x loop
    if jsonb_typeof(r) <> 'object' or jsonb_typeof(r -> 'serviceId') <> 'string' or jsonb_typeof(r -> 'perHour') <> 'number'
       or (r ->> 'serviceId') = any (v_seen) then
      return siosia_err('bad_input');
    end if;
    v_rate := (r ->> 'perHour')::numeric;
    if v_rate < 0 or v_rate > 10000 or v_rate <> round(v_rate, 2) then return siosia_err('bad_input'); end if;
    e := siosia_service(r ->> 'serviceId');
    -- 2.8 (V68): any enabled service — a contract is how a person who lists nothing takes one on.
    if e is null or e ->> 'kind' <> 'time' or not coalesce((e ->> 'enabled')::boolean, false) then
      return siosia_err('not_offered');
    end if;
    v_seen := v_seen || (r ->> 'serviceId');
    v_rates := v_rates || jsonb_build_array(jsonb_build_object('serviceId', r ->> 'serviceId', 'perHour', v_rate));
  end loop;
  v_fid := coalesce(siosia_family_of(v_client), siosia_new_family(v_client));
  perform pg_advisory_xact_lock(hashtextextended(v_fid::text || v_provider::text, 7));
  update contracts set status = 'withdrawn', ended_at = now(), ended_by = v_uid
   where family_id = v_fid and siosia_same_person(provider_id, v_provider) and status = 'proposed';
  insert into contracts (family_id, provider_id, version, rates, note, currency, proposed_by, proposed_side)
  values (v_fid, v_provider,
          coalesce((select max(version) from contracts where family_id = v_fid and siosia_same_person(provider_id, v_provider)), 0) + 1,
          v_rates, v_note, (select currency from app_config where id = 1), v_uid, p_as)
  returning * into k;
  for m in select x from unnest(case when p_as = 'family' then siosia_person_accounts(v_provider)
                                     else (select array_agg(user_id) from family_members where family_id = v_fid) end) x loop
    perform siosia_push(m, 'contract_proposed', null, jsonb_build_object('sender', siosia_nick(v_uid)));
  end loop;
  perform siosia_notify_contract(k);
  return siosia_ok(siosia_contract_json(k, v_uid));
end $$;

-- 2.12.2: a contract that becomes active prices the coming appointments between its family and its
-- provider that have no price yet (nor a custom payment) — at its rate for the service or its base.
-- Locks the series rows first, then the occurrences (the order of answer, take and cancel).
create or replace function public.siosia_price_unpriced(k public.contracts)
returns void language plpgsql security definer set search_path = public as $$
declare a appointments; v_rate numeric;
begin
  perform 1 from appointment_series s
   where s.id in (select x.series_id from appointments x
                   where x.series_id is not null and x.price is null and not x.price_custom
                     and x.status in ('requested', 'accepted') and x.starts_at > now()
                     and siosia_family_of(x.client_id) = k.family_id and siosia_same_person(x.provider_id, k.provider_id))
   order by s.id for update;
  for a in select * from appointments x
            where x.price is null and not x.price_custom and x.status in ('requested', 'accepted') and x.starts_at > now()
              and siosia_family_of(x.client_id) = k.family_id and siosia_same_person(x.provider_id, k.provider_id)
            for update loop
    v_rate := null;
    select (r ->> 'perHour')::numeric into v_rate from jsonb_array_elements(k.rates) r
     where r ->> 'serviceId' = a.service_id or r ->> 'serviceId' = siosia_service(a.service_id) ->> 'base'
     order by (r ->> 'serviceId' = a.service_id) desc limit 1;
    continue when v_rate is null;
    update appointments set rate = v_rate, contract_id = k.id, price = round(v_rate * duration_min / 60.0, 2) where id = a.id;
    if a.series_id is not null then
      update appointment_series set price = round(v_rate * duration_min / 60.0, 2) where id = a.series_id and price is null;
    end if;
  end loop;
end $$;

-- The other side accepts (binding; an active contract of the pair is replaced) or declines (FR-261).
create or replace function public.siosia_answer_contract(p_id uuid, p_decision text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k contracts; m uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if p_decision is null or p_decision not in ('accept', 'decline') then return siosia_err('bad_input'); end if;
  select * into k from contracts where id = p_id and (siosia_same_person(provider_id, v_uid) or family_id = siosia_family_of(v_uid)) for update;
  if k.id is null then return siosia_err('not_found'); end if;
  if k.status <> 'proposed' then return siosia_err('illegal_transition'); end if;
  if not siosia_contract_answers(v_uid, k) then return siosia_err('forbidden'); end if;
  if p_decision = 'accept' then
    update contracts set status = 'replaced', ended_at = now(), ended_by = v_uid
     where family_id = k.family_id and siosia_same_person(provider_id, k.provider_id) and status = 'active' and id <> k.id;
    update contracts set status = 'active', answered_at = now() where id = k.id returning * into k;
    perform siosia_price_unpriced(k);
  else
    update contracts set status = 'declined', answered_at = now() where id = k.id returning * into k;
  end if;
  for m in select x from unnest(case when k.proposed_side = 'family'
                                     then (select array_agg(user_id) from family_members where family_id = k.family_id)
                                     else siosia_person_accounts(k.provider_id) end) x loop
    perform siosia_push(m, case when p_decision = 'accept' then 'contract_accepted' else 'contract_declined' end, null,
                        jsonb_build_object('sender', siosia_nick(v_uid)));
  end loop;
  perform siosia_notify_contract(k);
  return siosia_ok(siosia_contract_json(k, v_uid));
end $$;

-- The proposing side takes back a proposal that still waits.
create or replace function public.siosia_withdraw_contract(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k contracts;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into k from contracts where id = p_id and (siosia_same_person(provider_id, v_uid) or family_id = siosia_family_of(v_uid)) for update;
  if k.id is null then return siosia_err('not_found'); end if;
  if k.status <> 'proposed' then return siosia_err('illegal_transition'); end if;
  if siosia_contract_answers(v_uid, k) then return siosia_err('forbidden'); end if;
  update contracts set status = 'withdrawn', ended_at = now(), ended_by = v_uid where id = k.id;
  perform siosia_notify_contract(k);
  return siosia_ok('true'::jsonb);
end $$;

-- Either side ends an active contract (FR-263); appointments keep their frozen prices.
create or replace function public.siosia_end_contract(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k contracts; m uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  select * into k from contracts where id = p_id and (siosia_same_person(provider_id, v_uid) or family_id = siosia_family_of(v_uid)) for update;
  if k.id is null then return siosia_err('not_found'); end if;
  if k.status <> 'active' then return siosia_err('illegal_transition'); end if;
  update contracts set status = 'ended', ended_at = now(), ended_by = v_uid where id = k.id;
  for m in select x from unnest(case when siosia_same_person(k.provider_id, v_uid)
                                     then (select array_agg(user_id) from family_members where family_id = k.family_id)
                                     else siosia_person_accounts(k.provider_id) end) x loop
    perform siosia_push(m, 'contract_ended', null, jsonb_build_object('sender', siosia_nick(v_uid)));
  end loop;
  perform siosia_notify_contract(k);
  return siosia_ok('true'::jsonb);
end $$;

-- 2.16 (FR-376): a day to apply a contract from — "YYYY-MM-DD", today or up to a year back in the
-- deployment's time zone — as the start of that day; null when it is not one.
create or replace function public.siosia_past_start(p_from text)
returns timestamptz language plpgsql stable security definer set search_path = public as $$
declare c app_config; v_from date; v_today date;
begin
  select * into c from app_config where id = 1;
  if p_from is null or p_from !~ '^\d{4}-\d{2}-\d{2}$' then return null; end if;
  begin
    v_from := p_from::date;
  exception when others then
    return null;
  end;
  if to_char(v_from, 'YYYY-MM-DD') <> p_from then return null; end if;
  v_today := (now() at time zone c.timezone)::date;
  if v_from > v_today or v_from < v_today - 365 then return null; end if;
  return v_from::timestamp at time zone c.timezone;
end $$;

-- 2.16 (FR-376): the done appointments since p_start between the contract's family and its provider
-- that it prices — a custom payment stays as the client set it (2.12.2) — with the rate (the
-- service's line, else its base's), whether the rate or the contract changes, the cost before and
-- after, whether a dobry Pancio settled it. Oldest first. Twin of Engine.pastPricing.
create or replace function public.siosia_contract_pricing(k public.contracts, p_start timestamptz)
returns table (appt_id uuid, per_hour numeric, changed boolean, cost_before numeric, cost_after numeric, settled boolean, starts_at timestamptz)
language sql stable security definer set search_path = public as $$
  select a.id, r.per_hour, (a.rate is distinct from r.per_hour or a.contract_id is distinct from k.id),
         coalesce((siosia_cost_json(a) ->> 'total')::numeric, 0),
         round(r.per_hour * coalesce(a.actual_min, a.duration_min) / 60.0, 2),
         a.settled_at is not null, a.starts_at
    from appointments a
    cross join lateral (select (x ->> 'perHour')::numeric as per_hour from jsonb_array_elements(k.rates) x
                         where x ->> 'serviceId' = a.service_id or x ->> 'serviceId' = siosia_service(a.service_id) ->> 'base'
                         order by (x ->> 'serviceId' = a.service_id) desc limit 1) r
   where a.status = 'done' and a.starts_at >= p_start and a.starts_at < now() and not a.price_custom
     and siosia_family_of(a.client_id) = k.family_id and siosia_same_person(a.provider_id, k.provider_id)
   order by a.starts_at, a.id;
$$;

-- 2.10 (FR-319, V76): an active contract also prices the done appointments since p_from (today or
-- up to a year back, deployment time zone) between its family and its provider, for the services it
-- has a rate for (or their base). Either side may; the other side hears how many changed.
-- 2.16 (FR-377, CH-15): what changed is kept on the contract (applied_*: its card lists it) and the
-- notification names the contract (it opens that card).
create or replace function public.siosia_contract_apply_past(p_id uuid, p_from text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k contracts;
  v_start timestamptz; v_count int := 0; v_items jsonb; q record; m uuid;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into k from contracts where id = p_id and (siosia_same_person(provider_id, v_uid) or family_id = siosia_family_of(v_uid)) for update;
  if k.id is null then return siosia_err('not_found'); end if;
  if k.status <> 'active' then return siosia_err('illegal_transition'); end if;
  v_start := siosia_past_start(p_from);
  if v_start is null then return siosia_err('bad_input'); end if;
  perform 1 from appointments x where x.id in (select q0.appt_id from siosia_contract_pricing(k, v_start) q0) order by x.id for update;
  select count(*) filter (where q1.changed)::int,
         coalesce(jsonb_agg(jsonb_build_object('id', q1.appt_id, 'before', q1.cost_before, 'after', q1.cost_after)
                            order by q1.starts_at, q1.appt_id) filter (where q1.changed), '[]'::jsonb)
    into v_count, v_items
    from siosia_contract_pricing(k, v_start) q1;
  for q in select * from siosia_contract_pricing(k, v_start) loop
    update appointments set rate = q.per_hour, contract_id = k.id, price = round(q.per_hour * duration_min / 60.0, 2) where id = q.appt_id;
    perform siosia_notify_household(a.client_id) from appointments a where a.id = q.appt_id;
    perform siosia_notify_household(a.provider_id) from appointments a where a.id = q.appt_id;
  end loop;
  if v_count > 0 then
    update contracts set applied_at = now(), applied_from = p_from::date, applied_by = v_uid, applied_items = v_items
     where id = k.id returning * into k;
    for m in select x from unnest(case when siosia_same_person(k.provider_id, v_uid)
                                       then (select array_agg(user_id) from family_members where family_id = k.family_id)
                                       else siosia_person_accounts(k.provider_id) end) x loop
      perform siosia_push(m, 'contract_applied', null,
        jsonb_build_object('sender', siosia_nick(v_uid), 'count', v_count, 'since', p_from, 'contract', k.id));
    end loop;
  end if;
  perform siosia_notify_contract(k);
  return siosia_ok(jsonb_build_object('count', v_count));
end $$;

-- 2.16 (FR-376, PAY-9, feature contractPreview): what "Apply to past appointments" from p_from would
-- change, before it is done — how many appointments, their total cost after minus before, and how
-- many a dobry Pancio already settled (their difference becomes due). The same errors as the action.
-- Twin of Engine.contractPreview.
create or replace function public.siosia_contract_preview(p_id uuid, p_from text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); k contracts; v_start timestamptz;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into k from contracts where id = p_id and (siosia_same_person(provider_id, v_uid) or family_id = siosia_family_of(v_uid));
  if k.id is null then return siosia_err('not_found'); end if;
  if k.status <> 'active' then return siosia_err('illegal_transition'); end if;
  v_start := siosia_past_start(p_from);
  if v_start is null then return siosia_err('bad_input'); end if;
  return siosia_ok((select jsonb_build_object(
      'count', count(*) filter (where q.changed),
      'diff', round(coalesce(sum(q.cost_after - q.cost_before) filter (where q.changed), 0), 2),
      'settled', count(*) filter (where q.changed and q.settled),
      'currency', k.currency)
    from siosia_contract_pricing(k, v_start) q));
end $$;

-- The summary notification (FR-271, FR-272): with a total, once when done — to the client, their
-- family and the provider — and again on a correction (the client's side only).
create or replace function public.siosia_announce_cost(a public.appointments, p_corrected boolean)
returns void language plpgsql security definer set search_path = public as $$
declare v_cost jsonb := siosia_cost_json(a); m uuid;
begin
  if v_cost is null or jsonb_typeof(v_cost -> 'total') = 'null' or (not p_corrected and a.summary_sent) then return; end if;
  update appointments set summary_sent = true where id = a.id;
  for m in select distinct x from unnest(siosia_household(a.client_id)
                                         || case when p_corrected then '{}'::uuid[] else array[a.provider_id] end) x
            where x is not null loop
    perform siosia_push_appt(m, 'appt_summary', a.id,
                             siosia_appt_params(a) || jsonb_build_object('minutes', v_cost -> 'minutes', 'total', v_cost -> 'total',
                                                                         'currency', a.currency, 'corrected', p_corrected));
  end loop;
end $$;

-- The provider corrects the time within 24 h after the end (FR-272): 15–1440 minutes on the quarter
-- hour; the booked time clears it. The client's side hears the new total.
create or replace function public.siosia_set_actual(p_id uuid, p_minutes int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into a from appointments x where x.id = p_id and siosia_sees(v_uid, x) for update;
  if a.id is null then return siosia_err('not_found'); end if;
  if a.provider_id is distinct from v_uid then return siosia_err('forbidden'); end if;
  if a.status <> 'done' then return siosia_err('illegal_transition'); end if;
  -- 2.18 (FR-406, APT-9): 24 h from its end, or from the move that put it in the past
  if now() > siosia_appt_window_from(a) + interval '24 hours' then
    return siosia_err('window_closed');
  end if;
  if p_minutes is null or p_minutes not between 15 and 1440 or p_minutes % 15 <> 0 then return siosia_err('bad_input'); end if;
  update appointments set actual_min = case when p_minutes = duration_min then null else p_minutes end
   where id = a.id returning * into a;
  perform siosia_announce_cost(a, true);
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- 2.9 (FR-314, V74): the client — or someone in the client's family — thanks the provider with a
-- tip (1–1000) after a done appointment: once, within 7 days of its end.
create or replace function public.siosia_tip_appointment(p_id uuid, p_amount numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; v numeric := round(p_amount, 2);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into a from appointments x
   where x.id = p_id and (x.client_id = v_uid or siosia_same_family(v_uid, x.client_id)) and x.provider_id is distinct from v_uid
   for update;
  if a.id is null then return siosia_err('not_found'); end if;
  if a.status <> 'done' or a.provider_id is null then return siosia_err('illegal_transition'); end if;
  if now() > coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)) + interval '7 days' then
    return siosia_err('window_closed');
  end if;
  if v is null or v < 1 or v > 1000 then return siosia_err('bad_input'); end if;
  if a.tip is not null then return siosia_err('already_tipped'); end if;
  update appointments set tip = v, tip_by = v_uid, tip_at = now() where id = a.id returning * into a;
  perform siosia_push_appt(a.provider_id, 'appt_tip', a.id,
    siosia_appt_params(a) || jsonb_build_object('sender', siosia_nick(v_uid), 'total', v, 'currency', a.currency));
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- 2.11 (V78): who pays and gets paid — a family ("f:<id>"), else one person ("p:<master profile>",
-- every phone of it; else "p:<user>"); everyone on that side; its names ("Roman, Anna"). A person's
-- family is this phone's, else the one another phone of the same master profile is in (joined
-- first), so one person's phones are always one side.
create or replace function public.siosia_side_family(p_user uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select family_id from family_members where user_id = any (siosia_person_accounts(p_user))
   order by (user_id = p_user) desc, joined_at, user_id limit 1;
$$;

create or replace function public.siosia_side(p_user uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce('f:' || siosia_side_family(p_user)::text,
                  'p:' || coalesce((select master_id from profiles where user_id = p_user and not deleted), p_user::text));
$$;

create or replace function public.siosia_side_people(p_user uuid)
returns uuid[] language sql stable security definer set search_path = public as $$
  select case when f is null then siosia_person_accounts(p_user)
              else array(select distinct x from family_members m cross join lateral unnest(siosia_person_accounts(m.user_id)) x
                          where m.family_id = f) end
    from (select siosia_side_family(p_user) as f) v;
$$;

-- 2.16 (FR-374, PAY-8): a side's key changed — p_user got a family, joined another, or the family of
-- one they left is gone ("p:<person>" ↔ "f:<family>"). The settlements filed under the old key (dobry
-- Pancios, reminders — and so the right to comment on one) move to p_user's side now, so they stay
-- with the people they were between. Only when nobody stands for the old key any more: a family
-- others are still in keeps its own history. Called where a key changes (siosia_new_family,
-- siosia_family_answer, siosia_leave_family, siosia_merge_accounts). Twin of Engine.followSide.
-- A row between the person and the side they now belong to becomes from_party = to_party: kept as
-- history, never listed or answered (siosia_settlements_json, siosia_comment_settlement).
create or replace function public.siosia_follow_side(p_before text, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_after text := siosia_side(p_user);
begin
  if p_before is null or p_before = v_after then return; end if;
  if p_before like 'f:%' then
    if exists (select 1 from family_members where family_id::text = substr(p_before, 3)) then return; end if;
  elsif exists (select 1 from profiles p where not p.deleted and coalesce(p.master_id, p.user_id::text) = substr(p_before, 3)
                   and siosia_side_family(p.user_id) is null) then
    return;
  end if;
  update settlements set from_party = case when from_party = p_before then v_after else from_party end,
                         to_party = case when to_party = p_before then v_after else to_party end
   where from_party = p_before or to_party = p_before;
end $$;

-- … and, once, what was filed before 2.16 under the person's key of someone who has a family now
-- (nothing to do on a later run: no settlement keeps such a key). A family of one left before 2.16
-- is gone with its id — its settlements cannot be told apart and stay as they are.
do $$
declare p record;
begin
  for p in select x.user_id, 'p:' || coalesce(x.master_id, x.user_id::text) as k from profiles x
            where not x.deleted and siosia_side_family(x.user_id) is not null
              and exists (select 1 from settlements s where s.from_party = 'p:' || coalesce(x.master_id, x.user_id::text)
                                                       or s.to_party = 'p:' || coalesce(x.master_id, x.user_id::text)) loop
    perform siosia_follow_side(p.k, p.user_id);
  end loop;
end $$;

create or replace function public.siosia_side_name(p_user uuid)
returns text language sql stable security definer set search_path = public as $$
  with v as (select siosia_side_family(p_user) as f),
  people as (
    select m.user_id as u, row_number() over (order by m.joined_at, m.user_id) as o from family_members m, v where m.family_id = v.f
    union all
    select p_user, 1 from v where v.f is null),
  names as (select n, min(o) as o from people cross join lateral (select nullif(siosia_nick(u), '') as n) x where n is not null group by n)
  select coalesce(nullif((select string_agg(n, ', ' order by o) from names), ''), 'Deleted user');
$$;

-- A person a reminder and dobry Pancio reach from p_viewer: a member, not deleted, in the same realm.
create or replace function public.siosia_reachable(p_viewer uuid, p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(exists (select 1 from profiles where user_id = p_user and not deleted)
                  and siosia_member_ok(p_user) and siosia_same_realm(p_viewer, p_user), false);
$$;

-- What may still be due has no start (2.16, PAY-11, FR-370): every unpaid item still stored — the
-- retention keeps the unpaid ones. Before 2.16: the oldest week a report shows (52 weeks back).
create or replace function public.siosia_due_from()
returns timestamptz language sql stable security definer set search_path = public as $$
  select '-infinity'::timestamptz;
$$;

-- Both people still here, in one realm (V66), on different sides.
create or replace function public.siosia_apart(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(exists (select 1 from profiles where user_id = p_a and not deleted)
                  and exists (select 1 from profiles where user_id = p_b and not deleted)
                  and siosia_same_realm(p_a, p_b)
                  and siosia_side(p_a) <> siosia_side(p_b), false);
$$;

-- A done appointment's cost and tip, a completed ride's fare and tip; what of it is still to pay —
-- all of it, or what changed since a dobry Pancio (below 0 when it went down).
create or replace function public.siosia_appt_amount(a public.appointments)
returns numeric language sql immutable as $$
  -- 2.18 (FR-400): one that did not take place costs nothing, its tip neither
  select case when a.status = 'not_held' then 0::numeric
              else round(coalesce((siosia_cost_json(a) ->> 'total')::numeric, 0) + coalesce(a.tip, 0), 2) end;
$$;

create or replace function public.siosia_appt_due(a public.appointments)
returns numeric language sql immutable as $$
  select round(siosia_appt_amount(a) - coalesce(a.settled_amount, 0), 2);
$$;

create or replace function public.siosia_ride_amount(r public.rides)
returns numeric language sql immutable as $$
  select round(r.fare + coalesce(r.tip, 0), 2);
$$;

create or replace function public.siosia_ride_due(r public.rides)
returns numeric language sql immutable as $$
  select round(siosia_ride_amount(r) - coalesce(r.settled_amount, 0), 2);
$$;

-- A done appointment still to pay (V78): something left to pay, between two sides; a completed
-- ride: nobody marked it paid or collected, something left, between two sides.
-- 2.18 (FR-400): one that did not take place after a dobry Pancio settled it — what it settled is owed back.
create or replace function public.siosia_appt_owing(a public.appointments)
returns boolean language sql stable security definer set search_path = public as $$
  select a.status in ('done', 'not_held') and a.provider_id is not null and a.starts_at >= siosia_due_from()
         and siosia_appt_due(a) <> 0 and siosia_apart(a.client_id, a.provider_id);
$$;

create or replace function public.siosia_ride_owing(r public.rides)
returns boolean language sql stable security definer set search_path = public as $$
  select r.status = 'completed' and r.driver_id is not null and r.ended_at is not null and r.ended_at >= siosia_due_from()
         and not r.paid and not r.collected and siosia_ride_due(r) <> 0
         and siosia_apart(r.rider_id, r.driver_id);
$$;

-- Everything still to pay between p_user's side and another (p_them, a side key; null: every other
-- side): the person on the other side, their side, which way, services or rides, how much, when.
-- 2.16 (FR-366): p_until — only what is dated up to the end of that day in the deployment's timezone
-- (appointments by start, rides by end — the weekly report's own rule); null = everything.
create or replace function public.siosia_owing(p_user uuid, p_them text, p_until date)
returns table (other uuid, side text, they_owe boolean, rides boolean, amount numeric, at timestamptz, appt_id uuid, ride_id uuid)
language sql stable security definer set search_path = public as $$
  with me as (select siosia_side(p_user) as p),
  items as (
    select a.client_id as debtor, a.provider_id as creditor, false as rides, siosia_appt_due(a) as amount, a.starts_at as at,
           a.id as appt_id, null::uuid as ride_id
      from appointments a where a.status in ('done', 'not_held') and siosia_appt_owing(a)
    union all
    select r.rider_id, r.driver_id, true, siosia_ride_due(r), r.ended_at, null::uuid, r.id
      from rides r where r.status = 'completed' and siosia_ride_owing(r)),
  x as (select i.*, siosia_side(i.debtor) as dp, siosia_side(i.creditor) as cp from items i)
  select case when x.dp = me.p then x.creditor else x.debtor end,
         case when x.dp = me.p then x.cp else x.dp end,
         x.cp = me.p, x.rides, x.amount, x.at, x.appt_id, x.ride_id
    from x, me
   where (x.dp = me.p or x.cp = me.p)
     and (p_them is null or (case when x.dp = me.p then x.cp else x.dp end) = p_them)
     and (p_until is null or x.at < (p_until + 1)::timestamp at time zone (select c.timezone from app_config c where c.id = 1));
$$;

create or replace function public.siosia_owing(p_user uuid, p_them text)
returns table (other uuid, side text, they_owe boolean, rides boolean, amount numeric, at timestamptz, appt_id uuid, ride_id uuid)
language sql stable security definer set search_path = public as $$
  select * from siosia_owing(p_user, p_them, null::date);
$$;

-- 2.11 (FR-321): one line per other side (DueLine) — who, both ways, the net, since when, my side's
-- last reminder; the newest one's other person stands for that side — someone a reminder and dobry
-- Pancio reach (siosia_reachable), else another of that side; none, no line.
-- 2.16 (FR-365): with p_from / p_to only the items dated in between (a week's lines; null = no bound).
create or replace function public.siosia_due_lines(p_user uuid, p_from timestamptz, p_to timestamptz)
returns jsonb language sql stable security definer set search_path = public as $$
  with o as (select * from siosia_owing(p_user, null) x
              where (p_from is null or x.at >= p_from) and (p_to is null or x.at < p_to)),
  g0 as (
    select o.side,
           (array_agg(o.other order by o.at desc) filter (where siosia_reachable(p_user, o.other)))[1] as near,
           (array_agg(o.other order by o.at desc))[1] as newest,
           round(coalesce(sum(o.amount) filter (where o.they_owe and not o.rides), 0), 2) as ts,
           round(coalesce(sum(o.amount) filter (where o.they_owe and o.rides), 0), 2) as tr,
           round(coalesce(sum(o.amount) filter (where not o.they_owe and not o.rides), 0), 2) as ws,
           round(coalesce(sum(o.amount) filter (where not o.they_owe and o.rides), 0), 2) as wr,
           count(*)::int as n, min(o.at) as since
      from o group by o.side),
  g as (
    select g0.*, coalesce(g0.near, (select x from unnest(siosia_side_people(g0.newest)) x
                                     where siosia_reachable(p_user, x) order by x::text limit 1)) as rep
      from g0),
  l as (select g.*, coalesce((select public_id from profiles where user_id = g.rep), '') as party from g where g.rep is not null)
  select coalesce(jsonb_agg(jsonb_build_object(
           'party', l.party, 'who', siosia_side_name(l.rep),
           'theyOwe', jsonb_build_object('services', l.ts, 'rides', l.tr),
           'weOwe', jsonb_build_object('services', l.ws, 'rides', l.wr),
           -- 2.23 (FR-416, V152): services only — the rides are listed, a dobry Pancio clears them
           'net', round(l.ts - l.ws, 2), 'count', l.n, 'since', siosia_ms(l.since),
           -- review of 2.16 (FR-371): every public id of that side a reminder reaches — Settle up finds
           -- the side a link or a week line names, whichever of its people that is
           'members', coalesce((select jsonb_agg(q.pid order by q.pid collate "C") from (
                        select distinct p.public_id as pid from unnest(siosia_side_people(l.rep)) x join profiles p on p.user_id = x
                         where siosia_reachable(p_user, x) and p.public_id is not null) q), '[]'::jsonb),
           'remindedAt', (select siosia_ms(max(s.created_at)) from settlements s
                           where s.kind = 'remind' and s.from_party = siosia_side(p_user) and s.to_party = l.side))
         order by l.since, l.party collate "C"), '[]'::jsonb)
    from l;
$$;

create or replace function public.siosia_due_json(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select siosia_due_lines(p_user, null, null);
$$;

-- 2.11 (FR-323, FR-324): a dobry Pancio as p_user's side sees it (SettlementView).
create or replace function public.siosia_settlement_json(s public.settlements, p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', s.id, 'at', siosia_ms(s.created_at), 'by', coalesce(nullif(siosia_nick(s.by_user), ''), 'Deleted user'),
    'mine', v.mine, 'who', siosia_side_name(case when v.mine then s.with_user else s.by_user end),
    'direction', case when v.signed > 0 then 'in' when v.signed < 0 then 'out' else 'even' end,
    'amount', abs(s.amount), 'count', s.item_count,
    'comment', case when s.comment is not null then jsonb_build_object(
                 'text', s.comment, 'by', coalesce(nullif(siosia_nick(s.comment_by), ''), 'Deleted user'),
                 'at', siosia_ms(coalesce(s.comment_at, s.created_at))) end,
    'canComment', not v.mine and s.comment is null and now() < s.created_at + interval '30 days',
    -- 2.16 (FR-371): the period (both null: a dobry Pancio from before 2.16) and what it covered —
    -- each item as p_user's side sees it, oldest first (an item the retention removed: no date)
    'periodFrom', to_char(s.period_from, 'YYYY-MM-DD'), 'periodTo', to_char(s.period_to, 'YYYY-MM-DD'),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'kind', case when i.ride_id is not null then 'ride' else 'appointment' end,
               'id', coalesce(i.ride_id, i.appointment_id),
               'at', siosia_ms(coalesce(a.starts_at, r.ended_at)),
               'serviceId', a.service_id,
               'amount', abs(i.amount),
               'direction', case when (case when v.mine then i.amount else -i.amount end) >= 0 then 'in' else 'out' end)
             order by coalesce(a.starts_at, r.ended_at) nulls first, coalesce(i.ride_id, i.appointment_id)::text collate "C")
        from settlement_items i left join appointments a on a.id = i.appointment_id left join rides r on r.id = i.ride_id
       where i.settlement_id = s.id), '[]'::jsonb))
  from (select s.from_party = siosia_side(p_user) as mine,
               case when s.from_party = siosia_side(p_user) then s.amount else -s.amount end as signed) v;
$$;

-- My side's dobry Pancios of the last 90 days, newest first, 10 at most. Review of 2.16 (PAY-8): not
-- one between two sides that are one side now (someone joined the family they settled with, an
-- account merge) — a settlement of the family with itself is history nobody is shown or answers.
create or replace function public.siosia_settlements_json(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(siosia_settlement_json(s, p_user) order by s.created_at desc, s.id desc), '[]'::jsonb)
    from (select * from settlements x
           where x.kind = 'settle' and x.from_party <> x.to_party
             and (x.from_party = siosia_side(p_user) or x.to_party = siosia_side(p_user))
             and x.created_at >= now() - interval '90 days'
           order by x.created_at desc, x.id desc limit 10) s;
$$;

-- One side of a week (ReportSide, V64): done appointments by their start — as the client (spent) or
-- the provider (earned) — grouped by the other side's nickname and the service; completed rides by
-- their end — as the rider or the driver.
create or replace function public.siosia_report_side(p_people uuid[], p_start timestamptz, p_end timestamptz, p_earned boolean)
returns jsonb language sql stable security definer set search_path = public as $$
  with ap as (
    select a.service_id, siosia_cost_json(a) as cost, siosia_appt_owing(a) as owing, siosia_appt_due(a) as due_amount,
           siosia_appt_amount(a) as amount,
           coalesce(nullif((select p.nickname from profiles p
                             where p.user_id = case when p_earned then a.client_id else a.provider_id end), ''), 'Deleted user') as who
      from appointments a
     where a.status = 'done' and a.starts_at >= p_start and a.starts_at < p_end
       and case when p_earned then a.provider_id = any (p_people) else a.client_id = any (p_people) end
       -- 2.16 (FR-378, PAY-10): work between two of these people (the Family scope) is shown apart
       and not coalesce(a.client_id = any (p_people) and a.provider_id = any (p_people), false)),
  lines as (
    select who, service_id, count(*)::int as n, sum((cost ->> 'minutes')::int)::int as minutes,
           round(sum(coalesce((cost ->> 'total')::numeric, 0)), 2) as total,
           -- 2.11 (FR-321): what of it is still to pay — 2.16 (PAY-3): its tip included, so the marks add up;
           -- review of 2.16: signed, a correction owed back (below 0) counts against the line as in weekDue
           round(sum(case when owing then least(due_amount, amount) else 0 end), 2) as due
      from ap group by who, service_id),
  rd as (
    select count(*)::int as n, round(coalesce(sum(r.fare), 0), 2) as total, coalesce(sum(r.tip), 0) as tips,
           round(coalesce(sum(least(siosia_ride_due(r), siosia_ride_amount(r))) filter (where siosia_ride_owing(r)), 0), 2) as due from rides r
     where r.status = 'completed' and r.ended_at >= p_start and r.ended_at < p_end
       and case when p_earned then r.driver_id = any (p_people) else r.rider_id = any (p_people) end
       and not coalesce(r.rider_id = any (p_people) and r.driver_id = any (p_people), false)),
  -- 2.9 (FR-316): tips count in the week of their appointment or ride.
  tp as (
    select round(coalesce((select sum(a.tip) from appointments a
                            where a.status = 'done' and a.starts_at >= p_start and a.starts_at < p_end
                              and case when p_earned then a.provider_id = any (p_people) else a.client_id = any (p_people) end
                              and not coalesce(a.client_id = any (p_people) and a.provider_id = any (p_people), false)), 0)
                 + (select tips from rd), 2) as total)
  select jsonb_build_object(
    'total', round(coalesce((select sum(total) from lines), 0) + (select total from rd) + (select total from tp), 2),
    'tips', (select total from tp),
    'services', coalesce((select jsonb_agg(jsonb_build_object('who', who, 'serviceId', service_id, 'count', n,
                                                              'minutes', minutes, 'total', total, 'due', due)
                                           order by total desc, who, service_id) from lines), '[]'::jsonb),
    'servicesTotal', round(coalesce((select sum(total) from lines), 0), 2),
    'rides', (select jsonb_build_object('count', n, 'total', total, 'due', due) from rd));
$$;

-- 2.16 (FR-378, PAY-10): the week's work between two of these people — how many items and their
-- cost, fares and tips (the Family scope shows it apart from Spent and Earned).
create or replace function public.siosia_report_inside(p_people uuid[], p_start timestamptz, p_end timestamptz)
returns jsonb language sql stable security definer set search_path = public as $$
  with ap as (
    select coalesce((siosia_cost_json(a) ->> 'total')::numeric, 0) as cost, coalesce(a.tip, 0) as tip from appointments a
     where a.status = 'done' and a.starts_at >= p_start and a.starts_at < p_end
       and a.client_id = any (p_people) and a.provider_id = any (p_people)),
  rd as (
    select r.fare, coalesce(r.tip, 0) as tip from rides r
     where r.status = 'completed' and r.ended_at >= p_start and r.ended_at < p_end
       and r.rider_id = any (p_people) and r.driver_id = any (p_people))
  select jsonb_build_object(
    'count', (select count(*) from ap)::int + (select count(*) from rd)::int,
    'total', round(round(coalesce((select sum(cost) from ap), 0), 2) + round(coalesce((select sum(fare) from rd), 0), 2)
                   + round(coalesce((select sum(tip) from ap), 0) + coalesce((select sum(tip) from rd), 0), 2), 2));
$$;

-- A week (Monday p_monday, local) for these people: its bounds, spent, earned and the net.
create or replace function public.siosia_week_json(p_people uuid[], p_monday date, p_tz text, p_currency text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'week', to_char(p_monday, 'YYYY-MM-DD'), 'weekStart', siosia_ms(t.s), 'weekEnd', siosia_ms(t.e), 'currency', p_currency,
    'spent', x.sp, 'earned', x.ea, 'net', round((x.ea ->> 'total')::numeric - (x.sp ->> 'total')::numeric, 2))
  from (select p_monday::timestamp at time zone p_tz as s, (p_monday + 7)::timestamp at time zone p_tz as e) t
  cross join lateral (select siosia_report_side(p_people, t.s, t.e, false) as sp, siosia_report_side(p_people, t.s, t.e, true) as ea) x;
$$;

-- The weekly report (FR-280, FR-281): p_week = any day of the week "YYYY-MM-DD" (null = this week),
-- within the last 52 weeks; 'family' sums my family's current members, one line per member.
create or replace function public.siosia_report(p_week text, p_scope text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); c app_config; v_cur date; v_mon date; v_day date;
  v_family boolean; v_people uuid[]; v_on boolean;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into c from app_config where id = 1;
  v_cur := date_trunc('week', now() at time zone c.timezone)::date;
  if p_week is null then
    v_mon := v_cur;
  else
    if p_week !~ '^\d{4}-\d{2}-\d{2}$' then return siosia_err('bad_input'); end if;
    begin
      v_day := p_week::date;
    exception when others then
      return siosia_err('bad_input');
    end;
    v_mon := date_trunc('week', v_day::timestamp)::date;
  end if;
  if v_mon > v_cur or v_mon < v_cur - 7 * 52 then return siosia_err('bad_input'); end if;
  if p_scope is null or p_scope not in ('me', 'family') then return siosia_err('bad_input'); end if;
  v_family := cardinality(siosia_household(v_uid)) > 1;
  v_on := p_scope = 'family' and v_family;
  v_people := case when v_on then siosia_household(v_uid) else array[v_uid] end;
  return siosia_ok(siosia_week_json(v_people, v_mon, c.timezone, c.currency) || jsonb_build_object(
    'scope', case when v_on then 'family' else 'me' end,
    'due', siosia_due_json(v_uid),
    -- 2.16 (FR-365, PAY-3): what of this week is still to pay, one line per other side
    'weekDue', siosia_due_lines(v_uid, v_mon::timestamp at time zone c.timezone, (v_mon + 7)::timestamp at time zone c.timezone),
    'settlements', siosia_settlements_json(v_uid),
    -- 2.16 (FR-378, PAY-10): the Family scope's work inside the family, apart
    'inside', case when v_on then siosia_report_inside(v_people, v_mon::timestamp at time zone c.timezone,
                                                       (v_mon + 7)::timestamp at time zone c.timezone) end,
    'hasFamily', v_family,
    'members', case when v_on then (
      select jsonb_agg(jsonb_build_object('nickname', siosia_nick(m),
                                          'spent', (w -> 'spent' ->> 'total')::numeric, 'earned', (w -> 'earned' ->> 'total')::numeric)
                       order by o)
        from unnest(v_people) with ordinality as u(m, o)
        cross join lateral (select siosia_week_json(array[u.m], v_mon, c.timezone, c.currency) as w) q) end));
end $$;

-- 2.11 (FR-322–324, V79, V80): the other side from a public id there — a member of my realm on
-- another side; null with the error code otherwise.
create or replace function public.siosia_other_party(p_user uuid, p_party text, out other uuid, out err text)
language plpgsql stable security definer set search_path = public as $$
begin
  select user_id into other from profiles where public_id = p_party and not deleted;
  if other is null or not siosia_member_ok(other) or not siosia_same_realm(p_user, other) then
    other := null; err := 'not_found';
  elsif siosia_side(other) = siosia_side(p_user) then
    other := null; err := 'forbidden';
  end if;
end $$;

-- 2.11 (FR-322, V79): ask the other side to pay what they owe my side, net — once per 12 hours.
-- 2.16 (FR-368): with p_until only what is dated up to the end of that day (local), and the push
-- names that period; the 12-hour limit stays per pair. Twin of Engine.remindPayment(uid, party, until).
create or replace function public.siosia_remind_payment(p_party text, p_until date)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_other uuid; v_me text; v_them text;
  v_net numeric; v_n int; v_since timestamptz; c app_config; m uuid; v_params jsonb; v_from date;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select x.other, x.err into v_other, v_err from siosia_other_party(v_uid, p_party) x;
  if v_err is not null then return siosia_err(v_err); end if;
  v_me := siosia_side(v_uid);
  v_them := siosia_side(v_other);
  perform pg_advisory_xact_lock(hashtext('settle:' || least(v_me, v_them) || '|' || greatest(v_me, v_them)));
  -- 2.23 (FR-416): what is asked for is services only (ride prices count 0)
  select round(coalesce(sum(o.amount) filter (where o.they_owe and not o.rides), 0), 2)
           - round(coalesce(sum(o.amount) filter (where not o.they_owe and not o.rides), 0), 2), count(*)::int, min(o.at)
    into v_net, v_n, v_since from siosia_owing(v_uid, v_them, p_until) o;
  if v_net <= 0 then return siosia_err('illegal_transition'); end if;
  if exists (select 1 from settlements where kind = 'remind' and from_party = v_me and to_party = v_them
                                          and now() < created_at + interval '12 hours') then
    return siosia_err('rate_limited');
  end if;
  select * into c from app_config where id = 1;
  v_from := (v_since at time zone c.timezone)::date;
  insert into settlements (kind, by_user, with_user, from_party, to_party, amount, item_count, period_from, period_to)
  values ('remind', v_uid, v_other, v_me, v_them, v_net, v_n, case when p_until is not null then v_from end, p_until);
  v_params := jsonb_build_object('sender', siosia_nick(v_uid), 'total', v_net, 'currency', c.currency,
                                 'since', to_char(v_from, 'YYYY-MM-DD'),
                                 'party', coalesce((select public_id from profiles where user_id = v_uid), ''));
  if p_until is not null then
    v_params := v_params || jsonb_build_object('periodFrom', to_char(v_from, 'YYYY-MM-DD'), 'periodTo', to_char(p_until, 'YYYY-MM-DD'));
  end if;
  foreach m in array siosia_side_people(v_other) loop
    perform siosia_push(m, 'pay_remind', null, v_params);
  end loop;
  foreach m in array siosia_side_people(v_uid) loop perform siosia_notify(m); end loop;
  return siosia_ok(jsonb_build_object('net', v_net));
end $$;

-- 2.11: the one-argument reminder of an app before 2.16 — everything still to pay.
create or replace function public.siosia_remind_payment(p_party text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  return siosia_remind_payment(p_party, null::date);
end $$;

-- 2.16 (FR-366, V107–V109, PAY-1, PAY-12): dobry Pancio — the one body of the three siosia_settle_up
-- signatures (the caller checked the guard and its arguments). Inside the pair lock, after the sweep:
-- the item rows dated up to the end of p_until (local; null = everything; appointments by start,
-- rides by end) are locked — a tip or a paid mark landing now waits — then summed; p_check compares the
-- net (summed as the To settle line sums it) and the count with the expected ones ('changed', nothing
-- settled). The settlement records its period (the oldest item covered, p_until), both ways and one
-- settlement_items row per item with the amount settled now; the balance after is the total minus the
-- period's net, and 'received / paid / even' is the period's. Twin of Engine.settleUp.
create or replace function public.siosia_settle_core(p_uid uuid, p_party text, p_until date, p_check boolean,
                                                      p_expect_net numeric, p_expect_count int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_other uuid; v_err text; v_me text; v_them text; c app_config;
  v_net numeric; v_shown numeric; v_n int; v_in numeric; v_out numeric; v_since timestamptz; v_from date;
  v_appts uuid[]; v_rides uuid[]; v_id uuid; m uuid; v_rest numeric; v_rest_n int; v_rest_week boolean;
  v_params jsonb; v_set jsonb;
begin
  perform siosia_sweep();
  select x.other, x.err into v_other, v_err from siosia_other_party(p_uid, p_party) x;
  if v_err is not null then return siosia_err(v_err); end if;
  v_me := siosia_side(p_uid);
  v_them := siosia_side(v_other);
  select * into c from app_config where id = 1;
  perform pg_advisory_xact_lock(hashtext('settle:' || least(v_me, v_them) || '|' || greatest(v_me, v_them)));
  select array_agg(o.appt_id) filter (where o.appt_id is not null), array_agg(o.ride_id) filter (where o.ride_id is not null)
    into v_appts, v_rides from siosia_owing(p_uid, v_them, p_until) o;
  perform 1 from appointments x where x.id = any (coalesce(v_appts, '{}')) order by x.id for update;
  perform 1 from rides x where x.id = any (coalesce(v_rides, '{}')) order by x.id for update;
  -- Review of 2.16 (PAY-12): ONE read after the lock, of the locked rows only — what is still owing
  -- of them now, with its amount. The totals, the count, the settlement_items rows and the settled
  -- marks all come from this one set (each statement of plpgsql takes its own snapshot: a second
  -- read could see a ride completed, a tip or an item that was not locked meanwhile).
  select coalesce(jsonb_agg(jsonb_build_object('a', o.appt_id, 'r', o.ride_id, 'they_owe', o.they_owe, 'rides', o.rides,
                                               'amount', o.amount, 'at', o.at)), '[]'::jsonb)
    into v_set from siosia_owing(p_uid, v_them, p_until) o
   where o.appt_id = any (coalesce(v_appts, '{}')) or o.ride_id = any (coalesce(v_rides, '{}'));
  -- 2.23 (FR-416, V152): ride prices count 0 — a dobry Pancio clears them, never nets them against services
  select round(coalesce(sum(case when o.rides then 0 when o.they_owe then o.amount else -o.amount end), 0), 2), count(*)::int,
         round(coalesce(sum(o.amount) filter (where o.they_owe and not o.rides), 0), 2)
           - round(coalesce(sum(o.amount) filter (where not o.they_owe and not o.rides), 0), 2),
         round(coalesce(sum(o.amount) filter (where o.they_owe and not o.rides), 0), 2),
         round(coalesce(sum(o.amount) filter (where not o.they_owe and not o.rides), 0), 2),
         min(o.at)
    into v_net, v_n, v_shown, v_in, v_out, v_since
    from jsonb_to_recordset(v_set) as o(a uuid, r uuid, they_owe boolean, rides boolean, amount numeric, at timestamptz);
  if v_n = 0 then return siosia_err('illegal_transition'); end if;
  if p_check and (round(v_shown, 2) <> round(p_expect_net, 2) or v_n <> p_expect_count) then return siosia_err('changed'); end if;
  v_from := (v_since at time zone c.timezone)::date;
  insert into settlements (kind, by_user, with_user, from_party, to_party, amount, item_count, period_from, period_to, amount_in, amount_out)
  values ('settle', p_uid, v_other, v_me, v_them, v_net, v_n, v_from, p_until, v_in, v_out) returning id into v_id;
  -- one row per item, the amount settled now (before the items are marked: they still owe it);
  -- 2.23 (FR-416): a ride's row is 0 — its price is cleared (the ride is marked settled below)
  insert into settlement_items (settlement_id, appointment_id, ride_id, amount)
  select v_id, o.a, o.r, case when o.r is not null then 0 when o.they_owe then o.amount else -o.amount end
    from jsonb_to_recordset(v_set) as o(a uuid, r uuid, they_owe boolean, amount numeric);
  -- settled: what was there before plus what was counted now (not the live amount recomputed)
  update appointments x set settled_at = now(), settlement_id = v_id, settled_amount = round(coalesce(x.settled_amount, 0) + o.amount, 2)
    from jsonb_to_recordset(v_set) as o(a uuid, amount numeric) where o.a is not null and x.id = o.a;
  update rides x set settled_at = now(), settlement_id = v_id, settled_amount = round(coalesce(x.settled_amount, 0) + o.amount, 2)
    from jsonb_to_recordset(v_set) as o(r uuid, amount numeric) where o.r is not null and x.id = o.r;
  -- what stays open between the two sides after this period (above 0: they still owe my side)
  select round(coalesce(sum(o.amount) filter (where o.they_owe and not o.rides), 0), 2)
           - round(coalesce(sum(o.amount) filter (where not o.they_owe and not o.rides), 0), 2), count(*)::int,
         coalesce(bool_and(o.at >= date_trunc('week', now() at time zone c.timezone)::timestamp at time zone c.timezone), true)
    into v_rest, v_rest_n, v_rest_week from siosia_owing(p_uid, v_them, null) o;
  v_params := jsonb_build_object(
    'sender', siosia_nick(p_uid), 'total', abs(v_net), 'currency', c.currency, 'count', v_n,
    'status', case when v_net > 0 then 'received' when v_net < 0 then 'paid' else 'even' end,
    'party', coalesce((select public_id from profiles where user_id = p_uid), ''),
    'periodFrom', to_char(v_from, 'YYYY-MM-DD'),
    'periodTo', to_char(coalesce(p_until, (now() at time zone c.timezone)::date), 'YYYY-MM-DD'));
  if v_rest_n > 0 then
    v_params := v_params || jsonb_build_object('rest', abs(v_rest), 'restCount', v_rest_n, 'restWeek', v_rest_week);
  end if;
  foreach m in array siosia_side_people(v_other) loop
    perform siosia_push(m, 'pay_settled', null, v_params);
  end loop;
  foreach m in array siosia_side_people(p_uid) || siosia_side_people(v_other) loop perform siosia_notify(m); end loop;
  return siosia_ok(jsonb_build_object('count', v_n, 'net', v_net, 'from', to_char(v_from, 'YYYY-MM-DD'),
                                      'to', to_char(p_until, 'YYYY-MM-DD'), 'rest', v_rest, 'restCount', v_rest_n));
end $$;

-- 2.11 (FR-323, V79): dobry Pancio of an app before 2.15 — everything still to pay between my side
-- and theirs, both ways, unchecked. The same answer as before 2.16: the count and the net.
create or replace function public.siosia_settle_up(p_party text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); r jsonb;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  r := siosia_settle_core(auth.uid(), p_party, null, false, null, null);
  if r ? 'error' then return r; end if;
  return siosia_ok(jsonb_build_object('count', r -> 'ok' -> 'count', 'net', r -> 'ok' -> 'net'));
end $$;

-- 2.15 (FR-361, V104, PAY-2): dobry Pancio settles what the dialog showed (everything, an app of
-- 2.15): a missing or non-finite expected net (numeric NaN / ±Infinity) is bad_input, first — as the
-- engine; a different net or count 'changed'. The same answer as before 2.16: the count and the net.
create or replace function public.siosia_settle_up(p_party text, p_expect_net numeric, p_expect_count int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); r jsonb;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if p_expect_net is null or p_expect_count is null or p_expect_net::text in ('NaN', 'Infinity', '-Infinity') then
    return siosia_err('bad_input');
  end if;
  r := siosia_settle_core(auth.uid(), p_party, null, true, p_expect_net, p_expect_count);
  if r ? 'error' then return r; end if;
  return siosia_ok(jsonb_build_object('count', r -> 'ok' -> 'count', 'net', r -> 'ok' -> 'net'));
end $$;

-- 2.16 (FR-366, feature settlePeriod): dobry Pancio up to a chosen day (p_until; null = everything).
-- No defaults on purpose: PostgREST picks the function by the names of the arguments sent, and each
-- of the three signatures has its own set ({p_party} · {p_party, p_expect_net, p_expect_count} ·
-- {p_party, p_until, p_expect_net, p_expect_count}) — a default would make two of them match.
-- Both expected values null = unchecked; one of them null, or a non-finite net, bad_input.
create or replace function public.siosia_settle_up(p_party text, p_until date, p_expect_net numeric, p_expect_count int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true);
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if (p_expect_net is null) <> (p_expect_count is null) or coalesce(p_expect_net::text in ('NaN', 'Infinity', '-Infinity'), false) then
    return siosia_err('bad_input');
  end if;
  return siosia_settle_core(auth.uid(), p_party, p_until, p_expect_net is not null, p_expect_net, p_expect_count);
end $$;

-- 2.16 (FR-367): the ledger with one other side — every item still to pay, oldest first: its date
-- (an appointment's start, a ride's end), kind, service, amount due, tip, which way, its week (Monday,
-- local) and whether it changed after an earlier dobry Pancio. Twin of Engine.dueItems.
create or replace function public.siosia_due_items(p_party text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); v_other uuid; c app_config;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select x.other, x.err into v_other, v_err from siosia_other_party(v_uid, p_party) x;
  if v_err is not null then return siosia_err(v_err); end if;
  select * into c from app_config where id = 1;
  return siosia_ok(coalesce((
    select jsonb_agg(jsonb_build_object(
             'kind', case when o.ride_id is not null then 'ride' else 'appointment' end,
             'id', coalesce(o.ride_id, o.appt_id),
             'at', siosia_ms(o.at),
             'serviceId', a.service_id,
             'amount', o.amount,
             -- 2.18 (FR-400): a tip on one that did not take place is not owed either
             'tip', coalesce(case when o.ride_id is not null then r.tip when a.status = 'not_held' then 0 else a.tip end, 0),
             'direction', case when o.they_owe then 'in' else 'out' end,
             'week', to_char(date_trunc('week', o.at at time zone c.timezone)::date, 'YYYY-MM-DD'),
             'changed', (case when o.ride_id is not null then r.settlement_id else a.settlement_id end) is not null)
           order by o.at, coalesce(o.ride_id, o.appt_id)::text collate "C")
      from siosia_owing(v_uid, siosia_side(v_other), null) o
      left join appointments a on a.id = o.appt_id
      left join rides r on r.id = o.ride_id), '[]'::jsonb));
end $$;

-- 2.11 (FR-324, V80): the side that got a dobry Pancio answers it — once, 1–280 characters, 30 days;
-- the side that pressed it (as it was then) hears the words.
create or replace function public.siosia_comment_settlement(p_id uuid, p_text text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); s settlements; m uuid;
  v_text text := btrim(coalesce(p_text, ''), E' \t\n\r\f' || chr(11));
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  select * into s from settlements where id = p_id and kind = 'settle' and to_party = siosia_side(v_uid) and from_party <> to_party for update;
  if s.id is null then return siosia_err('not_found'); end if;
  if s.comment is not null then return siosia_err('illegal_transition'); end if;
  if now() >= s.created_at + interval '30 days' then return siosia_err('window_closed'); end if;
  if char_length(v_text) not between 1 and 280 then return siosia_err('bad_input'); end if;
  update settlements set comment = v_text, comment_by = v_uid, comment_at = now() where id = s.id returning * into s;
  -- The side that pressed it, as it was then (not where its presser is now).
  for m in select p.user_id from profiles p where not p.deleted and siosia_side(p.user_id) = s.from_party loop
    perform siosia_push(m, 'pay_comment', null, jsonb_build_object('sender', siosia_nick(v_uid), 'text', v_text));
  end loop;
  foreach m in array siosia_side_people(v_uid) loop perform siosia_notify(m); end loop;
  return siosia_ok(siosia_settlement_json(s, v_uid));
end $$;

-- The sweep's family step (V58, V65): lapsed invitations expire; Monday from 08:00 (local) last week's
-- report goes once to everyone who had anything in it. p_now is the clock (now(); tests pass one).
create or replace function public.siosia_sweep_family(p_now timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare c app_config; v_mon date; v_last date; u record; w jsonb; m uuid;
begin
  for m in update family_invites set status = 'expired', answered_at = p_now
            where status = 'pending' and created_at + interval '7 days' <= p_now returning to_user loop
    perform siosia_notify(m);
  end loop;
  select * into c from app_config where id = 1;
  v_mon := date_trunc('week', p_now at time zone c.timezone)::date;
  if c.report_week is not distinct from v_mon or p_now < (v_mon::timestamp + interval '8 hours') at time zone c.timezone then
    return;
  end if;
  update app_config set report_week = v_mon where id = 1;
  v_last := v_mon - 7;
  for u in select user_id from profiles where not deleted order by user_id loop
    begin
      if not siosia_member_ok(u.user_id) then continue; end if;
      w := siosia_week_json(array[u.user_id], v_last, c.timezone, c.currency);
      if jsonb_array_length(w -> 'spent' -> 'services') = 0 and (w -> 'spent' -> 'rides' ->> 'count')::int = 0
         and jsonb_array_length(w -> 'earned' -> 'services') = 0 and (w -> 'earned' -> 'rides' ->> 'count')::int = 0 then
        continue;
      end if;
      perform siosia_push(u.user_id, 'weekly_report', null,
                          jsonb_build_object('spent', w -> 'spent' -> 'total', 'earned', w -> 'earned' -> 'total',
                                             'currency', c.currency, 'week', to_char(v_last, 'YYYY-MM-DD')));
    exception when others then
      raise warning 'siosia_sweep_family: report of % skipped: %', u.user_id, sqlerrm; -- V30
    end;
  end loop;
end $$;

-- A deployment upgraded to 2.6 starts its weekly reports next Monday (none for the weeks before).
update public.app_config set report_week = date_trunc('week', now() at time zone timezone)::date
 where id = 1 and report_week is null;

-- ---------------------------------------------------------------------------------------------
-- Photos in Storage (FR-212, V46): who may read an object — which is what signing its URL takes —
-- and who may write one. Evaluated by the policies on storage.objects as the calling user.
-- ---------------------------------------------------------------------------------------------

-- May p_viewer see p_user's photo? Themselves; the other party of a ride or appointment they
-- share (any status — history shows them too); someone who offers a service (in the catalog).
create or replace function public.siosia_can_see_person(p_user uuid, p_viewer uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select p_user is not null and p_viewer is not null and (
       p_user = p_viewer
    or exists (select 1 from appointments a
                where (a.client_id = p_user and a.provider_id = p_viewer) or (a.client_id = p_viewer and a.provider_id = p_user))
    or exists (select 1 from rides r
                where (r.rider_id = p_user and r.driver_id = p_viewer) or (r.rider_id = p_viewer and r.driver_id = p_user))
    or (cardinality(coalesce(siosia_offers_of(p_user), '{}'::text[])) > 0 and siosia_member_ok(p_user))
    -- 2.6 (FR-254): my family, and the parties of an appointment my family sees
    or siosia_same_family(p_user, p_viewer)
    or exists (select 1 from appointments a where (a.client_id = p_user or a.provider_id = p_user) and siosia_sees(p_viewer, a)));
$$;

-- May p_viewer see a kid? Its owner's family (2.6), and whoever sees an appointment it is attached
-- to (the provider, FR-202; 2.6: the families of both parties).
create or replace function public.siosia_can_see_kid(p_kid uuid, p_viewer uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select p_kid is not null and p_viewer is not null and (
       exists (select 1 from kids k where k.id = p_kid and p_viewer = any (siosia_household(k.owner_id)))
    or exists (select 1 from appointment_kids ak join appointments a on a.id = ak.appointment_id
                where ak.kid_id = p_kid and siosia_sees(p_viewer, a)));
$$;

-- Read (sign) an object: its owner always (the row that holds it, else the folder's profile);
-- anyone else only the CURRENT photo of a person or kid they may see — the row that holds the path
-- says whose it is — so a replaced photo is dead at once. Members only; never for a path of another
-- shape. The 2-argument form is the rule itself, for the server and the tests (never granted to
-- clients: an oracle on anyone's photos otherwise — V49); the policies call the 1-argument form.
create or replace function public.siosia_can_see_photo(p_path text, p_viewer uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(p_viewer is not null and siosia_member_ok(p_viewer) and siosia_photo_folder(p_path) is not null and (
       siosia_photo_owner(p_path) = p_viewer
    or exists (select 1 from profiles p where p.photo_path = p_path and not p.deleted and siosia_can_see_person(p.user_id, p_viewer))
    or exists (select 1 from kids k where k.photo_path = p_path and siosia_can_see_kid(k.id, p_viewer))
    -- 2.5 (FR-234): a session update's photo, to the two parties of its appointment.
    or exists (select 1 from appointment_updates u join appointments a on a.id = u.appointment_id
                where u.photo_path = p_path and siosia_sees(p_viewer, a))), false);
$$;

create or replace function public.siosia_can_see_photo(p_path text)
returns boolean language sql stable security definer set search_path = public as $$
  select siosia_can_see_photo(p_path, auth.uid()) and not siosia_anon_blocked(); -- 2.12 (V86)
$$;

-- Write (upload, replace, remove) an object: a member, under the folder of their own public id —
-- profile/<public id>/ or kid/<public id>/<their kid>/ — or an object a row of theirs holds (a
-- merged account's kid under its former folder). Never null (a path of another shape has no owner).
create or replace function public.siosia_photo_upload_ok(p_path text, p_uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(p_uid is not null and siosia_member_ok(p_uid) and siosia_photo_folder(p_path) is not null and (
       (exists (select 1 from profiles p where p.user_id = p_uid and not p.deleted and p.public_id = siosia_photo_folder(p_path))
        and (p_path like 'profile/%'
             or exists (select 1 from kids k where k.id = siosia_photo_kid(p_path) and p_uid = any (siosia_household(k.owner_id)))
             -- 2.5 (FR-234): update/<my public id>/<an accepted or done appointment I am a party of>/
             -- (2.6, FR-255: or in the family of its client)
             or exists (select 1 from appointments a where a.id = siosia_photo_appt(p_path)
                         and (a.client_id = p_uid or a.provider_id = p_uid or siosia_same_family(p_uid, a.client_id))
                         and a.status in ('accepted', 'done'))))
    or exists (select 1 from profiles p where p.user_id = p_uid and not p.deleted and p.photo_path = p_path)
    or exists (select 1 from kids k where p_uid = any (siosia_household(k.owner_id)) and k.photo_path = p_path)
    or exists (select 1 from appointment_updates u where u.author = p_uid and u.photo_path = p_path)), false);
$$;

create or replace function public.siosia_photo_upload_ok(p_path text)
returns boolean language sql stable security definer set search_path = public as $$
  select siosia_photo_upload_ok(p_path, auth.uid()) and not siosia_anon_blocked(); -- 2.12 (V86)
$$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.9: the notifications bell (siosia-spec-v2.0.md "Amendment 2.9", SPEC.md V73).
-- ---------------------------------------------------------------------------------------------

-- FR-312: my notifications, newest first (the last 60 days, at most 50), and how many are unread.
-- The app words them as the push does (push-text) and opens what they are about (pushUrl).
create or replace function public.siosia_notifications()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object(
                         'id', n.id::text, 'kind', n.kind, 'params', n.params, 'rideId', n.ride_id,
                         'appointmentId', n.appointment_id, 'createdAt', siosia_ms(n.created_at),
                         'read', n.read_at is not null) order by n.id desc)
                       from (select * from notifications
                              where user_id = v_uid and created_at > now() - interval '60 days'
                              order by id desc limit 50) n), '[]'::jsonb),
    'unread', (select count(*) from notifications
                where user_id = v_uid and read_at is null and created_at > now() - interval '60 days')));
end $$;

-- FR-312: opening the bell marks everything read.
create or replace function public.siosia_read_notifications()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid();
begin
  if v_err is not null then return siosia_err(v_err); end if;
  update notifications set read_at = now() where user_id = v_uid and read_at is null;
  perform siosia_notify(v_uid);
  return siosia_ok('true'::jsonb);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 2.12 accounts (FR-326–FR-331): sign in with an email code or Google, one account per person on
-- every phone. An anonymous account a phone used before is merged into the signed-in one.
-- ---------------------------------------------------------------------------------------------

-- Who am I to Siosia (V81) — answered for every session, anonymous or merged-away included, so the
-- app can route it: sign in, the invite code, or the app. A member's phone is recorded as one of
-- its devices (the way it became a member: the invite code first, else its master link). With
-- membership_mode 'open' (FR-329) a signed-in account becomes a member here.
create or replace function public.siosia_whoami(p_device text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid(); v_anon boolean := coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false);
  v_blocked boolean := siosia_anon_blocked(); v_into text; v_into_name text; v_member boolean := false;
  v_room boolean := (select count(*) from memberships where user_id = auth.uid()) < 20;
begin
  if v_uid is null then return siosia_err('forbidden'); end if;
  if coalesce(char_length(p_device), 0) not between 1 and 80 then return siosia_err('bad_input'); end if;
  select coalesce(q.public_id, '?'), nullif(q.nickname, '') into v_into, v_into_name
    from profiles p left join profiles q on q.user_id = p.merged_into
   where p.user_id = v_uid and p.merged_into is not null;
  if v_into is null and not v_blocked then
    if not v_anon and not siosia_member_ok(v_uid) and v_room
       and (select membership_mode from app_config where id = 1) = 'open' then
      insert into memberships (user_id, device_id) values (v_uid, p_device) on conflict do nothing;
    end if;
    v_member := siosia_member_ok(v_uid);
    -- at most 20 phones recorded per person (a device id is the caller's to choose)
    if v_member and v_room then
      insert into memberships (user_id, device_id, via_master, sandbox)
      select v_uid, p_device,
             (select mb.via_master from memberships mb where mb.user_id = v_uid order by mb.via_master nulls first limit 1),
             siosia_sandbox(v_uid)
      on conflict (user_id, device_id) do nothing;
    end if;
  end if;
  return siosia_ok(jsonb_build_object(
    'member', v_member,
    'hasProfile', exists (select 1 from profiles where user_id = v_uid and not deleted),
    'anonymous', v_anon,
    'signInRequired', v_blocked,
    'mergedInto', v_into,
    -- 2.16 (FR-380, FAM-3): whose account this sign-in now leads to
    'mergedName', v_into_name,
    'publicId', (select public_id from profiles where user_id = v_uid and not deleted),
    'sandbox', siosia_sandbox(v_uid)));
end $$;

-- What stops merging p_from into p_into, checked before anything changes (V82): an error code or
-- null. Shared by siosia_merge_accounts and siosia_absorb_preview (so a preview never confirms what
-- the merge would refuse).
create or replace function public.siosia_merge_blocker(p_from uuid, p_into uuid, p_mode text)
returns text language plpgsql stable security definer set search_path = public as $$
declare f profiles; t profiles; v_ff uuid; v_tf uuid;
begin
  select * into f from profiles where user_id = p_from;
  if f.user_id is null or f.deleted then
    return case when f.merged_into is not null then 'already_merged' else 'bad_transfer' end;
  end if;
  if p_mode <> 'operator' and not siosia_member_ok(p_from) then return 'bad_transfer'; end if;
  select * into t from profiles where user_id = p_into;
  if t.merged_into is not null then return 'account_merged'; end if;
  -- V66: one realm per account. A fresh account (no membership) takes the realm of what it absorbs.
  if p_mode <> 'operator' and not siosia_same_realm(p_from, p_into)
     and exists (select 1 from memberships where user_id = p_into) then
    return 'other_realm';
  end if;
  if exists (select 1 from rides where status in ('requested','accepted','arrived','in_progress')
             and (rider_id in (p_from, p_into) or driver_id in (p_from, p_into))) then
    return 'active_ride';
  end if;
  select family_id into v_ff from family_members where user_id = p_from;
  select family_id into v_tf from family_members where user_id = p_into;
  if v_ff is not null and v_tf is not null and v_ff <> v_tf then return 'two_families'; end if;
  if t.user_id is not null and not t.deleted and f.master_id is not null and t.master_id is not null
     and f.master_id <> t.master_id then
    return 'two_masters';
  end if;
  if exists (select 1 from rides a join rides b on b.appointment_id = a.appointment_id and b.leg = a.leg
              where a.rider_id = p_from and b.rider_id = p_into and a.appointment_id is not null
                and a.status not in ('cancelled', 'expired') and b.status not in ('cancelled', 'expired')) then
    return 'merge_conflict';
  end if;
  return null;
end $$;

-- Merges account p_from into account p_into (FR-327, V82) — the person's other phone, or the
-- anonymous account a phone used before signing in. Internal: siosia_absorb (the phone hands its old
-- account over with a transfer code) and the operator's siosia_merge_into call it; never granted.
-- Modelled on siosia_redeem_transfer, but nothing of either account is thrown away:
--   * p_into without a profile (a fresh sign-in): p_from's whole profile row moves (public id,
--     photo folders, nickname, master profile, counters) — the "move" shape;
--   * p_into with a profile: it stays, takes what it lacks (photo, place, offers, master profile),
--     p_from's row is kept as a deleted one with merged_into set (frozen: account_merged) — "merge";
--   * kids, the bell, push subscriptions, memberships (all its phones) come along, never deleted;
--   * duplicates a unique index forbids are resolved (offers, ratings, chat presence, contracts);
--   * two different families, two different master profiles or a clashing ride leg stop it with an
--     error before anything changes (the operator decides).
-- p_mode 'absorb' (this phone's own old account) and 'manual' (another account's code, typed in
-- Profile) need p_from to be a member in p_into's realm (or p_into new, no membership yet); 'manual'
-- drops p_from's push subscriptions instead of moving them (its phones sign in again — a code must
-- never send this account's notifications to someone else's phone); 'operator' (siosia_merge_into)
-- skips the member and realm checks.
create or replace function public.siosia_merge_accounts(p_from uuid, p_into uuid, p_mode text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare f profiles; t profiles; v_move boolean; v_ff uuid; v_tf uuid; k contracts; v_into_public text; v_key text; v_err text;
begin
  if p_from is null or p_into is null or p_from = p_into then return siosia_err('bad_input'); end if;
  if p_mode is null or p_mode not in ('absorb', 'manual', 'operator') then return siosia_err('bad_input'); end if;
  if not exists (select 1 from auth.users where id = p_into) then return siosia_err('not_found'); end if;
  -- Both accounts, always in the same order (no deadlock with a concurrent move or merge).
  perform pg_advisory_xact_lock(hashtextextended(least(p_from, p_into)::text, 7));
  perform pg_advisory_xact_lock(hashtextextended(greatest(p_from, p_into)::text, 7));
  perform siosia_sweep();
  v_err := siosia_merge_blocker(p_from, p_into, p_mode);
  if v_err is not null then return siosia_err(v_err); end if;
  select * into f from profiles where user_id = p_from;
  select * into t from profiles where user_id = p_into;
  v_move := t.user_id is null or t.deleted;
  select family_id into v_ff from family_members where user_id = p_from;
  select family_id into v_tf from family_members where user_id = p_into;

  perform siosia_go_offline(p_from);
  perform siosia_go_offline(p_into);
  update rides set rider_id = p_into where rider_id = p_from;
  update rides set booked_by = p_into where booked_by = p_from; -- 2.21
  update rides set driver_id = p_into where driver_id = p_from;
  update rides set excluded = array_replace(excluded, p_from, p_into) where p_from = any (excluded);
  update appointments set client_id = p_into where client_id = p_from;
  update appointments set provider_id = p_into where provider_id = p_from;
  update appointments set tip_by = p_into where tip_by = p_from;
  update appointments set coming_by = p_into where coming_by = p_from; -- 2.20
  update appointment_series set client_id = p_into where client_id = p_from;
  update appointment_series set provider_id = p_into where provider_id = p_from;
  -- Both accounts may hold a card for the same ride, or have rated the same ride: keep p_into's.
  delete from offers o using offers n
   where o.driver_id = p_from and n.driver_id = p_into and n.ride_id = o.ride_id and n.round = o.round;
  update offers set driver_id = p_into where driver_id = p_from;
  delete from ratings g using ratings n where g.from_user = p_from and n.from_user = p_into and n.ride_id = g.ride_id;
  delete from ratings g using ratings n where g.from_user = p_from and n.from_user = p_into and n.appointment_id = g.appointment_id;
  update ratings set from_user = p_into where from_user = p_from;
  update ratings set to_user = p_into where to_user = p_from;
  -- Kids come along (both accounts' kids stay; photos follow their rows), and what each wrote.
  update kids set owner_id = p_into where owner_id = p_from;
  update kid_ratings set from_user = p_into where from_user = p_from;
  update messages set sender = p_into where sender = p_from;
  perform siosia_move_threads(p_from, p_into); -- 2.17 (V126): the General threads, duplicates joined
  update appointment_updates set author = p_into where author = p_from;
  -- 2.12.3: the reactions too; on an item both reacted to, p_into's stays.
  delete from reactions g using reactions n where g.user_id = p_from and n.user_id = p_into and n.message_id = g.message_id;
  delete from reactions g using reactions n where g.user_id = p_from and n.user_id = p_into and n.update_id = g.update_id;
  update reactions set user_id = p_into where user_id = p_from;
  -- The family seat moves (both in the same family: one seat stays) — never through leaving, which
  -- could end the family's contracts.
  if v_ff is not null then
    if v_tf is null then update family_members set user_id = p_into where user_id = p_from;
    else delete from family_members where user_id = p_from; end if;
  end if;
  delete from family_invites i
   where i.to_user = p_from and i.status = 'pending'
     and (i.family_id = (select family_id from family_members where user_id = p_into)
          or exists (select 1 from family_invites j where j.to_user = p_into and j.family_id = i.family_id and j.status = 'pending'));
  update family_invites set from_user = p_into where from_user = p_from;
  update family_invites set to_user = p_into where to_user = p_from;
  -- One active and one proposed contract per family and provider: p_from's duplicate yields (its
  -- appointments keep the rate they were priced at).
  for k in select c.* from contracts c
            where c.provider_id = p_from and c.status in ('active', 'proposed')
              and exists (select 1 from contracts d where d.provider_id = p_into and d.family_id = c.family_id and d.status = c.status) loop
    update contracts set status = case when k.status = 'active' then 'replaced' else 'withdrawn' end, ended_at = now()
     where id = k.id;
  end loop;
  update contracts set provider_id = p_into where provider_id = p_from;
  update contracts set proposed_by = p_into where proposed_by = p_from;
  update contracts set ended_by = p_into where ended_by = p_from;
  update contracts set applied_by = p_into where applied_by = p_from; -- 2.16
  update appointment_changes set proposed_by = p_into where proposed_by = p_from; -- 2.14
  update member_invites set from_user = p_into where from_user = p_from;
  update member_invites set used_by = p_into where used_by = p_from;
  update notifications set user_id = p_into where user_id = p_from;
  update settlements set by_user = p_into where by_user = p_from;
  update settlements set with_user = p_into where with_user = p_from;
  update settlements set comment_by = p_into where comment_by = p_from;
  delete from chat_presence o using chat_presence n where o.user_id = p_from and n.user_id = p_into and n.room = o.room;
  update chat_presence set user_id = p_into where user_id = p_from;
  -- Every phone keeps getting notifications, now for the one account — except after a typed code
  -- ('manual'): that account's phones sign in again before they hear anything of this one.
  if p_mode = 'manual' then
    delete from push_outbox where user_id = p_from;
    delete from push_subscriptions where user_id = p_from;
  else
    update push_outbox set user_id = p_into where user_id = p_from;
    update push_subscriptions set user_id = p_into where user_id = p_from;
  end if;
  -- The profile.
  if v_move then
    delete from profiles where user_id = p_into; -- a deleted leftover of p_into, if any
    update profiles set user_id = p_into where user_id = p_from;
    -- The old account keeps a merged-away row (a new public id), so a phone still holding its
    -- session is sent to sign in rather than to the invite code.
    insert into profiles (user_id, nickname, deleted, merged_into, offers) values (p_from, 'Merged', true, p_into, '{}');
  else
    update profiles x set photo_path = coalesce(x.photo_path, f.photo_path),
                          home = coalesce(x.home, f.home),
                          offers = case when coalesce(cardinality(x.offers), 0) = 0 then f.offers else x.offers end,
                          master_id = coalesce(x.master_id, f.master_id),
                          nickname = case when x.master_id is null and f.master_id is not null then f.nickname else x.nickname end,
                          created_at = least(x.created_at, f.created_at),
                          rider_cancels = x.rider_cancels + f.rider_cancels,
                          driver_cancels = x.driver_cancels + f.driver_cancels,
                          late_cancels = x.late_cancels + f.late_cancels
     where x.user_id = p_into;
    if f.photo_path is not null and f.photo_path is distinct from (select photo_path from profiles where user_id = p_into) then
      perform siosia_drop_photo_object(f.photo_path);
    end if;
    update profiles set deleted = true, merged_into = p_into, master_id = null, photo_path = null, offers = '{}', home = null
     where user_id = p_from;
  end if;
  -- Accounts merged into p_from earlier now point at p_into.
  update profiles set merged_into = p_into where merged_into = p_from;
  -- 2.11 sides: a person's side is "p:" + their master profile, else the user. Every key that stood
  -- for either account becomes the survivor's side (its master profile may come from p_from).
  v_key := 'p:' || coalesce((select master_id from profiles where user_id = p_into and not deleted), p_into::text);
  update settlements set from_party = v_key where from_party in ('p:' || p_from::text, 'p:' || p_into::text) and from_party <> v_key;
  update settlements set to_party = v_key where to_party in ('p:' || p_from::text, 'p:' || p_into::text) and to_party <> v_key;
  -- 2.16 (FR-374, PAY-8): p_into took p_from's family seat — the person's history goes with the side
  perform siosia_follow_side(v_key, p_into);
  if exists (select 1 from vehicles where user_id = p_from) then
    if exists (select 1 from vehicles where user_id = p_into) then delete from vehicles where user_id = p_from;
    else update vehicles set user_id = p_into where user_id = p_from; end if;
  end if;
  delete from driver_status where user_id = p_from;
  -- Every phone of p_from becomes a phone of p_into, the way it was a member (V66: realm kept).
  insert into memberships (user_id, device_id, via_master, sandbox, accepted_at)
  select p_into, device_id, via_master, sandbox, accepted_at from memberships where user_id = p_from
   order by via_master nulls first, accepted_at desc
   limit greatest(1, 20 - (select count(*) from memberships where user_id = p_into))
  on conflict (user_id, device_id) do update
    set sandbox = memberships.sandbox or excluded.sandbox,
        via_master = case when memberships.via_master is null then null else excluded.via_master end;
  delete from memberships where user_id = p_from;
  delete from account_transfers where user_id = p_from;
  -- Storage keeps the uploader per object; no Siosia rule reads it, but it should name a live user.
  if exists (select 1 from information_schema.columns where table_schema = 'storage' and table_name = 'objects' and column_name = 'owner') then
    execute 'update storage.objects set owner = $1 where owner = $2' using p_into, p_from;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'storage' and table_name = 'objects' and column_name = 'owner_id') then
    execute 'update storage.objects set owner_id = $1 where owner_id = $2' using p_into::text, p_from::text;
  end if;
  perform siosia_notify(p_from);
  perform siosia_notify(p_into);
  select public_id into v_into_public from profiles where user_id = p_into;
  return siosia_ok(jsonb_build_object('shape', case when v_move then 'move' else 'merge' end,
                                      'from', f.public_id, 'into', v_into_public));
end $$;

-- The phone signed in (FR-327): the anonymous account it used before handed itself over with a
-- transfer code (siosia_create_transfer, parked by the app before signing in) and is merged into the
-- signed-in account here. Wrong codes count as failed invite attempts, like siosia_redeem_transfer.
-- p_same_phone = true: this phone's own old account (parked before signing in); false: a code
-- from another account typed in Profile → "Merge another account here" (its push does not follow).
drop function if exists public.siosia_absorb(text, text);
create or replace function public.siosia_absorb(p_code text, p_device text, p_same_phone boolean default true)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_uid uuid := auth.uid(); t account_transfers; v_hash text; v_res jsonb;
begin
  if v_uid is null then return siosia_err('forbidden'); end if;
  -- Only a signed-in account takes another one in (an anonymous one moves with a move code).
  if coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then return siosia_err('sign_in_required'); end if;
  if siosia_merged_away(v_uid) then return siosia_err('account_merged'); end if;
  if coalesce(char_length(p_device), 0) not between 1 and 80 then return siosia_err('bad_input'); end if;
  if (select count(*) from invite_failures where user_id = v_uid and at > now() - interval '1 hour') >= 10 then
    return siosia_err('rate_limited');
  end if;
  v_hash := encode(digest(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'sha256'), 'hex');
  select * into t from account_transfers where code_hash = v_hash and expires_at > now();
  if t.user_id is null then
    insert into invite_failures (user_id) values (v_uid);
    return siosia_err('bad_transfer');
  end if;
  if t.user_id = v_uid then
    delete from account_transfers where code_hash = v_hash;
    return siosia_ok(siosia_profile_json(v_uid));
  end if;
  v_res := siosia_merge_accounts(t.user_id, v_uid, case when coalesce(p_same_phone, true) then 'absorb' else 'manual' end);
  if v_res ? 'error' then return v_res; end if;
  -- Under the merge's locks: a second tap that waited finds the code gone (merge removed it).
  delete from account_transfers where code_hash = v_hash;
  insert into memberships (user_id, device_id, via_master, sandbox)
  select v_uid, p_device,
         (select mb.via_master from memberships mb where mb.user_id = v_uid order by mb.via_master nulls first limit 1),
         siosia_sandbox(v_uid)
   where siosia_member_ok(v_uid) and (select count(*) from memberships where user_id = v_uid) < 20
  on conflict (user_id, device_id) do nothing;
  return siosia_ok(siosia_profile_json(v_uid) || jsonb_build_object('merge', v_res -> 'ok'));
end $$;

-- Before "Merge another account here" joins anything: whose account the code is (the person
-- confirms by name). Does not spend the code; wrong codes count as failed attempts.
create or replace function public.siosia_absorb_preview(p_code text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_uid uuid := auth.uid(); t account_transfers; p profiles; v_err text;
begin
  if v_uid is null then return siosia_err('forbidden'); end if;
  if coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then return siosia_err('sign_in_required'); end if;
  if siosia_merged_away(v_uid) then return siosia_err('account_merged'); end if;
  if (select count(*) from invite_failures where user_id = v_uid and at > now() - interval '1 hour') >= 10 then
    return siosia_err('rate_limited');
  end if;
  select * into t from account_transfers
   where code_hash = encode(digest(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'sha256'), 'hex')
     and expires_at > now();
  select * into p from profiles where user_id = t.user_id and not deleted;
  if p.user_id is null then
    insert into invite_failures (user_id) values (v_uid);
    return siosia_err('bad_transfer');
  end if;
  if p.user_id = v_uid then return siosia_err('bad_input'); end if;
  v_err := siosia_merge_blocker(p.user_id, v_uid, 'manual');
  if v_err is not null then return siosia_err(v_err); end if;
  return siosia_ok(jsonb_build_object('nickname', p.nickname, 'publicId', p.public_id,
    'family', exists (select 1 from family_members where user_id = p.user_id), 'master', p.master_id is not null));
end $$;

-- Operator only (SQL editor), 2.12 (FR-327): merges a phone's account the person no longer has in
-- hand (a lost phone, an old Safari tab) into their account, both named by public id.
create or replace function public.siosia_merge_into(p_from_public text, p_into_public text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_from uuid; v_into uuid;
begin
  select user_id into v_from from profiles where public_id = p_from_public and not deleted;
  if v_from is null then raise exception 'No live profile with public id %', p_from_public; end if;
  select user_id into v_into from profiles where public_id = p_into_public and not deleted;
  if v_into is null then raise exception 'No live profile with public id %', p_into_public; end if;
  return siosia_merge_accounts(v_from, v_into, 'operator');
end $$;

-- ---------------------------------------------------------------------------------------------
-- Siosia 2.14: proposing a change — move, extend, shorten (siosia-spec-v2.0.md "Amendment 2.14",
-- SPEC.md V90–V95). Twin of the Engine's proposeChange / answerChange / withdrawChange.
-- ---------------------------------------------------------------------------------------------

-- 2.14 (FR-338, V94): what a change notification names — the appointment as the change makes it
-- ({at}, {end}, {place}), as it was ({fromAt}, {fromEnd}, {fromPlace} when the place moves), the
-- kind, who did it, the note and (a length) the minutes.
create or replace function public.siosia_change_params(a public.appointments, ch public.appointment_changes, p_who uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select siosia_appt_params(a) || jsonb_build_object(
      'at', ch.starts_at,
      'end', ch.starts_at + make_interval(mins => case when ch.kind = 'length' then ch.minutes else ch.duration_min end),
      'place', coalesce(ch.place ->> 'label', ''),
      'fromAt', a.starts_at,
      'fromEnd', a.starts_at + make_interval(mins => case when a.status = 'done' then coalesce(a.actual_min, a.duration_min)
                                                          else a.duration_min end),
      'change', ch.kind, 'who', siosia_nick(p_who))
    || case when ch.kind = 'move' and ch.place is distinct from siosia_appt_place(a)
            then jsonb_build_object('fromPlace', coalesce(a.place_label, '')) else '{}'::jsonb end
    || case when ch.note <> '' then jsonb_build_object('text', ch.note) else '{}'::jsonb end
    || case when ch.kind = 'length' then jsonb_build_object('minutes', ch.minutes) else '{}'::jsonb end;
$$;

-- 2.14 (FR-334/335, V90): a change checked against now — its window, the request rules (lead and
-- horizon, the entry's length, its place, V33), the note, the proposer's pickups (their own live
-- rides only) and that something changes. Null = fine, else the error code. Run when proposing
-- and again when accepting (V91).
create or replace function public.siosia_change_check(a public.appointments, ch public.appointment_changes)
returns text language plpgsql stable security definer set search_path = public as $$
declare c app_config; e jsonb; d jsonb; p jsonb; v_leg text; v_legs text[] := '{}'; v_end timestamptz;
begin
  select * into c from app_config where id = 1;
  -- 2.18 (FR-400, PAY-6): "it did not take place" — from its start (under way, or over and done) until
  -- 30 days after its end; a note only.
  if ch.kind = 'not_held' then
    if a.status = 'done' then
      if now() > coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)) + interval '30 days' then
        return 'window_closed';
      end if;
    elsif a.status <> 'accepted' or now() < a.starts_at then
      return 'illegal_transition';
    end if;
    if char_length(coalesce(ch.note, '')) > 200 then return 'bad_input'; end if;
    return null;
  end if;
  if ch.kind = 'move' then
    -- 2.14.1 (FR-342, V96): an accepted one at any time, a done one until 30 days after its end.
    if a.status = 'done' then
      if now() > coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)) + interval '30 days' then
        return 'window_closed';
      end if;
    elsif a.status <> 'accepted' then
      return 'illegal_transition';
    end if;
    e := siosia_service(a.service_id);
    d := e -> 'duration';
    if jsonb_typeof(d) is distinct from 'object' then return 'bad_service'; end if;
    -- the start within [now − 30 d, now + maxDays]; one still ahead keeps the booking lead; 2.18
    -- (FR-405, APT-7): a start left as it is skips the horizon (a place change of a date 6 weeks out)
    if ch.starts_at is null or ch.starts_at < now() - interval '30 days'
       or (ch.starts_at <> a.starts_at and ch.starts_at > now() + make_interval(days => c.booking_max_days))
       or (ch.starts_at > now() and ch.starts_at < now() + make_interval(mins => c.booking_min_lead_min)) then
      return 'bad_time';
    end if;
    -- 2.18 (FR-405, APT-8): the current length is always allowed (after a live +15 min change)
    if ch.duration_min is null
       or (ch.duration_min <> a.duration_min
           and (ch.duration_min < (d ->> 'min')::int or ch.duration_min > (d ->> 'max')::int
                or (ch.duration_min - (d ->> 'min')::int) % (d ->> 'step')::int <> 0)) then
      return 'bad_duration';
    end if;
    -- a done one stays in the past (its new end ≤ now)
    if a.status = 'done' and ch.starts_at + make_interval(mins => ch.duration_min) > now() then return 'bad_time'; end if;
    if (ch.place is null and coalesce((e ->> 'needsPlace')::boolean, true))
       or (ch.place is not null and (not siosia_valid_place(ch.place) or ch.place -> 'lat' is null)) then
      return 'bad_input';
    end if;
    if char_length(coalesce(ch.note, '')) > 200 then return 'bad_input'; end if;
    -- A new pickup only for a live ride of mine on that leg (FR-334): someone else's → forbidden.
    -- 2.14.2 (FR-346): a ride being driven is live too (at accepting it is left as booked: underway).
    for p in select value from jsonb_array_elements(coalesce(ch.pickups, '[]'::jsonb)) loop
      v_leg := case when jsonb_typeof(p) = 'object' then p ->> 'leg' end;
      if v_leg is null or v_leg not in ('there', 'back') then return 'bad_leg'; end if;
      -- When proposing (no lapse moment yet) only. At accepting, a ride of mine dispatched, driven,
      -- expired or cancelled since then (or the appointment done meanwhile) is never a refusal: the
      -- pickup applies to a live ride of mine booked ahead only, otherwise it is left as it is.
      if ch.expires_at is null then
        -- 2.14.1 (FR-342): a done appointment's move touches no rides, so no pickups for it
        if a.status = 'done' then return 'bad_leg'; end if;
        if not exists (select 1 from rides r where r.appointment_id = a.id and r.leg = v_leg and r.rider_id = ch.proposed_by
                         and r.status in ('scheduled', 'requested', 'accepted', 'arrived', 'in_progress')) then
          return case when exists (select 1 from rides r where r.appointment_id = a.id and r.leg = v_leg
                                     and r.status in ('scheduled', 'requested', 'accepted', 'arrived', 'in_progress'))
                      then 'forbidden' else 'bad_leg' end;
        end if;
        -- 2.14.2 (FR-346, V97): a new pickup only for a ride of mine still booked ahead
        if not exists (select 1 from rides r where r.appointment_id = a.id and r.leg = v_leg
                         and r.rider_id = ch.proposed_by and r.status = 'scheduled') then
          return 'ride_started';
        end if;
      end if;
      if v_leg = any (v_legs) or jsonb_typeof(p -> 'pickup') is distinct from 'object' or not siosia_valid_place(p -> 'pickup')
         or jsonb_typeof(p -> 'estKm') is distinct from 'number' or jsonb_typeof(p -> 'estMin') is distinct from 'number'
         -- in numeric, as a template: no number however huge or tiny fails a cast; 3 decimals kept
         or round((p ->> 'estKm')::numeric, 3) <= 0 or (p ->> 'estKm')::numeric > 100000
         or (p ->> 'estMin')::numeric < 0 or (p ->> 'estMin')::numeric > 1440 then
        return 'bad_input';
      end if;
      v_legs := v_legs || v_leg;
    end loop;
    if ch.starts_at = a.starts_at and ch.duration_min = a.duration_min and cardinality(v_legs) = 0
       and (case when ch.place is null then null else siosia_clean_place(ch.place) end) is not distinct from siosia_appt_place(a) then
      return 'no_change';
    end if;
  else
    -- FR-335: under way (start ≤ now < end) or done, within 24 h of its end.
    v_end := a.starts_at + make_interval(mins => a.duration_min);
    if a.status = 'done' then
      -- at accepting, the stored lapse moment bounds it (a length proposed live: 24 h after the later end)
      if now() > coalesce(ch.expires_at, siosia_appt_window_from(a) + interval '24 hours') then return 'window_closed'; end if;
    elsif not (a.status = 'accepted' and a.starts_at <= now() and now() < v_end) then
      return 'illegal_transition';
    end if;
    if ch.minutes is null or ch.minutes not between 15 and 1440 or ch.minutes % 15 <> 0 then return 'bad_duration'; end if;
    if char_length(coalesce(ch.note, '')) > 200 then return 'bad_input'; end if;
    if ch.minutes = (case when a.status = 'done' then coalesce(a.actual_min, a.duration_min) else a.duration_min end) then
      return 'no_change';
    end if;
  end if;
  return null;
end $$;

-- 2.14 (FR-337, V92): what each attached ride does if the change is accepted now — one list for
-- the preview and for the acceptance: [{rideId, leg, rider, driver, status, from, to, effect
-- move|cancel|keep|underway, moved (places), pickup, dropoff, estKm, estMin, fare, fareIsEstimate}].
-- A there ride moves by the start's shift, a back ride by the end's (never before the new start);
-- the proposer's pickup applies to their ride; with the place moved, a ride at the old place (≤ 150 m:
-- there dropoff, back pickup) follows it. 2.14.2 (FR-346, V97): a ride already dispatched or being
-- driven that would change → underway: left as booked (not moved, not cancelled, its driver not told),
-- never a refusal. One that would start within the booking lead → cancel. Changed places → distance
-- and fare by the booking rules. p_strict = false (the view): never an error, a ride whose new places
-- would not pass shows as kept.
create or replace function public.siosia_change_effects(a public.appointments, ch public.appointment_changes, p_strict boolean)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  c app_config; r rides; v_out jsonb := '[]'::jsonb; v_ns timestamptz; v_ne timestamptz; v_ds interval; v_de interval;
  v_follow boolean; v_t timestamptz; v_pick jsonb; v_pu jsonb; v_do jsonb; v_opu jsonb; v_odo jsonb; v_moved boolean;
  v_effect text; v_km float8; v_min float8; v_ratio float8; v_est boolean; v_fixed numeric; v_fare numeric;
  v_ekm numeric; v_emin int; v_code text; v_zero boolean;
begin
  -- A done appointment's change (a new length, 2.14.1 a move) touches no ride; 2.18 (FR-400): nor
  -- does "it did not take place" — its rides stay exactly as they are.
  if a.status = 'done' or ch.kind = 'not_held' then return v_out; end if;
  select * into c from app_config where id = 1;
  if ch.kind = 'move' then
    v_ns := ch.starts_at; v_ne := ch.starts_at + make_interval(mins => ch.duration_min);
  else
    v_ns := a.starts_at; v_ne := a.starts_at + make_interval(mins => ch.minutes);
  end if;
  v_ds := v_ns - a.starts_at;
  v_de := v_ne - (a.starts_at + make_interval(mins => a.duration_min));
  v_follow := ch.kind = 'move' and a.place_lat is not null and ch.place is not null
              and ch.place is distinct from siosia_appt_place(a);
  for r in select * from rides x where x.appointment_id = a.id and x.status in ('scheduled', 'requested', 'accepted', 'arrived', 'in_progress')
            order by x.scheduled_for, x.leg loop
    v_t := case when r.leg = 'there' then r.scheduled_for + v_ds else greatest(v_ns, r.scheduled_for + v_de) end;
    v_opu := jsonb_build_object('lat', r.pickup_lat, 'lng', r.pickup_lng, 'label', r.pickup_label);
    v_odo := jsonb_build_object('lat', r.dropoff_lat, 'lng', r.dropoff_lng, 'label', r.dropoff_label);
    v_pu := v_opu; v_do := v_odo; v_pick := null;
    if ch.kind = 'move' and r.rider_id = ch.proposed_by then
      select value into v_pick from jsonb_array_elements(ch.pickups) where value ->> 'leg' = r.leg limit 1;
    end if;
    -- the two rules are independent (FR-337): a new pickup of a there ride still takes it to the new place
    if v_pick is not null then v_pu := siosia_clean_place(v_pick -> 'pickup'); end if;
    if v_follow then
      if r.leg = 'there' and siosia_km(r.dropoff_lat, r.dropoff_lng, a.place_lat, a.place_lng) <= 0.15 then
        v_do := ch.place;
      elsif r.leg = 'back' and v_pick is null and siosia_km(r.pickup_lat, r.pickup_lng, a.place_lat, a.place_lng) <= 0.15 then
        v_pu := ch.place;
      end if;
    end if;
    v_moved := v_pu <> v_opu or v_do <> v_odo;
    v_ekm := r.est_km; v_emin := r.est_min; v_fare := r.fare; v_est := r.fare_is_estimate; v_zero := false;
    if v_t = r.scheduled_for and not v_moved then
      v_effect := 'keep';
    elsif r.status <> 'scheduled' then
      -- 2.14.2 (FR-346, V97): already on its way — stays as booked, a warning; the change goes through
      v_effect := 'underway'; v_t := r.scheduled_for; v_pu := v_opu; v_do := v_odo; v_moved := false;
    elsif v_t < now() + make_interval(mins => c.booking_min_lead_min) then
      v_effect := 'cancel';
    elsif v_moved and round(siosia_km((v_pu ->> 'lat')::float8, (v_pu ->> 'lng')::float8,
                                      (v_do ->> 'lat')::float8, (v_do ->> 'lng')::float8)::numeric, 1) <= 0 then
      -- 2.18 (FR-408, APT-11): the new place is where the ride starts (or ends) — a 0 km trip is no
      -- ride: cancelled with a notice, never kept as booked
      v_effect := 'cancel'; v_zero := true;
    else
      v_effect := 'move';
      if v_moved then
        if v_pick is not null then
          -- the phone's route, never shorter than the straight line
          v_km := greatest((v_pick ->> 'estKm')::float8,
                           siosia_km((v_pu ->> 'lat')::float8, (v_pu ->> 'lng')::float8, (v_do ->> 'lat')::float8, (v_do ->> 'lng')::float8));
          v_min := greatest(1, (v_pick ->> 'estMin')::float8);
          v_est := coalesce(v_pick -> 'fareIsEstimate' = 'true'::jsonb, false);
        else
          -- the place followed: the old route's ratio to the straight line (1–3), an estimate
          v_ratio := least(3, greatest(1, r.est_km::float8
                                          / greatest(siosia_km(r.pickup_lat, r.pickup_lng, r.dropoff_lat, r.dropoff_lng), 0.1)));
          v_km := siosia_km((v_pu ->> 'lat')::float8, (v_pu ->> 'lng')::float8, (v_do ->> 'lat')::float8, (v_do ->> 'lng')::float8)
                  * v_ratio;
          v_min := greatest(1, round((r.est_min * v_km / greatest(r.est_km::float8, 0.1))::numeric));
          v_est := true;
        end if;
        v_code := case when c.service_lat is not null and c.service_lng is not null and c.service_radius_km is not null
                         and siosia_km(c.service_lat, c.service_lng, (v_pu ->> 'lat')::float8, (v_pu ->> 'lng')::float8) > c.service_radius_km
                         then 'outside_area' when v_km > c.max_trip_km then 'too_far' end;
        if v_code is not null and p_strict then return siosia_err(v_code); end if;
      end if;
    end if;
    if v_code is not null then
      -- the view: a ride the new places would not pass shows as kept (as the Engine's best effort)
      v_effect := 'keep'; v_t := r.scheduled_for; v_pu := v_opu; v_do := v_odo; v_moved := false;
      v_code := null;
    elsif v_effect = 'move' and v_moved then
      v_fixed := case when (siosia_master_of(r.rider_id)).role = 'rider' then (siosia_master_of(r.rider_id)).fixed_fare end;
      v_fare := coalesce(v_fixed, siosia_fare(v_km::numeric, v_min::numeric));
      v_est := v_fixed is null and v_est;
      v_ekm := round(v_km::numeric, 1); v_emin := round(v_min::numeric)::int;
    end if;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'rideId', r.id, 'leg', r.leg, 'rider', r.rider_id, 'driver', r.driver_id, 'status', r.status,
      'from', r.scheduled_for, 'to', case when v_effect = 'cancel' then null else v_t end,
      'effect', v_effect, 'moved', v_moved, 'zero', v_zero, 'pickup', v_pu, 'dropoff', v_do,
      'estKm', v_ekm, 'estMin', v_emin, 'fare', v_fare, 'fareIsEstimate', v_est));
  end loop;
  return v_out;
end $$;

-- 2.14 (FR-337, V92): the rides follow an accepted change (the appointment already updated): too
-- soon → cancelled (appointment_changed; its driver hears booking_cancelled); moved → new time (and
-- dispatch time), places, estimate and fare. First all of them, then each driver: kept when the
-- final times fit their other bookings (the claim rule) and their other accepted appointments
-- (booking_moved); otherwise the ride is offered again (booking_moved dropped to them, booking_new
-- to every driver). A driver on both legs is judged at both new times (twin of applyRideEffects).
-- 2.14.2 (FR-346, V97): an underway ride (like a kept one) is left exactly as booked, its driver not told.
create or replace function public.siosia_change_apply_rides(a public.appointments, p_effects jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare e jsonb; r rides; v_t timestamptz; v_driver uuid;
begin
  for e in select value from jsonb_array_elements(p_effects) loop
    continue when e ->> 'effect' not in ('move', 'cancel');
    select * into r from rides where id = (e ->> 'rideId')::uuid and status = 'scheduled' for update;
    continue when r.id is null;
    if e ->> 'effect' = 'cancel' then
      if r.driver_id is not null then
        perform siosia_push(r.driver_id, 'booking_cancelled', r.id,
                            jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'reason', 'appointment_changed'));
      end if;
      -- 2.18 (FR-402, APT-3): its passenger is told too (a push and the bell) — too little time left,
      -- or (FR-408) no trip left at all
      perform siosia_push(r.rider_id, 'ride_cancelled', r.id,
                          jsonb_build_object('at', r.scheduled_for, 'pickup', r.pickup_label, 'dropoff', r.dropoff_label,
                                             'rider', siosia_nick(r.rider_id), 'driver', siosia_nick(r.driver_id), 'by', 'system',
                                             'reason', case when coalesce((e ->> 'zero')::boolean, false) then 'same_place'
                                                            else 'appointment_changed' end));
      perform siosia_end_ride(r.id, 'cancelled', 'system', 'appointment_changed', array['scheduled']);
      continue;
    end if;
    v_t := (e ->> 'to')::timestamptz;
    update rides set scheduled_for = v_t, dispatch_started_at = v_t,
                     pickup_lat = (e -> 'pickup' ->> 'lat')::float8, pickup_lng = (e -> 'pickup' ->> 'lng')::float8,
                     pickup_label = e -> 'pickup' ->> 'label',
                     dropoff_lat = (e -> 'dropoff' ->> 'lat')::float8, dropoff_lng = (e -> 'dropoff' ->> 'lng')::float8,
                     dropoff_label = e -> 'dropoff' ->> 'label',
                     est_km = (e ->> 'estKm')::numeric, est_min = (e ->> 'estMin')::int,
                     fare = (e ->> 'fare')::numeric, fare_is_estimate = (e ->> 'fareIsEstimate')::boolean
     where id = r.id and status = 'scheduled';
  end loop;
  for e in select value from jsonb_array_elements(p_effects) loop
    continue when e ->> 'effect' <> 'move';
    select * into r from rides where id = (e ->> 'rideId')::uuid and status = 'scheduled' and driver_id is not null;
    continue when r.id is null;
    if not exists (select 1 from rides x where x.status = 'scheduled' and x.driver_id = r.driver_id and x.id <> r.id
                     and abs(extract(epoch from x.scheduled_for - r.scheduled_for)) < (greatest(x.est_min, r.est_min) + 30) * 60)
       and not exists (select 1 from appointments y where y.provider_id = r.driver_id and y.status = 'accepted'
                         and y.id is distinct from r.appointment_id
                         and y.starts_at < r.scheduled_for + make_interval(mins => greatest(r.est_min, 1))
                         and r.scheduled_for < y.starts_at + make_interval(mins => y.duration_min)) then
      perform siosia_push(r.driver_id, 'booking_moved', r.id,
                          jsonb_build_object('at', r.scheduled_for, 'fromAt', (e ->> 'from')::timestamptz,
                                             'pickup', r.pickup_label, 'dropped', false));
    else
      v_driver := r.driver_id;
      update rides set driver_id = null where id = r.id returning * into r;
      perform siosia_push(v_driver, 'booking_moved', r.id,
                          jsonb_build_object('at', r.scheduled_for, 'fromAt', (e ->> 'from')::timestamptz,
                                             'pickup', r.pickup_label, 'dropped', true));
      perform siosia_announce_booking(r);
    end if;
  end loop;
end $$;

-- 2.14 (FR-334–336, V90): either party proposes a change of their appointment — kind move (start,
-- durationMin, place: the appointment's when left out; pickups for my own rides; note) or length
-- (minutes). Mine pending → replaced; the other party's pending → declined (they are told).
create or replace function public.siosia_propose_change(p_id uuid, p_input jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; ch appointment_changes; o appointment_changes;
  v_sid uuid; v_in jsonb := coalesce(p_input, '{}'::jsonb); v_code text; v_eff jsonb; v_t text; v_side text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  -- Locks in the order of siosia_cancel_appointment: the series row first, then the occurrence.
  -- 2.20 (FR-412, V148): a party, or someone in the family of one (their side)
  select series_id into v_sid from appointments x where x.id = p_id and siosia_appt_side(x, v_uid) is not null;
  if v_sid is not null then perform 1 from appointment_series where id = v_sid for update; end if;
  select * into a from appointments where id = p_id for update;
  v_side := case when a.id is null then null else siosia_appt_side(a, v_uid) end;
  if v_side is null then return siosia_err('not_found'); end if;
  if jsonb_typeof(v_in) <> 'object' or coalesce(v_in ->> 'kind', '') not in ('move', 'length', 'not_held') then
    return siosia_err('bad_input');
  end if;
  ch.id := gen_random_uuid(); ch.appointment_id := a.id; ch.proposed_by := v_uid; ch.kind := v_in ->> 'kind';
  ch.status := 'proposed'; ch.created_at := now(); ch.pickups := '[]'::jsonb;
  if jsonb_typeof(v_in -> 'note') = 'string' then ch.note := btrim(v_in ->> 'note', E' \t\n\r\f' || chr(11));
  elsif coalesce(jsonb_typeof(v_in -> 'note'), 'null') = 'null' then ch.note := '';
  else return siosia_err('bad_input'); end if;
  if ch.kind = 'move' then
    -- the start: ms or an ISO timestamp; left out = as it is
    v_t := jsonb_typeof(v_in -> 'startsAt');
    begin
      ch.starts_at := case when v_t = 'number' then to_timestamp((v_in ->> 'startsAt')::float8 / 1000)
                           when v_t = 'string' then (v_in ->> 'startsAt')::timestamptz
                           when coalesce(v_t, 'null') = 'null' then a.starts_at end;
    exception when others then return siosia_err('bad_time');
    end;
    if ch.starts_at is null then return siosia_err('bad_time'); end if;
    v_t := jsonb_typeof(v_in -> 'durationMin');
    if v_t = 'number' then
      if (v_in ->> 'durationMin')::numeric <> trunc((v_in ->> 'durationMin')::numeric)
         or abs((v_in ->> 'durationMin')::numeric) > 100000 then
        return siosia_err('bad_duration');
      end if;
      ch.duration_min := (v_in ->> 'durationMin')::int;
    elsif coalesce(v_t, 'null') = 'null' then ch.duration_min := a.duration_min;
    else return siosia_err('bad_duration'); end if;
    ch.place := case when not (v_in ? 'place') then siosia_appt_place(a)
                     when jsonb_typeof(v_in -> 'place') = 'null' then null else v_in -> 'place' end;
    v_t := jsonb_typeof(v_in -> 'pickups');
    if v_t = 'array' then ch.pickups := v_in -> 'pickups';
    elsif coalesce(v_t, 'null') <> 'null' then return siosia_err('bad_input'); end if;
  elsif ch.kind = 'not_held' then
    -- 2.18 (FR-400): stored as the appointment is (a note only)
    ch.starts_at := a.starts_at;
    ch.duration_min := a.duration_min;
    ch.place := siosia_appt_place(a);
  else
    v_t := jsonb_typeof(v_in -> 'minutes');
    if v_t = 'number' and (v_in ->> 'minutes')::numeric = trunc((v_in ->> 'minutes')::numeric)
       and abs((v_in ->> 'minutes')::numeric) <= 100000 then
      ch.minutes := (v_in ->> 'minutes')::int;
    end if;
    ch.starts_at := a.starts_at;
    ch.duration_min := case when a.status = 'done' then a.duration_min else ch.minutes end;
    ch.place := siosia_appt_place(a);
  end if;
  v_code := siosia_change_check(a, ch);
  if v_code is not null then return siosia_err(v_code); end if;
  -- Stored as cleaned (V33): {lat, lng, label}; each pickup with its numbers.
  if ch.kind = 'not_held' then
    -- 2.18 (FR-400): 7 days, never past the 30 days after the end it may be agreed in
    ch.expires_at := least(ch.created_at + interval '7 days',
                           coalesce(a.ended_at, a.starts_at + make_interval(mins => a.duration_min)) + interval '30 days');
  elsif ch.kind = 'move' then
    ch.place := case when ch.place is null then null else siosia_clean_place(ch.place) end;
    ch.pickups := coalesce((select jsonb_agg(jsonb_build_object(
                     'leg', p ->> 'leg', 'pickup', siosia_clean_place(p -> 'pickup'),
                     'estKm', round((p ->> 'estKm')::numeric, 3)::float8, 'estMin', round((p ->> 'estMin')::numeric, 3)::float8,
                     'fareIsEstimate', coalesce(p -> 'fareIsEstimate' = 'true'::jsonb, false)))
                     from jsonb_array_elements(ch.pickups) p), '[]'::jsonb);
    -- when it could no longer be accepted: the current start, or the booking lead before the new one;
    -- 2.14.1 (FR-344): a move into the past (new start ≤ now + lead) 7 days after it was proposed
    -- (one ahead: the current start only while that is still ahead)
    ch.expires_at := case when ch.starts_at <= now() + make_interval(mins => (select booking_min_lead_min from app_config where id = 1))
                          then ch.created_at + interval '7 days'
                          when a.starts_at > now()
                          then least(a.starts_at, ch.starts_at - make_interval(mins => (select booking_min_lead_min from app_config where id = 1)))
                          -- 2.18 (FR-401, APT-2): proposed while it runs — at the booked end at the latest
                          else least(a.starts_at + make_interval(mins => a.duration_min),
                                     ch.starts_at - make_interval(mins => (select booking_min_lead_min from app_config where id = 1))) end;
  elsif a.status = 'done' then
    ch.expires_at := siosia_appt_window_from(a) + interval '24 hours';
  else
    ch.expires_at := greatest(a.starts_at + make_interval(mins => a.duration_min),
                              a.starts_at + make_interval(mins => ch.minutes)) + interval '24 hours';
  end if;
  v_eff := siosia_change_effects(a, ch, true);
  if jsonb_typeof(v_eff) = 'object' then return v_eff; end if;
  -- FR-336: one pending per appointment — mine is replaced, theirs declined by this counter-proposal.
  select * into o from appointment_changes where appointment_id = a.id and status = 'proposed' for update;
  -- 2.20: one of my side's (mine, or my family's) is replaced; the other side's is declined.
  if o.id is not null then
    update appointment_changes set status = case when siosia_appt_side(a, o.proposed_by) is not distinct from v_side
                                                 then 'replaced' else 'declined' end,
                                   answered_at = now()
     where id = o.id;
    if siosia_appt_side(a, o.proposed_by) is distinct from v_side then
      perform siosia_push_appt(o.proposed_by, 'appt_change_declined', a.id, siosia_change_params(a, o, v_uid));
    end if;
  end if;
  insert into appointment_changes (id, appointment_id, proposed_by, kind, starts_at, duration_min, place, minutes, pickups,
                                   note, status, created_at, expires_at)
  values (ch.id, ch.appointment_id, ch.proposed_by, ch.kind, ch.starts_at, ch.duration_min, ch.place, ch.minutes, ch.pickups,
          ch.note, 'proposed', ch.created_at, ch.expires_at);
  perform siosia_push_appt(case when v_side = 'client' then a.provider_id else a.client_id end, 'appt_change_proposed', a.id,
                           siosia_change_params(a, ch, v_uid));
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- 2.14 (FR-336/337, V91): the other party answers the pending change. Accept checks everything
-- again against now (+ overlap, V5, the appointment itself excepted), then in this transaction the
-- appointment, its price (rate × length, V62), its reminders, its rides and (done) its cost follow.
-- 2.18 (FR-404, APT-6, feature changeId): p_change = the proposal on screen — another one pending is
-- "changed" (never accepted unseen); null = the pending one (the 2-argument form of an app before 2.18).
-- 2.18 (FR-400): accepting "it did not take place" makes it not_held (its rides stay as they are); only
-- with p_change — the 2-argument form gets "changed" for it, since that app cannot show it.
create or replace function public.siosia_answer_change(p_id uuid, p_decision text, p_change uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; v_old appointments; ch appointment_changes;
  c app_config; v_sid uuid; v_code text; v_eff jsonb; v_start timestamptz; v_min int; v_side text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  if coalesce(p_decision, '') not in ('accept', 'decline') then return siosia_err('bad_input'); end if;
  perform siosia_sweep();
  -- 2.20 (FR-412, V148): the other side answers — its party or their family
  select series_id into v_sid from appointments x where x.id = p_id and siosia_appt_side(x, v_uid) is not null;
  if v_sid is not null then perform 1 from appointment_series where id = v_sid for update; end if;
  select * into a from appointments where id = p_id for update;
  v_side := case when a.id is null then null else siosia_appt_side(a, v_uid) end;
  if v_side is null then return siosia_err('not_found'); end if;
  select * into ch from appointment_changes where appointment_id = a.id
   order by (status = 'proposed') desc, created_at desc limit 1 for update;
  if ch.id is null then return siosia_err('not_found'); end if;
  if ch.status <> 'proposed' then return siosia_err('illegal_transition'); end if;
  if siosia_appt_side(a, ch.proposed_by) is not distinct from v_side then return siosia_err('not_found'); end if;
  if p_change is not null and ch.id <> p_change then return siosia_err('changed'); end if;
  if p_decision = 'decline' then
    update appointment_changes set status = 'declined', answered_at = now() where id = ch.id;
    perform siosia_push_appt(ch.proposed_by, 'appt_change_declined', a.id, siosia_change_params(a, ch, v_uid));
    perform siosia_notify_household(a.client_id);
    perform siosia_notify_household(a.provider_id);
    return siosia_ok(siosia_appointment_json(a, v_uid));
  end if;
  v_code := siosia_change_check(a, ch);
  if v_code is not null then return siosia_err(v_code); end if;
  if ch.kind = 'not_held' then
    -- Only an app before 2.18 answers without p_change, and it cannot show "it did not take place":
    -- never accepted unseen there (its Decline still works).
    if p_change is null then return siosia_err('changed'); end if;
    v_old := a;
    update appointments set status = 'not_held',
                            ended_at = coalesce(ended_at, least(now(), starts_at + make_interval(mins => duration_min))),
                            coming_at = null, eta_at = null, booked_min = null
     where id = a.id and status in ('accepted', 'done') returning * into a;
    if a.id is null then return siosia_err('illegal_transition'); end if;
    update appointment_changes set status = 'accepted', answered_at = now() where id = ch.id;
    perform siosia_push_appt(ch.proposed_by, 'appt_change_accepted', a.id, siosia_change_params(v_old, ch, v_uid));
    perform siosia_notify_household(a.client_id);
    perform siosia_notify_household(a.provider_id);
    return siosia_ok(siosia_appointment_json(a, v_uid));
  end if;
  -- The live rides locked before their effects are read: a ride the cron sweep is starting right now
  -- is waited for and then seen dispatched: 2.14.2 (FR-346) left as booked (underway), never moved
  -- behind the dispatcher's back, and the change still goes through.
  perform 1 from rides where appointment_id = a.id and status in ('scheduled', 'requested', 'accepted', 'arrived', 'in_progress')
   order by id for update;
  v_eff := siosia_change_effects(a, ch, true);
  if jsonb_typeof(v_eff) = 'object' then return v_eff; end if;
  v_start := case when ch.kind = 'move' then ch.starts_at else a.starts_at end;
  v_min := case when ch.kind = 'move' then ch.duration_min else ch.minutes end;
  -- 2.14.1 (FR-343, V96): a move's overlap only for a target still ahead or under way; a length as before
  if (ch.kind = 'move' and v_start + make_interval(mins => v_min) > now()) or (ch.kind = 'length' and a.status = 'accepted') then
    if siosia_provider_busy(a.provider_id, v_start, v_min, a.id) then return siosia_err('overlap'); end if;
  end if;
  select * into c from app_config where id = 1;
  v_old := a;
  if ch.kind = 'move' then
    -- the reminders whose moment for the new start has passed count as sent (no burst); 2.14.1: an
    -- accepted one whose new end is past is done in the same step, a done one is ended at its new end
    -- and its time correction cleared (the new length is what counts)
    update appointments set starts_at = ch.starts_at, duration_min = ch.duration_min, booked_min = null,
                            place_lat = (ch.place ->> 'lat')::float8, place_lng = (ch.place ->> 'lng')::float8,
                            place_label = ch.place ->> 'label',
                            reminded = array(select x from unnest(c.appt_reminder_min) with ordinality u(x, o)
                                              where ch.starts_at - make_interval(mins => x) <= now() order by o),
                            price = case when rate is not null then round(rate * ch.duration_min / 60.0, 2) else price end,
                            status = case when status = 'done' or ch.starts_at + make_interval(mins => ch.duration_min) <= now()
                                          then 'done' else status end,
                            ended_at = case when status = 'done' or ch.starts_at + make_interval(mins => ch.duration_min) <= now()
                                            then ch.starts_at + make_interval(mins => ch.duration_min) else ended_at end,
                            actual_min = case when status = 'done' then null else actual_min end,
                            -- 2.18 (FR-408, APT-11): "heading home" was for the appointment as it was;
                            -- (FR-406, APT-9) moved into the past: its 24 h windows count from now
                            coming_at = null, eta_at = null,
                            recorded_at = case when ch.starts_at + make_interval(mins => ch.duration_min) <= now() then now()
                                               else recorded_at end
     where id = a.id and status in ('accepted', 'done') returning * into a;
  elsif a.status = 'accepted' then
    update appointments set duration_min = ch.minutes, booked_min = null,
                            price = case when rate is not null then round(rate * ch.minutes / 60.0, 2) else price end
     where id = a.id and status = 'accepted' returning * into a;
  else
    update appointments set actual_min = case when ch.minutes = duration_min then null else ch.minutes end, booked_min = null
     where id = a.id and status = 'done' returning * into a;
  end if;
  if a.id is null then return siosia_err('illegal_transition'); end if;
  update appointment_changes set status = 'accepted', answered_at = now() where id = ch.id;
  perform siosia_change_apply_rides(a, v_eff);
  -- V63: the cost of a done one goes out again, corrected; 2.14.1: one done by this move, its first summary.
  if v_old.status = 'done' then perform siosia_announce_cost(a, true);
  elsif a.status = 'done' then perform siosia_announce_cost(a, false); end if;
  perform siosia_push_appt(ch.proposed_by, 'appt_change_accepted', a.id, siosia_change_params(v_old, ch, v_uid));
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- 2.14: the two-argument form (an app before 2.18) — the pending proposal, whichever it is.
create or replace function public.siosia_answer_change(p_id uuid, p_decision text)
returns jsonb language sql security definer set search_path = public as $$
  select public.siosia_answer_change(p_id, p_decision, null::uuid);
$$;

-- 2.14 (FR-336): the proposer takes the pending change back (both refetch); 2.18 (FR-403, CH-12): the
-- other party, who was asked, is told (appt_change_withdrawn).
create or replace function public.siosia_withdraw_change(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_err text := siosia_guard(true); v_uid uuid := auth.uid(); a appointments; ch appointment_changes; v_sid uuid; v_side text;
begin
  if v_err is not null then return siosia_err(v_err); end if;
  perform siosia_sweep();
  -- 2.20 (FR-412): the proposer's side takes it back (the proposer, or their family)
  select series_id into v_sid from appointments x where x.id = p_id and siosia_appt_side(x, v_uid) is not null;
  if v_sid is not null then perform 1 from appointment_series where id = v_sid for update; end if;
  select * into a from appointments where id = p_id for update;
  v_side := case when a.id is null then null else siosia_appt_side(a, v_uid) end;
  if v_side is null then return siosia_err('not_found'); end if;
  select * into ch from appointment_changes where appointment_id = a.id
   order by (status = 'proposed') desc, created_at desc limit 1 for update;
  if ch.id is null then return siosia_err('not_found'); end if;
  if ch.status <> 'proposed' then return siosia_err('illegal_transition'); end if;
  if siosia_appt_side(a, ch.proposed_by) is distinct from v_side then return siosia_err('not_found'); end if;
  update appointment_changes set status = 'withdrawn', answered_at = now() where id = ch.id;
  perform siosia_push_appt(case when v_side = 'client' then a.provider_id else a.client_id end, 'appt_change_withdrawn', a.id,
                           siosia_change_params(a, ch, v_uid));
  perform siosia_notify_household(a.client_id);
  perform siosia_notify_household(a.provider_id);
  return siosia_ok(siosia_appointment_json(a, v_uid));
end $$;

-- 2.18 (FR-401, APT-2), on every re-run (idempotent): a pending move proposed while its appointment ran
-- and aiming after it lapses at the booked end at the latest — also one proposed before 2.18 (the
-- next sweep expires it, its proposer told, instead of Accept failing for good).
update public.appointment_changes x set expires_at = a.starts_at + make_interval(mins => a.duration_min)
  from public.appointments a
 where a.id = x.appointment_id and x.status = 'proposed' and x.kind = 'move'
   and x.created_at >= a.starts_at and x.starts_at > a.starts_at + make_interval(mins => a.duration_min)
   and x.expires_at > a.starts_at + make_interval(mins => a.duration_min);

-- ---------------------------------------------------------------------------------------------
-- 2.12.2, once (app_config.prices_backfilled): coming appointments without a price take the one they
-- would get today — first an active contract of the pair, then the price list (an entry without a
-- price of its own: its enabled base's — a YOLO event, Childcare's). Never a custom payment. Later
-- re-runs of this file leave prices alone (V62: the request freezes the price).
-- ---------------------------------------------------------------------------------------------
do $$
declare k public.contracts; l record; a public.appointments;
begin
  if (select prices_backfilled from public.app_config where id = 1) then return; end if;
  for k in select * from public.contracts where status = 'active' order by id loop
    perform public.siosia_price_unpriced(k);
  end loop;
  for l in select e ->> 'id' as id, public.siosia_list_price(e) as p
             from public.app_config c, jsonb_array_elements(coalesce(c.services, '[]'::jsonb)) e
            where c.id = 1 and e ->> 'kind' = 'time' loop
    continue when l.p is null;
    -- series rows first, then the occurrences (the order of answer, take and cancel)
    perform 1 from public.appointment_series s
     where s.id in (select x.series_id from public.appointments x
                     where x.service_id = l.id and x.price is null and not x.price_custom
                       and x.status in ('requested', 'accepted') and x.starts_at > now())
     order by s.id for update;
    update public.appointments x
       set rate = case when jsonb_typeof(l.p -> 'perHour') = 'number' then (l.p ->> 'perHour')::numeric end,
           price = case when jsonb_typeof(l.p -> 'perHour') = 'number'
                          then round((l.p ->> 'perHour')::numeric * x.duration_min / 60.0, 2)
                        else (l.p ->> 'fixed')::numeric end
     where x.service_id = l.id and x.price is null and not x.price_custom
       and x.status in ('requested', 'accepted') and x.starts_at > now();
  end loop;
  update public.appointment_series s
     set price = (select x.price from public.appointments x where x.series_id = s.id and x.price is not null order by x.seq limit 1)
   where s.price is null and exists (select 1 from public.appointments x where x.series_id = s.id and x.price is not null);
  update public.app_config set prices_backfilled = true where id = 1;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Function privileges: clients get the API above, nothing else.
-- ---------------------------------------------------------------------------------------------

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'siosia\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;

grant execute on function public.siosia_config() to anon, authenticated;
grant execute on function public.siosia_join(text, text) to authenticated;
grant execute on function public.siosia_join_master(text, text, text, boolean) to authenticated;
grant execute on function public.siosia_create_transfer() to authenticated;
grant execute on function public.siosia_redeem_transfer(text, text, boolean) to authenticated;
grant execute on function public.siosia_is_member(text) to authenticated;
grant execute on function public.siosia_get_profile() to authenticated;
grant execute on function public.siosia_save_profile(text, text) to authenticated;
grant execute on function public.siosia_get_vehicle() to authenticated;
grant execute on function public.siosia_save_vehicle(text, text, text, text, int) to authenticated;
grant execute on function public.siosia_delete_profile() to authenticated;
grant execute on function public.siosia_my_state() to authenticated;
grant execute on function public.siosia_get_ride(uuid) to authenticated;
grant execute on function public.siosia_history() to authenticated;
grant execute on function public.siosia_earnings() to authenticated;
grant execute on function public.siosia_request_ride(jsonb, jsonb, float8, float8, boolean) to authenticated;
grant execute on function public.siosia_cancel_ride(uuid, text) to authenticated;
grant execute on function public.siosia_book_ride(jsonb, jsonb, float8, float8, boolean, timestamptz) to authenticated;
grant execute on function public.siosia_bookings() to authenticated;
grant execute on function public.siosia_open_bookings(float8, float8) to authenticated;
grant execute on function public.siosia_claim_booking(uuid) to authenticated;
grant execute on function public.siosia_release_booking(uuid) to authenticated;
-- 2.25 (FR-420–422)
grant execute on function public.siosia_ask_ride_time(uuid, timestamptz) to authenticated;
grant execute on function public.siosia_answer_ride_time(uuid, text, text) to authenticated;
grant execute on function public.siosia_running_late(uuid, int) to authenticated; -- 2.26 (FR-424)
grant execute on function public.siosia_save_push(text, text, text) to authenticated;
-- 2.0
grant execute on function public.siosia_catalog() to authenticated;
grant execute on function public.siosia_request_service(text, text, timestamptz, int, jsonb, text, jsonb) to authenticated;
grant execute on function public.siosia_answer_appointment(uuid, text) to authenticated;
grant execute on function public.siosia_cancel_appointment(uuid, text, text) to authenticated;
grant execute on function public.siosia_book_ride(jsonb, jsonb, float8, float8, boolean, timestamptz, uuid, text) to authenticated;
-- 2.21 (FR-414): the client's side books the provider's ride home
grant execute on function public.siosia_book_ride_for(uuid, jsonb, jsonb, float8, float8, boolean, timestamptz) to authenticated;
grant execute on function public.siosia_set_ride_template(uuid, jsonb) to authenticated;
grant execute on function public.siosia_drop_ride_template(uuid, text) to authenticated;
grant execute on function public.siosia_planned() to authenticated;
grant execute on function public.siosia_timeline() to authenticated;
grant execute on function public.siosia_set_offers(text[]) to authenticated;
grant execute on function public.siosia_save_home(jsonb) to authenticated;
grant execute on function public.siosia_rate_appointment(uuid, int, text) to authenticated;
grant execute on function public.siosia_get_appointment(uuid) to authenticated;
grant execute on function public.siosia_delete_push(text) to authenticated;
-- 2.1
grant execute on function public.siosia_take_request(uuid) to authenticated;
grant execute on function public.siosia_set_car_colour(text, text) to authenticated;
-- 2.3
grant execute on function public.siosia_request_service(text, text, timestamptz, int, jsonb, text, jsonb, uuid[]) to authenticated;
grant execute on function public.siosia_request_service(text, text, timestamptz, int, jsonb, text, jsonb, uuid[], numeric) to authenticated;
grant execute on function public.siosia_kids() to authenticated;
grant execute on function public.siosia_add_kid(jsonb) to authenticated;
grant execute on function public.siosia_update_kid(uuid, jsonb) to authenticated;
grant execute on function public.siosia_remove_kid(uuid) to authenticated;
grant execute on function public.siosia_set_appointment_kids(uuid, uuid[]) to authenticated;
grant execute on function public.siosia_rate_kid(uuid, uuid, int, text) to authenticated;
grant execute on function public.siosia_set_photo(text, uuid, text) to authenticated;
grant execute on function public.siosia_my_photo_paths() to authenticated;
grant execute on function public.siosia_chat(text, boolean) to authenticated;
grant execute on function public.siosia_send_message(text, text) to authenticated;
-- 2.5
grant execute on function public.siosia_updates(uuid, boolean) to authenticated;
grant execute on function public.siosia_post_update(uuid, text, uuid, text) to authenticated;
grant execute on function public.siosia_delete_update(uuid) to authenticated;
-- 2.12.3: reactions
grant execute on function public.siosia_react_message(uuid, text) to authenticated;
grant execute on function public.siosia_react_update(uuid, text) to authenticated;
grant execute on function public.siosia_coming_home(uuid, int) to authenticated;
-- 2.6
grant execute on function public.siosia_family() to authenticated;
grant execute on function public.siosia_members() to authenticated;
grant execute on function public.siosia_family_invite(text) to authenticated;
grant execute on function public.siosia_family_answer(uuid, text) to authenticated;
grant execute on function public.siosia_family_withdraw(uuid) to authenticated;
grant execute on function public.siosia_family_leave() to authenticated;
grant execute on function public.siosia_contracts() to authenticated;
grant execute on function public.siosia_propose_contract(text, text, jsonb, text) to authenticated;
grant execute on function public.siosia_answer_contract(uuid, text) to authenticated;
grant execute on function public.siosia_withdraw_contract(uuid) to authenticated;
grant execute on function public.siosia_end_contract(uuid) to authenticated;
grant execute on function public.siosia_set_actual(uuid, int) to authenticated;
grant execute on function public.siosia_report(text, text) to authenticated;
-- 2.8
grant execute on function public.siosia_create_member_invite() to authenticated;
grant execute on function public.siosia_join_link(text, text) to authenticated;
-- 2.9
grant execute on function public.siosia_tip_ride(uuid, numeric) to authenticated;
grant execute on function public.siosia_tip_appointment(uuid, numeric) to authenticated;
grant execute on function public.siosia_notifications() to authenticated;
grant execute on function public.siosia_read_notifications() to authenticated;
-- 2.10
grant execute on function public.siosia_contract_apply_past(uuid, text) to authenticated;
-- 2.11
grant execute on function public.siosia_remind_payment(text) to authenticated;
grant execute on function public.siosia_settle_up(text) to authenticated;
grant execute on function public.siosia_settle_up(text, numeric, int) to authenticated; -- 2.15 (FR-361)
-- 2.16 (FR-366–374, FR-372)
grant execute on function public.siosia_settle_up(text, date, numeric, int) to authenticated;
grant execute on function public.siosia_remind_payment(text, date) to authenticated;
grant execute on function public.siosia_due_items(text) to authenticated;
grant execute on function public.siosia_unmark_paid(uuid) to authenticated;
grant execute on function public.siosia_comment_settlement(uuid, text) to authenticated;
-- 2.16 part 2 (FR-375, FR-376)
grant execute on function public.siosia_family_preview(uuid) to authenticated;
grant execute on function public.siosia_contract_preview(uuid, text) to authenticated;
-- 2.12
grant execute on function public.siosia_whoami(text) to authenticated;
grant execute on function public.siosia_absorb(text, text, boolean) to authenticated;
grant execute on function public.siosia_absorb_preview(text) to authenticated;
-- 2.14
grant execute on function public.siosia_propose_change(uuid, jsonb) to authenticated;
grant execute on function public.siosia_answer_change(uuid, text) to authenticated;
grant execute on function public.siosia_answer_change(uuid, text, uuid) to authenticated; -- 2.18 (FR-404)
grant execute on function public.siosia_withdraw_change(uuid) to authenticated;
-- 2.15
grant execute on function public.siosia_chats() to authenticated;
-- 2.17
grant execute on function public.siosia_send_message(text, text, text) to authenticated;
grant execute on function public.siosia_direct_room(text) to authenticated;
grant execute on function public.siosia_conversation(text, timestamptz, int, boolean, text) to authenticated;
-- 2.17 part 2
grant execute on function public.siosia_timeline_page(timestamptz, int) to authenticated;
-- 2.18
grant execute on function public.siosia_rider_end(uuid) to authenticated;
-- evaluated by the Storage policies as the reading / uploading user — about themselves only (the
-- 2-argument rules stay the server's: revoked above with everything else)
grant execute on function public.siosia_can_see_photo(text) to authenticated;
grant execute on function public.siosia_photo_upload_ok(text) to authenticated;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.siosia_claim_push(int) to service_role;
    grant execute on function public.siosia_claim_push(int, text[]) to service_role; -- 2.12.3
    grant execute on function public.siosia_calendar_view(text, uuid, text, text) to service_role;
  end if;
end $$;
grant execute on function public.siosia_set_online(boolean) to authenticated;
grant execute on function public.siosia_heartbeat(float8, float8) to authenticated;
grant execute on function public.siosia_refresh_offers(float8, float8) to authenticated;
grant execute on function public.siosia_decide_offer(uuid, text) to authenticated;
grant execute on function public.siosia_advance(uuid, text, float8) to authenticated;
grant execute on function public.siosia_depart(uuid) to authenticated;
grant execute on function public.siosia_mark_paid(uuid) to authenticated;
grant execute on function public.siosia_mark_collected(uuid) to authenticated;
grant execute on function public.siosia_rate(uuid, int, text) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- Realtime authorization (private channels). Turn OFF "Allow public access" in Realtime settings.
-- ---------------------------------------------------------------------------------------------

-- Topic suffix "<ride uuid>:<round>": only the current round's two parties are authorised, so a
-- driver removed by re-dispatch cannot follow the ride on the new channel.
create or replace function public.siosia_in_ride(p_ride_text text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from rides
                 where id::text = split_part(p_ride_text, ':', 1)
                   and round::text = split_part(p_ride_text, ':', 2)
                   and (rider_id = auth.uid() or driver_id = auth.uid())
                   and status in ('requested','accepted','arrived','in_progress'));
$$;

-- Receive: the shared "drivers" channel (pings + nearby-car presence), my own user topic, and
-- the channel of a ride I take part in while it is active.
create or replace function public.siosia_rt_can_read(p_topic text)
returns boolean language sql stable security definer set search_path = public as $$
  select auth.uid() is not null
     and siosia_member_ok(auth.uid())
     and not siosia_anon_blocked() -- 2.12 (V86)
     and (p_topic = 'drivers'
          or p_topic = 'user:' || auth.uid()::text
          or (p_topic like 'ride:%' and siosia_in_ride(substr(p_topic, 6))));
$$;

-- Send: presence on "drivers" only while online as a driver; broadcast/presence on my active ride.
create or replace function public.siosia_rt_can_write(p_topic text, p_extension text)
returns boolean language sql stable security definer set search_path = public as $$
  select auth.uid() is not null
     and siosia_member_ok(auth.uid())
     and not siosia_anon_blocked() -- 2.12 (V86)
     and ((p_topic = 'drivers' and p_extension = 'presence'
           and exists (select 1 from driver_status where user_id = auth.uid() and online))
          or (p_topic like 'ride:%' and p_extension in ('broadcast','presence')
              and siosia_in_ride(substr(p_topic, 6))));
$$;

grant execute on function public.siosia_in_ride(text) to authenticated;
grant execute on function public.siosia_rt_can_read(text) to authenticated;
grant execute on function public.siosia_rt_can_write(text, text) to authenticated;

do $$
begin
  if to_regclass('realtime.messages') is not null then
    execute 'drop policy if exists siosia_rt_read on realtime.messages';
    execute 'drop policy if exists siosia_rt_write on realtime.messages';
    execute 'create policy siosia_rt_read on realtime.messages for select to authenticated
               using (public.siosia_rt_can_read(realtime.topic()))';
    execute 'create policy siosia_rt_write on realtime.messages for insert to authenticated
               with check (public.siosia_rt_can_write(realtime.topic(), extension))';
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Photos (FR-210–212, V46): the private bucket 'photos'. Objects live at profile/<public id>/<file>.jpg,
-- kid/<public id>/<kid id>/<file>.jpg and (2.5) update/<public id>/<appointment id>/<file>.jpg (never
-- an account id, V49); only their owner writes them,
-- and an object can be read — which is what signing its URL takes (the app signs for 1 h at most) —
-- only by a viewer the app would show that person or kid to (siosia_can_see_photo). No public
-- access, ever. Skipped where there is no Storage schema (PGlite tests).
-- ---------------------------------------------------------------------------------------------

do $$
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    raise notice 'Storage not found: the photos bucket is not set up here.';
    return;
  end if;
  execute $q$insert into storage.buckets (id, name, public) values ('photos', 'photos', false)
             on conflict (id) do update set public = false$q$;
  -- JPEG only, resized in the browser to 150 KB at most; the cap leaves a little room.
  if exists (select 1 from information_schema.columns
              where table_schema = 'storage' and table_name = 'buckets' and column_name = 'file_size_limit') then
    execute $q$update storage.buckets set file_size_limit = 262144, allowed_mime_types = array['image/jpeg'] where id = 'photos'$q$;
  end if;
  execute 'drop policy if exists siosia_photos_read on storage.objects';
  execute 'drop policy if exists siosia_photos_insert on storage.objects';
  execute 'drop policy if exists siosia_photos_update on storage.objects';
  execute 'drop policy if exists siosia_photos_delete on storage.objects';
  execute $q$create policy siosia_photos_read on storage.objects for select to authenticated
             using (bucket_id = 'photos' and public.siosia_can_see_photo(name))$q$;
  execute $q$create policy siosia_photos_insert on storage.objects for insert to authenticated
             with check (bucket_id = 'photos' and public.siosia_photo_upload_ok(name))$q$;
  execute $q$create policy siosia_photos_update on storage.objects for update to authenticated
             using (bucket_id = 'photos' and public.siosia_photo_upload_ok(name))
             with check (bucket_id = 'photos' and public.siosia_photo_upload_ok(name))$q$;
  execute $q$create policy siosia_photos_delete on storage.objects for delete to authenticated
             using (bucket_id = 'photos' and public.siosia_photo_upload_ok(name))$q$;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Scheduled jobs (optional): server-side expiry every 10 s and daily retention. If pg_cron is not
-- available the expiry still runs on every API call ("expiry check on read").
-- ---------------------------------------------------------------------------------------------

do $$
begin
  create extension if not exists pg_net;
exception when others then
  raise notice 'pg_net not available (%); notifications are sent only when push-dispatch is called.', sqlerrm;
end $$;

do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname in ('siosia-sweep', 'siosia-retention');
  perform cron.schedule('siosia-sweep', '10 seconds', 'select public.siosia_sweep()');
  perform cron.schedule('siosia-retention', '17 3 * * *', 'select public.siosia_retention()');
  -- Notifications left over (sender busy or down) are retried every minute.
  perform cron.unschedule(jobid) from cron.job where jobname = 'siosia-push';
  perform cron.schedule('siosia-push', '* * * * *',
    -- 2.18 (OPS-3): only when a row is due (its backoff over), so a waiting row costs no call a minute —
    -- and of a kind the deployed push-dispatch claims, or any kind every 5th minute (siosia_push_due).
    'select public.siosia_kick_push() where public.siosia_push_due()');
exception when others then
  raise notice 'pg_cron not available (%); expiry runs on read instead.', sqlerrm;
end $$;

-- 2.15 (OPS-1, V105): the run history piled up before siosia_retention purged it — the same scoped
-- delete (Siosia's own jobs only), once per run of this file (idempotent), only where pg_cron is, and
-- bounded to the oldest 50,000 rows so it stays short; siosia_retention drains the rest night by night.
-- Errors become a notice, but a cancel or a statement_timeout (QUERY_CANCELED) is not caught by
-- `when others` and would roll the whole file back — the bound is what keeps that from happening.
do $$
begin
  if to_regclass('cron.job_run_details') is not null and to_regclass('cron.job') is not null then
    execute 'delete from cron.job_run_details where runid in (select d.runid from cron.job_run_details d
               where d.jobid in (select j.jobid from cron.job j where j.jobname like ''siosia-%'')
                 and coalesce(d.end_time, d.start_time) < now() - interval ''1 day''
               order by d.runid limit 50000)';
  end if;
exception when others then
  raise notice 'cron history not purged (%)', sqlerrm;
end $$;

-- 2.18 (V134): the lock timeout set at the top of this file ends here.
reset lock_timeout;
