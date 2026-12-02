// Component tests of 2.16 (FR-365–379): the Settle up panel — the ledger by week and its items, the
// dobry Pancio sheet (its choices, its default, what it covers), the recent settlements with their
// period; the report's week lines; the item marks; taking back "paid" — EN and PL, fake backend.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backend/types";
import { PayMark } from "../../src/components/PayMark";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import { addDays, localMidnight, weekOf } from "../../src/core/time";
import { ServerError, type DueItem, type DueLine, type Lang, type Profile, type RideView, type SettlementView, type WeeklyReport } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import { RideReceipt } from "../../src/screens/AfterRide";
import { coverOf, ledgerWeeks, reminderOf, sameSide, SettlePanel, settleOptions, sideKeys, WeekDueLines, DueSection } from "../../src/screens/SettleUp";
import { AppStore, StoreContext } from "../../src/state/store";
import { periodText } from "../../supabase/functions/_shared/push-text";

const TZ = "Europe/Warsaw";
const PROFILE = { userId: "u", nickname: "Toria", language: "en", publicId: "pub-toria", photo: null, icon: null, masterId: null, masterRole: null } as unknown as Profile;
const NOW = Date.now();
const W = weekOf(NOW, TZ); // this week's Monday
const day = (d: string, hours: number) => localMidnight(d, TZ) + hours * 3600_000;
const LINE: DueLine = {
  party: "pub-roman",
  who: "Roman, Anna",
  theyOwe: { services: 320, rides: 0 },
  weOwe: { services: 0, rides: 18 },
  net: 302,
  count: 4,
  since: day(addDays(W, -13), 10),
  remindedAt: null
};
// Two weeks ago: a ride (she owes 18) and an appointment (120); last week: one with a tip, changed
// after an earlier dobry Pancio (120); this week: 80.
const ITEMS: DueItem[] = [
  { kind: "ride", id: "r1", at: day(addDays(W, -13), 10), serviceId: null, amount: 18, tip: 0, direction: "out", week: addDays(W, -14), changed: false },
  { kind: "appointment", id: "a1", at: day(addDays(W, -12), 13), serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: addDays(W, -14), changed: false },
  { kind: "appointment", id: "a2", at: day(addDays(W, -4), 13), serviceId: "childcare", amount: 120, tip: 10, direction: "in", week: addDays(W, -7), changed: true },
  { kind: "appointment", id: "a3", at: localMidnight(W, TZ), serviceId: "childcare", amount: 80, tip: 0, direction: "in", week: W, changed: false }
];
const PERIOD: SettlementView = {
  id: "s2",
  at: NOW - 2 * 86_400_000 - 60_000,
  by: "Roman",
  mine: false,
  who: "Roman, Anna",
  direction: "in",
  amount: 400,
  count: 5,
  comment: null,
  canComment: false,
  periodFrom: "2026-11-03",
  periodTo: "2026-11-16",
  items: [
    { kind: "appointment", id: "x1", at: Date.UTC(2026, 10, 4, 12), serviceId: "childcare", amount: 240, direction: "in" },
    { kind: "ride", id: "x2", at: null, serviceId: null, amount: 18, direction: "out" }
  ]
};
const OLD: SettlementView = { id: "s1", at: NOW - 60_000, by: "Anna", mine: false, who: "Roman, Anna", direction: "in", amount: 232, count: 3, comment: null, canComment: false };
const side = { total: 0, services: [], servicesTotal: 0, rides: { count: 0, total: 0, due: 0 }, tips: 0 };
const report = (due: DueLine[], settlements: SettlementView[], weekDue: DueLine[] = []): WeeklyReport => ({
  week: W,
  weekStart: 0,
  weekEnd: 0,
  scope: "me",
  hasFamily: false,
  currency: "PLN",
  spent: side,
  earned: side,
  net: 0,
  members: null,
  due,
  weekDue,
  settlements
});

function setup(lang: Lang, ui: ReactNode, backend: Partial<Backend>, opts: { arg?: string | null; deployment?: typeof DEFAULT_CONFIG } = {}) {
  const store = new AppStore();
  store.backend = { notifications: async () => ({ items: [], unread: 0 }), readNotifications: async () => {}, ...backend } as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    profile: { ...PROFILE, language: lang },
    deployment: opts.deployment ?? DEFAULT_CONFIG,
    cfg: { backend: "supabase" },
    panel: "settle",
    panelArg: opts.arg ?? null
  };
  const view = render(
    <StoreContext.Provider value={store}>
      <I18nProvider lang={lang}>{ui}</I18nProvider>
    </StoreContext.Provider>
  );
  return { store, view };
}

describe("the sheet's choices, default and cover (FR-366)", () => {
  it("offers the Sundays ending weeks with unpaid items (at most three) and today; the default follows where the user came from", () => {
    const sun1 = addDays(W, -1);
    const sun2 = addDays(W, -8);
    expect(settleOptions(ITEMS, NOW, TZ, null)).toEqual({ options: [sun1, sun2, null], preset: sun1 });
    // from the report of two weeks ago: that week's end
    expect(settleOptions(ITEMS, NOW, TZ, addDays(W, -14))).toEqual({ options: [sun1, sun2, null], preset: sun2 });
    // from this week's report: today — everything
    expect(settleOptions(ITEMS, NOW, TZ, W).preset).toBeNull();
    // nothing unpaid up to the end of last week: today
    expect(settleOptions(ITEMS.slice(3), NOW, TZ, null)).toEqual({ options: [null], preset: null });
    // an old week the user came from, beyond the three offered, is offered too
    const many: DueItem[] = [1, 2, 3, 4, 5].map((n) => ({ ...ITEMS[1], id: `m${n}`, at: day(addDays(W, -7 * n + 2), 13), week: addDays(W, -7 * n) }));
    const o = settleOptions(many, NOW, TZ, addDays(W, -35));
    expect(o.options).toEqual([addDays(W, -1), addDays(W, -8), addDays(W, -15), addDays(W, -29), null]);
    expect(o.preset).toBe(addDays(W, -29));
  });

  it("covers the items dated up to the end of that day; the ledger groups them by week", () => {
    expect(coverOf(ITEMS, addDays(W, -1), NOW, TZ)).toMatchObject({ count: 3, net: 222, from: addDays(W, -13), to: addDays(W, -1) });
    expect(coverOf(ITEMS, addDays(W, -8), NOW, TZ)).toMatchObject({ count: 2, net: 102 });
    expect(coverOf(ITEMS, null, NOW, TZ)).toMatchObject({ count: 4, net: 302 });
    expect(ledgerWeeks(ITEMS).map((w) => [w.week, w.count, w.net])).toEqual([
      [addDays(W, -14), 2, 102],
      [addDays(W, -7), 1, 120],
      [W, 1, 80]
    ]);
  });
});

describe("the Settle up panel (FR-366–377)", () => {
  it("the ledger by week opens to its items; dobry Pancio's sheet settles the chosen period and says what stays open", async () => {
    const settleUp = vi.fn(async () => ({ count: 3, net: 240, from: addDays(W, -13), to: addDays(W, -1), rest: 80, restCount: 1 }));
    const dueItems = vi.fn(async () => ITEMS);
    const remindPayment = vi.fn(async () => ({ net: 240 }));
    const reportFn = vi.fn(async () => report([LINE], [PERIOD, OLD]));
    setup("en", <SettlePanel />, { report: reportFn, dueItems, settleUp, remindPayment }, { arg: "pub-roman" });
    await waitFor(() => expect(screen.getAllByTestId("ledger-week")).toHaveLength(3));
    expect(dueItems).toHaveBeenCalledWith("pub-roman");
    const weeks = screen.getAllByTestId("ledger-week");
    expect(weeks[0]).toHaveTextContent(`${periodText(addDays(W, -14), addDays(W, -8), "en")} · 2 items · +PLN 120.00`);
    expect(weeks[2]).toHaveTextContent("this week so far · 1 item · +PLN 80.00");
    await userEvent.click(within(weeks[1]).getByRole("button"));
    const item = within(weeks[1]).getByTestId("ledger-item");
    expect(item).toHaveTextContent("Childcare");
    expect(item).toHaveTextContent("tip PLN 10.00 · changed after settling");
    expect(item).toHaveTextContent("+PLN 120.00");
    await userEvent.click(within(weeks[0]).getByRole("button"));
    expect(within(weeks[0]).getAllByTestId("ledger-item")[0]).toHaveTextContent("Ride");
    expect(within(weeks[0]).getAllByTestId("ledger-item")[0]).toHaveTextContent("cleared by dobry Pancio, not paid−PLN 18.00"); // 2.23 (FR-416)

    // Ask to pay names the default period — and says so (review of 2.16)
    expect(screen.getByTestId("due-remind")).toHaveTextContent(`Ask to pay PLN 240.00 for ${periodText(addDays(W, -13), addDays(W, -1), "en")}`);
    await userEvent.click(screen.getByTestId("due-remind"));
    await waitFor(() => expect(remindPayment).toHaveBeenCalledWith("pub-roman", addDays(W, -1)));
    await waitFor(() =>
      expect(screen.getByTestId("settle-note")).toHaveTextContent(`Reminder sent to Roman, Anna: PLN 240.00 for ${periodText(addDays(W, -13), addDays(W, -1), "en")}.`)
    );

    await userEvent.click(screen.getByTestId("due-settle"));
    const sheet = screen.getByTestId("settle-sheet");
    expect(sheet).toHaveTextContent("Settle with Roman, Anna up to:");
    expect(within(sheet).getByTestId(`settle-option-${addDays(W, -1)}`)).toBeChecked();
    expect(within(sheet).getByTestId("settle-option-all").parentElement).toHaveTextContent("today — everything");
    expect(within(sheet).getByTestId("settle-cover")).toHaveTextContent(`They pay you PLN 240.00 for ${periodText(addDays(W, -13), addDays(W, -1), "en")} (3 items)`);
    expect(within(sheet).getByTestId("settle-confirm")).toHaveTextContent("dobry Pancio · PLN 240.00");
    await userEvent.click(within(sheet).getByTestId(`settle-option-${addDays(W, -8)}`));
    expect(within(sheet).getByTestId("settle-cover")).toHaveTextContent("PLN 120.00");
    expect(within(sheet).getByTestId("settle-cover")).toHaveTextContent("(2 items)");
    await userEvent.click(within(sheet).getByTestId("settle-option-all"));
    expect(within(sheet).getByTestId("settle-confirm")).toHaveTextContent("dobry Pancio · PLN 320.00");
    await userEvent.click(within(sheet).getByTestId(`settle-option-${addDays(W, -1)}`));
    await userEvent.click(within(sheet).getByTestId("settle-confirm"));
    await waitFor(() => expect(settleUp).toHaveBeenCalledWith("pub-roman", { net: 240, count: 3 }, addDays(W, -1)));
    await waitFor(() =>
      expect(screen.getByTestId("settle-note")).toHaveTextContent(
        `Settled PLN 240.00 for ${periodText(addDays(W, -13), addDays(W, -1), "en")} · 3 items. Roman, Anna got a notification. Still open: PLN 80.00.`
      )
    );
    expect(reportFn.mock.calls.length).toBeGreaterThan(1); // reloaded
  });

  it("the period the user came from is the default; the server's 'changed' says nothing was settled (PL)", async () => {
    const settleUp = vi.fn(async (): Promise<{ count: number; net: number }> => {
      throw new ServerError("changed");
    });
    setup("pl", <SettlePanel />, { report: async () => report([LINE], []), dueItems: async () => ITEMS, settleUp }, { arg: `pub-roman@${addDays(W, -14)}` });
    await waitFor(() => expect(screen.getByTestId("due-settle")).toBeEnabled());
    await userEvent.click(screen.getByTestId("due-settle"));
    const sheet = screen.getByTestId("settle-sheet");
    expect(sheet).toHaveTextContent("Rozlicz się z: Roman, Anna, do dnia:");
    expect(within(sheet).getByTestId(`settle-option-${addDays(W, -8)}`)).toBeChecked();
    expect(within(sheet).getByTestId("settle-cover")).toHaveTextContent(/^Płacą Ci 120,00.+za .+ \(2 pozycje\)$/);
    await userEvent.click(within(sheet).getByTestId("settle-confirm"));
    await waitFor(() => expect(screen.getByTestId("settle-changed")).toHaveTextContent("Kwoty w międzyczasie się zmieniły — nic nie rozliczono."));
    expect(settleUp).toHaveBeenCalledWith("pub-roman", { net: 120, count: 2 }, addDays(W, -8));
  });

  it("recent settlements name their period and open to their items; one from before 2.16 reads as before", async () => {
    setup("en", <SettlePanel />, { report: async () => report([], [PERIOD, OLD]), dueItems: async () => [] });
    await waitFor(() => expect(screen.getAllByTestId("settlement")).toHaveLength(2));
    const [withPeriod, old] = screen.getAllByTestId("settlement");
    expect(within(withPeriod).getByTestId("settlement-period")).toHaveTextContent("3–16 Nov · 5 items · PLN 400.00 · dobry Pancio from Roman, 2 days ago");
    expect(withPeriod).toHaveTextContent("From Roman, Anna: PLN 400.00");
    expect(within(withPeriod).queryByTestId("settlement-items")).toBeNull();
    await userEvent.click(within(withPeriod).getByTestId("settlement-open"));
    const list = within(withPeriod).getByTestId("settlement-items");
    expect(within(list).getAllByTestId("ledger-item")).toHaveLength(2);
    expect(list).toHaveTextContent("+PLN 240.00");
    expect(list).toHaveTextContent("Ride · cleared by dobry Pancio, not paid−PLN 18.00");
    expect(old).toHaveTextContent("dobry Pancio from Anna");
    expect(within(old).queryByTestId("settlement-period")).toBeNull();
    expect(screen.getByTestId("due-none")).toHaveTextContent("Nothing to settle.");
  });

  it("a database without settlePeriod shows the 2.15 To settle section (V89)", async () => {
    const deployment = { ...DEFAULT_CONFIG, features: (DEFAULT_CONFIG.features ?? []).filter((f) => f !== "settlePeriod") };
    const dueItems = vi.fn(async () => ITEMS);
    setup("en", <SettlePanel />, { report: async () => report([LINE], []), dueItems }, { deployment });
    await waitFor(() => expect(screen.getByTestId("due")).toBeInTheDocument());
    expect(screen.queryByTestId("ledger-week")).toBeNull();
    expect(dueItems).not.toHaveBeenCalled();
  });
});

describe("the weekly report leads to Settle up (FR-365, PAY-3)", () => {
  it("one line per other side for the week shown; it and dobry Pancio open the panel with the report's week", async () => {
    const week: DueLine = { ...LINE, theyOwe: { services: 80, rides: 0 }, weOwe: { services: 0, rides: 0 }, net: 80, count: 1 };
    const { store } = setup("en", <WeekDueLines report={report([LINE], [], [week, { ...LINE, party: "pub-ewa", who: "Ewa", net: -40 }])} />, {});
    const lines = screen.getAllByTestId("week-due-line");
    expect(lines[0]).toHaveTextContent("Roman, Anna · this week: PLN 80.00 owed to you");
    expect(lines[1]).toHaveTextContent("Ewa · this week: PLN 40.00 to pay");
    const open = vi.spyOn(store, "openPanel").mockImplementation(() => {});
    await userEvent.click(lines[0]);
    expect(open).toHaveBeenCalledWith("settle", `pub-roman@${W}`);
  });

  it("the report's dobry Pancio opens Settle up instead of confirming everything", async () => {
    const settleUp = vi.fn();
    const { store } = setup("en", <DueSection report={report([LINE], [])} onChanged={() => {}} />, { settleUp });
    const open = vi.spyOn(store, "openPanel").mockImplementation(() => {});
    await userEvent.click(screen.getByTestId("due-settle"));
    expect(open).toHaveBeenCalledWith("settle", `pub-roman@${W}`);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(settleUp).not.toHaveBeenCalled();
  });

  it("without settlePeriod no week lines", () => {
    const deployment = { ...DEFAULT_CONFIG, features: (DEFAULT_CONFIG.features ?? []).filter((f) => f !== "settlePeriod") };
    setup("en", <WeekDueLines report={report([], [], [LINE])} />, {}, { deployment });
    expect(screen.queryByTestId("week-due")).toBeNull();
  });
});

describe("item marks and taking back paid (FR-369, FR-372)", () => {
  it("To pay / Settled on the day (EN, PL); nothing without a mark", () => {
    const { view } = setup("en", <PayMark pay={{ due: true, settledAt: null }} />, {});
    expect(screen.getByTestId("pay-mark")).toHaveTextContent("To pay");
    view.unmount();
    const second = setup("pl", <PayMark pay={{ due: false, settledAt: Date.UTC(2026, 10, 16, 12) }} />, {});
    expect(screen.getByTestId("pay-mark")).toHaveTextContent("Rozliczone 16 lis");
    second.view.unmount();
    setup("en", <PayMark pay={null} />, {});
    expect(screen.queryByTestId("pay-mark")).toBeNull();
  });

  it("the rider takes paid back within 24 h (feature paidUndo); not after, not the driver", async () => {
    const ride = {
      id: "r9",
      status: "completed",
      role: "rider",
      pickup: { lat: 0, lng: 0, label: "Centrum" },
      dropoff: { lat: 0, lng: 0, label: "Praga" },
      estKm: 3,
      estMin: 9,
      fare: 18,
      currency: "PLN",
      fareIsEstimate: false,
      actualKm: 3,
      actualMin: 9,
      endedAt: NOW - 3600_000,
      paid: true,
      paidAt: NOW - 3000_000,
      collected: false,
      myRating: 5,
      driver: { nickname: "Roman" },
      pay: null
    } as unknown as RideView;
    const unmarkPaid = vi.fn(async () => {});
    const getRide = vi.fn(async () => ({ ...ride, paid: false, paidAt: undefined, pay: { due: true, settledAt: null } }));
    const onChange = vi.fn();
    const { view } = setup("en", <RideReceipt r={ride} onChange={onChange} live />, { unmarkPaid, getRide });
    expect(screen.getByText("Until 24 hours after the ride you can take it back, once; Roman is told.")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("unmark-paid"));
    await waitFor(() => expect(unmarkPaid).toHaveBeenCalledWith("r9"));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ paid: false })));
    view.unmount();
    const late = setup("en", <RideReceipt r={{ ...ride, paidAt: NOW - 25 * 3600_000 }} onChange={onChange} live />, {});
    expect(screen.queryByTestId("unmark-paid")).toBeNull();
    late.view.unmount();
    // review of 2.16 (FR-372): marked paid 23 h after the ride, opened 2 h later (History): the ride can
    // no longer be marked paid again, so no undo; once taken back already, no second one
    const closed = setup("en", <RideReceipt r={{ ...ride, endedAt: NOW - 25 * 3600_000, paidAt: NOW - 2 * 3600_000 }} onChange={onChange} live={false} />, {});
    expect(screen.queryByTestId("unmark-paid")).toBeNull();
    closed.view.unmount();
    const again = setup("en", <RideReceipt r={{ ...ride, paidUndone: true }} onChange={onChange} live />, {});
    expect(screen.queryByTestId("unmark-paid")).toBeNull();
    again.view.unmount();
    const driver = setup("en", <RideReceipt r={{ ...ride, role: "driver", collected: true }} onChange={onChange} live />, {});
    expect(screen.queryByTestId("unmark-paid")).toBeNull();
    driver.view.unmount();
    const deployment = { ...DEFAULT_CONFIG, features: (DEFAULT_CONFIG.features ?? []).filter((f) => f !== "paidUndo") };
    setup("en", <RideReceipt r={ride} onChange={onChange} live />, {}, { deployment });
    expect(screen.queryByTestId("unmark-paid")).toBeNull();
  });
});

describe("review of 2.16: Ask to pay, the side a link names, week lines, keys", () => {
  // Last week the nanny owes the family 18 (a ride); this week they owe her 120: overall +102.
  const MIXED: DueItem[] = [
    { kind: "ride", id: "r1", at: day(addDays(W, -4), 10), serviceId: null, amount: 18, tip: 0, direction: "out", week: addDays(W, -7), changed: false },
    { kind: "appointment", id: "a3", at: localMidnight(W, TZ) + 60_000, serviceId: "childcare", amount: 120, tip: 0, direction: "in", week: W, changed: false }
  ];
  const MIXED_LINE: DueLine = { ...LINE, theyOwe: { services: 120, rides: 0 }, weOwe: { services: 0, rides: 18 }, net: 102, count: 2, members: ["pub-anna", "pub-roman"] };

  it("the default period nets against me: Ask to pay asks for everything, and says so (FR-368)", async () => {
    expect(reminderOf(MIXED, addDays(W, -1), NOW, TZ)).toMatchObject({ until: null, cover: { net: 102, count: 2 } });
    expect(reminderOf(ITEMS, addDays(W, -1), NOW, TZ)).toMatchObject({ until: addDays(W, -1), cover: { net: 222 } });
    expect(reminderOf(MIXED.slice(0, 1), null, NOW, TZ)).toBeNull(); // nothing owed to me: no reminder
    const remindPayment = vi.fn(async () => ({ net: 120 }));
    setup("en", <SettlePanel />, { report: async () => report([MIXED_LINE], []), dueItems: async () => MIXED, remindPayment }, { arg: "pub-roman" });
    const button = await screen.findByText("Ask to pay PLN 120.00");
    await userEvent.click(button);
    await waitFor(() => expect(remindPayment).toHaveBeenCalledWith("pub-roman", null));
    await waitFor(() => expect(screen.getByTestId("settle-note")).toHaveTextContent("Reminder sent to Roman, Anna: PLN 120.00."));
  });

  it("a link naming another person of the side finds it: that side first, the week it came from as the default (FR-371)", async () => {
    const other: DueLine = { ...LINE, party: "pub-ewa", who: "Ewa", net: 50, since: LINE.since - 1, members: ["pub-ewa"] };
    // the line stands for Roman; the week line (and so the link) named Anna
    setup("en", <SettlePanel />, { report: async () => report([other, { ...LINE, members: ["pub-anna", "pub-roman"] }], []), dueItems: async () => ITEMS }, { arg: `pub-anna@${addDays(W, -14)}` });
    await waitFor(() => expect(screen.getAllByTestId("settle-side")).toHaveLength(2));
    const [first] = screen.getAllByTestId("settle-side");
    expect(first).toHaveTextContent("Roman, Anna");
    await waitFor(() => expect(within(first).getByTestId("due-settle")).toBeEnabled());
    await userEvent.click(within(first).getByTestId("due-settle"));
    expect(within(screen.getByTestId("settle-sheet")).getByTestId(`settle-option-${addDays(W, -8)}`)).toBeChecked();
  });

  it("an earlier week's line names its dates, not 'this week' (EN, PL)", () => {
    const past = { ...report([LINE], [], [{ ...LINE, net: -240 }]), week: addDays(W, -14) };
    const a = setup("en", <WeekDueLines report={past} />, {});
    expect(screen.getByTestId("week-due-line")).toHaveTextContent(`Roman, Anna · ${periodText(addDays(W, -14), addDays(W, -8), "en")}: PLN 240.00 to pay`);
    expect(screen.getByTestId("week-due-line")).not.toHaveTextContent("this week");
    a.view.unmount();
    setup("pl", <WeekDueLines report={report([LINE], [], [{ ...LINE, net: 80 }])} />, {});
    expect(screen.getByTestId("week-due-line")).toHaveTextContent("Roman, Anna · w tym tygodniu: 80,00 zł dla Ciebie");
  });

  it("a side's key is its people, the same whichever of them is the party; two sides of the same names stay apart", () => {
    const anna = { ...LINE, party: "pub-anna", members: ["pub-anna", "pub-roman"] };
    const roman = { ...LINE, members: ["pub-anna", "pub-roman"] };
    expect(sideKeys([anna])).toEqual(sideKeys([roman]));
    const twins = sideKeys([{ ...LINE, who: "Anna", members: ["pub-a1"] }, { ...LINE, who: "Anna", party: "pub-a2", members: ["pub-a2"] }]);
    expect(new Set(twins).size).toBe(2);
    expect(sideKeys([{ ...LINE, members: ["pub-a2"] }])[0]).toBe(twins[1]);
    // a server that does not list them: the names, numbered
    expect(sideKeys([LINE, LINE])).toEqual(["w:Roman, Anna", "w:Roman, Anna#1"]);
    expect(sameSide(roman, "pub-anna")).toBe(true);
    expect(sameSide(LINE, "pub-anna")).toBe(false);
    expect(sameSide(LINE, null)).toBe(false);
  });
});
