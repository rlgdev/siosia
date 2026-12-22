// Siosia 2.19 (FR-411, V147): while the rider waits — searching, the driver on the way, arrived, on
// the ride — the sheet over the map lowers to one line (the handle, or the line itself raises it), so
// the whole map shows; a new status raises it again. Not for the ride form, a receipt or an expiry.

import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend, RideChannel } from "../../src/backend/types";
import { DEFAULT_CONFIG } from "../../src/core/defaults";
import type { Lang, MyState, RideView } from "../../src/core/types";
import { I18nProvider } from "../../src/i18n";
import { RiderApp } from "../../src/screens/rider/RiderApp";
import { AppStore, StoreContext } from "../../src/state/store";

vi.mock("../../src/components/MapView", () => ({ MapView: (p: { bottomInset: number }) => <div data-testid="map" data-inset={p.bottomInset} /> }));

const MIN = 60_000;

const ride = (over: Partial<RideView> = {}): RideView =>
  ({
    id: "r1",
    status: "requested",
    role: "rider",
    pickup: { lat: 52.2, lng: 21, label: "Centrum" },
    dropoff: { lat: 52.25, lng: 21.05, label: "Praga" },
    estKm: 5.2,
    estMin: 14,
    fare: 25.5,
    currency: "PLN",
    fareIsEstimate: false,
    actualKm: null,
    actualMin: null,
    requestedAt: Date.now() - MIN,
    dispatchStartedAt: Date.now() - MIN,
    acceptedAt: null,
    departedAt: null,
    arrivedAt: null,
    startedAt: null,
    endedAt: null,
    cancelledBy: null,
    cancelReason: null,
    paid: false,
    collected: false,
    notifiedCount: 2,
    redispatchCount: 0,
    round: 1,
    expiresAt: Date.now() + 5 * MIN,
    scheduledFor: null,
    rider: { nickname: "Ola", rating: { mean: null, count: 0 } },
    driver: null,
    myRating: null,
    unread: 0,
    ...over
  }) as RideView;

const state = (r: RideView) =>
  ({ serverNow: Date.now(), ride: r, offer: null, queuedOffers: 0, driverOnline: false, hasVehicle: false, nearbyRequests: null, pendingReceipt: null, bookings: 0, driverBookings: 0, hasProfile: true, standby: false, openBookings: 0, toAnswer: 0, openRequests: 0, unreadChats: 0, familyPending: 0, unreadNotifications: 0, planned: 0, nextPlanned: null }) as unknown as MyState;

function mount(lang: Lang, r: RideView): { store: AppStore; ui: () => ReactNode } {
  const store = new AppStore();
  const channel = { close: () => {}, sendSharingStop: () => {}, sendRiderPos: () => {}, sendDriverPos: () => {} };
  store.backend = { myState: async () => state(r), openRide: () => channel as unknown as RideChannel, watchDrivers: () => () => {} } as Partial<Backend> as Backend;
  (store as unknown as { snap: object }).snap = {
    ...store.get(),
    phase: "ready",
    lang,
    uid: "u",
    profile: { userId: "u", nickname: "Ola", language: lang, riderCancels: 0, driverCancels: 0, lateCancels: 0, rating: { mean: null, count: 0 } },
    deployment: DEFAULT_CONFIG,
    cfg: { backend: "mock", map: {}, fallbackCenter: { lat: 52.23, lng: 21.01 } },
    my: state(r),
    screen: "ride"
  };
  const ui = () => (
    <StoreContext.Provider value={store}>
      <I18nProvider lang={lang}>
        <RiderApp />
      </I18nProvider>
    </StoreContext.Provider>
  );
  render(ui());
  return { store, ui };
}

const setRide = (store: AppStore, r: RideView) =>
  act(() => (store as unknown as { patch: (p: { my: MyState }) => void }).patch({ my: state(r) }));

afterEach(() => {
  localStorage.clear();
});

describe("the rider's waiting sheet lowers to one line (FR-411, V147)", () => {
  it("searching: the handle lowers it — one line with the search and the time, the map's inset small; the line raises it", () => {
    mount("en", ride());
    const sheet = screen.getByTestId("ride-sheet");
    expect(screen.getByTestId("searching-title")).toBeVisible();
    expect(screen.getByTestId("map")).toHaveAttribute("data-inset", "320");
    const toggle = screen.getByTestId("sheet-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAccessibleName("Lower the panel to see the map");
    fireEvent.click(toggle);
    expect(sheet).toHaveAttribute("data-min", "1");
    expect(screen.getByTestId("sheet-summary")).toHaveTextContent(/Finding a driver… · \d+:\d\d/);
    expect(screen.getByTestId("searching-title")).not.toBeVisible();
    expect(screen.getByTestId("cancel-request")).not.toBeVisible(); // still there, only hidden
    expect(screen.getByTestId("sheet-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("sheet-toggle")).toHaveAccessibleName("Raise the panel");
    expect(screen.getByTestId("map")).toHaveAttribute("data-inset", "96");
    fireEvent.click(screen.getByTestId("sheet-summary"));
    expect(sheet).not.toHaveAttribute("data-min");
    expect(screen.getByTestId("searching-title")).toBeVisible();
  });

  it("the driver on the way: the line says the status, the ETA, the driver and the plate; in Polish", () => {
    const r = ride({ status: "accepted", acceptedAt: Date.now(), driver: { nickname: "Roman", rating: { mean: null, count: 0 }, icon: null, vehicle: { make: "Skoda", model: "Fabia", colour: "Blue", plate: "WX 1", seats: 4 } } } as Partial<RideView>);
    mount("pl", r);
    fireEvent.click(screen.getByTestId("sheet-toggle"));
    expect(screen.getByTestId("ride-summary")).toHaveTextContent(/Roman · WX 1/);
    expect(screen.getByTestId("sheet-toggle")).toHaveAccessibleName("Podnieś panel");
  });

  it("review of 2.19: searched for again (same ride, same status as before) comes back raised; the status is read out lowered too; the focus stays in the sheet", async () => {
    const r = ride();
    const { store } = mount("en", r);
    fireEvent.click(screen.getByTestId("sheet-toggle"));
    expect(screen.getByTestId("sheet-live")).toHaveTextContent("Finding a driver…");
    setRide(store, { ...r, status: "accepted", acceptedAt: Date.now(), driver: { nickname: "Roman", rating: { mean: null, count: 0 }, icon: null, vehicle: null } } as RideView);
    expect(screen.getByTestId("ride-sheet")).not.toHaveAttribute("data-min");
    expect(screen.getByTestId("sheet-live")).toHaveTextContent("Your driver is on the way");
    setRide(store, { ...r, redispatchCount: 1, cancelReason: "driver_lost" });
    expect(screen.getByTestId("ride-sheet")).not.toHaveAttribute("data-min");
    // lowered, then raised from the line: the handle has the focus
    fireEvent.click(screen.getByTestId("sheet-toggle"));
    fireEvent.click(screen.getByTestId("sheet-summary"));
    await act(() => new Promise((ok) => requestAnimationFrame(() => ok(undefined))));
    expect(screen.getByTestId("sheet-toggle")).toHaveFocus();
  });

  it("2.26: the driver says they run late: it comes back raised", () => {
    const on = (over: Partial<RideView> = {}) => ride({ status: "accepted", driver: { nickname: "Ewa", rating: { mean: null, count: 0 }, vehicle: null }, ...over });
    const { store } = mount("en", on());
    fireEvent.click(screen.getByTestId("sheet-toggle"));
    expect(screen.getByTestId("ride-sheet")).toHaveAttribute("data-min", "1");
    setRide(store, on({ late: { min: 10, at: Date.now(), eta: null } }));
    expect(screen.getByTestId("ride-sheet")).not.toHaveAttribute("data-min");
    expect(screen.getByTestId("driver-late")).toHaveTextContent("Ewa is running about 10 min late");
  });

  it("a new status raises it again (what changed is seen)", () => {
    const r = ride({ status: "accepted", acceptedAt: Date.now(), driver: { nickname: "Roman", rating: { mean: null, count: 0 }, icon: null, vehicle: null } } as Partial<RideView>);
    const { store } = mount("en", r);
    fireEvent.click(screen.getByTestId("sheet-toggle"));
    expect(screen.getByTestId("ride-sheet")).toHaveAttribute("data-min", "1");
    setRide(store, { ...r, status: "arrived", arrivedAt: Date.now() });
    expect(screen.getByTestId("ride-sheet")).not.toHaveAttribute("data-min");
  });
});
