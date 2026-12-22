// 2.15 part B "cheap guards" — the screens (FR-359–FR-363): a requested series as ONE To answer card
// with Accept / Decline all N behind a Confirm, the C3 Decline of a series asking first, Remove ride
// asking first and hidden while that ride is under way, the appointment panel never showing the
// previous appointment, the invite field taking a whole pasted link, the deployment config refetched
// on return to the front, and the Polish wording fixes. A fake backend, EN and PL.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backend/types";
import { DEFAULT_CONFIG, DEFAULT_SERVICES } from "../../src/core/defaults";
import type { AppointmentView, Lang, Profile, SeriesView } from "../../src/core/types";
import { I18nProvider, translator } from "../../src/i18n";
import { en } from "../../src/i18n/en";
import { pl } from "../../src/i18n/pl";
import { AppointmentPanel } from "../../src/screens/Appointment";
import { InviteScreen } from "../../src/screens/Boot";
import { Planned } from "../../src/screens/Planned";
import { AppStore, CONFIG_REFRESH_MS, StoreContext } from "../../src/state/store";
import { pushText } from "../../supabase/functions/_shared/push-text";

afterEach(() => {
  vi.useRealTimers();
});

const PROFILE = { userId: "u", nickname: "Siosia", language: "en", publicId: "pub-siosia", photo: null, icon: null, masterId: null, masterRole: null, home: null } as unknown as Profile;
const MY = { toAnswer: 1, planned: 0, nextPlanned: null, openBookings: 0, openRequests: 0, unreadChats: 0, familyPending: 0, unreadNotifications: 0, ride: null };

function setup(lang: Lang, ui: ReactNode, backend: Partial<Backend>, extra: Record<string, unknown> = {}) {
  const store = new AppStore();
  store.backend = backend as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    profile: { ...PROFILE, language: lang },
    deployment: DEFAULT_CONFIG,
    cfg: { backend: "mock" },
    my: MY,
    ...extra
  };
  return {
    store,
    ...render(
      <StoreContext.Provider value={store}>
        <I18nProvider lang={lang}>{ui}</I18nProvider>
      </StoreContext.Provider>
    )
  };
}

const SIOSIA = { publicId: "pub-siosia", nickname: "Siosia", rating: { mean: 4.8, count: 5 }, icon: null };
const TORIA = { publicId: "pub-toria", nickname: "Toria", rating: { mean: null, count: 0 }, icon: null };
const H = 3600_000;
const WEEK = 7 * 24 * H;

function appt(over: Partial<AppointmentView> = {}): AppointmentView {
  const startsAt = over.startsAt ?? Math.ceil((Date.now() + 26 * H) / 900_000) * 900_000;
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
    place: { lat: 52.23, lng: 21.0, label: "Kids' home" },
    note: "",
    price: null,
    currency: "PLN",
    client: TORIA,
    provider: SIOSIA,
    requestedAt: Date.now() - H,
    answeredAt: null,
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
    customPrice: false,
    actualMin: null,
    bookedMin: null,
    cost: null,
    tip: null,
    family: null,
    change: null,
    ...over
  };
}

/** A requested weekly series of `n` dates for the provider (Siosia), Toria asking. */
function requestedSeries(n: number): AppointmentView[] {
  const first = Math.ceil((Date.now() + 26 * H) / 900_000) * 900_000;
  const starts = Array.from({ length: n }, (_, i) => first + i * WEEK);
  const s = (seq: number): SeriesView => ({
    id: "s1",
    rule: "weekly",
    seq,
    count: n,
    until: starts[n - 1],
    status: "requested",
    remaining: n,
    declined: [],
    gaps: [],
    starts,
    rideTemplates: [],
    ics: null
  });
  return starts.map((at, i) => appt({ id: `a${i + 1}`, status: "requested", role: "provider", startsAt: at, series: s(i + 1) }));
}

describe("2.15 P1: a requested series is one To answer card (FR-359, APT-1)", () => {
  it("one card for 8 dates, To answer counts it once (with a single request beside it); Decline all 8 only after a Confirm naming 8", async () => {
    const dates = requestedSeries(8);
    const single = appt({ id: "b1", status: "requested", role: "provider", serviceId: "learning", service: { name: DEFAULT_SERVICES[1].name, icon: "📚" }, startsAt: Date.now() + 50 * H });
    const answerAppointment = vi.fn(async () => ({}) as never);
    const { store } = setup("en", <Planned />, { planned: async () => ({ appointments: [...dates, single], rides: [], open: [] }), answerAppointment, myState: async () => MY as never });
    const box = await screen.findByTestId("to-answer");
    expect(box.querySelector("h2")).toHaveTextContent("To answer (2)");
    const cards = within(box).getAllByTestId("planned-series-request");
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(within(card).getByTestId("series-dates")).toHaveTextContent(/^every week · 8 dates, \d+ \w+ – \d+ \w+$/);
    expect(card).toHaveTextContent("Childcare");
    expect(within(card).getByTestId("series-accept-hint")).toHaveTextContent(en["appt.acceptSeries"]);
    expect(within(box).getAllByTestId("planned-appointment")).toHaveLength(1); // the single one
    // None of the 8 dates is listed again below.
    expect(screen.getAllByTestId("planned-appointment")).toHaveLength(1);

    await userEvent.click(within(card).getByTestId("answer-decline-all"));
    const ask = screen.getByRole("alertdialog");
    expect(ask).toHaveTextContent("Decline all 8 dates of this request? Toria is told");
    await userEvent.click(within(ask).getByRole("button", { name: "No" }));
    expect(answerAppointment).not.toHaveBeenCalled();
    await userEvent.click(within(card).getByTestId("answer-decline-all"));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Decline all 8" }));
    await waitFor(() => expect(answerAppointment).toHaveBeenCalledWith("a1", "decline"));
    expect(answerAppointment).toHaveBeenCalledTimes(1);

    // Accept opens C4 on the first date; the single request keeps its one-tap Decline.
    const open = vi.spyOn(store, "openPanel");
    await userEvent.click(within(card).getByTestId("answer-accept"));
    expect(open).toHaveBeenCalledWith("appointment", "accept:a1");
    await userEvent.click(within(box).getByTestId("answer-decline"));
    await waitFor(() => expect(answerAppointment).toHaveBeenCalledWith("b1", "decline"));
  });

  it("in Polish: terminy: 3, Odrzuć wszystkie (3)", async () => {
    setup("pl", <Planned />, { planned: async () => ({ appointments: requestedSeries(3), rides: [], open: [] }) });
    const card = await screen.findByTestId("planned-series-request");
    expect(within(card).getByTestId("series-dates")).toHaveTextContent(/^co tydzień · terminy: 3, /);
    expect(within(card).getByTestId("answer-decline-all")).toHaveTextContent("Odrzuć wszystkie (3)");
    expect(screen.getByTestId("to-answer").querySelector("h2")).toHaveTextContent("Do odpowiedzi: 1");
  });
});

describe("2.15 C3: the Decline of a series and Remove ride ask first (FR-359, FR-360, APT-1, APT-5)", () => {
  it("a series' Decline names the dates and waits for Yes; the accept sheet says clashing dates are declined", async () => {
    const [a] = requestedSeries(4);
    const answerAppointment = vi.fn(async () => a);
    setup("en", <AppointmentPanel />, { getAppointment: async () => a, answerAppointment }, { panel: "appointment", panelArg: "a1" });
    await userEvent.click(await screen.findByTestId("appt-decline"));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Decline all 4 dates of this request?");
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "No" }));
    expect(answerAppointment).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("appt-decline"));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Decline all 4" }));
    await waitFor(() => expect(answerAppointment).toHaveBeenCalledWith("a1", "decline"));
    await userEvent.click(screen.getByTestId("appt-accept"));
    expect(screen.getByTestId("accept-series-hint")).toHaveTextContent(en["appt.acceptSeries"]);
  });

  it("a single request's Decline stays one tap", async () => {
    const a = appt({ status: "requested", role: "provider" });
    const answerAppointment = vi.fn(async () => a);
    setup("en", <AppointmentPanel />, { getAppointment: async () => a, answerAppointment }, { panel: "appointment", panelArg: "a1" });
    await userEvent.click(await screen.findByTestId("appt-decline"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(answerAppointment).toHaveBeenCalledWith("a1", "decline"));
  });

  it("the last open date of a series is one tap too (as in Planned) — no 'Decline all 1'", async () => {
    const [a0] = requestedSeries(4);
    const a = { ...a0, series: { ...a0.series!, remaining: 1 } };
    const answerAppointment = vi.fn(async () => a);
    setup("en", <AppointmentPanel />, { getAppointment: async () => a, answerAppointment }, { panel: "appointment", panelArg: "a1" });
    const decline = await screen.findByTestId("appt-decline");
    expect(decline).toHaveTextContent(/^Decline$/);
    await userEvent.click(decline);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(answerAppointment).toHaveBeenCalledWith("a1", "decline"));
  });

  it("Remove ride asks like a booking's Cancel; a ride under way has no Remove", async () => {
    const ride = (leg: "there" | "back", underway: boolean) => ({
      rideId: `r-${leg}`,
      leg,
      passenger: "client" as const,
      mine: true,
      scheduledFor: Date.now() + 25 * H,
      status: "confirmed" as const,
      underway,
      driver: null
    });
    const a = appt({ rides: [ride("there", false), ride("back", true)] });
    const cancelRide = vi.fn(async () => undefined as never);
    setup("en", <AppointmentPanel />, { getAppointment: async () => a, cancelRide }, { panel: "appointment", panelArg: "a1" });
    await userEvent.click(await screen.findByTestId("remove-ride-there"));
    expect(screen.queryByTestId("remove-ride-back")).toBeNull(); // under way: nothing to remove
    expect(screen.getByRole("alertdialog")).toHaveTextContent(en["book.cancelConfirm"]);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "No" }));
    expect(cancelRide).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("remove-ride-there"));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(cancelRide).toHaveBeenCalledWith("r-there"));
  });
});

describe("2.15 the appointment panel follows its argument (APT-4)", () => {
  it("switching to another appointment never shows (or acts on) the previous one while the new one loads", async () => {
    const a1 = appt({ id: "a1", note: "first one" });
    let release: (v: AppointmentView) => void = () => {};
    const getAppointment = vi.fn((id: string) => (id === "a1" ? Promise.resolve(a1) : new Promise<AppointmentView>((r) => (release = r))));
    const { store } = setup("en", <AppointmentPanel />, { getAppointment }, { panel: "appointment", panelArg: "a1" });
    expect(await screen.findByTestId("appt-note")).toHaveTextContent("first one");
    act(() => store.openPanel("appointment", "a2"));
    await waitFor(() => expect(getAppointment).toHaveBeenCalledWith("a2"));
    expect(screen.queryByTestId("appt-note")).toBeNull();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    await act(async () => release(appt({ id: "a2", note: "second one" })));
    expect(await screen.findByTestId("appt-note")).toHaveTextContent("second one");
  });
});

describe("2.15 the invite field takes a whole pasted link (FAM-1)", () => {
  it("a full #join= link fits (no 40-character cut) and join takes its token out", async () => {
    const link = `https://example.github.io/siosia/#join=${"Ab3_-".repeat(8)}`; // 72 characters
    expect(link.length).toBeGreaterThan(40);
    const joinWithLink = vi.fn(async () => undefined as never);
    const join = vi.fn(async () => undefined as never);
    const { store } = setup("en", <InviteScreen />, { joinWithLink, join }, { phase: "invite" });
    vi.spyOn(store as unknown as { afterMember: () => Promise<void> }, "afterMember").mockResolvedValue(undefined);
    const field = screen.getByTestId("invite-code");
    expect(field).toHaveAttribute("maxLength", "300");
    await userEvent.type(field, link);
    expect(field).toHaveValue(link);
    expect(field).toHaveAttribute("autoCapitalize", "none"); // a link is not capitalised as you type
    await userEvent.click(screen.getByRole("button", { name: en["invite.submit"] }));
    await waitFor(() => expect(joinWithLink).toHaveBeenCalledWith("Ab3_-".repeat(8), expect.any(String)));
    expect(join).not.toHaveBeenCalled();
  });
});

describe("2.15 the deployment config is fetched again on return to the front (FR-362, APP-1)", () => {
  it("at most every 10 minutes; a new feature list replaces the old one, a failure keeps it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const old = { ...DEFAULT_CONFIG, features: ["chats" as const] };
    const getConfig = vi.fn(async () => DEFAULT_CONFIG);
    const store = new AppStore();
    store.backend = { getConfig } as unknown as Backend;
    (store as unknown as { snap: object }).snap = { ...store.get(), phase: "ready", deployment: old };
    store.refreshConfig(true);
    await waitFor(() => expect(store.get().deployment?.features).toContain("settleCheck"));
    store.refreshConfig();
    expect(getConfig).toHaveBeenCalledTimes(1); // throttled
    vi.setSystemTime(Date.now() + CONFIG_REFRESH_MS + 1);
    getConfig.mockRejectedValueOnce(new Error("offline"));
    store.refreshConfig();
    await waitFor(() => expect(getConfig).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(store.get().deployment?.features).toContain("settleCheck");
    // A backend that throws at once is a failure like any other (no uncaught error)
    vi.setSystemTime(Date.now() + CONFIG_REFRESH_MS + 1);
    store.backend = {} as Backend;
    expect(() => store.refreshConfig()).not.toThrow();
    await Promise.resolve();
    expect(store.get().deployment?.features).toContain("settleCheck");
  });
});

describe("2.15 the in-app guide is up to date (DOC-1, FR-153)", () => {
  it("tells about accounts, proposing a change, Payment, settling up and Messages in the app's words — and no more 'no account'", async () => {
    const { readFileSync } = await import("node:fs");
    const [enPart, plPart] = readFileSync("public/guide.html", "utf-8").split('<section data-lang="pl">');
    const keys = [
      "signin.haveAccount", "signin.google", "change.propose", "change.modeMove", "change.modeLength", "change.accept", "change.withdraw",
      "payment.title", "payment.propose", "payment.totalTip", "due.title", "due.remind", "due.settle", "messages.title"
    ] as const;
    for (const k of keys) {
      expect(enPart, k).toContain(en[k]);
      expect(plPart, k).toContain(pl[k]);
    }
    expect(enPart).not.toMatch(/no account|corrects? the time within/);
    expect(plPart).not.toMatch(/bez konta[,. ]|może w ciągu 24 godzin poprawić czas/);
    expect(enPart).not.toMatch(/Only the two of you see|Tapping one opens Planned/);
    expect(plPart).not.toMatch(/tylko wy oboje|Dotknięcie otwiera Zaplanowane/);
  });
});

describe("2.15 wording (APP-4)", () => {
  it("no '1 days', '1 seats', '1 characters', '2 czeka', '7 pozostałe'; one Polish word for an appointment", () => {
    const e = translator("en");
    const p = translator("pl");
    expect(e("active.seats", { n: 1 })).toBe("Seats: 1");
    expect(e("request.noteLeft", { n: 1 })).toBe("Characters left: 1");
    expect(p("family.notice", { n: 2 })).toBe("Rodzina i umowy — czeka na Twoją odpowiedź: 2");
    expect([en["yolo.tomorrow"], pl["yolo.tomorrow"]]).toEqual(["tomorrow", "jutro"]);
    const body = pushText("appt_cancelled", { service: "Opieka", at: Date.UTC(2026, 9, 12, 12, 30), end: Date.UTC(2026, 9, 12, 15, 30), who: "Toria", left: 7, from: Date.UTC(2026, 9, 19, 12, 30) }, "pl", "Europe/Warsaw").body;
    expect(body).toMatch(/Pozostałe terminy od 19 paź: 7\.$/);
    // (any case: "Wizyta osoby …", "Wizyty liczą się …" slipped through a lower-case check)
    for (const [k, v] of Object.entries(pl)) expect(v, k).not.toMatch(/wizyt|spotkani/i);
    // The notification words too (both bundles are built from this file).
    expect(readFileSync(resolve(__dirname, "../../supabase/functions/_shared/push-text.ts"), "utf8")).not.toMatch(/wizyt|spotkani/i);
  });
});
