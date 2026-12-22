// R3 Active ride: driver, vehicle and plate (only now — FR-044), live car, ETA, status, cancel.
// 2.3 (FR-221): the chat with the driver, with the unread count.

import { BookedFor } from "../../components/BookedFor";
import { ChatButton } from "../../components/ChatSheet";
import { RideTimeBox, timeRideOf } from "../../components/RideTime";
import { timeText } from "../../components/when";
import { DriverIcon } from "../../components/ProfileIcon";
import { useEffect, useState } from "react";
import { Confirm, Money, RatingBadge, Sheet, fmtMin } from "../../components/ui";
import { haversineM } from "../../core/geo";
import { riderCanCancel, riderEndAt } from "../../core/lifecycle";
import { hasFeature, type RideView } from "../../core/types";
import { useI18n } from "../../i18n";
import { navigationUrl } from "../../services/device";
import type { LiveRoute, RiderRuntime } from "../../state/runtime";
import { useApp, useStore } from "../../state/store";

interface Props {
  ride: RideView;
  rt: RiderRuntime;
  route: LiveRoute;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  /** 2.18 (FR-395, feature riderEnd): End ride — Complete was never pressed. */
  onEnd?: () => void;
  /** 2.19 (FR-411): the sheet lowered to one line, so the whole map shows. */
  min?: boolean;
  onMin?: (min: boolean) => void;
}

export function RiderActive({ ride, rt, route, busy, error, onCancel, onEnd, min, onMin }: Props) {
  const { t, locale } = useI18n();
  const app = useApp();
  const store = useStore();
  const [confirm, setConfirm] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const d = ride.driver;
  const status = ride.status as "accepted" | "arrived" | "in_progress";
  const seenAgo = rt.driverSeenAt ? Math.round((now - rt.driverSeenAt) / 1000) : null;
  const stale = seenAgo !== null && seenAgo * 1000 > 10_000;
  // §12: the driver's app left the ride channel (iPhone locked, Maps in front, app closed): the ride
  // is still on and the car stays where it was last seen. Plain staleness stays neutral ("last
  // seen"): it may be this phone's own connection.
  const paused = rt.driverPresent === false;
  // §12: with sharing off the driver goes to the fixed pin, so tell a rider who walked away.
  const awayM = !rt.sharingOn && rt.fix && status !== "in_progress" ? Math.round(haversineM(rt.fix, ride.pickup)) : 0;
  // 2.18 (FR-395, RIDE-2): in progress for max(3 × estimate, 60 min) — the rider may end it (server clock).
  const endAt = riderEndAt(ride);
  const canEnd = !!onEnd && endAt !== null && hasFeature(app.deployment, "riderEnd") && store.serverNow() >= endAt;
  const statusText = status === "accepted" && ride.departedAt ? t("active.departed") : status === "accepted" && ride.scheduledFor !== null ? t("active.willDepart") : t(`active.${status}`);
  const eta = status !== "arrived" && route.min !== null && rt.driverPos && !stale ? t("active.eta", { min: fmtMin(route.min) }) : null;
  return (
    <Sheet
      min={min}
      onMin={onMin}
      live={onMin ? `${statusText}${eta ? ` · ${eta}` : ""}` : undefined}
      summary={
        <span className="grow" data-testid="ride-summary">
          <strong>{statusText}</strong>
          {eta && <> · {eta}</>}
          {d && (
            <>
              {" "}
              · {d.nickname}
              {d.vehicle ? ` · ${d.vehicle.plate}` : ""}
            </>
          )}
        </span>
      }
    >
      <p className="status-line" aria-hidden={onMin ? true : undefined} role={onMin ? undefined : "status"} aria-live={onMin ? undefined : "polite"} data-testid="ride-status">
        {statusText}
        {eta && <strong> · {eta}</strong>}
      </p>
      {/* 2.26 (FR-424): the driver said they are late; the agreed time stays */}
      {status === "accepted" && ride.late && (
        <p className="late-warn" role="status" data-testid="driver-late">
          {ride.late.eta === null || ride.late.eta <= store.serverNow()
            ? t("late.note", { name: d?.nickname ?? "", n: ride.late.min })
            : t("late.noteEta", { name: d?.nickname ?? "", n: ride.late.min, time: timeText(ride.late.eta, locale) })}
        </p>
      )}
      {rt.driverPresent === false && status === "in_progress" && <p className="hint">{t("active.reconnecting")}</p>}
      {paused && status !== "in_progress" && (
        <p className="hint" data-testid="driver-paused">
          {t(rt.driverPos ? "active.paused" : "active.pausedNoCar")}
        </p>
      )}
      {!rt.driverPos && rt.driverPresent !== false && <p className="hint">{t("active.waitingFix")}</p>}
      {stale && (
        <p className="hint" data-testid="driver-last-seen">
          {seenAgo! < 60 ? t("active.lastSeen", { s: seenAgo! }) : t("active.lastSeenMin", { m: Math.floor(seenAgo! / 60) })}
        </p>
      )}
      {awayM > 100 && <p className="hint">{t("active.awayFromPin", { m: awayM })}</p>}
      {ride.scheduledFor !== null && ride.status !== "in_progress" && <BookedFor at={ride.scheduledFor} />}
      {/* 2.25 (FR-420): an arrived car counts from now; else from the arrival shown */}
      <RideTimeBox ride={timeRideOf(ride)} eta={status === "arrived" ? 0 : rt.driverPos ? route.min : null} />
      {d && (
        <div className="driver-card" data-testid="driver-card">
          {/* The driver's icon or car in the car's paint (FR-170), else the initial. */}
          <DriverIcon
            driver={d}
            fallback={
              <div className="avatar" aria-hidden="true">
                {d.nickname.slice(0, 1).toUpperCase()}
              </div>
            }
          />
          <div className="grow">
            <strong>{d.nickname}</strong> <RatingBadge rating={d.rating} />
            {d.vehicle && (
              <p className="muted">
                {d.vehicle.colour} {d.vehicle.make} {d.vehicle.model} · {t("active.seats", { n: d.vehicle.seats })}
              </p>
            )}
          </div>
          {d.vehicle && (
            <span className="plate" data-testid="plate">
              {d.vehicle.plate}
            </span>
          )}
        </div>
      )}
      {d && <ChatButton room={`ride:${ride.id}`} unread={ride.unread} />}
      <div className="trip-line">
        <span>{ride.pickup.label}</span>
        <span aria-hidden="true">→</span>
        <span>{ride.dropoff.label}</span>
        <Money amount={ride.fare} currency={ride.currency} />
      </div>
      {(status === "accepted" || status === "arrived") && (
        <label className="switch-row">
          <input type="checkbox" checked={rt.sharingOn} onChange={(e) => rt.setSharingOn(e.target.checked)} />
          <span>
            {t("sharing.title")} · {t("sharing.rider")}
          </span>
        </label>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row">
        {(status === "accepted" || status === "arrived") && (
          <a className="btn btn-secondary" href={navigationUrl(ride.pickup, "walking")} target="_blank" rel="noreferrer">
            {t("active.walk")}
          </a>
        )}
        {riderCanCancel(ride.status) && (
          <button type="button" className="btn btn-danger-outline" disabled={busy} onClick={() => setConfirm(true)} data-testid="cancel-ride">
            {t("active.cancel")}
          </button>
        )}
      </div>
      {canEnd && (
        <div className="stack" data-testid="rider-end">
          <p className="hint">{t("active.endHint")}</p>
          <button type="button" className="btn btn-secondary btn-block" disabled={busy} onClick={() => setConfirmEnd(true)} data-testid="rider-end-ride">
            {t("active.endRide")}
          </button>
        </div>
      )}
      <Confirm
        open={confirmEnd}
        message={t("active.endConfirm")}
        confirmLabel={t("active.endRide")}
        onCancel={() => setConfirmEnd(false)}
        onConfirm={() => {
          setConfirmEnd(false);
          onEnd?.();
        }}
      />
      <Confirm
        open={confirm}
        danger
        message={t("active.cancelConfirm")}
        confirmLabel={t("active.cancel")}
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          onCancel();
        }}
      />
    </Sheet>
  );
}
