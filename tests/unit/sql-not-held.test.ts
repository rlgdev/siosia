// @vitest-environment node
// Siosia 2.18 part 2 against the REAL SQL migration in PGlite — the twins of not-held.test.ts (V19):
// "it did not take place" (FR-400), a move proposed while it runs lapses at the booked end (FR-401),
// the passenger told when a change cancels their ride (FR-402), lapses / withdrawals told and traced
// (FR-403), Accept by the proposal's id (FR-404), the horizon and length checks (FR-405), windows from a
// move into the past (FR-406), series expiry (FR-407), series rides at the date's place and 0 km
// (FR-408), rides not booked for want of room (FR-409). SQL has no fake clock: rows are shifted.

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHarness, errorOf, MIGRATION, type Json, type SqlHarness } from "./sql-harness";

const U = {
  client: "00000000-0000-4000-8000-000000000501",
  siosia: "00000000-0000-4000-8000-000000000502",
  driver: "00000000-0000-4000-8000-000000000503",
  fam: "00000000-0000-4000-8000-000000000504"
};
type Who = keyof typeof U;
const NAMES: Record<Who, string> = { client: "Toria", siosia: "Siosia", driver: "Roman", fam: "Ań" };

const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL = { lat: 52.2478135, lng: 20.995617, label: "Krakowskie Przedmieście 26" };
const PARK = { lat: 52.2116, lng: 20.9825, label: "Park" };
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (min: number) => new Date(Date.now() + min * MIN).toISOString();
const ms = (v: unknown) => (v instanceof Date ? v.getTime() : Date.parse(String(v)));

let h: SqlHarness;
const pub = {} as Record<Who, string>;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const code = (p: Promise<unknown>) => errorOf(p);
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);

async function appt(startMin: number, o: { duration?: number; repeat?: Json; accept?: boolean } = {}) {
  const a = await call<Json>("client", "siosia_request_service",
    ["childcare", pub.siosia, at(startMin), o.duration ?? 180, SCHOOL, "", o.repeat ? JSON.stringify(o.repeat) : null]);
  if (o.accept !== false) await call("siosia", "siosia_answer_appointment", [a.id, "accept"]);
  return a;
}
const propose = (who: Who, id: unknown, input: unknown) => call<Json>(who, "siosia_propose_change", [id, JSON.stringify(input)]);
const answerCh = (who: Who, id: unknown, d: string, change?: unknown) =>
  change === undefined ? call<Json>(who, "siosia_answer_change", [id, d]) : call<Json>(who, "siosia_answer_change", [id, d, change]);
const withdraw = (who: Who, id: unknown) => call<Json>(who, "siosia_withdraw_change", [id]);
const getAppt = (who: Who, id: unknown) => call<Json>(who, "siosia_get_appointment", [id]);
const book = (who: Who, whenIso: string, apptId: unknown, leg: string | null, from = HOME, to = SCHOOL) =>
  call<Json>(who, "siosia_book_ride", [from, to, 3, 8, false, whenIso, apptId, leg]);
const row = async (id: unknown) => (await h.admin("select * from public.appointments where id = $1", [id])).rows[0];
const ride = async (id: unknown) => (await h.admin("select * from public.rides where id = $1", [id])).rows[0];
const outbox = async () =>
  ((await h.admin("select kind, user_id, params, ride_id from public.push_outbox order by id")).rows as { kind: string; user_id: string; params: Json; ride_id: string }[]).map(
    (r) => ({ ...r, who: name(r.user_id) })
  );
const sent = async (prefix = "") => (await outbox()).filter((r) => r.kind.startsWith(prefix)).map((r) => `${r.kind}>${r.who}`).sort();
const clearOutbox = () => h.admin("delete from public.push_outbox");
const sweep = () => h.admin("select public.siosia_sweep()");
/** Started `agoMin` minutes ago (still accepted). */
const startedAgo = (id: unknown, agoMin: number) =>
  h.admin("update public.appointments set starts_at = now() - make_interval(mins => $2), requested_at = now() - interval '30 days' where id = $1", [id, agoMin]);
/** Ended `agoMin` minutes ago; the sweep makes it done (ended_at = its end). */
const endAgo = async (id: unknown, agoMin: number) => {
  await h.admin(
    "update public.appointments set starts_at = now() - make_interval(mins => duration_min + $2), requested_at = now() - interval '30 days'," +
      " ended_at = case when status = 'done' then now() - make_interval(mins => $2) end where id = $1",
    [id, agoMin]
  );
  await sweep();
};

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  for (const k of Object.keys(U) as Who[]) {
    await h.onboard(U[k], NAMES[k], k === "driver");
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
    await call(k, "siosia_save_push", [`https://web.push.apple.com/${k}`, "p".repeat(40), "a".repeat(16)]);
  }
  await call("siosia", "siosia_set_offers", [["learning", "childcare"]]);
  await call("client", "siosia_family_invite", [pub.fam]);
  const inc = (await call<Json>("fam", "siosia_family")).incoming as Json[];
  await call("fam", "siosia_family_answer", [inc[0].id, "join"]);
}, 120_000);

beforeEach(async () => {
  await h.db.exec(
    "delete from public.rides; delete from public.appointments; delete from public.appointment_series; delete from public.push_outbox;" +
      " delete from public.notifications; delete from public.settlement_items; delete from public.settlements;" +
      " update public.app_config set booking_max_open = 12 where id = 1;"
  );
});

describe("it did not take place (FR-400, PAY-6, V139)", () => {
  it("from the start on, the two parties only; the other party asked; accepted it leaves costs, its rides as they are", async () => {
    const a = await appt(60);
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [a.id]);
    const back = await book("client", at(60 + 190), a.id, "back", SCHOOL, HOME);
    expect(await code(propose("client", a.id, { kind: "not_held" }))).toBe("illegal_transition");
    await startedAgo(a.id, 30);
    // 2.20 (FR-412): a stranger may not (the client's family may: its side — see sql-change.test.ts)
    expect(await code(propose("driver", a.id, { kind: "not_held" }))).toBe("not_found");
    expect(await code(propose("client", a.id, { kind: "not_held", note: "x".repeat(201) }))).toBe("bad_input");
    await clearOutbox();
    const v = await propose("client", a.id, { kind: "not_held", note: " she was ill " });
    expect(v.change).toMatchObject({ kind: "not_held", mine: true, price: 0, rides: [], note: "she was ill", durationMin: 180, minutes: null });
    expect(Math.abs(Number((v.change as Json).expiresAt) - (Date.now() + 7 * DAY))).toBeLessThan(5000);
    expect(await sent()).toEqual(["appt_change_proposed>siosia"]);
    expect((await outbox())[0].params).toMatchObject({ change: "not_held", who: "Toria", text: "she was ill" });
    await clearOutbox();
    // an app before 2.18 (the 2-argument form) cannot show "it did not take place": its Accept is refused
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("changed");
    expect((await row(a.id)).status).toBe("accepted");
    expect(await sent()).toEqual([]);
    const ok = await answerCh("siosia", a.id, "accept", (v.change as Json).id);
    expect(ok).toMatchObject({ status: "not_held", cost: null, change: null });
    expect(Math.abs(ms((await row(a.id)).ended_at) - Date.now())).toBeLessThan(5000);
    expect(await sent()).toEqual(["appt_change_accepted>client"]);
    expect((await outbox())[0].params).toMatchObject({ change: "not_held", who: "Siosia" });
    expect((await ride(back.id)).status).toBe("scheduled");
    // the sweep never makes it done; History lists it; nothing to settle; no rating
    await h.admin("update public.appointments set starts_at = now() - interval '5 hours' where id = $1", [a.id]);
    await sweep();
    expect((await row(a.id)).status).toBe("not_held");
    const hist = await call<Json[]>("client", "siosia_timeline");
    expect(hist.some((x) => (x.appointment as Json | undefined)?.id === a.id)).toBe(true);
    expect((await call<Json>("client", "siosia_report", [null, "me"])).due).toEqual([]);
    expect(await code(call("client", "siosia_rate_appointment", [a.id, 5, ""]))).toBe("illegal_transition");
    // the conversation's event line and topic chip
    const ev = (await h.admin("select public.siosia_topic_events($1, null, $2) as e", [a.id, U.client])).rows[0].e as Json[];
    expect(ev.filter((x) => x.kind === "change")).toEqual([expect.objectContaining({ by: "me", change: expect.objectContaining({ kind: "not_held", status: "accepted" }) })]);
    expect((await h.admin("select public.siosia_topic_status($1, null) as s", [a.id])).rows[0].s).toBe("cancelled");
  });

  it("a done one until 30 days after its end; the lapse never past that; a counter of theirs is declined", async () => {
    const a = await appt(60);
    await endAgo(a.id, 29 * 24 * 60);
    expect((await row(a.id)).status).toBe("done");
    await propose("siosia", a.id, { kind: "move", startsAt: ms((await row(a.id)).starts_at) - HOUR });
    await clearOutbox();
    const v = await propose("client", a.id, { kind: "not_held" });
    expect(Math.abs(Number((v.change as Json).expiresAt) - (Date.now() + DAY))).toBeLessThan(5000);
    expect(await sent()).toEqual(["appt_change_declined>siosia", "appt_change_proposed>siosia"]);
    await h.admin("update public.appointments set ended_at = now() - interval '31 days' where id = $1", [a.id]);
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("window_closed");
    await h.admin("delete from public.appointment_changes where appointment_id = $1", [a.id]);
    expect(await code(propose("client", a.id, { kind: "not_held" }))).toBe("window_closed");
  });

  it("already settled by a dobry Pancio: what it settled is owed back, its tip with it (2.16 rules)", async () => {
    const a = await appt(60);
    await h.admin("update public.appointments set rate = 40, price = 120 where id = $1", [a.id]);
    await endAgo(a.id, 60);
    await call("client", "siosia_tip_appointment", [a.id, 10]);
    await call("siosia", "siosia_settle_up", [pub.client]);
    expect(Number((await row(a.id)).settled_amount)).toBe(130);
    const nh = await propose("siosia", a.id, { kind: "not_held" });
    await answerCh("client", a.id, "accept", (nh.change as Json).id);
    expect((await row(a.id)).status).toBe("not_held");
    expect(await call<Json[]>("siosia", "siosia_due_items", [pub.client])).toEqual([
      expect.objectContaining({ kind: "appointment", id: a.id, amount: -130, tip: 0, direction: "in", changed: true })
    ]);
    expect((await call<Json>("client", "siosia_report", [null, "me"])).due).toEqual([expect.objectContaining({ net: 130 })]);
    expect((await call<Json>("siosia", "siosia_report", [null, "me"])).due).toEqual([expect.objectContaining({ net: -130 })]);
    expect((await getAppt("client", a.id)).pay).toMatchObject({ due: true });
    await call("client", "siosia_settle_up", [pub.siosia]);
    expect(Number((await row(a.id)).settled_amount)).toBe(0);
    expect(await call<Json[]>("siosia", "siosia_due_items", [pub.client])).toEqual([]);
    expect((await getAppt("client", a.id)).pay).toMatchObject({ due: false });
  });
});

describe("change proposals (FR-401–405)", () => {
  it("APT-2: a move ahead proposed while it runs lapses at the booked end, its proposer told", async () => {
    const a = await appt(60);
    await startedAgo(a.id, 90);
    const v = await propose("client", a.id, { kind: "move", startsAt: Date.now() + 2 * DAY });
    expect(Math.abs(Number((v.change as Json).expiresAt) - Number(v.endsAt))).toBeLessThan(1000);
    await clearOutbox();
    await h.admin("update public.appointments set starts_at = now() - interval '181 minutes' where id = $1", [a.id]);
    await h.admin("update public.appointment_changes set expires_at = now() - interval '1 minute' where appointment_id = $1", [a.id]);
    await sweep();
    expect((await row(a.id)).status).toBe("done");
    expect(await sent("appt_change")).toEqual(["appt_change_lapsed>client"]);
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("illegal_transition");
    // one proposed before 2.18 (its lapse at the booking lead before the new start): the re-run moves it to the booked end
    const b = await appt(5 * 60);
    await startedAgo(b.id, 30);
    await propose("client", b.id, { kind: "move", startsAt: Date.now() + 2 * DAY });
    await h.admin("update public.appointment_changes set expires_at = now() + interval '2 days' where appointment_id = $1", [b.id]);
    await h.db.exec(MIGRATION);
    const end = ms((await row(b.id)).starts_at) + 180 * MIN;
    expect(ms((await h.admin("select expires_at from public.appointment_changes where appointment_id = $1", [b.id])).rows[0].expires_at)).toBe(end);
  });

  it("APT-3: a ride the change leaves too little time for is cancelled — its passenger and driver told (push and bell)", async () => {
    const a = await appt(4 * 60);
    const there = await book("siosia", at(3 * 60), a.id, "there");
    await call("driver", "siosia_claim_booking", [there.id]);
    await propose("client", a.id, { kind: "move", startsAt: Date.now() + 60 * MIN });
    await clearOutbox();
    await answerCh("siosia", a.id, "accept");
    expect(await ride(there.id)).toMatchObject({ status: "cancelled", cancel_reason: "appointment_changed" });
    expect(await sent()).toEqual(["appt_change_accepted>client", "booking_cancelled>driver", "ride_cancelled>siosia"]);
    expect((await outbox()).find((r) => r.kind === "ride_cancelled")).toMatchObject({
      ride_id: there.id, params: { by: "system", reason: "appointment_changed", pickup: HOME.label, driver: "Roman" }
    });
    const bell = (await call<Json>("siosia", "siosia_notifications")).items as Json[];
    expect(bell.some((n) => n.kind === "ride_cancelled")).toBe(true);
  });

  it("CH-12: a lapse tells the proposer, a withdrawal the other party; the appointment keeps a one-line trace", async () => {
    const a = await appt(2 * 24 * 60);
    const start = Number(a.startsAt);
    await propose("client", a.id, { kind: "move", startsAt: start + HOUR });
    expect((await getAppt("client", a.id)).changeTrace).toBeUndefined();
    await clearOutbox();
    await withdraw("client", a.id);
    expect(await sent()).toEqual(["appt_change_withdrawn>siosia"]);
    expect((await getAppt("siosia", a.id)).changeTrace).toMatchObject({ kind: "move", status: "withdrawn", by: "client", mine: false, startsAt: start + HOUR, durationMin: 180 });
    expect((await getAppt("client", a.id)).changeTrace).toMatchObject({ mine: true });
    expect((await getAppt("fam", a.id)).changeTrace).toBeDefined(); // 2.20: its side's trace
    await propose("siosia", a.id, { kind: "move", durationMin: 240 });
    await h.admin("update public.appointment_changes set expires_at = now() - interval '1 second' where appointment_id = $1 and status = 'proposed'", [a.id]);
    await clearOutbox();
    await sweep();
    expect(await sent("appt_change")).toEqual(["appt_change_lapsed>siosia"]);
    expect((await outbox()).find((r) => r.kind === "appt_change_lapsed")!.params).toMatchObject({ who: "Siosia", change: "move" });
    expect((await getAppt("client", a.id)).changeTrace).toMatchObject({ status: "expired", by: "provider", mine: false, durationMin: 240 });
    const b = await appt(3 * 24 * 60);
    await propose("client", b.id, { kind: "move", startsAt: Number(b.startsAt) + HOUR });
    await clearOutbox();
    await call("siosia", "siosia_cancel_appointment", [b.id, null, "one"]);
    expect(await sent("appt_change")).toEqual([]);
    expect((await getAppt("client", b.id)).changeTrace).toBeUndefined();
  });

  it("APT-6: Accept and Decline by the proposal on screen — another one pending now is changed; the 2-argument form as before", async () => {
    const a = await appt(2 * 24 * 60);
    const start = Number(a.startsAt);
    const first = (await propose("client", a.id, { kind: "move", startsAt: start + HOUR })).change as Json;
    await withdraw("client", a.id);
    await propose("client", a.id, { kind: "move", startsAt: start + 2 * HOUR });
    expect(await code(answerCh("siosia", a.id, "accept", first.id))).toBe("changed");
    expect(await code(answerCh("siosia", a.id, "decline", first.id))).toBe("changed");
    const second = (await getAppt("siosia", a.id)).change as Json;
    expect((await answerCh("siosia", a.id, "accept", second.id)).startsAt).toBe(start + 2 * HOUR);
    await propose("client", a.id, { kind: "move", startsAt: start + HOUR });
    expect((await answerCh("siosia", a.id, "accept")).startsAt).toBe(start + HOUR);
    // …but never "it did not take place", which that app cannot show; its Decline still works
    await startedAgo(a.id, 30);
    await propose("client", a.id, { kind: "not_held" });
    expect(await code(answerCh("siosia", a.id, "accept"))).toBe("changed");
    expect((await answerCh("siosia", a.id, "decline")).status).toBe("accepted");
  });

  it("APT-7: a start left as it is skips the 30-day horizon; APT-8: the current length is always allowed", async () => {
    const a = await appt(2 * 24 * 60);
    await h.admin("update public.appointments set starts_at = now() + interval '42 days' where id = $1", [a.id]);
    expect(await code(propose("client", a.id, { kind: "move", place: HOME }))).toBe("no error");
    const s42 = ms((await row(a.id)).starts_at);
    expect(await code(propose("client", a.id, { kind: "move", startsAt: s42 + HOUR }))).toBe("bad_time");
    const b = await appt(3 * 24 * 60);
    await h.admin("update public.appointments set duration_min = 195 where id = $1", [b.id]);
    expect(await code(propose("client", b.id, { kind: "move", startsAt: Number(b.startsAt) + HOUR }))).toBe("no error");
    expect(await code(propose("client", b.id, { kind: "move", durationMin: 225 }))).toBe("bad_duration");
  });
});

describe("windows, series and their rides (FR-406–409)", () => {
  it("APT-9: moved into the past, its rating and length count 24 h from the move", async () => {
    const a = await appt(60);
    await endAgo(a.id, 2 * 24 * 60);
    const start = ms((await row(a.id)).starts_at);
    await propose("client", a.id, { kind: "move", startsAt: start - DAY });
    await answerCh("siosia", a.id, "accept");
    const r = await row(a.id);
    expect(Math.abs(ms(r.recorded_at) - Date.now())).toBeLessThan(5000);
    expect(Math.abs(Number((await getAppt("client", a.id)).recordedAt) - Date.now())).toBeLessThan(5000);
    expect(await code(call("siosia", "siosia_set_actual", [a.id, 210]))).toBe("no error");
    expect(await code(propose("client", a.id, { kind: "length", minutes: 240 }))).toBe("no error");
    expect(await code(call("client", "siosia_rate_appointment", [a.id, 5, ""]))).toBe("no error");
    await h.admin("update public.appointments set recorded_at = now() - interval '25 hours' where id = $1", [a.id]);
    expect(await code(call("siosia", "siosia_rate_appointment", [a.id, 5, ""]))).toBe("window_closed");
    expect(await code(call("siosia", "siosia_set_actual", [a.id, 180]))).toBe("window_closed");
  });

  it("APT-10: a series whose first date was withdrawn expires at the earliest date still requested", async () => {
    const s = await appt(2 * 60, { duration: 120, repeat: { every: 1, count: 3 }, accept: false });
    const sid = (s.series as Json).id;
    await call("client", "siosia_cancel_appointment", [s.id, null, "one"]);
    await h.admin("update public.appointment_series set first_start = now() - interval '1 minute' where id = $1", [sid]);
    await h.admin("update public.appointments set starts_at = now() - interval '1 minute' where series_id = $1 and seq = 1", [sid]);
    await clearOutbox();
    await sweep();
    expect((await h.admin("select status from public.appointment_series where id = $1", [sid])).rows[0].status).toBe("requested");
    await h.admin("update public.appointments set starts_at = now() - interval '1 minute' where series_id = $1 and seq = 2", [sid]);
    await sweep();
    expect((await h.admin("select status from public.appointment_series where id = $1", [sid])).rows[0].status).toBe("expired");
    expect((await h.admin("select status from public.appointments where series_id = $1 order by seq", [sid])).rows.map((x) => x.status)).toEqual([
      "cancelled", "expired", "expired"
    ]);
    expect(await sent()).toEqual(["appt_expired>client"]);
  });

  it("APT-11: a moved series date's ride goes to its own place; a place change leaving 0 km cancels the ride; heading home ends with a move", async () => {
    const s = await appt(20 * 24 * 60, { duration: 120, repeat: { every: 1, count: 3 } });
    const sid = (s.series as Json).id;
    const dates = (await h.admin("select id from public.appointments where series_id = $1 order by seq", [sid])).rows.map((x) => x.id);
    await propose("client", dates[2], { kind: "move", place: PARK });
    await answerCh("siosia", dates[2], "accept");
    await call("client", "siosia_set_ride_template", [sid, JSON.stringify({ leg: "there", pickup: HOME, dropoff: SCHOOL, offsetMin: -30, estKm: 3, estMin: 10, fareIsEstimate: false })]);
    const ridesOf = async () => (await h.admin("select * from public.rides where rider_id = $1 order by scheduled_for", [U.client])).rows;
    expect((await ridesOf()).map((x) => x.appointment_id)).toEqual([dates[0], dates[1]]);
    await h.admin("update public.appointments set starts_at = starts_at - interval '7 days' where series_id = $1", [sid]);
    await h.admin("update public.rides set scheduled_for = scheduled_for - interval '7 days', dispatch_started_at = dispatch_started_at - interval '7 days' where rider_id = $1", [U.client]);
    await h.admin("update public.appointment_series set templates_at = now() - interval '2 days' where id = $1", [sid]);
    await sweep();
    const third = (await ridesOf()).find((x) => x.appointment_id === dates[2])!;
    expect([third.dropoff_lat, third.dropoff_lng, third.dropoff_label]).toEqual([PARK.lat, PARK.lng, PARK.label]);
    expect([third.pickup_lat, third.pickup_lng, third.pickup_label]).toEqual([HOME.lat, HOME.lng, HOME.label]);
    expect(third.fare_is_estimate).toBe(true);
    // 0 km: the appointment moves to where its ride there starts
    const a = await appt(4 * 60);
    const there = await book("client", at(3 * 60), a.id, "there", HOME, SCHOOL);
    await propose("siosia", a.id, { kind: "move", place: HOME });
    expect(((await getAppt("client", a.id)).change as Json).rides).toEqual([expect.objectContaining({ leg: "there", effect: "cancel", zero: true, to: null })]);
    await clearOutbox();
    await answerCh("client", a.id, "accept");
    expect(await ride(there.id)).toMatchObject({ status: "cancelled", cancel_reason: "appointment_changed" });
    expect((await outbox()).find((r) => r.kind === "ride_cancelled")).toMatchObject({ who: "client", params: { reason: "same_place" } });
    // heading home does not survive a move
    const b = await appt(8 * 60);
    await startedAgo(b.id, 60);
    await call("client", "siosia_coming_home", [b.id, 20]);
    expect((await getAppt("siosia", b.id)).coming).not.toBeNull();
    await propose("client", b.id, { kind: "move", place: HOME });
    await answerCh("siosia", b.id, "accept");
    expect((await getAppt("siosia", b.id)).coming).toBeNull();
  });

  it("APT-12: a series ride not booked for want of room — its passenger sees it and hears it once", async () => {
    await h.admin("update public.app_config set booking_max_open = 1 where id = 1");
    const mine = await book("client", at(9 * 60), null, null, HOME, PARK);
    const s = await appt(2 * 24 * 60, { duration: 120, repeat: { every: 1, count: 2 } });
    const sid = (s.series as Json).id;
    await clearOutbox();
    await call("client", "siosia_set_ride_template", [sid, JSON.stringify({ leg: "there", pickup: HOME, dropoff: SCHOOL, offsetMin: -30, estKm: 3, estMin: 10, fareIsEstimate: false })]);
    const first = (await h.admin("select id from public.appointments where series_id = $1 and seq = 1", [sid])).rows[0].id;
    expect((await h.admin("select count(*)::int as n from public.rides where appointment_id = $1", [first])).rows[0].n).toBe(0);
    expect((await getAppt("client", first)).ridesSkipped).toEqual(["there"]);
    expect((await getAppt("siosia", first)).ridesSkipped).toBeUndefined();
    expect(await sent("appt_ride_skipped")).toEqual(["appt_ride_skipped>client", "appt_ride_skipped>client"]);
    expect((await outbox()).find((r) => r.kind === "appt_ride_skipped")!.params).toMatchObject({ leg: "there", count: 1 });
    await clearOutbox();
    await h.admin("update public.appointment_series set templates_at = now() - interval '2 days' where id = $1", [sid]);
    await sweep();
    expect(await sent()).toEqual([]);
    await call("client", "siosia_cancel_ride", [mine.id, null]);
    await h.admin("update public.appointment_series set templates_at = now() - interval '2 days' where id = $1", [sid]);
    await sweep();
    expect((await h.admin("select count(*)::int as n from public.rides where appointment_id = $1 and status = 'scheduled'", [first])).rows[0].n).toBe(1);
    expect((await getAppt("client", first)).ridesSkipped).toBeUndefined();
  });
});
