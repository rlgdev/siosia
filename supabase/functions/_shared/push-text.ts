// Notification texts (EN/PL) for every push kind. Shared by the Edge Function that sends Web Push
// (supabase/functions/push-dispatch), by the in-browser demo backend and by the app's Planned list
// (the appointment and ride status words — one source, NFR-16), so all of them say the same.
// 2.1: an open request has no provider; every text reads without one (V37).
// No imports: runs unchanged in Deno and in the browser.

export type PushKind =
  | "booking_new"
  | "booking_taken"
  | "booking_released"
  | "booking_cancelled"
  | "time_to_go"
  | "driver_coming"
  // 2.2: the car started moving towards the pickup (booked rides)
  | "driver_departed"
  | "driver_arrived"
  | "booking_open"
  | "request_new"
  // 2.0: appointments (siosia-spec-v2.0.md §8)
  | "appt_new"
  // 2.1: an open request, to every other member who could take it
  | "appt_open"
  | "appt_accepted"
  | "appt_declined"
  | "appt_cancelled"
  | "appt_expired"
  | "appt_reminder"
  | "appt_ride_added"
  | "appt_ride_taken"
  | "appt_ride_lost"
  | "appt_ride_failed"
  // 2.3: a chat message (tag per room; opens the chat)
  | "chat_message"
  // 2.5: a session update (tag per appointment; opens C3) and the client heading home
  | "session_update"
  | "client_coming"
  // 2.6: the family, contracts (open the Family panel), the cost summary (C3), the weekly report
  | "family_invite"
  | "family_joined"
  | "contract_proposed"
  | "contract_accepted"
  | "contract_declined"
  | "contract_ended"
  // 2.10 (FR-319): an active contract applied to past appointments (opens the Family panel; 2.16 FR-377:
  // that contract's card, listing what changed)
  | "contract_applied"
  // 2.16 (FR-375, PAY-7, FAM-2): a contract ended (or a proposal lapsed) because someone joined a
  // family or left one — reason "joined" (the client joined another family), "joined_you" (the
  // provider joined the recipient's family), "left" (the family the contract was with is gone)
  | "contract_closed"
  | "appt_summary"
  | "weekly_report"
  // 2.9 (FR-314, FR-315): a tip after an appointment (opens C3) and after a ride (opens History)
  | "appt_tip"
  | "ride_tip"
  // 2.11 (FR-322–324): a reminder to pay, a dobry Pancio, a comment on it (open the weekly report)
  | "pay_remind"
  | "pay_settled"
  | "pay_comment"
  // 2.16 (FR-372, PAY-5): the rider marked a ride paid / took it back (to the driver; open History)
  | "ride_paid"
  | "ride_unpaid"
  // 2.12.1: the operator asks a phone still without an account to sign in (opens ☰ → Account)
  | "sign_in"
  // 2.14 (FR-338): a change of an appointment proposed / accepted / declined (open C3), and a driver's
  // booking that moved with it (new time and/or pickup; dropped = it clashed and went back to the pool)
  | "appt_change_proposed"
  | "appt_change_accepted"
  | "appt_change_declined"
  // 2.18 (FR-403, CH-12): a proposal lapsed unanswered (to its proposer) or was withdrawn (to the other party)
  | "appt_change_lapsed"
  | "appt_change_withdrawn"
  // 2.18 (FR-409, APT-12): a series ride not booked — its passenger already has the most open bookings (opens C3)
  | "appt_ride_skipped"
  | "booking_moved"
  // 2.12.3 (FR-331): someone reacted to my chat message (opens the thread) or session update (C3);
  // a push only, never a bell entry (like chat_message)
  | "reaction"
  // 2.18 (FR-394, RIDE-1): a live ride cancelled (params.by: rider | driver | system, params.reason), back
  // to searching (the rider; reason driver_lost or the driver's own), expired (nobody took it), taken
  // away from a dropped driver (reason driver_lost | busy); 2.18 (FR-395, RIDE-2): a ride in progress
  // ended without the driver's Complete (by rider: the rider's End ride; by system: silent too long)
  | "ride_cancelled"
  | "ride_searching"
  | "ride_expired"
  | "ride_taken_away"
  | "ride_ended"
  // 2.25 (FR-420–422): a new pickup time asked (to the other side), accepted or declined (to the asker)
  | "ride_time_asked"
  | "ride_time_accepted"
  | "ride_time_declined"
  // 2.26 (FR-425): nobody answered an ask (to the asker)
  | "ride_time_unanswered"
  // 2.26 (FR-423): the appointment's other person, the passenger now arrives late, or on time again
  | "ride_late"
  // 2.26 (FR-424): the driver on the way says they run late (to the rider)
  | "driver_late";

/** Moments are ms or ISO timestamps (as Postgres sends them). */
type Moment = number | string | null;

/** An attached ride in a reminder: leg, status (pending | confirmed | done | failed), driver. */
export interface RideLine {
  leg?: string | null;
  status?: string | null;
  driver?: string | null;
}

export interface PushParams {
  /** Booked pickup time (rides) or the appointment start. */
  at?: Moment;
  pickup?: string | null;
  dropoff?: string | null;
  driver?: string | null;
  rider?: string | null;
  // 2.0: appointments
  serviceId?: string;
  /** The service's name in the recipient's language. */
  service?: string;
  end?: Moment;
  client?: string;
  provider?: string;
  place?: string;
  /** Reminder slot, minutes before the start. */
  lead?: number;
  role?: "client" | "provider";
  other?: string;
  /** confirmed | waiting (client of a request) | answer (provider of a request) | open (2.1: nobody took it yet). */
  status?: string;
  /** 2.1: an open request (no provider yet). */
  open?: boolean;
  /** 2.3: chat — the sender and the first words. */
  sender?: string;
  text?: string;
  /** The room, for the tag and the open URL. */
  room?: string;
  /** The message's id: push-dispatch drops a message the recipient read before it went out (C6). */
  messageId?: string;
  /** 2.17 (FR-386): a General message about an event — an appointment (service, at) or a ride (at). */
  aboutKind?: "appt" | "ride";
  /** 2.12.3: the emoji of a reaction (text / photo / room / messageId / updateId name what it is on). */
  emoji?: string;
  /** 2.3: the attached kids' names, for reminders and the accept text ("with Zosia and Kuba"). */
  kids?: string[];
  /** 2.5: a session update — the kid it is about (null = everyone), whether it carries a photo, its id. */
  kid?: string | null;
  photo?: boolean;
  updateId?: string;
  /** 2.5: heading home — the minutes away and the expected arrival. 2.6: the time a summary counts. */
  minutes?: number;
  etaAt?: Moment;
  /** 2.24 (FR-418): heading home changed the end ({end}); {time} = the moved ride home, only when one moved. */
  ended?: boolean;
  /** 2.6 (FR-271, FR-272): what an appointment cost, in this currency; the provider corrected the time. */
  total?: number;
  currency?: string;
  corrected?: boolean;
  /** 2.6 (FR-282): the weekly report — spent, earned and its Monday ("YYYY-MM-DD"). */
  spent?: number;
  earned?: number;
  week?: string;
  rides?: RideLine[];
  rule?: "weekly" | "biweekly";
  count?: number;
  /** 2.10: the first day ("YYYY-MM-DD") a contract was applied from. */
  since?: string;
  first?: Moment;
  last?: Moment;
  /** Series answers: how many occurrences were confirmed, and the declined dates. */
  accepted?: number;
  declined?: Moment[];
  who?: string;
  /** "All remaining": from this date, this many. 2.25: the pickup time before a new one (null = a ride for now). */
  from?: Moment;
  /** 2.25 (FR-420): the pickup time asked for, and whether the ride is still a booking in Planned. */
  to?: Moment;
  booked?: boolean;
  /** 2.26 (FR-425): this ride_time_asked is the reminder of one still unanswered. */
  again?: boolean;
  left?: number;
  leg?: string;
  /** Pickup time of an attached ride. */
  time?: Moment;
  repeat?: boolean;
  /** 2.14 (FR-338): a change — the start, end and place before it ({at}, {end}, {place} = after). */
  fromAt?: Moment;
  fromEnd?: Moment;
  fromPlace?: string | null;
  /** 2.14: change kind ("move" | "length"; 2.18: "not_held") and, for a driver, whether the booking was dropped. */
  change?: string;
  dropped?: boolean;
  /** 2.15 (FR-354): why a booking was cancelled — "rider", "appointment_cancelled", "appointment_changed" (none = neutral words). */
  reason?: string;
  /** 2.16 (FR-368, FR-371): settling up — the presser's public id (opens Settle up with that side), the
   *  period ("YYYY-MM-DD"), and what stays open after it (rest, how many, all of it from this week). */
  party?: string;
  periodFrom?: string;
  periodTo?: string;
  rest?: number;
  restCount?: number;
  restWeek?: boolean;
  /** 2.16 (FR-377): the contract a notification is about (contract_applied opens its card). */
  contract?: string;
  /** 2.16 (FR-375): contract_closed — the family joined (names), and whether it was only a proposal. */
  family?: string;
  proposal?: boolean;
  /** 2.18 (FR-394, FR-395): who ended a ride — "rider" | "driver" | "system". */
  by?: string;
}

export interface PushText {
  title: string;
  body: string;
  /** Same tag = the newer notification replaces the older one. */
  tag: string;
}

type Lang = "en" | "pl";

function toMs(at: Moment | undefined): number | null {
  if (at === null || at === undefined) return null;
  const ms = typeof at === "number" ? at : Date.parse(at);
  return Number.isFinite(ms) ? ms : null;
}

const loc = (l: Lang) => (l === "pl" ? "pl-PL" : "en-GB");

function format(ms: number | null, l: Lang, tz: string, opts: Intl.DateTimeFormatOptions): string {
  if (ms === null) return "";
  try {
    return new Intl.DateTimeFormat(loc(l), { ...opts, timeZone: tz }).format(ms);
  } catch {
    return new Intl.DateTimeFormat(loc(l), { ...opts, timeZone: "UTC" }).format(ms);
  }
}

function fmt(ms: number | null, lang: Lang, tz: string, withDay: boolean): string {
  return format(
    ms,
    lang,
    tz,
    withDay ? { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" }
  );
}

const dayMonth = (ms: number | null, l: Lang, tz: string) => format(ms, l, tz, { day: "numeric", month: "short" });

/** "Wed 22 Oct, 14:00–17:00" */
export function rangeText(at: Moment | undefined, end: Moment | undefined, lang: string, tz: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  const a = toMs(at);
  const e = toMs(end);
  if (a === null) return "";
  return `${fmt(a, l, tz, true)}${e === null ? "" : `–${fmt(e, l, tz, false)}`}`;
}

// Polish "co <weekday>" takes the accusative; "co drugi / drugą" follows the weekday's gender.
const PL_EVERY = ["niedzielę", "poniedziałek", "wtorek", "środę", "czwartek", "piątek", "sobotę"];
const PL_FEMININE = [true, false, false, true, false, false, true];

function weekdayIndex(ms: number, tz: string): number {
  const d = format(ms, "en", tz, { weekday: "short" });
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(d);
}

/** "every Tue 16:00–17:00, 28 Oct – 16 Dec (8×)" / "co wtorek 16:00–17:00, 28 paź – 16 gru (8×)" */
export function seriesText(p: PushParams, lang: string, tz: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  const first = toMs(p.first ?? p.at);
  const last = toMs(p.last);
  const at = toMs(p.at);
  const end = toMs(p.end);
  if (first === null) return "";
  const minutes = at !== null && end !== null ? end - at : 0;
  const time = `${fmt(first, l, tz, false)}–${fmt(first + minutes, l, tz, false)}`;
  const wd = weekdayIndex(first, tz);
  const biweekly = p.rule === "biweekly";
  const every =
    l === "pl"
      ? `co ${biweekly ? (PL_FEMININE[wd] ? "drugą " : "drugi ") : ""}${PL_EVERY[wd] ?? ""}`
      : `every ${biweekly ? "other " : ""}${format(first, "en", tz, { weekday: "short" })}`;
  const span = last !== null ? `, ${dayMonth(first, l, tz)} – ${dayMonth(last, l, tz)}` : "";
  return `${every} ${time}${span}${p.count ? ` (${p.count}×)` : ""}`;
}

const LEG: Record<Lang, Record<string, string>> = {
  en: { there: "there", back: "back" },
  pl: { there: "tam", back: "powrotny" }
};

/** "Tomorrow" / "In 2 hours" / "In 3 h" / "In 30 min" from a reminder slot. */
export function leadText(slot: number | undefined, lang: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  if (slot === 1440) return l === "pl" ? "Jutro" : "Tomorrow";
  if (slot === 120) return l === "pl" ? "Za 2 godziny" : "In 2 hours";
  if (slot !== undefined && slot < 60) return l === "pl" ? `Za ${slot} min` : `In ${slot} min`;
  const h = Math.round(((slot ?? 0) / 60) * 10) / 10;
  return l === "pl" ? `Za ${h} godz.` : `In ${h} h`;
}

/** The appointment status words of reminders and Planned (§8, V8). "open" (2.1): a request nobody
 *  took yet; a client still waiting without a provider (an open request) reads the same (V37). */
export function apptStatusText(status: string | undefined, provider: string | null | undefined, lang: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  if (status === "confirmed") return l === "pl" ? "Potwierdzone" : "Confirmed";
  if (status === "open" || (status === "waiting" && !provider)) return l === "pl" ? "Czeka, aż ktoś się podejmie" : "Waiting for someone to take it";
  if (status === "waiting") return l === "pl" ? `Czeka na odpowiedź: ${provider}` : `Waiting for an answer from ${provider}`;
  if (status === "answer") return l === "pl" ? "Odpowiedz, proszę" : "Please answer";
  return "";
}

/** One attached ride in the words of reminders and Planned: "Ride there: Roman ✓". */
export function rideLineText(r: RideLine, lang: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  const leg = LEG[l][r.leg ?? "there"] ?? r.leg ?? "";
  const head = l === "pl" ? `Przejazd ${leg}` : `Ride ${leg}`;
  switch (r.status) {
    case "confirmed":
      return `${head}: ${r.driver ?? ""} ✓`;
    case "pending":
      return `${head}: ${l === "pl" ? "jeszcze bez kierowcy" : "no driver yet"}`;
    case "done":
      return `${head}: ${l === "pl" ? "odbył się" : "done"}`;
    default:
      return `${head}: ${l === "pl" ? "nie znaleziono kierowcy" : "no driver found"}`;
  }
}

const TEXTS: Record<Lang, Record<PushKind, [string, string]>> = {
  en: {
    booking_new: ["New booking {when}", "{pickup} → {dropoff}. Take it in Siosia → Booked rides."],
    booking_taken: ["{driver} will drive you", "Your ride {when} has a driver."],
    booking_released: ["Your booking needs a new driver", "{when}: we offer it to other drivers again."],
    booking_cancelled: ["Booking cancelled", "{when} from {pickup} was cancelled."],
    time_to_go: ["Time to go", "Pickup {time}: {rider} at {pickup}. Open Siosia."],
    driver_coming: ["{driver} is on the way", "Your driver is heading to the pickup."],
    driver_departed: ["{driver} has set off", "The car is moving towards your pickup — see it on the map."],
    driver_arrived: ["{driver} is here", "Your driver has arrived at the pickup."],
    booking_open: ["Looking for a driver", "Your booking {when} is now offered to drivers nearby."],
    request_new: ["New ride request", "Pickup: {pickup}. Open Siosia to take it."],
    appt_new: ["New request: {service} {when}", "{client} asks for {service}, {range}{kids}. Answer in Siosia → Planned."],
    appt_open: ["Can you help? {service}", "{client} asks: {service} {range}{atplace}. Open Siosia to take it."],
    appt_accepted: ["{provider} accepted", "{service} {range} is confirmed{kids}.{clashes}"],
    appt_declined: ["{provider} can't make it", "{service} {range} was declined."],
    appt_cancelled: ["{service} {when} cancelled", "Cancelled by {who}: {service} {range}.{remaining}"],
    appt_expired: ["No answer from {provider}", "{service} {range} got no answer and expired."],
    appt_reminder: ["{lead}: {service} {range}", "{withplace}{kids}. {status}.{rides}"],
    appt_ride_added: ["{who} added a ride", "{service} {when}: ride {leg}{attime}, looking for a driver."],
    appt_ride_taken: ["Ride confirmed: {driver}", "{service} {when}: the ride {leg} has a driver."],
    appt_ride_lost: ["Ride needs a driver", "{service} {when}: the ride {leg} has no driver again."],
    appt_ride_failed: ["No driver found", "{service} {when}: the ride {leg} didn't happen."],
    // 2.3 (FR-222): the sender's own words; the tag is the room, so a newer message replaces the older.
    // 2.17 (FR-386): a General message about an event names it after the sender ("Roman · Childcare 3 Nov").
    chat_message: ["{sender}{topic}", "{text}"],
    // 2.5 (FR-232, FR-241): a session update names the kid it is about (else the service); the
    // heading-home notice says how far away the client is.
    session_update: ["{sender}{about}", "{update}"],
    client_coming: ["{client} is heading home", "About {minutes} min — around {eta}."],
    family_invite: ["{sender} invites you to their family", "Share kids and appointments. Open Siosia to join."],
    family_joined: ["{sender} joined your family", "You now see each other's kids and appointments."],
    contract_proposed: ["{sender} proposes a contract", "Rates per hour: accept or decline in Siosia."],
    contract_accepted: ["{sender} accepted the contract", "The rates apply to new requests."],
    contract_declined: ["{sender} declined the contract", "Nothing changes; you can propose other rates."],
    contract_ended: ["{sender} ended the contract", "New requests follow the price list again."],
    contract_applied: ["{sender} applied the contract to past appointments", "Since {since}: {count} now at the contract's rates."],
    contract_closed: ["Your contract with {sender} ended", "New requests follow the price list again."],
    appt_summary: ["Summary: {service} {when}", "{duration} · {total}{corrected}"],
    weekly_report: ["Your week in Siosia", "Last week: spent {spent} · earned {earned}."],
    appt_tip: ["{sender} left you a tip: {total}", "For {service} {when}. Thank you!"],
    pay_remind: ["{sender} asks you to settle up", "{total} to pay since {since}. Once paid, tap “dobry Pancio” on the weekly report."],
    pay_settled: ["{sender}: dobry Pancio!", "{settled} Tap to add a comment."],
    pay_comment: ["{sender} answered your dobry Pancio", "{text}"],
    ride_paid: ["{sender} marked the ride paid", "{total} for the ride from {pickup}. Not received? Ask them in the ride's chat."],
    ride_unpaid: ["{sender} took back “paid”", "The ride from {pickup} ({total}) is to pay again."],
    sign_in: ["Keep your Siosia account", "Tap to sign in. Your profile and history then stay with you on every phone."],
    ride_tip: ["{sender} left you a tip: {total}", "For the ride from {pickup}. Thank you!"],
    // 2.14 (FR-338): {newrange} / {fromrange} are the new and the old date (a move) or length (a
    // length change); {note} is the proposer's own words, quoted.
    appt_change_proposed: ["Change proposed: {service}", "{who} proposes {newrange}{newplace} instead of {fromrange}.{note}"],
    appt_change_accepted: ["{who} accepted the change", "{service} is now {newrange}{newplace}."],
    appt_change_declined: ["{who} declined the change", "{service} stays {fromrange}."],
    // 2.18 (FR-403): to the proposer / to the party who was asked
    appt_change_lapsed: ["Your proposal lapsed", "Nobody answered your proposal ({newrange}{newplace}) in time. {service} stays {fromrange}."],
    appt_change_withdrawn: ["{who} withdrew the change", "{service} stays {fromrange}."],
    // 2.18 (FR-409): {count} = the most open bookings one may have
    appt_ride_skipped: ["Ride not booked: {service} {when}", "You already have {count} bookings open, so your ride {leg}{attime} was not booked. Cancel one you no longer need — Siosia tries again tomorrow."],
    booking_moved: ["Booking moved", "From {pickup}: now {when}{was}."],
    // 2.12.3 (FR-331): the reaction, then what it is on (the message's or the update's words, 📷 a photo).
    reaction: ["{sender} reacted {emoji}", "{item}"],
    // 2.18 (FR-394): the neutral words; who and why come from RIDE_TEXTS below.
    ride_cancelled: ["Ride cancelled", "The ride from {pickup}{bookedfor} was cancelled."],
    ride_searching: ["Looking for another driver", "{driverwho} can't take your ride from {pickup}, so we offer it to other drivers. The fare stays."],
    ride_expired: ["No driver found", "Nobody took your ride from {pickup}{bookedfor}. Ask again if you still need it."],
    ride_taken_away: ["Ride no longer yours", "The ride from {pickup} went to other drivers."],
    ride_ended: ["Ride ended", "The trip to {dropoff} is marked done. See the receipt."],
    // 2.25 (FR-420, FR-421): the earlier / no-old-time words come from TIME_TEXTS below.
    ride_time_asked: ["{who} asks for a later pickup", "{oldwhen} → {newtime}, from {pickup}. Accept or decline."],
    ride_time_accepted: ["{who} accepted the new pickup time", "Pickup at {pickup} is now {newwhen}."],
    ride_time_declined: ["{who} declined the new pickup time", "Pickup at {pickup} stays {oldwhen}."],
    // 2.26 (FR-423–425)
    ride_time_unanswered: ["No answer from {who}", "The pickup stays {oldwhen}."],
    ride_late: ["{who} will be about {minutes} min late", "{service} {when}: expected about {eta}."],
    driver_late: ["{driver} is running late", "About {minutes} min late — expect pickup around {eta}."]
  },
  pl: {
    booking_new: ["Nowa rezerwacja {when}", "{pickup} → {dropoff}. Weź ją w Siosi → Rezerwacje."],
    booking_taken: ["{driver} Cię zawiezie", "Twój kurs {when} ma kierowcę."],
    booking_released: ["Rezerwacja szuka nowego kierowcy", "{when}: proponujemy ją ponownie innym kierowcom."],
    booking_cancelled: ["Rezerwacja anulowana", "{when} z {pickup} — rezerwacja anulowana."],
    time_to_go: ["Czas jechać", "Odbiór {time}: {rider}, {pickup}. Otwórz Siosię."],
    driver_coming: ["{driver} jest w drodze", "Kierowca jedzie do miejsca odbioru."],
    driver_departed: ["{driver} ruszył(a)", "Auto jedzie do Twojego miejsca odbioru — zobacz je na mapie."],
    driver_arrived: ["{driver} czeka", "Kierowca jest na miejscu odbioru."],
    booking_open: ["Szukamy kierowcy", "Twoja rezerwacja {when} trafiła do kierowców w pobliżu."],
    request_new: ["Nowe zamówienie", "Odbiór: {pickup}. Otwórz Siosię, aby je przyjąć."],
    appt_new: ["Nowa prośba: {service} {when}", "{client} prosi o: {service}, {range}{kids}. Odpowiedz w Siosi → Zaplanowane."],
    appt_open: ["Możesz pomóc? {service}", "{client} prosi o pomoc: {service} {range}{atplace}. Otwórz Siosię, aby się tego podjąć."],
    appt_accepted: ["{provider} potwierdza", "{service} {range} — potwierdzone{kids}.{clashes}"],
    appt_declined: ["{provider} nie może", "{service} {range} — odrzucone."],
    appt_cancelled: ["{service} {when} odwołane", "Odwołane przez: {who}. {service} {range}.{remaining}"],
    appt_expired: ["Brak odpowiedzi od {provider}", "{service} {range} — bez odpowiedzi, prośba wygasła."],
    appt_reminder: ["{lead}: {service} {range}", "{withplace}{kids}. {status}.{rides}"],
    appt_ride_added: ["{who} dodaje przejazd", "{service} {when}: przejazd {leg}{attime}, szukamy kierowcy."],
    appt_ride_taken: ["Przejazd potwierdzony: {driver}", "{service} {when}: przejazd {leg} ma kierowcę."],
    appt_ride_lost: ["Przejazd szuka kierowcy", "{service} {when}: przejazd {leg} znów bez kierowcy."],
    appt_ride_failed: ["Nie znaleziono kierowcy", "{service} {when}: przejazd {leg} nie doszedł do skutku."],
    chat_message: ["{sender}{topic}", "{text}"],
    session_update: ["{sender}{about}", "{update}"],
    client_coming: ["{client} wraca do domu", "Za około {minutes} min — na miejscu ok. {eta}."],
    family_invite: ["{sender} zaprasza Cię do rodziny", "Wspólne dzieci i terminy. Otwórz Siosię, aby dołączyć."],
    family_joined: ["{sender} dołącza do Twojej rodziny", "Widzicie teraz nawzajem swoje dzieci i terminy."],
    contract_proposed: ["{sender} proponuje umowę", "Stawki za godzinę: zaakceptuj lub odrzuć w Siosi."],
    contract_accepted: ["{sender} akceptuje umowę", "Stawki obowiązują dla nowych próśb."],
    contract_declined: ["{sender} odrzuca umowę", "Nic się nie zmienia; możesz zaproponować inne stawki."],
    contract_ended: ["{sender} kończy umowę", "Nowe prośby znów według cennika."],
    contract_applied: ["{sender} stosuje umowę do minionych terminów", "Od {since}: {count} — teraz według stawek z umowy."],
    contract_closed: ["Umowa z {sender} wygasła", "Nowe prośby znów według cennika."],
    appt_summary: ["Podsumowanie: {service} {when}", "{duration} · {total}{corrected}"],
    weekly_report: ["Twój tydzień w Siosi", "Ostatni tydzień: wydane {spent} · zarobione {earned}."],
    appt_tip: ["{sender} zostawia Ci napiwek: {total}", "Za {service} {when}. Dziękujemy!"],
    pay_remind: ["{sender} prosi o rozliczenie", "Do zapłaty {total} od {since}. Po zapłacie stuknij „dobry Pancio” w raporcie tygodnia."],
    pay_settled: ["{sender}: dobry Pancio!", "{settled} Stuknij, aby dodać komentarz."],
    pay_comment: ["{sender} odpowiada na dobry Pancio", "{text}"],
    ride_paid: ["{sender} oznacza kurs jako zapłacony", "{total} za kurs z {pickup}. Nie dotarło? Zapytaj na czacie kursu."],
    ride_unpaid: ["{sender} cofa „zapłacone”", "Kurs z {pickup} ({total}) znów jest do zapłaty."],
    sign_in: ["Zachowaj swoje konto w Siosi", "Stuknij, aby się zalogować. Profil i historia zostaną z Tobą na każdym telefonie."],
    ride_tip: ["{sender} zostawia Ci napiwek: {total}", "Za kurs z {pickup}. Dziękujemy!"],
    appt_change_proposed: ["Propozycja zmiany: {service}", "{who} proponuje {newrange}{newplace} zamiast {fromrange}.{note}"],
    appt_change_accepted: ["{who} przyjmuje zmianę", "{service} jest teraz {newrange}{newplace}."],
    appt_change_declined: ["{who} odrzuca zmianę", "{service} bez zmian: {fromrange}."],
    appt_change_lapsed: ["Twoja propozycja wygasła", "Nikt nie odpowiedział w porę na Twoją propozycję ({newrange}{newplace}). {service} bez zmian: {fromrange}."],
    appt_change_withdrawn: ["{who} wycofuje zmianę", "{service} bez zmian: {fromrange}."],
    appt_ride_skipped: ["Przejazd niezarezerwowany: {service} {when}", "Masz już {count} otwartych rezerwacji, więc przejazd {leg}{attime} nie został zarezerwowany. Anuluj niepotrzebną — Siosia spróbuje ponownie jutro."],
    booking_moved: ["Rezerwacja przesunięta", "Z {pickup}: teraz {when}{was}."],
    reaction: ["{sender} reaguje {emoji}", "{item}"],
    ride_cancelled: ["Kurs anulowany", "Kurs z {pickup}{bookedfor} został anulowany."],
    ride_searching: ["Szukamy innego kierowcy", "{driverwho} nie może wziąć Twojego kursu z {pickup}, więc proponujemy go innym kierowcom. Cena bez zmian."],
    ride_expired: ["Nie znaleziono kierowcy", "Nikt nie wziął Twojego kursu z {pickup}{bookedfor}. Zamów ponownie, jeśli nadal go potrzebujesz."],
    ride_taken_away: ["Kurs nie jest już Twój", "Kurs z {pickup} trafił do innych kierowców."],
    ride_ended: ["Kurs zakończony", "Przejazd do {dropoff} jest oznaczony jako zakończony. Zobacz rachunek."],
    ride_time_asked: ["{who} prosi o późniejszy odbiór", "{oldwhen} → {newtime}, z {pickup}. Zaakceptuj lub odrzuć."],
    ride_time_accepted: ["{who} akceptuje nową godzinę odbioru", "Odbiór z {pickup} teraz: {newwhen}."],
    ride_time_declined: ["{who} odrzuca nową godzinę odbioru", "Odbiór z {pickup} bez zmian: {oldwhen}."],
    ride_time_unanswered: ["Brak odpowiedzi: {who}", "Odbiór bez zmian: {oldwhen}."],
    ride_late: ["{who} spóźni się ok. {minutes} min", "{service} {when}: na miejscu ok. {eta}."],
    driver_late: ["{driver} się spóźni", "Spóźnienie ok. {minutes} min — odbiór ok. {eta}."]
  }
};

/**
 * 2.18 (FR-394, FR-395, RIDE-1, RIDE-2): a ride's news by who or why — `<kind>.<by|reason>`; a key
 * not here falls back to the kind's neutral words above.
 */
const RIDE_TEXTS: Record<Lang, Record<string, [string, string]>> = {
  en: {
    "ride_cancelled.rider": ["{rider} cancelled the ride", "Pickup at {pickup}{bookedfor} is off — no need to go there."],
    "ride_cancelled.no_show": ["{driver} ended the ride", "Your driver waited at {pickup} and marked that you did not come."],
    "ride_cancelled.expired": ["Booking cancelled", "{when} from {pickup}: the rider was still on another ride, so it lapsed."],
    // 2.18 (FR-402, FR-408): an accepted change of its appointment cancelled the passenger's ride
    "ride_cancelled.appointment_changed": ["Ride cancelled", "The appointment changed and left too little time for your ride from {pickup}{bookedfor}, so it was cancelled. Book it again if you still need it."],
    "ride_cancelled.same_place": ["Ride cancelled", "After the change your ride from {pickup}{bookedfor} would start and end in the same place, so it was cancelled."],
    "ride_searching.driver_lost": ["Looking for another driver", "No sign of {driver} for 15 minutes, so we offer your ride from {pickup} to other drivers. The fare stays."],
    "ride_taken_away.driver_lost": ["Ride no longer yours", "No sign of you for 15 minutes, so {rider}'s ride from {pickup} went to other drivers."],
    "ride_taken_away.busy": ["Booking no longer yours", "{when} from {pickup}: you were still on another ride, so it went to other drivers."],
    "ride_ended.rider": ["{rider} ended the ride", "The trip to {dropoff} is marked done — “Complete trip” was never pressed. The fare stays as agreed."],
    "ride_ended.system": ["Ride ended by itself", "No sign of the driver's phone for a long time, so the trip to {dropoff} is marked done. See the receipt."],
    // to the driver (reason driver_silent): their own phone
    "ride_ended.driver_silent": ["Ride ended by itself", "No sign of your phone for a long time, so the trip to {dropoff} is marked done. See the receipt."],
    // a booking that lapsed because its rider was still on another ride (a driver may have held it)
    "ride_expired.busy": ["Booking lapsed", "{when} from {pickup}: you were still on another ride, so the booking lapsed. Book again if you still need it."]
  },
  pl: {
    "ride_cancelled.rider": ["{rider} anuluje kurs", "Odbiór z {pickup}{bookedfor} odwołany — nie musisz tam jechać."],
    "ride_cancelled.no_show": ["{driver} kończy kurs", "Kierowca czekał w miejscu odbioru ({pickup}) i zaznaczył, że nie przyszedłeś/aś."],
    "ride_cancelled.expired": ["Rezerwacja anulowana", "{when} z {pickup}: pasażer był jeszcze w innym kursie, więc rezerwacja wygasła."],
    "ride_cancelled.appointment_changed": ["Kurs anulowany", "Termin zmieniono i zostało za mało czasu na Twój kurs z {pickup}{bookedfor}, więc został anulowany. Zamów go ponownie, jeśli nadal jest potrzebny."],
    "ride_cancelled.same_place": ["Kurs anulowany", "Po zmianie Twój kurs z {pickup}{bookedfor} zaczynałby się i kończył w tym samym miejscu, więc został anulowany."],
    "ride_searching.driver_lost": ["Szukamy innego kierowcy", "{driver} od 15 minut nie daje znaku, więc proponujemy Twój kurs z {pickup} innym kierowcom. Cena bez zmian."],
    "ride_taken_away.driver_lost": ["Kurs nie jest już Twój", "Od 15 minut brak znaku od Ciebie, więc kurs z {pickup} (pasażer: {rider}) trafił do innych kierowców."],
    "ride_taken_away.busy": ["Rezerwacja nie jest już Twoja", "{when} z {pickup}: byłeś/aś jeszcze w innym kursie, więc trafiła do innych kierowców."],
    "ride_ended.rider": ["{rider} kończy kurs", "Przejazd do {dropoff} oznaczony jako zakończony — nikt nie nacisnął „Zakończ kurs”. Cena bez zmian."],
    "ride_ended.system": ["Kurs zakończył się sam", "Telefon kierowcy długo nie dawał znaku, więc przejazd do {dropoff} oznaczono jako zakończony. Zobacz rachunek."],
    "ride_ended.driver_silent": ["Kurs zakończył się sam", "Twój telefon długo nie dawał znaku, więc przejazd do {dropoff} oznaczono jako zakończony. Zobacz rachunek."],
    "ride_expired.busy": ["Rezerwacja wygasła", "{when} z {pickup}: byłeś/aś jeszcze w innym kursie, więc rezerwacja wygasła. Zarezerwuj ponownie, jeśli nadal jej potrzebujesz."]
  }
};

/** 2.18: the ride kinds whose words depend on who or why (RIDE_TEXTS), tagged `ride:<id>` so the newest news of a ride replaces the older. */
const RIDE_NEWS: readonly PushKind[] = ["ride_cancelled", "ride_searching", "ride_expired", "ride_taken_away", "ride_ended"];

/**
 * 2.18 (OPS-2, V133): how long a queued notification is still worth sending — after an outage an
 * hour-old "your driver is here" says nothing true. push-dispatch drops an older row (dropped =
 * too_old) instead of sending it; siosia_push_max_age is the SQL twin (the claim drops them first).
 * Minutes.
 */
export function pushMaxAgeMin(kind: PushKind | string): number {
  switch (kind) {
    case "driver_arrived":
    case "driver_departed":
    case "driver_coming":
    case "client_coming":
    case "driver_late":
      return 10;
    case "request_new":
    case "booking_open":
    case "time_to_go":
    case "ride_searching":
    case "ride_taken_away":
      return 15;
    case "ride_cancelled":
    case "ride_expired":
    case "ride_time_asked":
    case "ride_time_accepted":
    case "ride_time_declined":
    case "ride_time_unanswered":
      return 60;
    case "chat_message":
    case "reaction":
    case "ride_ended":
      return 24 * 60;
    default:
      return 72 * 60;
  }
}

/**
 * 2.18 (OPS-2, V133): the kinds about a moment still ahead — a reminder before an appointment, a
 * booking's news before its ride — and the param that holds that moment. Once it has passed the row
 * is dropped (too_old) whatever its age: "In 1 hour" after the start says nothing true.
 * Not appt_ride_lost: the sweep hands a ride back to dispatch after its time (driver lost, a booking
 * whose driver is still busy) while it is still looked for, so "needs a driver" stays true; its
 * maximum age covers it. siosia_push_event_key is the SQL twin.
 */
export function pushEventKey(kind: PushKind | string): "at" | "to" | "etaAt" | null {
  switch (kind) {
    case "ride_time_asked":
    case "ride_time_accepted":
    case "ride_time_declined":
      return "to"; // 2.25: nothing to say about a new time that has passed
    case "ride_late":
      return "etaAt"; // 2.26: nor about someone late who is there by now
    case "appt_reminder":
    case "booking_new":
    case "booking_taken":
    case "booking_released":
    case "booking_moved":
      return "at";
    default:
      return null;
  }
}

/** 2.18 (OPS-2): whether the moment a row is about (pushEventKey) has passed; no such moment: never. */
export function pushEventPassed(kind: PushKind | string, params: Record<string, unknown> | null | undefined, now: number): boolean {
  const key = pushEventKey(kind);
  const v = key ? params?.[key] : null;
  if (v == null || v === "") return false;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) && t < now;
}

/** 2.12.3: every kind this module words — push-dispatch claims only these (siosia_claim_push). */
export const PUSH_KINDS = Object.keys(TEXTS.en) as PushKind[];

/** A kind this module does not know (a newer server than this app or this push-dispatch): plain words, never another kind's. */
const UNKNOWN: Record<Lang, [string, string]> = {
  en: ["Siosia", "Something new for you — open Siosia."],
  pl: ["Siosia", "Coś nowego dla Ciebie — otwórz Siosię."]
};

/** 2.6: money as the app shows it — "120.00 PLN" / "120,00 PLN" (two decimals, the locale's separator). */
export function moneyText(amount: number | null | undefined, currency: string | null | undefined, lang: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  const n = Number(amount ?? 0);
  const num = new Intl.NumberFormat(loc(l), { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false }).format(Number.isFinite(n) ? n : 0);
  return currency ? `${num} ${currency}` : num;
}

/** 2.6: a length of time — "3 h 30 min" / "3 godz. 30 min", "45 min", "2 h". */
export function durationText(minutes: number | null | undefined, lang: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  const m = Math.max(0, Math.round(Number(minutes ?? 0)));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  const hours = h ? (l === "pl" ? `${h} godz.` : `${h} h`) : "";
  return [hours, rest || !h ? `${rest} min` : ""].filter(Boolean).join(" ");
}

/** A chat push carries at most this many characters of the message, then "…". The backends queue
 *  the full text (up to 500 characters, C21): this is the one place that cuts. */
export const CHAT_PUSH_CHARS = 80;

/** 2.3 (FR-202): the attached kids' names in one breath — "Zosia and Kuba" / "Zosia, Kuba i Ola". */
export function kidsText(names: readonly string[] | undefined, lang: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  const list = (names ?? []).map((n) => String(n ?? "").trim()).filter(Boolean);
  if (list.length < 2) return list[0] ?? "";
  return `${list.slice(0, -1).join(", ")} ${l === "pl" ? "i" : "and"} ${list[list.length - 1]}`;
}

/** ", with Zosia and Kuba" / ", z: Zosia i Kuba" — the provider's copy of a request, an accept or a
 *  reminder; "" for the client (their own kids need no mention) and when nobody is attached (K3). */
const WITH_KIDS: Record<Lang, (kids: string) => string> = { en: (k) => `, with ${k}`, pl: (k) => `, z: ${k}` };

/** 2.1: the words of a kind that would name the provider, for an open request (nobody took it, V37). */
const OPEN_TEXTS: Record<Lang, Partial<Record<PushKind, [string, string]>>> = {
  en: { appt_expired: ["Nobody took it", "Nobody took your request: {service} {range}."] },
  pl: { appt_expired: ["Nikt się nie zgłosił", "Nikt nie przyjął Twojej prośby: {service} {range}."] }
};

/** 2.14 (FR-337): a booking the driver lost because its new time clashes with their other plans. */
/** 2.18 (FR-400, PAY-6): the change kind "not_held" — "it did not take place" — in each change notification. */
const NOT_HELD_TEXTS: Record<Lang, Partial<Record<PushKind, [string, string]>>> = {
  en: {
    appt_change_proposed: ["Did it take place? {service}", "{who} says {service} {fromrange} did not take place.{note}"],
    appt_change_accepted: ["{who} agreed: it did not take place", "{service} {fromrange} is left out of costs and settling up. Its rides stay as they were."],
    appt_change_declined: ["{who} says it took place", "{service} {fromrange} stays as it was."],
    appt_change_lapsed: ["Your proposal lapsed", "Nobody answered in time: {service} {fromrange} stays as it was."],
    appt_change_withdrawn: ["{who} withdrew “did not take place”", "{service} {fromrange} stays as it was."]
  },
  pl: {
    appt_change_proposed: ["Czy się odbyło? {service}", "{who} pisze, że {service} {fromrange} się nie odbyło.{note}"],
    appt_change_accepted: ["{who} potwierdza: nie odbyło się", "{service} {fromrange} nie liczy się do kosztów ani rozliczeń. Przejazdy zostają bez zmian."],
    appt_change_declined: ["{who} pisze, że się odbyło", "{service} {fromrange} bez zmian."],
    appt_change_lapsed: ["Twoja propozycja wygasła", "Nikt nie odpowiedział w porę: {service} {fromrange} bez zmian."],
    appt_change_withdrawn: ["{who} wycofuje „nie odbyło się”", "{service} {fromrange} bez zmian."]
  }
};

/** 2.24 (FR-418, V155): heading home that changed the end — each side's words. */
const ENDED_TEXTS: Record<Lang, Record<"provider" | "client", [string, string]>> = {
  en: {
    provider: ["{client} is heading home", "Here around {eta}. {service} now ends at {endtime}.{ridehome}"],
    client: ["{service} now ends at {endtime}", "{provider} has been told: {client} is there around {eta}.{ridehome}"]
  },
  pl: {
    provider: ["{client} wraca do domu", "Na miejscu ok. {eta}. {service} kończy się teraz o {endtime}.{ridehome}"],
    client: ["{service} kończy się teraz o {endtime}", "{provider} już wie: {client} będzie na miejscu ok. {eta}.{ridehome}"]
  }
};

/** 2.25 (V158): an earlier time asked, and a ride for now, which had no agreed time (keys as used in pushText). */
const TIME_TEXTS: Record<Lang, Record<string, [string, string]>> = {
  en: {
    "ride_time_asked.earlier": ["{who} asks for an earlier pickup", "{oldwhen} → {newtime}, from {pickup}. Accept or decline."],
    "ride_time_asked.now": ["{who} proposes a pickup time", "Pickup at {newtime}, from {pickup}. Accept or decline."],
    "ride_time_declined.now": ["{who} declined the new pickup time", "The ride from {pickup} goes on as before."],
    // 2.26: the one reminder, an unanswered ride for now, on time again, running late on a ride for now
    "ride_time_asked.again": ["Still waiting: {who} asks for a later pickup", "{oldwhen} → {newtime}, from {pickup}. Accept or decline."],
    "ride_time_asked.earlier.again": ["Still waiting: {who} asks for an earlier pickup", "{oldwhen} → {newtime}, from {pickup}. Accept or decline."],
    "ride_time_asked.now.again": ["Still waiting: {who} proposes a pickup time", "Pickup at {newtime}, from {pickup}. Accept or decline."],
    "ride_time_unanswered.now": ["No answer from {who}", "The ride from {pickup} goes on as before."],
    "ride_late.ontime": ["{who} will be on time after all", "{service} {when}: expected about {eta}."],
    "driver_late.now": ["{driver} is running late", "About {minutes} min late."]
  },
  pl: {
    "ride_time_asked.earlier": ["{who} prosi o wcześniejszy odbiór", "{oldwhen} → {newtime}, z {pickup}. Zaakceptuj lub odrzuć."],
    "ride_time_asked.now": ["{who} proponuje godzinę odbioru", "Odbiór o {newtime}, z {pickup}. Zaakceptuj lub odrzuć."],
    "ride_time_declined.now": ["{who} odrzuca nową godzinę odbioru", "Kurs z {pickup} bez zmian."],
    "ride_time_asked.again": ["Przypomnienie: {who} prosi o późniejszy odbiór", "{oldwhen} → {newtime}, z {pickup}. Zaakceptuj lub odrzuć."],
    "ride_time_asked.earlier.again": ["Przypomnienie: {who} prosi o wcześniejszy odbiór", "{oldwhen} → {newtime}, z {pickup}. Zaakceptuj lub odrzuć."],
    "ride_time_asked.now.again": ["Przypomnienie: {who} proponuje godzinę odbioru", "Odbiór o {newtime}, z {pickup}. Zaakceptuj lub odrzuć."],
    "ride_time_unanswered.now": ["Brak odpowiedzi: {who}", "Kurs z {pickup} bez zmian."],
    "ride_late.ontime": ["{who} jednak zdąży na czas", "{service} {when}: na miejscu ok. {eta}."],
    "driver_late.now": ["{driver} się spóźni", "Spóźnienie ok. {minutes} min."]
  }
};

const DROPPED_TEXTS: Record<Lang, [string, string]> = {
  en: ["Booking no longer yours", "{when} from {pickup}: the new time clashes with your other plans, so it went back to other drivers."],
  pl: ["Rezerwacja nie jest już Twoja", "{when} z {pickup}: nowy termin koliduje z Twoimi innymi planami, więc wraca do innych kierowców."]
};

/** 2.15 (FR-354): a cancelled booking says why, when the sender knew (older rows: the neutral words). */
const CANCELLED_TEXTS: Record<Lang, Record<string, [string, string]>> = {
  en: {
    rider: ["Booking cancelled", "{when} from {pickup} was cancelled by the rider."],
    appointment_cancelled: ["Booking cancelled", "{when} from {pickup}: the appointment it was for was cancelled."],
    appointment_changed: ["Booking cancelled", "{when} from {pickup}: the appointment was changed and the new pickup is too soon, so the ride is off."]
  },
  pl: {
    rider: ["Rezerwacja anulowana", "{when} z {pickup} — pasażer anulował."],
    appointment_cancelled: ["Rezerwacja anulowana", "{when} z {pickup}: termin, na który był ten kurs, został odwołany."],
    appointment_changed: ["Rezerwacja anulowana", "{when} z {pickup}: termin zmieniono, a nowa godzina odbioru jest zbyt bliska, więc kurs odpada."]
  }
};

/** 2.11 (FR-323): what a dobry Pancio did, for the side that did not press it. */
const SETTLED: Record<Lang, Record<"received" | "paid" | "even", (total: string) => string>> = {
  en: {
    received: (t) => `Your ${t} is marked received — you’re square.`,
    paid: (t) => `${t} to you is marked paid — you’re square.`,
    even: () => "Everything between you is marked settled — you’re square."
  },
  pl: {
    received: (t) => `Twoja wpłata ${t} odnotowana — jesteście kwita.`,
    paid: (t) => `Zapłata ${t} dla Ciebie odnotowana — jesteście kwita.`,
    even: () => "Wszystko między Wami rozliczone — jesteście kwita."
  }
};

/**
 * 2.16 (FR-375, PAY-7, FAM-2): a contract that ended (a proposal that lapsed) because someone joined a
 * family or left one, by reason; {family} = the family joined.
 */
const CLOSED_TEXTS: Record<Lang, Record<string, [string, string]>> = {
  en: {
    joined: ["Your contract with {sender} ended", "{sender} joined the family of {family}. New requests follow the price list again (or that family's contract)."],
    joined_you: ["Your contract with {sender} ended", "{sender} joined your family — within a family there is no contract. Work inside the family is no longer settled up."],
    left: ["Your contract with {sender} ended", "{sender} left the family the contract was with. New requests follow the price list again."]
  },
  pl: {
    joined: ["Umowa z {sender} wygasła", "{sender} dołącza do rodziny: {family}. Nowe prośby znów według cennika (lub umowy tej rodziny)."],
    joined_you: ["Umowa z {sender} wygasła", "{sender} dołącza do Twojej rodziny — w rodzinie nie ma umowy. Pracy w rodzinie się nie rozlicza."],
    left: ["Umowa z {sender} wygasła", "{sender} opuszcza rodzinę, z którą była umowa. Nowe prośby znów według cennika."]
  }
};
const CLOSED_PROPOSAL: Record<Lang, string> = { en: "The contract proposal with {sender} lapsed", pl: "Propozycja umowy z {sender} wygasła" };

/** 2.16 (FR-368): a reminder that names its period. */
const REMIND_PERIOD: Record<Lang, [string, string]> = {
  en: ["{sender} asks you to settle up", "{total} to pay for {period}. Once paid, tap “dobry Pancio” in Settle up."],
  pl: ["{sender} prosi o rozliczenie", "Do zapłaty {total} za {period}. Po zapłacie stuknij „dobry Pancio” w Rozliczeniach."]
};

/** 2.16 (FR-371): a dobry Pancio with its period, for the side that did not press it. */
const SETTLED_PERIOD: Record<Lang, Record<"received" | "paid" | "even", string>> = {
  en: {
    received: "{sender} marked {period} as received: {total} ({items}).{rest} Tap to add a comment.",
    paid: "{sender} marked {period} as paid: {total} ({items}).{rest} Tap to add a comment.",
    even: "{sender} marked {period} as settled ({items}) — the two ways cancel out.{rest} Tap to add a comment."
  },
  pl: {
    received: "{sender} oznacza {period} jako otrzymane: {total} ({items}).{rest} Stuknij, aby dodać komentarz.",
    paid: "{sender} oznacza {period} jako zapłacone: {total} ({items}).{rest} Stuknij, aby dodać komentarz.",
    even: "{sender} oznacza {period} jako rozliczone ({items}) — kwoty w obie strony się znoszą.{rest} Stuknij, aby dodać komentarz."
  }
};

/** "1 item" / "5 items"; "1 pozycja" / "3 pozycje" / "5 pozycji". */
export function itemsText(n: number | null | undefined, lang: string): string {
  const k = Math.max(0, Math.round(Number(n ?? 0)));
  if (lang !== "pl") return `${k} ${k === 1 ? "item" : "items"}`;
  const few = k % 10 >= 2 && k % 10 <= 4 && (k % 100 < 12 || k % 100 > 14);
  return `${k} ${k === 1 ? "pozycja" : few ? "pozycje" : "pozycji"}`;
}

/**
 * 2.16 (FR-371): a period of days ("YYYY-MM-DD") — "3–16 Nov", "27 Oct – 9 Nov", "16 Nov";
 * "3–16 lis", "27 paź – 9 lis". Calendar days, never shifted by a timezone.
 */
export function periodText(from: string | null | undefined, to: string | null | undefined, lang: string): string {
  const l: Lang = lang === "pl" ? "pl" : "en";
  const ms = (d: string | null | undefined) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T12:00:00Z`) : null);
  const a = ms(from);
  const b = ms(to);
  if (a === null && b === null) return "";
  if (a === null || b === null || a === b) return dayMonth(a ?? b, l, "UTC");
  const [x, y] = a <= b ? [a, b] : [b, a];
  const sameMonth = (from ?? "").slice(0, 7) === (to ?? "").slice(0, 7);
  return sameMonth ? `${format(x, l, "UTC", { day: "numeric" })}–${dayMonth(y, l, "UTC")}` : `${dayMonth(x, l, "UTC")} – ${dayMonth(y, l, "UTC")}`;
}

/** A party with no nickname in a text (never an empty name or a placeholder). */
const SOMEONE: Record<Lang, string> = { en: "Someone", pl: "Ktoś" };
const WITH: Record<Lang, (other: string) => string> = { en: (o) => `With ${o}`, pl: (o) => `Z ${o}` };
const YOUR_OPEN: Record<Lang, string> = { en: "Your open request", pl: "Twoja otwarta prośba" };

/**
 * Title, body and tag of a notification. `id` is the ride (v1 kinds) or the appointment (2.0
 * kinds); the tag `<kind>:<id>` makes a newer notification replace an older one of the same kind.
 * 2.3: a chat message is tagged `chat:<room>` (params.room), so the newest message of a room is
 * the one notification left; the id is only a fallback (V48).
 */
export function pushText(kind: PushKind, params: PushParams, lang: string, tz: string, id?: string | null): PushText {
  const l: Lang = lang === "pl" ? "pl" : "en";
  // 2.1: an open request has no provider (the backends send "" or nothing): its own words, never
  // "No answer from " or "With  · " (V37).
  const open = kind.startsWith("appt_") && (!!params.open || params.status === "open" || (!params.provider && params.role !== "provider"));
  const rideNews = RIDE_NEWS.includes(kind);
  const timeAsk = kind.startsWith("ride_time_");
  const newMs = toMs(params.to);
  const oldMs = toMs(params.from);
  const timeVariant = !timeAsk ? "" : oldMs === null ? "now" : newMs !== null && newMs < oldMs ? "earlier" : "";
  // 2.26: the variant's key — "" means the kind's own words
  const variant = [
    timeVariant,
    kind === "ride_time_asked" && params.again ? "again" : "",
    kind === "ride_late" && !params.minutes ? "ontime" : "",
    kind === "driver_late" && toMs(params.etaAt) === null ? "now" : ""
  ].filter(Boolean).join(".");
  const [title, body] =
    (variant ? TIME_TEXTS[l][`${kind}.${variant}`] : undefined) ??
    (open ? OPEN_TEXTS[l][kind] : undefined) ?? (kind === "booking_moved" && params.dropped ? DROPPED_TEXTS[l] : undefined) ??
    (params.change === "not_held" ? NOT_HELD_TEXTS[l][kind] : undefined) ??
    (kind === "client_coming" && params.ended ? ENDED_TEXTS[l][params.role === "client" ? "client" : "provider"] : undefined) ??
    (kind === "booking_cancelled" && params.reason ? CANCELLED_TEXTS[l][params.reason] : undefined) ??
    (kind === "pay_remind" && params.periodTo ? REMIND_PERIOD[l] : undefined) ??
    (kind === "contract_closed" && params.reason && CLOSED_TEXTS[l][params.reason]
      ? ([params.proposal ? CLOSED_PROPOSAL[l] : CLOSED_TEXTS[l][params.reason][0], CLOSED_TEXTS[l][params.reason][1]] as [string, string])
      : undefined) ??
    (kind === "pay_settled" && params.periodTo
      ? ([TEXTS[l].pay_settled[0], SETTLED_PERIOD[l][params.status === "received" || params.status === "paid" ? params.status : "even"]] as [string, string])
      : undefined) ??
    (rideNews ? (RIDE_TEXTS[l][`${kind}.${params.reason ?? ""}`] ?? RIDE_TEXTS[l][`${kind}.${params.by ?? ""}`]) : undefined) ??
    TEXTS[l][kind] ??
    UNKNOWN[l];
  const ms = toMs(params.at);
  const series =
    !!params.rule && (kind === "appt_new" || kind === "appt_open" || kind === "appt_accepted" || kind === "appt_declined" || kind === "appt_expired");
  const status = params.status === "waiting" && open ? "open" : params.status;
  const withWho = params.other ? WITH[l](params.other) : status === "open" ? YOUR_OPEN[l] : "";
  const declined = (params.declined ?? []).map((d) => dayMonth(toMs(d), l, tz)).filter(Boolean);
  const total = (params.accepted ?? 0) + declined.length;
  // 2.3 (K3): only the provider's copies carry kids; a client's never names their own.
  const kids = params.role === "client" ? "" : kidsText(params.kids, l);
  const chat = (params.text ?? "").replace(/\s+/g, " ").trim();
  const cut = chat.length > CHAT_PUSH_CHARS ? `${chat.slice(0, CHAT_PUSH_CHARS).trimEnd()}…` : chat;
  // 2.14 (FR-338): a change reads as dates (a move) or as lengths with the new end (a length change).
  const fromMs = toMs(params.fromAt);
  const fromLen = fromMs !== null && toMs(params.fromEnd) !== null ? ((toMs(params.fromEnd) as number) - fromMs) / 60_000 : null;
  const newLen = params.minutes ?? (ms !== null && toMs(params.end) !== null ? ((toMs(params.end) as number) - ms) / 60_000 : null);
  const length = params.change === "length";
  const untilText = (end: number | null) => (end === null ? "" : l === "pl" ? ` (do ${fmt(end, l, tz, false)})` : ` (until ${fmt(end, l, tz, false)})`);
  const vars: Record<string, string> = {
    sender: params.sender || SOMEONE[l],
    text: cut,
    // 2.5: an update's words, "📷" marking a photo — alone when there are no words.
    update: params.photo ? (cut ? `${cut} 📷` : l === "pl" ? "📷 Zdjęcie" : "📷 Photo") : cut,
    about: params.kid || params.service ? ` · ${params.kid || params.service}` : "",
    // 2.17 (FR-386): the event a General message is about — " · Childcare 3 Nov", " · Ride 3 Nov"
    topic:
      params.aboutKind === "ride"
        ? ` · ${l === "pl" ? "Przejazd" : "Ride"} ${dayMonth(ms, l, tz)}`.trimEnd()
        : params.aboutKind === "appt"
          ? ` · ${[params.service || params.serviceId || "", dayMonth(ms, l, tz)].filter(Boolean).join(" ")}`
          : "",
    // 2.12.3: a reaction — the emoji, and what it is on: a message's words in quotes, an update as above
    emoji: params.emoji ?? "",
    item: params.room ? (cut ? (l === "pl" ? `„${cut}”` : `“${cut}”`) : "") : params.photo ? (cut ? `${cut} 📷` : l === "pl" ? "📷 Zdjęcie" : "📷 Photo") : cut,
    minutes: params.minutes === undefined || params.minutes === null ? "" : String(params.minutes),
    duration: durationText(params.minutes, l),
    total: moneyText(params.total, params.currency, l),
    corrected: params.corrected ? (l === "pl" ? " (czas poprawiony)" : " (time corrected)") : "",
    spent: moneyText(params.spent, params.currency, l),
    earned: moneyText(params.earned, params.currency, l),
    eta: fmt(toMs(params.etaAt), l, tz, false),
    endtime: fmt(toMs(params.end), l, tz, false),
    ridehome: toMs(params.time) === null ? "" : l === "pl" ? ` Przejazd powrotny teraz o ${fmt(toMs(params.time), l, tz, false)}.` : ` The ride home is now at ${fmt(toMs(params.time), l, tz, false)}.`,
    kids: kids ? WITH_KIDS[l](kids) : "",
    when: fmt(ms, l, tz, true),
    // 2.25: a booking still ahead names its day
    newtime: fmt(newMs, l, tz, false),
    newwhen: fmt(newMs, l, tz, !!params.booked),
    oldwhen: fmt(oldMs, l, tz, !!params.booked),
    time: fmt(toMs(params.time) ?? ms, l, tz, false),
    pickup: params.pickup ?? "",
    dropoff: params.dropoff ?? "",
    // 2.18: a ride's news never names nobody ("Someone cancelled the ride", never " cancelled the ride")
    driver: params.driver || (rideNews ? SOMEONE[l] : ""),
    rider: params.rider || (rideNews ? SOMEONE[l] : ""),
    driverwho: params.driver || (l === "pl" ? "Kierowca" : "Your driver"),
    bookedfor: ms === null ? "" : l === "pl" ? ` na ${fmt(ms, l, tz, true)}` : ` for ${fmt(ms, l, tz, true)}`,
    service: params.service ?? "",
    client: params.client || SOMEONE[l],
    provider: params.provider || SOMEONE[l],
    who: params.who || SOMEONE[l],
    family: params.family || SOMEONE[l],
    other: params.other ?? "",
    leg: LEG[l][params.leg ?? ""] ?? params.leg ?? "",
    lead: leadText(params.lead, l),
    range: series ? seriesText(params, l, tz) : rangeText(params.at, params.end, l, tz),
    atplace: params.place ? ` · ${params.place}` : "",
    withplace: [withWho, params.place ?? ""].filter(Boolean).join(" · "),
    attime: params.time ? (l === "pl" ? ` o ${fmt(toMs(params.time), l, tz, false)}` : ` at ${fmt(toMs(params.time), l, tz, false)}`) : params.repeat ? (l === "pl" ? " w każdym terminie" : " for every date") : "",
    status: apptStatusText(status, params.provider, l),
    rides: (params.rides ?? []).length ? ` ${(params.rides ?? []).map((r) => rideLineText(r, l)).join(" · ")}` : "",
    clashes: declined.length
      ? l === "pl"
        ? ` ${params.accepted} z ${total} potwierdzone; odrzucone: ${declined.join(", ")}`
        : ` ${params.accepted} of ${total} confirmed; declined: ${declined.join(", ")}`
      : "",
    newrange: length ? `${durationText(newLen, l)}${untilText(ms !== null && newLen !== null ? ms + newLen * 60_000 : toMs(params.end))}` : rangeText(params.at, params.end, l, tz),
    fromrange: length ? durationText(fromLen, l) : rangeText(params.fromAt, params.fromEnd, l, tz),
    // A place change: fromPlace is there (even "", an appointment that had none); the new place named.
    newplace: typeof params.fromPlace === "string" && params.place ? (l === "pl" ? ` (${params.place})` : ` at ${params.place}`) : "",
    note: cut ? (l === "pl" ? ` „${cut}”` : ` “${cut}”`) : "",
    was: fromMs !== null && fromMs !== ms ? (l === "pl" ? ` (było ${fmt(fromMs, l, tz, true)})` : ` (was ${fmt(fromMs, l, tz, true)})`) : "",
    since: params.since ? dayMonth(Date.parse(`${params.since}T12:00:00Z`), l, tz) : "",
    count: params.count === undefined || params.count === null ? "" : String(params.count),
    // 2.11 (FR-323): a dobry Pancio, as its receiver reads it — they paid, they got paid, or both ways
    settled: SETTLED[l][params.status === "received" || params.status === "paid" ? params.status : "even"](moneyText(params.total, params.currency, l)),
    // 2.16 (FR-368, FR-371): the period settled or asked for, how many items, and what stays open
    period: periodText(params.periodFrom ?? params.since, params.periodTo, l),
    items: itemsText(params.count, l),
    rest:
      params.rest !== undefined && params.rest !== null && Number(params.rest) !== 0
        ? params.restWeek
          ? l === "pl"
            ? ` ${moneyText(params.rest, params.currency, l)} z tego tygodnia jest jeszcze otwarte.`
            : ` ${moneyText(params.rest, params.currency, l)} from this week is still open.`
          : l === "pl"
            ? ` ${moneyText(params.rest, params.currency, l)} po ${periodText(params.periodTo, params.periodTo, l)} jest jeszcze otwarte.`
            : ` ${moneyText(params.rest, params.currency, l)} after ${periodText(params.periodTo, params.periodTo, l)} is still open.`
        : "",
    remaining:
      params.left !== undefined && params.from !== undefined
        ? l === "pl"
          ? ` Pozostałe terminy od ${dayMonth(toMs(params.from), l, tz)}: ${params.left}.`
          : ` From ${dayMonth(toMs(params.from), l, tz)}, ${params.left} left.`
        : ""
  };
  // A chat body (and an update's, 2.5) is the sender's own words: substituted and trimmed, but never
  // tidied like a template (their "..." or a leading "." stay as typed). 2.14: so is a change's note.
  const tidy = (s: string) =>
    kind === "chat_message" || kind === "session_update" || kind === "pay_comment" || kind === "reaction" || (kind.startsWith("appt_change_") && !!cut)
      ? s
      : s
          .replace(/\s+([.,])/g, "$1")
          .replace(/\.\./g, ".")
          .trim()
          .replace(/^[.,·]\s*/, "");
  const fill = (s: string) =>
    tidy(
      s
        .replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "")
        .replace(/\s+/g, " ")
        .trim()
    );
  const tag =
    timeAsk
      ? `time:${id ?? ""}` // 2.25: one per ride — the answer replaces the ask
      : kind === "chat_message"
      ? `chat:${params.room ?? id ?? ""}`
      : kind === "session_update"
        ? `update:${id ?? ""}`
        : kind === "client_coming"
          ? `coming:${id ?? ""}`
          : kind === "appt_summary"
            ? `summary:${id ?? ""}`
            : kind === "weekly_report"
              ? `report:${params.week ?? ""}`
              : kind === "appt_tip" || kind === "ride_tip"
                ? `tip:${id ?? ""}`
              : kind.startsWith("appt_change_")
                ? `change:${id ?? ""}`
              : kind === "reaction"
                ? `reaction:${params.messageId ?? params.updateId ?? id ?? ""}`
              : rideNews
                ? `ride:${id ?? ""}`
              : kind.startsWith("family_")
                ? "family"
                : kind.startsWith("contract_")
                  ? "contract"
                  : `${kind}:${id ?? ""}`;
  return { title: fill(title), body: fill(body), tag };
}

/**
 * Where a notification opens (the push's URL and the bell's link, 2.9 FR-312): a chat its thread, an
 * appointment's update, notice, summary or tip that appointment (C3), family and contract news the
 * Family panel, a weekly report its week, every other appointment kind that appointment (2.15),
 * booking news Planned, a ride tip History; anything else the app's start ("./": the ride in
 * progress, if any).
 * 2.16 (FR-377, CH-15): with its ride (`rideId`), a ride's tip and "paid" news open that ride (its
 * receipt: ./?open=history&ride=<id> — an app before 2.16 opens History from it); a contract applied
 * to the past opens that contract's card (./?open=family&contract=<id>).
 */
export function pushUrl(kind: PushKind, params?: PushParams, appointmentId?: string | null, rideId?: string | null): string {
  if (kind === "chat_message") return params?.room ? `./?chat=${params.room}` : "./";
  // 2.5 (FR-232, FR-241): the feed and the notice live on C3 of that appointment.
  if (kind === "session_update" || kind === "client_coming") return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  // 2.6: the summary opens C3; the family and contract news the Family panel; the report its week.
  if (kind === "appt_summary" || kind === "appt_tip") return appointmentId ? `./?appointment=${appointmentId}` : "./?open=history";
  // 2.18 (FR-394, FR-395): a ride that ended — cancelled, expired, ended without Complete — opens that
  // ride (its status, its receipt); one back to searching or taken away opens the app (the ride screen).
  if (kind === "ride_tip" || kind === "ride_paid" || kind === "ride_unpaid" || kind === "ride_cancelled" || kind === "ride_expired" || kind === "ride_ended")
    return rideId && /^[\w-]{1,64}$/.test(rideId) ? `./?open=history&ride=${rideId}` : "./?open=history";
  if (kind === "contract_applied" && params?.contract && /^[\w-]{1,64}$/.test(params.contract)) return `./?open=family&contract=${params.contract}`;
  if (kind.startsWith("family_") || kind.startsWith("contract_")) return "./?open=family";
  if (kind === "weekly_report") return params?.week ? `./?open=report&week=${params.week}` : "./?open=report";
  // 2.11 (FR-322–324): what is due, the dobry Pancios and their comments are on the weekly report;
  // 2.16 (FR-371): Settle up with that side — an app before 2.16 reads ./?open=report and opens the report.
  if (kind.startsWith("pay_")) return params?.party ? `./?open=report&settle=${encodeURIComponent(params.party)}` : "./?open=report";
  // 2.14 (FR-338): a change is answered on C3 of that appointment; a moved booking is on Planned.
  if (kind.startsWith("appt_change_")) return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  if (kind === "booking_moved") return "./?open=planned";
  // 2.25 (V158): a booking is on Planned, a ride under way on the app's start.
  if (kind.startsWith("ride_time_")) return params?.booked ? "./?open=planned" : "./";
  // 2.26 (FR-423): lateness is about the appointment.
  if (kind === "ride_late") return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  // 2.12.1: Profile → Account, where "Keep my account" signs in.
  if (kind === "sign_in") return "./?open=account";
  // 2.12.3: a reaction opens what it is on — the thread (a room), else the appointment's feed (C3).
  if (kind === "reaction") return params?.room ? `./?chat=${params.room}` : appointmentId ? `./?appointment=${appointmentId}` : "./";
  // 2.15 (FR-355, V100): every other appointment kind opens that appointment (C3) — a declined,
  // cancelled or expired one too, which Planned no longer lists; a candidate of an open request takes
  // it from there (I can do it). Planned only without an id; booking news stays on Planned.
  if (kind.startsWith("appt_")) return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  return kind.startsWith("booking_") ? "./?open=planned" : "./";
}
