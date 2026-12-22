// @vitest-environment node
// Siosia 2.25 (FR-420–422, V157, V158) against the REAL SQL migration in PGlite. Same cases as
// ride-time.test.ts (V19). SQL has no fake clock: rows are shifted instead.

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pushEventKey, pushMaxAgeMin, pushText } from "../../supabase/functions/_shared/push-text";
import { createHarness, errorOf, type Json, type SqlHarness } from "./sql-harness";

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
    expect(Object.keys(askOf(v)).sort()).toEqual(["at", "by", "from", "id", "mine", "to"]);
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
      ["select public.siosia_time_ask_json(null::public.rides, $1)", [U.client]]
    ] as const)
      expect(await errorOf(h.as(U.client, sql, [...args]))).toMatch(/permission denied for function/);
    expect(await errorOf(h.asAnonRole("select public.siosia_ask_ride_time($1, now())", [id]))).toMatch(/permission denied for function/);
    expect((await h.asAnonRole<Json>("select public.siosia_config()")).features).toContain("rideTime");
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
