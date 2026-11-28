// Component tests of 2.16 part 2 (FR-375–381): Join and Leave say first what they mean (familyPreview);
// Apply to past appointments shows the count, the total difference and the settled ones before it
// asks (contractPreview); a contract's card lists what its last application changed, open when a
// notification led there; the Family report shows work inside the family apart; the weekly report's
// latest answer wins; a merged account's sign-in says whose account it leads to — EN and PL, fake backend.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../../src/backend/types";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import { addDays, weekOf } from "../../src/core/time";
import type { ContractView, FamilyPreview, FamilyView, Lang, Profile, PublicProvider, WeeklyReport } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import { SignInScreen } from "../../src/screens/Boot";
import { FamilyPanel } from "../../src/screens/Family";
import { ReportPanel } from "../../src/screens/Report";
import { AppStore, StoreContext, type AppSnapshot } from "../../src/state/store";

const TZ = "Europe/Warsaw";
const PROFILE = { userId: "u", nickname: "Toria", language: "en", publicId: "pub-toria", photo: null, icon: null, masterId: null, masterRole: null } as unknown as Profile;
const person = (nickname: string, publicId: string): PublicProvider => ({ nickname, publicId, photo: null, icon: null, paint: null }) as unknown as PublicProvider;
const NONE: FamilyView = { id: null, members: [], invites: [], incoming: [] };
const INVITED: FamilyView = { ...NONE, incoming: [{ id: "inv1", from: person("Ewa", "pub-ewa"), to: person("Toria", "pub-toria"), createdAt: 0, expiresAt: 7 * 86_400_000 }] };
const ALONE: FamilyView = { id: "f1", members: [{ ...person("Ewa", "pub-ewa"), me: true, joinedAt: 0 }], invites: [], incoming: [] };
const CONTRACT: ContractView = {
  id: "c2",
  version: 2,
  status: "active",
  side: "family",
  provider: person("Toria", "pub-toria"),
  family: ["Roman", "Anna"],
  to: "pub-toria",
  rates: [{ serviceId: "childcare", perHour: 40 }],
  note: "",
  currency: "PLN",
  proposedByMe: true,
  canAnswer: false,
  createdAt: 0,
  answeredAt: Date.UTC(2026, 10, 1, 12),
  endedAt: null,
  applied: null
};
const APPLIED: ContractView = {
  ...CONTRACT,
  applied: {
    at: Date.UTC(2026, 10, 20, 12),
    from: "2026-11-02",
    by: "Roman",
    items: [
      { id: "a1", startsAt: Date.UTC(2026, 10, 3, 12), serviceId: "childcare", before: 90, after: 120 },
      { id: "a2", startsAt: null, serviceId: null, before: 90, after: 120 }
    ]
  }
};

function setup(lang: Lang, ui: ReactNode, backend: Partial<Backend>, snap: Partial<AppSnapshot> = {}) {
  const store = new AppStore();
  store.backend = { notifications: async () => ({ items: [], unread: 0 }), readNotifications: async () => {}, myState: async () => ({}), ...backend } as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    profile: { ...PROFILE, language: lang },
    deployment: DEFAULT_CONFIG,
    cfg: { backend: "supabase" },
    panel: "family",
    panelArg: null,
    ...snap
  };
  const view = render(
    <StoreContext.Provider value={store}>
      <I18nProvider lang={lang}>{ui}</I18nProvider>
    </StoreContext.Provider>
  );
  return { store, view };
}
const without = (f: string) => ({ ...DEFAULT_CONFIG, features: (DEFAULT_CONFIG.features ?? []).filter((x) => x !== f) });

describe("Join and Leave say first what they mean (FR-375, PAY-7, FAM-2)", () => {
  it("joining with an open balance and a contract asks first, naming both; Join then joins", async () => {
    const preview: FamilyPreview = { action: "join", family: ["Ewa"], due: { net: 120, count: 2 }, ends: [{ id: "c1", with: "Ewa", status: "active" }], currency: "PLN" };
    const familyPreview = vi.fn(async () => preview);
    const answerInvite = vi.fn(async () => ALONE);
    setup("en", <FamilyPanel />, { family: async () => INVITED, contracts: async () => [], familyPreview, answerInvite });
    await userEvent.click(await screen.findByTestId("family-join"));
    const ask = await screen.findByRole("alertdialog");
    expect(familyPreview).toHaveBeenCalledWith("inv1");
    expect(ask).toHaveTextContent("Ewa still owe you PLN 120.00 (2 item(s)). Once you join, that is work inside your family: it leaves To settle — settle up first if you want it paid. Your contract with Ewa ends; they are told.");
    expect(answerInvite).not.toHaveBeenCalled();
    await userEvent.click(within(ask).getByRole("button", { name: "Join" }));
    await waitFor(() => expect(answerInvite).toHaveBeenCalledWith("inv1", "join"));
  });

  it("nothing changes: joins at once; a server without familyPreview joins at once too", async () => {
    const familyPreview = vi.fn(async (): Promise<FamilyPreview> => ({ action: "join", family: ["Ewa"], due: null, ends: [], currency: "PLN" }));
    const answerInvite = vi.fn(async () => ALONE);
    const a = setup("en", <FamilyPanel />, { family: async () => INVITED, contracts: async () => [], familyPreview, answerInvite });
    await userEvent.click(await screen.findByTestId("family-join"));
    await waitFor(() => expect(answerInvite).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    a.view.unmount();
    const old = vi.fn(async () => ALONE);
    const noPreview = vi.fn();
    setup("en", <FamilyPanel />, { family: async () => INVITED, contracts: async () => [], familyPreview: noPreview, answerInvite: old }, { deployment: without("familyPreview") });
    await userEvent.click(await screen.findByTestId("family-join"));
    await waitFor(() => expect(old).toHaveBeenCalledWith("inv1", "join"));
    expect(noPreview).not.toHaveBeenCalled();
  });

  it("leaving a family of one says which contracts end (PL); I owe them: the other words", async () => {
    const familyPreview = vi.fn(async (): Promise<FamilyPreview> => ({ action: "leave", family: ["Ewa"], due: null, ends: [{ id: "c1", with: "Toria", status: "active" }], currency: "PLN" }));
    const leaveFamily = vi.fn(async () => NONE);
    setup("pl", <FamilyPanel />, { family: async () => ALONE, contracts: async () => [], familyPreview, leaveFamily });
    await userEvent.click(await screen.findByTestId("family-leave"));
    const ask = await screen.findByRole("alertdialog");
    expect(familyPreview).toHaveBeenCalledWith(null);
    // review of 2.16 (FAM-2): the last member's own question — no "the others keep theirs"
    expect(ask).toHaveTextContent(
      "Opuścić rodzinę? Jesteś jej ostatnią osobą: rodzina kończy się razem z Tobą. Twoje dzieci zostają z Tobą. Jej umowy wygasają razem z nią (1: Toria); każda druga strona dostaje powiadomienie."
    );
    expect(ask).not.toHaveTextContent("pozostali");
    await userEvent.click(within(ask).getByRole("button", { name: "Opuść rodzinę" }));
    await waitFor(() => expect(leaveFamily).toHaveBeenCalledTimes(1));
  });

  it("review of 2.16 (PAY-7): leaving a family others stay in says what the work inside it turns into", async () => {
    const TWO: FamilyView = { ...ALONE, members: [...ALONE.members, { ...person("Roman", "pub-roman"), me: false, joinedAt: 1 }] };
    const familyPreview = vi.fn(async (): Promise<FamilyPreview> => ({ action: "leave", family: ["Ewa", "Roman"], due: { net: 240, count: 2 }, ends: [], currency: "PLN" }));
    setup("en", <FamilyPanel />, { family: async () => TWO, contracts: async () => [], familyPreview, leaveFamily: vi.fn(async () => NONE) });
    await userEvent.click(await screen.findByTestId("family-leave"));
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent(
      "Leave the family? Your kids leave with you; the others keep theirs. Once you leave, your work with the family so far is no longer inside a family: they will owe you PLN 240.00 (2 item(s)) under To settle."
    );
  });
});

describe("Apply to past appointments asks first and lists what it changed (FR-376, FR-377, PAY-9, CH-15)", () => {
  it("shows the count, the total difference and the settled ones, then applies", async () => {
    const contractPreview = vi.fn(async () => ({ count: 3, diff: 90, settled: 2, currency: "PLN" }));
    const applyContractToPast = vi.fn(async () => ({ count: 3 }));
    setup("en", <FamilyPanel />, { family: async () => NONE, contracts: async () => [CONTRACT], contractPreview, applyContractToPast });
    await userEvent.click(await screen.findByTestId("contract-past"));
    await userEvent.click(screen.getByTestId("contract-past-apply"));
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent("3 past appointment(s) take this contract's rates — +PLN 90.00 in total. 2 of them were settled already: the difference becomes due again. The other side is told.");
    expect(applyContractToPast).not.toHaveBeenCalled();
    await userEvent.click(within(ask).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(applyContractToPast).toHaveBeenCalledWith("c2", expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)));
    expect(await screen.findByTestId("contract-past-result")).toHaveTextContent("Applied to 3 past appointment(s).");
  });

  it("nothing to change: says so without asking", async () => {
    const applyContractToPast = vi.fn();
    setup("en", <FamilyPanel />, { family: async () => NONE, contracts: async () => [CONTRACT], contractPreview: async () => ({ count: 0, diff: 0, settled: 0, currency: "PLN" }), applyContractToPast });
    await userEvent.click(await screen.findByTestId("contract-past"));
    await userEvent.click(screen.getByTestId("contract-past-apply"));
    expect(await screen.findByTestId("contract-past-result")).toHaveTextContent("Nothing to change since then.");
    expect(applyContractToPast).not.toHaveBeenCalled();
  });

  it("the card lists the last application folded; opened from its notification (panelArg) it is open", async () => {
    const a = setup("en", <FamilyPanel />, { family: async () => NONE, contracts: async () => [APPLIED] });
    const toggle = await screen.findByTestId("contract-applied-toggle");
    expect(toggle).toHaveTextContent("Applied to the past on 20 Nov by Roman, from 2 Nov: 2 changed");
    expect(screen.queryByTestId("contract-applied-items")).toBeNull();
    await userEvent.click(toggle);
    expect(screen.getAllByTestId("contract-applied-item")[0]).toHaveTextContent("3 Nov · Childcare");
    expect(screen.getAllByTestId("contract-applied-item")[0]).toHaveTextContent("PLN 90.00 → PLN 120.00");
    a.view.unmount();
    setup("en", <FamilyPanel />, { family: async () => NONE, contracts: async () => [{ ...APPLIED, status: "ended" }] }, { panelArg: "c2" });
    expect(await screen.findByTestId("contract-applied-items")).toBeInTheDocument();
    expect(screen.getAllByTestId("contract-applied-item")).toHaveLength(2);
  });
});

describe("the weekly report (FR-378, FR-381, PAY-10, APP-2)", () => {
  const W = weekOf(Date.now(), TZ);
  const side = (total: number) => ({ total, services: [], servicesTotal: 0, rides: { count: 0, total: 0, due: 0 }, tips: 0 });
  const rep = (week: string, scope: "me" | "family", spent: number, inside: WeeklyReport["inside"] = null): WeeklyReport => ({
    week,
    weekStart: Date.parse(`${week}T00:00:00Z`),
    weekEnd: Date.parse(`${addDays(week, 7)}T00:00:00Z`),
    scope,
    hasFamily: true,
    currency: "PLN",
    spent: side(spent),
    earned: side(0),
    net: -spent,
    members: null,
    due: [],
    weekDue: [],
    settlements: [],
    inside
  });

  it("the latest answer wins: a slower Family answer never shows under Me", async () => {
    let releaseFamily: (r: WeeklyReport) => void = () => {};
    const report = vi.fn((week: string | null, scope: "me" | "family") =>
      scope === "family" ? new Promise<WeeklyReport>((resolve) => (releaseFamily = resolve)) : Promise.resolve(rep(week ?? W, "me", 10))
    );
    setup("en", <ReportPanel />, { report }, { panel: "report" });
    expect(await screen.findByTestId("report-spent")).toHaveTextContent("PLN 10.00");
    await userEvent.click(screen.getByTestId("report-family"));
    await userEvent.click(screen.getByTestId("report-me"));
    await waitFor(() => expect(report).toHaveBeenCalledTimes(3));
    releaseFamily(rep(W, "family", 999, { count: 1, total: 55 }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("report-spent")).toHaveTextContent("PLN 10.00");
    expect(screen.queryByTestId("report-inside")).toBeNull();
  });

  it("review of 2.16 (FR-381): back from Settle up lands on the week and scope the user had stepped to", async () => {
    history.replaceState({ panel: "report", arg: null, depth: 1 }, "");
    const report = vi.fn(async (week: string | null, scope: "me" | "family") => rep(week ?? W, scope, 10));
    const a = setup("en", <ReportPanel />, { report }, { panel: "report" });
    await screen.findByTestId("report-spent");
    await userEvent.click(screen.getByTestId("report-prev"));
    await userEvent.click(screen.getByTestId("report-family"));
    await waitFor(() => expect(report).toHaveBeenLastCalledWith(addDays(W, -7), "family"));
    expect((history.state as { view?: unknown }).view).toEqual({ week: addDays(W, -7), scope: "family" });
    // Settle up opened over it, then back: a new report panel on the same history entry
    a.view.unmount();
    report.mockClear();
    setup("en", <ReportPanel />, { report }, { panel: "report" });
    await waitFor(() => expect(report).toHaveBeenCalledWith(addDays(W, -7), "family"));
    expect(report).not.toHaveBeenCalledWith(W, "me");
    history.replaceState(null, "");
  });

  it("the Family scope shows work inside the family apart", async () => {
    setup("en", <ReportPanel />, { report: async (week, scope) => (scope === "family" ? rep(week ?? W, "family", 100, { count: 1, total: 55 }) : rep(week ?? W, "me", 155)) }, { panel: "report" });
    expect(await screen.findByTestId("report-spent")).toHaveTextContent("PLN 155.00");
    await userEvent.click(screen.getByTestId("report-family"));
    const inside = await screen.findByTestId("report-inside");
    expect(inside).toHaveTextContent("Inside the family");
    expect(inside).toHaveTextContent("PLN 55.00");
    expect(inside).toHaveTextContent("1 item(s) between people of your family — not counted as spent or earned.");
    expect(screen.getByTestId("report-spent")).toHaveTextContent("PLN 100.00");
  });
});

describe("a merged account's own sign-in (FR-380, FAM-3)", () => {
  it("says whose account it leads to and offers to sign out", async () => {
    const signOut = vi.fn(async () => {});
    setup("en", <SignInScreen />, { signOut, sendCode: async () => {} }, { phase: "signin", uid: "u", signInNotice: "merged_sign_in", signInDetail: "Roman" });
    expect(screen.getByTestId("signin-notice")).toHaveTextContent(
      "This sign-in was joined to Roman's account (Merge another account here) and no longer opens an account of its own. To continue in it, sign in the way Roman does — that email or Google. Or sign out on this phone."
    );
    await userEvent.click(screen.getByTestId("signin-merged-signout"));
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("signin-skip")).toBeNull();
  });
});
