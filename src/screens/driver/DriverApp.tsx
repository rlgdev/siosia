// Driver mode: D1 dashboard with the online switch, D2 offer overlay, D3 trip, D4 summary.
// 2.1 (FR-170): D1 names the car next to its icon; tapping the icon picks the car's colour.

import { AppHint, PushPrompt } from "../../components/AppInstall";
import { InfoTip } from "../../components/InfoTip";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { MapView, type MapMarker } from "../../components/MapView";
import { Money, Notice, Sheet, TopBar, useBusy } from "../../components/ui";
import type { DriverCancelReason, Earnings, LatLng, RideView } from "../../core/types";
import { ServerError } from "../../core/types";
import { useI18n, type Translate } from "../../i18n";
import { isIOS, readPref, writePref } from "../../services/device";
import { clearTripKm, useDriverRuntime, useLiveRoute } from "../../state/runtime";
import { useApp, useStore } from "../../state/store";
import { AfterRide } from "../AfterRide";
import { DriverTrip } from "./DriverTrip";
import { OfferCard } from "./OfferCard";
import { CarIconButton, MasterChip, ownCarIcon } from "../../components/ProfileIcon";
import { PLAIN_CAR } from "../../components/profileIcons";
import { VehicleSetup } from "./VehicleForm";
import { ScreenOnToggle } from "../../components/ScreenOn";

/** What the driver is told when their ride ended without them (null: nothing to say). */
export function driverEndedNotice(t: Translate, r: RideView): string | null {
  if (r.status !== "cancelled") return null;
  if (r.cancelledBy === "rider") return t("trip.riderCancelled");
  // Cancelling an appointment also ends its rides, even one already under way to the pickup.
  if (r.cancelReason === "appointment_cancelled") return t("trip.appointmentCancelled");
  if (r.cancelReason === "appointment_changed") return t("trip.appointmentChanged"); // 2.14
  return null;
}

/** 2.18 (FR-394): what the driver is told when a ride left them without a cancel (null: nothing to say). */
export function driverLostNotice(t: Translate, r: RideView): string | null {
  if (r.status === "completed" && r.cancelReason === "rider_ended") return t("trip.riderEnded");
  if (r.status === "completed" && r.cancelReason === "driver_silent") return t("trip.autoEnded");
  return null;
}

export function DriverApp() {
  const app = useApp();
  if (!app.vehicle) return <VehicleSetup />;
  return <DriverMain />;
}

function DriverMain() {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const api = store.api;
  const dep = app.deployment!;
  const cfg = app.cfg!;
  const my = app.my;
  const rt = useDriverRuntime();
  const ride = my?.ride && my.ride.role === "driver" ? my.ride : null;
  const offer = !ride ? my?.offer ?? null : null;
  const [busy, run, error, setError] = useBusy();
  const [watched, setWatched] = useState<string | null>(null);
  const [ended, setEnded] = useState<RideView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [earn, setEarn] = useState<Earnings | null>(null);
  const [dismissed, setDismissed] = useState<string[]>(() => readPref<string[]>(`dismissedSummaries.${app.uid}`, []));

  const rideId = ride?.id ?? null;
  useEffect(() => {
    if (rideId) {
      setWatched(rideId);
      setEnded(null);
      setNotice(null);
    } else setError(null); // a trip's error (a step the ride's end overtook) is not D1's
  }, [rideId, setError]);
  useEffect(() => {
    if (rideId || !watched) return;
    const id = watched;
    setWatched(null);
    api
      .getRide(id)
      .then((r) => {
        if (r.status === "completed" && r.role === "driver") {
          setEnded(r);
          const n = driverLostNotice(t, r);
          if (n) setNotice(n);
        } else {
          const n = driverEndedNotice(t, r);
          if (n) setNotice(n);
        }
      })
      .catch(() => {});
  }, [rideId, watched, api, t]);

  const pending = my?.pendingReceipt && my.pendingReceipt.role === "driver" && !dismissed.includes(my.pendingReceipt.id) ? my.pendingReceipt : null;
  // A summary restored after a reload stays until Done (rating removes it from pendingReceipt).
  useEffect(() => {
    if (!ride && !ended && pending) setEnded(pending);
  }, [ride, ended, pending]);
  const summary = !ride && ended?.status === "completed" ? ended : null;

  // 2.22 (FR-415): D1 and the trip sheet lower to one line so the whole map shows — for this screen
  // only: a trip, its next step or a summary comes back raised (what changed is seen), and so does a
  // notice or an error (it is in the body).
  const sheetKey = summary ? "" : ride ? `trip:${ride.id}:${ride.status}` : "d1";
  const [loweredFor, setLoweredFor] = useState("");
  const [keySeen, setKeySeen] = useState(sheetKey);
  if (keySeen !== sheetKey) {
    setKeySeen(sheetKey);
    if (loweredFor) setLoweredFor("");
  }
  const lowered = !!sheetKey && loweredFor === sheetKey && !error && !notice;
  const setLowered = (m: boolean) => setLoweredFor(m ? sheetKey : "");

  // 2.18 (RIDE-4, FR-398): a new offer no longer closes the open panels — the card is on the page
  // itself, over every panel (below), so a draft or a half-filled sheet under it is kept. Accepting it
  // closes them (decide): the trip it starts is the screen under them.

  // Today's earnings on D1 (FR-027), refreshed after each trip.
  useEffect(() => {
    void api.earnings().then(setEarn, () => {});
  }, [api, summary?.id, rideId]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(id);
  }, [toast]);

  // Offline and idle, nothing else refreshes my state: keep the booking counts current.
  useEffect(() => {
    if (rt.online) return;
    const id = setInterval(() => store.requestRefresh(0), 60_000);
    return () => clearInterval(id);
  }, [rt.online, store]);

  // Going online needs a location fix first (goOnline throws not_online when location is denied).
  // Going offline on D1 returns to S1 (FR-082).
  const toggleOnline = () =>
    run(async () => {
      if (!rt.online) return rt.goOnline();
      await rt.goOffline();
      store.home();
    });

  // "Show requests": bring back every pending request nearby, even ones declined or missed earlier.
  const showRequests = () =>
    run(async () => {
      try {
        const my = await rt.refreshOffers();
        if (my && !my.offer) setToast(t("driver.noPending"));
      } catch (e) {
        // The server already set us offline, or a ride was assigned: show that state instead.
        if (e instanceof ServerError && (e.code === "not_online" || e.code === "active_trip")) await store.refresh();
        else throw e;
      }
    });

  const decide = useCallback(
    (decision: "accept" | "decline" | "timeout") =>
      run(async () => {
        if (!offer) return;
        let accepted = false;
        try {
          await api.decideOffer(offer.id, decision);
          accepted = decision === "accept";
        } catch (e) {
          if (e instanceof ServerError && (e.code === "taken" || e.code === "offer_expired")) setToast(t(e.code === "taken" ? "offer.taken" : "offer.expired"));
          else throw e;
        } finally {
          await store.refresh();
        }
        // The trip is on Drive itself: a panel left open (History, a chat) would cover it.
        if (accepted && store.get().panel) store.closeAllPanels();
      }),
    [offer, api, store, run, t]
  );
  const onTimeout = useCallback(() => void decide("timeout"), [decide]);

  // 2.18: a Complete that lands after the rider's End ride or the system's end (illegal_transition)
  // is no error — the ride is over either way; the refresh shows its summary and the notice. Nor is a
  // step whose ride the refresh shows gone (the rider cancelled meanwhile): D1 shows that ride's notice,
  // never the trip's error (it is decided here, after the refresh, so nothing sets it again later).
  const advance = (to: "arrived" | "in_progress" | "completed") =>
    run(async () => {
      if (!ride) return;
      const id = ride.id;
      let failed: unknown = null;
      try {
        await api.advance(id, to, to === "completed" ? rt.tripKm : undefined);
        if (to === "completed") clearTripKm(id);
      } catch (e) {
        if (to === "completed" && e instanceof ServerError && e.code === "illegal_transition") clearTripKm(id);
        else failed = e;
      }
      await store.refresh();
      if (failed) {
        if (failed instanceof ServerError && store.get().my?.ride?.id !== id) return;
        throw failed;
      }
    });

  const cancel = (reason: DriverCancelReason) =>
    run(async () => {
      if (!ride) return;
      await api.cancelRide(ride.id, reason);
      await store.refresh();
    });

  const doneSummary = () => {
    if (!summary) return;
    const next = [...dismissed, summary.id].slice(-20);
    setDismissed(next);
    writePref(`dismissedSummaries.${app.uid}`, next);
    setEnded(null);
  };

  // Live route from my position to the current target.
  const target = ride ? (ride.status === "in_progress" ? ride.dropoff : ride.pickup) : null;
  const live = useLiveRoute(ride ? rt.fix : null, target);

  // ---------- map scene ----------
  const markers: MapMarker[] = [];
  let fitPoints: LatLng[] = [];
  let fitKey = "";
  const me = rt.fix;
  if (me) markers.push({ id: "me", kind: "car", pos: me, heading: me.heading, paint: app.vehicle?.paint });
  if (offer) {
    markers.push({ id: "pickup", kind: "pickup", pos: offer.pickup }, { id: "dropoff", kind: "dropoff", pos: offer.dropoff });
    fitPoints = [me, offer.pickup, offer.dropoff].filter(Boolean) as LatLng[];
    fitKey = `offer:${offer.id}`;
  } else if (ride) {
    if (ride.status !== "in_progress") {
      markers.push({ id: "pickup", kind: "pickup", pos: ride.pickup });
      if (rt.riderPos) markers.push({ id: "rider", kind: "rider", pos: rt.riderPos, title: t("trip.riderLive"), icon: ride.rider.icon });
    }
    markers.push({ id: "dropoff", kind: "dropoff", pos: ride.dropoff });
    fitPoints = [me, target].filter(Boolean) as LatLng[];
    fitKey = `trip:${ride.id}:${ride.status}:${me ? 1 : 0}`;
  } else {
    fitPoints = me ? [me] : [];
    fitKey = me ? "me" : "";
  }
  const accuracy = me && me.accuracy > 50 ? { pos: me, radius: me.accuracy } : null;

  let sheet;
  if (summary) sheet = <AfterRide key={summary.id} ride={summary} onDone={doneSummary} />;
  else if (ride)
    sheet = <DriverTrip ride={ride} rt={rt} route={live} timers={dep.timers} busy={busy} error={error} onAdvance={(to) => void advance(to)} onCancel={(r) => void cancel(r)} min={lowered} onMin={setLowered} />;
  else
    sheet = (
      <Sheet
        min={lowered}
        onMin={setLowered}
        summary={
          <>
            <span className={`dot ${rt.online ? "dot-on" : "dot-off"}`} aria-hidden="true" />
            <span className="grow" data-testid="d1-summary">
              <strong>{t(rt.online ? "driver.online" : "driver.offline")}</strong>
              {rt.online && rt.fix && rt.nearbyRequests !== null && rt.nearbyRequests > 0 && <> · {t("driver.pendingNearby", { n: rt.nearbyRequests })}</>}
            </span>
          </>
        }
      >
        {notice && (
          <Notice kind="warn">
            {notice}{" "}
            <button type="button" className="btn btn-link" onClick={() => setNotice(null)}>
              {t("common.close")}
            </button>
          </Notice>
        )}
        <AppHint />
        <PushPrompt />
        <MasterChip />
        <VehicleLine />
        <div className="online-row">
          <div>
            <span className={`dot ${rt.online ? "dot-on" : "dot-off"}`} aria-hidden="true" />
            <strong data-testid="driver-state">{t(rt.online ? "driver.online" : "driver.offline")}</strong>
            <InfoTip text={t(rt.online ? "driver.waiting" : "driver.offlineHint")} testId="driver-state" />
          </div>
          <button
            type="button"
            className={rt.online ? "btn btn-secondary" : "btn btn-primary"}
            disabled={busy}
            onClick={() => {
              setError(null);
              void toggleOnline();
            }}
            data-testid="toggle-online"
          >
            {t(rt.online ? "driver.goOffline" : "driver.goOnline")}
          </button>
        </div>
        {rt.autoOffline && !rt.online && <Notice kind="warn">{t("driver.autoOffline")}</Notice>}
        {/* 2.18 (RIDE-5, FR-397): standby still on while offline (a booked ride switched it on, or the
            app went quiet) — its notifications can be stopped without going online first. */}
        {!rt.online && !!my?.standby && !rt.resuming && (
          <div className="pending-row" data-testid="standby-row">
            <span className="muted small">{t("driver.standbyOn", { h: dep.standbyHours })}</span>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => void run(async () => rt.goOffline())}
              data-testid="stop-standby"
            >
              {t("driver.stopStandby")}
            </button>
          </div>
        )}
        {(rt.geoStatus === "denied" || (error && !rt.online && error === t("err.not_online"))) && <Notice kind="warn">{t("geo.driverNeeds")}</Notice>}
        {error && error !== t("err.not_online") && <p className="form-error" role="alert">{error}</p>}
        {rt.online && !rt.fix && <p className="hint">{t("geo.waiting")}</p>}
        {rt.online && !rt.wakeOk && (
          <Notice kind="warn">
            <strong>{t("wake.title")}</strong> {t("wake.body")}
            {isIOS() && ` ${t("wake.autoLock")}`}
          </Notice>
        )}
        {rt.online && (rt.wakeOk || (dep.standbyHours ?? 0) > 0) && (
          <p className="muted small with-info" data-testid="standby-info">
            {t("driver.onlineHints")}
            <InfoTip
              text={[rt.wakeOk ? t("driver.keepOpen") : null, (dep.standbyHours ?? 0) > 0 ? t("driver.standbyInfo", { h: dep.standbyHours }) : null].filter(Boolean).join(" ")}
              testId="online-hints"
            />
          </p>
        )}
        {rt.online && rt.fix && (
          <div className="pending-row">
            <span data-testid="pending-nearby" aria-live="polite">
              {rt.nearbyRequests === null
                ? t("driver.pendingChecking")
                : rt.nearbyRequests > 0
                  ? t("driver.pendingNearby", { n: rt.nearbyRequests })
                  : t("driver.noPending")}
            </span>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => void showRequests()}
              data-testid="show-requests"
            >
              {t("driver.showRequests")}
            </button>
          </div>
        )}
        <div className="pending-row" data-testid="bookings-row">
          <span>{t("book.driverRow", { open: my?.openBookings ?? 0, mine: my?.driverBookings ?? 0 })}</span>
          <button type="button" className="btn btn-secondary" onClick={() => store.openPanel("bookings")} data-testid="open-bookings">
            {t("book.browse")}
          </button>
        </div>
        {earn && (
          <div className="kv">
            <span>
              {t("driver.today")} · {t("driver.rides", { n: earn.todayCount })}
            </span>
            <strong data-testid="today-earnings">
              <Money amount={earn.todayTotal} currency={earn.currency} />
            </strong>
          </div>
        )}
        <button type="button" className="btn btn-link" onClick={() => store.openPanel("history")} data-testid="open-history">
          {t("profile.earnings")}
        </button>
      </Sheet>
    );

  return (
    <div className="screen">
      <TopBar title={t("home.drive")} right={<ScreenOnToggle />} onBack={() => store.home()} />
      <MapView
        endpoints={cfg.map}
        center={me ?? cfg.fallbackCenter}
        markers={markers}
        accuracy={accuracy}
        route={ride ? live.line : null}
        routeEstimate={live.estimate}
        fitKey={lowered && fitKey ? `${fitKey}:min` : fitKey}
        fitPoints={fitPoints}
        bottomInset={lowered ? 96 : 300}
        label={t("home.drive")}
      />
      {sheet}
      {/* 2.18 (RIDE-4, FR-398): the card lives over everything on screen — a panel opened while it is up
          (the bell, a chat) never covers it (the screen is its own layer, under every panel). */}
      {offer &&
        createPortal(
          <OfferCard
            offer={offer}
            queued={my?.queuedOffers ?? 0}
            offerS={dep.timers.offerS}
            from={me}
            busy={busy}
            onAccept={() => void decide("accept")}
            onDecline={() => void decide("decline")}
            onTimeout={onTimeout}
          />,
          document.body
        )}
      {toast && (
        <div className="toast" role="status" data-testid="toast">
          {toast}
        </div>
      )}
    </div>
  );
}

/**
 * "Red Porsche Taycan · WX 5555" with the car icon (FR-170). A master profile's own car icon is
 * already on the chip above, so the line then names the car only.
 */
export function VehicleLine() {
  const app = useApp();
  const v = app.vehicle;
  if (!v) return null;
  return (
    <div className="vehicle-line">
      {!ownCarIcon(app.profile) && <CarIconButton icon={PLAIN_CAR} size="sm" />}
      <span data-testid="vehicle-line">
        {v.colour} {v.make} {v.model} · {v.plate}
      </span>
    </div>
  );
}
