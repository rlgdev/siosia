// supabase/functions/push-dispatch/index.ts
import { createClient } from "npm:@supabase/supabase-js@2.57.0";
import webpush from "npm:web-push@3.6.7";

// supabase/functions/_shared/push-text.ts
function toMs(at) {
  if (at === null || at === void 0) return null;
  const ms = typeof at === "number" ? at : Date.parse(at);
  return Number.isFinite(ms) ? ms : null;
}
var loc = (l) => l === "pl" ? "pl-PL" : "en-GB";
function format(ms, l, tz, opts) {
  if (ms === null) return "";
  try {
    return new Intl.DateTimeFormat(loc(l), { ...opts, timeZone: tz }).format(ms);
  } catch {
    return new Intl.DateTimeFormat(loc(l), { ...opts, timeZone: "UTC" }).format(ms);
  }
}
function fmt(ms, lang, tz, withDay) {
  return format(
    ms,
    lang,
    tz,
    withDay ? { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" }
  );
}
var dayMonth = (ms, l, tz) => format(ms, l, tz, { day: "numeric", month: "short" });
function rangeText(at, end, lang, tz) {
  const l = lang === "pl" ? "pl" : "en";
  const a = toMs(at);
  const e = toMs(end);
  if (a === null) return "";
  return `${fmt(a, l, tz, true)}${e === null ? "" : `\u2013${fmt(e, l, tz, false)}`}`;
}
var PL_EVERY = ["niedziel\u0119", "poniedzia\u0142ek", "wtorek", "\u015Brod\u0119", "czwartek", "pi\u0105tek", "sobot\u0119"];
var PL_FEMININE = [true, false, false, true, false, false, true];
function weekdayIndex(ms, tz) {
  const d = format(ms, "en", tz, { weekday: "short" });
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(d);
}
function seriesText(p, lang, tz) {
  const l = lang === "pl" ? "pl" : "en";
  const first = toMs(p.first ?? p.at);
  const last = toMs(p.last);
  const at = toMs(p.at);
  const end = toMs(p.end);
  if (first === null) return "";
  const minutes = at !== null && end !== null ? end - at : 0;
  const time = `${fmt(first, l, tz, false)}\u2013${fmt(first + minutes, l, tz, false)}`;
  const wd = weekdayIndex(first, tz);
  const biweekly = p.rule === "biweekly";
  const every = l === "pl" ? `co ${biweekly ? PL_FEMININE[wd] ? "drug\u0105 " : "drugi " : ""}${PL_EVERY[wd] ?? ""}` : `every ${biweekly ? "other " : ""}${format(first, "en", tz, { weekday: "short" })}`;
  const span = last !== null ? `, ${dayMonth(first, l, tz)} \u2013 ${dayMonth(last, l, tz)}` : "";
  return `${every} ${time}${span}${p.count ? ` (${p.count}\xD7)` : ""}`;
}
var LEG = {
  en: { there: "there", back: "back" },
  pl: { there: "tam", back: "powrotny" }
};
function leadText(slot, lang) {
  const l = lang === "pl" ? "pl" : "en";
  if (slot === 1440) return l === "pl" ? "Jutro" : "Tomorrow";
  if (slot === 120) return l === "pl" ? "Za 2 godziny" : "In 2 hours";
  if (slot !== void 0 && slot < 60) return l === "pl" ? `Za ${slot} min` : `In ${slot} min`;
  const h = Math.round((slot ?? 0) / 60 * 10) / 10;
  return l === "pl" ? `Za ${h} godz.` : `In ${h} h`;
}
function apptStatusText(status, provider, lang) {
  const l = lang === "pl" ? "pl" : "en";
  if (status === "confirmed") return l === "pl" ? "Potwierdzone" : "Confirmed";
  if (status === "open" || status === "waiting" && !provider) return l === "pl" ? "Czeka, a\u017C kto\u015B si\u0119 podejmie" : "Waiting for someone to take it";
  if (status === "waiting") return l === "pl" ? `Czeka na odpowied\u017A: ${provider}` : `Waiting for an answer from ${provider}`;
  if (status === "answer") return l === "pl" ? "Odpowiedz, prosz\u0119" : "Please answer";
  return "";
}
function rideLineText(r, lang) {
  const l = lang === "pl" ? "pl" : "en";
  const leg = LEG[l][r.leg ?? "there"] ?? r.leg ?? "";
  const head = l === "pl" ? `Przejazd ${leg}` : `Ride ${leg}`;
  switch (r.status) {
    case "confirmed":
      return `${head}: ${r.driver ?? ""} \u2713`;
    case "pending":
      return `${head}: ${l === "pl" ? "jeszcze bez kierowcy" : "no driver yet"}`;
    case "done":
      return `${head}: ${l === "pl" ? "odby\u0142 si\u0119" : "done"}`;
    default:
      return `${head}: ${l === "pl" ? "nie znaleziono kierowcy" : "no driver found"}`;
  }
}
var TEXTS = {
  en: {
    booking_new: ["New booking {when}", "{pickup} \u2192 {dropoff}. Take it in Siosia \u2192 Booked rides."],
    booking_taken: ["{driver} will drive you", "Your ride {when} has a driver."],
    booking_released: ["Your booking needs a new driver", "{when}: we offer it to other drivers again."],
    booking_cancelled: ["Booking cancelled", "{when} from {pickup} was cancelled."],
    time_to_go: ["Time to go", "Pickup {time}: {rider} at {pickup}. Open Siosia."],
    driver_coming: ["{driver} is on the way", "Your driver is heading to the pickup."],
    driver_departed: ["{driver} has set off", "The car is moving towards your pickup \u2014 see it on the map."],
    driver_arrived: ["{driver} is here", "Your driver has arrived at the pickup."],
    booking_open: ["Looking for a driver", "Your booking {when} is now offered to drivers nearby."],
    request_new: ["New ride request", "Pickup: {pickup}. Open Siosia to take it."],
    appt_new: ["New request: {service} {when}", "{client} asks for {service}, {range}{kids}. Answer in Siosia \u2192 Planned."],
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
    client_coming: ["{client} is heading home", "About {minutes} min \u2014 around {eta}."],
    family_invite: ["{sender} invites you to their family", "Share kids and appointments. Open Siosia to join."],
    family_joined: ["{sender} joined your family", "You now see each other's kids and appointments."],
    contract_proposed: ["{sender} proposes a contract", "Rates per hour: accept or decline in Siosia."],
    contract_accepted: ["{sender} accepted the contract", "The rates apply to new requests."],
    contract_declined: ["{sender} declined the contract", "Nothing changes; you can propose other rates."],
    contract_ended: ["{sender} ended the contract", "New requests follow the price list again."],
    contract_applied: ["{sender} applied the contract to past appointments", "Since {since}: {count} now at the contract's rates."],
    contract_closed: ["Your contract with {sender} ended", "New requests follow the price list again."],
    appt_summary: ["Summary: {service} {when}", "{duration} \xB7 {total}{corrected}"],
    weekly_report: ["Your week in Siosia", "Last week: spent {spent} \xB7 earned {earned}."],
    appt_tip: ["{sender} left you a tip: {total}", "For {service} {when}. Thank you!"],
    pay_remind: ["{sender} asks you to settle up", "{total} to pay since {since}. Once paid, tap \u201Cdobry Pancio\u201D on the weekly report."],
    pay_settled: ["{sender}: dobry Pancio!", "{settled} Tap to add a comment."],
    pay_comment: ["{sender} answered your dobry Pancio", "{text}"],
    ride_paid: ["{sender} marked the ride paid", "{total} for the ride from {pickup}. Not received? Ask them in the ride's chat."],
    ride_unpaid: ["{sender} took back \u201Cpaid\u201D", "The ride from {pickup} ({total}) is to pay again."],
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
    appt_ride_skipped: ["Ride not booked: {service} {when}", "You already have {count} bookings open, so your ride {leg}{attime} was not booked. Cancel one you no longer need \u2014 Siosia tries again tomorrow."],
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
    ride_time_asked: ["{who} asks for a later pickup", "{oldwhen} \u2192 {newtime}, from {pickup}. Accept or decline."],
    ride_time_accepted: ["{who} accepted the new pickup time", "Pickup at {pickup} is now {newwhen}."],
    ride_time_declined: ["{who} declined the new pickup time", "Pickup at {pickup} stays {oldwhen}."],
    // 2.26 (FR-423–425)
    ride_time_unanswered: ["No answer from {who}", "The pickup stays {oldwhen}."],
    ride_late: ["{who} will be about {minutes} min late", "{service} {when}: expected about {eta}."],
    driver_late: ["{driver} is running late", "About {minutes} min late \u2014 expect pickup around {eta}."]
  },
  pl: {
    booking_new: ["Nowa rezerwacja {when}", "{pickup} \u2192 {dropoff}. We\u017A j\u0105 w Siosi \u2192 Rezerwacje."],
    booking_taken: ["{driver} Ci\u0119 zawiezie", "Tw\xF3j kurs {when} ma kierowc\u0119."],
    booking_released: ["Rezerwacja szuka nowego kierowcy", "{when}: proponujemy j\u0105 ponownie innym kierowcom."],
    booking_cancelled: ["Rezerwacja anulowana", "{when} z {pickup} \u2014 rezerwacja anulowana."],
    time_to_go: ["Czas jecha\u0107", "Odbi\xF3r {time}: {rider}, {pickup}. Otw\xF3rz Siosi\u0119."],
    driver_coming: ["{driver} jest w drodze", "Kierowca jedzie do miejsca odbioru."],
    driver_departed: ["{driver} ruszy\u0142(a)", "Auto jedzie do Twojego miejsca odbioru \u2014 zobacz je na mapie."],
    driver_arrived: ["{driver} czeka", "Kierowca jest na miejscu odbioru."],
    booking_open: ["Szukamy kierowcy", "Twoja rezerwacja {when} trafi\u0142a do kierowc\xF3w w pobli\u017Cu."],
    request_new: ["Nowe zam\xF3wienie", "Odbi\xF3r: {pickup}. Otw\xF3rz Siosi\u0119, aby je przyj\u0105\u0107."],
    appt_new: ["Nowa pro\u015Bba: {service} {when}", "{client} prosi o: {service}, {range}{kids}. Odpowiedz w Siosi \u2192 Zaplanowane."],
    appt_open: ["Mo\u017Cesz pom\xF3c? {service}", "{client} prosi o pomoc: {service} {range}{atplace}. Otw\xF3rz Siosi\u0119, aby si\u0119 tego podj\u0105\u0107."],
    appt_accepted: ["{provider} potwierdza", "{service} {range} \u2014 potwierdzone{kids}.{clashes}"],
    appt_declined: ["{provider} nie mo\u017Ce", "{service} {range} \u2014 odrzucone."],
    appt_cancelled: ["{service} {when} odwo\u0142ane", "Odwo\u0142ane przez: {who}. {service} {range}.{remaining}"],
    appt_expired: ["Brak odpowiedzi od {provider}", "{service} {range} \u2014 bez odpowiedzi, pro\u015Bba wygas\u0142a."],
    appt_reminder: ["{lead}: {service} {range}", "{withplace}{kids}. {status}.{rides}"],
    appt_ride_added: ["{who} dodaje przejazd", "{service} {when}: przejazd {leg}{attime}, szukamy kierowcy."],
    appt_ride_taken: ["Przejazd potwierdzony: {driver}", "{service} {when}: przejazd {leg} ma kierowc\u0119."],
    appt_ride_lost: ["Przejazd szuka kierowcy", "{service} {when}: przejazd {leg} zn\xF3w bez kierowcy."],
    appt_ride_failed: ["Nie znaleziono kierowcy", "{service} {when}: przejazd {leg} nie doszed\u0142 do skutku."],
    chat_message: ["{sender}{topic}", "{text}"],
    session_update: ["{sender}{about}", "{update}"],
    client_coming: ["{client} wraca do domu", "Za oko\u0142o {minutes} min \u2014 na miejscu ok. {eta}."],
    family_invite: ["{sender} zaprasza Ci\u0119 do rodziny", "Wsp\xF3lne dzieci i terminy. Otw\xF3rz Siosi\u0119, aby do\u0142\u0105czy\u0107."],
    family_joined: ["{sender} do\u0142\u0105cza do Twojej rodziny", "Widzicie teraz nawzajem swoje dzieci i terminy."],
    contract_proposed: ["{sender} proponuje umow\u0119", "Stawki za godzin\u0119: zaakceptuj lub odrzu\u0107 w Siosi."],
    contract_accepted: ["{sender} akceptuje umow\u0119", "Stawki obowi\u0105zuj\u0105 dla nowych pr\xF3\u015Bb."],
    contract_declined: ["{sender} odrzuca umow\u0119", "Nic si\u0119 nie zmienia; mo\u017Cesz zaproponowa\u0107 inne stawki."],
    contract_ended: ["{sender} ko\u0144czy umow\u0119", "Nowe pro\u015Bby zn\xF3w wed\u0142ug cennika."],
    contract_applied: ["{sender} stosuje umow\u0119 do minionych termin\xF3w", "Od {since}: {count} \u2014 teraz wed\u0142ug stawek z umowy."],
    contract_closed: ["Umowa z {sender} wygas\u0142a", "Nowe pro\u015Bby zn\xF3w wed\u0142ug cennika."],
    appt_summary: ["Podsumowanie: {service} {when}", "{duration} \xB7 {total}{corrected}"],
    weekly_report: ["Tw\xF3j tydzie\u0144 w Siosi", "Ostatni tydzie\u0144: wydane {spent} \xB7 zarobione {earned}."],
    appt_tip: ["{sender} zostawia Ci napiwek: {total}", "Za {service} {when}. Dzi\u0119kujemy!"],
    pay_remind: ["{sender} prosi o rozliczenie", "Do zap\u0142aty {total} od {since}. Po zap\u0142acie stuknij \u201Edobry Pancio\u201D w raporcie tygodnia."],
    pay_settled: ["{sender}: dobry Pancio!", "{settled} Stuknij, aby doda\u0107 komentarz."],
    pay_comment: ["{sender} odpowiada na dobry Pancio", "{text}"],
    ride_paid: ["{sender} oznacza kurs jako zap\u0142acony", "{total} za kurs z {pickup}. Nie dotar\u0142o? Zapytaj na czacie kursu."],
    ride_unpaid: ["{sender} cofa \u201Ezap\u0142acone\u201D", "Kurs z {pickup} ({total}) zn\xF3w jest do zap\u0142aty."],
    sign_in: ["Zachowaj swoje konto w Siosi", "Stuknij, aby si\u0119 zalogowa\u0107. Profil i historia zostan\u0105 z Tob\u0105 na ka\u017Cdym telefonie."],
    ride_tip: ["{sender} zostawia Ci napiwek: {total}", "Za kurs z {pickup}. Dzi\u0119kujemy!"],
    appt_change_proposed: ["Propozycja zmiany: {service}", "{who} proponuje {newrange}{newplace} zamiast {fromrange}.{note}"],
    appt_change_accepted: ["{who} przyjmuje zmian\u0119", "{service} jest teraz {newrange}{newplace}."],
    appt_change_declined: ["{who} odrzuca zmian\u0119", "{service} bez zmian: {fromrange}."],
    appt_change_lapsed: ["Twoja propozycja wygas\u0142a", "Nikt nie odpowiedzia\u0142 w por\u0119 na Twoj\u0105 propozycj\u0119 ({newrange}{newplace}). {service} bez zmian: {fromrange}."],
    appt_change_withdrawn: ["{who} wycofuje zmian\u0119", "{service} bez zmian: {fromrange}."],
    appt_ride_skipped: ["Przejazd niezarezerwowany: {service} {when}", "Masz ju\u017C {count} otwartych rezerwacji, wi\u0119c przejazd {leg}{attime} nie zosta\u0142 zarezerwowany. Anuluj niepotrzebn\u0105 \u2014 Siosia spr\xF3buje ponownie jutro."],
    booking_moved: ["Rezerwacja przesuni\u0119ta", "Z {pickup}: teraz {when}{was}."],
    reaction: ["{sender} reaguje {emoji}", "{item}"],
    ride_cancelled: ["Kurs anulowany", "Kurs z {pickup}{bookedfor} zosta\u0142 anulowany."],
    ride_searching: ["Szukamy innego kierowcy", "{driverwho} nie mo\u017Ce wzi\u0105\u0107 Twojego kursu z {pickup}, wi\u0119c proponujemy go innym kierowcom. Cena bez zmian."],
    ride_expired: ["Nie znaleziono kierowcy", "Nikt nie wzi\u0105\u0142 Twojego kursu z {pickup}{bookedfor}. Zam\xF3w ponownie, je\u015Bli nadal go potrzebujesz."],
    ride_taken_away: ["Kurs nie jest ju\u017C Tw\xF3j", "Kurs z {pickup} trafi\u0142 do innych kierowc\xF3w."],
    ride_ended: ["Kurs zako\u0144czony", "Przejazd do {dropoff} jest oznaczony jako zako\u0144czony. Zobacz rachunek."],
    ride_time_asked: ["{who} prosi o p\xF3\u017Aniejszy odbi\xF3r", "{oldwhen} \u2192 {newtime}, z {pickup}. Zaakceptuj lub odrzu\u0107."],
    ride_time_accepted: ["{who} akceptuje now\u0105 godzin\u0119 odbioru", "Odbi\xF3r z {pickup} teraz: {newwhen}."],
    ride_time_declined: ["{who} odrzuca now\u0105 godzin\u0119 odbioru", "Odbi\xF3r z {pickup} bez zmian: {oldwhen}."],
    ride_time_unanswered: ["Brak odpowiedzi: {who}", "Odbi\xF3r bez zmian: {oldwhen}."],
    ride_late: ["{who} sp\xF3\u017Ani si\u0119 ok. {minutes} min", "{service} {when}: na miejscu ok. {eta}."],
    driver_late: ["{driver} si\u0119 sp\xF3\u017Ani", "Sp\xF3\u017Anienie ok. {minutes} min \u2014 odbi\xF3r ok. {eta}."]
  }
};
var RIDE_TEXTS = {
  en: {
    "ride_cancelled.rider": ["{rider} cancelled the ride", "Pickup at {pickup}{bookedfor} is off \u2014 no need to go there."],
    "ride_cancelled.no_show": ["{driver} ended the ride", "Your driver waited at {pickup} and marked that you did not come."],
    "ride_cancelled.expired": ["Booking cancelled", "{when} from {pickup}: the rider was still on another ride, so it lapsed."],
    // 2.18 (FR-402, FR-408): an accepted change of its appointment cancelled the passenger's ride
    "ride_cancelled.appointment_changed": ["Ride cancelled", "The appointment changed and left too little time for your ride from {pickup}{bookedfor}, so it was cancelled. Book it again if you still need it."],
    "ride_cancelled.same_place": ["Ride cancelled", "After the change your ride from {pickup}{bookedfor} would start and end in the same place, so it was cancelled."],
    "ride_searching.driver_lost": ["Looking for another driver", "No sign of {driver} for 15 minutes, so we offer your ride from {pickup} to other drivers. The fare stays."],
    "ride_taken_away.driver_lost": ["Ride no longer yours", "No sign of you for 15 minutes, so {rider}'s ride from {pickup} went to other drivers."],
    "ride_taken_away.busy": ["Booking no longer yours", "{when} from {pickup}: you were still on another ride, so it went to other drivers."],
    "ride_ended.rider": ["{rider} ended the ride", "The trip to {dropoff} is marked done \u2014 \u201CComplete trip\u201D was never pressed. The fare stays as agreed."],
    "ride_ended.system": ["Ride ended by itself", "No sign of the driver's phone for a long time, so the trip to {dropoff} is marked done. See the receipt."],
    // to the driver (reason driver_silent): their own phone
    "ride_ended.driver_silent": ["Ride ended by itself", "No sign of your phone for a long time, so the trip to {dropoff} is marked done. See the receipt."],
    // a booking that lapsed because its rider was still on another ride (a driver may have held it)
    "ride_expired.busy": ["Booking lapsed", "{when} from {pickup}: you were still on another ride, so the booking lapsed. Book again if you still need it."]
  },
  pl: {
    "ride_cancelled.rider": ["{rider} anuluje kurs", "Odbi\xF3r z {pickup}{bookedfor} odwo\u0142any \u2014 nie musisz tam jecha\u0107."],
    "ride_cancelled.no_show": ["{driver} ko\u0144czy kurs", "Kierowca czeka\u0142 w miejscu odbioru ({pickup}) i zaznaczy\u0142, \u017Ce nie przyszed\u0142e\u015B/a\u015B."],
    "ride_cancelled.expired": ["Rezerwacja anulowana", "{when} z {pickup}: pasa\u017Cer by\u0142 jeszcze w innym kursie, wi\u0119c rezerwacja wygas\u0142a."],
    "ride_cancelled.appointment_changed": ["Kurs anulowany", "Termin zmieniono i zosta\u0142o za ma\u0142o czasu na Tw\xF3j kurs z {pickup}{bookedfor}, wi\u0119c zosta\u0142 anulowany. Zam\xF3w go ponownie, je\u015Bli nadal jest potrzebny."],
    "ride_cancelled.same_place": ["Kurs anulowany", "Po zmianie Tw\xF3j kurs z {pickup}{bookedfor} zaczyna\u0142by si\u0119 i ko\u0144czy\u0142 w tym samym miejscu, wi\u0119c zosta\u0142 anulowany."],
    "ride_searching.driver_lost": ["Szukamy innego kierowcy", "{driver} od 15 minut nie daje znaku, wi\u0119c proponujemy Tw\xF3j kurs z {pickup} innym kierowcom. Cena bez zmian."],
    "ride_taken_away.driver_lost": ["Kurs nie jest ju\u017C Tw\xF3j", "Od 15 minut brak znaku od Ciebie, wi\u0119c kurs z {pickup} (pasa\u017Cer: {rider}) trafi\u0142 do innych kierowc\xF3w."],
    "ride_taken_away.busy": ["Rezerwacja nie jest ju\u017C Twoja", "{when} z {pickup}: by\u0142e\u015B/a\u015B jeszcze w innym kursie, wi\u0119c trafi\u0142a do innych kierowc\xF3w."],
    "ride_ended.rider": ["{rider} ko\u0144czy kurs", "Przejazd do {dropoff} oznaczony jako zako\u0144czony \u2014 nikt nie nacisn\u0105\u0142 \u201EZako\u0144cz kurs\u201D. Cena bez zmian."],
    "ride_ended.system": ["Kurs zako\u0144czy\u0142 si\u0119 sam", "Telefon kierowcy d\u0142ugo nie dawa\u0142 znaku, wi\u0119c przejazd do {dropoff} oznaczono jako zako\u0144czony. Zobacz rachunek."],
    "ride_ended.driver_silent": ["Kurs zako\u0144czy\u0142 si\u0119 sam", "Tw\xF3j telefon d\u0142ugo nie dawa\u0142 znaku, wi\u0119c przejazd do {dropoff} oznaczono jako zako\u0144czony. Zobacz rachunek."],
    "ride_expired.busy": ["Rezerwacja wygas\u0142a", "{when} z {pickup}: by\u0142e\u015B/a\u015B jeszcze w innym kursie, wi\u0119c rezerwacja wygas\u0142a. Zarezerwuj ponownie, je\u015Bli nadal jej potrzebujesz."]
  }
};
var RIDE_NEWS = ["ride_cancelled", "ride_searching", "ride_expired", "ride_taken_away", "ride_ended"];
function pushMaxAgeMin(kind) {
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
function pushEventKey(kind) {
  switch (kind) {
    case "ride_time_asked":
    case "ride_time_accepted":
    case "ride_time_declined":
      return "to";
    // 2.25: nothing to say about a new time that has passed
    case "ride_late":
      return "etaAt";
    // 2.26: nor about someone late who is there by now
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
function pushEventPassed(kind, params, now) {
  const key = pushEventKey(kind);
  const v = key ? params?.[key] : null;
  if (v == null || v === "") return false;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) && t < now;
}
var PUSH_KINDS = Object.keys(TEXTS.en);
var UNKNOWN = {
  en: ["Siosia", "Something new for you \u2014 open Siosia."],
  pl: ["Siosia", "Co\u015B nowego dla Ciebie \u2014 otw\xF3rz Siosi\u0119."]
};
function moneyText(amount, currency, lang) {
  const l = lang === "pl" ? "pl" : "en";
  const n = Number(amount ?? 0);
  const num = new Intl.NumberFormat(loc(l), { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false }).format(Number.isFinite(n) ? n : 0);
  return currency ? `${num} ${currency}` : num;
}
function durationText(minutes, lang) {
  const l = lang === "pl" ? "pl" : "en";
  const m = Math.max(0, Math.round(Number(minutes ?? 0)));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  const hours = h ? l === "pl" ? `${h} godz.` : `${h} h` : "";
  return [hours, rest || !h ? `${rest} min` : ""].filter(Boolean).join(" ");
}
var CHAT_PUSH_CHARS = 80;
function kidsText(names, lang) {
  const l = lang === "pl" ? "pl" : "en";
  const list = (names ?? []).map((n) => String(n ?? "").trim()).filter(Boolean);
  if (list.length < 2) return list[0] ?? "";
  return `${list.slice(0, -1).join(", ")} ${l === "pl" ? "i" : "and"} ${list[list.length - 1]}`;
}
var WITH_KIDS = { en: (k) => `, with ${k}`, pl: (k) => `, z: ${k}` };
var OPEN_TEXTS = {
  en: { appt_expired: ["Nobody took it", "Nobody took your request: {service} {range}."] },
  pl: { appt_expired: ["Nikt si\u0119 nie zg\u0142osi\u0142", "Nikt nie przyj\u0105\u0142 Twojej pro\u015Bby: {service} {range}."] }
};
var NOT_HELD_TEXTS = {
  en: {
    appt_change_proposed: ["Did it take place? {service}", "{who} says {service} {fromrange} did not take place.{note}"],
    appt_change_accepted: ["{who} agreed: it did not take place", "{service} {fromrange} is left out of costs and settling up. Its rides stay as they were."],
    appt_change_declined: ["{who} says it took place", "{service} {fromrange} stays as it was."],
    appt_change_lapsed: ["Your proposal lapsed", "Nobody answered in time: {service} {fromrange} stays as it was."],
    appt_change_withdrawn: ["{who} withdrew \u201Cdid not take place\u201D", "{service} {fromrange} stays as it was."]
  },
  pl: {
    appt_change_proposed: ["Czy si\u0119 odby\u0142o? {service}", "{who} pisze, \u017Ce {service} {fromrange} si\u0119 nie odby\u0142o.{note}"],
    appt_change_accepted: ["{who} potwierdza: nie odby\u0142o si\u0119", "{service} {fromrange} nie liczy si\u0119 do koszt\xF3w ani rozlicze\u0144. Przejazdy zostaj\u0105 bez zmian."],
    appt_change_declined: ["{who} pisze, \u017Ce si\u0119 odby\u0142o", "{service} {fromrange} bez zmian."],
    appt_change_lapsed: ["Twoja propozycja wygas\u0142a", "Nikt nie odpowiedzia\u0142 w por\u0119: {service} {fromrange} bez zmian."],
    appt_change_withdrawn: ["{who} wycofuje \u201Enie odby\u0142o si\u0119\u201D", "{service} {fromrange} bez zmian."]
  }
};
var ENDED_TEXTS = {
  en: {
    provider: ["{client} is heading home", "Here around {eta}. {service} now ends at {endtime}.{ridehome}"],
    client: ["{service} now ends at {endtime}", "{provider} has been told: {client} is there around {eta}.{ridehome}"]
  },
  pl: {
    provider: ["{client} wraca do domu", "Na miejscu ok. {eta}. {service} ko\u0144czy si\u0119 teraz o {endtime}.{ridehome}"],
    client: ["{service} ko\u0144czy si\u0119 teraz o {endtime}", "{provider} ju\u017C wie: {client} b\u0119dzie na miejscu ok. {eta}.{ridehome}"]
  }
};
var TIME_TEXTS = {
  en: {
    "ride_time_asked.earlier": ["{who} asks for an earlier pickup", "{oldwhen} \u2192 {newtime}, from {pickup}. Accept or decline."],
    "ride_time_asked.now": ["{who} proposes a pickup time", "Pickup at {newtime}, from {pickup}. Accept or decline."],
    "ride_time_declined.now": ["{who} declined the new pickup time", "The ride from {pickup} goes on as before."],
    // 2.26: the one reminder, an unanswered ride for now, on time again, running late on a ride for now
    "ride_time_asked.again": ["Still waiting: {who} asks for a later pickup", "{oldwhen} \u2192 {newtime}, from {pickup}. Accept or decline."],
    "ride_time_asked.earlier.again": ["Still waiting: {who} asks for an earlier pickup", "{oldwhen} \u2192 {newtime}, from {pickup}. Accept or decline."],
    "ride_time_asked.now.again": ["Still waiting: {who} proposes a pickup time", "Pickup at {newtime}, from {pickup}. Accept or decline."],
    "ride_time_unanswered.now": ["No answer from {who}", "The ride from {pickup} goes on as before."],
    "ride_late.ontime": ["{who} will be on time after all", "{service} {when}: expected about {eta}."],
    "driver_late.now": ["{driver} is running late", "About {minutes} min late."]
  },
  pl: {
    "ride_time_asked.earlier": ["{who} prosi o wcze\u015Bniejszy odbi\xF3r", "{oldwhen} \u2192 {newtime}, z {pickup}. Zaakceptuj lub odrzu\u0107."],
    "ride_time_asked.now": ["{who} proponuje godzin\u0119 odbioru", "Odbi\xF3r o {newtime}, z {pickup}. Zaakceptuj lub odrzu\u0107."],
    "ride_time_declined.now": ["{who} odrzuca now\u0105 godzin\u0119 odbioru", "Kurs z {pickup} bez zmian."],
    "ride_time_asked.again": ["Przypomnienie: {who} prosi o p\xF3\u017Aniejszy odbi\xF3r", "{oldwhen} \u2192 {newtime}, z {pickup}. Zaakceptuj lub odrzu\u0107."],
    "ride_time_asked.earlier.again": ["Przypomnienie: {who} prosi o wcze\u015Bniejszy odbi\xF3r", "{oldwhen} \u2192 {newtime}, z {pickup}. Zaakceptuj lub odrzu\u0107."],
    "ride_time_asked.now.again": ["Przypomnienie: {who} proponuje godzin\u0119 odbioru", "Odbi\xF3r o {newtime}, z {pickup}. Zaakceptuj lub odrzu\u0107."],
    "ride_time_unanswered.now": ["Brak odpowiedzi: {who}", "Kurs z {pickup} bez zmian."],
    "ride_late.ontime": ["{who} jednak zd\u0105\u017Cy na czas", "{service} {when}: na miejscu ok. {eta}."],
    "driver_late.now": ["{driver} si\u0119 sp\xF3\u017Ani", "Sp\xF3\u017Anienie ok. {minutes} min."]
  }
};
var DROPPED_TEXTS = {
  en: ["Booking no longer yours", "{when} from {pickup}: the new time clashes with your other plans, so it went back to other drivers."],
  pl: ["Rezerwacja nie jest ju\u017C Twoja", "{when} z {pickup}: nowy termin koliduje z Twoimi innymi planami, wi\u0119c wraca do innych kierowc\xF3w."]
};
var CANCELLED_TEXTS = {
  en: {
    rider: ["Booking cancelled", "{when} from {pickup} was cancelled by the rider."],
    appointment_cancelled: ["Booking cancelled", "{when} from {pickup}: the appointment it was for was cancelled."],
    appointment_changed: ["Booking cancelled", "{when} from {pickup}: the appointment was changed and the new pickup is too soon, so the ride is off."]
  },
  pl: {
    rider: ["Rezerwacja anulowana", "{when} z {pickup} \u2014 pasa\u017Cer anulowa\u0142."],
    appointment_cancelled: ["Rezerwacja anulowana", "{when} z {pickup}: termin, na kt\xF3ry by\u0142 ten kurs, zosta\u0142 odwo\u0142any."],
    appointment_changed: ["Rezerwacja anulowana", "{when} z {pickup}: termin zmieniono, a nowa godzina odbioru jest zbyt bliska, wi\u0119c kurs odpada."]
  }
};
var SETTLED = {
  en: {
    received: (t) => `Your ${t} is marked received \u2014 you\u2019re square.`,
    paid: (t) => `${t} to you is marked paid \u2014 you\u2019re square.`,
    even: () => "Everything between you is marked settled \u2014 you\u2019re square."
  },
  pl: {
    received: (t) => `Twoja wp\u0142ata ${t} odnotowana \u2014 jeste\u015Bcie kwita.`,
    paid: (t) => `Zap\u0142ata ${t} dla Ciebie odnotowana \u2014 jeste\u015Bcie kwita.`,
    even: () => "Wszystko mi\u0119dzy Wami rozliczone \u2014 jeste\u015Bcie kwita."
  }
};
var CLOSED_TEXTS = {
  en: {
    joined: ["Your contract with {sender} ended", "{sender} joined the family of {family}. New requests follow the price list again (or that family's contract)."],
    joined_you: ["Your contract with {sender} ended", "{sender} joined your family \u2014 within a family there is no contract. Work inside the family is no longer settled up."],
    left: ["Your contract with {sender} ended", "{sender} left the family the contract was with. New requests follow the price list again."]
  },
  pl: {
    joined: ["Umowa z {sender} wygas\u0142a", "{sender} do\u0142\u0105cza do rodziny: {family}. Nowe pro\u015Bby zn\xF3w wed\u0142ug cennika (lub umowy tej rodziny)."],
    joined_you: ["Umowa z {sender} wygas\u0142a", "{sender} do\u0142\u0105cza do Twojej rodziny \u2014 w rodzinie nie ma umowy. Pracy w rodzinie si\u0119 nie rozlicza."],
    left: ["Umowa z {sender} wygas\u0142a", "{sender} opuszcza rodzin\u0119, z kt\xF3r\u0105 by\u0142a umowa. Nowe pro\u015Bby zn\xF3w wed\u0142ug cennika."]
  }
};
var CLOSED_PROPOSAL = { en: "The contract proposal with {sender} lapsed", pl: "Propozycja umowy z {sender} wygas\u0142a" };
var REMIND_PERIOD = {
  en: ["{sender} asks you to settle up", "{total} to pay for {period}. Once paid, tap \u201Cdobry Pancio\u201D in Settle up."],
  pl: ["{sender} prosi o rozliczenie", "Do zap\u0142aty {total} za {period}. Po zap\u0142acie stuknij \u201Edobry Pancio\u201D w Rozliczeniach."]
};
var SETTLED_PERIOD = {
  en: {
    received: "{sender} marked {period} as received: {total} ({items}).{rest} Tap to add a comment.",
    paid: "{sender} marked {period} as paid: {total} ({items}).{rest} Tap to add a comment.",
    even: "{sender} marked {period} as settled ({items}) \u2014 the two ways cancel out.{rest} Tap to add a comment."
  },
  pl: {
    received: "{sender} oznacza {period} jako otrzymane: {total} ({items}).{rest} Stuknij, aby doda\u0107 komentarz.",
    paid: "{sender} oznacza {period} jako zap\u0142acone: {total} ({items}).{rest} Stuknij, aby doda\u0107 komentarz.",
    even: "{sender} oznacza {period} jako rozliczone ({items}) \u2014 kwoty w obie strony si\u0119 znosz\u0105.{rest} Stuknij, aby doda\u0107 komentarz."
  }
};
function itemsText(n, lang) {
  const k = Math.max(0, Math.round(Number(n ?? 0)));
  if (lang !== "pl") return `${k} ${k === 1 ? "item" : "items"}`;
  const few = k % 10 >= 2 && k % 10 <= 4 && (k % 100 < 12 || k % 100 > 14);
  return `${k} ${k === 1 ? "pozycja" : few ? "pozycje" : "pozycji"}`;
}
function periodText(from, to, lang) {
  const l = lang === "pl" ? "pl" : "en";
  const ms = (d) => d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T12:00:00Z`) : null;
  const a = ms(from);
  const b = ms(to);
  if (a === null && b === null) return "";
  if (a === null || b === null || a === b) return dayMonth(a ?? b, l, "UTC");
  const [x, y] = a <= b ? [a, b] : [b, a];
  const sameMonth = (from ?? "").slice(0, 7) === (to ?? "").slice(0, 7);
  return sameMonth ? `${format(x, l, "UTC", { day: "numeric" })}\u2013${dayMonth(y, l, "UTC")}` : `${dayMonth(x, l, "UTC")} \u2013 ${dayMonth(y, l, "UTC")}`;
}
var SOMEONE = { en: "Someone", pl: "Kto\u015B" };
var WITH = { en: (o) => `With ${o}`, pl: (o) => `Z ${o}` };
var YOUR_OPEN = { en: "Your open request", pl: "Twoja otwarta pro\u015Bba" };
function pushText(kind, params, lang, tz, id) {
  const l = lang === "pl" ? "pl" : "en";
  const open = kind.startsWith("appt_") && (!!params.open || params.status === "open" || !params.provider && params.role !== "provider");
  const rideNews = RIDE_NEWS.includes(kind);
  const timeAsk = kind.startsWith("ride_time_");
  const newMs = toMs(params.to);
  const oldMs = toMs(params.from);
  const timeVariant = !timeAsk ? "" : oldMs === null ? "now" : newMs !== null && newMs < oldMs ? "earlier" : "";
  const variant = [
    timeVariant,
    kind === "ride_time_asked" && params.again ? "again" : "",
    kind === "ride_late" && !params.minutes ? "ontime" : "",
    kind === "driver_late" && toMs(params.etaAt) === null ? "now" : ""
  ].filter(Boolean).join(".");
  const [title, body] = (variant ? TIME_TEXTS[l][`${kind}.${variant}`] : void 0) ?? (open ? OPEN_TEXTS[l][kind] : void 0) ?? (kind === "booking_moved" && params.dropped ? DROPPED_TEXTS[l] : void 0) ?? (params.change === "not_held" ? NOT_HELD_TEXTS[l][kind] : void 0) ?? (kind === "client_coming" && params.ended ? ENDED_TEXTS[l][params.role === "client" ? "client" : "provider"] : void 0) ?? (kind === "booking_cancelled" && params.reason ? CANCELLED_TEXTS[l][params.reason] : void 0) ?? (kind === "pay_remind" && params.periodTo ? REMIND_PERIOD[l] : void 0) ?? (kind === "contract_closed" && params.reason && CLOSED_TEXTS[l][params.reason] ? [params.proposal ? CLOSED_PROPOSAL[l] : CLOSED_TEXTS[l][params.reason][0], CLOSED_TEXTS[l][params.reason][1]] : void 0) ?? (kind === "pay_settled" && params.periodTo ? [TEXTS[l].pay_settled[0], SETTLED_PERIOD[l][params.status === "received" || params.status === "paid" ? params.status : "even"]] : void 0) ?? (rideNews ? RIDE_TEXTS[l][`${kind}.${params.reason ?? ""}`] ?? RIDE_TEXTS[l][`${kind}.${params.by ?? ""}`] : void 0) ?? TEXTS[l][kind] ?? UNKNOWN[l];
  const ms = toMs(params.at);
  const series = !!params.rule && (kind === "appt_new" || kind === "appt_open" || kind === "appt_accepted" || kind === "appt_declined" || kind === "appt_expired");
  const status = params.status === "waiting" && open ? "open" : params.status;
  const withWho = params.other ? WITH[l](params.other) : status === "open" ? YOUR_OPEN[l] : "";
  const declined = (params.declined ?? []).map((d) => dayMonth(toMs(d), l, tz)).filter(Boolean);
  const total = (params.accepted ?? 0) + declined.length;
  const kids = params.role === "client" ? "" : kidsText(params.kids, l);
  const chat = (params.text ?? "").replace(/\s+/g, " ").trim();
  const cut = chat.length > CHAT_PUSH_CHARS ? `${chat.slice(0, CHAT_PUSH_CHARS).trimEnd()}\u2026` : chat;
  const fromMs = toMs(params.fromAt);
  const fromLen = fromMs !== null && toMs(params.fromEnd) !== null ? (toMs(params.fromEnd) - fromMs) / 6e4 : null;
  const newLen = params.minutes ?? (ms !== null && toMs(params.end) !== null ? (toMs(params.end) - ms) / 6e4 : null);
  const length = params.change === "length";
  const untilText = (end) => end === null ? "" : l === "pl" ? ` (do ${fmt(end, l, tz, false)})` : ` (until ${fmt(end, l, tz, false)})`;
  const vars = {
    sender: params.sender || SOMEONE[l],
    text: cut,
    // 2.5: an update's words, "📷" marking a photo — alone when there are no words.
    update: params.photo ? cut ? `${cut} \u{1F4F7}` : l === "pl" ? "\u{1F4F7} Zdj\u0119cie" : "\u{1F4F7} Photo" : cut,
    about: params.kid || params.service ? ` \xB7 ${params.kid || params.service}` : "",
    // 2.17 (FR-386): the event a General message is about — " · Childcare 3 Nov", " · Ride 3 Nov"
    topic: params.aboutKind === "ride" ? ` \xB7 ${l === "pl" ? "Przejazd" : "Ride"} ${dayMonth(ms, l, tz)}`.trimEnd() : params.aboutKind === "appt" ? ` \xB7 ${[params.service || params.serviceId || "", dayMonth(ms, l, tz)].filter(Boolean).join(" ")}` : "",
    // 2.12.3: a reaction — the emoji, and what it is on: a message's words in quotes, an update as above
    emoji: params.emoji ?? "",
    item: params.room ? cut ? l === "pl" ? `\u201E${cut}\u201D` : `\u201C${cut}\u201D` : "" : params.photo ? cut ? `${cut} \u{1F4F7}` : l === "pl" ? "\u{1F4F7} Zdj\u0119cie" : "\u{1F4F7} Photo" : cut,
    minutes: params.minutes === void 0 || params.minutes === null ? "" : String(params.minutes),
    duration: durationText(params.minutes, l),
    total: moneyText(params.total, params.currency, l),
    corrected: params.corrected ? l === "pl" ? " (czas poprawiony)" : " (time corrected)" : "",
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
    atplace: params.place ? ` \xB7 ${params.place}` : "",
    withplace: [withWho, params.place ?? ""].filter(Boolean).join(" \xB7 "),
    attime: params.time ? l === "pl" ? ` o ${fmt(toMs(params.time), l, tz, false)}` : ` at ${fmt(toMs(params.time), l, tz, false)}` : params.repeat ? l === "pl" ? " w ka\u017Cdym terminie" : " for every date" : "",
    status: apptStatusText(status, params.provider, l),
    rides: (params.rides ?? []).length ? ` ${(params.rides ?? []).map((r) => rideLineText(r, l)).join(" \xB7 ")}` : "",
    clashes: declined.length ? l === "pl" ? ` ${params.accepted} z ${total} potwierdzone; odrzucone: ${declined.join(", ")}` : ` ${params.accepted} of ${total} confirmed; declined: ${declined.join(", ")}` : "",
    newrange: length ? `${durationText(newLen, l)}${untilText(ms !== null && newLen !== null ? ms + newLen * 6e4 : toMs(params.end))}` : rangeText(params.at, params.end, l, tz),
    fromrange: length ? durationText(fromLen, l) : rangeText(params.fromAt, params.fromEnd, l, tz),
    // A place change: fromPlace is there (even "", an appointment that had none); the new place named.
    newplace: typeof params.fromPlace === "string" && params.place ? l === "pl" ? ` (${params.place})` : ` at ${params.place}` : "",
    note: cut ? l === "pl" ? ` \u201E${cut}\u201D` : ` \u201C${cut}\u201D` : "",
    was: fromMs !== null && fromMs !== ms ? l === "pl" ? ` (by\u0142o ${fmt(fromMs, l, tz, true)})` : ` (was ${fmt(fromMs, l, tz, true)})` : "",
    since: params.since ? dayMonth(Date.parse(`${params.since}T12:00:00Z`), l, tz) : "",
    count: params.count === void 0 || params.count === null ? "" : String(params.count),
    // 2.11 (FR-323): a dobry Pancio, as its receiver reads it — they paid, they got paid, or both ways
    settled: SETTLED[l][params.status === "received" || params.status === "paid" ? params.status : "even"](moneyText(params.total, params.currency, l)),
    // 2.16 (FR-368, FR-371): the period settled or asked for, how many items, and what stays open
    period: periodText(params.periodFrom ?? params.since, params.periodTo, l),
    items: itemsText(params.count, l),
    rest: params.rest !== void 0 && params.rest !== null && Number(params.rest) !== 0 ? params.restWeek ? l === "pl" ? ` ${moneyText(params.rest, params.currency, l)} z tego tygodnia jest jeszcze otwarte.` : ` ${moneyText(params.rest, params.currency, l)} from this week is still open.` : l === "pl" ? ` ${moneyText(params.rest, params.currency, l)} po ${periodText(params.periodTo, params.periodTo, l)} jest jeszcze otwarte.` : ` ${moneyText(params.rest, params.currency, l)} after ${periodText(params.periodTo, params.periodTo, l)} is still open.` : "",
    remaining: params.left !== void 0 && params.from !== void 0 ? l === "pl" ? ` Pozosta\u0142e terminy od ${dayMonth(toMs(params.from), l, tz)}: ${params.left}.` : ` From ${dayMonth(toMs(params.from), l, tz)}, ${params.left} left.` : ""
  };
  const tidy = (s) => kind === "chat_message" || kind === "session_update" || kind === "pay_comment" || kind === "reaction" || kind.startsWith("appt_change_") && !!cut ? s : s.replace(/\s+([.,])/g, "$1").replace(/\.\./g, ".").trim().replace(/^[.,·]\s*/, "");
  const fill = (s) => tidy(
    s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "").replace(/\s+/g, " ").trim()
  );
  const tag = timeAsk ? `time:${id ?? ""}` : kind === "chat_message" ? `chat:${params.room ?? id ?? ""}` : kind === "session_update" ? `update:${id ?? ""}` : kind === "client_coming" ? `coming:${id ?? ""}` : kind === "appt_summary" ? `summary:${id ?? ""}` : kind === "weekly_report" ? `report:${params.week ?? ""}` : kind === "appt_tip" || kind === "ride_tip" ? `tip:${id ?? ""}` : kind.startsWith("appt_change_") ? `change:${id ?? ""}` : kind === "reaction" ? `reaction:${params.messageId ?? params.updateId ?? id ?? ""}` : rideNews ? `ride:${id ?? ""}` : kind.startsWith("family_") ? "family" : kind.startsWith("contract_") ? "contract" : `${kind}:${id ?? ""}`;
  return { title: fill(title), body: fill(body), tag };
}
function pushUrl(kind, params, appointmentId, rideId) {
  if (kind === "chat_message") return params?.room ? `./?chat=${params.room}` : "./";
  if (kind === "session_update" || kind === "client_coming") return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  if (kind === "appt_summary" || kind === "appt_tip") return appointmentId ? `./?appointment=${appointmentId}` : "./?open=history";
  if (kind === "ride_tip" || kind === "ride_paid" || kind === "ride_unpaid" || kind === "ride_cancelled" || kind === "ride_expired" || kind === "ride_ended")
    return rideId && /^[\w-]{1,64}$/.test(rideId) ? `./?open=history&ride=${rideId}` : "./?open=history";
  if (kind === "contract_applied" && params?.contract && /^[\w-]{1,64}$/.test(params.contract)) return `./?open=family&contract=${params.contract}`;
  if (kind.startsWith("family_") || kind.startsWith("contract_")) return "./?open=family";
  if (kind === "weekly_report") return params?.week ? `./?open=report&week=${params.week}` : "./?open=report";
  if (kind.startsWith("pay_")) return params?.party ? `./?open=report&settle=${encodeURIComponent(params.party)}` : "./?open=report";
  if (kind.startsWith("appt_change_")) return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  if (kind === "booking_moved") return "./?open=planned";
  if (kind.startsWith("ride_time_")) return params?.booked ? "./?open=planned" : "./";
  if (kind === "ride_late") return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  if (kind === "sign_in") return "./?open=account";
  if (kind === "reaction") return params?.room ? `./?chat=${params.room}` : appointmentId ? `./?appointment=${appointmentId}` : "./";
  if (kind.startsWith("appt_")) return appointmentId ? `./?appointment=${appointmentId}` : "./?open=planned";
  return kind.startsWith("booking_") ? "./?open=planned" : "./";
}

// supabase/functions/push-dispatch/dispatch.ts
var missingFunction = (e) => {
  const err = e;
  return err?.code === "PGRST202" || /could not find the function/i.test(String(err?.message ?? ""));
};
async function claimRows(rpc, limit) {
  const two = await rpc("siosia_claim_push", { p_limit: limit, p_kinds: PUSH_KINDS });
  if (!two.error) return two.data ?? [];
  if (!missingFunction(two.error)) throw two.error;
  const one2 = await rpc("siosia_claim_push", { p_limit: limit });
  if (one2.error) throw one2.error;
  return one2.data ?? [];
}
var openUrl = (kind, params, appointmentId, rideId) => pushUrl(kind, params, appointmentId, rideId);
var MAX_ATTEMPTS = 5;
var CHAT_GRACE_MS = 2e3;
var SEND_TIMEOUT_MS = 1e4;
var RUN_BUDGET_MS = 6e4;
function rowAgeMs(row, now) {
  const queued = Date.parse(row.created_at ?? "");
  return Number.isFinite(queued) ? now - queued : null;
}
function tooOld(row, now) {
  if (pushEventPassed(row.kind, row.params, now)) return true;
  const age = rowAgeMs(row, now);
  return age !== null && age > pushMaxAgeMin(row.kind) * 6e4;
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function isRead(deps, messageId) {
  try {
    return await deps.isMessageRead(messageId);
  } catch {
    return false;
  }
}
async function sendWithTimeout(deps, sub, payload, ttlS) {
  const ctl = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(Object.assign(new Error("push send timed out"), { statusCode: 0, timeout: true }));
    }, SEND_TIMEOUT_MS);
  });
  try {
    await Promise.race([deps.send(sub, payload, { signal: ctl.signal, ttlS }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
async function one(deps, row, result) {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? sleep;
  const params = row.params ?? {};
  if (tooOld(row, now())) {
    if (deps.markDropped) await deps.markDropped(row.id, "too_old");
    else await deps.markSent(row.id);
    return "expired";
  }
  if (row.kind === "chat_message") {
    const queued = Date.parse(row.created_at ?? "");
    const left = Number.isFinite(queued) ? Math.min(CHAT_GRACE_MS, CHAT_GRACE_MS - (now() - queued)) : 0;
    if (left > 0) await wait(left);
    if (params.messageId && await isRead(deps, params.messageId)) {
      await deps.markSent(row.id);
      return "skipped";
    }
  }
  const text = pushText(row.kind, params, row.lang, row.tz, row.appointment_id ?? row.ride_id);
  const payload = JSON.stringify({
    ...text,
    url: openUrl(row.kind, params, row.appointment_id, row.ride_id),
    kind: row.kind,
    ...row.kind === "chat_message" && params.room ? { room: params.room } : {}
  });
  const age = rowAgeMs(row, now()) ?? 0;
  const ttlS = Math.max(60, Math.min(3600, Math.round((pushMaxAgeMin(row.kind) * 6e4 - Math.max(0, age)) / 1e3)));
  const subs = await deps.subscriptions(row.user_id);
  let delivered = 0;
  let retry = false;
  for (const sub of subs) {
    try {
      await sendWithTimeout(deps, sub, payload, ttlS);
      delivered++;
    } catch (e) {
      const status = e.statusCode ?? 0;
      if (status === 404 || status === 410) {
        try {
          await deps.dropSubscription(sub.endpoint);
        } catch {
        }
        result.dropped++;
      } else retry = true;
    }
  }
  if (delivered > 0 || subs.length === 0 || !retry || row.attempts >= MAX_ATTEMPTS) {
    await deps.markSent(row.id);
    return delivered > 0 ? "sent" : "done";
  }
  await deps.markFailed(row.id);
  return "failed";
}
async function dispatch(deps, limit = 100) {
  const result = { sent: 0, failed: 0, dropped: 0, skipped: 0, expired: 0, released: 0 };
  const now = deps.now ?? Date.now;
  const started = now();
  const rows = await deps.pending(limit);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (now() - started > RUN_BUDGET_MS) {
      for (const rest of rows.slice(i)) {
        try {
          if (deps.release) await deps.release(rest);
          else await deps.markFailed(rest.id);
          result.released++;
        } catch {
        }
      }
      break;
    }
    try {
      const outcome = await one(deps, row, result);
      if (outcome === "sent") result.sent++;
      else if (outcome === "failed") result.failed++;
      else if (outcome === "skipped") result.skipped++;
      else if (outcome === "expired") result.expired++;
    } catch {
      result.failed++;
      try {
        await deps.markFailed(row.id);
      } catch {
      }
    }
  }
  return result;
}

// supabase/functions/push-dispatch/index.ts
Deno.serve(async (req) => {
  const db = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  const { data: secrets, error: secretsError } = await db.from("app_secrets").select("push_secret, vapid_public, vapid_private").eq("id", 1).single();
  if (secretsError || !secrets?.push_secret || req.headers.get("x-push-secret") !== secrets.push_secret) {
    return new Response("forbidden", { status: 403 });
  }
  let pub = Deno.env.get("VAPID_PUBLIC_KEY") || secrets.vapid_public;
  let priv = Deno.env.get("VAPID_PRIVATE_KEY") || secrets.vapid_private;
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    await db.from("app_secrets").update({ vapid_public: keys.publicKey, vapid_private: keys.privateKey }).eq("id", 1).is("vapid_public", null);
    const { data: kept } = await db.from("app_secrets").select("vapid_public, vapid_private").eq("id", 1).single();
    pub = kept?.vapid_public ?? keys.publicKey;
    priv = kept?.vapid_private ?? keys.privateKey;
  }
  const { data: cfg } = await db.from("app_config").select("site_url, operator_contact").eq("id", 1).single();
  const contact = cfg?.operator_contact ?? "";
  const subject = Deno.env.get("VAPID_SUBJECT") || (/^[^@\s]+@[^@\s]+$/.test(contact) ? `mailto:${contact}` : "") || cfg?.site_url || "https://github.com/rlgdev/siosia";
  webpush.setVapidDetails(subject, pub, priv);
  const result = await dispatch({
    async pending(limit) {
      return claimRows((fn, args) => db.rpc(fn, args), limit);
    },
    async subscriptions(userId) {
      const { data, error } = await db.from("push_subscriptions").select("endpoint, p256dh, auth").eq("user_id", userId);
      if (error) throw error;
      return data ?? [];
    },
    async send(sub, payload, opts) {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, {
        TTL: opts?.ttlS ?? 3600,
        urgency: "high",
        timeout: 1e4
      });
    },
    async markSent(id) {
      const { error } = await db.from("push_outbox").update({ sent_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", id);
      if (error) throw error;
    },
    async markFailed(id) {
      await db.from("push_outbox").update({ claimed_at: null }).eq("id", id);
    },
    async markDropped(id, reason) {
      const at = (/* @__PURE__ */ new Date()).toISOString();
      const { error } = await db.from("push_outbox").update({ sent_at: at, dropped: reason }).eq("id", id);
      if (error) await db.from("push_outbox").update({ sent_at: at }).eq("id", id);
    },
    async release(row) {
      const { error } = await db.from("push_outbox").update({ claimed_at: null, attempts: Math.max(0, row.attempts - 1), next_attempt_at: null }).eq("id", row.id);
      if (error) await db.from("push_outbox").update({ claimed_at: null }).eq("id", row.id);
    },
    async dropSubscription(endpoint) {
      await db.from("push_subscriptions").delete().eq("endpoint", endpoint);
    },
    async isMessageRead(messageId) {
      const { data, error } = await db.from("messages").select("read_at").eq("id", messageId).maybeSingle();
      return !error && !!data?.read_at;
    }
  });
  return Response.json({ ...result, vapidPublicKey: pub });
});
