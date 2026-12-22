// @vitest-environment node
// Siosia 2.25 (FR-420–422, V157, V158) against the REAL SQL migration in PGlite. Same cases as
// ride-time.test.ts (V19). SQL has no fake clock: rows are shifted instead.

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pushEventKey, pushMaxAgeMin, pushText } from "../../supabase/functions/_shared/push-text";
import { askWindow } from "../../src/core/rideTime";
import { createHarness, errorOf, MIGRATION, type Json, type SqlHarness } from "./sql-harness";

const U = {
  client: "00000000-0000-4000-8000-000000000501",
  driver: "00000000-0000-4000-8000-000000000502",
  other: "00000000-0000-4000-8000-000000000503"
};
type Who = keyof typeof U;
const NAMES: Record<Who, string> = { client: "Toria", driver: "Roman", other: "Ewa" };
const HOME = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const PARK = { lat: 52.2297, lng: 21.0122, label: "Plac Zamkowy" };
const MIN = 60_000;

let h: SqlHarness;
const pub = {} as Record<Who, string>;
const call = <T = Json>(who: Who, fn: string, args: unknown[] = []) => h.call<T>(U[who], fn, args);
const name = (uid: unknown) => (Object.keys(U) as Who[]).find((k) => U[k] === uid) ?? String(uid);
const iso = (t: number) => new Date(t).toISOString();
/** A whole minute, `min` minutes from now. */
const soon = (min: number) => (Math.floor(Date.now() / MIN) + min) * MIN;
const ask = (who: Who, id: unknown, to: number | string | null) =>
  call<Json>(who, "siosia_ask_ride_time", [id, typeof to === "number" ? iso(to) : to]);
const answer = (who: Who, id: unknown, askId: unknown, a: string) => call<Json>(who, "siosia_answer_ride_time", [id, askId, a]);
const askOf = (v: Json) => v.timeAsk as Json;
const view = (who: Who, id: unknown) => call<Json>(who, "siosia_get_ride", [id]);
const state = (who: Who) => call<Json>(who, "siosia_my_state");
const outbox = async () =>
  ((await h.admin("select kind, user_id, params from public.push_outbox order by id")).rows as { kind: string; user_id: string; params: Json }[]).map((r) => ({ ...r, who: name(r.user_id) }));
const sent = async () => (await outbox()).map((r) => `${r.kind}>${r.who}`);
const clearOutbox = () => h.admin("delete from public.push_outbox");
const shift = (id: unknown, t: number) => h.admin("update public.rides set scheduled_for = $2 where id = $1", [id, iso(t)]);

const book = (t: number, appointment: unknown = null) =>
  call<Json>("client", "siosia_book_ride", appointment ? [PARK, HOME, 5, 15, false, iso(t), appointment, "back"] : [PARK, HOME, 5, 15, false, iso(t)]);
async function claimed(t: number) {
  const r = await book(t);
  await call("driver", "siosia_claim_booking", [r.id]);
  await clearOutbox();
  return r.id;
}
async function nowRide() {
  await call("driver", "siosia_set_online", [true]);
  const r = await call<Json>("client", "siosia_request_ride", [PARK, HOME, 5, 15, false]);
  const offer = (await call<Json>("driver", "siosia_heartbeat", [PARK.lat, PARK.lng])).offer as Json;
  await call("driver", "siosia_decide_offer", [offer.id, "accept"]);
  await clearOutbox();
  return r.id;
}
async function appointment(start: number) {
  const a = await call<Json>("client", "siosia_request_service", ["childcare", pub.driver, iso(start), 60, HOME, "", null]);
  await call("driver", "siosia_answer_appointment", [a.id, "accept"]);
  return a.id;
}

beforeAll(async () => {
  h = await createHarness(Object.values(U));
  for (const k of Object.keys(U) as Who[]) {
    await h.onboard(U[k], NAMES[k], k !== "client");
    pub[k] = String((await call<Json>(k, "siosia_get_profile")).publicId);
    await call(k, "siosia_save_push", [`https://web.push.apple.com/${k}`, "p".repeat(40), "a".repeat(16)]);
  }
  await call("driver", "siosia_set_offers", [["childcare"]]);
}, 120_000);

beforeEach(async () => {
  await h.db.exec(
    "delete from public.rides; delete from public.appointments; delete from public.appointment_series; delete from public.driver_status; delete from public.push_outbox;"
  );
});

describe("asking and answering (FR-420–422)", () => {
  it("the rider asks, the driver sees a card and accepts: the ride moves, the rider is told", async () => {
    const t = soon(120);
    const id = await claimed(t);
    const v = await ask("client", id, t + 10 * MIN + 30_000);
    expect(askOf(v)).toMatchObject({ to: t + 10 * MIN, from: t, by: "rider", mine: true });
    expect(Object.keys(askOf(v)).sort()).toEqual(["at", "by", "from", "id", "mine", "to", "until"]);
    expect(v.scheduledFor).toBe(t);
    expect(askOf(await view("driver", id))).toMatchObject({ mine: false });
    expect((await state("driver")).timeAsk).toMatchObject({ id });
    expect((await state("client")).timeAsk).toBeNull();
    expect((await state("other")).timeAsk).toBeNull();
    expect(await sent()).toEqual(["ride_time_asked>driver"]);
    const p = (await outbox())[0].params;
    expect(p).toMatchObject({ booked: true, pickup: PARK.label, who: "Toria" });
    expect([Date.parse(String(p.to)), Date.parse(String(p.from)), Date.parse(String(p.at))]).toEqual([t + 10 * MIN, t, t]);
    expect(pushText("ride_time_asked", p as never, "en", "Europe/Warsaw", String(id)).title).toBe("Toria asks for a later pickup");
    await clearOutbox();
    const done = await answer("driver", id, askOf(v).id, "accept");
    expect(done).toMatchObject({ scheduledFor: t + 10 * MIN, dispatchStartedAt: t + 10 * MIN, status: "scheduled", fare: v.fare });
    expect(done).not.toHaveProperty("timeAsk");
    expect(await sent()).toEqual(["ride_time_accepted>client"]);
    expect((await state("driver")).timeAsk).toBeNull();
  });

  it("who may ask what: strangers, the bounds, rides no longer to be moved", async () => {
    const t = soon(120);
    const id = await claimed(t);
    expect(await errorOf(ask("other", id, t + 5 * MIN))).toBe("not_found");
    expect(await errorOf(ask("client", "00000000-0000-4000-8000-0000000005ff", t + 5 * MIN))).toBe("not_found");
    for (const bad of [t - MIN, t, t + 16 * MIN, null, "infinity", "-infinity"]) expect(await errorOf(ask("client", id, bad))).toBe("bad_time");
    for (const bad of [t - 16 * MIN, t, t + 16 * MIN]) expect(await errorOf(ask("driver", id, bad))).toBe("bad_time");
    expect(askOf(await ask("driver", id, t - 15 * MIN))).toMatchObject({ by: "driver", mine: true });
    expect((await state("client")).timeAsk).toMatchObject({ id });
    await h.admin("update public.rides set status = 'in_progress' where id = $1", [id]);
    expect(await errorOf(ask("client", id, t + 5 * MIN))).toBe("illegal_transition");
  });

  it("the other side may replace it; decline and withdraw; a replaced id is stale", async () => {
    const t = soon(120);
    const id = await claimed(t);
    const first = askOf(await ask("client", id, t + 10 * MIN)).id;
    expect(await errorOf(answer("client", id, first, "accept"))).toBe("forbidden");
    expect(await errorOf(answer("client", id, first, "decline"))).toBe("forbidden");
    expect(await errorOf(answer("driver", id, first, "withdraw"))).toBe("forbidden");
    expect(await errorOf(answer("other", id, first, "accept"))).toBe("not_found");
    expect(await errorOf(answer("driver", id, first, "maybe"))).toBe("bad_input");
    const second = askOf(await ask("driver", id, t + 5 * MIN)).id;
    expect(await errorOf(answer("driver", id, first, "accept"))).toBe("changed");
    expect(await errorOf(answer("driver", id, null, "accept"))).toBe("changed");
    await clearOutbox();
    expect(await answer("client", id, second, "decline")).toMatchObject({ scheduledFor: t });
    expect(await sent()).toEqual(["ride_time_declined>driver"]);
    expect(await errorOf(answer("client", id, second, "accept"))).toBe("changed");
    const third = askOf(await ask("client", id, t + 3 * MIN)).id;
    await clearOutbox();
    expect(await answer("client", id, third, "withdraw")).not.toHaveProperty("timeAsk");
    expect(await sent()).toEqual([]);
  });

  it("a booking nobody took changes at once, without a push", async () => {
    const t = soon(120);
    const r = await book(t);
    await clearOutbox();
    const v = await ask("client", r.id, t + 15 * MIN);
    expect(v).toMatchObject({ scheduledFor: t + 15 * MIN, dispatchStartedAt: t + 15 * MIN, status: "scheduled" });
    expect(v).not.toHaveProperty("timeAsk");
    expect(await sent()).toEqual([]);
  });

  it("a ride for now: no old time, no 'set off' after it did, the no-show counts from the new time", async () => {
    const id = await nowRide();
    expect(await errorOf(ask("client", id, soon(92)))).toBe("bad_time");
    const to = soon(20);
    const a = askOf(await ask("client", id, to));
    expect(a.from).toBeNull();
    expect((await outbox())[0].params).toMatchObject({ from: null, booked: false });
    const v = await answer("driver", id, a.id, "accept");
    expect(v).toMatchObject({ scheduledFor: to, status: "accepted", departedAt: v.acceptedAt });
    await clearOutbox();
    await call("driver", "siosia_depart", [id]);
    expect(await sent()).toEqual([]);
    await call("driver", "siosia_advance", [id, "arrived", null]);
    await h.admin("update public.rides set arrived_at = now() - interval '1 hour' where id = $1", [id]);
    expect(await errorOf(call("driver", "siosia_cancel_ride", [id, "no_show"]))).toBe("too_early");
  });
});

describe("an ask ends by itself (V157)", () => {
  const asked = async () => {
    const t = soon(120);
    const id = await claimed(t);
    return { t, id, a: askOf(await ask("client", id, t + 10 * MIN)).id };
  };
  const stale = async (id: unknown, askId: unknown) => {
    expect((await state("driver")).timeAsk).toBeNull();
    expect(await view("client", id)).not.toHaveProperty("timeAsk");
    expect(await errorOf(answer("client", id, askId, "withdraw"))).toBe("changed");
  };

  it("when the driver releases the booking", async () => {
    const { id, a } = await asked();
    await call("driver", "siosia_release_booking", [id]);
    await stale(id, a);
    await call("driver", "siosia_claim_booking", [id]); // the same driver again: the old ask stays gone
    await stale(id, a);
    await call("driver", "siosia_release_booking", [id]);
    await call("other", "siosia_claim_booking", [id]);
    await stale(id, a);
  });

  it("when the ride is offered again (redispatch)", async () => {
    const id = await nowRide();
    const a = askOf(await ask("client", id, soon(20))).id;
    await call("driver", "siosia_cancel_ride", [id, "other"]);
    await stale(id, a);
  });

  it("when the time asked for has passed, the trip starts, or the time changes another way", async () => {
    const { t, id, a } = await asked();
    await h.admin(`update public.rides set time_ask = jsonb_set(time_ask, '{to}', to_jsonb($2::bigint)) where id = $1`, [id, Date.now() - 1000]);
    await stale(id, a);
    const b = askOf(await ask("client", id, t + 5 * MIN)).id;
    await shift(id, t + 20 * MIN); // as an appointment change or heading home does
    await stale(id, b);
    const c = askOf(await ask("client", id, t + 25 * MIN)).id;
    await h.admin("update public.rides set status = 'in_progress' where id = $1", [id]);
    await stale(id, c);
  });

  it("when the booking's start window begins the ask stays", async () => {
    const { t, id, a } = await asked();
    await h.admin("update public.app_config set booking_lead_min = 121 where id = 1");
    try {
      expect(await view("driver", id)).toMatchObject({ status: "accepted", timeAsk: { id: a } });
      expect(await answer("driver", id, a, "accept")).toMatchObject({ status: "accepted", scheduledFor: t + 10 * MIN });
    } finally {
      await h.admin("update public.app_config set booking_lead_min = 30 where id = 1");
    }
  });

  it("an accepted change of the appointment's time ends it; the attached ride says who may ask", async () => {
    const t = soon(300);
    const apptId = await appointment(t - 90 * MIN);
    const r = await book(t, apptId);
    await call("driver", "siosia_claim_booking", [r.id]);
    const rides = async (who: Who) => (await call<Json>(who, "siosia_get_appointment", [apptId])).rides as Json[];
    expect((await rides("client"))[0]).toMatchObject({ mine: true, canAskTime: true });
    const a = askOf(await ask("client", r.id, t + 10 * MIN)).id;
    expect((await rides("client"))[0]).toMatchObject({ timeAsk: { id: a, mine: true } });
    expect((await rides("driver"))[0]).not.toHaveProperty("canAskTime");
    expect((await rides("driver"))[0]).not.toHaveProperty("timeAsk");
    await call("client", "siosia_propose_change", [apptId, { kind: "move", startsAt: t - 30 * MIN, durationMin: 60 }]);
    await call("driver", "siosia_answer_change", [apptId, "accept"]);
    await stale(r.id, a);
  });

  it("refuses a time that runs into the driver's day, but only into something new", async () => {
    const t = soon(300);
    const id = await claimed(t);
    await appointment(t + 20 * MIN);
    expect(await errorOf(ask("driver", id, t + 6 * MIN))).toBe("overlap");
    expect(await errorOf(ask("client", id, t + 10 * MIN))).toBe("overlap"); // whoever asks
    const b = askOf(await ask("driver", id, t + 5 * MIN)).id;
    // one that overlaps the old time too (ends at +10) is nothing new; it cannot be accepted as such, so it is moved there
    const early = await appointment(t + 600 * MIN);
    await h.admin("update public.appointments set starts_at = $2 where id = $1", [early, iso(t - 50 * MIN)]);
    expect(await answer("client", id, b, "accept")).toMatchObject({ scheduledFor: t + 5 * MIN });
  });

  it("a ride for now taken during the carer's own running childcare can still be retimed", async () => {
    const appt = await appointment(soon(60));
    const id = await nowRide();
    await h.admin("update public.appointments set starts_at = $2 where id = $1", [appt, iso(soon(-30))]); // running now, until +30
    const to = soon(10);
    const a = askOf(await ask("client", id, to)).id;
    expect(await answer("driver", id, a, "accept")).toMatchObject({ scheduledFor: to });
  });

  it("an appointment that begins only after the ride for now would have ended still clashes", async () => {
    const id = await nowRide(); // 15 minutes of driving: ends at +15
    const appt = await appointment(soon(60));
    await h.admin("update public.appointments set starts_at = $2 where id = $1", [appt, iso(soon(20))]);
    expect(await errorOf(ask("client", id, soon(10)))).toBe("overlap");
  });
});

describe("twins and privileges", () => {
  it("push age and event key match push-text", async () => {
    for (const k of ["ride_time_asked", "ride_time_accepted", "ride_time_declined"]) {
      const r = (await h.admin("select extract(epoch from public.siosia_push_max_age($1))/60 as m, public.siosia_push_event_key($1) as k", [k])).rows[0];
      expect([Number(r.m), r.k]).toEqual([pushMaxAgeMin(k), pushEventKey(k)]);
    }
  });
  it("only the two calls are the clients'; no session, no call", async () => {
    const id = await claimed(soon(120));
    for (const [sql, args] of [
      ["select public.siosia_apply_ride_time($1, now())", [id]],
      ["select public.siosia_time_live(null::public.rides)", []],
      ["select public.siosia_time_clash(null::public.rides, now())", []],
      ["select public.siosia_time_ask_json(null::public.rides, $1)", [U.client]],
      ["select public.siosia_time_matches(null::public.rides)", []],
      ["select public.siosia_ask_window(1, 2, 3, 'scheduled')", []],
      ["select public.siosia_late_live(null::public.rides)", []],
      ["select public.siosia_late_eta(null::public.rides)", []],
      ["select public.siosia_late_json(null::public.rides, $1)", [U.client]],
      ["select public.siosia_late_min(null::public.rides, now())", []],
      ["select public.siosia_tell_late(null::public.rides, now())", []]
    ] as const)
      expect(await errorOf(h.as(U.client, sql, [...args]))).toMatch(/permission denied for function/);
    expect(await errorOf(h.asAnonRole("select public.siosia_ask_ride_time($1, now())", [id]))).toMatch(/permission denied for function/);
    expect(await errorOf(h.asAnonRole("select public.siosia_running_late($1, 5)", [id]))).toMatch(/permission denied for function/);
    expect((await h.asAnonRole<Json>("select public.siosia_config()")).features).toEqual(expect.arrayContaining(["rideTime", "runningLate"]));
  });
});

describe("heading home and the attached ride (V155, V157)", () => {
  /** Childcare running for 220 of 300 minutes, the ride back home taken by the driver. */
  async function running() {
    const a = await call<Json>("client", "siosia_request_service", ["childcare", pub.driver, iso(soon(120)), 300, HOME, "", null]);
    await call("driver", "siosia_answer_appointment", [a.id, "accept"]);
    await h.admin("update public.appointments set starts_at = now() - interval '220 minutes', requested_at = now() - interval '30 days' where id = $1", [a.id]);
    const t = soon(100);
    const r = await book(t, a.id);
    await call("other", "siosia_claim_booking", [r.id]);
    await clearOutbox();
    return { apptId: a.id, id: r.id, t };
  }

  it("an accepted ask on an attached ride sends nothing but the answer", async () => {
    const { id, t } = await running();
    const a = askOf(await ask("client", id, t + 10 * MIN)).id;
    await clearOutbox();
    await answer("other", id, a, "accept");
    expect(await sent()).toEqual(["ride_time_accepted>client"]);
  });

  it("heading home moves the ride home and ends the ask", async () => {
    const { apptId, id, t } = await running();
    const a = askOf(await ask("client", id, t + 10 * MIN)).id;
    await call("client", "siosia_coming_home", [apptId, 20]);
    expect((await view("client", id)).scheduledFor).not.toBe(t);
    expect((await state("other")).timeAsk).toBeNull();
    expect(await errorOf(answer("other", id, a, "accept"))).toBe("changed");
  });
});

describe("an accepted ride keeps both people busy until it ends (V158)", () => {
  it("a booking of the driver in the gap, also one that only appears before the accept", async () => {
    const id = await nowRide();
    const a = askOf(await ask("client", id, soon(75))).id;
    const next = await call<Json>("client", "siosia_book_ride", [PARK, HOME, 5, 15, false, iso(soon(200))]);
    await call("driver", "siosia_claim_booking", [next.id]);
    await shift(next.id, soon(40));
    expect(await errorOf(answer("driver", id, a, "accept"))).toBe("overlap");
    expect(await errorOf(ask("client", id, soon(75)))).toBe("overlap");
    expect(await errorOf(ask("driver", id, soon(30)))).toBe("overlap"); // ends at +45
    await ask("driver", id, soon(20));
  });

  it("a booking of the rider in the gap counts too", async () => {
    const id = await nowRide();
    await book(soon(40));
    expect(await errorOf(ask("client", id, soon(75)))).toBe("overlap");
  });

  it("one already before the old time's end is nothing new", async () => {
    const t = soon(120);
    const id = await claimed(t);
    await h.admin("update public.rides set status = 'accepted', accepted_at = now() where id = $1", [id]);
    await book(t - 40 * MIN);
    expect(askOf(await ask("client", id, t + 10 * MIN))).toBeTruthy();
    await book(t + 20 * MIN);
    expect(await errorOf(ask("client", id, t + 10 * MIN))).toBe("overlap");
  });
});

describe("offers (V156, V158)", () => {
  it("an online driver whose own booked ride started gets no offers", async () => {
    await call("driver", "siosia_set_online", [true]);
    const own = await call<Json>("driver", "siosia_book_ride", [PARK, HOME, 5, 15, false, iso(soon(120))]);
    await call("other", "siosia_claim_booking", [own.id]);
    await shift(own.id, soon(10));
    await call("driver", "siosia_heartbeat", [PARK.lat, PARK.lng]);
    expect((await view("driver", own.id)).status).toBe("accepted");
    await call("client", "siosia_request_ride", [PARK, HOME, 5, 15, false]);
    const st = await call<Json>("driver", "siosia_heartbeat", [PARK.lat, PARK.lng]);
    expect([st.offer, st.nearbyRequests]).toEqual([null, null]);
  });

  it("a booking offered again shows its time; a ride for now none", async () => {
    const t = soon(120);
    const id = await claimed(t);
    await shift(id, soon(10));
    const moved = Number((await view("driver", id)).scheduledFor);
    await call("driver", "siosia_cancel_ride", [id, "other"]);
    await call("other", "siosia_set_online", [true]);
    const offer = (await call<Json>("other", "siosia_heartbeat", [PARK.lat, PARK.lng])).offer as Json;
    expect(offer).toMatchObject({ rideId: id, scheduledFor: moved });
    await h.db.exec("delete from public.rides;");
    await call("client", "siosia_request_ride", [PARK, HOME, 5, 15, false]);
    expect((await call<Json>("other", "siosia_heartbeat", [PARK.lat, PARK.lng])).offer).toMatchObject({ scheduledFor: null });
  });
});

// ---------- 2.26 (FR-423–426, V159–V162). Same cases as ride-time.test.ts (V19). ----------

const told = async () => (await sent()).filter((s) => /^(ride_time_asked|ride_time_unanswered|ride_late|driver_late)>/.test(s));
const stored = async (id: unknown) => (await h.admin("select time_ask from public.rides where id = $1", [id])).rows[0]?.time_ask as Json | null;
/** Moves the ask's deadline and/or reminder into the past (SQL has no fake clock). */
const due = (id: unknown, ...keys: ("until" | "remind")[]) =>
  h.admin(`update public.rides set time_ask = time_ask ${keys.map((k) => `|| jsonb_build_object('${k}', public.siosia_ms(now()) - 1000)`).join(" ")} where id = $1`, [id]);
const sweep = () => h.admin("select public.siosia_sweep()");

describe("how long an ask waits (V159)", () => {
  it("siosia_ask_window is the twin of askWindow", async () => {
    const at = Date.UTC(2026, 9, 20, 10, 0) + 1;
    const H = 60 * MIN;
    for (const [from, to, status] of [
      [at + 24 * H, at + 25 * H, "scheduled"],
      [at + 2 * H, at + 2 * H + 10 * MIN, "scheduled"],
      [at + H + MIN, at + H + 5 * MIN, "scheduled"],
      [at + H, at + H + 10 * MIN, "scheduled"],
      [at + 3 * MIN, at + 10 * MIN, "scheduled"],
      [at + MIN, at + 10 * MIN, "scheduled"],
      [at - 10 * MIN, at + 5 * MIN, "arrived"],
      [at + 2 * H, at + 2 * H + MIN, "accepted"],
      [null, at + 20 * MIN - 1, "accepted"],
      [null, at + 4 * MIN, "accepted"],
      [null, at + 3 * MIN, "accepted"],
      [null, at + MIN, "accepted"],
      [null, at + 4 * MIN + 1, "accepted"] // an odd half: both round down
    ] as const) {
      const r = (await h.admin("select public.siosia_ask_window($1, $2, $3, $4) as w", [at, from, to, status])).rows[0];
      expect(r.w).toEqual(askWindow(at, from, to, status));
    }
  });
});

describe("reminded once, then silence is said (V159)", () => {
  for (const [who, other] of [["client", "driver"], ["driver", "client"]] as const)
    it(`${who} asks: one reminder to ${other}, one "no answer" to ${who}`, async () => {
      const t = soon(120);
      const id = await claimed(t);
      const a = askOf(await ask(who, id, t + 10 * MIN));
      expect(a.until).toBe(t - 30 * MIN);
      await clearOutbox();
      await sweep();
      expect(await told()).toEqual([]);
      await due(id, "remind");
      await sweep();
      await sweep();
      expect(await told()).toEqual([`ride_time_asked>${other}`]);
      const p = (await outbox())[0].params;
      expect(p).toMatchObject({ again: true, booked: true, who: NAMES[who] });
      expect([Date.parse(String(p.to)), Date.parse(String(p.from)), Date.parse(String(p.at))]).toEqual([t + 10 * MIN, t, t]);
      expect(pushText("ride_time_asked", p as never, "en", "Europe/Warsaw", String(id)).title).toBe(`Still waiting: ${NAMES[who]} asks for a later pickup`);
      expect(askOf(await view(other, id))).toMatchObject({ id: a.id, until: a.until });
      await clearOutbox();
      await due(id, "until");
      expect(await view(other, id)).not.toHaveProperty("timeAsk");
      await sweep();
      await sweep();
      expect(await told()).toEqual([`ride_time_unanswered>${who}`]);
      expect((await outbox())[0].params).toMatchObject({ who: NAMES[other], booked: true });
      expect(await stored(id)).toBeNull();
      expect((await view(who, id)).scheduledFor).toBe(t);
      expect(await errorOf(answer(other, id, a.id, "accept"))).toBe("changed");
    });

  it("an answer after the deadline gets changed, and the asker has been told", async () => {
    const id = await nowRide();
    const a = askOf(await ask("client", id, soon(20)));
    expect(Number(a.until) - Number(a.at)).toBe(5 * MIN);
    await clearOutbox();
    await due(id, "until");
    expect(await errorOf(answer("driver", id, a.id, "accept"))).toBe("changed");
    expect(await told()).toEqual(["ride_time_unanswered>client"]);
  });

  describe("an ask that ended another way says nothing", () => {
    const quiet = async (id: unknown) => {
      await clearOutbox();
      // only the stored ask is touched: the cause is already there when the deadline and reminder come due
      await h.admin("update public.rides set time_ask = time_ask || jsonb_build_object('until', 1, 'remind', 1) where id = $1 and time_ask is not null", [id]);
      await sweep();
      expect(await told()).toEqual([]);
      expect(await stored(id)).toBeNull();
    };
    const asked = async () => {
      const t = soon(300);
      const id = await claimed(t);
      await ask("client", id, t + 10 * MIN);
      return { t, id };
    };
    it("the trip starts", async () => {
      const { id } = await asked();
      await h.admin("update public.rides set status = 'in_progress', started_at = now() where id = $1", [id]);
      await quiet(id);
    });
    it("the ride is cancelled", async () => {
      const { id } = await asked();
      await call("client", "siosia_cancel_ride", [id, "other"]);
      await quiet(id);
    });
    it("the driver releases it", async () => {
      const { id } = await asked();
      await call("driver", "siosia_release_booking", [id]);
      await quiet(id);
    });
    it("it is redispatched", async () => {
      const { id } = await asked();
      await h.admin("update public.rides set status = 'accepted', accepted_at = now() where id = $1", [id]);
      await call("driver", "siosia_cancel_ride", [id, "other"]);
      await quiet(id);
    });
    it("an appointment change moves it", async () => {
      const t = soon(300);
      const apptId = await appointment(t - 90 * MIN);
      const r = await book(t, apptId);
      await call("driver", "siosia_claim_booking", [r.id]);
      await ask("client", r.id, t + 10 * MIN);
      await call("client", "siosia_propose_change", [apptId, { kind: "move", startsAt: t - 30 * MIN, durationMin: 60 }]);
      await call("driver", "siosia_answer_change", [apptId, "accept"]);
      await quiet(r.id);
    });
    it("heading home moves it", async () => {
      const a = await call<Json>("client", "siosia_request_service", ["childcare", pub.driver, iso(soon(120)), 300, HOME, "", null]);
      await call("driver", "siosia_answer_appointment", [a.id, "accept"]);
      await h.admin("update public.appointments set starts_at = now() - interval '220 minutes', requested_at = now() - interval '30 days' where id = $1", [a.id]);
      const t = soon(100);
      const r = await book(t, a.id);
      await call("other", "siosia_claim_booking", [r.id]);
      await ask("client", r.id, t + 10 * MIN);
      await call("client", "siosia_coming_home", [a.id, 20]);
      await quiet(r.id);
    });
  });

  it("2.25 leftovers: the migration drops a dead ask quietly and keeps a live one", async () => {
    const t = soon(120);
    const dead = await claimed(t);
    await ask("client", dead, t + 10 * MIN);
    const live = await claimed(t + 24 * 60 * MIN);
    const a = askOf(await ask("client", live, t + 24 * 60 * MIN + 10 * MIN));
    await h.admin("update public.rides set time_ask = time_ask - 'until' - 'remind'");
    // dead though it still matches: the asked time has passed — the sweep alone would say "no answer"
    await h.admin("update public.rides set time_ask = jsonb_set(time_ask, '{to}', to_jsonb(public.siosia_ms(now()) - 1000)) where id = $1", [dead]);
    await clearOutbox();
    await h.db.exec(MIGRATION);
    expect(await stored(dead)).toBeNull(); // the migration's doing, before any sweep
    await sweep();
    expect(await sent()).toEqual([]);
    expect(await stored(dead)).toBeNull();
    expect(askOf(await view("driver", live))).not.toHaveProperty("until");
    expect(await answer("driver", live, a.id, "accept")).toMatchObject({ scheduledFor: t + 24 * 60 * MIN + 10 * MIN });
  });
});

describe("late for the appointment (V160)", () => {
  const thereBook = (t: number, apptId: unknown) => call<Json>("client", "siosia_book_ride", [PARK, HOME, 5, 15, false, iso(t), apptId, "there"]);
  /** A ride there for the client, arriving 5 minutes early, driven by `driver`. */
  async function there(driver: Who | null = "other") {
    const t = soon(300);
    const apptId = await appointment(t + 20 * MIN);
    const r = await thereBook(t, apptId);
    if (driver) await call(driver, "siosia_claim_booking", [r.id]);
    await clearOutbox();
    return { t, apptId, id: r.id };
  }
  const agree = async (asker: Who, id: unknown, to: number, other: Who) => answer(other, id, askOf(await ask(asker, id, to)).id, "accept");
  const lates = async () => (await outbox()).filter((r) => r.kind === "ride_late");

  it("the carer hears how late, then that the passenger is on time again; unchanged says nothing", async () => {
    const { t, id } = await there();
    await agree("client", id, t + 4 * MIN, "other");
    expect(await lates()).toEqual([]);
    await agree("client", id, t + 8 * MIN, "other");
    expect((await lates())[0].params).toMatchObject({ minutes: 3 });
    await clearOutbox();
    await agree("client", id, t + 14 * MIN, "other"); // late already, now later: told again
    const [p] = await lates();
    expect(p.who).toBe("driver");
    expect(p.params).toMatchObject({ who: "Toria", minutes: 9, client: "Toria", provider: "Roman" });
    expect([Date.parse(String(p.params.etaAt)), Date.parse(String(p.params.at))]).toEqual([t + 29 * MIN, t + 20 * MIN]);
    expect(p.params.service).toBeTruthy();
    await clearOutbox();
    await agree("other", id, t + 2 * MIN, "client");
    expect((await lates())[0].params).toMatchObject({ minutes: 0 });
  });

  it("not the driver who agreed to it", async () => {
    const { t, id } = await there("driver");
    await agree("client", id, t + 14 * MIN, "driver");
    expect(await lates()).toEqual([]);
  });

  it("a booking nobody took tells at once", async () => {
    const { t, id } = await there(null);
    await ask("client", id, t + 15 * MIN);
    expect((await lates()).map((r) => [r.who, r.params.minutes])).toEqual([["driver", 10]]);
  });

  it("only the passenger sees the start and the minutes: never a driver (FR-114)", async () => {
    const { t, apptId, id } = await there(null);
    expect((await view("client", id)).apptStartsAt).toBe(t + 20 * MIN);
    const open = await call<Json[]>("other", "siosia_open_bookings", [PARK.lat, PARK.lng]);
    expect(open).toHaveLength(1);
    expect(open[0].ride).not.toHaveProperty("apptStartsAt");
    await call("other", "siosia_claim_booking", [id]);
    expect(await view("other", id)).not.toHaveProperty("apptStartsAt");
    const rides = async (who: Who) => (await call<Json>(who, "siosia_get_appointment", [apptId])).rides as Json[];
    expect((await rides("client"))[0]).toMatchObject({ mine: true, estMin: 15 });
    expect((await rides("driver"))[0]).not.toHaveProperty("estMin");
    await shift(id, soon(10));
    await call("other", "siosia_cancel_ride", [id, "other"]);
    await h.admin("update public.rides set excluded = '{}' where id = $1", [id]);
    await call("other", "siosia_set_online", [true]);
    const offer = (await call<Json>("other", "siosia_heartbeat", [PARK.lat, PARK.lng])).offer as Json;
    expect(offer.rideId).toBe(id);
    expect(offer).not.toHaveProperty("apptStartsAt");
  });
});

describe("running late (V161)", () => {
  const late = (who: Who, id: unknown, min: number | null) => call<Json>(who, "siosia_running_late", [id, min]);
  const accepted = async (t = soon(120)) => {
    const id = await claimed(t);
    await h.admin("update public.rides set status = 'accepted', accepted_at = now() where id = $1", [id]);
    await clearOutbox();
    return id;
  };

  it("a time agreed away and back does not bring the old note back", async () => {
    const t = soon(120);
    const id = await accepted(t);
    await late("driver", id, 10);
    for (const to of [t + 10 * MIN, t]) {
      const a = (await call<Json>("driver", "siosia_ask_ride_time", [id, new Date(to).toISOString()])).timeAsk as Json;
      await call("client", "siosia_answer_ride_time", [id, a.id, "accept"]);
    }
    expect((await view("client", id)).scheduledFor).toBe(t);
    expect((await view("client", id)).late).toBeUndefined();
  });

  it("the driver says it, both see it, the rider is told once per minutes and time", async () => {
    const t = soon(120);
    const id = await accepted(t);
    const v = await late("driver", id, 10);
    expect(v.late).toMatchObject({ min: 10, eta: t + 10 * MIN });
    expect((await view("client", id)).late).toEqual(v.late);
    expect(v.scheduledFor).toBe(t);
    expect(await told()).toEqual(["driver_late>client"]);
    const p = (await outbox())[0].params;
    expect(p).toMatchObject({ minutes: 10, driver: "Roman" });
    expect([Date.parse(String(p.etaAt)), Date.parse(String(p.at))]).toEqual([t + 10 * MIN, t]);
    expect((await late("driver", id, 10)).late).toEqual(v.late);
    expect(await told()).toHaveLength(1);
    expect((await late("driver", id, 15)).late).toMatchObject({ min: 15 });
    await h.admin("update public.rides set late_note = late_note || jsonb_build_object('at', public.siosia_ms(now()) - 61000) where id = $1", [id]);
    await late("driver", id, 15);
    expect(await told()).toHaveLength(3);
  });

  it("who and when; ends on arrival or a change of time", async () => {
    const t = soon(120);
    const id = await claimed(t);
    expect(await errorOf(late("client", id, 5))).toBe("not_found");
    expect(await errorOf(late("other", id, 5))).toBe("not_found");
    expect(await errorOf(late("driver", "00000000-0000-4000-8000-0000000005ff", 5))).toBe("not_found");
    expect(await errorOf(late("driver", id, 5))).toBe("illegal_transition");
    await h.admin("update public.rides set status = 'accepted', accepted_at = now() where id = $1", [id]);
    for (const bad of [7, null]) expect(await errorOf(late("driver", id, bad))).toBe("bad_input");
    await late("driver", id, 5);
    await answer("driver", id, askOf(await ask("client", id, t + 10 * MIN)).id, "accept");
    expect(await view("client", id)).not.toHaveProperty("late");
    await late("driver", id, 5);
    await call("driver", "siosia_advance", [id, "arrived", null]);
    expect(await view("client", id)).not.toHaveProperty("late");
  });

  it("a ride for now has no expected time", async () => {
    const id = await nowRide();
    expect((await late("driver", id, 5)).late).toMatchObject({ eta: null });
    expect((await outbox())[0].params).toMatchObject({ etaAt: null });
  });

  it("a silent driver who said so is given that much longer", async () => {
    const id = await accepted();
    await late("driver", id, 15);
    /** The ride booked `ago` minutes back, the note said a minute before it, the driver silent since. */
    const age = async (ago: number) => {
      await shift(id, soon(-ago));
      await h.admin(
        "update public.rides set late_note = late_note || jsonb_build_object('sched', public.siosia_ms(scheduled_for), 'at', public.siosia_ms(scheduled_for) - 60000) where id = $1",
        [id]
      );
      await h.admin("update public.driver_status set last_seen = now() - interval '1 hour' where user_id = $1", [U.driver]);
      await sweep();
      return (await h.admin("select status from public.rides where id = $1", [id])).rows[0].status;
    };
    expect(await age(25)).toBe("accepted"); // without the note: lost since 15 minutes after the booked time
    expect(await age(32)).toBe("requested");
  });

  it("push ages and event keys of the 2.26 kinds match push-text", async () => {
    for (const k of ["ride_time_unanswered", "ride_late", "driver_late"]) {
      const r = (await h.admin("select extract(epoch from public.siosia_push_max_age($1))/60 as m, public.siosia_push_event_key($1) as k", [k])).rows[0];
      expect([Number(r.m), r.k]).toEqual([pushMaxAgeMin(k), pushEventKey(k)]);
    }
  });
});

describe("several asks (V162)", () => {
  it("timeAsks holds every live ask awaiting me, oldest first; timeAsk is the first", async () => {
    const t = soon(120);
    const a = await claimed(t);
    const b = await claimed(t + 24 * 60 * MIN);
    await ask("client", b, t + 24 * 60 * MIN + 5 * MIN);
    await ask("client", a, t + 5 * MIN);
    const s = await state("driver");
    expect((s.timeAsks as Json[]).map((r) => r.id)).toEqual([b, a]);
    expect((s.timeAsk as Json).id).toBe(b);
    expect(await state("client")).toMatchObject({ timeAsk: null, timeAsks: [] });
  });
});
