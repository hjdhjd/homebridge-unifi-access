/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * policy.ts: Pure decision logic for the Access plugin.
 *
 * This module is the home for the plugin's pure decisions - every rule that is a function of its inputs alone - separated from the composition root and the device
 * classes that act on them.
 *
 * They live here, in a dependency-light leaf, rather than inside the composition root, for the same reason the unifi-access library keeps its reducer apart from
 * its client: a decision separated from the effect it drives is independently testable, and the test is the proof the separation is real. AccessController
 * transitively imports the entire device and accessory graph; a five-line set diff should never have to stand that up to be exercised.
 *
 * What this module is allowed to import is deliberately narrow, so it loads and tests in isolation: the library predicates and error classes it branches on, the
 * shared constants it reads, pure builtins - the address classifier and the WHATWG URL parser, which the endpoint composition and the path match branch on - and
 * the library's own published vocabulary, which is read through rather than restated anywhere here.
 */
import { ACCESS_AUTHENTICATION_TYPES, ACCESS_DOORBELL_REASON_CODES, ACCESS_RECOVERY_BACKOFF_MS, ACCESS_RECOVERY_REFUSAL_SCHEDULE_MS, ACCESS_RECOVERY_STEADY_INTERVAL_MS,
  AccessApiError, AccessAuthError, AccessAuthorizationError, AccessBootstrapError, AccessConfigurationError, AccessError, AccessProtocolError, AccessRequestError,
  hubDoorScopes, isControllerRefusal, isHub, isPrivilegeRefusal, isReader, isSignInRefusal, normalizeActorType, normalizeMacAddress, portBindings, selectAccessPoints,
  terminalInput } from "unifi-access";
import { ACCESS_WEBHOOK_PATH_PREFIX, ACCESS_WEBHOOK_PORT } from "./settings.ts";
import type { AccessActorType, AccessApiCode, AccessDoorStateEntry, AccessLockRule, AccessMethod, AccessOfficialUser, AccessOfficialWebhookEndpoint,
  AccessOfficialWebhookEndpointWrite, AccessState, AccessStateDevice, AccessWebhookDelivery, AccessWebhookDoorUnlockObject, ConnectIdentity } from "unifi-access";
import type { AccessControllerTokens, AccessModelKey } from "./options.ts";
import type { FeatureOptionChoice, Nullable, RetryBackoff, TransportFailureKind } from "homebridge-plugin-utils";
import { classifyTransportError, connectionFaultLevel, formatErrorMessage, sameEntries, sanitizeName, scopeSafeId } from "homebridge-plugin-utils";
import type { ACCESS_WEBHOOK_EVENTS } from "./settings.ts";
import { AccessReservedNames } from "./types.ts";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

/* The device types of the hub models that can run several doors: the Enterprise Access Hub, the UA Gate and the UA Retrofit Hub. Every door of one of these is an
 * accessory of its own, identified by its hub's serial and the port that drives it and titled by its door, however many of its doors are set up, so adding or
 * removing a door in Access never changes another door's identity. The models are named rather than read off a record, because a record reached through an API
 * token alone carries no port bindings and cannot say how many doors its hardware runs. A door unifi-access splits out of a hub driving several is identified by
 * its port whatever its model, so a multi-door model this list does not name is still right once it runs two doors.
 */
const MULTI_DOOR_DEVICE_TYPES: ReadonlySet<string> = new Set([ "UAH-Ent", "UGT", "URET" ]);

/* The port a UA Gate's vehicle gate is bound on. The Access device definition places the gate's first door on port 1 as its gate operator and its second on port 2
 * as an ordinary door, so the port is what tells the vehicle gate from the pedestrian door, whatever the controller wrote beside either binding.
 */
const GATE_VEHICLE_PORT = "port1";

// The unlock delivery this plugin consumes. The name comes from the settings vocabulary rather than a retyped literal, so the payload type follows the event name
// the registration asks for.
type AccessUnlockDelivery = AccessWebhookDelivery<typeof ACCESS_WEBHOOK_EVENTS.doorUnlock, AccessWebhookDoorUnlockObject>;

/* Which controller a cached accessory belongs to:
 *
 *   - `current`: this controller, keyed by the identity it answers by now.
 *   - `foreign`: not this controller's, whether it names another controller or names nobody at all.
 *   - `prior`: this controller, keyed by the identity it answered by before it learned its MAC address.
 */
export type AccessAccessoryOwnership = "current" | "foreign" | "prior";

/* The controller's lifecycle phase. The single source of truth for what this controller is doing right now.
 *
 *   - `connecting`: initial setup. Connection errors still surface to the user, since a failure here is something they need to see.
 *   - `running`: connected and in steady-state operation.
 *   - `shuttingDown`: terminal. This controller has stopped: the plugin or the host process is going away, or a login rejected past connect stopped it until a restart,
 *     and no recovery is expected.
 *
 * Access has no plugin-induced reboot domain, so there is no `rebooting` arm. Transitions are owned by the controller's `transition()` chokepoint, and derived
 * predicates project from the phase so that phase remains the lone mutable axis.
 */
export type AccessControllerPhase = "connecting" | "running" | "shuttingDown";

/* The role a hub's door plays, which the settings page and the option catalog scope a door's options by:
 *
 *   - `door`: a door like any other, whose lock Access reports and whose relay the lock delay governs.
 *   - `vehicleGate`: a UA Gate's vehicle gate, whose lock Access does not report and which closes rather than relocks.
 */
export type AccessDoorRole = "door" | "vehicleGate";

/* The result of composing a connect identity from configuration. Either an identity the client can connect with, or the complete-sentence reason the configuration
 * does not describe one. The never-typed complements are what let a caller narrow on either member and reach the other without a cast, mirroring the library's own
 * ConnectIdentity shape.
 */
export type AccessIdentityResult = { error?: never; identity: ConnectIdentity } | { error: string; identity?: never };

/* What one controller's login settled about its own identity, which is the evidence a cross-controller decision reads:
 *
 *   - `disabled`: it connected and the user has turned it off in HomeKit, so its identity is authoritative and it serves no membership.
 *   - `reporting`: it connected and serves the membership its client projects.
 *   - `unavailable`: it never learned an authoritative identity, so it can say nothing about which accessories are its own.
 */
export type AccessLoginOutcome = "disabled" | "reporting" | "unavailable";

/* What a lock command should carry. A discriminated union rather than a nullable rule, so a caller cannot reach for a rule in a case that produced none:
 *
 *   - `unlock`: the plain momentary unlock, which relocks on the door's own default.
 *   - `rule`: the lock rule to establish.
 */
export type LockCommandDecision = { kind: "rule"; rule: AccessLockRule } | { kind: "unlock" };

/* What to do about this controller's webhook registration, given what the controller already holds at our path:
 *
 *   - `create`: nothing is registered at our path, so one must be minted.
 *   - `reuse`: a registration already matches what we want in every respect, secret included, so it is taken as it stands.
 *   - `update`: a registration is at our path but describes something else - another host, another name, another event set - so it is rewritten in place.
 *
 * Every case carries the further registrations found at the same path. Those accumulate when an address changes without a clean shutdown in between, and deleting
 * them at the reconcile is what keeps one path from collecting a pile of records nothing will ever deliver to.
 */
export type WebhookRegistrationPlan = { endpoint?: never; kind: "create"; stale: readonly AccessOfficialWebhookEndpoint[] } |
  { endpoint: AccessOfficialWebhookEndpoint; kind: "reuse"; stale: readonly AccessOfficialWebhookEndpoint[] } |
  { endpoint: AccessOfficialWebhookEndpoint; kind: "update"; stale: readonly AccessOfficialWebhookEndpoint[] };

/* Who opened a door and how, as one unlock delivery reports it.
 *
 * The policy and the reader are null where the wire carries an empty string for them, and the actor and its type are null where the delivery's actor is null.
 * Reading empty as absent is this plugin's own presentation rule rather than the library's: the library carries the wire's values verbatim by its documented
 * stance, and deciding that a blank policy name means no policy is a judgment about how to show it to a person.
 */
export interface AccessUnlockAttribution {

  actor: Nullable<string>;
  actorType: Nullable<AccessActorType>;
  method: string;
  policy: Nullable<string>;
  reader: Nullable<string>;
  result: string;
  time: string;
}

/**
 * Whether a lifecycle phase change is legal. A change is refused when it moves to the same phase, or moves out of `shuttingDown`. That phase is one-way because
 * entering it aborts the terminal shutdown signal and tears the whole observe tree down, so a late-resolving connect or any other deferred wake that tries to move
 * the phase onward is rejected here rather than at each call site. Entering `shuttingDown` from any other phase stays legal.
 *
 * An options object because both arguments share the phase type and a positional swap would silently invert the predicate.
 *
 * @param options - The phase being left and the phase being entered.
 *
 * @returns `true` when the change is legal.
 */
export function canTransition(options: { from: AccessControllerPhase; to: AccessControllerPhase }): boolean {

  const { from, to } = options;

  return (from !== to) && (from !== "shuttingDown");
}

// Compute the timestamp from which the controller's current continuous good-state period should be counted for the removal stability gate. On the first good-state entry
// of the process we trust the controller's own uptime: one already up longer than the window is treated as immediately stable. Every later recovery starts at its own
// instant, because a disruption we observed resets our trust regardless of how long the controller has been up.
export function computeStableSince(options: { hasStabilizedBefore: boolean; nowMs: number; uptimeMs: number; windowMs: number }): number {

  const { hasStabilizedBefore, nowMs, uptimeMs, windowMs } = options;

  return hasStabilizedBefore ? nowMs : (nowMs - Math.min(uptimeMs, windowMs));
}

// Whether the controller has been continuously good for at least the stability window. Null means "not currently good".
export function isStabilityWindowElapsed(options: { nowMs: number; stableSinceMs: Nullable<number>; windowMs: number }): boolean {

  const { nowMs, stableSinceMs, windowMs } = options;

  return (stableSinceMs !== null) && ((nowMs - stableSinceMs) >= windowMs);
}

// The result code saying a controller has no official API at all, which is what an Identity Enterprise controller answers. unifi-access reads the code itself and
// publishes no reading of it.
export const OFFICIAL_API_ABSENT_CODE = "CODE_OTHERS_UID_ADOPTED_NOT_SUPPORTED" satisfies AccessApiCode;

/**
 * Why a retried connect attempt failed, which a caller's line is worded by and its repeat-demoting log compares: every kind the transport classifier names, and what
 * a connect reads above that classifier. A host name that does not exist is told apart from a resolver that is struggling, because the two are logged at different
 * levels, and a change of level is always a change of type. A refused identity and a refused privilege are told apart because each asks a person for a different fix.
 */
export type ConnectFailureType = "no-such-host" | "rate-limit" | "refused-identity" | "refused-privilege" | "status" | "unreadable" | TransportFailureKind;

/**
 * A retried connect attempt's failure, as the connect retry policy reports it to the caller on every attempt.
 */
export interface ConnectFailure {

  /**
   * The tag a caller's repeat-demoting log compares: the type, with the controller's code beside it for a refused sign-in whose answer named one, so a sign-in
   * refused for a new reason is said in full while a repeat of the same refusal is demoted.
   */
  readonly key: string;

  /** The level a user reads it at: error when a person must act, and warning when it should fix itself. */
  readonly level: "error" | "warning";

  /** The reason the attempt failed, formatted as the text a user reads. */
  readonly reason: string;

  /** The kind of failure the reason falls under, which a caller's line is worded by. */
  readonly type: ConnectFailureType;
}

/**
 * Read a retried connect failure for the person reading the Homebridge log, from what unifi-access exports and the homebridge-plugin-utils fault table. A refused
 * sign-in, a response nothing here can understand, a certificate nothing trusts and a host name that does not exist are errors, because each needs a person. Everything
 * else is a warning, because it should fix itself, a `quiet` answer included, since a retry that never ends always says why.
 *
 * What the table cannot see is read above it. Every error unifi-access raises is a transport failure to the classifier, so a sign-in, a status and a response it could
 * not use all read as its codeless row. A value unifi-access did not type is an official listing that would not fold, which no bootstrap wrapper carries.
 *
 * The repeat-demotion key is the type, except for a refused sign-in whose answer named the controller's reason, which carries that reason's code as well. The code is
 * read from the refusal itself, the one a bootstrap document read carries as its cause included, so a refusal is keyed alike whichever read met it.
 *
 * @param error - The failure the attempt ended in.
 *
 * @returns The repeat-demotion key, the level and the type of the failure.
 */
export function connectFailureReading(error: unknown): Pick<ConnectFailure, "key" | "level" | "type"> {

  const fault = (error instanceof AccessBootstrapError) ? error.cause : error;
  const { level, type } = connectFailureKind(error, fault);
  const code = ((fault instanceof AccessAuthError) || (fault instanceof AccessAuthorizationError)) ? fault.signInReason?.code : undefined;

  return { key: (code === undefined) ? type : (type + ":" + code), level, type };
}

/* The level and the type of a retried connect failure, which connectFailureReading documents.
 *
 * @param error - The failure the attempt ended in.
 * @param fault - The failure a bootstrap error wraps, or the failure itself where nothing wraps it.
 *
 * @returns The level and the type of the failure.
 */
function connectFailureKind(error: unknown, fault: unknown): Pick<ConnectFailure, "level" | "type"> {

  if(isSignInRefusal(error)) {

    return { level: "error", type: isPrivilegeRefusal(fault) ? "refused-privilege" : "refused-identity" };
  }

  if(isControllerRefusal(error)) {

    return { level: "warning", type: "rate-limit" };
  }

  if(!(error instanceof AccessError) || (error instanceof AccessProtocolError) || ((error instanceof AccessBootstrapError) && (error.stage !== "fetch"))) {

    return { level: "error", type: "unreadable" };
  }

  if(fault instanceof AccessRequestError) {

    return { level: "warning", type: "status" };
  }

  const failure = classifyTransportError(error);
  const level = (connectionFaultLevel(failure, { open: false }) === "error") ? "error" : "warning";

  return { level, type: ((failure.kind === "dns") && (level === "error")) ? "no-such-host" : failure.kind };
}

/**
 * Whether a connect failure is a setup no retry can change: a controller that does not offer its API to a token alone, which is what an Identity Enterprise controller
 * answers. The code is read bare, because that is the one way it reaches a connect with a remedy to name. unifi-access documents the code for the official API and folds
 * it for a client holding credentials, so only a token alone meets it bare...under a bootstrap wrapper it would be an undocumented answer with credentials already
 * configured, where adding them is no remedy, so that shape reads as any other envelope code and is retried.
 *
 * @param error - The failure the attempt ended in.
 *
 * @returns `true` when no retry can change the answer until the setup changes.
 */
export function isUnsupportedSetup(error: unknown): boolean {

  return (error instanceof AccessApiError) && (error.code === OFFICIAL_API_ABSENT_CODE);
}

// The library's recovery schedule, its staged delays and its steady floor composed into the shape its refusal schedule is published in, so the connect retry holds
// either schedule the same way. This mirrors how the library composes the same pair for its own recovery loop, and it reads the library's numbers rather than
// restating them.
const RECOVERY_SCHEDULE_MS = { backoff: ACCESS_RECOVERY_BACKOFF_MS, steady: ACCESS_RECOVERY_STEADY_INTERVAL_MS } as const;

/**
 * The startup-resilient connect retry policy, as a pure stateful factory: the decision the retry consults after each failed attempt, and the wait it asks for before
 * the next one. The waits are the library's own recovery schedules, read through rather than restated, so a controller that fails at startup is retried on the
 * cadence the library's recovery loop keeps for one that fails mid-session. A pure factory, so the schedule logic is testable without standing up a client.
 *
 * A refusal waits by the library's refusal schedule, and every other fault by its recovery schedule. A refusal is the controller's answer rather than the network's
 * silence - the controller answered, and asking again moments later cannot change its answer. UniFi OS refuses sign-ins once an account passes a threshold of failed
 * attempts it does not publish, and a rate limit is the controller asking to be asked less often, so a refusal backs off slowly while a controller that is merely
 * slow to appear is probed at once and then at a quicker pace. What counts as a refusal is the library's to say as well, and the policy reads it rather than
 * restating it: the reading the library's own recovery chooses its schedule by, {@link isControllerRefusal}, every spelling of a refused identity, privilege or
 * request rate, the one a refused bootstrap document read carries as its cause included. The retry therefore paces a controller as recovery does, except that recovery
 * alone also lengthens a wait toward a `Retry-After` hint a controller sends, up to the refusal schedule's steady interval, a reading the library keeps inside its
 * recovery. Each schedule is walked from its first rung when its class of fault begins, so a change of class restarts the new schedule rather than landing partway down
 * it...a refusal that follows a stretch of unreachability backs off from its own first refusal, and a controller that stops refusing and becomes unreachable is probed at
 * once. Each schedule settles onto a steady floor it holds for as long as the run lasts, so every fault a controller or a network can recover from is retried, and the
 * caller's shutdown is what ends a run that never connects.
 *
 * The decision refuses to retry a fault no attempt can change, and answers false for it: an address no URL can carry, which unifi-access refuses as an
 * {@link AccessConfigurationError} before it sends anything, and a setup no retry can change, {@link isUnsupportedSetup}. Asking again can only repeat the same answer.
 * A veto answers ahead of the report below and leaves the run's state alone, because the run ends on it and the caller says why in words of its own.
 *
 * Every other failure is handed to `onFailure`, because a retry without end is otherwise silent for as long as it lasts, carrying what {@link connectFailureReading}
 * reads. The policy keeps no memory of what it reported, because the caller's repeat-demoting log is that memory and a second would disagree with it, so which of those
 * reports a user reads in full is that log's to decide.
 *
 * @param options - The callback that receives each failure the run reports, optional.
 *
 * @returns The `backoff` and `shouldRetry` pair for the retry options. They close over whether the last failure was a refusal and the run's rung on that class's
 * schedule.
 */
export function createConnectRetryPolicy({ onFailure }: { onFailure?: (failure: ConnectFailure) => void } = {}): { backoff: RetryBackoff;
  shouldRetry: (error: unknown) => boolean; } {

  let refused = false;
  let rung = 0;

  return {

    /* The wait before the next attempt: the current class's rung on its schedule, or that schedule's steady floor once the rungs are spent. The retry hands this the
     * number of the attempt about to run, and it is ignored, because that number counts every attempt in the run while the rung is counted per class...reading it
     * would land a change of class partway down the new schedule. The retry asks for a wait only after the decision below has recorded the failure it follows.
     */
    backoff: (): number => {

      const schedule = refused ? ACCESS_RECOVERY_REFUSAL_SCHEDULE_MS : RECOVERY_SCHEDULE_MS;

      return schedule.backoff[rung - 1] ?? schedule.steady;
    },

    shouldRetry: (error: unknown): boolean => {

      // A fault no attempt can change ends the run before anything is counted or reported, so no retrying reason reaches the caller ahead of its own report.
      if((error instanceof AccessConfigurationError) || isUnsupportedSetup(error)) {

        return false;
      }

      const refusal = isControllerRefusal(error);

      // A change of class restarts the rung count, so the wait that follows walks the new class's schedule from its first rung.
      if(refusal !== refused) {

        refused = refusal;
        rung = 0;
      }

      rung++;

      onFailure?.({ ...connectFailureReading(error), reason: formatErrorMessage(error) });

      return true;
    }
  };
}

/**
 * Compose a connect identity from the configured credentials and token, or explain why the configuration describes none. Credentials reach the Access application's
 * own endpoints and are what the device topology comes from; a token reaches the published API; supplying both gives a client everything.
 *
 * Every configuration gate - the platform's, the controller's own constructor, and the webUI's connect attempt - consumes this one function, so what counts as a
 * valid identity is stated exactly once rather than separately by each caller that needs to know.
 *
 * @param options - The configured password, tokens, and username, each optional.
 *
 * @returns The composed identity, or the complete-sentence reason the configuration does not describe one.
 */
export function composeConnectIdentity(options: { password?: string; tokens?: AccessControllerTokens; username?: string }): AccessIdentityResult {

  const { password, tokens, username } = options;

  // The configuration groups its tokens in an object while the library's identity carries a flat one, so this is where the two shapes meet. Reading it once here
  // means a tokens object carrying nothing reads exactly as an absent one, in every arm below.
  const token = tokens?.access;

  // A complete credential pair, optionally alongside a token. Both identities together is the fullest client the library offers.
  if(username && password) {

    return { identity: token ? { password, token, username } : { password, username } };
  }

  // Half a credential pair describes no way of authenticating, so we name the missing half rather than silently falling through to a token-only connect the user
  // did not ask for.
  if(username) {

    return { error: "A username has been configured without a password." };
  }

  if(password) {

    return { error: "A password has been configured without a username." };
  }

  if(token) {

    return { identity: { token } };
  }

  return { error: "No UniFi Access login credentials or API token have been configured." };
}

/**
 * Whether this plugin can project a device into HomeKit - the capability classification, and nothing else. A hub drives a door's lock and a reader presents
 * credentials to one; everything else is hardware this plugin has no accessory for.
 *
 * Managedness deliberately does not live here. Membership owns that gate, so this predicate answers exactly one question - can the plugin project this hardware
 * class - and the two tiers together restate the discovery gate without either restating the other.
 *
 * Both arms delegate to the library's own predicates, so what counts as a hub and what counts as a reader is stated once, where the capabilities are defined, and
 * this function contributes only the union of the two. The totality each predicate needs over a malformed record is likewise the library's guarantee to keep.
 *
 * @param device - The device record to classify.
 *
 * @returns `true` when the device is a hub or a reader.
 */
export function isSupportedAccessDevice(device: AccessStateDevice): boolean {

  return isHub(device) || isReader(device);
}

/* The door a whole record stands for when it is one door of a multi-door model: the record's port bindings name exactly one door, and the binding naming it names
 * its port. The binding taken is the first naming that door, which is the one unifi-access holds the door by. A door unifi-access split out of a hub driving several
 * is not one of these, because that record carries its port as its own top-level source.
 *
 * @param device - The device record to read.
 *
 * @returns The door's port and the name the controller wrote beside its binding, or `undefined` where the record stands for no single door of a multi-door model.
 */
function soleDoorBinding(device: AccessStateDevice): { name: string | undefined; port: string } | undefined {

  if(!MULTI_DOOR_DEVICE_TYPES.has(device.device_type) || (device.source_id !== undefined)) {

    return undefined;
  }

  const [ binding, ...others ] = portBindings(device);

  if((binding?.port === undefined) || others.some(other => other.doorId !== binding.doorId)) {

    return undefined;
  }

  return { name: binding.name, port: binding.port };
}

/**
 * The port a record stands for as one door of a multi-door hub - the one statement of which port, where any, qualifies a device's identity beside its hub's serial.
 * A multi-door hub drives several doors through one MAC address, so the MAC alone cannot identify the accessory a door becomes.
 *
 * A door unifi-access split out of a hub driving several carries its port as its own top-level source, whatever its model. A whole record of a model that can run
 * several doors stands for its one door when its bindings name exactly one, and takes that binding's port, so a door keeps its identity whether its hub is split
 * or whole. Every other record answers no port, which is what keeps a UA Hub, a UA Hub Door Mini and a UA Ultra on their plain serial whatever their records bind.
 *
 * @param device - The device record to read.
 *
 * @returns The port as the controller spells it, or `undefined` for a record that is no door of a multi-door hub.
 */
export function multiDoorPort(device: AccessStateDevice): string | undefined {

  return device.source_id ?? soleDoorBinding(device)?.port;
}

/**
 * Whether a record is a UA Gate's vehicle gate: one door of a UA Gate, bound on the port the Access device definition gives the gate operator. This is the one
 * statement of the role, read wherever the vehicle gate differs from every other door, the gate's pedestrian door among them: the presentation the automatic door
 * service resolves to, whether the door's position is always reported, its lock commands and the lock state the plugin keeps for it, the garage door opener's
 * commands, the settings it is offered, and the status rows it shows.
 *
 * @param device - The device record to read.
 *
 * @returns `true` for the vehicle gate.
 */
export function isVehicleGate(device: AccessStateDevice): boolean {

  return (device.device_type === "UGT") && (multiDoorPort(device) === GATE_VEHICLE_PORT);
}

/**
 * The role a hub's door plays, as the settings page scopes options on it: the vehicle gate, or a door like any other. It is the vehicle gate predicate answered as a
 * value, so the UI server stamps a device row with the same reading the runtime branches on, and an option's scope names the roles it applies to in this vocabulary.
 *
 * @param device - The device record to read.
 *
 * @returns `"vehicleGate"` for a UA Gate's vehicle gate, and `"door"` for every other door.
 */
export function doorRole(device: AccessStateDevice): AccessDoorRole {

  return isVehicleGate(device) ? "vehicleGate" : "door";
}

/* The display model each hub device type presents as. The official API answers a device's hardware type and no display model at all, while the topology document
 * answers both, so this map is what lets a record from either surface be read the same way, and it is the hardware model the settings page scopes options on.
 *
 * Only the hub types are named. A hub's hardware model is what the feature options scope on, so getting one wrong would silently change which options a user is
 * offered; a reader's is shown to the user and read by nothing, and the roles themselves are classified by the controller's own capability flags rather than by
 * any model name, so a reader needs no entry here to behave correctly. The UA Retrofit Hub is named by the type alias the Access device definition gives it.
 */
const HUB_DISPLAY_MODELS: Record<string, string> = {

  "UA-Hub-Door-Mini": "UA Hub Door Mini",
  "UA-ULTRA": "UA Ultra",
  "UAH": "UA Hub",
  "UGT": "UA Gate",
  "URET": "UA Retrofit Hub 2"
};

/**
 * The display model a device type presents as, for a record that carries a type but no display model of its own - which is every record the official API answers
 * with.
 *
 * An unmapped type answers itself. That is the honest fallback rather than a placeholder: the type string is the model designation the hardware is sold under, so a
 * reader, an Enterprise hub, and a device released after this map was written all read as something a user recognizes instead of as "Unknown".
 *
 * @param deviceType - The device type the record reports.
 *
 * @returns The display model.
 */
export function officialDeviceModel(deviceType: string): string {

  return HUB_DISPLAY_MODELS[deviceType] ?? deviceType;
}

/**
 * The model a device record presents as: its display model where the topology document answered one, its hardware model where that is all the record carries, and
 * the display mapping of its device type otherwise - which is every record the official API answers with, since that surface names a type and no model at all.
 *
 * An empty string reads as absent. The topology document has been observed to answer one, and an empty model is no model...so it falls through to the next arm
 * rather than presenting the user with a blank where a model belongs.
 *
 * A door of a multi-door hub is modeled as its hub with the door's port beside it. unifi-access composes that for every door it splits out of a hub driving several,
 * so the port is added here to a whole record standing for one door alone, and a door reads the same whether its hub is split or whole.
 *
 * @param device - The device record whose model is wanted.
 *
 * @returns The model, which always answers something a user recognizes.
 */
export function deviceModel(device: AccessStateDevice): string {

  const door = soleDoorBinding(device);
  let model = officialDeviceModel(device.device_type);

  if(device.display_model?.length) {

    model = device.display_model;
  } else if(device.model?.length) {

    model = device.model;
  }

  // The port spelled as unifi-access spells it in the model of a door it splits out: its first letter capitalized.
  return (door === undefined) ? model : (model + " " + door.port.charAt(0).toUpperCase() + door.port.slice(1));
}

/**
 * The name the controller gives a device: the alias an administrator gave the hardware where there is one, and the controller's own name for it otherwise. The
 * controller's getDeviceName names a device in a log line by it, or by the device's model where it is empty, unless handed another name, and a device's own lines
 * hand it another only where a custom name resolves. The name HomeKit carries below starts from the alias and the record's name in the same order.
 *
 * A door of a multi-door hub is named for its door. A door unifi-access splits out carries the door's name as its alias already, and a whole record standing for one
 * door takes the name the controller wrote beside that door's binding ahead of its own, so a door reads the same whether its hub is split or whole.
 *
 * @param device - The device record whose name is wanted.
 *
 * @returns The door's name for a whole record standing for one door of a multi-door hub, and otherwise the alias, or the record's name where the alias is empty.
 */
export function deviceName(device: AccessStateDevice): string {

  const door = soleDoorBinding(device)?.name;

  if(door?.length) {

    return door;
  }

  return device.alias.length ? device.alias : device.name;
}

// The name HomeKit is handed for a device when every other candidate, the model included, has nothing left once HomeKit's naming rules are applied.
const ACCESS_FALLBACK_NAME = "Access Device";

/**
 * The name HomeKit carries for a device, and the controller's name for it that the rule passed over to reach that name.
 */
export interface AccessDeviceDisplayName {

  /** The name HomeKit carries, as HomeKit's naming rules leave it, which is never empty. */
  readonly name: string;

  /** The device's own name the rule passed over because HomeKit can display nothing of it, or `null` when the rule passed over none. */
  readonly passedOver: Nullable<string>;
}

/**
 * The name HomeKit carries for a device: the first of the custom name the user set, the alias, the record's name, the model, and the literal "Access Device"
 * that has anything left once HomeKit's naming rules are applied, as those rules leave it. This is the one statement of the rule, read by the mint, by every
 * configure pass and rename the device makes, and by the settings server, so none of them can name a device differently. A whole record standing for one door of a
 * multi-door hub puts the name the controller wrote beside that door's binding ahead of its alias, as {@link deviceName} does.
 *
 * HAP refuses to mint an accessory whose display name is empty, and a name that is empty, blank, or made only of characters HomeKit disallows sanitizes to
 * nothing, so each step falls through on an empty sanitized result rather than on an absent member alone. The custom name arrives resolved, already refused
 * where HomeKit could carry nothing of it, so the walk never passes one over. The device's own name is what a passed-over name reports: the first of the alias and
 * the record's name that carries something and still sanitizes to nothing, which is the name a user set on the controller and would look for in HomeKit.
 *
 * @param device           - The device record to name.
 * @param options          - Optional. The device's custom name.
 * @param options.override - Optional. The custom HomeKit name the user set for the device, resolved through homebridge-plugin-utils' custom-name rule, or `null`
 *                           when none resolves.
 *
 * @returns The name HomeKit carries, and the device's own name the rule passed over to reach it.
 */
export function deviceDisplayName(device: AccessStateDevice, { override = null }: { override?: Nullable<string> } = {}): AccessDeviceDisplayName {

  const custom = (override === null) ? "" : sanitizeName(override);

  if(custom.length) {

    return { name: custom, passedOver: null };
  }

  let passedOver: Nullable<string> = null;

  for(const candidate of [ soleDoorBinding(device)?.name, device.alias, device.name ]) {

    if(!candidate) {

      continue;
    }

    const name = sanitizeName(candidate);

    if(name.length) {

      return { name, passedOver };
    }

    passedOver ??= candidate;
  }

  return { name: sanitizeName(deviceModel(device)) || ACCESS_FALLBACK_NAME, passedOver };
}

// The brand's carrier symbol. Declared rather than defined because the brand is a compile-time statement alone: nothing at runtime ever reads it, so no symbol
// needs to exist.
declare const decoratedSerialBrand: unique symbol;

/**
 * A hardware identity in the plugin's decorated spelling: colon-free, uppercase, with a door's port suffix where one applies. That is the spelling this
 * family of plugins and libraries shares, and the one unifi-access stores every MAC address it holds in. The brand is a compile-time marker over a plain string -
 * `serialForm` is where a value earns it, and a branded value widens back into `string` freely - so a boundary that requires the decorated spelling can declare it
 * and turn a raw MAC address into a compile error, while raw-JavaScript callers see an ordinary string.
 *
 * @category Identity
 */
export type DecoratedSerial = string & { readonly [decoratedSerialBrand]: true };

/**
 * The one statement of the identity normalization every boundary applies where a hardware identity crosses in: colons out, case up.
 *
 * unifi-access stores every MAC address it holds in exactly this spelling, so on a stored record this is a no-op by construction. What it normalizes is every
 * identity arriving from somewhere else: a scope a user typed into a feature-option entry, a serial the status panel matches a record by, the colon-bearing key a
 * cached accessory context carries, and the official listing's colon-free lowercase id. The plugin's runtime keys every feature-option entry by this single form,
 * and normalizing at the boundary rather than at each use is what lets an option a user edits in the webUI resolve at runtime, whichever surface the device was
 * listed from.
 *
 * It keeps a body of its own rather than deferring to the library's `normalizeMacAddress`, which addresses a MAC address alone: a decorated serial may carry a
 * door's port qualifier, and this accepts one.
 *
 * @param identity - The hardware identity to normalize.
 *
 * @returns The identity in the decorated spelling, carrying the {@link DecoratedSerial} brand.
 */
export function serialForm(identity: string): DecoratedSerial {

  return identity.replace(/:/g, "").toUpperCase() as DecoratedSerial;
}

// The brand's carrier symbol, declared rather than defined for the same reason the decorated serial's is: nothing at runtime ever reads it.
declare const controllerIdentityBrand: unique symbol;

/** The identity a controller answers by everywhere the user addresses it: a feature-option scope, an MQTT topic, the settings page's controller entry. */
export type ControllerIdentity = string & { readonly [controllerIdentityBrand]: true };

/**
 * The one statement of how a controller names itself, in the two forms the two kinds of controller can offer.
 *
 * A controller whose credentials reach its own information document answers by the MAC address that document carries, in the decorated spelling every device
 * identity shares. A controller reached with an API token alone never reads that document - it is served by the Access application's own endpoints rather than
 * the published API - so the configured address is the only stable name it has, and it answers by that address repaired into a scope identifier: a scope
 * identifier may carry neither a period nor an equals sign, and an address routinely carries periods, so the repair is what makes the name addressable at all.
 *
 * Deriving both forms here, once, is what lets the runtime and the webUI server key the same entries. The runtime resolves a controller-scoped option by this
 * function's answer and the UI server stamps a controller's list entry with it, so an option the user sets on the settings page's controller entry is read back
 * at runtime under the name it was written under.
 *
 * An empty address answers empty, which is the honest reading of a name that is not there. Nothing downstream has to defend against it: the platform's
 * configuration gate refuses a controller carrying no address before one is ever constructed, so the value cannot reach a live controller's reads.
 *
 * @param options.address - The configured address, which a controller that has read no controller document answers by.
 * @param options.mac     - The controller's MAC address from its controller document, when one has been read.
 *
 * @returns The identity in its scope form, carrying the {@link ControllerIdentity} brand.
 */
export function controllerIdentity(options: { address: string; mac?: string }): ControllerIdentity {

  const spelled: string = (options.mac === undefined) ? scopeSafeId(options.address) : serialForm(options.mac);

  return spelled as ControllerIdentity;
}

/**
 * The decorated serial a device record presents as: the normalized hardware identity with a door's port suffix where one applies. This is the device's identity -
 * what the device base carries as its own `id`, what the accessory is minted from, what every feature-option read scopes on, what an MQTT topic's tail spells,
 * what the webUI decorates its device list with, what HomeKit shows as the accessory's serial number, and what the status panel matches a record by - so a
 * consumer holding one matches a record by composing this same statement rather than restating the formula.
 *
 * The suffix is the port {@link multiDoorPort} answers, which only a door of a multi-door hub carries, so every door of such a hub is a distinct device and a
 * distinct accessory, and a door keeps its identity whether its hub is split or whole and however its hub is reached.
 *
 * It is total for every record that carries a hardware identity: a plain string composition that never throws. That is what lets it sit unguarded on the
 * membership loop, on the startup discovery walk, and in the status feed, none of which carries a per-device guard to absorb a fault.
 *
 * The port qualifier's spelling is the controller's own port key, uppercased. An identity is addressable by a feature-option entry exactly when that key carries
 * neither a period nor an equals sign - the two characters the option grammar spends elsewhere - and every key the controller has been observed to write is
 * `port<n>`. A key that carried one would leave that single port's entries unmatchable, which is a device nobody can address by name rather than a fault.
 *
 * The parameter demands a record whose hardware identity is established, because there is no serial to compose without one. {@link isManagedRecord} is the
 * narrowing every caller reaches it through, so "no serial without a MAC address" is stated once rather than guarded differently at each site.
 *
 * @param device - The device record whose decorated serial is wanted.
 *
 * @returns The decorated serial, carrying the {@link DecoratedSerial} brand.
 */
export function deviceSerial(device: AccessStateDevice & { mac: string }): DecoratedSerial {

  const port = multiDoorPort(device);

  return (serialForm(device.mac) + ((port === undefined) ? "" : ("-" + port.toUpperCase()))) as DecoratedSerial;
}

/* How membership treats one device record:
 *
 *   - `member`: the record is projected as it stands - anything that is not a hub, and a hub driving exactly one door.
 *   - `noDoor`: a hub driving no door, left out until Access assigns it one.
 *   - `noPortBinding`: a multi-door model reached with no topology census, whose record binds no port, left out because none of its doors can be addressed.
 *   - `split`: a hub driving several doors, projected through the doors unifi-access splits out of it rather than as itself.
 */
export type MembershipVerdict = "member" | "noDoor" | "noPortBinding" | "split";

/**
 * How membership treats one device record, as the one statement of that rule: {@link membershipRecords} projects the records it answers `member` for, and the
 * controller says once why a hub it leaves out is not in HomeKit, so the walk and the line can never disagree about which hubs those are.
 *
 * A hub drives the doors unifi-access's own door rule names, and only the first two are read, because none, one and several are all this asks. A multi-door model
 * binding no port is left out even where it stands at a door: the Access device definition places these models at the building, so the door such a record names is
 * no door any one of its ports could be addressed by. Why it binds none is read off the topology root, which only a topology census seeds. With no root the
 * connection reached the official API alone, whose records carry no port bindings at all, so the hub's doors are unseen rather than unassigned. With a root the
 * record is the topology's own, and a topology record binding none of its ports is a hub Access has assigned no door.
 *
 * @param device - The device record to classify.
 * @param state  - The controller state: its doors decide whether a hub binding no port drives the location it stands at, and its root whether a topology census was
 *                 reached.
 *
 * @returns The verdict.
 */
export function membershipVerdict(device: AccessStateDevice, state: Pick<AccessState, "doors" | "root">): MembershipVerdict {

  if(!isHub(device)) {

    return "member";
  }

  if(MULTI_DOOR_DEVICE_TYPES.has(device.device_type) && !portBindings(device).length) {

    return (state.root === null) ? "noPortBinding" : "noDoor";
  }

  switch([...hubDoorScopes(device, state.doors).take(2)].length) {

    case 0:

      return "noDoor";

    case 1:

      return "member";

    default:

      return "split";
  }
}

/**
 * Which devices this plugin projects into HomeKit, as the one statement of that rule: every managed device record {@link membershipVerdict} answers `member` for,
 * followed by every managed record in the access-point expansion, where the doors of a hub driving several live. Each record is yielded already narrowed to one
 * carrying a hardware identity, so every consumer downstream composes an identity for it without a guard of its own.
 *
 * A generator rather than an array, because the selector below walks this once per change and wants no intermediate allocation, while the webUI's device list
 * and the status feed's view resolution consume the same walk and stop where they like.
 *
 * Capability classification deliberately does not gate membership. A managed-but-unsupported record stays a member so that the adoption path's classification gate
 * and its log-once remain reachable.
 *
 * Which devices this plugin projects into HomeKit is consumer policy, which is why it lives here rather than in the library - while the split into doors it must not
 * drift from is the library's own door rule, read through its exported door scopes and its expansion.
 *
 * @param state - The controller state to read membership from.
 *
 * @returns Each device record this plugin projects, in the order the walk reaches it.
 */
export function *membershipRecords(state: AccessState): Iterable<AccessStateDevice & { mac: string }> {

  // The plain device records the verdict projects as they stand, which leaves out a hub driving several doors, whose doors the expansion below contributes.
  for(const device of state.devices.values()) {

    if(isManagedRecord(device) && (membershipVerdict(device, state) === "member")) {

      yield device;
    }
  }

  // The doors of each hub driving several. The expansion spreads the hub's own fields onto each door, so the hub's managedness goes through the same read the plain
  // records take.
  for(const door of selectAccessPoints(state)) {

    if(isManagedRecord(door)) {

      yield door;
    }
  }
}

/**
 * The membership records this plugin projects into HomeKit: every record {@link membershipRecords} names, less any whose capabilities this plugin cannot
 * project. Membership admits a managed-but-unsupported record deliberately, so the adoption path's classification gate stays reachable; this is the
 * narrower walk the accessory-identity questions read - which accessory UUIDs membership can account for, and which hardware a cached accessory names -
 * so that a record with no HomeKit presence to justify can never hold on to an accessory, and that filter is stated here once.
 *
 * @param state - The controller state to read membership from.
 *
 * @returns Each projected record, in the order {@link membershipRecords} reaches it.
 */
export function *projectedRecords(state: AccessState): Iterable<AccessStateDevice & { mac: string }> {

  for(const device of membershipRecords(state)) {

    if(isSupportedAccessDevice(device)) {

      yield device;
    }
  }
}

/**
 * One member of the HomeKit membership: the record identity the client answers its handles by, beside the device identity the accessory is keyed by.
 */
export interface MembershipEntry {

  readonly id: string;
  readonly identity: DecoratedSerial;
}

/**
 * Create this controller's HomeKit membership selector - a memoized view of which devices the plugin should be tracking, each as the record it is read from and the
 * identity its accessory carries.
 *
 * The membership rule itself is {@link membershipRecords}, whose other consumers are the webUI's device list and the status feed's view resolution; what the
 * selector adds is the projection into entries and the memo. An entry is compared whole, so a record that comes to stand for another door wakes an observer as
 * surely as a record arriving or leaving, while the PREVIOUS array comes back whenever every entry is element-wise identical, so the store's
 * observation - which dedups by reference - never wakes on record churn. An `is_managed` flip moves the list itself, so an unmanaged hub becoming managed can
 * never have its wake suppressed by the memoization.
 *
 * Membership is a function of the devices, the doors and the topology root the state holds and nothing else, so a state carrying the very references the last walk
 * read answers that walk's array without walking again: the selector runs on every dispatch, and a dispatch that moves none of them costs a comparison of each.
 *
 * This is a factory rather than a shared selector because the memo is one slot per instance: a single module-level selector would be thrashed by two controllers'
 * interleaved stores, defeating the reference stability for both. Each controller creates its own and threads it to both the seed reconcile and the observe loop.
 *
 * @returns A membership selector instance.
 */
export function createMembershipSelector(): (state: AccessState) => readonly MembershipEntry[] {

  let devices: AccessState["devices"] | undefined;
  let doors: AccessState["doors"] | undefined;
  let previous: readonly MembershipEntry[] = [];
  let root: AccessState["root"] | undefined;

  return (state: AccessState): readonly MembershipEntry[] => {

    if((state.devices === devices) && (state.doors === doors) && (state.root === root)) {

      return previous;
    }

    devices = state.devices;
    doors = state.doors;
    root = state.root;

    const entries: MembershipEntry[] = [];

    for(const device of membershipRecords(state)) {

      entries.push({ id: device.unique_id, identity: deviceSerial(device) });
    }

    // Hand back the previous array when nothing about membership moved, which is what keeps an observer asleep through the record churn a busy controller produces.
    if(sameEntries(entries, previous, (entry, held) => (entry.id === held.id) && (entry.identity === held.identity))) {

      return previous;
    }

    previous = entries;

    return entries;
  };
}

/**
 * Resolve a device record by its record identity - the plain device records first, then the access-point expansion, which is where the doors of a hub driving
 * several live.
 *
 * Every consumer that turns a membership identity back into the record behind it reads this one statement: the controller's discovery walk and its membership
 * reconcile, and the status feed's liveness read, per-device observation, and row composition. The library memoizes the expansion against the hub record it was
 * built from, so a door's record comes back as the same object across churn that leaves its hub's record untouched.
 *
 * @param id    - The identity to resolve, as membership names it.
 * @param state - The controller state to resolve against.
 *
 * @returns The record, or `undefined` where the state holds none under that identity.
 */
export function deviceRecord(id: string, state: AccessState): AccessStateDevice | undefined {

  return state.devices.get(id) ?? selectAccessPoints(state).find(port => port.unique_id === id);
}

/**
 * Resolve a device record by a MAC address in any spelling. The two sides meet on the decorated serial, so a context carrying the colon-bearing spelling a
 * controller wrote when an accessory was created and a record carrying the library's spelling still name the same hardware, and a record that established no
 * hardware identity matches nothing - the honest answer rather than a name composed from an absent address. The population is the caller's to choose, which
 * is what lets the controller name an orphan from every record the state holds rather than from membership alone.
 *
 * @param mac     - The MAC address to resolve, in any spelling.
 * @param records - The records to resolve it against.
 *
 * @returns The first record naming that hardware, or `undefined` where none does.
 */
export function recordByMac(mac: string, records: Iterable<AccessStateDevice>): AccessStateDevice | undefined {

  const serial = serialForm(mac);

  for(const device of records) {

    if((device.mac !== undefined) && (serialForm(device.mac) === serial)) {

      return device;
    }
  }

  return undefined;
}

/**
 * Resolve a device record by the device identity an accessory was minted under, in any spelling. Every door of a multi-door hub names its hub's MAC address, so an
 * accessory recording its identity is named from the record that identity is composed from rather than from whichever record names the same hardware first, and a
 * door whose record has gone is named by nothing rather than by its hub.
 *
 * @param identity - The device identity to resolve, as an accessory's context records it.
 * @param records  - The records to resolve it against.
 *
 * @returns The first record composing that identity, or `undefined` where none does.
 */
export function recordByIdentity(identity: string, records: Iterable<AccessStateDevice>): AccessStateDevice | undefined {

  const serial = serialForm(identity);

  for(const device of records) {

    if(isManagedRecord(device) && (deviceSerial(device) === serial)) {

      return device;
    }
  }

  return undefined;
}

/* What current membership can claim in one pass: the accessory UUIDs it accounts for, and the hardware identities it projects - the decorated serial of each MAC
 * address, port-less, carrying the brand so a raw spelling can never enter the set.
 *
 * It is stated here rather than at either of its readers: a controller's own ownership predicate, asking what its membership accounts for, and the stranded
 * predicate, asking the same question of every configured controller's membership at once.
 */
export interface MembershipClaims {

  readonly serials: ReadonlySet<DecoratedSerial>;
  readonly uuids: ReadonlySet<string>;
}

/* The keys one controller answers by: the key it stamps its accessories with now, and the key it answered by before it learned its MAC address, which exists only
 * once a controller document has been read. The pair is stated once because its consumers - one controller's ownership verdict, and the stranded predicate over
 * every configured controller - must read the same keys or they can disagree about whose an accessory is.
 */
export interface ControllerOwnershipKeys {

  currentKey: string;
  priorKey: string | undefined;
}

/**
 * Which controller an accessory's context says it belongs to, against the key this controller answers by now and the key it answered by before it learned its MAC
 * address.
 *
 * A controller configured with a token alone keys its accessories by its configured address, because the controller document a MAC address comes from is
 * credential surface the published API does not serve. Once credentials are added, the same controller keys by its MAC address, and the accessories it adopted
 * under the address form are still its own...naming that case is what lets a caller keep them rather than reclaim them as orphans.
 *
 * An accessory carrying no key at all is nobody's, and that test comes first so an absent context can never match an absent prior key.
 *
 * Every key folds before it is compared, because a MAC address key is the controller's spelling of the day: the library stores it uppercase and colon-free, while
 * a cached context may carry the colon-bearing spelling the controller wrote when that accessory was created. A MAC address key therefore lands on the library's
 * form first, a hostname is case-insensitive by definition, and an IPv6 literal is not a MAC address at all, so the normalizer leaves its colons in place and only
 * its case folds. Folding compares identities rather than spellings, and it can never conflate two keys that name different things.
 *
 * The verdict classifies and nothing more. No caller rewrites a context from it: every accessory kept as a member is reconstructed at login, and construction
 * writes the context from the key the controller answers by then.
 *
 * An options object because all three arguments are strings of the same shape, and a positional swap would silently invert the verdict.
 *
 * @param options - The key the accessory's context carries, the key this controller answers by now, and the key it answered by before it learned its MAC address.
 *
 * @returns The ownership verdict.
 */
export function accessoryOwnership(options: { contextKey: string | undefined } & ControllerOwnershipKeys): AccessAccessoryOwnership {

  const { contextKey, currentKey, priorKey } = options;

  if(contextKey === undefined) {

    return "foreign";
  }

  const fold = (key: string): string => normalizeMacAddress(key).toLowerCase();
  const context = fold(contextKey);

  if(context === fold(currentKey)) {

    return "current";
  }

  return ((priorKey !== undefined) && (context === fold(priorKey))) ? "prior" : "foreign";
}

/**
 * Whether a cached accessory belongs to nothing this plugin is configured for: no configured controller answers for it by key, in any spelling, and no controller's
 * projected membership claims the device it names.
 *
 * This is the residual an individual controller cannot decide. Each controller's own ownership predicate is deliberately blind to an accessory another controller
 * keyed, which is what keeps two controllers configured in one plugin from reclaiming each other's accessories - so an accessory whose controller was replaced or
 * removed from the configuration is nobody's to act on, and lingers. Deciding it takes every controller's evidence at once, which is why the question is answered
 * here rather than at any one of them.
 *
 * The caller supplies evidence only from controllers whose identity is authoritative this session. A controller that never learned its own identity cannot say
 * which accessories are its own, and reading its silence as a verdict would strand accessories that are perfectly well accounted for.
 *
 * @param options - Every reporting controller's membership claims, the key the accessory's context carries, every configured controller's keys, the hardware
 *                  address the context names, and the accessory's own UUID.
 *
 * @returns `true` when nothing configured answers for the accessory.
 */
export function accessoryStranded(options: { claims: readonly MembershipClaims[]; contextKey: string | undefined;
  keys: readonly ControllerOwnershipKeys[]; mac: string | undefined; uuid: string; }): boolean {

  const { claims, contextKey, keys, mac, uuid } = options;

  // A key any configured controller answers by settles it: the accessory is somebody's, in whatever spelling the context was written.
  if(keys.some((key) => accessoryOwnership({ contextKey, currentKey: key.currentKey, priorKey: key.priorKey }) !== "foreign")) {

    return false;
  }

  const serial = (mac === undefined) ? undefined : serialForm(mac);

  // A device any controller projects settles it the other way: the hardware claim reads the context MAC address, the identity claim reads the UUID.
  return !claims.some((claim) => ((serial !== undefined) && claim.serials.has(serial)) || claim.uuids.has(uuid));
}

/**
 * Whether the evidence in hand is complete enough to reclaim anything: at least one controller is configured, every configured entry produced a controller, and
 * each of those controllers settled an authoritative identity this session.
 *
 * Each condition closes the fence for a reason of its own. With nothing configured there is no evidence at all to weigh an accessory against. A configuration entry
 * the platform skipped is an identity nothing can be attributed to, so the accessories it would have answered for would read as belonging to nobody. A controller
 * that never learned an authoritative identity is that same gap arriving later, and its accessories would be reclaimed for the sole reason that it could not speak.
 *
 * The zero-controllers condition is stated here rather than left to the caller. The plugin's own composition root never launches with nothing configured, so the
 * condition cannot fire there...it is written because a predicate that fails closed on its own is one a later consumer cannot mis-wire.
 *
 * @param options - How many controllers the configuration named, how many of them the platform constructed, and what each one's login settled about its identity.
 *
 * @returns `true` when every configured controller has reported an identity that can be answered for.
 */
export function reclaimFenceOpen(options: { configuredControllers: number; constructedControllers: number; outcomes: readonly AccessLoginOutcome[] }): boolean {

  const { configuredControllers, constructedControllers, outcomes } = options;

  return (configuredControllers > 0) && (configuredControllers === constructedControllers) && !outcomes.includes("unavailable");
}

/**
 * Whether a door's state carries positive evidence that a position sensor is wired to it.
 *
 * This is the accessory-creation evidence read for every hardware family the library derives facts for: an entry exists, it states a position, and that position is
 * not the controller's own report of an unwired sensor. An absent entry, or an entry silent on position, is "not established" - which is the absence of evidence
 * rather than evidence of absence, and creates no sensor.
 *
 * `dps_connected` is deliberately not consulted. The `dps` member is itself the position verdict and the connected flag its always-agreeing qualifier in every
 * observed shape, so keying on both would read one fact twice and invent a disagreement arm that nothing produces. The position vocabulary is likewise left open:
 * an unfamiliar value is the controller reporting something real, which is the library's own documented contract, so no closed-set check belongs here.
 *
 * @param entry - The door's state entry, or `undefined` when nothing has been established about the door.
 *
 * @returns `true` when the hardware positively reports a wired position sensor.
 */
export function hasDpsEvidence(entry: AccessDoorStateEntry | undefined): boolean {

  const position = entry?.dps;

  return (position !== undefined) && (position !== "none");
}

/**
 * Whether a hub's door position sensor is eligible to be modeled, family by family - the one statement of the eligibility switch every consumer of that question
 * reads, the hub's position reporting and the status feed's door row among them.
 *
 * Each door answers from what its own hardware establishes. A UA Gate's vehicle gate answers yes: its position is always reported, because the gate's opener
 * renders from it, so its sensor is offered wherever the user's selection keeps it. A UA Ultra answers from the library's terminal read of its position input,
 * where the duty its one input is assigned to stands in for the wiring pair that hardware never carries - an input serving request-to-exit duty is not a door
 * position sensor, whatever the door's state entry happens to carry. Where that read establishes neither verdict - no port extension, no readable duty, a duty
 * outside the two the library knows, or no numbered reading rows for it to key the family on - the Ultra falls back to the door-state model like every other
 * door, which is where every other door, a UA Gate's pedestrian door included, answers from through {@link hasDpsEvidence}.
 *
 * @param options - The device record and the door's state entry, `undefined` where nothing has been established about the door.
 *
 * @returns `true` when the door's own evidence supports modeling a door position sensor.
 */
export function dpsSensorEligible(options: { device: AccessStateDevice; entry: AccessDoorStateEntry | undefined }): boolean {

  const { device, entry } = options;

  if(isVehicleGate(device)) {

    return true;
  }

  return (device.device_type === "UA-ULTRA") ? (terminalInput(device, "dps").wired ?? hasDpsEvidence(entry)) : hasDpsEvidence(entry);
}

/**
 * What a door's lock member establishes about its lock - the one reading of that member the hub's lock and the status feed's lock row take, so HomeKit and the
 * settings page cannot disagree about a door. `locked` and `unlocked` are the condition as the library reports it, and `lock` and `unlock` are the same condition
 * in the official API's verbs. Any other value establishes nothing, an absent member included: a value outside this vocabulary is not a reading any surface can
 * show as locked or unlocked, and showing it as locked would be a guess.
 *
 * @param lock - The door's lock member, or `undefined` where its entry carries none.
 *
 * @returns `"locked"` or `"unlocked"`, or `undefined` where the member establishes neither.
 */
export function lockReading(lock: string | undefined): "locked" | "unlocked" | undefined {

  switch(lock) {

    case "lock":
    case "locked":

      return "locked";

    case "unlock":
    case "unlocked":

      return "unlocked";

    default:

      return undefined;
  }
}

/**
 * What a door's position member establishes about where the door stands - the one reading of that member the hub's position sensor, a garage door opener
 * rendering from that position and the status feed's door row take, as {@link lockReading} is for the lock. `open` reads open, and `close` and `closed` read
 * closed. Any other value establishes nothing, an absent member included: `none` is the controller reporting an unwired sensor rather than a position, and a
 * value outside this vocabulary is not a position any surface can show as open or closed without guessing.
 *
 * @param dps - The door's position member, or `undefined` where its entry carries none.
 *
 * @returns `"open"` or `"closed"`, or `undefined` where the member establishes neither.
 */
export function positionReading(dps: string | undefined): "closed" | "open" | undefined {

  switch(dps) {

    case "open":

      return "open";

    case "close":
    case "closed":

      return "closed";

    default:

      return undefined;
  }
}

/**
 * What a lock or unlock command should carry, given how the user configured the door's lock delay.
 *
 * The mapping is total over its whole input space, so the safety of a lock command is owned here, where it is tested, rather than resting on a guard somewhere
 * else. A door left on the default has no rule governing it at all: unlocking it is the momentary unlock, and locking it is the `lock_now` rule, which locks the
 * door at once. Once an interval is configured, locking resets the door to its own schedule, an interval of zero is an unlock with no end, and any other interval holds
 * the door unlocked for exactly that many MINUTES.
 *
 * Every verb this produces is expressible on the Access application's own endpoint for the door the hub's handle drives, so the mapping needs no official API path
 * and works on a credential-only client.
 *
 * The interval arriving here is the hub's already-normalized configuration reading: a negative configured value is clamped to `undefined` where the option is read,
 * so the domain is a non-negative whole number or nothing at all. That is stated rather than re-validated, so there is one place the normalization lives.
 *
 * An options object because both arguments would otherwise be positional values of unrelated meaning, and a swap would silently invert the command.
 *
 * @param options - The configured delay interval in minutes, or `undefined` for the default, and whether the command is a lock.
 *
 * @returns The decision the caller should act on.
 */
export function lockCommandRule(options: { delayInterval: number | undefined; isLocking: boolean }): LockCommandDecision {

  const { delayInterval, isLocking } = options;

  // A door on the default momentary unlock has no schedule of ours to reset, so locking it asks Access to lock it at once.
  if(delayInterval === undefined) {

    return isLocking ? { kind: "rule", rule: { type: "lock_now" } } : { kind: "unlock" };
  }

  // Locking under any configured interval puts the door back on its own schedule, which is what locks it now.
  if(isLocking) {

    return { kind: "rule", rule: { type: "reset" } };
  }

  // Zero is an unlock the user wants no end to, which the rule vocabulary spells as a verb of its own rather than as a duration.
  if(delayInterval === 0) {

    return { kind: "rule", rule: { type: "keep_unlock" } };
  }

  return { kind: "rule", rule: { interval: delayInterval, type: "custom" } };
}

/* How a hub's door is presented in HomeKit, as the choices the settings page offers. The service values are the HomeKit services the door is configured as, spelled as
 * the option value a user writes, such as Enable.Hub.Door.Service=GarageDoorOpener, and the automatic choice defers to the hardware: a UA Gate's vehicle gate
 * presents as a garage door opener and every other door as a lock.
 */
export const doorServiceChoices = [

  { label: "Automatic", value: "Automatic" },
  { label: "Lock", value: "Lock" },
  { label: "Garage door opener", value: "GarageDoorOpener" }
] as const satisfies readonly FeatureOptionChoice[];

// The HomeKit service a hub's door is configured as, once the automatic choice has been resolved against the hardware.
export type DoorServiceType = Exclude<typeof doorServiceChoices[number]["value"], "Automatic">;

/**
 * Resolve the configured door service choice against the hardware: an explicit service is taken as chosen, and anything else - the automatic choice, nothing
 * configured, or text the catalog does not offer - defers to the hardware's own default, a garage door opener for a UA Gate's vehicle gate and a lock for every
 * other door, the gate's pedestrian door among them.
 *
 * @param options - The configured choice, or `null` or `undefined` where none resolves, and the hub's device record.
 *
 * @returns The service to configure the door as.
 */
export function resolveDoorService(options: { choice: Nullable<string | undefined>; device: AccessStateDevice }): DoorServiceType {

  const { choice, device } = options;

  if((choice === "Lock") || (choice === "GarageDoorOpener")) {

    return choice;
  }

  return isVehicleGate(device) ? "GarageDoorOpener" : "Lock";
}

/* Access methods available to us for readers. The `method` column is the library's own name for each method: the access method state model is keyed by it, the
 * library's readers of the record's configuration rows and of the official settings answer in it, and a switch write names the method by it. Which keys a method
 * spans on each surface, and which endpoint each write path takes, are the library's knowledge, so the catalog names the method and nothing more. The `choice`
 * column is the spelling a user's selection stores, and with `name` it is what the settings page offers. The `satisfies` clause compile-checks the `method` column
 * against the library's vocabulary while `as const` keeps the literal inference each column's readers rely on.
 *
 * The catalog lives in this leaf rather than beside the switches it drives because every consumer of the access method vocabulary reads this one catalog rather
 * than restating it: the hub's access method switches, and the webUI status feed's access methods row. The feed runs inside the Config UI X child process and
 * keeps out of the HomeKit device graph, so a catalog that lived beside the switches would have to be restated for the feed - and a restated catalog is exactly
 * the divergence a device's switches and its status row must never have between them.
 */
export const accessMethods = [

  { capability: "identity_face_unlock", choice: "Face", method: "face", name: "Face Unlock",
    subtype: AccessReservedNames.SWITCH_ACCESSMETHOD_FACE },
  { capability: "hand_wave", choice: "Hand", method: "wave", name: "Hand Wave",
    subtype: AccessReservedNames.SWITCH_ACCESSMETHOD_HAND },
  { capability: [ "mobile_unlock_ver2", "support_mobile_unlock" ], choice: "Mobile", method: "mobile", name: "Mobile",
    subtype: AccessReservedNames.SWITCH_ACCESSMETHOD_MOBILE },
  { capability: "nfc_card_easy_provision", choice: "NFC", method: "nfc", name: "NFC",
    subtype: AccessReservedNames.SWITCH_ACCESSMETHOD_NFC },
  { capability: "pin_code", choice: "PIN", method: "pin", name: "PIN",
    subtype: AccessReservedNames.SWITCH_ACCESSMETHOD_PIN },
  { capability: "qr_code", choice: "QR", method: "qr", name: "QR Code",
    subtype: AccessReservedNames.SWITCH_ACCESSMETHOD_QR },
  { capability: "support_apple_pass", choice: "TouchPass", method: "touchPass", name: "TouchPass",
    subtype: AccessReservedNames.SWITCH_ACCESSMETHOD_TOUCHPASS }
] as const satisfies readonly { capability: string | readonly string[]; choice: string; method: AccessMethod; name: string; subtype: string }[];

/**
 * Whether a device's capabilities carry a capability, stated in whichever form a catalog entry uses: a single flag, or a family where any member counts. The
 * hub's own capability reads, the status feed's row, and the settings page's list all answer through it, so what a device offers is never decided more than once.
 *
 * @param device     - The device record.
 * @param capability - The capability flag or family.
 *
 * @returns True when the device carries the capability.
 */
export function deviceHasCapability(device: AccessStateDevice, capability: string | readonly string[]): boolean {

  return Array.isArray(capability) ? capability.some((entry: string) => device.capabilities.includes(entry)) : device.capabilities.includes(capability as string);
}

/**
 * The access methods a reader's switches can be selected from, as the choices the settings page offers: every method the catalog knows, or only the ones a
 * device reports the capability for. The value is the method's own choice spelling and the label its display name, both from the one catalog the switches and
 * the status row read.
 *
 * @param device - The device whose capabilities narrow the list, or `undefined` for the whole catalog.
 *
 * @returns The choices, in the catalog's order.
 */
export function accessMethodChoices(device?: AccessStateDevice): FeatureOptionChoice[] {

  return accessMethods.filter(method => (device === undefined) || deviceHasCapability(device, method.capability))
    .map(method => ({ label: method.name, value: method.choice }));
}

/* What a choice function is handed to narrow its list: the two members of a device record that decide whether a member is offered. The narrowest shape both of the
 * settings page's device surfaces can supply is what is asked for: the hardware type every record carries, which names the model a door of a multi-door hub shares
 * with its hub, and the capabilities.
 */
type ChoiceDevice = Pick<AccessStateDevice, "capabilities" | "device_type">;

/* The contact sensors a hub offers, each with the hub models that drive it. One selection stands for the family, so this table is what the settings page narrows
 * to the hub in view, what the catalog publishes as its whole domain, and what the hub itself reads its selection against.
 *
 * The values are capitalized short names, exactly as the access-method choices are, because a value is what a user types into config.json.
 */
const hubSensors = [

  { label: "Door position sensor", models: [ "UA Ultra", "UA Hub", "UA Hub Door Mini", "UA Gate", "UA Retrofit Hub 2" ], value: "DPS" },
  { label: "Remote release", models: ["UA Hub"], value: "REL" },
  { label: "Request to enter", models: ["UA Hub"], value: "REN" },
  { label: "Request to exit", models: [ "UA Ultra", "UA Hub", "UA Hub Door Mini" ], value: "REX" }
] as const satisfies readonly { label: string; models: readonly AccessModelKey[]; value: string }[];

// The sensor member names as a type of their own, so a member spelled wrong or cased wrong where the hub tests its selection is a compile error rather than a
// sensor that silently never appears.
export type HubSensorName = typeof hubSensors[number]["value"];

/**
 * The models a sensor is driven by, read off the table above so the logging categories below name the hardware their own sensors name rather than restating a
 * model list that could drift from it. The value column is unique, so exactly one row matches and its models are the whole answer.
 *
 * @param member - The sensor member to read.
 *
 * @returns The models that drive it.
 */
function sensorModels(member: HubSensorName): readonly AccessModelKey[] {

  return hubSensors.flatMap(sensor => (sensor.value === member) ? sensor.models : []);
}

/* The event categories a hub logs, each narrowed by the hardware that produces the events. The terminal-input categories take their models from the sensor of the
 * same name, and the two that describe something no model list distinguishes - a doorbell call and a lock transition - are gated on the capability instead.
 */
const logEvents = [

  { capability: "door_bell", label: "Doorbell", value: "Doorbell" },
  { label: "Door position sensor", models: sensorModels("DPS"), value: "DPS" },
  { capability: "is_hub", label: "Lock", value: "Lock" },
  { label: "Remote release", models: sensorModels("REL"), value: "REL" },
  { label: "Request to enter", models: sensorModels("REN"), value: "REN" },
  { label: "Request to exit", models: sensorModels("REX"), value: "REX" }
] as const satisfies readonly { capability?: string; label: string; models?: readonly AccessModelKey[]; value: string }[];

// The event member names as a type of their own, for the same reason the sensor names are one: every logging site names its category as a literal, checked here.
export type LogEventName = typeof logEvents[number]["value"];

/* Whether a member is offered for a device, on the settings page's own rule: a member gated on a capability is offered where the device reports it, and one gated
 * on models where the device's hardware model is among them. The hardware model is read from the device type rather than from the display model, because a door
 * unifi-access splits out of a multi-door hub carries its port in its display model and its hub's hardware in its type. With no device there is nothing to narrow
 * against, which is the global and controller views' answer and the answer the hub's own reads take.
 *
 * @param device - The device to narrow against, or `undefined` for every member.
 * @param member - The member's capability gate, its model gate, or neither.
 *
 * @returns True when the member belongs in the list.
 */
function memberOffered(device: ChoiceDevice | undefined, member: { capability?: string; models?: readonly AccessModelKey[] }): boolean {

  if(device === undefined) {

    return true;
  }

  if(member.capability !== undefined) {

    return device.capabilities.includes(member.capability);
  }

  return member.models?.includes(officialDeviceModel(device.device_type) as AccessModelKey) === true;
}

/**
 * The contact sensors a hub's list can be selected from, as the choices the settings page offers: every sensor the table knows, or only the ones this hub's model
 * drives.
 *
 * @param device - The device whose model narrows the list, or `undefined` for the whole table.
 *
 * @returns The choices, in the table's order.
 */
export function hubSensorChoices(device?: ChoiceDevice): FeatureOptionChoice[] {

  return hubSensors.filter(sensor => memberOffered(device, sensor)).map(sensor => ({ label: sensor.label, value: sensor.value }));
}

/**
 * The event categories a hub's logging list can be selected from, on the same terms the sensor list is offered.
 *
 * @param device - The device whose model and capabilities narrow the list, or `undefined` for the whole table.
 *
 * @returns The choices, in the table's order.
 */
export function logEventChoices(device?: ChoiceDevice): FeatureOptionChoice[] {

  return logEvents.filter(event => memberOffered(device, event)).map(event => ({ label: event.label, value: event.value }));
}

/**
 * The hub models the sensor list is offered on: every model any member of the table names, in the order the table first names it. The catalog publishes this as
 * the sensor option's model scope, so a member added to the table brings its hardware with it rather than leaving the whole row hidden for that model.
 *
 * @returns The models, deduplicated, in first-seen order.
 */
export function hubSensorModels(): AccessModelKey[] {

  return [...new Set(hubSensors.flatMap(sensor => sensor.models))];
}

/**
 * What the doorbell trigger switch should do with a HomeKit write, given whether an official path exists and whether the doorbell is currently ringing.
 *
 * The switch mirrors ring truth, so a write agreeing with the mirror asks for what is already true and does nothing. With an official path, a disagreeing write is
 * the manual direction: on while quiet rings, off while ringing cancels. Without one, nothing can ring or cancel, so a disagreeing write is unavailable and the
 * caller surfaces why, while an agreeing one stays a quiet no-op rather than an error about something the user never asked to change.
 *
 * @param options - Whether the official API is available, whether the doorbell is ringing, and the value HomeKit wrote.
 *
 * @returns The action the caller should take.
 */
export function doorbellTriggerAction(options: { officialAvailable: boolean; ringing: boolean; value: boolean }): "cancel" | "none" | "ring" | "unavailable" {

  const { officialAvailable, ringing, value } = options;

  // A write that agrees with the mirrored ring state asks for what is already true, whichever paths exist.
  if(value === ringing) {

    return "none";
  }

  if(!officialAvailable) {

    return "unavailable";
  }

  return value ? "ring" : "cancel";
}

/**
 * The door guards a doorbell's ring filter can name, as the choices the settings page offers: one per guard the door lists, labeled by the user's name where the
 * official users census carries it and by the bare identifier otherwise. A door whose guards are unknown - the official listing carries no door guards, so a
 * token-only client knows none, and a door listing none reads the same - offers every user the census carries instead, since any of them may be the guard a ring will
 * name; a deactivated user is left out there, because the controller no longer calls one, while a guard the door itself lists is offered whatever their status.
 *
 * The value is always the user's identifier, which is what a ring's guard list carries and what the filter matches; the label is only ever what the user reads.
 *
 * @param options - The guard identifiers the door lists, or `undefined` where no census carries them, and the official users census, empty where no token reaches it.
 *
 * @returns The choices, in the door's order where the door named them and by label otherwise.
 */
export function doorGuardChoices(options: { guardIds: readonly string[] | undefined; users: readonly AccessOfficialUser[] }): FeatureOptionChoice[] {

  const { guardIds, users } = options;

  // What a user is called on the settings page: the first name the census carries, falling back to the identifier the ring will name.
  const labelFor = (user: AccessOfficialUser): string => [ user.full_name, user.alias, user.username ].find(name => name.length > 0) ?? user.id;

  if(!guardIds?.length) {

    return users.filter(user => user.status !== "DEACTIVATED").map(user => ({ label: labelFor(user), value: user.id }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  const byId = new Map(users.map(user => [ user.id, user ]));

  return [...new Set(guardIds)].filter(id => id.length > 0).map(id => {

    const user = byId.get(id);

    return { label: user ? labelFor(user) : id, value: id };
  });
}

/**
 * Whether a doorbell ring should reach HomeKit, given the configured door guard filter and the guard ids the ring carries.
 *
 * True when the filter is empty (no filtering is configured), when any of the ring's guard ids is in the filter, or when the ring carries no guard ids at all.
 * The last arm is deliberately fail-open: a ring the controller did not attribute to any door guard is unclassifiable, and a filter must never turn an
 * unclassifiable ring into a silenced doorbell...a missed visitor costs more than an extra chime, and hardware or topology classes whose rings carry no guard ids
 * would otherwise go permanently silent the moment any filter is configured.
 *
 * @param options - The configured filter ids and the guard ids the ring carries.
 *
 * @returns `true` when the ring should be handled.
 */
export function doorbellRingAllowed(options: { filter: readonly string[]; guardIds: readonly string[] }): boolean {

  const { filter, guardIds } = options;

  return (filter.length === 0) || (guardIds.length === 0) || guardIds.some(id => filter.includes(id));
}

/**
 * The identifier of the doorbell-capable reader attached to a hub, or `null` where the hub has none.
 *
 * The controller's doorbell endpoint addresses the reader that carries the call surface, while the trigger switch projects from the hub that reader hangs off, so
 * ringing means resolving one to the other. The walk reads the same `connected_uah_id` linkage the ring handler reads in the opposite direction, and it settles on
 * `remote_view` because that is the capability the controller's own ring rail is named for...a reader that can be called carries it, and a reader that cannot does
 * not.
 *
 * First match wins. A single-door hub offers one call surface in every observed topology, so ranking candidates would invent a distinction the hardware does not
 * make. A door of a hub driving several shares its hub with its sibling doors' readers, so it names its own door as well, and only a reader placed at that door
 * answers for it. There is deliberately no managedness or reachability filter either: a ring that fails loudly against a reader the controller cannot reach tells
 * the user more than a silent verdict that the hub has no doorbell at all.
 *
 * @param options - The device records to search, the hardware address of the hub whose reader is wanted, and, for one door of a hub driving several, that door.
 *
 * @returns The reader's identifier, or `null` where no doorbell-capable reader is attached to the hub, or to the door where one is named.
 */
export function doorbellReaderId(options: { devices: Iterable<AccessStateDevice>; doorId?: string; hubId: string }): Nullable<string> {

  const { devices, doorId, hubId } = options;

  for(const device of devices) {

    if((device.connected_uah_id === hubId) && device.capabilities.includes("remote_view") && ((doorId === undefined) || (device.location_id === doorId))) {

      return device.unique_id;
    }
  }

  return null;
}

/**
 * Whether a record is one this controller manages and can be addressed by. These are the two conditions discovery has always skipped silently: a device the
 * controller does not manage is not ours to project, and a device with no hardware identity has nothing an accessory identity can be derived from.
 *
 * The hardware identity is optional on a stored record, because the official API's inventory names a device by an identifier that is not always address-shaped and
 * the projection leaves the member absent where it is not. This predicate is therefore the plugin's one narrowing of a record to an addressable one: every site
 * that needs the identity - membership, adoption, the accessory UUID, the decorated serial - establishes it here rather than asserting it for itself.
 *
 * @param device - The device record to test.
 *
 * @returns `true` when the record is managed and carries a hardware identity, narrowing it to a record whose identity can be read.
 */
export function isManagedRecord(device: AccessStateDevice): device is AccessStateDevice & { mac: string } {

  return device.is_managed && Boolean(device.mac);
}

/**
 * Whether a device's live record vouches for the device, the one rule HomeKit's refusal, the MQTT availability statements and the settings panel's label all read: a
 * record that is adopted, connected, managed and online. A record gone reads false, because a device that has left the controller's state is one nobody can vouch for,
 * whatever it last said.
 *
 * @param record - The device's live record, or undefined where the record has left the state.
 *
 * @returns `true` when the record stands and every flag it carries reads true.
 */
export function recordAvailable(record: AccessStateDevice | undefined): boolean {

  return ([ "is_adopted", "is_connected", "is_managed", "is_online" ] as const).every(key => record?.[key] === true);
}

/* What the webhook port setting resolves to. A setting that is absent or turned off is the default, silently: nothing was said. A setting that is present and a whole
 * number from 1 to 65535 is the port, with 0 refused because an ephemeral port cannot be registered. Anything else present is invalid, answered as the default with
 * the value that was rejected, so the one reader can say so once, at read time, rather than each controller discovering it when the listener refuses to bind.
 */
export type AccessWebhookPortResolution = { readonly port: number; readonly source: "configured" | "default" } |
  { readonly port: number; readonly source: "invalid"; readonly value: string };

/**
 * Resolve the webhook port setting: a whole number from 1 to 65535 as written, the default for a setting that is absent or turned off, and the default with the
 * rejected value for anything else.
 *
 * @param value - The setting's raw value: the string as configured, `undefined` when absent, `null` when turned off.
 *
 * @returns The port to bind and where it came from.
 */
export function resolveWebhookPort(value: Nullable<string | undefined>): AccessWebhookPortResolution {

  if((value === undefined) || (value === null) || (value.trim() === "")) {

    return { port: ACCESS_WEBHOOK_PORT, source: "default" };
  }

  const text = value.trim();

  // A port is digits alone: no sign, no decimal point, no exponent, and nothing a looser numeric parse would quietly accept.
  if(!/^\d{1,5}$/.test(text)) {

    return { port: ACCESS_WEBHOOK_PORT, source: "invalid", value: text };
  }

  const port = Number.parseInt(text, 10);

  // 0 asks the operating system for an ephemeral port, which changes on every start and can never be the port a registration tells the controller to deliver to, so
  // the first port a setting can name is 1 and the last is 65535.
  if((port < 1) || (port > 65535)) {

    return { port: ACCESS_WEBHOOK_PORT, source: "invalid", value: text };
  }

  return { port, source: "configured" };
}

/**
 * The path one controller's webhook endpoint registers under: the shared prefix followed by that controller's configured address, percent-encoded.
 *
 * Keying the path on the configured address rather than on anything the controller reports is what lets a controller find its own registration again on a client
 * that has learned nothing about itself yet, which is every token-only client. Encoding matters for an IPv6 literal, whose colons are not path characters.
 *
 * @param address - The controller's configured address.
 *
 * @returns The path.
 */
export function webhookEndpointPath(address: string): string {

  return ACCESS_WEBHOOK_PATH_PREFIX + encodeURIComponent(address);
}

/**
 * The URL a controller should deliver to: this host as that controller can reach it, the listener's port, and the controller's own path.
 *
 * An IPv6 literal is bracketed, which is what makes the authority parseable at all - without brackets its colons read as the port separator.
 *
 * @param options      - The composition's inputs.
 * @param options.host - The address this plugin is reachable on from the controller.
 * @param options.path - The path this controller's endpoint registers under.
 * @param options.port - The port the listener is bound to.
 *
 * @returns The endpoint URL.
 */
export function webhookEndpointUrl(options: { host: string; path: string; port: number }): string {

  const { host, path, port } = options;

  return "http://" + ((isIP(host) === 6) ? ("[" + host + "]") : host) + ":" + port.toString() + path;
}

/**
 * Every registration the controller already holds at one path.
 *
 * The match is on the path alone and never on the whole URL. This controller's own path is derived from its configured address, which is knowledge the plugin has
 * before it connects...so matching that way finds the registration again even when the host in it has changed since, which is what lets a moved Homebridge host
 * be rewritten in place instead of piling a second record beside the first. A record whose endpoint does not parse as a URL matches nothing, because there is no
 * path in it to compare.
 *
 * @param options          - The search inputs.
 * @param options.existing - Every registration the controller currently holds.
 * @param options.path     - The path to match.
 *
 * @returns The matching registrations, in the order the controller listed them.
 */
export function webhookRegistrations(options: { existing: readonly AccessOfficialWebhookEndpoint[]; path: string }): readonly AccessOfficialWebhookEndpoint[] {

  const { existing, path } = options;

  return existing.filter(endpoint => URL.parse(endpoint.endpoint)?.pathname === path);
}

/**
 * What to do about this controller's registration, decided from what it already holds.
 *
 * The first record at our path is the one acted on and every further record at the same path is stale. A first record that agrees with what we want in endpoint,
 * name, and event set is taken as it stands - which keeps the secret the controller minted, and is what makes a restart cost the controller nothing.
 *
 * The event comparison is order-independent, because the order a controller lists events back in is not a difference worth rewriting a registration over.
 *
 * @param options          - The decision's inputs.
 * @param options.desired  - The registration this plugin wants to hold.
 * @param options.existing - Every registration the controller currently holds.
 * @param options.path     - The path this controller's endpoint registers under.
 *
 * @returns The plan.
 */
export function webhookRegistrationPlan(options: { desired: AccessOfficialWebhookEndpointWrite; existing: readonly AccessOfficialWebhookEndpoint[];
  path: string; }): WebhookRegistrationPlan {

  const { desired, existing, path } = options;
  const [ first, ...stale ] = webhookRegistrations({ existing, path });

  if(first === undefined) {

    return { kind: "create", stale };
  }

  const wanted = new Set(desired.events);
  const sameEvents = (first.events.length === desired.events.length) && first.events.every(event => wanted.has(event));
  const matches = (first.endpoint === desired.endpoint) && (first.name === desired.name) && sameEvents;

  return { endpoint: first, kind: matches ? "reuse" : "update", stale };
}

/**
 * Every registration this plugin left on a controller under an address none of its configured controllers answers for.
 *
 * A controller the user re-addresses leaves its old registration behind, because the reconcile keys on the configured address and so looks only at the new path.
 * Nothing points at the leftover and nothing else will ever clear it. This search is what finds them, and it is deliberately narrow: a record qualifies only when
 * it sits under this plugin's own path prefix, at a path no configured controller claims, and at the authority this plugin's own listener answers on. The
 * authority test is what keeps a second Homebridge install's registrations out of the result - two installs can serve one controller, and theirs carry the same
 * prefix and the same paths at a different host or port.
 *
 * The authority is read back off a URL composed through the same builder every registration is written with, rather than spelled here, so the IPv6 bracketing
 * stays stated in one place. A host that composes nothing parseable yields an authority no record can equal, which selects nothing...the safe answer for a
 * question about deletion. A record whose own endpoint does not parse likewise matches nothing, exactly as the path search treats it.
 *
 * @param options                     - The search inputs.
 * @param options.configuredAddresses - The address of every controller this plugin is configured for.
 * @param options.existing            - Every registration the controller currently holds.
 * @param options.host                - The address this plugin is reachable on from the controller.
 * @param options.port                - The port the listener is bound to.
 *
 * @returns The orphaned registrations, in the order the controller listed them.
 */
export function orphanedWebhookRegistrations(options: { configuredAddresses: readonly string[]; existing: readonly AccessOfficialWebhookEndpoint[]; host: string;
  port: number; }): readonly AccessOfficialWebhookEndpoint[] {

  const { configuredAddresses, existing, host, port } = options;

  const ours = URL.parse(webhookEndpointUrl({ host, path: ACCESS_WEBHOOK_PATH_PREFIX, port }))?.host;
  const claimed = new Set(configuredAddresses.filter(address => address).map(address => webhookEndpointPath(address)));

  return existing.filter(endpoint => {

    const parsed = URL.parse(endpoint.endpoint);

    // A record we cannot parse carries neither a path nor an authority to judge, so it is never ours to remove.
    if(!parsed) {

      return false;
    }

    return parsed.pathname.startsWith(ACCESS_WEBHOOK_PATH_PREFIX) && !claimed.has(parsed.pathname) && (parsed.host === ours);
  });
}

/**
 * The signature a delivery carries, read out of the headers Node parsed for it.
 *
 * Only a string is a signature. Node comma-joins an ordinary header sent more than once into a single string, so a repeated `signature` arrives as one joined
 * value that fails verification downstream rather than reaching anything as two candidates. The array shape belongs to the handful of headers Node collects
 * that way and never carries a signature on a real round trip, and the branch answering `undefined` for it is here because `IncomingHttpHeaders` types every
 * value as a string, an array of strings, or nothing at all...answering that type completely is what this does rather than casting a shape away.
 *
 * @param headers - The delivery's headers as Node parsed them.
 *
 * @returns The signature when the header is a string, and `undefined` when it is absent or arrived in the array shape.
 */
export function webhookSignatureHeader(headers: IncomingHttpHeaders): string | undefined {

  const header = headers["signature"];

  return (typeof header === "string") ? header : undefined;
}

/**
 * Whether a delivery's signed moment is close enough to this host's clock to act on.
 *
 * The comparison is two-sided deliberately. A delivery from the future is as suspect as a stale one, and a controller whose clock runs ahead of the Homebridge
 * host's produces exactly that, so a past-only check would quietly accept anything a forger cared to date forward.
 *
 * @param options                  - The freshness inputs.
 * @param options.nowMs            - This host's clock reading, in milliseconds.
 * @param options.timestampSeconds - The moment the signature established, in unix seconds.
 * @param options.windowMs         - How far apart the two may be.
 *
 * @returns `true` when the delivery is fresh.
 */
export function webhookDeliveryFresh(options: { nowMs: number; timestampSeconds: number; windowMs: number }): boolean {

  const { nowMs, timestampSeconds, windowMs } = options;

  return Math.abs(nowMs - (timestampSeconds * 1000)) <= windowMs;
}

/**
 * Who opened a door and how, read out of one unlock delivery.
 *
 * The actor is read through a single null check, because a delivery either attributes the action to someone or does not, and its name and its kind are two halves
 * of that one answer rather than two independent questions.
 *
 * @param delivery - The unlock delivery.
 *
 * @returns The attribution.
 */
export function unlockAttribution(delivery: AccessUnlockDelivery): AccessUnlockAttribution {

  const { actor, object } = delivery.data;
  const attributed = actor !== null;

  return {

    actor: attributed ? actor.name : null,
    // The webhook channel spells the API-caller actor with a hyphen where the notification socket spells it with an underscore, and the library's own normalizer
    // is what makes the two one spelling here.
    actorType: attributed ? normalizeActorType(actor.type) : null,
    method: object.authentication_type,
    policy: object.policy_name.length ? object.policy_name : null,
    reader: object.reader_id.length ? object.reader_id : null,
    result: object.result,
    time: object.time
  };
}

/**
 * Whether an unlock delivery reports the door opened rather than an attempt the controller refused. The webhook names the outcome in its result, and only a granted
 * one is an unlock: the sentence a person reads turns on it, and so does whether a door whose lock Access does not report is treated as unlocked.
 *
 * @param attribution - What the delivery reported.
 *
 * @returns `true` for a granted unlock.
 */
export function unlockGranted(attribution: AccessUnlockAttribution): boolean {

  return attribution.result === "Access Granted";
}

/**
 * One unlock delivery as a sentence fit to show a person.
 *
 * The result decides the verb and the preposition together: a granted unlock happened "by" someone, while a refused one was attempted "for" them. An unattributed
 * unlock drops the clause entirely rather than naming an empty someone, and the parenthetical carries how the door was addressed - the library's plain-English
 * gloss where its vocabulary has one, the raw wire token otherwise - with the policy that governed it where one did.
 *
 * @param options             - The sentence's inputs.
 * @param options.attribution - What the delivery reported.
 * @param options.door        - The door's name, as the delivery named it.
 *
 * @returns The sentence.
 */
export function describeUnlock(options: { attribution: AccessUnlockAttribution; door: string }): string {

  const { attribution, door } = options;
  const granted = unlockGranted(attribution);
  const actor = (attribution.actor === null) ? "" : (" " + (granted ? "by" : "for") + " " + attribution.actor);
  const policy = (attribution.policy === null) ? "" : (", policy: " + attribution.policy);

  return door + " " + (granted ? "unlocked" : "unlock refused") + actor + " (" + (ACCESS_AUTHENTICATION_TYPES[attribution.method] ?? attribution.method) +
    policy + ").";
}

/**
 * How a doorbell call ended, in words fit to show a person.
 *
 * The glosses are the library's own table, read through rather than restated, so a code whose meaning is revised upstream reaches the log without an edit here. A
 * code the table does not carry still says something honest - that the call ended, and what the controller called it - rather than nothing at all.
 *
 * @param reasonCode - The reason code the delivery carried.
 *
 * @returns The outcome sentence.
 */
export function doorbellOutcome(reasonCode: number): string {

  return ACCESS_DOORBELL_REASON_CODES[reasonCode] ?? ("The call ended (reason code " + reasonCode.toString() + ").");
}
