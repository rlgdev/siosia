// Notifications: the shared texts (EN/PL, deployment time zone) and the push-dispatch logic that
// sends the queued messages (with fakes for the database and the push service).

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backend/types";
import { disablePush, enablePush, pushState } from "../../src/services/push";
import { apptStatusText, CHAT_PUSH_CHARS, kidsText, leadText, PUSH_KINDS, pushEventKey, pushEventPassed, pushMaxAgeMin, pushText, pushUrl, rideLineText } from "../../supabase/functions/_shared/push-text";
import { CHAT_GRACE_MS, claimRows, dispatch, MAX_ATTEMPTS, openUrl, RUN_BUDGET_MS, SEND_TIMEOUT_MS, tooOld, type Deps, type OutboxRow, type Subscription } from "../../supabase/functions/push-dispatch/dispatch";

const AT = Date.UTC(2026, 9, 12, 12, 30); // 14:30 in Warsaw (CEST)

describe("notification texts", () => {
  it("names the driver, the place and the booked time in the deployment's time zone", () => {
    expect(pushText("time_to_go", { at: AT, pickup: "Krakowskie Przedmieście 26, Warszawa", rider: "Toria" }, "en", "Europe/Warsaw", "r1")).toEqual({
      title: "Time to go",
      body: "Pickup 14:30: Toria at Krakowskie Przedmieście 26, Warszawa. Open Siosia.",
      tag: "time_to_go:r1"
    });
    expect(pushText("booking_taken", { at: new Date(AT).toISOString(), driver: "Roman" }, "pl", "Europe/Warsaw").title).toBe("Roman Cię zawiezie");
    expect(pushText("booking_taken", { at: AT, driver: "Roman" }, "pl", "Europe/Warsaw").body).toMatch(/^Twój kurs .*14:30 ma kierowcę\.$/);
    expect(pushText("driver_arrived", { driver: "Roman" }, "xx", "Nowhere/Bad_Zone").title).toBe("Roman is here");
    // 2.2 (FR-180): the car set off towards a booked pickup.
    expect(pushText("driver_departed", { driver: "Roman" }, "en", "Europe/Warsaw", "r1")).toEqual({
      title: "Roman has set off",
      body: "The car is moving towards your pickup — see it on the map.",
      tag: "driver_departed:r1"
    });
    expect(pushText("driver_departed", { driver: "Roman" }, "pl", "Europe/Warsaw").title).toBe("Roman ruszył(a)");
    expect(openUrl("driver_departed")).toBe("./");
  });
});

describe("2.0 appointment texts (§8, V8)", () => {
  const TZ = "Europe/Warsaw";
  const H = 3600_000;
  const base = { service: "Childcare", at: AT, end: AT + 3 * H, client: "Toria", provider: "Siosia", place: "Krakowskie Przedmieście 26" };

  it("asks the provider, with the time range in the deployment's time zone", () => {
    expect(pushText("appt_new", base, "en", TZ, "a1")).toEqual({
      title: "New request: Childcare Mon 12 Oct, 14:30",
      body: "Toria asks for Childcare, Mon 12 Oct, 14:30–17:30. Answer in Siosia → Planned.",
      tag: "appt_new:a1"
    });
    const pl = pushText("appt_new", { ...base, service: "Opieka nad dziećmi" }, "pl", TZ, "a1");
    expect(pl.title).toMatch(/^Nowa prośba: Opieka nad dziećmi .*12 paź.*14:30$/);
    expect(pl.body).toMatch(/^Toria prosi o: Opieka nad dziećmi, .*14:30–17:30\. Odpowiedz w Siosi → Zaplanowane\.$/);
  });

  it("names a series' rule, span and count, and the dates declined on answer", () => {
    const series = { ...base, service: "Learning", end: AT + H, rule: "weekly" as const, count: 8, first: AT, last: AT + 49 * 24 * H };
    expect(pushText("appt_new", series, "en", TZ).body).toBe("Toria asks for Learning, every Mon 14:30–15:30, 12 Oct – 30 Nov (8×). Answer in Siosia → Planned.");
    expect(pushText("appt_new", { ...series, service: "Nauka" }, "pl", TZ).body).toBe("Toria prosi o: Nauka, co poniedziałek 14:30–15:30, 12 paź – 30 lis (8×). Odpowiedz w Siosi → Zaplanowane.");
    expect(pushText("appt_new", { ...series, rule: "biweekly", first: AT + 2 * 24 * H }, "pl", TZ).body).toMatch(/co drugą środę/);
    const ok = pushText("appt_accepted", { ...series, accepted: 7, declined: [AT + 7 * 24 * H] }, "en", TZ);
    expect(ok).toMatchObject({ title: "Siosia accepted", body: "Learning every Mon 14:30–15:30, 12 Oct – 30 Nov (8×) is confirmed. 7 of 8 confirmed; declined: 19 Oct" });
    expect(pushText("appt_cancelled", { ...base, who: "Toria", from: AT, left: 4 }, "en", TZ).body).toBe(
      "Cancelled by Toria: Childcare Mon 12 Oct, 14:30–17:30. From 12 Oct, 4 left."
    );
  });

  it("reminds with the status and the ride lines — the same words Planned shows", () => {
    const r = { ...base, lead: 1440, other: "Siosia", status: "confirmed", rides: [{ leg: "there", status: "confirmed", driver: "Roman" }] };
    expect(pushText("appt_reminder", r, "en", TZ, "a1")).toEqual({
      title: "Tomorrow: Childcare Mon 12 Oct, 14:30–17:30",
      body: "With Siosia · Krakowskie Przedmieście 26. Confirmed. Ride there: Roman ✓",
      tag: "appt_reminder:a1"
    });
    expect(pushText("appt_reminder", { ...r, service: "Opieka", lead: 120, rides: [{ leg: "back", status: "pending", driver: null }] }, "pl", TZ).body).toBe(
      "Z Siosia · Krakowskie Przedmieście 26. Potwierdzone. Przejazd powrotny: jeszcze bez kierowcy"
    );
    expect(pushText("appt_reminder", { ...r, status: "waiting", rides: [] }, "en", TZ).body).toBe("With Siosia · Krakowskie Przedmieście 26. Waiting for an answer from Siosia.");
    expect(apptStatusText("answer", "Siosia", "pl")).toBe("Odpowiedz, proszę");
    expect(rideLineText({ leg: "there", status: "failed" }, "en")).toBe("Ride there: no driver found");
    expect([leadText(1440, "en"), leadText(120, "pl"), leadText(30, "en"), leadText(180, "pl")]).toEqual(["Tomorrow", "Za 2 godziny", "In 30 min", "Za 3 godz."]);
  });

  it("tells the other party about the attached ride", () => {
    expect(pushText("appt_ride_taken", { ...base, leg: "there", driver: "Roman" }, "en", TZ)).toMatchObject({
      title: "Ride confirmed: Roman",
      body: "Childcare Mon 12 Oct, 14:30: the ride there has a driver."
    });
    expect(pushText("appt_ride_added", { ...base, leg: "back", who: "Siosia", time: AT + 3 * H + 5 * 60_000 }, "pl", TZ).body).toMatch(/przejazd powrotny o 17:35, szukamy kierowcy\.$/);
  });
});

describe("2.1 open request texts (FR-162, FR-164, V36, V37)", () => {
  const TZ = "Europe/Warsaw";
  const H = 3600_000;
  // As the backends send it: no provider ("" from siosia_nick, or nothing), open: true.
  const open = { service: "Childcare", at: AT, end: AT + 3 * H, client: "Toria", provider: "", place: "Krakowskie Przedmieście 26", open: true };
  const series = { ...open, service: "Learning", end: AT + H, rule: "weekly" as const, count: 8, first: AT, last: AT + 49 * 24 * H };

  it("asks every other member to take it, with the range and the place, opening Planned", () => {
    expect(pushText("appt_open", open, "en", TZ, "a1")).toEqual({
      title: "Can you help? Childcare",
      body: "Toria asks: Childcare Mon 12 Oct, 14:30–17:30 · Krakowskie Przedmieście 26. Open Siosia to take it.",
      tag: "appt_open:a1"
    });
    expect(pushText("appt_open", { ...open, service: "Opieka nad dziećmi" }, "pl", TZ, "a1")).toMatchObject({
      title: "Możesz pomóc? Opieka nad dziećmi",
      body: expect.stringMatching(/^Toria prosi o pomoc: Opieka nad dziećmi .*12 paź, 14:30–17:30 · Krakowskie Przedmieście 26\. Otwórz Siosię, aby się tego podjąć\.$/)
    });
    expect(pushText("appt_open", { ...open, place: "" }, "en", TZ).body).toBe("Toria asks: Childcare Mon 12 Oct, 14:30–17:30. Open Siosia to take it.");
    expect(openUrl("appt_open")).toBe("./?open=planned");
    expect(openUrl("appt_open", open, "a1")).toBe("./?appointment=a1");
  });

  it("2.15 (FR-355): every appointment kind with an id opens that appointment, even a declined, cancelled or expired one", () => {
    const kinds = ["appt_new", "appt_open", "appt_accepted", "appt_declined", "appt_cancelled", "appt_expired", "appt_reminder", "appt_ride_added", "appt_ride_taken", "appt_ride_lost", "appt_ride_failed", "appt_summary", "appt_tip", "appt_change_proposed"] as const;
    for (const k of kinds) expect(openUrl(k, {}, "a7")).toBe("./?appointment=a7");
    for (const k of ["appt_declined", "appt_cancelled", "appt_expired", "appt_reminder"] as const) expect(openUrl(k, {})).toBe("./?open=planned");
    expect(openUrl("booking_cancelled", {}, "a7")).toBe("./?open=planned");
  });

  it("2.15 (FR-354): a cancelled booking says why — neutral without a reason", () => {
    const p = { at: AT, pickup: "Krakowskie Przedmieście 26" };
    expect(pushText("booking_cancelled", p, "en", TZ, "r1").body).toBe("Mon 12 Oct, 14:30 from Krakowskie Przedmieście 26 was cancelled.");
    expect(pushText("booking_cancelled", { ...p, reason: "rider" }, "en", TZ, "r1").body).toBe("Mon 12 Oct, 14:30 from Krakowskie Przedmieście 26 was cancelled by the rider.");
    expect(pushText("booking_cancelled", { ...p, reason: "appointment_cancelled" }, "en", TZ).body).toBe(
      "Mon 12 Oct, 14:30 from Krakowskie Przedmieście 26: the appointment it was for was cancelled."
    );
    expect(pushText("booking_cancelled", { ...p, reason: "appointment_changed" }, "pl", TZ).body).toMatch(/termin zmieniono/);
    // (a shortened session cancels the back ride too: the words say changed, not moved)
    expect(pushText("booking_cancelled", { ...p, reason: "appointment_changed" }, "en", TZ).body).toBe(
      "Mon 12 Oct, 14:30 from Krakowskie Przedmieście 26: the appointment was changed and the new pickup is too soon, so the ride is off."
    );
    expect(pushText("booking_cancelled", { ...p, reason: "appointment_cancelled" }, "pl", TZ)).toMatchObject({ title: "Rezerwacja anulowana", tag: "booking_cancelled:" });
    expect(pushText("booking_cancelled", p, "pl", TZ).body).not.toMatch(/pasażer/);
    expect(pushText("booking_cancelled", { ...p, reason: "whatever" }, "en", TZ).body).toBe("Mon 12 Oct, 14:30 from Krakowskie Przedmieście 26 was cancelled.");
  });

  it("names a series' rule, span and count, like appt_new", () => {
    expect(pushText("appt_open", series, "en", TZ).body).toBe(
      "Toria asks: Learning every Mon 14:30–15:30, 12 Oct – 30 Nov (8×) · Krakowskie Przedmieście 26. Open Siosia to take it."
    );
    expect(pushText("appt_open", { ...series, service: "Nauka" }, "pl", TZ).body).toBe(
      "Toria prosi o pomoc: Nauka co poniedziałek 14:30–15:30, 12 paź – 30 lis (8×) · Krakowskie Przedmieście 26. Otwórz Siosię, aby się tego podjąć."
    );
    expect(pushText("appt_open", { ...series, rule: "biweekly", first: AT + 2 * 24 * H }, "pl", TZ).body).toMatch(/co drugą środę/);
  });

  it("reads 'waiting for someone to take it' while open — also a waiting client with no provider", () => {
    expect(apptStatusText("open", null, "en")).toBe("Waiting for someone to take it");
    expect(apptStatusText("open", undefined, "pl")).toBe("Czeka, aż ktoś się podejmie");
    expect(apptStatusText("waiting", "", "en")).toBe("Waiting for someone to take it");
    expect(apptStatusText("waiting", null, "pl")).toBe("Czeka, aż ktoś się podejmie");
    expect(apptStatusText("waiting", "Siosia", "en")).toBe("Waiting for an answer from Siosia"); // unchanged with a provider
  });

  it("tells the client that nobody took it when it expires — no provider name", () => {
    expect(pushText("appt_expired", open, "en", TZ, "a1")).toEqual({
      title: "Nobody took it",
      body: "Nobody took your request: Childcare Mon 12 Oct, 14:30–17:30.",
      tag: "appt_expired:a1"
    });
    expect(pushText("appt_expired", { ...open, service: "Opieka" }, "pl", TZ)).toMatchObject({
      title: "Nikt się nie zgłosił",
      body: expect.stringMatching(/^Nikt nie przyjął Twojej prośby: Opieka .*12 paź, 14:30–17:30\.$/)
    });
    expect(pushText("appt_expired", series, "en", TZ).body).toBe("Nobody took your request: Learning every Mon 14:30–15:30, 12 Oct – 30 Nov (8×).");
    // Without the flag, a missing provider still reads as open; with a provider, the 2.0 words stay.
    expect(pushText("appt_expired", { ...open, open: undefined, provider: undefined }, "en", TZ).title).toBe("Nobody took it");
    expect(pushText("appt_expired", { ...open, open: undefined, provider: "Siosia" }, "en", TZ).title).toBe("No answer from Siosia");
  });

  it("reminds the client of an open request without a provider", () => {
    const r = { ...open, lead: 1440, role: "client" as const, other: "", status: "open", rides: [] };
    expect(pushText("appt_reminder", r, "en", TZ, "a1")).toEqual({
      title: "Tomorrow: Childcare Mon 12 Oct, 14:30–17:30",
      body: "Your open request · Krakowskie Przedmieście 26. Waiting for someone to take it.",
      tag: "appt_reminder:a1"
    });
    expect(pushText("appt_reminder", { ...r, lead: 120 }, "pl", TZ).body).toBe("Twoja otwarta prośba · Krakowskie Przedmieście 26. Czeka, aż ktoś się podejmie.");
    expect(pushText("appt_reminder", { ...r, place: "" }, "en", TZ).body).toBe("Your open request. Waiting for someone to take it.");
    // Status "waiting" with no provider and no flag (a backend that does not say open) reads the same.
    expect(pushText("appt_reminder", { ...r, open: undefined, status: "waiting", provider: undefined }, "en", TZ).body).toBe(
      "Your open request · Krakowskie Przedmieście 26. Waiting for someone to take it."
    );
    // No other party for any other reason: the place and the status, never "With  ·".
    expect(pushText("appt_reminder", { ...r, open: undefined, status: "confirmed" }, "en", TZ).body).toBe("Krakowskie Przedmieście 26. Confirmed.");
    expect(pushText("appt_reminder", { ...r, open: undefined, status: "confirmed", place: "" }, "pl", TZ).body).toBe("Potwierdzone.");
  });

  it("the taker's accept reads as a normal accept", () => {
    expect(pushText("appt_accepted", { ...open, open: undefined, provider: "Ewa" }, "en", TZ)).toMatchObject({
      title: "Ewa accepted",
      body: "Childcare Mon 12 Oct, 14:30–17:30 is confirmed."
    });
  });

  it("never prints undefined, null or a placeholder for any appointment kind without a provider", () => {
    const kinds = [
      "appt_new",
      "appt_open",
      "appt_accepted",
      "appt_declined",
      "appt_cancelled",
      "appt_expired",
      "appt_reminder"
    ] as const;
    const variants = [
      open,
      series,
      { ...open, provider: undefined },
      { ...open, provider: null as unknown as string, open: undefined },
      { ...open, place: "", other: "", status: "open", lead: 120, role: "client" as const },
      { ...open, other: undefined, status: "waiting", lead: 1440, role: "client" as const, open: undefined },
      { ...open, who: undefined, from: AT, left: 2 }
    ];
    for (const kind of kinds)
      for (const lang of ["en", "pl"])
        for (const p of variants) {
          const t = pushText(kind, p, lang, TZ, "a1");
          for (const s of [t.title, t.body]) {
            expect(s, `${kind} ${lang} ${JSON.stringify(p)}`).not.toMatch(/undefined|null|NaN|[{}]/);
            // No empty name: no leading or dangling punctuation, no "With ·", "by :", "przez:." …
            expect(s, `${kind} ${lang}`).not.toMatch(/^[\s.,·:]|\s[.,:·]\s*$|\s{2}|(?<!\p{L})(With|Z|from|od|by)\s*[.,·:]|przez:\s*[.,·]/u);
            expect(s.length, `${kind} ${lang}`).toBeGreaterThan(5);
          }
          expect(t.tag).toBe(`${kind}:a1`);
        }
  });
});

describe("2.3 chat and kids texts (FR-202, FR-222, V48)", () => {
  const TZ = "Europe/Warsaw";
  const H = 3600_000;
  const base = { service: "Childcare", at: AT, end: AT + 3 * H, client: "Toria", provider: "Siosia", place: "Krakowskie Przedmieście 26" };
  const kids = ["Zosia", "Kuba"];

  it("shows a chat message as sender / text, tagged by the room so the newest replaces the rest", () => {
    expect(pushText("chat_message", { sender: "Toria", text: "Running 5 min late", room: "ride:r1" }, "en", TZ, "r1")).toEqual({
      title: "Toria",
      body: "Running 5 min late",
      tag: "chat:ride:r1"
    });
    expect(pushText("chat_message", { sender: "Toria", text: "Jestem za 5 min", room: "appt:a1" }, "pl", TZ, "a1")).toEqual({
      title: "Toria",
      body: "Jestem za 5 min",
      tag: "chat:appt:a1"
    });
    // Two messages of one room share the tag; another room has its own; the id alone is a fallback.
    expect(pushText("chat_message", { sender: "Roman", text: "ok", room: "ride:r1" }, "en", TZ, "r1").tag).toBe("chat:ride:r1");
    expect(pushText("chat_message", { sender: "Roman", text: "ok", room: "ride:r2" }, "en", TZ, "r2").tag).toBe("chat:ride:r2");
    expect(pushText("chat_message", { sender: "Roman", text: "ok" }, "en", TZ, "r1").tag).toBe("chat:r1");
    // The sender's words stay as typed (no template tidying): "...", a leading dot; only whitespace collapses.
    expect(pushText("chat_message", { sender: "Roman", text: "  Wait...  \n .ok, {x} " , room: "ride:r1" }, "en", TZ).body).toBe("Wait... .ok, {x}");
    // No nickname: "Someone" / "Ktoś"; no text: an empty body, never undefined.
    expect(pushText("chat_message", { room: "ride:r1" }, "en", TZ)).toEqual({ title: "Someone", body: "", tag: "chat:ride:r1" });
    expect(pushText("chat_message", { sender: "", text: "hej", room: "ride:r1" }, "pl", TZ).title).toBe("Ktoś");
    // At most 80 characters, then an ellipsis. C21: the backends queue the full text (a message may be
    // 500 characters long) — this is the one place that cuts; exactly 80 characters get no ellipsis.
    expect(CHAT_PUSH_CHARS).toBe(80);
    const full = pushText("chat_message", { sender: "Toria", text: "x".repeat(500), room: "ride:r1" }, "en", TZ).body;
    expect(full).toBe(`${"x".repeat(80)}…`);
    expect(full).toHaveLength(81);
    expect(pushText("chat_message", { sender: "Toria", text: "x".repeat(500), room: "ride:r1" }, "pl", TZ).body).toBe(`${"x".repeat(80)}…`);
    expect(pushText("chat_message", { sender: "Toria", text: "x".repeat(100), room: "ride:r1" }, "en", TZ).body).toBe(`${"x".repeat(80)}…`);
    expect(pushText("chat_message", { sender: "Toria", text: "x".repeat(80), room: "ride:r1" }, "en", TZ).body).not.toContain("…");
    expect(pushText("chat_message", { sender: "Toria", text: "x".repeat(80), room: "ride:r1" }, "en", TZ).body).toBe("x".repeat(80));
    expect(pushText("chat_message", { sender: "Toria", text: `${"y".repeat(79)} zzzz`, room: "ride:r1" }, "en", TZ).body).toBe(`${"y".repeat(79)}…`);
  });

  it("opens the room from a chat notification; the other kinds keep their URLs", () => {
    expect(openUrl("chat_message", { room: "ride:r1" })).toBe("./?chat=ride:r1");
    expect(openUrl("chat_message", { room: "appt:a1" })).toBe("./?chat=appt:a1");
    expect(openUrl("chat_message", {})).toBe("./");
    expect(openUrl("chat_message")).toBe("./");
    expect(openUrl("appt_accepted", { room: "appt:a1" })).toBe("./?open=planned");
    expect(openUrl("driver_coming", { room: "ride:r1" })).toBe("./");
  });

  it("names the attached kids to the provider — request, accept, reminder — in EN and PL", () => {
    expect(pushText("appt_new", { ...base, kids }, "en", TZ).body).toBe("Toria asks for Childcare, Mon 12 Oct, 14:30–17:30, with Zosia and Kuba. Answer in Siosia → Planned.");
    expect(pushText("appt_new", { ...base, service: "Opieka", kids }, "pl", TZ).body).toMatch(/^Toria prosi o: Opieka, .*14:30–17:30, z: Zosia i Kuba\. Odpowiedz w Siosi → Zaplanowane\.$/);
    // The accept copy the backend sends to the provider (role set or not).
    expect(pushText("appt_accepted", { ...base, kids, role: "provider" }, "en", TZ).body).toBe("Childcare Mon 12 Oct, 14:30–17:30 is confirmed, with Zosia and Kuba.");
    expect(pushText("appt_accepted", { ...base, kids }, "en", TZ).body).toBe("Childcare Mon 12 Oct, 14:30–17:30 is confirmed, with Zosia and Kuba.");
    expect(pushText("appt_accepted", { ...base, service: "Opieka", kids, role: "provider" }, "pl", TZ).body).toMatch(/14:30–17:30 — potwierdzone, z: Zosia i Kuba\.$/);
    const r = { ...base, lead: 1440, role: "provider" as const, other: "Toria", status: "confirmed", kids, rides: [{ leg: "there", status: "confirmed", driver: "Roman" }] };
    expect(pushText("appt_reminder", r, "en", TZ, "a1")).toEqual({
      title: "Tomorrow: Childcare Mon 12 Oct, 14:30–17:30",
      body: "With Toria · Krakowskie Przedmieście 26, with Zosia and Kuba. Confirmed. Ride there: Roman ✓",
      tag: "appt_reminder:a1"
    });
    expect(pushText("appt_reminder", { ...r, service: "Opieka", lead: 120, rides: [] }, "pl", TZ).body).toBe("Z Toria · Krakowskie Przedmieście 26, z: Zosia i Kuba. Potwierdzone.");
    expect(pushText("appt_reminder", { ...r, place: "" }, "en", TZ).body).toBe("With Toria, with Zosia and Kuba. Confirmed. Ride there: Roman ✓");
    // One kid, three kids: "and" / "i" only before the last.
    expect(pushText("appt_new", { ...base, kids: ["Zosia"] }, "en", TZ).body).toContain(", with Zosia. Answer");
    expect(pushText("appt_new", { ...base, kids: ["Zosia", "Kuba", "Ola"] }, "pl", TZ).body).toContain(", z: Zosia, Kuba i Ola. Odpowiedz");
    expect(kidsText(["Zosia", "Kuba", "Ola"], "en")).toBe("Zosia, Kuba and Ola");
    expect(kidsText([" Zosia ", "", "Kuba"], "pl")).toBe("Zosia i Kuba");
    expect(kidsText(["Zosia"], "pl")).toBe("Zosia");
    expect(kidsText([], "en")).toBe("");
    expect(kidsText(undefined, "pl")).toBe("");
  });

  it("never names kids to the client, and prints nothing (no undefined) when none are attached", () => {
    const client = { ...base, lead: 1440, role: "client" as const, other: "Siosia", status: "confirmed", kids: ["Zosia"], rides: [] };
    expect(pushText("appt_reminder", client, "en", TZ).body).toBe("With Siosia · Krakowskie Przedmieście 26. Confirmed.");
    expect(pushText("appt_accepted", { ...base, role: "client", kids: ["Zosia"] }, "pl", TZ).body).toMatch(/— potwierdzone\.$/);
    expect(pushText("appt_new", { ...base, role: "client", kids: ["Zosia"] }, "en", TZ).body).not.toContain("Zosia");
    for (const none of [undefined, [], [""], ["  "]])
      for (const lang of ["en", "pl"])
        for (const kind of ["appt_new", "appt_accepted", "appt_reminder"] as const) {
          const t = pushText(kind, { ...base, kids: none, role: "provider", other: "Toria", status: "confirmed", lead: 120 }, lang, TZ, "a1");
          expect(t.body, `${kind} ${lang} ${JSON.stringify(none)}`).not.toMatch(/undefined|null|with\s*[.,]|z:\s*[.,]|,\s*,|\s{2}|\s[.,]/);
        }
    // Without kids the 2.0 words are untouched.
    expect(pushText("appt_new", base, "en", TZ).body).toBe("Toria asks for Childcare, Mon 12 Oct, 14:30–17:30. Answer in Siosia → Planned.");
    expect(pushText("appt_accepted", base, "en", TZ).body).toBe("Childcare Mon 12 Oct, 14:30–17:30 is confirmed.");
    expect(pushText("appt_accepted", { ...base, service: "Opieka" }, "pl", TZ).body).toMatch(/— potwierdzone\.$/);
  });

  it("ships chat_message, the chat URL and the kids words in the push-dispatch bundle (B8: the Edge Function is pasted from it)", () => {
    const bundle = readFileSync("supabase/functions/push-dispatch/dist-bundle.ts", "utf-8");
    for (const s of ["chat_message", "./?chat=", "kidsText", "with ${", "z: ${", "chat:${"]) expect(bundle, s).toContain(s);
    // C6: the read check (messages.read_at by the message id) and the grace are in the bundle too.
    for (const s of ["isMessageRead", '"read_at"', "messageId", "CHAT_GRACE_MS"]) expect(bundle, s).toContain(s);
  });
});

describe("push-dispatch", () => {
  const row = (id: number, user: string, attempts = 0): OutboxRow => ({
    id,
    user_id: user,
    kind: "driver_coming",
    ride_id: "r1",
    params: { driver: "Roman" },
    lang: "en",
    tz: "Europe/Warsaw",
    attempts
  });
  const sub = (endpoint: string): Subscription => ({ endpoint, p256dh: "p".repeat(20), auth: "a".repeat(12) });

  /** The clock of the fake runs: 2026-10-22 10:00 UTC. */
  const NOW = Date.UTC(2026, 9, 22, 10, 0, 0);

  function fake(rows: OutboxRow[], subs: Record<string, Subscription[]>, fail: Record<string, number>, read: Set<string> = new Set()) {
    const log = {
      sent: [] as string[],
      payloads: [] as string[],
      marked: [] as number[],
      failed: [] as number[],
      dropped: [] as string[],
      /** The read checks and the sends, in order (the check must come before the send). */
      asked: [] as string[],
      waited: [] as number[]
    };
    const deps: Deps = {
      pending: async () => rows,
      subscriptions: async (u) => subs[u] ?? [],
      send: async (s, payload) => {
        if (fail[s.endpoint]) throw Object.assign(new Error("push service"), { statusCode: fail[s.endpoint] });
        log.sent.push(s.endpoint);
        log.payloads.push(payload);
        log.asked.push(`send:${JSON.parse(payload).tag}`);
      },
      markSent: async (id) => void log.marked.push(id),
      markFailed: async (id) => void log.failed.push(id),
      dropSubscription: async (e) => void log.dropped.push(e),
      isMessageRead: async (messageId) => {
        log.asked.push(`read?:${messageId}`);
        return read.has(messageId);
      },
      now: () => NOW,
      wait: async (ms) => void log.waited.push(ms)
    };
    return { deps, log };
  }

  it("tags appointment notifications with the appointment and opens it (2.15: FR-355)", async () => {
    const { deps, log } = fake([{ ...row(9, "rider", 1), kind: "appt_accepted", ride_id: null, appointment_id: "a9", params: { provider: "Siosia", service: "Childcare", at: AT } }], { rider: [sub("https://push/a")] }, {});
    await dispatch(deps);
    expect(JSON.parse(log.payloads[0])).toMatchObject({ title: "Siosia accepted", tag: "appt_accepted:a9", url: "./?appointment=a9" });
    expect(openUrl("driver_coming")).toBe("./");
  });

  it("sends an open request to a member as appt_open, tagged by the appointment, opening it (V36; 2.15: C3 with I can do it)", async () => {
    const params = { service: "Childcare", at: AT, end: AT + 3 * 3600_000, client: "Toria", provider: "", place: "Krakowskie Przedmieście 26", open: true };
    const { deps, log } = fake([{ ...row(11, "ewa", 1), kind: "appt_open", ride_id: null, appointment_id: "a11", params }], { ewa: [sub("https://push/e")] }, {});
    expect(await dispatch(deps)).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
    expect(JSON.parse(log.payloads[0])).toEqual({
      title: "Can you help? Childcare",
      body: "Toria asks: Childcare Mon 12 Oct, 14:30–17:30 · Krakowskie Przedmieście 26. Open Siosia to take it.",
      tag: "appt_open:a11",
      url: "./?appointment=a11",
      kind: "appt_open"
    });
  });

  it("sends a chat message tagged by its room and opening that chat (FR-222, V48)", async () => {
    const { deps, log } = fake(
      [{ ...row(12, "roman", 1), kind: "chat_message", ride_id: "r1", params: { sender: "Toria", text: "Running 5 min late", room: "ride:r1" } }],
      { roman: [sub("https://push/r")] },
      {}
    );
    expect(await dispatch(deps)).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
    // kind and room ride along, so the service worker can hand the message to an open thread.
    expect(JSON.parse(log.payloads[0])).toEqual({ title: "Toria", body: "Running 5 min late", tag: "chat:ride:r1", url: "./?chat=ride:r1", kind: "chat_message", room: "ride:r1" });
    // An appointment room: appointment_id set for the outbox, the room still rules the tag and the URL.
    const appt = fake(
      [{ ...row(13, "siosia", 1), kind: "chat_message", ride_id: null, appointment_id: "a1", params: { sender: "Toria", text: "Hi", room: "appt:a1" } }],
      { siosia: [sub("https://push/s")] },
      {}
    );
    await dispatch(appt.deps);
    expect(JSON.parse(appt.log.payloads[0])).toMatchObject({ title: "Toria", body: "Hi", tag: "chat:appt:a1", url: "./?chat=appt:a1" });
  });

  it("opens Planned for booking notifications too: their Take it lives there in 2.0, ./ is S1 (C16, FR-125)", async () => {
    const kinds = ["booking_new", "booking_open", "booking_taken", "booking_released", "booking_cancelled"] as const;
    for (const kind of kinds) expect(openUrl(kind)).toBe("./?open=planned");
    expect(openUrl("booking_later" as never)).toBe("./?open=planned"); // any later booking_* kind
    for (const kind of ["time_to_go", "driver_coming", "driver_arrived", "request_new"] as const) expect(openUrl(kind)).toBe("./");
    const { deps, log } = fake([{ ...row(7, "driver", 1), kind: "booking_new", params: { pickup: "Home", dropoff: "School", at: Date.now() + 3600_000 } }], { driver: [sub("https://push/d")] }, {});
    await dispatch(deps);
    expect(JSON.parse(log.payloads[0])).toMatchObject({ tag: "booking_new:r1", url: "./?open=planned" });
  });

  it("sends to every device of the user, drops gone subscriptions, retries transient failures", async () => {
    const { deps, log } = fake(
      // attempts as claimed (each claim counts): 4 is on its last try
      [row(1, "rider", 1), row(2, "gone", 1), row(3, "flaky", 1), row(4, "flaky", MAX_ATTEMPTS), row(5, "nobody", 1)],
      { rider: [sub("https://push/a"), sub("https://push/b")], gone: [sub("https://push/410")], flaky: [sub("https://push/503")] },
      { "https://push/410": 410, "https://push/503": 503 }
    );
    expect(await dispatch(deps)).toEqual({ sent: 1, failed: 1, dropped: 1, skipped: 0, expired: 0, released: 0 });
    expect(log.sent).toEqual(["https://push/a", "https://push/b"]);
    expect(JSON.parse(log.payloads[0])).toEqual({ title: "Roman is on the way", body: "Your driver is heading to the pickup.", tag: "driver_coming:r1", url: "./", kind: "driver_coming" });
    expect(log.dropped).toEqual(["https://push/410"]);
    expect(log.failed).toEqual([3]); // tries again next run
    expect(log.marked).toEqual([1, 2, 4, 5]); // done: delivered, nobody left, out of attempts, no devices
    // No chat row: nothing waited for, nobody asked whether a message was read.
    expect(log.waited).toEqual([]);
    expect(log.asked.filter((a) => a.startsWith("read?"))).toEqual([]);
  });

  describe("2.3 chat messages: the 2 s grace and the read check (C6, V48)", () => {
    /** A chat row queued `ageMs` before the fake clock's now, with its message id in params (null = none). */
    const chat = (id: number, ageMs: number, messageId: string | null = `m${id}`, room = "ride:r1"): OutboxRow => ({
      ...row(id, "roman", 1),
      kind: "chat_message",
      ride_id: "r1",
      created_at: new Date(NOW - ageMs).toISOString(),
      params: { sender: "Toria", text: "Running 5 min late", room, ...(messageId ? { messageId } : {}) }
    });
    const subs = { roman: [sub("https://push/r")] };

    it("drops a message the recipient read meanwhile: marked done, nothing sent (belt and braces to the SQL)", async () => {
      const { deps, log } = fake([chat(21, 10_000)], subs, {}, new Set(["m21"]));
      expect(await dispatch(deps)).toEqual({ sent: 0, failed: 0, dropped: 0, skipped: 1, expired: 0, released: 0 });
      expect(log.sent).toEqual([]);
      expect(log.marked).toEqual([21]); // done — not left for the next run
      expect(log.failed).toEqual([]);
      expect(log.asked).toEqual(["read?:m21"]);
    });

    it("sends an unread message, asking right before the send; a read one in the same batch is skipped", async () => {
      const { deps, log } = fake([chat(22, 10_000), chat(23, 10_000, "m23", "appt:a1"), chat(24, 10_000)], subs, {}, new Set(["m23"]));
      expect(await dispatch(deps)).toEqual({ sent: 2, failed: 0, dropped: 0, skipped: 1, expired: 0, released: 0 });
      expect(log.asked).toEqual(["read?:m22", "send:chat:ride:r1", "read?:m23", "read?:m24", "send:chat:ride:r1"]);
      expect(log.marked).toEqual([22, 23, 24]);
      expect(JSON.parse(log.payloads[0])).toMatchObject({ title: "Toria", body: "Running 5 min late", tag: "chat:ride:r1", url: "./?chat=ride:r1", kind: "chat_message", room: "ride:r1" });
    });

    it("gives a fresh message the rest of its 2 s grace before asking, so a visible thread's mark-read lands first", async () => {
      expect(CHAT_GRACE_MS).toBe(2000);
      // Queued 300 ms ago: waits the remaining 1700 ms, then asks — and the answer (read meanwhile) counts.
      const fresh = fake([chat(31, 300)], subs, {}, new Set(["m31"]));
      expect(await dispatch(fresh.deps)).toEqual({ sent: 0, failed: 0, dropped: 0, skipped: 1, expired: 0, released: 0 });
      expect(fresh.log.waited).toEqual([1700]);
      expect(fresh.log.asked).toEqual(["read?:m31"]);
      // Queued just now: the whole grace; still unread after it: sent.
      const now = fake([chat(32, 0)], subs, {});
      expect(await dispatch(now.deps)).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
      expect(now.log.waited).toEqual([2000]);
      // A row whose clock runs ahead of ours never waits longer than the grace.
      const ahead = fake([chat(33, -5000)], subs, {});
      await dispatch(ahead.deps);
      expect(ahead.log.waited).toEqual([2000]);
      // Older than the grace (a retried row, the minute sweep): no wait at all, asked at once.
      const old = fake([chat(34, 2000), chat(35, 60_000)], subs, {});
      expect(await dispatch(old.deps)).toEqual({ sent: 2, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
      expect(old.log.waited).toEqual([]);
      expect(old.log.asked).toEqual(["read?:m34", "send:chat:ride:r1", "read?:m35", "send:chat:ride:r1"]);
      // Rows claimed together: the waits of one run add up to about the grace, not to a grace per row.
      const batch = fake([chat(36, 1500), chat(37, 1000), chat(38, 500)], subs, {});
      await dispatch(batch.deps);
      expect(batch.log.waited).toEqual([500, 1000, 1500]); // the fake clock stands still; a real one would wait 500 + 500 + 500
    });

    it("waits with a real timer when none is injected", async () => {
      vi.useFakeTimers({ now: NOW });
      try {
        const { deps, log } = fake([chat(41, 0)], subs, {});
        delete deps.wait;
        delete deps.now;
        let settled = false;
        const run = dispatch(deps).then((r) => ((settled = true), r));
        await vi.advanceTimersByTimeAsync(1500);
        expect(settled).toBe(false);
        expect(log.asked).toEqual([]);
        await vi.advanceTimersByTimeAsync(600);
        expect(await run).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
        expect(log.asked).toEqual(["read?:m41", "send:chat:ride:r1"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("neither waits for nor asks about a message without an id, a row without created_at, or the other kinds", async () => {
      const noId = fake([chat(51, 10_000, null)], subs, {}, new Set(["m51"]));
      expect(await dispatch(noId.deps)).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
      expect(noId.log.asked).toEqual(["send:chat:ride:r1"]);
      const noStamp = fake([{ ...chat(52, 0), created_at: undefined }, { ...chat(53, 0), created_at: null }], subs, {});
      await dispatch(noStamp.deps);
      expect(noStamp.log.waited).toEqual([]);
      expect(noStamp.log.asked).toEqual(["read?:m52", "send:chat:ride:r1", "read?:m53", "send:chat:ride:r1"]);
      // Another kind with a messageId in its params (never happens) and a fresh created_at: untouched.
      const other = fake([{ ...row(54, "roman", 1), created_at: new Date(NOW).toISOString(), params: { driver: "Roman", messageId: "m54" } }], subs, {}, new Set(["m54"]));
      expect(await dispatch(other.deps)).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
      expect(other.log.waited).toEqual([]);
      expect(other.log.asked).toEqual(["send:driver_coming:r1"]);
      expect(JSON.parse(other.log.payloads[0])).not.toHaveProperty("room");
    });

    it("sends when the read check itself fails: the belt and braces never block a push", async () => {
      const { deps, log } = fake([chat(61, 10_000)], subs, {}, new Set(["m61"]));
      deps.isMessageRead = async () => {
        throw new Error("db down");
      };
      expect(await dispatch(deps)).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 });
      expect(log.marked).toEqual([61]);
    });
  });
});

describe("push service worker (public/push-sw.js): a chat message for a thread that is open goes to the window (FR-222, V48)", () => {
  const SCOPE = "https://siosia.example/";
  const CHROME = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
  const IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
  const MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15";
  const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

  type Posted = { type: string; room?: string; url?: string; title?: string; body?: string };
  interface FakeWindow {
    url: string;
    visibilityState: "visible" | "hidden";
    posted: Posted[];
    focus: () => Promise<FakeWindow>;
    postMessage: (msg: Posted, transfer?: Array<{ postMessage(d: unknown): void }>) => void;
  }
  /** A window of the app; `answer` is what it says to "siosia-chat-open?" (undefined = never answers). */
  const win = (visibilityState: "visible" | "hidden", answer?: boolean, url = `${SCOPE}?x=1`): FakeWindow => {
    const w: FakeWindow = {
      url,
      visibilityState,
      posted: [],
      focus: vi.fn(async () => w),
      postMessage: (msg, transfer) => {
        w.posted.push(msg);
        if (msg.type === "siosia-chat-open?" && answer !== undefined) transfer?.[0].postMessage({ open: answer });
      }
    };
    return w;
  };
  /** A MessageChannel whose answers arrive on the next microtask (deterministic under fake timers). */
  class FakeChannel {
    port1 = { onmessage: null as null | ((ev: { data: unknown }) => void), close: vi.fn() };
    port2 = { postMessage: (data: unknown) => queueMicrotask(() => this.port1.onmessage?.({ data })) };
  }

  function loadWorker(userAgent: string, windows: FakeWindow[]) {
    const handlers: Record<string, (ev: unknown) => void> = {};
    const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
    const opened: string[] = [];
    const sw = {
      navigator: { userAgent },
      addEventListener: (type: string, fn: (ev: unknown) => void) => void (handlers[type] = fn),
      registration: { scope: SCOPE, showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => void shown.push({ title, options })) },
      clients: { matchAll: vi.fn(async () => windows), openWindow: vi.fn(async (url: string) => void opened.push(url)) }
    };
    new Function("self", readFileSync("public/push-sw.js", "utf-8"))(sw);
    /** Fires a push with this payload and returns what the worker asked to wait for. */
    const push = (payload: unknown): Promise<unknown> => {
      let waited: Promise<unknown> = Promise.resolve();
      handlers.push({
        data: { json: () => payload, text: () => JSON.stringify(payload) },
        waitUntil: (p: Promise<unknown>) => void (waited = p)
      });
      return waited;
    };
    const click = (url: string | undefined): Promise<unknown> => {
      let waited: Promise<unknown> = Promise.resolve();
      handlers.notificationclick({ notification: { close: vi.fn(), data: url === undefined ? undefined : { url } }, waitUntil: (p: Promise<unknown>) => void (waited = p) });
      return waited;
    };
    return { push, click, shown, opened, sw };
  }
  const chatPush = { title: "Toria", body: "Running 5 min late", tag: "chat:ride:r1", url: "./?chat=ride:r1", kind: "chat_message", room: "ride:r1" };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("hands the message to the visible window that says the room is open — no notification", async () => {
    vi.stubGlobal("MessageChannel", FakeChannel);
    const hidden = win("hidden", true);
    const open = win("visible", true);
    const { push, shown } = loadWorker(CHROME, [hidden, open]);
    await push(chatPush);
    expect(shown).toEqual([]);
    // Only visible windows are asked; the one that said yes gets the message (room, words, link).
    expect(hidden.posted).toEqual([]);
    expect(open.posted).toEqual([
      { type: "siosia-chat-open?", room: "ride:r1" },
      { type: "siosia-chat-message", room: "ride:r1", title: "Toria", body: "Running 5 min late", url: "./?chat=ride:r1" }
    ]);
  });

  it("shows when the visible windows say the room is not open, or show another room", async () => {
    vi.stubGlobal("MessageChannel", FakeChannel);
    const a = win("visible", false);
    const b = win("visible", false);
    const { push, shown } = loadWorker(CHROME, [a, b]);
    await push(chatPush);
    expect(a.posted).toEqual([{ type: "siosia-chat-open?", room: "ride:r1" }]);
    expect(b.posted).toEqual([{ type: "siosia-chat-open?", room: "ride:r1" }]);
    expect(shown).toEqual([
      {
        title: "Toria",
        options: { body: "Running 5 min late", tag: "chat:ride:r1", renotify: true, icon: "icons/icon-192.png", badge: "icons/icon-192.png", data: { url: "./?chat=ride:r1" } }
      }
    ]);
  });

  it("shows after ~300 ms when no window answers (an older app), and at once when none is visible", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("MessageChannel", FakeChannel);
    const mute = win("visible");
    const { push, shown } = loadWorker(CHROME, [mute]);
    const done = push(chatPush);
    await vi.advanceTimersByTimeAsync(250);
    expect(shown).toEqual([]);
    await vi.advanceTimersByTimeAsync(60);
    await done;
    expect(shown).toHaveLength(1);
    expect(mute.posted).toEqual([{ type: "siosia-chat-open?", room: "ride:r1" }]);
    // Hidden windows and foreign windows are never asked: the notification shows straight away.
    const hidden = win("hidden", true);
    const foreign = win("visible", true, "https://elsewhere.example/");
    const bg = loadWorker(CHROME, [hidden, foreign]);
    await bg.push(chatPush);
    expect(bg.shown).toHaveLength(1);
    expect(hidden.posted).toEqual([]);
    expect(foreign.posted).toEqual([]);
    const none = loadWorker(CHROME, []);
    await none.push(chatPush);
    expect(none.shown).toHaveLength(1);
  });

  it("iOS and Safari always show (a silent push costs the subscription there): the windows are not even asked", async () => {
    vi.stubGlobal("MessageChannel", FakeChannel);
    for (const ua of [IOS, MAC_SAFARI]) {
      const open = win("visible", true);
      const { push, shown, sw } = loadWorker(ua, [open]);
      await push(chatPush);
      expect(shown, ua).toHaveLength(1);
      expect(open.posted, ua).toEqual([]);
      expect(sw.clients.matchAll, ua).not.toHaveBeenCalled();
    }
    // Chrome on a Mac is not Safari.
    const open = win("visible", true);
    const mac = loadWorker(MAC_CHROME, [open]);
    await mac.push(chatPush);
    expect(mac.shown).toEqual([]);
    expect(open.posted).toHaveLength(2);
  });

  it("knows a chat push by its tag when the payload has no kind (older dispatch), and the other kinds show as always", async () => {
    vi.stubGlobal("MessageChannel", FakeChannel);
    const open = win("visible", true);
    const legacy = loadWorker(CHROME, [open]);
    await legacy.push({ title: "Toria", body: "Hi", tag: "chat:appt:a1", url: "./?chat=appt:a1" });
    expect(legacy.shown).toEqual([]);
    expect(open.posted[0]).toEqual({ type: "siosia-chat-open?", room: "appt:a1" });
    // A ride notification shows without a question, even with the thread open in a visible window.
    const other = win("visible", true);
    const ride = loadWorker(CHROME, [other]);
    await ride.push({ title: "Roman is on the way", body: "Your driver is heading to the pickup.", tag: "driver_coming:r1", url: "./", kind: "driver_coming" });
    expect(other.posted).toEqual([]);
    expect(ride.shown).toEqual([
      {
        title: "Roman is on the way",
        options: { body: "Your driver is heading to the pickup.", tag: "driver_coming:r1", renotify: true, icon: "icons/icon-192.png", badge: "icons/icon-192.png", data: { url: "./" } }
      }
    ]);
    // No payload / an unparsable one: the old fallbacks.
    const bare = loadWorker(CHROME, []);
    await bare.push(null);
    expect(bare.shown[0]).toEqual({ title: "Siosia", options: { body: "", tag: undefined, renotify: false, icon: "icons/icon-192.png", badge: "icons/icon-192.png", data: { url: "./" } } });
  });

  it("a tap still focuses the open app with the link, or opens a window", async () => {
    const app = win("hidden");
    const { click, opened } = loadWorker(CHROME, [win("visible", undefined, "https://elsewhere.example/"), app]);
    await click("./?chat=ride:r1");
    expect(app.focus).toHaveBeenCalled();
    expect(app.posted).toEqual([{ type: "siosia-open", url: `${SCOPE}?chat=ride:r1` }]);
    expect(opened).toEqual([]);
    const closed = loadWorker(CHROME, []);
    await closed.click(undefined);
    expect(closed.opened).toEqual([SCOPE]);
  });

  it("2.15 (FR-356): prefers the app's window over the in-app guide; the guide alone goes to the link; a failed focus opens a window", async () => {
    // The guide first in the list, the app behind it: the app gets the link.
    const guide = Object.assign(win("visible", undefined, `${SCOPE}guide.html`), { navigate: vi.fn(async () => null) });
    const app = win("hidden");
    const both = loadWorker(CHROME, [guide, app]);
    await both.click("./?appointment=a1");
    expect(app.posted).toEqual([{ type: "siosia-open", url: `${SCOPE}?appointment=a1` }]);
    expect(guide.posted).toEqual([]);
    expect(guide.navigate).not.toHaveBeenCalled();
    // Only the guide is open: it navigates to the link (and is focused).
    const alone = Object.assign(win("visible", undefined, `${SCOPE}guide.html#pl`), { navigate: vi.fn() });
    alone.navigate.mockImplementation(async () => alone);
    const only = loadWorker(CHROME, [alone]);
    await only.click("./?appointment=a1");
    expect(alone.navigate).toHaveBeenCalledWith(`${SCOPE}?appointment=a1`);
    expect(alone.focus).toHaveBeenCalled();
    expect(only.opened).toEqual([]);
    // The guide cannot be navigated (uncontrolled): a new window.
    const stuck = Object.assign(win("visible", undefined, `${SCOPE}guide.html`), { navigate: vi.fn(async () => Promise.reject(new TypeError("not controlled"))) });
    const third = loadWorker(CHROME, [stuck]);
    await third.click("./?open=planned");
    expect(third.opened).toEqual([`${SCOPE}?open=planned`]);
    // The app's window refuses focus: a new window on the link.
    const sulky = win("hidden");
    sulky.focus = vi.fn(async () => Promise.reject(new Error("no user gesture")));
    const fourth = loadWorker(CHROME, [sulky]);
    await fourth.click("./?chat=appt:a1");
    expect(fourth.opened).toEqual([`${SCOPE}?chat=appt:a1`]);
  });
});

describe("turning notifications on and off (demo backend)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  function stubNotification(initial: NotificationPermission, answer: NotificationPermission) {
    const N = { permission: initial, requestPermission: vi.fn(async () => ((N.permission = answer), answer)) };
    vi.stubGlobal("Notification", N);
    Object.defineProperty(navigator, "serviceWorker", { value: {}, configurable: true });
    return N;
  }
  const mockApi = { kind: "mock" } as Backend;

  it("asks on the tap, remembers off, and reports blocked", async () => {
    stubNotification("default", "granted");
    expect(await pushState(mockApi, "")).toBe("off");
    expect(await enablePush(mockApi, "")).toBe("on");
    expect(await pushState(mockApi, "")).toBe("on");
    expect(await disablePush(mockApi)).toBe("off");
    expect(await pushState(mockApi, "")).toBe("off"); // permission stays granted; this phone said off
    expect(await enablePush(mockApi, "")).toBe("on");
    stubNotification("default", "denied");
    expect(await enablePush(mockApi, "")).toBe("blocked");
    expect(await pushState(mockApi, "")).toBe("blocked");
  });

  it("needs a server key for real push", async () => {
    stubNotification("default", "granted");
    vi.stubGlobal("PushManager", function PushManager() {});
    expect(await pushState({ kind: "supabase" } as Backend, "")).toBe("not-configured");
  });

  it("2.15 (V103): a live subscription is saved again by the check, never by a read-only look (the prompts)", async () => {
    stubNotification("granted", "granted");
    vi.stubGlobal("PushManager", function PushManager() {});
    const sub = { endpoint: "https://push/x", toJSON: () => ({ keys: { p256dh: "p", auth: "a" } }) };
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: async () => ({ pushManager: { getSubscription: async () => sub } }) }, configurable: true });
    const savePush = vi.fn(async () => undefined);
    const api = { kind: "supabase", savePush } as unknown as Backend;
    expect(await pushState(api, "BKey", { save: false })).toBe("on");
    expect(savePush).not.toHaveBeenCalled();
    expect(await pushState(api, "BKey")).toBe("on");
    expect(savePush).toHaveBeenCalledTimes(1);
  });
});

describe("2.5 session update and heading-home texts (FR-232, FR-241, V55, V56)", () => {
  const TZ = "Europe/Warsaw";

  it("names the kid or the service, keeps the words, marks a photo, tags per appointment and opens C3", () => {
    expect(pushText("session_update", { sender: "Siosia", text: "Zosia is drawing", kid: "Zosia", photo: false, service: "Childcare" }, "en", TZ, "a1")).toEqual({
      title: "Siosia · Zosia",
      body: "Zosia is drawing",
      tag: "update:a1"
    });
    expect(pushText("session_update", { sender: "Siosia", text: "Snack time", kid: null, photo: true, service: "Opieka nad dziećmi" }, "pl", TZ, "a1")).toEqual({
      title: "Siosia · Opieka nad dziećmi",
      body: "Snack time 📷",
      tag: "update:a1"
    });
    expect(pushText("session_update", { sender: "Siosia", text: "", photo: true, service: "Opieka" }, "pl", TZ, "a1").body).toBe("📷 Zdjęcie");
    expect(pushText("session_update", { sender: "Siosia", text: "", photo: true }, "en", TZ, "a1").body).toBe("📷 Photo");
    // The author's own words, cut like a chat message; no nickname → Someone.
    expect(pushText("session_update", { text: "x".repeat(100) }, "en", TZ, "a1")).toEqual({ title: "Someone", body: "x".repeat(80) + "…", tag: "update:a1" });
    expect(pushText("session_update", { sender: "Siosia", text: "  Wait...  \n .ok " }, "en", TZ, "a1").body).toBe("Wait... .ok");
    expect(openUrl("session_update", {}, "a1")).toBe("./?appointment=a1");
    expect(openUrl("client_coming", {}, "a1")).toBe("./?appointment=a1");
    expect(openUrl("client_coming", {})).toBe("./?open=planned");
    expect(openUrl("chat_message", { room: "appt:a1" }, "a1")).toBe("./?chat=appt:a1"); // unchanged
  });

  it("2.24: heading home that changed the end — the provider's and the client's words, with and without the ride home (FR-418)", () => {
    const eta = Date.UTC(2026, 9, 23, 18, 0); // 20:00 in Warsaw
    const p = { client: "Toria", provider: "Siosia", service: "Childcare", minutes: 20, etaAt: eta, end: eta, ended: true };
    const time = eta + 10 * 60_000;
    expect(pushText("client_coming", { ...p, role: "provider", time }, "en", TZ, "a1")).toEqual({
      title: "Toria is heading home",
      body: "Here around 20:00. Childcare now ends at 20:00. The ride home is now at 20:10.",
      tag: "coming:a1"
    });
    expect(pushText("client_coming", { ...p, role: "client" }, "en", TZ, "a1")).toEqual({
      title: "Childcare now ends at 20:00",
      body: "Siosia has been told: Toria is there around 20:00.",
      tag: "coming:a1"
    });
    expect(pushText("client_coming", { ...p, service: "Opieka", role: "provider" }, "pl", TZ, "a1")).toEqual({
      title: "Toria wraca do domu",
      body: "Na miejscu ok. 20:00. Opieka kończy się teraz o 20:00.",
      tag: "coming:a1"
    });
    expect(pushText("client_coming", { ...p, service: "Opieka", role: "client", time }, "pl", TZ, "a1")).toEqual({
      title: "Opieka kończy się teraz o 20:00",
      body: "Siosia już wie: Toria będzie na miejscu ok. 20:00. Przejazd powrotny teraz o 20:10.",
      tag: "coming:a1"
    });
  });

  it("says the client is heading home with the minutes and the time, in both languages", () => {
    const eta = Date.UTC(2026, 9, 23, 15, 40); // 17:40 in Warsaw (CEST)
    expect(pushText("client_coming", { client: "Toria", minutes: 25, etaAt: eta, service: "Childcare" }, "en", TZ, "a1")).toEqual({
      title: "Toria is heading home",
      body: "About 25 min — around 17:40.",
      tag: "coming:a1"
    });
    expect(pushText("client_coming", { client: "Toria", minutes: 25, etaAt: new Date(eta).toISOString() }, "pl", TZ, "a1")).toEqual({
      title: "Toria wraca do domu",
      body: "Za około 25 min — na miejscu ok. 17:40.",
      tag: "coming:a1"
    });
    expect(pushText("client_coming", { minutes: 0, etaAt: eta }, "en", TZ, "a1").title).toBe("Someone is heading home");
  });
});

describe("2.6 family, contract, summary and weekly report texts (FR-250–282)", () => {
  const TZ = "Europe/Warsaw";
  it("tells the family and contract news by name, opening the Family panel", () => {
    expect(pushText("family_invite", { sender: "Roman" }, "en", TZ)).toEqual({
      title: "Roman invites you to their family",
      body: "Share kids and appointments. Open Siosia to join.",
      tag: "family"
    });
    expect(pushText("family_joined", { sender: "Anna" }, "pl", TZ).title).toBe("Anna dołącza do Twojej rodziny");
    expect(pushText("contract_proposed", { sender: "Toria" }, "en", TZ)).toMatchObject({ title: "Toria proposes a contract", tag: "contract" });
    expect(pushText("contract_accepted", { sender: "Toria" }, "pl", TZ).title).toBe("Toria akceptuje umowę");
    expect(pushText("contract_declined", { sender: "Toria" }, "en", TZ).body).toBe("Nothing changes; you can propose other rates.");
    expect(pushText("contract_ended", {}, "en", TZ).title).toBe("Someone ended the contract");
    for (const k of ["family_invite", "family_joined", "contract_proposed", "contract_accepted", "contract_declined", "contract_ended"] as const) expect(openUrl(k)).toBe("./?open=family");
  });

  it("sums up a done appointment — time and total in the locale's money — tagged per appointment, opening C3", () => {
    const p = { serviceId: "childcare", service: "Childcare", at: AT, minutes: 210, total: 140, currency: "PLN", provider: "Toria", client: "Roman" };
    expect(pushText("appt_summary", p, "en", TZ, "a1")).toEqual({ title: "Summary: Childcare Mon 12 Oct, 14:30", body: "3 h 30 min · 140.00 PLN", tag: "summary:a1" });
    expect(pushText("appt_summary", { ...p, corrected: true, minutes: 240, total: 160, service: "Opieka nad dziećmi" }, "pl", TZ, "a1").body).toBe("4 godz. · 160,00 PLN (czas poprawiony)");
    expect(openUrl("appt_summary", {}, "a1")).toBe("./?appointment=a1");
  });

  it("sends the week's spent and earned, tagged and opened by its Monday", () => {
    const p = { spent: 240, earned: 90.5, currency: "PLN", week: "2026-10-19" };
    expect(pushText("weekly_report", p, "en", TZ)).toEqual({ title: "Your week in Siosia", body: "Last week: spent 240.00 PLN · earned 90.50 PLN.", tag: "report:2026-10-19" });
    expect(pushText("weekly_report", p, "pl", TZ).body).toBe("Ostatni tydzień: wydane 240,00 PLN · zarobione 90,50 PLN.");
    expect(openUrl("weekly_report", p)).toBe("./?open=report&week=2026-10-19");
  });

  it("ships the 2.6 kinds and their URLs in the push-dispatch bundle (B8)", () => {
    const bundle = readFileSync("supabase/functions/push-dispatch/dist-bundle.ts", "utf-8");
    for (const s of ["family_invite", "contract_proposed", "appt_summary", "weekly_report", "./?open=family", "./?open=report", "sign_in", "./?open=account"]) expect(bundle).toContain(s);
    // 2.14 (V43, V94): the change kinds, their tag and their URL.
    for (const s of ["appt_change_proposed", "appt_change_accepted", "appt_change_declined", "booking_moved", "change:", "./?appointment="]) expect(bundle).toContain(s);
  });
});

describe("2.14 change texts (FR-338, V94)", () => {
  const TZ = "Europe/Warsaw";
  const H = 3600_000;
  // Proposed: Mon 12 Oct 14:30–16:30 → Tue 13 Oct 15:00–17:00 at a new place.
  const move = {
    serviceId: "childcare",
    service: "Childcare",
    client: "Toria",
    provider: "Siosia",
    who: "Toria",
    change: "move",
    fromAt: AT,
    fromEnd: AT + 2 * H,
    fromPlace: "Krakowskie Przedmieście 26",
    at: AT + 24 * H + 30 * 60_000,
    end: AT + 26 * H + 30 * 60_000,
    place: "Parkowa 3"
  };

  it("proposes a move: new date and place instead of the old date, the note quoted as typed, tagged per appointment, opening C3", () => {
    expect(pushText("appt_change_proposed", { ...move, text: "Sorry...  dentist" }, "en", TZ, "a1")).toEqual({
      title: "Change proposed: Childcare",
      body: "Toria proposes Tue 13 Oct, 15:00–17:00 at Parkowa 3 instead of Mon 12 Oct, 14:30–16:30. “Sorry... dentist”",
      tag: "change:a1"
    });
    const pl = pushText("appt_change_proposed", { ...move, service: "Opieka nad dziećmi" }, "pl", TZ, "a1");
    expect(pl.title).toBe("Propozycja zmiany: Opieka nad dziećmi");
    expect(pl.body).toMatch(/^Toria proponuje wt\.?,? 13 paź\.?,? 15:00–17:00 \(Parkowa 3\) zamiast pon\.?,? 12 paź\.?,? 14:30–16:30\.$/);
    // The place unchanged (no fromPlace): no place in the text.
    expect(pushText("appt_change_proposed", { ...move, fromPlace: null }, "en", TZ, "a1").body).toBe(
      "Toria proposes Tue 13 Oct, 15:00–17:00 instead of Mon 12 Oct, 14:30–16:30."
    );
    // B15: an appointment that had no place (fromPlace "") moved to one still names the new place.
    const fromNone = { ...move, fromPlace: "", place: "Park" };
    expect(pushText("appt_change_proposed", fromNone, "en", TZ, "a1").body).toBe("Toria proposes Tue 13 Oct, 15:00–17:00 at Park instead of Mon 12 Oct, 14:30–16:30.");
    expect(pushText("appt_change_proposed", fromNone, "pl", TZ, "a1").body).toContain("15:00–17:00 (Park) zamiast");
    expect(pushText("appt_change_accepted", fromNone, "en", TZ, "a1").body).toContain(" at Park.");
    expect(pushText("appt_change_accepted", fromNone, "pl", TZ, "a1").body).toContain(" (Park).");
    for (const k of ["appt_change_proposed", "appt_change_accepted", "appt_change_declined"] as const) {
      expect(openUrl(k, move, "a1")).toBe("./?appointment=a1");
      expect(pushText(k, move, "en", TZ, "a1").tag).toBe("change:a1");
    }
  });

  it("proposes a new length as lengths with the new end", () => {
    const len = { ...move, change: "length", fromPlace: null, at: AT, end: AT + 3 * H, minutes: 180, place: "Krakowskie Przedmieście 26" };
    expect(pushText("appt_change_proposed", len, "en", TZ, "a1").body).toBe("Toria proposes 3 h (until 17:30) instead of 2 h.");
    expect(pushText("appt_change_proposed", len, "pl", TZ, "a1").body).toBe("Toria proponuje 3 godz. (do 17:30) zamiast 2 godz.");
    expect(pushText("appt_change_accepted", { ...len, who: "Siosia" }, "en", TZ, "a1")).toEqual({
      title: "Siosia accepted the change",
      body: "Childcare is now 3 h (until 17:30).",
      tag: "change:a1"
    });
    expect(pushText("appt_change_declined", { ...len, who: "Siosia" }, "pl", TZ, "a1").body).toBe("Childcare bez zmian: 2 godz.");
  });

  it("tells the proposer the answer", () => {
    expect(pushText("appt_change_accepted", { ...move, who: "Siosia" }, "en", TZ, "a1").body).toBe("Childcare is now Tue 13 Oct, 15:00–17:00 at Parkowa 3.");
    expect(pushText("appt_change_accepted", { ...move, who: "Siosia" }, "pl", TZ, "a1").title).toBe("Siosia przyjmuje zmianę");
    expect(pushText("appt_change_declined", { ...move, who: "Siosia" }, "en", TZ, "a1")).toEqual({
      title: "Siosia declined the change",
      body: "Childcare stays Mon 12 Oct, 14:30–16:30.",
      tag: "change:a1"
    });
    expect(pushText("appt_change_declined", { ...move, who: "Siosia" }, "pl", TZ, "a1").title).toBe("Siosia odrzuca zmianę");
  });

  it("tells a driver their booking moved, or that it went back to other drivers, tagged per ride, opening Planned", () => {
    const p = { at: AT + H, fromAt: AT, pickup: "Krakowskie Przedmieście 26", dropped: false };
    expect(pushText("booking_moved", p, "en", TZ, "r1")).toEqual({
      title: "Booking moved",
      body: "From Krakowskie Przedmieście 26: now Mon 12 Oct, 15:30 (was Mon 12 Oct, 14:30).",
      tag: "booking_moved:r1"
    });
    expect(pushText("booking_moved", p, "pl", TZ, "r1").title).toBe("Rezerwacja przesunięta");
    expect(pushText("booking_moved", { ...p, fromAt: AT + H }, "en", TZ, "r1").body).toBe("From Krakowskie Przedmieście 26: now Mon 12 Oct, 15:30.");
    expect(pushText("booking_moved", { ...p, dropped: true }, "en", TZ, "r1")).toEqual({
      title: "Booking no longer yours",
      body: "Mon 12 Oct, 15:30 from Krakowskie Przedmieście 26: the new time clashes with your other plans, so it went back to other drivers.",
      tag: "booking_moved:r1"
    });
    expect(pushText("booking_moved", { ...p, dropped: true }, "pl", TZ, "r1").title).toBe("Rezerwacja nie jest już Twoja");
    expect(openUrl("booking_moved", p)).toBe("./?open=planned");
  });
});

describe("2.12.3 reaction texts (FR-331, V88)", () => {
  const TZ = "Europe/Warsaw";

  it("says who reacted with what, quotes the message or names the update, tags per item and opens the thread or C3", () => {
    expect(pushText("reaction", { sender: "Siosia", emoji: "❤️", text: "Kids are asleep", room: "appt:a1", messageId: "m1" }, "en", TZ, "a1")).toEqual({
      title: "Siosia reacted ❤️",
      body: "“Kids are asleep”",
      tag: "reaction:m1"
    });
    expect(pushText("reaction", { sender: "Toria", emoji: "🙏", text: "Jadę...", room: "ride:r1", messageId: "m2" }, "pl", TZ, "r1")).toEqual({
      title: "Toria reaguje 🙏",
      body: "„Jadę...”",
      tag: "reaction:m2"
    });
    // An update: its words, 📷 for a photo — alone without words.
    expect(pushText("reaction", { sender: "Anna", emoji: "😂", text: "", photo: true, updateId: "u1" }, "en", TZ, "a1")).toEqual({ title: "Anna reacted 😂", body: "📷 Photo", tag: "reaction:u1" });
    expect(pushText("reaction", { sender: "Anna", emoji: "😂", text: "Obiad", photo: true, updateId: "u1" }, "pl", TZ, "a1").body).toBe("Obiad 📷");
    expect(pushText("reaction", { sender: "Anna", emoji: "👍", text: "Nap", updateId: "u1" }, "en", TZ, "a1").body).toBe("Nap");
    // Cut like a chat message; no nickname → Someone; never a {placeholder} or "undefined".
    const long = pushText("reaction", { emoji: "👍", text: "x".repeat(100), room: "appt:a1", messageId: "m1" }, "en", TZ, "a1");
    expect(long).toEqual({ title: "Someone reacted 👍", body: `“${"x".repeat(80)}…”`, tag: "reaction:m1" });
    for (const l of ["en", "pl"]) {
      const t = pushText("reaction", {}, l, TZ, "a1");
      expect(`${t.title} ${t.body}`).not.toMatch(/\{|undefined|null/);
    }
    // It is not a chat push (the service worker swallows those for an open thread).
    expect(pushText("reaction", { room: "appt:a1", messageId: "m1" }, "en", TZ, "a1").tag.startsWith("chat:")).toBe(false);
    expect(openUrl("reaction", { room: "appt:a1", messageId: "m1" }, "a1")).toBe("./?chat=appt:a1");
    expect(openUrl("reaction", { room: "ride:r1", messageId: "m1" })).toBe("./?chat=ride:r1");
    expect(openUrl("reaction", { updateId: "u1" }, "a1")).toBe("./?appointment=a1");
    expect(openUrl("reaction", {})).toBe("./");
  });

  it("words a kind it does not know plainly — never as another kind (a newer server than this app)", () => {
    const t = pushText("someday_kind" as never, { at: Date.now() }, "en", TZ, "x1");
    expect(t).toMatchObject({ title: "Siosia", body: "Something new for you — open Siosia." });
    expect(pushText("someday_kind" as never, {}, "pl", TZ, "x1").body).toBe("Coś nowego dla Ciebie — otwórz Siosię.");
  });

  it("ships the reaction kind, its tag and its URL in the push-dispatch bundle (B8, V43)", () => {
    const bundle = readFileSync("supabase/functions/push-dispatch/dist-bundle.ts", "utf-8");
    for (const s of ['reaction: ["{sender} reacted {emoji}"', 'reaction: ["{sender} reaguje {emoji}"', "reaction:${", "Something new for you"]) expect(bundle, s).toContain(s);
    // The dispatch claims only the kinds it can word (an older one leaves the newer kinds waiting).
    expect(bundle).toContain("p_kinds: PUSH_KINDS");
    expect(bundle).toContain("PGRST202");
    expect(PUSH_KINDS).toContain("reaction");
    expect(PUSH_KINDS).toContain("chat_message");
    expect(new Set(PUSH_KINDS).size).toBe(PUSH_KINDS.length);
  });
});

describe("2.12.3 push-dispatch claims the kinds it words — and still works on a database not migrated yet", () => {
  const row = { id: 1, user_id: "u", kind: "chat_message" } as OutboxRow;
  it("passes its kinds to the 2-argument claim", async () => {
    const rpc = vi.fn(async (_fn: string, _args: Record<string, unknown>) => ({ data: [row], error: null }));
    expect(await claimRows(rpc, 50)).toEqual([row]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][1]).toEqual({ p_limit: 50, p_kinds: PUSH_KINDS });
  });
  it("falls back to the 1-argument claim when the database has no 2-argument one (redeployed before the SQL)", async () => {
    const rpc = vi
      .fn(async (_fn: string, _args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> => ({ data: [row], error: null }))
      .mockResolvedValueOnce({ data: null, error: { code: "PGRST202", message: "Could not find the function public.siosia_claim_push(p_kinds, p_limit)" } });
    expect(await claimRows(rpc, 50)).toEqual([row]);
    expect(rpc.mock.calls[1][1]).toEqual({ p_limit: 50 });
  });
  it("any other error stops the run (as before)", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { code: "57014", message: "timeout" } }));
    await expect(claimRows(rpc, 50)).rejects.toMatchObject({ code: "57014" });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe("2.18 ride news texts (RIDE-1, RIDE-2, FR-394, FR-395, V132)", () => {
  const TZ = "Europe/Warsaw";
  const base = { pickup: "Centrum", dropoff: "Praga", rider: "Ola", driver: "Roman" };

  it("words each case by who or why, in EN and PL, tagged per ride, opening the ride (or the app while it goes on)", () => {
    const cases: [Parameters<typeof pushText>[0], Record<string, unknown>, string, string][] = [
      ["ride_cancelled", { by: "rider" }, "Ola cancelled the ride", "Ola anuluje kurs"],
      ["ride_cancelled", { by: "driver", reason: "no_show" }, "Roman ended the ride", "Roman kończy kurs"],
      ["ride_cancelled", { by: "system", reason: "other" }, "Ride cancelled", "Kurs anulowany"],
      ["ride_cancelled", { by: "system", reason: "expired", at: AT }, "Booking cancelled", "Rezerwacja anulowana"],
      ["ride_searching", { reason: "driver" }, "Looking for another driver", "Szukamy innego kierowcy"],
      ["ride_searching", { reason: "driver_lost" }, "Looking for another driver", "Szukamy innego kierowcy"],
      ["ride_expired", { by: "system" }, "No driver found", "Nie znaleziono kierowcy"],
      ["ride_taken_away", { reason: "driver_lost" }, "Ride no longer yours", "Kurs nie jest już Twój"],
      ["ride_taken_away", { reason: "busy", at: AT }, "Booking no longer yours", "Rezerwacja nie jest już Twoja"],
      ["ride_ended", { by: "rider" }, "Ola ended the ride", "Ola kończy kurs"],
      ["ride_ended", { by: "system" }, "Ride ended by itself", "Kurs zakończył się sam"]
    ];
    for (const [kind, extra, en, pl] of cases) {
      const params = { ...base, ...extra };
      const e = pushText(kind, params, "en", TZ, "r7");
      expect(e.title, kind + " " + JSON.stringify(extra)).toBe(en);
      expect(pushText(kind, params, "pl", TZ, "r7").title).toBe(pl);
      expect(e.tag).toBe("ride:r7");
      for (const t of [e.title, e.body]) expect(t).not.toMatch(/undefined|null|\{|\}|^\s|\s\s/);
    }
    expect(pushText("ride_searching", { ...base, reason: "driver_lost" }, "en", TZ, "r7").body).toBe(
      "No sign of Roman for 15 minutes, so we offer your ride from Centrum to other drivers. The fare stays."
    );
    expect(pushText("ride_expired", { ...base, at: AT }, "en", TZ, "r7").body).toBe("Nobody took your ride from Centrum for Mon 12 Oct, 14:30. Ask again if you still need it.");
    // nobody named: never " cancelled the ride"
    expect(pushText("ride_cancelled", { by: "rider", pickup: "Centrum" }, "en", TZ, "r7").title).toBe("Someone cancelled the ride");
    expect(pushText("ride_searching", { reason: "driver", pickup: "Centrum" }, "en", TZ, "r7").body).toMatch(/^Your driver can't take/);
    for (const kind of ["ride_cancelled", "ride_expired", "ride_ended"] as const) {
      expect(pushUrl(kind, {}, null, "r7")).toBe("./?open=history&ride=r7");
      expect(pushUrl(kind, {}, null, null)).toBe("./?open=history");
    }
    for (const kind of ["ride_searching", "ride_taken_away"] as const) expect(pushUrl(kind, {}, null, "r7")).toBe("./");
  });

  it("are claimed by push-dispatch and shipped in its bundle (B8)", () => {
    for (const k of ["ride_cancelled", "ride_searching", "ride_expired", "ride_taken_away", "ride_ended"]) expect(PUSH_KINDS).toContain(k);
    const bundle = readFileSync("supabase/functions/push-dispatch/dist-bundle.ts", "utf-8");
    for (const s of ["ride_taken_away", "Ride ended by itself", "pushMaxAgeMin", "too_old", "SEND_TIMEOUT_MS", "RUN_BUDGET_MS", "next_attempt_at"]) expect(bundle, s).toContain(s);
  });
});

describe("2.18 push-dispatch: maximum age, isolation, time-out, run budget (OPS-2, OPS-3, V133)", () => {
  const NOW = Date.UTC(2026, 10, 30, 9, 0, 0);
  const iso = (agoMin: number) => new Date(NOW - agoMin * 60_000).toISOString();
  const row = (id: number, kind: OutboxRow["kind"], agoMin: number | null, user = "u", attempts = 1): OutboxRow => ({
    id,
    user_id: user,
    kind,
    ride_id: "r1",
    params: { driver: "Roman", pickup: "Centrum" },
    lang: "en",
    tz: "Europe/Warsaw",
    created_at: agoMin === null ? null : iso(agoMin),
    attempts
  });
  const sub = (endpoint: string): Subscription => ({ endpoint, p256dh: "p".repeat(20), auth: "a".repeat(12) });

  function fake(
    rows: OutboxRow[],
    opts: { send?: Deps["send"]; subscriptions?: Deps["subscriptions"]; markSent?: Deps["markSent"]; clock?: () => number; withDrop?: boolean } = {}
  ) {
    const log = { sent: [] as number[], failed: [] as number[], dropped: [] as string[], released: [] as number[], ttl: [] as number[], signals: [] as boolean[] };
    let current = 0;
    const deps: Deps = {
      pending: async () => rows,
      subscriptions: opts.subscriptions ?? (async () => [sub("https://push/a")]),
      send:
        opts.send ??
        (async (_s, _p, o) => {
          log.ttl.push(o?.ttlS ?? -1);
          log.signals.push(!!o?.signal);
        }),
      markSent: opts.markSent ?? (async (id) => void log.sent.push(id)),
      markFailed: async (id) => void log.failed.push(id),
      ...(opts.withDrop === false ? {} : { markDropped: async (id: number, reason: string) => void log.dropped.push(id + ":" + reason) }),
      release: async (r) => void log.released.push(r.id),
      dropSubscription: async () => {},
      isMessageRead: async () => false,
      now: opts.clock ?? (() => NOW + current),
      wait: async () => {}
    };
    return { deps, log, tick: (ms: number) => (current += ms) };
  }

  it("drops a row past its kind's maximum age with the reason, never sending it — 'the driver is here' after 10 min, a chat after 24 h", async () => {
    expect([pushMaxAgeMin("driver_arrived"), pushMaxAgeMin("request_new"), pushMaxAgeMin("chat_message"), pushMaxAgeMin("appt_new")]).toEqual([10, 15, 24 * 60, 72 * 60]);
    const rows = [row(1, "driver_arrived", 11), row(2, "driver_arrived", 9), row(3, "chat_message", 23 * 60), row(4, "appt_new", 73 * 60), row(5, "driver_arrived", null)];
    const { deps, log } = fake(rows);
    expect(await dispatch(deps)).toEqual({ sent: 3, failed: 0, dropped: 0, skipped: 0, expired: 2, released: 0 });
    expect(log.dropped).toEqual(["1:too_old", "4:too_old"]);
    expect(log.sent).toEqual([2, 3, 5]); // a row whose age is unknown is sent
    // the push service keeps it only while it is worth showing (at least a minute, at most an hour)
    expect(log.ttl).toEqual([60, 3600, 600]);
    expect(log.signals.every(Boolean)).toBe(true);
    expect(tooOld(row(9, "ride_cancelled", 61), NOW)).toBe(true);
    expect(tooOld(row(9, "ride_cancelled", 59), NOW)).toBe(false);
    // a row about a moment that has passed: "In 1 hour" after the start, a booking's news after its ride
    const about = (kind: string, params: Record<string, unknown>) => ({ ...row(9, kind as never, 1), params } as OutboxRow);
    expect(tooOld(about("appt_reminder", { at: new Date(NOW - 60_000).toISOString() }), NOW)).toBe(true);
    expect(tooOld(about("appt_reminder", { at: new Date(NOW + 60_000).toISOString() }), NOW)).toBe(false);
    expect(tooOld(about("booking_taken", { at: NOW - 1 }), NOW)).toBe(true);
    // not "needs a driver": the sweep hands a ride back after its time while it is still looked for
    expect(tooOld(about("appt_ride_lost", { at: NOW + 3600_000, time: NOW - 1 }), NOW)).toBe(false);
    expect(tooOld(about("chat_message", { at: NOW - 1 }), NOW)).toBe(false); // not about a moment
    expect(tooOld(about("booking_new", { at: "not a time" }), NOW)).toBe(false);
    // without markDropped (an index.ts before 2.18) the row is marked done
    const old = fake([row(1, "driver_arrived", 11)], { withDrop: false });
    await dispatch(old.deps);
    expect(old.log.sent).toEqual([1]);
  });

  it("one failing row never costs the others: a failed query costs that row its attempt only", async () => {
    const rows = [row(1, "driver_coming", 1, "ok"), row(2, "driver_coming", 1, "broken"), row(3, "driver_coming", 1, "ok")];
    const { deps, log } = fake(rows, {
      subscriptions: async (u) => {
        if (u === "broken") throw new Error("connection reset");
        return [sub("https://push/a")];
      }
    });
    expect(await dispatch(deps)).toEqual({ sent: 2, failed: 1, dropped: 0, skipped: 0, expired: 0, released: 0 });
    expect(log.sent).toEqual([1, 3]);
    expect(log.failed).toEqual([2]);
    // markSent itself failing: that row is released for a retry, the next one still goes
    const flaky = fake([row(1, "driver_coming", 1), row(2, "driver_coming", 1)], {
      markSent: async (id) => {
        if (id === 1) throw new Error("timeout");
      }
    });
    expect(await dispatch(flaky.deps)).toMatchObject({ sent: 1, failed: 1 });
    expect(flaky.log.failed).toEqual([1]);
  });

  it("gives up a send that hangs after SEND_TIMEOUT_MS (aborting it) and tries the row again later", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const { deps, log } = fake([row(1, "driver_coming", 1), row(2, "driver_coming", 1, "other")], {
        clock: () => NOW,
        send: (s, _p, o) =>
          s.endpoint === "https://push/hang"
            ? new Promise<void>((_, reject) =>
                o?.signal?.addEventListener("abort", () => {
                  aborted = true;
                  reject(new Error("aborted"));
                })
              )
            : Promise.resolve(),
        subscriptions: async (u) => [sub(u === "other" ? "https://push/a" : "https://push/hang")]
      });
      const run = dispatch(deps);
      await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS + 10);
      expect(await run).toEqual({ sent: 1, failed: 1, dropped: 0, skipped: 0, expired: 0, released: 0 });
      expect(aborted).toBe(true);
      expect(log.failed).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts no row after RUN_BUDGET_MS: the rest are released without spending an attempt", async () => {
    const rows = [row(1, "driver_coming", 1), row(2, "driver_coming", 1), row(3, "driver_coming", 1)];
    const f = fake(rows);
    f.deps.send = async () => void f.tick(RUN_BUDGET_MS + 1); // the first send eats the whole budget
    expect(await dispatch(f.deps)).toEqual({ sent: 1, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 2 });
    expect(f.log.released).toEqual([2, 3]);
    // without release (an older index.ts): markFailed
    const g = fake(rows);
    delete g.deps.release;
    g.deps.send = async () => void g.tick(RUN_BUDGET_MS + 1);
    await dispatch(g.deps);
    expect(g.log.failed).toEqual([2, 3]);
  });
});

describe("2.18 part 2 change texts (FR-400, FR-402, FR-403, FR-408, FR-409, V139–V145)", () => {
  const TZ = "Europe/Warsaw";
  const H = 3600_000;
  // Mon 12 Oct 14:30–16:30
  const base = { service: "Childcare", serviceId: "childcare", at: AT, end: AT + 2 * H, fromAt: AT, fromEnd: AT + 2 * H, provider: "Siosia", client: "Toria" };

  it("words 'it did not take place' in each change notification, EN and PL, tagged and opening C3", () => {
    const nh = { ...base, change: "not_held", who: "Toria" };
    expect(pushText("appt_change_proposed", { ...nh, text: "she was ill" }, "en", TZ, "a1")).toEqual({
      title: "Did it take place? Childcare",
      body: "Toria says Childcare Mon 12 Oct, 14:30–16:30 did not take place. “she was ill”",
      tag: "change:a1"
    });
    expect(pushText("appt_change_proposed", nh, "pl", TZ, "a1").body).toBe("Toria pisze, że Childcare pon., 12 paź, 14:30–16:30 się nie odbyło.");
    expect(pushText("appt_change_accepted", { ...nh, who: "Siosia" }, "en", TZ, "a1").title).toBe("Siosia agreed: it did not take place");
    expect(pushText("appt_change_accepted", { ...nh, who: "Siosia" }, "en", TZ, "a1").body).toContain("Its rides stay as they were.");
    expect(pushText("appt_change_declined", { ...nh, who: "Siosia" }, "pl", TZ, "a1").title).toBe("Siosia pisze, że się odbyło");
    expect(pushText("appt_change_lapsed", nh, "en", TZ, "a1").body).toBe("Nobody answered in time: Childcare Mon 12 Oct, 14:30–16:30 stays as it was.");
    expect(pushText("appt_change_withdrawn", nh, "pl", TZ, "a1").title).toBe("Toria wycofuje „nie odbyło się”");
    for (const k of ["appt_change_lapsed", "appt_change_withdrawn"] as const) expect(pushUrl(k, nh, "a1")).toBe("./?appointment=a1");
  });

  it("a lapsed or withdrawn move or length names what it asked for (CH-12)", () => {
    const move = { ...base, at: AT + 24 * H, end: AT + 26 * H, change: "move", who: "Toria" };
    expect(pushText("appt_change_lapsed", move, "en", TZ, "a1")).toEqual({
      title: "Your proposal lapsed",
      body: "Nobody answered your proposal (Tue 13 Oct, 14:30–16:30) in time. Childcare stays Mon 12 Oct, 14:30–16:30.",
      tag: "change:a1"
    });
    expect(pushText("appt_change_lapsed", { ...base, change: "length", minutes: 180, who: "Toria" }, "pl", TZ, "a1").body).toBe(
      "Nikt nie odpowiedział w porę na Twoją propozycję (3 godz. (do 17:30)). Childcare bez zmian: 2 godz."
    );
    expect(pushText("appt_change_withdrawn", move, "en", TZ, "a1")).toMatchObject({ title: "Toria withdrew the change", body: "Childcare stays Mon 12 Oct, 14:30–16:30." });
  });

  it("tells the passenger why a change cancelled their ride, and that a series ride was not booked (APT-3, APT-11, APT-12)", () => {
    const r = { at: AT, pickup: "Park", dropoff: "Home", rider: "Toria", by: "system" };
    expect(pushText("ride_cancelled", { ...r, reason: "appointment_changed" }, "en", TZ, "r1")).toEqual({
      title: "Ride cancelled",
      body: "The appointment changed and left too little time for your ride from Park for Mon 12 Oct, 14:30, so it was cancelled. Book it again if you still need it.",
      tag: "ride:r1"
    });
    expect(pushText("ride_cancelled", { ...r, reason: "same_place" }, "pl", TZ, "r1").body).toBe(
      "Po zmianie Twój kurs z Park na pon., 12 paź, 14:30 zaczynałby się i kończył w tym samym miejscu, więc został anulowany."
    );
    const skipped = { ...base, leg: "there", time: AT - 0.5 * H, count: 12 };
    expect(pushText("appt_ride_skipped", skipped, "en", TZ, "a1")).toEqual({
      title: "Ride not booked: Childcare Mon 12 Oct, 14:30",
      body: "You already have 12 bookings open, so your ride there at 14:00 was not booked. Cancel one you no longer need — Siosia tries again tomorrow.",
      tag: "appt_ride_skipped:a1"
    });
    expect(pushText("appt_ride_skipped", skipped, "pl", TZ, "a1").body).toContain("przejazd tam o 14:00 nie został zarezerwowany");
    expect(pushUrl("appt_ride_skipped", skipped, "a1")).toBe("./?appointment=a1");
    for (const k of ["appt_change_lapsed", "appt_change_withdrawn", "appt_ride_skipped"]) expect(PUSH_KINDS).toContain(k);
    const bundle = readFileSync("supabase/functions/push-dispatch/dist-bundle.ts", "utf-8");
    for (const s of ["appt_change_lapsed", "appt_change_withdrawn", "appt_ride_skipped", "same_place", "not_held"]) expect(bundle).toContain(s);
  });
});

describe("2.25 ride time asks (FR-420–422, V158)", () => {
  const TZ = "Europe/Warsaw";
  const p = { at: AT, from: AT, to: AT + 10 * 60_000, booked: true, pickup: "Park", who: "Roman" };
  const KINDS = ["ride_time_asked", "ride_time_accepted", "ride_time_declined"] as const;

  it("says later or earlier, the old and the new time, one tag per ride", () => {
    expect(pushText("ride_time_asked", p, "en", TZ, "r1")).toEqual({
      title: "Roman asks for a later pickup",
      body: "Mon 12 Oct, 14:30 → 14:40, from Park. Accept or decline.",
      tag: "time:r1"
    });
    expect(pushText("ride_time_asked", { ...p, to: AT - 10 * 60_000, booked: false }, "en", TZ, "r1")).toMatchObject({
      title: "Roman asks for an earlier pickup",
      body: "14:30 → 14:20, from Park. Accept or decline."
    });
    expect(pushText("ride_time_asked", p, "pl", TZ, "r1").title).toBe("Roman prosi o późniejszy odbiór");
    expect(pushText("ride_time_accepted", p, "en", TZ, "r1")).toEqual({ title: "Roman accepted the new pickup time", body: "Pickup at Park is now Mon 12 Oct, 14:40.", tag: "time:r1" });
    expect(pushText("ride_time_declined", p, "en", TZ, "r1").body).toBe("Pickup at Park stays Mon 12 Oct, 14:30.");
  });

  it("a ride for now has no old time", () => {
    const now = { ...p, from: null, booked: false };
    expect(pushText("ride_time_asked", now, "en", TZ, "r1")).toMatchObject({ title: "Roman proposes a pickup time", body: "Pickup at 14:40, from Park. Accept or decline." });
    expect(pushText("ride_time_declined", now, "pl", TZ, "r1").body).toBe("Kurs z Park bez zmian.");
  });

  it("opens Planned for a booking, lasts an hour, and is dropped once the new time passed", () => {
    for (const k of KINDS) {
      expect(PUSH_KINDS).toContain(k);
      expect(pushUrl(k, p, null, "r1")).toBe("./?open=planned");
      expect(pushUrl(k, { ...p, booked: false }, null, "r1")).toBe("./");
      expect(pushMaxAgeMin(k)).toBe(60);
      expect(pushEventKey(k)).toBe("to");
      expect(pushEventPassed(k, p, AT + 11 * 60_000)).toBe(true);
      expect(pushEventPassed(k, p, AT)).toBe(false);
    }
    const bundle = readFileSync("supabase/functions/push-dispatch/dist-bundle.ts", "utf-8");
    for (const k of KINDS) expect(bundle).toContain(k);
  });
});

describe("2.26 late is said, silence is said (FR-423–425, V159–V161)", () => {
  const TZ = "Europe/Warsaw";
  const p = { at: AT, from: AT, to: AT + 10 * 60_000, booked: true, pickup: "Park", who: "Roman" };
  const now = { ...p, from: null, booked: false };

  it("the reminder says it is still waiting: later, earlier, for now", () => {
    const again = (x: object, lang: "en" | "pl") => pushText("ride_time_asked", { ...x, again: true }, lang, TZ, "r1");
    expect(again(p, "en")).toEqual({ title: "Still waiting: Roman asks for a later pickup", body: "Mon 12 Oct, 14:30 → 14:40, from Park. Accept or decline.", tag: "time:r1" });
    expect(again({ ...p, to: AT - 10 * 60_000 }, "en").title).toBe("Still waiting: Roman asks for an earlier pickup");
    expect(again(now, "en").title).toBe("Still waiting: Roman proposes a pickup time");
    expect(again(p, "pl").title).toBe("Przypomnienie: Roman prosi o późniejszy odbiór");
    expect(again({ ...p, to: AT - 10 * 60_000 }, "pl").title).toBe("Przypomnienie: Roman prosi o wcześniejszy odbiór");
    expect(again(now, "pl").title).toBe("Przypomnienie: Roman proponuje godzinę odbioru");
  });

  it("no answer: the old time stands", () => {
    expect(pushText("ride_time_unanswered", p, "en", TZ, "r1")).toEqual({ title: "No answer from Roman", body: "The pickup stays Mon 12 Oct, 14:30.", tag: "time:r1" });
    expect(pushText("ride_time_unanswered", now, "en", TZ, "r1").body).toBe("The ride from Park goes on as before.");
    expect(pushText("ride_time_unanswered", p, "pl", TZ, "r1")).toMatchObject({ title: "Brak odpowiedzi: Roman", body: "Odbiór bez zmian: pon., 12 paź, 14:30." });
    expect(pushText("ride_time_unanswered", now, "pl", TZ, "r1").body).toBe("Kurs z Park bez zmian.");
  });

  it("late for the appointment, and on time again", () => {
    const l = { at: AT, service: "Childcare", who: "Toria", minutes: 9, etaAt: AT + 9 * 60_000 };
    expect(pushText("ride_late", l, "en", TZ, "a1")).toEqual({ title: "Toria will be about 9 min late", body: "Childcare Mon 12 Oct, 14:30: expected about 14:39.", tag: "ride_late:a1" });
    expect(pushText("ride_late", { ...l, minutes: 0 }, "en", TZ, "a1").title).toBe("Toria will be on time after all");
    expect(pushText("ride_late", l, "pl", TZ, "a1").title).toBe("Toria spóźni się ok. 9 min");
    expect(pushText("ride_late", { ...l, minutes: 0 }, "pl", TZ, "a1").title).toBe("Toria jednak zdąży na czas");
    expect(pushUrl("ride_late", l, "a1", null)).toBe("./?appointment=a1");
    expect([pushMaxAgeMin("ride_late"), pushEventKey("ride_late")]).toEqual([72 * 60, "etaAt"]);
  });

  it("the driver is running late, with and without an expected time", () => {
    const l = { at: AT, driver: "Roman", minutes: 10, etaAt: AT + 10 * 60_000 };
    expect(pushText("driver_late", l, "en", TZ, "r1")).toEqual({ title: "Roman is running late", body: "About 10 min late — expect pickup around 14:40.", tag: "driver_late:r1" });
    expect(pushText("driver_late", { ...l, etaAt: null }, "en", TZ, "r1").body).toBe("About 10 min late.");
    expect(pushText("driver_late", l, "pl", TZ, "r1")).toMatchObject({ title: "Roman się spóźni", body: "Spóźnienie ok. 10 min — odbiór ok. 14:40." });
    expect(pushText("driver_late", { ...l, etaAt: null }, "pl", TZ, "r1").body).toBe("Spóźnienie ok. 10 min.");
    expect(pushUrl("driver_late", l, null, "r1")).toBe("./");
    expect(pushMaxAgeMin("driver_late")).toBe(10);
  });

  it("the sender knows the new kinds; an unanswered ask is not dropped when its time passed", () => {
    const bundle = readFileSync("supabase/functions/push-dispatch/dist-bundle.ts", "utf-8");
    for (const k of ["ride_time_unanswered", "ride_late", "driver_late"] as const) {
      expect(PUSH_KINDS).toContain(k);
      expect(bundle).toContain(k);
    }
    expect([pushMaxAgeMin("ride_time_unanswered"), pushEventKey("ride_time_unanswered")]).toEqual([60, null]);
    expect(pushUrl("ride_time_unanswered", p, null, "r1")).toBe("./?open=planned");
  });
});
