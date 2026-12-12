/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * hub.ts: Unified hub and reader device class for UniFi Access.
 */
import { ACCESS_DEVICE_UPDATE_EVENT, ACCESS_REMOTE_UNLOCK_EVENT, ACCESS_WIRED_DOORBELL_RING_EVENT } from "../controller/events.ts";
import { ACCESS_GARAGE_TRANSITION_DURATION, ACCESS_UNLOCK_ACTOR, ACCESS_WEBHOOK_EVENTS } from "../settings.ts";
import { AccessAbortedError, AccessCapabilityError, AccessClient, AccessDeclinedError, accessMethodStates, deviceAccessMethodStates, gateSetup, isHub,
  isReader, isTamperCapable, isWiredDoorbellRing, tamperState, terminalInput } from "unifi-access";
import type { AccessDevice as AccessDeviceProjection, AccessDoorStateEntry, AccessEventPacket, AccessGateSetup, AccessHub as AccessHubProjection, AccessLockRule,
  AccessMethod, AccessOfficialDoorEntryMethod, AccessOfficialDoorUnlockActor, AccessStateDevice, AccessTerminalInput, AccessTerminalInputFacts } from "unifi-access";
import type { CharacteristicValue, Service } from "homebridge";
import type { DoorServiceType, HubSensorName, LogEventName } from "../policy.ts";
import { accessMethodChoices, accessMethods, describeUnlock, deviceHasCapability, doorRole, doorbellOutcome, doorbellReaderId, doorbellRingAllowed,
  doorbellTriggerAction, dpsSensorEligible, hubSensorChoices, isVehicleGate, lockCommandRule, lockReading, logEventChoices, positionReading, resolveDoorService,
  unlockAttribution, unlockGranted } from "../policy.ts";
import { capabilityGate, findService, formatErrorMessage, getServiceName, guardedDispatch, presenceChanged, updateServices,
  validCharacteristic } from "homebridge-plugin-utils";
import type { AccessAccessory } from "../types.ts";
import type { AccessConsumedWebhookDelivery } from "./device.ts";
import type { AccessController } from "../controller/controller.ts";
import { AccessDevice } from "./device.ts";
import { AccessReservedNames } from "../types.ts";
import type { AcquireServiceResult } from "homebridge-plugin-utils";
import { mqttTopics } from "../mqtt.ts";

/* The access method state a reader's switches read, one model per device serving both client identities. The values map is keyed by the library's name for each
 * method and holds whether each method is enabled. Seeding is what gates switch existence: an unseeded device keeps whatever services it has and creates none,
 * because absence of knowledge is not knowledge of absence, while a seeded device creates and retires switches from what the model actually holds.
 *
 * The unseeded and seeding phases carry whether the current streak of refused settings reads has been announced: the refusal that opens a streak warns, and every
 * retry inside it inherits the mark and stays silent. A seeded model carries no such member, so reaching seeded ends the streak by construction.
 */
type AccessMethodState = { readonly phase: "seeding"; readonly refused: boolean } | { readonly phase: "seeded"; readonly values: Map<AccessMethod, boolean> } |
  { readonly phase: "unseeded"; readonly refused: boolean };

// The unseeded state every device starts from, with nothing read and no refusal announced. A transition always replaces the whole field and no site mutates this
// object, so one instance serves every device.
const ACCESS_METHOD_UNSEEDED: AccessMethodState = { phase: "unseeded", refused: false };

/* The dry contact inputs that share one shape: a wiring-evidence gate, a state reading, and an MQTT tail of their own. Each input's HomeKit-facing name and the
 * catalog key its MQTT topic is read by sit here together, so that configuration and live updates cannot drift on either. The key is named rather than the tail
 * spelled, so the catalog stays the one place a topic is written, and the key is what the hub's publish and payload reader take. The library's own name for the
 * terminal sits beside the HomeKit name, so the reading, the option, and the topic of one input are spelled together. The label is carried in the title case a
 * service name wants; the log lines derive the other casings they need from it, so each input is spelled here exactly once.
 *
 * The member is the name this input answers to in each of the hub's pick lists and the suffix its reserved subtype is composed from, typed against the policy
 * module's own member names so a spelling that names no member is a compile error here rather than a sensor that silently never appears.
 *
 * The door position sensor is deliberately not one of them. Every one of the things that shape a terminal input differs for it - where its eligibility comes from,
 * where its state comes from, and how it reaches HomeKit - so it is configured and updated on its own rather than forced through a loop that would have to special
 * case it at every step.
 */
const terminalInputs = [

  { label: "Remote Release", member: "REL", terminal: "rel", topic: "rel" },
  { label: "Request to Enter Sensor", member: "REN", terminal: "ren", topic: "ren" },
  { label: "Request to Exit Sensor", member: "REX", terminal: "rex", topic: "rex" }
] as const satisfies readonly { label: string; member: HubSensorName & LogEventName; terminal: AccessTerminalInput; topic: AccessStateTopic }[];

// A catalog key naming a terminal input's topic, read off the table above so an input added there is a topic the hub answers for.
type AccessTerminalTopic = (typeof terminalInputs)[number]["topic"];

/* A catalog key naming a topic a hub publishes on: every entry but the availability statement, which the device base states for itself, and telemetry, which is
 * the controller's raw feed, published under the controller's own identity rather than a device's. A topic added to the catalog lands here by default, which is
 * what makes it fail compilation in the table below and in the hub's answer to whether the topic's control exists, until its kind and its control are decided.
 */
type AccessHubTopic = Exclude<keyof typeof mqttTopics & string, "availability" | "telemetry">;

/* Whether each hub topic reports held state rather than a momentary event. A topic reporting held state is restated when a broker session begins, while a
 * momentary topic - a ring and its end, an unlock and who performed it - never is, because a replayed event is the event happening a second time. The record names
 * every hub topic, so a topic added to the catalog fails compilation here until its kind is decided, and the held state topics' type is read off it.
 */
const HELD_STATE = { doorbell: false, dps: true, lock: true, rel: true, ren: true, rex: true, tamper: true,
  unlock: false } as const satisfies Readonly<Record<AccessHubTopic, boolean>>;

// A hub topic reporting held state, which the hub's payload reader answers for and a broker session restates.
type AccessStateTopic = { [K in AccessHubTopic]: (typeof HELD_STATE)[K] extends true ? K : never }[AccessHubTopic];

// A hub topic reporting a momentary event, whose payload is the event itself rather than a reading the hub holds.
type AccessMomentaryTopic = Exclude<AccessHubTopic, AccessStateTopic>;

// The held state topics in the table's own order, resolved once for every hub, which is what a broker session walks.
const HELD_STATE_TOPICS = (Object.keys(HELD_STATE) as AccessHubTopic[]).filter((key): key is AccessStateTopic => HELD_STATE[key]);

// A hub topic the catalog gives a get or a set, which a subscriber can ask or command rather than only hear, read off the catalog's own entries.
type AccessAnsweredTopic = { [K in AccessHubTopic]: (typeof mqttTopics)[K] extends { readonly get: string } | { readonly set: string } ? K : never }[AccessHubTopic];

/* The whole sensor member table, as the domain every read of the selection is taken against. It is the WHOLE table and never a per-model narrowing, so an
 * unconfigured hub of any model - one no table names included - carries every sensor its wiring supports, and the capability evidence alone decides. The narrowing
 * to a model is the settings page's job alone.
 */
const HUB_SENSOR_DOMAIN = hubSensorChoices().map(choice => choice.value);

// The HomeKit-facing name of the door position sensor. It sits beside the table above rather than in it, because everything else about it diverges.
const DPS_LABEL = "Door Position Sensor";

/* Which pass a configure path is running as. At adoption, the services the accessory arrived carrying - restored from Homebridge's accessory cache with the values
 * they last held and none of their handlers - have been dressed by nobody, so every service the pass acquires is dressed: its handlers, its primary marking, and its
 * starting values. On every later pass, the re-gate a device update or a door-state delivery runs, those services were dressed at adoption, so only a service the
 * pass creates is. The pass states the one fact the library cannot know: the transition a service helper answers tells a created service from a found one, and only
 * the caller knows whether a found service was dressed already.
 */
interface ConfigurePass {

  readonly initialized: boolean;
}

// An input label as a sentence opens it: the first word's capital kept and the rest lowered. This is what lets one spelling in the table above serve a service name,
// a mid-sentence mention, and a sentence-leading one.
function sentenceCase(label: string): string {

  return label.charAt(0) + label.slice(1).toLowerCase();
}

// A sentence that continues one already opened: its first character lowered. The library glosses a doorbell outcome as a complete sentence of its own, and the
// line carrying it names the call ahead of a colon, so the gloss has to read as the rest of that sentence rather than as a second one starting mid-line.
function lowerFirst(text: string): string {

  return text.charAt(0).toLowerCase() + text.slice(1);
}

/* A garage door's travel while it is running: the direction it is moving in, or the halt that interrupted one. A halt remembers the travel it interrupted, because
 * a single-trigger operator resumes the opposite direction on its next operation whichever direction HomeKit asked for.
 *
 * An opening also remembers whether the door's position sensor has read it anywhere but closed since the opening began, because only a closed reading after that
 * ends an opening ahead of its expiry. A halt that interrupted an opening carries that opening's mark, because a door halted on its way open has not come back
 * closed until it has been seen open...a gate's position sensor lags its motion, so a halt made early in an opening still reads closed while the gate stands
 * partly open. The mark is set on the running travel in place, so the expiry that travel armed stays the one in force.
 */
type DoorTravel = { phase: "closing" } | { phase: "opening"; seenOpen: boolean } | { lastDirection: "closing"; phase: "stopped" } |
  { lastDirection: "opening"; phase: "stopped"; seenOpen: boolean };

// Where the machine has the door: still, or running one of the travels above.
type DoorRunning = { phase: "idle" } | DoorTravel;

/* Where a garage door stands: the machine's own transition, or a commanded travel. A commanded travel is the one a HomeKit write has shown while the command behind
 * it is still out, carried together with the transition the machine runs beneath it, so the travel HomeKit was shown and the one the machine runs live in one
 * value and the shown travel cannot outlive the command that carries it.
 */
type DoorTransition = DoorRunning | { phase: "commanded"; running: DoorRunning; shown: DoorTravel };

/* What a door command needs before it can dispatch: the verb its lines name, the door as the user hears it, and the control surface the command goes through.
 * Carrying the surface here is what makes it non-optional where the command dispatches, so a command body cannot express a state the preamble already refused.
 * A gate's commands address their door by identity as well, which the gate form adds, so a gate path receives that identity by type and re-checks nothing.
 */
interface DoorCommandTarget { action: string; doorName: string; hub: AccessHubProjection }
interface GateDoorTarget extends DoorCommandTarget { doorId: string }

// Constants for timing.
// How long we wait after a HomeKit write before writing what it touched again: putting a characteristic back after the command behind it was refused, or checking
// a garage door's accepted command against the evidence. The pause lets HomeKit's own write settle first, so the HomeKit client sees the correction as a fresh
// value rather than as a race against the write it just made, and HAP's store of the written value lands ahead of the correction rather than over it.
const CHARACTERISTIC_REVERT_DELAY_MS = 50;
// How long a dispatched doorbell ring or cancel waits before settling the trigger switch back onto the mirrored ring state: long enough for the controller's own
// ring notification to arrive and win, short enough that a ring the notification stream never confirms is corrected while the user is still looking at the switch.
const DOORBELL_TRIGGER_RECONCILE_DELAY_MS = 5000;
/* How long a UA Gate's vehicle gate is given to travel when no duration has been configured for it, in milliseconds: the default the duration option offers. A
 * gate's motion is much the same from one installation to the next, where a garage door's travel time varies with the door, so a default serves the one and not
 * the other. The same span is how long the gate's unlock window stands, because Access reports no lock state for the vehicle gate, and the travel time is the
 * closest estimate there is of when the gate has swung shut again.
 */
const VEHICLE_GATE_TRAVEL_MS = ACCESS_GARAGE_TRANSITION_DURATION * 1000;
// The key the door's transition timer is tracked under. It is stated once so the arm, the re-arm, and the cancel can never name different timers.
const DOOR_TRANSITION_TIMER_KEY = "door-transition";
/* The key the vehicle gate's pending relock is tracked under. One gate, one relock intent: a HomeKit unlock and every unlock Access reports arrive under the same
 * key, so the newest relock replaces whatever was pending rather than stacking beside it, and an opening window and the close that ends it can never name different
 * timers.
 */
const RELOCK_TIMER_KEY = "relock";
/* The approach a double-driveway gate's unlock names when HomeKit opens the gate. A HomeKit open names no approach of its own, so the gate is opened from the side
 * Access's own web interface picks when it has to choose one, and which motor serves that side stays the user's setting in Access.
 */
const GATE_ENTRY_SIDE: AccessOfficialDoorEntryMethod = "in";
// The lock rule the Keep Locked switch holds a door under. The rule it sends and the rule it reads back from the door's state are this one value, so the two
// cannot name different rules.
const KEEP_LOCKED_RULE = { type: "keep_lock" } as const satisfies AccessLockRule;

/* How many buttons drive a vehicle gate its users operate by hand, read from the gate's button setup in Access, or zero for a gate driven any other way and for one
 * reporting no setup. Two or three buttons give the gate open and close commands of its own, and a third adds the stop, so the count is what decides how HomeKit's
 * writes reach the gate.
 *
 * @param setup - The gate's button setup, where Access reports one.
 *
 * @returns The number of buttons, or zero.
 */
function gateButtons(setup: AccessGateSetup | undefined): number {

  return (setup?.mode === "2_2") ? setup.buttons : 0;
}

/* The vehicle gate's startup line: the button setup Access reports for it, in plain words, and what that setup means for HomeKit's commands. It also answers whether
 * the setup changes those commands from the ones a gate with no setup takes, which is what puts the line at info level rather than debug. What a write while the gate
 * moves sends is said only for a gate presented as a garage door opener, because a gate presented as a lock has no write while it moves.
 *
 * @param options - Whether the gate is presented as a garage door opener, and its button setup, where Access reports one.
 *
 * @returns The sentence, and whether the setup changes how HomeKit commands the gate.
 */
function gateSetupLine(options: { opener: boolean; setup: AccessGateSetup | undefined }): { changesCommands: boolean; sentence: string } {

  const { opener, setup } = options;

  // What every setup that keeps the commands a gate with no setup takes goes on to say.
  const unchanged = ", so HomeKit opens it with an unlock" + (opener ? " and halts it when it is operated while it moves." : ".");

  switch(setup?.mode) {

    case undefined:

      return { changesCommands: false, sentence: "Access reports no button setup for the gate" + unchanged };

    case "not_setup":

      return { changesCommands: false, sentence: "The gate is not set up in Access" + unchanged };

    case "1_1":

      return { changesCommands: false, sentence: "The gate is set up in Access to be closed by its operator" + unchanged };

    case "1_2":

      return { changesCommands: true, sentence: "The gate is set up in Access as a double driveway closed by its operator, so HomeKit opens it from its entry side." };

    case "2_1":

      return { changesCommands: false, sentence: "The gate is set up in Access to close by itself" + unchanged };

    case "2_2":

      switch(setup.buttons) {

        case 1:

          return { changesCommands: false, sentence: "The gate is set up in Access to be operated with one button" + unchanged };

        case 2:

          return { changesCommands: true, sentence: "The gate is set up in Access to be operated with open and close buttons, so HomeKit opens and closes it with " +
            "those commands" + (opener ? " and sends the direction asked for when it is operated while it moves." : ".") };

        case 3:

          return { changesCommands: true, sentence: "The gate is set up in Access to be operated with open, stop and close buttons, so HomeKit opens" +
            (opener ? ", closes and halts it with those commands." : " and closes it with those commands.") };
      }
  }
}

/* One UniFi Access hub or reader as a HomeKit accessory: its door presentation, sensors, triggers, access method switches, doorbell, and MQTT surface, all driven
 * from the controller's live state.
 */
export class AccessHub extends AccessDevice {

  // The door's position as Access has established it, or undefined until a reading arrives.
  private _hkDpsState: CharacteristicValue | undefined;
  private _hkLockState: CharacteristicValue;
  private readonly doorbellGuardFilter: readonly string[];
  // The request id of the ring that is standing, or null while the doorbell is quiet; the trigger switch and the get topic mirror it, and only a cancel naming it
  // ends the ring.
  private doorbellRingRequestId: string | null;
  // The configured relock hold in minutes: undefined leaves the door on the default momentary unlock, and 0 holds it unlocked indefinitely.
  private lockDelayInterval: number | undefined;
  // The tamper reading we last projected, or undefined until the record has told us anything. Holding it is what lets a genuine change be told from a first sighting.
  private tamperVerdict: boolean | undefined;
  /* Whether an access method refresh is still out. It bounds the refresh to one in flight per device and is read nowhere else: the seed gets its one read at a time
   * from its own phase transition, and a refresh running over an already-seeded model has no such transition to lean on.
   */
  #accessMethodRefreshInFlight: boolean;
  // What we know about this device's access methods, and the gate every switch's existence and every switch's reading run through.
  #accessMethodState: AccessMethodState;
  // Whether a door-state delivery is still applying its readings, which is what holds the opener's own update until both of them have landed.
  #doorStateApplying: boolean;
  // Where the door's travel stands, which only a door presented as a garage door opener runs a machine for.
  #doorTransition: DoorTransition;
  // The access method values the last applied configuration-row fold produced, or undefined until one has applied. Holding it is what lets a record restating
  // rows we have already folded be told from one carrying news.
  #foldedConfigValues: Map<AccessMethod, boolean> | undefined;
  /* Which pass the next switch loop runs as. The loop's first seeded run is the switches' adoption whatever call reached it, because a record carrying configuration
   * rows seeds synchronously at construction and one carrying none seeds from the settings read, so the pass is held here rather than read from the call site. It
   * flips once the loop has run, and it dies with the instance, so a hub re-adopted on the same accessory dresses every switch again - which is what the handlers
   * require, being closures over this instance.
   */
  #switchPass: ConfigurePass;
  /* Whether each held state topic's evidence was present when the topic was last weighed: at adoption, and at every publish of it. Holding it is what lets
   * evidence that moves while the reading stays put still reach the topic, because the payload says unknown without that evidence, and a reading that never moves
   * would otherwise never tell a subscriber the evidence went or came back.
   */
  #topicEvidence: Map<AccessStateTopic, boolean>;
  /* The lifetime each answered topic's get and set registrations were made under, held exactly while the topic's control exists. The reconcile opens one when the
   * control appears and aborts it when the control goes, so a topic answers exactly while HomeKit shows what it describes, and the device's own end releases
   * every registration through the composed signal without anything here having to touch it.
   */
  #topicLifetimes: Map<AccessAnsweredTopic, AbortController>;

  // Create an instance.
  constructor(controller: AccessController, projection: AccessDeviceProjection, accessory: AccessAccessory, admission: AccessStateDevice & { mac: string },
    hubProjection?: AccessHubProjection) {

    super(controller, projection, accessory, admission, hubProjection);

    // The readings a door starts from before the door-state map is consulted, a position and a lock not yet known, which configureDevice() settles from the map
    // below.
    this._hkDpsState = undefined;
    this._hkLockState = this.hap.Characteristic.LockCurrentState.UNKNOWN;
    this.doorbellGuardFilter = this.getFeatureValueList("Hub.Doorbell.DoorGuards");
    this.lockDelayInterval = this.getFeatureNumber("Hub.LockDelayInterval") ?? undefined;
    this.doorbellRingRequestId = null;
    this.tamperVerdict = undefined;
    // Nothing has been heard about this device's access methods yet, which configureDevice() settles below from whichever rail can answer for it, and no refresh has
    // been asked for.
    this.#accessMethodRefreshInFlight = false;
    this.#accessMethodState = ACCESS_METHOD_UNSEEDED;
    this.#doorStateApplying = false;
    // A door we have not been asked to move is standing still, which is the only honest reading before anything has been commanded.
    this.#doorTransition = { phase: "idle" };
    this.#foldedConfigValues = undefined;
    // No switch loop has run on this instance, so the first one is the switches' adoption.
    this.#switchPass = { initialized: false };
    // No topic's evidence has been weighed until configureDevice() adopts it below.
    this.#topicEvidence = new Map();
    // Nothing answers on any topic until the adoption pass has found the controls the topics describe.
    this.#topicLifetimes = new Map();

    // If we attempt to set the delay interval to something invalid, then assume we are using the default unlock behavior.
    if((this.lockDelayInterval !== undefined) && (this.lockDelayInterval < 0)) {

      this.lockDelayInterval = undefined;
    }

    /* A construction that fails part way has already started this device's record loop and registered its final word, each bound to a lifetime only cleanup()
     * ends, and nothing holds the instance to call it. Ending that lifetime before the failure leaves here is what keeps the adoption the next membership change
     * retries from standing a second live instance beside this one on the same accessory.
     */
    try {

      this.configureHints();
      this.configureDevice();
    } catch(error) {

      this.cleanup();

      throw error;
    }
  }

  /* Configure device-specific settings for this device.
   *
   * This runs once, from the constructor, so what lands here is the settings a hub reads at adoption and keeps for the life of the accessory: which event categories
   * are announced in the log. The sensor selection is deliberately not among them - it is read at the gate instead, for the reason the helper below states.
   */
  protected override configureHints(): boolean {

    // Configure our parent's hints.
    super.configureHints();

    /* The cast states what the engine already guarantees: a domain-narrowed read answers members of the domain it was handed and nothing else, and the domain
     * here is the member table those names are derived from. Holding the selection as a set of the member type is what lets every logging site below name its
     * category as a literal the compiler checks.
     */
    this.hints.logEvents = new Set(this.getFeatureValueList("Log.Events", logEventChoices().map(choice => choice.value)) as readonly LogEventName[]);

    /* A selection the user emptied is a deviation from the default that nothing else in the log would state, so the hub states it here, once, at the one read of
     * the list. A narrowed selection needs no summary: each category that is still on announces itself as it speaks.
     */
    if(!this.hints.logEvents.size) {

      this.log.info("No event categories enabled.");
    }

    return true;
  }

  /* The contact sensors the user has selected, read afresh on every call against the whole member table.
   *
   * This is never cached in a hint. The gates that consume it read it on every configure pass - at adoption and again on every device update - so there is one
   * reading of the selection and no cached copy of it to go stale.
   *
   * @returns The selected member names, in the table's own order.
   */
  #selectedSensors(): readonly string[] {

    return this.getFeatureValueList("Hub.Sensors", HUB_SENSOR_DOMAIN);
  }

  /* Whether this device's model offers any contact sensor at all, read through the same list the settings page narrows its own picker with, so the hub and the
   * page agree on what a model carries rather than each deciding for itself. The list reads the hardware model from the device type, which a record carries
   * whichever surface answered it.
   *
   * @returns True when the model drives at least one member of the sensor table.
   */
  #offersSensors(): boolean {

    return hubSensorChoices(this.uda).length > 0;
  }

  // The HomeKit service the door is presented through, resolved from the configured choice against this hub's hardware on every read.
  private get doorServiceType(): DoorServiceType {

    return resolveDoorService({ choice: this.getFeatureValue("Hub.Door.Service"), device: this.uda });
  }

  // Convert a door's lock member to HomeKit LockCurrentState, through the one reading of that member the status feed's lock row takes too. A member that establishes
  // neither locked nor unlocked converts to nothing, which every caller reads as a lock Access has not reported.
  private toLockState(lockValue: string | undefined): CharacteristicValue | undefined {

    switch(lockReading(lockValue)) {

      case "locked":

        return this.hap.Characteristic.LockCurrentState.SECURED;

      case "unlocked":

        return this.hap.Characteristic.LockCurrentState.UNSECURED;

      default:

        return undefined;
    }
  }

  // Convert a door's position member to HomeKit ContactSensorState, through the one reading of that member the status feed's door row takes too. A member that
  // establishes neither open nor closed converts to nothing, which every caller reads as a position Access has not reported.
  private toDpsState(dpsValue: string | undefined): CharacteristicValue | undefined {

    switch(positionReading(dpsValue)) {

      case "open":

        return this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;

      case "closed":

        return this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED;

      default:

        return undefined;
    }
  }

  // Check if a lock state represents "locked".
  private isLocked(state: CharacteristicValue): boolean {

    return state === this.hap.Characteristic.LockCurrentState.SECURED;
  }

  // Check if a DPS state represents "closed" (contact detected).
  private isClosed(state: CharacteristicValue): boolean {

    return state === this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED;
  }

  /* Every evidence-gated and capability-gated service this hub offers, configured from the record as it stands. It runs once at construction and again on every
   * device update, so a capability appearing or disappearing and a wiring change both reach HomeKit without a restart.
   *
   * The order within is the construction order the position sensor's dependency fixes: the terminal inputs before the lock, so the position sensor exists when a
   * garage door opener derives its state from it. Each path is silent on repeat by construction, so a pass over a record that did not change costs a handful of
   * service lookups and feature option reads, and writes nothing.
   *
   * The topics a subscriber can ask or command follow the services last, once every control this pass could move stands where the pass left it.
   *
   * @param pass - The pass these paths are running as.
   */
  #configureServices(pass: ConfigurePass): void {

    this.configureTerminalInputs(pass);
    this.configureLock(pass);
    this.configureLockTrigger(pass);
    this.configureKeepLocked(pass);
    this.configureDoorbell(pass);
    this.configureDoorbellTrigger(pass);
    this.#reconcileTopicAnswers();
  }

  // Initialize and configure the hub or reader accessory for HomeKit.
  private configureDevice(): void {

    /* Seed our door state from what the controller has established about the door we drive, before any service is configured against it. A door whose position
     * or lock Access has not reported reads unknown on that reading, for every door a hub drives, a UA Gate's included, so every surface the reading drives keeps
     * what it last showed until a reading arrives rather than showing one Access never reported. A UA Gate's vehicle gate has no reported lock to seed from, and
     * its lock is the plugin's own unlock window, which no restart leaves open, so it starts secured, which is what it reads until an unlock opens its window.
     */
    const entry = this.#doorStateEntry;

    this._hkDpsState = this.toDpsState(entry?.dps);
    this._hkLockState = this.toLockState(this.#reportedLock(entry)) ??
      (isVehicleGate(this.uda) ? this.hap.Characteristic.LockCurrentState.SECURED : this.hap.Characteristic.LockCurrentState.UNKNOWN);

    /* Adopt whatever tamper reading our record arrived with, once, before any sensor is configured against it. Adoption is silent: a reading we are seeing for the
     * first time is not a transition anyone observed. This is deliberately the only place the record is consulted for a baseline - the configure blocks below read
     * the field rather than the record, so their re-runs on each delivered update cannot re-seed it and mask a genuine change.
     */
    this.tamperVerdict = isTamperCapable(this.uda) ? tamperState(this.uda) : undefined;

    // Adopt the evidence behind each held state topic the same silent way, so the first rail to move that evidence is weighed against what adoption found.
    for(const key of HELD_STATE_TOPICS) {

      this.#topicEvidence.set(key, this.#evidencePresent(key));
    }

    /* Clean out the context object in case it's been polluted somehow, then record what an accessory carries for the life of the pairing: the hardware it names,
     * the controller that created it, and the device identity it was minted under - the last being what tells a startup sweep that this accessory is the
     * identity's own rather than one created under an earlier form. The record is written through the persistence, which marks the accessory for the next save as
     * it writes, and the save window that mark opens or joins carries whatever the rest of adoption sets up on the accessory with it.
     */
    this.accessory.context = {};
    this.platform.persistence.persist(this.accessory, { controller: this.controller.ownershipKey, id: this.id, mac: this.mac });

    /* The lock delay governs a hub's door presented as a lock, and its line is said only there: a reader drives no door, a garage door opener pulses its relay
     * whatever the delay, and a UA Gate's vehicle gate relocks when the plugin's own window ends. A door left on the default relock behavior is not a choice the
     * user made, so it is said at debug level. A configured interval is a deviation, and says so.
     */
    if(isHub(this.uda) && (this.doorServiceType === "Lock") && !isVehicleGate(this.uda)) {

      if(this.lockDelayInterval === undefined) {

        this.log.debug("The door lock relay will lock five seconds after unlocking in HomeKit.");
      } else {

        this.log.info("The door lock relay will remain unlocked %s after unlocking in HomeKit.",
          this.lockDelayInterval === 0 ? "indefinitely" : "for " + this.lockDelayInterval.toString() + " minutes");
      }
    }

    /* A UA Gate's vehicle gate says at every start the button setup Access reports for it, because that setup decides how HomeKit opens the gate and what a write
     * while it moves sends, and a field report then carries what was read. A setup that changes those commands from the ones a gate with no setup takes is a
     * deviation and is said at info level. Every other setup, and a gate reporting none, keeps those commands, so it is said at debug.
     */
    if(isVehicleGate(this.uda)) {

      const { changesCommands, sentence } = gateSetupLine({ opener: this.doorServiceType === "GarageDoorOpener", setup: gateSetup(this.uda) });

      this.log[changesCommands ? "info" : "debug"](sentence);
    }

    // Configure accessory information.
    this.configureInfo();

    /* Tell the user, once at adoption, when the controller's name for this device has nothing HomeKit can display and the accessory carries the name the rule fell
     * back to in its place. The name weighed is the information service's as homebridge-plugin-utils reads it, the configured name where the service carries one
     * and its name otherwise, never adding a configured name the service lacks. That is what tells the fallback apart from a Home app rename written into the
     * configured name, which exists once a plugin rename has written one, while the name beside it stays on the fallback. An accessory carrying any other name is
     * left unwarned, because the line would describe a name it does not carry, and the record loop never warns, so a rename later in the run does not repeat it. A
     * custom name the user set names the device ahead of the controller's name, so the rule passes nothing over and the line, which points the user at that
     * setting, never speaks while one is in force.
     */
    const { name, passedOver } = this.homeKitNaming;

    if((passedOver !== null) && (getServiceName(this.accessory.getService(this.hap.Service.AccessoryInformation)) === name)) {

      this.log.warn("The name \"%s\" leaves nothing HomeKit can display, so this device is named %s until a Name set in the plugin's settings replaces it.",
        passedOver, name);
    }

    // Configure access method switches, if we're a reader device.
    this.configureAccessMethodSwitches();

    // The service pass, run here as adoption: nothing has dressed anything on this accessory yet, so every service the pass acquires is dressed from what we hold.
    this.#configureServices({ initialized: false });

    // Configure MQTT services.
    this.configureMqtt();

    // Listen for events.
    const handler = this.eventHandler.bind(this);

    this.registerListener(this.uda.unique_id, handler);
    this.registerListener("access.remote_view", handler);
    this.registerListener("access.remote_view.change", handler);

    // Listen for each webhook delivery this plugin consumes. Deliveries go through their own rail rather than the packet handler above, because a delivery and a socket
    // frame of the same name carry entirely different payloads.
    this.registerDeliveryListener(ACCESS_WEBHOOK_EVENTS.doorUnlock, (delivery) => this.handleUnlockDelivery(delivery));
    this.registerDeliveryListener(ACCESS_WEBHOOK_EVENTS.doorbellCompleted, (delivery) => this.handleDoorbellOutcome(delivery));

    /* Every hub subscribes to remote unlocks by event name. Hub-class hardware names the device that performed the unlock, confirmed against captures, and a gate is
     * reported to name the door instead, which no capture settles (unifi-access, src/protocol/events.ts). The rail emits each packet under its event name and under
     * that identity alike - so the subscription is by name for every family, ownership is settled at delivery from the identity the packet names, and the general
     * packet handler leaves this event alone, which is what keeps the rail's second emission under this hub's own identity from being a second delivery.
     */
    this.registerListener(ACCESS_REMOTE_UNLOCK_EVENT, (packet) => this.handleRemoteUnlock(packet));

    /* Every hub subscribes to wired doorbell rings by event name for the same reason. Which identity the rail emits a wired ring under is unsettled, since no
     * capture holds one, so the ring is taken by its name, ownership is settled at delivery from the door it names, and the general packet handler leaves the name
     * alone, which keeps a second emission under this hub's own identity from being a second ring.
     */
    this.registerListener(ACCESS_WIRED_DOORBELL_RING_EVENT, (packet) => this.handleDoorbellRing(packet));

    /* State this device's availability once adoption is complete. Neither trigger that restates it reaches a device at adoption: the record loop yields on the first
     * change after it starts rather than on the record it starts from, and the controller's connection observer walks on a transition alone, so a device adopted
     * mid-session would otherwise withhold the statement until its record next moved.
     */
    this.publishAvailability();
  }

  // Configure the access method switches for HomeKit.
  private configureAccessMethodSwitches(): void {

    /* Switches are created and retired from what we actually know about this device's access methods, and never from what we have yet to hear. A record carrying
     * configuration rows answers synchronously, right here; a record carrying none is answered by the official settings read the dispatch below launches. Until one
     * of them has landed, every service the accessory already carries is left exactly as it is and none is created - absence of knowledge is not knowledge of
     * absence, and retiring a switch on a start where the read failed would take the automations behind it with it.
     */
    this.#foldConfigRows();

    if(this.#accessMethodState.phase !== "seeded") {

      this.#dispatchAccessMethodSeed();

      return;
    }

    // The methods the user selected switches for, read on every pass and against the catalog's own spellings, so a hand-written entry selects a method in whatever
    // case it named it.
    const selected = this.getFeatureValueList("AccessMethod.Switches", accessMethodChoices().map(choice => choice.value));
    const { initialized } = this.#switchPass;

    for(const accessMethod of accessMethods) {

      // Validate whether we should have this service enabled.
      const { service, transition } = this.validService({ serviceType: this.hap.Service.Switch, subtype: accessMethod.subtype, suffix: " " + accessMethod.name,
        validate: isReader(this.uda) && this.hasCapability(accessMethod.capability) && selected.includes(accessMethod.choice) });

      if(!service) {

        continue;
      }

      /* The handlers are registered the first time this hub holds the switch: they read the model live and are closures over this instance, so a repeat pass
       * registers nothing on a switch already standing. A switch this pass attached was dressed by nobody, whichever pass this is.
       */
      if(!initialized || (transition === "attached")) {

        // Retrieve the state when requested, through the device's Not Responding rule like every reader.
        service.getCharacteristic(this.hap.Characteristic.On).onGet(this.answering(() => this.#accessMethodEnabled(accessMethod.method)));

        /* Set the state when requested. The library routes the write - the official settings write and its read-back first, the Access application's own endpoints
         * where the client holds credentials - and reads answer from the access method state model, which the record's configuration rows and the official
         * settings read feed.
         */
        service.getCharacteristic(this.hap.Characteristic.On).onSet(this.answering(async (value: CharacteristicValue) => {

          const enabled = value === true;

          try {

            await this.projection.setAccessMethod(accessMethod.method, enabled, { signal: this.signal });
          } catch(error) {

            /* A device on its way out has nothing to put back and no one to tell, so teardown passes in silence. The abort is tested ahead of every other arm,
             * because a decline the controller answered after teardown began is still teardown's to swallow.
             */
            if(this.signal.aborted || (error instanceof AccessAbortedError)) {

              return;
            }

            // The controller answered success while leaving the setting unchanged, which only the read-back can reveal, so the switch reverts to that truth. Any
            // other failure means no path carried the write, and the cause is noted for whoever needs the detail.
            if(error instanceof AccessDeclinedError) {

              this.log.error("The controller declined the %s access method change.", accessMethod.name);
            } else {

              this.log.error("Unable to %s the %s access method.", enabled ? "activate" : "deactivate", accessMethod.name);
              this.log.debug("The access method write was refused: %s.", formatErrorMessage(error));
            }

            this.timers.schedule(() => service.updateCharacteristic(this.hap.Characteristic.On, !enabled), CHARACTERISTIC_REVERT_DELAY_MS);

            return;
          }

          /* The switch already carries the value HomeKit wrote, and the model takes it too: a completed write is the freshest thing anyone knows about the method,
           * so a read arriving before the controller's own echo answers what the write established rather than the rows the record has yet to restate. The
           * record's rows keep the model current from there.
           */
          this.#foldMethodValue(accessMethod.method, enabled);
        }));
      }

      /* Initialize the switch from the same model its reads answer from, so what HomeKit is handed and what the handler would answer agree from the first pass. The
       * push runs on every pass, dressed or not: it is the restatement a completed refresh and a device update deliver to HomeKit, which the read handler alone
       * cannot, because a client sees a pushed value and re-reads only when it asks for one.
       */
      service.updateCharacteristic(this.hap.Characteristic.On, this.#accessMethodEnabled(accessMethod.method));
    }

    // Every switch this pass left standing is dressed, so the next pass is a repeat.
    this.#switchPass = { initialized: true };
  }

  // Whether a method reads on. A model nothing has seeded answers off for every method, which is the same answer a seeded model gives for a method it holds no
  // entry for - a capability-gated method the device's own configuration never mentioned.
  #accessMethodEnabled(method: AccessMethod): boolean {

    const state = this.#accessMethodState;

    return (state.phase === "seeded") && (state.values.get(method) === true);
  }

  /* Fold the record's own configuration rows into the model, replacing it wholesale rather than merging it: a row the record has dropped must leave no entry
   * standing, so the method it named reads off.
   *
   * A record carrying no rows at all is left alone rather than read, because the library's reader answers it exactly as it answers an empty row set. Only the empty
   * set is a census that listed the device's configuration and mentioned no method; a rowless record has said nothing, and reading it would seed an empty model
   * that keeps the settings read which answers for the device from ever going out.
   *
   * The memo is what makes the record's fold and the write fold safe together. A delivery whose rows translate to what the last applied fold already produced
   * carries no access method news, so it changes nothing, and the fresher knowledge a write has folded into the model survives it. The comparison is by value
   * rather than by array identity because the record's configs array offers no identity worth trusting: the periodic bootstrap refresh mints a fresh array on
   * every tick an unrelated field moved, and a websocket delta replaces it atomically whenever a terminal input row changes, since the access method rows share
   * the one flat array with them. What the memo holds is a copy rather than the model's own map, because the write fold writes into that map...a memo pointing at
   * it would absorb that write and then read the next stale restatement as news, reverting the very value the memo exists to protect.
   */
  #foldConfigRows(): void {

    if(this.uda.configs === undefined) {

      return;
    }

    const values = this.#accessMethodValues(deviceAccessMethodStates(this.uda));

    if(this.#configRowsRestated(values)) {

      return;
    }

    this.#accessMethodState = { phase: "seeded", values };
    this.#foldedConfigValues = new Map(values);
  }

  // Whether a fresh translation of the configuration rows only restates what the last applied fold produced. Equal is the same size and every entry matching, and
  // it is the size half that makes a row the record has dropped read as news rather than as a restatement.
  #configRowsRestated(values: ReadonlyMap<AccessMethod, boolean>): boolean {

    const memo = this.#foldedConfigValues;

    if(memo?.size !== values.size) {

      return false;
    }

    for(const [ key, value ] of values) {

      if(memo.get(key) !== value) {

        return false;
      }
    }

    return true;
  }

  // Fold one method's value into the model. Only a seeded model holds values to fold into, which is what the phase check narrows to: one reading is not the whole
  // truth, so a model nothing has seeded waits for a read that answers with all of it.
  #foldMethodValue(method: AccessMethod, enabled: boolean): void {

    const state = this.#accessMethodState;

    if(state.phase !== "seeded") {

      return;
    }

    state.values.set(method, enabled);
  }

  /* Launch the official settings read that seeds a device the record rail says nothing about, and launch it one read at a time. Only an unseeded phase dispatches,
   * and the transition into seeding happens here, synchronously, ahead of any async work - so a run of device updates arriving while the read is in flight finds
   * a model that is already seeding and asks for nothing more. Only readers carry switches, so a plain hub never fetches settings it would project nowhere, nor
   * warns about them. Every caller folds the record's rows first, so an unseeded phase at this guard already means a record that carried none.
   *
   * The seeding phase carries the unseeded phase's announcement forward, which is what keeps a retry inside a streak the seed has already warned about silent.
   */
  #dispatchAccessMethodSeed(): void {

    const official = this.controller.client.official;

    if((this.#accessMethodState.phase !== "unseeded") || !official || !isReader(this.uda)) {

      return;
    }

    this.#accessMethodState = { phase: "seeding", refused: this.#accessMethodState.refused };

    guardedDispatch({ handler: async (): Promise<void> => this.#seedAccessMethodState(), label: "access method seeding", log: this.log });
  }

  /* Read this device's access methods from the official settings surface and seed the model with them, which is what gives a reader on a token-only controller its
   * switches: no configuration rows reach us for it, and this read is the only other place that truth lives.
   *
   * Every write to the model is made only while the phase is still the seeding this dispatch started, because a faster path may have seeded it meanwhile - a record
   * that gained its rows mid-read is the device's own authority on them - so a slower answer never overwrites it and a failure never knocks it back to unseeded.
   * A failure creates nothing and retires nothing: we create on data and remove on data, and a controller that did not answer is neither.
   *
   * A refusal warns only where it opens a streak: this seed still owns its transition, and nothing earlier in the streak was announced. A refusal the rows overtook
   * has no switches left to promise, and a retry inside an announced streak would only repeat what the user already read. The cause of every refusal outside
   * teardown is noted at debug, announced or not, for whoever needs the detail.
   */
  async #seedAccessMethodState(): Promise<void> {

    try {

      const values = await this.#fetchAccessMethodValues();

      /* A client holding no official surface answers undefined here, and that is what keeps this method total on its own: a client that lost that surface between the
       * dispatch and this point simply has nothing to read, and the model goes back to unseeded for the next trigger to try again. It exits this way rather than
       * through the catch below, which belongs to a read that was actually attempted and refused, so the streak's announcement goes back exactly as it was found.
       */
      if(!values) {

        this.#unseedOwnedSeeding(false);

        return;
      }

      if(this.#accessMethodState.phase === "seeding") {

        this.#accessMethodState = { phase: "seeded", values };
      }
    } catch(error) {

      // A device on its way out has nothing to say about settings it will never project, so teardown passes in silence.
      if(this.signal.aborted) {

        return;
      }

      const seeding = this.#unseedOwnedSeeding(true);

      // Only the refusal that opens a streak warns: the seeding phase this seed left is the one it still owned, and it carried no announcement yet.
      if(seeding?.refused === false) {

        this.log.warn("Unable to read the access method settings from the controller. Access method switches will be configured once the controller answers.");
      }

      this.log.debug("The access method settings read was refused: %s.", formatErrorMessage(error));
    }

    /* Materialize the switches the seed just made knowable. This sits outside the try deliberately: a failure inside the configure pass must not un-seed a model the
     * read legitimately established, and the guarded dispatch this runs under is that call's own backstop.
     */
    this.#materializeSeededSwitches();
  }

  /* Read this device's access methods from the official settings surface, through the library's reader of that surface. The one fetch-and-read statement every
   * seed and refresh runs through, so they can never drift on which surface they read or on how they read it.
   *
   * The official surface is read afresh here rather than carried in by a caller, and an absent one answers undefined rather than throwing, because what that absence
   * means belongs to the caller: the seed hands the model back for a later trigger, where the refresh keeps the values it already holds.
   *
   * @returns The values the settings state, or `undefined` where the client holds no official surface to read them from.
   */
  async #fetchAccessMethodValues(): Promise<Map<AccessMethod, boolean> | undefined> {

    /* A device torn down before this runs has nothing to read settings for, and asking the signal to throw is what puts that case and a read the teardown interrupts
     * on the same exit: both reach the caller as a throw, and what that means for the model is the caller's own to decide.
     */
    this.signal.throwIfAborted();

    const official = this.controller.client.official;

    if(!official) {

      return undefined;
    }

    const settings = await official.devices.fetchSettings(this.uda.unique_id, { signal: this.signal });

    return this.#accessMethodValues(accessMethodStates(settings));
  }

  /* The model's map of one library reading, built by walking the catalog: each method the reading establishes, and no entry for one it leaves out. Every reading
   * the model takes - the record's rows and the official settings alike - comes through here, so they can never differ on how a reading becomes model values.
   *
   * @param states - The library's reading, by method name.
   *
   * @returns A fresh map holding each method the reading establishes, in the catalog's order.
   */
  #accessMethodValues(states: Partial<Readonly<Record<AccessMethod, boolean>>>): Map<AccessMethod, boolean> {

    const values = new Map<AccessMethod, boolean>();

    for(const { method } of accessMethods) {

      const value = states[method];

      if(value !== undefined) {

        values.set(method, value);
      }
    }

    return values;
  }

  /* Materialize the switches a settled read has made knowable, and run the sweep beside them. The one statement of that pass, shared by the seed, the refresh, and
   * the device update, so what a completed read or a delivery leaves HomeKit holding cannot differ between them. The pass is silent on repeat by construction: a
   * switch is dressed the first time this hub holds it, and created and retired from what the model holds.
   *
   * A model some faster path seeded while a read failed is materialized here too, which is the honest reading of a model that holds the truth however it arrived.
   */
  #materializeSeededSwitches(): void {

    if((this.#accessMethodState.phase !== "seeded") || this.signal.aborted) {

      return;
    }

    this.configureAccessMethodSwitches();
  }

  /* Put the model back to unseeded, but only where this seed still owns the transition it started. A faster path that seeded the model meanwhile holds the truth,
   * and a read that failed has nothing to say against it. The streak's announcement goes back with the model: a refusal marks it, and an exit that was no refusal
   * keeps whatever the seeding phase carried, so a streak stays announced until a seeded model ends it.
   *
   * @param refused - Whether this seed ended on a refused read, which marks the streak announced for every retry behind it.
   *
   * @returns The seeding phase this seed left, or `undefined` where a faster path took the transition from this seed, which is what the caller's warning reads.
   */
  #unseedOwnedSeeding(refused: boolean): Extract<AccessMethodState, { phase: "seeding" }> | undefined {

    const state = this.#accessMethodState;

    if(state.phase !== "seeding") {

      return undefined;
    }

    this.#accessMethodState = { phase: "unseeded", refused: refused || state.refused };

    return state;
  }

  /* Re-establish what a lost notification channel may have left stale on this device. A completed recovery relaunches that channel without replaying the packets the
   * gap swallowed, and a reader whose rows no census restates has no other rail to catch up on, so this is where that model is asked again.
   *
   * The fold comes first because the dispatch below states that every caller folds the record's rows first: it takes whatever rows a late delivery carried, before the
   * fetch question is even asked, and it is what makes an unseeded phase at the dispatch's own guard mean a record that genuinely carried none. The dispatch's
   * guards then make it a no-op for anything but an unseeded reader with an official surface, which is the startup seed getting another chance after a read that
   * failed.
   */
  public override onConnectionRestored(): void {

    this.#foldConfigRows();
    this.#dispatchAccessMethodSeed();

    /* Only a reader whose rows no census restates has anything left to refresh, and only one refresh is ever out for a device. The latch is set here,
     * synchronously and ahead of any async work, so a second restore edge arriving while the read is in flight asks for nothing more...the staleness that edge
     * carried heals at the next recovery to complete.
     */
    if(!this.#unrestatedSeededReader || this.#accessMethodRefreshInFlight) {

      return;
    }

    this.#accessMethodRefreshInFlight = true;

    guardedDispatch({ handler: async (): Promise<void> => this.#refreshAccessMethodValues(), label: "access method refresh", log: this.log });
  }

  /* Whether this device is a seeded reader whose configuration rows no census restates, which leaves the official settings read as the only thing that can catch its
   * model up after a gap: a record carrying no rows of its own, or any reader on a client connected with an API token alone, whose census carries no rows and so
   * never restates the ones a device update brought. The one named statement of the refresh's subject, read at the dispatch gate above and re-read where the
   * fetch lands.
   *
   * The reader term mirrors the seed dispatch's own guard, which is what makes this predicate say exactly what its name says rather than leaning on an argument
   * about how the configuration-rows surface and the official-settings surface happen to line up.
   */
  get #unrestatedSeededReader(): boolean {

    return (this.#accessMethodState.phase === "seeded") && ((this.uda.configs === undefined) || (this.controller.client.capabilities.mode === "token")) &&
      isReader(this.uda);
  }

  /* Re-read the access methods of a seeded reader whose rows no census restates, and restate its switches from what comes back. A method the user changed while the
   * notification channel was down reaches us on no rail at all otherwise, so this read is what closes that gap.
   *
   * A failed refresh keeps the values the model already holds, retires nothing, and warns about nothing: the create-on-data and remove-on-data posture the seed
   * established, carried into a refresh, where the values in hand are a better answer than none. The next recovery to complete tries again.
   */
  async #refreshAccessMethodValues(): Promise<void> {

    // The row fold this read goes out over. A fold that applies always holds a fresh memo and a restatement never does, so the landing below can tell rows that
    // arrived while the read was in flight from rows it already knew.
    const folded = this.#foldedConfigValues;

    try {

      const values = await this.#fetchAccessMethodValues();

      /* The subject is re-read here rather than assumed from dispatch time, and the answer applies only where no row fold applied while the read was in flight:
       * rows that landed meanwhile are the device's own authority on its methods, on every client, so a read they overtook applies nothing.
       */
      if(values && this.#unrestatedSeededReader && (this.#foldedConfigValues === folded)) {

        this.#accessMethodState = { phase: "seeded", values };
      }
    } catch(error) {

      // A device on its way out has nothing to say about settings it will never project, so teardown passes in silence.
      if(this.signal.aborted) {

        return;
      }

      this.log.debug("The access method refresh was refused: %s.", formatErrorMessage(error));
    } finally {

      this.#accessMethodRefreshInFlight = false;
    }

    // Restate the switches from whatever the model holds once the refresh has settled - this read's own answer, or fresher rows that landed while it was in flight.
    // It sits outside the landing guard above for exactly that reason.
    this.#materializeSeededSwitches();
  }

  /* Configure the doorbell service for HomeKit. The door is the accessory's primary service and the doorbell never is: the lock configure path is the one place a
   * service is marked primary. A doorbell restored from the accessory cache can still carry the marking an earlier run gave it, and HAP never records a restored
   * service as the accessory's primary, so the door's marking demotes nothing and the door and the doorbell would each serialize as primary. The dressing pass
   * therefore takes the marking off a doorbell that carries one, and leaves a doorbell that carries none untouched, because a marking change is a configuration
   * change HomeKit is told about. A repeat pass finds the doorbell dressed and leaves it.
   */
  private configureDoorbell({ initialized }: ConfigurePass): void {

    if(this.hasCapability("door_bell")) {

      this.announceFeature({ kindLabel: "Doorbells", label: "Doorbell", option: "Hub.Doorbell" });
    }

    // Validate whether we should have this service enabled.
    const { service, transition } = this.validService({ serviceType: this.hap.Service.Doorbell,
      validate: this.hasCapability("door_bell") && this.hasFeature("Hub.Doorbell") });

    if(!service) {

      return;
    }

    if(initialized && (transition !== "attached")) {

      return;
    }

    if(service.isPrimaryService) {

      service.setPrimaryService(false);
    }
  }

  /* Configure our contact sensors for HomeKit. Eligibility is what the hardware reports as wired, taken together with the user's feature option, so a sensor is
   * created on positive evidence and one already present survives a window in which the hardware reports none. Turning the option off always removes it.
   *
   * Re-running this is how a wiring change reaches HomeKit mid-run, so it is written to be silent on repeat: the gate's callback speaks only when a present service is
   * being removed, the settling helper only when one is created, and a sensor is dressed only the first time this hub holds it - at adoption, or at its creation on
   * a later pass.
   */
  private configureTerminalInputs({ initialized }: ConfigurePass): void {

    this.configureDpsSensor({ initialized });

    // The selection is resolved once for the whole pass and each input tests its own membership, rather than the option being resolved again for every input.
    const selected = this.#selectedSensors();

    /* The same statement for a sensor selection the user emptied, made at adoption alone. The settings are fixed when the plugin starts, so every later pass finds the
     * same selection adoption already stated, and repeating the line on every device update would say nothing the user has not already read. A device that offers no
     * sensor in the settings page has nothing to state, so the model's own list is what the line is gated on...read from the hardware type the settings page scopes
     * options on, because a record from the official API carries a device type and no display model at all.
     *
     * The list is read last in the condition, so a device update - which always carries an initialized pass - and a user on the default selection both settle the
     * gate without walking the member table.
     */
    if(!initialized && !selected.length && this.#offersSensors()) {

      this.log.info("No sensors enabled.");
    }

    for(const { label, member, terminal } of terminalInputs) {

      const facts = terminalInput(this.uda, terminal);
      // The cast holds because every member of the terminal input table has a CONTACT_ reserved subtype of the same name.
      const reservedId = AccessReservedNames[("CONTACT_" + member) as keyof typeof AccessReservedNames];
      const gate = capabilityGate({ capability: facts.wired === true, toggle: selected.includes(member) });

      // Validate whether we should have this service enabled. A true verdict acquires the sensor, creating it where the accessory carries none.
      const { service, transition } = this.validService({ serviceType: this.hap.Service.ContactSensor, subtype: reservedId, suffix: " " + label,
        validate: (hasService: boolean) => {

          const isValid = gate(hasService);

          if(!isValid && hasService) {

            this.log.info("Disabling the " + label.toLowerCase() + ".");
          }

          return isValid;
        } });

      if(!service) {

        continue;
      }

      // Dress the sensor with the input's own reading the first time this hub holds it.
      this.#settleSensor({ initialized, label, reading: this.#contactReading(facts), service, transition });
    }
  }

  /* Settle a contact sensor its gate answered: announce one this pass attached, reconcile its tamper characteristic, and dress it the first time this hub holds it.
   * The transition the gate answers tells a created sensor from one found on the accessory, and the pass tells whether a found sensor is one an earlier pass
   * dressed: restored from the accessory cache, it carries the values it last held and none of its handlers, so adoption dresses it exactly as a creation does. The
   * dressing is the only writer of a sensor's starting values, with the tamper attach below the one exception; every change after it reaches the sensor through the
   * reading's own writers and the tamper sweep alone.
   *
   * The gate's own answer is what this reads rather than a second lookup, because a lookup after the gate would find the sensor the gate just created and answer
   * it as kept, and a sensor created on a device update would go undressed.
   *
   * @param options - The pass this settling runs as, the sensor's label, the reading it is dressed with, where one is established, and the sensor and transition
   *                  its gate answered.
   */
  #settleSensor({ initialized, label, reading, service, transition }: ConfigurePass & AcquireServiceResult &
    { label: string; reading: CharacteristicValue | undefined }): void {

    // A sensor this pass attached was dressed by nobody, whichever pass this is.
    const dressing = !initialized || (transition === "attached");

    if(transition === "attached") {

      this.log.info("Enabling the " + label.toLowerCase() + ".");
    }

    /* The tamper characteristic's presence follows the capability in both directions on every pass: the library attaches it where the hardware reports tampering and
     * removes it where the hardware stopped, so a sensor dressed before the capability arrived gains the characteristic and one carried from a cache the hardware
     * does not back loses it. The transition the call answers is what decides the one write below, and the accessory is marked for the next save whenever the
     * characteristic comes or goes, since that changes what Homebridge's accessory cache holds.
     */
    const tamper = validCharacteristic({ characteristic: this.hap.Characteristic.StatusTampered, service, validate: isTamperCapable(this.uda) });

    if(presenceChanged(tamper)) {

      this.platform.persistence.persist(this.accessory);
    }

    /* No contact sensor carries Status Active, because no fact about a sensor could drive it: reachability is No Response's to say, and nothing here can be switched off.
     * A sensor restored from the cache can still carry one, so it comes off on every pass, the accessory marked for the next save when it does.
     */
    if(presenceChanged(validCharacteristic({ characteristic: this.hap.Characteristic.StatusActive, service, validate: false }))) {

      this.platform.persistence.persist(this.accessory);
    }

    if(dressing) {

      this.#dressSensor(service, reading);
    }

    /* The tamper status is written, and its reader registered, from the held verdict whenever this pass put the characteristic on the sensor, or the sensor is
     * being dressed and the characteristic already stands - which is a sensor restored from the cache on capable hardware. So a standing sensor whose
     * characteristic stood already keeps what the tamper sweep last wrote, a sensor carrying none has nothing to write, and no sensor is written twice for one event.
     */
    if((tamper === "attached") || (dressing && (tamper === "kept"))) {

      service.updateCharacteristic(this.hap.Characteristic.StatusTampered, this.#tamperRendering(this.tamperVerdict));
      service.getCharacteristic(this.hap.Characteristic.StatusTampered).onGet(this.answering(() => this.#tamperRendering(this.tamperVerdict)));
    }
  }

  /* Dress a sensor the first time this hub holds it: its reading. The reading's handler answers the stored reading through the device's Not Responding rule, so a sensor
   * the plugin cannot vouch for refuses its reading rather than showing the last one, and that refusal is all an outage shows on a sensor. The tamper status is written
   * by the settling helper above, where the presence reconcile left the characteristic standing. The attach rather than a write is what lets the tamper sweep reach
   * each sensor without the hub keeping a roster: validCharacteristic attaches the characteristic through getCharacteristic, and updateServices, which the sweep
   * runs, writes only where testCharacteristic finds the characteristic.
   *
   * A position Access has yet to report is no reading to write, so the sensor keeps what it last showed, or HAP's default where this pass created it, until the
   * first position arrives through the delivery that writes every later one.
   */
  #dressSensor(service: Service, reading: CharacteristicValue | undefined): void {

    const contact = service.getCharacteristic(this.hap.Characteristic.ContactSensorState);

    if(reading !== undefined) {

      service.updateCharacteristic(this.hap.Characteristic.ContactSensorState, reading);
    }

    contact.onGet(this.answering(() => contact.value ?? reading ?? null));
  }

  /* How a tamper verdict renders in HomeKit - the one statement of it, read by the settling helper's own write and by the projection's sweep. Nothing established
   * renders normal, because HomeKit has no third value and a status restored from the accessory cache with no reading behind it is not one this plugin can assert.
   *
   * @param verdict - The tracked verdict to render.
   *
   * @returns What HomeKit is handed for that verdict.
   */
  #tamperRendering(verdict: boolean | undefined): CharacteristicValue {

    return verdict ? this.hap.Characteristic.StatusTampered.TAMPERED : this.hap.Characteristic.StatusTampered.NOT_TAMPERED;
  }

  /* Configure the door position sensor. It stands apart from the loop above because its eligibility comes from the family-by-family eligibility statement, which
   * reads the door-state model for most families, rather than a wiring-key pair, its state is maintained by the door-state delivery rather than read off the record,
   * and it reaches HomeKit through a manual getter that keeps its reading available to a garage door service even when the sensor itself is disabled.
   *
   * The door-state delivery calls this too, so a change in wiring evidence re-gates the sensor on that rail as well rather than waiting for a device update. Like
   * the loop above, it is a no-op on repeat by construction.
   */
  private configureDpsSensor({ initialized }: ConfigurePass): void {

    // The sensor is offered wherever the door's position is reported at all, which the getter below states once for every reader of that question.
    const gate = capabilityGate({ capability: this.#positionReported, toggle: this.#selectedSensors().includes("DPS") });

    // Validate whether we should have this service enabled. A true verdict acquires the sensor, creating it where the accessory carries none.
    const { service, transition } = this.validService({ serviceType: this.hap.Service.ContactSensor, subtype: AccessReservedNames.CONTACT_DPS,
      suffix: " " + DPS_LABEL, validate: (hasService: boolean) => {

        const isValid = gate(hasService);

        if(!isValid && hasService) {

          this.log.info("Disabling the " + DPS_LABEL.toLowerCase() + ".");
        }

        return isValid;
      } });

    if(!service) {

      return;
    }

    // The reading is the projection the delivery path maintains, so a dressing writes what we already hold rather than a fresh read of the record.
    this.#settleSensor({ initialized, label: DPS_LABEL, reading: this._hkDpsState, service, transition });
  }

  // Configure the door for HomeKit. Supports Lock and GarageDoorOpener service types.
  private configureLock({ initialized }: ConfigurePass): void {

    // First, remove the presentation that is not selected. The lookup is exact, so it removes the door's own service of that type and never a subtyped sibling of it.
    const serviceTypes = [ this.hap.Service.LockMechanism, this.hap.Service.GarageDoorOpener ];
    const selectedService = this.doorServiceType === "GarageDoorOpener" ? this.hap.Service.GarageDoorOpener : this.hap.Service.LockMechanism;

    for(const serviceType of serviceTypes) {

      if(serviceType !== selectedService) {

        this.validService({ serviceType, validate: false });
      }
    }

    // Validate whether we should have this service enabled.
    const { service, transition } = this.validService({ serviceType: selectedService, validate: isHub(this.uda) });

    if(!service) {

      return;
    }

    if(transition === "attached") {

      this.log.info("Presenting the door in HomeKit as a %s.", (this.doorServiceType === "GarageDoorOpener") ? "garage door opener" : "lock");
    }

    if(initialized && (transition !== "attached")) {

      return;
    }

    // Configure based on service type.
    if(this.doorServiceType === "GarageDoorOpener") {

      this.configureGarageDoorService(service);
    } else {

      this.configureLockService(service);
    }

    // Render the reading we already hold onto the presentation this pass dressed, through the same update a change in that reading runs.
    this.updateDoorServiceState();

    /* A lock this pass created carries HAP's default current state, which reads unlocked, so while Access has yet to report the door's lock it shows HomeKit's
     * Unknown instead. A lock restored from the cache keeps what it last showed, and every other control this pass created keeps HAP's default until a reading
     * arrives.
     */
    if((transition === "attached") && (selectedService === this.hap.Service.LockMechanism) &&
      (this.hkLockState === this.hap.Characteristic.LockCurrentState.UNKNOWN)) {

      service.updateCharacteristic(this.hap.Characteristic.LockCurrentState, this.hap.Characteristic.LockCurrentState.UNKNOWN);
    }

    // A vehicle gate's opener renders from the gate's position rather than from its lock, so the update above leaves it alone, and it takes its first rendering here.
    if((this.doorServiceType === "GarageDoorOpener") && isVehicleGate(this.uda)) {

      this.#updateGarageDoorState();
    }

    service.setPrimaryService(true);
  }

  // Configure a LockMechanism service.
  private configureLockService(service: Service): void {

    const current = service.getCharacteristic(this.hap.Characteristic.LockCurrentState);
    const target = service.getCharacteristic(this.hap.Characteristic.LockTargetState);

    // Each state answers the lock reading, and its own value while Access has yet to report the lock, which is what the lock last showed.
    current.onGet(this.answering(() => this.#lockRendering()?.current ?? current.value));
    target.onGet(this.answering(() => this.#lockRendering()?.target ?? target.value));

    target.onSet(this.answering(async (value: CharacteristicValue) => {

      // The lock reading and the target HomeKit showed, each as it stood before this write.
      const before = this.#lockRendering();
      const shown = target.value;
      const targetLocked = value === this.hap.Characteristic.LockTargetState.SECURED;

      /* A write asking for the state the door already holds has nothing to command, so it returns without dispatching. A door whose lock Access has yet to report
       * holds no state to compare the write against, so every write to it is sent.
       */
      if(before && (targetLocked === (before.current === this.hap.Characteristic.LockCurrentState.SECURED))) {

        return;
      }

      /* A refused command puts the target back on the reading it was written over. A door whose lock was not yet known when the write landed takes the reading
       * Access has reported since, and failing that what the target showed before the write, because any other value would be a guess.
       */
      if(!(await this.hubDoorLockCommand(targetLocked))) {

        this.timers.schedule(() => service.updateCharacteristic(this.hap.Characteristic.LockTargetState, (before ?? this.#lockRendering())?.target ?? shown),
          CHARACTERISTIC_REVERT_DELAY_MS);
      }

      const after = this.#lockRendering();

      if(after) {

        service.updateCharacteristic(this.hap.Characteristic.LockCurrentState, after.current);
      }
    }));
  }

  // Configure a GarageDoorOpener service.
  private configureGarageDoorService(service: Service): void {

    /* A service re-acquire registers the handlers below afresh, so any travel the machine was rendering, and any travel a write was showing while its command was
     * out, belonged to a presentation of the door that no longer exists. The door starts standing here, which also drains whatever timer the machine's travel had
     * armed, so the fresh opener renders the evidence from its first read and a command still out finds no commanded travel of its own when it comes back.
     */
    this.#enterDoorTransition({ phase: "idle" });

    /* What the opener answers when HomeKit asks. A door mid-travel answers with the travel rather than with the evidence: the evidence lags the door, so answering
     * it here would put a HomeKit read straight over the transitional state the write in front of it displayed. A commanded travel answers with the travel HomeKit
     * was shown, because the machine has not taken it yet and HomeKit is already showing it. A door at rest whose evidence establishes nothing answers what the
     * opener last showed.
     */
    const current = service.getCharacteristic(this.hap.Characteristic.CurrentDoorState);
    const getDoorState = (): CharacteristicValue | null => {

      const transition = this.#doorTransition;

      switch(transition.phase) {

        case "commanded":

          return this.#renderedTransition(transition.shown);

        case "idle":

          return this.#doorStateFromEvidence()?.current ?? current.value;

        case "closing":
        case "opening":
        case "stopped":

          return this.#renderedTransition(transition);
      }
    };

    current.onGet(this.answering(getDoorState));

    /* The target HomeKit is shown is the one it last asked for or the one the evidence last confirmed, both of them written to the characteristic, so the reader
     * answers that store...and a store with nothing written to it yet answers the evidence.
     */
    const target = service.getCharacteristic(this.hap.Characteristic.TargetDoorState);

    target.onGet(this.answering(() => target.value ?? this.#doorStateFromEvidence()?.target ?? null));

    target.onSet(this.answering(async (value: CharacteristicValue) => {

      const vehicleGate = isVehicleGate(this.uda);
      const shouldClose = value === this.hap.Characteristic.TargetDoorState.CLOSED;
      const duration = this.doorTransitionDuration;
      const running = this.#doorRunning;

      // What the opener showed before this write, which a refused command puts back while the evidence establishes nothing about where the door stands.
      const shownCurrent = current.value;
      const shownTarget = target.value;

      /* A door hub's opener answers every write with the same pulse, and a single-button operator turns that pulse into whatever its next move is, so a write for
       * the position the door's sensor already reads would move the door away from it: closing a closed door opens it. A door at rest whose position is reported
       * therefore takes no command for the position it already holds. A door stopped partway reads open as well, so an open written to it is not sent either,
       * because the pulse would as likely close it. A gate is left out: its open and close are separate commands, and a gate stopped partway needs its open.
       */
      if(!vehicleGate && this.#positionReported && (this.#doorTransition.phase === "idle") && (this.#doorStateFromEvidence()?.target === value)) {

        return;
      }

      /* A door already travelling is halted by a write whichever direction that write named, because operating a door mid-travel is what stops it, and a halt of an
       * opening keeps that opening's mark. A vehicle gate its users operate with open and close buttons alone has no stop to send, so a write while it travels
       * sends the direction it named, as a tap of that button does, and the machine takes that direction. Its setup is read at the write, so a gate set up anew in
       * Access is driven the new way on the next one. A door standing still - never moved, or halted and waiting - takes the direction the machine derives for it.
       * The halt and the direction read the machine's own transition, so a write made while an earlier write's command is still out decides from the transition
       * the controller has confirmed rather than from what HomeKit was shown.
       */
      const halting = ((running.phase === "opening") || (running.phase === "closing")) && !(vehicleGate && (gateButtons(gateSetup(this.uda)) === 2));
      const next: DoorTravel = halting ?
        ((running.phase === "opening") ? { lastDirection: "opening", phase: "stopped", seenOpen: running.seenOpen } : { lastDirection: "closing", phase: "stopped" }) :
        ((this.#resumedDoorDirection(running, shouldClose) === "opening") ? { phase: "opening", seenOpen: false } : { phase: "closing" });

      /* What HomeKit shows goes up as soon as the write lands, ahead of the command behind it, which is the responsiveness a door tile is expected to have. The
       * write commands its travel over whatever the machine is running, and the machine takes it only once that command comes back, so a command the controller
       * refuses leaves the machine and its expiry exactly where they stood. Until then the opener shows the commanded travel, so a read or a delivery inside that
       * gap answers what HomeKit was shown rather than the evidence the door has not yet moved from.
       */
      if(duration > 0) {

        this.#enterDoorTransition({ phase: "commanded", running, shown: next });
        service.updateCharacteristic(this.hap.Characteristic.CurrentDoorState, this.#renderedTransition(next));
      }

      /* Halting a gate is a command of its own, and the library scopes it to the hardware that has one. A client holding no path to carry it says so at debug and
       * the machine proceeds identically: the gate stands where its travel left it either way, and there is no second verb to reach for.
       *
       * A gate whose door has gone says the same and sends nothing, because there is no door left for the stop to name.
       */
      if(halting && vehicleGate) {

        const doorId = this.#doorId;

        if(!this.hubProjection) {

          this.log.debug("Unable to halt the gate. This device has no door control surface.");
        } else if(!doorId) {

          this.log.debug("Unable to halt the gate. The controller reports no door for it.");
        } else {

          try {

            await this.hubProjection.stop({ doorId });
          } catch(error) {

            this.log.debug("Unable to halt the gate: %s.", formatErrorMessage(error));
          }
        }

        // The gate stands where its travel left it whether or not the stop reached it, so the halt comes back as an accepted command.
        this.#doorCommandReturned(next, true);

        return;
      }

      // The command this write maps to on this hardware: a gate opens and closes on the commands its button setup gives it, which the shared lock command routes,
      // and a door hub's opener pulses its relay whichever direction was asked for.
      const accepted = await (vehicleGate ? this.hubDoorLockCommand(shouldClose) : this.hubDoorPulseCommand());

      // The command has come back, accepted or refused, which settles the travel this write commanded. A door with no travel time to model commanded no travel: it
      // runs no machine at all and renders from the evidence instead.
      if(duration > 0) {

        this.#doorCommandReturned(next, accepted);
      }

      /* Revert on failure. A door whose evidence establishes where it stands takes back the state its evidence or its travel renders. Its target is the one that
       * evidence confirms while the door stands, so no run of refused writes can leave the target beside a door it does not match, and the one opposite the write
       * while the door travels. A door whose evidence establishes nothing takes back the target it showed before the write, because any other target would be a
       * guess, and the state its travel renders or, while it stands, the state it showed at rest...what the opener showed before the write can be a travel an
       * earlier write was showing while its command was out, and no machine runs that travel once the door stands, so it rests on that target's end.
       */
      if(!accepted) {

        this.timers.schedule(() => {

          const evidence = this.#doorStateFromEvidence();
          const idle = this.#doorTransition.phase === "idle";

          if(evidence) {

            service.updateCharacteristic(this.hap.Characteristic.TargetDoorState, idle ? evidence.target :
              (shouldClose ? this.hap.Characteristic.TargetDoorState.OPEN : this.hap.Characteristic.TargetDoorState.CLOSED));
            service.updateCharacteristic(this.hap.Characteristic.CurrentDoorState, getDoorState());

            return;
          }

          service.updateCharacteristic(this.hap.Characteristic.TargetDoorState, shownTarget);
          service.updateCharacteristic(this.hap.Characteristic.CurrentDoorState, idle ? this.#atRest(shownCurrent, shownTarget) : getDoorState());
        }, CHARACTERISTIC_REVERT_DELAY_MS);
      }
    }));

    // ObstructionDetected is required - we always report no obstruction.
    service.getCharacteristic(this.hap.Characteristic.ObstructionDetected).onGet(this.answering(() => false));
  }

  // Configure a switch to manually trigger a doorbell ring event for HomeKit. A repeat pass finds the switch dressed and leaves it, which is what keeps a pending
  // ring's trigger on rather than pushing it back off underneath the ring.
  private configureDoorbellTrigger({ initialized }: ConfigurePass): void {

    if(this.hasCapability("door_bell")) {

      this.announceFeature({ kindLabel: "Doorbell automation triggers", label: "Doorbell automation trigger", option: "Hub.Doorbell.Trigger" });
    }

    // Validate whether we should have this service enabled.
    const { service, transition } = this.validService({ serviceType: this.hap.Service.Switch, subtype: AccessReservedNames.SWITCH_DOORBELL_TRIGGER,
      suffix: " Doorbell Trigger", validate: this.hasCapability("door_bell") && this.hasFeature("Hub.Doorbell.Trigger") });

    if(!service) {

      return;
    }

    if(initialized && (transition !== "attached")) {

      return;
    }

    // The switch mirrors ring truth: on while the doorbell is ringing, off while it is quiet.
    service.getCharacteristic(this.hap.Characteristic.On).onGet(this.answering(() => this.doorbellRingRequestId !== null));

    // The manual direction: with an official path the switch rings and cancels the doorbell, and without one it only reflects ring events. Whatever the outcome,
    // every write schedules exactly one wake that re-reads ring truth at fire time and settles the switch back onto the mirror...the controller's own ring and
    // cancel events stay the single owner of ring state, and the wake is a read of that state, never a second writer.
    service.getCharacteristic(this.hap.Characteristic.On).onSet(this.answering(async (value: CharacteristicValue) => {

      const official = this.controller.client.official;
      const action = doorbellTriggerAction({ officialAvailable: official !== null, ringing: this.doorbellRingRequestId !== null, value: value === true });

      // The default wake converges HomeKit's optimistic cache back onto the mirror almost immediately; a dispatched ring or cancel earns the longer reconcile
      // window instead, so the controller's own notification can arrive and win first.
      let revertDelay = CHARACTERISTIC_REVERT_DELAY_MS;

      switch(action) {

        case "unavailable":

          this.log.error("Ringing the doorbell requires the official Access API, which needs an API token to be configured.");

          break;

        case "ring":
        case "cancel":

          // The decision already encodes that these arms exist only with an official path; this gate restates that precondition for the compiler, which cannot
          // correlate the decision's result with the getter's nullability across the function boundary.
          if(official) {

            /* The controller's doorbell endpoint addresses the reader that carries the call surface, not the hub the trigger switch projects from. A reader names its
             * hub's hardware, which every door of a hub driving several shares, so such a door asks for the reader placed at its own door.
             */
            const readerId = doorbellReaderId({ devices: this.controller.client.state.snapshot().devices.values(),
              ...(this.#perDoor && { doorId: this.#doorId ?? "" }), hubId: this.#hubId });

            if(readerId === null) {

              this.log.error("Unable to %s the doorbell: no doorbell-capable reader is %s.", action, this.#perDoor ? "placed at this door" : "connected to this hub");

              break;
            }

            try {

              if(action === "ring") {

                await official.devices.triggerDoorbell(readerId);
              } else {

                await official.devices.triggerDoorbell(readerId, { cancel: true });
              }

              revertDelay = DOORBELL_TRIGGER_RECONCILE_DELAY_MS;
            } catch(error) {

              this.log.error("Unable to %s the doorbell: %s.", action, formatErrorMessage(error));
            }
          }

          break;

        case "none":

          break;
      }

      this.timers.schedule(() => service.updateCharacteristic(this.hap.Characteristic.On, this.doorbellRingRequestId !== null), revertDelay);
    }));

    // Initialize the switch.
    service.updateCharacteristic(this.hap.Characteristic.On, false);
  }

  /* Configure a switch to automate lock and unlock events in HomeKit beyond what HomeKit might allow for a lock service that gets treated as a secure service. A
   * repeat pass finds the switch dressed and leaves it, which is what keeps an unlocked door's trigger on rather than pushing it back off underneath the door.
   */
  private configureLockTrigger({ initialized }: ConfigurePass): void {

    if(isHub(this.uda)) {

      this.announceFeature({ kindLabel: "Lock automation triggers", label: "Lock automation trigger", option: "Hub.Lock.Trigger" });
    }

    // Validate whether we should have this service enabled.
    const { service, transition } = this.validService({ serviceType: this.hap.Service.Switch, subtype: AccessReservedNames.SWITCH_LOCK_TRIGGER,
      suffix: " Lock Trigger", validate: isHub(this.uda) && this.hasFeature("Hub.Lock.Trigger") });

    if(!service) {

      return;
    }

    if(initialized && (transition !== "attached")) {

      return;
    }

    const on = service.getCharacteristic(this.hap.Characteristic.On);

    // The trigger mirrors the lock: on while unlocked, off while locked, and its own value while Access has yet to report the lock, which is what it last showed.
    on.onGet(this.answering(() => this.#lockRendering()?.trigger ?? on.value));

    /* The switch drives the lock through the hub lock command, and a refused command puts the switch back: onto the other position where the lock was known when
     * the write landed, and otherwise onto the lock Access has reported since or, failing that, what the switch showed before the write.
     */
    on.onSet(this.answering(async (value: CharacteristicValue) => {

      const known = this.#lockRendering() !== undefined;
      const shown = on.value;

      // If we are on, we are in an unlocked state. If we are off, we are in a locked state.
      if(!(await this.hubDoorLockCommand(!value))) {

        this.timers.schedule(() => service.updateCharacteristic(this.hap.Characteristic.On, known ? !value : (this.#lockRendering()?.trigger ?? shown)),
          CHARACTERISTIC_REVERT_DELAY_MS);
      }
    }));

    // Initialize the switch from the lock reading, which a lock Access has yet to report leaves on what the switch last showed.
    const rendering = this.#lockRendering();

    if(rendering) {

      service.updateCharacteristic(this.hap.Characteristic.On, rendering.trigger);
    }
  }

  /* Configure a switch that holds the door under Access's keep locked rule while it is on and returns the door to its schedule when it is turned off. It belongs to
   * a hub's door like any other and never to a UA Gate's vehicle gate, whose lock Access does not report and which locks by closing, and an entry set at global or
   * controller scope is no exception. The switch reads the rule Access reports the door held by, so it follows Access when the rule is set or ended
   * there, keeps what it last showed until Access reports the door's rule, and a repeat pass finds it dressed and leaves it.
   */
  private configureKeepLocked({ initialized }: ConfigurePass): void {

    const eligible = isHub(this.uda) && (doorRole(this.uda) === "door");

    if(eligible) {

      this.announceFeature({ kindLabel: "Keep Locked switches", label: "Keep Locked switch", option: "Hub.Lock.KeepLocked" });
    }

    // Validate whether we should have this service enabled.
    const { service, transition } = this.validService({ serviceType: this.hap.Service.Switch, subtype: AccessReservedNames.SWITCH_KEEP_LOCKED,
      suffix: " Keep Locked", validate: eligible && this.hasFeature("Hub.Lock.KeepLocked") });

    if(!service) {

      return;
    }

    if(initialized && (transition !== "attached")) {

      return;
    }

    const on = service.getCharacteristic(this.hap.Characteristic.On);
    const holding = (): boolean | undefined => this.#keepsLocked(this.#doorStateEntry);

    // The switch answers the rule Access reports, and its own value while Access has yet to report the door's rule, which is what it last showed.
    on.onGet(this.answering(() => holding() ?? on.value));

    /* The switch sets or ends the rule, and a refused command puts the switch back onto the rule Access reports, or onto what it showed before the write while
     * Access has yet to report one.
     */
    on.onSet(this.answering(async (value: CharacteristicValue) => {

      const shown = on.value;

      if(!(await this.hubDoorKeepLockedCommand(value === true))) {

        this.timers.schedule(() => service.updateCharacteristic(this.hap.Characteristic.On, holding() ?? shown), CHARACTERISTIC_REVERT_DELAY_MS);
      }
    }));

    // Initialize the switch from the rule Access reports the door held by, which a rule Access has yet to report leaves on what the switch last showed.
    const held = holding();

    if(held !== undefined) {

      service.updateCharacteristic(this.hap.Characteristic.On, held);
    }
  }

  /* The payload each held state topic carries, read from the state this hub holds for it. A change publishes through here, the get topics answer through here, and
   * so does the broker-session restatement, so what a subscriber hears on a change, when a session begins, and on asking is one derivation. Each arm reads the
   * source its transition site writes: the lock and position readings the door-state delivery and the gate windows settle, a terminal input's sensor as the device
   * update leaves it, and the tamper verdict the projection holds. A position or a terminal input whose evidence is absent says unknown, read through the same
   * evidence answer the rails weigh to tell when that evidence moved. The switch is exhaustive over the held state topics, so a topic added to the catalog fails
   * compilation here until it has a payload.
   *
   * @param key - The held state topic to read.
   *
   * @returns The payload that topic carries now.
   */
  #statePayload(key: AccessStateTopic): string {

    switch(key) {

      case "dps":

        // A position nothing reports is unknown, whatever the reading a sensor kept through a gap in its evidence last held.
        if(!this.#evidencePresent(key)) {

          return "unknown";
        }

        return this.#contactPayload(this.hkDpsState);

      case "lock":

        return this.#lockPayload(this.hkLockState);

      case "rel":
      case "ren":
      case "rex":

        return this.#contactPayload(this.#terminalReading(key));

      case "tamper":

        return String(this.tamperVerdict ?? "unknown");
    }
  }

  // How a contact reading is spelled on its topic: open is true and closed is false, and anything else, no reading at all included, is unknown.
  #contactPayload(state: CharacteristicValue | undefined): string {

    switch(state) {

      case this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED:

        return "false";

      case this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED:

        return "true";

      default:

        return "unknown";
    }
  }

  // How a lock reading is spelled on its topic: locked is true and unlocked is false, and anything else, a lock Access has yet to report included, is unknown.
  #lockPayload(state: CharacteristicValue): string {

    switch(state) {

      case this.hap.Characteristic.LockCurrentState.SECURED:

        return "true";

      case this.hap.Characteristic.LockCurrentState.UNSECURED:

        return "false";

      default:

        return "unknown";
    }
  }

  /* A terminal input's reading as its sensor holds it, or nothing where the input has no reading to state: its sensor does not stand, or its terminal does not
   * report wired. A sensor kept through a gap in its wiring evidence holds the closed default rather than a reading, which is why its topic says unknown for as
   * long as the gap lasts rather than repeating that default as though the input had reported it.
   *
   * @param key - The catalog key of the input's topic.
   *
   * @returns The sensor's contact reading, or `undefined` where the input has none to state.
   */
  #terminalReading(key: AccessTerminalTopic): CharacteristicValue | undefined {

    for(const { member, topic } of terminalInputs) {

      if((topic !== key) || !this.#evidencePresent(key)) {

        continue;
      }

      return this.#terminalSensor(member)?.getCharacteristic(this.hap.Characteristic.ContactSensorState).value ?? undefined;
    }

    return undefined;
  }

  /* The contact sensor a terminal input stands as, or `undefined` where the accessory carries none.
   *
   * @param member - The input's member name, from which its reserved subtype is composed.
   *
   * @returns The sensor, or `undefined`.
   */
  #terminalSensor(member: (typeof terminalInputs)[number]["member"]): Service | undefined {

    // The cast holds because every member of the terminal input table has a CONTACT_ reserved subtype of the same name.
    return findService({ accessory: this.accessory, serviceType: this.hap.Service.ContactSensor,
      subtype: AccessReservedNames[("CONTACT_" + member) as keyof typeof AccessReservedNames] });
  }

  /* Whether the evidence a held state topic's reading stands on is present, which is the one answer the payload reader and the rails that weigh a move in it read.
   * The door's position needs the position reported at all, and a terminal input needs its terminal reporting wired. A lock and the tamper status read their state
   * alone, the tamper verdict's unknown being a reading of its own, so neither has evidence to lose.
   *
   * @param key - The held state topic to answer for.
   *
   * @returns Whether the topic's evidence is present.
   */
  #evidencePresent(key: AccessStateTopic): boolean {

    switch(key) {

      case "dps":

        return this.#positionReported;

      case "lock":
      case "tamper":

        return true;

      case "rel":
      case "ren":
      case "rex":

        return terminalInputs.some(({ terminal, topic }) => (topic === key) && (terminalInput(this.uda, terminal).wired === true));
    }
  }

  /* Whether the HomeKit control a topic describes exists on this accessory when it is asked, which is the one answer every MQTT surface of this hub reads: a topic is
   * published, restated, asked, and commanded only while it holds. It is read live rather than resolved once, because a hub's services appear and disappear mid-run
   * as its capabilities, its wiring, and its door evidence move. The switch is exhaustive over the hub topics, so a topic added to the catalog fails compilation
   * here until the control it describes is named.
   *
   * The door's position is shown by its position sensor, or by a garage door opener rendering from that position, and a terminal input by its own sensor whether
   * or not its wiring reports live. The tamper status is shown by any contact sensor carrying the characteristic. The doorbell is its Doorbell service alone: the
   * trigger switch mirrors a ring without being the doorbell HomeKit shows. A lock topic and the unlocks it attributes belong to the door they describe.
   *
   * @param key - The hub topic to answer for.
   *
   * @returns Whether the topic's control exists.
   */
  #topicPresent(key: AccessHubTopic): boolean {

    switch(key) {

      case "doorbell":

        return findService({ accessory: this.accessory, serviceType: this.hap.Service.Doorbell }) !== undefined;

      case "dps":

        return (findService({ accessory: this.accessory, serviceType: this.hap.Service.ContactSensor, subtype: AccessReservedNames.CONTACT_DPS }) !== undefined) ||
          ((findService({ accessory: this.accessory, serviceType: this.hap.Service.GarageDoorOpener }) !== undefined) && this.#positionReported);

      case "lock":
      case "unlock": {

        // The door is presented as a lock or as a garage door opener, each without a subtype, and the configure pass keeps at most one of them standing.
        const presentations = [ this.hap.Service.LockMechanism, this.hap.Service.GarageDoorOpener ];

        return presentations.some(serviceType => findService({ accessory: this.accessory, serviceType }) !== undefined);
      }

      case "rel":
      case "ren":
      case "rex":

        return terminalInputs.some(({ member, topic }) => (topic === key) && (this.#terminalSensor(member) !== undefined));

      case "tamper":

        return this.accessory.services.some(service => (service.UUID === this.hap.Service.ContactSensor.UUID) &&
          service.testCharacteristic(this.hap.Characteristic.StatusTampered));
    }
  }

  /* Publish on one of this hub's topics, which is the one place a hub topic is published from: a topic whose control does not exist publishes nothing, whether
   * the publish is a change, an event, or a broker session's restatement. A held state topic always says what the payload reader answers, so the change, the
   * restatement, and the get are one derivation, and a momentary topic carries the event it reports, which no held state could say.
   *
   * A held state topic's evidence is weighed here whether or not its control exists, so a rail that moved a reading and its evidence together states the topic
   * once, and the walk below finds nothing left to state for it.
   *
   * @param publish - The topic, and for a momentary topic the event it carries.
   */
  #publishTopic(publish: { key: AccessMomentaryTopic; payload: string } | { key: AccessStateTopic }): void {

    if(!("payload" in publish)) {

      this.#topicEvidence.set(publish.key, this.#evidencePresent(publish.key));
    }

    if(!this.#topicPresent(publish.key)) {

      return;
    }

    this.mqttPublish(mqttTopics[publish.key], ("payload" in publish) ? publish.payload : this.#statePayload(publish.key));
  }

  /* Publish each of the named held state topics whose evidence has moved since the topic was last weighed. This is how evidence that goes, or comes back, while
   * the reading stays put reaches the topic: a terminal rewired onto the reading its sensor already holds moves no characteristic, so no change would ever tell a
   * subscriber holding unknown that the reading is known again. A rail runs it once its readings have landed, so a topic whose reading moved too was stated and
   * weighed already. The topics it answers are what a rail reads to follow the same move onto a control that renders from that evidence.
   *
   * @param keys - The held state topics whose evidence the calling rail can move.
   *
   * @returns The topics whose evidence moved.
   */
  #publishMovedEvidence(keys: readonly AccessStateTopic[]): AccessStateTopic[] {

    const moved = keys.filter(key => this.#topicEvidence.get(key) !== this.#evidencePresent(key));

    for(const key of moved) {

      this.#publishTopic({ key });
    }

    return moved;
  }

  /* The get and set registrations each answered topic makes, under the lifetime it is handed. Each getter answers through the payload reader, or for the doorbell
   * from the ring the hub is holding, and each lock's setter drives that lock's command, refusing anything but true and false with an error. The record names
   * every topic the catalog gives a get or a set, so a topic given one fails compilation here until its registrations are written.
   *
   * @returns Each answered topic's registrations.
   */
  #topicAnswers(): Record<AccessAnsweredTopic, (lifetime: AbortSignal) => void> {

    return {

      doorbell: (lifetime) => this.mqttSubscribeGet(mqttTopics.doorbell, () => (this.doorbellRingRequestId !== null) ? "true" : "false", lifetime),
      dps: (lifetime) => this.mqttSubscribeGet(mqttTopics.dps, () => this.#statePayload("dps"), lifetime),
      lock: (lifetime): void => {

        this.mqttSubscribeGet(mqttTopics.lock, () => this.#statePayload("lock"), lifetime);

        this.mqttSubscribeSet(mqttTopics.lock, (value: string) => {

          switch(value) {

            case "true":

              void this.hubDoorLockCommand(true);

              break;

            case "false":

              void this.hubDoorLockCommand(false);

              break;

            default:

              this.log.error("Unable to process MQTT lock setting: %s.", value);

              break;
          }
        }, lifetime);
      }
    };
  }

  /* Bring each answered topic's registrations into line with whether its control exists: open a lifetime and register under it for a control that has appeared,
   * and abort the lifetime of one that has gone, which releases its registrations and, with the last handler on the topic, the broker subscription. A topic whose
   * control stands where it stood is left alone, so a pass over an unchanged record registers nothing a second time. It runs wherever a control can move: after
   * every configure pass, adoption's included, and after the door-state delivery re-gates the position sensor.
   */
  #reconcileTopicAnswers(): void {

    const answers = this.#topicAnswers();

    for(const key of Object.keys(answers) as AccessAnsweredTopic[]) {

      const lifetime = this.#topicLifetimes.get(key);

      if(this.#topicPresent(key) === (lifetime !== undefined)) {

        continue;
      }

      if(lifetime) {

        lifetime.abort();
        this.#topicLifetimes.delete(key);

        continue;
      }

      const opened = new AbortController();

      this.#topicLifetimes.set(key, opened);
      answers[key](opened.signal);
    }
  }

  /* Configure the restatement this device makes for the whole of its run. Its get and set topics are not among what this configures: each follows the control it
   * describes, through the reconcile above.
   */
  private configureMqtt(): void {

    /* Restate what this device holds each time the client establishes a broker session: its availability first, then every held state topic, each through the one
     * publish, which drops a topic whose control does not exist and reads the payload the get topics answer through. The client publishes nothing across an outage
     * and replays nothing after it, so this is how a subscriber that missed a statement hears the current one, and the client clears its change-gated memory ahead
     * of every session, which is what lets an unchanged availability go out again. The momentary topics are never restated, since a replayed event is the event
     * happening a second time. Every device states its availability, a reader as much as a hub. A reader carries no door, so no lock, position or unlock topic is its
     * own, and a doorbell it carries answers doorbell as a hub's does.
     */
    this.mqttOnConnect(() => {

      this.publishAvailability();

      for(const key of HELD_STATE_TOPICS) {

        this.#publishTopic({ key });
      }
    });
  }

  // The client's live entry for one door, absent only where no source had anything to say about that door.
  #doorEntry(locationId: string): AccessDoorStateEntry | undefined {

    return this.controller.client.doorStates.get(locationId);
  }

  /* The door's own door-state entry, or `undefined` when nothing about that door has been established. The position evidence reads it, and so does the construction
   * seed.
   *
   * The removal-window guard lives in the door identity read alone, because a lookup on the client's map cannot throw: once the identity has answered there is
   * nothing left here for a departing device to raise, and a hub inside that window names no door at all. Hardware that drives no door - a reader alongside a hub -
   * names none either and answers undefined for the same reason.
   */
  get #doorStateEntry(): AccessDoorStateEntry | undefined {

    const doorId = this.#doorId;

    return doorId ? this.#doorEntry(doorId) : undefined;
  }

  /* The identity of the door this hub drives, read through a removal-window guard because the library's handle raises a ReferenceError once the device has left
   * controller state or no longer drives exactly one door, which is the ordinary shape of a removal rather than a fault. This is the one statement of which door a
   * hub is answerable for - the door-state refresh, the ownership checks, the gate's commands and the construction seed all take their door from here - and the
   * one place that guard lives, because a lookup on the client's door-state map cannot throw once an identity has been resolved to read it under. A hub inside its
   * removal grace names no door rather than throwing, which matters because every hub on a controller sees every delivery.
   */
  get #doorId(): string | undefined {

    try {

      return this.hubProjection?.doorId;
    } catch(error) {

      if(error instanceof ReferenceError) {

        return undefined;
      }

      throw error;
    }
  }

  /* The hardware this hub's events name it by: the hub's own identity, which a reader's connection, a ring and a doorbell outcome all carry. A door of a hub driving
   * several shares it with its sibling doors while its own record is its port's, and a reader carries no hub view, so its own record is its hardware.
   */
  get #hubId(): string {

    return this.hubProjection?.hubId ?? this.uda.unique_id;
  }

  // Whether this accessory is one door of a hub driving several, which is what makes a delivery naming the hub's hardware ask which of its doors it is about.
  get #perDoor(): boolean {

    return this.#hubId !== this.uda.unique_id;
  }

  /* Whether a location is the door this hub drives.
   *
   * A hub inside its removal grace answers no rather than throwing, which matters because every hub on a controller sees every delivery and one hub's throw would
   * otherwise cost its siblings theirs.
   */
  #ownsDoor(locationId: string): boolean {

    return this.#doorId === locationId;
  }

  /* Whether a ring naming this hub's hardware is this door's. Every ring is on a hub driving one door, while one door of a hub driving several takes only the ring
   * for its own door: the door the ring names where it names one, and otherwise the door the ringing reader is placed at.
   *
   * @param ring - The ring's door, where it names one, and the reader that rang.
   *
   * @returns Whether the ring is this door's.
   */
  #ringsThisDoor(ring: { device_id: string; door_id?: string }): boolean {

    if(!this.#perDoor) {

      return true;
    }

    const doorId = ring.door_id ?? this.controller.client.state.snapshot().devices.get(ring.device_id)?.location_id;

    return (doorId !== undefined) && this.#ownsDoor(doorId);
  }

  /* Whether a doorbell ring is this door's to answer. A reader's ring names the hub its reader hangs off, and on a door of a hub driving several the ring's door
   * or its reader's placement settles which door. A wired doorbell's ring is owned by the door it names alone: which hardware it names is unsettled, since no capture
   * holds one, while the door is what the controller's own web interface answers it by. A wired ring naming no door belongs to no door, so it is said at debug and
   * dropped. A ring of any kind reaches a hub carrying the doorbell capability and no other.
   *
   * @param eventName - The name the ring arrived under.
   * @param ring      - The hub, door and reader the ring names.
   *
   * @returns Whether the ring is this door's.
   */
  #ringOwned(eventName: string, ring: { connected_uah_id: string; device_id: string; door_id?: string }): boolean {

    if(!this.hasCapability("door_bell")) {

      return false;
    }

    if(!isWiredDoorbellRing(eventName)) {

      return (ring.connected_uah_id === this.#hubId) && this.#ringsThisDoor(ring);
    }

    if(ring.door_id === undefined) {

      this.log.debug("Wired doorbell ring ignored: it names no door.");

      return false;
    }

    return this.#ownsDoor(ring.door_id);
  }

  /* Whether a remote unlock is about the door this hub drives.
   *
   * The controller reports this notification in two identity spaces: hub-class hardware names the device that performed the unlock, confirmed against captures, and a
   * gate is reported to name the door, which no capture settles (unifi-access, src/protocol/events.ts). So the read tolerates both. A packet naming this hub's
   * hardware is this hub's door ahead of the ownership read, except on one door of a hub driving several, where that hardware is every sibling door's too and the
   * packet says nothing about which of them was unlocked, so it is applied to none. Anything else is this hub's door or nothing of this hub's at all, and the
   * ownership read answers no for every door identity while this hub is inside its removal grace, because it drives no door then.
   *
   * @param packet - The remote unlock as the controller reported it.
   *
   * @returns Whether the unlock is about this hub's door.
   */
  #remoteUnlockOwned(packet: AccessEventPacket): boolean {

    if(packet.event_object_id === this.#hubId) {

      return !this.#perDoor;
    }

    return this.#ownsDoor(packet.event_object_id);
  }

  /* Whether this hub has positive evidence of a wired door position sensor - the one predicate every consumer of that question reads. The door-by-door answer is the
   * policy module's shared eligibility statement, which answers yes for a UA Gate's vehicle gate wherever it stands; this getter binds it to the live record and the
   * guarded door-state read.
   *
   * The Ultra's answer is eligibility - what the input is configured for - and never position. The position it reports is the stream's, so a window between a
   * just-flipped mode and the next door-state report closes on that report, with the sensor's conservative keep bridging it.
   */
  private get dpsEvidence(): boolean {

    return dpsSensorEligible({ device: this.uda, entry: this.#doorStateEntry });
  }

  /* Whether the door's position is reported at all, which is wherever the evidence above says a sensor is wired, and always for a UA Gate's vehicle gate, whose
   * opener renders from the position the location rail reports.
   *
   * The sensor's eligibility, the opener's rendering, the position topic's payload, and whether a garage door opener stands in for that topic's control all read
   * this one answer, so none of them can disagree about whether the door's position is known.
   */
  get #positionReported(): boolean {

    return this.dpsEvidence;
  }

  /* Whether the door's position reading puts it open. A door whose position is not reported answers no, because the lock relay it renders from otherwise says
   * nothing about where the door is: a relock is the relay settling, not the door coming back. A door whose position Access has yet to report answers no as well,
   * because nothing has seen it open. This is what marks an opening, and a halt that interrupted one, as having seen the door open.
   */
  get #positionOpen(): boolean {

    return this.#positionReported && (this.hkDpsState === this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED);
  }

  /* Project this hub's live door state into HomeKit. The controller's door-state loop calls this once from what it finds on arrival, and again on every change the
   * client's model records.
   *
   * The door the hub drives is read from the client's map under its own identity, which is how every door of a hub driving several arrives through the same
   * delivery as a single-door hub's one.
   *
   * The entries we read update live from the notification stream: the wiring keys behind them are live circuit detection, and the stream reports a wiring
   * transition as it happens. A refresh's dashboard read restates each door it names whole, as a report does, the topology seed fills only a door no entry names,
   * and an official read merges its facts over a held entry member by member.
   */
  public refreshDoorState(): void {

    const entry = this.#doorStateEntry;
    let readingMoved = false;

    // Nothing established is nothing to project.
    if(entry) {

      // Re-gate the sensor before applying state, so a change in wiring evidence reaches HomeKit on this rail too rather than waiting on a device update.
      this.configureDpsSensor({ initialized: true });

      // The re-gate can move the position topic's control, and so can the evidence it read, so the topics a subscriber can ask follow it on this rail too.
      this.#reconcileTopicAnswers();

      readingMoved = this.applyDoorState(entry);
    }

    // The entry carries the door's position evidence as well as its reading, so evidence that moved while the reading stayed put is stated once the readings have
    // landed.
    const evidenceMoved = this.#publishMovedEvidence(["dps"]).includes("dps");

    /* One opener update per delivery, made once the readings and the position evidence have landed, because an opener whose sensor is unwired renders from its
     * lock instead. A delivery that moved neither has nothing to tell the opener: a travel settles on a reading that moved, on the one check its accepted command
     * makes, or on its own expiry.
     */
    if(readingMoved || evidenceMoved) {

      this.#updateGarageDoorState();
    }
  }

  /* The one voice a door's lock state is announced in: the topic a subscriber reads, and the line a user reads where they asked for it, both under the door's own
   * name. Every writer of that state speaks here once the state has moved, so whichever side observed a transition - the controller reporting it, a window of ours
   * opening or ending, or a remote unlock arriving - a user reads one vocabulary and a subscriber one topic, whose payload is read from the state just written.
   * The one move that publishes without speaking here is a door-state delivery adopting a door's first lock reading, which nobody observed as a transition.
   *
   * @param locked - Whether the door is being announced as locked.
   */
  #announceLockState(locked: boolean): void {

    const doorName = this.#doorCommandName();

    this.#publishTopic({ key: "lock" });

    if(this.hints.logEvents.has("Lock")) {

      this.log.info("%s %s.", doorName.charAt(0).toUpperCase() + doorName.slice(1), locked ? "locked" : "unlocked");
    }
  }

  /* Settle the door on a reported lock state and announce the move, answering whether the door moved at all.
   *
   * A reported state moves the door only when it differs from what the door already reads, which is what lets the remote-unlock event and the door-state
   * delivery report the same transition and have it announced once: whichever reaches here first settles the door and speaks, and the one behind it finds the
   * door settled and stays silent. A UA Gate's vehicle gate never arrives here, because Access reports no lock state for it and its window settles it instead.
   *
   * A delivery that finds the door's lock unknown carries the door's first reading rather than a transition anyone observed, so the reading is adopted and its
   * topic published without a line, as a first tamper sighting is. A remote unlock is an unlock that happened, so it is said over an unknown lock as over a known
   * one, unless the door already reads unlocked.
   *
   * @param options - The lock state the door has been reported in, and whether a door-state delivery or a remote unlock reported it.
   *
   * @returns Whether the door moved.
   */
  #applyLockState({ lockState, source }: { lockState: CharacteristicValue; source: "delivery" | "remoteUnlock" }): boolean {

    if(lockState === this.hkLockState) {

      return false;
    }

    const adopting = (source === "delivery") && (this.hkLockState === this.hap.Characteristic.LockCurrentState.UNKNOWN);

    this.hkLockState = lockState;

    if(adopting) {

      this.#publishTopic({ key: "lock" });

      return true;
    }

    this.#announceLockState(this.isLocked(lockState));

    return true;
  }

  /* The lock reading Access reports for this door, from its door-state entry, or `undefined` where it reports none. A UA Gate's vehicle gate has none: the lock
   * member Access writes for it reads the gate operator's relays rather than whether the gate stands secured, so the member is set aside and the gate's lock is the
   * window this plugin keeps for it. The seed at adoption and every door-state delivery read the lock through here, so neither can take the relay for the gate.
   *
   * @param entry - The door's door-state entry, where it has one.
   *
   * @returns The reported lock reading.
   */
  #reportedLock(entry: { lock?: string } | undefined): string | undefined {

    return isVehicleGate(this.uda) ? undefined : entry?.lock;
  }

  /* Whether Access reports the door held under its keep locked rule, from the rule its door-state entry names. The Keep Locked switch reads this, and so does a lock
   * command deciding whether there is anything to send. Any other rule the entry states reads as no hold, the empty type Access states for a door no rule governs
   * and an unlock schedule among them. An entry carrying no rule, or a rule naming no type, has not established the door's rule at all, so it reads as unknown
   * rather than as a hold or its absence.
   *
   * @param entry - The door's door-state entry, where it has one.
   *
   * @returns Whether the door is held locked, or `undefined` where its rule is not established.
   */
  #keepsLocked(entry: { remain_unlock?: { type?: string } } | undefined): boolean | undefined {

    const type = entry?.remain_unlock?.type;

    return (type === undefined) ? undefined : (type === KEEP_LOCKED_RULE.type);
  }

  /* Open the vehicle gate's unlock window: the unlocked state, the announcement of it, and the relock that ends it once the gate's travel time has run.
   *
   * Access reports no lock state for the vehicle gate and nothing back over the event stream for a command of ours, so this window is the only lock truth the gate
   * has. An unlock of ours opens it, and so does every unlock Access reports at the gate, a remote unlock and a delivered badge, PIN or app unlock alike. That is
   * what lets the lock topic and the log tell one story about the gate whoever opened it.
   *
   * Opening is deliberately unconditional on the state we hold. Each unlock act that reaches here is its own announcement and arms the window afresh, so a gate
   * unlocked again while its window stands extends that window rather than being swallowed by the state it is already in; a delivered unlock is settled apart,
   * in `#applyDeliveredGateUnlock`.
   *
   * The announcement goes through the shared helper, so a window of ours speaks about the gate in the same voice every other door's reported state is spoken in.
   */
  #openGateLockWindow(): void {

    this.hkLockState = this.hap.Characteristic.LockCurrentState.UNSECURED;
    this.#announceLockState(false);
    this.#armGateRelock();
  }

  // Arm the relock that ends the vehicle gate's window once the gate's travel time has run.
  #armGateRelock(): void {

    this.timers.setTimeout(RELOCK_TIMER_KEY, () => this.#closeGateLockWindow(), this.doorTransitionDuration);
  }

  /* Settle a granted unlock the webhook delivered for the vehicle gate. An unlock of ours and a remote unlock come back as a delivery as well, and a delivery
   * inside the window cannot be told apart from the delivery of the unlock that opened it, so a delivery that finds the window standing extends it and leaves the
   * announcement to the arrival that opened it, while the delivery's own line still says who unlocked the gate. A
   * delivery that finds the gate secured opens the window the way every unlock does.
   */
  #applyDeliveredGateUnlock(): void {

    if(this.hkLockState === this.hap.Characteristic.LockCurrentState.UNSECURED) {

      this.#armGateRelock();

      return;
    }

    this.#openGateLockWindow();
  }

  /* End the vehicle gate's unlock window: retire the relock, and settle and announce the gate when a window was genuinely standing open.
   *
   * A window ends exactly once, whether the relock expires or a close command of ours lands, so the announcement is gated on the gate actually standing unlocked.
   * Whichever arrival settles the gate speaks, and every later one finds it settled and stays silent. Clearing the key first is safe from the relock's own callback,
   * because a fired one-shot has already left the registry.
   *
   * Nothing is awaited between the read and the writes, so no other arrival can settle the gate in between.
   *
   * The announcement goes through the shared helper, so a window of ours speaks about the gate in the same voice every other door's reported state is spoken in.
   */
  #closeGateLockWindow(): void {

    this.timers.clear(RELOCK_TIMER_KEY);

    if(this.hkLockState !== this.hap.Characteristic.LockCurrentState.UNSECURED) {

      return;
    }

    this.hkLockState = this.hap.Characteristic.LockCurrentState.SECURED;
    this.#announceLockState(true);
  }

  /* The name a door goes by mid-sentence in the lines its commands, its window helpers and its lock announcements write: a UA Gate's vehicle gate is the gate, and
   * every other door, the gate's pedestrian door among them, is the door.
   *
   * @returns The door's name.
   */
  #doorCommandName(): string {

    return isVehicleGate(this.uda) ? "gate" : "door";
  }

  /* The one shape a door command's refusal takes: the verb, the door as the user hears it, and the reason the command cannot be carried. Every refusal the
   * shared preamble and its gate form make is spoken here, so the voice cannot drift as commands are added.
   *
   * @param options - The verb the refusal names, the door's rendered name, and the reason, which carries its own terminal punctuation.
   */
  #refuseDoorCommand(options: { action: string; doorName: string; reason: string }): void {

    this.log.error("Unable to %s the %s. %s", options.action, options.doorName, options.reason);
  }

  /* The preamble every door command shares: name the door, resolve the control surface the command dispatches through, and refuse outright when the device carries
   * no such surface, the one refusal here. Reachability is refused before a command reaches this, at the HomeKit handler or the MQTT set it arrived through. The
   * surface travels in the answer rather than being re-checked by each caller, because TypeScript cannot carry a narrowing of the optional handle across a function
   * boundary...holding it in the target is what makes it non-optional where the command dispatches.
   *
   * @param action - The verb a refusal names.
   *
   * @returns The resolved door, or `null` when the command was refused and the caller has nothing left to do.
   */
  #resolveDoorCommand(action: string): DoorCommandTarget | null {

    const doorName = this.#doorCommandName();

    /* The commands are only reachable through the hub view of this device. An absent one cannot happen through the adoption path, which resolves the hub view first
     * and falls back to the plain device view only for hardware carrying no hub capability - the same capability this class's lock service is gated on - but the
     * handle is optional at construction, so this is the honest boundary rather than dead code.
     */
    if(!this.hubProjection) {

      this.#refuseDoorCommand({ action, doorName, reason: "This device does not expose door controls." });

      return null;
    }

    return { action, doorName, hub: this.hubProjection };
  }

  /* The preamble a UA Gate's vehicle gate's commands take: the shared one above with the door's own identity added to it, so every gate command names the door it
   * is for and a door that has gone refuses rather than leaving the library to resolve one.
   *
   * @param action - The verb a refusal names.
   *
   * @returns The resolved door carrying its identity, or `null` when the command was refused.
   */
  #resolveGateDoor(action: string): GateDoorTarget | null {

    const target = this.#resolveDoorCommand(action);

    if(!target) {

      return null;
    }

    const doorId = this.#doorId;

    if(!doorId) {

      this.#refuseDoorCommand({ action: target.action, doorName: target.doorName, reason: "The controller reports no door for it." });

      return null;
    }

    return { ...target, doorId };
  }

  /* Every failed dispatch a door command makes, reported in one sentence shape so the verb and the door read the same way whichever command sent it.
   *
   * The attribution fallback is not one of these. It stays inside #dispatchAttributed because the refusal it answers is a retry rather than a failure, and nothing
   * arrives here until that retry has had its turn. Nor is the gate halt, whose failure the opener's handler says at debug, because the gate stands where its
   * travel left it either way.
   *
   * @param target - The resolved door this command is addressed to.
   * @param send - The library call to make, given the control surface the target carries.
   *
   * @returns `true` when the controller accepted the command.
   */
  async #dispatchDoorCommand(target: DoorCommandTarget, send: (hub: AccessHubProjection) => Promise<void>): Promise<boolean> {

    try {

      await send(target.hub);
    } catch(error) {

      this.log.error("Unable to %s the %s: %s.", target.action, target.doorName, formatErrorMessage(error));

      return false;
    }

    return true;
  }

  /* Every command this plugin sends that can say who sent it, naming itself as the actor behind it so the controller's activity history records the automation
   * rather than the account the client authenticated with. Attribution is something only the published API can express, so a client holding no path to it refuses
   * the attributed command at the library's own routing gate, before anything reaches the wire...that refusal is the library's statement that the attribution is
   * unsayable here, and the answer to it is the same command without the actor. The retry carries everything else the caller asked for exactly as given, so the
   * door it names is the door it named.
   *
   * The refusal is caught by its own type alone. Every other failure is about the command rather than about the attribution, so it travels on to the caller's own
   * reporting untouched and is never retried behind the user's back.
   *
   * @param verb - The command as the fallback's line names it.
   * @param send - The library call to make, given the attribution it carries: the actor on the first attempt, and nothing on the retry.
   */
  async #dispatchAttributed(verb: string, send: (attribution: { actor?: AccessOfficialDoorUnlockActor }) => Promise<void>): Promise<void> {

    try {

      await send({ actor: ACCESS_UNLOCK_ACTOR });
    } catch(error) {

      if(!(error instanceof AccessCapabilityError)) {

        throw error;
      }

      this.log.debug("The attributed %s was refused, so it is being sent unattributed: %s.", verb, formatErrorMessage(error));

      await send({});
    }
  }

  /* Every unlock this plugin sends, attributed through the dispatch above.
   *
   * @param projection - The door control surface to dispatch on, resolved by the caller whose refusal names its own command.
   * @param options    - What the unlock carries beyond the actor: the door it names and the approach of a double driveway it is for, or nothing at all for hardware
   *                     that drives a single door.
   */
  async #dispatchUnlock(projection: AccessHubProjection, options: { doorId?: string; entryMethod?: AccessOfficialDoorEntryMethod } = {}): Promise<void> {

    await this.#dispatchAttributed("unlock", attribution => projection.unlock({ ...options, ...attribution }));
  }

  /* Open a UA Gate's vehicle gate the way its button setup in Access opens it. A gate driven by two or three buttons takes its own open command, the command
   * Access's own app sends it, rather than an unlock that only happens to open it; a double driveway takes an unlock naming its entry side; and every other setup,
   * and a gate reporting none, takes the plain unlock. Each goes through the attributed dispatch, so each falls back the same way on a client that cannot carry the
   * actor.
   *
   * @param options - The door control surface to dispatch on, the gate's door, and the setup the command read.
   */
  async #dispatchGateOpen({ doorId, hub, setup }: { doorId: string; hub: AccessHubProjection; setup: AccessGateSetup | undefined }): Promise<void> {

    if(gateButtons(setup) > 1) {

      await this.#dispatchAttributed("open", attribution => hub.open({ ...attribution, doorId }));

      return;
    }

    await this.#dispatchUnlock(hub, { doorId, ...((setup?.mode === "1_2") && { entryMethod: GATE_ENTRY_SIDE }) });
  }

  /* Close a UA Gate's vehicle gate through the library's own close command, the verb that hardware answers for the closing direction whatever its button setup.
   * The command this gate's opening direction sends opens it whichever direction it was asked for, so every surface that asks the vehicle gate to lock arrives
   * here instead.
   *
   * The controller reports nothing back over the event stream for a command of ours, so an accepted close hands the gate to #closeGateLockWindow rather than
   * waiting on an event that never arrives: without that, the write that asked for the close would push the gate's stale unlocked state straight back at HomeKit.
   *
   * @returns `true` when the controller accepted the close.
   */
  private async hubDoorCloseCommand(): Promise<boolean> {

    const target = this.#resolveGateDoor("close");

    if(!target) {

      return false;
    }

    if(!(await this.#dispatchDoorCommand(target, hub => hub.close({ doorId: target.doorId })))) {

      return false;
    }

    /* A removal that overtook the close while it was in flight leaves nothing here to settle. The controller accepted the command, which is what the answer
     * reports, but the window helper would announce on behalf of a device that is gone, so it is not reached.
     */
    if(this.signal.aborted) {

      return true;
    }

    this.#closeGateLockWindow();

    return true;
  }

  /* Pulse the relay a garage door opener hangs off on a door hub: a momentary unlock, which is the only motion that wiring has. Such an opener takes a single
   * input and answers every pulse of it the same way - it opens a closed door, closes an open one, halts one mid-travel, and reverses one that was halted - so
   * both directions of a HomeKit write dispatch this same pulse. No lock rule of any kind is involved: the configured lock delay governs the lock accessory, and
   * a rule that held the relay open would leave the door open rather than move it.
   *
   * A door hub drives one door and its handle resolves that door for itself, so the command carries no identity of its own while its lines still name the door.
   *
   * @returns `true` when the controller accepted the pulse.
   */
  private async hubDoorPulseCommand(): Promise<boolean> {

    const target = this.#resolveDoorCommand("operate");

    if(!target) {

      return false;
    }

    return this.#dispatchDoorCommand(target, hub => this.#dispatchUnlock(hub));
  }

  /* Hold a hub's door under Access's keep locked rule, or end the hold and return the door to its schedule through the reset rule: the Keep Locked switch's command.
   * The door's own handle addresses its door, and Access reports the rule back over the door-state rail, which is what the switch then reads.
   *
   * @param holding - Whether the door is being held rather than released.
   *
   * @returns `true` when the controller accepted the command.
   */
  private async hubDoorKeepLockedCommand(holding: boolean): Promise<boolean> {

    const target = this.#resolveDoorCommand(holding ? "lock and hold" : "release the hold on");

    if(!target) {

      return false;
    }

    return this.#dispatchDoorCommand(target, hub => hub.setLockRule(holding ? KEEP_LOCKED_RULE : { type: "reset" }));
  }

  /* Lock or unlock a hub's door: the one command every surface asking for either direction arrives at - the lock accessory, the automation trigger, the MQTT lock
   * topic and a vehicle gate's opener - whatever hardware stands behind it.
   *
   * @param isLocking - Whether the door is being locked rather than unlocked.
   *
   * @returns `true` when the controller accepted the command.
   */
  private async hubDoorLockCommand(isLocking: boolean): Promise<boolean> {

    /* A UA Gate's vehicle gate answers the locking direction with a close. Routing it here rather than at each surface that asks for it means the lock accessory,
     * the automation trigger, the MQTT topic, and the garage door opener all reach that verb through the one path they already share.
     */
    if(isLocking && isVehicleGate(this.uda)) {

      return this.hubDoorCloseCommand();
    }

    const action = isLocking ? "lock" : "unlock";

    /* The vehicle gate is opened through the library's own command naming its door, the one its button setup in Access gives it, which chooses the rail the
     * client's identity can carry it on and absorbs the wire shape on our behalf, and the window that opening starts is the gate's lock state. The setup is read at
     * the command rather than held, so a gate set up anew in Access is opened the new way on the next one, and a refusal names the command that was sent. Only the
     * unlock direction reaches here, the close command above having taken the other one.
     */
    if(isVehicleGate(this.uda)) {

      const setup = gateSetup(this.uda);
      const target = this.#resolveGateDoor((gateButtons(setup) > 1) ? "open" : action);

      if(!target) {

        return false;
      }

      if(!(await this.#dispatchDoorCommand(target, hub => this.#dispatchGateOpen({ doorId: target.doorId, hub, setup })))) {

        return false;
      }

      // The same removal check the close command makes: an unlock the controller accepted is answered as such, but a device removed while it was in flight has no
      // window left to open and nothing to announce it on.
      if(this.signal.aborted) {

        return true;
      }

      this.#openGateLockWindow();

      return true;
    }

    /* A door Access holds under its keep locked rule is locked and stays so, and a lock rule sent to it would end the hold, so locking it from any surface sends
     * nothing and answers accepted. A door whose rule Access has yet to report is sent the lock, so the door locks, at the cost of ending a hold that may stand.
     */
    if(isLocking && (this.#keepsLocked(this.#doorStateEntry) === true)) {

      return true;
    }

    /* Every other door, a UA Gate's pedestrian door among them, takes the lock-rule path every lock surface shares: a plain momentary unlock when it is unlocked
     * on the default settings, and a lock rule for every other command. Its handle addresses its own door, and Access reports its lock back over the door-state
     * rail. A garage door opener on this hardware is the momentary pulse instead.
     */
    const target = this.#resolveDoorCommand(action);

    if(!target) {

      return false;
    }

    // What this command should carry. Only a door on this path consults it: the vehicle gate is opened outright and relocked on a timer of our own, and it has
    // already returned.
    const decision = lockCommandRule({ delayInterval: this.lockDelayInterval, isLocking });

    // Execute the action the policy decided on: an unconfigured delay's unlock is the plain momentary unlock, and every other decision goes as a lock rule.
    return this.#dispatchDoorCommand(target, hub => (decision.kind === "unlock") ? this.#dispatchUnlock(hub) : hub.setLockRule(decision.rule));
  }

  /* Return the door's position as Access has established it, or `undefined` while it has not. The reading is held here rather than read off the position sensor,
   * because a sensor restored from the cache shows what it last showed rather than anything Access has reported, and because a garage door opener renders from
   * this reading whether or not the sensor is enabled.
   */
  private get hkDpsState(): CharacteristicValue | undefined {

    return this._hkDpsState;
  }

  // Return the current HomeKit lock state that we are tracking for this hub.
  private get hkLockState(): CharacteristicValue {

    return this._hkLockState;
  }

  // Set the current HomeKit lock state for this hub.
  private set hkLockState(value: CharacteristicValue) {

    // If nothing is changed, we're done.
    if(this.hkLockState === value) {

      return;
    }

    // Update the lock state, and every surface it drives.
    this._hkLockState = value;
    this.updateDoorServiceState();
  }

  /* How the lock reading renders on the surfaces it drives: the lock's current and target states and the Lock Trigger, derived together so none of them can
   * disagree with the others. A lock Access has yet to report renders as nothing at all, because a target state and a switch have no unknown of their own: every
   * writer skips it and every getter answers its characteristic's own value, so each surface keeps what it last showed until Access reports the lock.
   *
   * @returns The rendering, or `undefined` while the lock is unknown.
   */
  #lockRendering(): { current: CharacteristicValue; target: CharacteristicValue; trigger: boolean } | undefined {

    switch(this.hkLockState) {

      case this.hap.Characteristic.LockCurrentState.SECURED:

        return { current: this.hap.Characteristic.LockCurrentState.SECURED, target: this.hap.Characteristic.LockTargetState.SECURED, trigger: false };

      case this.hap.Characteristic.LockCurrentState.UNSECURED:

        return { current: this.hap.Characteristic.LockCurrentState.UNSECURED, target: this.hap.Characteristic.LockTargetState.UNSECURED, trigger: true };

      default:

        return undefined;
    }
  }

  /* How long this door's travel is modeled as taking, in milliseconds, or zero for a door whose travel is not modeled at all. It is read at every write and at
   * every opening of the vehicle gate's unlock window, and a transition or a window already running keeps the timer it armed.
   *
   * A UA Gate's vehicle gate with nothing configured falls back to the default the duration option offers, because its motion is much the same everywhere, and
   * the same span is how long its unlock window stands however it is presented. Every other door renders instantly until a duration has been configured for
   * it, which is the setting's whole purpose.
   */
  private get doorTransitionDuration(): number {

    const configured = this.getFeatureNumber("Hub.Door.TransitionDuration") ?? undefined;

    if((configured !== undefined) && (configured > 0)) {

      return configured * 1000;
    }

    return isVehicleGate(this.uda) ? VEHICLE_GATE_TRAVEL_MS : 0;
  }

  /* Where the door stands, as the pair of characteristics that describe it: the position HomeKit is shown and the target that agrees with it. Deriving both
   * from a single read is what keeps them from disagreeing, which two independent derivations eventually would.
   *
   * A UA Gate's vehicle gate reads its position from the location rail, which is where that hardware reports it. Every other door reads the door position sensor
   * wherever the evidence says one is wired, and the lock relay otherwise, which is all a door with no sensor has to say about where it is. A door rendering from
   * a position or a lock Access has yet to report has no evidence at all, so every writer leaves the opener as it stands, except that a travel no machine runs
   * rests on its target's end, and every getter answers what it last showed.
   *
   * @returns The door state to show, and the target that matches it, or `undefined` where the evidence establishes neither.
   */
  #doorStateFromEvidence(): { current: CharacteristicValue; target: CharacteristicValue } | undefined {

    const position = this.hkDpsState;
    const closed = this.#positionReported ? ((position === undefined) ? undefined : this.isClosed(position)) :
      ((this.hkLockState === this.hap.Characteristic.LockCurrentState.UNKNOWN) ? undefined : this.isLocked(this.hkLockState));

    if(closed === undefined) {

      return undefined;
    }

    return { current: closed ? this.hap.Characteristic.CurrentDoorState.CLOSED : this.hap.Characteristic.CurrentDoorState.OPEN,
      target: closed ? this.hap.Characteristic.TargetDoorState.CLOSED : this.hap.Characteristic.TargetDoorState.OPEN };
  }

  /* What a travel looks like on the characteristic. Only a running travel has a rendering of its own...a door standing still shows where the evidence puts it.
   *
   * @param travel - The travel being rendered.
   *
   * @returns The door state HomeKit is shown while that travel runs.
   */
  #renderedTransition(travel: DoorTravel): CharacteristicValue {

    switch(travel.phase) {

      case "closing":

        return this.hap.Characteristic.CurrentDoorState.CLOSING;

      case "opening":

        return this.hap.Characteristic.CurrentDoorState.OPENING;

      default:

        return this.hap.Characteristic.CurrentDoorState.STOPPED;
    }
  }

  /* Where an opener whose evidence establishes nothing stands once its machine is idle. A travel showing, whether a travel's expiry, a refused write or the
   * accessory cache left it there, comes to rest on the end its target names: closed for a closed target, and open for any other, because no machine runs it.
   * Every other state stands, a halt's stopped state among them, because a halt is already at rest and its target names a direction the door never reached.
   *
   * @param current - The current door state the opener shows.
   * @param target - The target door state the opener shows.
   *
   * @returns The current door state at rest.
   */
  #atRest(current: CharacteristicValue | null, target: CharacteristicValue | null): CharacteristicValue {

    const travels: readonly CharacteristicValue[] = [ this.hap.Characteristic.CurrentDoorState.OPENING, this.hap.Characteristic.CurrentDoorState.CLOSING ];

    if((current !== null) && !travels.includes(current)) {

      return current;
    }

    return (target === this.hap.Characteristic.TargetDoorState.CLOSED) ? this.hap.Characteristic.CurrentDoorState.CLOSED :
      this.hap.Characteristic.CurrentDoorState.OPEN;
  }

  /* The transition the machine itself runs, beneath any travel a write has shown while its command is out. Every decision about halting, direction and settling
   * reads this rather than the field, because only the machine's own transition says how the door is moving, and typing it without the commanded kind means a
   * reader that takes the running transition by type cannot be handed the commanded travel.
   */
  get #doorRunning(): DoorRunning {

    const transition = this.#doorTransition;

    return (transition.phase === "commanded") ? transition.running : transition;
  }

  /* Which way a write moves the door, from where the machine stands, for both hardware families in one place so the direction shown can never disagree with the
   * verb dispatched.
   *
   * A gate answers to distinct verbs, one opening it and the close command closing it, so it travels the way the write named, from a halt exactly as from a
   * standstill, and a gate driven by open and close buttons alone from a travel as well. A momentary operator answers to one input that carries no direction at
   * all, so a pulse against a halted door reverses whatever travel the halt interrupted, whichever direction HomeKit asked for.
   *
   * @param running     - The transition the machine runs.
   * @param shouldClose - Whether the write asked for the closed position.
   *
   * @returns The travel the door now runs.
   */
  #resumedDoorDirection(running: DoorRunning, shouldClose: boolean): "opening" | "closing" {

    if((running.phase === "stopped") && !isVehicleGate(this.uda)) {

      return (running.lastDirection === "closing") ? "opening" : "closing";
    }

    return shouldClose ? "closing" : "opening";
  }

  /* The one place the transition changes. The expiry belongs to the transition the machine runs and follows it by identity: it is armed or cleared exactly when the
   * running transition becomes a different object, so commanding a travel over the machine, or ending that command, never touches the expiry, while a new travel
   * re-arms it even when it runs the same phase as the travel it replaces. Registering under the key replaces whatever was armed there, which is what makes the
   * newest travel's expiry the only live one when writes overlap.
   *
   * The expiry is the guaranteed way out of every travel. A reading that shows the travel over settles one sooner, and a door nobody hears from again still comes
   * to rest. An expiry that lands while a command is out brings the machine to rest beneath the commanded travel and renders nothing, because HomeKit is showing
   * that travel until its command comes back.
   *
   * @param next - The transition to enter.
   */
  #enterDoorTransition(next: DoorTransition): void {

    const before = this.#doorRunning;

    this.#doorTransition = next;

    const running = this.#doorRunning;

    if(running === before) {

      return;
    }

    if(running.phase === "idle") {

      this.timers.clear(DOOR_TRANSITION_TIMER_KEY);

      return;
    }

    this.timers.setTimeout(DOOR_TRANSITION_TIMER_KEY, () => {

      const transition = this.#doorTransition;

      this.#enterDoorTransition((transition.phase === "commanded") ? { phase: "commanded", running: { phase: "idle" }, shown: transition.shown } : { phase: "idle" });
      this.#updateGarageDoorState();
    }, this.doorTransitionDuration);
  }

  /* Settle the travel a write commanded, once the command behind that write has come back. Only a commanded travel still showing this write's travel is this
   * write's to end, and the gate's halt comes back here as an accepted command.
   *
   * Accepted, the machine takes the travel, and the evidence is checked once against it, because a reading that already ends the travel - a close on a door
   * already reading closed, or a closed reading delivered while the command was out - would otherwise go unanswered until the next delivery or the expiry. The
   * check waits out the same pause a refusal's revert does: HAP stores the written target only once this write's handler has returned, and a settle made inside
   * the handler would have its target written over. Refused, the commanded travel ends onto the transition the machine was already running, which leaves that
   * transition and its expiry exactly where they stood.
   *
   * A later write's commanded travel stays shown: an accepted return beneath it hands the machine this travel, and a refused one leaves it be. A return that
   * finds no commanded travel at all, because a re-acquire or a later write's refusal ended it, changes nothing.
   *
   * @param travel   - The travel the returning write showed.
   * @param accepted - Whether the command was accepted.
   */
  #doorCommandReturned(travel: DoorTravel, accepted: boolean): void {

    const transition = this.#doorTransition;

    if(transition.phase !== "commanded") {

      return;
    }

    const shown = transition.shown === travel;

    if(!accepted) {

      if(shown) {

        this.#enterDoorTransition(transition.running);
      }

      return;
    }

    // The machine takes the travel with the mark the position reading gives it at this return, whether the door stood open before the write or left closed while
    // the command was out.
    this.#markOpening(travel);

    if(!shown) {

      this.#enterDoorTransition({ phase: "commanded", running: travel, shown: transition.shown });

      return;
    }

    this.#enterDoorTransition(travel);
    this.timers.schedule(() => this.#updateGarageDoorState(), CHARACTERISTIC_REVERT_DELAY_MS);
  }

  /* Mark a travel that answers to an opening's mark - an opening, or a halt that interrupted one - as having seen the door open, once the position reading puts the
   * door anywhere but closed. The mark is only ever set, because a door that has been seen open stays seen.
   *
   * @param travel - The travel to mark.
   */
  #markOpening(travel: DoorTravel): void {

    if("seenOpen" in travel) {

      travel.seenOpen ||= this.#positionOpen;
    }
  }

  /* Put the door's own state on the opener, which is the one place that service is written outside a HomeKit write of its own.
   *
   * A door standing still shows the evidence. A door mid-travel meets each position reading against the travel it is running. A closing, or a halt that
   * interrupted one, settles on a closed reading, because a door reporting itself closed has arrived, and waits out an open one, because a gate's position sensor
   * reads open while the gate is still closing and a door halted mid-travel reads open until it moves again. An opening, or a halt that interrupted one, never
   * settles on an open reading, because a position sensor reads open the moment the door leaves closed, long before it has finished opening...it settles on a
   * closed reading once it has seen the door open, which is the door coming back. A door whose position is not reported settles no travel at all, because the
   * relay it renders from moves with the command rather than with the door. A reading that settles nothing leaves the transition and the characteristic exactly
   * as they were, and the travel's own expiry remains its way out.
   *
   * A door whose evidence establishes nothing keeps what the opener shows, unless the opener shows a travel no machine runs, such as one its expiry has just
   * ended or one the accessory cache restored. That travel comes to rest on the end of the target the opener holds, which is the target HomeKit wrote for an
   * accepted command, rather than standing on the travel until Access reports a reading. A halt's stopped state stands, because a halt is already at rest, and
   * the target it holds names a direction the door never reached.
   */
  #updateGarageDoorState(): void {

    // Held while a delivery applies its readings, so the opener renders once from the finished pair rather than once per reading, and held while a write's command
    // is out, so nothing inside that gap renders over the travel HomeKit was shown.
    if(this.#doorStateApplying || (this.#doorTransition.phase === "commanded")) {

      return;
    }

    const travelling: DoorRunning = this.#doorTransition;
    const service = findService({ accessory: this.accessory, serviceType: this.hap.Service.GarageDoorOpener });

    if(!service) {

      return;
    }

    const evidence = this.#doorStateFromEvidence();

    if(travelling.phase !== "idle") {

      if(!this.#positionReported) {

        return;
      }

      // The first position reading that puts the door anywhere but closed marks an opening, and a halt that interrupted one.
      this.#markOpening(travelling);

      const settles = (evidence?.current === this.hap.Characteristic.CurrentDoorState.CLOSED) && (!("seenOpen" in travelling) || travelling.seenOpen);

      if(!settles) {

        return;
      }

      this.#enterDoorTransition({ phase: "idle" });
    }

    // A travel settles on nothing while the evidence establishes nothing, so the machine is at rest here.
    if(!evidence) {

      const shown = service.getCharacteristic(this.hap.Characteristic.CurrentDoorState).value;
      const rest = this.#atRest(shown, service.getCharacteristic(this.hap.Characteristic.TargetDoorState).value);

      if(rest !== shown) {

        service.updateCharacteristic(this.hap.Characteristic.CurrentDoorState, rest);
      }

      return;
    }

    service.updateCharacteristic(this.hap.Characteristic.TargetDoorState, evidence.target);
    service.updateCharacteristic(this.hap.Characteristic.CurrentDoorState, evidence.current);
  }

  /* Render the lock reading on every surface it drives: the door's lock, or a garage door opener on any door but a vehicle gate, which derives its state from the
   * lock relay where no position sensor is wired, and the Lock Trigger. A vehicle gate's opener renders from the gate's position, so its position deliveries update
   * it. A lock Access has yet to report renders nothing on the lock or the trigger, so each keeps what it last showed.
   */
  private updateDoorServiceState(): void {

    const rendering = this.#lockRendering();

    if(this.doorServiceType === "GarageDoorOpener") {

      // The opener renders from the door position sensor as well as the relay, and from the travel it may be running, so it has an update of its own rather than
      // one this reading composes.
      if(!isVehicleGate(this.uda)) {

        this.#updateGarageDoorState();
      }
    } else if(rendering) {

      // The door's lock carries no subtype.
      const service = findService({ accessory: this.accessory, serviceType: this.hap.Service.LockMechanism });

      service?.updateCharacteristic(this.hap.Characteristic.LockTargetState, rendering.target);
      service?.updateCharacteristic(this.hap.Characteristic.LockCurrentState, rendering.current);
    }

    // Update the lock trigger switch if enabled.
    if(rendering) {

      this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_LOCK_TRIGGER)?.updateCharacteristic(this.hap.Characteristic.On,
        rendering.trigger);
    }
  }

  /* What a terminal input reads: closed unless the terminal is in service and its reading says open. A terminal the hardware reports nothing about and one whose
   * row the library did not qualify both render as the same closed contact, so nothing downstream has to tell the two apart.
   *
   * @param facts - What the library's read established about the terminal.
   *
   * @returns The contact sensor state the terminal's live reading renders as.
   */
  #contactReading(facts: AccessTerminalInputFacts): CharacteristicValue {

    return ((facts.wired === true) && (facts.state === false)) ? this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED :
      this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED;
  }

  // Utility to retrieve a contact sensor state. Its open fallback is never reached from its caller, which confirms the service exists before reading it.
  private getContactSensorState(name: AccessReservedNames): CharacteristicValue {

    return this.accessory.getServiceById(this.hap.Service.ContactSensor, name)?.getCharacteristic(this.hap.Characteristic.ContactSensorState).value ??
      this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;
  }

  // Utility to set a contact sensor state.
  private setContactSensorState(name: AccessReservedNames, value: CharacteristicValue): void {

    this.accessory.getServiceById(this.hap.Service.ContactSensor, name)?.updateCharacteristic(this.hap.Characteristic.ContactSensorState, value);
  }

  // Whether this hub carries a capability the library names no predicate for - the doorbell and the access-method families - answered through the one predicate
  // the status feed and the settings page read too.
  private hasCapability(capability: string | readonly string[]): boolean {

    return deviceHasCapability(this.uda, capability);
  }

  /* Apply a door's reported state to HomeKit: the one place a door's position and lock reach their services, their MQTT tails, and their log lines. The opener
   * renders from the position evidence as well as these readings, so its update is the caller's to make once that evidence has landed too.
   *
   * Both members are optional because the door-state entry carries only what the client's model has established about the door. An ABSENT member updates nothing
   * at all - not established is not a state, and writing a default for it would manufacture a reading the controller never made.
   *
   * @param doorState - The door's reported state.
   *
   * @returns Whether the delivery moved the door's lock or position reading.
   */
  private applyDoorState(doorState: Pick<AccessDoorStateEntry, "dps" | "lock" | "remain_unlock">): boolean {

    // Whether this delivery moved a reading, which is what the caller's opener update reads.
    let changed = false;

    /* The Keep Locked switch follows the rule this delivery reports the door held by, so a rule set or ended in Access reaches it, and HAP writes nothing for a
     * reading the switch already shows. A delivery that establishes no rule leaves the switch on what it last showed.
     */
    const held = this.#keepsLocked(doorState);

    if(held !== undefined) {

      this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_KEEP_LOCKED)?.updateCharacteristic(this.hap.Characteristic.On, held);
    }

    // Update lock state, from the reading Access reports for this door. A member that establishes no reading is absent for the same reason a missing one is.
    const lock = this.toLockState(this.#reportedLock(doorState));

    if(lock !== undefined) {

      /* The opener renders from the position sensor and the relay together, so this delivery holds its update until the position reading below has landed as
       * well. Rendering from a half-applied pair would announce a state the door was never in, and would settle a running travel on the stale half of it.
       */
      this.#doorStateApplying = true;

      try {

        changed = this.#applyLockState({ lockState: lock, source: "delivery" }) || changed;
      } finally {

        this.#doorStateApplying = false;
      }
    }

    /* Update DPS state, from the position Access reports for this door. A member that establishes no position is absent for the same reason a missing one is. A
     * first position after none is the door's first reading rather than a transition anyone observed, so it is adopted and its topic published without a line, as
     * a first lock reading is.
     */
    const newDpsState = this.toDpsState(doorState.dps);

    if((newDpsState !== undefined) && (newDpsState !== this.hkDpsState)) {

      const adopting = this.hkDpsState === undefined;

      changed = true;

      // The reading is held whether or not the position sensor stands, and the sensor shows it where it does.
      this._hkDpsState = newDpsState;
      this.setContactSensorState(AccessReservedNames.CONTACT_DPS, newDpsState);
      this.#publishTopic({ key: "dps" });

      if(!adopting && ((this.doorServiceType === "GarageDoorOpener") || this.hints.logEvents.has("DPS"))) {

        this.log.info("%s is %s.", sentenceCase(DPS_LABEL), this.isClosed(newDpsState) ? "closed" : "open");
      }
    }

    return changed;
  }

  // A remote unlock the controller reported, applied to the door the packet names.
  private handleRemoteUnlock(packet: AccessEventPacket): void {

    if(!this.#remoteUnlockOwned(packet)) {

      return;
    }

    if(isVehicleGate(this.uda)) {

      // The same window a command of ours opens, begun on the controller's side instead, so it is settled and announced through the same helper.
      this.#openGateLockWindow();

      return;
    }

    /* Every other door, a UA Gate's pedestrian door among them, has no window of its own to open: its relock is the controller's own relay, reported back over the
     * door-state rail. So the unlock is applied here as one more reported reading, and an unlock the door-state rail has already delivered finds the door settled
     * and stays silent rather than announcing the same unlock a second time.
     */
    this.#applyLockState({ lockState: this.hap.Characteristic.LockCurrentState.UNSECURED, source: "remoteUnlock" });
  }

  /* Handle a device update, delivered once our own record has folded.
   *
   * Availability is deliberately absent from here: the device base's record loop states it from the same delivery and writes no service, so an arm here would be a
   * second statement of one reading. Lock and door position are absent for the same reason - the door-state model carries both, and its
   * delivery owns them. The access method model is a reading this handler does own, under that same doctrine: the record restates its configuration rows on every
   * delivery, so this is where they reach the model, and the switches read the model rather than the rows.
   */
  private handleDeviceUpdate(): void {

    /* The record's rows are the one feed that follows the controller's access methods between settings reads, whichever dialect carried a change onto them, so
     * folding them on every delivery is what keeps the model current.
     *
     * A model still unseeded after the fold belongs to a reader the rows have not answered for, and a delivery is the controller speaking for that device, which
     * makes a settings read that failed worth another attempt. The dispatch's own guards decide whether one launches: only an unseeded reader with an official
     * surface reads, and a read already in flight asks for nothing more.
     */
    this.#foldConfigRows();
    this.#dispatchAccessMethodSeed();

    /* Process any terminal input update events if our state has changed. Keying off whether the sensor exists means eligibility is never cached: an input with
     * no service contributes nothing, and one created mid-run is picked up on the very next update. A change always reaches the topic, which says what the
     * payload reader answers: the reading where the terminal reports wired, and unknown where the sensor stands through a gap in that evidence. The line is the
     * input's own report, so it is written only for a reading the terminal made.
     */
    for(const { label, member, terminal, topic } of terminalInputs) {

      const reservedId = AccessReservedNames[("CONTACT_" + member) as keyof typeof AccessReservedNames];

      if(!this.accessory.getServiceById(this.hap.Service.ContactSensor, reservedId)) {

        continue;
      }

      const facts = terminalInput(this.uda, terminal);
      const reading = this.#contactReading(facts);

      if(reading === this.getContactSensorState(reservedId)) {

        continue;
      }

      this.setContactSensorState(reservedId, reading);
      this.#publishTopic({ key: topic });

      if((facts.wired === true) && this.hints.logEvents.has(member)) {

        this.log.info("%s is %s.", sentenceCase(label), this.isClosed(reading) ? "closed" : "open");
      }
    }

    /* The record carries the wiring every terminal input reads, and part of the door's position evidence, so any of them that moved while its reading stayed put is
     * stated here, ahead of the re-gate as the readings are. That part is a position input whose duty the record states and which can move between the door's
     * position and another role (`dpsSensorEligible`), so an opener whose position evidence moved here redraws from what that evidence names: the position where
     * the input reads it, and the lock where it does not.
     */
    if(this.#publishMovedEvidence(HELD_STATE_TOPICS).includes("dps")) {

      this.#updateGarageDoorState();
    }

    // Project tampering ahead of the re-gate, so a sensor the re-gate creates on this delivery is dressed once, from the verdict this delivery established.
    const tamperMoved = this.projectTamperState();

    /* Re-gate every service this record can move, from the evidence this update brought with it. Running the whole pass unconditionally is what lets a capability
     * arriving or going, a rebound port whose record carries its relay data, and a wiring change reach HomeKit mid-run on any hub family rather than only on the one
     * that happened to be checked for it, and the pass is cheap and silent on repeat by construction. It dresses a service it creates and nothing else, because every
     * service already standing was dressed at adoption.
     */
    this.#configureServices({ initialized: true });

    /* The tamper topic follows the pass rather than the projection, because the pass is what puts the characteristic on each sensor and takes it off again: a
     * verdict this delivery moved is published only where a sensor carries it once the pass is done, so a capability arriving with its reading is heard and one
     * leaving takes its topic silent with it.
     */
    if(tamperMoved) {

      this.#publishTopic({ key: "tamper" });
    }

    /* The switches follow the record the same way: a method capability arriving or going reaches HomeKit on this delivery, from what the seeded model holds. A pass
     * over an unchanged record finds every switch dressed, registers nothing, and restates each switch's value; an unseeded model runs no pass at all, as the guard
     * inside states.
     */
    this.#materializeSeededSwitches();
  }

  /* Project tampering. The condition lives on this rail alone: the configure path adopts a baseline and dresses the sensors from it, and every change after that
   * arrives here, ahead of the delivery's service pass. A reading that agrees with the one we hold is not a change, and nothing below describes anything but a
   * change - the characteristic, the log, and the topic the caller publishes alike - so a restated record moves none of them. A reading that is a change lands in
   * the held verdict before the pass runs, which is what lets a sensor the pass creates, and a sensor the pass attaches the characteristic to, read the verdict
   * this delivery established rather than the one it moved past.
   *
   * The characteristic and the topic both carry the condition itself, so each moves on every change. The characteristic reaches every contact sensor of capable
   * hardware through the library's sweep, the pass being what puts it on each sensor and what takes it off again. The topic spells the reading's three answers as
   * they are, with unknown standing in for nothing established, so a subscriber holding unknown hears the reading return the moment it does; it is published by
   * the caller once the pass is done, because the topic exists only while a sensor carries the characteristic, and the pass is what settles which ones do. The log
   * announces transitions alone, because a reading seen for the first time is not one anybody observed. A reading the library withdraws - the console's tampering
   * alert switched off, so the hardware has stopped revising its tamper input - is a transition from a held verdict: a raised status clears, the change is said
   * once, and the verdict is forgotten so that the next reading to arrive is adopted on the log in silence exactly as a first sighting is. Hardware that stops
   * reporting the capability at all is that same transition with its own sentence, and the characteristic leaves every sensor through the pass rather than through
   * the sweep here, so nothing is written to a characteristic that is about to go, and the topic goes silent with it; the return of either the capability or the
   * reading is adopted in silence, as every first sighting is.
   *
   * A raise and clear that both fall inside a connectivity gap is undetectable on any rail, since the controller keeps no tamper history and the notification
   * frames name no device...so what we project after a gap is simply where the hardware stands now.
   *
   * @returns Whether the held verdict moved, which is what the caller's publish of the topic waits on.
   */
  private projectTamperState(): boolean {

    const capable = isTamperCapable(this.uda);
    const verdict = capable ? tamperState(this.uda) : undefined;

    if(verdict === this.tamperVerdict) {

      return false;
    }

    const held = this.tamperVerdict;

    this.tamperVerdict = verdict;

    if(capable) {

      updateServices(this.accessory, this.hap.Characteristic.StatusTampered, this.#tamperRendering(verdict));
    }

    // A first sighting is adopted without a word.
    if(held === undefined) {

      return true;
    }

    // A raised condition, its clearing, and its withdrawal are each said once, the withdrawal with why the status reads normal.
    switch(verdict) {

      case undefined:

        this.log.info(capable ? "Tampering alerts are turned off on the controller, so the tamper status reads normal until they are turned on again." :
          "The device no longer reports tamper detection, so its tamper status is withdrawn until it does.");

        break;

      case true:

        this.log.info("Tampering detected.");

        break;

      case false:

        this.log.info("Tampering no longer detected.");

        break;
    }

    return true;
  }

  // Handle doorbell ring events, a reader's and a wired doorbell's alike, which differ only in how a ring is owned.
  private handleDoorbellRing(packet: AccessEventPacket): void {

    // Classify once at the head and read the typed payload from there. The classifier is pure and total, so a packet that isn't a ring simply doesn't match.
    const event = AccessClient.classifyPacket(packet);

    if((event?.kind !== "doorbellRing") || !this.#ringOwned(packet.event, event.payload)) {

      return;
    }

    /* The ring type declares door_guard_ids required because every capture carries it, but the library's runtime validator admits a ring on channel and device_id
     * alone, so the member can legally be absent at runtime and an unguarded read would throw out of the whole ring chain. The suppression exists because the type
     * says the fallback can never fire; the validator contract says otherwise.
     */
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    const guardIds = event.payload.door_guard_ids ?? [];

    // The discovery aid for configuring the door guard filter: every ring that reaches this point records the guard ids it carries.
    this.log.debug("Doorbell ring door guards: %s.", guardIds.join(", "));

    // An absent-or-empty guard list passes by the filter's own fail-open contract, so an unclassifiable ring can never be silenced.
    if(!doorbellRingAllowed({ filter: this.doorbellGuardFilter, guardIds })) {

      this.log.debug("Doorbell ring ignored: no door guard matched the configured filter.");

      return;
    }

    // Trigger the doorbell event in HomeKit.
    findService({ accessory: this.accessory, serviceType: this.hap.Service.Doorbell })?.getCharacteristic(this.hap.Characteristic.ProgrammableSwitchEvent)
      ?.sendEventNotification(this.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);

    /* A ring stands until the cancel naming its request id ends it, and the trigger switch and the doorbell get mirror it while it does. The id is declared required,
     * but the library admits a ring on its channel and reader alone and no capture holds a wired ring's members, so a ring arriving with none still rings and
     * leaves nothing standing that no cancel could end.
     */
    if(typeof event.payload.request_id === "string") {

      this.doorbellRingRequestId = event.payload.request_id;

      // Update our doorbell trigger, if needed.
      this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_DOORBELL_TRIGGER)?.updateCharacteristic(this.hap.Characteristic.On, true);
    }

    // Publish to MQTT, where the doorbell HomeKit shows exists.
    this.#publishTopic({ key: "doorbell", payload: "true" });

    if(this.hints.logEvents.has("Doorbell")) {

      this.log.info("Doorbell ring detected.");
    }
  }

  /* Publish and log who unlocked one of this hub's doors, from a webhook delivery.
   *
   * Ownership is the door alone. The hub that drives a door owns that door's unlocks, and the reader that presented the credential never publishes them, so one
   * physical unlock reaches exactly one accessory rather than every accessory that took part in it.
   *
   * For a door whose lock Access reports, nothing here touches HomeKit state. The notification socket owns that lock state and already reports the transition;
   * this rail carries the attribution that socket has no room for, which is why an attributed unlock produces the socket's line and this one rather than either
   * replacing the other. A UA Gate's vehicle gate is the exception: Access reports no lock state for it, and this delivery is where a badge, PIN or app unlock at
   * the gate is reported, so a granted one settles the gate's unlock window as every unlock Access reports there does.
   */
  private handleUnlockDelivery(delivery: AccessConsumedWebhookDelivery<typeof ACCESS_WEBHOOK_EVENTS.doorUnlock>): void {

    if(!this.#ownsDoor(delivery.data.location.id)) {

      return;
    }

    const attribution = unlockAttribution(delivery);

    if(isVehicleGate(this.uda) && unlockGranted(attribution)) {

      this.#applyDeliveredGateUnlock();
    }

    this.#publishTopic({ key: "unlock", payload: JSON.stringify(attribution) });

    // The sentence is composed rather than formatted in place, because the door's name is whatever an administrator called it and has no business being read as a
    // format string.
    if(this.hints.logEvents.has("Lock")) {

      this.log.info("%s", describeUnlock({ attribution, door: delivery.data.location.name }));
    }
  }

  /* Log how a doorbell call ended, from a webhook delivery.
   *
   * Ownership is the hub the ringing reader hangs off, keyed exactly as the notification socket's own ring is: the delivery names the reader that rang and that
   * reader's record names its hub. The delivery's own host member reads empty on every capture, so the connection is the only thing that names the hub at all. A
   * door of a hub driving several shares that hub with its sibling doors, so it also takes only an outcome whose location is its own door.
   *
   * There is no MQTT topic for an outcome. A call ending is a fact about the call rather than about the door, and the doorbell topic already carries the ring and
   * its cancellation.
   */
  private handleDoorbellOutcome(delivery: AccessConsumedWebhookDelivery<typeof ACCESS_WEBHOOK_EVENTS.doorbellCompleted>): void {

    if((delivery.data.device?.connected_hub_id !== this.#hubId) || (this.#perDoor && !this.#ownsDoor(delivery.data.location.id))) {

      return;
    }

    if(this.hints.logEvents.has("Doorbell")) {

      this.log.info("Doorbell call ended: %s", lowerFirst(doorbellOutcome(delivery.data.object.reason_code)));
    }
  }

  // Handle doorbell cancel events.
  private handleDoorbellCancel(packet: AccessEventPacket): void {

    const event = AccessClient.classifyPacket(packet);

    if(event?.kind !== "doorbellCancel") {

      return;
    }

    if(this.doorbellRingRequestId !== event.payload.remote_call_request_id) {

      return;
    }

    this.doorbellRingRequestId = null;

    // Update our doorbell trigger, if needed.
    this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_DOORBELL_TRIGGER)?.updateCharacteristic(this.hap.Characteristic.On, false);

    // Publish to MQTT, where the doorbell HomeKit shows exists.
    this.#publishTopic({ key: "doorbell", payload: "false" });

    if(this.hints.logEvents.has("Doorbell")) {

      this.log.info("Doorbell ring cancelled.");
    }
  }

  // Handle hub-related events.
  private eventHandler(packet: AccessEventPacket): void {

    switch(packet.event) {

      case ACCESS_DEVICE_UPDATE_EVENT:

        this.handleDeviceUpdate();

        break;

      case "access.remote_view":

        this.handleDoorbellRing(packet);

        break;

      case "access.remote_view.change":

        this.handleDoorbellCancel(packet);

        break;

      default:

        break;
    }
  }
}
