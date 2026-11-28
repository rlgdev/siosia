// 2.16 (FR-369, V111): an item's payment mark — "To pay" while something of it is still to pay
// between two sides, else "Settled 16 Nov" once a dobry Pancio settled it; nothing otherwise. On an
// appointment's Payment card and on a ride's receipt.

import type { ItemPay } from "../core/types";
import { useI18n } from "../i18n";
import { useApp } from "../state/store";
import { Icon } from "./Icon";

/** 2.16 (FR-369, V111): "To pay" or "Settled 16 Nov" on an appointment's Payment card and a ride's receipt. */
export function PayMark({ pay }: { pay: ItemPay | null | undefined }) {
  const { t, locale } = useI18n();
  const app = useApp();
  if (!pay) return null;
  const tz = app.deployment?.timezone ?? "Europe/Warsaw";
  const date = pay.settledAt !== null ? new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: tz }).format(pay.settledAt) : "";
  return (
    <p className={`pay-mark ${pay.due ? "due-out" : "due-in"}`} data-testid="pay-mark">
      <Icon name={pay.due ? "wallet" : "check"} className="ico-inline" /> {pay.due ? t("payment.toPay") : t("payment.settled", { date })}
    </p>
  );
}
