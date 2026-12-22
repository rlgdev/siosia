// Backend abstraction (spec D-02): every data and realtime access goes through this interface so the
// in-browser mock (FR-070) and the real Supabase backend are interchangeable.
//
// Realtime topics (both backends):
//   user:<uid>  "changed"  — server → that user: something about my rides/offers changed; refetch.
//   drivers     "ping"     — server → online drivers: a request opened; send a heartbeat now.
//   drivers     presence   — online drivers' coarse position (~100 m) for the nearby-cars view.
//   ride:<id>:<round> broadcast — driver_pos / rider_pos / sharing_stop between the two parties.
//   ride:<id>:<round> presence  — whether the other party is connected. A new round (re-dispatch)
//                                 means a new topic, so a removed driver hears nothing more.
// Live positions only ever travel over realtime and are never stored (FR-043).

import type { PushKind, PushParams } from "../../supabase/functions/_shared/push-text";
import type {
  AppointmentView,
  BookingInput,
  CatalogItem,
  ChangeInput,
  ChatMessage,
  ChatRoom,
  ChatThread,
  ChatEntry,
  Conversation,
  EventRoom,
  ContractInput,
  ContractView,
  ContractPreview,
  FamilyPreview,
  FamilyView,
  Kid,
  KidInput,
  SessionFeed,
  SessionUpdate,
  UpdateInput,
  WeeklyReport,
  SettlementView,
  DueItem,
  SettleResult,
  DeploymentConfig,
  HistoryItem,
  HistoryPage,
  Leg,
  Place,
  Planned,
  RideTemplateInput,
  ServiceRequestInput,
  DriverPos,
  DriverPresence,
  Earnings,
  Lang,
  LatLng,
  MyState,
  OpenBooking,
  Profile,
  PublicProvider,
  RideRequestInput,
  RideView,
  RiderPos,
  Role,
  SharingStop,
  Vehicle,
  NotificationItem,
  WhoAmI
} from "../core/types";

export type BackendKind = "mock" | "supabase";

/** A notification event for this user (demo backend; Supabase sends real Web Push instead). */
export interface PushMessage {
  kind: PushKind;
  rideId: string | null;
  /** 2.0: appointment notifications (tag source). */
  appointmentId?: string | null;
  params: PushParams;
}
export type Unsub = () => void;

export interface RideChannelHandlers {
  onDriverPos?: (p: DriverPos) => void;
  onRiderPos?: (p: RiderPos) => void;
  onSharingStop?: (p: SharingStop) => void;
  /** The other party connected (true) or disconnected (false). */
  onPeer?: (present: boolean) => void;
}

export interface RideChannel {
  sendDriverPos(p: DriverPos): void;
  sendRiderPos(p: RiderPos): void;
  sendSharingStop(p: SharingStop): void;
  close(): void;
}

export interface DriverPresenceHandle {
  /** The backend sets `id` to this handle's random presence key. */
  track(p: Omit<DriverPresence, "id">): void;
  untrack(): void;
  close(): void;
}

export interface AccountInfo {
  isAnonymous: boolean;
  email: string | null;
  providers: string[];
}

export type OfferDecision = "accept" | "decline" | "timeout";

export interface Backend {
  readonly kind: BackendKind;
  /** Whether this deployment requires an invite code (FR-007). */
  readonly needsInvite: boolean;

  /**
   * Ensures a session (anonymous on first launch, FR-002) and returns its user id. 2.12 (V81):
   * with `anonymousOk: false` (the deployment asks for accounts) no anonymous session is made — no
   * session gives uid null; `sessionLost` = this browser held a session that is gone (signed out,
   * expired): the sign-in screen says so.
   */
  start(opts?: { anonymousOk?: boolean }): Promise<{ uid: string | null; sessionLost: boolean }>;
  /** Throws when the backend cannot be reached within 5 s (D-04). */
  ping(): Promise<void>;
  getConfig(): Promise<DeploymentConfig>;

  isMember(deviceId: string): Promise<boolean>;
  /** 2.12 (V81): who this session is — the app routes on it (sign in, the invite code, the app). */
  whoami(deviceId: string): Promise<WhoAmI>;
  /** 2.12 (FR-327): takes in the account this phone used before, by its transfer code (keep both). */
  absorb(code: string, deviceId: string, samePhone?: boolean): Promise<Profile | null>;
  /** 2.12: whose account a typed code is, before merging it (the person confirms by name). */
  absorbPreview(code: string): Promise<{ nickname: string; publicId: string | null; family: boolean; master: boolean }>;
  join(code: string, deviceId: string): Promise<void>;
  /** 2.8 (FR-301): a personal link into Siosia for someone new (the app shares `<site>#join=<token>`). */
  createMemberInvite(): Promise<{ token: string; expiresAt: number }>;
  /** 2.8 (FR-302): joins with such a link (bad_link when wrong, used or expired); a member gets the family invitation. */
  joinWithLink(token: string, deviceId: string): Promise<void>;
  /**
   * Opens a shared master profile from its link token (replaces the invite code). Fails with
   * has_profile when this account already has another profile, unless `replace` (user confirmed).
   */
  joinMaster(token: string, deviceId: string, language: Lang, replace?: boolean): Promise<Profile & { noop?: boolean }>;
  /** A one-time code (30 min) that moves this profile to another app or phone. */
  createTransfer(): Promise<{ code: string; expiresAt: number }>;
  /** Takes over the profile behind a move code; has_profile unless `replace` (user confirmed). */
  redeemTransfer(code: string, deviceId: string, replace?: boolean): Promise<Profile>;

  getProfile(): Promise<Profile | null>;
  saveProfile(nickname: string, language: Lang): Promise<Profile>;
  getVehicle(): Promise<Vehicle | null>;
  saveVehicle(v: Vehicle): Promise<Vehicle>;
  deleteProfile(): Promise<void>;

  myState(): Promise<MyState>;
  getRide(rideId: string): Promise<RideView>;
  history(): Promise<RideView[]>;
  earnings(): Promise<Earnings>;

  requestRide(input: RideRequestInput): Promise<RideView>;
  /** Rides booked in advance. */
  bookRide(input: BookingInput): Promise<RideView>;
  /** 2.21 (FR-414, feature rideFor): someone of the client's side books the provider's ride home (leg back of input.appointmentId). */
  bookRideFor(input: BookingInput): Promise<AppointmentView>;
  bookings(): Promise<RideView[]>;
  openBookings(pos: LatLng | null): Promise<OpenBooking[]>;
  claimBooking(rideId: string): Promise<"won">;
  releaseBooking(rideId: string): Promise<void>;
  /** 2.25 (FR-420, FR-421, feature rideTime): ask for another pickup time (a booking nobody took changes at once). */
  askRideTime(rideId: string, to: number): Promise<RideView>;
  /** 2.25: accept or decline the other side's ask, or take one's own back. */
  answerRideTime(rideId: string, askId: string, answer: "accept" | "decline" | "withdraw"): Promise<RideView>;
  /** 2.26 (FR-424, feature runningLate): the driver on the way says about how many minutes late (5, 10 or 15). */
  runningLate(rideId: string, minutes: number): Promise<RideView>;
  cancelRide(rideId: string, reason?: string): Promise<void>;

  setOnline(online: boolean): Promise<void>;
  heartbeat(pos: LatLng | null): Promise<MyState>;
  /** "Show requests": re-offer every pending request near `pos`, including earlier declines. */
  refreshOffers(pos: LatLng): Promise<MyState>;
  decideOffer(offerId: string, decision: OfferDecision): Promise<"won" | "ok">;
  advance(rideId: string, to: "arrived" | "in_progress" | "completed", actualKm?: number): Promise<RideView>;
  /**
   * 2.2: the driver's phone noticed the car moving towards the pickup of an accepted ride; the rider
   * is told once ("{driver} set off"). Idempotent; a no-op outside status accepted.
   */
  depart(rideId: string): Promise<RideView>;
  /**
   * 2.18 (FR-395, RIDE-2, feature riderEnd): the rider ends a ride still in progress once it has run
   * max(3 × the estimate, 60 min) (riderEndAt) — the driver forgot Complete. Errors: not_found,
   * illegal_transition (not in progress), too_early.
   */
  riderEnd(rideId: string): Promise<RideView>;

  markPaid(rideId: string): Promise<void>;
  /** 2.16 (FR-372, feature paidUndo): the rider takes "Mark as paid" back within 24 h. */
  unmarkPaid(rideId: string): Promise<void>;
  markCollected(rideId: string): Promise<void>;
  rate(rideId: string, stars: number, comment: string): Promise<void>;
  /** 2.9 (FR-315): the rider's tip to the driver, once, within 24 h of the end. */
  tipRide(rideId: string, amount: number): Promise<RideView>;
  /** 2.9 (FR-314): the client side's tip to the provider, once, within 7 days of the end. */
  tipAppointment(id: string, amount: number): Promise<AppointmentView>;

  // ---------- 2.0: the service catalog and appointments ----------

  /** The enabled catalog with who offers each entry (public ids), without me. */
  catalog(): Promise<CatalogItem[]>;
  /** Send request (one provider, or open to anyone when providerId is null; optionally a series). */
  requestService(input: ServiceRequestInput): Promise<AppointmentView>;
  /**
   * 2.1: take someone's open request — the caller becomes the provider and it is accepted (a series
   * as a whole, clashing dates declined). Fails with taken when someone was faster, overlap when it
   * clashes with the caller's own schedule, forbidden for one's own request.
   */
  takeRequest(id: string): Promise<AppointmentView>;
  /** 2.1: the car's colour (name in the driver's words, shown to riders) and paint for the car icon. */
  setCarColour(colour: string, paint: string): Promise<Vehicle>;
  /** Provider: accept or decline (a series is answered as a whole). */
  answerAppointment(id: string, decision: "accept" | "decline"): Promise<AppointmentView>;
  /** Either party; a series: this one or all remaining. */
  cancelAppointment(id: string, reason?: string | null, scope?: "one" | "series"): Promise<void>;
  getAppointment(id: string): Promise<AppointmentView>;
  /** A series' repeating ride (the caller is the passenger); bookings within the horizon at once. */
  setRideTemplate(seriesId: string, template: RideTemplateInput): Promise<AppointmentView>;
  dropRideTemplate(seriesId: string, leg: Leg): Promise<void>;
  /** Everything upcoming in both roles (P1). */
  planned(): Promise<Planned>;
  /** Finished appointments and rides, newest first (H1). */
  timeline(): Promise<HistoryItem[]>;
  /**
   * 2.17 part 2 (FR-392, feature historyPages): History in pages — the newest `limit` (50, 1–200) dated
   * before `before` (ms: the oldest `at` shown), and whether older ones exist.
   */
  timelinePage(opts?: { before?: number | null; limit?: number }): Promise<HistoryPage>;
  setOffers(ids: string[]): Promise<Profile>;
  saveHome(place: Place | null): Promise<Profile>;
  rateAppointment(id: string, stars: number, comment: string): Promise<void>;

  // ---------- 2.3: kids, photos, chat ----------

  /** My kids (S2 → My kids), with their ratings. */
  kids(): Promise<Kid[]>;
  addKid(input: KidInput): Promise<Kid>;
  updateKid(id: string, input: KidInput): Promise<Kid>;
  removeKid(id: string): Promise<void>;
  /** The client attaches (replaces) the kids of an appointment; a series occurrence: that one. */
  setAppointmentKids(id: string, kidIds: string[]): Promise<AppointmentView>;
  /** The provider rates an attached kid once after the appointment is done (24 h). */
  rateKid(appointmentId: string, kidId: string, stars: number, comment: string): Promise<void>;
  /** A photo (already resized by the app) for my profile or one of my kids; null clears it. */
  setPhoto(target: { kind: "profile" } | { kind: "kid"; id: string }, jpeg: Blob | null): Promise<string | null>;
  /** A room's thread as the viewer sees it; marks it read when `markRead`. */
  chat(room: ChatRoom, markRead?: boolean): Promise<ChatThread>;
  /** 2.17 (FR-384): `about` tags a General (dm:) message with the event it answers (feature "direct"). */
  sendMessage(room: ChatRoom, text: string, about?: EventRoom | null): Promise<ChatMessage>;
  /** 2.15 (FR-349): the Messages list — my threads grouped by person, newest first (feature "chats"). */
  chats(): Promise<ChatEntry[]>;
  /**
   * 2.17 (FR-385): one conversation with a person (a public id) — every room shared with them as
   * topics, paged by time (`before` = the oldest sentAt shown); `markRead` marks every room read;
   * `focus` (the room a link or a chat button named) is listed on the first page even when closed and
   * empty, when it is one of the rooms shared (feature "conversations").
   */
  conversation(party: string, opts?: { before?: number | null; limit?: number; markRead?: boolean; focus?: ChatRoom | null }): Promise<Conversation>;
  /** 2.17 (FR-383): the General thread with a person, made on first use; no_thread when not allowed (feature "direct"). */
  directRoom(party: string): Promise<ChatRoom>;
  /** Live messages of a room (both directions) while subscribed. */
  onMessage(room: ChatRoom, cb: (m: ChatMessage) => void): Unsub;
  /** 2.5 (FR-230–233): the session feed of an appointment I am a party of; `seen` stamps my presence in it. */
  updates(appointmentId: string, seen?: boolean): Promise<SessionFeed>;
  /** Posts a text and/or a photo (already resized by the app), about one attached kid or everyone. */
  postUpdate(appointmentId: string, input: UpdateInput, jpeg?: Blob | null): Promise<SessionUpdate>;
  /** Removes my own update (its photo goes too). */
  deleteUpdate(id: string): Promise<void>;
  /** 2.12.3 (FR-330): sets my one reaction (one of REACTIONS) on a chat message, or takes it back (null). */
  reactMessage(messageId: string, emoji: string | null): Promise<ChatMessage>;
  /** 2.12.3 (FR-330): the same on a session update. */
  reactUpdate(updateId: string, emoji: string | null): Promise<SessionUpdate>;
  /** 2.5 (FR-240): the client is heading home, about this many minutes away (computed on the phone). */
  comingHome(appointmentId: string, minutes: number): Promise<AppointmentView>;

  // ---------- 2.6: family, contracts, cost, weekly reports ----------

  /** My family: its people, the invitations it sent, those waiting for me (FR-250–252). */
  family(): Promise<FamilyView>;
  /** Everyone else with a profile (to invite, or to propose a contract to). */
  members(): Promise<PublicProvider[]>;
  inviteToFamily(publicId: string): Promise<FamilyView>;
  answerInvite(id: string, decision: "join" | "decline"): Promise<FamilyView>;
  withdrawInvite(id: string): Promise<FamilyView>;
  leaveFamily(): Promise<FamilyView>;
  /**
   * 2.16 (FR-375, PAY-7, FAM-2, feature familyPreview): what joining that family (an invitation to me)
   * or, with null, leaving mine means — what is still to settle with it, the contracts that end.
   */
  familyPreview(inviteId: string | null): Promise<FamilyPreview>;
  /** My family's contracts and mine as a provider (FR-264). */
  contracts(): Promise<ContractView[]>;
  proposeContract(input: ContractInput): Promise<ContractView>;
  answerContract(id: string, decision: "accept" | "decline"): Promise<ContractView>;
  withdrawContract(id: string): Promise<void>;
  endContract(id: string): Promise<void>;
  /** 2.10 (FR-319): an active contract prices the done appointments since `from` ("YYYY-MM-DD"). */
  applyContractToPast(id: string, from: string): Promise<{ count: number }>;
  /** 2.16 (FR-376, PAY-9, feature contractPreview): what applying it from `from` would change — count, total difference, already settled. */
  contractPreview(id: string, from: string): Promise<ContractPreview>;
  /** The provider corrects the time of a done appointment within 24 h (FR-272). */
  setActualTime(appointmentId: string, minutes: number): Promise<AppointmentView>;
  /**
   * 2.14 (FR-334–339): either party proposes a change — a move of a planned appointment (start,
   * length, place, my rides' pickups) or a new length of a live or just-finished one. The other party
   * answers; a counter-proposal replaces the pending one.
   */
  proposeChange(appointmentId: string, input: ChangeInput): Promise<AppointmentView>;
  /**
   * 2.14: the other party accepts (the appointment, its rides and its price follow) or declines.
   * 2.18 (FR-404, APT-6, feature changeId): `changeId` = the proposal on screen; another one pending →
   * "changed" (reload and look again). Left out: the pending one, whichever (a database before 2.18).
   * 2.18 (FR-400, feature notHeld): accepting kind "not_held" makes the appointment not_held.
   */
  answerChange(appointmentId: string, decision: "accept" | "decline", changeId?: string): Promise<AppointmentView>;
  /** 2.14: the proposer takes the pending change back. */
  withdrawChange(appointmentId: string): Promise<AppointmentView>;
  /** One week's spent and earned (`week` = any day "YYYY-MM-DD", null = this week). */
  report(week: string | null, scope: "me" | "family"): Promise<WeeklyReport>;
  /**
   * 2.11 (FR-322): ask the side of this public id to pay what they owe my side (once per 12 h).
   * 2.16 (FR-368, feature settlePeriod): `until` ("YYYY-MM-DD") — only that period, which the push names.
   */
  remindPayment(party: string, until?: string | null): Promise<{ net: number }>;
  /**
   * 2.11 (FR-323): dobry Pancio — everything still to pay between my side and theirs is paid.
   * 2.15 (FR-361): with `expect` (the dialog's net and count; feature settleCheck) nothing is settled
   * when they differ now — ServerError "changed".
   * 2.16 (FR-366, feature settlePeriod): `until` ("YYYY-MM-DD"; null = everything) settles only what is
   * dated up to the end of that day; the answer then also names the period and what stays open.
   */
  settleUp(party: string, expect?: { net: number; count: number } | null, until?: string | null): Promise<SettleResult>;
  /** 2.16 (FR-367, feature settlePeriod): every item still to pay with the side of this public id, oldest first. */
  dueItems(party: string): Promise<DueItem[]>;
  /** 2.11 (FR-324): the side that got a dobry Pancio comments on it, once. */
  commentSettlement(id: string, text: string): Promise<SettlementView>;
  /** 2.9 (FR-312): my recent notifications (the bell), newest first, and how many are unread. */
  notifications(): Promise<{ items: NotificationItem[]; unread: number }>;
  /** Opening the bell marks them all read. */
  readNotifications(): Promise<void>;

  onMyChanges(cb: () => void): Unsub;
  /** Web Push subscription of this device (notifications). */
  savePush(sub: { endpoint: string; p256dh: string; auth: string }): Promise<void>;
  deletePush(endpoint: string): Promise<void>;
  /** Demo backend only: notification events for this user, shown by the page. */
  onPush?(cb: (m: PushMessage) => void): Unsub;
  onDriverPing(cb: () => void): Unsub;
  watchDrivers(cb: (drivers: DriverPresence[]) => void): Unsub;
  driverPresence(): DriverPresenceHandle;
  /** Live channel of one assignment: topic ride:<id>:<round>. */
  openRide(ride: { id: string; round: number }, role: Role, handlers: RideChannelHandlers): RideChannel;

  // 2.12 accounts (FR-326) — only the Supabase backend implements these; the demo never signs in.
  account?(): Promise<AccountInfo>;
  /** The signed-in email of this browser's session, read locally (no network). */
  sessionEmail?(): Promise<string | null>;
  /** Emails a 6-digit sign-in code (a new address gets an account; no link is ever sent). */
  sendCode?(email: string): Promise<void>;
  /** Signs in with the code typed in the app (this browser's session becomes that account). */
  verifyCode?(email: string, code: string): Promise<void>;
  /** Leaves for Google and comes back signed in (the page reloads). */
  signInWithGoogle?(): Promise<void>;
  /** Adds Google as a second way into this account (same account; leaves for Google and back). */
  linkGoogle?(): Promise<void>;
  /** Signs out on this browser only — the person's other phones stay signed in. */
  signOut?(): Promise<void>;
}
