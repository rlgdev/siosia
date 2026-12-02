// Siosia 2.23 (FR-417, V153): a history row says whether it was paid and when — "Paid 28 Nov" once a
// dobry Pancio settled it (or the rider marked the ride paid), "To pay" while it is owed, else nothing.

import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import type { Lang } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import { HistoryPay } from "../../src/screens/HistoryScreen";
import { AppStore, StoreContext } from "../../src/state/store";

const PAID = Date.UTC(2026, 10, 28, 18, 33); // Sat 28 Nov, 19:33 in Warsaw

function show(lang: Lang, ui: ReactNode) {
  const store = new AppStore();
  (store as unknown as { snap: object }).snap = { ...store.get(), phase: "ready", lang, deployment: DEFAULT_CONFIG };
  return render(
    <StoreContext.Provider value={store}>
      <I18nProvider lang={lang}>{ui}</I18nProvider>
    </StoreContext.Provider>
  );
}

describe("the history row's payment line (FR-417, V153)", () => {
  it("settled by a dobry Pancio: Paid and the day (EN, PL)", () => {
    show("en", <HistoryPay pay={{ due: false, settledAt: PAID }} />);
    expect(screen.getByTestId("history-pay")).toHaveTextContent("Paid 28 Nov");
  });

  it("in Polish", () => {
    show("pl", <HistoryPay pay={{ due: false, settledAt: PAID }} />);
    expect(screen.getByTestId("history-pay")).toHaveTextContent("Zapłacone 28 lis");
  });

  it("still owed: To pay, even after an earlier settlement", () => {
    show("en", <HistoryPay pay={{ due: true, settledAt: PAID }} />);
    expect(screen.getByTestId("history-pay")).toHaveTextContent("To pay");
  });

  it("a ride the rider marked paid: its day", () => {
    show("en", <HistoryPay pay={null} paidAt={PAID} />);
    expect(screen.getByTestId("history-pay")).toHaveTextContent("Paid 28 Nov");
  });

  it("nothing settled and nothing owed (one side, or the 10 Nov lesson that did not take place): no line", () => {
    show("en", <HistoryPay pay={null} />);
    expect(screen.queryByTestId("history-pay")).toBeNull();
  });
});
