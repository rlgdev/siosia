// Component tests of 2.18 part 2 (FR-400–409): C3 "It did not take place" (the sheet, the pending
// card, the appointment that did not take place, owed back), the trace of a lapsed / withdrawn
// proposal (CH-12), Accept by the proposal's id and its "changed" (APT-6), a ride a change would
// leave at 0 km (APT-11), a series ride not booked (APT-12), windows from a move into the past
// (APT-9), the conversation's event line and the Planned chip — EN and PL, with a fake backend.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backend/types";
import { changeChip } from "../../src/components/apptWords";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import type { AppointmentView, CatalogItem, ChangeView, ConversationEvent, Lang, Profile } from "../../src/core/types";
import { ServerError } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import { en } from "../../src/i18n/en";
import { pl } from "../../src/i18n/pl";
import { AppointmentPanel, notHeldAllowed, proposeKind, windowFrom } from "../../src/screens/Appointment";
import { eventText } from "../../src/screens/Conversation";
import { AppStore, StoreContext } from "../../src/state/store";

vi.mock("../../src/services/routing", () => ({ getRoute: vi.fn(async () => ({ km: 5, min: 12, line: [], estimate: false })) }));
vi.mock("../../src/services/geocode", () => ({ GeocodeError: class extends Error {}, reverseLabel: async () => "Plac Defilad 1", searchAddress: vi.fn(async () => []) }));

afterEach(() => {
  vi.useRealTimers();
});

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const HOME = { lat: 52.25, lng: 20.82, label: "Plac Defilad 1" };
const KIDS = { lat: 52.23, lng: 21.0, label: "Kids' home" };
const PROFILE: Profile = {
  userId: "u",
  nickname: "Toria",
  language: "en",
  riderCancels: 0,
  driverCancels: 0,
  lateCancels: 0,
  rating: { mean: null, count: 0 },
  masterId: null,
  masterRole: null,
  defaultPickup: null,
  defaultDropoff: null,
  masterVehicle: null,
  icon: null,
  fixedFare: null,
  publicId: "pub-toria",
  photo: null,
  offers: [],
  offersPreset: false,
  home: HOME
};
const SIOSIA = { publicId: "pub-siosia", nickname: "Siosia", rating: { mean: 4.8, count: 5 }, icon: null };
const TORIA = { publicId: "pub-toria", nickname: "Toria", rating: { mean: null, count: 0 }, icon: null };
const CATALOG: CatalogItem[] = DEFAULT_SERVICES.map((s) => ({ ...s, providers: [] }));
const BEFORE_218_2 = { ...DEFAULT_CONFIG, features: DEFAULT_CONFIG.features!.filter((f) => f !== "notHeld" && f !== "changeId") };

function setup(lang: Lang, ui: ReactNode, backend: Partial<Backend>, extra: Record<string, unknown> = {}) {
  const store = new AppStore();
  store.backend = { catalog: async () => CATALOG, myState: vi.fn(async () => Promise.reject(new Error("offline"))), ...backend } as unknown as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    profile: { ...PROFILE, language: lang },
    deployment: DEFAULT_CONFIG,
    cfg: { backend: "mock" },
    my: { toAnswer: 0, planned: 0, nextPlanned: null, openBookings: 0 },
    panel: "appointment",
    panelArg: "a1",
    ...extra
  };
  return render(
    <StoreContext.Provider value={store}>
      <I18nProvider lang={lang}>{ui}</I18nProvider>
    </StoreContext.Provider>
  );
}

/** An accepted childcare that started an hour ago (under way). */
function appt(over: Partial<AppointmentView> = {}): AppointmentView {
  const startsAt = over.startsAt ?? Math.floor((Date.now() - HOUR) / 900_000) * 900_000;
  const durationMin = over.durationMin ?? 180;
  return {
    id: "a1",
    status: "accepted",
    role: "client",
    open: false,
    serviceId: "childcare",
    service: { name: DEFAULT_SERVICES[2].name, icon: DEFAULT_SERVICES[2].icon },
    startsAt,
    durationMin,
    endsAt: startsAt + durationMin * 60_000,
    place: KIDS,
    note: "",
    price: null,
    currency: "PLN",
    client: TORIA,
    provider: SIOSIA,
    requestedAt: Date.now() - 3 * DAY,
    answeredAt: Date.now() - 2 * DAY,
    endedAt: null,
    cancelledBy: null,
    cancelReason: null,
    rides: [],
    reminders: [],
    myRating: null,
    series: null,
    calendar: { google: null, ics: null },
    kids: [],
    kidCount: 0,
    unread: 0,
    updateCount: 0,
    feedOpen: false,
    coming: null,
    rate: null,
    contractId: null,
    actualMin: null,
    bookedMin: null,
    cost: null,
    tip: null,
    family: null,
    customPrice: false,
    change: null,
    ...over
  };
}

function notHeld(a: AppointmentView, over: Partial<ChangeView> = {}): ChangeView {
  return {
    id: "c1",
    kind: "not_held",
    by: "provider",
    mine: false,
    startsAt: a.startsAt,
    durationMin: a.durationMin,
    endsAt: a.endsAt,
    place: a.place,
    minutes: null,
    price: 0,
    note: "",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 7 * DAY,
    rides: [],
    ...over
  };
}

describe("C3 It did not take place (FR-400, PAY-6)", () => {
  it("under way: the button opens the sheet — what it means, its rides as they are — and sends the note", async () => {
    const a = appt();
    const proposeChange = vi.fn(async () => a);
    setup("en", <AppointmentPanel />, { getAppointment: async () => a, proposeChange });
    await userEvent.click(await screen.findByTestId("appt-not-held"));
    const sheet = screen.getByTestId("not-held-sheet");
    expect(sheet).toHaveTextContent("It did not take place");
    expect(sheet).toHaveTextContent("Siosia answers. Once they agree, it is left out of costs, the weekly report and settling up.");
    expect(screen.getByTestId("not-held-rides")).toHaveTextContent(en["notHeld.rides"]);
    expect(screen.queryByTestId("not-held-settled")).not.toBeInTheDocument();
    await userEvent.type(screen.getByTestId("not-held-note"), "  She was ill ");
    await userEvent.click(screen.getByTestId("not-held-send"));
    await waitFor(() => expect(proposeChange).toHaveBeenCalledWith("a1", { kind: "not_held", note: "She was ill" }));
    await waitFor(() => expect(screen.queryByTestId("not-held-sheet")).not.toBeInTheDocument());
  });

  it("only from the start on, the two parties, a database that does it (V89); a settled one says it becomes owed back (PL)", async () => {
    const ahead = appt({ startsAt: Date.now() + DAY });
    expect(notHeldAllowed(ahead, Date.now())).toBe(false);
    expect(notHeldAllowed(appt(), Date.now())).toBe(true);
    expect(notHeldAllowed(appt({ role: "family" }), Date.now())).toBe(false);
    const done = appt({ status: "done", startsAt: Date.now() - 31 * DAY, endsAt: Date.now() - 31 * DAY + 3 * HOUR, endedAt: Date.now() - 31 * DAY + 3 * HOUR });
    expect(notHeldAllowed(done, Date.now())).toBe(false);
    const { unmount } = setup("en", <AppointmentPanel />, { getAppointment: async () => appt() }, { deployment: BEFORE_218_2 });
    await screen.findByTestId("appointment");
    expect(screen.queryByTestId("appt-not-held")).not.toBeInTheDocument();
    unmount();
    const settled = appt({
      status: "done",
      startsAt: Date.now() - DAY,
      endsAt: Date.now() - DAY + 3 * HOUR,
      endedAt: Date.now() - DAY + 3 * HOUR,
      cost: { minutes: 180, rate: 40, total: 120, currency: "PLN", source: "catalog", corrected: false },
      pay: { due: false, settledAt: Date.now() - HOUR }
    });
    setup("pl", <AppointmentPanel />, { getAppointment: async () => settled });
    await userEvent.click(await screen.findByTestId("appt-not-held"));
    expect(screen.getByTestId("not-held-sheet")).toHaveTextContent(pl["notHeld.hint"].replace("{name}", "Siosia"));
    expect(screen.getByTestId("not-held-settled")).toHaveTextContent(pl["notHeld.settled"]);
  });

  it("the other party's proposal: its own card, Yes / It took place by its id (PL)", async () => {
    const a = appt({ role: "provider" });
    a.change = notHeld(a, { by: "client", note: "Chora" });
    const answerChange = vi.fn(async () => a);
    setup("pl", <AppointmentPanel />, { getAppointment: async () => a, answerChange });
    const card = await screen.findByTestId("change-card");
    expect(card).toHaveAttribute("data-kind", "not_held");
    expect(card).toHaveTextContent("Toria: to się nie odbyło");
    expect(card).toHaveTextContent(pl["notHeld.effect"]);
    expect(card).toHaveTextContent(pl["notHeld.rides"]);
    expect(screen.getByTestId("change-note-text")).toHaveTextContent("Chora");
    expect(screen.queryByTestId("change-price")).not.toBeInTheDocument();
    expect(screen.getByTestId("change-accept")).toHaveTextContent("Tak, nie odbyło się");
    await userEvent.click(screen.getByTestId("change-accept"));
    await waitFor(() => expect(answerChange).toHaveBeenCalledWith("a1", "accept", "c1"));
    expect(screen.getByTestId("change-decline")).toHaveTextContent("Odbyło się");
    await userEvent.click(screen.getByTestId("change-decline"));
    await waitFor(() => expect(answerChange).toHaveBeenCalledWith("a1", "decline", "c1"));
  });

  it("one that did not take place: its chip and line, owed back when it had been settled", async () => {
    const a = appt({ status: "not_held", endedAt: Date.now() - HOUR, pay: { due: true, settledAt: Date.now() - DAY } });
    setup("en", <AppointmentPanel />, { getAppointment: async () => a });
    expect(await screen.findByTestId("appt-status")).toHaveTextContent("Did not take place");
    expect(screen.getByTestId("appt-not-held-line")).toHaveTextContent(en["notHeld.line"]);
    expect(screen.getByTestId("appt-not-held-line")).toHaveTextContent(en["notHeld.owedBack"]);
    expect(screen.queryByTestId("appt-not-held")).not.toBeInTheDocument();
    expect(screen.queryByTestId("appt-payment")).not.toBeInTheDocument();
  });
});

describe("change proposals on C3 (FR-403–409)", () => {
  it("CH-12: the trace of a lapsed or withdrawn proposal, EN and PL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 2, 10, 0));
    const start = new Date(2026, 10, 4, 14, 0).getTime();
    const a = appt({
      startsAt: start,
      endsAt: start + 3 * HOUR,
      changeTrace: { id: "c9", kind: "move", status: "expired", by: "provider", mine: false, startsAt: new Date(2026, 10, 4, 16, 0).getTime(), durationMin: 180, minutes: null, at: Date.now() - HOUR }
    });
    const { unmount } = setup("en", <AppointmentPanel />, { getAppointment: async () => a });
    const line = await screen.findByTestId("change-trace");
    expect(line).toHaveAttribute("data-status", "expired");
    expect(line).toHaveTextContent(/^Siosia's proposal to move to .*16:00–19:00 lapsed · /);
    unmount();
    const b = { ...a, changeTrace: { ...a.changeTrace!, kind: "not_held" as const, status: "withdrawn" as const, mine: true } };
    setup("pl", <AppointmentPanel />, { getAppointment: async () => b });
    expect(await screen.findByTestId("change-trace")).toHaveTextContent("Wycofano Twoją propozycję (że się nie odbyło)");
  });

  it("APT-6: another proposal pending now → the server's changed reads as 'look again'", async () => {
    const a = appt({ startsAt: Date.now() + DAY, endsAt: Date.now() + DAY + 3 * HOUR });
    a.change = { ...notHeld(a), kind: "move", startsAt: a.startsAt + HOUR, endsAt: a.endsAt + HOUR, price: null, expiresAt: a.startsAt };
    const answerChange = vi.fn(async () => {
      throw new ServerError("changed");
    });
    setup("en", <AppointmentPanel />, { getAppointment: async () => a, answerChange });
    await userEvent.click(await screen.findByTestId("change-accept"));
    expect(await screen.findByRole("alert")).toHaveTextContent(en["change.changed"]);
    expect(answerChange).toHaveBeenCalledWith("a1", "accept", "c1");
  });

  it("APT-6 (V89): a database before 2.18 is answered without the id", async () => {
    const a = appt({ startsAt: Date.now() + DAY, endsAt: Date.now() + DAY + 3 * HOUR });
    a.change = { ...notHeld(a), kind: "move", startsAt: a.startsAt + HOUR, endsAt: a.endsAt + HOUR, price: null, expiresAt: a.startsAt };
    const answerChange = vi.fn(async () => a);
    setup("en", <AppointmentPanel />, { getAppointment: async () => a, answerChange }, { deployment: BEFORE_218_2 });
    await userEvent.click(await screen.findByTestId("change-accept"));
    await waitFor(() => expect(answerChange).toHaveBeenCalledWith("a1", "accept"));
  });

  it("APT-11: a ride the new place leaves at 0 km is named so; APT-12: my series ride not booked (PL)", async () => {
    const a = appt({ startsAt: Date.now() + DAY, endsAt: Date.now() + DAY + 3 * HOUR, ridesSkipped: ["back"] });
    a.change = {
      ...notHeld(a),
      kind: "move",
      place: HOME,
      price: null,
      expiresAt: a.startsAt,
      rides: [{ rideId: "r1", leg: "there", passenger: "provider", mine: false, from: a.startsAt - HOUR, to: null, effect: "cancel", zero: true }]
    };
    setup("pl", <AppointmentPanel />, { getAppointment: async () => a });
    expect(await screen.findByTestId("change-ride-there")).toHaveTextContent("Przejazd tam: zostanie odwołany — zaczynałby się i kończył w tym samym miejscu.");
    expect(screen.getByTestId("ride-skipped-back")).toHaveTextContent("Twój przejazd powrotny nie został zarezerwowany: masz już 12 otwartych rezerwacji.");
  });

  it("APT-9: a new length and the rating count 24 h from a move into the past", () => {
    const now = Date.now();
    const a = appt({ status: "done", startsAt: now - 3 * DAY, endsAt: now - 3 * DAY + 3 * HOUR, endedAt: now - 3 * DAY + 3 * HOUR, recordedAt: now - HOUR });
    expect(windowFrom(a)).toBe(now - HOUR);
    expect(proposeKind(a, now)).toEqual(["move", "length"]);
    expect(proposeKind({ ...a, recordedAt: null }, now)).toEqual(["move"]);
  });
});

describe("words elsewhere (FR-400)", () => {
  it("the conversation's event lines and the Planned chip, EN and PL", () => {
    const t = (lang: "en" | "pl") => (k: string, p: Record<string, string | number> = {}) =>
      Object.entries(p).reduce((s, [x, v]) => s.replace(`{${x}}`, String(v)), (lang === "en" ? en : pl)[k as keyof typeof en]);
    const ev = (status: "proposed" | "accepted" | "declined", by: "me" | "them"): ConversationEvent => ({
      kind: "change",
      at: 0,
      by,
      note: "",
      change: { kind: "not_held", status, startsAt: 0, durationMin: 180, minutes: null }
    });
    const when = () => "";
    expect(eventText(ev("accepted", "them"), "Siosia", t("en") as never, when, when)).toBe("Agreed: it did not take place");
    expect(eventText(ev("declined", "me"), "Siosia", t("en") as never, when, when)).toBe("“Did not take place” declined");
    expect(eventText(ev("proposed", "them"), "Siosia", t("en") as never, when, when)).toBe("Siosia said it did not take place");
    expect(eventText(ev("proposed", "me"), "Siosia", t("pl") as never, when, when)).toBe("Napisano, że się nie odbyło (od Ciebie)");
    const a = appt();
    expect(changeChip({ ...a, change: notHeld(a) }, t("en") as never)).toEqual({ text: "Did it take place?", kind: "warn" });
    expect(changeChip({ ...a, change: notHeld(a, { mine: true }) }, t("pl") as never)).toEqual({ text: pl["change.chipSent"], kind: "info" });
  });
});
