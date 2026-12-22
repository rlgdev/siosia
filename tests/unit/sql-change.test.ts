// @vitest-environment node
// Siosia 2.14 "proposing a change" against the REAL SQL migration in PGlite: who may propose and
// answer, the windows, one pending per appointment, lapses in the sweep, acceptance (the appointment,
// its price, reminders, cost, rides and their drivers follow), the view, toAnswer, series dates moved,
// and the clean-ups. Same cases as the engine tests (V19). SQL has no fake clock: rows are shifted.

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, errorOf, MIGRATION, type Json, type SqlHarness } from "./sql-harness";

const U = {
  client: "00000000-0000-4000-8000-000000000301",
  siosia: "00000000-0000-4000-8000-000000000302",
  driver: "00000000-0000-4000-8000-000000000303",
  driver2: "00000000-0000-4000-8000-000000000304",
  other: "00000000-0000-4000-8000-000000000305",
  fam: "00000000-0000-4000-8000-000000000306",
  gone: "00000000-0000-4000-8000-000000000307",
  alt: "00000000-0000-4000-8000-000000000308",
  alt2: "00000000-0000-4000-8000-000000000309"
};
type Who = keyof typeof U;
const NAMES: Record<Who, string> = {
  client: "Toria", siosia: "Siosia", driver: "Roman", driver2: "Karol", other: "Ewa", fam: "Ań", gone: "Gosia", alt: "Alt", alt2: "Alt2"
};

const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL = { lat: 52.2478135, lng: 20.995617, label: "Krakowskie Przedmieście 26" };
const PARK = { lat: 52.2116, lng: 20.9825, label: "Park" };
const NEWHOME = { lat: 52.2215, lng: 21.0113, label: "Nowa 1" };
const MIN = 60_000;
const at = (min: number) => new Date(Date.now() + min * MIN).toISOString();
const iso = (t: number) => new Date(t).toISOString();
/** A timestamp column (a Date from PGlite) or a JSON timestamp, in ms. */
const ms = (v: unknown) => (v instanceof Date ? v.getTime() : Date.parse(String(v)));

let h: SqlHarness;
const pub = {} as Record<Who, string>;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const code = (p: Promise<unknown>) => errorOf(p);
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);

/** An accepted childcare appointment client → siosia at SCHOOL, `startMin` from now. */
async function appt(startMin: number, o: { duration?: number; client?: Who; accept?: boolean } = {}) {
  const a = await call<Json>(o.client ?? "client", "siosia_request_service",
    ["childcare", pub.siosia, at(startMin), o.duration ?? 180, SCHOOL, "", null]);
  if (o.accept !== false) await call("siosia", "siosia_answer_appointment", [a.id, "accept"]);
  return a;
}
const propose = (who: Who, id: unknown, input: unknown) => call<Json>(who, "siosia_propose_change", [id, JSON.stringify(input)]);
const answerCh = (who: Who, id: unknown, d: string) => call<Json>(who, "siosia_answer_change", [id, d]);
const withdraw = (who: Who, id: unknown) => call<Json>(who, "siosia_withdraw_change", [id]);
const getAppt = (who: Who, id: unknown) => call<Json>(who, "siosia_get_appointment", [id]);
const book = (who: Who, whenIso: string, apptId: unknown, leg: string, from = HOME, to = SCHOOL) =>
  call<Json>(who, "siosia_book_ride", [from, to, 3, 8, false, whenIso, apptId, leg]);
const ride = async (id: unknown) => (await h.admin("select * from public.rides where id = $1", [id])).rows[0];
const changes = async (apptId: unknown) =>
  (await h.admin("select status, proposed_by from public.appointment_changes where appointment_id = $1 order by created_at, id", [apptId])).rows.map(
    (r) => `${r.status}:${name(r.proposed_by)}`
  );
const outbox = async () =>
  ((await h.admin("select kind, user_id, params, ride_id from public.push_outbox order by id")).rows as { kind: string; user_id: string; params: Json; ride_id: string }[]).map(
    (r) => ({ ...r, who: name(r.user_id) })
  );
const sent = async (kind?: string) => (await outbox()).filter((r) => !kind || r.kind === kind).map((r) => `${r.kind}>${r.who}`).sort();
const clearOutbox = () => h.admin("delete from public.push_outbox");
const sweep = () => h.admin("select public.siosia_sweep()");
const shift = (id: unknown, startMin: number) =>
  h.admin("update public.appointments set starts_at = now() + make_interval(mins => $2), requested_at = now() - interval '30 days' where id = $1", [id, startMin]);
/** Ended `agoMin` minutes ago; the sweep makes it done (ended_at = its end). */
const endAgo = async (id: unknown, agoMin: number) => {
  await h.admin(
    "update public.appointments set starts_at = now() - make_interval(mins => duration_min + $2), requested_at = now() - interval '30 days'," +
      " ended_at = case when status = 'done' then now() - make_interval(mins => $2) end where id = $1",
    [id, agoMin]
  );
  await sweep();
};
/** 2.14.2: a ride handed to dispatch (requested), its driver on the way (accepted), arrived or driving (in_progress). */
const dispatch = (id: unknown, status: "requested" | "accepted" | "arrived" | "in_progress") =>
  h.admin(
    "update public.rides set status = $2::text, dispatch_started_at = now()," +
      " accepted_at = case when $2::text <> 'requested' then now() end," +
      " arrived_at = case when $2::text in ('arrived', 'in_progress') then now() end," +
      " started_at = case when $2::text = 'in_progress' then now() end where id = $1",
    [id, status]
  );
/** As the engine's `now += min`: the appointment and its rides come `min` minutes closer. */
const travel = async (apptId: unknown, min: number) => {
  await h.admin(
    "update public.appointments set starts_at = starts_at - make_interval(mins => $2), requested_at = now() - interval '30 days' where id = $1",
    [apptId, min]
  );
  await h.admin(
    "update public.rides set scheduled_for = scheduled_for - make_interval(mins => $2)," +
      " dispatch_started_at = dispatch_started_at - make_interval(mins => $2) where appointment_id = $1",
    [apptId, min]
  );
};
const km = async (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  Number((await h.admin("select public.siosia_km($1, $2, $3, $4) as k", [a.lat, a.lng, b.lat, b.lng])).rows[0].k);
const fare = async (k: number, m: number) => Number((await h.admin("select public.siosia_fare($1, $2) as f", [k, m])).rows[0].f);

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  for (const k of Object.keys(U) as Who[]) {
    await h.onboard(U[k], NAMES[k], k === "driver" || k === "driver2");
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
    await call(k, "siosia_save_push", [`https://web.push.apple.com/${k}`, "p".repeat(40), "a".repeat(16)]);
  }
  await call("siosia", "siosia_set_offers", [["learning", "childcare"]]);
  // Ań is in Toria's family (role "family" on her appointments).
  await call("client", "siosia_family_invite", [pub.fam]);
  const inc = (await call<Json>("fam", "siosia_family")).incoming as Json[];
  await call("fam", "siosia_family_answer", [inc[0].id, "join"]);
}, 120_000);

beforeEach(async () => {
  await h.db.exec("delete from public.rides; delete from public.appointments; delete from public.appointment_series; delete from public.push_outbox;");
});

describe("who and when (FR-334–336, V90)", () => {
  it("the two sides only (2.20: a party's family too): the other one sees it and may answer, strangers learn nothing", async () => {
    const a = await appt(2 * 24 * 60);
    const start = Number(a.startsAt);
    await clearOutbox();
    for (const who of ["other", "driver"] as Who[])
      expect(await code(propose(who, a.id, { kind: "move", startsAt: start + 60 * MIN }))).toBe("not_found");
    const mine = await propose("client", a.id, { kind: "move", startsAt: iso(start + 60 * MIN), note: "  later, please " });
    expect(mine.change).toMatchObject({
      kind: "move", by: "client", mine: true, startsAt: start + 60 * MIN, durationMin: 180, endsAt: start + 240 * MIN,
      place: SCHOOL, minutes: null, price: null, note: "later, please", rides: []
    });
    expect(Number((mine.change as Json).expiresAt)).toBe(start);
    expect((await getAppt("siosia", a.id)).change).toMatchObject({ by: "client", mine: false });
    const fam = await getAppt("fam", a.id);
    expect(fam.role).toBe("family");
    // 2.20 (FR-412): Toria's family sees it as their side's — not theirs to answer
    expect(fam.change).toMatchObject({ by: "client", mine: true, proposer: "Toria" });
    expect((mine.change as Json).proposer).toBeUndefined();
    // one push, to the other party, with the old and the new range
    const out = await outbox();
    expect(out.map((r) => `${r.kind}>${r.who}`)).toEqual(["appt_change_proposed>siosia"]);
    const p = out[0].params;
    expect([ms(p.fromAt), ms(p.fromEnd), ms(p.at), ms(p.end)]).toEqual([
      start, start + 180 * MIN, start + 60 * MIN, start + 240 * MIN
    ]);
    expect(p).toMatchObject({ change: "move", who: "Toria", text: "later, please", place: "Krakowskie Przedmieście 26", service: "Childcare" });
    expect(p).not.toHaveProperty("fromPlace");
    expect(p).not.toHaveProperty("minutes");
    // only the other party answers
    for (const who of ["client", "fam", "other"] as Who[]) expect(await code(answerCh(who, a.id, "accept"))).toBe("not_found");
    expect(await code(withdraw("siosia", a.id))).toBe("not_found");
    expect(await code(answerCh("siosia", a.id, "maybe"))).toBe("bad_input");
    expect(await call<Json>("siosia", "siosia_my_state")).toMatchObject({ toAnswer: 1 });
    expect(await call<Json>("client", "siosia_my_state")).toMatchObject({ toAnswer: 0 });
    // the raw table stays closed
    expect(await code(h.as(U.client, "select count(*) from public.appointment_changes"))).toMatch(/permission denied/);
  });

  // 2.21 (FR-414, V150): the client's family books Siosia's ride home
  it("the client's side books the provider's ride home: her ride, she hears who; nobody else may", async () => {
    const a = await appt(60, { duration: 240 });
    await shift(a.id, -60);
    const args = (who: Who, minAhead = 40) =>
      call<Json>(who, "siosia_book_ride_for", [a.id, HOME, PARK, 5, 12, true, at(minAhead)]);
    for (const who of ["siosia", "other", "driver"] as Who[]) expect(await code(args(who)), who).toBe("not_found");
    await clearOutbox();
    const v = await args("fam");
    expect(v.rides).toEqual([expect.objectContaining({ passenger: "provider", leg: "back", mine: false, bookedBy: "Ań", bookedByMe: true })]);
    expect(await sent("appt_ride_added")).toEqual(["appt_ride_added>siosia"]);
    expect((await outbox()).find((x) => x.kind === "appt_ride_added")!.params).toMatchObject({ who: "Ań", leg: "back" });
    const hers = ((await getAppt("siosia", a.id)).rides as Json[])[0];
    expect(hers).toMatchObject({ mine: true, bookedBy: "Ań", bookedByMe: false, dropoff: { label: "Park" } });
    const row = await ride(hers.rideId);
    expect([row.rider_id, row.booked_by, row.leg, row.status]).toEqual([U.siosia, U.fam, "back", "scheduled"]);
    expect(await code(args("client"))).toBe("ride_exists");
    expect(await code(args("client", 5))).toBe("bad_time");
    expect(await code(call("siosia", "siosia_cancel_ride", [hers.rideId, null]))).toBe("no error");
  });

  // 2.20 (FR-412, FR-413, V148, V149): home early — Toria's family shortens the live appointment with
  // Siosia's yes and says she is heading home; the client's side never answers its own proposal.
  it("the family acts for its side: propose, the other side answers, the own side withdraws; heading home", async () => {
    const a = await appt(60, { duration: 240 });
    await shift(a.id, -60);
    await clearOutbox();
    const v = await propose("fam", a.id, { kind: "length", minutes: 90, note: "home early" });
    expect(v.role).toBe("family");
    expect(v.change).toMatchObject({ kind: "length", by: "client", mine: true });
    expect((v.change as Json).proposer).toBeUndefined();
    expect(await sent()).toEqual(["appt_change_proposed>siosia"]);
    expect((await outbox())[0].params).toMatchObject({ who: "Ań", minutes: 90, text: "home early" });
    expect((await getAppt("client", a.id)).change).toMatchObject({ by: "client", mine: true, proposer: "Ań" });
    expect((await getAppt("siosia", a.id)).change).toMatchObject({ by: "client", mine: false, proposer: "Ań" });
    expect(await code(answerCh("client", a.id, "accept"))).toBe("not_found");
    expect(await call<Json>("siosia", "siosia_my_state")).toMatchObject({ toAnswer: 1 });
    expect(await call<Json>("fam", "siosia_my_state")).toMatchObject({ toAnswer: 0 });
    // the client replaces it (same side: no decline told), then withdraws it for the side
    await clearOutbox();
    await propose("client", a.id, { kind: "length", minutes: 120 });
    expect(await changes(a.id)).toEqual(["replaced:fam", "proposed:client"]);
    expect(await sent("appt_change_declined")).toEqual([]);
    await clearOutbox();
    await withdraw("fam", a.id);
    expect(await sent()).toEqual(["appt_change_withdrawn>siosia"]);
    // Ań again; Siosia accepts: 90 minutes, Ań hears
    await propose("fam", a.id, { kind: "length", minutes: 90 });
    expect(await code(withdraw("siosia", a.id))).toBe("not_found");
    await clearOutbox();
    expect(await answerCh("siosia", a.id, "accept")).toMatchObject({ durationMin: 90 });
    expect(await sent()).toEqual(["appt_change_accepted>fam"]);
    // Siosia proposes; Toria's family answers it
    await propose("siosia", a.id, { kind: "length", minutes: 105 });
    expect((await getAppt("fam", a.id)).change).toMatchObject({ by: "provider", mine: false, proposer: "Siosia" });
    expect(await call<Json>("fam", "siosia_my_state")).toMatchObject({ toAnswer: 1 });
    expect(await answerCh("fam", a.id, "decline")).toMatchObject({ durationMin: 90, change: null });
    // heading home: Ań says so; Siosia hears who; Siosia's side and strangers may not
    await clearOutbox();
    for (const who of ["siosia", "other"] as Who[]) expect(await code(call(who, "siosia_coming_home", [a.id, 15]))).toBe("not_found");
    const c = await call<Json>("fam", "siosia_coming_home", [a.id, 15]);
    expect(c.coming).toMatchObject({ by: "Ań", mine: true });
    // 2.24 (V155): a running childcare ends where she will be — both sides are told
    expect(await sent()).toEqual(["client_coming>client", "client_coming>fam", "client_coming>siosia"]);
    expect((await outbox())[0].params).toMatchObject({ client: "Ań", minutes: 15, ended: true });
    expect((await getAppt("client", a.id)).coming).toMatchObject({ by: "Ań", mine: false });
    expect((await getAppt("siosia", a.id)).coming).toMatchObject({ by: "Ań", mine: false });
  });

  it("a move: accepted and not started; the request rules; something must change", async () => {
    const r = await appt(2 * 24 * 60, { accept: false });
    expect(await code(propose("client", r.id, { kind: "move", startsAt: Number(r.startsAt) + 60 * MIN }))).toBe("illegal_transition");
    const a = await appt(3 * 24 * 60);
    const start = Number(a.startsAt);
    expect(await code(propose("client", a.id, { kind: "jump" }))).toBe("bad_input");
    expect(await code(propose("client", a.id, { kind: "move", startsAt: Date.now() + 10 * MIN }))).toBe("bad_time");
    expect(await code(propose("client", a.id, { kind: "move", startsAt: Date.now() + 31 * 24 * 60 * MIN }))).toBe("bad_time");
    expect(await code(propose("client", a.id, { kind: "move", startsAt: "soon" }))).toBe("bad_time");
    expect(await code(propose("client", a.id, { kind: "move", durationMin: 45 }))).toBe("bad_duration");
    expect(await code(propose("client", a.id, { kind: "move", durationMin: 750 }))).toBe("bad_duration");
    expect(await code(propose("client", a.id, { kind: "move", durationMin: 90.5 }))).toBe("bad_duration");
    expect(await code(propose("client", a.id, { kind: "move", place: null }))).toBe("bad_input");
    expect(await code(propose("client", a.id, { kind: "move", place: { lat: 1, lng: 2, label: "  " } }))).toBe("bad_input");
    expect(await code(propose("client", a.id, { kind: "move", durationMin: 120, note: "x".repeat(201) }))).toBe("bad_input");
    expect(await code(propose("client", a.id, { kind: "move" }))).toBe("no_change");
    expect(await code(propose("client", a.id, { kind: "move", startsAt: start, durationMin: 180, place: { ...SCHOOL, label: " Krakowskie Przedmieście 26 " }, note: "hi" }))).toBe("no_change");
    // a new place is stored cleaned (V33)
    const moved = await propose("client", a.id, { kind: "move", place: { ...PARK, label: `  ${PARK.label}  `, extra: 1 } });
    expect((moved.change as Json).place).toEqual(PARK);
    // 2.14.1 (FR-342, V96): under way a move is still fine
    await shift(a.id, -10);
    expect(await code(propose("siosia", a.id, { kind: "move", startsAt: start }))).toBe("no error");
  });

  it("a length: under way, or done within 24 h; 15–1440 on the quarter hour; the same → no_change", async () => {
    const a = await appt(2 * 24 * 60);
    expect(await code(propose("siosia", a.id, { kind: "length", minutes: 240 }))).toBe("illegal_transition");
    await shift(a.id, -30);
    expect(await code(propose("siosia", a.id, { kind: "length", minutes: 170 }))).toBe("bad_duration");
    expect(await code(propose("siosia", a.id, { kind: "length", minutes: 1455 }))).toBe("bad_duration");
    expect(await code(propose("siosia", a.id, { kind: "length" }))).toBe("bad_duration");
    expect(await code(propose("siosia", a.id, { kind: "length", minutes: 180 }))).toBe("no_change");
    const v = await propose("siosia", a.id, { kind: "length", minutes: 240 });
    const s = Number(v.startsAt);
    expect(v.change).toMatchObject({ kind: "length", by: "provider", startsAt: s, durationMin: 240, endsAt: s + 240 * MIN, minutes: null });
    expect(Number((v.change as Json).expiresAt)).toBe(s + 240 * MIN + 24 * 60 * MIN);
    const out = (await outbox()).find((r) => r.kind === "appt_change_proposed")!;
    expect(out.who).toBe("client");
    expect(out.params).toMatchObject({ change: "length", minutes: 240, who: "Siosia" });
    const b = await appt(2 * 24 * 60 + 600);
    await endAgo(b.id, 60);
    expect((await getAppt("client", b.id)).status).toBe("done");
    const d = await propose("client", b.id, { kind: "length", minutes: 150 });
    expect(d.change).toMatchObject({ minutes: 150, durationMin: 180 });
    await endAgo(b.id, 25 * 60);
    expect(await code(propose("client", b.id, { kind: "length", minutes: 120 }))).toBe("window_closed");
  });
});

describe("one pending change (FR-336, V90)", () => {
  it("mine is replaced; a counter-proposal declines theirs (told); the proposer withdraws; answered or none", async () => {
    const a = await appt(2 * 24 * 60);
    const start = Number(a.startsAt);
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("not_found");
    expect(await code(withdraw("client", a.id))).toBe("not_found");
    await propose("client", a.id, { kind: "move", startsAt: start + 60 * MIN });
    await propose("client", a.id, { kind: "move", startsAt: start + 120 * MIN });
    expect(await changes(a.id)).toEqual(["replaced:client", "proposed:client"]);
    await clearOutbox();
    const counter = await propose("siosia", a.id, { kind: "move", startsAt: start + 30 * MIN });
    expect(counter.change).toMatchObject({ by: "provider", mine: true, startsAt: start + 30 * MIN });
    expect(await changes(a.id)).toEqual(["replaced:client", "declined:client", "proposed:siosia"]);
    expect(await sent()).toEqual(["appt_change_declined>client", "appt_change_proposed>client"]);
    const declined = (await outbox()).find((r) => r.kind === "appt_change_declined")!.params;
    expect(ms(declined.at)).toBe(start + 120 * MIN);
    expect(declined).toMatchObject({ who: "Siosia", change: "move" });
    await clearOutbox();
    const w = await withdraw("siosia", a.id);
    expect(w.change).toBeNull();
    // 2.18 (FR-403, CH-12): the party who was asked hears it was withdrawn
    expect(await sent()).toEqual(["appt_change_withdrawn>client"]);
    expect((await outbox()).find((r) => r.kind === "appt_change_withdrawn")!.params).toMatchObject({ who: "Siosia", change: "move" });
    await clearOutbox();
    expect(await code(withdraw("siosia", a.id))).toBe("illegal_transition");
    expect(await code(answerCh("client", a.id, "accept"))).toBe("illegal_transition");
    await propose("client", a.id, { kind: "move", startsAt: start + 60 * MIN });
    const dec = await answerCh("siosia", a.id, "decline");
    expect(dec.change).toBeNull();
    expect(dec.startsAt).toBe(start);
    expect(await sent()).toEqual(["appt_change_declined>client", "appt_change_proposed>siosia"]);
  });

  it("lapses in the sweep, its proposer told (2.18, FR-403); cancelling the appointment or deleting a party's profile ends it", async () => {
    const a = await appt(2 * 24 * 60);
    await propose("client", a.id, { kind: "move", startsAt: Number(a.startsAt) + 60 * MIN });
    await h.admin("update public.appointment_changes set expires_at = now() - interval '1 second' where appointment_id = $1", [a.id]);
    await clearOutbox();
    await sweep();
    expect(await changes(a.id)).toEqual(["expired:client"]);
    expect(await sent()).toEqual(["appt_change_lapsed>client"]);
    expect((await outbox())[0].params).toMatchObject({ who: "Toria", change: "move" });
    await clearOutbox();
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("illegal_transition");
    // an appointment no longer accepted or done (whatever ended it) takes its change along
    await propose("client", a.id, { kind: "move", startsAt: Number(a.startsAt) + 60 * MIN });
    await h.admin("update public.appointments set status = 'expired' where id = $1", [a.id]);
    // even past its moment: withdrawn, not expired
    await h.admin("update public.appointment_changes set expires_at = now() - interval '1 second' where appointment_id = $1 and status = 'proposed'", [a.id]);
    await sweep();
    expect(await changes(a.id)).toEqual(["expired:client", "withdrawn:client"]);
    const b = await appt(2 * 24 * 60 + 300);
    await propose("siosia", b.id, { kind: "move", durationMin: 120 });
    await call("client", "siosia_cancel_appointment", [b.id, null, "one"]);
    expect(await changes(b.id)).toEqual(["withdrawn:siosia"]);
    const c = await appt(2 * 24 * 60 + 600, { client: "gone" });
    await propose("siosia", c.id, { kind: "move", durationMin: 120 });
    await call("gone", "siosia_delete_profile");
    expect(await changes(c.id)).toEqual(["withdrawn:siosia"]);
  });
});

describe("accepting (FR-337, V91)", () => {
  it("a move: start, length, place and the price at the rate; past reminders count as sent; the proposer is told", async () => {
    const a = await appt(2 * 24 * 60);
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [a.id]);
    const newStart = Date.now() + 10 * 60 * MIN;
    const v = await propose("client", a.id, { kind: "move", startsAt: newStart, durationMin: 240, place: PARK });
    expect((v.change as Json).price).toBe(160);
    const p = (await outbox()).find((r) => r.kind === "appt_change_proposed")!.params;
    expect(p).toMatchObject({ fromPlace: "Krakowskie Przedmieście 26", place: "Park" });
    await clearOutbox();
    const ok = await answerCh("siosia", a.id, "accept");
    expect(ok).toMatchObject({ status: "accepted", durationMin: 240, endsAt: Number(ok.startsAt) + 240 * MIN, place: PARK, price: 160, change: null });
    expect(Math.abs(Number(ok.startsAt) - newStart)).toBeLessThan(1000);
    expect(ok.reminders).toEqual([1440]);
    expect(await changes(a.id)).toEqual(["accepted:client"]);
    expect(await sent()).toEqual(["appt_change_accepted>client"]);
    const acc = (await outbox())[0].params;
    expect(acc).toMatchObject({ who: "Siosia", change: "move", place: "Park", fromPlace: "Krakowskie Przedmieście 26" });
    expect(ms(acc.fromAt)).toBe(Number(a.startsAt));
    await clearOutbox();
    await sweep(); // no burst of the 24-hour reminder for the new start
    expect(await sent("appt_reminder")).toEqual([]);
  });

  it("everything is checked again at the moment of acceptance: overlap with the provider's day", async () => {
    const a = await appt(2 * 24 * 60);
    const busy = await call<Json>("other", "siosia_request_service", ["childcare", pub.siosia, at(3 * 24 * 60), 180, SCHOOL, "", null]);
    await propose("client", a.id, { kind: "move", startsAt: Number(busy.startsAt) + 60 * MIN });
    await call("siosia", "siosia_answer_appointment", [busy.id, "accept"]);
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("overlap");
    // and the window: a move whose new start is too close by now
    await h.admin("update public.appointment_changes set starts_at = now() + interval '5 minutes' where appointment_id = $1", [a.id]);
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("bad_time");
  });

  it("a length under way: duration and price; done: actual minutes and the corrected cost to the client's side", async () => {
    const a = await appt(2 * 24 * 60);
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [a.id]);
    await shift(a.id, -30);
    await propose("siosia", a.id, { kind: "length", minutes: 240 });
    const ok = await answerCh("client", a.id, "accept");
    expect(ok).toMatchObject({ status: "accepted", durationMin: 240, price: 160, change: null });
    expect(await sent("appt_change_accepted")).toEqual(["appt_change_accepted>siosia"]);
    const b = await appt(2 * 24 * 60 + 600);
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [b.id]);
    await endAgo(b.id, 30);
    await clearOutbox();
    const v = await propose("siosia", b.id, { kind: "length", minutes: 240 });
    expect((v.change as Json).price).toBe(160);
    const done = await answerCh("client", b.id, "accept");
    expect(done).toMatchObject({ status: "done", durationMin: 180, actualMin: 240, cost: { minutes: 240, total: 160, corrected: true } });
    expect(await sent()).toEqual(["appt_change_accepted>siosia", "appt_change_proposed>client", "appt_summary>client", "appt_summary>fam"]);
    expect((await outbox()).find((r) => r.kind === "appt_summary")!.params).toMatchObject({ minutes: 240, total: 160, corrected: true });
    expect(await code(propose("client", b.id, { kind: "length", minutes: 240 }))).toBe("no_change");
    await propose("client", b.id, { kind: "length", minutes: 180 });
    expect(await answerCh("siosia", b.id, "accept")).toMatchObject({ actualMin: null, cost: { minutes: 180, total: 120 } });
  });
});

describe("rides follow (FR-337, V92)", () => {
  it("there by the start's shift, back by the end's (never before the new start); the preview is the outcome", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    const back = await book("client", iso(s + 30 * MIN), a.id, "back", SCHOOL, HOME);
    // +60 min, 60 min long: the end moves 60 min earlier → back would be before the new start
    const v = await propose("siosia", a.id, { kind: "move", startsAt: s + 60 * MIN, durationMin: 60 });
    expect((v.change as Json).rides).toEqual([
      { rideId: there.id, leg: "there", passenger: "client", mine: false, from: s - 30 * MIN, to: s + 30 * MIN, effect: "move" },
      { rideId: back.id, leg: "back", passenger: "client", mine: false, from: s + 30 * MIN, to: s + 60 * MIN, effect: "move" }
    ]);
    const mine = ((await getAppt("client", a.id)).change as Json).rides as Json[];
    // places and fare unchanged: none shown, even to the passenger (FR-114: only when they change)
    expect(mine[0]).toMatchObject({ mine: true });
    expect(mine[0]).not.toHaveProperty("pickup");
    expect(mine[0]).not.toHaveProperty("fare");
    await answerCh("client", a.id, "accept");
    expect(ms((await ride(there.id)).scheduled_for)).toBe(s + 30 * MIN);
    expect(ms((await ride(there.id)).dispatch_started_at)).toBe(s + 30 * MIN);
    expect(ms((await ride(back.id)).scheduled_for)).toBe(s + 60 * MIN);
    expect(Number((await ride(back.id)).fare)).toBe(Number(back.fare));
  });

  it("a ride that would start too soon is cancelled (appointment_changed, its driver told); 2.14.2: a dispatched one stays as booked (underway)", async () => {
    const a = await appt(3 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 120 * MIN), a.id, "there");
    expect(await call("driver", "siosia_claim_booking", [there.id])).toBe("won");
    const v = await propose("client", a.id, { kind: "move", startsAt: s - 90 * MIN });
    expect(((v.change as Json).rides as Json[])[0]).toMatchObject({ effect: "cancel", to: null });
    await clearOutbox();
    await answerCh("siosia", a.id, "accept");
    expect((await ride(there.id))).toMatchObject({ status: "cancelled", cancelled_by: "system", cancel_reason: "appointment_changed" });
    expect(await sent("booking_cancelled")).toEqual(["booking_cancelled>driver"]);
    // no appt_ride_failed: it goes like a cancelled appointment's ride (not shown)
    expect(await sent("appt_ride_failed")).toEqual([]);
    expect((await getAppt("client", a.id)).rides).toEqual([]);
    // 2.14.2 (FR-346, V97): dispatched before accepting — the view shows it underway, a new proposal
    // touching it is fine too (it was ride_started before), and accepting leaves it as booked
    const b = await appt(2 * 24 * 60);
    const sb = Number(b.startsAt);
    const r2 = await book("client", iso(sb - 30 * MIN), b.id, "there");
    expect(await call("driver", "siosia_claim_booking", [r2.id])).toBe("won");
    await propose("client", b.id, { kind: "move", startsAt: sb + 60 * MIN });
    await dispatch(r2.id, "accepted");
    expect(((await getAppt("siosia", b.id)).change as Json).rides).toMatchObject([
      { rideId: r2.id, effect: "underway", from: sb - 30 * MIN, to: sb - 30 * MIN }
    ]);
    expect(await code(propose("siosia", b.id, { kind: "move", startsAt: sb + 30 * MIN }))).toBe("no error");
    expect(await code(answerCh("client", b.id, "accept"))).toBe("no error");
    expect(await ride(r2.id)).toMatchObject({ status: "accepted", driver_id: U.driver });
    expect(ms((await ride(r2.id)).scheduled_for)).toBe(sb - 30 * MIN);
  });

  it("pickups: only for my own live ride, with the phone's estimate; fare by the booking rules", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    const pick = (leg: string, o: Json = {}) => ({ leg, pickup: NEWHOME, estKm: 5, estMin: 12, fareIsEstimate: false, ...o });
    expect(await code(propose("siosia", a.id, { kind: "move", pickups: [pick("there")] }))).toBe("forbidden");
    expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("back")] }))).toBe("bad_leg");
    expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("side")] }))).toBe("bad_leg");
    expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("there", { estKm: 0 })] }))).toBe("bad_input");
    expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("there", { estMin: 1441 })] }))).toBe("bad_input");
    expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("there", { pickup: { lat: 52 } })] }))).toBe("bad_input");
    expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("there"), pick("there")] }))).toBe("bad_input");
    try {
      await h.admin("update public.app_config set max_trip_km = 4 where id = 1");
      expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("there")] }))).toBe("too_far");
      await h.admin("update public.app_config set max_trip_km = 50, service_lat = $1, service_lng = $2, service_radius_km = 1 where id = 1", [SCHOOL.lat, SCHOOL.lng]);
      expect(await code(propose("client", a.id, { kind: "move", pickups: [pick("there")] }))).toBe("outside_area");
      // proposed while it passed, the view never fails: that ride shows as kept; accepting refuses
      await h.admin("update public.app_config set service_lat = null, service_lng = null, service_radius_km = null where id = 1");
      await propose("client", a.id, { kind: "move", pickups: [pick("there")] });
      await h.admin("update public.app_config set service_lat = $1, service_lng = $2, service_radius_km = 1 where id = 1", [SCHOOL.lat, SCHOOL.lng]);
      expect(((await getAppt("siosia", a.id)).change as Json).rides).toMatchObject([{ effect: "keep" }]);
      expect(await code(answerCh("siosia", a.id, "accept"))).toBe("outside_area");
      await withdraw("client", a.id);
    } finally {
      await h.admin("update public.app_config set max_trip_km = 50, service_lat = null, service_lng = null, service_radius_km = null where id = 1");
    }
    const v = await propose("client", a.id, { kind: "move", pickups: [pick("there", { pickup: { ...NEWHOME, label: " Nowa 1 " } })] });
    const f = await fare(5, 12);
    expect(((v.change as Json).rides as Json[])[0]).toMatchObject({ effect: "move", from: s - 30 * MIN, to: s - 30 * MIN, pickup: NEWHOME, dropoff: SCHOOL, fare: f });
    expect(((await getAppt("siosia", a.id)).change as Json).rides as Json[]).toEqual([
      { rideId: there.id, leg: "there", passenger: "client", mine: false, from: s - 30 * MIN, to: s - 30 * MIN, effect: "move" }
    ]);
    await answerCh("siosia", a.id, "accept");
    expect(await ride(there.id)).toMatchObject({ pickup_label: "Nowa 1", pickup_lat: NEWHOME.lat, dropoff_label: "Krakowskie Przedmieście 26", est_min: 12, fare_is_estimate: false });
    expect(Number((await ride(there.id)).est_km)).toBe(Math.max(5, Math.round((await km(NEWHOME, SCHOOL)) * 10) / 10));
    expect(Number((await ride(there.id)).fare)).toBe(f);
  });

  it("a moved place takes the rides at the old place along, estimated from the old route's ratio", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    const back = await book("client", iso(s + 180 * MIN), a.id, "back", SCHOOL, HOME);
    await propose("siosia", a.id, { kind: "move", place: PARK });
    await answerCh("client", a.id, "accept");
    const ratio = Math.min(3, Math.max(1, 3 / Math.max(await km(HOME, SCHOOL), 0.1)));
    const k = (await km(HOME, PARK)) * ratio;
    const m = Math.max(1, Math.round((8 * k) / 3));
    const t = await ride(there.id);
    expect(t).toMatchObject({ pickup_label: "Plac Defilad 1", dropoff_label: "Park", dropoff_lat: PARK.lat, est_min: m, fare_is_estimate: true });
    expect(Number(t.est_km)).toBe(Math.round(k * 10) / 10);
    expect(Number(t.fare)).toBe(await fare(k, m));
    expect(await ride(back.id)).toMatchObject({ pickup_label: "Park", dropoff_label: "Plac Defilad 1", fare_is_estimate: true });
    expect(ms((await ride(back.id)).scheduled_for)).toBe(s + 180 * MIN);
  });

  it("a driver keeps a moved booking that still fits their day (booking_moved), else it goes back to the drivers", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    await call("driver", "siosia_claim_booking", [there.id]);
    await propose("client", a.id, { kind: "move", startsAt: s + 60 * MIN });
    await clearOutbox();
    await answerCh("siosia", a.id, "accept");
    expect((await ride(there.id)).driver_id).toBe(U.driver);
    const moved = (await outbox()).filter((r) => r.kind === "booking_moved");
    expect(moved.map((r) => r.who)).toEqual(["driver"]);
    expect(moved[0].ride_id).toBe(there.id);
    expect(moved[0].params).toMatchObject({ pickup: "Plac Defilad 1", dropped: false });
    expect([ms(moved[0].params.at), ms(moved[0].params.fromAt)]).toEqual([s + 30 * MIN, s - 30 * MIN]);
    // another booking of the driver's at the new time: dropped, offered again
    const busy = await call<Json>("other", "siosia_book_ride", [HOME, SCHOOL, 3, 8, false, iso(s + 90 * MIN), null, null]);
    await call("driver", "siosia_claim_booking", [busy.id]);
    await propose("client", a.id, { kind: "move", startsAt: s + 120 * MIN });
    await clearOutbox();
    await answerCh("siosia", a.id, "accept");
    expect((await ride(there.id)).driver_id).toBeNull();
    const out = await outbox();
    expect(out.find((r) => r.kind === "booking_moved")).toMatchObject({ who: "driver", params: { dropped: true } });
    expect(await sent("booking_new")).toEqual(["booking_new>driver", "booking_new>driver2"]);
    expect(await sent("appt_ride_lost")).toEqual(["appt_ride_lost>siosia"]);
    expect((((await getAppt("siosia", a.id)).rides as Json[])[0]).status).toBe("pending");
  });
});

describe("more of the engine's cases (V19)", () => {
  it("a fixed price stays; a ride away from the old place stays; a driver providing an appointment then is dropped", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    await h.admin("update public.appointments set rate = null, price = 100 where id = $1", [a.id]);
    // ~1 km from SCHOOL: does not follow the place
    const AWAY = { lat: SCHOOL.lat + 0.009, lng: SCHOOL.lng, label: "Plac Zamkowy 4" };
    const far = await book("client", iso(s - 30 * MIN), a.id, "there", HOME, AWAY);
    const v = await propose("siosia", a.id, { kind: "move", durationMin: 120, place: PARK });
    expect((v.change as Json).price).toBe(100);
    expect(((v.change as Json).rides as Json[])[0]).toMatchObject({ rideId: far.id, effect: "keep" });
    const ok = await answerCh("client", a.id, "accept");
    expect(ok).toMatchObject({ durationMin: 120, price: 100 });
    expect(await ride(far.id)).toMatchObject({ dropoff_label: "Plac Zamkowy 4", fare_is_estimate: false });
    expect(ms((await ride(far.id)).scheduled_for)).toBe(s - 30 * MIN);
    // the driver provides an accepted appointment at the ride's new time → dropped
    await call("driver", "siosia_claim_booking", [far.id]);
    await call("driver", "siosia_set_offers", [["childcare"]]);
    const busy = await call<Json>("other", "siosia_request_service", ["childcare", pub.driver, iso(s + 60 * MIN), 60, SCHOOL, "", null]);
    await call("driver", "siosia_answer_appointment", [busy.id, "accept"]);
    await propose("client", a.id, { kind: "move", startsAt: s + 90 * MIN });
    await clearOutbox();
    await answerCh("siosia", a.id, "accept");
    expect((await ride(far.id)).driver_id).toBeNull();
    expect(await sent("booking_moved")).toEqual(["booking_moved>driver"]);
    await call("driver", "siosia_set_offers", [[]]);
  });
});

describe("views (FR-339, FR-340, V93, V95)", () => {
  it("toAnswer counts the changes awaiting me; P1 lists a finished one with a new length pending", async () => {
    const a = await appt(2 * 24 * 60);
    const b = await appt(2 * 24 * 60 + 600);
    await endAgo(b.id, 30);
    await propose("client", a.id, { kind: "move", durationMin: 120 });
    await propose("client", b.id, { kind: "length", minutes: 120 });
    expect(await call<Json>("siosia", "siosia_my_state")).toMatchObject({ toAnswer: 2 });
    expect(await call<Json>("client", "siosia_my_state")).toMatchObject({ toAnswer: 0 });
    const planned = (await call<Json>("siosia", "siosia_planned")).appointments as Json[];
    expect(planned.map((x) => [x.id, x.status, (x.change as Json).mine])).toEqual([[b.id, "done", false], [a.id, "accepted", false]]);
    expect(((await call<Json>("client", "siosia_planned")).appointments as Json[]).map((x) => x.id)).toEqual([b.id, a.id]);
    // 2.20 (FR-412): the family sees the finished one too (its side)
    expect(((await call<Json>("fam", "siosia_planned")).appointments as Json[]).map((x) => x.id)).toEqual([b.id, a.id]);
    await withdraw("client", b.id);
    expect(((await call<Json>("siosia", "siosia_planned")).appointments as Json[]).map((x) => x.id)).toEqual([a.id]);
    expect(await call<Json>("siosia", "siosia_my_state")).toMatchObject({ toAnswer: 1 });
  });

  it("a series: the rule's start and length, a moved date at its rule slot, a cancelled one as a gap at its slot", async () => {
    const first = await call<Json>("client", "siosia_request_service",
      ["childcare", pub.siosia, at(2 * 24 * 60), 180, SCHOOL, "", { every: 1, count: 3 }]);
    await call("siosia", "siosia_answer_appointment", [first.id, "accept"]);
    const starts = (first.series as Json).starts as number[];
    const second = String((await h.admin("select id from public.appointments where series_id = $1 and seq = 2", [(first.series as Json).id])).rows[0].id);
    await propose("siosia", second, { kind: "move", startsAt: starts[1] + 60 * MIN, durationMin: 120, place: PARK });
    await answerCh("client", second, "accept");
    const v = await getAppt("client", first.id);
    expect(v.series).toMatchObject({
      first: starts[0], durationMin: 180, place: SCHOOL, gaps: [],
      moved: [{ orig: starts[1], start: starts[1] + 60 * MIN, end: starts[1] + 180 * MIN, place: PARK }]
    });
    expect((v.series as Json).starts).toEqual([starts[0], starts[1] + 60 * MIN, starts[2]]);
    // the series keeps its own place, viewed from the date moved to the park too
    expect(((await getAppt("client", second)).series as Json).place).toEqual(SCHOOL);
    await call("client", "siosia_cancel_appointment", [second, null, "one"]);
    expect((await getAppt("client", first.id)).series).toMatchObject({ gaps: [starts[1]], moved: [] });
  });
});

describe("accounts and the migration (V90, NFR-18)", () => {
  it("an account merge re-keys the proposer, who can still withdraw", async () => {
    const a = await appt(2 * 24 * 60, { client: "alt" });
    await propose("alt", a.id, { kind: "move", durationMin: 120 });
    const res = (await h.admin("select public.siosia_merge_into($1, $2) as r", [pub.alt, pub.alt2])).rows[0].r as Json;
    expect(res).toHaveProperty("ok");
    expect(await changes(a.id)).toEqual(["proposed:alt2"]);
    expect((await withdraw("alt2", a.id)).change).toBeNull();
  });

  it("re-running the migration keeps the proposals", async () => {
    const a = await appt(2 * 24 * 60);
    await propose("client", a.id, { kind: "move", durationMin: 120 });
    await h.db.exec(MIGRATION);
    expect(await changes(a.id)).toEqual(["proposed:client"]);
    expect(((await getAppt("siosia", a.id)).change as Json).durationMin).toBe(120);
  }, 60_000);
});

// B15 (2026-11-03, the 2.14 pre-release review): the real findings, each pinned (twins in change.test).
describe("2.14 review fixes (B15, V19)", () => {
  const pick = (o: Json = {}) => ({ leg: "there", pickup: NEWHOME, estKm: 5, estMin: 12, fareIsEstimate: false, ...o });

  it("the provider driving their own appointment's ride: an extension and a move are accepted, the ride follows (V91)", async () => {
    await call("siosia", "siosia_save_vehicle", ["Kia", "Ceed", "Szary", "W S1", 4]);
    try {
      const a = await appt(2 * 24 * 60);
      const s = Number(a.startsAt);
      const there = await book("client", iso(s - 30 * MIN), a.id, "there");
      const back = await book("client", iso(s + 180 * MIN), a.id, "back", SCHOOL, HOME);
      await call("siosia", "siosia_claim_booking", [back.id]);
      await propose("client", a.id, { kind: "move", startsAt: s + 60 * MIN });
      await clearOutbox();
      expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
      expect(await ride(back.id)).toMatchObject({ driver_id: U.siosia });
      expect(ms((await ride(back.id)).scheduled_for)).toBe(s + 240 * MIN);
      expect((await outbox()).filter((r) => r.kind === "booking_moved").map((r) => [r.who, r.params.dropped])).toEqual([["siosia", false]]);
      // earlier, with the there ride she drives
      await call("siosia", "siosia_release_booking", [back.id]);
      await call("siosia", "siosia_claim_booking", [there.id]);
      await propose("client", a.id, { kind: "move", startsAt: s + 45 * MIN });
      expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
      expect(ms((await ride(there.id)).scheduled_for)).toBe(s + 15 * MIN);
      expect((await ride(there.id)).driver_id).toBe(U.siosia);
      // a live extension with the back ride she drives
      const b = await appt(3 * 24 * 60);
      const sb = Number(b.startsAt);
      const back2 = await book("client", iso(sb + 180 * MIN), b.id, "back", SCHOOL, HOME);
      await call("siosia", "siosia_claim_booking", [back2.id]);
      await shift(b.id, -30);
      await h.admin(
        "update public.rides set scheduled_for = now() + interval '150 minutes', dispatch_started_at = now() + interval '150 minutes' where id = $1",
        [back2.id]
      );
      const was = ms((await ride(back2.id)).scheduled_for);
      await propose("client", b.id, { kind: "length", minutes: 240 });
      expect(await code(answerCh("siosia", b.id, "accept"))).toBe("no error");
      // by the end's shift (+1 h)
      expect(ms((await ride(back2.id)).scheduled_for)).toBe(was + 60 * MIN);
      expect((await ride(back2.id)).driver_id).toBe(U.siosia);
    } finally {
      await h.admin("delete from public.rides");
      await h.admin("delete from public.vehicles where user_id = $1", [U.siosia]);
    }
  });

  it("a driver on both legs is judged at both new times and keeps them (V92)", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    const back = await book("client", iso(s + 180 * MIN), a.id, "back", SCHOOL, HOME);
    await call("driver", "siosia_claim_booking", [there.id]);
    await call("driver", "siosia_claim_booking", [back.id]);
    await propose("client", a.id, { kind: "move", startsAt: s + 180 * MIN });
    await clearOutbox();
    await answerCh("siosia", a.id, "accept");
    const [t, b] = [await ride(there.id), await ride(back.id)];
    expect([
      [ms(t.scheduled_for), t.driver_id],
      [ms(b.scheduled_for), b.driver_id]
    ]).toEqual([
      [s + 150 * MIN, U.driver],
      [s + 360 * MIN, U.driver]
    ]);
    expect((await outbox()).filter((r) => r.kind === "booking_moved").map((r) => r.params.dropped)).toEqual([false, false]);
    expect(await sent("appt_ride_lost")).toEqual([]);
    expect(await sent("booking_new")).toEqual([]);
  });

  it("my new pickup and a moved place: the there ride still goes to the new place (FR-337)", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    const v = await propose("client", a.id, { kind: "move", place: PARK, pickups: [pick()] });
    expect(((v.change as Json).rides as Json[])[0]).toMatchObject({ effect: "move", pickup: NEWHOME, dropoff: PARK });
    await answerCh("siosia", a.id, "accept");
    const r = await ride(there.id);
    expect(r).toMatchObject({ pickup_label: "Nowa 1", dropoff_label: "Park", est_min: 12, fare_is_estimate: false });
    expect(Number(r.est_km)).toBe(Math.round(Math.max(5, await km(NEWHOME, PARK)) * 10) / 10);
  });

  it("a length proposed live, viewed after the end: the booked length and the new end; acceptable until it lapses", async () => {
    const a = await appt(2 * 24 * 60);
    await shift(a.id, -30);
    await propose("client", a.id, { kind: "length", minutes: 240 });
    await endAgo(a.id, 10);
    const row = (await h.admin("select status, starts_at from public.appointments where id = $1", [a.id])).rows[0];
    expect(row.status).toBe("done");
    const start = ms(row.starts_at);
    expect((await getAppt("siosia", a.id)).change).toMatchObject({ durationMin: 180, minutes: 240, endsAt: start + 240 * MIN });
    // past the end + 24 h but before the stored lapse: still acceptable (never a dead Accept)
    await h.admin(
      "update public.appointments set starts_at = now() - interval '24 hours 210 minutes', ended_at = now() - interval '24 hours 30 minutes' where id = $1",
      [a.id]
    );
    await h.admin("update public.appointment_changes set expires_at = now() + interval '30 minutes' where appointment_id = $1", [a.id]);
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
    expect((await h.admin("select actual_min from public.appointments where id = $1", [a.id])).rows[0].actual_min).toBe(240);
  });

  it("a move lapses the booking lead before its new start when that is first", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    const v = await propose("client", a.id, { kind: "move", startsAt: s - 60 * MIN });
    expect(Number((v.change as Json).expiresAt)).toBe(s - 90 * MIN);
  });

  it("the note is trimmed of all white space; odd pickup numbers give bad_input or are kept to 3 decimals, never an error", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    await clearOutbox();
    expect(((await propose("client", a.id, { kind: "move", startsAt: s + 60 * MIN, note: "\n" })).change as Json).note).toBe("");
    expect((await outbox()).find((r) => r.kind === "appt_change_proposed")!.params).not.toHaveProperty("text");
    expect(((await propose("client", a.id, { kind: "move", startsAt: s + 60 * MIN, note: "ok\n\t\u000b" })).change as Json).note).toBe("ok");
    await withdraw("client", a.id);
    await book("client", iso(s - 30 * MIN), a.id, "there");
    const raw = (p: string) =>
      code(call("client", "siosia_propose_change", [a.id, '{"kind":"move","pickups":[{"leg":"there","pickup":' + JSON.stringify(NEWHOME) + "," + p + "}]}"]));
    expect(await raw('"estKm":1e400,"estMin":12')).toBe("bad_input");
    expect(await raw('"estKm":0.0004,"estMin":12')).toBe("bad_input");
    expect(await raw('"estKm":5,"estMin":1e400')).toBe("bad_input");
    expect(await raw('"estKm":5.12345,"estMin":1e-400,"fareIsEstimate":"maybe"')).toBe("no error");
    const stored = (await h.admin("select pickups from public.appointment_changes where appointment_id = $1 and status = 'proposed'", [a.id])).rows[0].pickups as Json[];
    expect(stored[0]).toMatchObject({ estKm: 5.123, estMin: 0, fareIsEstimate: false });
  });

  it("a master's fixed fare stays on a moved ride whose place followed", async () => {
    await h.admin("select public.siosia_set_master('mfare', 'mfare-link-token-0123456789', 'Toria', null, 18, 'rider')");
    await h.admin("update public.profiles set master_id = 'mfare' where user_id = $1", [U.client]);
    try {
      const a = await appt(2 * 24 * 60);
      const s = Number(a.startsAt);
      const there = await book("client", iso(s - 30 * MIN), a.id, "there");
      expect(Number((await ride(there.id)).fare)).toBe(18);
      await propose("siosia", a.id, { kind: "move", place: PARK });
      await answerCh("client", a.id, "accept");
      const r = await ride(there.id);
      expect(r).toMatchObject({ dropoff_label: "Park", fare_is_estimate: false });
      expect(Number(r.fare)).toBe(18);
    } finally {
      await h.admin("update public.profiles set master_id = null where user_id = $1", [U.client]);
    }
  });

  it("the proposer follows the account when it moves to another phone (redeem_transfer re-keys proposed_by)", async () => {
    const NEW = "00000000-0000-4000-8000-000000000310";
    await h.addUser(NEW);
    const a = await appt(2 * 24 * 60, { client: "other" });
    await propose("other", a.id, { kind: "move", durationMin: 120 });
    const { code: t } = await call<Json>("other", "siosia_create_transfer");
    await h.call(NEW, "siosia_redeem_transfer", [t, "dev-new", false]);
    expect((await h.admin("select proposed_by from public.appointment_changes where appointment_id = $1", [a.id])).rows[0].proposed_by).toBe(NEW);
    expect((await h.call<Json>(NEW, "siosia_get_appointment", [a.id])).change).toMatchObject({ mine: true, by: "client" });
    expect((await h.call<Json>(NEW, "siosia_withdraw_change", [a.id])).change).toBeNull();
  });
});

// 2.14.1 (2026-11-03): moving an appointment into the past (FR-342–345, V96). Twins in change.test.
describe("2.14.1 moves into the past (FR-342–345, V96)", () => {
  const DAY = 24 * 60 * MIN;
  const lapse = async (apptId: unknown) =>
    (await h.admin(
      "select extract(epoch from expires_at - created_at) as s from public.appointment_changes where appointment_id = $1 and status = 'proposed'",
      [apptId]
    )).rows[0]?.s;

  it("the windows: accepted at any time, start within [now − 30 d, now + maxDays], a start ahead keeps the lead; done until 30 d after its end, new end ≤ now", async () => {
    const a = await appt(2 * 24 * 60);
    expect(await code(propose("client", a.id, { kind: "move", startsAt: Date.now() - 30 * DAY - 5 * MIN, durationMin: 120 }))).toBe("bad_time");
    expect(await code(propose("client", a.id, { kind: "move", startsAt: Date.now() + 10 * MIN }))).toBe("bad_time");
    expect(await code(propose("client", a.id, { kind: "move", startsAt: Date.now() - 30 * DAY + 5 * MIN, durationMin: 120 }))).toBe("no error");
    // into the past: lapses 7 days after it was proposed (FR-344)
    const v = await propose("client", a.id, { kind: "move", startsAt: Date.now() - 180 * MIN, durationMin: 120 });
    expect(v.change).toMatchObject({ kind: "move", durationMin: 120, rides: [] });
    expect(Number(await lapse(a.id))).toBe(7 * 24 * 3600);
    // a done one
    const b = await appt(2 * 24 * 60 + 600);
    await endAgo(b.id, 60);
    expect((await getAppt("client", b.id)).status).toBe("done");
    // stays in the past: its new end ≤ now
    expect(await code(propose("client", b.id, { kind: "move", startsAt: Date.now() - 60 * MIN, durationMin: 120 }))).toBe("bad_time");
    expect(await code(propose("client", b.id, { kind: "move", startsAt: Date.now() + 2 * DAY }))).toBe("bad_time");
    expect(await code(propose("client", b.id, { kind: "move", startsAt: Date.now() - 300 * MIN, durationMin: 45 }))).toBe("bad_duration");
    // touches no rides: no pickups for it
    expect(await code(propose("client", b.id, {
      kind: "move", startsAt: Date.now() - 300 * MIN, pickups: [{ leg: "there", pickup: NEWHOME, estKm: 5, estMin: 12 }]
    }))).toBe("bad_leg");
    const d = await propose("client", b.id, { kind: "move", startsAt: Date.now() - 300 * MIN, durationMin: 120 });
    expect(d.change).toMatchObject({ kind: "move", durationMin: 120, rides: [] });
    expect(Number(await lapse(b.id))).toBe(7 * 24 * 3600);
    await withdraw("client", b.id);
    // 29 days after its end: still; 31 days: window_closed
    await endAgo(b.id, 29 * 24 * 60);
    expect(await code(propose("siosia", b.id, { kind: "move", startsAt: Date.now() - 29 * DAY - 300 * MIN, durationMin: 120 }))).toBe("no error");
    await withdraw("siosia", b.id);
    await endAgo(b.id, 31 * 24 * 60);
    expect(await code(propose("siosia", b.id, { kind: "move", startsAt: Date.now() - 29 * DAY, durationMin: 120 }))).toBe("window_closed");
    // neither accepted nor done
    const r = await appt(3 * 24 * 60, { accept: false });
    expect(await code(propose("client", r.id, { kind: "move", startsAt: Date.now() - 180 * MIN }))).toBe("illegal_transition");
    await call("client", "siosia_cancel_appointment", [a.id, null, "one"]);
    expect(await code(propose("client", a.id, { kind: "move", startsAt: Date.now() - 180 * MIN }))).toBe("illegal_transition");
  });

  it("an accepted one moved wholly into the past is done in the same step: its end, price, first summary; rides that cannot follow are cancelled (FR-343)", async () => {
    const a = await appt(2 * 24 * 60);
    const s = Number(a.startsAt);
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [a.id]);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    await call("driver", "siosia_claim_booking", [there.id]);
    const newStart = Date.now() - 240 * MIN;
    const v = await propose("client", a.id, { kind: "move", startsAt: newStart, durationMin: 120 });
    expect((v.change as Json).price).toBe(80);
    expect(((v.change as Json).rides as Json[])[0]).toMatchObject({ rideId: there.id, effect: "cancel", to: null });
    await clearOutbox();
    const ok = await answerCh("siosia", a.id, "accept");
    expect(ok).toMatchObject({ status: "done", durationMin: 120, price: 80, actualMin: null, change: null, cost: { minutes: 120, total: 80 } });
    expect(Math.abs(Number(ok.startsAt) - newStart)).toBeLessThan(1000);
    const row = (await h.admin("select starts_at, ended_at, summary_sent from public.appointments where id = $1", [a.id])).rows[0];
    expect(ms(row.ended_at)).toBe(ms(row.starts_at) + 120 * MIN);
    expect(row.summary_sent).toBe(true);
    expect(await ride(there.id)).toMatchObject({ status: "cancelled", cancelled_by: "system", cancel_reason: "appointment_changed" });
    expect(await sent()).toEqual([
      "appt_change_accepted>client", "appt_summary>client", "appt_summary>fam", "appt_summary>siosia", "booking_cancelled>driver",
      // 2.18 (FR-402, APT-3): the passenger is told too
      "ride_cancelled>client"
    ]);
    expect((await outbox()).find((r) => r.kind === "appt_summary")!.params).toMatchObject({ minutes: 120, total: 80, corrected: false });
    // the summary once: the sweep sends none again
    await clearOutbox();
    await sweep();
    expect(await sent("appt_summary")).toEqual([]);
  });

  it("the provider's time is checked only for a target still ahead or under way", async () => {
    // (Ewa's account moved to another phone in the review cases above: Karol asks)
    const busy = await call<Json>("driver2", "siosia_request_service", ["childcare", pub.siosia, at(4 * 24 * 60), 360, SCHOOL, "", null]);
    await call("siosia", "siosia_answer_appointment", [busy.id, "accept"]);
    await shift(busy.id, -300); // under way: now − 5 h … now + 1 h
    const a = await appt(2 * 24 * 60);
    await propose("client", a.id, { kind: "move", startsAt: Date.now() - 30 * MIN, durationMin: 120 });
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("overlap");
    await propose("client", a.id, { kind: "move", startsAt: Date.now() - 240 * MIN, durationMin: 120 });
    expect(await answerCh("siosia", a.id, "accept")).toMatchObject({ status: "done", durationMin: 120 });
  });

  it("a done one: new start, length and place, its correction cleared, price by the rate, a corrected summary, no ride touched", async () => {
    const b = await appt(2 * 24 * 60 + 600);
    const s = Number(b.startsAt);
    const there = await book("client", iso(s - 30 * MIN), b.id, "there");
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [b.id]);
    await endAgo(b.id, 60);
    await h.admin("update public.appointments set actual_min = 150 where id = $1", [b.id]);
    await clearOutbox();
    const newStart = Date.now() - 6 * 60 * MIN;
    const v = await propose("siosia", b.id, { kind: "move", startsAt: newStart, durationMin: 240, place: PARK });
    expect(v.change).toMatchObject({ durationMin: 240, place: PARK, price: 160, rides: [] });
    const done = await answerCh("client", b.id, "accept");
    expect(done).toMatchObject({
      status: "done", durationMin: 240, actualMin: null, place: PARK, price: 160, change: null, cost: { minutes: 240, total: 160 }
    });
    expect(Math.abs(Number(done.startsAt) - newStart)).toBeLessThan(1000);
    const row = (await h.admin("select starts_at, ended_at from public.appointments where id = $1", [b.id])).rows[0];
    expect(ms(row.ended_at)).toBe(ms(row.starts_at) + 240 * MIN);
    expect(await sent()).toEqual(["appt_change_accepted>siosia", "appt_change_proposed>client", "appt_summary>client", "appt_summary>fam"]);
    expect((await outbox()).find((r) => r.kind === "appt_summary")!.params).toMatchObject({ minutes: 240, total: 160, corrected: true });
    expect(await ride(there.id)).toMatchObject({ status: "scheduled" });
    expect(ms((await ride(there.id)).scheduled_for)).toBe(s - 30 * MIN);
    // a fixed price stays
    await h.admin("update public.appointments set rate = null, price = 100 where id = $1", [b.id]);
    await propose("siosia", b.id, { kind: "move", startsAt: Date.now() - 8 * 60 * MIN, durationMin: 120 });
    expect(await answerCh("client", b.id, "accept")).toMatchObject({ durationMin: 120, price: 100 });
    // checked again at accepting: past 30 days after its end by now → window_closed
    await propose("siosia", b.id, { kind: "move", startsAt: Date.now() - 10 * 60 * MIN, durationMin: 120 });
    await h.admin("update public.appointments set ended_at = now() - interval '31 days' where id = $1", [b.id]);
    expect(await code(answerCh("client", b.id, "accept"))).toBe("window_closed");
  });

  it("lapse and the sweep: a past move survives its appointment becoming done and is accepted then; 7 days on it expires; a move ahead of a started one lapses by its own start (FR-344)", async () => {
    const a = await appt(2 * 24 * 60);
    await propose("client", a.id, { kind: "move", startsAt: Date.now() - 6 * 60 * MIN, durationMin: 120 });
    await endAgo(a.id, 10);
    expect((await getAppt("client", a.id)).status).toBe("done");
    expect(await changes(a.id)).toEqual(["proposed:client"]);
    expect(await answerCh("siosia", a.id, "accept")).toMatchObject({ status: "done", durationMin: 120, actualMin: null });
    const b = await appt(2 * 24 * 60 + 600);
    await propose("client", b.id, { kind: "move", startsAt: Date.now() - 6 * 60 * MIN, durationMin: 120 });
    await h.admin("update public.appointment_changes set expires_at = now() - interval '1 second' where appointment_id = $1", [b.id]);
    await sweep();
    expect(await changes(b.id)).toEqual(["expired:client"]);
    // under way, moved ahead: the booking lead before the new start (never the start already past) —
    // 2.18 (FR-401, APT-2): at the booked end at the latest
    const c = await appt(3 * 24 * 60);
    await shift(c.id, -30);
    const next = Date.now() + 2 * DAY;
    const v = await propose("client", c.id, { kind: "move", startsAt: next });
    expect(Math.abs(Number((v.change as Json).expiresAt) - Number(v.endsAt))).toBeLessThan(1000);
    await sweep();
    expect(await changes(c.id)).toEqual(["proposed:client"]);
  });
});

// 2.14.2 (2026-11-04): a ride under way warns, never blocks (FR-346, V97). Twins in change.test.
describe("2.14.2 a ride under way warns, never blocks (FR-346, V97)", () => {
  const HOUR = 60 * MIN;
  /** The ride exactly as it was: status, time, places, fare, driver. */
  const snap = async (id: unknown) => {
    const r = await ride(id);
    return {
      status: r.status, scheduledFor: ms(r.scheduled_for), dispatchStartedAt: ms(r.dispatch_started_at),
      pickup: [r.pickup_lat, r.pickup_lng, r.pickup_label], dropoff: [r.dropoff_lat, r.dropoff_lng, r.dropoff_label],
      fare: Number(r.fare), driverId: r.driver_id
    };
  };
  const driverPushes = async () =>
    (await outbox()).filter((p) => p.kind === "booking_moved" || p.kind === "booking_cancelled" || p.kind === "booking_new");
  const startOf = async (id: unknown) => ms((await h.admin("select starts_at from public.appointments where id = $1", [id])).rows[0].starts_at);
  const rides = async (who: Who, id: unknown) => ((await getAppt(who, id)).change as Json).rides as Json[];

  it("during the event, the back ride already requested: a longer session is proposed and accepted, the ride untouched", async () => {
    const a = await appt(60);
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [a.id]);
    const back = await book("client", iso(Number(a.startsAt) + 180 * MIN), a.id, "back", HOME, PARK);
    // 15 min before the end: the unclaimed booking has opened to dispatch
    await shift(a.id, -165);
    const s = await startOf(a.id);
    await h.admin("update public.rides set scheduled_for = $2 where id = $1", [back.id, iso(s + 180 * MIN)]);
    await dispatch(back.id, "requested");
    const before = await snap(back.id);
    expect(await code(propose("client", a.id, { kind: "length", minutes: 240 }))).toBe("no error");
    for (const who of ["client", "siosia"] as Who[])
      expect(await rides(who, a.id)).toEqual([
        expect.objectContaining({ rideId: back.id, leg: "back", effect: "underway", from: s + 180 * MIN, to: s + 180 * MIN })
      ]);
    // FR-114: nothing re-placed, so no new places or fare even for the passenger
    expect((await rides("client", a.id))[0]).not.toHaveProperty("pickup");
    await clearOutbox();
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
    expect(await getAppt("client", a.id)).toMatchObject({ status: "accepted", durationMin: 240, price: 160 });
    expect(await snap(back.id)).toEqual(before);
    expect(await driverPushes()).toEqual([]);
    expect(await sent()).toEqual(["appt_change_accepted>client"]);
  });

  it("the there ride accepted, then arrived, while the appointment is moved earlier: underway, accepted, driver not told", async () => {
    const a = await appt(2 * 60);
    const there = await book("client", iso(Number(a.startsAt) - 30 * MIN), a.id, "there");
    await call("driver", "siosia_claim_booking", [there.id]);
    // an hour on: the claimed booking starts (leadMin before its time)
    await travel(a.id, 60);
    await sweep();
    expect((await ride(there.id)).status).toBe("accepted");
    const s = await startOf(a.id);
    // earlier by 90 min: a scheduled ride would be cancelled (too soon); this one stays as booked
    await propose("siosia", a.id, { kind: "move", startsAt: s - 90 * MIN });
    expect((await rides("client", a.id))[0]).toMatchObject({ rideId: there.id, effect: "underway", to: ms((await ride(there.id)).scheduled_for) });
    await dispatch(there.id, "arrived");
    const before = await snap(there.id);
    expect(before.status).toBe("arrived");
    await clearOutbox();
    expect(await code(answerCh("client", a.id, "accept"))).toBe("no error");
    const after = await getAppt("client", a.id);
    expect(after.status).toBe("accepted");
    expect(Number(after.startsAt)).toBe(s - 90 * MIN);
    expect(await snap(there.id)).toEqual(before);
    expect(await driverPushes()).toEqual([]);
  });

  it("a ride being driven (in_progress) is listed as underway and left alone", async () => {
    const a = await appt(90);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - 30 * MIN), a.id, "there");
    await call("driver", "siosia_claim_booking", [there.id]);
    await dispatch(there.id, "in_progress");
    const before = await snap(there.id);
    await propose("client", a.id, { kind: "move", startsAt: s + HOUR });
    expect(await rides("siosia", a.id)).toEqual([expect.objectContaining({ rideId: there.id, effect: "underway", mine: false })]);
    expect((await rides("client", a.id))[0]).toMatchObject({ effect: "underway", mine: true });
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
    expect(Number((await getAppt("client", a.id)).startsAt)).toBe(s + HOUR);
    expect(await snap(there.id)).toEqual(before);
  });

  it("a new pickup for my ride already under way is refused (ride_started); one booked ahead still follows the 2.14 rules", async () => {
    const a = await appt(5 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - HOUR), a.id, "there");
    const back = await book("client", iso(s + 185 * MIN), a.id, "back", HOME, PARK);
    await call("driver", "siosia_claim_booking", [there.id]);
    await dispatch(there.id, "accepted");
    const pick = (leg: string) => ({ kind: "move", pickups: [{ leg, pickup: SCHOOL, estKm: 3, estMin: 9, fareIsEstimate: true }] });
    expect(await code(propose("client", a.id, pick("there")))).toBe("ride_started");
    // someone else's ride on that leg is still forbidden, before anything else
    expect(await code(propose("siosia", a.id, pick("there")))).toBe("forbidden");
    expect(await changes(a.id)).toEqual([]);
    // the back ride is still booked ahead: its pickup is fine, and the there ride shows underway
    await propose("client", a.id, { ...pick("back"), startsAt: s + HOUR });
    const rs = await rides("client", a.id);
    expect(rs.map((x) => [x.rideId, x.effect])).toEqual([
      [there.id, "underway"],
      [back.id, "move"]
    ]);
    expect(rs[1]).toMatchObject({ pickup: SCHOOL, to: s + 185 * MIN + HOUR });
    const before = await snap(there.id);
    await answerCh("siosia", a.id, "accept");
    expect(await snap(there.id)).toEqual(before);
    expect(await ride(back.id)).toMatchObject({ status: "scheduled", pickup_label: SCHOOL.label, pickup_lat: SCHOOL.lat });
    expect(ms((await ride(back.id)).scheduled_for)).toBe(s + 185 * MIN + HOUR);
  });

  it("my pickup proposed while booked, the ride dispatched before accepting: accepted, the ride keeps its pickup", async () => {
    const a = await appt(5 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - HOUR), a.id, "there");
    await propose("client", a.id, {
      kind: "move", startsAt: s + 30 * MIN, pickups: [{ leg: "there", pickup: NEWHOME, estKm: 3, estMin: 9, fareIsEstimate: true }]
    });
    expect((await rides("client", a.id))[0]).toMatchObject({ effect: "move", pickup: NEWHOME });
    // the unclaimed booking opens to dispatch
    await dispatch(there.id, "requested");
    expect((await rides("client", a.id))[0]).toMatchObject({ effect: "underway" });
    expect((await rides("client", a.id))[0]).not.toHaveProperty("pickup");
    const before = await snap(there.id);
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
    expect(await snap(there.id)).toEqual(before);
    expect((await ride(there.id)).pickup_label).toBe(HOME.label);
  });

  it("scheduled rides still follow or are cancelled beside one under way; a move into the past leaves the one under way too", async () => {
    const a = await appt(5 * 60);
    const there = await book("client", iso(Number(a.startsAt) - HOUR), a.id, "there");
    const mine = await book("siosia", iso(Number(a.startsAt) - 20 * MIN), a.id, "there", PARK, HOME);
    const back = await book("client", iso(Number(a.startsAt) + 185 * MIN), a.id, "back", HOME, PARK);
    await call("driver", "siosia_claim_booking", [back.id]);
    await call("driver2", "siosia_claim_booking", [there.id]);
    // the there ride's driver sets off; the provider's own is still booked
    await travel(a.id, 3 * 60 + 31);
    await sweep();
    expect([(await ride(there.id)).status, (await ride(mine.id)).status]).toEqual(["accepted", "scheduled"]);
    const s = await startOf(a.id);
    const [thereAt, backAt] = [ms((await ride(there.id)).scheduled_for), ms((await ride(back.id)).scheduled_for)];
    // earlier by 2 h (a start already behind us, 2.14.1): the provider's own ride (at s − 20) would now
    // be too soon → cancelled; the back ride follows the end
    await propose("client", a.id, { kind: "move", startsAt: s - 2 * HOUR });
    expect((await rides("siosia", a.id)).map((x) => [x.rideId, x.effect])).toEqual([
      [there.id, "underway"],
      [mine.id, "cancel"],
      [back.id, "move"]
    ]);
    await clearOutbox();
    await answerCh("siosia", a.id, "accept");
    expect(await ride(there.id)).toMatchObject({ status: "accepted", driver_id: U.driver2 });
    expect(ms((await ride(there.id)).scheduled_for)).toBe(thereAt);
    expect(await ride(mine.id)).toMatchObject({ status: "cancelled", cancel_reason: "appointment_changed" });
    expect(await ride(back.id)).toMatchObject({ status: "scheduled", driver_id: U.driver });
    expect(ms((await ride(back.id)).scheduled_for)).toBe(backAt - 2 * HOUR);
    const out = await outbox();
    expect(out.filter((p) => p.kind === "booking_moved").map((p) => [p.who, p.ride_id, p.params.dropped])).toEqual([["driver", back.id, false]]);
    expect(out.some((p) => (p.kind === "booking_moved" || p.kind === "booking_cancelled") && p.who === "driver2")).toBe(false);
    // 2.14.1 into the past: done at once; the ride under way stays, the booked back ride is cancelled
    await propose("siosia", a.id, { kind: "move", startsAt: Date.now() - 24 * HOUR });
    expect((await rides("client", a.id)).map((x) => [x.rideId, x.effect])).toEqual([
      [there.id, "underway"],
      [back.id, "cancel"]
    ]);
    await answerCh("client", a.id, "accept");
    expect((await getAppt("client", a.id)).status).toBe("done");
    expect(await ride(there.id)).toMatchObject({ status: "accepted", driver_id: U.driver2 });
    expect((await ride(back.id)).status).toBe("cancelled");
  });

  // Review fix: at accepting, a pickup whose ride of mine is no longer live is never a refusal (FR-346).
  const pickThere = (s: number) => ({
    kind: "move", startsAt: s + 3 * HOUR, pickups: [{ leg: "there", pickup: NEWHOME, estKm: 3, estMin: 9, fareIsEstimate: true }]
  });

  for (const end of ["expired", "completed"] as const)
    it(`my pickup proposed while booked; the ride is dispatched and then ${end} before accepting: accepted, the ride left as it is`, async () => {
      const a = await appt(5 * 60);
      const s = Number(a.startsAt);
      const there = await book("client", iso(s - HOUR), a.id, "there");
      expect(await code(propose("client", a.id, pickThere(s)))).toBe("no error");
      await dispatch(there.id, "requested");
      await h.admin("update public.rides set status = $2::text, ended_at = now() where id = $1", [there.id, end]);
      expect((await getAppt("client", a.id)).change).toMatchObject({ rides: [] });
      const before = await snap(there.id);
      expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
      expect(await getAppt("client", a.id)).toMatchObject({ status: "accepted" });
      expect(await startOf(a.id)).toBe(s + 3 * HOUR);
      expect(await snap(there.id)).toEqual(before);
    });

  it("my pickup proposed while booked; I cancel that ride and the other party has one on the leg: accepted, not forbidden", async () => {
    const a = await appt(5 * 60);
    const s = Number(a.startsAt);
    const there = await book("client", iso(s - HOUR), a.id, "there");
    const theirs = await book("siosia", iso(s - 20 * MIN), a.id, "there", PARK, HOME);
    await propose("client", a.id, pickThere(s));
    await call("client", "siosia_cancel_ride", [there.id, null]);
    expect((await ride(there.id)).status).toBe("cancelled");
    // proposing it now is still refused: the leg's live ride is someone else's (the pending one stays)
    expect(await code(propose("client", a.id, { ...pickThere(s), startsAt: s + 4 * HOUR }))).toBe("forbidden");
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("no error");
    expect(await startOf(a.id)).toBe(s + 3 * HOUR);
    // the other party's ride follows the start with its own places; mine stays cancelled
    expect(await ride(theirs.id)).toMatchObject({ status: "scheduled", pickup_label: PARK.label, dropoff_label: HOME.label });
    expect(ms((await ride(theirs.id)).scheduled_for)).toBe(s - 20 * MIN + 3 * HOUR);
    expect((await ride(there.id)).status).toBe("cancelled");
  });

  it("the view's underway is the server's: a booking held past its lead (still scheduled) is not and still follows; once started it is", async () => {
    const a = await appt(5 * 60);
    const there = await book("client", iso(Number(a.startsAt) - HOUR), a.id, "there");
    await call("driver", "siosia_claim_booking", [there.id]);
    expect(((await getAppt("client", a.id)).rides as Json[])[0]).toMatchObject({ rideId: there.id, status: "confirmed", underway: false });
    // the driver is still on another trip when the booking's lead comes: it is held, still scheduled
    const busy = (
      await h.admin(
        "insert into public.rides select (jsonb_populate_record(null::public.rides, to_jsonb(r) || jsonb_build_object(" +
          "'id', gen_random_uuid(), 'rider_id', $2::uuid, 'appointment_id', null, 'leg', null, 'status', 'in_progress', 'scheduled_for', null))).*" +
          " from public.rides r where r.id = $1 returning id",
        [there.id, U.other]
      )
    ).rows[0].id;
    await travel(a.id, 3 * 60 + 31);
    await sweep();
    for (const who of ["client", "siosia"] as Who[])
      expect(((await getAppt(who, a.id)).rides as Json[])[0]).toMatchObject({ status: "confirmed", underway: false });
    expect((await ride(there.id)).status).toBe("scheduled");
    const s = await startOf(a.id);
    await propose("siosia", a.id, { kind: "move", startsAt: s + HOUR });
    expect((await rides("client", a.id))[0]).toMatchObject({ rideId: there.id, effect: "move" });
    await withdraw("siosia", a.id);
    // the other trip ends: the booking starts → underway, and a change leaves it as booked
    await h.admin("update public.rides set status = 'completed', ended_at = now() where id = $1", [busy]);
    await sweep();
    expect((await ride(there.id)).status).toBe("accepted");
    expect(((await getAppt("siosia", a.id)).rides as Json[])[0]).toMatchObject({ status: "confirmed", underway: true });
    await propose("siosia", a.id, { kind: "move", startsAt: s + HOUR });
    expect((await rides("client", a.id))[0]).toMatchObject({ rideId: there.id, effect: "underway" });
  });
});
