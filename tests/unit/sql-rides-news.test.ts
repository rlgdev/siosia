// @vitest-environment node
// Siosia 2.18 part 1 against the REAL SQL migration in PGlite: a live ride's news (RIDE-1, V132), a
// booking given back offered again (RIDE-3, V136), a ride in progress that ends without Complete
// (RIDE-2, V135), standby a booked ride switched on (RIDE-5, V137) — the same cases as
// tests/unit/rides-news.test.ts (V19) — and the push outbox: maximum age, backoff, the old claim
// (OPS-2, OPS-3, V133), the migration's lock timeout (V134).

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PUSH_KINDS, pushEventKey, pushEventPassed, pushMaxAgeMin, pushText } from "../../supabase/functions/_shared/push-text";
import { createHarness, errorOf, type Json, type SqlHarness } from "./sql-harness";

const U = {
  rider: "00000000-0000-4000-8000-000000000801",
  rider2: "00000000-0000-4000-8000-000000000802",
  d1: "00000000-0000-4000-8000-000000000803",
  d2: "00000000-0000-4000-8000-000000000804",
  d3: "00000000-0000-4000-8000-000000000805"
};
type Who = keyof typeof U;
const NAMES: Record<Who, string> = { rider: "Ola", rider2: "Ewa", d1: "Adam", d2: "Bea", d3: "Cyryl" };
const PICKUP = { lat: 52.2297, lng: 21.0122, label: "Centrum" };
const DROPOFF = { lat: 52.2397, lng: 21.0422, label: "Praga" };
const NEAR = { lat: PICKUP.lat + 0.005, lng: PICKUP.lng };
const TZ = "Europe/Warsaw";
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

let h: SqlHarness;
const pub = {} as Record<Who, string>;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);
const rows = async (sql: string, params: unknown[] = []) => (await h.admin(sql, params)).rows as Json[];
const outbox = async () =>
  (await rows("select kind, user_id, ride_id, params from public.push_outbox order by id")).map((r) => ({ kind: String(r.kind), who: name(r.user_id), params: r.params as Json, ride: r.ride_id }));
const sent = async () => (await outbox()).map((r) => `${r.kind}>${r.who}`).sort();
const news = async () => (await sent()).filter((k) => k.startsWith("ride_"));
const last = async (kind: string, who: Who) => (await outbox()).filter((r) => r.kind === kind && r.who === who).at(-1)!.params;
const bell = async (who: Who) => (await rows("select kind from public.notifications where user_id = $1 order by id desc", [U[who]])).map((r) => String(r.kind));
const sweep = () => h.admin("select public.siosia_sweep()");
const status = async (id: unknown) => String((await rows("select status from public.rides where id = $1", [id]))[0].status);
const standby = async (who: Who) => (await call<Json>(who, "siosia_my_state")).standby;

/** Ends whatever ride each test left over, so the next starts clean. */
async function clean() {
  await h.admin("update public.rides set status = 'cancelled', ended_at = now() where status in ('scheduled','requested','accepted','arrived','in_progress')");
  await h.admin("update public.offers set status = 'withdrawn' where status in ('offered','queued')");
  await h.admin("update public.driver_status set online = false, standby_until = null, standby_ride = null");
  await h.admin("delete from public.push_outbox");
}
async function request(who: Who = "rider"): Promise<string> {
  return String((await call<Json>(who, "siosia_request_ride", [PICKUP, DROPOFF, 3.4, 10, false])).id);
}
async function accepted(driver: Who = "d1", rider: Who = "rider"): Promise<string> {
  const id = await request(rider);
  await call(driver, "siosia_set_online", [true]);
  const offer = (await call<Json>(driver, "siosia_heartbeat", [NEAR.lat, NEAR.lng])).offer as Json;
  await call(driver, "siosia_decide_offer", [offer.id, "accept"]);
  return id;
}
async function underway(driver: Who = "d1"): Promise<string> {
  const id = await accepted(driver);
  await call(driver, "siosia_advance", [id, "arrived", null]);
  await call(driver, "siosia_advance", [id, "in_progress", null]);
  return id;
}
async function booking(who: Who, inMin: number): Promise<string> {
  return String((await call<Json>(who, "siosia_book_ride", [PICKUP, DROPOFF, 3, 10, false, at(inMin)])).id);
}
const clearOutbox = () => h.admin("delete from public.push_outbox");

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  for (const k of Object.keys(U) as Who[]) {
    await h.onboard(U[k], NAMES[k], k.startsWith("d"));
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
    await call(k, "siosia_save_push", [`https://web.push.apple.com/${k}`, "p".repeat(40), "a".repeat(16)]);
  }
}, 60_000);
beforeEach(clean);

describe("2.18 a live ride's news (RIDE-1, FR-394, V132)", () => {
  it("the rider cancels: the driver hears it, with a push and a bell entry", async () => {
    const r = await accepted();
    await clearOutbox();
    await call("rider", "siosia_cancel_ride", [r, null]);
    expect(await news()).toEqual(["ride_cancelled>d1"]);
    const p = await last("ride_cancelled", "d1");
    expect(p).toMatchObject({ by: "rider", rider: "Ola", pickup: "Centrum" });
    expect((await bell("d1"))[0]).toBe("ride_cancelled");
    expect(pushText("ride_cancelled", p as never, "en", TZ, r).title).toBe("Ola cancelled the ride");
    const again = await request();
    await clearOutbox();
    await call("rider", "siosia_cancel_ride", [again, null]);
    expect(await news()).toEqual([]);
  });

  it("the driver marks a no-show: the rider hears it", async () => {
    const r = await accepted();
    await call("d1", "siosia_advance", [r, "arrived", null]);
    await h.admin("update public.rides set arrived_at = now() - interval '6 minutes' where id = $1", [r]);
    await clearOutbox();
    await call("d1", "siosia_cancel_ride", [r, "no_show"]);
    expect(await news()).toEqual(["ride_cancelled>rider"]);
    expect(pushText("ride_cancelled", (await last("ride_cancelled", "rider")) as never, "en", TZ, r).title).toBe("Adam ended the ride");
  });

  it("a request nobody took expires: the rider hears it", async () => {
    const r = await request();
    await clearOutbox();
    await h.admin("update public.rides set dispatch_started_at = now() - interval '21 minutes' where id = $1", [r]);
    await sweep();
    expect(await status(r)).toBe("expired");
    expect(await news()).toEqual(["ride_expired>rider"]);
    expect(pushText("ride_expired", (await last("ride_expired", "rider")) as never, "en", TZ, r).body).toBe("Nobody took your ride from Centrum. Ask again if you still need it.");
  });

  it("the driver gives up: the rider hears; a silent driver is told the ride is no longer theirs", async () => {
    const r = await accepted();
    await clearOutbox();
    await call("d1", "siosia_cancel_ride", [r, "vehicle_problem"]);
    expect(await news()).toEqual(["ride_searching>rider"]);
    expect(await last("ride_searching", "rider")).toMatchObject({ reason: "driver", driver: "Adam" });

    await call("d2", "siosia_set_online", [true]);
    const offer = (await call<Json>("d2", "siosia_heartbeat", [NEAR.lat, NEAR.lng])).offer as Json;
    await call("d2", "siosia_decide_offer", [offer.id, "accept"]);
    await clearOutbox();
    await h.admin("update public.driver_status set last_seen = now() - interval '16 minutes' where user_id = $1", [U.d2]);
    await sweep();
    expect(await status(r)).toBe("requested");
    expect(await news()).toEqual(["ride_searching>rider", "ride_taken_away>d2"]);
    expect((await last("ride_searching", "rider")).reason).toBe("driver_lost");
    expect(pushText("ride_taken_away", (await last("ride_taken_away", "d2")) as never, "en", TZ, r).body).toBe(
      "No sign of you for 15 minutes, so Ola's ride from Centrum went to other drivers."
    );
    expect((await bell("d2"))[0]).toBe("ride_taken_away");
  });

  it("a booking whose driver is still busy at its time goes to other drivers; one that lapses tells both", async () => {
    const b = await booking("rider", 60);
    await call("d1", "siosia_claim_booking", [b]);
    await accepted("d1", "rider2"); // d1 drives Ewa when the booking is due
    await clearOutbox();
    await h.admin("update public.rides set scheduled_for = now() - interval '16 minutes' where id = $1", [b]);
    await sweep();
    expect(await status(b)).toBe("requested");
    expect(await news()).toContain("ride_taken_away>d1");
    expect((await last("ride_taken_away", "d1")).reason).toBe("busy");

    const b2 = await booking("rider2", 60); // Ewa is still in d1's car when hers is due
    await call("d2", "siosia_claim_booking", [b2]);
    await clearOutbox();
    await h.admin("update public.rides set scheduled_for = now() - interval '16 minutes' where id = $1", [b2]);
    await sweep();
    expect(await status(b2)).toBe("expired");
    expect(await news()).toEqual(expect.arrayContaining(["ride_expired>rider2", "ride_cancelled>d2"]));
    expect((await last("ride_expired", "rider2")).reason).toBe("busy");
    expect((await last("ride_cancelled", "d2")).reason).toBe("expired");
    // the rider's words say why — never "Nobody took your ride" (d2 had it)
    expect(pushText("ride_expired", (await last("ride_expired", "rider2")) as never, "en", TZ, b2).title).toBe("Booking lapsed");
  });

  it("an appointment's ride: its passenger hears a failure as appt_ride_failed, not twice", async () => {
    await call("d3", "siosia_set_offers", [["childcare"]]);
    const a = await call<Json>("rider", "siosia_request_service", ["childcare", pub.d3, at(26 * 60), 180, PICKUP, "", null]);
    await call("d3", "siosia_answer_appointment", [a.id, "accept"]);
    const b = await call<Json>("rider", "siosia_book_ride", [PICKUP, DROPOFF, 3, 10, false, at(25 * 60), a.id, "there"]);
    await h.admin("update public.rides set scheduled_for = now() - interval '5 minutes' where id = $1", [b.id]);
    await sweep(); // opened to dispatch
    expect(await status(b.id)).toBe("requested");
    await clearOutbox();
    await h.admin("update public.rides set dispatch_started_at = now() - interval '21 minutes', scheduled_for = now() - interval '16 minutes' where id = $1", [b.id]);
    await sweep();
    expect(await status(b.id)).toBe("expired");
    expect(await sent()).toContain("appt_ride_failed>rider");
    expect(await sent()).not.toContain("ride_expired>rider");
  });

  it("an appointment's ride the driver ends as a no-show: its passenger hears it once, as appt_ride_failed", async () => {
    await call("d3", "siosia_set_offers", [["childcare"]]);
    const a = await call<Json>("rider", "siosia_request_service", ["childcare", pub.d3, at(30 * 60), 180, PICKUP, "", null]);
    await call("d3", "siosia_answer_appointment", [a.id, "accept"]);
    const b = await call<Json>("rider", "siosia_book_ride", [PICKUP, DROPOFF, 3, 10, false, at(29 * 60), a.id, "there"]);
    await call("d1", "siosia_claim_booking", [b.id]);
    await h.admin("update public.rides set scheduled_for = now() + interval '29 minutes' where id = $1", [b.id]);
    await sweep();
    expect(await status(b.id)).toBe("accepted");
    await call("d1", "siosia_advance", [b.id, "arrived", null]);
    await h.admin("update public.rides set scheduled_for = now() - interval '6 minutes', arrived_at = now() - interval '6 minutes' where id = $1", [b.id]);
    await clearOutbox();
    await call("d1", "siosia_cancel_ride", [b.id, "no_show"]);
    expect(await status(b.id)).toBe("cancelled");
    expect((await sent()).filter((x) => x.endsWith(">rider"))).toEqual(["appt_ride_failed>rider"]);
    expect(await sent()).toContain("appt_ride_failed>d3");
  });
});

describe("2.18 a booking given back is offered again (RIDE-3, FR-396, V136)", () => {
  it("announced to every driver who could take it but the one who gave it back", async () => {
    const b = await booking("rider", 3 * 60);
    expect(await sent()).toEqual(["booking_new>d1", "booking_new>d2", "booking_new>d3"]);
    await call("d1", "siosia_claim_booking", [b]);
    await clearOutbox();
    await call("d1", "siosia_release_booking", [b]);
    expect(await sent()).toEqual(["booking_new>d2", "booking_new>d3", "booking_released>rider"]);
    expect((await bell("d2"))[0]).toBe("booking_new");
    expect(pushText("booking_released", (await last("booking_released", "rider")) as never, "en", TZ, b).body).toMatch(/we offer it to other drivers again/);
  });
});

describe("2.18 a ride in progress that ends without Complete (RIDE-2, FR-395, V135)", () => {
  it("max(3 × the estimate, 60 min)", async () => {
    expect(Number((await rows("select extract(epoch from public.siosia_ride_overdue(10)) / 60 as m"))[0].m)).toBe(60);
    expect(Number((await rows("select extract(epoch from public.siosia_ride_overdue(30)) / 60 as m"))[0].m)).toBe(90);
  });

  it("ends by itself once the driver has been silent that long — never while they heartbeat", async () => {
    const r = await underway();
    await h.admin("update public.rides set started_at = now() - interval '61 minutes' where id = $1", [r]);
    await sweep();
    expect(await status(r)).toBe("in_progress"); // the driver's app beat a moment ago
    await clearOutbox();
    await h.admin("update public.driver_status set last_seen = now() - interval '61 minutes' where user_id = $1", [U.d1]);
    await sweep();
    const v = await call<Json>("rider", "siosia_get_ride", [r]);
    expect(v).toMatchObject({ status: "completed", cancelledBy: "system", cancelReason: "driver_silent", actualKm: null, actualMin: null });
    expect((await call<Json>("rider", "siosia_my_state")).ride).toBeNull();
    expect(await news()).toEqual(["ride_ended>d1", "ride_ended>rider"]);
    expect((await last("ride_ended", "rider")).by).toBe("system");
    expect(pushText("ride_ended", (await last("ride_ended", "d1")) as never, "en", TZ, r).body).toMatch(/^No sign of your phone/); // the driver's own
  });

  it("a ride stuck in progress long before (a backlog from before 2.18) ends at the moment it became overdue, quietly", async () => {
    const r = await underway();
    await h.admin("update public.rides set started_at = now() - interval '90 days' where id = $1", [r]);
    await h.admin("update public.driver_status set last_seen = now() - interval '90 days' where user_id = $1", [U.d1]);
    await clearOutbox();
    await sweep();
    const row = (await rows("select status, cancel_reason, extract(epoch from (ended_at - started_at)) / 60 as m from public.rides where id = $1", [r]))[0];
    expect(row).toMatchObject({ status: "completed", cancel_reason: "driver_silent" });
    expect(Math.round(Number(row.m))).toBe(60); // in its own day and week: start + overdue
    expect(await news()).toEqual([]); // no "ride ended" 90 days on
  });

  it("the rider's End ride: too early, then completed by the rider; the driver is told", async () => {
    const r = await underway();
    expect(await errorOf(call("d1", "siosia_rider_end", [r]))).toBe("not_found");
    expect(await errorOf(call("rider", "siosia_rider_end", [r]))).toBe("too_early");
    await h.admin("update public.rides set started_at = now() - interval '59 minutes' where id = $1", [r]);
    expect(await errorOf(call("rider", "siosia_rider_end", [r]))).toBe("too_early");
    await h.admin("update public.rides set started_at = now() - interval '60 minutes 1 second' where id = $1", [r]);
    await clearOutbox();
    const v = await call<Json>("rider", "siosia_rider_end", [r]);
    expect(v).toMatchObject({ status: "completed", cancelledBy: "rider", cancelReason: "rider_ended", actualKm: null });
    expect(await news()).toEqual(["ride_ended>d1"]);
    expect(pushText("ride_ended", (await last("ride_ended", "d1")) as never, "en", TZ, r).title).toBe("Ola ended the ride");
    expect(await errorOf(call("rider", "siosia_rider_end", [r]))).toBe("illegal_transition");
    expect((await call<Json>("rider", "siosia_my_state")).pendingReceipt).toMatchObject({ id: r });
  });

  it("the feature riderEnd is served", async () => {
    expect(((await h.asAnonRole<Json>("select public.siosia_config()")).features as string[]).includes("riderEnd")).toBe(true);
  });
});

describe("2.18 standby a booked ride switched on (RIDE-5, FR-397, V137)", () => {
  async function started(): Promise<string> {
    const b = await booking("rider", 60);
    await call("d1", "siosia_claim_booking", [b]);
    await h.admin("update public.rides set scheduled_for = now() + interval '29 minutes' where id = $1", [b]);
    await sweep();
    expect(await status(b)).toBe("accepted");
    expect((await rows("select standby_ride from public.driver_status where user_id = $1", [U.d1]))[0].standby_ride).toBe(b);
    expect(await standby("d1")).toBe(true);
    return b;
  }

  it("ends when that ride is cancelled", async () => {
    const b = await started();
    await call("rider", "siosia_cancel_ride", [b, null]);
    expect(await standby("d1")).toBe(false);
    // the ride had put the driver online: that ends too, so the open app's next beat brings nothing back
    await call("d1", "siosia_heartbeat", [PICKUP.lat, PICKUP.lng]);
    expect(await call<Json>("d1", "siosia_my_state")).toMatchObject({ driverOnline: false, standby: false, standbyBooked: false });
    await clearOutbox();
    await request("rider2");
    expect(await sent()).not.toContain("request_new>d1");
  });

  it("ends when that ride is taken away; stays when the driver went online themselves", async () => {
    const b = await started();
    await h.admin("update public.rides set scheduled_for = now() - interval '16 minutes' where id = $1", [b]);
    await h.admin("update public.driver_status set last_seen = now() - interval '16 minutes' where user_id = $1", [U.d1]);
    await sweep();
    expect(await status(b)).toBe("requested");
    expect(await standby("d1")).toBe(false);

    await call("rider", "siosia_cancel_ride", [b, null]);
    const r = await accepted("d2");
    await call("rider", "siosia_cancel_ride", [r, null]);
    expect(await standby("d2")).toBe(true);
  });

  it("standby the driver started by going online stays theirs when a booking starts — its cancel leaves it", async () => {
    const b = await booking("rider", 60);
    await call("d1", "siosia_claim_booking", [b]);
    await call("d1", "siosia_set_online", [true]); // the driver's own standby
    await h.admin("update public.driver_status set online = false where user_id = $1", [U.d1]); // the phone locked
    expect(await call<Json>("d1", "siosia_my_state")).toMatchObject({ driverOnline: false, standby: true, standbyBooked: false });
    await h.admin("update public.rides set scheduled_for = now() + interval '29 minutes' where id = $1", [b]);
    await sweep();
    expect(await status(b)).toBe("accepted");
    expect(await call<Json>("d1", "siosia_my_state")).toMatchObject({ standby: true, standbyBooked: false });
    await call("rider", "siosia_cancel_ride", [b, null]);
    expect(await standby("d1")).toBe(true);
  });

  it("standby a booked ride switched on says so (standbyBooked)", async () => {
    await started();
    expect((await call<Json>("d1", "siosia_my_state")).standbyBooked).toBe(true);
  });

  it("Stop notifications: going offline while already offline ends standby", async () => {
    await started();
    await h.admin("update public.driver_status set online = false where user_id = $1", [U.d1]);
    await h.admin("update public.rides set status = 'completed', ended_at = now() where driver_id = $1 and status = 'accepted'", [U.d1]);
    expect(await standby("d1")).toBe(true);
    await call("d1", "siosia_set_online", [false]);
    expect(await standby("d1")).toBe(false);
  });
});

describe("2.18 the push outbox (OPS-2, OPS-3, V133) and the migration (V134)", () => {
  const queue = (kind: string, ageMin: number, extra = "") =>
    h.admin(
      `insert into public.push_outbox (user_id, kind, params, created_at${extra ? ", " + extra.split("=")[0] : ""})
       values ($1, $2, '{}', now() - make_interval(mins => $3)${extra ? ", " + extra.split("=")[1] : ""}) returning id`,
      [U.rider, kind, ageMin]
    );
  const claim = async (kinds: string[] | null = PUSH_KINDS) =>
    (kinds ? await rows("select id, kind, attempts from public.siosia_claim_push(100, $1)", [kinds]) : await rows("select id, kind, attempts from public.siosia_claim_push(100)")).map((r) => String(r.kind)).sort();

  it("the maximum age is the same as push-dispatch's, kind by kind", async () => {
    for (const kind of [...PUSH_KINDS, "some_later_kind"]) {
      const m = Number((await rows("select extract(epoch from public.siosia_push_max_age($1)) / 60 as m", [kind]))[0].m);
      expect(m, kind).toBe(pushMaxAgeMin(kind));
    }
  });

  it("drops rows past their kind's maximum age with a reason; claims the rest", async () => {
    await queue("driver_arrived", 11);
    await queue("driver_arrived", 9);
    await queue("chat_message", 23 * 60);
    await queue("ride_cancelled", 61);
    expect(await claim()).toEqual(["chat_message", "driver_arrived"]);
    expect(await rows("select kind, dropped from public.push_outbox where sent_at is not null order by id")).toEqual([
      { kind: "driver_arrived", dropped: "too_old" },
      { kind: "ride_cancelled", dropped: "too_old" }
    ]);
  });

  it("waits longer after each attempt — releasing the claim keeps the wait; an old claim waits its 2-minute lease", async () => {
    const id = Number((await queue("booking_new", 1)).rows[0].id);
    expect(await claim()).toEqual(["booking_new"]);
    const wait = async () => Number((await rows("select extract(epoch from next_attempt_at - now()) as s from public.push_outbox where id = $1", [id]))[0].s);
    expect(await wait()).toBeGreaterThan(110);
    expect(await wait()).toBeLessThanOrEqual(120);
    await h.admin("update public.push_outbox set claimed_at = null where id = $1", [id]); // push-dispatch's markFailed
    expect(await claim()).toEqual([]);
    await h.admin("update public.push_outbox set next_attempt_at = now() - interval '1 second' where id = $1", [id]);
    expect(await claim()).toEqual(["booking_new"]);
    expect(await wait()).toBeGreaterThan(230); // 4 min after the second attempt
    expect((await rows("select attempts from public.push_outbox where id = $1", [id]))[0].attempts).toBe(2);
    expect((await rows("select extract(epoch from public.siosia_push_backoff(n)) / 60 as m from generate_series(1, 6) n")).map((r) => Number(r.m))).toEqual([2, 4, 8, 16, 30, 30]);
    // a row claimed by a database before 2.18 (no next_attempt_at)
    await h.admin("update public.push_outbox set next_attempt_at = null, claimed_at = now() - interval '1 minute' where id = $1", [id]);
    expect(await claim()).toEqual([]);
    await h.admin("update public.push_outbox set claimed_at = now() - interval '3 minutes' where id = $1", [id]);
    expect(await claim()).toEqual(["booking_new"]);
  });

  it("the claim of a push-dispatch before 2.12.3 takes only the kinds it can word", async () => {
    await queue("ride_cancelled", 1);
    await queue("ride_searching", 1);
    await queue("appt_change_lapsed", 1);
    await queue("appt_ride_skipped", 1);
    await queue("reaction", 1);
    await queue("driver_coming", 1);
    expect(await claim(null)).toEqual(["driver_coming"]);
    expect(await claim()).toEqual(["appt_change_lapsed", "appt_ride_skipped", "reaction", "ride_cancelled", "ride_searching"]);
  });

  it("a row about a moment that has passed is dropped, whatever its age — the same rule as push-dispatch's", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const ahead = new Date(Date.now() + 60 * 60_000).toISOString();
    const put = (kind: string, params: Json) => h.admin("insert into public.push_outbox (user_id, kind, params) values ($1, $2, $3)", [U.rider, kind, params]);
    await put("appt_reminder", { at: past });
    await put("appt_reminder", { at: ahead });
    await put("booking_new", { at: past });
    await put("appt_ride_lost", { at: ahead, time: past });
    await put("booking_taken", { at: "not a time" });
    await put("chat_message", { at: past });
    expect(await claim()).toEqual(["appt_reminder", "appt_ride_lost", "booking_taken", "chat_message"]);
    for (const kind of [...PUSH_KINDS, "some_later_kind"]) {
      const key = (await rows("select public.siosia_push_event_key($1) as k", [kind]))[0].k;
      expect(key ?? null, kind).toBe(pushEventKey(kind));
    }
    expect(pushEventPassed("appt_reminder", { at: past }, Date.now())).toBe(true);
    expect(pushEventPassed("appt_reminder", { at: ahead }, Date.now())).toBe(false);
  });

  it("the per-minute cron kicks for kinds the deployed push-dispatch claims, for any kind every 5th minute", async () => {
    const minute = (m: number) => `2026-11-28T10:${String(m).padStart(2, "0")}:00Z`;
    const due = async (m = 1) => (await rows("select public.siosia_push_due($1::timestamptz) as d", [minute(m)]))[0].d as boolean;
    const src = (await import("node:fs")).readFileSync("supabase/migrations/0001_siosia.sql", "utf-8");
    expect(src).toMatch(/'select public\.siosia_kick_push\(\) where public\.siosia_push_due\(\)'\);/);
    await claim(["driver_coming"]); // a dispatcher that knows only this kind (the old one, before its redeploy)
    expect((await rows("select push_kinds from public.app_config where id = 1"))[0].push_kinds).toEqual(["driver_coming"]);
    await queue("ride_ended", 1);
    expect(await due()).toBe(false); // it would leave this row: no call a minute for it
    // … but every 5th minute it counts: a dispatcher redeployed since (no claim yet) is called and takes it
    expect(await due(5)).toBe(true);
    expect(await due(0)).toBe(true);
    await queue("driver_coming", 1);
    expect(await due()).toBe(true);
    await claim(); // the redeployed one (every kind): both claimed
    expect(await due(5)).toBe(false); // nothing due
    await queue("ride_ended", 1);
    expect(await due()).toBe(true); // it claims ride_ended too, so a new one is kicked for
  });

  it("the lock timeout the migration sets is reset at its end; rows older than 3 days go with the retention", async () => {
    expect((await rows("show lock_timeout"))[0].lock_timeout).toBe("0");
    await queue("booking_new", 2 * 24 * 60 + 60);
    await queue("booking_new", 3 * 24 * 60 + 60);
    await h.admin("select public.siosia_retention()");
    expect((await rows("select count(*)::int as n from public.push_outbox"))[0].n).toBe(1);
  });
});
