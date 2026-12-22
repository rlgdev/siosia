// 2.25 (FR-419, V156): what reaches the driver on any screen — the request card (D2, FR-022), over
// every screen and panel, and the word that a ride ended, or they were set offline, while they were
// elsewhere.
// Lives under DriverRuntimeProvider, once.

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ServerError } from "../core/types";
import { useI18n } from "../i18n";
import { driverEndedNotice, driverLostNotice } from "../screens/driver/DriverApp";
import { OfferCard } from "../screens/driver/OfferCard";
import { useDriverRt, useGoneRide } from "../state/driverRuntime";
import { shownOffer, type DriverRuntime } from "../state/runtime";
import { useApp, useStore } from "../state/store";
import { useBusy } from "./ui";

export function DriverLayer() {
  const rt = useDriverRt();
  return rt ? <Layer rt={rt} /> : null;
}

function Layer({ rt }: { rt: DriverRuntime }) {
  const { t } = useI18n();
  const app = useApp();
  const store = useStore();
  const api = store.api;
  const my = app.my;
  const ride = my?.ride && my.ride.role === "driver" ? my.ride : null;
  const offer = shownOffer(my, rt.online);
  const [busy, run, error, setError] = useBusy();
  const [toast, setToast] = useState<string | null>(null);
  const [lost, setLost] = useState<string | null>(null);
  const [watched, setWatched] = useState<string | null>(null);
  const [, setGone] = useGoneRide();
  // Where the driver cannot see D1's own notice.
  const away = app.screen !== "drive" || !!app.panel;

  // Another account (or none) starts with nothing left over.
  useEffect(() => () => setGone({ ended: null, notice: null }), [setGone]);

  const rideId = ride?.id ?? null;
  useEffect(() => {
    if (!rideId) return;
    setWatched(rideId);
    setLost(null);
    setGone({ ended: null, notice: null });
  }, [rideId, setGone]);
  useEffect(() => {
    if (rideId || !watched) return;
    const id = watched;
    setWatched(null);
    api
      .getRide(id)
      .then((r) => {
        const done = r.status === "completed" && r.role === "driver";
        const notice = done ? driverLostNotice(t, r) : driverEndedNotice(t, r);
        if (done) setGone({ ended: r });
        if (!notice) return;
        setGone({ notice });
        const s = store.get();
        if (s.screen !== "drive" || s.panel) setLost(notice);
      })
      .catch(() => {});
  }, [rideId, watched, api, store, t, setGone]);

  useEffect(() => {
    if (!away) setLost(null);
  }, [away]);
  useEffect(() => {
    if (!lost) return;
    const id = setTimeout(() => setLost(null), 10_000);
    return () => clearTimeout(id);
  }, [lost]);
  // Set offline while elsewhere: said once per drop (D1 has its own notice).
  const [toldOffline, setToldOffline] = useState(false);
  // Not under the lost-ride word: it waits for its turn, and its 10 s start then.
  const offline = away && !lost && rt.droppedForGood && !toldOffline;
  useEffect(() => {
    if (!rt.autoOffline) setToldOffline(false);
    else if (!away) setToldOffline(true);
  }, [rt.autoOffline, away]);
  useEffect(() => {
    if (!offline) return;
    const id = setTimeout(() => setToldOffline(true), 10_000);
    return () => clearTimeout(id);
  }, [offline]);
  useEffect(() => {
    if (!toast && !error) return;
    const id = setTimeout(() => {
      setToast(null);
      setError(null);
    }, 2500);
    return () => clearTimeout(id);
  }, [toast, error, setError]);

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
        // The trip is on Drive: open it, closing any panel (a no-op when the new ride already did).
        if (accepted) store.go("drive");
      }),
    [offer, api, store, run, t]
  );
  const onTimeout = useCallback(() => void decide("timeout"), [decide]);

  const word = toast ?? error;
  return (
    <>
      {/* 2.18 (RIDE-4, FR-398): the card lives over everything on screen — a panel opened while it is up
          (the bell, a chat) never covers it (the screen is its own layer, under every panel). */}
      {offer &&
        createPortal(
          <OfferCard
            offer={offer}
            queued={my?.queuedOffers ?? 0}
            offerS={app.deployment!.timers.offerS}
            from={rt.fix}
            busy={busy}
            onAccept={() => void decide("accept")}
            onDecline={() => void decide("decline")}
            onTimeout={onTimeout}
          />,
          document.body
        )}
      {word && (
        <div className="toast" role="status" data-testid="toast">
          {word}
        </div>
      )}
      {lost && away && (
        <div
          className="toast toast-wide"
          role="status"
          data-testid="lost-ride-toast"
          onClick={() => {
            setLost(null);
            store.go("drive");
          }}
        >
          {lost}
        </div>
      )}
      {offline && (
        <div
          className="toast toast-wide"
          role="status"
          data-testid="auto-offline-toast"
          onClick={() => {
            setToldOffline(true);
            store.go("drive");
          }}
        >
          {t("driver.autoOffline")}
        </div>
      )}
    </>
  );
}
