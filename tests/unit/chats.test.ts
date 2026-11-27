// Siosia 2.15 server rules in the engine (the SQL twin is tests/unit/sql-chats.test.ts — same cases,
// V19): the Messages list (FR-349, V99) — rooms grouped by the other person, a person with two phones
// once, a re-dispatched driver's room gone, realms, unread sums, at most 50 people, no user ids; the
// attached ride's thread (FR-350); "Can you help?" not to the client's family (FR-353); a cancelled
// booking says why (FR-354).

import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import { CHATS_MAX, Engine, emptyDb, type DbState, type EngineConfig, type PushEvent } from "../../src/core/engine";
import { pushText } from "../../supabase/functions/_shared/push-text";
import { type AppointmentView, type ChatRoom, type Place } from "../../src/core/types";

const MIN = 60_000;
const HOME: Place = { lat: 52.2319843, lng: 21.0066459, label: "Plac Defilad 1" };
const SCHOOL: Place = { lat: 52.2478, lng: 20.9956, label: "School" };
const CFG: EngineConfig = {
  ...DEFAULT_CONFIG,
  services: DEFAULT_SERVICES,
  inviteCode: "PILOT",
  testInviteCode: "SMOKE TEST",
  masters: [{ id: "nanny", token: "nanny-token", nickname: "Niania", icon: null, fixedFare: null, role: "rider", offers: ["childcare"] }]
};

let db: DbState;
let now: number;
let pushes: PushEvent[];
const at = <T>(fn: (e: Engine) => T): T => {
  const e = new Engine(db, CFG, now);
  const out = fn(e);
  pushes.push(...e.effects.push);
  return out;
};
const pub = (uid: string) => at((e) => e.getProfile(uid))!.publicId!;
function user(uid: string, nick: string, vehicle = false) {
  at((e) => e.join(uid, "pilot", `dev-${uid}`));
  at((e) => e.saveProfile(uid, nick, "en"));
  if (vehicle) at((e) => e.saveVehicle(uid, { make: "Skoda", model: "Fabia", colour: "Blue", plate: `WX ${uid}`, seats: 4 }));
}
const send = (uid: string, room: ChatRoom, text: string) => at((e) => e.sendMessage(uid, room, text));
const chats = (uid: string) => at((e) => e.chats(uid));

/** An accepted childcare of `client` with `provider`, starting in 3 h (its room is open). */
function appt(client: string, provider: string, startMin = 180): AppointmentView {
  const a = at((e) => e.requestService(client, { serviceId: "childcare", providerId: pub(provider), startsAt: now + startMin * MIN, durationMin: 180, place: HOME, note: "" }));
  at((e) => e.answerAppointment(provider, a.id, "accept"));
  return a;
}
const book = (rider: string, min = 120) => at((e) => e.bookRide(rider, { pickup: HOME, dropoff: SCHOOL, estKm: 3, estMin: 8, fareIsEstimate: false, scheduledFor: now + min * MIN }));

beforeEach(() => {
  db = emptyDb();
  now = Date.UTC(2026, 10, 20, 9, 0);
  pushes = [];
  user("client", "Toria");
  user("siosia", "Siosia");
  user("other", "Ewa");
  user("d1", "D1", true);
  user("d2", "D2", true);
  at((e) => e.setOffers("siosia", ["childcare"]));
  at((e) => e.setOffers("other", ["childcare"]));
});

describe("the Messages list (2.15: FR-349, V99)", () => {
  it("groups my rooms by the other person, newest first, with the unread sum and the last line", () => {
    const a1 = appt("client", "siosia", 180);
    const a2 = appt("client", "siosia", 24 * 60);
    const b = book("client");
    at((e) => e.claimBooking("d1", b.id));
    expect(chats("client")).toEqual([]); // no message yet: nothing listed
    send("siosia", `appt:${a1.id}`, "See you at four");
    now += MIN;
    send("d1", `ride:${b.id}`, "Gate 2?");
    now += MIN;
    send("siosia", `appt:${a2.id}`, "And tomorrow?");
    now += MIN;
    send("client", `appt:${a2.id}`, "Yes!");
    const list = chats("client");
    expect(list.map((x) => x.other.nickname)).toEqual(["Siosia", "D1"]);
    const [s, d] = list;
    expect(s.party).toBe(pub("siosia"));
    expect(s.unread).toBe(2);
    expect(s.last).toMatchObject({ text: "Yes!", mine: true, room: `appt:${a2.id}`, topic: { kind: "appt", serviceId: "childcare", at: a2.startsAt } });
    expect(s.rooms.map((r) => [r.room, r.unread, r.open])).toEqual([
      [`appt:${a2.id}`, 1, true],
      [`appt:${a1.id}`, 1, true]
    ]);
    expect(d).toMatchObject({ party: pub("d1"), unread: 1, last: { text: "Gate 2?", mine: false, topic: { kind: "ride", serviceId: null, at: b.scheduledFor } } });
    // The other side sees me once, all read on their side but mine.
    expect(chats("siosia").map((x) => [x.other.nickname, x.unread])).toEqual([["Toria", 1]]);
    // Reading a thread lowers the sum.
    at((e) => e.chat("client", `appt:${a1.id}`, true));
    expect(chats("client")[0].unread).toBe(1);
    // No user id anywhere in what the client gets.
    const json = JSON.stringify(chats("client"));
    for (const uid of ["client", "siosia", "d1"]) expect(json).not.toContain(`"${uid}"`);
  });

  it("a person with two phones (one master profile) is one entry", () => {
    at((e) => e.joinMaster("n1", "nanny-token", "dev-n1", "en"));
    at((e) => e.joinMaster("n2", "nanny-token", "dev-n2", "en"));
    const a1 = appt("client", "n1");
    const a2 = appt("client", "n2", 26 * 60);
    send("n1", `appt:${a1.id}`, "From phone one");
    now += MIN;
    send("n2", `appt:${a2.id}`, "From phone two");
    const list = chats("client");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ party: pub("n2"), unread: 2, last: { text: "From phone two" } });
    expect(list[0].rooms.map((r) => r.room)).toEqual([`appt:${a2.id}`, `appt:${a1.id}`]);
  });

  it("a re-dispatched driver no longer sees the ride's room; the rider sees the new driver", () => {
    const b = book("client");
    at((e) => e.claimBooking("d1", b.id));
    send("client", `ride:${b.id}`, "Gate 2, please");
    expect(chats("d1")).toHaveLength(1);
    at((e) => e.releaseBooking("d1", b.id));
    expect(chats("d1")).toEqual([]);
    expect(chats("client")).toEqual([]); // no driver: no room
    at((e) => e.claimBooking("d2", b.id));
    expect(chats("d1")).toEqual([]);
    send("d2", `ride:${b.id}`, "On it");
    expect(chats("client").map((x) => x.other.nickname)).toEqual(["D2"]);
  });

  it("family members are no party; a closed room is listed read-only; realms never meet", () => {
    user("mum", "Anna");
    at((e) => e.inviteToFamily("client", pub("mum")));
    at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
    const a = appt("client", "siosia", 60);
    send("siosia", `appt:${a.id}`, "Hi");
    expect(chats("mum")).toEqual([]);
    now += 60 * MIN + 180 * MIN + 25 * 60 * MIN; // ended more than 24 h ago
    expect(chats("client")[0].rooms[0].open).toBe(false);
    // A test account has no rooms with real members: its list is empty.
    at((e) => e.join("t1", "smoke test", "dev-t1"));
    at((e) => e.saveProfile("t1", "Test", "en"));
    expect(chats("t1")).toEqual([]);
  });

  it(`names at most ${CHATS_MAX} people`, () => {
    at((e) => e.saveVehicle("client", { make: "Skoda", model: "Fabia", colour: "Blue", plate: "WX C", seats: 4 }));
    for (let i = 0; i < CHATS_MAX + 2; i++) {
      const r = `r${i}`;
      user(r, `Rider ${i}`);
      const b = book(r, 120 + i * 60);
      at((e) => e.claimBooking("client", b.id));
      send(r, `ride:${b.id}`, `Hello ${i}`);
      now += 1000;
    }
    const list = chats("client");
    expect(list).toHaveLength(CHATS_MAX);
    expect(list[0].other.nickname).toBe(`Rider ${CHATS_MAX + 1}`);
  });
});

describe("the attached ride's thread (2.15: FR-350)", () => {
  it("the passenger's own ride with a driver carries its unread count; the other party's does not", () => {
    const a = appt("client", "siosia", 24 * 60);
    at((e) => e.bookRide("client", { pickup: HOME, dropoff: SCHOOL, estKm: 3, estMin: 8, fareIsEstimate: false, scheduledFor: a.startsAt - 30 * MIN, appointmentId: a.id, leg: "there" }));
    const ride = at((e) => e.getAppointment("client", a.id)).rides[0];
    expect(ride).toMatchObject({ mine: true, driver: null, unread: 0 });
    at((e) => e.claimBooking("d1", ride.rideId));
    send("d1", `ride:${ride.rideId}`, "I'll be there 10 min early");
    expect(at((e) => e.getAppointment("client", a.id)).rides[0]).toMatchObject({ driver: { nickname: "D1" }, unread: 1 });
    expect(at((e) => e.getAppointment("siosia", a.id)).rides[0].unread).toBeUndefined();
  });
});

describe("notifications that do not mislead (2.15: FR-353, FR-354)", () => {
  it("an open request's “Can you help?” skips the client's own family", () => {
    user("mum", "Anna");
    at((e) => e.inviteToFamily("client", pub("mum")));
    at((e) => e.answerInvite("mum", e.family("mum").incoming[0].id, "join"));
    pushes = [];
    at((e) => e.requestService("client", { serviceId: "childcare", providerId: null, startsAt: now + 24 * 60 * MIN, durationMin: 180, place: HOME, note: "" }));
    const told = pushes.filter((p) => p.kind === "appt_open").map((p) => p.userId).sort();
    expect(told).toEqual(["d1", "d2", "other", "siosia"]);
  });

  it("a booking cancelled with its appointment says so to the driver, not “by the rider”", () => {
    const a = appt("client", "siosia", 24 * 60);
    const r = at((e) => e.bookRide("client", { pickup: HOME, dropoff: SCHOOL, estKm: 3, estMin: 8, fareIsEstimate: false, scheduledFor: a.startsAt - 30 * MIN, appointmentId: a.id, leg: "there" }));
    at((e) => e.claimBooking("d1", r.id));
    pushes = [];
    at((e) => e.cancelAppointment("siosia", a.id, null, "one"));
    const p = pushes.find((x) => x.kind === "booking_cancelled")!;
    expect(p).toMatchObject({ userId: "d1", params: { reason: "appointment_cancelled" } });
    expect(pushText("booking_cancelled", p.params, "en", "Europe/Warsaw").body).toMatch(/appointment it was for was cancelled/);
    expect(pushText("booking_cancelled", p.params, "en", "Europe/Warsaw").body).not.toMatch(/rider/);
    // The rider cancelling their own booking keeps the old words.
    const b = book("client");
    at((e) => e.claimBooking("d2", b.id));
    pushes = [];
    at((e) => e.cancelRide("client", b.id));
    const q = pushes.find((x) => x.kind === "booking_cancelled")!;
    expect(q.params.reason).toBe("rider");
    expect(pushText("booking_cancelled", q.params, "pl", "Europe/Warsaw").body).toMatch(/pasażer anulował/);
  });
});
