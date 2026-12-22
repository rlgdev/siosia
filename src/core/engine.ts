// Siosia server rules in TypeScript.
//
// This is the reference implementation of the server-side logic (spec §5 lifecycle, §6 dispatch,
// §7 guards). The mock backend runs it in the browser over localStorage; the Supabase backend runs
// the SQL twin in supabase/migrations/0001_siosia.sql. Unit and integration tests target this file,
// so any rule change must be made in BOTH places.
//
// Dispatch model ("ping + pull"): a new or re-dispatched request pings every online driver over
// realtime WITHOUT data; each driver's device answers with a heartbeat carrying its current coarse
// position as a parameter; the server creates an offer when that driver is eligible (§6). Driver
// positions are therefore never stored (FR-043) — they exist only as call arguments.

import type { PushKind, PushParams } from "../../supabase/functions/_shared/push-text";
import { DEFAULT_CONFIG, SERVER } from "./defaults";
import { computeFare, CUSTOM_PRICE_MAX } from "./fare";
import { isReaction, REACT_RATE_MS, REACT_RATE_N, REACTIONS } from "./reactions";
import { haversineKm, isValidLatLng } from "./geo";
import { isActive, rideOverdueMs } from "./lifecycle";
import { summarizeRatings } from "./rating";
import { addDays, addWeeksWallClock, localDate, localMidnight, weekOf } from "./time";
import { comingEndLength, isChildcare, RIDE_HOME_AFTER_MIN } from "./comingEnd";
import { askWindow, lateForStart, timeAskLive, timeAskMatches, timeBounds } from "./rideTime";
import { cents, priceFor, round2 } from "./money";
import {
  ServerError,
  type AppointmentStatus,
  type AppointmentView,
  type AttachedKid,
  type AttachedRide,
  type RideLate,
  type RideTimeAsk,
  type AttachedStatus,
  type CatalogEntry,
  type CatalogItem,
  type CatalogProvider,
  type ChangeInput,
  type ChangeKind,
  type ChangeTrace,
  type ChangePickup,
  type ChangeView,
  type ChatMessage,
  type ContractApplied,
  type ContractInput,
  type ContractPreview,
  type ContractRate,
  type FamilyPreview,
  type ContractStatus,
  type ContractView,
  type CostSummary,
  type FamilyInvite,
  type NotificationItem,
  type FamilyView,
  type ReportLine,
  type ReportSide,
  type DueLine,
  type DueItem,
  type ItemPay,
  type SettledItem,
  type SettleResult,
  type SettlementView,
  type WeeklyReport,
  type ChatRoom,
  type ChatThread,
  type ChatEntry,
  type ChatRoomEntry,
  type ChatTopic,
  type Conversation,
  type ConversationEvent,
  type ConversationTopic,
  type EventRoom,
  type HistoryPage,
  type TopicStatus,
  type SessionFeed,
  type SessionUpdate,
  type UpdateInput,
  type HistoryItem,
  type Kid,
  type KidInput,
  type Leg,
  type PartyRole,
  type Planned,
  type PublicParty,
  type Reaction,
  type PublicProvider,
  type RideTemplateInput,
  type ServiceRequestInput,
  type BookingInput,
  type DeploymentConfig,
  type DriverCancelReason,
  type Earnings,
  type LatLng,
  type Lang,
  type MyState,
  type OfferStatus,
  type OfferView,
  type OpenBooking,
  type Place,
  type Profile,
  type RatingSummary,
  type RideRequestInput,
  type Role,
  type RideStatus,
  type RideView,
  type CancelledBy,
  type Vehicle,
  type ViewerRole,
  type ServerErrorCode,
  type WhoAmI
} from "./types";

export interface UserRow {
  id: string;
  nickname: string;
  language: Lang;
  createdAt: number;
  riderCancels: number;
  driverCancels: number;
  lateCancels: number;
  deleted: boolean;
  /** Shared master profile this user joined through its link (rider only). */
  masterId?: string | null;
  /** 2.0: random id others see (never the user id), offered entries, My place. */
  publicId?: string;
  offers?: string[];
  home?: Place | null;
  /** 2.3: the photo's object path (never a URL — V46); null = none. */
  photoPath?: string | null;
  /** 2.9 (V72): when this phone last fetched its state (at most once a minute) — picks a master's phone in use. */
  seenAt?: number | null;
  /** 2.12 (FR-327): merged into this account — frozen (account_merged), its phone signs in. */
  mergedInto?: string | null;
}

/**
 * A master profile: a shared identity opened by a dedicated link. Every device that opens the link
 * becomes this profile (nickname, icon) in one role — a rider profile rides only, every ride at
 * `fixedFare`, starting from `pickup` / `dropoff`; a driver profile drives only, with `vehicle`.
 * (Supabase keeps these in master_profiles with only a hash of the token.)
 */
export interface MasterProfile {
  id: string;
  token: string;
  nickname: string;
  icon: string | null;
  fixedFare: number | null;
  /** Switched off: the link stops working, phones that joined only through it lose access. */
  active?: boolean;
  /** Default "rider". */
  role?: "rider" | "driver";
  pickup?: Place | null;
  dropoff?: Place | null;
  vehicle?: (Omit<Vehicle, "plate"> & { plate?: string }) | null;
  /** 2.0: catalog entries every phone on this profile offers (null = none besides rides). */
  offers?: string[] | null;
  /** 2.12 (FR-328): false = the link lets no new phone in; the profile and its phones stay. Default true. */
  joinable?: boolean;
}

/**
 * Master profiles of the in-browser demo (links: …?backend=mock#master=demo-master / demo-driver).
 * 2.15 (SEC-2): made-up profiles — public places in central Warsaw and a generic grey car, nothing of
 * anyone's real home or car, made-up nicknames (this ships in every build).
 */
export const DEMO_MASTERS: MasterProfile[] = [
  {
    id: "master",
    token: "demo-master",
    nickname: "Lena",
    icon: null,
    fixedFare: 18,
    role: "rider",
    pickup: { lat: 52.2318, lng: 21.006, label: "Plac Defilad 1, Warszawa" },
    dropoff: { lat: 52.24, lng: 21.017, label: "Krakowskie Przedmieście 26, Warszawa" }
  },
  {
    id: "driver",
    token: "demo-driver",
    nickname: "Marek",
    icon: "car",
    fixedFare: null,
    role: "driver",
    vehicle: { make: "Skoda", model: "Octavia", colour: "Szary", seats: 4 }
  }
];

export interface DriverRow {
  online: boolean;
  lastSeen: number;
  /** Standby: new requests are notified until then, even after the app went quiet. */
  standbyUntil?: number | null;
  /**
   * 2.18 (RIDE-5, V137): the booked ride whose start switched standby on; standby ends with it when it
   * is cancelled, expires or is taken away. Cleared when the driver goes online or offline themselves.
   */
  standbyRide?: string | null;
}

/** 2.18: a ride as it was before a change (Engine.rideNews compares). */
interface RideBefore {
  status: RideStatus;
  driverId: string | null;
  round: number;
}

export interface RideRow {
  id: string;
  riderId: string;
  driverId: string | null;
  status: RideStatus;
  pickup: Place;
  dropoff: Place;
  estKm: number;
  estMin: number;
  fare: number;
  currency: string;
  fareIsEstimate: boolean;
  actualKm: number | null;
  actualMin: number | null;
  requestedAt: number;
  dispatchStartedAt: number;
  acceptedAt: number | null;
  departedAt?: number | null;
  arrivedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  cancelledBy: CancelledBy | null;
  cancelReason: string | null;
  paid: boolean;
  collected: boolean;
  notifiedCount: number;
  redispatchCount: number;
  round: number;
  /** Drivers who cancelled this ride; they never get it again (§6). */
  excluded: string[];
  /** Booked pickup time for a ride booked in advance (status "scheduled" until it starts). */
  scheduledFor?: number | null;
  /** 2.0: part of an appointment (leg there / back); made by a series template; last summary. */
  appointmentId?: string | null;
  leg?: Leg | null;
  autoBooked?: boolean;
  apptSummary?: AttachedStatus | null;
  /** 2.21 (FR-414): booked for its passenger (the provider) by someone of the client's side; absent = by the passenger. */
  bookedBy?: string | null;
  /** 2.9 (FR-315): the rider's tip to the driver, and when. */
  tip?: number | null;
  tipAt?: number | null;
  /** 2.11 (FR-323): paid by a dobry Pancio — when, which, and how much it came to then. */
  settledAt?: number | null;
  settlementId?: string | null;
  settledAmount?: number | null;
  /** 2.16 (FR-372): when the rider marked it paid (they may take it back for 24 h). */
  paidAt?: number | null;
  /** Review of 2.16 (FR-372): when the rider took "paid" back — once per ride. */
  unpaidAt?: number | null;
  /** 2.25 (FR-420, V157): a new pickup time asked, with the driver and time it was asked about; live per timeAskLive. */
  timeAsk?: { id: string; to: number; from: number | null; by: Role; driver: string; at: number; until?: number; remind?: number | null } | null;
  /** 2.26 (FR-424, V161): "running late", with the driver and time it was said about; live per lateLive. */
  lateNote?: { min: number; at: number; driver: string; sched: number | null } | null;
}

/** 2.0: an appointment (one occurrence of a series, or a single one). */
export interface ApptRow {
  id: string;
  clientId: string;
  /** 2.1: null = an open request nobody has taken yet (V34). */
  providerId: string | null;
  serviceId: string;
  status: AppointmentStatus;
  startsAt: number;
  durationMin: number;
  place: Place | null;
  note: string;
  price: number | null;
  currency: string;
  requestedAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  cancelledBy: "client" | "provider" | "system" | null;
  cancelReason: string | null;
  /** Reminder slots already sent. */
  reminded: number[];
  seriesId: string | null;
  seq: number | null;
  /** 2.5 (FR-240): the client's heading-home notice — when they said so and when they expect to be there. */
  comingAt?: number | null;
  etaAt?: number | null;
  /** 2.20 (FR-413): who said so — the client or someone in their family; absent = the client. */
  comingBy?: string | null;
  /** 2.24 (V155): the length before heading home shortened it; null / absent = never shortened. */
  bookedMin?: number | null;
  /** 2.6 (FR-262, FR-270–272): the rate per hour the price came from, its contract, the provider's
   *  correction of the time, and whether the summary was announced. */
  rate?: number | null;
  contractId?: string | null;
  actualMin?: number | null;
  summarySent?: boolean;
  /** 2.12.2: the price is the client's custom payment — no contract reprices it. */
  customPrice?: boolean;
  /** 2.9 (FR-314): the client side's tip to the provider — how much, who gave it, when. */
  tip?: number | null;
  tipBy?: string | null;
  tipAt?: number | null;
  /** 2.11 (FR-323): paid by a dobry Pancio — when, which, and how much it came to then. */
  settledAt?: number | null;
  settlementId?: string | null;
  settledAmount?: number | null;
  /** 2.18 (FR-406, APT-9): when an accepted move put it in the past — its 24 h windows count from then. */
  recordedAt?: number | null;
  /** 2.18 (FR-409, APT-12): the legs of a series ride its passenger had no room for (they were told once). */
  ridesSkipped?: Leg[];
}

/**
 * 2.14 (FR-334–336): a proposed change of an appointment (Supabase: appointment_changes). A move
 * holds the appointment as it would be (start, length, place) and the proposer's new pickups; a
 * length change holds the minutes. At most one "proposed" per appointment.
 */
export interface ChangeRow {
  id: string;
  appointmentId: string;
  proposedBy: string;
  kind: ChangeKind;
  startsAt: number | null;
  durationMin: number | null;
  place: Place | null;
  minutes: number | null;
  pickups: ChangePickup[];
  note: string;
  status: "proposed" | "accepted" | "declined" | "withdrawn" | "expired" | "replaced";
  createdAt: number;
  /** When it lapses unanswered (fixed at proposing, like appointment_changes.expires_at). */
  expiresAt: number;
  answeredAt: number | null;
}

/** 2.14: a change as checked (the row's own fields). */
type ChangeDraft = Pick<ChangeRow, "kind" | "startsAt" | "durationMin" | "place" | "minutes" | "pickups" | "note">;

/**
 * 2.14 (FR-337, V92): what one attached ride does when a change is accepted. 2.14.2 (FR-346, V97):
 * "underway" = already handed to drivers or being driven — stays exactly as booked (a warning).
 */
interface RideEffect {
  r: RideRow;
  from: number;
  to: number;
  effect: "move" | "cancel" | "keep" | "underway";
  pickup: Place;
  dropoff: Place;
  estKm: number;
  estMin: number;
  fare: number;
  fareIsEstimate: boolean;
  placed: boolean;
  /** 2.18 (FR-408, APT-11): cancelled because the new places make it a 0 km trip. */
  zero?: boolean;
}

export interface StoredTemplate {
  passenger: PartyRole;
  leg: Leg;
  pickup: Place;
  dropoff: Place;
  offsetMin: number;
  estKm: number;
  estMin: number;
  fareIsEstimate: boolean;
}

/** 2.0: a repeating request; its occurrences are ApptRows with seriesId and seq. */
export interface SeriesRow {
  id: string;
  clientId: string;
  /** 2.1: null while the series is an open request. */
  providerId: string | null;
  serviceId: string;
  rule: "weekly" | "biweekly";
  firstStart: number;
  durationMin: number;
  count: number;
  until: number;
  place: Place | null;
  note: string;
  price: number | null;
  currency: string;
  status: "requested" | "answered" | "cancelled" | "expired";
  rideTemplates: StoredTemplate[];
  templatesAt: number | null;
  requestedAt: number;
  answeredAt: number | null;
}

export interface OfferRow {
  id: string;
  rideId: string;
  driverId: string;
  round: number;
  status: OfferStatus;
  createdAt: number;
  offeredAt: number | null;
  decidedAt: number | null;
  driverDistanceKm: number;
}

export interface RatingRow {
  /** Exactly one of rideId / appointmentId. */
  rideId?: string;
  appointmentId?: string;
  fromUser: string;
  toUser: string;
  stars: number;
  comment: string;
  createdAt: number;
}

/** 2.3: a kid's profile — an owner-only row (FR-200); the photo is an object path, never a URL. */
export interface KidRow {
  id: string;
  ownerId: string;
  name: string;
  photoPath: string | null;
  bornYear: number | null;
  note: string;
  createdAt: number;
}

/** 2.3: the provider's rating of a kid attached to a done appointment (one per appointment and kid). */
export interface KidRatingRow {
  appointmentId: string;
  kidId: string;
  fromUser: string;
  stars: number;
  comment: string;
  createdAt: number;
}

/** 2.3: a chat message; the room is ride:<id> or appt:<id> (FR-220); 2.17: or dm:<thread id>. */
export interface MessageRow {
  id: string;
  room: ChatRoom;
  sender: string;
  text: string;
  sentAt: number;
  readAt: number | null;
  /** 2.17 (FR-384): a General message's thread, and the event it is about (Supabase: direct_id, about_*). */
  directId?: string | null;
  aboutAppointment?: string | null;
  aboutRide?: string | null;
}

/** 2.17 (FR-382): the General thread of two people — a, b are accounts; every phone of each is a party. */
export interface DirectThreadRow {
  id: string;
  a: string;
  b: string;
  createdAt: number;
}

/**
 * 2.12.3 (FR-330): one person's reaction on one chat message or one session update — exactly one
 * of messageId / updateId (Supabase: reactions). emoji null = taken back: the row stays, so taking
 * it back and setting it again never notifies the author a second time (FR-331).
 */
export interface ReactionRow {
  messageId?: string;
  updateId?: string;
  userId: string;
  emoji: string | null;
  /** When it was first set, and when it last changed. */
  createdAt: number;
  at: number;
}

/** 2.5 (FR-230): a session update (Supabase: appointment_updates). */
export interface UpdateRow {
  id: string;
  appointmentId: string;
  author: string;
  /** The kid it is about (null = everyone) — the row, and the name as it was when posted. */
  kidId: string | null;
  kidName: string | null;
  text: string;
  photoPath: string | null;
  createdAt: number;
}

/** 2.6 (FR-250): a family (Supabase: families; its people in family_members). */
export interface FamilyRow {
  id: string;
  createdAt: number;
}

/** 2.6 (FR-250): an invitation into a family. */
export interface FamilyInviteRow {
  id: string;
  familyId: string;
  fromUser: string;
  toUser: string;
  status: "pending" | "joined" | "declined" | "withdrawn" | "expired";
  createdAt: number;
  answeredAt: number | null;
}

/** 2.6 (FR-260): rates per hour agreed between a family and a provider. */
export interface ContractRow {
  id: string;
  familyId: string;
  providerId: string;
  version: number;
  status: ContractStatus;
  rates: ContractRate[];
  note: string;
  currency: string;
  proposedBy: string;
  /** Which side proposed (the proposer may leave the family later). */
  proposedSide: "family" | "provider";
  createdAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  endedBy: string | null;
  /** 2.16 (FR-377): the last "Apply to past appointments" that changed something (Supabase: applied_*). */
  applied?: { at: number; from: string; by: string; items: { id: string; before: number; after: number }[] } | null;
}

export interface DbState {
  version: 1;
  seq: number;
  users: Record<string, UserRow>;
  vehicles: Record<string, Vehicle>;
  drivers: Record<string, DriverRow>;
  /** user id → device ids that entered the invite code (FR-007). */
  members: Record<string, string[]>;
  /** user id → device id → master profile, for devices that joined through a master link. */
  linkMembers?: Record<string, Record<string, string>>;
  rides: Record<string, RideRow>;
  offers: Record<string, OfferRow>;
  ratings: RatingRow[];
  inviteFails: Record<string, number[]>;
  /** "Move to the app" codes (normalised, no dash) → owner and expiry. Supabase keeps a hash. */
  transfers?: Record<string, { userId: string; expiresAt: number }>;
  /** 2.0 */
  appointments?: Record<string, ApptRow>;
  series?: Record<string, SeriesRow>;
  /** 2.3 (optional: demo databases saved before 2.3 lack them) */
  kids?: Record<string, KidRow>;
  /** appointment id → the client's kids attached to it (FR-201). */
  appointmentKids?: Record<string, string[]>;
  kidRatings?: KidRatingRow[];
  messages?: MessageRow[];
  /** 2.17 (optional: demo databases saved before 2.17 lack it) — General threads by id. */
  directThreads?: Record<string, DirectThreadRow>;
  /** The demo's "bucket": object path → data URL (Supabase keeps the object in Storage). */
  photos?: Record<string, string>;
  /** user id → room → when they last had that thread open and visible (FR-222; Supabase: chat_presence). */
  chatPresence?: Record<string, Record<string, number>>;
  /** 2.5 (optional: demo databases saved before 2.5 lack it) */
  updates?: UpdateRow[];
  /** 2.12.3 (optional: demo databases saved before 2.12.3 lack it) */
  reactions?: ReactionRow[];
  /** 2.6 (optional: demo databases saved before 2.6 lack them) */
  families?: Record<string, FamilyRow>;
  /** user id → their family (a member is in at most one). */
  familyMembers?: Record<string, { familyId: string; joinedAt: number }>;
  familyInvites?: FamilyInviteRow[];
  contracts?: Record<string, ContractRow>;
  /** The Monday ("YYYY-MM-DD") whose weekly_report notifications went out (Supabase: app_config.report_week). */
  reportWeek?: string | null;
  /** 2.7 (V66): users who joined with the test invite code — the sandbox (Supabase: memberships.sandbox). */
  sandbox?: Record<string, boolean>;
  /** 2.8 (V69): personal invite links by token (Supabase keeps a SHA-256 of the token). */
  memberInvites?: Record<string, MemberInviteRow>;
  /** 2.9 (V73): every notification a member got (but chat messages), for the bell. */
  notifications?: NotificationRow[];
  /** 2.11 (FR-322–324): reminders to pay and dobry Pancios (Supabase: settlements). */
  settlements?: SettlementRow[];
  /** 2.16 (FR-366): what each dobry Pancio settled, item by item (Supabase: settlement_items). */
  settlementItems?: SettlementItemRow[];
  /** 2.14 (FR-334–337): change proposals (Supabase: appointment_changes). */
  changes?: Record<string, ChangeRow>;
}

/**
 * 2.11 (FR-322–324, V78–V80): a reminder to pay ("remind") or a dobry Pancio ("settle") from one side
 * to another. Sides are keys: "f:<family>" or "p:<master profile, else the user>". `amount` is the
 * net as the presser's side saw it (above 0: the other side owed them); `withUser` is the person on
 * the other side it went to.
 */
export interface SettlementRow {
  id: string;
  kind: "remind" | "settle";
  byUser: string;
  withUser: string;
  fromParty: string;
  toParty: string;
  amount: number;
  itemCount: number;
  createdAt: number;
  comment: string | null;
  commentBy: string | null;
  commentAt: number | null;
  /** 2.16 (FR-366): a dobry Pancio's period — the oldest item covered and the chosen day (null =
   *  everything; a reminder: the day it named) — and the two ways before netting. */
  periodFrom?: string | null;
  periodTo?: string | null;
  amountIn?: number | null;
  amountOut?: number | null;
}

/** 2.16 (FR-366): one item a dobry Pancio settled and the amount settled then, signed as the settlement's (Supabase: settlement_items). */
export interface SettlementItemRow {
  settlementId: string;
  appointmentId: string | null;
  rideId: string | null;
  amount: number;
}

/** 2.11: one unpaid appointment or ride, seen from my side (V78). */
interface Owing {
  /** The person on the other side, and their side's key. */
  other: string;
  side: string;
  theyOwe: boolean;
  rides: boolean;
  amount: number;
  at: number;
  item: ApptRow | RideRow;
}

/** 2.9 (FR-311): a kept notification (Supabase: notifications). */
export interface NotificationRow {
  id: string;
  userId: string;
  kind: PushKind;
  params: PushParams;
  rideId: string | null;
  appointmentId: string | null;
  createdAt: number;
  readAt: number | null;
}

/** 2.8 (FR-301): a personal link into Siosia, made by a member; works once within 14 days. */
export interface MemberInviteRow {
  fromUser: string;
  createdAt: number;
  expiresAt: number;
  usedBy: string | null;
  usedAt: number | null;
  /** The family invitation that follows the newcomer's first profile went out. */
  familySent: boolean;
}

/** Transfer codes: 8 characters without look-alikes (no I, O, 0, 1), shown as XXXX-XXXX. */
export const TRANSFER_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const normalizeTransfer = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function emptyDb(): DbState {
  return {
    version: 1,
    seq: 0,
    users: {},
    vehicles: {},
    drivers: {},
    members: {},
    rides: {},
    offers: {},
    ratings: [],
    inviteFails: {},
    appointments: {},
    series: {},
    kids: {},
    appointmentKids: {},
    kidRatings: [],
    messages: [],
    photos: {},
    chatPresence: {},
    updates: [],
    reactions: [],
    families: {},
    familyMembers: {},
    familyInvites: [],
    contracts: {},
    reportWeek: null
  };
}

export interface EngineConfig extends DeploymentConfig {
  /** Plain invite code for the mock backend; null = no invite needed. (Supabase stores only a hash.) */
  inviteCode: string | null;
  /** 2.7 (V66): the test invite code — who joins with it is in the sandbox; null/absent = none. */
  testInviteCode?: string | null;
  /** Master profiles and their link tokens (mock only; Supabase stores token hashes). */
  masters?: MasterProfile[];
}

/** A notification for one user (Supabase: push_outbox → Web Push; demo: shown by the browser). */
export interface PushEvent {
  userId: string;
  kind: PushKind;
  rideId: string | null;
  /** 2.0: appointment notifications are tagged with the appointment. */
  appointmentId?: string | null;
  params: PushParams;
}

/** 2.3: a chat message for one party's live thread (→ "chat" on topic user:<id>, Supabase: siosia_notify). */
export interface ChatDelivery {
  userId: string;
  room: ChatRoom;
  message: ChatMessage;
}

/** 2.3: a chat room as the server sees it: its two parties, whether sending is still allowed, and what it belongs to (the push tag). */
interface RoomInfo {
  parties: string[];
  open: boolean;
  rideId: string | null;
  appointmentId: string | null;
  /** 2.17: a General thread — its parties are people (every phone of each). */
  directId: string | null;
}

/** 2.17: a room this account shares with a person (twin of siosia_rooms_with). */
interface SharedRoom {
  room: ChatRoom;
  kind: "appointment" | "ride" | "general";
  rideId: string | null;
  appointmentId: string | null;
  directId: string | null;
  open: boolean;
  /** The event's start (a ride: booked, else requested), a thread's start. */
  at: number;
}

export interface Effects {
  /** Users whose state changed (→ realtime "changed" on topic user:<id>). */
  notify: Set<string>;
  /** A request opened or re-opened (→ data-less "ping" on topic "drivers"). */
  pingDrivers: boolean;
  /** Notifications to send (only users who turned them on get them). */
  push: PushEvent[];
  /** 2.3: messages to deliver live, one per party (the sender's other tabs included). */
  chat: ChatDelivery[];
}

export const normalizeInvite = (code: string) => code.trim().toUpperCase().replace(/\s+/g, "");

const NICK_RE = /^.{2,20}$/u;
/** A car paint as #rrggbb (any case in, stored lower case; twin of the check in siosia_set_car_colour). */
const PAINT_RE = /^#[0-9a-f]{6}$/i;
/** 2.3 limits (twins of the checks in the SQL kid, photo and chat functions). */
const KIDS_MAX = 8;
const KID_NAME_MAX = 30;
const KID_NOTE_MAX = 200;
const KID_BORN_MIN = 1900;
const CHAT_TEXT_MAX = 500;
/** At most 30 messages per room per sender per 10 minutes (FR-225). */
const CHAT_RATE_N = 30;
const CHAT_RATE_MS = 10 * 60_000;
/** Sending stays open this long after the ride / appointment ended (FR-223). */
const CHAT_AFTER_END_MS = 24 * 3600_000;
/** 2.15 (FR-349): the Messages list names at most this many people (siosia_chats). */
export const CHATS_MAX = 50;
/** 2.17 (FR-385): a conversation page — 50 messages by default, 1–200 (siosia_conversation). */
export const CONVERSATION_PAGE = 50;
const CONVERSATION_PAGE_MAX = 200;
/** 2.17 part 2 (FR-392): a History page — 50 by default (SERVER.historyLimit), at most 200 (siosia_timeline_page). */
const HISTORY_PAGE_MAX = 200;
/**
 * Someone seen in a room this recently has the thread open (the app stamps it on opening and every
 * 20 s while visible) and gets no notification for it (FR-222; twin of the 45 s in siosia_send_message).
 */
const CHAT_PRESENCE_MS = 45_000;
/** A photo as uploaded: a JPEG data URL; the app resizes to ≤ 150 KB, base64 adds a third (FR-210). */
const PHOTO_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;
const PHOTO_MAX_CHARS = 220_000;
/** 2.5 (FR-230, FR-240, V54, V56): the feed opens 30 min before the start and closes 7 days after the
 *  end; the heading-home notice is for the live session (until 2 h after the end); 60 updates per
 *  author per appointment per hour; at most 600 minutes away (twins of siosia_feed_open and co.). */
const FEED_BEFORE_MS = 30 * 60_000;
const FEED_AFTER_MS = 7 * 24 * 3600_000;
const FEED_RATE_N = 60;
const FEED_RATE_MS = 3600_000;
const COMING_AFTER_MS = 2 * 3600_000;
const COMING_MAX_MIN = 600;
/** A heading-home notice repeated within this long rings no second time (the screen still updates). */
const COMING_PUSH_GAP_MS = 60_000;
/** 2.6 (FR-250–282) limits, twins of the SQL checks: family size, invitation life, contract lines and
 *  rates, the time correction window and range, how far back a report goes, when the weekly push goes. */
const FAMILY_MAX = 6;
const INVITE_MS = 7 * 86_400_000;
const CONTRACT_LINES_MAX = 12;
const RATE_MAX = 10_000;
const NOTE_MAX = 200;
const ACTUAL_MIN = 15;
const ACTUAL_MAX = 1440;
const REPORT_WEEKS = 52;
/** 2.8 (V69): invite links — 14 days, at most 10 open per member (twins of siosia_create_member_invite). */
const MEMBER_INVITE_MS = 14 * 86_400_000;
const MEMBER_INVITES_MAX = 10;
/** 2.9 (V73): the bell keeps 60 days, at most 200 per member, and lists the newest 50. */
const NOTIF_KEEP_MS = 60 * 86_400_000;
const NOTIF_MAX = 200;
const NOTIF_LIST = 50;
const REPORT_HOUR = 8;
/** 2.11 (V79, V80): one reminder per side and 12 hours; settlements listed for 90 days, 10 at most;
 *  a comment once, 1–280 characters, within 30 days. */
const REMIND_MS = 12 * 3600_000;
const SETTLE_LIST_MS = 90 * 86_400_000;
const SETTLE_LIST = 10;
const COMMENT_MAX = 280;
const COMMENT_MS = 30 * 86_400_000;
/** 2.16 (FR-372): the rider's "Mark as paid" may be taken back this long after pressing it. */
const PAID_UNDO_MS = 24 * 3600_000;
/** 2.16 (PAY-13, V112): money to the cent and prices per hour exactly as round(x::numeric, 2) (money.ts). */
export { cents };
/** 2.9 (V74): a tip is 1–1000 after an appointment (within 7 days of its end), 1–500 after a ride. */
const TIP_APPT_MAX = 1000;
const TIP_RIDE_MAX = 500;
const TIP_APPT_MS = 7 * 86_400_000;
const tipAmount = (amount: number, max: number): number => {
  const v = typeof amount === "number" && Number.isFinite(amount) ? round2(amount) : NaN;
  if (!(v >= 1 && v <= max)) throw new ServerError("bad_input");
  return v;
};
/** Trims the whitespace a keyboard produces, the same set as the SQL btrim(…, E' \t\n\r\f' || chr(11)) (V19). */
const trimWs = (s: string): string => s.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "");
/** 2.17: a stable tie-break on ids / rooms (plain string order). */
const byId = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

export class Engine {
  readonly effects: Effects = { notify: new Set(), pingDrivers: false, push: [], chat: [] };
  private readonly cfg: EngineConfig;

  constructor(
    private readonly db: DbState,
    cfg: Partial<EngineConfig>,
    private readonly now: number
  ) {
    this.cfg = { ...DEFAULT_CONFIG, inviteCode: null, masters: [], ...cfg };
  }

  // ---------- identity ----------

  isMember(uid: string, deviceId?: string): boolean {
    if (this.cfg.inviteCode === null) return true;
    const devices = this.db.members[uid] ?? [];
    if (deviceId ? devices.includes(deviceId) : devices.length > 0) return true;
    // A master link counts only while that master profile is switched on.
    const links = Object.entries(this.db.linkMembers?.[uid] ?? {}).filter(([, m]) => this.masterDef(m)?.active !== false && !!this.masterDef(m));
    return deviceId ? links.some(([d]) => d === deviceId) : links.length > 0;
  }

  join(uid: string, code: string, deviceId: string): void {
    this.refuseMerged(uid);
    if (this.cfg.inviteCode === null) return;
    const fails = (this.db.inviteFails[uid] ?? []).filter((t) => this.now - t < 3600_000);
    if (fails.length >= 10) throw new ServerError("rate_limited");
    // 2.7 (V66): the test code admits too, into the sandbox (once in it, an account stays there).
    const test = !!this.cfg.testInviteCode && normalizeInvite(code) === normalizeInvite(this.cfg.testInviteCode);
    if (!test && normalizeInvite(code) !== normalizeInvite(this.cfg.inviteCode)) {
      this.db.inviteFails[uid] = [...fails, this.now];
      throw new ServerError("bad_invite");
    }
    const devices = this.db.members[uid] ?? [];
    if (!devices.includes(deviceId) && this.deviceRoom(uid, deviceId)) this.db.members[uid] = [...devices, deviceId];
    if (test) (this.db.sandbox ??= {})[uid] = true;
  }

  /** 2.7 (V66): a test account (joined with the test invite code). */
  private sandboxOf(uid: string | null): boolean {
    return !!uid && !!this.db.sandbox?.[uid];
  }

  /**
   * 2.7 (V67): a master profile's phones are one person in the member list and the catalog — its
   * newest account stands for it, and its own other phones do not list it (twin of siosia_listed).
   */
  private listed(uid: string, viewer: string): boolean {
    const m = this.linkedMaster(uid);
    if (!m) return true;
    if (this.linkedMaster(viewer) === m) return false;
    // 2.9 (V72): the phone seen most recently (else the newest) stands for the master profile.
    const u = this.db.users[uid];
    const key = (x: UserRow) => [x.seenAt ?? x.createdAt, x.createdAt] as const;
    const [s0, c0] = key(u);
    return !Object.values(this.db.users).some((o) => {
      if (o.id === uid || o.deleted || o.masterId !== m || !this.isMember(o.id) || !this.sameRealm(viewer, o.id)) return false;
      const [s, c] = key(o);
      return s > s0 || (s === s0 && (c > c0 || (c === c0 && o.id > uid)));
    });
  }

  /** 2.9 (V72): the phones of one master profile are one person (contracts, family invitations). */
  private samePerson(a: string | null, b: string | null): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    const m = this.linkedMaster(a);
    return !!m && m === this.linkedMaster(b);
  }

  /** 2.9 (V72): every phone (account) of this person — the master profile's members, else just them. */
  private personAccounts(uid: string): string[] {
    const m = this.linkedMaster(uid);
    if (!m) return [uid];
    const all = Object.values(this.db.users)
      .filter((u) => !u.deleted && u.masterId === m && this.isMember(u.id))
      .map((u) => u.id);
    return all.includes(uid) ? all : [uid, ...all];
  }

  /** 2.7 (V66): two accounts that may find and reach each other — both real or both test. */
  private sameRealm(a: string | null, b: string | null): boolean {
    return this.sandboxOf(a) === this.sandboxOf(b);
  }

  /**
   * Opens a master profile from its link: this device's user becomes that profile (nickname, icon,
   * fixed fare, rider only). The link replaces the invite code. Wrong tokens count as failed
   * invite attempts (same rate limit).
   */
  joinMaster(uid: string, token: string, deviceId: string, language: Lang, replace = false): Profile & { noop?: boolean } {
    this.refuseMerged(uid);
    if (!deviceId || deviceId.length > 80) throw new ServerError("bad_input");
    const fails = (this.db.inviteFails[uid] ?? []).filter((t) => this.now - t < 3600_000);
    if (fails.length >= 10) throw new ServerError("rate_limited");
    const m = (this.cfg.masters ?? []).find((x) => x.token === token.trim() && x.active !== false);
    if (!m) {
      this.db.inviteFails[uid] = [...fails, this.now];
      throw new ServerError("bad_link");
    }
    // 2.12 (FR-328): a closed link — a phone already on the profile changes nothing; anyone else gets
    // bad_link, never counted as a failed attempt (an old bookmark must not lock anyone out).
    if (m.joinable === false) {
      const me = this.db.users[uid];
      if (me && !me.deleted && me.masterId === m.id) return { ...this.getProfile(uid)!, noop: true };
      throw new ServerError("bad_link");
    }
    this.sweep();
    if (this.activeDriverRideOf(uid)) throw new ServerError("active_trip");
    const active = this.activeRideOf(uid);
    if (active && active.riderId === uid) throw new ServerError("active_ride");
    // Replacing another profile on this account needs the user's explicit confirmation.
    const existing = this.db.users[uid];
    if (!replace && existing && !existing.deleted && (existing.masterId ?? null) !== m.id) throw new ServerError("has_profile");
    this.goOffline(uid);
    // Review of 2.17 (V126): a phone that becomes another person leaves its General threads with the
    // person it was — another phone of its old master profile takes them; with none (a profile of its
    // own, or the last phone) they go, as when a profile is deleted. Twin of siosia_join_master.
    if (existing && !existing.deleted && (existing.masterId ?? null) !== m.id) {
      const old = existing.masterId ?? null;
      const keep = old
        ? Object.values(this.db.users)
            .filter((u) => u.id !== uid && !u.deleted && u.masterId === old && this.isMember(u.id))
            .sort((x, y) => x.createdAt - y.createdAt || byId(x.id, y.id))[0]
        : undefined;
      if (keep) this.moveThreads(uid, keep.id);
      else for (const t of Object.values(this.db.directThreads ?? {})) if (t.a === uid || t.b === uid) this.dropThread(t.id);
    }
    if (!(this.db.members[uid] ?? []).includes(deviceId) && this.deviceRoom(uid, deviceId)) {
      const links = (this.db.linkMembers ??= {});
      links[uid] = { ...(links[uid] ?? {}), [deviceId]: m.id };
    }
    this.db.users[uid] = existing
      ? { ...existing, nickname: m.nickname, masterId: m.id, deleted: false }
      : { id: uid, nickname: m.nickname, language: language === "pl" ? "pl" : "en", createdAt: this.now, riderCancels: 0, driverCancels: 0, lateCancels: 0, deleted: false, masterId: m.id, publicId: randomPublicId() };
    // A driver profile with a complete vehicle (plate included) puts it on this account (a paint
    // chosen earlier stays, as in siosia_apply_master_vehicle).
    const v = m.role === "driver" ? m.vehicle : null;
    if (v?.plate) this.db.vehicles[uid] = { ...v, plate: v.plate.toUpperCase(), paint: this.db.vehicles[uid]?.paint ?? null };
    this.effects.notify.add(uid);
    return this.getProfile(uid)!;
  }

  private masterDef(id: string | null | undefined): MasterProfile | null {
    return id ? (this.cfg.masters ?? []).find((m) => m.id === id) ?? null : null;
  }

  // ---------- moving a profile to another app / phone (iOS Home Screen apps have own storage) ----------

  /** A one-time code that lets another app or phone take over this profile (30 min). */
  createTransfer(uid: string): { code: string; expiresAt: number } {
    this.requireUser(uid);
    const all = (this.db.transfers ??= {});
    for (const [k, t] of Object.entries(all)) if (t.userId === uid || t.expiresAt <= this.now) delete all[k];
    let raw = "";
    for (let i = 0; i < 8; i++) raw += TRANSFER_ALPHABET[Math.floor(Math.random() * TRANSFER_ALPHABET.length)];
    const expiresAt = this.now + SERVER.transferS * 1000;
    all[raw] = { userId: uid, expiresAt };
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
  }

  /**
   * Redeems a code on this app/phone: its profile, vehicle, history, ratings and master link move
   * to this account (the old app starts fresh). Another profile here is merged into it only after
   * the user confirms (`replace`). Wrong codes count as failed invite attempts.
   */
  redeemTransfer(uid: string, code: string, deviceId: string, replace = false): Profile {
    this.refuseMerged(uid);
    if (!deviceId || deviceId.length > 80) throw new ServerError("bad_input");
    const fails = (this.db.inviteFails[uid] ?? []).filter((t) => this.now - t < 3600_000);
    if (fails.length >= 10) throw new ServerError("rate_limited");
    const key = normalizeTransfer(code);
    const t = this.db.transfers?.[key];
    const old = t && t.expiresAt > this.now ? t.userId : null;
    if (!old || !this.db.users[old] || this.db.users[old].deleted || !this.isMember(old)) {
      this.db.inviteFails[uid] = [...fails, this.now];
      throw new ServerError("bad_transfer");
    }
    // 2.12 (V86): an account others were merged into never moves by a move code — that phone signs in;
    // and one others were merged into never takes a move code — it merges instead (keeps both).
    const mergedInto = (x: string) => Object.values(this.db.users).some((u) => u.mergedInto === x);
    if (old !== uid && mergedInto(old)) throw new ServerError("sign_in_instead");
    if (old === uid) {
      delete this.db.transfers![key];
      return this.getProfile(uid)!;
    }
    if (mergedInto(uid)) throw new ServerError("use_merge");
    this.sweep();
    if (this.activeRideOf(old) || this.activeRideOf(uid)) throw new ServerError("active_ride");
    const mine = this.db.users[uid];
    if (!replace && mine && !mine.deleted) throw new ServerError("has_profile");
    this.goOffline(old);
    this.goOffline(uid);
    for (const r of Object.values(this.db.rides)) {
      if (r.riderId === old) r.riderId = uid;
      if (r.bookedBy === old) r.bookedBy = uid; // 2.21
      if (r.driverId === old) r.driverId = uid;
      r.excluded = r.excluded.map((x) => (x === old ? uid : x));
    }
    for (const a of [...Object.values(this.db.appointments ?? {}), ...Object.values(this.db.series ?? {})]) {
      if (a.clientId === old) a.clientId = uid;
      if (a.providerId === old) a.providerId = uid;
      if ("tipBy" in a && a.tipBy === old) a.tipBy = uid; // 2.9
      if ("comingBy" in a && a.comingBy === old) a.comingBy = uid; // 2.20
    }
    for (const c of Object.values(this.db.changes ?? {})) if (c.proposedBy === old) c.proposedBy = uid; // 2.14
    // Both accounts may hold a card for the same ride, or have rated the same ride: keep the new one.
    for (const [k, o] of Object.entries(this.db.offers))
      if (o.driverId === old && Object.values(this.db.offers).some((n) => n.driverId === uid && n.rideId === o.rideId && n.round === o.round))
        delete this.db.offers[k];
    this.db.ratings = this.db.ratings.filter((g) => !(g.fromUser === old && this.db.ratings.some((n) => n.fromUser === uid && ratingKey(n) === ratingKey(g))));
    for (const o of Object.values(this.db.offers)) if (o.driverId === old) o.driverId = uid;
    for (const g of this.db.ratings) {
      if (g.fromUser === old) g.fromUser = uid;
      if (g.toUser === old) g.toUser = uid;
    }
    // 2.3 (V49): the kid ratings given, the messages sent and the chat presence move too and, like
    // rides and ratings, a replaced profile's own rows of those merge (its presence yields to the
    // newer stamp). The kids move too, but a replaced profile is a deleted one (FR-200): its own
    // kids go first, photos included, and the providers who expect them hear (deleteKid). The photos
    // follow their rows — the paths hold no user id — and the old account's photo comes with its
    // user row, so a photo of the replaced profile is dropped.
    for (const k of Object.values(this.db.kids ?? {})) if (k.ownerId === uid) this.deleteKid(k);
    for (const k of Object.values(this.db.kids ?? {})) if (k.ownerId === old) k.ownerId = uid;
    for (const g of this.db.kidRatings ?? []) if (g.fromUser === old) g.fromUser = uid;
    for (const m of this.db.messages ?? []) if (m.sender === old) m.sender = uid;
    this.moveThreads(old, uid); // 2.17 (V126): the General threads, duplicates joined
    for (const u of this.db.updates ?? []) if (u.author === old) u.author = uid; // 2.5 (FR-235)
    this.moveReactions(old, uid); // 2.12.3: the new account's reaction on the same item stays
    // 2.6: a replaced profile leaves its family first (as a deleted one would); then the family,
    // the invitations and the contracts follow the account.
    if (mine && !mine.deleted) this.dropFromFamilies(uid);
    const fm = this.db.familyMembers;
    if (fm?.[old]) {
      fm[uid] = fm[old];
      delete fm[old];
    }
    for (const i of this.db.familyInvites ?? []) {
      if (i.fromUser === old) i.fromUser = uid;
      if (i.toUser === old) i.toUser = uid;
    }
    for (const c of Object.values(this.db.contracts ?? {})) {
      if (c.providerId === old) c.providerId = uid;
      if (c.proposedBy === old) c.proposedBy = uid;
      if (c.endedBy === old) c.endedBy = uid;
      if (c.applied?.by === old) c.applied.by = uid; // 2.16
    }
    // 2.11: the settlements follow the account (a person's side is keyed by the user without a master)
    // (2.16: settlementItems name appointments and rides, never a person — nothing to move)
    for (const s of this.db.settlements ?? []) {
      if (s.byUser === old) s.byUser = uid;
      if (s.withUser === old) s.withUser = uid;
      if (s.commentBy === old) s.commentBy = uid;
      if (s.fromParty === `p:${old}`) s.fromParty = `p:${uid}`;
      if (s.toParty === `p:${old}`) s.toParty = `p:${uid}`;
    }
    const pres = this.db.chatPresence;
    if (pres?.[old]) {
      pres[uid] = { ...pres[old], ...(pres[uid] ?? {}) };
      delete pres[old];
    }
    if (mine?.photoPath && mine.photoPath !== this.db.users[old].photoPath) delete this.db.photos?.[mine.photoPath];
    this.db.users[uid] = { ...this.db.users[old], id: uid };
    delete this.db.users[old];
    if (this.db.vehicles[old]) {
      this.db.vehicles[uid] = this.db.vehicles[old];
      delete this.db.vehicles[old];
    }
    delete this.db.drivers[old];
    // This device becomes a member the way the old account was: invite code first, else its link.
    const viaLink = Object.values(this.db.linkMembers?.[old] ?? {})[0] ?? null;
    if ((this.db.members[old] ?? []).length > 0 || !viaLink) {
      const devices = this.db.members[uid] ?? [];
      if (!devices.includes(deviceId)) this.db.members[uid] = [...devices, deviceId];
    } else {
      const links = (this.db.linkMembers ??= {});
      links[uid] = { ...(links[uid] ?? {}), [deviceId]: viaLink };
    }
    delete this.db.members[old];
    if (this.db.linkMembers) delete this.db.linkMembers[old];
    // 2.7 (V66): a test account stays one on the new phone.
    if (this.db.sandbox?.[old]) {
      this.db.sandbox[uid] = true;
      delete this.db.sandbox[old];
    }
    for (const [k, x] of Object.entries(this.db.transfers ?? {})) if (x.userId === old) delete this.db.transfers![k];
    // 2.9: the bell follows the account (whatever this phone had before goes).
    if (this.db.notifications?.length) {
      this.db.notifications = this.db.notifications.filter((n) => n.userId !== uid);
      for (const n of this.db.notifications) if (n.userId === old) n.userId = uid;
    }
    // 2.8: the invite links made and used follow the account.
    for (const i of Object.values(this.db.memberInvites ?? {})) {
      if (i.fromUser === old) i.fromUser = uid;
      if (i.usedBy === old) i.usedBy = uid;
    }
    this.effects.notify.add(old);
    this.effects.notify.add(uid);
    return this.getProfile(uid)!;
  }

  // ---------- 2.12 accounts: one account per person on every phone (FR-326–FR-331) ----------

  /**
   * Who this session is to Siosia (V81, twin of siosia_whoami): routes the phone to the app, the
   * invite code or sign-in. A member's phone is recorded as one of its devices (the way it became a
   * member: the invite code first, else its master link). membershipMode "open": every account is a
   * member. The engine knows no anonymous sessions — anonymous / signInRequired are always false.
   */
  whoami(uid: string, deviceId: string): WhoAmI {
    if (!deviceId || deviceId.length > 80) throw new ServerError("bad_input");
    const u = this.db.users[uid];
    const into = u?.mergedInto ? (this.db.users[u.mergedInto]?.publicId ?? "?") : null;
    let member = false;
    if (!into) {
      if (this.cfg.membershipMode === "open" && !this.isMember(uid) && this.deviceRoom(uid, deviceId)) this.addDevice(uid, deviceId, null);
      member = this.isMember(uid);
      if (member && this.hasMembership(uid) && this.deviceRoom(uid, deviceId)) this.recordDevice(uid, deviceId);
    }
    return {
      member,
      hasProfile: !!u && !u.deleted,
      anonymous: false,
      signInRequired: false,
      mergedInto: into,
      // 2.16 (FR-380, FAM-3): whose account this sign-in now leads to
      mergedName: into && u?.mergedInto ? this.db.users[u.mergedInto]?.nickname || null : null,
      publicId: u && !u.deleted ? this.publicIdOf(uid) : null,
      sandbox: this.sandboxOf(uid)
    };
  }

  /** At most 20 phones are recorded per person (a device id is the caller's to choose). */
  private deviceRoom(uid: string, deviceId: string): boolean {
    const direct = this.db.members[uid] ?? [];
    const links = this.db.linkMembers?.[uid] ?? {};
    return direct.includes(deviceId) || deviceId in links || direct.length + Object.keys(links).length < 20;
  }

  /** Any membership row at all, switched-off master links included (twin of exists … memberships). */
  private hasMembership(uid: string): boolean {
    return (this.db.members[uid] ?? []).length > 0 || Object.keys(this.db.linkMembers?.[uid] ?? {}).length > 0;
  }

  private addDevice(uid: string, deviceId: string, viaMaster: string | null): void {
    if (viaMaster === null) {
      const devices = this.db.members[uid] ?? [];
      if (!devices.includes(deviceId)) this.db.members[uid] = [...devices, deviceId];
    } else if (!(this.db.members[uid] ?? []).includes(deviceId)) {
      const links = (this.db.linkMembers ??= {});
      links[uid] = { [deviceId]: viaMaster, ...(links[uid] ?? {}) };
    }
  }

  /** A member's phone joins its devices the way the account is a member (the invite code first). */
  private recordDevice(uid: string, deviceId: string): void {
    if ((this.db.members[uid] ?? []).length > 0) this.addDevice(uid, deviceId, null);
    else {
      const via = Object.values(this.db.linkMembers?.[uid] ?? {})[0];
      if (via) this.addDevice(uid, deviceId, via);
    }
  }

  /**
   * The phone signed in (FR-327, twin of siosia_absorb): the account it used before handed itself
   * over with a transfer code and is merged into this one. Wrong codes count as failed attempts.
   */
  absorb(uid: string, code: string, deviceId: string, samePhone = true): Profile | null {
    if (this.db.users[uid]?.mergedInto) throw new ServerError("account_merged");
    if (!deviceId || deviceId.length > 80) throw new ServerError("bad_input");
    const fails = (this.db.inviteFails[uid] ?? []).filter((t) => this.now - t < 3600_000);
    if (fails.length >= 10) throw new ServerError("rate_limited");
    const key = normalizeTransfer(code);
    const t = this.db.transfers?.[key];
    const old = t && t.expiresAt > this.now ? t.userId : null;
    if (!old) {
      this.db.inviteFails[uid] = [...fails, this.now];
      throw new ServerError("bad_transfer");
    }
    if (old === uid) {
      delete this.db.transfers![key];
      return this.getProfile(uid);
    }
    this.mergeAccounts(old, uid, samePhone ? "absorb" : "manual");
    delete this.db.transfers?.[key];
    if (this.isMember(uid) && this.hasMembership(uid) && this.deviceRoom(uid, deviceId)) this.recordDevice(uid, deviceId);
    return this.getProfile(uid);
  }

  /** Whose account a typed code is, before "Merge another account here" (twin of siosia_absorb_preview). */
  absorbPreview(uid: string, code: string): { nickname: string; publicId: string | null; family: boolean; master: boolean } {
    if (this.db.users[uid]?.mergedInto) throw new ServerError("account_merged");
    const fails = (this.db.inviteFails[uid] ?? []).filter((t) => this.now - t < 3600_000);
    if (fails.length >= 10) throw new ServerError("rate_limited");
    const t = this.db.transfers?.[normalizeTransfer(code)];
    const p = t && t.expiresAt > this.now ? this.db.users[t.userId] : undefined;
    if (!p || p.deleted) {
      this.db.inviteFails[uid] = [...fails, this.now];
      throw new ServerError("bad_transfer");
    }
    if (p.id === uid) throw new ServerError("bad_input");
    const blocked = this.mergeBlocker(p.id, uid, "manual");
    if (blocked) throw new ServerError(blocked);
    return { nickname: p.nickname, publicId: this.publicIdOf(p.id), family: !!this.db.familyMembers?.[p.id], master: !!p.masterId };
  }

  /**
   * Merges account `from` into `into` (FR-327, V82; twin of siosia_merge_accounts). Nothing of either
   * is thrown away: `into` without a profile takes `from`'s whole profile ("move"); with one it keeps
   * it, takes what it lacks, and `from` stays as a deleted, merged-away row ("merge"). Kids, the bell,
   * memberships come along; unique duplicates are resolved; two families, two master profiles or a
   * clashing ride leg refuse before anything changes. "absorb" needs `from` to be a member in
   * `into`'s realm (or `into` without any membership); "operator" skips both checks.
   */
  /** What stops merging `from` into `into`, before anything changes (twin of siosia_merge_blocker). */
  private mergeBlocker(from: string, into: string, mode: "absorb" | "manual" | "operator"): ServerErrorCode | null {
    const f = this.db.users[from];
    if (!f || f.deleted) return f?.mergedInto ? "already_merged" : "bad_transfer";
    if (mode !== "operator" && !this.isMember(from)) return "bad_transfer";
    const t = this.db.users[into];
    if (t?.mergedInto) return "account_merged";
    if (mode !== "operator" && !this.sameRealm(from, into) && this.hasMembership(into)) return "other_realm";
    if (this.activeRideOf(from) || this.activeRideOf(into)) return "active_ride";
    const fm = this.db.familyMembers ?? {};
    const ff = fm[from]?.familyId ?? null;
    const tf = fm[into]?.familyId ?? null;
    if (ff && tf && ff !== tf) return "two_families";
    if (t && !t.deleted && f.masterId && t.masterId && f.masterId !== t.masterId) return "two_masters";
    const live = (r: RideRow) => r.status !== "cancelled" && r.status !== "expired";
    const rides = Object.values(this.db.rides);
    if (rides.some((a) => a.riderId === from && a.appointmentId && live(a) && rides.some((b) => b.riderId === into && b.appointmentId === a.appointmentId && b.leg === a.leg && live(b))))
      return "merge_conflict";
    return null;
  }

  mergeAccounts(from: string, into: string, mode: "absorb" | "manual" | "operator"): "move" | "merge" {
    if (!from || !into || from === into) throw new ServerError("bad_input");
    this.sweep();
    const blocked = this.mergeBlocker(from, into, mode);
    if (blocked) throw new ServerError(blocked);
    const f = this.db.users[from];
    const t = this.db.users[into];
    const move = !t || t.deleted;
    const fm = (this.db.familyMembers ??= {});
    const ff = fm[from]?.familyId ?? null;
    const tf = fm[into]?.familyId ?? null;
    const rides = Object.values(this.db.rides);

    this.goOffline(from);
    this.goOffline(into);
    for (const r of rides) {
      if (r.riderId === from) r.riderId = into;
      if (r.bookedBy === from) r.bookedBy = into; // 2.21
      if (r.driverId === from) r.driverId = into;
      r.excluded = r.excluded.map((x) => (x === from ? into : x));
    }
    for (const a of [...Object.values(this.db.appointments ?? {}), ...Object.values(this.db.series ?? {})]) {
      if (a.clientId === from) a.clientId = into;
      if (a.providerId === from) a.providerId = into;
      if ("tipBy" in a && a.tipBy === from) a.tipBy = into;
      if ("comingBy" in a && a.comingBy === from) a.comingBy = into; // 2.20
    }
    for (const c of Object.values(this.db.changes ?? {})) if (c.proposedBy === from) c.proposedBy = into; // 2.14
    for (const [k, o] of Object.entries(this.db.offers))
      if (o.driverId === from && Object.values(this.db.offers).some((n) => n.driverId === into && n.rideId === o.rideId && n.round === o.round))
        delete this.db.offers[k];
    for (const o of Object.values(this.db.offers)) if (o.driverId === from) o.driverId = into;
    this.db.ratings = this.db.ratings.filter((g) => !(g.fromUser === from && this.db.ratings.some((n) => n.fromUser === into && ratingKey(n) === ratingKey(g))));
    for (const g of this.db.ratings) {
      if (g.fromUser === from) g.fromUser = into;
      if (g.toUser === from) g.toUser = into;
    }
    for (const k of Object.values(this.db.kids ?? {})) if (k.ownerId === from) k.ownerId = into;
    for (const g of this.db.kidRatings ?? []) if (g.fromUser === from) g.fromUser = into;
    for (const m of this.db.messages ?? []) if (m.sender === from) m.sender = into;
    this.moveThreads(from, into); // 2.17 (V126): the General threads, duplicates joined
    for (const u of this.db.updates ?? []) if (u.author === from) u.author = into;
    this.moveReactions(from, into); // 2.12.3: into's reaction on the same item stays
    // The family seat moves (both in the same family: one seat stays) — never by leaving.
    if (ff) {
      if (!tf) fm[into] = fm[from];
      delete fm[from];
    }
    const myFamily = fm[into]?.familyId ?? null;
    const invites = this.db.familyInvites ?? [];
    this.db.familyInvites = invites.filter(
      (i) =>
        !(
          i.toUser === from &&
          i.status === "pending" &&
          (i.familyId === myFamily || invites.some((j) => j.toUser === into && j.familyId === i.familyId && j.status === "pending"))
        )
    );
    for (const i of this.db.familyInvites) {
      if (i.fromUser === from) i.fromUser = into;
      if (i.toUser === from) i.toUser = into;
    }
    const contracts = Object.values(this.db.contracts ?? {});
    for (const c of contracts) {
      if (c.providerId !== from || (c.status !== "active" && c.status !== "proposed")) continue;
      if (contracts.some((d) => d.providerId === into && d.familyId === c.familyId && d.status === c.status)) {
        c.status = c.status === "active" ? "replaced" : "withdrawn";
        c.endedAt = this.now;
      }
    }
    for (const c of contracts) {
      if (c.providerId === from) c.providerId = into;
      if (c.proposedBy === from) c.proposedBy = into;
      if (c.endedBy === from) c.endedBy = into;
      if (c.applied?.by === from) c.applied.by = into; // 2.16
    }
    for (const i of Object.values(this.db.memberInvites ?? {})) {
      if (i.fromUser === from) i.fromUser = into;
      if (i.usedBy === from) i.usedBy = into;
    }
    for (const n of this.db.notifications ?? []) if (n.userId === from) n.userId = into;
    for (const s of this.db.settlements ?? []) {
      if (s.byUser === from) s.byUser = into;
      if (s.withUser === from) s.withUser = into;
      if (s.commentBy === from) s.commentBy = into;
    }
    const pres = this.db.chatPresence;
    if (pres?.[from]) {
      pres[into] = { ...pres[from], ...(pres[into] ?? {}) };
      delete pres[from];
    }
    if (move) {
      this.db.users[into] = { ...f, id: into };
      // The old account keeps a merged-away row (a new public id): its phone is sent to sign in.
      this.db.users[from] = { id: from, nickname: "Merged", language: f.language, createdAt: this.now, riderCancels: 0, driverCancels: 0, lateCancels: 0, deleted: true, mergedInto: into, publicId: randomPublicId(), offers: [] };
    } else {
      const x = t!;
      const adoptMaster = !x.masterId && !!f.masterId;
      this.db.users[into] = {
        ...x,
        photoPath: x.photoPath ?? f.photoPath ?? null,
        home: x.home ?? f.home ?? null,
        offers: (x.offers ?? []).length ? x.offers : f.offers ?? [],
        masterId: x.masterId ?? f.masterId ?? null,
        nickname: adoptMaster ? f.nickname : x.nickname,
        createdAt: Math.min(x.createdAt, f.createdAt),
        riderCancels: x.riderCancels + f.riderCancels,
        driverCancels: x.driverCancels + f.driverCancels,
        lateCancels: x.lateCancels + f.lateCancels
      };
      if (f.photoPath && f.photoPath !== this.db.users[into].photoPath) delete this.db.photos?.[f.photoPath];
      this.db.users[from] = { ...f, deleted: true, mergedInto: into, masterId: null, photoPath: null, offers: [], home: null };
    }
    for (const u of Object.values(this.db.users)) if (u.mergedInto === from) u.mergedInto = into;
    // 2.11 sides: every key that stood for either account becomes the survivor's side.
    const key = `p:${this.linkedMaster(into) ?? into}`;
    const old = new Set([`p:${from}`, `p:${into}`]);
    for (const s of this.db.settlements ?? []) {
      if (old.has(s.fromParty)) s.fromParty = key;
      if (old.has(s.toParty)) s.toParty = key;
    }
    // 2.16 (FR-374, PAY-8): `into` took `from`'s family seat — the person's history goes with the side
    this.followSide(key, into);
    if (this.db.vehicles[from]) {
      if (!this.db.vehicles[into]) this.db.vehicles[into] = this.db.vehicles[from];
      delete this.db.vehicles[from];
    }
    delete this.db.drivers[from];
    // Every phone of `from` becomes a phone of `into`, the way it was a member (V66: realm kept).
    const theirs: [string, string | null][] = [
      ...(this.db.members[from] ?? []).map((d): [string, string | null] => [d, null]),
      ...Object.entries(this.db.linkMembers?.[from] ?? {})
    ];
    const room = Math.max(1, 20 - ((this.db.members[into] ?? []).length + Object.keys(this.db.linkMembers?.[into] ?? {}).length));
    for (const [d, m] of theirs.slice(0, room)) this.addDevice(into, d, m);
    delete this.db.members[from];
    if (this.db.linkMembers) delete this.db.linkMembers[from];
    if (this.db.sandbox?.[from]) {
      this.db.sandbox[into] = true;
      delete this.db.sandbox[from];
    }
    for (const [k, x] of Object.entries(this.db.transfers ?? {})) if (x.userId === from) delete this.db.transfers![k];
    this.effects.notify.add(from);
    this.effects.notify.add(into);
    return move ? "move" : "merge";
  }

  /** The master profile this user rides as, while it is switched on (fixed fare, icon). */
  private masterOf(uid: string): MasterProfile | null {
    const m = this.masterDef(this.linkedMaster(uid));
    return m && m.active !== false ? m : null;
  }

  /** The active rider master profile of this user (fixed fare, default places). */
  private riderMaster(uid: string): MasterProfile | null {
    const m = this.masterOf(uid);
    return m && (m.role ?? "rider") === "rider" ? m : null;
  }

  /** Role of the master profile this user joined, switched on or not. */
  private linkedRole(uid: string): "rider" | "driver" | null {
    const id = this.linkedMaster(uid);
    return id ? this.masterDef(id)?.role ?? "rider" : null;
  }

  /** The master profile this user joined (one role, nickname locked), switched on or not. */
  private linkedMaster(uid: string): string | null {
    const u = this.db.users[uid];
    return u && !u.deleted ? u.masterId ?? null : null;
  }

  private requireMember(uid: string): void {
    // 2.12 (V85): a merged-away account is frozen (twin of siosia_guard)
    if (this.db.users[uid]?.mergedInto) throw new ServerError("account_merged");
    if (!this.isMember(uid)) throw new ServerError("not_member");
  }

  /** 2.12 (V86): a merged-away account is not brought back by a code or a link — its phone signs in. */
  private refuseMerged(uid: string): void {
    if (this.db.users[uid]?.mergedInto) throw new ServerError("already_merged");
  }

  private requireUser(uid: string): UserRow {
    this.requireMember(uid);
    const u = this.db.users[uid];
    if (!u || u.deleted) throw new ServerError("no_profile");
    return u;
  }

  getProfile(uid: string): Profile | null {
    const u = this.db.users[uid];
    if (!u || u.deleted) return null;
    return {
      userId: u.id,
      nickname: u.nickname,
      language: u.language,
      riderCancels: u.riderCancels,
      driverCancels: u.driverCancels,
      lateCancels: u.lateCancels,
      rating: this.rating(uid),
      masterId: this.linkedMaster(uid),
      masterRole: this.linkedRole(uid),
      icon: this.masterOf(uid)?.icon ?? null,
      fixedFare: this.riderMaster(uid)?.fixedFare ?? null,
      defaultPickup: this.riderMaster(uid)?.pickup ?? null,
      defaultDropoff: this.riderMaster(uid)?.dropoff ?? null,
      masterVehicle: (this.masterOf(uid)?.role === "driver" && this.masterOf(uid)?.vehicle) || null,
      publicId: this.publicIdOf(uid),
      photo: this.signedUrl(u.photoPath),
      offers: this.offersOf(uid),
      offersPreset: !!this.linkedMaster(uid),
      home: u.home ?? this.riderMaster(uid)?.pickup ?? null
    };
  }

  saveProfile(uid: string, nickname: string, language: Lang): Profile {
    this.requireMember(uid);
    // A master profile's nickname is set by the operator; only the language changes here.
    const linked = this.linkedMaster(uid);
    const nick = linked ? this.masterDef(linked)?.nickname ?? this.db.users[uid].nickname : nickname.trim();
    if (!NICK_RE.test(nick)) throw new ServerError("bad_nickname");
    const lang: Lang = language === "pl" ? "pl" : "en";
    const existing = this.db.users[uid];
    this.db.users[uid] = existing
      ? { ...existing, nickname: nick, language: lang, deleted: false }
      : { id: uid, nickname: nick, language: lang, createdAt: this.now, riderCancels: 0, driverCancels: 0, lateCancels: 0, deleted: false, publicId: randomPublicId() };
    this.linkFamilyInvites(uid); // 2.8 (FR-302): who invited me by link asks me into their family
    return this.getProfile(uid)!;
  }

  /** 2.8 (FR-301, V69): a personal link into Siosia — the app shares `<site>#join=<token>`. */
  createMemberInvite(uid: string): { token: string; expiresAt: number } {
    this.requireUser(uid);
    const all = (this.db.memberInvites ??= {});
    if (Object.values(all).filter((i) => i.fromUser === uid && !i.usedBy && i.expiresAt > this.now).length >= MEMBER_INVITES_MAX) throw new ServerError("too_many");
    const token = randomToken();
    all[token] = { fromUser: uid, createdAt: this.now, expiresAt: this.now + MEMBER_INVITE_MS, usedBy: null, usedAt: null, familySent: false };
    return { token, expiresAt: all[token].expiresAt };
  }

  /**
   * 2.8 (FR-302, V69): opening a link admits this phone like the invite code — into the inviter's
   * realm (V66) — and spends the link; a member who opens one gets the family invitation at once.
   * A wrong, used or expired link counts as a failed invite attempt.
   */
  joinWithLink(uid: string, token: string, deviceId: string): void {
    this.refuseMerged(uid);
    if (!deviceId || deviceId.length > 80) throw new ServerError("bad_input");
    const fails = (this.db.inviteFails[uid] ?? []).filter((t) => this.now - t < 3600_000);
    if (fails.length >= 10) throw new ServerError("rate_limited");
    const i = typeof token === "string" ? this.db.memberInvites?.[token] : undefined;
    const from = i ? this.db.users[i.fromUser] : undefined;
    if (!i || i.usedBy || i.expiresAt <= this.now || !from || from.deleted || !this.isMember(from.id)) {
      this.db.inviteFails[uid] = [...fails, this.now];
      throw new ServerError("bad_link");
    }
    i.usedBy = uid;
    i.usedAt = this.now;
    if (!this.isMember(uid)) {
      const devices = this.db.members[uid] ?? [];
      if (!devices.includes(deviceId) && this.deviceRoom(uid, deviceId)) this.db.members[uid] = [...devices, deviceId];
      if (this.sandboxOf(i.fromUser)) (this.db.sandbox ??= {})[uid] = true;
    }
    this.linkFamilyInvites(uid);
  }

  /** The family invitations owed to someone who joined by link, once they have a profile (silently none when not allowed). */
  private linkFamilyInvites(uid: string): void {
    const u = this.db.users[uid];
    const pid = u && !u.deleted ? this.publicIdOf(uid) : null;
    if (!pid) return;
    for (const i of Object.values(this.db.memberInvites ?? {})) {
      if (i.usedBy !== uid || i.familySent) continue;
      i.familySent = true;
      try {
        this.inviteToFamily(i.fromUser, pid);
      } catch {
        // in a family already, a full family, a gone inviter: no invitation (V69)
      }
    }
  }

  getVehicle(uid: string): Vehicle | null {
    return this.vehicleOf(uid);
  }

  /** The vehicle as everyone sees it (siosia_vehicle_json): paint null until one is chosen. */
  private vehicleOf(uid: string): Vehicle | null {
    const v = this.db.vehicles[uid];
    return v ? { ...v, paint: v.paint ?? null } : null;
  }

  saveVehicle(uid: string, v: Vehicle): Vehicle {
    this.requireUser(uid);
    if (this.linkedRole(uid) === "rider") throw new ServerError("rider_only");
    const clean: Vehicle = {
      make: v.make.trim(),
      model: v.model.trim(),
      colour: v.colour.trim(),
      plate: v.plate.trim().toUpperCase(),
      seats: Math.round(v.seats)
    };
    const ok =
      clean.make.length >= 1 && clean.make.length <= 30 &&
      clean.model.length >= 1 && clean.model.length <= 30 &&
      clean.colour.length >= 1 && clean.colour.length <= 20 &&
      clean.plate.length >= 2 && clean.plate.length <= 12 &&
      clean.seats >= 1 && clean.seats <= 6;
    if (!ok) throw new ServerError("bad_vehicle");
    // The paint is chosen with the car icon (setCarColour); editing the car keeps it.
    this.db.vehicles[uid] = { ...clean, paint: this.db.vehicles[uid]?.paint ?? null };
    return this.vehicleOf(uid)!;
  }

  /** 2.1 (V38, FR-170): the car's colour name (in the driver's words) and the paint of the car icon. */
  setCarColour(uid: string, colour: string, paint: string): Vehicle {
    this.requireUser(uid);
    if (this.linkedRole(uid) === "rider") throw new ServerError("rider_only");
    const v = this.db.vehicles[uid];
    if (!v) throw new ServerError("no_vehicle");
    const name = String(colour ?? "").trim();
    const hex = String(paint ?? "");
    if (name.length < 1 || name.length > 20 || !PAINT_RE.test(hex)) throw new ServerError("bad_vehicle");
    v.colour = name;
    v.paint = hex.toLowerCase();
    this.effects.notify.add(uid);
    return this.vehicleOf(uid)!;
  }

  /** Delete = anonymise rides (nickname → "Deleted user"), drop the vehicle (§9 retention). */
  deleteProfile(uid: string): void {
    const u = this.requireUser(uid);
    if (this.activeRideOf(uid)) throw new ServerError("active_ride");
    // 2.0 (FR-142): upcoming appointments in either role end (user_gone), their rides follow, and
    // the other party is told once per appointment or series.
    const upcoming = Object.values(this.db.appointments ?? {})
      .filter((a) => (a.clientId === uid || a.providerId === uid) && (a.status === "requested" || a.status === "accepted"))
      .sort((x, y) => x.startsAt - y.startsAt);
    for (const a of upcoming) {
      if (a.status === "requested") this.detachKids(a); // 2.16 (SEC-4)
      a.status = "cancelled";
      a.endedAt = this.now;
      a.cancelledBy = "system";
      a.cancelReason = "user_gone";
      this.notifyAppt(a);
    }
    this.cascadeRides(upcoming.map((a) => a.id));
    // 2.14 (FR-336): a pending change of any of my appointments ends (withdrawn, nobody told).
    this.withdrawChanges(Object.values(this.db.appointments ?? {}).filter((a) => a.clientId === uid || a.providerId === uid).map((a) => a.id));
    // 2.1: open requests of this client leave everyone's "You could help" list (no provider to tell).
    if (upcoming.some((a) => a.providerId === null)) this.notifyMembers();
    const told = new Set<string>();
    for (const a of upcoming) {
      const key = a.seriesId ?? a.id;
      if (told.has(key)) continue;
      told.add(key);
      this.pushAppt(a.clientId === uid ? a.providerId : a.clientId, "appt_cancelled", a, {
        who: u.nickname,
        ...(a.seriesId ? { from: a.startsAt, left: upcoming.filter((x) => x.seriesId === a.seriesId).length } : {})
      });
    }
    for (const s of Object.values(this.db.series ?? {}))
      if ((s.clientId === uid || s.providerId === uid) && (s.status === "requested" || s.status === "answered")) s.status = "cancelled";
    for (const r of Object.values(this.db.rides)) {
      if (r.status !== "scheduled") continue;
      if (r.riderId === uid) {
        if (r.driverId) this.pushTo(r.driverId, "booking_cancelled", r, { pickup: r.pickup.label, reason: "rider" });
        this.endRide(r, "cancelled", "rider", null);
      } else if (r.driverId === uid) {
        r.driverId = null;
        this.effects.notify.add(r.riderId);
        this.pushTo(r.riderId, "booking_released", r, {});
        this.offerBooking(r, uid); // 2.18 (V136)
      }
    }
    // 2.6 (FR-252, FR-263): I leave my family; my contracts as a provider end; my invitations go.
    this.dropFromFamilies(uid);
    this.goOffline(uid);
    delete this.db.vehicles[uid];
    delete this.db.members[uid];
    if (this.db.linkMembers) delete this.db.linkMembers[uid];
    delete this.db.sandbox?.[uid]; // 2.7: with the memberships
    if (this.db.notifications?.length) this.db.notifications = this.db.notifications.filter((n) => n.userId !== uid); // 2.9
    // 2.3 (FR-200, V49): the kids go with the profile — their photos and ratings too — and so do my
    // photo, the messages I sent and my chat presence.
    for (const k of this.kidsOf(uid)) this.deleteKid(k);
    if (u.photoPath) delete this.db.photos?.[u.photoPath];
    if (this.db.messages?.length) this.db.messages = this.db.messages.filter((m) => m.sender !== uid);
    // 2.17 (V126): my General threads, with their messages.
    for (const t of Object.values(this.db.directThreads ?? {})) if (t.a === uid || t.b === uid) this.dropThread(t.id);
    // 2.5 (FR-235): my session updates and their photos.
    for (const x of (this.db.updates ?? []).filter((u) => u.author === uid)) if (x.photoPath) delete this.db.photos?.[x.photoPath];
    if (this.db.updates?.length) this.db.updates = this.db.updates.filter((u) => u.author !== uid);
    // 2.12.3: my reactions, and the reactions on what I wrote (SQL: the foreign keys cascade).
    if (this.db.reactions?.length) this.db.reactions = this.db.reactions.filter((r) => r.userId !== uid);
    this.pruneReactions();
    delete this.db.chatPresence?.[uid];
    this.db.users[uid] = { ...u, nickname: "Deleted user", deleted: true, masterId: null, offers: [], home: null, photoPath: null };
  }

  // ---------- reads ----------

  myState(uid: string, pos: LatLng | null = null): MyState {
    this.requireMember(uid);
    this.sweep();
    // 2.9 (V72): this phone is in use (at most once a minute; twin of siosia_my_state).
    const me = this.db.users[uid];
    if (me && !me.deleted && (me.seenAt == null || this.now - me.seenAt >= 60_000)) me.seenAt = this.now;
    const ride = this.activeRideOf(uid);
    const offerRow = Object.values(this.db.offers).find((o) => o.driverId === uid && o.status === "offered") ?? null;
    const queued = Object.values(this.db.offers).filter((o) => o.driverId === uid && o.status === "queued").length;
    const driver = this.db.drivers[uid];
    const timeAsks = this.awaitingTimes(uid);
    return {
      serverNow: this.now,
      ride: ride ? this.rideView(ride, uid) : null,
      offer: offerRow ? this.offerView(offerRow) : null,
      queuedOffers: queued,
      driverOnline: !!driver?.online,
      hasVehicle: !!this.db.vehicles[uid],
      nearbyRequests: pos && isValidLatLng(pos) ? this.countNearby(uid, pos) : null,
      pendingReceipt: this.pendingReceipt(uid),
      timeAsk: timeAsks[0] ?? null,
      timeAsks,
      bookings: Object.values(this.db.rides).filter((r) => r.status === "scheduled" && r.riderId === uid).length,
      driverBookings: Object.values(this.db.rides).filter((r) => r.status === "scheduled" && r.driverId === uid).length,
      hasProfile: !!this.db.users[uid] && !this.db.users[uid].deleted,
      standby: !!driver?.standbyUntil && driver.standbyUntil > this.now,
      // 2.18 (RIDE-5, V137): that standby a booked ride switched on (the app does not resume it by itself)
      standbyBooked: !!driver?.standbyUntil && driver.standbyUntil > this.now && !!driver.standbyRide,
      openBookings:
        this.linkedRole(uid) === "rider" || !this.db.vehicles[uid] ? 0 : Object.values(this.db.rides).filter((r) => this.claimable(r, uid)).length,
      unreadChats: this.unreadChats(uid),
      familyPending: this.familyPending(uid),
      unreadNotifications: (this.db.notifications ?? []).filter((n) => n.userId === uid && n.readAt === null && n.createdAt > this.now - NOTIF_KEEP_MS).length,
      ...this.plannedSummary(uid)
    };
  }

  /** 2.0 (V22): requests waiting for my answer (a series once), upcoming items, the next one. */
  private plannedSummary(uid: string): Pick<MyState, "toAnswer" | "openRequests" | "planned" | "nextPlanned"> {
    const appts = Object.values(this.db.appointments ?? {}).filter(
      (a) => (a.clientId === uid || a.providerId === uid) && (a.status === "requested" || a.status === "accepted") && this.endOf(a) > this.now
    );
    const rides = Object.values(this.db.rides).filter(
      (r) => (r.riderId === uid || r.driverId === uid) && (r.status === "scheduled" || isActive(r.status)) && !(r.appointmentId && r.riderId === uid)
    );
    const lang = this.db.users[uid]?.language ?? "en";
    const next = [
      ...appts.map((a) => ({ kind: "appointment" as const, at: a.startsAt, serviceId: a.serviceId })),
      ...rides.filter((r) => r.status === "scheduled").map((r) => ({ kind: "ride" as const, at: r.scheduledFor ?? r.requestedAt, serviceId: "ride" }))
    ].sort((x, y) => x.at - y.at)[0];
    return {
      toAnswer: new Set(
        Object.values(this.db.appointments ?? {})
          .filter((a) => a.providerId === uid && a.status === "requested" && a.startsAt > this.now)
          .map((a) => a.seriesId ?? a.id)
      ).size + this.changesToAnswer(uid).length,
      openRequests: this.openFor(uid).length,
      planned: appts.length + rides.length,
      nextPlanned: next ? { ...next, title: this.serviceName(next.serviceId, lang) } : null
    };
  }

  getRide(uid: string, rideId: string): RideView {
    this.requireMember(uid);
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r || (r.riderId !== uid && r.driverId !== uid)) throw new ServerError("not_found");
    return this.rideView(r, uid);
  }

  history(uid: string): RideView[] {
    this.requireMember(uid);
    return Object.values(this.db.rides)
      .filter((r) => (r.riderId === uid || r.driverId === uid) && r.status !== "scheduled")
      .sort((a, b) => b.requestedAt - a.requestedAt)
      .slice(0, SERVER.historyLimit)
      .map((r) => this.rideView(r, uid));
  }

  /** FR-063: completed rides only, in the deployment's timezone. */
  earnings(uid: string): Earnings {
    this.requireMember(uid);
    const dayKey = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: this.cfg.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
    const today = dayKey(this.now);
    const month = today.slice(0, 7);
    let todayTotal = 0, todayCount = 0, monthTotal = 0, monthCount = 0;
    for (const r of Object.values(this.db.rides)) {
      if (r.driverId !== uid || r.status !== "completed" || r.endedAt === null) continue;
      const k = dayKey(r.endedAt);
      if (k.slice(0, 7) === month) {
        monthTotal += r.fare;
        monthCount++;
        if (k === today) {
          todayTotal += r.fare;
          todayCount++;
        }
      }
    }
    return { todayTotal, todayCount, monthTotal, monthCount, currency: this.cfg.tariff.currency };
  }

  // ---------- rider ----------

  requestRide(uid: string, input: RideRequestInput): RideView {
    this.requireUser(uid);
    if (this.linkedRole(uid) === "driver") throw new ServerError("driver_only");
    this.sweep();
    if (this.activeRideOf(uid)) throw new ServerError("active_ride");
    const asDriver = this.db.drivers[uid];
    if (asDriver?.online) {
      // FR-005 applies to a live driver session; a driver tab that died (silent > 12 s, no trip)
      // must not block this user from riding, so that stale session is closed instead.
      if (this.now - asDriver.lastSeen > SERVER.driverStaleS * 1000) this.goOffline(uid);
      else throw new ServerError("online_as_driver");
    }
    const ride = this.newRide(uid, input);
    this.db.rides[ride.id] = ride;
    this.effects.pingDrivers = true;
    this.effects.notify.add(uid);
    this.pushStandby(ride);
    return this.rideView(ride, uid);
  }

  /** A validated new ride (now or booked): never shorter than the straight line, fare frozen. */
  private newRide(uid: string, input: RideRequestInput): RideRow {
    const { pickup, dropoff } = input;
    if (!isValidLatLng(pickup) || !isValidLatLng(dropoff)) throw new ServerError("bad_input");
    // A day at most: in SQL a bigger one overflows est_min / the fare (and, booked by a series
    // template, would fail every sweep).
    if (!Number.isFinite(input.estKm) || !Number.isFinite(input.estMin) || input.estKm <= 0 || input.estMin < 0 || input.estMin > MAX_EST_MIN)
      throw new ServerError("bad_input");
    const area = this.cfg.serviceArea;
    if (area && haversineKm(area, pickup) > area.radiusKm) throw new ServerError("outside_area");
    // The server never trusts a route shorter than the straight line.
    const straight = haversineKm(pickup, dropoff);
    const estKm = Math.max(input.estKm, straight);
    if (estKm > this.cfg.maxTripKm) throw new ServerError("too_far");
    const estMin = Math.max(1, input.estMin);
    // A master profile rides at its fixed fare, whatever the route.
    const fixed = this.riderMaster(uid)?.fixedFare ?? null;
    const ride: RideRow = {
      id: this.nextId("r"),
      riderId: uid,
      driverId: null,
      status: "requested",
      pickup: cleanPlace(pickup),
      dropoff: cleanPlace(dropoff),
      estKm: round1(estKm),
      estMin: Math.round(estMin),
      fare: fixed ?? computeFare(this.cfg.tariff, estKm, estMin),
      currency: this.cfg.tariff.currency,
      fareIsEstimate: fixed === null && !!input.fareIsEstimate,
      actualKm: null,
      actualMin: null,
      requestedAt: this.now,
      dispatchStartedAt: this.now,
      acceptedAt: null,
      arrivedAt: null,
      startedAt: null,
      endedAt: null,
      cancelledBy: null,
      cancelReason: null,
      paid: false,
      collected: false,
      notifiedCount: 0,
      redispatchCount: 0,
      round: 1,
      excluded: [],
      scheduledFor: null
    };
    return ride;
  }

  // ---------- bookings (rides booked in advance) ----------

  /** Books a ride for later (30 min … 30 days ahead by default); the fare is frozen now. */
  bookRide(uid: string, input: BookingInput): RideView {
    this.requireUser(uid);
    if (this.linkedRole(uid) === "driver") throw new ServerError("driver_only");
    this.sweep();
    return this.bookFor(uid, input, input.appointmentId ?? null, input.leg ?? null, false);
  }

  /**
   * 2.21 (FR-414, V150): someone of the client's side (the client or their family) books the provider's
   * ride home from an accepted appointment — leg "back", the provider the passenger (her ride: hers to
   * cancel, pay and chat with the driver), with all the rules of her own booking. She hears who booked it.
   */
  bookRideFor(uid: string, input: BookingInput): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = input.appointmentId ? this.db.appointments?.[input.appointmentId] ?? null : null;
    if (!a || this.sideOf(uid, a) !== "client") throw new ServerError("not_found");
    if (!a.providerId || a.providerId === uid) throw new ServerError("not_found");
    this.bookFor(a.providerId, input, a.id, "back", false, uid);
    return this.apptView(a, uid);
  }

  /**
   * A booked ride, optionally as part of an appointment (V9): the passenger is a party, the
   * appointment accepted, the leg free, "there" before the start and "back" at or after it. A
   * series template's bookings do not count against the daily limit. (SQL: siosia_book_for.)
   */
  private bookFor(uid: string, input: BookingInput, appointmentId: string | null, leg: Leg | null, template: boolean, bookedBy: string | null = null): RideView {
    if (this.linkedRole(uid) === "driver") throw new ServerError("driver_only");
    const ride = this.newRide(uid, input);
    const { minLeadMin, maxDays, maxOpen } = this.cfg.booking;
    const t = input.scheduledFor;
    if (!Number.isFinite(t) || t < this.now + minLeadMin * 60_000 || t > this.now + maxDays * 86_400_000) throw new ServerError("bad_time");
    let a: ApptRow | null = null;
    if (appointmentId) {
      a = this.db.appointments?.[appointmentId] ?? null;
      if (!a || (a.clientId !== uid && a.providerId !== uid)) throw new ServerError("not_found");
      if (a.status !== "accepted") throw new ServerError("not_accepted");
      if (leg !== "there" && leg !== "back") throw new ServerError("bad_leg");
      if ((leg === "there" && t >= a.startsAt) || (leg === "back" && t < a.startsAt)) throw new ServerError("bad_time");
      const appt = a;
      if (Object.values(this.db.rides).some((r) => r.appointmentId === appt.id && r.riderId === uid && r.leg === leg && r.status !== "cancelled" && r.status !== "expired"))
        throw new ServerError("ride_exists");
    } else if (leg) throw new ServerError("bad_leg");
    const mine = Object.values(this.db.rides).filter((r) => r.riderId === uid);
    // At most booking.maxOpen open, and 10 new bookings a day (each one notifies drivers).
    if (
      mine.filter((r) => r.status === "scheduled").length >= (maxOpen ?? 12) ||
      (!template && mine.filter((r) => r.scheduledFor != null && !r.autoBooked && r.requestedAt > this.now - 86_400_000).length >= SERVER.maxBookingsPerDay)
    )
      throw new ServerError("too_many");
    ride.status = "scheduled";
    ride.scheduledFor = t;
    ride.dispatchStartedAt = t;
    ride.appointmentId = a?.id ?? null;
    ride.leg = a ? leg : null;
    ride.autoBooked = template;
    ride.apptSummary = a ? "pending" : null;
    if (bookedBy) ride.bookedBy = bookedBy;
    this.db.rides[ride.id] = ride;
    this.effects.notify.add(uid);
    this.offerBooking(ride);
    if (a) {
      this.notifyAppt(a);
      // The other party hears that a ride was added (a series template tells once, when it is set);
      // 2.21 (FR-414): one booked for the passenger — the passenger hears who booked it.
      if (bookedBy) this.pushAppt(uid, "appt_ride_added", a, { leg: leg ?? undefined, time: t, who: this.nick(bookedBy) });
      else if (!template)
        this.pushAppt(a.clientId === uid ? a.providerId : a.clientId, "appt_ride_added", a, { leg: leg ?? undefined, time: t, who: this.db.users[uid]?.nickname ?? "" });
    }
    return this.rideView(ride, uid);
  }

  /**
   * Everyone who can take a booking hears about it (Supabase: only those with notifications on) — 2.18
   * (V136): but `except` (the driver who just gave it back) and drivers it excludes (they cannot take it).
   */
  private offerBooking(ride: RideRow, except: string | null = null): void {
    const uid = ride.riderId;
    for (const d of Object.keys(this.db.vehicles))
      if (
        d !== uid &&
        d !== except &&
        !ride.excluded.includes(d) &&
        this.db.users[d] &&
        !this.db.users[d].deleted &&
        this.linkedRole(d) !== "rider" &&
        this.isMember(d) &&
        this.sameRealm(uid, d)
      )
        this.pushTo(d, "booking_new", ride, { pickup: ride.pickup.label, dropoff: ride.dropoff.label });
  }

  /** My upcoming bookings, as rider or as the driver who took them, soonest first. */
  bookings(uid: string): RideView[] {
    this.requireMember(uid);
    this.sweep();
    return Object.values(this.db.rides)
      .filter((r) => r.status === "scheduled" && (r.riderId === uid || r.driverId === uid))
      .sort((a, b) => (a.scheduledFor ?? 0) - (b.scheduledFor ?? 0))
      .map((r) => this.rideView(r, uid));
  }

  /** Bookings without a driver that this driver could take, soonest first. */
  openBookings(uid: string, pos: LatLng | null): OpenBooking[] {
    this.requireUser(uid);
    if (this.linkedRole(uid) === "rider") throw new ServerError("rider_only");
    if (!this.db.vehicles[uid]) throw new ServerError("no_vehicle");
    this.sweep();
    return Object.values(this.db.rides)
      .filter((r) => this.claimable(r, uid))
      .sort((a, b) => (a.scheduledFor ?? 0) - (b.scheduledFor ?? 0))
      .map((r) => ({ ride: this.rideView(r, uid), distanceKm: pos && isValidLatLng(pos) ? round1(haversineKm(pos, r.pickup)) : null }));
  }

  private claimable(r: RideRow, uid: string): boolean {
    return r.status === "scheduled" && !r.driverId && r.riderId !== uid && !r.excluded.includes(uid) && this.sameRealm(uid, r.riderId);
  }

  /** A driver takes a booking in advance (atomic: one driver wins); no two overlapping ones. */
  claimBooking(uid: string, rideId: string): "won" {
    this.requireUser(uid);
    if (this.linkedRole(uid) === "rider") throw new ServerError("rider_only");
    if (!this.db.vehicles[uid]) throw new ServerError("no_vehicle");
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r || r.riderId === uid || r.excluded.includes(uid) || !this.sameRealm(uid, r.riderId)) throw new ServerError("not_found");
    if (r.status !== "scheduled" || r.driverId) throw new ServerError("taken");
    const clash = Object.values(this.db.rides).some(
      (x) =>
        x.status === "scheduled" &&
        x.driverId === uid &&
        Math.abs((x.scheduledFor ?? 0) - (r.scheduledFor ?? 0)) < (Math.max(x.estMin, r.estMin) + 30) * 60_000
    );
    if (clash) throw new ServerError("overlap");
    this.resetRoom(r);
    r.driverId = uid;
    this.notifyRide(r);
    this.pushTo(r.riderId, "booking_taken", r, { driver: this.db.users[uid].nickname });
    return "won";
  }

  /** The driver gives a booking back (close to its time this counts as a driver cancellation). */
  releaseBooking(uid: string, rideId: string): void {
    this.requireUser(uid);
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r || r.driverId !== uid) throw new ServerError("not_found");
    if (r.status !== "scheduled") throw new ServerError("illegal_transition");
    if ((r.scheduledFor ?? 0) - this.now < SERVER.lateBookingChangeS * 1000) this.db.users[uid].driverCancels++;
    r.driverId = null;
    r.timeAsk = null; // 2.25: taken again by the same driver, an old ask must not come back
    this.effects.notify.add(uid);
    this.effects.notify.add(r.riderId);
    this.pushTo(r.riderId, "booking_released", r, {});
    // 2.18 (RIDE-3, FR-396, V136): offered again as a new booking is — to all but the driver who gave it back.
    this.offerBooking(r, uid);
    this.attachedChanged(r);
  }

  cancelRide(uid: string, rideId: string, reason?: string): void {
    this.requireUser(uid);
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r) throw new ServerError("not_found");
    if (r.riderId === uid) return this.riderCancel(r);
    if (r.driverId === uid) return this.driverCancel(r, (reason ?? "other") as DriverCancelReason);
    throw new ServerError("forbidden");
  }

  private riderCancel(r: RideRow): void {
    const u = this.db.users[r.riderId];
    if (r.status === "scheduled") {
      if (u && (r.scheduledFor ?? 0) - this.now < SERVER.lateBookingChangeS * 1000) u.riderCancels++;
      if (r.driverId) this.pushTo(r.driverId, "booking_cancelled", r, { pickup: r.pickup.label, reason: "rider" });
      this.endRide(r, "cancelled", "rider", null);
      return;
    }
    if (r.status === "requested" || r.status === "accepted" || r.status === "arrived") {
      // Not held against the rider once Siosia gave up on their driver (silent for 15 min).
      const driverLost = r.status === "requested" && r.cancelReason === "driver_lost";
      if (u && !driverLost) {
        u.riderCancels++;
        if (r.status === "arrived") u.lateCancels++;
      }
      this.endRide(r, "cancelled", "rider", r.status === "arrived" ? "late_cancel" : null);
      return;
    }
    throw new ServerError("illegal_transition");
  }

  private driverCancel(r: RideRow, reason: DriverCancelReason): void {
    const driverId = r.driverId!;
    if (r.status === "scheduled") return this.releaseBooking(driverId, r.id);
    if (r.status === "arrived" && reason === "no_show") {
      // A booked ride waits from the booked time, even if the driver came early.
      if (r.arrivedAt === null || this.now < Math.max(r.arrivedAt, r.scheduledFor ?? 0) + this.cfg.timers.noShowS * 1000)
        throw new ServerError("too_early");
      this.endRide(r, "cancelled", "driver", "no_show");
      return;
    }
    if (r.status === "accepted" || r.status === "arrived") {
      const d = this.db.users[driverId];
      if (d) d.driverCancels++;
      this.redispatch(r, reason);
      return;
    }
    throw new ServerError("illegal_transition");
  }

  // ---------- a new pickup time by agreement (2.25) ----------

  /**
   * 2.25 (FR-420, FR-421, V157): a party asks for another pickup time, replacing any live ask. A booking
   * nobody took changes at once. Order: not_found → illegal_transition → bad_time → overlap.
   */
  askRideTime(uid: string, rideId: string, to: number): RideView {
    this.requireUser(uid);
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r || (r.riderId !== uid && r.driverId !== uid)) throw new ServerError("not_found");
    if (r.status !== "scheduled" && r.status !== "accepted" && r.status !== "arrived") throw new ServerError("illegal_transition");
    const role: Role = r.riderId === uid ? "rider" : "driver";
    const t = Number.isFinite(to) ? Math.floor(to / 60_000) * 60_000 : NaN;
    const { min, max } = timeBounds({ status: r.status, scheduledFor: r.scheduledFor, role }, this.now);
    if (!(t >= min && t <= max) || t === r.scheduledFor) throw new ServerError("bad_time");
    if (this.timeClash(r, t)) throw new ServerError("overlap");
    if (!r.driverId) {
      this.applyRideTime(r, t);
      return this.rideView(r, uid);
    }
    const from = r.scheduledFor ?? null;
    r.timeAsk = { id: this.nextId("ta"), to: t, from, by: role, driver: r.driverId, at: this.now, ...askWindow(this.now, from, t, r.status) };
    this.notifyRide(r);
    this.pushTo(role === "rider" ? r.driverId : r.riderId, "ride_time_asked", r, {
      to: t,
      from,
      booked: r.status === "scheduled",
      pickup: r.pickup.label,
      who: this.nick(uid)
    });
    return this.rideView(r, uid);
  }

  /** 2.25 (V157): the other side accepts or declines, the asker may take it back; a stale or replaced ask → changed. */
  answerRideTime(uid: string, rideId: string, askId: string, answer: "accept" | "decline" | "withdraw"): RideView {
    this.requireUser(uid);
    if (answer !== "accept" && answer !== "decline" && answer !== "withdraw") throw new ServerError("bad_input");
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r || (r.riderId !== uid && r.driverId !== uid)) throw new ServerError("not_found");
    const ask = r.timeAsk;
    if (!ask || !timeAskLive(r, this.now) || ask.id !== askId) throw new ServerError("changed");
    const role: Role = r.riderId === uid ? "rider" : "driver";
    if ((answer === "withdraw") !== (ask.by === role)) throw new ServerError("forbidden");
    if (answer === "accept" && this.timeClash(r, ask.to)) throw new ServerError("overlap");
    const params = { to: ask.to, from: ask.from, booked: r.status === "scheduled", pickup: r.pickup.label, who: this.nick(uid) };
    const asker = ask.by === "rider" ? r.riderId : ask.driver;
    if (answer === "accept") this.applyRideTime(r, ask.to);
    else {
      r.timeAsk = null;
      this.notifyRide(r);
    }
    if (answer !== "withdraw") this.pushTo(asker, answer === "accept" ? "ride_time_accepted" : "ride_time_declined", r, params);
    return this.rideView(r, uid);
  }

  /** 2.25 (V158): the ride takes its new time; status, driver and fare stay. Twin of siosia_apply_ride_time. */
  private applyRideTime(r: RideRow, to: number): void {
    const lateBefore = r.scheduledFor == null ? 0 : this.lateMin(r, r.scheduledFor);
    // A ride for now gets a booked time: "will set off" must not be said after it did.
    if (r.scheduledFor == null) r.departedAt = r.departedAt ?? r.acceptedAt;
    r.scheduledFor = to;
    if (r.status === "scheduled") r.dispatchStartedAt = to;
    r.timeAsk = null;
    r.lateNote = null; // 2.26: agreed back to the old time, an old "running late" must not come back
    this.notifyRide(r);
    this.tellLate(r, to, lateBefore);
  }

  /** 2.26 (V160): minutes after its appointment's start that a ride there, picked up at `t`, arrives. */
  private lateMin(r: RideRow, t: number): number {
    const a = r.leg === "there" && r.appointmentId ? this.db.appointments?.[r.appointmentId] : undefined;
    return a && a.status === "accepted" ? lateForStart(a.startsAt, r.estMin, t) : 0;
  }

  /**
   * 2.26 (FR-423, V160): the new time counts — the appointment's other person hears how late the
   * passenger will be, or that they are on time again; never the ride's driver, who agreed to it.
   * Twin of siosia_tell_late.
   */
  private tellLate(r: RideRow, to: number, before: number): void {
    const late = this.lateMin(r, to);
    if (late === before) return;
    const a = this.db.appointments![r.appointmentId!];
    const other = r.riderId === a.clientId ? a.providerId : a.clientId;
    if (!other || other === r.riderId || other === r.driverId) return;
    this.pushAppt(other, "ride_late", a, { who: this.nick(r.riderId), minutes: late, etaAt: to + r.estMin * 60_000 });
  }

  /**
   * 2.26 (FR-425, V159): an ask whose ride moved on is dropped silently; past its deadline it ends and
   * the asker is told; half-way the other side is reminded once. Twin of step 0a of siosia_sweep.
   */
  private sweepTimeAsks(): void {
    for (const r of Object.values(this.db.rides)) {
      const a = r.timeAsk;
      if (!a) continue;
      // One row must never stop the sweep, which runs inside every call.
      try {
        const matches = timeAskMatches(r);
        const over = this.now >= (a.until ?? a.to);
        if (matches && !over && !(a.remind != null && a.remind <= this.now)) continue;
        const asker = a.by === "rider" ? r.riderId : a.driver;
        const other = a.by === "rider" ? a.driver : r.riderId;
        const params = { to: a.to, from: a.from, booked: r.status === "scheduled", pickup: r.pickup.label };
        if (!matches) {
          r.timeAsk = null;
          this.notifyRide(r);
        } else if (over) {
          r.timeAsk = null;
          this.notifyRide(r);
          this.pushTo(asker, "ride_time_unanswered", r, { ...params, who: this.nick(other) });
        } else {
          a.remind = null;
          this.pushTo(other, "ride_time_asked", r, { ...params, who: this.nick(asker), again: true });
        }
      } catch (e) {
        console.warn("sweep: time ask skipped", r.id, e);
      }
    }
  }

  /**
   * 2.25 (V158): at `to` the driver would run into another ride or an accepted appointment (not the
   * ride's own) that the ride at its old time (a ride for now: from now) did not. A ride already
   * accepted or arrived keeps both people busy from now until it ends: a booking of the driver (as
   * driver) or of the rider (either role) before that new end is a clash too, unless it was before the
   * old one. Twin of siosia_time_clash.
   */
  private timeClash(r: RideRow, to: number): boolean {
    const driver = r.driverId;
    if (!driver) return false;
    const len = Math.max(r.estMin, 1) * 60_000;
    const hits = (start: number, end: number) => {
      const old = r.scheduledFor ?? this.now;
      return to < end && start < to + len && !(old < end && start < old + len);
    };
    if (r.status === "accepted" || r.status === "arrived") {
      const until = (r.scheduledFor ?? this.now) + len;
      const booked = Object.values(this.db.rides).some(
        (x) =>
          x.id !== r.id &&
          x.status === "scheduled" &&
          (x.driverId === driver || x.riderId === r.riderId || x.driverId === r.riderId) &&
          x.scheduledFor != null &&
          x.scheduledFor < to + len &&
          x.scheduledFor >= until
      );
      if (booked) return true;
    }
    return (
      Object.values(this.db.rides).some(
        (x) =>
          x.id !== r.id &&
          x.driverId === driver &&
          x.scheduledFor != null &&
          (x.status === "scheduled" || x.status === "accepted" || x.status === "arrived" || x.status === "in_progress") &&
          hits(x.scheduledFor, x.scheduledFor + Math.max(x.estMin, 1) * 60_000)
      ) ||
      Object.values(this.db.appointments ?? {}).some((a) => a.providerId === driver && a.status === "accepted" && a.id !== r.appointmentId && hits(a.startsAt, this.endOf(a)))
    );
  }

  /** 2.25: the live ask as a party sees it; nothing for anyone else. Twin of siosia_time_ask_json. */
  private timeAskView(r: RideRow, viewer: string | null): { timeAsk?: RideTimeAsk } {
    const a = r.timeAsk;
    if (!a || (r.riderId !== viewer && r.driverId !== viewer) || !timeAskLive(r, this.now)) return {};
    return { timeAsk: { id: a.id, to: a.to, from: a.from, by: a.by, mine: a.by === (r.riderId === viewer ? "rider" : "driver"), at: a.at, ...(a.until === undefined ? {} : { until: a.until }) } };
  }

  /** 2.26 (V162): my rides with a live ask waiting for my answer, oldest ask first. */
  private awaitingTimes(uid: string): RideView[] {
    return Object.values(this.db.rides)
      .filter((x) => x.timeAsk && (x.riderId === uid || x.driverId === uid) && x.timeAsk.by !== (x.riderId === uid ? "rider" : "driver") && timeAskLive(x, this.now))
      .sort((a, b) => a.timeAsk!.at - b.timeAsk!.at)
      .map((r) => this.rideView(r, uid));
  }

  // ---------- driver ----------

  setOnline(uid: string, online: boolean): void {
    this.requireUser(uid);
    this.sweep();
    if (online) {
      if (this.linkedRole(uid) === "rider") throw new ServerError("rider_only");
      if (!this.db.vehicles[uid]) throw new ServerError("no_vehicle");
      const active = this.activeRideOf(uid);
      if (active && active.riderId === uid) throw new ServerError("active_ride");
      const fresh = !this.db.drivers[uid]?.online;
      this.db.drivers[uid] = { online: true, lastSeen: this.now, standbyUntil: this.standbyUntil() };
      // A new online session reviews every pending request nearby again — including ones this
      // driver declined or let lapse earlier.
      if (fresh) this.clearDecisions(uid);
    } else {
      const active = this.activeRideOf(uid);
      if (active && active.driverId === uid) throw new ServerError("active_trip");
      this.goOffline(uid);
    }
    this.effects.notify.add(uid);
  }

  /**
   * Driver heartbeat while online: refreshes liveness, runs the sweep and — when the driver is
   * idle and sends a position — pulls offers for open requests within the dispatch radius.
   * The position is used for this computation only and is never stored.
   */
  heartbeat(uid: string, pos: LatLng | null): MyState {
    this.requireUser(uid);
    const d = this.db.drivers[uid];
    let idlePos: LatLng | null = null;
    if (d?.online) {
      d.lastSeen = this.now;
      d.standbyUntil = this.standbyUntil();
      this.sweep();
      if (pos && isValidLatLng(pos) && !this.activeRideOf(uid)) {
        idlePos = pos;
        this.pullOffers(uid, pos);
      }
    }
    return this.myState(uid, idlePos);
  }

  /**
   * "Show requests": the driver asks to see every pending request nearby again. Earlier Declines
   * and lapsed cards on open requests are cleared, then all requests in range are offered (one
   * card at a time, the rest queued). Drivers who cancelled a ride after accepting stay excluded.
   */
  refreshOffers(uid: string, pos: LatLng): MyState {
    this.requireUser(uid);
    if (!isValidLatLng(pos)) throw new ServerError("bad_input");
    const d = this.db.drivers[uid];
    if (!d?.online) throw new ServerError("not_online");
    d.lastSeen = this.now;
    this.sweep();
    if (this.activeDriverRideOf(uid)) throw new ServerError("active_trip");
    this.clearDecisions(uid);
    this.pullOffers(uid, pos);
    this.effects.notify.add(uid);
    return this.myState(uid, pos);
  }

  decideOffer(uid: string, offerId: string, decision: "accept" | "decline" | "timeout"): "won" | "ok" {
    this.requireUser(uid);
    this.touchDriver(uid);
    this.sweep();
    const o = this.db.offers[offerId];
    if (!o || o.driverId !== uid) throw new ServerError("not_found");
    const r = this.db.rides[o.rideId];
    if (decision === "accept") {
      if (o.status !== "offered") {
        throw new ServerError(r && r.status !== "requested" && r.driverId !== uid ? "taken" : "offer_expired");
      }
      if (!this.db.drivers[uid]?.online) throw new ServerError("not_online");
      if (this.activeRideOf(uid)) throw new ServerError("active_trip");
      // Atomic claim: only while the ride is still "requested" (SQL: UPDATE … WHERE status = 'requested').
      if (!r || r.status !== "requested" || r.round !== o.round) {
        this.closeOffer(o, "withdrawn");
        throw new ServerError("taken");
      }
      this.resetRoom(r);
      r.status = "accepted";
      r.driverId = uid;
      r.acceptedAt = this.now;
      this.closeOffer(o, "won");
      this.withdrawRideOffers(r.id);
      // The driver is busy now: their other cards go away (those rides stay open for others).
      for (const other of Object.values(this.db.offers))
        if (other.driverId === uid && (other.status === "offered" || other.status === "queued")) this.closeOffer(other, "withdrawn");
      this.notifyRide(r);
      this.pushTo(r.riderId, "driver_coming", r, { driver: this.db.users[uid].nickname });
      return "won";
    }
    if (o.status === "offered" || o.status === "queued") {
      if (decision === "timeout" && o.status === "offered" && o.offeredAt !== null && this.now < o.offeredAt + (this.cfg.timers.offerS - 1) * 1000)
        return "ok"; // early client timer; the server clock decides
      this.closeOffer(o, decision === "decline" ? "declined" : "timed_out");
      this.effects.notify.add(r?.riderId ?? uid);
    } else if (o.status === "withdrawn" || (o.status === "timed_out" && decision === "decline")) {
      // Decided after the card left the screen server-side (phone briefly offline, or a Decline
      // landing just after the countdown): a Decline is recorded as such; a timeout is like any
      // lapsed card and comes back after retryS.
      o.status = decision === "decline" ? "declined" : "timed_out";
      o.decidedAt = this.now;
    }
    return "ok";
  }

  /**
   * 2.2: the driver's phone saw the car move towards the pickup (FR-180). Told once, while the
   * ride is accepted; later calls and other statuses change nothing (the phone may repeat it).
   */
  depart(uid: string, rideId: string): RideView {
    this.requireUser(uid);
    this.touchDriver(uid);
    const r = this.db.rides[rideId];
    if (!r) throw new ServerError("not_found");
    if (r.driverId !== uid) throw new ServerError("forbidden");
    if (r.status === "accepted" && !r.departedAt) {
      r.departedAt = this.now;
      this.notifyRide(r);
      this.pushTo(r.riderId, "driver_departed", r, { driver: this.db.users[uid].nickname });
    }
    return this.rideView(r, uid);
  }

  /**
   * 2.26 (FR-424, V161): the driver on the way says about how late. The agreed time stays; the rider is
   * told (the same minutes again within a minute ring no second time). Twin of siosia_running_late.
   */
  runningLate(uid: string, rideId: string, minutes: number): RideView {
    this.requireUser(uid);
    this.touchDriver(uid);
    const r = this.db.rides[rideId];
    if (!r || r.driverId !== uid) throw new ServerError("not_found");
    if (r.status !== "accepted") throw new ServerError("illegal_transition");
    if (minutes !== 5 && minutes !== 10 && minutes !== 15) throw new ServerError("bad_input");
    const cur = r.lateNote;
    if (cur && this.lateLive(r) && cur.min === minutes && this.now - cur.at < 60_000) return this.rideView(r, uid);
    r.lateNote = { min: minutes, at: this.now, driver: uid, sched: r.scheduledFor ?? null };
    this.notifyRide(r);
    this.pushTo(r.riderId, "driver_late", r, { minutes, etaAt: this.lateEta(r), driver: this.nick(uid) });
    return this.rideView(r, uid);
  }

  /** 2.26 (V161): the note stands while the same driver is still on the way to the same time (twin of siosia_late_live). */
  private lateLive(r: RideRow): boolean {
    const n = r.lateNote;
    return !!n && r.status === "accepted" && r.driverId === n.driver && (r.scheduledFor ?? null) === n.sched;
  }

  /** 2.26: when the pickup is now expected; null for a ride ordered for now. */
  private lateEta(r: RideRow): number | null {
    const n = r.lateNote!;
    return n.sched === null ? null : Math.max(n.sched, n.at) + n.min * 60_000;
  }

  /** 2.26: the live note as a party sees it; nothing for anyone else. Twin of siosia_late_json. */
  private lateView(r: RideRow, viewer: string | null): { late?: RideLate } {
    if ((r.riderId !== viewer && r.driverId !== viewer) || !this.lateLive(r)) return {};
    return { late: { min: r.lateNote!.min, at: r.lateNote!.at, eta: this.lateEta(r) } };
  }

  advance(uid: string, rideId: string, to: "arrived" | "in_progress" | "completed", actualKm?: number): RideView {
    this.requireUser(uid);
    this.touchDriver(uid);
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r) throw new ServerError("not_found");
    if (r.driverId !== uid) throw new ServerError("forbidden");
    const legal =
      (r.status === "accepted" && to === "arrived") ||
      (r.status === "arrived" && to === "in_progress") ||
      (r.status === "in_progress" && to === "completed");
    if (!legal) throw new ServerError("illegal_transition");
    r.status = to;
    if (to === "arrived") {
      r.arrivedAt = this.now;
      this.pushTo(r.riderId, "driver_arrived", r, { driver: this.db.users[uid].nickname });
    }
    if (to === "in_progress") r.startedAt = this.now;
    if (to === "completed") {
      r.endedAt = this.now;
      const km = Number.isFinite(actualKm) ? Math.min(Math.max(actualKm ?? 0, 0), 1000) : 0;
      r.actualKm = round1(km);
      r.actualMin = round1((this.now - (r.startedAt ?? this.now)) / 60000);
    }
    this.notifyRide(r);
    return this.rideView(r, uid);
  }

  // ---------- after the ride ----------

  /** The rider marks the fare paid (§5); 2.16 (FR-372, PAY-5): the driver is told, once. */
  markPaid(uid: string, rideId: string): void {
    const r = this.afterRide(uid, rideId);
    if (r.riderId !== uid) throw new ServerError("forbidden");
    if (!r.paid) {
      r.paid = true;
      r.paidAt = this.now;
      if (r.driverId) this.pushTo(r.driverId, "ride_paid", r, { sender: this.nick(uid), total: this.rideAmount(r), currency: r.currency, pickup: r.pickup.label });
    }
    this.notifyRide(r);
  }

  /**
   * 2.16 (FR-372, PAY-5, feature paidUndo): the rider takes "Mark as paid" back within 24 h of
   * pressing it — the fare is due again and the driver is told. Review of 2.16: only while it can be
   * marked paid again (the after-ride window, 24 h from the end), and once per ride (no toggling
   * that pushes to the driver each time).
   */
  unmarkPaid(uid: string, rideId: string): void {
    this.requireUser(uid);
    const r = this.db.rides[rideId];
    if (!r || (r.riderId !== uid && r.driverId !== uid)) throw new ServerError("not_found");
    if (r.riderId !== uid) throw new ServerError("forbidden");
    if (r.status !== "completed" || !r.paid) throw new ServerError("illegal_transition");
    if (r.paidAt == null || this.now >= r.paidAt + PAID_UNDO_MS) throw new ServerError("window_closed");
    if (r.endedAt !== null && this.now > r.endedAt + SERVER.afterRideWindowS * 1000) throw new ServerError("window_closed");
    if (r.unpaidAt != null) throw new ServerError("illegal_transition");
    r.paid = false;
    r.paidAt = null;
    r.unpaidAt = this.now;
    if (r.driverId) this.pushTo(r.driverId, "ride_unpaid", r, { sender: this.nick(uid), total: this.rideAmount(r), currency: r.currency, pickup: r.pickup.label });
    this.notifyRide(r);
  }

  markCollected(uid: string, rideId: string): void {
    const r = this.afterRide(uid, rideId);
    if (r.driverId !== uid) throw new ServerError("forbidden");
    r.collected = true;
    this.notifyRide(r);
  }

  rate(uid: string, rideId: string, stars: number, comment: string): void {
    const r = this.afterRide(uid, rideId);
    const to = r.riderId === uid ? r.driverId : r.driverId === uid ? r.riderId : null;
    if (!to) throw new ServerError("forbidden");
    const s = Math.round(stars);
    if (s < 1 || s > 5) throw new ServerError("bad_input");
    if (this.db.ratings.some((x) => x.rideId === rideId && x.fromUser === uid)) throw new ServerError("already_rated");
    this.db.ratings.push({ rideId, fromUser: uid, toUser: to, stars: s, comment: comment.trim().slice(0, 140), createdAt: this.now });
    this.notifyRide(r);
  }

  /** 2.9 (FR-315, V74): the rider thanks the driver with a tip — once, within the after-ride window. */
  tipRide(uid: string, rideId: string, amount: number): RideView {
    const r = this.afterRide(uid, rideId);
    if (r.riderId !== uid || !r.driverId) throw new ServerError("forbidden");
    const v = tipAmount(amount, TIP_RIDE_MAX);
    if (r.tip != null) throw new ServerError("already_tipped");
    r.tip = v;
    r.tipAt = this.now;
    this.pushTo(r.driverId, "ride_tip", r, { sender: this.nick(uid), total: v, currency: r.currency, pickup: r.pickup.label });
    this.notifyRide(r);
    return this.rideView(r, uid);
  }

  private afterRide(uid: string, rideId: string): RideRow {
    this.requireUser(uid);
    const r = this.db.rides[rideId];
    if (!r || (r.riderId !== uid && r.driverId !== uid)) throw new ServerError("not_found");
    if (r.status !== "completed") throw new ServerError("illegal_transition");
    if (r.endedAt !== null && this.now > r.endedAt + SERVER.afterRideWindowS * 1000) throw new ServerError("window_closed");
    return r;
  }

  // ---------- system ----------

  /** Timeouts, expiry, lost drivers. Runs on every call ("expiry check on read") and on a timer. */
  sweep(): void {
    const { offerS } = this.cfg.timers;
    this.sweepAppointments();
    this.sweepFamily();
    this.sweepTimeAsks();
    this.sweepBookings();
    this.sweepDirect(); // 2.17 (V126): the 12-month retention of General threads
    for (const o of Object.values(this.db.offers)) {
      if (o.status === "offered" && o.offeredAt !== null && this.now >= o.offeredAt + offerS * 1000) this.closeOffer(o, "timed_out");
    }
    for (const [uid, d] of Object.entries(this.db.drivers)) {
      if (!d.online) continue;
      const silentMs = this.now - d.lastSeen;
      // Silent > 12 s (tab killed, phone offline): the driver loses their cards at once…
      if (silentMs > SERVER.driverStaleS * 1000) {
        for (const o of Object.values(this.db.offers))
          if (o.driverId === uid && (o.status === "offered" || o.status === "queued")) this.closeOffer(o, "withdrawn");
      }
      // …and an idle driver silent for 60 s is set offline (a short screen lock is tolerated).
      if (silentMs > SERVER.driverLostS * 1000 && !this.activeDriverRideOf(uid)) {
        d.online = false;
        this.effects.notify.add(uid);
      }
    }
    for (const r of Object.values(this.db.rides)) {
      if (r.status === "requested" && this.now >= this.expiresAt(r)) {
        this.endRide(r, "expired", "system", null);
      } else if ((r.status === "accepted" || r.status === "arrived") && r.driverId) {
        // A booked ride gives its driver until 15 min after the booked time to show up.
        if (r.scheduledFor != null && this.now < r.scheduledFor + SERVER.bookingLateS * 1000) continue;
        // 2.26 (V161): a driver who said "running late" is given that much longer.
        const n = r.lateNote;
        if (n && this.lateLive(r) && this.now < Math.max(n.sched ?? n.at, n.at) + n.min * 60_000 + SERVER.rideDriverLostS * 1000) continue;
        const d = this.db.drivers[r.driverId];
        // Silent for minutes is normal on an iPhone (screen locked, Maps in front): wait longer.
        if (!d || this.now - d.lastSeen > SERVER.rideDriverLostS * 1000) {
          const lost = r.driverId;
          if (d) d.online = false;
          this.redispatch(r, "driver_lost");
          this.effects.notify.add(lost);
        }
      } else if (r.status === "in_progress") {
        // 2.18 (RIDE-2, FR-395, V135): the driver silent for max(3 × estimate, 60 min) since the trip
        // started — the ride ends by itself, completed (the fare as agreed), by the system.
        // It ends at the moment it became overdue (never later than now): a ride stuck from before 2.18
        // lands in its own day and week; one that ended over 24 h ago is not announced (rideNews).
        const overdue = rideOverdueMs(r.estMin);
        const d = r.driverId ? this.db.drivers[r.driverId] : undefined;
        const from = r.startedAt ?? r.acceptedAt ?? r.requestedAt;
        if (this.now >= from + overdue && (!d || this.now >= d.lastSeen + overdue))
          this.endUnfinished(r, "system", "driver_silent", Math.min(this.now, Math.max(from, d ? d.lastSeen : -Infinity) + overdue));
      }
    }
  }

  /**
   * 2.18 (RIDE-2, FR-395, V135, feature riderEnd): the rider ends a ride still in progress once it has
   * run max(3 × estimate, 60 min) — the driver forgot Complete. Twin of siosia_rider_end (not_found →
   * illegal_transition → too_early).
   */
  riderEnd(uid: string, rideId: string): RideView {
    this.requireUser(uid);
    this.sweep();
    const r = this.db.rides[rideId];
    if (!r || r.riderId !== uid) throw new ServerError("not_found");
    if (r.status !== "in_progress") throw new ServerError("illegal_transition");
    if (this.now < (r.startedAt ?? r.acceptedAt ?? r.requestedAt) + rideOverdueMs(r.estMin)) throw new ServerError("too_early");
    this.endUnfinished(r, "rider", "rider_ended");
    return this.rideView(r, uid);
  }

  /** A ride in progress marked done without the driver's Complete: no actual totals; both refetch; news told. */
  private endUnfinished(r: RideRow, by: "rider" | "system", reason: string, endedAt = this.now): void {
    const before = this.rideState(r);
    r.status = "completed";
    r.endedAt = endedAt;
    r.cancelledBy = by;
    r.cancelReason = reason;
    r.actualKm = null;
    r.actualMin = null;
    this.notifyRide(r);
    this.rideNews(before, r);
  }

  /**
   * Bookings: a claimed one starts (driver on the way) `leadMin` before its time; an unclaimed one
   * opens to normal dispatch `openMin` before. Either waits while its people are busy and gives up
   * 15 minutes after the booked time.
   */
  private sweepBookings(): void {
    const { leadMin, openMin } = this.cfg.booking;
    const lateMs = SERVER.bookingLateS * 1000;
    for (const r of Object.values(this.db.rides)) {
      if (r.status !== "scheduled" || r.scheduledFor == null) continue;
      const t = r.scheduledFor;
      if (this.now < t - (r.driverId ? leadMin : openMin) * 60_000) continue;
      // A booking whose rider no longer exists ends; one whose driver is gone loses its driver.
      const rider = this.db.users[r.riderId];
      if (!rider || rider.deleted) {
        this.endRide(r, "cancelled", "system", "user_gone");
        continue;
      }
      if (r.driverId && (!this.db.users[r.driverId] || this.db.users[r.driverId].deleted)) r.driverId = null;
      // Busy = any active ride in either role (a rider who is driving someone is busy too).
      const riderBusy = !!this.activeRideOf(r.riderId);
      if (r.driverId && !riderBusy && !this.activeRideOf(r.driverId)) this.startBooking(r);
      else if (!r.driverId && !riderBusy) this.openBooking(r);
      else if (this.now > t + lateMs) {
        if (riderBusy) this.endRide(r, "expired", "system", null);
        else this.openBooking(r);
      }
    }
  }

  /** Claimed booking: the ride is now accepted and the driver on duty (even before their app opens). */
  private startBooking(r: RideRow): void {
    const driverId = r.driverId!;
    r.status = "accepted";
    r.acceptedAt = this.now;
    r.dispatchStartedAt = this.now;
    // 2.18 (RIDE-5, V137): this ride switched standby on — it ends with the ride if that is cancelled or taken away.
    // Standby the driver's own going online started (still running, bound to no ride) stays theirs.
    const prev = this.db.drivers[driverId];
    const own = !!prev && prev.standbyUntil != null && prev.standbyUntil > this.now && !prev.standbyRide;
    this.db.drivers[driverId] = { online: true, lastSeen: this.now, standbyUntil: this.standbyUntil(), standbyRide: own ? null : r.id };
    for (const o of Object.values(this.db.offers))
      if (o.driverId === driverId && (o.status === "offered" || o.status === "queued")) this.closeOffer(o, "withdrawn");
    this.notifyRide(r);
    this.pushTo(driverId, "time_to_go", r, { pickup: r.pickup.label, rider: this.db.users[r.riderId]?.nickname ?? "" });
    this.pushTo(r.riderId, "driver_coming", r, { driver: this.db.users[driverId]?.nickname ?? "" });
  }

  /** Unclaimed (or its driver still busy): the booking becomes a normal request. */
  private openBooking(r: RideRow): void {
    const had = r.driverId;
    const before = this.rideState(r);
    r.status = "requested";
    r.driverId = null;
    r.dispatchStartedAt = this.now;
    r.notifiedCount = 0;
    this.effects.pingDrivers = true;
    this.effects.notify.add(r.riderId);
    if (had) this.effects.notify.add(had);
    this.pushTo(r.riderId, "booking_open", r, {});
    this.pushStandby(r);
    this.rideNews(before, r);
  }

  private standbyUntil(): number | null {
    return this.cfg.standbyHours > 0 ? this.now + this.cfg.standbyHours * 3600_000 : null;
  }

  /** Drivers on standby whose app is not in front (phone locked, app closed) hear about a new request. */
  private pushStandby(r: RideRow): void {
    for (const [d, row] of Object.entries(this.db.drivers)) {
      if (!row.standbyUntil || row.standbyUntil <= this.now) continue;
      if (row.online && this.now - row.lastSeen < SERVER.activeAppS * 1000) continue; // the offer card shows it
      const u = this.db.users[d];
      if (!u || u.deleted || d === r.riderId || r.excluded.includes(d) || !this.db.vehicles[d] || !this.sameRealm(d, r.riderId)) continue;
      if (this.linkedRole(d) === "rider" || this.activeRideOf(d)) continue;
      this.pushTo(d, "request_new", r, { pickup: r.pickup.label });
    }
  }

  private pushTo(userId: string, kind: PushKind, r: RideRow, params: PushParams): void {
    if (!this.isMember(userId)) return;
    this.deliver({ userId, kind, rideId: r.id, params: { at: r.scheduledFor ?? null, ...params } });
  }

  /** A notification out (push) and kept for the bell (2.9, V73); the bell refreshes live. */
  private deliver(ev: PushEvent): void {
    this.effects.push.push(ev);
    const all = (this.db.notifications ??= []);
    all.push({
      id: this.nextId("n"),
      userId: ev.userId,
      kind: ev.kind,
      params: ev.params,
      rideId: ev.rideId,
      appointmentId: ev.appointmentId ?? null,
      createdAt: this.now,
      readAt: null
    });
    const mine = all.filter((n) => n.userId === ev.userId);
    if (mine.length > NOTIF_MAX) {
      const drop = new Set(mine.slice(0, mine.length - NOTIF_MAX));
      this.db.notifications = all.filter((n) => !drop.has(n));
    }
    this.effects.notify.add(ev.userId);
  }

  /** 2.9 (FR-312): my notifications, newest first (the last 60 days, at most 50), and how many are unread. */
  notifications(uid: string): { items: NotificationItem[]; unread: number } {
    this.requireUser(uid);
    const mine = (this.db.notifications ?? []).filter((n) => n.userId === uid && n.createdAt > this.now - NOTIF_KEEP_MS);
    return {
      items: mine
        .slice()
        .reverse()
        .slice(0, NOTIF_LIST)
        .map((n) => ({ id: n.id, kind: n.kind, params: n.params, rideId: n.rideId, appointmentId: n.appointmentId, createdAt: n.createdAt, read: n.readAt !== null })),
      unread: mine.filter((n) => n.readAt === null).length
    };
  }

  /** 2.9 (FR-312): opening the bell marks everything read. */
  readNotifications(uid: string): void {
    this.requireUser(uid);
    for (const n of this.db.notifications ?? []) if (n.userId === uid && n.readAt === null) n.readAt = this.now;
    this.effects.notify.add(uid);
  }

  /** When an open request expires; a booked one waits at least until 15 min after its time. */
  private expiresAt(r: RideRow): number {
    const base = r.dispatchStartedAt + this.cfg.timers.expiryS * 1000;
    return r.scheduledFor != null ? Math.max(base, r.scheduledFor + SERVER.bookingLateS * 1000) : base;
  }

  // ---------- 2.0: catalog, offers, My place ----------

  /** The enabled catalog with who offers each "time" entry (public ids only), without the viewer. */
  catalog(uid: string): CatalogItem[] {
    this.requireMember(uid);
    return this.cfg.services
      .filter((e) => e.enabled)
      .map((e) => ({
        ...e,
        providers:
          e.kind !== "time"
            ? []
            : Object.values(this.db.users)
                // 2.8 (V68, V70): who offers it (or its base), or has a contract for it with my family
                .filter(
                  (u) =>
                    !u.deleted &&
                    u.id !== uid &&
                    this.isMember(u.id) &&
                    this.sameRealm(uid, u.id) &&
                    this.listed(u.id, uid) &&
                    (this.offersService(u.id, e) || this.contractRate(uid, u.id, e.id) !== null)
                )
                .sort((a, b) => a.nickname.localeCompare(b.nickname))
                // Whoever browses the catalog may see the providers' photos (FR-211).
                .map((u): CatalogProvider => ({ ...this.publicParty(u.id, true), contractRate: this.contractRate(uid, u.id, e.id)?.perHour ?? null }))
      }));
  }

  /** Services I offer (FR-093): enabled "time" entries; a master profile's preset cannot change. */
  setOffers(uid: string, ids: string[]): Profile {
    const u = this.requireUser(uid);
    if (this.linkedMaster(uid)) throw new ServerError("forbidden");
    for (const id of ids) {
      const e = this.service(id);
      if (!e || e.kind !== "time" || !e.enabled) throw new ServerError("bad_service");
    }
    u.offers = [...new Set(ids)];
    this.effects.notify.add(uid);
    return this.getProfile(uid)!;
  }

  /** My place (FR-140); null clears it. */
  saveHome(uid: string, place: Place | null): Profile {
    const u = this.requireUser(uid);
    if (place !== null && (!isValidLatLng(place) || !String(place.label ?? "").trim())) throw new ServerError("bad_input");
    u.home = place === null ? null : cleanPlace(place);
    return this.getProfile(uid)!;
  }

  // ---------- 2.0: appointments ----------

  /**
   * Send request (V3, V4, V23): optionally a weekly / every-2-weeks series. 2.1 (V34): without a
   * provider it is an open request to every other member — the same rules, minus the provider's.
   */
  requestService(uid: string, input: ServiceRequestInput): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const e = this.service(input.serviceId);
    if (!e || e.kind !== "time" || !e.enabled || !e.duration) throw new ServerError("bad_service");
    const open = input.providerId == null;
    const provider = open ? null : Object.values(this.db.users).find((u) => !u.deleted && u.publicId === input.providerId);
    if (!open) {
      if (!provider || provider.id === uid || !this.isMember(provider.id) || !this.sameRealm(uid, provider.id)) throw new ServerError("no_provider");
      // 2.8 (V68, V70): offered (itself or its base), or on a contract between my family and them.
      if (!this.offersService(provider.id, e) && !this.contractRate(uid, provider.id, e.id)) throw new ServerError("not_offered");
    }
    const { minLeadMin, maxDays } = this.cfg.booking;
    const t0 = input.startsAt;
    if (!Number.isFinite(t0) || t0 < this.now + minLeadMin * 60_000 || t0 > this.now + maxDays * 86_400_000) throw new ServerError("bad_time");
    const d = Math.round(input.durationMin);
    if (!Number.isFinite(input.durationMin) || d < e.duration.min || d > e.duration.max || (d - e.duration.min) % e.duration.step !== 0)
      throw new ServerError("bad_duration");
    const note = String(input.note ?? "").trim();
    const place = input.place ?? null;
    if ((place === null && e.needsPlace) || (place !== null && (!isValidLatLng(place) || !String(place.label ?? "").trim())) || note.length > 200)
      throw new ServerError("bad_input");
    // 2.3 (FR-201): the client's own kids come along, on every occurrence of a series.
    const kidIds = input.kidIds == null ? [] : this.ownKidIds(uid, input.kidIds);
    // 2.12.2: a custom payment per occurrence (1 … 10000, two decimals) replaces the rate.
    const custom = input.customPrice == null ? null : round2(Number(input.customPrice));
    if (custom !== null && (!Number.isFinite(custom) || custom < 1 || custom > CUSTOM_PRICE_MAX)) throw new ServerError("bad_input");
    // 2.6 (FR-262, V62): an active contract between my family and the provider sets the rate.
    const { rate, price, contractId } = custom !== null ? { rate: null, price: custom, contractId: null } : this.priceFor(e, uid, provider?.id ?? null, d);
    // The occurrences: one, or a series at the same wall-clock time every 1 or 2 weeks.
    const tz = this.cfg.timezone;
    const { seriesMaxCount, seriesMaxDays } = this.cfg.appointment;
    let starts = [t0];
    const rep = input.repeat;
    if (rep) {
      if (rep.every !== 1 && rep.every !== 2) throw new ServerError("bad_repeat");
      starts = [];
      if (typeof rep.count === "number") {
        if (rep.count < 2 || rep.count > seriesMaxCount) throw new ServerError("bad_repeat");
        for (let k = 0; k < rep.count; k++) starts.push(addWeeksWallClock(t0, k * rep.every, tz));
      } else if (typeof rep.until === "number") {
        const last = localDate(rep.until, tz);
        for (let k = 0; k <= seriesMaxCount; k++) {
          const t = addWeeksWallClock(t0, k * rep.every, tz);
          if (localDate(t, tz) > last) break;
          starts.push(t);
        }
        if (starts.length < 2 || starts.length > seriesMaxCount) throw new ServerError("bad_repeat");
      } else throw new ServerError("bad_repeat");
      if (starts[starts.length - 1] > this.now + seriesMaxDays * 86_400_000) throw new ServerError("bad_repeat");
    }
    // Limits: ≤ 10 open single appointments, ≤ 3 open series, ≤ 20 new a day (a series counts once).
    const appts = Object.values(this.db.appointments ?? {});
    if (starts.length === 1) {
      if (appts.filter((a) => a.clientId === uid && !a.seriesId && (a.status === "requested" || a.status === "accepted") && a.startsAt > this.now).length >= SERVER.maxOpenAppointments)
        throw new ServerError("too_many");
    } else if (
      Object.values(this.db.series ?? {}).filter(
        (s) =>
          s.clientId === uid &&
          (s.status === "requested" || s.status === "answered") &&
          appts.some((a) => a.seriesId === s.id && (a.status === "requested" || a.status === "accepted") && a.startsAt > this.now)
      ).length >= SERVER.maxOpenSeries
    )
      throw new ServerError("too_many");
    const dayAgo = this.now - 86_400_000;
    if (
      appts.filter((a) => a.clientId === uid && !a.seriesId && a.requestedAt > dayAgo).length +
        Object.values(this.db.series ?? {}).filter((s) => s.clientId === uid && s.requestedAt > dayAgo).length >=
      SERVER.maxRequestsPerDay
    )
      throw new ServerError("too_many");
    const base = {
      clientId: uid,
      providerId: provider?.id ?? null,
      serviceId: e.id,
      durationMin: d,
      place: place ? cleanPlace(place) : null,
      note,
      price,
      currency: this.cfg.tariff.currency
    };
    let series: SeriesRow | null = null;
    const priced = { rate, contractId, actualMin: null, summarySent: false, customPrice: custom !== null };
    if (starts.length > 1) {
      series = {
        ...base,
        id: this.nextId("s"),
        rule: rep!.every === 1 ? "weekly" : "biweekly",
        firstStart: starts[0],
        count: starts.length,
        until: starts[starts.length - 1],
        status: "requested",
        rideTemplates: [],
        templatesAt: null,
        requestedAt: this.now,
        answeredAt: null
      };
      (this.db.series ??= {})[series.id] = series;
    }
    let first: ApptRow | null = null;
    starts.forEach((t, i) => {
      const a: ApptRow = {
        ...base,
        id: this.nextId("a"),
        status: "requested",
        startsAt: t,
        requestedAt: this.now,
        answeredAt: null,
        endedAt: null,
        cancelledBy: null,
        cancelReason: null,
        reminded: [],
        seriesId: series?.id ?? null,
        seq: series ? i + 1 : null,
        ...priced
      };
      (this.db.appointments ??= {})[a.id] = a;
      if (kidIds.length) (this.db.appointmentKids ??= {})[a.id] = [...kidIds];
      first ??= a;
    });
    this.notifyAppt(first!);
    if (provider) this.pushAppt(provider.id, "appt_new", first!, this.seriesParams(series));
    else {
      // V36: every other member hears once (a series as its first date); their lists and badges update.
      // 2.15 (FR-353): not the client's own family — they cannot take it (FR-254).
      for (const m of this.members(uid))
        if (this.sameRealm(uid, m) && !this.sameFamily(uid, m)) this.pushAppt(m, "appt_open", first!, { ...this.seriesParams(series), open: true });
      this.notifyMembers();
    }
    return this.apptView(first!, uid);
  }

  /** Accept / Decline (V5, V24): a series is answered as a whole; Accept declines the clashes. */
  answerAppointment(uid: string, id: string, decision: "accept" | "decline"): AppointmentView {
    this.requireUser(uid);
    if (decision !== "accept" && decision !== "decline") throw new ServerError("bad_input");
    this.sweep();
    const a = this.db.appointments?.[id];
    if (!a || a.providerId !== uid) throw new ServerError("not_found");
    if (a.status !== "requested") throw new ServerError("illegal_transition");
    this.settle(uid, a, decision);
    this.notifyAppt(a);
    return this.apptView(a, uid);
  }

  /**
   * 2.1 "I can do it" (V35, FR-163): the caller becomes the provider of someone's open request and
   * it is accepted at once — the first taker wins; a series is taken as a whole (its clashing dates
   * declined, as on Accept); a single request that clashes with the caller's schedule stays open,
   * and so does a series none of whose open dates the caller is free for (nothing to accept).
   */
  takeRequest(uid: string, id: string): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    if (!a || !this.sameRealm(uid, a.clientId)) throw new ServerError("not_found");
    // 2.6 (FR-254): my family's open request is ours, not one to take.
    if (a.clientId === uid || this.sameFamily(uid, a.clientId)) throw new ServerError("forbidden");
    if (a.providerId !== null) throw new ServerError("taken");
    if (a.status !== "requested" || a.startsAt <= this.now) throw new ServerError("illegal_transition");
    // Before the claim (twin of siosia_take_request): nothing is changed or told when it clashes —
    // a single request the caller is busy for, or a series none of whose open dates the caller is
    // free for (every date declined would be no take at all).
    const free = (o: ApptRow) => !this.providerBusy(uid, o.startsAt, o.durationMin, o.id);
    const open = a.seriesId ? this.occurrences(a.seriesId).filter((o) => o.providerId === null && o.status === "requested") : [a];
    if (!open.some(free)) throw new ServerError("overlap");
    // The claim (SQL: UPDATE … WHERE provider_id IS NULL AND status = 'requested'), then the Accept.
    if (a.seriesId) {
      this.db.series![a.seriesId].providerId = uid;
      for (const o of this.occurrences(a.seriesId)) if (o.providerId === null && o.status === "requested") o.providerId = uid;
    } else a.providerId = uid;
    this.settle(uid, a, "accept");
    // 2.6 (FR-262): the taker's contract with the client's family reprices what was accepted.
    const e = this.service(a.serviceId);
    // 2.12.2: a custom payment stays as the client set it.
    const p = e && !a.customPrice ? this.priceFor(e, a.clientId, uid, a.durationMin) : null;
    if (p?.contractId) {
      for (const o of a.seriesId ? this.occurrences(a.seriesId) : [a])
        if (o.providerId === uid && o.status === "accepted") Object.assign(o, { rate: p.rate, contractId: p.contractId, price: priceFor(p.rate!, o.durationMin) });
      if (a.seriesId) this.db.series![a.seriesId].price = p.price;
    }
    this.notifyMembers();
    return this.apptView(a, uid);
  }

  /** The provider's answer to a requested appointment (a series as a whole; Accept declines the clashes). */
  private settle(uid: string, a: ApptRow, decision: "accept" | "decline"): void {
    if (!a.seriesId) {
      if (decision === "accept") {
        if (this.providerBusy(uid, a.startsAt, a.durationMin, a.id)) throw new ServerError("overlap");
        a.status = "accepted";
        a.answeredAt = this.now;
        this.pushAppt(a.clientId, "appt_accepted", a, {});
      } else {
        a.status = "declined";
        a.answeredAt = this.now;
        a.endedAt = this.now;
        this.detachKids(a);
        this.pushAppt(a.clientId, "appt_declined", a, {});
      }
    } else {
      const s = this.db.series![a.seriesId];
      const declined: number[] = [];
      let accepted = 0;
      for (const o of this.occurrences(a.seriesId).filter((x) => x.status === "requested")) {
        o.answeredAt = this.now;
        if (decision === "accept" && !this.providerBusy(uid, o.startsAt, o.durationMin, o.id)) {
          o.status = "accepted";
          accepted++;
        } else {
          o.status = "declined";
          o.endedAt = this.now;
          this.detachKids(o);
          if (decision === "accept") declined.push(o.startsAt);
        }
      }
      s.status = "answered";
      s.answeredAt = this.now;
      this.pushAppt(a.clientId, accepted > 0 ? "appt_accepted" : "appt_declined", a, { ...this.seriesParams(s), accepted, declined });
    }
  }

  /** Cancel (FR-102, V25): this one or all remaining; rides follow; the other party is told once. */
  cancelAppointment(uid: string, id: string, reason?: string | null, scope: "one" | "series" = "one"): void {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    if (!a || (a.clientId !== uid && a.providerId !== uid)) throw new ServerError("not_found");
    const who = a.clientId === uid ? "client" : "provider";
    const allowed = (x: ApptRow) => x.status === "accepted" || (x.status === "requested" && who === "client");
    const series = scope === "series" && !!a.seriesId;
    let targets: ApptRow[];
    if (series) {
      targets = this.occurrences(a.seriesId!).filter((x) => x.startsAt > this.now && allowed(x));
      if (!targets.length) throw new ServerError("illegal_transition");
    } else {
      if (this.now >= a.startsAt || !allowed(a)) throw new ServerError("illegal_transition");
      targets = [a];
    }
    const why = String(reason ?? "").trim().slice(0, 60) || null;
    for (const x of targets) {
      // 2.16 (FR-379, SEC-4): a request withdrawn before anyone accepted it lets go of its kids
      if (x.status === "requested") this.detachKids(x);
      x.status = "cancelled";
      x.endedAt = this.now;
      x.cancelledBy = who;
      x.cancelReason = why;
      this.notifyAppt(x);
    }
    // 2.1: a withdrawn open request leaves everyone's "You could help" list (nobody else is told).
    if (targets.some((x) => x.providerId === null)) this.notifyMembers();
    this.cascadeRides(targets.map((x) => x.id));
    this.withdrawChanges(targets.map((x) => x.id)); // 2.14 (FR-336)
    if (a.seriesId && !this.occurrences(a.seriesId).some((x) => (x.status === "requested" || x.status === "accepted") && x.startsAt > this.now)) {
      const s = this.db.series![a.seriesId];
      if (s.status === "requested" || s.status === "answered") s.status = "cancelled";
    }
    this.pushAppt(who === "client" ? a.providerId : a.clientId, "appt_cancelled", a, {
      who: this.db.users[uid]?.nickname ?? "",
      ...(series ? { from: targets[0].startsAt, left: targets.length } : {})
    });
  }

  getAppointment(uid: string, id: string): AppointmentView {
    this.requireMember(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    // 2.1: an open request also opens for a member who could take it (candidate view, V34); 2.6: my family's too.
    if (!a || (!this.sees(uid, a) && !this.takeable(a, uid))) throw new ServerError("not_found");
    return this.apptView(a, uid);
  }

  /** A series ride template (V26): the caller is the passenger; bookings within the horizon at once. */
  setRideTemplate(uid: string, seriesId: string, t: RideTemplateInput): AppointmentView {
    this.requireUser(uid);
    if (this.linkedRole(uid) === "driver") throw new ServerError("driver_only");
    this.sweep();
    const s = this.db.series?.[seriesId];
    if (!s || (s.clientId !== uid && s.providerId !== uid)) throw new ServerError("not_found");
    if (s.status !== "answered" || !this.occurrences(s.id).some((x) => x.status === "accepted")) throw new ServerError("not_accepted");
    if (t.leg !== "there" && t.leg !== "back") throw new ServerError("bad_leg");
    // Bounded like a booking (bookFor): what the sweep books later must be bookable there. The
    // estimates are kept to 3 decimals (as in SQL), and a trip that rounds to 0 km is none.
    if (
      !Number.isFinite(t.offsetMin) ||
      !Number.isFinite(t.estKm) ||
      !Number.isFinite(t.estMin) ||
      round3(t.estKm) <= 0 ||
      t.estMin < 0 ||
      t.estMin > MAX_EST_MIN ||
      !t.pickup ||
      !t.dropoff ||
      !isValidLatLng(t.pickup) ||
      !isValidLatLng(t.dropoff) ||
      !String(t.pickup.label ?? "").trim() ||
      !String(t.dropoff.label ?? "").trim()
    )
      throw new ServerError("bad_input");
    // Over the longest trip is too far, as for a booking (not a bad template).
    if (t.estKm > this.cfg.maxTripKm) throw new ServerError("too_far");
    const off = Math.trunc(t.offsetMin);
    if ((t.leg === "there" && (off < -1440 || off > -1)) || (t.leg === "back" && (off < -s.durationMin || off > 1440))) throw new ServerError("bad_time");
    const role: PartyRole = s.clientId === uid ? "client" : "provider";
    // Stored clean: only the known keys (cleanPlace drops anything else in the places).
    const tpl: StoredTemplate = {
      passenger: role,
      leg: t.leg,
      pickup: cleanPlace(t.pickup),
      dropoff: cleanPlace(t.dropoff),
      offsetMin: off,
      estKm: round3(t.estKm),
      estMin: round3(t.estMin),
      fareIsEstimate: t.fareIsEstimate === true
    };
    // The same template again changes nothing and tells nobody (a party cannot flood the other).
    const same = s.rideTemplates.some((x) => x.passenger === role && x.leg === t.leg && sameTemplate(x, tpl));
    if (!same) s.rideTemplates = [...s.rideTemplates.filter((x) => !(x.passenger === role && x.leg === t.leg)), tpl];
    this.materialize(s.id);
    const occ = this.occurrences(s.id);
    const a = occ.find((x) => (x.status === "requested" || x.status === "accepted") && x.startsAt > this.now) ?? occ[occ.length - 1];
    if (!same)
      this.pushAppt(role === "client" ? s.providerId : s.clientId, "appt_ride_added", a, {
        ...this.seriesParams(s),
        leg: t.leg,
        who: this.db.users[uid]?.nickname ?? "",
        repeat: true
      });
    this.notifyAppt(a);
    return this.apptView(a, uid);
  }

  /** No more rides for this series (the caller's template for a leg); existing bookings stay. */
  dropRideTemplate(uid: string, seriesId: string, leg: Leg): void {
    this.requireUser(uid);
    const s = this.db.series?.[seriesId];
    if (!s || (s.clientId !== uid && s.providerId !== uid)) throw new ServerError("not_found");
    const role: PartyRole = s.clientId === uid ? "client" : "provider";
    s.rideTemplates = s.rideTemplates.filter((x) => !(x.passenger === role && x.leg === leg));
    this.notifyAppt(s);
  }

  /** Planned (V17): upcoming appointments and rides of both roles; 2.1: others' open requests (V34). */
  planned(uid: string): Planned {
    this.requireMember(uid);
    this.sweep();
    return {
      appointments: Object.values(this.db.appointments ?? {})
        .filter(
          (a) =>
            this.sees(uid, a) &&
            (((a.status === "requested" || a.status === "accepted") && this.endOf(a) > this.now) ||
              // 2.14 (FR-339): a finished one with a new length pending between its parties
              // (2.20, FR-412: between its two sides — the families too)
              (a.status === "done" && this.sideOf(uid, a) !== null && this.pendingChange(a.id) !== null))
        )
        .sort((x, y) => x.startsAt - y.startsAt)
        .map((a) => this.apptView(a, uid)),
      rides: Object.values(this.db.rides)
        .filter((r) => (r.riderId === uid || r.driverId === uid) && (r.status === "scheduled" || isActive(r.status)))
        .sort((x, y) => (x.scheduledFor ?? x.requestedAt) - (y.scheduledFor ?? y.requestedAt))
        .map((r) => this.rideView(r, uid)),
      open: this.openFor(uid).map((a) => this.apptView(a, uid))
    };
  }

  /** History (FR-133): finished appointments and rides, the last 50 of each, newest first. */
  timeline(uid: string): HistoryItem[] {
    this.requireMember(uid);
    const appts: HistoryItem[] = Object.values(this.db.appointments ?? {})
      .filter((a) => this.sees(uid, a) && ["done", "not_held", "declined", "cancelled", "expired"].includes(a.status))
      .sort((x, y) => y.startsAt - x.startsAt)
      .slice(0, SERVER.historyLimit)
      .map((a) => ({ kind: "appointment", at: a.startsAt, appointment: this.apptView(a, uid) }));
    const rides: HistoryItem[] = Object.values(this.db.rides)
      .filter((r) => (r.riderId === uid || r.driverId === uid) && (r.status === "completed" || r.status === "cancelled" || r.status === "expired"))
      .sort((x, y) => (y.scheduledFor ?? y.requestedAt) - (x.scheduledFor ?? x.requestedAt))
      .slice(0, SERVER.historyLimit)
      .map((r) => ({ kind: "ride", at: r.scheduledFor ?? r.requestedAt, ride: this.rideView(r, uid) }));
    return [...appts, ...rides].sort((x, y) => y.at - x.at);
  }

  /**
   * 2.17 part 2 (FR-392, V129): History in pages — the same items as timeline (finished appointments I
   * see, my finished rides), newest first, the newest `limit` (default 50, 1–200) dated before `before`,
   * never split inside one millisecond, and `more` when older ones exist. Twin of siosia_timeline_page.
   */
  timelinePage(uid: string, opts: { before?: number | null; limit?: number | null } = {}): HistoryPage {
    this.requireMember(uid);
    const n = Number(opts.limit ?? SERVER.historyLimit);
    const lim = Math.min(Math.max(Number.isFinite(n) ? Math.trunc(n) : SERVER.historyLimit, 1), HISTORY_PAGE_MAX);
    const before = typeof opts.before === "number" ? opts.before : null;
    type Key = { kind: "appointment" | "ride"; id: string; at: number };
    const keys: Key[] = [
      ...Object.values(this.db.appointments ?? {})
        .filter((a) => this.sees(uid, a) && ["done", "not_held", "declined", "cancelled", "expired"].includes(a.status))
        .map((a): Key => ({ kind: "appointment", id: a.id, at: a.startsAt })),
      ...Object.values(this.db.rides)
        .filter((r) => (r.riderId === uid || r.driverId === uid) && (r.status === "completed" || r.status === "cancelled" || r.status === "expired"))
        .map((r): Key => ({ kind: "ride", id: r.id, at: r.scheduledFor ?? r.requestedAt }))
    ]
      .filter((k) => before === null || k.at < before)
      .sort((x, y) => y.at - x.at || byId(x.kind, y.kind) || byId(x.id, y.id));
    const edge = keys.length ? keys[Math.min(lim, keys.length) - 1].at : null;
    const page = edge === null ? [] : keys.filter((k) => k.at >= edge);
    return {
      items: page.map((k): HistoryItem =>
        k.kind === "appointment"
          ? { kind: "appointment", at: k.at, appointment: this.apptView(this.db.appointments![k.id], uid) }
          : { kind: "ride", at: k.at, ride: this.rideView(this.db.rides[k.id], uid) }
      ),
      more: edge !== null && keys.some((k) => k.at < edge)
    };
  }

  /** Rate a done appointment once within 24 h (FR-106). */
  rateAppointment(uid: string, id: string, stars: number, comment: string): void {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    if (!a || (a.clientId !== uid && a.providerId !== uid)) throw new ServerError("not_found");
    if (a.status !== "done") throw new ServerError("illegal_transition");
    if (this.now > this.windowFrom(a) + SERVER.apptRatingWindowS * 1000) throw new ServerError("window_closed");
    const s = Math.round(stars);
    if (!Number.isFinite(stars) || s < 1 || s > 5) throw new ServerError("bad_input");
    if (this.db.ratings.some((x) => x.appointmentId === id && x.fromUser === uid)) throw new ServerError("already_rated");
    // Done means accepted, so there is a provider (an open request never gets here).
    const to = a.clientId === uid ? a.providerId : a.clientId;
    if (!to) throw new ServerError("illegal_transition");
    this.db.ratings.push({ appointmentId: id, fromUser: uid, toUser: to, stars: s, comment: String(comment ?? "").trim().slice(0, 140), createdAt: this.now });
    this.notifyAppt(a);
  }

  // ---------- 2.3: kids (FR-200–204, V44, V45) ----------

  /** My family's kids (2.6, FR-253: every member's) with every rating they got (S2 → My kids), oldest first. */
  kids(uid: string): Kid[] {
    this.requireUser(uid);
    return this.familyKids(uid).map((k) => this.kidView(k, uid));
  }

  addKid(uid: string, input: KidInput): Kid {
    this.requireUser(uid);
    const clean = this.cleanKid(input);
    if (this.kidsOf(uid).length >= KIDS_MAX) throw new ServerError("too_many");
    const k: KidRow = { id: this.nextId("k"), ownerId: uid, photoPath: null, createdAt: this.now, ...clean };
    (this.db.kids ??= {})[k.id] = k;
    this.notifyHousehold(uid);
    return this.kidView(k, uid);
  }

  updateKid(uid: string, id: string, input: KidInput): Kid {
    const k = this.ownKid(uid, id);
    Object.assign(k, this.cleanKid(input));
    this.kidChanged(k);
    return this.kidView(k, uid);
  }

  /** Removes one of my family's kids: its photo, ratings and attachments go with it (FR-204, FR-253). */
  removeKid(uid: string, id: string): void {
    this.deleteKid(this.ownKid(uid, id));
    this.notifyHousehold(uid);
  }

  /** The client attaches (replaces) their own kids on an appointment, until it ends (FR-201). */
  setAppointmentKids(uid: string, id: string, kidIds: string[]): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    if (!a) throw new ServerError("not_found");
    if (a.clientId !== uid) throw new ServerError("forbidden");
    // Ended = done, declined, cancelled or expired (an accepted one past its end is done by the sweep).
    if (a.status !== "requested" && a.status !== "accepted") throw new ServerError("illegal_transition");
    (this.db.appointmentKids ??= {})[a.id] = this.ownKidIds(uid, kidIds);
    this.notifyAppt(a);
    return this.apptView(a, uid);
  }

  /**
   * The provider rates an attached kid once, within 24 h after a done appointment (FR-203). The
   * owner's own rating (FR-060) is a different table and stays untouched.
   */
  rateKid(uid: string, appointmentId: string, kidId: string, stars: number, comment: string): void {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[appointmentId];
    if (!a || (a.clientId !== uid && a.providerId !== uid)) throw new ServerError("not_found");
    if (a.clientId === uid) throw new ServerError("forbidden");
    if (!this.kidsIn(a.id).some((k) => k.id === kidId)) throw new ServerError("not_found");
    if (a.status !== "done") throw new ServerError("illegal_transition");
    if (this.now > this.windowFrom(a) + SERVER.apptRatingWindowS * 1000) throw new ServerError("window_closed");
    const s = Math.round(stars);
    if (!Number.isFinite(stars) || s < 1 || s > 5) throw new ServerError("bad_input");
    const all = (this.db.kidRatings ??= []);
    if (all.some((g) => g.appointmentId === a.id && g.kidId === kidId)) throw new ServerError("already_rated");
    all.push({ appointmentId: a.id, kidId, fromUser: uid, stars: s, comment: String(comment ?? "").trim().slice(0, 140), createdAt: this.now });
    this.notifyAppt(a);
  }

  private kidsOf(uid: string): KidRow[] {
    return Object.values(this.db.kids ?? {})
      .filter((k) => k.ownerId === uid)
      .sort((x, y) => x.createdAt - y.createdAt);
  }

  /** 2.6 (FR-253): the kids of everyone in my family (mine alone without one), oldest first. */
  private familyKids(uid: string): KidRow[] {
    const people = new Set(this.household(uid));
    return Object.values(this.db.kids ?? {})
      .filter((k) => people.has(k.ownerId))
      .sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1));
  }

  /** One of the caller's family's kids (not_found for anyone else's). */
  private ownKid(uid: string, id: string): KidRow {
    this.requireUser(uid);
    const k = this.db.kids?.[id];
    if (!k || !this.household(uid).includes(k.ownerId)) throw new ServerError("not_found");
    return k;
  }

  /** A kid as stored: name 1–30 trimmed, year of birth 1900…this year or null, note ≤ 200 trimmed. */
  private cleanKid(input: KidInput): Pick<KidRow, "name" | "bornYear" | "note"> {
    const name = String(input?.name ?? "").trim();
    const note = String(input?.note ?? "").trim();
    const born = input?.bornYear ?? null;
    if (name.length < 1 || name.length > KID_NAME_MAX || note.length > KID_NOTE_MAX) throw new ServerError("bad_input");
    if (born !== null && (!Number.isInteger(born) || born < KID_BORN_MIN || born > this.year())) throw new ServerError("bad_input");
    return { name, bornYear: born, note };
  }

  /** The caller's family's kids, each once (bad_input for anyone else's, an unknown one, or not a list). */
  private ownKidIds(uid: string, kidIds: unknown): string[] {
    if (!Array.isArray(kidIds)) throw new ServerError("bad_input");
    const ids = [...new Set(kidIds)];
    const people = this.household(uid);
    for (const id of ids) if (typeof id !== "string" || !people.includes(this.db.kids?.[id]?.ownerId ?? "")) throw new ServerError("bad_input");
    return ids as string[];
  }

  /** The kids attached to an appointment (a removed kid is gone from it). */
  /**
   * 2.16 (FR-379, SEC-4): a request declined, withdrawn (cancelled before anyone accepted it) or
   * expired lets go of its kids — its provider (or a candidate) loses sight of them at once (twin of
   * the trigger siosia_appt_kids_detach).
   */
  private detachKids(a: ApptRow): void {
    if (this.db.appointmentKids?.[a.id]) delete this.db.appointmentKids[a.id];
  }

  private kidsIn(appointmentId: string): KidRow[] {
    return (this.db.appointmentKids?.[appointmentId] ?? []).map((id) => this.db.kids?.[id]).filter((k): k is KidRow => !!k);
  }

  /** Its photo, ratings and attachments go with a kid; providers still expecting it refetch. */
  private deleteKid(k: KidRow): void {
    this.kidChanged(k); // while the attachments still say who expects the kid
    if (k.photoPath) delete this.db.photos?.[k.photoPath];
    this.db.kidRatings = (this.db.kidRatings ?? []).filter((g) => g.kidId !== k.id);
    for (const [aid, ids] of Object.entries(this.db.appointmentKids ?? {})) if (ids.includes(k.id)) this.db.appointmentKids![aid] = ids.filter((x) => x !== k.id);
    // 2.5: an update about the kid keeps the name, not the row (appointment_updates.kid_id → null).
    for (const u of this.db.updates ?? []) if (u.kidId === k.id) u.kidId = null;
    delete this.db.kids![k.id];
  }

  /** The owner's family's tabs and the providers of upcoming appointments the kid is attached to refetch. */
  private kidChanged(k: KidRow): void {
    this.notifyHousehold(k.ownerId);
    for (const a of Object.values(this.db.appointments ?? {}))
      if (a.providerId && (a.status === "requested" || a.status === "accepted") && (this.db.appointmentKids?.[a.id] ?? []).includes(k.id)) this.effects.notify.add(a.providerId);
  }

  /** A kid's ratings, newest first. */
  private kidRatingsOf(kidId: string): KidRatingRow[] {
    return (this.db.kidRatings ?? []).filter((g) => g.kidId === kidId).sort((x, y) => y.createdAt - x.createdAt);
  }

  /** A kid's summary (FR-203): the mean of all its ratings to one decimal; null without any. */
  private kidSummary(ratings: KidRatingRow[]): RatingSummary {
    const count = ratings.length;
    return { mean: count ? round1(ratings.reduce((s, g) => s + g.stars, 0) / count) : null, count };
  }

  /** A kid as its owner's family sees it: every rating with who gave it, who added it. */
  private kidView(k: KidRow, viewer: string): Kid {
    const got = this.kidRatingsOf(k.id);
    return {
      ownerNickname: this.nick(k.ownerId) || "Deleted user",
      mine: k.ownerId === viewer,
      id: k.id,
      name: k.name,
      photo: this.signedUrl(k.photoPath),
      bornYear: k.bornYear,
      note: k.note,
      rating: this.kidSummary(got),
      ratings: got.map((g) => ({ appointmentId: g.appointmentId, by: this.nick(g.fromUser), stars: g.stars, comment: g.comment, at: g.createdAt }))
    };
  }

  /** The attached kids as a party of the appointment sees them (FR-202), with the viewer's own rating. */
  private attachedKids(a: ApptRow, viewer: string): AttachedKid[] {
    return this.kidsIn(a.id).map((k) => {
      const got = this.kidRatingsOf(k.id);
      return {
        id: k.id,
        name: k.name,
        photo: this.signedUrl(k.photoPath),
        age: k.bornYear === null ? null : this.year() - k.bornYear,
        note: k.note,
        rating: this.kidSummary(got),
        myRating: got.find((g) => g.appointmentId === a.id && g.fromUser === viewer)?.stars ?? null
      };
    });
  }

  /** This year (UTC, like extract(year from now()) on the server). */
  private year(): number {
    return new Date(this.now).getUTCFullYear();
  }

  // ---------- 2.3: photos (FR-210–212, V46) ----------

  /**
   * Stores a photo (a JPEG the app already resized) for my profile or one of my kids, keeping only
   * its object path in the row; null clears it; replacing deletes the old object. Returns the
   * signed URL — in the demo the stored data URL itself (Supabase signs the object for ≤ 1 h).
   */
  setPhoto(uid: string, target: { kind: "profile" } | { kind: "kid"; id: string }, dataUrl: string | null): string | null {
    const u = this.requireUser(uid);
    const kid = target?.kind === "kid" ? this.ownKid(uid, target.id) : null;
    const row: { photoPath?: string | null } | null = target?.kind === "profile" ? u : kid;
    if (!row) throw new ServerError("bad_input");
    if (dataUrl !== null && (typeof dataUrl !== "string" || dataUrl.length > PHOTO_MAX_CHARS || !PHOTO_RE.test(dataUrl))) throw new ServerError("bad_input");
    const photos = (this.db.photos ??= {});
    if (row.photoPath) delete photos[row.photoPath];
    row.photoPath = null;
    if (dataUrl !== null) {
      const path = `${target.kind === "profile" ? "profiles" : "kids"}/${this.nextId("ph")}.jpg`;
      photos[path] = dataUrl;
      row.photoPath = path;
    }
    // A kid's card changed: the providers expecting the kid refetch too (as siosia_set_photo does).
    if (kid) this.kidChanged(kid);
    else this.effects.notify.add(uid);
    return this.signedUrl(row.photoPath);
  }

  /** The demo's "signed URL" of an object path: the stored data URL; null without a photo. */
  private signedUrl(path: string | null | undefined): string | null {
    return (path && this.db.photos?.[path]) || null;
  }

  // ---------- 2.3: chat (FR-220–225, V47, V48) ----------

  /**
   * A room's thread as one of its parties sees it; `markRead` — the thread is open and visible —
   * sets readAt on the other's messages (FR-224) and stamps the reader's presence in the room, so
   * no notification reaches them for what they are looking at (FR-222; the app re-stamps every 20 s).
   */
  chat(uid: string, room: ChatRoom, markRead = false): ChatThread {
    this.requireUser(uid);
    this.sweep();
    const info = this.room(room, uid);
    const other = this.roomOther(info, uid)!;
    const msgs = this.messagesIn(room);
    if (markRead) {
      const pres = (this.db.chatPresence ??= {});
      pres[uid] = { ...(pres[uid] ?? {}), [room]: this.now };
      let changed = false;
      for (const m of msgs) {
        if (this.mineIn(m, uid) || m.readAt !== null) continue;
        m.readAt = this.now;
        changed = true;
      }
      // The sender sees the read marks; the reader's other tabs drop the badge.
      if (changed) this.notifyRoom(info, other, uid);
    }
    return {
      room,
      other: this.party(other, true),
      // 2.17 (FR-391): whose conversation this room belongs to (the app opens it there)
      party: this.publicIdOf(other),
      messages: msgs.map((m) => this.messageView(m, uid)),
      open: info.open,
      unread: msgs.filter((m) => !this.mineIn(m, uid) && m.readAt === null).length
    };
  }

  /**
   * Sends to the other party of a room I belong to (FR-223, FR-225): stored, delivered live, pushed once.
   * 2.17 (FR-384, V123): `about` tags a General message (dm: rooms only) with the event it answers — a
   * room this account and the other person are the parties of now; else bad_input. A General thread
   * is never read-only; its notification goes to every phone of the other person and names the event.
   */
  sendMessage(uid: string, room: ChatRoom, text: string, about: EventRoom | null = null): ChatMessage {
    this.requireUser(uid);
    this.sweep();
    const info = this.room(room, uid);
    const other = this.roomOther(info, uid)!;
    if (!info.open) throw new ServerError("illegal_transition");
    const clean = trimWs(String(text ?? ""));
    if (clean.length < 1 || clean.length > CHAT_TEXT_MAX) throw new ServerError("bad_input");
    let ab: RoomInfo | null = null;
    if (about !== null && about !== undefined) {
      if (!info.directId || typeof about !== "string" || !/^(ride|appt):/.test(about)) throw new ServerError("bad_input");
      ab = this.roomOf(about);
      if (!ab || ab.directId || !this.samePerson(this.roomOther(ab, uid), other)) throw new ServerError("bad_input");
    }
    const all = (this.db.messages ??= []);
    if (all.filter((m) => m.room === room && m.sender === uid && m.sentAt > this.now - CHAT_RATE_MS).length >= CHAT_RATE_N) throw new ServerError("too_many");
    const m: MessageRow = { id: this.nextId("m"), room, sender: uid, text: clean, sentAt: this.now, readAt: null };
    if (info.directId) Object.assign(m, { directId: info.directId, aboutAppointment: ab?.appointmentId ?? null, aboutRide: ab?.rideId ?? null });
    all.push(m);
    for (const p of this.roomPeople(info, other, uid)) {
      this.effects.notify.add(p);
      this.effects.chat.push({ userId: p, room, message: this.messageView(m, p) });
    }
    // No phone while driving (FR-222): a driver on a trip is not told; the message waits in the
    // thread. Someone looking at the thread right now sees it land live and is not told either.
    // The notification carries the whole text; push-text cuts it to the first words.
    const params: PushParams = { sender: this.nick(uid), text: clean, room, messageId: m.id };
    const ap = ab?.appointmentId ? this.db.appointments?.[ab.appointmentId] : null;
    const ar = ab?.rideId ? this.db.rides[ab.rideId] : null;
    for (const to of info.directId ? this.threadAccounts(other, uid) : [other])
      if (this.isMember(to) && !this.driving(to) && !this.inRoom(to, room))
        this.effects.push.push({
          userId: to,
          kind: "chat_message",
          rideId: info.rideId,
          appointmentId: info.appointmentId,
          params: ap
            ? { ...params, aboutKind: "appt", serviceId: ap.serviceId, service: this.serviceName(ap.serviceId, this.db.users[to]?.language ?? "en"), at: ap.startsAt }
            : ar
              ? { ...params, aboutKind: "ride", at: ar.scheduledFor ?? ar.requestedAt }
              : params
        });
    return this.messageView(m, uid);
  }

  /**
   * 2.17 (V121): the other side of a room for uid (an account of the other person), or null when uid is
   * no party. A General thread: any phone of either person in the thread's realm (review of 2.17, V66).
   */
  private roomOther(info: RoomInfo, uid: string | null): string | null {
    const [a, b] = info.parties;
    if (!uid) return null;
    if (!info.directId) return uid === a ? b : uid === b ? a : null;
    if (!this.sameRealm(uid, a)) return null;
    return this.samePerson(uid, a) ? b : this.samePerson(uid, b) ? a : null;
  }

  /** Review of 2.17 (V66, V121): the phones a General thread reaches of a person — those of the thread's realm. */
  private threadAccounts(person: string, realmOf: string): string[] {
    return this.personAccounts(person).filter((x) => this.sameRealm(x, realmOf));
  }

  /** 2.17: who refetches when a room changes — its two accounts; a General thread: every phone of both people. */
  private roomPeople(info: RoomInfo, other: string, uid: string): string[] {
    return info.directId ? [...new Set([...this.personAccounts(other), ...this.personAccounts(uid)])] : info.parties;
  }

  private notifyRoom(info: RoomInfo, other: string, uid: string): void {
    for (const p of this.roomPeople(info, other, uid)) this.effects.notify.add(p);
  }

  /** 2.17 (V121): the viewer's own message — sent by this account; in a General thread by any phone of the viewer. */
  private mineIn(m: MessageRow, viewer: string): boolean {
    return m.sender === viewer || (!!m.directId && this.samePerson(m.sender, viewer));
  }

  /**
   * 2.15 (FR-349, V99): the Messages list — the rooms I am a party to now (a re-dispatched driver is
   * none; family members never are) with at least one message, grouped by the other person (the
   * phones of one master profile are one person), newest first, at most CHATS_MAX people. Each
   * person: their public id (no user id), as seen in their newest room, the unread sum, the last
   * message and every room newest first. Twin of siosia_chats.
   */
  chats(uid: string): ChatEntry[] {
    this.requireUser(uid);
    this.sweep();
    type Row = ChatRoomEntry & { other: string; last: MessageRow };
    const rows: Row[] = [];
    const add = (room: ChatRoom, topic: ChatTopic) => {
      const info = this.roomOf(room);
      const other = info ? this.roomOther(info, uid) : null;
      if (!info || !other) return;
      const msgs = this.messagesIn(room);
      if (!msgs.length) return;
      const last = msgs.reduce((x, y) => (y.sentAt > x.sentAt || (y.sentAt === x.sentAt && y.id > x.id) ? y : x));
      rows.push({
        room,
        topic,
        at: last.sentAt,
        unread: msgs.filter((m) => !this.mineIn(m, uid) && m.readAt === null).length,
        open: info.open,
        other,
        last
      });
    };
    for (const r of Object.values(this.db.rides))
      if (r.driverId && (r.riderId === uid || r.driverId === uid)) add(`ride:${r.id}`, { kind: "ride", serviceId: null, at: r.scheduledFor ?? r.requestedAt });
    for (const a of Object.values(this.db.appointments ?? {}))
      if (a.clientId === uid || a.providerId === uid) add(`appt:${a.id}`, { kind: "appt", serviceId: a.serviceId, at: a.startsAt });
    // 2.17 (FR-387, V125): the person's General threads; a General last line about an event names it.
    for (const t of Object.values(this.db.directThreads ?? {}))
      if ((this.samePerson(t.a, uid) || this.samePerson(t.b, uid)) && this.sameRealm(t.a, uid)) add(`dm:${t.id}`, { kind: "general", serviceId: null, at: t.createdAt });
    const newest = (x: Row, y: Row) => y.at - x.at || (y.last.id > x.last.id ? 1 : y.last.id < x.last.id ? -1 : 0);
    rows.sort(newest);
    const people = new Map<string, Row[]>();
    for (const r of rows) {
      const key = this.linkedMaster(r.other) ?? r.other;
      people.set(key, [...(people.get(key) ?? []), r]);
    }
    return [...people.values()].slice(0, CHATS_MAX).map((list) => {
      const top = list[0];
      return {
        party: this.publicIdOf(top.other),
        other: this.party(top.other, true),
        unread: list.reduce((n, r) => n + r.unread, 0),
        last: { text: top.last.text, at: top.last.sentAt, mine: this.mineIn(top.last, uid), room: top.room, topic: this.aboutTopic(top.last) ?? top.topic },
        rooms: list.map((r) => ({ room: r.room, topic: r.topic, at: r.at, unread: r.unread, open: r.open }))
      };
    });
  }

  // ---------- 2.17: one conversation per person (FR-382–387, V121–V126) ----------

  /**
   * 2.17 (FR-385, V124): one conversation with a person (a public id; all their phones are one) as
   * this account sees it — every room it shares with them, as topics. Paged by time across topics:
   * the newest `limit` messages (default 50, 1–200) sent before `before`, never split inside one
   * millisecond, then `more`; the first page also lists every open topic. `markRead` marks every room
   * read and stamps my presence in each. `focus` (the room a link or a chat button named): the first
   * page lists it too when it is one of the rooms shared — closed or open, empty or not (FR-389; a
   * General thread: the General topic); a room not shared is ignored. Twin of siosia_conversation.
   */
  conversation(uid: string, party: string, opts: { before?: number | null; limit?: number | null; markRead?: boolean; focus?: string | null } = {}): Conversation {
    this.requireUser(uid);
    this.sweep();
    const q = Object.values(this.db.users).find((u) => !u.deleted && typeof party === "string" && u.publicId === party)?.id ?? null;
    if (!q || this.samePerson(uid, q)) throw new ServerError("not_found");
    const shared = this.roomsWith(uid, q);
    // Review of 2.17: another realm or a non-member only with rooms shared still (from before a move to
    // the sandbox, a revoked member's) — their thread opens, nothing more.
    if ((!this.sameRealm(uid, q) || !this.isMember(q)) && !shared.length) throw new ServerError("not_found");
    const rooms = new Set<string>(shared.map((s) => s.room));
    const general = this.generalOf(shared);
    const canDirect = !!general || (this.isMember(q) && this.directOk(uid, q));
    const msgs = (this.db.messages ?? []).filter((m) => rooms.has(m.room));
    /** Review of 2.17 (V127): what this call marks read still counts in unreadBefore. */
    const marked = new Set<string>();
    if (opts.markRead && shared.length) {
      const pres = (this.db.chatPresence ??= {});
      pres[uid] = { ...(pres[uid] ?? {}), ...Object.fromEntries(shared.map((s) => [s.room, this.now])) };
      for (const m of msgs)
        if (m.readAt === null && !this.mineIn(m, uid)) {
          m.readAt = this.now;
          marked.add(m.id);
        }
      if (marked.size) for (const p of new Set([...this.personAccounts(q), ...this.personAccounts(uid)])) this.effects.notify.add(p);
    }
    const n = Number(opts.limit ?? CONVERSATION_PAGE);
    const lim = Math.min(Math.max(Number.isFinite(n) ? Math.trunc(n) : CONVERSATION_PAGE, 1), CONVERSATION_PAGE_MAX);
    const before = typeof opts.before === "number" ? opts.before : null;
    const older = msgs.filter((m) => before === null || m.sentAt < before).sort((x, y) => y.sentAt - x.sentAt || byId(y.id, x.id));
    const top = older.slice(0, lim);
    const edge = top.length ? top[top.length - 1].sentAt : null;
    const page = edge === null ? [] : older.filter((m) => m.sentAt >= edge);
    const more = edge !== null && msgs.some((m) => m.sentAt < edge);
    const topicOf = (m: MessageRow): string => {
      if (!m.directId) return m.room;
      if (m.aboutAppointment && rooms.has(`appt:${m.aboutAppointment}`)) return `appt:${m.aboutAppointment}`;
      if (m.aboutRide && rooms.has(`ride:${m.aboutRide}`)) return `ride:${m.aboutRide}`;
      return general!.room;
    };
    const shown = new Set(page.map(topicOf));
    if (before === null) for (const s of shared) if (s.open && (s.kind !== "general" || s.room === general?.room)) shown.add(s.room);
    // (FR-389: the room I came from, closed and empty or not — only one of the rooms shared)
    const focused = before === null && typeof opts.focus === "string" ? shared.find((s) => s.room === opts.focus) : undefined;
    if (focused) shown.add(focused.kind === "general" ? general!.room : focused.room);
    const topics = shared
      .filter((s) => shown.has(s.room))
      .map((s) => {
        const own = page.filter((m) => topicOf(m) === s.room).sort((x, y) => x.sentAt - y.sentAt || byId(x.id, y.id));
        const t: ConversationTopic = {
          room: s.room,
          kind: s.kind,
          title: { kind: s.kind === "appointment" ? "appt" : s.kind, serviceId: s.appointmentId ? (this.db.appointments?.[s.appointmentId]?.serviceId ?? null) : null, at: s.at },
          status: this.topicStatus(s),
          startsAt: s.kind === "general" ? null : s.at,
          appointmentId: s.appointmentId,
          rideId: s.rideId,
          open: s.open,
          unread: msgs.filter((m) => topicOf(m) === s.room && m.readAt === null && !this.mineIn(m, uid)).length,
          unreadBefore: msgs.filter((m) => topicOf(m) === s.room && (m.readAt === null || marked.has(m.id)) && !this.mineIn(m, uid)).length,
          messages: own.map((m) => ({ ...this.messageView(m, uid), later: !!m.directId && s.kind !== "general" })),
          // 2.17 part 2 (FR-388, FR-390, V128): the header's end, the folded line's counts, the event lines
          ...this.topicExtras(s, uid, msgs.filter((m) => topicOf(m) === s.room).length)
        };
        return { key: own.length ? own[own.length - 1].sentAt : s.at, t };
      })
      .sort((x, y) => x.key - y.key || byId(x.t.room, y.t.room))
      .map((x) => x.t);
    return {
      party,
      // (review of 2.17, FR-212: the photo only for a party of a shared room or someone one may write to)
      other: this.party(q, shared.length > 0 || canDirect),
      topics,
      more,
      writable: [...shared]
        .filter((s) => s.open && (s.kind !== "general" || s.room === general?.room))
        .sort((x, y) => x.at - y.at || byId(x.room, y.room))
        .map((s) => s.room),
      canDirect
    };
  }

  /**
   * 2.17 (FR-383, V122): the General thread with a person (a public id), made on first use — the
   * oldest when the two people have several. not_found for nobody, myself, a non-member or another
   * realm; no_thread when they may not start one. Twin of siosia_direct_room.
   */
  directRoom(uid: string, party: string): ChatRoom {
    this.requireUser(uid);
    this.sweep();
    const q = this.userByPublicId(party);
    if (!q || !this.sameRealm(uid, q) || this.samePerson(uid, q)) throw new ServerError("not_found");
    const g = this.generalOf(this.roomsWith(uid, q));
    if (g) return g.room;
    if (!this.directOk(uid, q)) throw new ServerError("no_thread");
    const id = this.nextId("t");
    (this.db.directThreads ??= {})[id] = { id, a: uid, b: q, createdAt: this.now };
    return `dm:${id}`;
  }

  /**
   * 2.17 (V122): two people (all their phones) of one realm, not one person, who share an appointment
   * (one that had a room) ended within 12 months or still to come, a ride completed within 12 months,
   * a contract between one's family and the other (active, or ended / replaced within 12 months), or a
   * family. Twin of siosia_direct_ok.
   */
  private directOk(a: string, b: string): boolean {
    if (!this.sameRealm(a, b) || this.samePerson(a, b)) return false;
    const pa = new Set(this.personAccounts(a));
    const pb = new Set(this.personAccounts(b));
    const across = (x: string | null, y: string | null) => !!x && !!y && ((pa.has(x) && pb.has(y)) || (pb.has(x) && pa.has(y)));
    const since = this.yearAgo();
    if (
      Object.values(this.db.appointments ?? {}).some(
        (x) => x.providerId && x.answeredAt !== null && x.status !== "declined" && x.status !== "expired" && across(x.clientId, x.providerId) && (x.endedAt ?? this.endOf(x)) > since
      )
    )
      return true;
    if (Object.values(this.db.rides).some((r) => r.status === "completed" && (r.endedAt ?? 0) > since && across(r.riderId, r.driverId))) return true;
    if (
      Object.values(this.db.contracts ?? {}).some(
        (c) => (c.status === "active" || ((c.status === "ended" || c.status === "replaced") && (c.endedAt ?? 0) > since)) && this.familyPeople(c.familyId).some((m) => across(c.providerId, m))
      )
    )
      return true;
    return [...pa].some((x) => [...pb].some((y) => this.sameFamily(x, y)));
  }

  /** 12 calendar months before now (SQL: now() - interval '12 months'). */
  private yearAgo(): number {
    const d = new Date(this.now);
    d.setUTCMonth(d.getUTCMonth() - 12);
    return d.getTime();
  }

  /**
   * 2.17 (V121, V124): every room this account shares with that person now — its rides with them (the
   * CURRENT driver), its appointments with them (roomOf's rule), the person's General threads. Family
   * members are no party. Twin of siosia_rooms_with.
   */
  private roomsWith(uid: string, q: string): SharedRoom[] {
    const out: SharedRoom[] = [];
    for (const r of Object.values(this.db.rides))
      if (r.driverId && ((r.riderId === uid && this.samePerson(r.driverId, q)) || (r.driverId === uid && this.samePerson(r.riderId, q))))
        out.push({ room: `ride:${r.id}`, kind: "ride", rideId: r.id, appointmentId: null, directId: null, open: this.stillOpen(r.endedAt), at: r.scheduledFor ?? r.requestedAt });
    for (const a of Object.values(this.db.appointments ?? {})) {
      const info = this.roomOf(`appt:${a.id}`);
      if (info && ((a.clientId === uid && this.samePerson(a.providerId, q)) || (a.providerId === uid && this.samePerson(a.clientId, q))))
        out.push({ room: `appt:${a.id}`, kind: "appointment", rideId: null, appointmentId: a.id, directId: null, open: info.open, at: a.startsAt });
    }
    for (const t of Object.values(this.db.directThreads ?? {}))
      if (
        this.roomOf(`dm:${t.id}`) &&
        this.sameRealm(t.a, uid) &&
        ((this.samePerson(t.a, uid) && this.samePerson(t.b, q)) || (this.samePerson(t.b, uid) && this.samePerson(t.a, q)))
      )
        out.push({ room: `dm:${t.id}`, kind: "general", rideId: null, appointmentId: null, directId: t.id, open: true, at: t.createdAt });
    return out;
  }

  /** The General thread written to: the oldest of the person's (several only after two people's phones became one). */
  private generalOf(shared: SharedRoom[]): SharedRoom | null {
    return shared.filter((s) => s.kind === "general").sort((x, y) => x.at - y.at || byId(x.room, y.room))[0] ?? null;
  }

  /**
   * 2.17 part 2 (FR-388, FR-390, V128): what a topic shows beyond its messages — an appointment's booked
   * end, the messages under it over all pages, its session updates and photos, and the thin event lines
   * (requested with its note, accepted, each change proposed / accepted / declined with its note,
   * cancelled with the reason, settled), oldest first. A ride: settled only. Twin of siosia_topic_events.
   */
  private topicExtras(s: SharedRoom, uid: string, count: number): Pick<ConversationTopic, "endsAt" | "count" | "updates" | "photos" | "events" | "seriesId"> {
    const a = s.appointmentId ? this.db.appointments?.[s.appointmentId] : null;
    const r = s.rideId ? this.db.rides[s.rideId] : null;
    // 2.19 (FR-410): the series it belongs to — an appointment's own, a ride's through its appointment
    const owner = a ?? (r?.appointmentId ? this.db.appointments?.[r.appointmentId] : null);
    const seriesId = owner?.seriesId ?? null;
    const events: (ConversationEvent & { n: number })[] = [];
    const side = (role: "client" | "provider"): "me" | "them" => ((role === "client" ? a?.clientId : a?.providerId) === uid ? "me" : "them");
    if (a) {
      events.push({ kind: "requested", at: a.requestedAt, by: side("client"), note: a.note ?? "", change: null, n: 1 });
      if (a.answeredAt !== null && a.status !== "declined" && a.status !== "expired") events.push({ kind: "accepted", at: a.answeredAt, by: side("provider"), note: "", change: null, n: 2 });
      for (const c of Object.values(this.db.changes ?? {}))
        if (c.appointmentId === a.id && (c.status === "proposed" || c.status === "accepted" || c.status === "declined"))
          events.push({
            kind: "change",
            at: c.answeredAt ?? c.createdAt,
            by: c.proposedBy === uid ? "me" : "them",
            note: c.note ?? "",
            // (as stored when proposed — a length: the start then and the length it asks for, as siosia_propose_change)
            change: { kind: c.kind, status: c.status, startsAt: c.startsAt ?? a.startsAt, durationMin: c.durationMin ?? a.durationMin, minutes: c.minutes ?? null },
            n: 3
          });
      if (a.status === "cancelled")
        events.push({
          kind: "cancelled",
          at: a.endedAt ?? a.startsAt,
          by: a.cancelledBy === "system" || !a.cancelledBy ? "system" : side(a.cancelledBy),
          note: a.cancelReason ?? "",
          change: null,
          n: 4
        });
      if (a.settledAt) events.push({ kind: "settled", at: a.settledAt, by: null, note: this.settleComment(a.settlementId), change: null, n: 5 });
    } else if (r?.settledAt) events.push({ kind: "settled", at: r.settledAt, by: null, note: this.settleComment(r.settlementId), change: null, n: 5 });
    const ups = a ? (this.db.updates ?? []).filter((u) => u.appointmentId === a.id) : [];
    return {
      endsAt: a ? this.endOf(a) : null,
      seriesId,
      count,
      updates: ups.length,
      photos: ups.filter((u) => !!u.photoPath).length,
      events: events.sort((x, y) => x.at - y.at || x.n - y.n).map(({ n: _n, ...e }) => e)
    };
  }

  /** Review of 2.17 (FR-390): the comment the other side answered a dobry Pancio with ("" = none). */
  private settleComment(id: string | null | undefined): string {
    return (id ? (this.db.settlements ?? []).find((s) => s.id === id)?.comment : null) ?? "";
  }

  /** V124: a topic's status chip (twin of siosia_topic_status); null for General. */
  private topicStatus(s: SharedRoom): TopicStatus | null {
    if (s.appointmentId) {
      const a = this.db.appointments?.[s.appointmentId];
      if (!a) return null;
      // 2.18 (FR-400): one that did not take place reads as called off
      if (a.status === "cancelled" || a.status === "declined" || a.status === "expired" || a.status === "not_held") return "cancelled";
      if (a.status === "done" || this.now >= (a.endedAt ?? this.endOf(a))) return "done";
      return this.now >= a.startsAt ? "now" : "planned";
    }
    if (s.rideId) {
      const r = this.db.rides[s.rideId];
      if (!r) return null;
      if (r.status === "cancelled" || r.status === "expired") return "cancelled";
      if (r.status === "completed") return "done";
      return r.status === "accepted" || r.status === "arrived" || r.status === "in_progress" ? "now" : "planned";
    }
    return null;
  }

  /** What the event a General message is about reads like (a Messages topic); null without one. */
  private aboutTopic(m: MessageRow): ChatTopic | null {
    const a = m.aboutAppointment ? this.db.appointments?.[m.aboutAppointment] : null;
    if (a) return { kind: "appt", serviceId: a.serviceId, at: a.startsAt };
    const r = m.aboutRide ? this.db.rides[m.aboutRide] : null;
    return r ? { kind: "ride", serviceId: null, at: r.scheduledFor ?? r.requestedAt } : null;
  }

  /**
   * 2.17 (V126): account move / merge — `from`'s General threads become `into`'s; one between the two
   * accounts goes; one `into` already has with the same account takes `from`'s messages (renamed room)
   * and `from`'s copy goes. Twin of siosia_move_threads.
   */
  private moveThreads(from: string, into: string): void {
    const all = this.db.directThreads;
    if (!all) return;
    for (const t of Object.values(all)) if ((t.a === from && t.b === into) || (t.a === into && t.b === from)) this.dropThread(t.id);
    const mine = Object.values(all)
      .filter((t) => t.a === from || t.b === from)
      .sort((x, y) => x.createdAt - y.createdAt || byId(x.id, y.id));
    for (const t of mine) {
      const other = t.a === from ? t.b : t.a;
      const keep = Object.values(all).find((x) => x.id !== t.id && ((x.a === into && x.b === other) || (x.a === other && x.b === into)));
      if (!keep) {
        if (t.a === from) t.a = into;
        if (t.b === from) t.b = into;
        continue;
      }
      for (const m of this.db.messages ?? [])
        if (m.directId === t.id) {
          m.directId = keep.id;
          m.room = `dm:${keep.id}`;
        }
      for (const p of Object.values(this.db.chatPresence ?? {})) delete p[`dm:${t.id}`];
      delete all[t.id];
    }
  }

  /** A General thread goes with its messages (SQL: on delete cascade) and their reactions. */
  private dropThread(id: string): void {
    delete this.db.directThreads?.[id];
    if (this.db.messages?.some((m) => m.directId === id)) {
      this.db.messages = this.db.messages.filter((m) => m.directId !== id);
      this.pruneReactions();
    }
  }

  /** V126: General messages after 12 months; a thread left empty that long goes too (twin of siosia_retention). */
  private sweepDirect(): void {
    const since = this.yearAgo();
    if (this.db.messages?.some((m) => m.directId && m.sentAt < since)) {
      this.db.messages = this.db.messages.filter((m) => !(m.directId && m.sentAt < since));
      this.pruneReactions();
    }
    for (const t of Object.values(this.db.directThreads ?? {}))
      if (t.createdAt < since && !(this.db.messages ?? []).some((m) => m.directId === t.id)) delete this.db.directThreads![t.id];
  }

  // ---------- 2.5: session updates and heading home (FR-230–242, V54–V56) ----------

  /** From 30 min before the start until 7 days after the end, on an accepted or done appointment (V54). */
  private feedOpen(a: ApptRow): boolean {
    return (a.status === "accepted" || a.status === "done") && this.now >= a.startsAt - FEED_BEFORE_MS && this.now <= (a.endedAt ?? this.endOf(a)) + FEED_AFTER_MS;
  }

  /** The appointment behind a feed, for one of its two parties or (2.6) their family — not_found for anyone else (an open request has no feed yet). */
  private feedAppt(uid: string, id: string): ApptRow {
    const a = this.db.appointments?.[id];
    if (!a || !a.providerId || !this.sees(uid, a)) throw new ServerError("not_found");
    return a;
  }

  private updateView(u: UpdateRow, viewer: string): SessionUpdate {
    return {
      id: u.id,
      appointmentId: u.appointmentId,
      author: this.party(u.author, true),
      mine: u.author === viewer,
      kid: u.kidName === null ? null : { id: u.kidId, name: u.kidName },
      text: u.text,
      photo: this.signedUrl(u.photoPath),
      createdAt: u.createdAt,
      reactions: this.reactionsOn({ updateId: u.id }, viewer)
    };
  }

  /** The feed as one of its parties sees it (FR-231); `seen` — it is in front — stamps my presence (V55). */
  updates(uid: string, appointmentId: string, seen = false): SessionFeed {
    this.requireUser(uid);
    this.sweep();
    const a = this.feedAppt(uid, appointmentId);
    if (seen) {
      const pres = (this.db.chatPresence ??= {});
      pres[uid] = { ...(pres[uid] ?? {}), [`feed:${a.id}`]: this.now };
    }
    return {
      appointmentId: a.id,
      open: this.feedOpen(a),
      items: (this.db.updates ?? [])
        .filter((u) => u.appointmentId === a.id)
        .sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1))
        .map((u) => this.updateView(u, uid))
    };
  }

  /**
   * Posts an update (FR-230, FR-232): a text and/or a photo (a JPEG data URL here; Supabase takes the
   * uploaded object's path), about one attached kid or everyone. Stored; both parties refetch; one
   * notification to the other party unless they have the feed in front or are driving (V55).
   */
  postUpdate(uid: string, appointmentId: string, input: UpdateInput, photo: string | null = null): SessionUpdate {
    this.requireUser(uid);
    this.sweep();
    const a = this.feedAppt(uid, appointmentId);
    // 2.6 (FR-255): of a party's family only the client's posts (the parent's side).
    if (a.clientId !== uid && a.providerId !== uid && !this.sameFamily(uid, a.clientId)) throw new ServerError("forbidden");
    if (!this.feedOpen(a)) throw new ServerError("illegal_transition");
    const text = trimWs(String(input?.text ?? ""));
    if (text.length > CHAT_TEXT_MAX || (text === "" && photo === null)) throw new ServerError("bad_input");
    if (photo !== null && (typeof photo !== "string" || photo.length > PHOTO_MAX_CHARS || !PHOTO_RE.test(photo))) throw new ServerError("bad_input");
    const kidId = input?.kidId ?? null;
    let kidName: string | null = null;
    if (kidId !== null) {
      const k = this.kidsIn(a.id).find((x) => x.id === kidId);
      if (!k) throw new ServerError("bad_input");
      kidName = k.name;
    }
    const all = (this.db.updates ??= []);
    if (all.filter((u) => u.appointmentId === a.id && u.author === uid && u.createdAt > this.now - FEED_RATE_MS).length >= FEED_RATE_N) throw new ServerError("too_many");
    let photoPath: string | null = null;
    if (photo !== null) {
      photoPath = `updates/${this.nextId("ph")}.jpg`;
      (this.db.photos ??= {})[photoPath] = photo;
    }
    const u: UpdateRow = { id: this.nextId("u"), appointmentId: a.id, author: uid, kidId, kidName, text, photoPath, createdAt: this.now };
    all.push(u);
    this.notifyAppt(a);
    // 2.6 (V60): everyone on the parent's side and the provider, but the author.
    for (const other of new Set([a.clientId, ...this.kin(a.clientId), a.providerId!]))
      if (other !== uid && this.isMember(other) && !this.driving(other) && !this.inRoom(other, `feed:${a.id}`))
        this.pushAppt(other, "session_update", a, { sender: this.nick(uid), text, kid: kidName, photo: photoPath !== null, updateId: u.id });
    return this.updateView(u, uid);
  }

  /** Removes my own update, its photo too (FR-231), while the feed is open — the same window as posting (V54). */
  deleteUpdate(uid: string, id: string): void {
    this.requireUser(uid);
    const all = this.db.updates ?? [];
    const u = all.find((x) => x.id === id && x.author === uid);
    if (!u) throw new ServerError("not_found");
    const a = this.db.appointments?.[u.appointmentId];
    if (!a || !this.feedOpen(a)) throw new ServerError("illegal_transition");
    this.db.updates = all.filter((x) => x !== u);
    if (u.photoPath) delete this.db.photos?.[u.photoPath];
    this.pruneReactions(); // 2.12.3: its reactions go with it
    this.notifyAppt(a);
  }

  /**
   * The client is heading home (FR-240–242): about `minutes` away (computed on the phone — no
   * position comes here, FR-043), while the session is live; repeating replaces the estimate. One
   * client_coming notification to the provider. 2.24 (V155): a running childcare one ends where they
   * will be (within the booked time) and its ride home follows; then both sides are told.
   */
  comingHome(uid: string, appointmentId: string, minutes: number): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[appointmentId];
    // 2.20 (FR-413, V149): the client, or someone in the client's family (whoever goes home)
    if (!a || this.sideOf(uid, a) !== "client") throw new ServerError("not_found");
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > COMING_MAX_MIN) throw new ServerError("bad_input");
    if ((a.status !== "accepted" && a.status !== "done") || !a.providerId || this.now < a.startsAt - FEED_BEFORE_MS || this.now > this.endOf(a) + COMING_AFTER_MS)
      throw new ServerError("illegal_transition");
    const prev = a.comingAt ?? null;
    a.comingAt = this.now;
    a.etaAt = this.now + minutes * 60_000;
    a.comingBy = uid;
    const ended = this.endByComingHome(a, uid, minutes);
    this.notifyAppt(a);
    if (ended) {
      // V155: a changed end always rings, on both sides.
      const extra = { ended: true, minutes, etaAt: a.etaAt, client: this.nick(uid), ...(ended.time === null ? {} : { time: ended.time }) };
      this.pushAppt(a.providerId, "client_coming", a, { ...extra, role: "provider" });
      for (const u of new Set([a.clientId, uid])) this.pushAppt(u, "client_coming", a, { ...extra, role: "client" });
      return this.apptView(a, uid);
    }
    // A notice repeated within a minute replaces the previous one on screen but rings no second time.
    // 2.20: {client} = who is heading home (the push text is unchanged).
    if (prev === null || prev < this.now - COMING_PUSH_GAP_MS) this.pushAppt(a.providerId, "client_coming", a, { minutes, etaAt: a.etaAt, client: this.nick(uid) });
    return this.apptView(a, uid);
  }

  /**
   * 2.24 (V155): heading home ends a running childcare appointment (or a YOLO event) at the ETA's next
   * 5-minute mark, never past the booked end; its ride home not yet dispatched moves to 10 minutes
   * after. null = the end stays; else the ride's new pickup (null = none moved). Twin of the SQL.
   */
  private endByComingHome(a: ApptRow, uid: string, minutes: number): { time: number | null } | null {
    if (a.status !== "accepted" || !isChildcare(a.serviceId, this.service(a.serviceId)?.base)) return null;
    const len = comingEndLength(a, this.now, minutes);
    if (len === null || len === a.durationMin) return null;
    if (len > a.durationMin && this.providerBusy(a.providerId!, a.startsAt, len, a.id)) return null;
    // A proposed length or move was for the old end: settled as proposeChange does it.
    const pending = this.pendingChange(a.id);
    if (pending && pending.kind !== "not_held") {
      pending.answeredAt = this.now;
      if (this.sideOf(pending.proposedBy, a) === this.sideOf(uid, a)) pending.status = "replaced";
      else {
        pending.status = "declined";
        this.pushAppt(pending.proposedBy, "appt_change_declined", a, this.changeParams(a, pending, uid));
      }
    }
    const booked = a.bookedMin ?? a.durationMin;
    a.durationMin = len;
    a.bookedMin = len < booked ? booked : null;
    if (a.rate != null) a.price = priceFor(a.rate, len);
    // Absolute, and never cancelled for being soon; a ride already dispatched stays (V97).
    const to = this.endOf(a) + RIDE_HOME_AFTER_MIN * 60_000;
    const effects: RideEffect[] = this.liveRides(a)
      .filter((r) => r.leg === "back" && r.status === "scheduled" && r.scheduledFor !== to)
      .map((r) => ({
        r,
        from: r.scheduledFor ?? r.requestedAt,
        to,
        effect: "move" as const,
        pickup: r.pickup,
        dropoff: r.dropoff,
        estKm: r.estKm,
        estMin: r.estMin,
        fare: r.fare,
        fareIsEstimate: r.fareIsEstimate,
        placed: false
      }));
    this.applyRideEffects(effects);
    return { time: effects.length ? to : null };
  }

  /** Seen in the room within the presence window: the thread is open on their screen (FR-222). */
  private inRoom(uid: string, room: string): boolean {
    const seen = this.db.chatPresence?.[uid]?.[room];
    return seen !== undefined && this.now - seen < CHAT_PRESENCE_MS;
  }

  /** A room's two parties, whether sending is still allowed, and the ride / appointment for the tag; null = no such room. */
  private roomOf(room: string): RoomInfo | null {
    const parts = String(room ?? "").split(":");
    if (parts.length !== 2) return null;
    const [kind, id] = parts;
    if (kind === "ride") {
      // Opens with the driver (FR-220); a re-dispatched ride has none until the next one accepts,
      // and its old driver is no party any more (FR-223).
      const r = this.db.rides[id];
      if (!r || !r.driverId) return null;
      return { parties: [r.riderId, r.driverId], open: this.stillOpen(r.endedAt), rideId: r.id, appointmentId: null, directId: null };
    }
    if (kind === "dm") {
      // 2.17 (V121): a General thread of two people of one realm, both still there — always open.
      // Review of 2.17: two accounts that became one person since (a thread with oneself) — none.
      const t = this.db.directThreads?.[id];
      if (!t || !this.sameRealm(t.a, t.b) || this.samePerson(t.a, t.b) || this.db.users[t.a]?.deleted || this.db.users[t.b]?.deleted) return null;
      return { parties: [t.a, t.b], open: true, rideId: null, appointmentId: null, directId: t.id };
    }
    if (kind === "appt") {
      // Opens on acceptance: an answered one with a provider that was not declined (answeredAt
      // is set on accept and decline only; a withdrawn or expired request was never answered).
      const a = this.db.appointments?.[id];
      if (!a || !a.providerId || a.answeredAt === null || a.status === "declined" || a.status === "expired") return null;
      // 2.18 (FR-406, APT-9): one moved into the past keeps its chat 24 h from the move.
      return { parties: [a.clientId, a.providerId], open: this.stillOpen(a.endedAt == null ? null : this.windowFrom(a)), rideId: null, appointmentId: a.id, directId: null };
    }
    return null;
  }

  /** The room for one of its parties (not_found for anyone else, or when there is no such room). */
  private room(room: string, uid: string): RoomInfo {
    const info = this.roomOf(room);
    if (!info || !this.roomOther(info, uid)) throw new ServerError("not_found");
    return info;
  }

  /** Live, or within 24 h after the end (FR-223). */
  private stillOpen(endedAt: number | null | undefined): boolean {
    return endedAt == null || this.now <= endedAt + CHAT_AFTER_END_MS;
  }

  /**
   * A ride gets a (new) driver: its thread starts afresh, so the words exchanged with a driver who
   * cancelled or gave the booking back reach nobody else (FR-223). Nothing to do on a first driver.
   */
  private resetRoom(r: RideRow): void {
    if (this.db.messages?.length) this.db.messages = this.db.messages.filter((m) => m.room !== `ride:${r.id}`);
    this.pruneReactions(); // 2.12.3: and the reactions on those words
  }

  /** The driver of a ride under way right now (FR-222). */
  private driving(uid: string): boolean {
    return Object.values(this.db.rides).some((r) => r.driverId === uid && r.status === "in_progress");
  }

  /** A room's messages, oldest first. */
  private messagesIn(room: string): MessageRow[] {
    return (this.db.messages ?? []).filter((m) => m.room === room).sort((x, y) => x.sentAt - y.sentAt);
  }

  private messageView(m: MessageRow, viewer: string): ChatMessage {
    return { id: m.id, room: m.room, mine: this.mineIn(m, viewer), text: m.text, sentAt: m.sentAt, readAt: m.readAt, reactions: this.reactionsOn({ messageId: m.id }, viewer) };
  }

  // ---------- 2.12.3: reactions (FR-330–332) ----------

  /** The reactions on one item as a viewer sees them: per emoji in the fixed order, mine, the others by nickname. */
  private reactionsOn(item: { messageId: string } | { updateId: string }, viewer: string): Reaction[] {
    const rows = (this.db.reactions ?? [])
      .filter((r) => r.emoji !== null && ("messageId" in item ? r.messageId === item.messageId : r.updateId === item.updateId))
      .sort((x, y) => x.at - y.at || (x.userId < y.userId ? -1 : 1));
    return REACTIONS.flatMap((emoji) => {
      const set = rows.filter((r) => r.emoji === emoji);
      if (!set.length) return [];
      return [{ emoji, count: set.length, mine: set.some((r) => r.userId === viewer), names: set.filter((r) => r.userId !== viewer).map((r) => this.nick(r.userId)) }];
    });
  }

  /**
   * Sets (or with null takes back) my one reaction on an item (FR-330): an emoji outside REACTIONS
   * is bad_input; reacting to more than REACT_RATE_N items in REACT_RATE_MS is too_many. Returns
   * whether this is my first reaction on it ever — the one that notifies its author (FR-331).
   */
  private setReaction(uid: string, item: { messageId: string } | { updateId: string }, emoji: unknown): boolean {
    if (emoji !== null && !isReaction(emoji)) throw new ServerError("bad_input");
    const all = (this.db.reactions ??= []);
    const same = (r: ReactionRow) => r.userId === uid && ("messageId" in item ? r.messageId === item.messageId : r.updateId === item.updateId);
    const row = all.find(same);
    if (row) {
      if (row.emoji === emoji) return false;
      row.emoji = emoji;
      row.at = this.now;
      return false;
    }
    if (emoji === null) return false;
    // New items only: a change or a take-back never counts (createdAt = first set).
    if (all.filter((r) => r.userId === uid && r.createdAt > this.now - REACT_RATE_MS).length >= REACT_RATE_N) throw new ServerError("too_many");
    all.push({ ...item, userId: uid, emoji, createdAt: this.now, at: this.now });
    return true;
  }

  /**
   * React to a message of a room I am a party to (FR-330): not_found outside it, illegal_transition
   * once the room is read-only (as sending). Both parties refetch; the author is told once, unless it
   * is me, they are driving or they have the thread open (FR-331, as a chat message).
   */
  reactMessage(uid: string, messageId: string, emoji: string | null): ChatMessage {
    this.requireUser(uid);
    this.sweep();
    const m = (this.db.messages ?? []).find((x) => x.id === messageId);
    if (!m) throw new ServerError("not_found");
    const info = this.room(m.room, uid);
    if (!info.open) throw new ServerError("illegal_transition");
    const first = this.setReaction(uid, { messageId: m.id }, emoji);
    this.notifyRoom(info, info.parties[0], info.parties[1]);
    // Review of 2.17 (FR-386, V121): a General message is its person's — every phone of them (of the
    // thread's realm) is told, each unless driving or looking at it; and only on the first reaction of
    // MY person (another phone of mine reacted already: nobody is told again). Twin of siosia_react_message.
    const firstOfMine = !m.directId || !(this.db.reactions ?? []).some((r) => r.messageId === m.id && r.userId !== uid && this.samePerson(r.userId, uid));
    if (first && firstOfMine && !this.mineIn(m, uid))
      for (const to of m.directId ? this.threadAccounts(m.sender, uid) : [m.sender])
        if (this.isMember(to) && !this.driving(to) && !this.inRoom(to, m.room))
          this.effects.push.push({
            userId: to,
            kind: "reaction",
            rideId: info.rideId,
            appointmentId: info.appointmentId,
            params: { sender: this.nick(uid), emoji: emoji!, text: m.text, room: m.room, messageId: m.id }
          });
    return this.messageView(m, uid);
  }

  /**
   * React to a session update (FR-330): who may post may react — the two parties and the client's
   * family (forbidden for the provider's family, not_found for anyone else) — while the feed is open
   * (illegal_transition after). Every viewer refetches; the author is told once, unless it is me,
   * they are driving or they have the feed in front (FR-331).
   */
  reactUpdate(uid: string, updateId: string, emoji: string | null): SessionUpdate {
    this.requireUser(uid);
    this.sweep();
    const u = (this.db.updates ?? []).find((x) => x.id === updateId);
    if (!u) throw new ServerError("not_found");
    const a = this.feedAppt(uid, u.appointmentId);
    if (a.clientId !== uid && a.providerId !== uid && !this.sameFamily(uid, a.clientId)) throw new ServerError("forbidden");
    if (!this.feedOpen(a)) throw new ServerError("illegal_transition");
    const first = this.setReaction(uid, { updateId: u.id }, emoji);
    this.notifyAppt(a);
    // (an author who no longer sees this feed — they left the family — is not told)
    if (first && u.author !== uid && this.sees(u.author, a) && this.isMember(u.author) && !this.driving(u.author) && !this.inRoom(u.author, `feed:${a.id}`))
      this.effects.push.push({
        userId: u.author,
        kind: "reaction",
        rideId: null,
        appointmentId: a.id,
        params: { sender: this.nick(uid), emoji: emoji!, text: u.text, photo: u.photoPath !== null, kid: u.kidName, updateId: u.id }
      });
    return this.updateView(u, uid);
  }

  /** Account move / merge: `from`'s reactions become `to`'s; on an item both reacted to, `to`'s stays. */
  private moveReactions(from: string, to: string): void {
    const all = this.db.reactions ?? [];
    const key = (r: ReactionRow) => (r.messageId ? `m:${r.messageId}` : `u:${r.updateId}`);
    const kept = new Set(all.filter((r) => r.userId === to).map(key));
    this.db.reactions = all.filter((r) => !(r.userId === from && kept.has(key(r))));
    for (const r of this.db.reactions) if (r.userId === from) r.userId = to;
  }

  /** The reactions whose message or update is gone go too (SQL: on delete cascade). */
  private pruneReactions(): void {
    if (!this.db.reactions?.length) return;
    const msgs = new Set((this.db.messages ?? []).map((m) => m.id));
    const ups = new Set((this.db.updates ?? []).map((u) => u.id));
    this.db.reactions = this.db.reactions.filter((r) => (r.messageId ? msgs.has(r.messageId) : ups.has(r.updateId!)));
  }

  /** The other party's messages in a room the viewer has not read yet. */
  private unreadIn(room: string, viewer: string): number {
    return (this.db.messages ?? []).filter((m) => m.room === room && !this.mineIn(m, viewer) && m.readAt === null).length;
  }

  /** 2.3: unread messages across every room I am a party to (the badge); 2.17: and the person's General threads. */
  private unreadChats(uid: string): number {
    let n = 0;
    for (const r of Object.values(this.db.rides)) if (r.driverId && (r.riderId === uid || r.driverId === uid)) n += this.unreadIn(`ride:${r.id}`, uid);
    for (const a of Object.values(this.db.appointments ?? {})) if ((a.clientId === uid || a.providerId === uid) && this.roomOf(`appt:${a.id}`)) n += this.unreadIn(`appt:${a.id}`, uid);
    for (const t of Object.values(this.db.directThreads ?? {}))
      if ((this.samePerson(t.a, uid) || this.samePerson(t.b, uid)) && this.sameRealm(t.a, uid) && this.roomOf(`dm:${t.id}`)) n += this.unreadIn(`dm:${t.id}`, uid);
    return n;
  }

  // ---------- 2.0: internals ----------

  private service(id: string): CatalogEntry | null {
    return this.cfg.services.find((e) => e.id === id) ?? null;
  }

  private serviceName(id: string, lang: Lang): string {
    const e = this.service(id);
    return e ? e.name[lang] || e.name.en : id;
  }

  /** What a person offers: a master profile's preset, otherwise their own toggles. */
  private offersOf(uid: string): string[] {
    const linked = this.linkedMaster(uid);
    if (linked) return this.masterDef(linked)?.offers ?? [];
    return this.db.users[uid]?.offers ?? [];
  }

  /** The random public id (made once, on first use). */
  private publicIdOf(uid: string): string | null {
    const u = this.db.users[uid];
    if (!u || u.deleted) return null;
    if (!u.publicId) u.publicId = randomPublicId();
    return u.publicId;
  }

  private publicParty(uid: string, showPhoto: boolean): PublicProvider {
    return { ...this.party(uid, showPhoto), publicId: this.publicIdOf(uid) };
  }

  /** 2.1: every member with a profile but `except` — who sees an open request (V34). */
  private members(except: string | null): string[] {
    return Object.values(this.db.users)
      .filter((u) => !u.deleted && u.id !== except && this.isMember(u.id))
      .map((u) => u.id);
  }

  /** 2.1: an open request changed: everyone's list and badge update (V36). */
  private notifyMembers(): void {
    for (const m of this.members(null)) this.effects.notify.add(m);
  }

  /** 2.1: an open request of someone else, still waiting, and the viewer has a profile. 2.6: not my family's. */
  private takeable(a: ApptRow, uid: string): boolean {
    const u = this.db.users[uid];
    return (
      a.providerId === null && a.status === "requested" && a.startsAt > this.now && a.clientId !== uid && !this.sameFamily(uid, a.clientId) && this.sameRealm(uid, a.clientId) && !!u && !u.deleted
    );
  }

  /** 2.1 (V34, FR-161): the open requests this user could take, soonest first, a series once (its first open date). */
  private openFor(uid: string): ApptRow[] {
    const seen = new Set<string>();
    return Object.values(this.db.appointments ?? {})
      .filter((a) => this.takeable(a, uid))
      .sort((x, y) => x.startsAt - y.startsAt)
      .filter((a) => {
        const key = a.seriesId ?? a.id;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  private occurrences(seriesId: string): ApptRow[] {
    return Object.values(this.db.appointments ?? {})
      .filter((a) => a.seriesId === seriesId)
      .sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  }

  private endOf(a: { startsAt: number; durationMin: number }): number {
    return a.startsAt + a.durationMin * 60_000;
  }

  /**
   * The provider is busy then: an accepted appointment or a booked ride taken as driver overlaps.
   * The appointment `except` and its own rides do not count (2.14, V91: they follow the change).
   */
  private providerBusy(uid: string, start: number, min: number, except: string): boolean {
    const end = start + min * 60_000;
    return (
      Object.values(this.db.appointments ?? {}).some((x) => x.providerId === uid && x.status === "accepted" && x.id !== except && x.startsAt < end && start < this.endOf(x)) ||
      Object.values(this.db.rides).some(
        (r) =>
          r.driverId === uid &&
          r.appointmentId !== except &&
          r.scheduledFor != null &&
          (r.status === "scheduled" || r.status === "accepted" || r.status === "arrived" || r.status === "in_progress") &&
          r.scheduledFor < end &&
          start < r.scheduledFor + Math.max(r.estMin, 1) * 60_000
      )
    );
  }

  /** Cancelled appointments cancel their rides not under way yet; drivers who took one are told. */
  private cascadeRides(ids: string[]): void {
    for (const r of Object.values(this.db.rides)) {
      if (!r.appointmentId || !ids.includes(r.appointmentId)) continue;
      if (!(r.status === "scheduled" || r.status === "requested" || r.status === "accepted" || r.status === "arrived")) continue;
      // 2.15 (FR-354): the driver learns why — not "the rider cancelled" when nobody in the car did
      if (r.driverId) this.pushTo(r.driverId, "booking_cancelled", r, { pickup: r.pickup.label, reason: "appointment_cancelled" });
      this.endRide(r, "cancelled", "system", "appointment_cancelled");
    }
  }

  /** Bookings from a series' ride templates for occurrences within the booking horizon (V26). */
  private materialize(seriesId: string): void {
    const s = this.db.series?.[seriesId];
    if (!s) return;
    const { minLeadMin, maxDays } = this.cfg.booking;
    for (const t of Array.isArray(s.rideTemplates) ? s.rideTemplates : []) {
      // A bad template (or booking) must never stop the sweep, which runs inside every call.
      try {
        const user = t.passenger === "client" ? s.clientId : s.providerId;
        if (!user) continue;
        for (const a of this.occurrences(s.id).filter((x) => x.status === "accepted" && x.startsAt > this.now)) {
          const at = (t.leg === "there" ? a.startsAt : this.endOf(a)) + t.offsetMin * 60_000;
          if (at < this.now + minLeadMin * 60_000 || at > this.now + maxDays * 86_400_000) continue;
          if (Object.values(this.db.rides).some((r) => r.appointmentId === a.id && r.riderId === user && r.leg === t.leg)) continue;
          try {
            this.bookFor(user, this.templateFor(t, s, a, at), a.id, t.leg, true);
            if (a.ridesSkipped?.includes(t.leg)) a.ridesSkipped = a.ridesSkipped.filter((l) => l !== t.leg);
          } catch (err) {
            // 2.18 (FR-409, APT-12): no room — its passenger already has the most open bookings: they
            // see it on that date and hear it once; the next run tries again. Anything else: skipped.
            if (err instanceof ServerError && err.code === "too_many" && !a.ridesSkipped?.includes(t.leg)) {
              a.ridesSkipped = [...(a.ridesSkipped ?? []), t.leg];
              this.pushAppt(user, "appt_ride_skipped", a, { leg: t.leg, time: at, count: this.cfg.booking.maxOpen ?? 12 });
              this.notifyAppt(a);
            }
          }
        }
      } catch {
        /* a malformed template: skipped */
      }
    }
    s.templatesAt = this.now;
  }

  /**
   * 2.18 (FR-408, APT-11): a template's booking for one date — at the date's own place when an accepted
   * change moved it: the end at the series' place (within 150 m: a there ride's dropoff, a back ride's
   * pickup) goes to the date's place, the distance scaled by the template's route ratio (an estimate).
   */
  private templateFor(t: StoredTemplate, s: SeriesRow, a: ApptRow, at: number): BookingInput {
    const base: BookingInput = { pickup: t.pickup, dropoff: t.dropoff, estKm: t.estKm, estMin: t.estMin, fareIsEstimate: t.fareIsEstimate, scheduledFor: at };
    if (!s.place || !a.place || samePlace(a.place, s.place)) return base;
    const there = t.leg === "there";
    const end = there ? t.dropoff : t.pickup;
    if (haversineKm(end, s.place) > CHANGE_FOLLOW_KM) return base;
    const pickup = there ? t.pickup : a.place;
    const dropoff = there ? a.place : t.dropoff;
    const ratio = Math.min(3, Math.max(1, t.estKm / Math.max(haversineKm(t.pickup, t.dropoff), 0.1)));
    const km = haversineKm(pickup, dropoff) * ratio;
    return { pickup: { ...pickup }, dropoff: { ...dropoff }, estKm: round3(km), estMin: Math.max(1, Math.round((t.estMin * km) / Math.max(t.estKm, 0.1))), fareIsEstimate: true, scheduledFor: at };
  }

  /** Appointments of the sweep: expiry, done, reminders, template rides (V6, V7, V24, V26). */
  private sweepAppointments(): void {
    const all = this.db.appointments;
    if (!all) return;
    // An unanswered series expires as a whole when its first occurrence starts (one notification) —
    // 2.18 (FR-407, APT-10): the earliest date still requested (a withdrawn first date is no deadline).
    for (const s of Object.values(this.db.series ?? {})) {
      if (s.status !== "requested") continue;
      const occ = this.occurrences(s.id);
      const asked = occ.filter((x) => x.status === "requested").map((x) => x.startsAt);
      if ((asked.length ? Math.min(...asked) : s.firstStart) > this.now) continue;
      for (const a of occ)
        if (a.status === "requested") {
          a.status = "expired";
          a.endedAt = this.now;
          this.detachKids(a);
          this.notifyAppt(a);
        }
      s.status = "expired";
      // 2.1 (V37): an open one is "Nobody took it" for the client, and leaves everyone's list.
      if (occ[0]) this.pushAppt(s.clientId, "appt_expired", occ[0], { ...this.seriesParams(s), ...(s.providerId === null ? { open: true } : {}) });
      if (s.providerId === null) this.notifyMembers();
    }
    for (const a of Object.values(all)) {
      if (a.status === "requested" && !a.seriesId && a.startsAt <= this.now) {
        a.status = "expired";
        a.endedAt = this.now;
        this.detachKids(a);
        this.notifyAppt(a);
        this.pushAppt(a.clientId, "appt_expired", a, a.providerId === null ? { open: true } : {});
        if (a.providerId === null) this.notifyMembers();
      } else if (a.status === "accepted" && this.endOf(a) <= this.now) {
        a.status = "done";
        a.endedAt = this.endOf(a);
        this.notifyAppt(a);
        this.announceCost(a, false);
      }
    }
    // Reminders: once per slot for both parties; none for a moment that had passed at the request.
    // An open request has only its client (V37).
    for (const a of Object.values(all)) {
      if ((a.status !== "requested" && a.status !== "accepted") || a.startsAt <= this.now) continue;
      for (const slot of this.cfg.appointment.reminderMin) {
        const moment = a.startsAt - slot * 60_000;
        if (this.now < moment || a.requestedAt > moment || a.reminded.includes(slot)) continue;
        a.reminded.push(slot);
        this.pushAppt(a.clientId, "appt_reminder", a, this.reminderParams(a, slot, "client"));
        if (a.providerId) this.pushAppt(a.providerId, "appt_reminder", a, this.reminderParams(a, slot, "provider"));
      }
    }
    // Series rides: occurrences that came within the booking horizon (once a day per series). One
    // broken series is skipped (and still counts as this day's run), never the whole sweep.
    for (const s of Object.values(this.db.series ?? {}))
      if (s.status === "answered" && s.rideTemplates?.length && (s.templatesAt === null || s.templatesAt < this.now - 86_400_000)) {
        try {
          this.materialize(s.id);
        } catch {
          s.templatesAt = this.now;
        }
      }
    // 2.14 (FR-336): pending changes lapse unanswered (expired), or end with their appointment
    // (withdrawn — its own news tells). 2.18 (FR-403, CH-12): a lapse is told to its proposer. One bad
    // row never stops the sweep (V30).
    for (const c of Object.values(this.db.changes ?? {})) {
      if (c.status !== "proposed") continue;
      try {
        const a = all[c.appointmentId];
        // Twin of the SQL step: an appointment no longer accepted or done → withdrawn, else past its moment → expired.
        const gone = !a || (a.status !== "accepted" && a.status !== "done");
        if (!gone && this.now < c.expiresAt) continue;
        c.status = gone ? "withdrawn" : "expired";
        c.answeredAt = this.now;
        if (a && !gone) this.pushAppt(c.proposedBy, "appt_change_lapsed", a, this.changeParams(a, c, c.proposedBy));
        if (a) this.notifyAppt(a);
      } catch {
        /* a malformed row: left for the next run */
      }
    }
  }

  private reminderParams(a: ApptRow, slot: number, role: PartyRole): Partial<PushParams> {
    return {
      lead: slot,
      role,
      other: this.nick(role === "client" ? a.providerId : a.clientId),
      status: a.status === "accepted" ? "confirmed" : a.providerId === null ? "open" : role === "client" ? "waiting" : "answer",
      rides: this.attached(a, null).map((x) => ({ leg: x.leg, status: x.status, driver: x.driver?.nickname ?? null }))
    };
  }

  private seriesParams(s: SeriesRow | null): Partial<PushParams> {
    return s ? { rule: s.rule, count: s.count, first: s.firstStart, last: s.until } : {};
  }

  /** An appointment notification in the recipient's language (service name included). */
  private pushAppt(userId: string | null, kind: PushKind, a: ApptRow, extra: Partial<PushParams>): void {
    // An open request has no provider to tell (2.1).
    if (!userId || !this.isMember(userId)) return;
    const lang = this.db.users[userId]?.language ?? "en";
    this.deliver({
      userId,
      kind,
      rideId: null,
      appointmentId: a.id,
      params: {
        serviceId: a.serviceId,
        service: this.serviceName(a.serviceId, lang),
        at: a.startsAt,
        end: this.endOf(a),
        client: this.nick(a.clientId),
        provider: this.nick(a.providerId),
        place: a.place?.label ?? "",
        // 2.3 (FR-202): the provider hears who comes ("with Zosia and Kuba"); the client knows their own kids.
        ...(userId === a.providerId && this.kidsIn(a.id).length ? { kids: this.kidsIn(a.id).map((k) => k.name) } : {}),
        ...extra
      }
    });
  }

  /** A nickname for a notification; "" for nobody (twin of siosia_nick). */
  private nick(uid: string | null): string {
    return (uid && this.db.users[uid]?.nickname) || "";
  }

  private notifyAppt(a: { clientId: string; providerId: string | null }): void {
    // 2.6 (FR-256): the families of both parties see it too.
    this.notifyHousehold(a.clientId);
    if (a.providerId) this.notifyHousehold(a.providerId);
  }

  /** A ride that is part of an appointment changed: both parties refetch; news reaches the other party (V12). */
  private attachedChanged(r: RideRow): void {
    if (!r.appointmentId) return;
    const a = this.db.appointments?.[r.appointmentId];
    if (!a) return;
    this.notifyAppt(a);
    const before = r.apptSummary ?? null;
    const now = rideSummary(r);
    r.apptSummary = now;
    if (!(before === "pending" || before === "confirmed") || now === before || !(now === "pending" || now === "confirmed" || now === "failed")) return;
    const kind: PushKind = now === "confirmed" ? "appt_ride_taken" : now === "pending" ? "appt_ride_lost" : "appt_ride_failed";
    const params = { leg: r.leg ?? undefined, time: r.scheduledFor ?? null, driver: r.driverId ? this.db.users[r.driverId]?.nickname ?? "" : "" };
    this.pushAppt(r.riderId === a.clientId ? a.providerId : a.clientId, kind, a, params);
    if (now === "failed") this.pushAppt(r.riderId, kind, a, params);
  }

  /** The rides of an appointment as the viewer may see them (FR-114): latest per passenger and leg. */
  private attached(a: ApptRow, viewer: string | null): AttachedRide[] {
    const latest = new Map<string, RideRow>();
    for (const r of Object.values(this.db.rides)) {
      if (r.appointmentId !== a.id || !r.leg || rideSummary(r) === null) continue;
      const key = `${r.riderId}:${r.leg}`;
      const cur = latest.get(key);
      if (!cur || cur.requestedAt <= r.requestedAt) latest.set(key, r);
    }
    return [...latest.values()]
      .sort((x, y) => (x.scheduledFor ?? 0) - (y.scheduledFor ?? 0))
      .map((r) => ({
        rideId: r.id,
        leg: r.leg!,
        passenger: r.riderId === a.clientId ? "client" : "provider",
        mine: r.riderId === viewer,
        scheduledFor: r.scheduledFor ?? null,
        status: rideSummary(r)!,
        underway: r.status === "requested" || r.status === "accepted" || r.status === "arrived" || r.status === "in_progress",
        driver: r.driverId ? { nickname: this.db.users[r.driverId]?.nickname ?? "Deleted user", icon: this.masterOf(r.driverId)?.icon ?? null } : null,
        // 2.21 (FR-414): booked for its passenger by someone of the client's side — who, and whether it was me
        ...(r.bookedBy ? { bookedBy: this.nick(r.bookedBy), bookedByMe: r.bookedBy === viewer } : {}),
        ...(r.riderId === viewer
          ? // 2.15 (FR-350): the passenger's own thread with the driver, from the moment one took it
            {
              pickup: { ...r.pickup },
              dropoff: { ...r.dropoff },
              fare: r.fare,
              currency: r.currency,
              unread: r.driverId ? this.unreadIn(`ride:${r.id}`, viewer) : 0,
              // 2.25 (FR-420): may I ask for another pickup time, and the live ask
              canAskTime: r.status === "scheduled" || r.status === "accepted" || r.status === "arrived",
              ...this.timeAskView(r, viewer),
              estMin: r.estMin
            }
          : {})
      }));
  }

  /**
   * AppointmentView for one of its parties, or (2.1, V34) for a candidate of an open request: what
   * the request says and who asks — no rides, reminders, ratings, templates or calendar links.
   */
  private apptView(a: ApptRow, viewer: string): AppointmentView {
    const e = this.service(a.serviceId);
    const s = a.seriesId ? this.db.series?.[a.seriesId] ?? null : null;
    const role: ViewerRole =
      a.clientId === viewer ? "client" : a.providerId === viewer ? "provider" : this.sees(viewer, a) ? "family" : "candidate";
    const candidate = role === "candidate";
    const family = role === "family";
    const kinSide: PartyRole = this.sameFamily(viewer, a.clientId) ? "client" : "provider";
    const occ = s ? this.occurrences(s.id) : [];
    return {
      id: a.id,
      status: a.status,
      role,
      open: a.providerId === null && a.status === "requested",
      serviceId: a.serviceId,
      service: e ? { name: { ...e.name }, icon: e.icon } : null,
      startsAt: a.startsAt,
      durationMin: a.durationMin,
      endsAt: this.endOf(a),
      place: a.place ? { ...a.place } : null,
      note: a.note,
      price: a.price,
      currency: a.currency,
      // The parties see each other's photo; a candidate is not a party yet (FR-212).
      client: this.publicParty(a.clientId, !candidate),
      provider: a.providerId ? this.publicParty(a.providerId, !candidate) : null,
      requestedAt: a.requestedAt,
      answeredAt: a.answeredAt,
      endedAt: a.endedAt,
      cancelledBy: a.cancelledBy,
      cancelReason: a.cancelReason,
      rides: candidate ? [] : this.attached(a, viewer),
      reminders: candidate ? [] : [...a.reminded],
      myRating: candidate || family ? null : this.db.ratings.find((x) => x.appointmentId === a.id && x.fromUser === viewer)?.stars ?? null,
      // 2.3 (FR-202): the kids' cards for the two parties; a candidate sees how many ("2 kids").
      kids: candidate ? [] : this.attachedKids(a, viewer),
      kidCount: this.kidsIn(a.id).length,
      unread: candidate || family || !this.roomOf(`appt:${a.id}`) ? 0 : this.unreadIn(`appt:${a.id}`, viewer),
      // 2.5 (FR-230–234, FR-241): the feed's size and state and the heading-home notice — parties only (V54).
      updateCount: candidate ? 0 : (this.db.updates ?? []).filter((u) => u.appointmentId === a.id).length,
      feedOpen: !candidate && this.feedOpen(a),
      coming:
        !candidate && a.comingAt != null && (a.status === "accepted" || a.status === "done") && this.now <= this.endOf(a) + COMING_AFTER_MS
          ? { at: a.comingAt, etaAt: a.etaAt ?? a.comingAt, by: this.nick(a.comingBy ?? a.clientId), mine: (a.comingBy ?? a.clientId) === viewer }
          : null,
      // 2.6 (FR-262, FR-270–272): where the price came from and, once done, what it cost.
      rate: a.rate ?? null,
      contractId: candidate ? null : a.contractId ?? null,
      customPrice: a.customPrice === true,
      actualMin: a.actualMin ?? null,
      bookedMin: candidate ? null : a.bookedMin ?? null,
      cost: candidate ? null : this.costOf(a),
      // 2.9 (FR-314): the tip — the parties and their families see it.
      tip: !candidate && a.tip != null ? { amount: a.tip, by: this.nick(a.tipBy ?? null), at: a.tipAt ?? a.endedAt ?? a.startsAt, mine: a.tipBy === viewer } : null,
      family: family
        ? {
            side: kinSide,
            member: this.nick(kinSide === "client" ? a.clientId : a.providerId),
            // 2.20 (FR-412): in both families — acts for neither side
            ...(this.sideOf(viewer, a) === null ? { both: true } : {})
          }
        : null,
      // 2.16 (FR-369): to pay / settled on — for the parties and their families, when there is one
      ...(!candidate && (a.status === "done" || a.status === "not_held") && this.payMark(a) ? { pay: this.payMark(a) } : {}),
      // 2.18 (FR-403, CH-12): the trace of a proposal that lapsed or was withdrawn (the two parties only)
      ...(this.changeTrace(a, viewer) ? { changeTrace: this.changeTrace(a, viewer) } : {}),
      // 2.18 (FR-406, APT-9): when a move put it in the past
      ...(!candidate && a.recordedAt != null ? { recordedAt: a.recordedAt } : {}),
      // 2.18 (FR-409, APT-12): my series rides not booked for want of room
      ...(this.ridesSkippedFor(a, viewer).length ? { ridesSkipped: this.ridesSkippedFor(a, viewer) } : {}),
      series: s
        ? {
            id: s.id,
            rule: s.rule,
            seq: a.seq ?? 1,
            count: s.count,
            until: s.until,
            status: s.status,
            remaining: occ.filter((x) => (x.status === "requested" || x.status === "accepted") && x.startsAt > this.now).length,
            declined: occ.filter((x) => x.status === "declined").map((x) => x.startsAt).sort((x, y) => x - y),
            // 2.14 (FR-340): a gap is the rule's own slot (a moved date cancelled is excluded there).
            gaps: occ.filter((x) => x.status === "declined" || x.status === "cancelled").map((x) => this.slotOf(s, x)).sort((x, y) => x - y),
            starts: occ.map((x) => x.startsAt),
            first: s.firstStart,
            durationMin: s.durationMin,
            place: s.place ? { ...s.place } : null,
            moved: occ
              .filter(
                (x) =>
                  x.status !== "declined" &&
                  x.status !== "cancelled" &&
                  (x.startsAt !== this.slotOf(s, x) || x.durationMin !== s.durationMin || !samePlaceOrNull(x.place, s.place))
              )
              .map((x) => ({ orig: this.slotOf(s, x), start: x.startsAt, end: this.endOf(x), place: x.place ? { ...x.place } : null })),
            // 2.6: the family sees no templates (siosia_series_json: parties only).
            rideTemplates: candidate || family
              ? []
              : s.rideTemplates.map((t) =>
                  t.passenger === role ? { ...t, pickup: { ...t.pickup }, dropoff: { ...t.dropoff }, mine: true } : { passenger: t.passenger, leg: t.leg, offsetMin: t.offsetMin, mine: false }
                ),
            ics: null
          }
        : null,
      calendar: { google: null, ics: null },
      // 2.14 (FR-339, V93): the pending change — the two parties only.
      change: this.changeView(a, viewer)
    };
  }

  /** 2.14 (FR-340): the rule's own start of an occurrence (twin of siosia_add_weeks(first_start, …)). */
  private slotOf(s: SeriesRow, x: ApptRow): number {
    return addWeeksWallClock(s.firstStart, ((x.seq ?? 1) - 1) * (s.rule === "biweekly" ? 2 : 1), this.cfg.timezone);
  }

  // ---------- 2.6: family (FR-250–256, V58–V60) ----------

  /** My family: its people, the invitations it sent that still wait, and those waiting for me. */
  family(uid: string): FamilyView {
    this.requireUser(uid);
    this.sweep();
    const fid = this.familyOf(uid);
    const invite = (i: FamilyInviteRow): FamilyInvite => ({
      id: i.id,
      from: this.publicParty(i.fromUser, true),
      to: this.publicParty(i.toUser, true),
      createdAt: i.createdAt,
      expiresAt: i.createdAt + INVITE_MS
    });
    const pending = (this.db.familyInvites ?? []).filter((i) => i.status === "pending").sort((x, y) => x.createdAt - y.createdAt);
    return {
      id: fid,
      members: fid
        ? this.familyPeople(fid).map((m) => ({ ...this.publicParty(m, true), me: m === uid, joinedAt: this.db.familyMembers![m].joinedAt }))
        : [],
      invites: fid ? pending.filter((i) => i.familyId === fid).map(invite) : [],
      incoming: pending.filter((i) => this.samePerson(i.toUser, uid)).map(invite)
    };
  }

  /** The members I could invite or contract with: everyone else with a profile, by nickname. */
  memberList(uid: string): PublicProvider[] {
    this.requireUser(uid);
    return this.members(uid)
      .filter((m) => this.sameRealm(uid, m) && this.listed(m, uid))
      .sort((a, b) => this.nick(a).localeCompare(this.nick(b)))
      .map((m) => this.publicParty(m, true));
  }

  /** Invites a member into my family (FR-250); without a family, one is made with me. */
  inviteToFamily(uid: string, publicId: string): FamilyView {
    this.requireUser(uid);
    this.sweep();
    const to = this.userByPublicId(publicId);
    if (!to || to === uid || !this.sameRealm(uid, to)) throw new ServerError("not_found");
    if (this.sameFamily(uid, to)) throw new ServerError("in_family");
    let fid = this.familyOf(uid);
    if (fid && this.familyPeople(fid).length >= FAMILY_MAX) throw new ServerError("family_full");
    const invites = (this.db.familyInvites ??= []);
    if (fid && invites.some((i) => i.familyId === fid && this.samePerson(i.toUser, to) && i.status === "pending")) return this.family(uid);
    fid ??= this.newFamily(uid);
    invites.push({ id: this.nextId("fi"), familyId: fid, fromUser: uid, toUser: to, status: "pending", createdAt: this.now, answeredAt: null });
    for (const p of this.personAccounts(to)) {
      this.pushPlain(p, "family_invite", { sender: this.nick(uid) });
      this.effects.notify.add(p);
    }
    this.notifyHousehold(uid);
    return this.family(uid);
  }

  /** Join or decline an invitation (FR-250, FR-251): a family of me alone merges into the new one. */
  answerInvite(uid: string, id: string, decision: "join" | "decline"): FamilyView {
    this.requireUser(uid);
    if (decision !== "join" && decision !== "decline") throw new ServerError("bad_input");
    this.sweep();
    const inv = (this.db.familyInvites ?? []).find((i) => i.id === id && this.samePerson(i.toUser, uid));
    if (!inv) throw new ServerError("not_found");
    if (inv.status !== "pending" || !this.db.families?.[inv.familyId]) throw new ServerError("illegal_transition");
    if (decision === "decline") {
      inv.status = "declined";
      inv.answeredAt = this.now;
      for (const m of this.familyPeople(inv.familyId)) this.effects.notify.add(m);
      this.effects.notify.add(uid);
      return this.family(uid);
    }
    const mine = this.joinable(uid, inv.familyId);
    const people = this.familyPeople(inv.familyId);
    const before = this.partyOf(uid);
    // My family of one merges in (FR-251): its contracts come along unless the new family already has
    // one with that provider; a contract with someone of the new family ends (no contract within a
    // family); a contract the new family has with me as its provider ends. 2.16 (FR-375, PAY-7,
    // FAM-2): the other side of each is told (contract_closed).
    const names = people.map((m) => this.nick(m)).filter(Boolean).join(", ");
    for (const { c, to, reason } of this.joinEnds(uid, inv.familyId)) {
      const was = c.status;
      this.closeContract(c, was === "active" ? "ended" : "withdrawn", null);
      for (const m of to) this.pushPlain(m, "contract_closed", { sender: this.nick(uid), reason, family: names, ...(was === "proposed" ? { proposal: true } : {}) });
      this.notifyContract(c);
    }
    if (mine) {
      for (const c of Object.values(this.db.contracts ?? {})) if (c.familyId === mine) c.familyId = inv.familyId;
      for (const i of this.db.familyInvites ?? []) if (i.familyId === mine && i.status === "pending") i.status = "withdrawn";
      delete this.db.families![mine];
    }
    (this.db.familyMembers ??= {})[uid] = { familyId: inv.familyId, joinedAt: this.now };
    inv.status = "joined";
    inv.answeredAt = this.now;
    // Other invitations to me lapse: I am in a family now.
    for (const i of this.db.familyInvites ?? []) if (this.samePerson(i.toUser, uid) && i.status === "pending") i.status = "declined";
    for (const m of people) this.pushPlain(m, "family_joined", { sender: this.nick(uid) });
    this.followSide(before, uid);
    this.notifyHousehold(uid);
    return this.family(uid);
  }

  /** Whether I may join that family (in_family / family_full); my own family (of one), if any. */
  private joinable(uid: string, familyId: string): string | null {
    const mine = this.familyOf(uid);
    if (mine === familyId) throw new ServerError("in_family");
    if (mine && this.familyPeople(mine).length > 1) throw new ServerError("in_family");
    if (this.familyPeople(familyId).length >= FAMILY_MAX) throw new ServerError("family_full");
    return mine;
  }

  /**
   * 2.16 (FR-375): the contracts my joining that family ends or withdraws, and whom each is told —
   * my family of one's contract with someone in that family or with a provider that family already
   * has a contract with (reason "joined": the provider is told), and that family's contract with me
   * as its provider ("joined_you": the family is told). Twin of siosia_join_ends.
   */
  private joinEnds(uid: string, familyId: string): { c: ContractRow; to: string[]; reason: "joined" | "joined_you" }[] {
    const mine = this.familyOf(uid);
    const people = this.familyPeople(familyId);
    const live = (c: ContractRow) => c.status === "active" || c.status === "proposed";
    const all = Object.values(this.db.contracts ?? {}).sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1));
    const out: { c: ContractRow; to: string[]; reason: "joined" | "joined_you" }[] = [];
    if (mine && mine !== familyId)
      for (const c of all)
        if (
          c.familyId === mine &&
          live(c) &&
          (people.some((p) => this.samePerson(p, c.providerId)) || all.some((x) => x.familyId === familyId && this.samePerson(x.providerId, c.providerId) && live(x)))
        )
          out.push({ c, to: this.personAccounts(c.providerId), reason: "joined" });
    for (const c of all) if (c.familyId === familyId && this.samePerson(c.providerId, uid) && live(c)) out.push({ c, to: people, reason: "joined_you" });
    return out;
  }

  /**
   * 2.16 (FR-375, PAY-7, FAM-2, feature familyPreview): what joining that family (an invitation to
   * me) or, with null, leaving mine means, before it is done — the family, what is still to settle
   * between my side and it (it becomes work inside the family), and the contracts that end. The same
   * errors as the action. Twin of siosia_family_preview.
   */
  familyPreview(uid: string, inviteId: string | null): FamilyPreview {
    this.requireUser(uid);
    this.sweep();
    const currency = this.cfg.tariff.currency;
    const live = (c: ContractRow) => c.status === "active" || c.status === "proposed";
    const order = (x: ContractRow, y: ContractRow) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1);
    if (inviteId === null) {
      const fid = this.familyOf(uid);
      if (!fid) throw new ServerError("not_found");
      const people = this.familyPeople(fid);
      const ends =
        people.length > 1
          ? []
          : Object.values(this.db.contracts ?? {})
              .filter((c) => c.familyId === fid && live(c))
              .sort(order)
              .map((c) => ({ id: c.id, with: this.nick(c.providerId) || "Deleted user", status: c.status as "active" | "proposed" }));
      // Review of 2.16: what leaving turns into money — the work between me and those who stay
      // (inside the family until now) is owed between two sides once I am out (my view).
      const left = this.leaveOwing(uid, fid);
      return { action: "leave", family: people.map((m) => this.nick(m)), due: left.length ? { net: this.shownNet(left), count: left.length } : null, ends, currency };
    }
    const inv = (this.db.familyInvites ?? []).find((i) => i.id === inviteId && this.samePerson(i.toUser, uid));
    if (!inv) throw new ServerError("not_found");
    if (inv.status !== "pending" || !this.db.families?.[inv.familyId]) throw new ServerError("illegal_transition");
    this.joinable(uid, inv.familyId);
    const people = this.familyPeople(inv.familyId);
    const names = people.map((m) => this.nick(m)).filter(Boolean).join(", ") || "Deleted user";
    const items = this.owingWith(uid, `f:${inv.familyId}`);
    return {
      action: "join",
      family: people.map((m) => this.nick(m)),
      due: items.length ? { net: this.shownNet(items), count: items.length } : null,
      ends: this.joinEnds(uid, inv.familyId).map(({ c, reason }) => ({
        id: c.id,
        with: reason === "joined" ? this.nick(c.providerId) || "Deleted user" : names,
        status: c.status as "active" | "proposed"
      })),
      currency
    };
  }

  /**
   * Review of 2.16 (FR-375, PAY-7): what would be owed between me and my family once I leave it — the
   * done appointments and completed rides between my phones and those of the members who stay, with
   * what of each is left to pay (as owingWith has it once we are two sides; above 0 in `amount`,
   * theyOwe: they would owe me). Empty when nobody stays. Twin of the leave branch of
   * siosia_family_preview.
   */
  private leaveOwing(uid: string, fid: string): Owing[] {
    const mine = new Set(this.personAccounts(uid));
    const stay = new Set(this.familyPeople(fid).flatMap((m) => this.personAccounts(m)).filter((m) => !mine.has(m)));
    const live = (u: string | null): u is string => !!u && !!this.db.users[u] && !this.db.users[u].deleted && this.sameRealm(uid, u);
    const out: Owing[] = [];
    const add = (debtor: string, creditor: string, item: Owing["item"], rides: boolean, amount: number, at: number) => {
      if (!live(debtor) || !live(creditor)) return;
      const iOwe = mine.has(debtor) && stay.has(creditor);
      const theyOwe = stay.has(debtor) && mine.has(creditor);
      if (!iOwe && !theyOwe) return;
      const other = theyOwe ? debtor : creditor;
      out.push({ other, side: `f:${fid}`, theyOwe, rides, amount, at, item });
    };
    for (const a of Object.values(this.db.appointments ?? {}))
      if ((a.status === "done" || a.status === "not_held") && a.providerId && a.startsAt >= this.dueFrom() && this.apptDue(a) !== 0) add(a.clientId, a.providerId, a, false, this.apptDue(a), a.startsAt);
    for (const r of Object.values(this.db.rides))
      if (r.status === "completed" && r.driverId && r.endedAt !== null && r.endedAt >= this.dueFrom() && !r.paid && !r.collected && this.rideDue(r) !== 0)
        add(r.riderId, r.driverId, r, true, this.rideDue(r), r.endedAt);
    return out;
  }

  /**
   * 2.16 (FR-374, PAY-8): a side's key changed — a person got a family, joined another, or the family
   * of one they left is gone (p:<person> ↔ f:<family>). The settlements filed under the old key
   * (dobry Pancios, reminders — and so the right to comment) move to the new one, so they stay with
   * the people they were between. Only when nobody stands for the old key any more: a family others
   * are still in keeps its own history. Twin of siosia_follow_side.
   */
  private followSide(before: string, uid: string): void {
    const after = this.partyOf(uid);
    if (before === after) return;
    if (Object.values(this.db.users).some((u) => !u.deleted && this.partyOf(u.id) === before)) return;
    for (const s of this.db.settlements ?? []) {
      if (s.fromParty === before) s.fromParty = after;
      if (s.toParty === before) s.toParty = after;
    }
  }

  /** The family takes back an invitation that still waits. */
  withdrawInvite(uid: string, id: string): FamilyView {
    this.requireUser(uid);
    const fid = this.familyOf(uid);
    const inv = (this.db.familyInvites ?? []).find((i) => i.id === id && i.familyId === fid && fid !== null);
    if (!inv) throw new ServerError("not_found");
    if (inv.status !== "pending") throw new ServerError("illegal_transition");
    inv.status = "withdrawn";
    inv.answeredAt = this.now;
    this.notifyHousehold(uid);
    this.effects.notify.add(inv.toUser);
    return this.family(uid);
  }

  /** I leave my family (FR-252); my kids leave with me; a family nobody is left in goes, its contracts end. */
  leaveFamily(uid: string): FamilyView {
    this.requireUser(uid);
    if (!this.familyOf(uid)) throw new ServerError("not_found");
    this.leave(uid);
    return this.family(uid);
  }

  /** 2.6: invitations to me and contract proposals my side should answer (S1 notice). */
  private familyPending(uid: string): number {
    const invites = (this.db.familyInvites ?? []).filter((i) => this.samePerson(i.toUser, uid) && i.status === "pending" && this.now < i.createdAt + INVITE_MS).length;
    const contracts = Object.values(this.db.contracts ?? {}).filter((c) => c.status === "proposed" && this.answers(uid, c)).length;
    return invites + contracts;
  }

  /** Lapsed invitations (7 days) expire; one row's trouble never stops the sweep (V30). */
  private sweepFamily(): void {
    for (const i of this.db.familyInvites ?? [])
      if (i.status === "pending" && this.now >= i.createdAt + INVITE_MS) {
        i.status = "expired";
        i.answeredAt = this.now;
        this.effects.notify.add(i.toUser);
      }
    try {
      this.sweepReports();
    } catch {
      // V65: the weekly notifications never break the sweep.
    }
  }

  private familyOf(uid: string | null): string | null {
    return (uid && this.db.familyMembers?.[uid]?.familyId) || null;
  }

  /** A family's people, first joined first. */
  private familyPeople(fid: string): string[] {
    return Object.entries(this.db.familyMembers ?? {})
      .filter(([, m]) => m.familyId === fid)
      .sort(([a, x], [b, y]) => x.joinedAt - y.joinedAt || (a < b ? -1 : 1))
      .map(([u]) => u);
  }

  /** Me and everyone in my family. */
  private household(uid: string): string[] {
    const fid = this.familyOf(uid);
    return fid ? this.familyPeople(fid) : [uid];
  }

  /** Everyone in my family but me. */
  private kin(uid: string): string[] {
    return this.household(uid).filter((m) => m !== uid);
  }

  private sameFamily(a: string | null, b: string | null): boolean {
    return !!a && !!b && a !== b && this.familyOf(a) !== null && this.familyOf(a) === this.familyOf(b);
  }

  private notifyHousehold(uid: string): void {
    for (const m of this.household(uid)) this.effects.notify.add(m);
  }

  /** A party of the appointment, or (FR-254) in the family of one; an open request's candidates are not. */
  private sees(uid: string, a: ApptRow): boolean {
    return a.clientId === uid || a.providerId === uid || this.sameFamily(uid, a.clientId) || this.sameFamily(uid, a.providerId);
  }

  private userByPublicId(publicId: string): string | null {
    const u = Object.values(this.db.users).find((x) => !x.deleted && typeof publicId === "string" && x.publicId === publicId);
    return u && this.isMember(u.id) ? u.id : null;
  }

  private newFamily(uid: string): string {
    const before = this.partyOf(uid);
    const id = this.nextId("f");
    (this.db.families ??= {})[id] = { id, createdAt: this.now };
    (this.db.familyMembers ??= {})[uid] = { familyId: id, joinedAt: this.now };
    this.followSide(before, uid); // 2.16 (FR-374, PAY-8)
    return id;
  }

  /** Takes me out of my family; an empty family goes, its open invitations and contracts with it. */
  private leave(uid: string): void {
    const fid = this.familyOf(uid);
    if (!fid) return;
    const side = this.partyOf(uid);
    const before = this.familyPeople(fid);
    delete this.db.familyMembers![uid];
    for (const m of before) this.effects.notify.add(m);
    if (before.length > 1) return;
    for (const i of this.db.familyInvites ?? [])
      if (i.familyId === fid && i.status === "pending") {
        i.status = "withdrawn";
        this.effects.notify.add(i.toUser);
      }
    // 2.16 (FR-375, FAM-2): the provider of each contract that ends (a proposal withdrawn) hears why.
    for (const c of Object.values(this.db.contracts ?? {}).sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1)))
      if (c.familyId === fid && (c.status === "active" || c.status === "proposed")) {
        const was = c.status;
        this.closeContract(c, was === "active" ? "ended" : "withdrawn", uid);
        for (const p of this.personAccounts(c.providerId))
          this.pushPlain(p, "contract_closed", { sender: this.nick(uid), reason: "left", ...(was === "proposed" ? { proposal: true } : {}) });
      }
    delete this.db.families?.[fid];
    this.followSide(side, uid); // 2.16 (FR-374, PAY-8): the family's history becomes the person's
  }

  /** A deleted (or replaced) profile: out of its family, its contracts as a provider end, its invitations go. */
  private dropFromFamilies(uid: string): void {
    // 2.9 (V72): another phone of the same master profile takes over what was addressed to this one.
    const sibling = this.personAccounts(uid).find((p) => p !== uid) ?? null;
    for (const i of this.db.familyInvites ?? [])
      if (i.status === "pending" && i.toUser === uid && sibling) i.toUser = sibling;
      else if (i.status === "pending" && (i.toUser === uid || i.fromUser === uid)) {
        i.status = i.toUser === uid ? "declined" : "withdrawn";
        i.answeredAt = this.now;
        this.effects.notify.add(i.toUser);
      }
    for (const c of Object.values(this.db.contracts ?? {}))
      if (c.providerId === uid && sibling) c.providerId = sibling;
      else if (c.providerId === uid && (c.status === "active" || c.status === "proposed")) {
        const was = c.status;
        this.closeContract(c, was === "active" ? "ended" : "withdrawn", uid);
        if (was === "active") for (const m of this.familyPeople(c.familyId)) this.pushPlain(m, "contract_ended", { sender: this.nick(uid) });
      }
    this.leave(uid);
  }

  /** A notification about the family or a contract (no ride, no appointment; opens the Family panel). */
  private pushPlain(userId: string | null, kind: PushKind, params: Partial<PushParams>): void {
    if (!userId || !this.isMember(userId)) return;
    this.deliver({ userId, kind, rideId: null, appointmentId: null, params: params as PushParams });
  }

  // ---------- 2.6: contracts (FR-260–264, V61, V62) ----------

  /** My family's contracts and mine as a provider: waiting, active, then the last 10 others. */
  contracts(uid: string): ContractView[] {
    this.requireUser(uid);
    const fid = this.familyOf(uid);
    const mine = Object.values(this.db.contracts ?? {}).filter((c) => this.samePerson(c.providerId, uid) || (fid !== null && c.familyId === fid));
    const live = mine.filter((c) => c.status === "proposed" || c.status === "active").sort((x, y) => (x.status === y.status ? y.createdAt - x.createdAt : x.status === "proposed" ? -1 : 1));
    const past = mine
      .filter((c) => c.status !== "proposed" && c.status !== "active")
      .sort((x, y) => (y.endedAt ?? y.answeredAt ?? y.createdAt) - (x.endedAt ?? x.answeredAt ?? x.createdAt) || y.version - x.version)
      .slice(0, 10);
    return [...live, ...past].map((c) => this.contractView(c, uid));
  }

  /** Proposes rates to the other side (FR-260, FR-261); a newer proposal replaces a waiting one. */
  proposeContract(uid: string, input: ContractInput): ContractView {
    this.requireUser(uid);
    this.sweep();
    if (!input || (input.as !== "family" && input.as !== "provider")) throw new ServerError("bad_input");
    const other = this.userByPublicId(input.to);
    if (!other || other === uid || !this.sameRealm(uid, other)) throw new ServerError("not_found");
    if (this.sameFamily(uid, other)) throw new ServerError("forbidden");
    const providerId = input.as === "family" ? other : uid;
    const client = input.as === "family" ? uid : other;
    const note = trimWs(String(input.note ?? ""));
    if (note.length > NOTE_MAX) throw new ServerError("bad_input");
    const rates = this.cleanRates(input.rates);
    const fid = this.familyOf(client) ?? this.newFamily(client);
    const all = (this.db.contracts ??= {});
    for (const c of Object.values(all)) if (c.familyId === fid && this.samePerson(c.providerId, providerId) && c.status === "proposed") this.closeContract(c, "withdrawn", uid);
    const version = Math.max(0, ...Object.values(all).filter((c) => c.familyId === fid && this.samePerson(c.providerId, providerId)).map((c) => c.version)) + 1;
    const c: ContractRow = {
      id: this.nextId("c"),
      familyId: fid,
      providerId,
      version,
      status: "proposed",
      rates,
      note,
      currency: this.cfg.tariff.currency,
      proposedBy: uid,
      proposedSide: input.as,
      createdAt: this.now,
      answeredAt: null,
      endedAt: null,
      endedBy: null
    };
    all[c.id] = c;
    for (const m of this.otherSide(c)) this.pushPlain(m, "contract_proposed", { sender: this.nick(uid) });
    this.notifyContract(c);
    return this.contractView(c, uid);
  }

  /** The other side accepts (binding; an active one is replaced) or declines (FR-261). */
  answerContract(uid: string, id: string, decision: "accept" | "decline"): ContractView {
    this.requireUser(uid);
    if (decision !== "accept" && decision !== "decline") throw new ServerError("bad_input");
    const c = this.contractFor(uid, id);
    if (c.status !== "proposed") throw new ServerError("illegal_transition");
    if (!this.answers(uid, c)) throw new ServerError("forbidden");
    if (decision === "accept") {
      for (const x of Object.values(this.db.contracts ?? {}))
        if (x !== c && x.familyId === c.familyId && this.samePerson(x.providerId, c.providerId) && x.status === "active") this.closeContract(x, "replaced", uid);
      c.status = "active";
      this.priceUnpriced(c);
    } else c.status = "declined";
    c.answeredAt = this.now;
    for (const m of this.proposingSide(c)) this.pushPlain(m, decision === "accept" ? "contract_accepted" : "contract_declined", { sender: this.nick(uid) });
    this.notifyContract(c);
    return this.contractView(c, uid);
  }

  /**
   * 2.12.2: a contract that becomes active prices the coming appointments between its family and its
   * provider that have no price yet (nor a custom payment) — at its rate for the service or its base.
   */
  private priceUnpriced(c: ContractRow): void {
    for (const a of Object.values(this.db.appointments ?? {})) {
      if (a.price !== null || a.customPrice || (a.status !== "requested" && a.status !== "accepted") || a.startsAt <= this.now) continue;
      if (this.familyOf(a.clientId) !== c.familyId || !this.samePerson(a.providerId, c.providerId)) continue;
      const base = this.service(a.serviceId)?.base ?? null;
      const line = c.rates.find((r) => r.serviceId === a.serviceId) ?? (base ? c.rates.find((r) => r.serviceId === base) : undefined);
      if (!line) continue;
      a.rate = line.perHour;
      a.contractId = c.id;
      a.price = priceFor(line.perHour, a.durationMin);
      if (a.seriesId && this.db.series?.[a.seriesId]?.price === null) this.db.series[a.seriesId].price = a.price;
      this.notifyAppt(a);
    }
  }

  /** The proposing side takes back a proposal that still waits. */
  withdrawContract(uid: string, id: string): void {
    this.requireUser(uid);
    const c = this.contractFor(uid, id);
    if (c.status !== "proposed") throw new ServerError("illegal_transition");
    if (this.answers(uid, c)) throw new ServerError("forbidden");
    this.closeContract(c, "withdrawn", uid);
    this.notifyContract(c);
  }

  /** Either side ends an active contract (FR-263); appointments keep their frozen prices. */
  endContract(uid: string, id: string): void {
    this.requireUser(uid);
    const c = this.contractFor(uid, id);
    if (c.status !== "active") throw new ServerError("illegal_transition");
    this.closeContract(c, "ended", uid);
    const others = this.samePerson(c.providerId, uid) ? this.familyPeople(c.familyId) : this.personAccounts(c.providerId);
    for (const m of others) this.pushPlain(m, "contract_ended", { sender: this.nick(uid) });
    this.notifyContract(c);
  }

  /**
   * 2.10 (FR-319, V76): an active contract also prices the done appointments since `from` (today or
   * up to a year back) between its family and its provider, for the services it has a rate for (or
   * their base). Either side may; the other side hears how many changed.
   */
  applyContractToPast(uid: string, id: string, from: string): { count: number } {
    this.requireUser(uid);
    this.sweep();
    const c = this.contractFor(uid, id);
    if (c.status !== "active") throw new ServerError("illegal_transition");
    const list = this.pastPricing(c, from);
    const changed = list.filter((x) => x.changed);
    for (const { a, perHour } of list) {
      a.rate = perHour;
      a.contractId = c.id;
      a.price = priceFor(perHour, a.durationMin);
      this.notifyAppt(a);
    }
    const count = changed.length;
    if (count > 0) {
      // 2.16 (FR-377, CH-15): what changed is kept on the contract (its card lists it; the notification opens it)
      c.applied = { at: this.now, from, by: uid, items: changed.map(({ a, before, after }) => ({ id: a.id, before, after })) };
      for (const m of this.samePerson(c.providerId, uid) ? this.familyPeople(c.familyId) : this.personAccounts(c.providerId))
        this.pushPlain(m, "contract_applied", { sender: this.nick(uid), count, since: from, contract: c.id });
    }
    this.notifyContract(c);
    return { count };
  }

  /**
   * 2.16 (FR-376, PAY-9, feature contractPreview): what "Apply to past appointments" from that day
   * would change, before it is done — how many appointments, their total cost after minus before,
   * and how many a dobry Pancio already settled (their difference becomes due). Twin of
   * siosia_contract_preview.
   */
  contractPreview(uid: string, id: string, from: string): ContractPreview {
    this.requireUser(uid);
    this.sweep();
    const c = this.contractFor(uid, id);
    if (c.status !== "active") throw new ServerError("illegal_transition");
    const changed = this.pastPricing(c, from).filter((x) => x.changed);
    return {
      count: changed.length,
      diff: round2(changed.reduce((s, x) => s + x.after - x.before, 0)),
      settled: changed.filter((x) => x.a.settledAt != null).length,
      currency: c.currency
    };
  }

  /**
   * The done appointments since `from` (today or up to a year back, local) between the contract's
   * family and its provider that it prices — a custom payment stays as the client set it (2.12.2) —
   * with the rate, whether the rate or contract changes, and the cost before and after (bad_input).
   */
  private pastPricing(c: ContractRow, from: string): { a: ApptRow; perHour: number; changed: boolean; before: number; after: number }[] {
    const tz = this.cfg.timezone;
    const today = localDate(this.now, tz);
    if (typeof from !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(from) || localDate(localMidnight(from, tz) + 12 * 3600_000, tz) !== from) throw new ServerError("bad_input");
    if (from > today || from < addDays(today, -365)) throw new ServerError("bad_input");
    const start = localMidnight(from, tz);
    const out: { a: ApptRow; perHour: number; changed: boolean; before: number; after: number }[] = [];
    for (const a of Object.values(this.db.appointments ?? {})) {
      if (a.status !== "done" || a.startsAt < start || a.startsAt >= this.now || a.customPrice) continue;
      if (this.familyOf(a.clientId) !== c.familyId || !this.samePerson(a.providerId, c.providerId)) continue;
      const base = this.service(a.serviceId)?.base ?? null;
      const line = c.rates.find((r) => r.serviceId === a.serviceId) ?? (base ? c.rates.find((r) => r.serviceId === base) : undefined);
      if (!line) continue;
      out.push({
        a,
        perHour: line.perHour,
        changed: a.rate !== line.perHour || a.contractId !== c.id,
        before: this.costOf(a)?.total ?? 0,
        after: priceFor(line.perHour, a.actualMin ?? a.durationMin)
      });
    }
    return out.sort((x, y) => x.a.startsAt - y.a.startsAt || (x.a.id < y.a.id ? -1 : 1));
  }

  /** A contract one of whose sides I am on (not_found otherwise). */
  private contractFor(uid: string, id: string): ContractRow {
    const c = this.db.contracts?.[id];
    if (!c || (!this.samePerson(c.providerId, uid) && c.familyId !== this.familyOf(uid))) throw new ServerError("not_found");
    return c;
  }

  /** I am on the side that answers this proposal. */
  private answers(uid: string, c: ContractRow): boolean {
    return c.proposedSide === "family" ? this.samePerson(c.providerId, uid) : c.familyId === this.familyOf(uid) && !this.samePerson(c.providerId, uid);
  }

  private proposingSide(c: ContractRow): string[] {
    return c.proposedSide === "family" ? this.familyPeople(c.familyId) : this.personAccounts(c.providerId);
  }

  private otherSide(c: ContractRow): string[] {
    return c.proposedSide === "family" ? this.personAccounts(c.providerId) : this.familyPeople(c.familyId);
  }

  private closeContract(c: ContractRow, status: ContractStatus, by: string | null): void {
    c.status = status;
    c.endedAt = this.now;
    c.endedBy = by;
  }

  private notifyContract(c: ContractRow): void {
    for (const p of this.personAccounts(c.providerId)) this.effects.notify.add(p);
    for (const m of this.familyPeople(c.familyId)) this.effects.notify.add(m);
  }

  /** 1–12 lines, each a different enabled time entry (2.8: offered or not), 0–10 000 per hour to the cent (V61, V68). */
  private cleanRates(rates: unknown): ContractRate[] {
    if (!Array.isArray(rates) || rates.length < 1 || rates.length > CONTRACT_LINES_MAX) throw new ServerError("bad_input");
    const seen = new Set<string>();
    return rates.map((r) => {
      const id = (r as ContractRate)?.serviceId;
      const perHour = (r as ContractRate)?.perHour;
      if (typeof id !== "string" || seen.has(id) || typeof perHour !== "number" || !Number.isFinite(perHour) || perHour < 0 || perHour > RATE_MAX || round2(perHour) !== perHour)
        throw new ServerError("bad_input");
      seen.add(id);
      // 2.8 (V68): any enabled service — a contract is how a person who lists nothing takes one on.
      const e = this.service(id);
      if (!e || e.kind !== "time" || !e.enabled) throw new ServerError("not_offered");
      return { serviceId: id, perHour };
    });
  }

  private contractView(c: ContractRow, viewer: string): ContractView {
    const side = this.samePerson(c.providerId, viewer) ? "provider" : "family";
    return {
      id: c.id,
      version: c.version,
      status: c.status,
      side,
      provider: this.publicParty(c.providerId, true),
      family: this.familyPeople(c.familyId).map((m) => this.nick(m)),
      to: side === "family" ? this.publicIdOf(c.providerId) : this.publicIdOf(this.familyPeople(c.familyId)[0] ?? ""),
      rates: c.rates.map((r) => ({ ...r })),
      note: c.note,
      currency: c.currency,
      proposedByMe: c.proposedSide === side,
      canAnswer: c.status === "proposed" && this.answers(viewer, c),
      createdAt: c.createdAt,
      answeredAt: c.answeredAt,
      endedAt: c.endedAt,
      applied: this.appliedView(c)
    };
  }

  /** 2.16 (FR-377): the last application to the past that changed something, each appointment as it is now. */
  private appliedView(c: ContractRow): ContractApplied | null {
    if (!c.applied) return null;
    return {
      at: c.applied.at,
      from: c.applied.from,
      by: this.nick(c.applied.by) || "Deleted user",
      items: c.applied.items.map((i) => {
        const a = this.db.appointments?.[i.id];
        return { id: i.id, startsAt: a?.startsAt ?? null, serviceId: a?.serviceId ?? null, before: i.before, after: i.after };
      })
    };
  }

  /**
   * The active contract line between the client's family and the provider for a service — 2.8
   * (FR-305): else the line of its base (a YOLO event takes the Childcare rate) — if any.
   */
  private contractRate(client: string, provider: string | null, serviceId: string): { contractId: string; perHour: number } | null {
    const fid = this.familyOf(client);
    if (!fid || !provider) return null;
    const c = Object.values(this.db.contracts ?? {}).find((x) => x.familyId === fid && this.samePerson(x.providerId, provider) && x.status === "active");
    const base = this.service(serviceId)?.base ?? null;
    const line = c?.rates.find((r) => r.serviceId === serviceId) ?? (base ? c?.rates.find((r) => r.serviceId === base) : undefined);
    return c && line ? { contractId: c.id, perHour: line.perHour } : null;
  }

  /** 2.8 (V70): a person offers an entry when they offer it or the entry it takes after (twin of siosia_offers_service). */
  private offersService(uid: string, e: CatalogEntry): boolean {
    const offers = this.offersOf(uid);
    return offers.includes(e.id) || (!!e.base && offers.includes(e.base));
  }

  /**
   * The price a request freezes (V62): a contract's rate, else the price list's per hour or fixed
   * price — 2.12.2: an entry without a price of its own takes its base's (a YOLO event: Childcare's)
   * while the base is enabled (the app shows only enabled entries' prices).
   */
  private priceFor(e: CatalogEntry, client: string, provider: string | null, minutes: number): { rate: number | null; price: number | null; contractId: string | null } {
    const c = this.contractRate(client, provider, e.id);
    if (c) return { rate: c.perHour, price: priceFor(c.perHour, minutes), contractId: c.contractId };
    const base = e.base ? this.service(e.base) : null;
    const list = e.price ?? (base?.enabled ? (base.price ?? null) : null);
    if (list && "perHour" in list) return { rate: list.perHour, price: priceFor(list.perHour, minutes), contractId: null };
    return { rate: null, price: list && "fixed" in list ? list.fixed : null, contractId: null };
  }

  // ---------- 2.6: cost summary (FR-270–273, V63) ----------

  /** What a done appointment cost: rate × the time counted, or its fixed price; null before it is done. */
  private costOf(a: ApptRow): CostSummary | null {
    if (a.status !== "done") return null;
    const minutes = a.actualMin ?? a.durationMin;
    const rate = a.rate ?? null;
    const total = rate !== null ? priceFor(rate, minutes) : a.price;
    return {
      minutes,
      rate,
      total,
      currency: a.currency,
      source: a.contractId ? "contract" : rate !== null ? "catalog" : a.price !== null ? (a.customPrice ? "custom" : "fixed") : "none",
      corrected: a.actualMin != null
    };
  }

  /** The summary notification (FR-271): once when done, again on a correction (client side only). */
  private announceCost(a: ApptRow, corrected: boolean): void {
    const cost = this.costOf(a);
    if (!cost || cost.total === null || (!corrected && a.summarySent)) return;
    a.summarySent = true;
    const to = corrected ? [a.clientId, ...this.kin(a.clientId)] : [a.clientId, ...this.kin(a.clientId), a.providerId];
    for (const m of new Set(to)) this.pushAppt(m, "appt_summary", a, { minutes: cost.minutes, total: cost.total, currency: cost.currency, corrected });
  }

  /** The provider corrects the time within 24 h after the end (FR-272); the booked time clears it. */
  /**
   * 2.9 (FR-314, V74): the client — or someone in the client's family — thanks the provider with a
   * tip after a done appointment: once, within 7 days of its end.
   */
  tipAppointment(uid: string, id: string, amount: number): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    if (!a || !(a.clientId === uid || this.sameFamily(uid, a.clientId)) || a.providerId === uid) throw new ServerError("not_found");
    if (a.status !== "done" || !a.providerId) throw new ServerError("illegal_transition");
    if (this.now > (a.endedAt ?? this.endOf(a)) + TIP_APPT_MS) throw new ServerError("window_closed");
    const v = tipAmount(amount, TIP_APPT_MAX);
    if (a.tip != null) throw new ServerError("already_tipped");
    a.tip = v;
    a.tipBy = uid;
    a.tipAt = this.now;
    this.pushAppt(a.providerId, "appt_tip", a, { sender: this.nick(uid), total: v, currency: a.currency });
    this.notifyAppt(a);
    return this.apptView(a, uid);
  }

  setActualTime(uid: string, id: string, minutes: number): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    if (!a || !this.sees(uid, a)) throw new ServerError("not_found");
    if (a.providerId !== uid) throw new ServerError("forbidden");
    if (a.status !== "done") throw new ServerError("illegal_transition");
    if (this.now > this.windowFrom(a) + SERVER.apptRatingWindowS * 1000) throw new ServerError("window_closed");
    if (!Number.isInteger(minutes) || minutes < ACTUAL_MIN || minutes > ACTUAL_MAX || minutes % 15 !== 0) throw new ServerError("bad_input");
    a.actualMin = minutes === a.durationMin ? null : minutes;
    this.notifyAppt(a);
    this.announceCost(a, true);
    return this.apptView(a, uid);
  }

  // ---------- 2.14: proposing a change (FR-334–339, V90–V94) ----------

  /**
   * Either party proposes a move of a planned appointment or a new length of a live or just-finished
   * one (FR-334, FR-335). My own pending one is replaced; the other party's is declined (FR-336).
   */
  proposeChange(uid: string, id: string, input: ChangeInput): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    // 2.20 (FR-412, V148): a party, or someone in the family of one (their side)
    const side = a ? this.sideOf(uid, a) : null;
    if (!a || !side) throw new ServerError("not_found");
    if (!input || typeof input !== "object") throw new ServerError("bad_input");
    const draft = this.checkChange(uid, a, input);
    // V92: new places must pass the booking rules; 2.14.2 (V97): a ride under way stays as booked.
    this.changeEffects(a, { ...draft, proposedBy: uid }, true);
    const pending = this.pendingChange(a.id);
    if (pending) {
      pending.answeredAt = this.now;
      // 2.20: one of my side's (mine, or my family's) is replaced; the other side's is declined.
      if (this.sideOf(pending.proposedBy, a) === side) pending.status = "replaced";
      else {
        // A counter-proposal: theirs is declined, and its proposer hears it.
        pending.status = "declined";
        this.pushAppt(pending.proposedBy, "appt_change_declined", a, this.changeParams(a, pending, uid));
      }
    }
    const c: ChangeRow = {
      ...draft,
      // Review of 2.17 (twin of siosia_propose_change): a length is stored with the start as it is now and
      // the length it asks for (a done one: its booked length) — what its event line shows later.
      ...(draft.kind === "length" ? { startsAt: a.startsAt, durationMin: a.status === "done" ? a.durationMin : draft.minutes } : {}),
      id: this.nextId("c"),
      appointmentId: a.id,
      proposedBy: uid,
      status: "proposed",
      createdAt: this.now,
      expiresAt: this.changeExpiresAt(a, draft),
      answeredAt: null
    };
    (this.db.changes ??= {})[c.id] = c;
    this.pushAppt(this.counterpart(a, uid), "appt_change_proposed", a, this.changeParams(a, c, uid));
    this.notifyAppt(a);
    return this.apptView(a, uid);
  }

  /**
   * The other party accepts (everything checked again; the appointment, rides and price follow) or declines (FR-337).
   * 2.18 (FR-404, APT-6, feature changeId): `changeId` = the proposal on screen — another one pending is
   * "changed" (the screen reloads), never accepted unseen; left out, the pending one (an app before 2.18).
   */
  answerChange(uid: string, id: string, decision: "accept" | "decline", changeId?: string | null): AppointmentView {
    this.requireUser(uid);
    if (decision !== "accept" && decision !== "decline") throw new ServerError("bad_input");
    if (changeId != null && typeof changeId !== "string") throw new ServerError("bad_input");
    this.sweep();
    const a = this.db.appointments?.[id];
    const side = a ? this.sideOf(uid, a) : null;
    if (!a || !side) throw new ServerError("not_found");
    const c = this.changeFor(a);
    // 2.20 (FR-412, V148): the other side answers — its party or their family, never the proposer's side
    if (this.sideOf(c.proposedBy, a) === side) throw new ServerError("not_found");
    if (changeId != null && c.id !== changeId) throw new ServerError("changed");
    if (decision === "decline") {
      c.status = "declined";
      c.answeredAt = this.now;
      this.pushAppt(c.proposedBy, "appt_change_declined", a, this.changeParams(a, c, uid));
      this.notifyAppt(a);
      return this.apptView(a, uid);
    }
    // FR-337: the rules of FR-334/335 against now, the rides, then the provider's time (V5).
    this.checkChange(c.proposedBy, a, c, c.expiresAt);
    if (c.kind === "not_held") {
      // Only an app before 2.18 answers without the id, and it cannot show "it did not take place":
      // never accepted unseen there (its Decline still works). Twin of siosia_answer_change.
      if (changeId == null) throw new ServerError("changed");
      return this.acceptNotHeld(uid, a, c);
    }
    const effects = this.changeEffects(a, c, true);
    const t = this.changeTarget(a, c);
    const done = a.status === "done";
    // 2.14.1 (FR-343, V96): a move's overlap only for a target still ahead or under way; a length as before.
    const busy = c.kind === "move" ? t.end > this.now : !done;
    if (busy && a.providerId && this.providerBusy(a.providerId, t.start, t.durationMin, a.id)) throw new ServerError("overlap");
    const params = this.changeParams(a, c, uid);
    // 2.14.1 (FR-343): an accepted appointment moved wholly into the past is done in the same step.
    const finished = !done && c.kind === "move" && t.end <= this.now;
    if (c.kind === "move") {
      a.startsAt = t.start;
      a.durationMin = t.durationMin;
      a.place = t.place ? { ...t.place } : null;
      // 2.18 (FR-408, APT-11): "heading home" was for the appointment as it was.
      a.comingAt = null;
      a.etaAt = null;
      // 2.18 (FR-406, APT-9): moved into the past — its 24 h windows count from now.
      if (t.end <= this.now) a.recordedAt = this.now;
      // V91: the slots already past for the new start count as sent (no burst); the rest go out anew.
      a.reminded = this.cfg.appointment.reminderMin.filter((s) => t.start - s * 60_000 <= this.now);
      // A done one: the new length is what counts (no correction), ended at the new end.
      if (done) {
        a.actualMin = null;
        a.endedAt = t.end;
      }
    } else if (!done) a.durationMin = t.durationMin;
    else a.actualMin = c.minutes === a.durationMin ? null : c.minutes;
    a.bookedMin = null; // 2.24 (V155): an agreed length is the booked one
    // V62: the stored rate, never the contract again; a fixed price stays (a done one's length change:
    // the cost follows actual_min instead).
    if ((!done || c.kind === "move") && a.rate != null) a.price = priceFor(a.rate, a.durationMin);
    this.applyRideEffects(effects);
    if (finished) {
      a.status = "done";
      a.endedAt = t.end;
    }
    c.status = "accepted";
    c.answeredAt = this.now;
    this.pushAppt(c.proposedBy, "appt_change_accepted", a, params);
    this.notifyAppt(a);
    if (done) this.announceCost(a, true);
    else if (finished) this.announceCost(a, false);
    return this.apptView(a, uid);
  }

  /**
   * 2.18 (FR-400, PAY-6): accepting "it did not take place" — the appointment leaves cost, reports and
   * To settle (status not_held); a dobry Pancio already on it leaves what it settled owed back (2.16:
   * its amount is now 0). Its rides stay exactly as they are.
   */
  private acceptNotHeld(uid: string, a: ApptRow, c: ChangeRow): AppointmentView {
    const params = this.changeParams(a, c, uid);
    a.status = "not_held";
    a.endedAt = a.endedAt ?? Math.min(this.now, this.endOf(a));
    a.bookedMin = null;
    a.comingAt = null;
    a.etaAt = null;
    c.status = "accepted";
    c.answeredAt = this.now;
    this.pushAppt(c.proposedBy, "appt_change_accepted", a, params);
    this.notifyAppt(a);
    return this.apptView(a, uid);
  }

  /** The proposer takes the pending change back. 2.18 (FR-403, CH-12): the other party, who was asked, is told. */
  withdrawChange(uid: string, id: string): AppointmentView {
    this.requireUser(uid);
    this.sweep();
    const a = this.db.appointments?.[id];
    const side = a ? this.sideOf(uid, a) : null;
    if (!a || !side) throw new ServerError("not_found");
    const c = this.changeFor(a);
    // 2.20 (FR-412): the proposer's side takes it back (the proposer, or their family)
    if (this.sideOf(c.proposedBy, a) !== side) throw new ServerError("not_found");
    c.status = "withdrawn";
    c.answeredAt = this.now;
    this.pushAppt(this.counterpart(a, uid), "appt_change_withdrawn", a, this.changeParams(a, c, uid));
    this.notifyAppt(a);
    return this.apptView(a, uid);
  }

  /**
   * 2.20 (FR-412, V148): whose side someone is on — the party themselves, or someone in the family of
   * exactly one of the two; null = neither (or both: a family on both sides acts as neither).
   */
  private sideOf(uid: string, a: ApptRow): PartyRole | null {
    if (a.clientId === uid) return "client";
    if (a.providerId === uid) return "provider";
    const c = this.sameFamily(uid, a.clientId);
    const p = this.sameFamily(uid, a.providerId);
    return c && !p ? "client" : p && !c ? "provider" : null;
  }

  /** The party of the other side than `uid`'s (2.20: a family member's counterpart is the other party). */
  private counterpart(a: ApptRow, uid: string): string | null {
    return this.sideOf(uid, a) === "client" ? a.providerId : a.clientId;
  }

  private pendingChange(apptId: string): ChangeRow | null {
    return Object.values(this.db.changes ?? {}).find((c) => c.appointmentId === apptId && c.status === "proposed") ?? null;
  }

  /** The pending change to answer or withdraw: none at all → not_found, only finished ones → illegal_transition. */
  private changeFor(a: ApptRow): ChangeRow {
    const c = this.pendingChange(a.id);
    if (c) return c;
    if (Object.values(this.db.changes ?? {}).some((x) => x.appointmentId === a.id)) throw new ServerError("illegal_transition");
    throw new ServerError("not_found");
  }

  /** Cancelled or gone appointments end their pending change (FR-336; nobody is told). */
  private withdrawChanges(ids: string[]): void {
    for (const c of Object.values(this.db.changes ?? {}))
      if (c.status === "proposed" && ids.includes(c.appointmentId)) {
        c.status = "withdrawn";
        c.answeredAt = this.now;
      }
  }

  /** Appointments whose pending change waits for my answer (V93: toAnswer, P1). */
  private changesToAnswer(uid: string): string[] {
    const all = this.db.appointments ?? {};
    return Object.values(this.db.changes ?? {})
      .filter((c) => {
        const a = all[c.appointmentId];
        if (c.status !== "proposed" || !a) return false;
        // 2.20 (FR-412): the other side than the proposer's — its party or their family
        const side = this.sideOf(uid, a);
        return !!side && this.sideOf(c.proposedBy, a) !== side;
      })
      .map((c) => c.appointmentId);
  }

  /**
   * When a pending change lapses (FR-336): a move when it could no longer be accepted — at the current
   * start, or the booking lead before the new one, whichever is first; a length 24 h after the (later) end.
   */
  private changeExpiresAt(a: ApptRow, c: ChangeDraft): number {
    // 2.18 (FR-400): "did not take place" — 7 days, never past the 30 days after the end it may be agreed in.
    if (c.kind === "not_held") return Math.min(this.now + CHANGE_PAST_LAPSE_MS, (a.endedAt ?? this.endOf(a)) + CHANGE_PAST_MS);
    if (c.kind === "move") {
      const lead = this.cfg.booking.minLeadMin * 60_000;
      const start = c.startsAt ?? a.startsAt;
      // 2.14.1 (FR-344): a move into the past (new start ≤ now + lead) lapses 7 days after proposing.
      if (start <= this.now + lead) return this.now + CHANGE_PAST_LAPSE_MS;
      // Ahead: the booking lead before the new start, or the current start while it is still ahead —
      // 2.18 (FR-401, APT-2): proposed while it runs, at the booked end at the latest (it is done then,
      // and a done appointment moves only within the past).
      return a.startsAt > this.now ? Math.min(a.startsAt, start - lead) : Math.min(this.endOf(a), start - lead);
    }
    if (a.status === "done") return this.windowFrom(a) + SERVER.apptRatingWindowS * 1000;
    return Math.max(this.endOf(a), a.startsAt + (c.minutes ?? a.durationMin) * 60_000) + SERVER.apptRatingWindowS * 1000;
  }

  /** The appointment as it would be: start, booked length, end, place; the length the price counts. */
  private changeTarget(a: ApptRow, c: ChangeDraft): { start: number; durationMin: number; end: number; place: Place | null; length: number } {
    if (c.kind === "move") {
      const d = c.durationMin ?? a.durationMin;
      const start = c.startsAt ?? a.startsAt;
      return { start, durationMin: d, end: start + d * 60_000, place: c.place, length: d };
    }
    const m = c.minutes ?? a.durationMin;
    return { start: a.startsAt, durationMin: a.status === "done" ? a.durationMin : m, end: a.startsAt + m * 60_000, place: a.place, length: m };
  }

  /** The checks of FR-334 / FR-335 against now (at proposing and again at accepting); the change as stored. */
  private checkChange(uid: string, a: ApptRow, input: ChangeInput | ChangeDraft, expiresAt?: number): ChangeDraft {
    const note = trimWs(String(input.note ?? ""));
    if (input.kind === "not_held") {
      // 2.18 (FR-400, PAY-6): from its start (under way, or over and done) until 30 days after its end.
      if (a.status === "done") {
        if (this.now > (a.endedAt ?? this.endOf(a)) + CHANGE_PAST_MS) throw new ServerError("window_closed");
      } else if (a.status !== "accepted" || this.now < a.startsAt) throw new ServerError("illegal_transition");
      if (note.length > NOTE_MAX) throw new ServerError("bad_input");
      return { kind: "not_held", startsAt: a.startsAt, durationMin: a.durationMin, place: a.place ? { ...a.place } : null, minutes: null, pickups: [], note };
    }
    if (input.kind === "move") {
      // 2.14.1 (FR-342, V96): accepted at any time; done until 30 days after its end.
      if (a.status === "done") {
        if (this.now > (a.endedAt ?? this.endOf(a)) + CHANGE_PAST_MS) throw new ServerError("window_closed");
      } else if (a.status !== "accepted") throw new ServerError("illegal_transition");
      const e = this.service(a.serviceId);
      if (!e?.duration) throw new ServerError("bad_service");
      const { minLeadMin, maxDays } = this.cfg.booking;
      const start = input.startsAt ?? a.startsAt;
      // Within [now − 30 d, now + maxDays]; a start still ahead keeps the booking lead. 2.18 (FR-405,
      // APT-7): a start left as it is skips the horizon (a place change of a series date 6 weeks out).
      if (
        typeof start !== "number" || !Number.isFinite(start) || start < this.now - CHANGE_PAST_MS ||
        (start !== a.startsAt && start > this.now + maxDays * 86_400_000) ||
        (start > this.now && start < this.now + minLeadMin * 60_000)
      )
        throw new ServerError("bad_time");
      const d = input.durationMin ?? a.durationMin;
      // 2.18 (FR-405, APT-8): the current length is always allowed (after a live +15 min change).
      if (
        typeof d !== "number" ||
        !Number.isInteger(d) ||
        (d !== a.durationMin && (d < e.duration.min || d > e.duration.max || (d - e.duration.min) % e.duration.step !== 0))
      )
        throw new ServerError("bad_duration");
      // A done appointment stays in the past (its new end ≤ now).
      if (a.status === "done" && start + d * 60_000 > this.now) throw new ServerError("bad_time");
      const place = input.place === undefined ? a.place : input.place;
      if ((place === null && e.needsPlace) || (place != null && (!isValidLatLng(place) || !String(place.label ?? "").trim()))) throw new ServerError("bad_input");
      if (note.length > NOTE_MAX) throw new ServerError("bad_input");
      if (input.pickups != null && !Array.isArray(input.pickups)) throw new ServerError("bad_input");
      // A done appointment's move touches no rides (FR-342): no pickups for it.
      const live = a.status === "done" ? [] : this.liveRides(a);
      const pickups: ChangePickup[] = [];
      for (const p of input.pickups ?? []) {
        if (!p || (p.leg !== "there" && p.leg !== "back")) throw new ServerError("bad_leg");
        if (pickups.some((x) => x.leg === p.leg)) throw new ServerError("bad_input");
        const onLeg = live.filter((r) => r.leg === p.leg);
        if (expiresAt === undefined) {
          // When proposing: only for my own live ride on that leg (FR-334), and (2.14.2, FR-346, V97) only
          // for one still booked ahead (not yet handed to drivers).
          if (!onLeg.some((r) => r.riderId === uid)) throw new ServerError(onLeg.length ? "forbidden" : "bad_leg");
          if (!onLeg.some((r) => r.riderId === uid && r.status === "scheduled")) throw new ServerError("ride_started");
        }
        // At accepting (expiresAt given), a ride of mine dispatched, driven, expired or cancelled since then
        // (or the appointment done meanwhile) is never a refusal: the pickup applies to a live ride of mine
        // booked ahead only (changeEffects), otherwise it is left as it is.
        if (!p.pickup || !isValidLatLng(p.pickup) || !String(p.pickup.label ?? "").trim()) throw new ServerError("bad_input");
        if (typeof p.estKm !== "number" || typeof p.estMin !== "number" || !Number.isFinite(p.estKm) || !Number.isFinite(p.estMin)) throw new ServerError("bad_input");
        // As a template (siosia_change_check in numeric): kept to 3 decimals; a trip that rounds to 0 km is none.
        if (round3(p.estKm) <= 0 || p.estKm > 100_000 || p.estMin < 0 || p.estMin > MAX_EST_MIN) throw new ServerError("bad_input");
        pickups.push({ leg: p.leg, pickup: cleanPlace(p.pickup), estKm: round3(p.estKm), estMin: round3(p.estMin), fareIsEstimate: p.fareIsEstimate === true });
      }
      const stored = place ? cleanPlace(place) : null;
      if (start === a.startsAt && d === a.durationMin && samePlaceOrNull(stored, a.place) && !pickups.length) throw new ServerError("no_change");
      return { kind: "move", startsAt: start, durationMin: d, place: stored, minutes: null, pickups, note };
    }
    if (input.kind !== "length") throw new ServerError("bad_input");
    const live = a.status === "accepted" && a.startsAt <= this.now && this.now < this.endOf(a);
    if (a.status === "done") {
      // At accepting, the stored lapse moment bounds it (a length proposed live lapses 24 h after the later end).
      if (this.now > (expiresAt ?? this.windowFrom(a) + SERVER.apptRatingWindowS * 1000)) throw new ServerError("window_closed");
    } else if (!live) throw new ServerError("illegal_transition");
    const m = input.minutes;
    if (typeof m !== "number" || !Number.isInteger(m) || m < ACTUAL_MIN || m > ACTUAL_MAX || m % 15 !== 0) throw new ServerError("bad_duration");
    if (note.length > NOTE_MAX) throw new ServerError("bad_input");
    if (m === (a.status === "done" ? a.actualMin ?? a.durationMin : a.durationMin)) throw new ServerError("no_change");
    return { kind: "length", startsAt: null, durationMin: null, place: null, minutes: m, pickups: [], note };
  }

  /**
   * The rides of an appointment a change may touch, soonest first: booked ahead (they follow) or
   * already under way (2.14.2, V97: requested, accepted, arrived, in_progress — they stay as booked).
   */
  private liveRides(a: ApptRow): RideRow[] {
    return Object.values(this.db.rides)
      .filter(
        (r) =>
          r.appointmentId === a.id &&
          (r.status === "scheduled" || r.status === "requested" || r.status === "accepted" || r.status === "arrived" || r.status === "in_progress")
      )
      .sort((x, y) => (x.scheduledFor ?? 0) - (y.scheduledFor ?? 0));
  }

  /**
   * What each attached ride does on acceptance (FR-337, V92) — the preview and the outcome alike.
   * strict: refuse (outside_area, too_far); otherwise the offending ride shows "keep". 2.14.2 (FR-346,
   * V97): a ride under way that the change would move or re-place is "underway" — never a refusal.
   */
  private changeEffects(a: ApptRow, c: ChangeDraft & { proposedBy: string }, strict: boolean): RideEffect[] {
    // A change of a done appointment (a length, or a 2.14.1 move) moves nothing; 2.18 (FR-400): nor
    // does "it did not take place" — its rides stay exactly as they are.
    if (a.status === "done" || c.kind === "not_held") return [];
    const t = this.changeTarget(a, c);
    const dStart = t.start - a.startsAt;
    const dEnd = t.end - this.endOf(a);
    const moved = c.kind === "move" && a.place !== null && t.place !== null && !samePlace(t.place, a.place);
    const out: RideEffect[] = [];
    for (const r of this.liveRides(a)) {
      const from = r.scheduledFor ?? r.requestedAt;
      const keep: RideEffect = {
        r,
        from,
        to: from,
        effect: "keep",
        pickup: r.pickup,
        dropoff: r.dropoff,
        estKm: r.estKm,
        estMin: r.estMin,
        fare: r.fare,
        fareIsEstimate: r.fareIsEstimate,
        placed: false
      };
      try {
        const to = r.leg === "there" ? from + dStart : Math.max(t.start, from + dEnd);
        // The proposer's new pickup for their ride; else a ride at the old place follows the new one.
        const own = r.riderId === c.proposedBy ? c.pickups.find((p) => p.leg === r.leg) : undefined;
        let pickup = r.pickup;
        let dropoff = r.dropoff;
        // The two rules are independent (FR-337): a new pickup of a there ride still takes it to the new place.
        if (own) pickup = own.pickup;
        if (moved) {
          if (r.leg === "there" && haversineKm(r.dropoff, a.place!) <= CHANGE_FOLLOW_KM) dropoff = t.place!;
          if (r.leg === "back" && !own && haversineKm(r.pickup, a.place!) <= CHANGE_FOLLOW_KM) pickup = t.place!;
        }
        const placed = !samePlace(pickup, r.pickup) || !samePlace(dropoff, r.dropoff);
        if (to === from && !placed) {
          out.push(keep);
          continue;
        }
        // 2.14.2 (FR-346, V97): already on its way — not moved, not cancelled, its driver not told.
        if (r.status !== "scheduled") {
          out.push({ ...keep, effect: "underway" });
          continue;
        }
        if (to < this.now + this.cfg.booking.minLeadMin * 60_000) {
          out.push({ ...keep, to, effect: "cancel" });
          continue;
        }
        // 2.18 (FR-408, APT-11): the new place is where the ride starts (or ends) — a 0 km trip is no
        // ride: cancelled with a notice, never kept as booked.
        if (placed && round1(haversineKm(pickup, dropoff)) <= 0) {
          out.push({ ...keep, to, effect: "cancel", zero: true });
          continue;
        }
        if (!placed) {
          out.push({ ...keep, to, effect: "move" });
          continue;
        }
        // The booking rules for the new places: straight-line minimum, area, too_far, a master's fixed fare.
        const straight = haversineKm(pickup, dropoff);
        let km: number;
        let min: number;
        let est: boolean;
        if (own) {
          km = Math.max(own.estKm, straight);
          min = Math.max(1, own.estMin);
          est = own.fareIsEstimate;
        } else {
          // No phone estimate: the old route's ratio to the straight line (1–3), marked an estimate.
          const ratio = Math.min(3, Math.max(1, r.estKm / Math.max(haversineKm(r.pickup, r.dropoff), 0.1)));
          km = straight * ratio;
          min = Math.max(1, Math.round((r.estMin * km) / Math.max(r.estKm, 0.1)));
          est = true;
        }
        const area = this.cfg.serviceArea;
        if (area && haversineKm(area, pickup) > area.radiusKm) throw new ServerError("outside_area");
        if (km > this.cfg.maxTripKm) throw new ServerError("too_far");
        const fixed = this.riderMaster(r.riderId)?.fixedFare ?? null;
        out.push({
          r,
          from,
          to,
          effect: "move",
          pickup,
          dropoff,
          estKm: round1(km),
          estMin: Math.round(min),
          fare: fixed ?? computeFare(this.cfg.tariff, km, min),
          fareIsEstimate: fixed === null && est,
          placed: true
        });
      } catch (err) {
        if (strict) throw err;
        out.push(keep);
      }
    }
    return out;
  }

  /**
   * The rides follow an accepted change (V92): cancelled, or moved — first all of them, then each
   * driver kept when still free at the final times (a driver on both legs is judged at both new times).
   */
  private applyRideEffects(effects: RideEffect[]): void {
    for (const x of effects) {
      const r = x.r;
      if (x.effect === "cancel") {
        if (r.driverId) this.pushTo(r.driverId, "booking_cancelled", r, { pickup: r.pickup.label, reason: "appointment_changed" });
        // 2.18 (FR-402, APT-3): its passenger is told too (a push and the bell) — too little time left,
        // or (FR-408) no trip left at all.
        this.pushTo(r.riderId, "ride_cancelled", r, {
          pickup: r.pickup.label,
          dropoff: r.dropoff.label,
          rider: this.nick(r.riderId),
          driver: this.nick(r.driverId),
          by: "system",
          reason: x.zero ? "same_place" : "appointment_changed"
        });
        this.endRide(r, "cancelled", "system", "appointment_changed");
      } else if (x.effect === "move") {
        r.scheduledFor = x.to;
        r.dispatchStartedAt = x.to;
        if (x.placed) Object.assign(r, { pickup: { ...x.pickup }, dropoff: { ...x.dropoff }, estKm: x.estKm, estMin: x.estMin, fare: x.fare, fareIsEstimate: x.fareIsEstimate });
        this.effects.notify.add(r.riderId);
      }
    }
    for (const x of effects) {
      const r = x.r;
      const d = r.driverId;
      if (x.effect !== "move" || !d) continue;
      this.effects.notify.add(d);
      // The claim rule (this ride excepted) and the driver's other accepted appointments then (their own
      // appointment, which this ride serves, excepted).
      const at = r.scheduledFor ?? x.to;
      const clash =
        Object.values(this.db.rides).some(
          (y) => y.id !== r.id && y.status === "scheduled" && y.driverId === d && Math.abs((y.scheduledFor ?? 0) - at) < (Math.max(y.estMin, r.estMin) + 30) * 60_000
        ) ||
        Object.values(this.db.appointments ?? {}).some(
          (y) => y.id !== r.appointmentId && y.providerId === d && y.status === "accepted" && y.startsAt < at + Math.max(r.estMin, 1) * 60_000 && at < this.endOf(y)
        );
      const params = { fromAt: x.from, pickup: r.pickup.label };
      if (!clash) {
        this.pushTo(d, "booking_moved", r, { ...params, dropped: false });
        continue;
      }
      // Back to the pool: the old driver hears, drivers are offered it again; the other party hears
      // there is no driver yet (appt_ride_lost, as the rides trigger tells it).
      r.driverId = null;
      this.pushTo(d, "booking_moved", r, { ...params, dropped: true });
      this.offerBooking(r);
      this.attachedChanged(r);
    }
  }

  /**
   * 2.18 (FR-403, CH-12): the newest proposal of this appointment when it lapsed or its proposer took it
   * back and nothing is pending (twin of siosia_change_trace_json) — the one line an old notification
   * about it opens to. Never on a cancelled one (the cancel says it all).
   */
  private changeTrace(a: ApptRow, viewer: string): ChangeTrace | null {
    // 2.20 (FR-412): the two sides, as the pending change
    const side = this.sideOf(viewer, a);
    if (!side || this.pendingChange(a.id)) return null;
    if (a.status !== "accepted" && a.status !== "done" && a.status !== "not_held") return null;
    const last = Object.values(this.db.changes ?? {})
      .filter((c) => c.appointmentId === a.id)
      .sort((x, y) => (y.answeredAt ?? y.createdAt) - (x.answeredAt ?? x.createdAt) || y.createdAt - x.createdAt)[0];
    if (!last || (last.status !== "expired" && last.status !== "withdrawn")) return null;
    return {
      id: last.id,
      kind: last.kind,
      status: last.status,
      by: this.sideOf(last.proposedBy, a) ?? (last.proposedBy === a.clientId ? "client" : "provider"),
      mine: this.sideOf(last.proposedBy, a) === side,
      startsAt: last.startsAt ?? a.startsAt,
      durationMin: last.durationMin ?? a.durationMin,
      minutes: last.minutes ?? null,
      at: last.answeredAt ?? last.createdAt
    };
  }

  /** 2.18 (FR-409, APT-12): the legs of my series rides this appointment had no room for (the passenger only). */
  private ridesSkippedFor(a: ApptRow, viewer: string): Leg[] {
    const s = a.seriesId ? this.db.series?.[a.seriesId] : null;
    if (!s || !a.ridesSkipped?.length || a.status !== "accepted") return [];
    const role: PartyRole | null = a.clientId === viewer ? "client" : a.providerId === viewer ? "provider" : null;
    if (!role) return [];
    return a.ridesSkipped.filter((leg) => s.rideTemplates.some((t) => t.passenger === role && t.leg === leg));
  }

  /** The pending change as one of the two parties sees it (V93); others see none. */
  private changeView(a: ApptRow, viewer: string): ChangeView | null {
    // 2.20 (FR-412, V148): the two sides — each party and their family
    const side = this.sideOf(viewer, a);
    if (!side) return null;
    const c = this.pendingChange(a.id);
    if (!c) return null;
    // One who has left the family since is on neither side: the proposal is not "mine" for anyone (either side may answer it).
    const theirSide = this.sideOf(c.proposedBy, a);
    const by = theirSide ?? (c.proposedBy === a.clientId ? "client" : "provider");
    const t = this.changeTarget(a, c);
    // Never fails the view: a ride that would refuse shows "keep".
    let effects: RideEffect[] = [];
    try {
      effects = this.changeEffects(a, c, false);
    } catch {
      effects = [];
    }
    return {
      id: c.id,
      kind: c.kind,
      by,
      mine: theirSide === side,
      ...(c.proposedBy !== viewer ? { proposer: this.nick(c.proposedBy) } : {}),
      startsAt: t.start,
      durationMin: t.durationMin,
      endsAt: t.end,
      place: t.place ? { ...t.place } : null,
      minutes: c.kind === "length" && a.status === "done" ? c.minutes : null,
      // 2.18 (FR-400): "did not take place" costs nothing
      price: c.kind === "not_held" ? 0 : a.rate != null ? priceFor(a.rate, t.length) : a.price,
      note: c.note,
      createdAt: c.createdAt,
      expiresAt: c.expiresAt,
      rides: effects.map((x) => ({
        rideId: x.r.id,
        leg: x.r.leg!,
        passenger: x.r.riderId === a.clientId ? ("client" as const) : ("provider" as const),
        mine: x.r.riderId === viewer,
        from: x.from,
        to: x.effect === "cancel" ? null : x.to,
        effect: x.effect,
        ...(x.zero ? { zero: true } : {}),
        // FR-114: the new places and fare to the passenger only.
        ...(x.r.riderId === viewer && x.placed ? { pickup: { ...x.pickup }, dropoff: { ...x.dropoff }, fare: x.fare } : {})
      }))
    };
  }

  /** A change notification's params (FR-338): {at}/{end}/{place} as proposed, {fromAt}/{fromEnd}/{fromPlace} as before. */
  private changeParams(a: ApptRow, c: ChangeDraft, who: string): Partial<PushParams> {
    const t = this.changeTarget(a, c);
    const before = a.status === "done" ? a.actualMin ?? a.durationMin : a.durationMin;
    return {
      at: t.start,
      end: t.end,
      place: t.place?.label ?? "",
      fromAt: a.startsAt,
      fromEnd: a.startsAt + before * 60_000,
      ...(samePlaceOrNull(t.place, a.place) ? {} : { fromPlace: a.place?.label ?? "" }),
      change: c.kind,
      who: this.nick(who),
      ...(c.note ? { text: c.note } : {}),
      ...(c.kind === "length" && c.minutes != null ? { minutes: c.minutes } : {})
    };
  }

  // ---------- 2.6: weekly reports (FR-280–284, V64, V65) ----------

  /** One week's spent and earned (`week` = any day of it, null = this week); "family" sums my family. */
  report(uid: string, week: string | null, scope: "me" | "family"): WeeklyReport {
    this.requireUser(uid);
    this.sweep();
    const tz = this.cfg.timezone;
    const current = weekOf(this.now, tz);
    if (week !== null && (typeof week !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(week) || Number.isNaN(Date.parse(week)))) throw new ServerError("bad_input");
    const monday = week === null ? current : weekOf(localMidnight(week, tz) + 12 * 3600_000, tz);
    if (monday > current || monday < addDays(current, -7 * REPORT_WEEKS)) throw new ServerError("bad_input");
    if (scope !== "me" && scope !== "family") throw new ServerError("bad_input");
    const hasFamily = this.kin(uid).length > 0;
    const people = scope === "family" && hasFamily ? this.household(uid) : [uid];
    const r = this.weekReport(people, monday);
    return {
      ...r,
      scope: scope === "family" && hasFamily ? "family" : "me",
      hasFamily,
      members: scope === "family" && hasFamily ? people.map((m) => {
        const one = this.weekReport([m], monday);
        return { nickname: this.nick(m), spent: one.spent.total, earned: one.earned.total };
      }) : null,
      due: this.dueLines(uid),
      // 2.16 (FR-365, PAY-3): what of this week is still to pay, one line per other side
      weekDue: this.dueLines(uid, localMidnight(monday, tz), localMidnight(addDays(monday, 7), tz)),
      settlements: this.settlementViews(uid),
      // 2.16 (FR-378, PAY-10): the Family scope's work inside the family, apart
      inside: scope === "family" && hasFamily ? this.insideWeek(people, monday) : null
    };
  }

  private weekReport(people: string[], monday: string): Omit<WeeklyReport, "scope" | "hasFamily" | "members" | "due" | "weekDue" | "settlements" | "inside"> {
    const tz = this.cfg.timezone;
    const start = localMidnight(monday, tz);
    const end = localMidnight(addDays(monday, 7), tz);
    const inWeek = (t: number | null) => t !== null && t >= start && t < end;
    const who = new Set(people);
    // 2.16 (FR-378, PAY-10): work between two of these people (the Family scope) is neither spent
    // nor earned — it is shown apart (insideWeek)
    const appts = Object.values(this.db.appointments ?? {}).filter((a) => a.status === "done" && inWeek(a.startsAt) && !(who.has(a.clientId) && !!a.providerId && who.has(a.providerId)));
    const rides = Object.values(this.db.rides).filter((r) => r.status === "completed" && inWeek(r.endedAt) && !(who.has(r.riderId) && !!r.driverId && who.has(r.driverId)));
    const side = (mine: (a: ApptRow) => boolean, other: (a: ApptRow) => string | null, rideMine: (r: RideRow) => boolean): ReportSide => {
      const lines = new Map<string, ReportLine>();
      for (const a of appts.filter(mine)) {
        const name = this.nick(other(a)) || "Deleted user";
        const key = `${name}\u0000${a.serviceId}`;
        const l = lines.get(key) ?? { who: name, serviceId: a.serviceId, count: 0, minutes: 0, total: 0, due: 0 };
        const cost = this.costOf(a)!;
        l.count++;
        l.minutes += cost.minutes;
        l.total = round2(l.total + (cost.total ?? 0));
        // 2.11 (FR-321): what of it is still to pay
        // 2.16 (PAY-3): tips included, so the marks add up to what is due — review of 2.16: signed, a
        // correction owed back (below 0) counts against the line as it does in the week's line
        if (this.apptOwing(a)) l.due = round2(l.due + Math.min(this.apptDue(a), this.apptAmount(a)));
        lines.set(key, l);
      }
      const services = [...lines.values()].sort((x, y) => y.total - x.total || x.who.localeCompare(y.who) || (x.serviceId < y.serviceId ? -1 : 1));
      const servicesTotal = round2(services.reduce((s, l) => s + l.total, 0));
      const rs = rides.filter(rideMine);
      const ridesTotal = round2(rs.reduce((s, r) => s + r.fare, 0));
      // 2.9 (FR-316): tips count in the week of their appointment or ride.
      const tips = round2(appts.filter(mine).reduce((s, a) => s + (a.tip ?? 0), 0) + rs.reduce((s, r) => s + (r.tip ?? 0), 0));
      const ridesDue = round2(rs.filter((r) => this.rideOwing(r)).reduce((s, r) => s + Math.min(this.rideDue(r), this.rideAmount(r)), 0));
      return { total: round2(servicesTotal + ridesTotal + tips), services, servicesTotal, rides: { count: rs.length, total: ridesTotal, due: ridesDue }, tips };
    };
    const spent = side((a) => who.has(a.clientId), (a) => a.providerId, (r) => who.has(r.riderId));
    const earned = side((a) => !!a.providerId && who.has(a.providerId), (a) => a.clientId, (r) => !!r.driverId && who.has(r.driverId));
    return { week: monday, weekStart: start, weekEnd: end, currency: this.cfg.tariff.currency, spent, earned, net: round2(earned.total - spent.total) };
  }

  /** 2.16 (FR-378, PAY-10): the week's work between two of these people — how many items and their cost, fares and tips. */
  private insideWeek(people: string[], monday: string): { count: number; total: number } {
    const tz = this.cfg.timezone;
    const start = localMidnight(monday, tz);
    const end = localMidnight(addDays(monday, 7), tz);
    const who = new Set(people);
    const both = (a: string | null, b: string | null) => !!a && !!b && who.has(a) && who.has(b);
    const appts = Object.values(this.db.appointments ?? {}).filter((a) => a.status === "done" && a.startsAt >= start && a.startsAt < end && both(a.clientId, a.providerId));
    const rides = Object.values(this.db.rides).filter((r) => r.status === "completed" && r.endedAt !== null && r.endedAt >= start && r.endedAt < end && both(r.riderId, r.driverId));
    const services = round2(appts.reduce((s, a) => s + (this.costOf(a)?.total ?? 0), 0));
    const fares = round2(rides.reduce((s, r) => s + r.fare, 0));
    const tips = round2(appts.reduce((s, a) => s + (a.tip ?? 0), 0) + rides.reduce((s, r) => s + (r.tip ?? 0), 0));
    return { count: appts.length + rides.length, total: round2(services + fares + tips) };
  }

  // ---------- 2.11: settling up (FR-321–325, V78–V80) ----------

  /**
   * 2.11 (V78): the family of a person — this phone's, else the one another phone of the same master
   * profile is in (joined first), so one person's phones are always one side.
   */
  private partyFamily(uid: string): string | null {
    const own = this.familyOf(uid);
    if (own) return own;
    const fm = this.db.familyMembers ?? {};
    const best = this.personAccounts(uid)
      .filter((p) => fm[p])
      .sort((a, b) => fm[a].joinedAt - fm[b].joinedAt || (a < b ? -1 : 1))[0];
    return best ? fm[best].familyId : null;
  }

  /** 2.11 (V78): who pays and gets paid — a family, else one person (every phone of a master profile). */
  private partyOf(uid: string): string {
    const fid = this.partyFamily(uid);
    return fid ? `f:${fid}` : `p:${this.linkedMaster(uid) ?? uid}`;
  }

  /** Everyone on someone's side: their family's people with all their phones, else all their phones. */
  private partyPeople(uid: string): string[] {
    const fid = this.partyFamily(uid);
    return fid ? [...new Set(this.familyPeople(fid).flatMap((m) => this.personAccounts(m)))] : this.personAccounts(uid);
  }

  /** A side's names: a family's members, else the person's nickname. */
  private partyName(uid: string): string {
    const fid = this.partyFamily(uid);
    const names = (fid ? this.familyPeople(fid) : [uid]).map((m) => this.nick(m)).filter(Boolean);
    return [...new Set(names)].join(", ") || "Deleted user";
  }

  /**
   * 2.16 (PAY-11, FR-370): what may still be due has no start — every unpaid item still stored (the
   * retention keeps the unpaid ones). Before 2.16: the oldest week a report shows.
   */
  private dueFrom(): number {
    return -Infinity;
  }

  /** Both people still here, in one realm (V66), on different sides. */
  private apart(a: string | null, b: string | null): boolean {
    const live = (u: string | null): u is string => !!u && !!this.db.users[u] && !this.db.users[u].deleted;
    return live(a) && live(b) && this.sameRealm(a, b) && this.partyOf(a) !== this.partyOf(b);
  }

  /** A done appointment's cost and tip; 2.18 (FR-400): one that did not take place, nothing. */
  private apptAmount(a: ApptRow): number {
    if (a.status === "not_held") return 0;
    return round2((this.costOf(a)?.total ?? 0) + (a.tip ?? 0));
  }

  /**
   * 2.18 (FR-406, APT-9): where an appointment's 24 h windows (rating, kid rating, length, chat) count
   * from — its end, or the moment an accepted move put it in the past, whichever is later.
   */
  private windowFrom(a: ApptRow): number {
    return Math.max(a.endedAt ?? this.endOf(a), a.recordedAt ?? -Infinity);
  }

  /** What of it is still to pay: all of it, or what changed since a dobry Pancio (a later tip, a
   *  corrected time, a contract applied — below 0 when it went down). */
  private apptDue(a: ApptRow): number {
    return round2(this.apptAmount(a) - (a.settledAmount ?? 0));
  }

  private rideAmount(r: RideRow): number {
    return round2(r.fare + (r.tip ?? 0));
  }

  private rideDue(r: RideRow): number {
    return round2(this.rideAmount(r) - (r.settledAmount ?? 0));
  }

  /**
   * A done appointment still to pay (V78): something left to pay, between two sides. 2.18 (FR-400): one
   * that did not take place after a dobry Pancio settled it — what it settled is owed back.
   */
  private apptOwing(a: ApptRow): boolean {
    return (a.status === "done" || a.status === "not_held") && a.startsAt >= this.dueFrom() && this.apptDue(a) !== 0 && this.apart(a.clientId, a.providerId);
  }

  /** A completed ride still to pay (V78): fare and tip, nobody marked it paid or collected, something left. */
  private rideOwing(r: RideRow): boolean {
    return (
      r.status === "completed" && r.endedAt !== null && r.endedAt >= this.dueFrom() && !r.paid && !r.collected && this.rideDue(r) !== 0 &&
      this.apart(r.riderId, r.driverId)
    );
  }

  /**
   * 2.16 (FR-369, V111): an item's mark for the appointment's Payment card and the ride's receipt —
   * still to pay, or the day a dobry Pancio settled it; none otherwise (one side, nothing settled).
   */
  private payMark(item: ApptRow | RideRow): ItemPay | null {
    const owing = "riderId" in item ? this.rideOwing(item) : this.apptOwing(item);
    if (owing) return { due: true, settledAt: item.settledAt ?? null };
    return item.settledAt != null ? { due: false, settledAt: item.settledAt } : null;
  }

  /**
   * Everything still to pay between my side and another (`them`, a side key; null: every other side).
   * 2.16 (FR-366): `until` ("YYYY-MM-DD"): only what is dated up to the end of that day (local) —
   * appointments by their start, rides by their end, the weekly report's own rule.
   */
  private owingWith(uid: string, them: string | null, until: string | null = null): Owing[] {
    const me = this.partyOf(uid);
    const cut = until === null ? Infinity : localMidnight(addDays(until, 1), this.cfg.timezone);
    const out: Owing[] = [];
    const add = (debtor: string, creditor: string, item: Owing["item"], rides: boolean, amount: number, at: number) => {
      if (at >= cut) return;
      const d = this.partyOf(debtor);
      const c = this.partyOf(creditor);
      if (d !== me && c !== me) return;
      const side = d === me ? c : d;
      if (them === null || side === them) out.push({ other: d === me ? creditor : debtor, side, theyOwe: c === me, rides, amount, at, item });
    };
    for (const a of Object.values(this.db.appointments ?? {}))
      if (this.apptOwing(a)) add(a.clientId, a.providerId!, a, false, this.apptDue(a), a.startsAt);
    for (const r of Object.values(this.db.rides))
      if (this.rideOwing(r)) add(r.riderId, r.driverId!, r, true, this.rideDue(r), r.endedAt!);
    return out;
  }

  /**
   * The net as the To settle line sums it: per way, each to the cent (V104). 2.23 (FR-416, V152): ride
   * prices count 0 — dobry Pancio clears them, it never nets them against services.
   */
  private shownNet(items: Owing[]): number {
    const sum = (they: boolean) => round2(items.filter((i) => i.theyOwe === they && !i.rides).reduce((s, i) => s + i.amount, 0));
    return round2(sum(true) - sum(false));
  }

  /**
   * 2.11 (FR-321): one line per other side — who, both ways, the net, since when, my last reminder.
   * 2.16 (FR-365): with `from`/`to` (ms) only the items dated in between (a week's lines).
   */
  private dueLines(uid: string, from = -Infinity, to = Infinity): DueLine[] {
    const me = this.partyOf(uid);
    const groups = new Map<string, Owing[]>();
    for (const it of this.owingWith(uid, null)) if (it.at >= from && it.at < to) groups.set(it.side, [...(groups.get(it.side) ?? []), it]);
    const lines: DueLine[] = [];
    const reach = (u: string) => this.isMember(u) && this.sameRealm(uid, u) && !this.db.users[u]?.deleted;
    for (const [side, items] of groups) {
      const rep = this.sideRep(uid, items);
      if (!rep) continue;
      const sum = (they: boolean, rides: boolean) => round2(items.filter((i) => i.theyOwe === they && i.rides === rides).reduce((s, i) => s + i.amount, 0));
      const theyOwe = { services: sum(true, false), rides: sum(true, true) };
      const weOwe = { services: sum(false, false), rides: sum(false, true) };
      const reminded = (this.db.settlements ?? []).filter((s) => s.kind === "remind" && s.fromParty === me && s.toParty === side).map((s) => s.createdAt);
      lines.push({
        party: this.publicIdOf(rep) ?? "",
        who: this.partyName(rep),
        theyOwe,
        weOwe,
        // 2.23 (FR-416): services only — the rides are listed, a dobry Pancio clears them
        net: round2(theyOwe.services - weOwe.services),
        count: items.length,
        since: Math.min(...items.map((i) => i.at)),
        remindedAt: reminded.length ? Math.max(...reminded) : null,
        // review of 2.16 (FR-371): every public id of that side a reminder reaches
        members: [...new Set(this.partyPeople(rep).filter(reach).map((u) => this.publicIdOf(u)).filter((p): p is string => !!p))].sort()
      });
    }
    return lines.sort((x, y) => x.since - y.since || (x.party < y.party ? -1 : 1));
  }

  /**
   * The newest one's other person stands for that side — someone a reminder and dobry Pancio reach
   * (a member in my realm): else another of that side; none, no line.
   */
  private sideRep(uid: string, items: Owing[]): string | undefined {
    const newest = items.reduce((x, y) => (y.at > x.at ? y : x));
    const reach = (u: string) => this.isMember(u) && this.sameRealm(uid, u) && !this.db.users[u]?.deleted;
    const byAge = [...items].sort((x, y) => y.at - x.at);
    return byAge.find((i) => reach(i.other))?.other ?? this.partyPeople(newest.other).filter(reach).sort()[0];
  }

  /** The other side, from a public id there: a member of my realm on another side (not_found / forbidden). */
  private otherParty(uid: string, party: string): string {
    const other = this.userByPublicId(party);
    if (!other || !this.sameRealm(uid, other)) throw new ServerError("not_found");
    if (this.partyOf(other) === this.partyOf(uid)) throw new ServerError("forbidden");
    return other;
  }

  /** 2.16 (FR-366): a cut-off day — absent / null = everything; else a real "YYYY-MM-DD" (bad_input). */
  private untilOf(until: string | null | undefined): string | null {
    if (until === undefined || until === null) return null;
    if (typeof until !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(until)) || new Date(`${until}T00:00:00Z`).toISOString().slice(0, 10) !== until)
      throw new ServerError("bad_input");
    return until;
  }

  private newSettlement(kind: SettlementRow["kind"], uid: string, other: string, amount: number, itemCount: number): SettlementRow {
    const s: SettlementRow = {
      id: this.nextId("s"),
      kind,
      byUser: uid,
      withUser: other,
      fromParty: this.partyOf(uid),
      toParty: this.partyOf(other),
      amount,
      itemCount,
      createdAt: this.now,
      comment: null,
      commentBy: null,
      commentAt: null
    };
    (this.db.settlements ??= []).push(s);
    return s;
  }

  /**
   * 2.11 (FR-322, V79): ask the other side to pay what they owe us, net — once per 12 hours.
   * 2.16 (FR-368): with `until` only the period up to that day, which the reminder names.
   */
  remindPayment(uid: string, party: string, until?: string | null): { net: number } {
    this.requireUser(uid);
    const cut = this.untilOf(until);
    this.sweep();
    const other = this.otherParty(uid, party);
    const me = this.partyOf(uid);
    const them = this.partyOf(other);
    const items = this.owingWith(uid, them, cut);
    const net = this.shownNet(items);
    if (net <= 0) throw new ServerError("illegal_transition");
    if ((this.db.settlements ?? []).some((s) => s.kind === "remind" && s.fromParty === me && s.toParty === them && this.now < s.createdAt + REMIND_MS))
      throw new ServerError("rate_limited");
    const s = this.newSettlement("remind", uid, other, net, items.length);
    const since = localDate(Math.min(...items.map((i) => i.at)), this.cfg.timezone);
    if (cut !== null) Object.assign(s, { periodFrom: since, periodTo: cut });
    const params: PushParams = { sender: this.nick(uid), total: net, currency: this.cfg.tariff.currency, since, party: this.publicIdOf(uid) ?? "" };
    if (cut !== null) Object.assign(params, { periodFrom: since, periodTo: cut });
    for (const m of this.partyPeople(other)) this.pushPlain(m, "pay_remind", params);
    for (const m of this.partyPeople(uid)) this.effects.notify.add(m);
    return { net };
  }

  /**
   * 2.11 (FR-323, V79): dobry Pancio — everything still to pay between my side and theirs, both ways,
   * is paid now. Either side may press it; the other side hears it.
   * 2.16 (FR-366, V107–V109): `until` ("YYYY-MM-DD", feature settlePeriod) settles only what is dated
   * up to the end of that day; the balance after is the total minus that period's net, and "received /
   * paid / even" is the period's. The settlement records its period, both ways and one row per item.
   */
  settleUp(uid: string, party: string, expect?: { net: number; count: number } | null, until?: string | null): SettleResult {
    this.requireUser(uid);
    // 2.15 (FR-361, V104, PAY-2): no expect (undefined or null) is the one-argument siosia_settle_up —
    // everything is settled unchecked. An expect with a missing, non-finite net or a non-integer count
    // is bad_input, checked first, before anything else (as the three-argument SQL function does).
    if (expect != null && (typeof expect.net !== "number" || !Number.isFinite(expect.net) || typeof expect.count !== "number" || !Number.isInteger(expect.count)))
      throw new ServerError("bad_input");
    const cut = this.untilOf(until);
    this.sweep();
    const other = this.otherParty(uid, party);
    const them = this.partyOf(other);
    const items = this.owingWith(uid, them, cut);
    if (!items.length) throw new ServerError("illegal_transition");
    // What the dialog showed — the net (summed as the To settle line sums it) and the count — or
    // nothing is settled: "changed", the client reloads and asks again. Cents are compared as SQL's
    // round(x, 2) compares them: half a cent rounds away from zero, on the number's decimal digits.
    if (expect != null && (cents(this.shownNet(items)) !== cents(expect.net) || items.length !== expect.count)) throw new ServerError("changed");
    const tz = this.cfg.timezone;
    const net = this.shownNet(items);
    const s = this.newSettlement("settle", uid, other, net, items.length);
    s.periodFrom = localDate(Math.min(...items.map((i) => i.at)), tz);
    s.periodTo = cut;
    s.amountIn = round2(items.filter((i) => i.theyOwe && !i.rides).reduce((x, i) => x + i.amount, 0));
    s.amountOut = round2(items.filter((i) => !i.theyOwe && !i.rides).reduce((x, i) => x + i.amount, 0));
    const rows = (this.db.settlementItems ??= []);
    for (const { item, amount, theyOwe } of items) {
      // The amount settled now, signed as the settlement's (above 0: the other side owed the presser's);
      // 2.23 (FR-416): a ride's price is cleared — its row 0, the ride no longer owing
      const ride = "riderId" in item;
      rows.push({ settlementId: s.id, appointmentId: ride ? null : item.id, rideId: ride ? item.id : null, amount: ride ? 0 : theyOwe ? amount : -amount });
      item.settledAt = this.now;
      item.settlementId = s.id;
      if ("riderId" in item) {
        item.settledAmount = this.rideAmount(item);
        this.notifyRide(item);
      } else {
        item.settledAmount = this.apptAmount(item);
        this.notifyAppt(item);
      }
    }
    // What stays open between the two sides after this period (above 0: they still owe us)
    const left = this.owingWith(uid, them);
    const rest = this.shownNet(left);
    const status = net > 0 ? "received" : net < 0 ? "paid" : "even";
    const monday = localMidnight(weekOf(this.now, tz), tz);
    const params: PushParams = {
      sender: this.nick(uid),
      total: Math.abs(net),
      currency: this.cfg.tariff.currency,
      count: items.length,
      status,
      party: this.publicIdOf(uid) ?? "",
      periodFrom: s.periodFrom,
      periodTo: cut ?? localDate(this.now, tz)
    };
    if (left.length) Object.assign(params, { rest: Math.abs(rest), restCount: left.length, restWeek: left.every((i) => i.at >= monday) });
    for (const m of this.partyPeople(other)) this.pushPlain(m, "pay_settled", params);
    for (const m of this.partyPeople(uid)) this.effects.notify.add(m);
    // The one- and three-argument calls (no `until` at all) answer as before 2.16: the count and the net.
    if (until === undefined) return { count: items.length, net };
    return { count: items.length, net, from: s.periodFrom, to: cut, rest, restCount: left.length };
  }

  /**
   * 2.16 (FR-367): the ledger with one other side (a public id there) — every item still to pay,
   * oldest first: its date, kind, service, amount due, tip, which way, its week (Monday, local) and
   * whether it is what changed after an earlier dobry Pancio.
   */
  dueItems(uid: string, party: string): DueItem[] {
    this.requireUser(uid);
    this.sweep();
    const other = this.otherParty(uid, party);
    const tz = this.cfg.timezone;
    return this.owingWith(uid, this.partyOf(other))
      .map(({ item, amount, theyOwe, at, rides }): DueItem => ({
        kind: rides ? "ride" : "appointment",
        id: item.id,
        at,
        serviceId: rides ? null : (item as ApptRow).serviceId,
        amount,
        // 2.18 (FR-400): a tip on one that did not take place is not owed either
        tip: !rides && (item as ApptRow).status === "not_held" ? 0 : (item.tip ?? 0),
        direction: theyOwe ? "in" : "out",
        week: weekOf(at, tz),
        changed: item.settlementId != null
      }))
      .sort((x, y) => x.at - y.at || (x.id < y.id ? -1 : 1));
  }

  /** 2.11 (FR-324, V80): the side that got a dobry Pancio answers it — once, 1–280 characters, 30 days. */
  commentSettlement(uid: string, id: string, text: string): SettlementView {
    this.requireUser(uid);
    this.sweep();
    const s = (this.db.settlements ?? []).find((x) => x.id === id && x.kind === "settle" && x.toParty === this.partyOf(uid) && x.fromParty !== x.toParty);
    if (!s) throw new ServerError("not_found");
    if (s.comment !== null) throw new ServerError("illegal_transition");
    if (this.now >= s.createdAt + COMMENT_MS) throw new ServerError("window_closed");
    const clean = trimWs(String(text ?? ""));
    if (!clean || clean.length > COMMENT_MAX) throw new ServerError("bad_input");
    s.comment = clean;
    s.commentBy = uid;
    s.commentAt = this.now;
    // The side that pressed it, as it was then (not where its presser is now).
    for (const u of Object.values(this.db.users))
      if (!u.deleted && this.partyOf(u.id) === s.fromParty) this.pushPlain(u.id, "pay_comment", { sender: this.nick(uid), text: clean });
    for (const m of this.partyPeople(uid)) this.effects.notify.add(m);
    return this.settlementView(s, uid);
  }

  private settlementView(s: SettlementRow, uid: string): SettlementView {
    const mine = s.fromParty === this.partyOf(uid);
    const signed = mine ? s.amount : -s.amount;
    // 2.16 (FR-371): what it covered — each item as the viewer's side sees it, oldest first
    const items = (this.db.settlementItems ?? [])
      .filter((x) => x.settlementId === s.id)
      .map((x): SettledItem => {
        const a = x.appointmentId ? this.db.appointments?.[x.appointmentId] : undefined;
        const r = x.rideId ? this.db.rides[x.rideId] : undefined;
        const v = mine ? x.amount : -x.amount;
        return {
          kind: x.rideId ? "ride" : "appointment",
          id: (x.rideId ?? x.appointmentId)!,
          at: a ? a.startsAt : (r?.endedAt ?? null),
          serviceId: a ? a.serviceId : null,
          amount: Math.abs(v),
          direction: v >= 0 ? "in" : "out"
        };
      })
      .sort((x, y) => (x.at ?? 0) - (y.at ?? 0) || (x.id < y.id ? -1 : 1));
    return {
      id: s.id,
      at: s.createdAt,
      by: this.nick(s.byUser) || "Deleted user",
      mine,
      who: this.partyName(mine ? s.withUser : s.byUser),
      direction: signed > 0 ? "in" : signed < 0 ? "out" : "even",
      amount: Math.abs(s.amount),
      count: s.itemCount,
      comment: s.comment !== null ? { text: s.comment, by: this.nick(s.commentBy) || "Deleted user", at: s.commentAt ?? s.createdAt } : null,
      canComment: !mine && s.comment === null && this.now < s.createdAt + COMMENT_MS,
      periodFrom: s.periodFrom ?? null,
      periodTo: s.periodTo ?? null,
      items
    };
  }

  /**
   * My side's dobry Pancios of the last 90 days, newest first. Review of 2.16 (PAY-8): not one
   * between two sides that are one side now (someone joined the family they settled with, an account
   * merge) — a settlement of the family with itself is history nobody is shown or answers.
   */
  private settlementViews(uid: string): SettlementView[] {
    const me = this.partyOf(uid);
    return (this.db.settlements ?? [])
      .filter((s) => s.kind === "settle" && s.fromParty !== s.toParty && (s.fromParty === me || s.toParty === me) && s.createdAt >= this.now - SETTLE_LIST_MS)
      .sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1))
      .slice(0, SETTLE_LIST)
      .map((s) => this.settlementView(s, uid));
  }

  /** Monday from 08:00: last week's report to everyone who had anything in it, once (V65). */
  private sweepReports(): void {
    const tz = this.cfg.timezone;
    const monday = weekOf(this.now, tz);
    // A new database starts its reports next Monday, none for the weeks before (as the migration does).
    if (this.db.reportWeek == null) {
      this.db.reportWeek = monday;
      return;
    }
    if (this.db.reportWeek === monday || this.now < localMidnight(monday, tz) + REPORT_HOUR * 3600_000) return;
    this.db.reportWeek = monday;
    const last = addDays(monday, -7);
    for (const m of this.members(null)) {
      try {
        const r = this.weekReport([m], last);
        if (!r.spent.services.length && !r.spent.rides.count && !r.earned.services.length && !r.earned.rides.count) continue;
        this.pushPlain(m, "weekly_report", { spent: r.spent.total, earned: r.earned.total, currency: r.currency, week: last });
      } catch {
        // one person's report never stops the others' (V30)
      }
    }
  }

  // ---------- internals ----------

  private activeRideOf(uid: string): RideRow | null {
    return Object.values(this.db.rides).find((r) => isActive(r.status) && (r.riderId === uid || r.driverId === uid)) ?? null;
  }

  /** Any driver action proves the session is alive (not only heartbeats). */
  private touchDriver(uid: string): void {
    const d = this.db.drivers[uid];
    if (d?.online) d.lastSeen = this.now;
  }

  private activeDriverRideOf(uid: string): RideRow | null {
    return Object.values(this.db.rides).find((r) => r.driverId === uid && (r.status === "accepted" || r.status === "arrived" || r.status === "in_progress")) ?? null;
  }

  /** Explicitly offline (not the silent-app sweep): standby ends too. */
  private goOffline(uid: string): void {
    const d = this.db.drivers[uid];
    if (d) {
      d.online = false;
      d.standbyUntil = null;
      d.standbyRide = null;
    }
    for (const o of Object.values(this.db.offers))
      if (o.driverId === uid && (o.status === "offered" || o.status === "queued")) this.closeOffer(o, "withdrawn");
  }

  private pullOffers(uid: string, pos: LatLng): void {
    const open = Object.values(this.db.rides)
      .filter((r) => r.status === "requested" && r.riderId !== uid && !r.excluded.includes(uid) && this.sameRealm(uid, r.riderId))
      .sort((a, b) => a.requestedAt - b.requestedAt);
    for (const r of open) {
      // A card withdrawn for driver-side reasons (went offline, went silent, won another ride) is
      // offered again once the driver is eligible (§6 rule 4). A card the driver let lapse comes back
      // after the retry window (requests stay open long); a Decline holds until clearDecisions.
      const existing = Object.values(this.db.offers).find((o) => o.rideId === r.id && o.driverId === uid && o.round === r.round);
      if (existing && !this.reofferable(existing)) continue;
      const dist = haversineKm(pos, r.pickup);
      if (dist > this.cfg.dispatchRadiusKm) continue;
      const holding = Object.values(this.db.offers).some((o) => o.driverId === uid && o.status === "offered");
      if (existing) {
        existing.status = holding ? "queued" : "offered";
        existing.createdAt = this.now;
        existing.offeredAt = holding ? null : this.now;
        existing.decidedAt = null;
        existing.driverDistanceKm = round1(dist);
        this.effects.notify.add(uid);
        continue;
      }
      const o: OfferRow = {
        id: this.nextId("o"),
        rideId: r.id,
        driverId: uid,
        round: r.round,
        status: holding ? "queued" : "offered",
        createdAt: this.now,
        offeredAt: holding ? null : this.now,
        decidedAt: null,
        driverDistanceKm: round1(dist)
      };
      this.db.offers[o.id] = o;
      r.notifiedCount++;
      this.effects.notify.add(uid);
      this.effects.notify.add(r.riderId);
    }
  }

  /** Declined / lapsed cards on still-open requests become offerable again (same round). */
  private clearDecisions(uid: string): void {
    for (const o of Object.values(this.db.offers)) {
      if (o.driverId !== uid || (o.status !== "declined" && o.status !== "timed_out")) continue;
      const r = this.db.rides[o.rideId];
      if (r && r.status === "requested" && r.round === o.round) {
        o.status = "withdrawn";
        o.decidedAt = this.now;
      }
    }
  }

  /** Open requests this driver could be offered, within the dispatch radius of `pos`. */
  private countNearby(uid: string, pos: LatLng): number {
    return Object.values(this.db.rides).filter(
      (r) => r.status === "requested" && r.riderId !== uid && !r.excluded.includes(uid) && this.sameRealm(uid, r.riderId) && haversineKm(pos, r.pickup) <= this.cfg.dispatchRadiusKm
    ).length;
  }

  private reofferable(o: OfferRow): boolean {
    if (o.status === "withdrawn") return true;
    const retryS = this.cfg.timers.retryS;
    return o.status === "timed_out" && retryS > 0 && o.decidedAt !== null && this.now >= o.decidedAt + retryS * 1000;
  }

  /** Close an offer and, if the driver now holds no card, promote their oldest queued one. */
  private closeOffer(o: OfferRow, status: OfferStatus): void {
    const wasOffered = o.status === "offered";
    o.status = status;
    o.decidedAt = this.now;
    this.effects.notify.add(o.driverId);
    if (wasOffered) this.promote(o.driverId);
  }

  private requestedAtOf(o: OfferRow): number {
    return this.db.rides[o.rideId]?.requestedAt ?? 0;
  }

  private promote(driverId: string): void {
    if (Object.values(this.db.offers).some((o) => o.driverId === driverId && o.status === "offered")) return;
    const queued = Object.values(this.db.offers)
      .filter((o) => o.driverId === driverId && o.status === "queued")
      // Cards (re)activated in one call share createdAt; SQL orders them by request time then.
      .sort((a, b) => a.createdAt - b.createdAt || this.requestedAtOf(a) - this.requestedAtOf(b));
    for (const q of queued) {
      const r = this.db.rides[q.rideId];
      if (r && r.status === "requested" && r.round === q.round) {
        q.status = "offered";
        q.offeredAt = this.now;
        this.effects.notify.add(driverId);
        return;
      }
      q.status = "withdrawn";
      q.decidedAt = this.now;
    }
  }

  private withdrawRideOffers(rideId: string): void {
    for (const o of Object.values(this.db.offers))
      if (o.rideId === rideId && (o.status === "offered" || o.status === "queued")) this.closeOffer(o, "withdrawn");
  }

  private endRide(r: RideRow, status: "cancelled" | "expired", by: CancelledBy, reason: string | null): void {
    const before = this.rideState(r);
    r.status = status;
    r.endedAt = this.now;
    r.cancelledBy = by;
    r.cancelReason = reason;
    this.withdrawRideOffers(r.id);
    this.notifyRide(r);
    this.rideNews(before, r);
  }

  /** What rideNews compares: the ride before a change. */
  private rideState(r: RideRow): RideBefore {
    return { status: r.status, driverId: r.driverId, round: r.round };
  }

  /**
   * 2.18 (FR-394, FR-395, RIDE-1, RIDE-2, V132): what happened to a ride, told to the people it affects
   * (a push and a bell entry). Twin of siosia_ride_news — see there for the rules. Called after the change.
   */
  private rideNews(o: RideBefore, n: RideRow): void {
    const live = o.status === "requested" || o.status === "accepted" || o.status === "arrived" || o.status === "in_progress";
    const appt = !!n.appointmentId;
    const p: PushParams = { pickup: n.pickup.label, dropoff: n.dropoff.label, rider: this.nick(n.riderId), driver: this.nick(o.driverId ?? n.driverId) };
    const to = (uid: string | null, kind: PushKind, extra: PushParams) => {
      if (uid) this.pushTo(uid, kind, n, { ...p, ...extra });
    };
    const reason = n.cancelReason ?? undefined;
    // RIDE-5 (V137): standby this ride switched on ends when it ends unfinished or loses that driver.
    if (o.driverId && (n.status === "cancelled" || n.status === "expired" || n.driverId !== o.driverId)) {
      const d = this.db.drivers[o.driverId];
      // The ride also put the driver online (the booking start): that ends too, or a heartbeat of an
      // app still open would turn standby back on as the driver's own.
      if (d && d.standbyRide === n.id) this.goOffline(o.driverId);
    }
    if (n.status === "cancelled" && o.status !== "cancelled" && live) {
      if (n.cancelledBy === "rider") to(o.driverId, "ride_cancelled", { by: "rider", reason });
      else if (n.cancelledBy === "driver") {
        // an appointment's passenger hears appt_ride_failed instead (attachedChanged)
        if (!appt) to(n.riderId, "ride_cancelled", { by: "driver", reason });
      }
      else if (!["appointment_cancelled", "appointment_changed", "user_gone"].includes(n.cancelReason ?? "")) {
        if (!appt) to(n.riderId, "ride_cancelled", { by: "system", reason });
        to(o.driverId, "ride_cancelled", { by: "system", reason });
      }
    } else if (n.status === "expired" && (o.status === "requested" || o.status === "scheduled")) {
      if (!appt) to(n.riderId, "ride_expired", { by: "system", ...(o.status === "scheduled" ? { reason: "busy" } : {}) });
      to(o.driverId, "ride_cancelled", { by: "system", reason: "expired" });
    } else if (n.status === "requested" && (o.status === "accepted" || o.status === "arrived") && n.round > o.round) {
      to(n.riderId, "ride_searching", { reason: n.cancelReason === "driver_lost" ? "driver_lost" : "driver" });
      if (n.cancelReason === "driver_lost") to(o.driverId, "ride_taken_away", { reason: "driver_lost" });
    } else if (n.status === "requested" && o.status === "scheduled" && o.driverId && !n.driverId) {
      to(o.driverId, "ride_taken_away", { reason: "busy" });
    } else if (
      n.status === "completed" &&
      o.status === "in_progress" &&
      (n.cancelledBy === "rider" || n.cancelledBy === "system") &&
      (n.endedAt ?? this.now) > this.now - 24 * 3600_000 // a backlog ended long ago: quietly
    ) {
      // the driver's words name their own phone (reason driver_silent); the rider's name the driver's
      to(n.driverId, "ride_ended", { by: n.cancelledBy, ...(n.cancelledBy === "system" ? { reason: "driver_silent" } : {}) });
      if (n.cancelledBy === "system") to(n.riderId, "ride_ended", { by: "system" });
    }
  }

  /** accepted/arrived → requested without this driver; expiry restarts; fare unchanged (FR-051). */
  private redispatch(r: RideRow, reason: string): void {
    const driverId = r.driverId;
    const before = this.rideState(r);
    this.effects.notify.add(r.riderId);
    if (driverId) {
      this.effects.notify.add(driverId);
      if (!r.excluded.includes(driverId)) r.excluded.push(driverId);
    }
    r.status = "requested";
    r.driverId = null;
    r.acceptedAt = null;
    r.departedAt = null; // the next driver sets off afresh
    r.arrivedAt = null;
    r.round++;
    r.redispatchCount++;
    r.dispatchStartedAt = this.now;
    r.notifiedCount = 0;
    r.cancelReason = reason;
    this.effects.pingDrivers = true;
    this.pushStandby(r);
    this.attachedChanged(r);
    this.rideNews(before, r);
  }

  private notifyRide(r: RideRow): void {
    this.effects.notify.add(r.riderId);
    if (r.driverId) this.effects.notify.add(r.driverId);
    this.attachedChanged(r);
  }

  private pendingReceipt(uid: string): RideView | null {
    const rated = new Set(this.db.ratings.filter((x) => x.fromUser === uid).map((x) => x.rideId));
    const r = Object.values(this.db.rides)
      .filter(
        (x) =>
          x.status === "completed" &&
          (x.riderId === uid || x.driverId === uid) &&
          x.endedAt !== null &&
          this.now - x.endedAt < SERVER.pendingReceiptS * 1000 &&
          !rated.has(x.id)
      )
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
    return r ? this.rideView(r, uid) : null;
  }

  private rating(uid: string): RatingSummary {
    const stars = this.db.ratings
      .filter((x) => x.toUser === uid)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((x) => x.stars);
    return summarizeRatings(stars);
  }

  /**
   * A person as others see them (siosia_party): 2.1 adds the paint of their car (null when none);
   * 2.3 their photo, but only for a viewer allowed to see them — the other party of their ride or
   * appointment, a catalog viewer, a chat partner (FR-212). Null otherwise, as without a photo.
   */
  private party(uid: string, showPhoto: boolean): PublicParty {
    const u = this.db.users[uid];
    return {
      nickname: u ? u.nickname : "Deleted user",
      rating: this.rating(uid),
      icon: this.masterOf(uid)?.icon ?? null,
      paint: this.db.vehicles[uid]?.paint ?? null,
      photo: showPhoto && u && !u.deleted ? this.signedUrl(u.photoPath) : null
    };
  }

  /** FR-044: the vehicle/plate is visible to the rider only once a driver is assigned. */
  private rideView(r: RideRow, viewer: string): RideView {
    const role = r.riderId === viewer ? "rider" : "driver";
    const mine = this.db.ratings.find((x) => x.rideId === r.id && x.fromUser === viewer);
    // Photos for the two parties only — a driver browsing open bookings is not one yet (FR-212).
    const isParty = r.riderId === viewer || r.driverId === viewer;
    return {
      id: r.id,
      status: r.status,
      role,
      pickup: { ...r.pickup },
      dropoff: { ...r.dropoff },
      estKm: r.estKm,
      estMin: r.estMin,
      fare: r.fare,
      currency: r.currency,
      fareIsEstimate: r.fareIsEstimate,
      actualKm: r.actualKm,
      actualMin: r.actualMin,
      requestedAt: r.requestedAt,
      dispatchStartedAt: r.dispatchStartedAt,
      acceptedAt: r.acceptedAt,
      departedAt: r.departedAt ?? null,
      arrivedAt: r.arrivedAt,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      cancelledBy: r.cancelledBy,
      cancelReason: r.cancelReason,
      paid: r.paid,
      collected: r.collected,
      notifiedCount: r.notifiedCount,
      redispatchCount: r.redispatchCount,
      round: r.round,
      expiresAt: this.expiresAt(r),
      scheduledFor: r.scheduledFor ?? null,
      rider: this.party(r.riderId, isParty),
      driver: r.driverId ? { ...this.party(r.driverId, isParty), vehicle: this.vehicleOf(r.driverId) } : null,
      // 2.3: the room opens with a driver (FR-220); nothing for anyone but the two parties.
      unread: r.driverId && isParty ? this.unreadIn(`ride:${r.id}`, viewer) : 0,
      myRating: mine ? mine.stars : null,
      // 2.9 (FR-315): the tip, for the two parties.
      tip: isParty ? r.tip ?? null : null,
      // 2.16 (FR-369, FR-372): when it was marked paid (the rider's undo) and its mark — the two parties
      ...(isParty && r.paid && r.paidAt != null ? { paidAt: r.paidAt } : {}),
      // Review of 2.16 (FR-372): "paid" was taken back once already — no second undo
      ...(isParty && r.unpaidAt != null ? { paidUndone: true } : {}),
      ...(isParty && r.status === "completed" && this.payMark(r) ? { pay: this.payMark(r) } : {}),
      // The appointment and leg are the rider's business only (FR-114).
      appointmentId: role === "rider" ? r.appointmentId ?? null : null,
      leg: role === "rider" ? r.leg ?? null : null,
      ...this.timeAskView(r, viewer),
      ...this.lateView(r, viewer),
      ...this.apptStartView(r, viewer),
      calendar: { google: null, ics: null }
    };
  }

  /** 2.26 (FR-423, V160): the start of the confirmed appointment a ride there goes to — its rider's only. */
  private apptStartView(r: RideRow, viewer: string): { apptStartsAt?: number } {
    const a = r.riderId === viewer && r.leg === "there" && r.appointmentId ? this.db.appointments?.[r.appointmentId] : undefined;
    return a && a.status === "accepted" ? { apptStartsAt: a.startsAt } : {};
  }

  private offerView(o: OfferRow): OfferView {
    const r = this.db.rides[o.rideId];
    return {
      id: o.id,
      rideId: o.rideId,
      status: o.status,
      offeredAt: o.offeredAt ?? o.createdAt,
      driverDistanceKm: o.driverDistanceKm,
      pickup: { ...r.pickup },
      dropoff: { ...r.dropoff },
      estKm: r.estKm,
      estMin: r.estMin,
      fare: r.fare,
      currency: r.currency,
      fareIsEstimate: r.fareIsEstimate,
      // 2.25 (V158): a booking offered again (perhaps retimed) says when
      scheduledFor: r.scheduledFor ?? null,
      // The offer card shows who asks, not their photo: the driver is no party yet (FR-212).
      rider: this.party(r.riderId, false)
    };
  }

  private nextId(prefix: string): string {
    this.db.seq++;
    const rand = Math.random().toString(36).slice(2, 8);
    return `${prefix}${this.db.seq.toString(36)}${rand}`;
  }
}

const round1 = (x: number) => Math.round(x * 10) / 10;
/** A template's estimates as stored (twin of round(…, 3) in siosia_set_ride_template). */
const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** The longest ride estimate accepted, in minutes (twin of the 1440 in siosia_book_for). */
const MAX_EST_MIN = 1440;
/** 2.14 (V92): a ride within 150 m of the old place follows the new one. */
const CHANGE_FOLLOW_KM = 0.15;
/** 2.14.1 (FR-342, V96): a move reaches 30 days back, and a done appointment can be moved until 30 days after its end. */
const CHANGE_PAST_MS = 30 * 86_400_000;
/** 2.14.1 (FR-344): a move into the past lapses 7 days after it was proposed. */
const CHANGE_PAST_LAPSE_MS = 7 * 86_400_000;

/** How an attached ride stands for its appointment (§7 rule 7); null = not shown (twin of siosia_ride_summary). */
export function rideSummary(r: Pick<RideRow, "status" | "driverId" | "cancelledBy" | "cancelReason">): AttachedStatus | null {
  // 2.14 (V92): a ride an accepted change cancelled (too soon to move) goes like a cancelled appointment's.
  if (r.status === "cancelled" && (r.cancelledBy === "rider" || r.cancelReason === "appointment_cancelled" || r.cancelReason === "appointment_changed")) return null;
  if ((r.status === "scheduled" && !r.driverId) || r.status === "requested") return "pending";
  if (r.status === "scheduled" || r.status === "accepted" || r.status === "arrived" || r.status === "in_progress") return "confirmed";
  if (r.status === "completed") return "done";
  return "failed";
}

const ratingKey = (g: RatingRow) => (g.rideId ? `r:${g.rideId}` : `a:${g.appointmentId}`);

/** 2.8: an invite link's token — 24 URL-safe random characters (twin of siosia_create_member_invite). */
function randomToken(): string {
  return randomPublicId() + randomPublicId();
}

/** 12 URL-safe random characters (twin of the SQL default for profiles.public_id). */
function randomPublicId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes = new Uint8Array(12);
  if (typeof crypto !== "undefined" && "getRandomValues" in crypto) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 12; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => alphabet[b & 63]).join("");
}

/**
 * A place as stored: just {lat, lng, label}, the label trimmed and cut to 120 (twin of
 * siosia_clean_place and the rides' labels). Any non-blank label is valid; a geocoded one can be long.
 */
function cleanPlace(p: Place): Place {
  return { lat: p.lat, lng: p.lng, label: String(p.label ?? "").trim().slice(0, 120) };
}

const samePlace = (a: Place, b: Place) => a.lat === b.lat && a.lng === b.lng && a.label === b.label;
/** 2.14: two places (or none) are the same — coordinates and label (twin of the jsonb equality). */
const samePlaceOrNull = (a: Place | null, b: Place | null) => (a === null || b === null ? a === b : samePlace(a, b));

/** Two stored templates are the same (twin of the jsonb equality in siosia_set_ride_template). */
function sameTemplate(a: StoredTemplate, b: StoredTemplate): boolean {
  return (
    a.passenger === b.passenger &&
    a.leg === b.leg &&
    samePlace(a.pickup, b.pickup) &&
    samePlace(a.dropoff, b.dropoff) &&
    a.offsetMin === b.offsetMin &&
    a.estKm === b.estKm &&
    a.estMin === b.estMin &&
    a.fareIsEstimate === b.fareIsEstimate
  );
}
