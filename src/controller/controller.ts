/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * controller.ts: Access controller device class for UniFi Access.
 */
import { ACCESS_WEBHOOK_EVENT_LIST, ACCESS_WEBHOOK_FRESHNESS_WINDOW_MS } from "../settings.ts";
import type { AccessAccessory, AccessAccessoryContext } from "../types.ts";
import type { AccessAccessoryOwnership, AccessControllerPhase, AccessLoginOutcome, ConnectFailure, ControllerIdentity, ControllerOwnershipKeys, DecoratedSerial,
  MembershipClaims, MembershipEntry } from "../policy.ts";
import { AccessApiError, AccessClient, isAccessWebhookDelivery, isPrivilegeRefusal, maskAddressCredentials, selectAccessPoints, selectControllerUptime,
  selectDoorStates, verifyWebhookSignature } from "unifi-access";
import type { AccessControllerConfig, AccessLogging, AccessOfficialWebhookEndpoint, AccessState, AccessStateDevice, ConnectIdentity, ConnectOptions,
  OfficialApi } from "unifi-access";
import type { HomebridgePluginLogging, HttpListenerRequest, MqttClient, MqttPublishInit, Nullable } from "homebridge-plugin-utils";
import { MQTT_AVAILABILITY_OFFLINE, MQTT_AVAILABILITY_ONLINE, debugGatedLog, formatErrorMessage, guardedDispatch, isHbpuAbortError, loopFaultReporter,
  mqttConnectionSettings, mqttTopic, onAbort, parseJson, prefixedLog, repeatDemotedLog, resolveNameOverride, retry, superviseLoop } from "homebridge-plugin-utils";
import { accessoryOwnership, canTransition, composeConnectIdentity, controllerIdentity, createConnectRetryPolicy, createMembershipSelector, deviceDisplayName,
  deviceModel, deviceName, deviceRecord, deviceSerial, isManagedRecord, isSupportedAccessDevice, isUnsupportedSetup, membershipVerdict, orphanedWebhookRegistrations,
  projectedRecords, recordByIdentity, recordByMac, serialForm, webhookDeliveryFresh, webhookEndpointPath, webhookEndpointUrl, webhookRegistrationPlan,
  webhookRegistrations, webhookSignatureHeader } from "../policy.ts";
import type { AccessControllerOptions } from "../options.ts";
import { AccessDeliveryLedger } from "../webhooks.ts";
import type { AccessDevice } from "../devices/device.ts";
import { AccessEvents } from "./events.ts";
import { AccessHub } from "../devices/hub.ts";
import type { AccessPlatform } from "../platform.ts";
import { RemovalStabilityGate } from "./removal.ts";
import { mqttTopics } from "../mqtt.ts";

/**
 * The connect port: how a controller reaches its Access controller.
 *
 * This is the class's one external boundary, and it is named here rather than reached for inline so that standing a controller up does not require a network. A
 * controller transitively owns the whole accessory graph, its observe loops, and its webhook lifecycle, and none of that can be exercised at all if the one call
 * that establishes a client cannot be answered.
 *
 * The port only decides WHAT connect is called. Everything around it - the startup-resilient retry, the schedule it chooses for each failure, the shutdown checks -
 * is the controller's own and is unaffected by which implementation answers.
 */
export type AccessControllerConnect = (options: ConnectOptions) => Promise<AccessClient>;

// The default port: the real client. Wrapped rather than referenced so the static's own this binding stays with its class.
const defaultConnect: AccessControllerConnect = (options) => AccessClient.connect(options);

/* The user-readable reason carried by a library line's structured context, or undefined where it carries none. Everything else a context holds is a raw object or a
 * value that means nothing outside a debug transcript, so a reason is the one member lifted out of one: the library composes it from the failure's own cause chain,
 * which makes it a sentence fragment already addressed to the user. The search walks every trailing parameter rather than the first alone, because a line is free to
 * attach its context behind parameters of its own.
 */
const contextReason = (parameters: readonly unknown[]): string | undefined => {

  for(const parameter of parameters) {

    if((typeof parameter !== "object") || (parameter === null) || !("reason" in parameter)) {

      continue;
    }

    const reason = parameter.reason;

    if((typeof reason === "string") && (reason.length > 0)) {

      return reason;
    }
  }

  return undefined;
};

/* The one rendering of a failure to configure webhooks, shared by the permissions refusal and the generic failure so they cannot disagree about what a refusal
 * reads as. The controller's own diagnostic joins the rendered message under the same containment rule formatErrorMessage applies to a cause, so a controller that
 * answers with its message repeated as its diagnostic is printed once rather than twice.
 */
const renderWebhookFailure = (error: unknown): string => {

  const rendered = formatErrorMessage(error);

  if(!(error instanceof AccessApiError) || (error.detail === undefined)) {

    return rendered;
  }

  // Trimmed of one terminal period exactly as a cause's message is, so the diagnostic lands inside the sentence it joins rather than ending it early.
  const detail = error.detail.replace(/\.$/, "");

  return rendered.includes(detail) ? rendered : (rendered + ": " + detail);
};

// An empty name names nothing, so it answers as absent and a ?? chain falls through it to the next name exactly as it falls through a missing one.
function nonEmptyName(name: Nullable<string> | undefined): string | undefined {

  return name?.length ? name : undefined;
}

export class AccessController {

  // The unifi-access client - the single owner of protocol truth: the reduced state, the realtime channel, recovery, and door state. Established by #connect() and
  // torn down through its asynchronous disposal. Definite-assignment typed for the connected lifetime; it is genuinely unset until the first connect resolves, which
  // a controller whose address can never work never reaches, and #liveClient() is the one place that unset state is read.
  public client!: AccessClient;
  public readonly config: AccessControllerOptions;
  public readonly configuredDevices: Map<string, AccessDevice>;
  public events!: AccessEvents;
  public readonly log: HomebridgePluginLogging;
  public mqtt: Nullable<MqttClient>;
  public readonly platform: AccessPlatform;
  public readonly removals: RemovalStabilityGate;
  // The unifi-access client logger. It shares this controller's log destination but gates error output through logApiErrors, so teardown noise stays quiet.
  readonly #clientLog: AccessLogging;
  // How this controller reaches its Access controller. The real client answers it in every configuration the plugin builds.
  readonly #connectClient: AccessControllerConnect;
  // The composed connect identity, written once by the constructor's gate on its success path and the only identity source #connect reads - the raw configuration is
  // never consulted again. Definite-assignment typed because the gate's inert early return leaves it unwritten, a state the platform's own identity gate means never
  // arises in practice.
  readonly #identity!: ConnectIdentity;
  /* The hubs this controller has said it leaves out of HomeKit, by their own record identity, so each is said once for as long as it stays out. A hub leaves this set
   * once it drives a door again, one or several, which is what lets it be said afresh if it later loses its doors. It lives as long as the controller, because a
   * reconnect re-reads the same hardware and saying it again on every recovery would be noise, while a restart builds a new controller that says it once more.
   */
  readonly #leftOutHubs: Set<string>;
  // This controller's own membership selector instance. The memo is one slot per instance, so a shared selector would be thrashed by two controllers' interleaved
  // stores and neither would keep its reference stability.
  readonly #membershipSelector: (state: AccessState) => readonly MembershipEntry[];
  #name: string;
  // Lifecycle phase, mutated only through transition().
  #phase: AccessControllerPhase;
  // The terminal shutdown abort, fired exactly once in transition("shuttingDown") when this controller stops, after its final words. Every loop and every per-device
  // controller composes against it, so a stop tears the whole tree down as one cascade.
  readonly #shutdownController: AbortController;
  // The one run of the shutdown sequence, null until something asks for it.
  #shutdownRun: Nullable<Promise<void>>;
  #unsupportedDevices: Record<string, boolean>;
  /* This controller's webhook registration, or null when it holds none. The registration is active exactly when this is non-null, and it is set and cleared as one
   * value so the endpoint, the replay ledger, and the route it feeds can never disagree about whether webhooks are running.
   *
   * The warn-once latch lives inside the bundle rather than beside it, which is what gives a fresh registration a fresh latch by construction instead of by
   * someone remembering to reset one.
   */
  #webhook: Nullable<{ endpoint: AccessOfficialWebhookEndpoint; ledger: AccessDeliveryLedger; refusalWarned: boolean; route: Disposable }>;

  constructor(platform: AccessPlatform, accessOptions: AccessControllerOptions, connect: AccessControllerConnect = defaultConnect) {

    this.config = accessOptions;
    this.#connectClient = connect;
    this.configuredDevices = new Map();
    this.mqtt = null;
    // A controller that never connects prefixes every line it writes with this name, so the address it falls back to is named through unifi-access's mask.
    this.#name = nonEmptyName(accessOptions.name) ?? maskAddressCredentials(accessOptions.address);
    this.#leftOutHubs = new Set();
    this.#membershipSelector = createMembershipSelector();
    this.#phase = "connecting";
    this.platform = platform;
    this.#shutdownController = new AbortController();
    this.#shutdownRun = null;
    this.#unsupportedDevices = {};
    this.#webhook = null;

    /* Derive our logger from the platform's, prefixing every line with this controller's name so its output is attributable at a glance, and gating debug at this
     * controller's own scope so a controller-suffixed Log.Debug entry turns on this controller and everything it manages.
     *
     * The gate wraps the prefix rather than the other way around, so a suppressed debug line costs one predicate call and no string composition. The predicate reads
     * this controller's identity on every call rather than capturing it here...the identity derives from the controller document the live client holds, so the gate
     * reads the address form until that document arrives and the serial from then on, and a Log.Debug entry applies while it names the form then in force.
     */
    this.log = debugGatedLog(prefixedLog(this.platform.log, () => this.name), () => this.platform.featureOptions.test("Log.Debug", undefined, this.id));

    /* The removal gate lives as long as this controller and is never rebuilt on a reconnect, because its first-stabilization latch is a fact about this process's whole
     * life. It follows the log and the abort controller it is handed, and it reaches the accessory graph only through these acts: a removal re-enters the departure path
     * with the delay bypassed, so the ownership guards still read at the fire, and the sweep runs here at the root.
     */
    this.removals = new RemovalStabilityGate({

      actions: { removeDevice: (accessory: AccessAccessory): void => this.removeHomeKitDevice(accessory, true), runSweep: (): void => this.#sweepRemovableDevices() },
      clock: platform.clock,
      graceSeconds: (): number => this.getFeatureNumber("Controller.DelayDeviceRemoval") ?? 0,
      log: this.log,
      signal: this.signal
    });

    /* The unifi-access client logger. The library logs complete sentences with structured context attached as trailing parameters, and rendering that context inline
     * would put raw object dumps in front of the user - so each non-debug level emits the sentence alone at its level and echoes the full line, context included, to
     * debug, where the forensic detail belongs. A string reason is the one member that comes out of the context and into the user's line, because it is the only one
     * that is already words for them: the library composes it from the failure's cause chain, so it joins the sentence in the same colon-then-reason form our own
     * connect-failure line uses. Every level goes through our own logger, so a library line is attributable to the controller that produced it exactly as the lines we
     * write ourselves are, and the echo answers to the debug gate. Error output is additionally gated by logApiErrors so teardown noise stays quiet, while the echo is
     * left out of that gate so debug logging captures the full record even where the user-facing line is suppressed.
     *
     * The composed line reaches write() as one finished string with no format parameters, so a percent sign inside a reason is text rather than a format directive.
     */
    const routeClientContext = (write: (message: string) => void): ((message: string, ...parameters: unknown[]) => void) => {

      return (message: string, ...parameters: unknown[]): void => {

        const reason = contextReason(parameters);

        write((reason === undefined) ? message : (message.replace(/\.$/, "") + ": " + reason + "."));

        if(parameters.length) {

          this.log.debug(message, ...parameters);
        }
      };
    };

    this.#clientLog = {

      debug: (message: string, ...parameters: unknown[]): void => this.log.debug(message, ...parameters),
      error: routeClientContext((message: string): void => {

        if(this.logApiErrors) {

          this.log.error(message);
        }
      }),
      info: routeClientContext((message: string): void => this.log.info(message)),
      warn: routeClientContext((message: string): void => this.log.warn(message))
    };

    // Compose the identity we will connect with. The platform gates the same configuration before we are constructed, so an inert controller here is a defense that
    // never fires in practice rather than an expected path.
    const identity = composeConnectIdentity(accessOptions);

    if(identity.error !== undefined) {

      this.log.info(identity.error);

      return;
    }

    this.#identity = identity.identity;

    /* Stop when the plugin's lifetime ends. The platform owns the one shutdown registration and every controller composes from its signal, which is the same composition
     * the device base applies one layer down.
     */
    onAbort(this.platform.signal, () => void this.shutdown());
  }

  /**
   * Stop this controller: every loop, timer and connection it stood up ends, and its accessories stay and refuse until a restart. Homebridge's shutdown asks for this
   * through the platform's signal, and so does the platform for a login rejected past connect, so the first call runs the sequence and every later call reads that one
   * run and repeats nothing. A stop that itself rejects is said here, once, whichever caller asked first. So the run held here cannot reject, and the promise the
   * signal's listener voids has nothing to float...a rejection that floats ends the process.
   *
   * @returns A promise that settles once the one run of the shutdown sequence has.
   */
  public async shutdown(): Promise<void> {

    await (this.#shutdownRun ??= this.#runShutdown().catch((error: unknown): void => {

      this.log.error("Unable to finish stopping the UniFi Access controller: %s.", formatErrorMessage(error));
    }));
  }

  /* The shutdown sequence, in the order the graceful MQTT end of homebridge-plugin-utils asks for. Homebridge's shutdown reaches it through the platform's abort, once
   * the platform has awaited each client's end, so there the end below is already over and this runs inside the few seconds Homebridge gives it. A login rejected past
   * connect runs the same sequence while the process runs on, so what it ends stays ended until a restart. A controller with no MQTT client has no words to wait on, so
   * it runs straight through in its caller's own turn.
   */
  async #runShutdown(): Promise<void> {

    // Tear down the removal gate's timers unconditionally, ahead of the MQTT end below. The stability sweep and every pending delayed removal are deferred destructive
    // acts that must not fire against a controller going away, and a login rejected past connect on a long-up controller has a sweep armed and already due, so leaving
    // this to the transition below would let that sweep run inside the end's hold. The transition's own push clears the same state once it lands, and the gate's
    // lifetime binding is the last backstop.
    this.removals.reset();

    // End the MQTT client gracefully, which states every registered final word, each device's retained offline and this controller's, while the broker session still
    // holds. It comes ahead of the transition below, because aborting the signal the client and those words live on leaves the words unsaid. The rest of the plugin is
    // not quieted for this bounded grace: anything that publishes meanwhile is refused at debug, and a removal clock that re-arms is cancelled by the transition. A login
    // rejected past connect has had no turn in which to open a session, so there the client simply ends, and a retained value stands as the last run left it.
    if(this.mqtt) {

      await this.mqtt.end();
    }

    // Mark the lifecycle phase before tearing down. This is the single chokepoint that aborts the terminal shutdown signal, so every observe loop unwinds as one cascade
    // and the disconnect below runs with each of them already on its way out.
    this.transition("shuttingDown");

    await this.#disconnect();
  }

  /**
   * Initialize our connection to the UniFi Access controller. The one-time entry point called at startup: it establishes the connection, creates the event bridge
   * and MQTT, performs the initial device population, and spawns the observe loop that keeps us in sync with the controller.
   *
   * The outcome is what this controller can be held to for the rest of the session, and the platform's own cross-controller decisions read it. Each exit reports
   * what it settled about our identity rather than whether it did any work: an exit taken before we ever connected leaves the identity unknown, while the disabled
   * exit connected first and therefore knows exactly who it is even though it will serve nothing.
   *
   * @returns What this login settled about this controller's identity.
   */
  public async login(): Promise<AccessLoginOutcome> {

    // The plugin has been disabled globally. This gate asks the plugin-wide question alone, so it consults global feature-option scope directly rather than
    // hasFeature, whose answer a per-controller entry would speak for...whether this particular controller is wanted is the check below, once it has connected.
    if(!this.platform.featureOptions.test("Device")) {

      this.log.info("Disabling this UniFi Access controller.");

      return "unavailable";
    }

    if(!(await this.#connect())) {

      return "unavailable";
    }

    // Now that we know the controller configuration, check to see whether the user has disabled it.
    if(!this.hasFeature("Device")) {

      this.log.info("Disabling this UniFi Access controller in HomeKit.");

      /* Unregister the accessories for this controller that Homebridge may have restored already. Any that arrive later are caught as they are restored. The
       * claims membership makes are read once for the whole pass, and each admitted accessory retires directly: the filter has already answered the ownership
       * question, and the public path's gate would only ask it a second time.
       */
      const claims = this.#membershipClaims(this.client.state.snapshot());

      for(const accessory of this.platform.accessories.filter(x => this.#isOurs(x, claims))) {

        this.#retire(accessory);
      }

      /* Turning a controller off in HomeKit must also stop it delivering webhooks, since nothing here will be listening for them. The retirement runs while the
       * client is still alive, because deleting a registration is an official call like any other.
       */
      const official = this.client.official;

      if(official) {

        await this.#retireWebhook(official);
      }

      await this.client[Symbol.asyncDispose]();

      return "disabled";
    }

    // Initialize our UniFi Access events bridge.
    this.events = new AccessEvents(this);

    /* Initialize MQTT, if configured. The library resolves both settings in one place, and the rule it applies is that a configured option answers in every state
     * it can be in: an option the user turned off, or enabled without giving it a value, is the user saying MQTT is off for this controller. The controller's own
     * configuration properties answer only where no option speaks. A null answer means there is nothing to connect to, so no client is constructed at all. The
     * platform's shutdown and this controller's own stop each end the client gracefully, so this controller and each device state their final words while the session
     * still holds, and the client binds to our terminal shutdown signal as well, so its connection can never outlive this controller.
     *
     * A controller reached with an API token alone answers by its address identity, so a per-controller option entry addresses it exactly as it addresses a
     * credentialed controller and its broker and topic resolve at controller scope like any other's. The configuration properties answer only where no option
     * speaks, whichever identity the controller holds.
     */
    const mqttSettings = mqttConnectionSettings({ config: this.config, controller: this.id, featureOptions: this.platform.featureOptions });

    this.mqtt = mqttSettings && this.platform.mqttFactory({ ...mqttSettings, log: this.log }, { signal: this.signal });

    this.#configureAvailability();

    // Inform the user about the devices we see. This fires once here, so a device that arrives mid-run gets no retroactive line...the adding-to-HomeKit line covers
    // it instead.
    const state = this.client.state.snapshot();

    for(const { id } of this.#membershipSelector(state)) {

      const device = deviceRecord(id, state);

      if(device) {

        this.log.info("Discovered %s: %s.", this.resolveDeviceModel(device), this.getDeviceName(device, this.resolveDeviceName(device), true));
      }
    }

    // Perform the initial device population and spawn the observe loop that keeps membership in sync.
    this.#startMembershipObserver();

    // Spawn the observe loop that keeps every hub's door state current.
    this.#startDoorStateObserver();

    // Spawn the observe loop that states the controller's availability and every device's on each transition, and heals what an outage staled.
    this.#startConnectionObserver();

    /* Bring our webhook registration into line, after the observers and off the startup path. The membership seed above constructs every hub synchronously, so by
     * the time any delivery can be routed each hub present at startup is already listening for it; startup itself never waits on an official round trip; and a
     * fault is logged by the primitive rather than escaping a login the platform calls unawaited.
     */
    guardedDispatch({ handler: async (): Promise<void> => this.#configureWebhooks(), label: "webhook configuration", log: this.log });

    return "reporting";
  }

  /* Establish a connection to the Access controller. AccessClient.connect() is atomic - it authenticates, fetches what the identity can reach, seeds the state
   * model, and brings the realtime channel up as one ready-or-throws operation, owning recovery and the periodic refresh failsafe internally. We wrap it in a
   * startup-resilient retry that waits by the library's own recovery schedules: its slower refusal schedule while the controller refuses the identity, its
   * privilege or the rate of our requests, and its recovery schedule for every other fault. The retry runs until the controller accepts us or we shut down, so a
   * password or role corrected on the controller is picked up by a later attempt rather than by a restart, as the library's recovery loop picks it up mid-session.
   *
   * The exception is a fault no attempt can change: an address no URL can carry, which unifi-access refuses before anything is sent, and a controller that does not
   * offer its API to a token alone. The policy vetoes it, the retry ends on that attempt, and we say once what needs correcting, because asking the controller again
   * can only repeat the same answer.
   *
   * The backoff between attempts waits on the platform's clock rather than on the platform's timers, so a suite walks the whole ladder on virtual time instead of
   * serving it out in real seconds.
   *
   * The policy tells us why every retried attempt failed, and we say so at the level the policy read: an unbounded retry that reports nothing leaves a user with no way
   * to tell a controller that is slow to appear from one that fails the same way on every attempt. Each report runs through one repeat-demoting log keyed by the key the
   * policy read, so a failure is said in full the first time and again whenever its key changes, and an unchanged key goes to debug. The key is the type of failure,
   * and a refused sign-in's also carries the controller's code for it, so a sign-in refused for a new reason is said in full. A rate limit is said by its type alone,
   * whichever spelling its 429 arrives in, because it is the controller asking to be asked less often and the retry already waits it out on the slower refusal
   * schedule. The attempt wraps the report rather than the failing call, because a rejection inside an attempt releases its lines at full level and remembers nothing.
   * A connect that succeeds ends the run and announces itself below, and an attempt torn down by our own shutdown is an orderly teardown rather than a reason to
   * report, which is why the shutdown is read ahead of the attempt...inside it, a teardown would write a line at its level for a new key and a debug line for a repeat.
   */
  async #connect(): Promise<boolean> {

    const failures = repeatDemotedLog(this.log);
    const { backoff, shouldRetry } = createConnectRetryPolicy({

      onFailure: ({ key, level, reason, type }: ConnectFailure): void => {

        if(this.#isShuttingDown()) {

          return;
        }

        failures.attempt((log: HomebridgePluginLogging): void => {

          const severity = (level === "error") ? "error" : "warn";

          if(type === "rate-limit") {

            log[severity]("Unable to connect to the UniFi Access controller because it is rate limiting requests, and will keep trying on the slower refusal schedule.");

            return;
          }

          // A certificate nothing trusts closes on the remedies that fix it, because unifi-access's reason names the listener and the verifier's refusal but nothing
          // the user can change.
          const remedy = (type === "certificate") ? " Turn off certificate verification for this controller in the plugin settings, or install a trusted certificate " +
            "on your console and on the Access developer API." : "";

          log[severity]("Unable to connect to the UniFi Access controller, and will keep trying: %s.%s", reason, remedy);
        }, (): string => key);
      }
    });

    try {

      this.client = await retry((signal) => this.#connectClient({ host: this.config.address, log: this.#clientLog, signal,
        verifyTls: this.config.verifyTls === true, ...this.#identity }), { attempts: Infinity, backoff, clock: this.platform.clock, shouldRetry, signal: this.signal });
    } catch(error) {

      /* The attempts are unbounded, so the retry rejects only on our own shutdown, which is an orderly teardown rather than a failure to report, or on one of the
       * policy's vetoes. The shutdown is read first, so a veto meeting a shutdown in progress stays as quiet as every other attempt a shutdown ends. A veto is said here
       * and nowhere else, because the policy reports nothing for it, and unifi-access's message names an address with any credentials it held masked.
       */
      if(!this.#isShuttingDown()) {

        this.log.error(isUnsupportedSetup(error) ?
          "Unable to connect to the UniFi Access controller, and will not keep trying until a username and password are added in the plugin settings and Homebridge is " +
            "restarted, because this controller does not offer its API to a token alone: %s." :
          "Unable to connect to the UniFi Access controller, and will not keep trying until its address is corrected in the plugin settings: %s.",
        formatErrorMessage(error));
      }

      return false;
    }

    /* A connect that resolves once shutdown has begun, the final words' grace included, must not resurrect this controller's lifecycle, nor build an MQTT client the
     * platform's shutdown never reached to end. The freshly-established client is otherwise orphaned, so dispose it and bail before anything else reads it.
     */
    if(this.#isShuttingDown()) {

      await this.client[Symbol.asyncDispose]();

      return false;
    }

    const controllerInfo = this.client.controllerInfo;
    // The host hardware's own type, under whichever spelling the controller document answers with. A client that reads no controller document answers none of them,
    // and the empty string is what the composition below tests to leave that controller's name undecorated.
    const controllerType = controllerInfo?.host.device_type ?? controllerInfo?.host.shortname ?? "";

    /* Assign our log-prefix name unless the user stated a preference, falling back to the address when the controller has not named itself, and qualify it with the
     * host hardware's type so a controller-scoped line names the hardware it came from at a glance. An empty configured name and an empty reported name fall through
     * as absent ones do, as an empty device name falls through to its model, so no line opens on a blank where the name belongs. A controller reached with an API
     * token alone never reads a controller document, so it has no type to render and keeps its bare name rather than bracketing a label over an absent value.
     *
     * The composition runs on every connect, so a controller replaced under the same address carries the new hardware's type from its next session forward.
     */
    this.#name = (nonEmptyName(this.config.name) ?? nonEmptyName(this.client.controllerName) ?? this.config.address) +
      (controllerType.length ? " [" + controllerType + "]" : "");

    this.transition("running");

    /* The software parenthetical is written only where a controller document was read. A controller reached with an API token alone reads none, so both versions
     * answer nothing there, and an unconditional composition would put the word "undefined" in front of the user twice.
     */
    const software = controllerInfo ? " (UniFi Access " + controllerInfo.version + " running on UniFi OS " + controllerInfo.host.firmware_version + ")" : "";

    this.log.info("Connected to %s%s.", this.config.address, software);

    return true;
  }

  /* Tear this controller down. Called from the shutdown sequence after the phase has moved, so the abort cascade has fired and every loop is unwinding by the time we
   * get here. The removal gate needs no explicit call, since its timers were armed against our terminal signal and end with it. Neither does the MQTT client: the
   * sequence ended it gracefully ahead of the abort that brought us here, and its own binding to our terminal signal ends it regardless.
   */
  async #disconnect(): Promise<void> {

    // The event bridge is created post-connect, so a shutdown during the initial connect reaches here before it exists.
    const events = this.events as AccessEvents | undefined;

    events?.dispose();

    const client = this.#liveClient();

    /* Retire the registration before the client goes away, since deleting it is an official call and the client is what carries one. Only a controller that
     * actually holds a registration has anything to do here: a configure attempt that minted a record without ever routing it already undid its own.
     *
     * A hard kill skips all of this, which is by design rather than by omission - the record it leaves behind is what the next startup's reconcile reuses.
     */
    if(this.#webhook) {

      this.#webhook.route[Symbol.dispose]();

      const official = client?.official;

      if(official) {

        await this.#retireWebhook(official);
      }

      this.#webhook = null;
    }

    if(client) {

      await client[Symbol.asyncDispose]();
    }
  }

  /* Bring this controller's webhook registration into line with what it should be, and route the deliveries that follow.
   *
   * This runs once per login, off the startup path, and never rejects: every arm is inside one try, a synchronous throw from the route registration included, so a
   * controller whose webhooks cannot be arranged still runs everything else normally.
   */
  async #configureWebhooks(): Promise<void> {

    // The one record this attempt owes an undo, and the URL a permission failure needs to name. Both live at method scope so the catch below can reach them.
    let minted: Nullable<AccessOfficialWebhookEndpoint> = null;
    let official: Nullable<OfficialApi> = null;
    let url = "";

    try {

      // A non-null official surface IS official capability: the client's own getter folds the capability flag into it.
      official = this.client.official;

      /* Turning the option off also cleans the controller, rather than leaving it delivering to a port nothing is listening on. A controller reached with an API
       * token alone answers by its address identity, so a per-controller entry names it and this option resolves at its own scope like any other controller's.
       */
      if(!this.hasFeature("Controller.Webhooks")) {

        if(official) {

          await this.#retireWebhook(official);
        }

        return;
      }

      // Enabled, but this controller has no published API to register through, so there is nothing to arrange and one line says why.
      if(!official) {

        this.log.warn("Webhooks require an API token that this controller accepts, with permission to view doors and to view and edit webhooks.");

        return;
      }

      const listener = this.platform.webhookListener();
      const path = webhookEndpointPath(this.config.address);
      let host: string;

      try {

        host = await this.platform.localAddressFor(this.config.address);
      } catch(error) {

        /* The plugin's own lifetime rejects a lookup that is still pending, so a teardown landing here is the orderly one the outer catch reports the same way
         * rather than a host this plugin could not reach. Everything else is a genuine failure to resolve, and the user is told which host it was about.
         */
        if(this.#isShuttingDown()) {

          this.log.debug("The webhook configuration ended with a shutdown in progress: %s.", formatErrorMessage(error));

          return;
        }

        this.log.error("Unable to determine the address the Access controller can reach this plugin on: %s.", formatErrorMessage(error));

        return;
      }

      url = webhookEndpointUrl({ host, path, port: this.platform.webhookPort });

      const desired = { endpoint: url, events: ACCESS_WEBHOOK_EVENT_LIST, name: "Homebridge UniFi Access (" + this.config.address + ")" };
      // One listing serves both the plan below and the orphan sweep at the end, so reconciling costs the controller exactly one read of its registrations.
      const existing = await official.webhooks.fetchAllEndpoints();
      const plan = webhookRegistrationPlan({ desired, existing, path });

      /* Registrations that piled up at our path across address changes without a clean shutdown in between are cleared now rather than left until the feature is
       * turned off. The deletions are sequential deliberately: they are writes against one controller, and a controller that refuses the first should not then be
       * handed the rest.
       */
      for(const record of plan.stale) {

        // eslint-disable-next-line no-await-in-loop
        await official.webhooks.deleteEndpoint(record.id);
      }

      let endpoint: AccessOfficialWebhookEndpoint;

      switch(plan.kind) {

        case "create":

          minted = await official.webhooks.createEndpoint(desired);
          endpoint = minted;

          break;

        case "update":

          endpoint = await official.webhooks.updateEndpoint(plan.endpoint.id, desired);

          break;

        case "reuse":

          endpoint = plan.endpoint;

          break;
      }

      /* A shutdown that arrived while we were talking to the controller must not leave a registration nothing will ever retire, which is the same check the
       * connect path makes for the same reason.
       */
      if(this.#isShuttingDown()) {

        await this.#undoMinted(official, minted);

        return;
      }

      /* One synchronous sequence with no task boundary inside it: the secret is in hand before the route exists, so there is no window in which a delivery can
       * reach a route that cannot verify it.
       *
       * The lambda is also the single place a verdict becomes a status, which is what lets the decision behind it stay a two-valued answer about the delivery
       * and keeps the HTTP vocabulary at the boundary that speaks HTTP. Deliveries are posted, so the route accepts that method alone and the listener answers
       * anything else without the handler ever seeing it.
       */
      this.#webhook = { endpoint, ledger: new AccessDeliveryLedger({ windowMs: ACCESS_WEBHOOK_FRESHNESS_WINDOW_MS }), refusalWarned: false,
        route: listener.route(path, (request) => ({ status: this.#receiveDelivery(request) ? 200 : 401 }), { methods: ["POST"] }) };

      // The listener's own line is the truth about the port, so this one is about the registration.
      this.log.info("Registered for Access webhook deliveries at %s.", url);

      /* Clear the registrations this plugin left on this controller at addresses none of our configured controllers answers for - what a re-addressed controller
       * leaves behind, since the reconcile above matches this controller's own path alone and never sees them.
       *
       * Best effort, and deliberately not the stale loop's semantics: this runs after the bundle is live, and each deletion stands alone inside its own try, so a
       * controller that refuses one costs the user that record and nothing more. The stale loop ends on its first refusal because those are ordering-sensitive
       * writes against the very path this attempt is about to own; these are writes against paths nothing here depends on.
       *
       * The listing was taken before this attempt created or updated anything, so it cannot hold the registration this attempt minted...and our own path is
       * excluded by the selection in any case.
       */
      for(const record of orphanedWebhookRegistrations({ configuredAddresses: this.platform.config.controllers.map((entry) => entry.address), existing, host,
        port: this.platform.webhookPort })) {

        // The name is the controller's copy of whatever registered the record, so it can carry the credentials an address held, and every line quotes it masked.
        const name = maskAddressCredentials(record.name);

        try {

          // eslint-disable-next-line no-await-in-loop
          await official.webhooks.deleteEndpoint(record.id);

          this.log.info("Removed a leftover webhook registration: %s. It points at an address this plugin is no longer configured for.", name);
        } catch(error) {

          this.log.debug("Unable to remove the webhook registration %s: %s.", name, formatErrorMessage(error));
        }
      }
    } catch(error) {

      /* A rejection produced by teardown disposing the transport under an in-flight official call is an orderly shutdown rather than a fault. Nothing further is
       * attempted either - a record minted inside that window is the next startup's reconcile case.
       */
      if(this.#isShuttingDown()) {

        this.log.debug("The webhook configuration ended with a shutdown in progress: %s.", formatErrorMessage(error));

        return;
      }

      if(isPrivilegeRefusal(error)) {

        this.log.warn("The API token cannot manage webhook endpoints (%s). Grant it permission to view and edit webhooks, or register %s with the ufa command line " +
          "tool and the plugin will use it.", renderWebhookFailure(error), url);
      } else if((error instanceof TypeError) || isHbpuAbortError(error)) {

        /* The listener refused, and its own message names the cause. A TypeError is the listener refusing a path already routed, or an option it was
         * constructed with, an out-of-range port among them, and it names the collision or the option. An abort error is a listener whose lifetime ended on a
         * bind failure it has already reported. A shutdown never arrives here, because the check above answers it first.
         */
        this.log.error("Unable to receive Access webhook deliveries. %s", error.message);
      } else {

        this.log.error("Unable to configure Access webhook deliveries: %s.", renderWebhookFailure(error));
      }

      if(official) {

        await this.#undoMinted(official, minted);
      }
    }
  }

  /* Undo a registration this attempt minted but never took ownership of, best effort. A record created by an attempt that then failed to route it must not outlive
   * that attempt, or the controller would deliver to a path nothing answers on.
   */
  async #undoMinted(official: OfficialApi, minted: Nullable<AccessOfficialWebhookEndpoint>): Promise<void> {

    if(!minted || this.#webhook) {

      return;
    }

    try {

      await official.webhooks.deleteEndpoint(minted.id);
    } catch(error) {

      this.log.debug("Unable to remove the webhook registration this attempt created: %s.", formatErrorMessage(error));
    }
  }

  /* Remove every webhook registration this controller holds at its own path. Every caller that needs this - the option being off, the controller being turned off
   * in HomeKit, and teardown - shares this one statement.
   *
   * A failure here is logged at debug and nothing more. A token without webhook permissions cannot even list the endpoints, and a feature the user turned off - or
   * a controller they turned off - must never cost them an error line about it.
   */
  async #retireWebhook(official: OfficialApi): Promise<void> {

    try {

      const path = webhookEndpointPath(this.config.address);

      // Sequential for the same reason the reconcile's own cleanup is: these are writes against one controller, and the first refusal should end the attempt.
      for(const record of webhookRegistrations({ existing: await official.webhooks.fetchAllEndpoints(), path })) {

        // eslint-disable-next-line no-await-in-loop
        await official.webhooks.deleteEndpoint(record.id);
      }
    } catch(error) {

      this.log.debug("Unable to retire the webhook registration: %s.", formatErrorMessage(error));
    }
  }

  /* Decide whether one inbound delivery is genuine, fresh, and new, and hand it to the accessories when it is. This is the route the listener calls, and its
   * verdict is what the sender is answered with.
   *
   * Every refusal says why at debug and nothing louder: the input is untrusted, so a forger must not be able to write into the user's log at will. The one
   * exception is the warn that fires once per registration when verification starts failing, because that names a problem only the user can fix.
   *
   * The clock is read once at the head and both time-dependent tests share the reading, so a delivery cannot be judged fresh against one moment and replayed
   * against another. It is the platform's clock, the same one every timer here arms on, so a suite that moves time past the freshness window sees this judgment
   * move with it.
   */
  #receiveDelivery(request: HttpListenerRequest): boolean {

    const nowMs = this.platform.clock.now();
    const header = webhookSignatureHeader(request.headers);
    const webhook = this.#webhook;

    if(!webhook || (header === undefined)) {

      this.log.debug("A webhook delivery arrived carrying no signature, or with no registration to verify it against.");

      return false;
    }

    const signature = verifyWebhookSignature({ body: request.body, header, secret: webhook.endpoint.secret });

    if(!signature) {

      /* A well-formed header that fails the message authentication code is either a secret mismatch or a forgery, and only the first is something the user can
       * act on. One breadcrumb per registration is enough to point at it without a forger being able to fill the log.
       */
      if(!webhook.refusalWarned) {

        webhook.refusalWarned = true;

        this.log.warn("A webhook delivery failed signature verification. If the endpoint was re-registered outside the plugin, restart Homebridge to pick up its " +
          "new secret.");
      }

      this.log.debug("A webhook delivery failed signature verification.");

      return false;
    }

    if(!webhookDeliveryFresh({ nowMs, timestampSeconds: signature.timestamp, windowMs: ACCESS_WEBHOOK_FRESHNESS_WINDOW_MS })) {

      this.log.debug("A webhook delivery was refused as stale or postdated.");

      return false;
    }

    let parsed: unknown;

    try {

      parsed = parseJson({ subject: "A webhook delivery's body", text: request.body.toString("utf8") });
    } catch(error) {

      this.log.debug("%s.", formatErrorMessage(error));

      return false;
    }

    if(!isAccessWebhookDelivery(parsed)) {

      // Authentic and fresh, but not a delivery this plugin models. The controller is told we took it so it stops retrying, and nothing is emitted.
      this.log.debug("A webhook delivery carried an event this plugin does not model.");

      return true;
    }

    if(!webhook.ledger.admit({ id: parsed.event_object_id, nowMs })) {

      this.log.debug("A webhook delivery repeated an identifier already accepted inside the freshness window.");

      return false;
    }

    this.events.emitDelivery(parsed);

    return true;
  }

  /* Move this controller to a new lifecycle phase. The single chokepoint that keeps every derived effect aligned: it refuses an illegal change, updates the phase,
   * aborts the terminal shutdown signal on entry to shuttingDown - the one place the whole loop tree is torn down - and pushes the removal gate the good state the new
   * phase leaves. The logApiErrors getter derives from the phase and needs no update here.
   */
  private transition(next: AccessControllerPhase): void {

    if(!canTransition({ from: this.#phase, to: next })) {

      return;
    }

    this.#phase = next;

    if(next === "shuttingDown") {

      this.#shutdownController.abort();
    }

    // Unconditional and last, so entering shuttingDown drops the removal clock too. The phase term short-circuits there, so this reads no client on the way down.
    this.#pushRemovalStability();
  }

  /* Recompute this controller's good state and push it into the removal gate. Good means running, healthy and enabled. The phase term reads first because the client is
   * unset until the first connect resolves, and the good arm alone reads the uptime because the client's document exists only then.
   *
   * The health term reads isHealthy and never the isLost the availability verdict reads: isLost stays false through a restart whose first probe answers, which is when a
   * first read could under-list. A throttle makes the connection unhealthy, so it resets the clock as a fault does. The option term keeps a controller the user disabled
   * from arming a sweep, because it leaves login with its phase still running. Every trigger calls here, so the conjunction has one definition.
   */
  #pushRemovalStability(): void {

    const good = (this.#phase === "running") && this.client.connection.isHealthy && this.hasFeature("Device");

    this.removals.refresh(good ? { good, uptimeSeconds: selectControllerUptime(this.client.state.snapshot()) } : { good });
  }

  /* Whether this controller is shutting down: the plugin's shutdown has begun, or our own terminal signal has fired. The platform's stopping state is what answers
   * inside the final words' grace, where our signal still holds while each MQTT client states its words. Reading the signal as well keeps the answer true of
   * whatever ends this controller's lifetime, rather than resting on the platform raising its stopping state first. Read through a method so each caller re-reads
   * the live state rather than a snapshot an earlier bail captured.
   */
  #isShuttingDown(): boolean {

    return this.platform.stopping || this.signal.aborted;
  }

  /* The one place the client's definite-assignment typing is widened. The field is genuinely unset until the first connect resolves, and the getters and the
   * teardown path all need to read it during that window; confining the widening here makes the window readable without weakening the typing everywhere else.
   */
  #liveClient(): AccessClient | undefined {

    return this.client;
  }

  // Fire-and-forget a background loop. superviseLoop owns the resilience envelope - swallow on shutdown abort, surface a genuine fault once - and this binds every
  // loop to the terminal shutdown signal, so a loop's lifetime is that signal rather than an await.
  public spawnLoop(title: string, loop: () => Promise<void>): void {

    void superviseLoop({ loop, onError: loopFaultReporter(this.log, title), signal: this.signal });
  }

  /* Seed the device population and observe membership from there on. The seed read, the seed reconcile, and the loop statement are deliberately one unbroken
   * synchronous chain: the store captures an observer's baseline inside the first next() call, so leaving no task boundary between the snapshot and the subscription
   * means no dispatch can slip through unobserved. An await inserted anywhere in that chain reopens the missed-dispatch window.
   */
  #startMembershipObserver(): void {

    this.spawnLoop("the device list", async () => {

      const state = this.client.state.snapshot();

      this.#reconcileMembership(state);

      for await(const entries of this.client.state.observe(this.#membershipSelector, { signal: this.signal })) {

        this.#reconcileMembership(this.client.state.snapshot(), entries);
      }
    });
  }

  /* Deliver the client's live door state to every hub that projects one, and keep delivering as that state moves. The first delivery and the loop statement are
   * deliberately one unbroken synchronous chain, for the same reason the membership observer's is: the store captures an observer's baseline inside the first
   * next() call, so an await anywhere between the first read and the subscription reopens a window in which a dispatch lands unobserved.
   *
   * That first delivery deliberately overlaps what each hub already seeded for itself at construction. The overlap is exactly what closes the gap between a hub
   * being built and this loop watching, and the apply path writes only what genuinely differs, so a second reading of unchanged state costs nothing.
   *
   * Observing the door-state map rather than consuming the client's typed door-state event is what makes the delivery total: the packet event carries only what the
   * wire reported, where this wakes on every change the model records, whichever surface established it.
   */
  #startDoorStateObserver(): void {

    this.spawnLoop("door states", async () => {

      this.#deliverDoorStates();

      for await(const _doorStates of this.client.state.observe(selectDoorStates, { signal: this.signal })) {

        this.#deliverDoorStates();
      }
    });
  }

  /* Hand every configured hub its own door state. Each hub resolves the door it drives through the library's own handle, so this plugin never rebuilds a
   * door-to-device map of its own.
   *
   * The per-device isolation is what keeps one hub's fault from costing its siblings their delivery: without it, a single synchronous throw would unwind the whole
   * loop through superviseLoop's terminal catch and end door-state delivery for every hub on this controller.
   */
  #deliverDoorStates(): void {

    for(const device of this.configuredDevices.values()) {

      if(!(device instanceof AccessHub)) {

        continue;
      }

      try {

        device.refreshDoorState();
      } catch(error) {

        device.log.error("Unable to update the door state: %s.", formatErrorMessage(error));
      }
    }
  }

  /* Observe the controller's connection and keep the broker honest about it. This is the single consumer of the connection's state stream in this process, and it
   * carries every controller-wide duty that stream drives on the one iterator.
   *
   * The controller's verdict is one fact with one reader. Rather than every device subscribing to a monitor that can only ever tell them all the same thing, this loop
   * states the controller's own availability and then has each configured device state its own, while each device's own record loop pulls the per-device half of that
   * verdict. Push where the fact is controller-wide, pull where it is per-device. Every statement is change-gated, so a transition that leaves a verdict where it stood,
   * a blip above all, publishes nothing.
   *
   * No initial walk is needed: a broker session's own registrations state every verdict, the controller's ahead of each device's, and a device states its own when it is
   * configured.
   */
  #startConnectionObserver(): void {

    this.spawnLoop("the controller connection", async () => {

      for await(const transition of this.client.connection.observe({ signal: this.signal })) {

        this.log.debug("Controller connection: %s -> %s.", transition.from, transition.to);

        // Re-evaluate the removal clock first: this loop is what moves the reachability fact, so this is what closes the gate on a fault.
        this.#pushRemovalStability();

        this.#publishAvailability();

        /* The per-device isolation is what keeps one device's fault from costing its siblings their push: without it, a single synchronous throw would unwind the
         * whole loop through superviseLoop's terminal catch and end availability pushes for every device on this controller. The restore walk below carries its own
         * for the same reason.
         */
        for(const device of this.configuredDevices.values()) {

          try {

            device.publishAvailability();
          } catch(error) {

            device.log.error("Unable to update the availability state: %s.", formatErrorMessage(error));
          }
        }

        /* Leaving the reconnecting state for anything other than lost is the state machine's own statement that a recovery completed, which is what makes it the
         * trigger here. Reconnecting has exactly one entry - inside the recovery path, after its reachability probe answers - and a completed recovery re-bootstraps
         * state and relaunches the notification channel without replaying the packets the gap swallowed, whichever flavor the episode was. It exits to healthy, or to
         * throttled where the transport's breaker happens to be open at that moment.
         *
         * The library's recovered event under-covers this, speaking only for an episode that reached lost, and an arrival at healthy over-covers it, since a plain
         * throttle cycle arrives there having done no stream work and missed nothing.
         */
        if((transition.from !== "reconnecting") || (transition.to === "lost")) {

          continue;
        }

        for(const device of this.configuredDevices.values()) {

          try {

            device.onConnectionRestored();
          } catch(error) {

            device.log.error("Unable to refresh state after the connection recovered: %s.", formatErrorMessage(error));
          }
        }
      }
    });
  }

  /* Reconcile HomeKit membership against the controller's current device set. One engine handles both directions: an identity we have not configured is added, and a
   * configured device whose identity has left is queued for removal. The memoized selector wakes the loop only on a genuine membership change, so the reconcile cost
   * scales with real deltas rather than with how chatty the controller is.
   *
   * The delta is taken by device identity, the identity each accessory is keyed by, and each member carries the record identity the client answers its handle by. A
   * door keeps its identity while the record behind it changes - a hub moving between one door and several hands each door a record of its own or takes it back - so
   * a configured device whose identity is still a member under another record follows its door: its instance is cleaned up and the same accessory is adopted again
   * with the new record and its handle, keeping its services and its cache entry. The follow waits until the device's own record has left membership, so two members
   * that ever named one identity could never trade the accessory between them on every wake. A record that comes to stand for another identity is the opposite case:
   * the new identity is added as an accessory of its own, and the old one departs like any other.
   *
   * Additions and follows run ahead of the stability gate below, because neither takes anything out of HomeKit, so a door that moves while the controller is unsettled
   * is never left on a handle that has gone dead.
   *
   * The per-device isolation is what keeps one device's fault from costing its siblings their place in HomeKit: without it, a single synchronous throw would unwind
   * the whole loop through superviseLoop's terminal catch and end additions and removals for every device on this controller. A device whose change failed is still
   * on the wrong side of the delta, so the next membership change or the next stability sweep retries it.
   */
  #reconcileMembership(state: AccessState, entries = this.#membershipSelector(state)): void {

    this.#announceLeftOutHubs(state);

    const configured = new Map([...this.configuredDevices.values()].map(device => [ device.id, device ]));
    const ids = new Set(entries.map(entry => entry.id));

    for(const { id, identity } of entries) {

      const held = configured.get(identity);

      // A device configured under this very record needs nothing, and one whose own record is still a member, under whatever identity, stays where it stands.
      if(held && ((held.uda.unique_id === id) || ids.has(held.uda.unique_id))) {

        continue;
      }

      const device = deviceRecord(id, state);

      if(!device) {

        continue;
      }

      try {

        // The device follows its door: its instance ends here, leaving the accessory registered, and the adoption below takes the accessory up under the new record.
        if(held) {

          configured.delete(identity);
          this.configuredDevices.delete(held.accessory.UUID);
          held.cleanup();
        }

        this.addHomeKitDevice(device);
      } catch(error) {

        this.log.error("Unable to add %s to HomeKit: %s.", this.getDeviceName(device), formatErrorMessage(error));
      }
    }

    // Mark a configured device that has left for removal only while the controller is stable. During or right after a disruption we mark nothing, because the controller
    // may merely be listing its devices again, and the stability sweep re-derives the departure once it settles.
    if(!this.removals.removalStable) {

      return;
    }

    const identities = new Set(entries.map(entry => entry.identity));

    for(const accessDevice of [...this.configuredDevices.values()]) {

      if(identities.has(accessDevice.id)) {

        continue;
      }

      try {

        this.removeHomeKitDevice(accessDevice.accessory);
      } catch(error) {

        accessDevice.log.error("Unable to remove this device from HomeKit: %s.", formatErrorMessage(error));
      }
    }
  }

  /* Say once why each hub left out of HomeKit is not there, read from the membership verdict itself, so this line and the membership walk can never disagree about
   * which hubs those are. It runs wherever membership is reconciled - the seed at login, each membership wake, and the stability sweep - so a hub losing its last door
   * mid-run is said at the wake that takes its accessory away. A hub adopted in Access mid-run with no door changes no member, so it is said at the next wake or
   * sweep rather than at once. Only managed hardware is said, because a hub this controller does not manage is no hub of ours to explain.
   */
  #announceLeftOutHubs(state: AccessState): void {

    for(const device of state.devices.values()) {

      if(!isManagedRecord(device)) {

        continue;
      }

      const verdict = membershipVerdict(device, state);

      if((verdict !== "noDoor") && (verdict !== "noPortBinding")) {

        this.#leftOutHubs.delete(device.unique_id);

        continue;
      }

      if(this.#leftOutHubs.has(device.unique_id)) {

        continue;
      }

      this.#leftOutHubs.add(device.unique_id);

      if(verdict === "noDoor") {

        this.log.info("%s: This hub is not added to HomeKit because UniFi Access assigns it no door.", this.getDeviceName(device));

        continue;
      }

      this.log.info("%s: This hub is not added to HomeKit because its doors can be seen only with a username and password configured for this controller.",
        this.getDeviceName(device));
    }
  }

  /* Re-assess the device inventory once the controller is stable: the one-shot the gate runs once per good period, at no delay for a first connect over a long-up
   * controller and a whole window after any recovery. Each departure is re-derived from live state here, because the gate keeps no list of what it held back.
   *
   * This runs from the gate's timer, which the registry fires with no catch around it, so the catch takes the whole sweep: a throw the passes' own per-item catches do
   * not hold, the membership walk or a catch's own line among them, would otherwise escape the timer and take Homebridge down rather than cost this sweep its work.
   */
  #sweepRemovableDevices(): void {

    if(!this.removals.removalStable) {

      return;
    }

    const state = this.client.state.snapshot();

    try {

      this.#reconcileMembership(state);
      this.#sweepOrphans(state);
    } catch(error) {

      this.log.error("Unable to finish checking the UniFi Access controller's devices: %s.", formatErrorMessage(error));
    }
  }

  /* Reclaim cached accessories current membership cannot account for. Homebridge restores previously-registered accessories at startup, so a device unpaired
   * while we were down comes back as an accessory with nothing behind it, and so does an accessory created under an earlier form of a device's identity.
   * Anything belonging to this controller that we have not configured and that current membership cannot account for is reclaimed here, and the two cases part on
   * the identity the accessory records. One that records none was created under an earlier form, or has had its record cleared since:
   * nothing will ever mint an accessory that records no identity again, so it can never be adopted whether or not its device is present, and it goes at once
   * rather than through a delay that exists for a device that might come back. One that records the identity it was created under is a departure - its device may
   * return and be adopted under that same identity - and takes the same removal delay a membership departure honors.
   *
   * The per-accessory isolation is what keeps one accessory's fault from costing the rest their reclaim: this pass runs from the removal gate's sweep, so without it a
   * single synchronous throw would unwind the pass to the sweep's own catch and leave every accessory behind this one for the next good period.
   */
  #sweepOrphans(state: AccessState): void {

    const claims = this.#membershipClaims(state);

    for(const accessory of this.platform.accessories.filter(x => this.#isOurs(x, claims))) {

      if(this.configuredDevices.has(accessory.UUID) || claims.uuids.has(accessory.UUID)) {

        continue;
      }

      try {

        if(accessory.context.id === undefined) {

          this.#retire(accessory, "It carries no record of the device identity this version keys accessories by.");

          continue;
        }

        this.removeHomeKitDevice(accessory);
      } catch(error) {

        this.log.error("Unable to remove %s from HomeKit: %s.", accessory.displayName, formatErrorMessage(error));
      }
    }
  }

  /* The claims current membership makes on cached accessories. Accessory identity is UUID-shaped while membership identity is record-shaped, and this is the one
   * bridge between the two vocabularies - consulted by the orphan sweep, by the disabled-controller pass, and by each armed removal when its timer
   * fires, which are the same question asked at different moments. The UUIDs are what membership accounts for; the serials are the hardware it projects, which is
   * how an accessory stamped by a key this controller never answered by is still recognized as naming a device of its own. Both are read from one walk of the
   * projected membership, so a pass over every cached accessory costs one walk and then a set test per accessory.
   *
   * A stateless read of the snapshot it is handed, so there is nothing to invalidate at teardown, and the set tests leave the sweep order-independent - an
   * accessory whose record is projectable stays whether or not it has been adopted yet.
   */
  #membershipClaims(state: AccessState): MembershipClaims {

    const serials = new Set<DecoratedSerial>();
    const uuids = new Set<string>();

    for(const device of projectedRecords(state)) {

      serials.add(serialForm(device.mac));
      uuids.add(this.#accessoryUuid(device));
    }

    return { serials, uuids };
  }

  /* The one accessory-UUID derivation: the accessory identity a device record maps to. The seed is the device's decorated serial - the identity every
   * feature-option read, MQTT topic, and webUI row addresses the device by, and the identity the hub records in the accessory's context - so the accessory cache
   * key and the device identity are one statement, and every site that needs to know which accessory a record maps to comes through here. The record arrives
   * already narrowed to one carrying a hardware identity, because there is no accessory identity to derive without one.
   */
  #accessoryUuid(device: AccessStateDevice & { mac: string }): string {

    return this.platform.api.hap.uuid.generate(deviceSerial(device));
  }

  /* Create an instance of the Access device type in our plugin. Resolving the hub view first is what gives lock-capable hardware its command surface: hub() and
   * accessPoint() answer the command-bearing projection, while device() answers the command-less base a reader needs nothing more than.
   *
   * The record is handed to the device as its admission record, which is where the device captures the hardware identity it keeps for its lifetime. The projection
   * cannot serve that purpose: it reads through to live state, where the identity is optional and the record moves under it.
   */
  #addAccessDevice(accessory: AccessAccessory, device: AccessStateDevice & { mac: string }): void {

    const id = device.unique_id;
    const hubHandle = this.client.hub(id) ?? this.client.accessPoint(id);
    const handle = hubHandle ?? this.client.device(id);

    if(!handle) {

      this.log.debug("%s: The device left controller state before it could be adopted.", this.getDeviceName(device));

      return;
    }

    this.configuredDevices.set(accessory.UUID, new AccessHub(this, handle, accessory, device, hubHandle));
  }

  /**
   * Add a newly detected Access device to HomeKit.
   *
   * @param device - The device record to add.
   *
   * @returns `true` when the device is now tracked in HomeKit.
   */
  public addHomeKitDevice(device: AccessStateDevice): boolean {

    /* The record has to still be one membership would admit. Membership applied this same gate when it named the device, so a record failing it here left
     * membership between the selector's wake and this lookup - the ordinary removal window, which the adoption path below reports the same way. Establishing it
     * here is also what gives every identity read past this point a record whose hardware identity exists.
     */
    if(!isManagedRecord(device)) {

      this.log.debug("%s: The device left controller state before it could be added to HomeKit.", this.getDeviceName(device));

      return false;
    }

    // We only support certain device capabilities. Membership admits managed-but-unsupported records deliberately, so this gate is reachable and the user hears about
    // hardware we cannot project exactly once.
    if(!isSupportedAccessDevice(device)) {

      // If we've already informed the user about this one, we're done.
      if(this.#unsupportedDevices[device.mac]) {

        return false;
      }

      // Notify the user we see this device, but we aren't adding it to HomeKit.
      this.#unsupportedDevices[device.mac] = true;

      this.log.info("UniFi Access device type %s is not currently supported, ignoring: %s.", device.device_type, this.getDeviceName(device));

      return false;
    }

    // Generate this device's accessory identity. For a door of a multi-door hub we can't rely on the MAC address alone, since one hub drives several doors.
    const uuid = this.#accessoryUuid(device);
    let accessory = this.platform.accessories.find(x => x.UUID === uuid);

    // Enable or disable certain devices based on configuration parameters.
    if(!this.hasFeature("Device", deviceSerial(device))) {

      if(accessory) {

        this.#retire(accessory);
      }

      return false;
    }

    // A device arriving here is being adopted, so cancel any pending removal armed against its accessory - the orphan-return path, where the stability sweep armed a
    // delay and the device came back before it fired.
    if(accessory) {

      this.removals.cancelFor(accessory.UUID);
    }

    /* We've got a new device, let's add it to HomeKit. It is minted under the name its configure pass applies, the custom name the user set where HomeKit can carry
     * it among them, read at the scopes the device reads it at once constructed, so the accessory Homebridge registers and caches carries that name from the start.
     * The rule always answers a name HomeKit can carry.
     */
    if(!accessory) {

      const override = resolveNameOverride(this.platform.featureOptions.value("Device.Name", deviceSerial(device), this.id));

      accessory = new this.platform.api.platformAccessory<AccessAccessoryContext>(deviceDisplayName(device, { override }).name, uuid);

      this.log.info("%s: Adding %s to HomeKit.", this.getDeviceName(device), this.resolveDeviceModel(device));

      // Register this accessory with homebridge and add it to the accessory array so we can track it.
      this.platform.registerAccessory(accessory);
    }

    // Setup the accessory as a new Access device in HBUA if we haven't configured it yet. A device we already track needs nothing here: its updates arrive through
    // its own observe loop rather than a synthetic re-emit.
    if(!this.configuredDevices.has(accessory.UUID)) {

      this.#addAccessDevice(accessory, device);
    }

    return true;
  }

  /**
   * Remove an individual Access device from HomeKit. With no flag this is the departure path, which the removal gate decides: it holds the removal back while the
   * controller is unstable and serves the configured removal delay. With the flag it is the direct path, which removes at once and asks no gate. Whether the accessory
   * is this controller's to act on is answered by `#isOurs` on either path, and the mechanics of leaving HomeKit live in `#retire`, so a caller retiring an accessory
   * for a reason of its own reaches the same two statements this one does.
   *
   * @param accessory       - The accessory to remove.
   * @param noRemovalDelay  - Whether to take the direct path, past the removal gate and the configured removal delay.
   */
  public removeHomeKitDevice(accessory: AccessAccessory, noRemovalDelay = false): void {

    // Ensure that this accessory hasn't already been removed.
    if(!this.platform.accessories.some(x => x.UUID === accessory.UUID)) {

      return;
    }

    // We only remove devices if they're on the Access controller we're interested in.
    if(!this.#isOurs(accessory)) {

      return;
    }

    // The departure path, which the gate decides: it holds a removal back while the controller is unstable, serves the delay, and re-reads membership at the fire.
    if(!noRemovalDelay) {

      this.removals.schedule({ accessory, stillGone: (): boolean => !this.#membershipClaims(this.client.state.snapshot()).uuids.has(accessory.UUID) });

      return;
    }

    // The direct path removes at once and asks no gate: the gate's own removal arrives here, past its own decision.
    this.#retire(accessory);
  }

  /* The one path an accessory leaves HomeKit through. Its callers own the policy of when: a departure honors the removal delay and the ownership predicate first,
   * an accessory created under an earlier form of its device's identity goes at once from the sweep since the predicate already counts it as ours, and a
   * controller the user disabled takes every accessory it answered for with it while a device the user disabled gives up the accessory under its identity.
   *
   * Whether the accessory is still in the list is read first, so one already gone returns here rather than narrating a departure that has already happened. The
   * mechanics of leaving - the unregister and the list - belong to the platform's one exit, which answers the same question for itself.
   *
   * Homebridge writes its accessory cache as it handles each unregister, so a retirement is on disk once that exit returns, and the exit drops any save still
   * pending for the accessory first, so no later save can bring it back.
   *
   * A caller with something to add beyond the departure itself hands over a reason, which is said after the removal line's own sentence.
   */
  #retire(accessory: AccessAccessory, reason?: string): void {

    if(!this.platform.accessories.includes(accessory)) {

      return;
    }

    // Cleanup after ourselves.
    this.removals.cancelFor(accessory.UUID);

    // Grab our instance of the Access device, if it exists.
    const accessDevice = this.configuredDevices.get(accessory.UUID);

    /* See if we can name the device from our own instance or, for an accessory we never configured, from the controller's own record of it. An accessory recording
     * the identity it was minted under is named by the record composing that identity, a door of a hub driving several included, so a door whose record has gone
     * is named by nothing rather than by its hub. Only one recording no identity is named by the hardware its context names.
     */
    const state = this.#liveClient()?.state.snapshot();
    const { id, mac } = accessory.context;
    let device = accessDevice?.uda;

    if(!device && (state !== undefined)) {

      if(id !== undefined) {

        device = recordByIdentity(id, [ ...state.devices.values(), ...selectAccessPoints(state) ]);
      } else if(mac !== undefined) {

        device = recordByMac(mac, state.devices.values());
      }
    }

    this.log.info("%s: Removing %s from HomeKit.%s", device ? this.getDeviceName(device) : accessDevice?.accessoryName ?? accessory.displayName,
      device ? this.resolveDeviceModel(device) : "device", reason ? " " + reason : "");

    // Cleanup our device instance.
    accessDevice?.cleanup();

    /* An accessory no instance answered for has no cleanup to say its last word, so an enabled device's retained offline is stated here, once: nothing registers it for a
     * later session. A device the user disabled has no MQTT surface, this statement included, and its removal reaches here with no instance from its adoption gate and
     * from the orphan sweep alike, so the option is what keeps that path silent. The option is read directly because the context's identity is a plain string, where
     * hasFeature takes a decorated serial.
     */
    if(!accessDevice && accessory.context.id && this.platform.featureOptions.test("Device", accessory.context.id, this.id)) {

      this.mqttPublish(mqttTopic(accessory.context.id, mqttTopics.availability.topic), MQTT_AVAILABILITY_OFFLINE, { ifChanged: true, retain: true });
    }

    // Finally, remove it from our list of configured devices and HomeKit.
    this.configuredDevices.delete(accessory.UUID);

    // Unregister the accessory and delete its remnants from HomeKit and the plugin, through the platform's one exit for that.
    this.platform.unregisterAccessory(accessory);
  }

  /* Register this controller's own availability statement with the client, the one registration ahead of every device's, so its connect restatement opens each session's.
   * The final word is what the graceful end states while its session holds, published under the very signal the end hands it, the one signal it admits, and with no
   * change gate, because the broker has to hold offline whatever this controller last stated.
   */
  #configureAvailability(): void {

    const mqtt = this.mqtt;

    mqtt?.onConnect(() => this.#publishAvailability(), { signal: this.signal });
    mqtt?.onEnd(async (signal: AbortSignal): Promise<void> => mqtt.publish(mqttTopic(this.id, mqttTopics.availability.topic), MQTT_AVAILABILITY_OFFLINE,
      { retain: true, signal }), { signal: this.signal });
  }

  // State this controller's availability from its verdict, retained so a subscriber attaching later reads it, and change-gated so a path leaving it standing publishes
  // nothing.
  #publishAvailability(): void {

    this.mqttPublish(mqttTopic(this.id, mqttTopics.availability.topic), this.isAvailable ? MQTT_AVAILABILITY_ONLINE : MQTT_AVAILABILITY_OFFLINE,
      { ifChanged: true, retain: true });
  }

  /**
   * Publish to MQTT, if configured. The one fire-and-forget publish chokepoint every publish site in the plugin routes through.
   *
   * It exists to state the optionality of MQTT once: a controller whose user configured no broker has no client at all, and every publish site in the plugin would
   * otherwise carry that question of its own. What becomes of the publish belongs to the client, which reports a genuine delivery failure at error level naming the
   * expanded topic, and drops a cancelled one - the client tearing down, or the publish's own signal firing before or while it is in flight - to debug, since a
   * caller whose publish has been torn down has nothing left to do with the outcome.
   *
   * The device layer's own subscribe methods call the client directly rather than through a chokepoint here, deliberately: registering a subscription is
   * synchronous, returns no promise, and early-returns on an aborted signal, so no rejection class exists there.
   *
   * @param topic   - The composed topic tail to publish to.
   * @param payload - The payload to publish.
   * @param init    - The client's own per-publish options, forwarded as given. A device publishes under its own lifetime signal; a controller-scoped publish passes
   *                  nothing, since the client is already bound to the controller's terminal signal.
   */
  public mqttPublish(topic: string, payload: string, init?: MqttPublishInit): void {

    this.mqtt?.publishGuarded(topic, payload, init);
  }

  /* Utility to generate a nicely formatted device string, in the form: Device Name [Device Type] (address: IP address id: device identity).
   *
   * An empty or missing name falls back to the model, as the HomeKit name does, so a device carrying no alias and no name, or an empty one, is named by its model
   * rather than by a blank where the name belongs.
   *
   * The identity clause establishes the exact string a per-device feature option and an MQTT topic address this device by, a door's port qualifier included, so a
   * user reading the startup log has the spelling to type. The parenthetical carries what the record actually establishes and nothing more: the
   * official API's inventory reports no address at all, and a device it names by an identifier that is not address-shaped carries no hardware identity either, so
   * each clause is present only where its own fact is rather than rendering a label over an absent value.
   */
  public getDeviceName(device: AccessStateDevice, name = deviceName(device), deviceInfo = false): string {

    const details: string[] = [];
    const model = this.resolveDeviceModel(device);

    if(device.ip) {

      details.push("address: " + device.ip);
    }

    if(isManagedRecord(device)) {

      details.push("id: " + deviceSerial(device));
    }

    return (nonEmptyName(name) ?? model) + " [" + model + "]" + ((deviceInfo && details.length) ? " (" + details.join(" ") + ")" : "");
  }

  // Utility to retrieve a reasonable device name for an Access device: the alias an administrator gave the hardware where there is one, and the controller's own
  // name for it otherwise. The rule lives in the policy module, beside the name HomeKit carries, which starts from the alias and the record's name as well.
  public resolveDeviceName(device: AccessStateDevice): string {

    return deviceName(device);
  }

  // Utility to retrieve a reasonable device model for an Access device. The resolution itself lives in the policy module, so the webUI server and the plugin's own
  // display paths read one statement of it.
  public resolveDeviceModel(device: AccessStateDevice): string {

    return deviceModel(device);
  }

  // Utility function to return a floating point configuration parameter on a device.
  public getFeatureFloat(option: string): Nullable<number | undefined> {

    return this.platform.featureOptions.getFloat(option, undefined, this.id);
  }

  // Utility function to return an integer configuration parameter on a device.
  public getFeatureNumber(option: string): Nullable<number | undefined> {

    return this.platform.featureOptions.getInteger(option, undefined, this.id);
  }

  /* Utility for checking feature options on the controller, and on one of its devices where the caller names one.
   *
   * The caller names a device by its decorated serial, which is the identity the option engine scopes on...the brand is what turns a raw MAC address handed in at
   * this boundary into a compile error. This is the pre-construction path, for the adoption gate that has to ask about a record before there is a device object to
   * ask for itself; a constructed device reads the engine through its own accessors. A caller naming no device resolves the option at this controller's own scope.
   */
  public hasFeature(option: string, device?: DecoratedSerial): boolean {

    return this.platform.featureOptions.test(option, device, this.id);
  }

  // The controller's own information document, read through to the live state, or null before one has been fetched.
  public get uda(): Nullable<AccessControllerConfig> {

    return this.#liveClient()?.controllerInfo ?? null;
  }

  /* The key this controller stamps its accessories with, and matches them by: the controller's own MAC address where a controller document exists, and the
   * configured address where one never will.
   *
   * A controller reached with an API token alone reads no controller document for the life of the process, because that document is served by the Access
   * application's own endpoints rather than the published API. Its address is the only stable name it has, and an accessory has to carry some name of its
   * controller or the orphan sweep cannot tell one controller's hardware from another's.
   */
  public get ownershipKey(): string {

    return this.uda?.host.mac ?? this.config.address;
  }

  /**
   * Both keys this controller answers its accessories by: the one it stamps them with now, and the one it answered by before it learned its MAC address. The prior
   * key exists only once a controller document has been read, since that is the transition it describes.
   *
   * The pair is composed here, once, because two decisions read it - our own ownership verdict below, and the platform's decision about an accessory no controller
   * has claimed, which weighs a context key against every configured controller's keys at once. A controller is the only thing that can say what its own are.
   *
   * @returns The keys this controller answers by.
   */
  public get reclaimKeys(): ControllerOwnershipKeys {

    return { currentKey: this.ownershipKey, priorKey: this.uda ? this.config.address : undefined };
  }

  /**
   * The claims this controller's membership makes at this moment, or `undefined` when no client has been established to ask.
   *
   * The claims are meaningful only for a controller whose login resolved as reporting. One the user disabled has disposed its client and already retired every
   * accessory it answered for, so nothing should be asking it what it projects. The platform's pass over unclaimed accessories and each delayed re-check that
   * follows it are the consumers, and each of them reads this afresh rather than holding an answer, so a device that arrives between those moments is seen.
   *
   * @returns What this controller's membership currently claims, or `undefined` when there is no client to read it from.
   */
  public reclaimClaims(): MembershipClaims | undefined {

    const state = this.#liveClient()?.state.snapshot();

    return (state === undefined) ? undefined : this.#membershipClaims(state);
  }

  /* The ownership verdict for one cached accessory: whether it is ours by the key we answer by now, ours by the key we answered by before we learned our MAC
   * address, or nobody's business of ours. Both keys arrive as the one pair every consumer of them reads.
   */
  #accessoryOwnership(accessory: AccessAccessory): AccessAccessoryOwnership {

    return accessoryOwnership({ contextKey: accessory.context.controller, ...this.reclaimKeys });
  }

  /* The one statement of which accessories are this controller's to act on: one stamped by a key we answer by, or one whose context names the hardware of a device
   * this controller projects, in any spelling. The identity claim is the stronger proof of the two, since a key is whatever was written into the context when the
   * accessory was created while the MAC address names the hardware itself. The context's MAC address carries no port qualifier and the claim needs none: every door
   * of a multi-door hub shares the hub's hardware, and the door grain is answered by the accessory UUID against membership, which every caller that can act on the
   * answer reads first.
   *
   * A caller holding the claims passes them in and one that does not lets the predicate derive them from the live snapshot once, after the key test, so the common
   * case - a key we answer by - settles for the cost of one string comparison.
   */
  #isOurs(accessory: AccessAccessory, claims?: MembershipClaims): boolean {

    if(this.#accessoryOwnership(accessory) !== "foreign") {

      return true;
    }

    const mac = accessory.context.mac;

    if(mac === undefined) {

      return false;
    }

    if(claims !== undefined) {

      return claims.serials.has(serialForm(mac));
    }

    // A controller with no live client has no membership claims to consult, so it claims by key alone.
    const state = this.#liveClient()?.state.snapshot();

    return (state !== undefined) && this.#membershipClaims(state).serials.has(serialForm(mac));
  }

  /* The one name this controller answers by: the identity its feature-option entries are scoped on, its own MQTT topics open with, and the settings page stamps
   * its controller entry with. The derivation lives in the policy module, so this getter and the webUI server that lists the same controller compose one answer.
   *
   * It re-derives on every call from the document the live client holds rather than caching one, which is what makes the transition between the two forms
   * automatic: a controller holding no document answers by its configured address in the scope form, and one that has read its document answers by its serial
   * from that moment on. A controller reached with an API token alone holds no document for the life of the process, so the address form is its permanent
   * answer and its per-controller entries resolve exactly as a credentialed controller's do.
   *
   * The only read that reaches this getter before the first connect is the debug-level log gate above, because the MQTT settings resolve inside login() after
   * #connect() has returned. A credentialed controller therefore gates one process's worth of debug logging on its address form and everything afterwards on
   * its serial, and no user-visible read falls in that window.
   */
  public get id(): ControllerIdentity {

    return controllerIdentity({ address: this.config.address, mac: this.uda?.host.mac });
  }

  // The name this controller's log lines are prefixed with.
  public get name(): string {

    return this.#name;
  }

  /* Whether the plugin can vouch for what this controller feeds, the verdict every device's own starts from: unavailable once unifi-access has concluded the connection
   * lost, until recovery. It reads that fact and never the library's first-fault flag, which also reads false while the library is still probing, while it re-bootstraps
   * a controller it has already proven reachable and while its request breaker is open: none of those mean the values have gone stale, and refusing on them would mark
   * every accessory No Response for a blip the library is already handling. It reads the connected client, so nothing ahead of a connect reads it.
   *
   * A controller whose signal has aborted is unavailable until a restart. Its client is disposed, and a disposed client's connection goes on reading healthy, so its
   * accessories would otherwise go on answering from a client with nothing left to tell them.
   */
  public get isAvailable(): boolean {

    return !this.signal.aborted && !this.client.connection.isLost;
  }

  // Whether client-side errors should reach the user. True in every phase but shutdown, where the teardown cascade produces noise about a connection we are
  // deliberately ending.
  public get logApiErrors(): boolean {

    return (this.#phase === "connecting") || (this.#phase === "running");
  }

  // The terminal shutdown abort signal, fired exactly once through the transition chokepoint. Every loop and per-device controller composes against it.
  public get signal(): AbortSignal {

    return this.#shutdownController.signal;
  }
}
