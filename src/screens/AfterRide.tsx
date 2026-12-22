// R4 Receipt (rider) and D4 Trip summary (driver): frozen fare next to actual totals (FR-052),
// Mark as paid / Collected flags (FR-053), one immutable 1–5 star rating each way (FR-060).
// 2.15 (FR-352): the same receipt opens from History (RideReceipt in the ride panel) — with its
// actions while the server still takes them (24 h after the end), read-only after.

import { Icon } from "../components/Icon";
import { useState } from "react";
import { TipBox } from "../components/Tip";
import { Money, Notice, Sheet, StarInput, fmtKm, fmtMin, useBusy } from "../components/ui";
import { PayMark } from "../components/PayMark";
import { SERVER } from "../core/defaults";
import { formatMoney } from "../core/fare";
import { hasFeature, type RideView } from "../core/types";
import { useI18n } from "../i18n";
import { useApp, useStore } from "../state/store";

/** 2.16 (FR-372): the rider may take "Mark as paid" back this long after pressing it. */
const PAID_UNDO_MS = 24 * 3600_000;

/** Mark as paid / Collected, the rating and the tip are taken this long after a completed ride (afterRide). */
export const afterRideOpen = (r: Pick<RideView, "status" | "endedAt">, now: number): boolean =>
  r.status === "completed" && now <= (r.endedAt ?? 0) + SERVER.afterRideWindowS * 1000;

export function AfterRide({ ride, onDone, onChange }: { ride: RideView; onDone: () => void; onChange?: (r: RideView) => void }) {
  const { t } = useI18n();
  const [r, setR] = useState(ride);
  const rider = r.role === "rider";
  return (
    <Sheet className="sheet-tall">
      <h2 data-testid="after-ride-title">{t(rider ? "receipt.title" : "summary.title")}</h2>
      <RideReceipt
        r={r}
        onChange={(next) => {
          setR(next);
          onChange?.(next); // 2.25: whoever holds the summary keeps what was done
        }}
        live
      />
      <button type="button" className="btn btn-primary btn-block" onClick={onDone} data-testid="after-ride-done">
        {t("common.done")}
      </button>
    </Sheet>
  );
}

/**
 * The receipt of a completed ride and what may still be done with it. `live`: the actions (Mark as
 * paid / Collected, rating, tip); else what was done, read-only.
 */
export function RideReceipt({ r, onChange, live }: { r: RideView; onChange: (r: RideView) => void; live: boolean }) {
  const { t, locale } = useI18n();
  const store = useStore();
  const api = store.api;
  const [stars, setStars] = useState(0);
  const [comment, setComment] = useState("");
  const [busy, run, error] = useBusy();
  const app = useApp();
  const rider = r.role === "rider";
  const flagged = rider ? r.paid : r.collected;
  // 2.16 (FR-372, feature paidUndo): within 24 h of pressing it the rider takes "paid" back — review
  // of 2.16: only while it can still be marked paid again (the after-ride window) and once per ride
  const now = store.serverNow();
  const undo =
    rider && r.paid && r.paidAt != null && now < r.paidAt + PAID_UNDO_MS && afterRideOpen(r, now) && !r.paidUndone && hasFeature(app.deployment, "paidUndo");

  const reload = async () => onChange(await api.getRide(r.id));

  return (
    <>
      <div className="receipt">
        {/* 2.18 (FR-395): Complete was never pressed — say how the ride ended */}
        {(r.cancelReason === "rider_ended" || r.cancelReason === "driver_silent") && (
          <p className="hint" data-testid="receipt-ended-how">
            {t(r.cancelReason === "rider_ended" ? (rider ? "receipt.endedByYou" : "receipt.endedByRider") : "receipt.endedBySystem")}
          </p>
        )}
        <div className="kv big">
          <span>{t("receipt.fare")}</span>
          <strong data-testid="receipt-fare">
            <Money amount={r.fare} currency={r.currency} />
          </strong>
        </div>
        <p className="muted small">
          {t("receipt.fixed")}
          {r.fareIsEstimate && ` · ${t("common.estimate")}`}
        </p>
        <div className="kv">
          <span>{t("receipt.distance")}</span>
          <span>
            {t("receipt.actual", { v: t("common.km", { n: fmtKm(r.actualKm) }) })} · {t("receipt.est", { v: t("common.km", { n: fmtKm(r.estKm) }) })}
          </span>
        </div>
        <div className="kv">
          <span>{t("receipt.duration")}</span>
          <span>
            {t("receipt.actual", { v: t("common.min", { n: fmtMin(r.actualMin) }) })} · {t("receipt.est", { v: t("common.min", { n: fmtMin(r.estMin) }) })}
          </span>
        </div>
        <div className="kv">
          <span>{t("receipt.from")}</span>
          <span>{r.pickup.label}</span>
        </div>
        <div className="kv">
          <span>{t("receipt.to")}</span>
          <span>{r.dropoff.label}</span>
        </div>
      </div>

      {live && rider && !r.paid && <p className="hint">{t("receipt.payHint")}</p>}
      {/* 2.16 (FR-369): still to pay, or the day a dobry Pancio settled it */}
      <PayMark pay={r.pay} />
      {flagged ? (
        <>
          <Notice kind="ok">
            <Icon name="check" className="ico-inline" /> {t(rider ? "receipt.paid" : "summary.collected")}
          </Notice>
          {undo && (
            <div className="stack">
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={busy}
                data-testid="unmark-paid"
                onClick={() => void run(async () => (await api.unmarkPaid(r.id), await reload()))}
              >
                {t("receipt.undoPaid")}
              </button>
              <small className="muted">{t("receipt.undoHint", { driver: r.driver?.nickname ?? "" })}</small>
            </div>
          )}
        </>
      ) : live ? (
        <button
          type="button"
          className="btn btn-secondary btn-block"
          disabled={busy}
          data-testid="mark-paid"
          onClick={() => void run(async () => (rider ? await api.markPaid(r.id) : await api.markCollected(r.id), await reload()))}
        >
          {t(rider ? "receipt.markPaid" : "summary.markCollected")}
        </button>
      ) : (
        <p className="muted small" data-testid="receipt-unpaid">
          {t(rider ? "ride.notPaid" : "ride.notCollected")}
        </p>
      )}

      {r.myRating !== null ? (
        live ? (
          <Notice kind="ok">{t("receipt.rated")}</Notice>
        ) : (
          <p className="muted small" data-testid="receipt-rated">
            {t("history.rated", { n: r.myRating })}
          </p>
        )
      ) : live ? (
        <div className="stack">
          <h3>{t(rider ? "receipt.rateDriver" : "receipt.rateRider")}</h3>
          <StarInput value={stars} onChange={setStars} disabled={busy} />
          <label className="field">
            <span>{t("receipt.comment")}</span>
            <input value={comment} maxLength={140} onChange={(e) => setComment(e.target.value)} />
          </label>
          <button
            type="button"
            className="btn btn-secondary btn-block"
            disabled={busy || stars < 1}
            data-testid="send-rating"
            onClick={() => void run(async () => (await api.rate(r.id, stars, comment), await reload()))}
          >
            {t("receipt.sendRating")}
          </button>
        </div>
      ) : (
        <p className="muted small">{t("ride.notRated")}</p>
      )}
      {/* 2.9 (FR-315): the rider may tip the driver, once, within 24 h; the driver sees it. */}
      {rider && r.driver && (r.tip != null || (live && store.serverNow() < (r.endedAt ?? 0) + 24 * 3600_000)) && (
        <TipBox currency={r.currency} max={500} suggested={[5, 10, 20]} tip={r.tip ?? null} onTip={async (n) => onChange(await api.tipRide(r.id, n))} />
      )}
      {rider && r.driver && r.tip == null && !live && <p className="muted small">{t("ride.noTip")}</p>}
      {!rider && r.tip != null && (
        <Notice kind="ok">
          <span data-testid="ride-tip">
            <Icon name="sparkles" className="ico-inline" /> {t("tip.received", { amount: formatMoney(r.tip, r.currency, locale) })}
          </span>
        </Notice>
      )}
      {!live && (
        <p className="muted small" data-testid="receipt-closed">
          {t("ride.windowClosed")}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
