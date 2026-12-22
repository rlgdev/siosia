// D3 Active trip (FR-023/024/025): route to pickup then dropoff, rider live pin, status buttons,
// Navigate hand-off, Cancel with reasons (No-show only 5 min after "I've arrived").
// 2.3 (FR-221): the chat with the rider (no notification reaches a driver during the trip, FR-222;
// the thread is still here).

import { BookedFor } from "../../components/BookedFor";
import { ChatButton } from "../../components/ChatSheet";
import { RideTimeBox, timeRideOf } from "../../components/RideTime";
import { Avatar } from "../../components/ProfileIcon";
import { useRef, useState } from "react";
import { Confirm, Money, RatingBadge, Sheet, fmtKm, fmtMin, mmss, useCountdown } from "../../components/ui";
import { haversineM } from "../../core/geo";
import { hasFeature, type DriverCancelReason, type RideView, type Timers } from "../../core/types";
import { errorMessage, useI18n } from "../../i18n";
import { navigationUrl } from "../../services/device";
import type { DriverRuntime, LiveRoute } from "../../state/runtime";
import { useApp, useStore } from "../../state/store";

interface Props {
  ride: RideView;
  rt: DriverRuntime;
  route: LiveRoute;
  timers: Timers;
  busy: boolean;
  error: string | null;
  onAdvance: (to: "arrived" | "in_progress" | "completed") => void;
  onCancel: (reason: DriverCancelReason) => void;
  /** 2.22 (FR-415): the sheet lowered to one line, so the whole map shows. */
  min?: boolean;
  onMin?: (min: boolean) => void;
}

const REASONS: DriverCancelReason[] = ["no_show", "wrong_pickup", "vehicle_problem", "other"];
const LATE_MINUTES = [5, 10, 15];

/** 2.26 (FR-424): "running late" in one tap; another tap replaces it. */
function RunningLate({ ride }: { ride: RideView }) {
  const { t } = useI18n();
  const store = useStore();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = ride.late?.min ?? null;
  const send = async (min: number) => {
    if (lock.current) return; // a second tap
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await store.api.runningLate(ride.id, min);
    } catch (e) {
      setError(errorMessage(t, e));
    }
    await store.refresh().catch(() => {});
    lock.current = false;
    setBusy(false);
  };
  return (
    <div className="running-late" data-testid="running-late">
      <div className="running-late-row" role="group" aria-label={t("late.ask")}>
        <span className="running-late-label">{t("late.ask")}</span>
        {LATE_MINUTES.map((n) => (
          <button
            key={n}
            type="button"
            className="btn btn-secondary btn-small"
            aria-label={t("late.button", { n })}
            aria-pressed={chosen === n}
            disabled={busy}
            onClick={() => void send(n)}
            data-testid={`late-${n}`}
          >
            {n === 15 ? t("late.minutes", { n }) : `+${n}`}
          </button>
        ))}
      </div>
      <p className="muted small" role="status" data-testid="late-known">
        {chosen === null ? "" : t("late.known", { name: ride.rider.nickname, n: chosen })}
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function DriverTrip({ ride, rt, route, timers, busy, error, onAdvance, onCancel, min, onMin }: Props) {
  const { t } = useI18n();
  const app = useApp();
  const [farWarn, setFarWarn] = useState<number | null>(null);
  const [reasons, setReasons] = useState(false);
  // A booked ride waits from the booked time, even if the driver came early.
  const noShowLeft = useCountdown(
    ride.status === "arrived" && ride.arrivedAt ? Math.max(ride.arrivedAt, ride.scheduledFor ?? 0) + timers.noShowS * 1000 : null
  );
  const s = ride.status;

  const target =
    s === "in_progress"
      ? ride.dropoff
      : rt.riderPos && haversineM(rt.riderPos, ride.pickup) > 100
        ? { ...rt.riderPos, label: ride.pickup.label }
        : ride.pickup;

  const arrive = () => {
    const d = rt.fix ? haversineM(rt.fix, ride.pickup) : 0;
    if (d > 300) setFarWarn(Math.round(d));
    else onAdvance("arrived");
  };

  const statusText = s === "accepted" ? t("trip.toPickup") : s === "arrived" ? t("trip.atPickup", { name: ride.rider.nickname }) : s === "in_progress" ? t("trip.toDropoff") : "";
  const routeText = route.km !== null && s !== "arrived" ? ` · ${t("common.km", { n: fmtKm(route.km) })} · ${t("common.min", { n: fmtMin(route.min) })}` : "";

  return (
    <Sheet
      min={min}
      onMin={onMin}
      live={onMin ? statusText : undefined}
      summary={
        <span className="grow">
          <strong>{statusText}</strong>
          {routeText}
        </span>
      }
    >
      {/* the status is read out by the sheet (outside its body) when it can be lowered */}
      <p className="status-line" role={onMin ? undefined : "status"} aria-live={onMin ? undefined : "polite"} data-testid="trip-status">
        {statusText}
        {routeText && <strong>{routeText}</strong>}
      </p>
      <div className="row spread">
        <p>
          <Avatar photo={ride.rider.photo} icon={ride.rider.icon} size="sm" paint={ride.rider.paint} /> <strong>{ride.rider.nickname}</strong> <RatingBadge rating={ride.rider.rating} /> ·{" "}
          <Money amount={ride.fare} currency={ride.currency} />
        </p>
        <ChatButton room={`ride:${ride.id}`} unread={ride.unread} small />
      </div>
      <p className="muted">{s === "in_progress" ? ride.dropoff.label : ride.pickup.label}</p>
      {ride.scheduledFor !== null && s !== "in_progress" && <BookedFor at={ride.scheduledFor} />}
      <RideTimeBox ride={timeRideOf(ride)} eta={s === "arrived" ? 0 : route.min} />
      {s === "accepted" && hasFeature(app.deployment, "runningLate") && <RunningLate key={ride.id} ride={ride} />}
      {(s === "accepted" || s === "arrived") && rt.riderStopped && <p className="hint">{t("trip.riderStopped")}</p>}
      {s === "in_progress" && <p className="muted small">{t("trip.distance", { km: fmtKm(rt.tripKm) })}</p>}
      {!rt.wakeOk && <p className="hint">{t("wake.body")}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}

      <div className="row">
        <a className="btn btn-secondary" href={navigationUrl(target)} target="_blank" rel="noreferrer" data-testid="navigate">
          {t("trip.navigate")}
        </a>
        {s === "accepted" && (
          <button type="button" className="btn btn-primary grow" disabled={busy} onClick={arrive} data-testid="arrived">
            {t("trip.arrived")}
          </button>
        )}
        {s === "arrived" && (
          <button type="button" className="btn btn-primary grow" disabled={busy} onClick={() => onAdvance("in_progress")} data-testid="start-trip">
            {t("trip.start")}
          </button>
        )}
        {s === "in_progress" && (
          <button type="button" className="btn btn-primary grow" disabled={busy} onClick={() => onAdvance("completed")} data-testid="complete-trip">
            {t("trip.complete")}
          </button>
        )}
      </div>
      {(s === "accepted" || s === "arrived") && (
        <button type="button" className="btn btn-link danger" disabled={busy} onClick={() => setReasons(true)} data-testid="driver-cancel">
          {t("trip.cancel")}
        </button>
      )}

      <Confirm
        open={farWarn !== null}
        message={t("trip.farWarn", { m: farWarn ?? 0 })}
        onCancel={() => setFarWarn(null)}
        onConfirm={() => {
          setFarWarn(null);
          onAdvance("arrived");
        }}
      />
      {reasons && (
        <div className="modal-backdrop" role="presentation" onClick={() => setReasons(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label={t("trip.reasonTitle")} onClick={(e) => e.stopPropagation()}>
            <h3>{t("trip.reasonTitle")}</h3>
            <div className="stack">
              {REASONS.map((r) => {
                const isNoShow = r === "no_show";
                const disabled = isNoShow && (s !== "arrived" || noShowLeft > 0);
                return (
                  <button
                    key={r}
                    type="button"
                    className="btn btn-secondary"
                    disabled={disabled || busy}
                    onClick={() => {
                      setReasons(false);
                      onCancel(r);
                    }}
                  >
                    {t(`reason.${r}`)}
                    {isNoShow && s === "arrived" && noShowLeft > 0 && <small> · {t("trip.noShowIn", { t: mmss(noShowLeft) })}</small>}
                  </button>
                );
              })}
              <button type="button" className="btn btn-link" onClick={() => setReasons(false)}>
                {t("common.close")}
              </button>
            </div>
          </div>
        </div>
      )}
    </Sheet>
  );
}
