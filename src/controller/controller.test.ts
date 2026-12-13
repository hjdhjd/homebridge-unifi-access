/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * controller.test.ts: Tests for the controller's delayed removals and its membership resolution.
 */
/* eslint-disable camelcase */
import { ACCESSORY_SAVE_WINDOW_MS, APIEvent, HAPStatus, HbpuAbortError, retry } from "homebridge-plugin-utils";
import { ACCESS_MQTT_TOPIC, ACCESS_REMOVAL_STABILITY_WINDOW, ACCESS_WEBHOOK_EVENTS, ACCESS_WEBHOOK_EVENT_LIST, ACCESS_WEBHOOK_FRESHNESS_WINDOW_MS, PLATFORM_NAME,
  PLUGIN_NAME } from "../settings.ts";
import { ACCESS_RECOVERY_REFUSAL_SCHEDULE_MS, AccessApiError, AccessAuthError, AccessAuthorizationError, AccessBootstrapError, AccessCertificateError, AccessClient,
  AccessConfigurationError,
  AccessNetworkError, AccessRequestError, AccessTimeoutError, createStateStore, hubDoorScopes } from "unifi-access";
import type { API, Logging } from "homebridge";
import type { AccessAccessory, AccessAccessoryContext } from "../types.ts";
import type { AccessBootstrapConfig, AccessControllerConfig, AccessEventPacket, AccessLogging, AccessOfficialWebhookEndpoint, AccessOfficialWebhookEndpointWrite,
  AccessStateDevice, ConnectOptions, OfficialApi } from "unifi-access";
import type { CapturingLog, TestMqttClient, TestMqttPublish } from "homebridge-plugin-utils/testing";
import { Characteristic, ROOT_ID, Service, accessoryUuid, doorsTopology, gatePort, handleRecord, hubRecord, labeledLines, makeClientDouble, makePlatformDouble,
  makeTestAccessory, makeTestApi, platformInternals, readerRecord, savesOn } from "../testing.helpers.ts";
import { EventEmitter, on } from "node:events";
import { TestClock, TestHttpListener, TestMqttClientFactory, capturingLog, drainClock, expectAt, formatLogEntry, hapStatus, linesAt, settle, settlePastMqttEnd,
  silentLog, triggerGet, triggerSet } from "homebridge-plugin-utils/testing";
import { createMembershipSelector, deviceModel, serialForm } from "../policy.ts";
import { ACCESS_WEBHOOK_EVENT_PREFIX } from "./events.ts";
import { AccessController } from "./controller.ts";
import type { AccessControllerConnect } from "./controller.ts";
import type { AccessControllerOptions } from "../options.ts";
import type { AccessDevice } from "../devices/device.ts";
import { AccessPlatform } from "../platform.ts";
import { AccessReservedNames } from "../types.ts";
import { Buffer } from "node:buffer";
import type { HttpListener } from "homebridge-plugin-utils";
import type { PlatformDoubleOptions } from "../testing.helpers.ts";
import assert from "node:assert/strict";
import { signWebhookDelivery } from "unifi-access/testing";
import test from "node:test";

// The controller's own MAC, in the raw form an accessory context carries and the normalized form feature options resolve against.
const CONTROLLER_MAC = "11:22:33:44:55:66";

// The removal delay every departure below serves, in milliseconds: the Controller.DelayDeviceRemoval default of sixty seconds, which the user-facing sentence names.
const DEVICE_REMOVAL_DELAY_MS = 60000;

// The controller document a store holds for a host up as long as the stability window, so a first connect over it is trusted at once and its sweep comes due at no delay.
const LONG_UP_CONTROLLER = { host: { mac: CONTROLLER_MAC, uptime: ACCESS_REMOVAL_STABILITY_WINDOW / 1000 } } as unknown as AccessControllerConfig;

/* How many macrotask boundaries an arm crosses before reading what a dispatched chain did. The chains drained through it are the connection observer's walk
 * over one transition, the webhook configuration a login sets in motion, and the MQTT publish chokepoint. Each is fire-and-forget by design, so an arm waits on
 * the event loop rather than on a promise it has no way to reach, and the count is the smallest every chain comes to rest within plus one turn of headroom
 * against a chain gaining a hop.
 */
const DISPATCH_SETTLE_TURNS = 2;

/* A topology placing every device at one door, as hardware serving a door is placed, so a hub drives that door unless an arm places it elsewhere. A hub placed at
 * the building with no port bound drives no door, and membership leaves it out.
 */
function doorTopology(devices: Record<string, unknown>[]): AccessBootstrapConfig {

  return doorsTopology([{ devices, id: "door1" }]);
}

/* The Enterprise topology the arms below read: a plain hub, an Enterprise hub placed at the building whose one bound port makes it a member as itself, under that
 * port's identity, and a managed record carrying a device type this plugin cannot project. One fixture serves them because each arm is about a different consumer
 * of the records this fixture returns.
 */
// The plain hub of that topology, named on its own because the adoption arm stands one device up and nothing else, and both callers must read one record rather than
// two that happen to agree.
function plainHubRecord(): Record<string, unknown> {

  return hubRecord({ alias: "", name: "Plain Hub", unique_id: "plain" });
}

// The hub that turns up mid-delay: absent from the Enterprise topology above, so an accessory naming it is a departure until this record joins the store.
function returnedHubRecord(): Record<string, unknown> {

  return { alias: "", capabilities: ["is_hub"], device_type: "UAH", is_managed: true, mac: "aabbccddee99", name: "Returned Hub", unique_id: "returned" };
}

function enterpriseDevices(): Record<string, unknown>[] {

  return [

    plainHubRecord(),
    {

      alias: "",
      capabilities: ["is_hub"],
      device_type: "UAH-Ent",
      display_model: "UA Hub Enterprise",
      extensions: [{ device_id: "ent", extension_name: "port_setting", source_id: "port1", target_config: [], target_name: "Front Door", target_type: "door",
        target_value: "door1", unique_id: "entPort1" }],
      is_managed: true,
      location_id: ROOT_ID,
      mac: "aabbccddee02",
      name: "Enterprise Hub",
      unique_id: "ent"
    },
    { alias: "", capabilities: [], device_type: "SOMETHING-NEW", is_managed: true, mac: "aabbccddee03", name: "Unsupported", unique_id: "unsupported" }
  ];
}

/* A cached accessory as Homebridge restores it: a real accessory under the UUID its seed derives, the way production derives one from a device identity, carrying
 * whatever context the version that created it wrote: the controller key alone by default, the MAC address where an arm needs the hardware it names, and the
 * device identity where the arm is about an accessory this version created. It reaches the controller's list through the harness's restore, as a cached accessory
 * reaches the platform's through Homebridge's own restore loop.
 */
function accessory(seed: string, context: AccessAccessoryContext = { controller: CONTROLLER_MAC }, displayName = "Accessory " + seed): AccessAccessory {

  const cached = makeTestAccessory(displayName, seed);

  cached.context = context;

  return cached;
}

/* One device handle the client answers for a record's identity, in the shape the adoption path consumes: the projection every device reads its own record through,
 * and the door members lock-capable hardware is given. Nothing here commands anything, because what an arm reaching for a handle is about is the adoption running to
 * a constructed device rather than what that device does afterwards - the hub suite owns the command surface.
 */
function deviceHandle(record: Record<string, unknown>): unknown {

  return {

    config: record,
    doorId: "",
    doorState: undefined,
    observe: async function *(): AsyncGenerator {

      // Nothing observes in these arms.
    },
    peek: (): Record<string, unknown> => record
  };
}

// What a faulting handle shares with the arm driving it: whether its door read fails, and the lifetime each record loop built over it was handed and whether it ended.
interface HandleFault {

  active: boolean;
  lifetimes: { ended: boolean; signal: AbortSignal }[];
}

/* A handle whose door read fails while its fault is active, standing in for a device whose construction throws part way. A hub reads its door at adoption, after its
 * record loop has started over this same handle, so the loop is already running when the throw arrives. The loop parks until the lifetime it was handed ends, as
 * the library's own observation does, and records that it ended, which is what tells a failed construction that ended its lifetime from one that leaked it.
 */
function faultingHandle(record: Record<string, unknown>, fault: HandleFault): unknown {

  return {

    config: record,
    get doorId(): string {

      if(fault.active) {

        throw new Error("The door could not be read");
      }

      return "";
    },
    doorState: undefined,
    observe: async function *(opts: { signal: AbortSignal }): AsyncGenerator {

      const lifetime = { ended: false, signal: opts.signal };

      fault.lifetimes.push(lifetime);

      try {

        // A record stream nothing moves, so the loop takes no record from it and waits on it until the lifetime ends.
        yield* on(new EventEmitter(), "record", { signal: opts.signal });
      } catch {

        // The lifetime's own abort is what ends this iteration, exactly as it ends the library's, so it is the expected exit rather than news.
      }

      lifetime.ended = true;
    },
    peek: (): undefined => undefined
  };
}

// A platform double as an arm stands one up: the log every line said over it lands in, the clock its waits are armed on, and the plugin lifetime the arm ends it by.
interface CapturingPlatform {

  // The time source every removal, connect backoff and other wait over this platform is armed on, so an arm advances time here rather than waiting any of it out.
  clock: TestClock;
  // Every line said over this platform, the controller's own and its devices' alike, which an arm reads by level.
  log: CapturingLog;
  platform: AccessPlatform;
  // The plugin's own lifetime, which the platform owns and every controller composes its terminal signal from, so aborting it ends whatever the arm stood up.
  shutdown: AbortController;
}

// What a stood-up controller looks like from a test's side: the HomeKit accessory list it acts on, the registration traffic it produced, the lines it said, and, from its
// platform, the clock its waits are armed on and the plugin lifetime its own terminal signal composes from.
interface ControllerHarness extends Omit<CapturingPlatform, "log" | "platform"> {

  accessories: AccessAccessory[];
  controller: AccessController;
  // Every line said at error level, the controller's own and its devices' alike, rendered as the user reads it.
  readonly errors: readonly string[];
  // Every line said at info level, rendered as the user reads it, which is what lets an arm assert on a removal's own sentence.
  readonly logged: readonly string[];
  // The MQTT client the controller's login built through the platform's factory, which every reading of the double is taken from.
  mqtt: () => TestMqttClient;
  // Every call the controller made to the platform's MQTT factory, with the double each one answered.
  mqttCalls: TestMqttClientFactory["createCalls"];
  // The UUIDs each registration Homebridge accepted named, in the order it accepted them.
  readonly registered: readonly string[];
  // Hand cached accessories to the accessory list through Homebridge's own restore loop, which bridges each, so a later exit or save reaches one Homebridge holds.
  restore: (...cached: AccessAccessory[]) => void;
  // The UUIDs each save Homebridge accepted named, in the order it accepted them.
  readonly saves: readonly string[][];
  // The UUIDs each unregister Homebridge accepted named, in the order it accepted them.
  readonly unregistered: readonly string[];
  // Every line said at warning level, rendered as the user reads it, which is also the channel the controller's debug lines reach with Log.Debug on.
  readonly warnings: readonly string[];
}

/* Stand up a platform double whose every line is captured and whose lifetime the arm owns. Its waits are armed on the clock this returns rather than the fresh one the
 * double would otherwise default to, because a controller reading a clock no arm holds is a controller whose timers no drain or advance would ever reach.
 *
 * @param options - What the arm varies beyond the clock, the log and the lifetime this fixture owns; see {@link PlatformDoubleOptions}.
 *
 * @returns The platform with its clock, its lifetime and the log every line said over it lands in.
 */
function capturingPlatform(options: Omit<PlatformDoubleOptions, "clock" | "log" | "signal"> = {}): CapturingPlatform {

  const clock = new TestClock();
  const log = capturingLog();
  const shutdown = new AbortController();

  return { clock, log, platform: makePlatformDouble({ ...options, clock, log, signal: shutdown.signal }), shutdown };
}

/* Stand up a real AccessController over a platform double and a stubbed client, so an arm reads what the controller actually did to HomeKit rather than what a
 * mock decided it would do. The accessory list, the registration counters, and the state store all belong to the caller.
 *
 * The platform's MQTT factory is homebridge-plugin-utils' test factory, so an arm reads every call the controller made to it. An arm asking for MQTT names the
 * refused local broker on the controller's configuration, as a user names theirs, and the factory answers a double standing as the arm asked. The MQTT option
 * leaves out the factory's clock, so each double's end grace runs on the system clock and an arm advancing the harness's clock never expires an end it holds.
 *
 * @param options - The controller's configuration, the controller document its client answers with and the name it reports, the MQTT an arm asks for with how
 *                  its double stands, and the state store behind that client.
 */
function makeController(options: { config?: Partial<AccessControllerOptions>; connection?: unknown;
  controllerInfo?: { host: { device_type?: string; firmware_version?: string; mac: string; shortname?: string }; version?: string } | null; controllerName?: string;
  handles?: Map<string, unknown>; mqtt?: { connected?: boolean }; options?: string[]; store?: ReturnType<typeof createStateStore>; } = {}): ControllerHarness {

  const accessories: AccessAccessory[] = [];
  // The Homebridge API double the platform hands the controller: the accessory class an adoption builds from, and the calls Homebridge accepted, read below.
  const api = makeTestApi();
  const factory = new TestMqttClientFactory(options.mqtt);

  // The UUIDs the accepted calls of one kind named, in the order Homebridge accepted them.
  const targets = (kind: "register" | "unregister"): string[] => api.calls.flatMap((call) => (call.kind === kind) ? call.accessories.map((target) => target.UUID) : []);

  // The double's accessory entry and exit reach this arm's own API double and its own list, which is what lets an adoption and a retirement be read here.
  const { clock, log, platform, shutdown } = capturingPlatform({ accessories, api, entries: options.options ?? [], mqttFactory: factory.create });

  // The connect port answers with the same double the controller is handed directly, so the arms that never log in and the ones that do read one client.
  const client = makeClientDouble({ connection: options.connection, controllerInfo: options.controllerInfo ?? null, controllerName: options.controllerName,
    handles: options.handles, store: options.store ?? createStateStore({}) });
  /* The token in the default identity is what makes every arm's teardown real rather than decorative: a controller the identity gate turns back never registers
   * its bridge from the plugin's lifetime to its own, so aborting the plugin would leave that controller's terminal signal standing and prove nothing about what
   * the abort reaches. An arm that is about some other identity states one, and its own configuration wins.
   */
  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" },
    ...((options.mqtt === undefined) ? {} : { mqttUrl: "mqtt://127.0.0.1:1" }), ...options.config }, async (): Promise<AccessClient> => client);

  controller.client = client;

  return {

    accessories,
    clock,
    controller,
    get errors(): readonly string[] {

      return linesAt(log.entries, "error");
    },
    get logged(): readonly string[] {

      return linesAt(log.entries, "info");
    },
    mqtt: (): TestMqttClient => {

      const { client: mqtt } = expectAt(factory.createCalls, 0, "the controller's MQTT client");

      assert.ok(mqtt, "a controller naming a broker builds its client through the platform's factory");

      return mqtt;
    },
    mqttCalls: factory.createCalls,
    get registered(): readonly string[] {

      return targets("register");
    },
    restore: (...cached: AccessAccessory[]): void => {

      api.restorePlatformAccessories({ accessories: cached, platform: { configureAccessory: (restored): void => void accessories.push(restored) },
        platformName: PLATFORM_NAME, pluginIdentifier: PLUGIN_NAME });
    },
    get saves(): readonly string[][] {

      return savesOn(api);
    },
    shutdown,
    get unregistered(): readonly string[] {

      return targets("unregister");
    },
    get warnings(): readonly string[] {

      return linesAt(log.entries, "warn");
    }
  };
}

/* Stand a controller up with its removal gate open, for the arms that drive the departure path directly and never log in. The fact goes through the gate's own refresh,
 * as a long-up first connect pushes it, and the sweep that push arms is spent here while the arm's store is still empty, because the sweep is real and would adopt what
 * the arm is about. The arm seeds its store after this returns.
 */
function stableController(options: Parameters<typeof makeController>[0] = {}): ControllerHarness {

  const harness = makeController(options);

  harness.controller.removals.refresh({ good: true, uptimeSeconds: ACCESS_REMOVAL_STABILITY_WINDOW / 1000 });
  harness.clock.advance(0);

  return harness;
}

/* The connection monitor a controller observes, with the transitions an arm hands it. The generator ends on the caller's own abort, which is the lifetime the real
 * monitor's iterator has, so a controller torn down mid-arm stops walking exactly as it does in the field.
 */
function connectionDouble(): { connection: { isHealthy: boolean; isLost: boolean; observe: (opts: { signal: AbortSignal }) => AsyncGenerator };
  drive: (from: string, to: string) => Promise<void>; } {

  const bus = new EventEmitter();

  return {

    connection: {

      isHealthy: true,
      isLost: false,
      observe: async function *(opts: { signal: AbortSignal }): AsyncGenerator<{ from: string; to: string }> {

        try {

          for await(const [transition] of on(bus, "transition", { signal: opts.signal })) {

            yield transition as { from: string; to: string };
          }
        } catch {

          // The caller's own abort is what ends this iteration, exactly as it ends the real monitor's, so it is the expected exit rather than news.
        }
      }
    },

    // Hand the loop one transition and let it finish walking, which is the point an arm reads what the walk did.
    drive: async (from: string, to: string): Promise<void> => {

      bus.emit("transition", { from, to });

      await settle(DISPATCH_SETTLE_TURNS);
    }
  };
}

/* A configured device as the connection observer sees it: the calls its walks make, recorded in the order they arrive, and the log a fault is reported through. A
 * device an arm names as faulting throws from both, which is what lets each walk's isolation be read separately rather than as one combined verdict.
 */
function stubDevice(options: { faults?: boolean } = {}): { calls: string[]; device: AccessDevice; readonly errors: readonly string[] } {

  const calls: string[] = [];
  const log = capturingLog();

  const device = {

    log,
    onConnectionRestored: (): void => {

      calls.push("restore");

      if(options.faults) {

        throw new Error("this device is not answering");
      }
    },
    publishAvailability: (): void => {

      calls.push("publish");

      if(options.faults) {

        throw new Error("this device is not answering");
      }
    }
  };

  return {

    calls,
    device: device as unknown as AccessDevice,
    get errors(): readonly string[] {

      return linesAt(log.entries, "error");
    }
  };
}

test("the connection observer states availability on every transition and restores only where a recovery completed", async (t) => {

  const monitor = connectionDouble();
  const harness = makeController({ connection: monitor.connection, controllerInfo: { host: { mac: CONTROLLER_MAC } } });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const stub = stubDevice();

  harness.controller.configuredDevices.set("stub", stub.device);

  // A recovery concluding at healthy: availability is pushed, and the hook fires because the edge left the reconnecting state for something other than lost.
  await monitor.drive("reconnecting", "healthy");

  assert.deepEqual(stub.calls, [ "publish", "restore" ]);

  // A recovery concluding while the transport's breaker happens to be open exits to throttled instead, and is every bit as completed as the one above.
  await monitor.drive("reconnecting", "throttled");

  assert.deepEqual(stub.calls.slice(2), [ "publish", "restore" ]);

  // An ordinary fault edge: availability is restated and stands where it was through a blip, and nothing recovered, so there is nothing to refresh behind it.
  await monitor.drive("healthy", "degraded");

  assert.deepEqual(stub.calls.slice(4), ["publish"]);

  // A plain throttle cycle arrives at healthy having done no stream work and missed no packets, which is what rules the arrival state out as the trigger on its own.
  await monitor.drive("throttled", "healthy");

  assert.deepEqual(stub.calls.slice(5), ["publish"]);

  // A recovery that gives up at lost restates availability, and no recovery completed, so there is nothing to refresh behind it.
  await monitor.drive("reconnecting", "lost");

  assert.deepEqual(stub.calls.slice(6), ["publish"]);
});

test("one device's fault on either of the observer's walks costs its siblings nothing", async (t) => {

  const monitor = connectionDouble();
  const harness = makeController({ connection: monitor.connection, controllerInfo: { host: { mac: CONTROLLER_MAC } } });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const faulting = stubDevice({ faults: true });
  const sibling = stubDevice();

  harness.controller.configuredDevices.set("faulting", faulting.device);
  harness.controller.configuredDevices.set("sibling", sibling.device);

  // One edge drives both walks, and the faulting device is first in the map on each of them.
  await monitor.drive("reconnecting", "healthy");

  assert.deepEqual(faulting.calls, [ "publish", "restore" ], "the faulting device is asked on both walks");
  assert.deepEqual(sibling.calls, [ "publish", "restore" ], "and the device behind it receives both, so each walk's isolation holds on its own");
  assert.equal(faulting.errors.length, 2, "each fault is reported through the device's own log rather than unwinding the loop");
});

// A managed hub of its own, beside the fixtures above, for the arms that need more devices than they carry.
function namedHubRecord(name: string, id: string, mac: string): Record<string, unknown> {

  return hubRecord({ alias: "", mac, name, unique_id: id });
}

test("a controller's verdict follows the library's conclusion that the connection is lost, and never its first-fault flag", () => {

  const connection = { isHealthy: false, isLost: false };
  const { controller } = makeController({ connection });

  assert.equal(controller.isAvailable, true, "a first fault the library is still handling takes nothing away");

  connection.isLost = true;

  assert.equal(controller.isAvailable, false, "and a conclusion that the connection is lost does");

  connection.isHealthy = true;
  connection.isLost = false;

  assert.equal(controller.isAvailable, true, "until the library clears it");
});

/* The whole road a restored accessory travels, over a real platform and a real controller. The switch stands bare because a reader with no configuration rows and no
 * official surface never seeds its access methods, so no pass reaches it and the sweep's handlers stay on it for the run, which is how a read here tells what the
 * controller's device list holds from what a hub bound.
 */
test("a restored characteristic refuses ahead of the login, follows the hub a real controller holds for it, and refuses again past its removal", async (t) => {

  const api = makeTestApi();
  const log = silentLog();
  const platform = new AccessPlatform(log as unknown as Logging, { controllers: [], options: [], platform: "UniFi Access" }, api as unknown as API);
  const reader = readerRecord({ alias: "", capabilities: [ "is_reader", "pin_code" ], is_adopted: true, is_connected: true, is_online: false });
  const store = createStateStore({});
  const connection = { isHealthy: true, isLost: false, observe: async function *(): AsyncGenerator {

    // Nothing transitions in this arm, whose lever is what the connection answers.
  } };

  t.after(() => void api.emit(APIEvent.SHUTDOWN));

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([reader]) });

  const client = makeClientDouble({ connection, controllerInfo: null, handles: new Map([[ reader.unique_id, deviceHandle(reader) ]]), store });
  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, async (): Promise<AccessClient> => client);
  const accessory = makeTestAccessory("Restored Reader", "AABBCCDDEE02");
  const on = accessory.addService(new Service.Switch("Restored PIN", AccessReservedNames.SWITCH_ACCESSMETHOD_PIN)).getCharacteristic(Characteristic.On);

  on.updateValue(true);
  api.restorePlatformAccessories({ accessories: [accessory], platform, platformName: PLATFORM_NAME, pluginIdentifier: PLUGIN_NAME });
  platformInternals(platform).controllers.push(controller);

  await assert.rejects(triggerGet(on), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "nothing holds the accessory ahead of the login, so a read refuses");
  await assert.rejects(triggerSet(on, false), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "and so does a write");

  assert.equal(on.value, true, "storing nothing");

  await controller.login();

  assert.ok(controller.configuredDevices.has(accessory.UUID), "the login holds a hub for the accessory");
  await assert.rejects(triggerGet(on), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "and a device configured but offline goes on refusing");

  reader.is_online = true;

  assert.equal(await triggerGet(on), true, "a record available answers the value the characteristic holds");

  connection.isLost = true;

  await assert.rejects(triggerGet(on), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "a lost controller refuses it");

  connection.isLost = false;

  assert.equal(await triggerGet(on), true, "and a recovery answers again, with nothing rewired");

  controller.removeHomeKitDevice(accessory, true);

  assert.ok(!controller.configuredDevices.has(accessory.UUID), "the removal retires the hub");
  await assert.rejects(triggerGet(on), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "and a retired hub's restored characteristic refuses");
});

// A connect that holds no device leaves every restored accessory registered and refusing, whether its retry is still running or has stopped, and each road is a row of
// its own, so a defect on a later road is read rather than cut short by an earlier one.
for(const { failure, label } of [

  { failure: new AccessNetworkError("The controller refused the connection.", { code: "ECONNREFUSED" }), label: "a controller down at start" },
  { failure: new AccessConfigurationError("The controller address carries more than a host and a port."), label: "an address no URL can carry" }
]) {

  test("a restored characteristic refuses and stays registered under " + label, async (t) => {

    const api = makeTestApi();
    const log = silentLog();
    const platform = new AccessPlatform(log as unknown as Logging, { controllers: [], options: [], platform: "UniFi Access" }, api as unknown as API);

    t.after(() => void api.emit(APIEvent.SHUTDOWN));

    const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, async (): Promise<AccessClient> => {

      throw failure;
    });
    const accessory = makeTestAccessory("Restored Reader", "AABBCCDDEE02");
    const on = accessory.addService(new Service.Switch("Restored PIN", AccessReservedNames.SWITCH_ACCESSMETHOD_PIN)).getCharacteristic(Characteristic.On);

    api.restorePlatformAccessories({ accessories: [accessory], platform, platformName: PLATFORM_NAME, pluginIdentifier: PLUGIN_NAME });
    platformInternals(platform).controllers.push(controller);

    // The login is started rather than awaited, because a controller that is down retries until shutdown ends it, and the read below is what that outage answers.
    void controller.login();

    await settle(DISPATCH_SETTLE_TURNS);
    await assert.rejects(triggerGet(on), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "no device holds the accessory, so a read refuses");

    assert.ok(platform.accessories.includes(accessory), "and the accessory stays registered");
  });
}

test("a device whose adoption throws costs its siblings nothing: the next device is added, the pass's removal runs, and the device list keeps observing",
  async (t) => {

    const store = createStateStore({});
    const plain = plainHubRecord();
    const departing = returnedHubRecord();
    const faulty = namedHubRecord("Faulty Hub", "faulty", "aabbccddee04");
    const newcomer = namedHubRecord("Newcomer Hub", "newcomer", "aabbccddee05");
    const late = namedHubRecord("Late Hub", "late", "aabbccddee06");
    const fault: HandleFault = { active: true, lifetimes: [] };

    store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([ plain, departing ]) });

    // The removal delay is off, so the departure in the failing pass is decided in that pass rather than armed for later, and the accessory list reads its verdict.
    const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles: new Map([ [ "faulty", faultingHandle(faulty, fault) ],
      [ "late", deviceHandle(late) ], [ "newcomer", deviceHandle(newcomer) ], [ "plain", deviceHandle(plain) ], [ "returned", deviceHandle(departing) ] ]),
    options: ["Disable.Controller.DelayDeviceRemoval"], store });

    t.after(() => harness.shutdown.abort());

    await harness.controller.login();

    // One membership change that adds the faulting hub ahead of a healthy one and takes a configured hub away.
    store.applyRefreshDocuments({ controller: null, topology: doorTopology([ plain, faulty, newcomer ]) });

    await settle(DISPATCH_SETTLE_TURNS);

    assert.deepEqual(harness.registered, [ "AABBCCDDEE01", "AABBCCDDEE99", "AABBCCDDEE04", "AABBCCDDEE05" ].map(seed => accessoryUuid(seed)),
      "the faulting hub is minted ahead of the healthy one, so its throw comes first in the pass");
    assert.ok(harness.controller.configuredDevices.has(accessoryUuid("AABBCCDDEE05")), "the hub behind the fault is added");
    assert.ok(!harness.controller.configuredDevices.has(accessoryUuid("AABBCCDDEE04")), "and the hub whose construction threw is not");
    assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE99")], "the departure in the same pass is removed");
    assert.deepEqual(harness.errors, ["Test Controller: Unable to add Faulty Hub [UA Hub] to HomeKit: The door could not be read."],
      "and the fault is said once, through the controller's log, naming the device");
    assert.deepEqual(fault.lifetimes.map(lifetime => [ lifetime.signal.aborted, lifetime.ended ]), [[ true, true ]],
      "the failed hub's record loop ended with the lifetime its construction started");

    // The next membership change retries the failed adoption on the accessory it already registered, and the device list is still observing to see that change.
    fault.active = false;
    store.applyRefreshDocuments({ controller: null, topology: doorTopology([ plain, faulty, newcomer, late ]) });

    await settle(DISPATCH_SETTLE_TURNS);

    assert.ok(harness.controller.configuredDevices.has(accessoryUuid("AABBCCDDEE06")), "the device list is still observing");
    assert.ok(harness.controller.configuredDevices.has(accessoryUuid("AABBCCDDEE04")), "and the failed adoption is retried");
    assert.equal(harness.registered.filter(uuid => uuid === accessoryUuid("AABBCCDDEE04")).length, 1, "on the accessory it registered the first time");
    assert.deepEqual(fault.lifetimes.map(lifetime => lifetime.ended), [ true, false ], "so one live instance stands on that accessory rather than two");
    assert.equal(harness.errors.length, 1, "and the retry that succeeded says nothing more");
  });

test("a device whose removal throws costs the departure behind it nothing, and says so through its own log", async (t) => {

  const store = createStateStore({});
  const plain = plainHubRecord();
  const departing = returnedHubRecord();

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([ plain, departing ]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } },
    handles: new Map([ [ "plain", deviceHandle(plain) ], [ "returned", deviceHandle(departing) ] ]), options: ["Disable.Controller.DelayDeviceRemoval"], store });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const failing = harness.controller.configuredDevices.get(accessoryUuid("AABBCCDDEE01"));

  assert.ok(failing, "each hub is configured before it leaves");

  // The first departure's teardown throws, standing in for any fault on the way out of HomeKit, and the second departure in the same pass follows it.
  t.mock.method(failing, "cleanup", (): void => {

    throw new Error("The device could not be torn down");
  });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([]) });

  await settle(DISPATCH_SETTLE_TURNS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE99")], "the departure behind the fault is removed");
  assert.deepEqual(harness.errors, ["Plain Hub [UA Hub]: Unable to remove this device from HomeKit: The device could not be torn down."],
    "and the fault is said once, through the failing device's own log");
});

test("an orphan whose removal throws costs the orphans behind it nothing, and the device list still adds what arrives", async (t) => {

  const store = createStateStore({});
  const plain = plainHubRecord();

  // No device stands behind the seed pass, so the sweep has the cache to itself and a later membership change is what proves the subscription.
  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles: new Map([[ "plain", deviceHandle(plain) ]]), store });

  t.after(() => harness.shutdown.abort());

  // Accessories recording no identity, which the sweep retires at once, the first of them refusing to leave.
  const stuck = accessory("aa:bb:cc:dd:ee:97", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:97" }, "Stuck Hub");
  const orphan = accessory("aa:bb:cc:dd:ee:98", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:98" }, "Orphan Hub");
  const platform = harness.controller.platform;
  const unregister = platform.unregisterAccessory.bind(platform);

  harness.restore(stuck, orphan);

  t.mock.method(platform, "unregisterAccessory", (target: AccessAccessory): void => {

    if(target === stuck) {

      throw new Error("Homebridge refused the removal");
    }

    unregister(target);
  });

  await harness.controller.login();
  harness.clock.advance(0);

  assert.deepEqual(harness.unregistered, [accessoryUuid("aa:bb:cc:dd:ee:98")], "the orphan behind the fault is retired");
  assert.deepEqual(harness.errors, ["Test Controller: Unable to remove Stuck Hub from HomeKit: Homebridge refused the removal."],
    "and the fault is said once, through the controller's log, naming the accessory");

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([plain]) });

  await settle(DISPATCH_SETTLE_TURNS);

  assert.ok(harness.controller.configuredDevices.has(accessoryUuid("AABBCCDDEE01")), "the device list adds what arrives");
});

test("a delayed removal whose retirement throws costs the removal due beside it nothing, and says so through the controller's log", (t) => {

  const store = createStateStore({});

  // The removal delay is on, as it is by default, so each departure arms a timer and is removed only when it fires, outside the pass that raised it.
  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });
  // Departures naming hardware the topology does not carry, armed together so they come due on one advance, the first of them refusing to leave.
  const stuck = accessory("AABBCCDDEE98", { controller: CONTROLLER_MAC, id: "AABBCCDDEE98", mac: "AABBCCDDEE98" }, "Stuck Hub");
  const departed = accessory("AABBCCDDEE99", { controller: CONTROLLER_MAC, id: "AABBCCDDEE99", mac: "AABBCCDDEE99" });
  const platform = harness.controller.platform;
  const unregister = platform.unregisterAccessory.bind(platform);

  harness.restore(stuck, departed);

  t.mock.method(platform, "unregisterAccessory", (target: AccessAccessory): void => {

    if(target === stuck) {

      throw new Error("Homebridge refused the removal");
    }

    unregister(target);
  });

  harness.controller.removeHomeKitDevice(stuck);
  harness.controller.removeHomeKitDevice(departed);
  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE99")], "the removal due beside the fault is still made");
  assert.deepEqual(harness.errors, ["1.2.3.4: Unable to remove Stuck Hub from HomeKit: Homebridge refused the removal."],
    "and the fault is said once, through the controller's log, naming the accessory");
});

// The display name the accessory a seed derives was registered under, read from the accessory Homebridge accepted rather than from anything the mint returned.
function registeredName(harness: ControllerHarness, seed: string): string | undefined {

  return harness.accessories.find(accessory => accessory.UUID === accessoryUuid(seed))?.displayName;
}

test("a device whose alias HomeKit can display nothing of is minted under the next name HomeKit can carry", () => {

  const store = createStateStore({});

  // No handle answers any device here, so adoption stops at the accessory it minted and registered, and what the arm reads is the mint's name alone.
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([ hubRecord({ alias: "\u{1F6AA}", mac: "aabbccddee04", name: "Front Door",
    unique_id: "front" }), hubRecord({ alias: "\u{1F6AA}", mac: "aabbccddee05", name: "...", unique_id: "bare" }) ]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });
  const front = store.snapshot().devices.get("front");
  const bare = store.snapshot().devices.get("bare");

  assert.ok(front && bare, "the store should hold each hub");

  assert.equal(harness.controller.addHomeKitDevice(front), true, "an alias HomeKit cannot carry leaves the mint to the next name it can");
  assert.equal(harness.controller.addHomeKitDevice(bare), true);

  assert.equal(registeredName(harness, "AABBCCDDEE04"), "Front Door", "the record's own name stands in for the alias");
  assert.equal(registeredName(harness, "AABBCCDDEE05"), "UA Hub", "and the model stands in where the alias and the record's name are each beyond HomeKit");
});

test("a device whose alias carries a character HomeKit cannot display is named in the log by the alias as the controller has it", () => {

  const store = createStateStore({});

  // The alias keeps a name HomeKit can carry once its naming rules clean it, so the name the accessory is registered under and the log's name for the device part.
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([hubRecord({ alias: "Porch \u{1F6AA}", mac: "aabbccddee04", name: "Front Door",
    unique_id: "porch" })]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });
  const porch = store.snapshot().devices.get("porch");

  assert.ok(porch, "the store should hold the hub");
  assert.equal(harness.controller.addHomeKitDevice(porch), true);

  assert.equal(registeredName(harness, "AABBCCDDEE04"), "Porch", "HomeKit carries the alias as its naming rules leave it");
  assert.deepEqual(harness.logged.filter(line => line.includes("Adding")), ["1.2.3.4: Porch \u{1F6AA} [UA Hub]: Adding UA Hub to HomeKit."],
    "while the line naming the device carries the alias whole");
});

test("a device is minted under the custom name the user set where HomeKit can carry it, and under its own name where HomeKit can carry nothing of it", () => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([ hubRecord({ alias: "Front Door", mac: "aabbccddee04", unique_id: "front" }),
    hubRecord({ alias: "Back Door", mac: "aabbccddee05", unique_id: "back" }) ]) });

  /* Each custom name is stored at its device's own scope under the controller's identity, the scopes a constructed device reads the option at, so the mint reads
   * the name its configure pass goes on to apply. The configure pass renames in the same adoption, which is why the name is read here, at the registration,
   * where only the mint has spoken.
   */
  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } },
    options: [ "Enable.Device.Name.AABBCCDDEE04=Porch \u{1F319}", "Enable.Device.Name.AABBCCDDEE05=\u{1F6AA}" ], store });
  const front = store.snapshot().devices.get("front");
  const back = store.snapshot().devices.get("back");

  assert.ok(front && back, "the store should hold each hub");

  harness.controller.addHomeKitDevice(front);
  harness.controller.addHomeKitDevice(back);

  assert.equal(registeredName(harness, "AABBCCDDEE04"), "Porch", "the custom name names the accessory from its mint, as HomeKit carries it");
  assert.equal(registeredName(harness, "AABBCCDDEE05"), "Back Door", "and a custom name HomeKit can carry nothing of counts as none, leaving the alias");
});

test("the connection observer's lifetime is the controller's own terminal signal", async () => {

  const monitor = connectionDouble();
  const harness = makeController({ connection: monitor.connection, controllerInfo: { host: { mac: CONTROLLER_MAC } } });

  await harness.controller.login();

  const stub = stubDevice();

  harness.controller.configuredDevices.set("stub", stub.device);

  await monitor.drive("reconnecting", "healthy");

  assert.deepEqual(stub.calls, [ "publish", "restore" ]);

  harness.shutdown.abort();

  await monitor.drive("reconnecting", "healthy");

  assert.deepEqual(stub.calls, [ "publish", "restore" ], "a transition driven after the plugin's lifetime ended walks nothing");
});

test("a departure with the delay on removes the accessory only once its whole delay has been served", () => {

  const store = createStateStore({});

  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });
  // An accessory naming hardware the topology does not carry, so membership can never account for it and the delay is the only thing standing between it and removal.
  const departed = accessory("AABBCCDDEE99", { controller: CONTROLLER_MAC, id: "AABBCCDDEE99", mac: "AABBCCDDEE99" });

  harness.restore(departed);
  harness.controller.removeHomeKitDevice(departed);

  assert.equal(harness.logged.filter(line => line.includes("Delaying device removal")).length, 1, "a departure states the delay it is serving, once");
  assert.equal(harness.clock.nextDeadline, harness.clock.monotonic() + DEVICE_REMOVAL_DELAY_MS, "and the removal comes due a whole delay out");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS - 1);

  assert.deepEqual(harness.unregistered, [], "the removal must serve its whole delay, not almost all of it");

  harness.clock.advance(1);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE99")]);
  assert.equal(harness.clock.nextDeadline, null, "a fired removal leaves nothing behind on the timeline");
});

test("a device that returns during its delay keeps its accessory and leaves nothing armed", () => {

  const store = createStateStore({});

  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });
  const returning = accessory("AABBCCDDEE99", { controller: CONTROLLER_MAC, id: "AABBCCDDEE99", mac: "AABBCCDDEE99" });

  harness.restore(returning);
  harness.controller.removeHomeKitDevice(returning);

  /* The hardware turns up while the timer runs, which is the whole reason the delay exists. The fire path re-asks membership rather than trusting what it read when
   * it armed, so an implementation that captured the answer at arming time removes this accessory and fails here.
   */
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([ ...enterpriseDevices(), returnedHubRecord() ]) });

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [], "a device that came back keeps its accessory");
  assert.ok(harness.accessories.includes(returning));
  assert.equal(harness.clock.nextDeadline, null, "and the entry is gone rather than re-armed for another delay");
});

test("a second departure raised during the delay neither restarts the wait nor restates the sentence", () => {

  const store = createStateStore({});

  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });
  const departed = accessory("AABBCCDDEE99", { controller: CONTROLLER_MAC, id: "AABBCCDDEE99", mac: "AABBCCDDEE99" });

  harness.restore(departed);
  harness.controller.removeHomeKitDevice(departed);
  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS / 2);

  /* The same departure raised again halfway through, as a second reconcile pass raises it. The armed timer keeps the removal: a registration under a key that
   * already holds one replaces it, so a departure path that armed without asking first would move this removal out to a delay and a half.
   */
  harness.controller.removeHomeKitDevice(departed);

  assert.equal(harness.logged.filter(line => line.includes("Delaying device removal")).length, 1, "the delay is stated once, by the departure that armed it");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS / 2);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE99")], "the removal fires one whole delay after the first departure, not after the second");
  assert.equal(harness.clock.nextDeadline, null);
});

test("an adoption during the delay clears the removal armed against its accessory", () => {

  const store = createStateStore({});

  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });
  const adopted = accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, id: "AABBCCDDEE01", mac: "AABBCCDDEE01" });

  harness.restore(adopted);
  harness.controller.removeHomeKitDevice(adopted);

  assert.equal(harness.clock.nextDeadline, harness.clock.monotonic() + DEVICE_REMOVAL_DELAY_MS,
    "the departure must genuinely have armed something for the adoption to clear");

  const record = store.snapshot().devices.get("plain");

  assert.ok(record, "the store should hold the plain hub the adoption below readopts");

  // The device comes back through the adoption path, which is where a readopted device's pending removal is dropped.
  assert.equal(harness.controller.addHomeKitDevice(record), true);
  assert.equal(harness.clock.nextDeadline, null, "adoption drops the pending removal rather than leaving it to be re-checked");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [], "a cleared removal must never fire");
  assert.ok(harness.accessories.includes(adopted));
});

test("the plugin's shutdown drains every pending removal without acting on any of them", () => {

  const store = createStateStore({});

  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });
  /* Two accessories, because the drain has to reach every entry rather than one: a teardown that dropped a single timer would pass with one pending and leave the
   * other to fire against a controller that is already gone.
   */
  const first = accessory("AABBCCDDEE98", { controller: CONTROLLER_MAC, id: "AABBCCDDEE98", mac: "AABBCCDDEE98" });
  const second = accessory("AABBCCDDEE99", { controller: CONTROLLER_MAC, id: "AABBCCDDEE99", mac: "AABBCCDDEE99" });

  harness.restore(first, second);
  harness.controller.removeHomeKitDevice(first);
  harness.controller.removeHomeKitDevice(second);

  assert.equal(harness.logged.filter(line => line.includes("Delaying device removal")).length, 2, "both departures must genuinely be armed");

  // The plugin's lifetime ends, which the controller composes its own terminal signal from and the removal registry drains on.
  harness.shutdown.abort();

  assert.equal(harness.clock.nextDeadline, null, "the drain empties the timeline rather than leaving the deadlines to be stepped over");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [], "no deferred removal may survive the controller it belonged to");
});

test("a device leaving controller state leaves the membership the reconcile takes its removals from", () => {

  const store = createStateStore({});
  const selector = createMembershipSelector();
  const present = { capabilities: ["is_hub"], device_type: "UAH", is_managed: true, mac: "aabbccddee01", name: "Hub", unique_id: "device1" };
  const other = { capabilities: ["is_hub"], device_type: "UAH", is_managed: true, mac: "aabbccddee02", name: "Other", unique_id: "device2" };

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([ present, other ]) });

  assert.deepEqual(selector(store.snapshot()), [ { id: "device1", identity: "AABBCCDDEE01" }, { id: "device2", identity: "AABBCCDDEE02" } ]);

  // The device is unadopted, so the next refresh no longer carries it, and its identity is the one the reconcile finds no member for.
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([other]) });

  assert.deepEqual(selector(store.snapshot()), [{ id: "device2", identity: "AABBCCDDEE02" }], "a departed device must leave membership");
});

test("membership resolution keeps what it can project and reclaims what it cannot", () => {

  const store = createStateStore({});

  const harness = stableController({ config: { mqttTopic: "unifi/access", password: "p", username: "u" }, controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  /* Three cached accessories. The plain hub and the Enterprise port are both projectable, so current membership accounts for them; the record carrying no supported
   * capability is not, so nothing accounts for its accessory and it is reclaimed. An unfiltered membership set would answer the first two identically and keep the
   * third, which is the regression this arm exists to fail.
   */
  const plain = accessory("AABBCCDDEE01");
  const port = accessory("AABBCCDDEE02-PORT1");
  const unsupported = accessory("AABBCCDDEE03");

  harness.restore(plain, port, unsupported);

  for(const target of [ plain, port, unsupported ]) {

    harness.controller.removeHomeKitDevice(target);
  }

  // The default removal delay is sixty seconds, so nothing has been decided yet.
  assert.equal(harness.unregistered.length, 0);

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE03")], "only the record membership cannot account for may be reclaimed");
  assert.ok(harness.accessories.includes(plain));
  assert.ok(harness.accessories.includes(port));
  assert.ok(!harness.accessories.includes(unsupported));
});

test("the adoption gate addresses one door of an Enterprise hub by that door's own identity", () => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  const port = store.snapshot().devices.get("ent");
  const plain = store.snapshot().devices.get("plain");

  assert.ok(port, "the store should hold the Enterprise hub driving one door");
  assert.ok(plain, "the store should hold the plain hub");

  /* The entry names the port by the qualified identity, which is the only spelling that reaches one port of a multi-door hub. The plain hub is the control: a
   * gate reaching the engine with the bare hub serial would refuse both of them, and one asking about no device at all would refuse neither.
   */
  const refused = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, options: ["Disable.Device.AABBCCDDEE02-PORT1"], store });

  assert.equal(refused.controller.addHomeKitDevice(port), false, "the entry names this port, so adoption must refuse it");
  assert.deepEqual(refused.registered, [], "and nothing may reach HomeKit on its behalf");
  assert.equal(refused.controller.addHomeKitDevice(plain), true, "the plain hub is named by nothing, so it is adopted");
  assert.deepEqual(refused.registered, [accessoryUuid("AABBCCDDEE01")]);

  // The supersession stated as an assertion: an entry carrying no port qualifier does not address a port, so the port is adopted in spite of it.
  const bare = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, options: ["Disable.Device.AABBCCDDEE02"], store });

  assert.equal(bare.controller.addHomeKitDevice(port), true, "an entry carrying no port qualifier does not address a port of an Enterprise hub");
  assert.deepEqual(bare.registered, [accessoryUuid("AABBCCDDEE02-PORT1")]);
});

test("the discovered line names each device by the identity an option entry and an MQTT topic address it with", () => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });
  const port = store.snapshot().devices.get("ent");
  const plain = store.snapshot().devices.get("plain");

  assert.ok(port);
  assert.ok(plain);

  // A port's line carries its qualifier, which is the point of the clause: the bare MAC address addresses neither port of a multi-door hub.
  assert.ok(harness.controller.getDeviceName(port, "Front Door", true).includes("id: AABBCCDDEE02-PORT1"), "a port's line must name the port");
  assert.ok(harness.controller.getDeviceName(plain, "Plain Hub", true).includes("id: AABBCCDDEE01"), "a plain hub's line must name the hub");

  const unaddressed = createStateStore({});

  // The official API names some devices by an identifier that is not address-shaped, so the record carries no hardware identity to render.
  unaddressed.applyRefreshDocuments({ controller: null, topology: doorTopology([
    { alias: "", capabilities: ["is_hub"], device_type: "UAH", is_managed: true, name: "Unaddressed Hub", unique_id: "device1" }
  ]) });

  const bare = unaddressed.snapshot().devices.get("device1");

  assert.ok(bare);

  const line = harness.controller.getDeviceName(bare, "Unaddressed Hub", true);

  // No fact, no clause: the line renders no label over an absent value, and composing one cannot throw on the startup path this runs on.
  assert.ok(!line.includes("id:"), "a record with no hardware identity must render no identity clause");
  assert.ok(line.includes("Unaddressed Hub"));
});

test("a device with no name is named in a log line by its model", () => {

  const store = createStateStore({});

  // The wire can omit a device's name as well as send it empty, so one record carries an empty alias and name and the other carries no name at all.
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([
    plainHubRecord(),
    hubRecord({ alias: "", mac: "aabbccddee04", name: "", unique_id: "empty" }),
    { alias: "", capabilities: ["is_hub"], device_type: "UAH", is_managed: true, mac: "aabbccddee05", unique_id: "nameless" }
  ]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });
  const empty = store.snapshot().devices.get("empty");
  const nameless = store.snapshot().devices.get("nameless");
  const plain = store.snapshot().devices.get("plain");

  assert.ok(empty);
  assert.ok(nameless);
  assert.ok(plain);
  assert.ok(!Object.hasOwn(nameless, "name"), "the store should hold the record without a name, as the wire sent it");

  const emptyModel = deviceModel(empty);
  const namelessModel = deviceModel(nameless);

  assert.equal(harness.controller.getDeviceName(empty), emptyModel + " [" + emptyModel + "]", "an empty alias and name must fall through to the model");
  assert.equal(harness.controller.getDeviceName(nameless), namelessModel + " [" + namelessModel + "]", "an absent name must fall through to the model");

  // The discovered line hands the controller's own name for the device in explicitly, and the fallback reads that name the same way, the details clause intact.
  assert.equal(harness.controller.getDeviceName(nameless, harness.controller.resolveDeviceName(nameless), true),
    namelessModel + " [" + namelessModel + "] (id: AABBCCDDEE05)");

  // A named device is the control: the fallback never displaces a name that is there.
  assert.equal(harness.controller.getDeviceName(plain), "Plain Hub [" + deviceModel(plain) + "]");
});

test("an abort during the connect retry rejects with the signal's own reason", async () => {

  const aborter = new AbortController();
  const reason = new Error("Shutting down.");

  aborter.abort(reason);

  // This is the boundary the controller's own catch reads to tell an orderly teardown apart from a genuine connect failure.
  await assert.rejects(async () => retry(async () => "connected", { attempts: Infinity, signal: aborter.signal }), (error: unknown) => error === reason);
});

test("a connected controller qualifies its name with the host hardware's type, and every line it prefixes carries it", async (t) => {

  const store = createStateStore({});
  const record = plainHubRecord();

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([record]) });

  /* The controller document here answers with a hardware type and a short name at once, which is what states the resolution order out loud: the hardware type is
   * what a user sees, and the short name is the fallback for a host that reports no type at all. A composition consulting them in the other order would render the
   * short name here. The document carries both software versions as well, so the connected line below is read whole rather than by a prefix that a composition
   * dropping the software would still satisfy.
   */
  const harness = makeController({ controllerInfo: { host: { device_type: "UNVRAI8", firmware_version: "5.1.33", mac: CONTROLLER_MAC,
    shortname: "UNVR G2 Pro" }, version: "4.3.9" }, handles: new Map([[ "plain", deviceHandle(record) ]]), store });

  t.after(() => harness.shutdown.abort());

  // Before a connect there is no controller document to read a type from, so the name is the configured form alone. This is what a controller says while it is still
  // trying to reach its hardware.
  assert.equal(harness.controller.name, "1.2.3.4", "a controller that has not connected names itself by its configured address");

  await harness.controller.login();

  assert.equal(harness.controller.name, "Test Controller [UNVRAI8]");

  // The connect's own line reads through the name it just settled, so the qualification reaches the log rather than living only on the getter.
  assert.ok(harness.logged.includes("Test Controller [UNVRAI8]: Connected to 1.2.3.4 (UniFi Access 4.3.9 running on UniFi OS 5.1.33)."),
    "the connected line must carry the qualified name and the software the controller document answered with");

  const adoption = harness.logged.filter(line => line.includes("Adding"));

  /* The adoption line is where the two scopes meet: the prefix names the controller, the message names the device, and neither repeats the other. A message composing
   * the controller half itself would name this controller twice in one line, which is what the second assertion reads.
   */
  assert.deepEqual(adoption, ["Test Controller [UNVRAI8]: Plain Hub [UA Hub]: Adding UA Hub to HomeKit."]);
  assert.equal((adoption[0] ?? "").split("Test Controller").length - 1, 1, "the controller is named once in the line, by its prefix");
});

test("the bracket comes from the controller document alone: a host reporting only a short name falls through to it, and a client that reads no document renders none",
  async (t) => {

    const shortname = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC, shortname: "UNVR G2 Pro" } } });
    // A client reached with an API token alone reads no controller document for the life of the process, so this is the field shape rather than a contrived one.
    const tokenOnly = makeController({ controllerInfo: null });

    t.after(() => {

      shortname.shutdown.abort();
      tokenOnly.shutdown.abort();
    });

    await shortname.controller.login();
    await tokenOnly.controller.login();

    assert.equal(shortname.controller.name, "Test Controller [UNVR G2 Pro]");

    /* The guard the second half is here for: an unguarded append would compose a bracket over an absent type and put the literal "undefined" in front of every line
     * this controller writes, for the whole class of controllers a token reaches.
     */
    assert.equal(tokenOnly.controller.name, "Test Controller");
    assert.ok(!tokenOnly.controller.name.includes("undefined"), "a controller with no type to render must never say so out loud");
    assert.ok(tokenOnly.logged.includes("Test Controller: Connected to 1.2.3.4."),
      "and its lines carry the undecorated name, with no software parenthetical composed over versions nothing answered");
  });

test("an empty configured name falls through to the name the controller reports, and an empty reported name falls through to the address", async (t) => {

  // The document carries a hardware type, so each name is read whole, its bracket included, rather than by a prefix a composition dropping the bracket would satisfy.
  const controllerInfo = { host: { device_type: "UNVRAI8", mac: CONTROLLER_MAC } };
  const configured = makeController({ config: { name: "Front Office" }, controllerInfo });
  const reported = makeController({ config: { name: "" }, controllerInfo });
  const unnamed = makeController({ config: { name: "" }, controllerInfo, controllerName: "" });

  t.after(() => {

    configured.shutdown.abort();
    reported.shutdown.abort();
    unnamed.shutdown.abort();
  });

  await configured.controller.login();
  await reported.controller.login();
  await unnamed.controller.login();

  assert.equal(reported.controller.name, "Test Controller [UNVRAI8]", "an empty configured name yields to the name the controller reports, as a missing one does");
  assert.equal(unnamed.controller.name, "1.2.3.4 [UNVRAI8]", "and an empty reported name yields to the address, so the name is never a bare bracket");
  assert.equal(configured.controller.name, "Front Office [UNVRAI8]", "while a configured name with characters in it still wins");
});

test("a token-only controller keys ownership by its configured address and reclaims nothing that names another owner", () => {

  const harness = makeController({ controllerInfo: null });

  // The controller document a MAC address comes from is credential surface, so a client holding only a token reads none and answers by its address instead.
  assert.equal(harness.controller.ownershipKey, "1.2.3.4");

  /* An accessory carrying no owner at all, and one carrying another controller's. The first is the input a direct comparison silently claimed - this controller's
   * own key read undefined and so did the context, so the two matched - which is why an implementation that compares them directly reclaims a stranger's
   * accessory here rather than leaving it alone.
   */
  const anonymous = accessory("anonymous", {});
  const stranger = accessory("stranger", { controller: "5.6.7.8" });

  harness.restore(anonymous, stranger);

  harness.controller.removeHomeKitDevice(anonymous, true);
  harness.controller.removeHomeKitDevice(stranger, true);

  assert.deepEqual(harness.unregistered, [], "an accessory this controller does not own must never be unregistered");
  assert.deepEqual(harness.accessories, [ anonymous, stranger ], "and it must be left in the accessory list untouched");
});

test("a controller that has learned its MAC address still owns the accessories it adopted under its address", () => {

  const harness = makeController({ config: { password: "p", username: "u" }, controllerInfo: { host: { mac: CONTROLLER_MAC } } });

  assert.equal(harness.controller.ownershipKey, CONTROLLER_MAC);

  // The accessory carries the key this controller answered by before it read a controller document, so it is this controller's own to act on rather than an orphan.
  const carried = accessory("carried", { controller: "1.2.3.4" });

  harness.restore(carried);

  assert.equal(harness.controller.removals.removalStable, false, "the direct path below asks no gate, and this one is closed");

  harness.controller.removeHomeKitDevice(carried, true);

  assert.deepEqual(harness.unregistered, [accessoryUuid("carried")], "an accessory keyed by this controller's prior identity is still its own");
});

test("a token-only controller answers by its configured address in the scope form", () => {

  const harness = makeController({ controllerInfo: null });

  /* No controller document means no serial, and the configured address is the one stable name such a controller has. It answers in the scope form rather than
   * raw: a scope identifier may carry neither a period nor an equals sign, and the literal is deliberate here, because it proves the spelling the identity
   * actually carries rather than agreeing with whatever the repair returns.
   */
  assert.equal(harness.controller.id, "1-2-3-4");
});

test("a controller that has read its document answers by its serial, in the same form as a device identity", () => {

  const harness = makeController({ config: { password: "p", username: "u" }, controllerInfo: { host: { mac: CONTROLLER_MAC } } });

  // The literal is deliberate for the same reason: it proves the spelling the topic and every controller-scoped entry carry.
  assert.equal(harness.controller.id, "112233445566");
  assert.notEqual(harness.controller.id, harness.controller.ownershipKey, "the identity is the serial form, where the ownership key keeps the raw MAC");
});

test("a token-only controller resolves its own controller-scoped options under its address identity", () => {

  /* The discriminating pair: a controller-suffixed entry against a global one that says the opposite. A controller whose reads resolved only globally would
   * answer false here, and one whose entry was keyed in a spelling the read never asks for would answer false too.
   */
  const entry = makeController({ controllerInfo: null, options: [ "Enable.Controller.Publish.Telemetry.1-2-3-4", "Disable.Controller.Publish.Telemetry" ] });

  assert.equal(entry.controller.hasFeature("Controller.Publish.Telemetry"), true,
    "the entry naming this controller's address identity is what answers, ahead of the global entry that turns the option off");

  const global = makeController({ controllerInfo: null, options: ["Disable.Controller.Publish.Telemetry"] });

  assert.equal(global.controller.hasFeature("Controller.Publish.Telemetry"), false,
    "and with that entry gone the global answer stands, which is what makes the pair tell them apart");
});

test("a token-only controller resolves a controller-scoped numeric option under its address identity", () => {

  const own = makeController({ controllerInfo: null, options: ["Enable.Controller.DelayDeviceRemoval.1-2-3-4=30"] });

  assert.equal(own.controller.getFeatureNumber("Controller.DelayDeviceRemoval"), 30, "the numeric read resolves the entry keyed by this controller's own identity");

  // The same entry keyed by a device serial instead, which is the pair that tells the controller slot from the device slot: a read that passed the identity in the
  // device slot would answer this entry, and the controller slot does not.
  const elsewhere = makeController({ controllerInfo: null, options: ["Enable.Controller.DelayDeviceRemoval." + CONTROLLER_MAC + "=30"] });

  assert.equal(elsewhere.controller.getFeatureNumber("Controller.DelayDeviceRemoval"), 60,
    "an entry naming something other than this controller leaves the registered default answering");
});

test("an accessory created under an earlier form of the device's identity is never adopted, while one under its identity is", () => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });
  const plain = store.snapshot().devices.get("plain");

  assert.ok(plain, "the store should hold the plain hub");

  /* The accessory an earlier pairing minted, keyed by the colon-bearing spelling the controller wrote that day, beside the one this version created under the
   * device identity. Adoption reads the identity alone: the current accessory is what the device keeps, nothing is registered, and the earlier accessory is left
   * for the sweep - an adoption that looked the earlier spelling up would retire one of them here, and one that found nothing at all would register a third.
   */
  const earlier = accessory("aa:bb:cc:dd:ee:01", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:01" });
  const current = accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, id: "AABBCCDDEE01", mac: "AABBCCDDEE01" });

  harness.restore(earlier, current);

  assert.equal(harness.controller.addHomeKitDevice(plain), true);
  assert.deepEqual(harness.registered, [], "the accessory under the device identity is adopted, so nothing is registered");
  assert.deepEqual(harness.unregistered, [], "adoption retires nothing; the sweep owns the earlier accessory");
  assert.deepEqual(harness.accessories, [ earlier, current ]);
});

test("membership names a device by its identity alone, so a queued removal of an accessory keyed by an earlier form fires", () => {

  const store = createStateStore({});

  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });
  const earlier = accessory("aa:bb:cc:dd:ee:01", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:01" });

  harness.restore(earlier);

  /* The default removal delay is sixty seconds and the fire path re-asks membership before acting. Membership names a device by its identity alone, so nothing
   * accounts for an accessory keyed by an earlier form of it - a membership set widened to earlier spellings would keep this accessory instead.
   */
  harness.controller.removeHomeKitDevice(earlier);

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("aa:bb:cc:dd:ee:01")], "membership accounts for a device under its identity alone");
  assert.ok(!harness.accessories.includes(earlier));
});

test("a device the user disabled gives up the accessory under its identity, and an earlier one is the sweep's", () => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, options: ["Disable.Device.AABBCCDDEE01"], store });
  const plain = store.snapshot().devices.get("plain");

  assert.ok(plain);

  // The accessory under the device identity and one created under an earlier form. The gate retires the one adoption would have kept; the earlier one is not this
  // path's to judge, since the sweep accounts for it exactly as it does for every other accessory of this controller's.
  const current = accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, id: "AABBCCDDEE01", mac: "AABBCCDDEE01" });
  const earlier = accessory("aa:bb:cc:dd:ee:01", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:01" });

  harness.restore(current, earlier);

  assert.equal(harness.controller.addHomeKitDevice(plain), false);
  assert.deepEqual(harness.registered, [], "a disabled device must never reach HomeKit");
  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")]);
  assert.deepEqual(harness.accessories, [earlier]);

  const removals = harness.logged.filter(line => line.includes("Removing"));

  assert.equal(removals.length, 1);
  assert.ok(removals.every(line => line.endsWith("from HomeKit.")), "a disabled device's removal says nothing beyond the departure itself");
});

test("the accessory seed reads the spelling the library stores, and an update in another spelling moves nothing", () => {

  const store = createStateStore({});

  // The spelling a live controller writes for this hub, which the library stores in its own.
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([

    { alias: "", capabilities: ["is_hub"], device_type: "UAH", is_managed: true, mac: "aa:bb:cc:dd:ee:04", name: "Probe", unique_id: "probe" }
  ]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });
  const record = store.snapshot().devices.get("probe");

  assert.ok(record);
  assert.equal(record.mac, "AABBCCDDEE04", "the library stores every MAC address it holds in one spelling");
  assert.equal(harness.controller.addHomeKitDevice(record), true);
  assert.deepEqual(harness.registered, [accessoryUuid("AABBCCDDEE04")], "so a new accessory is minted from the stored spelling rather than from the wire's");

  /* A notification of either dialect writes only the members unifi-access declares for a device record, and a MAC address is not one of them, so an older-dialect
   * update restating it in another spelling never reaches the stored record. The record keeps its own reference, and that is what keeps the seed stable for the
   * life of the process.
   */
  const before = store.snapshot().devices.get("probe");
  const packet = { data: { mac: "AA:BB:CC:DD:EE:04", name: "Probe" }, event: "access.data.device.update", event_object_id: "probe", receiver_id: "",
    save_to_history: false } as unknown as AccessEventPacket;
  const event = AccessClient.classifyPacket(packet);

  assert.ok(event, "the captured shape must classify as something the library models");
  store.dispatch(event);

  assert.equal(store.snapshot().devices.get("probe")?.mac, "AABBCCDDEE04");
  assert.equal(store.snapshot().devices.get("probe"), before, "a same-identity update in another spelling leaves the record untouched");
});

test("an accessory naming hardware this controller projects is its own to remove, and one naming nothing here is not", () => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  /* Both contexts name another controller, so a gate reading the key alone would leave both in place forever. The first names the plain hub's hardware in the
   * spelling that other controller wrote, which is a claim on this controller's own device that no context key can contradict, under a UUID no seed of that
   * device produces, so only a claim that reads the address can recognize it; the second names hardware nothing here projects, and is a stranger's to keep.
   */
  const claimed = accessory("stale-01", { controller: "5.6.7.8", mac: "AA:BB:CC:DD:EE:01" });
  const stranger = accessory("stranger", { controller: "5.6.7.8", mac: "aa:bb:cc:dd:ee:99" });

  harness.restore(claimed, stranger);
  harness.controller.removeHomeKitDevice(claimed, true);
  harness.controller.removeHomeKitDevice(stranger, true);

  assert.deepEqual(harness.unregistered, [accessoryUuid("stale-01")]);
  assert.deepEqual(harness.accessories, [stranger], "an accessory naming hardware this controller does not project is never its business");

  const removals = harness.logged.filter(line => line.includes("Removing"));

  assert.equal(removals.length, 1);
  assert.ok(removals.every(line => line.endsWith("from HomeKit.")), "a departure says nothing beyond itself");
});

test("a device adopted to a constructed accessory is spared by the sweep and stamped with the identity it was adopted under", async (t) => {

  const store = createStateStore({});
  const record = plainHubRecord();

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([record]) });

  /* The client answers a handle for this record, which is what carries the adoption past the projection lookup and on into a constructed device. Every other arm
   * leaves that handle unanswered, so this is the one place the seed reaches the accessory's own configuration.
   *
   * The removal delay is turned off deliberately: a sweep that decided to remove this accessory would otherwise only ARM a timer, and an arm reading the accessory
   * list straight afterwards would find it still there and call that sparing. With no delay, the sweep's verdict is the list.
   */
  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles: new Map([[ "plain", deviceHandle(record) ]]),
    options: ["Disable.Controller.DelayDeviceRemoval"], store });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();
  harness.clock.advance(0);

  const configured = harness.controller.configuredDevices.get(accessoryUuid("AABBCCDDEE01"));

  assert.ok(configured, "the adoption runs to a configured device rather than stopping at the accessory it registered");
  assert.deepEqual(harness.registered, [accessoryUuid("AABBCCDDEE01")], "and the accessory behind that device is the one HomeKit was told about");

  /* The sweep runs a timer turn behind the seed that configured this device, and leaves it where it is. A device the seed configured is the case the sweep's own first
   * test is there for.
   */
  assert.deepEqual(harness.unregistered, [], "an accessory the seed just configured is not an orphan");
  assert.deepEqual(harness.accessories.map(accessory => accessory.UUID), [accessoryUuid("AABBCCDDEE01")], "and it stays in HomeKit");

  /* What the accessory carries for the life of the pairing, written by the adoption itself rather than by anything a test arranged: the key this controller answers
   * by, the identity the accessory was minted under, and the hardware it names. The startup sweep and the platform's reclaim each read one of the three, so an
   * adoption seeding none of them would strand this accessory at the next start.
   *
   * The hardware address is the spelling the library STORES rather than the one the fixture wrote, because the admission record comes from the reduced state and the
   * reduction normalizes it on the way in - which is what makes the accessories the sweep arms below hand-write spell it the same way.
   */
  assert.deepEqual(configured.accessory.context, { controller: CONTROLLER_MAC, id: "AABBCCDDEE01", mac: "AABBCCDDEE01" });
});

test("an adoption saves the accessory it registered once, a window after its device stamped the context and set up its services", async (t) => {

  const store = createStateStore({});
  const record = plainHubRecord();

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([record]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles: new Map([[ "plain", deviceHandle(record) ]]), store });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const uuid = accessoryUuid("AABBCCDDEE01");

  assert.deepEqual(harness.registered, [uuid], "the adoption registers the accessory, which Homebridge writes to its cache itself");

  /* The device stamps the context and attaches its services after the registration, which saved none of them. The context write marks the accessory, and the
   * window that mark opens carries every service the adoption attached with it, so the whole adoption reaches the cache in one save.
   */
  assert.deepEqual(harness.saves, [], "the adoption's changes wait for their window rather than saving at once");

  harness.clock.advance(ACCESSORY_SAVE_WINDOW_MS);

  assert.deepEqual(harness.saves, [[uuid]], "then reach the cache in one save naming the adopted accessory");
});

test("the first start after an identity change retires every accessory created under the earlier form, and only those", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology(enterpriseDevices()) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  t.after(() => harness.shutdown.abort());

  /* The cache a mixed install restores. Created by an earlier version, recording no identity: the plain hub's accessory under this controller's key, a twin of it
   * stamped by the controller this one replaced under a UUID no seed produces, an Enterprise port's, one naming a managed record this plugin cannot project, and
   * one whose hardware has left. Created by this version, recording its identity: the port's current accessory, which shares the earlier one's MAC address, and
   * one whose hardware has left. And strangers: one naming nothing here, and one naming that same unprojectable record, which no claim of this controller's
   * may reach. The sweep must part them by disposition - retired at once, delayed as a departure, or left
   * alone - reading the identity record rather than whether the hardware happens to be present.
   */
  const staleOurs = accessory("aa:bb:cc:dd:ee:01", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:01" });
  const staleStranded = accessory("stranded-01", { controller: "68:d7:9a:60:f6:f8", mac: "AA:BB:CC:DD:EE:01" });
  const stalePort = accessory("aa:bb:cc:dd:ee:02-PORT1", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:02" });
  const currentPort = accessory("AABBCCDDEE02-PORT1", { controller: CONTROLLER_MAC, id: "AABBCCDDEE02-PORT1", mac: "AABBCCDDEE02" });
  const unprojected1x = accessory("aa:bb:cc:dd:ee:03", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:03" });
  const unprojectedForeign = accessory("stale-03", { controller: "5.6.7.8", mac: "aa:bb:cc:dd:ee:03" });
  const departed1x = accessory("aa:bb:cc:dd:ee:99", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:99" });
  const departedCurrent = accessory("AABBCCDDEE98", { controller: CONTROLLER_MAC, id: "AABBCCDDEE98", mac: "AABBCCDDEE98" });
  const stranger = accessory("stranger", { controller: "5.6.7.8", mac: "aa:bb:cc:dd:ee:99" });

  harness.restore(staleOurs, staleStranded, stalePort, currentPort, unprojected1x, unprojectedForeign, departed1x, departedCurrent, stranger);

  await harness.controller.login();
  harness.clock.advance(0);

  /* The seed adds the plain hub under its identity and adopts the port's current accessory, and the sweep that follows it retires the accessories that record
   * no identity at once, saying why. The sweep runs on the timer turn the long-up first connect armed, which the advance above flushes, so nothing here serves a delay.
   */
  const reason = "It carries no record of the device identity this version keys accessories by.";

  assert.deepEqual(harness.registered, [accessoryUuid("AABBCCDDEE01")]);
  assert.deepEqual(harness.unregistered, [ accessoryUuid("aa:bb:cc:dd:ee:01"), accessoryUuid("stranded-01"), accessoryUuid("aa:bb:cc:dd:ee:02-PORT1"),
    accessoryUuid("aa:bb:cc:dd:ee:03"), accessoryUuid("aa:bb:cc:dd:ee:99") ],
  "an accessory recording no identity was created under an earlier form and goes at once, its hardware present or not");

  const immediate = harness.logged.filter(line => line.includes("Removing"));

  assert.equal(immediate.length, 5);
  assert.ok(immediate.every(line => line.endsWith(reason)));
  const delayed = harness.logged.filter(line => line.includes("Delaying device removal"));

  assert.equal(delayed.length, 1, "the one accessory recording an identity nothing projects is a departure");

  // The departure honors the delay and the queue's own membership read, and its removal line carries no reason; the port's current accessory and both
  // strangers are untouched - the one naming the unprojectable record above all, since a claim walked over unfiltered membership would have taken it.
  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered.slice(5), [accessoryUuid("AABBCCDDEE98")]);
  assert.ok(harness.logged.filter(line => line.includes("Removing")).slice(5).every(line => line.endsWith("from HomeKit.")));
  assert.deepEqual(harness.accessories.filter(x => x.UUID !== accessoryUuid("AABBCCDDEE01")), [ currentPort, unprojectedForeign, stranger ]);
});

test("a disabled device's earlier accessory is retired at the first start with its reason, though nothing is added in its place", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology(enterpriseDevices()) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, options: ["Disable.Device.AABBCCDDEE01"], store });

  t.after(() => harness.shutdown.abort());

  // The plain hub is disabled, so the seed adds nothing under its identity, and the sweep still retires the accessory created under the earlier form - the
  // decision reads the identity record, never whether a replacement exists.
  const earlier = accessory("aa:bb:cc:dd:ee:01", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:01" });

  harness.restore(earlier);

  await harness.controller.login();
  harness.clock.advance(0);

  assert.deepEqual(harness.registered, [accessoryUuid("AABBCCDDEE02-PORT1")], "the port is added; the disabled hub is not");
  assert.deepEqual(harness.unregistered, [accessoryUuid("aa:bb:cc:dd:ee:01")]);

  const removals = harness.logged.filter(line => line.includes("Removing"));

  assert.equal(removals.length, 1);
  assert.ok(removals.every(line => line.endsWith("It carries no record of the device identity this version keys accessories by.")));
});

test("a controller the user disabled takes every accessory it can claim out of HomeKit at once, by key or by identity", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  // The controller's own scope disables it, which is the gate that runs after connect rather than the global one before it.
  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, options: ["Disable.Device." + serialForm(CONTROLLER_MAC)], store });

  t.after(() => harness.shutdown.abort());

  /* One accessory this version created under this controller's key, one an earlier version created that another controller stamped but that names the
   * Enterprise hub's hardware - which its port shares, so the claim lands at the hardware grain where a serial set built from port-qualified identities would
   * miss it - and a stranger naming nothing here. The disabled pass retires what the predicate claims, directly and without a delay.
   */
  const ours = accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, id: "AABBCCDDEE01", mac: "AABBCCDDEE01" });
  const foreign1x = accessory("stranded-02", { controller: "68:d7:9a:60:f6:f8", mac: "aa:bb:cc:dd:ee:02" });
  const stranger = accessory("stranger", { controller: "5.6.7.8", mac: "aa:bb:cc:dd:ee:99" });

  harness.restore(ours, foreign1x, stranger);

  await harness.controller.login();

  assert.ok(harness.logged.some(line => line.includes("Disabling this UniFi Access controller in HomeKit.")));
  assert.deepEqual(harness.registered, [], "a disabled controller adds nothing");
  assert.deepEqual(harness.unregistered, [ accessoryUuid("AABBCCDDEE01"), accessoryUuid("stranded-02") ]);
  assert.deepEqual(harness.accessories, [stranger]);
  assert.equal(harness.logged.filter(line => line.includes("Delaying device removal")).length, 0, "the disabled pass never queues");
  assert.equal(harness.controller.removals.removalStable, false, "a controller the user disabled never reaches good state");
  assert.equal(harness.clock.nextDeadline, null, "so no sweep is armed for it");
});

test("login reports the identity outcome its exit took", async (t) => {

  const running = createStateStore({});

  running.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  const reporting = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store: running });

  t.after(() => reporting.shutdown.abort());

  assert.equal(await reporting.controller.login(), "reporting", "a controller that connected and serves its membership says so");

  /* The global gate turns a login back before it ever connects, and the harness's own port cannot witness a connect that never happened - so this arm stands its
   * controller up over a port that counts what it was asked for. The double carries only what the constructor and this exit read.
   */
  const shutdown = new AbortController();

  let connects = 0;

  const gatedPlatform = makePlatformDouble({ entries: ["Disable.Device"], signal: shutdown.signal });

  const gated = new AccessController(gatedPlatform, { address: "1.2.3.4" }, async (): Promise<AccessClient> => {

    connects++;

    return makeClientDouble({ controllerInfo: null, store: createStateStore({}) });
  });

  t.after(() => shutdown.abort());

  assert.equal(await gated.login(), "unavailable", "a login the global gate turns back never learned an identity");
  assert.equal(connects, 0, "and it never reached the controller to ask for one");

  // The controller's own scope disables it after the connect, so it knows exactly who it is even though it will serve nothing.
  const turnedOff = createStateStore({});

  turnedOff.applyRefreshDocuments({ controller: null, topology: doorTopology(enterpriseDevices()) });

  const disabled = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, options: ["Disable.Device." + serialForm(CONTROLLER_MAC)],
    store: turnedOff });

  t.after(() => disabled.shutdown.abort());

  disabled.restore(accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, id: "AABBCCDDEE01", mac: "AABBCCDDEE01" }));

  assert.equal(await disabled.controller.login(), "disabled", "a controller the user turned off in HomeKit connected first, so its identity is settled");
  assert.deepEqual(disabled.unregistered, [accessoryUuid("AABBCCDDEE01")], "and it still takes the accessories it answered for with it");
});

test("a login whose connect is refused on every attempt keeps retrying on the library's refusal schedule until shutdown ends it", async (t) => {

  const { clock, log, platform, shutdown } = capturingPlatform();
  const { backoff, steady } = ACCESS_RECOVERY_REFUSAL_SCHEDULE_MS;
  // Every staged delay, then more than one wait at the floor, so the run is seen settling onto the floor and carrying on there rather than stopping.
  const waits = [ ...backoff, steady, steady, steady ];

  let attempts = 0;

  /* Credentials the controller refuses on every attempt, until the last attempt the fixture scripts aborts the shutdown signal. That abort is the only thing that
   * ends this run: the retry's own abort check stops it and the drain below finds nothing pending, rather than walking into its step limit. The waits between
   * attempts are armed on the platform's clock, so the drain walks the schedule on virtual time and the arm reads what the policy waited rather than waiting it
   * out...the token in the identity is what registers this controller's teardown against the plugin's lifetime, so the abort reaches it.
   */
  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, async (): Promise<AccessClient> => {

    attempts++;

    if(attempts === waits.length) {

      shutdown.abort();
    }

    throw new AccessAuthError("Bad credentials.");
  });

  t.after(() => shutdown.abort());

  // Elapsed time is a difference of monotonic readings, so the timeline's reading is taken before the login arms its first wait.
  const origin = clock.monotonic();

  // The login is started rather than awaited, because the waits it is about are only registered once it is running and nothing else would step them.
  const login = controller.login();
  const steps = await drainClock(clock);

  assert.equal(await login, "unavailable", "a connect that never succeeded leaves this controller's identity unknown");
  assert.equal(attempts, waits.length, "the run carries on through every refusal, and the scripted shutdown is what ends it");
  assert.deepEqual(clock.requested, waits, "every wait follows the refusal schedule onto its floor, the one the shutdown cut short included");
  assert.equal(steps, waits.length - 1, "one wait came due between each pair of attempts, and the one after the shutdown never did");
  assert.equal(clock.monotonic() - origin, waits.slice(0, -1).reduce((total, wait) => total + wait, 0),
    "and the platform clock moved by exactly the waits that came due");
  assert.deepEqual(linesAt(log.entries, "error"), ["1.2.3.4: Unable to connect to the UniFi Access controller, and will keep trying: Bad credentials."],
    "the refusal is reported once, and the shutdown that ends the run adds no line");
});

/* The sentence a refused address earns, transcribed rather than referenced so a wording that drifts by a character in its one home reddens an arm.
 *
 * @param prefix - The controller's log prefix.
 * @param reason - The library's refusal, as the line carries it.
 *
 * @returns The line as the arm renders it.
 */
function addressRefused(prefix: string, reason: string): string {

  return prefix + ": Unable to connect to the UniFi Access controller, and will not keep trying until its address is corrected in the plugin settings: " + reason;
}

test("a login whose connect is refused as an address no URL can carry stops after its first attempt, waits for nothing, and says so once", async (t) => {

  const { clock, log, platform, shutdown } = capturingPlatform();

  let attempts = 0;

  /* The library's refusal of an address carrying a path after its host, worded as unifi-access words it. The token in the identity is what registers this
   * controller's teardown against the plugin's lifetime, so the only shutdown that could end this run is one this arm never fires.
   */
  const controller = new AccessController(platform, { address: "access.local/path", tokens: { access: "t" } }, async (): Promise<AccessClient> => {

    attempts++;

    throw new AccessConfigurationError("The controller address \"access.local/path\" carries more than a host and a port.");
  });

  t.after(() => shutdown.abort());

  // The login is started rather than awaited, so a retry that waited behind the refusal would be stepped here rather than hang the arm.
  const login = controller.login();
  const steps = await drainClock(clock);

  assert.equal(await login, "unavailable", "a connect that can never succeed leaves this controller's identity unknown");
  assert.equal(shutdown.signal.aborted, false, "and the run ended without a shutdown");
  assert.equal(attempts, 1, "the address is refused on the first attempt and never asked about again");
  assert.deepEqual(clock.requested, [], "so no wait is armed behind the refusal");
  assert.equal(steps, 0, "and nothing comes due afterwards");
  assert.deepEqual(linesAt(log.entries, "error"),
    [addressRefused("access.local/path", "The controller address \"access.local/path\" carries more than a host and a port.")],
    "the refusal is said once, in the line that says the retry stopped, with no retrying line ahead of it");
});

test("the line a refused address earns quotes the address as unifi-access masks it, so the credentials it carried reach no line", async (t) => {

  const { clock, log, platform, shutdown } = capturingPlatform();

  /* The real connect, which refuses an address carrying credentials before it sends anything. The configured name is the line's prefix, so what this arm reads is
   * the message the controller composes around the library's refusal rather than the prefix a controller that never connected takes from its configuration.
   */
  const controller = new AccessController(platform, { address: "admin:hunter2@10.0.0.1", name: "Front Office", tokens: { access: "t" } });

  t.after(() => shutdown.abort());

  const login = controller.login();

  await drainClock(clock);

  assert.equal(await login, "unavailable");
  assert.deepEqual(linesAt(log.entries, "error"), [addressRefused("Front Office", "The controller address \"***@10.0.0.1\" carries more than a host and a port.")],
    "the line carries the library's own message, the address in it masked through its last @");
  assert.equal(log.entries.map(formatLogEntry).filter((line) => line.includes("hunter2")).length, 0, "and the password reaches no line");
});

test("a controller with no name that never connects prefixes its lines with its address as unifi-access masks it, so the credentials reach no line", async (t) => {

  /* Every level is read, debug included: the gate is turned on and a debug line arrives on the warn channel, so a line of any level that named the address raw
   * would land among the lines the last assertion reads.
   */
  const { clock, log, platform, shutdown } = capturingPlatform({ entries: ["Enable.Log.Debug"] });

  // The real connect, as in the named arm above, with no name configured, so the prefix every line carries is the one this controller takes from its address.
  const controller = new AccessController(platform, { address: "admin:hunter2@10.0.0.1", tokens: { access: "t" } });

  t.after(() => shutdown.abort());

  const login = controller.login();

  await drainClock(clock);

  assert.equal(await login, "unavailable");
  assert.deepEqual(linesAt(log.entries, "error"), [addressRefused("***@10.0.0.1", "The controller address \"***@10.0.0.1\" carries more than a host and a port.")],
    "the prefix names the address masked through its last @, as the library's message does");
  assert.equal(log.entries.map(formatLogEntry).filter((line) => line.includes("hunter2")).length, 0, "and the password reaches no line at any level");
});

test("a controller whose configured name is empty prefixes its lines with its masked address, as one with no name does", async (t) => {

  const { clock, log, platform, shutdown } = capturingPlatform();

  // This is the real connect, as in the unnamed arm above, with a name configured but empty, which names nothing and so falls through to the address as no name does.
  const controller = new AccessController(platform, { address: "admin:hunter2@10.0.0.1", name: "", tokens: { access: "t" } });

  t.after(() => shutdown.abort());

  assert.equal(controller.name, "***@10.0.0.1", "before any connect the name is the masked address rather than a blank");

  const login = controller.login();

  await drainClock(clock);

  assert.equal(await login, "unavailable");
  assert.deepEqual(linesAt(log.entries, "error"), [addressRefused("***@10.0.0.1", "The controller address \"***@10.0.0.1\" carries more than a host and a port.")],
    "and the line the refused address earns opens on that prefix");
});

test("a connect that keeps failing says why once per type, and a shutdown landing mid-attempt says nothing", async (t) => {

  const { clock, log, platform, shutdown } = capturingPlatform();

  let attempts = 0;

  /* A controller that answers every attempt with a fault: the same reducer fault thrown afresh on each early attempt, then a deadline on the ones after, then a
   * shutdown arriving while the next attempt is in flight. The attempt the shutdown interrupts fails with a type no attempt before it gave, so a controller that
   * reported it would add a line here...the token in the identity is what registers this controller's teardown against the plugin's lifetime, so the abort below
   * reaches it.
   */
  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, async (): Promise<AccessClient> => {

    attempts++;

    if(attempts <= 3) {

      throw new TypeError("Cannot read properties of undefined (reading 'doors')");
    }

    if(attempts <= 5) {

      throw new AccessTimeoutError("The controller did not respond before the request deadline elapsed.",
        { cause: new DOMException("The operation timed out.", "TimeoutError"), elapsedMs: 3500 });
    }

    shutdown.abort();

    throw new AccessNetworkError("The connection was torn down.", { code: "ECONNRESET" });
  });

  t.after(() => shutdown.abort());

  // The login is started rather than awaited, because the waits between attempts are only registered once it is running and nothing else would step them.
  const login = controller.login();

  await drainClock(clock);

  assert.equal(await login, "unavailable", "a connect the shutdown ended leaves this controller's identity unknown");
  assert.equal(attempts, 6, "every attempt the fixture scripts is made, so the silence below is not an attempt that never ran");
  assert.deepEqual(linesAt(log.entries, "error"),
    ["1.2.3.4: Unable to connect to the UniFi Access controller, and will keep trying: Cannot read properties of undefined (reading 'doors')."],
    "the fault a person must act on is said once at error");
  assert.deepEqual(linesAt(log.entries, "warn"), ["1.2.3.4: Unable to connect to the UniFi Access controller, and will keep trying: The controller did not " +
    "respond before the request deadline elapsed: The operation timed out."], "the one that should fix itself is said once at warn, and neither the interrupted " +
    "attempt nor the ended retry adds a line");
});

// The line a connect the controller rate limits is said with, transcribed rather than referenced so a wording that drifts by a character reddens an arm.
const RATE_LIMITED_LINE = "1.2.3.4: Unable to connect to the UniFi Access controller because it is rate limiting requests, and will keep trying on the slower " +
  "refusal schedule.";

// A controller limiting requests, bare as a sign-in meets it and as the cause of the fetch-stage bootstrap error a configuration read carries it in, each worded
// as unifi-access words it.
const RATE_LIMIT = new AccessRequestError("The UniFi Access controller answered the request with HTTP status 429.", { statusCode: 429 });
const WRAPPED_RATE_LIMIT = new AccessBootstrapError("Unable to fetch the UniFi Access controller configuration.", { cause: RATE_LIMIT, stage: "fetch" });

/* Log a controller in against a connect port that answers its attempts with the failures given, in turn and from the first again once they run out, the third
 * attempt shutting the plugin down as it fails unless the arm counts its own, and answer the lines the run said at error and at warn level, rendered as the user reads
 * them. The waits between attempts are armed on the platform's clock, so the drain walks whichever schedule the policy chose on virtual time, and a line said once across
 * the run is said once across repeated attempts. With the debug gate on, a debug line arrives on the warn channel, which is how an arm reads a demoted repeat.
 *
 * @param failures - The failures the attempts answer with, attempt n answering the one at position (n - 1) modulo their number.
 * @param options  - The attempt that shuts the plugin down, and the feature option entries the arm runs under.
 *
 * @returns The lines said at error level and the lines said at warn level, each in the order they were said.
 */
async function loginFailing(failures: readonly Error[], { attemptCount = 3, entries = [] }: { attemptCount?: number; entries?: string[] } = {}):
Promise<{ errors: string[]; warnings: string[] }> {

  const { clock, log, platform, shutdown } = capturingPlatform({ entries });

  let attempts = 0;

  // The token in the identity is what registers this controller's teardown against the plugin's lifetime, so the scripted abort reaches it.
  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, async (): Promise<AccessClient> => {

    attempts++;

    if(attempts === attemptCount) {

      shutdown.abort();
    }

    const failure = failures[(attempts - 1) % failures.length];

    assert.ok(failure, "every attempt answers with one of the failures handed in");

    throw failure;
  });

  try {

    // The login is started rather than awaited, because the waits between attempts are only registered once it is running and nothing else would step them.
    const login = controller.login();

    await drainClock(clock);

    assert.equal(await login, "unavailable", "a connect the shutdown ended leaves this controller's identity unknown");
    assert.equal(attempts, attemptCount, "every attempt the fixture scripts is made, so a line said once was said across repeated attempts");

    return { errors: linesAt(log.entries, "error"), warnings: linesAt(log.entries, "warn") };
  } finally {

    shutdown.abort();
  }
}

test("a connect the controller rate limits, bare or wrapped, is said once at warn across repeated attempts, and nothing is said at error", async () => {

  for(const failure of [ RATE_LIMIT, WRAPPED_RATE_LIMIT ]) {

    // Each spelling logs a controller in of its own, one at a time, so a failure names the spelling rather than a position in a list.
    // eslint-disable-next-line no-await-in-loop
    const { errors, warnings } = await loginFailing([failure]);

    assert.deepEqual(warnings, [RATE_LIMITED_LINE], failure.message + ": the rate limit is said once at warn");
    assert.deepEqual(errors, [], failure.message + ": and nothing is said at error");
  }
});

test("a connect whose rate limit alternates between its bare and wrapped spellings is said once at warn, and nothing is said at error", async () => {

  /* A sign-in the controller sometimes lets through meets the rate limit bare on one attempt and at the configuration read on the next. The warn line carries no
   * reason, so every spelling reads to a user as one rate limit...a report that followed the text would repeat the same line on every attempt.
   */
  const { errors, warnings } = await loginFailing([ RATE_LIMIT, WRAPPED_RATE_LIMIT ]);

  assert.deepEqual(warnings, [RATE_LIMITED_LINE], "the alternating rate limit is said once at warn");
  assert.deepEqual(errors, [], "and nothing is said at error");
});

// A line a retried connect says with its reason, transcribed rather than referenced so a wording that drifts by a character reddens an arm.
const retrying = (reason: string): string => "1.2.3.4: Unable to connect to the UniFi Access controller, and will keep trying: " + reason + ".";

// A network fault, spelled as unifi-access raises it.
const networkFault = (message: string, code: string): AccessNetworkError => new AccessNetworkError(message + ".", { code });

test("a refused sign-in is said once at error with its reason, and a controller that cannot be reached once at warn", async () => {

  const refused = await loginFailing([new AccessAuthError("Bad credentials.")]);

  assert.deepEqual(refused.errors, [retrying("Bad credentials")], "a person must act on a refused sign-in");
  assert.deepEqual(refused.warnings, [], "and nothing is said at warn");

  const unreachable = await loginFailing([networkFault("No route to the controller", "EHOSTUNREACH")]);

  assert.deepEqual(unreachable.warnings, [retrying("No route to the controller")], "an unreachable controller should fix itself");
  assert.deepEqual(unreachable.errors, [], "and nothing is said at error");
});

test("a certificate nothing trusts is said once at error with its reason and the remedies that fix it", async () => {

  const untrusted = new AccessCertificateError({ cause: Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
    host: "1.2.3.4", identity: "credentials" });

  const { errors, warnings } = await loginFailing([untrusted]);

  assert.deepEqual(errors, ["1.2.3.4: Unable to connect to the UniFi Access controller, and will keep trying: The UniFi console at 1.2.3.4 presented a certificate " +
    "that could not be verified: self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT). Turn off certificate verification for this controller in the plugin " +
    "settings, or install a trusted certificate on your console and on the Access developer API."], "a person must act on a certificate, and the line says how");
  assert.deepEqual(warnings, [], "and nothing is said at warn");
});

test("reasons of one type are one report, and a turn between types is said in full, a return to an earlier type included", async () => {

  const alternating = await loginFailing([ networkFault("No route to the controller", "EHOSTUNREACH"), networkFault("The host is down", "EHOSTDOWN") ],
    { attemptCount: 5 });

  assert.deepEqual(alternating.warnings, [retrying("No route to the controller")], "a sleeping host alternating its errnos is one type");

  const turning = await loginFailing([ networkFault("The controller refused the connection", "ECONNREFUSED"), networkFault("The connection dropped", "ECONNRESET") ],
    { attemptCount: 4 });

  assert.deepEqual(turning.warnings, [ retrying("The controller refused the connection"), retrying("The connection dropped"),
    retrying("The controller refused the connection") ], "and each turn is said again");
});

test("a change of level is a change of type, so a host name that stops resolving is said at error after a struggling resolver", async () => {

  const { errors, warnings } = await loginFailing([ networkFault("The resolver failed", "EAI_AGAIN"), networkFault("The host does not exist", "ENOTFOUND") ]);

  assert.deepEqual(warnings, [retrying("The resolver failed")], "the resolver heals itself");
  assert.deepEqual(errors, [retrying("The host does not exist")], "and the name a person must fix is never demoted");
});

test("a refused identity giving way to a refused privilege is said at error, because each asks a person for a different fix", async () => {

  const { errors } = await loginFailing([ new AccessAuthError("Bad credentials."), new AccessAuthorizationError("Not an administrator.") ]);

  assert.deepEqual(errors, [ retrying("Bad credentials"), retrying("Not an administrator") ]);
});

test("a sign-in refused for a new reason is said again at error, and a repeat of the same reason, bare or in a document read, is one report", async () => {

  // A refusal as unifi-access raises it when the controller's answer names its reason, worded by the library's own sentence for the code.
  const refusal = (code: string, message: string): AccessAuthError => new AccessAuthError(message, { signInReason: { code, message: "The controller's words." } });
  const wrapped = (error: Error): AccessBootstrapError => new AccessBootstrapError("Unable to fetch the UniFi Access controller configuration.", { cause: error,
    stage: "fetch" });
  const credentials = refusal("AUTHENTICATION_FAILED_INVALID_CREDENTIALS", "The username or password was refused.");
  const offline = refusal("CONSOLE_OFFLINE", "The console has no internet connection.");

  // The run turns from one reason to another and back, each turn said in full, while a reason met again in a document read is the same refusal and is demoted.
  const { errors } = await loginFailing([ credentials, wrapped(credentials), offline, credentials ], { attemptCount: 5 });

  assert.deepEqual(errors, [ retrying("The username or password was refused"), retrying("The console has no internet connection"),
    retrying("The username or password was refused") ]);
});

test("a status giving way to a realtime refusal is said again, and a run of statuses is one report", async () => {

  const status = (code: number): AccessRequestError => new AccessRequestError("The UniFi Access controller answered the request with HTTP status " + String(code) + ".",
    { statusCode: code });
  const { warnings } = await loginFailing([ status(503), status(404), new AccessNetworkError("The realtime connection failed.") ], { attemptCount: 4 });

  assert.deepEqual(warnings, [ retrying("The UniFi Access controller answered the request with HTTP status 503"), retrying("The realtime connection failed") ]);
});

test("with the debug gate on every attempt's repeat reads through, and a shutdown landing mid-attempt on that same type still says nothing", async () => {

  const refused = networkFault("The controller refused the connection", "ECONNREFUSED");
  const { warnings } = await loginFailing([refused], { attemptCount: 4, entries: ["Enable.Log.Debug"] });

  assert.equal(warnings.filter((line) => (line === retrying("The controller refused the connection"))).length, 3,
    "the first in full and each repeat at debug, the interrupted attempt writing none");

  // An entry scoped to a controller's hardware identity reads nothing until a first connect teaches the controller that identity, as every debug line there does.
  const scoped = await loginFailing([refused], { entries: ["Enable.Log.Debug.AABBCC000001"] });

  assert.deepEqual(scoped.warnings, [retrying("The controller refused the connection")], "and the first alone reaches the log under a scoped entry");
});

// The line a controller that does not offer its API to a token alone earns, transcribed rather than referenced so a wording that drifts by a character reddens an arm.
const NOT_OFFERED_LINE = "1.2.3.4: Unable to connect to the UniFi Access controller, and will not keep trying until a username and password are added in the plugin " +
  "settings and Homebridge is restarted, because this controller does not offer its API to a token alone: This API is not supported.";

test("a rate limit returning after a turn to another fault is said again at warn, and the fault between it is said in full", async () => {

  const notReady = new AccessRequestError("The UniFi Access controller answered the request with HTTP status 503.", { statusCode: 503 });
  const { errors, warnings } = await loginFailing([ RATE_LIMIT, notReady, RATE_LIMIT ], { attemptCount: 4 });

  assert.deepEqual(warnings, [ RATE_LIMITED_LINE, retrying("The UniFi Access controller answered the request with HTTP status 503"), RATE_LIMITED_LINE ]);
  assert.deepEqual(errors, [], "and nothing is said at error");
});

test("a controller that refuses a connection and then offers no API to a token alone warns the retried fault and stops on the attempt that meets it", async (t) => {

  const { clock, log, platform, shutdown } = capturingPlatform();

  let attempts = 0;

  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, async (): Promise<AccessClient> => {

    attempts++;

    if(attempts === 1) {

      throw networkFault("The controller refused the connection", "ECONNREFUSED");
    }

    throw new AccessApiError("This API is not supported.", { code: "CODE_OTHERS_UID_ADOPTED_NOT_SUPPORTED" });
  });

  t.after(() => shutdown.abort());

  const login = controller.login();

  await drainClock(clock);

  assert.equal(await login, "unavailable", "the run ends with this controller's identity unknown");
  assert.equal(attempts, 2, "on the attempt past the retried fault");
  assert.deepEqual(linesAt(log.entries, "warn"), [retrying("The controller refused the connection")], "the retried fault is said at warn");
  assert.deepEqual(linesAt(log.entries, "error"), [NOT_OFFERED_LINE], "and the stop once at error");
});

test("a controller that does not offer its API to a token alone stops the connect after its first attempt, waits for nothing, and says so once at error", async (t) => {

  const { clock, log, platform, shutdown } = capturingPlatform();

  let attempts = 0;

  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, async (): Promise<AccessClient> => {

    attempts++;

    throw new AccessApiError("This API is not supported.", { code: "CODE_OTHERS_UID_ADOPTED_NOT_SUPPORTED" });
  });

  t.after(() => shutdown.abort());

  // The login is started rather than awaited, so a retry that waited behind the stop would be stepped here rather than hang the arm.
  const login = controller.login();
  const steps = await drainClock(clock);

  assert.equal(await login, "unavailable", "the run ends with this controller's identity unknown");
  assert.equal(shutdown.signal.aborted, false, "and it ended without a shutdown");
  assert.equal(attempts, 1, "no second attempt is made");
  assert.deepEqual(clock.requested, [], "so no wait is armed behind the stop");
  assert.equal(steps, 0, "and nothing comes due afterwards");
  assert.deepEqual(linesAt(log.entries, "error"), [NOT_OFFERED_LINE], "the person who must fix it reads why at error");
  assert.deepEqual(linesAt(log.entries, "warn"), [], "and nothing is said at warn");
});

test("a connect whose document read answers a status says that status at warning, reading through the wrapper that carries it", async () => {

  const cause = new AccessRequestError("The UniFi Access controller answered the request with HTTP status 503.", { statusCode: 503 });
  const { errors, warnings } = await loginFailing([new AccessBootstrapError("Unable to fetch the UniFi Access controller configuration.", { cause, stage: "fetch" })]);

  assert.deepEqual(errors, [], "a controller that is not ready should fix itself");
  assert.ok((warnings.length === 1) && warnings[0]?.includes("HTTP status 503"), "and its one line names the status the wrapper carries");
});

test("an accessory under the device identity that records none is adopted rather than retired, because membership is read before the record", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology(enterpriseDevices()) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  t.after(() => harness.shutdown.abort());

  /* The accessory under the plain hub's own identity, carrying no identity record - the shape an older version's run leaves behind when it wipes the context of
   * an accessory this version created. The seed adopts it by its UUID, so nothing is registered for the hub, and the sweep must leave it alone because
   * membership accounts for it whatever its record says: a sweep that read the record first would retire the identity's own accessory.
   */
  const wiped = accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, mac: "AABBCCDDEE01" });

  harness.restore(wiped);

  await harness.controller.login();
  harness.clock.advance(0);

  assert.deepEqual(harness.registered, [accessoryUuid("AABBCCDDEE02-PORT1")], "the hub's accessory is adopted, so only the port is added");
  assert.deepEqual(harness.unregistered, [], "an accessory membership accounts for is never the sweep's to retire");
  assert.ok(harness.accessories.includes(wiped));
});

test("an orphan is named from the controller's own record whichever spelling its context carries", () => {

  const store = createStateStore({});

  /* The record carrying no hardware identity is listed first deliberately: the walk returns on its first match, so a mac-less record placed after the matching one
   * is never visited and a fold reading its absent address would go unexercised.
   */
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([

    { alias: "", capabilities: ["is_hub"], device_type: "UAH", is_managed: true, name: "Unaddressed Hub", unique_id: "device0" }, ...enterpriseDevices()
  ]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  // A cached accessory whose context carries the colon-bearing spelling the controller wrote when it was created, which is what the naming fold has to resolve.
  const stale = accessory("aa:bb:cc:dd:ee:01", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:01" }, "Stale Twin");

  harness.restore(stale);
  harness.controller.removeHomeKitDevice(stale, true);

  assert.deepEqual(harness.unregistered, [accessoryUuid("aa:bb:cc:dd:ee:01")]);

  const removals = harness.logged.filter(line => line.includes("Removing"));

  assert.equal(removals.length, 1);
  assert.ok(removals.every(line => line.includes("Plain Hub")), "the controller's own record is what names an accessory it never configured");
  assert.ok(!removals.some(line => line.includes("Stale Twin")));
});

test("a record whose hardware identity never arrived is admitted to nothing", () => {

  const store = createStateStore({});

  const harness = stableController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  // The official API names a device by an identifier that is not always address-shaped, and the projection leaves the hardware identity absent when it is not.
  store.applyRefreshDocuments({ controller: null, topology: doorTopology([

    { alias: "", capabilities: ["is_hub"], device_type: "UAH", is_managed: true, name: "Unaddressed Hub", unique_id: "device1" }
  ]) });
  const record = store.snapshot().devices.get("device1");

  assert.ok(record, "the store should hold the record the topology carried");
  assert.equal(record.mac, undefined, "and it should hold it with no hardware identity, which is what this arm is about");

  // Adoption refuses it outright: there is no identity to derive an accessory from, so nothing is registered and nothing is tracked.
  assert.equal(harness.controller.addHomeKitDevice(record), false);
  assert.deepEqual(harness.registered, [], "a record with no hardware identity must never reach HomeKit");
  assert.equal(harness.controller.configuredDevices.size, 0);

  /* Membership never names it either, so nothing can account for an accessory derived from it and the sweep reclaims one. An implementation that composed an
   * identity anyway would derive this accessory's own UUID for the record, claim it, and keep it.
   */
  const orphan = accessory("undefined");

  harness.restore(orphan);
  harness.controller.removeHomeKitDevice(orphan);

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("undefined")], "a record with no hardware identity can account for no accessory");
});

test("the plugin's shutdown reaches a controller through the one signal every controller composes from", async () => {

  const disposals: string[] = [];
  const harness = makeController({ config: { password: "p", username: "u" }, controllerInfo: { host: { mac: CONTROLLER_MAC } } });

  harness.controller.client = {

    controllerInfo: { host: { mac: CONTROLLER_MAC } },
    official: null,
    state: createStateStore({}),
    [Symbol.asyncDispose]: async (): Promise<void> => void disposals.push("client")
  } as unknown as AccessClient;

  assert.equal(harness.controller.signal.aborted, false);
  assert.equal(harness.controller.logApiErrors, true);

  // The plugin's lifetime ends. The controller registered nothing on the Homebridge API of its own, so this is the only thing that can reach it.
  harness.shutdown.abort();

  /* Every one of these effects follows from that one abort: this controller's own terminal signal fires, the phase moved to its terminal state - which the public
   * error-logging projection is what reports - and the client was disposed. A wiring that aborted the signal without transitioning or disconnecting satisfies
   * only the first.
   */
  assert.equal(harness.controller.signal.aborted, true);
  assert.equal(harness.controller.logApiErrors, false);

  // The teardown is dispatched rather than awaited, so it settles on the next turn.
  await settle();

  assert.deepEqual(disposals, ["client"], "the client must be disposed, and exactly once");
});

/* The webhook harness: a real AccessController driven through a real login(), over a client the connect port answers with.
 *
 * Everything the controller reaches outside itself is a double that records what it was asked for, in order, into one list - so an arm reads the sequence of acts
 * rather than a set of independent spies that cannot say what happened before what.
 */
interface WebhookOptions {

  // Every controller the plugin is configured for, which is what the orphan sweep reads to decide which paths are claimed. The controller under test is the
  // default, so an arm names this only to put a sibling entry beside it.
  controllers?: { address: string }[];
  duplicatePath?: boolean;
  enabled?: boolean;
  endpoints?: AccessOfficialWebhookEndpoint[];
  failures?: Record<string, Error>;
  hostResolution?: () => Promise<string>;
  listenerFailed?: boolean;
  official?: boolean;
  onCreate?: () => void;
  options?: string[];
}

interface WebhookHarness {

  calls: string[];
  // The logger this controller hands the library, so an arm can log through it exactly as the library does and read the line the user is left with.
  clientLog: AccessLogging;
  // The clock this controller judges a delivery's age against, so an arm about staleness moves time rather than backdating a header.
  clock: TestClock;
  controller: AccessController;
  deliveries: unknown[];
  // Every line said over the platform, led by its level, in the order said.
  readonly lines: readonly string[];
  listener: TestHttpListener;
  listenerRequests: number;
  run: () => Promise<void>;
  shutdown: AbortController;
}

// The registration this controller composes for itself, which several arms compare against.
const WEBHOOK_PATH = "/unifi-access/1.2.3.4";
const WEBHOOK_URL = "http://10.0.0.7:10120" + WEBHOOK_PATH;
const WEBHOOK_NAME = "Homebridge UniFi Access (1.2.3.4)";

// One registration as the controller lists it back.
function endpointRecord(overrides: { endpoint?: string; id: string; name?: string; secret?: string }): AccessOfficialWebhookEndpoint {

  return { endpoint: overrides.endpoint ?? WEBHOOK_URL, events: ACCESS_WEBHOOK_EVENT_LIST, id: overrides.id, name: overrides.name ?? WEBHOOK_NAME,
    secret: overrides.secret ?? "secret-" + overrides.id };
}

function makeWebhookController(options: WebhookOptions = {}): WebhookHarness {

  const calls: string[] = [];
  const clock = new TestClock();
  const deliveries: unknown[] = [];
  const log = capturingLog();
  const shutdown = new AbortController();
  /* The registrations this controller currently holds. The double keeps them the way the controller would, because an arm that creates one and then tears down
   * has to find it listed back or the teardown it is testing has nothing to retire.
   */
  const endpoints = options.endpoints ?? [];
  const failures = new Map(Object.entries(options.failures ?? {}));
  let listenerRequests = 0;

  // Refuse a call the arm asked to fail, after recording that it was made - a refusal is still an act the sequence should show.
  const refuse = (name: string): void => {

    const failure = failures.get(name);

    if(failure) {

      throw failure;
    }
  };

  const official = {

    webhooks: {

      createEndpoint: async (write: AccessOfficialWebhookEndpointWrite): Promise<AccessOfficialWebhookEndpoint> => {

        calls.push("create");
        refuse("create");
        options.onCreate?.();

        const minted = { ...write, id: "minted", secret: "minted-secret" };

        endpoints.push(minted);

        return minted;
      },
      deleteEndpoint: async (id: string): Promise<void> => {

        calls.push("delete:" + id);
        refuse("delete");
        endpoints.splice(endpoints.findIndex(record => record.id === id), 1);
      },
      fetchAllEndpoints: async (): Promise<AccessOfficialWebhookEndpoint[]> => {

        calls.push("fetch");
        refuse("fetch");

        return [...endpoints];
      },
      updateEndpoint: async (id: string, write: AccessOfficialWebhookEndpointWrite): Promise<AccessOfficialWebhookEndpoint> => {

        calls.push("update:" + id);
        refuse("update");

        const rewritten = { ...write, id, secret: "updated-secret" };

        endpoints.splice(endpoints.findIndex(record => record.id === id), 1, rewritten);

        return rewritten;
      }
    }
  } as unknown as OfficialApi;

  const listener = new TestHttpListener({ signal: shutdown.signal });

  // A path this arm claims before the controller can, which is the collision the listener refuses a second route over. Registered through the double's own
  // method ahead of the recording below, because claiming it is the arm's act rather than one of the controller's.
  if(options.duplicatePath === true) {

    listener.route(WEBHOOK_PATH, () => ({ status: 200 }));
  }

  /* A listener whose lifetime ended on a bind failure it already reported, which is the condition that actually reaches the controller's refusal branch. The
   * double refuses every registration afterwards by throwing that reason, exactly as the listener does.
   */
  if(options.listenerFailed === true) {

    listener.abort(new HbpuAbortError("failed"));
  }

  /* Every act the controller performs goes into one sequence, its route registration included, so an arm reads that the route came up between the mint and the
   * orphan sweep rather than only that it exists once everything is done. The double answers the registration itself; this records that it was asked for.
   */
  const register: TestHttpListener["route"] = listener.route.bind(listener);

  listener.route = (path, handler, routeOptions): Disposable => {

    const handle = register(path, handler, routeOptions);

    calls.push("route:" + String(path));

    return handle;
  };

  const store = createStateStore({});

  const client = makeClientDouble({ controllerInfo: { host: { firmware_version: "4.0.0", mac: CONTROLLER_MAC }, version: "2.0.0" },
    official: (options.official === false) ? null : official, onDispose: (): void => void calls.push("dispose"), store });

  const entries = options.options ?? [];

  if(options.enabled !== false) {

    entries.push("Enable.Controller.Webhooks");
  }

  const platform = makePlatformDouble({

    clock,
    config: { controllers: options.controllers ?? [{ address: "1.2.3.4" }], options: [] },
    entries,
    localAddressFor: options.hostResolution ?? (async (): Promise<string> => "10.0.0.7"),
    log,
    signal: shutdown.signal,
    // The double stands in for the listener, cast at the injection site exactly as the double's own documentation states: both classes carry private fields, so
    // nothing structural assigns one to the other and the cast is this file's own statement that the substitution is deliberate.
    webhookListener: (): HttpListener => {

      listenerRequests++;

      return listener as unknown as HttpListener;
    },
    webhookPort: 10120
  });

  /* The logger the controller composes for the library, captured off the connect call rather than reached for through the controller's private field. The library
   * receives it exactly this way, so an arm calling it is exercising the same object the library writes through.
   */
  let clientLog: AccessLogging | undefined;

  const connect: AccessControllerConnect = async (connectOptions: ConnectOptions): Promise<AccessClient> => {

    clientLog = connectOptions.log;

    return client;
  };

  const controller = new AccessController(platform, { address: "1.2.3.4", tokens: { access: "t" } }, connect);

  return {

    calls,
    get clientLog(): AccessLogging {

      if(clientLog === undefined) {

        throw new Error("The client logger is established by the connect call, so an arm must log in before reading it.");
      }

      return clientLog;
    },
    clock,
    controller,
    deliveries,
    get lines(): readonly string[] {

      return labeledLines(log.entries);
    },
    listener,
    get listenerRequests(): number {

      return listenerRequests;
    },
    run: async (): Promise<void> => {

      await controller.login();

      // Deliveries reach the accessories through the bridge, so listening on it is how an arm sees what the route admitted.
      controller.events.on(ACCESS_WEBHOOK_EVENT_PREFIX + ACCESS_WEBHOOK_EVENTS.doorUnlock, (delivery: unknown) => void deliveries.push(delivery));

      await settle(DISPATCH_SETTLE_TURNS);
    },
    shutdown
  };
}

test("with webhooks off, a controller lists its endpoints once, clears its own, and binds nothing", async (t) => {

  const harness = makeWebhookController({ enabled: false, endpoints: [endpointRecord({ id: "stale" })] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  /* Turning the option off cleans the controller rather than leaving it delivering to a port nothing listens on. The listing is the one new act a default
   * configuration performs, and it happens after the observers rather than on the startup path.
   */
  assert.deepEqual(harness.calls, [ "fetch", "delete:stale" ]);
  assert.equal(harness.listenerRequests, 0, "a plugin with webhooks off must never construct a listener");
  assert.equal(harness.listener.routes.size, 0);
});

test("with webhooks on but no published API to register through, a controller says so and binds nothing", async (t) => {

  const harness = makeWebhookController({ official: false });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  assert.ok(harness.lines.some(line => line.startsWith("warn: ") && line.includes("Webhooks require an API token that this controller accepts, with permission to view " +
    "doors and to view and edit webhooks.")), "the reason must be named, and warned rather than mentioned in passing");
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.listenerRequests, 0);
});

test("a controller with nothing registered mints a registration and routes it, in that order", async (t) => {

  const harness = makeWebhookController();

  t.after(() => harness.shutdown.abort());

  await harness.run();

  /* The route is registered only after the endpoint is in hand, which is what closes the window in which a delivery could arrive at a route with no secret to
   * verify it against.
   */
  assert.deepEqual(harness.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH ]);
  assert.ok(harness.lines.some(line => line.includes("Registered for Access webhook deliveries at " + WEBHOOK_URL + ".")), "the registration must be reported");
});

test("a registration describing something else is rewritten in place rather than duplicated", async (t) => {

  // The same path on a different host, which is what a moved Homebridge host leaves behind at the controller.
  const harness = makeWebhookController({ endpoints: [endpointRecord({ endpoint: "http://10.9.9.9:10120" + WEBHOOK_PATH, id: "moved" })] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  assert.deepEqual(harness.calls, [ "fetch", "update:moved", "route:" + WEBHOOK_PATH ]);
});

test("a registration that already says what we want is taken as it stands", async (t) => {

  const harness = makeWebhookController({ endpoints: [endpointRecord({ id: "existing" })] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  // Nothing is minted and nothing is rewritten, which is what keeps the secret the controller already holds and makes a restart cost it nothing.
  assert.deepEqual(harness.calls, [ "fetch", "route:" + WEBHOOK_PATH ]);
});

test("registrations that piled up at one path are cleared, and the one being reused is not", async (t) => {

  const harness = makeWebhookController({ endpoints: [ endpointRecord({ id: "keep" }), endpointRecord({ endpoint: "http://10.9.9.9:10120" + WEBHOOK_PATH,
    id: "leftover" }) ] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  // Exactly one deletion, and it names the second record. An implementation sweeping every match at the path would delete the one it is about to reuse.
  assert.deepEqual(harness.calls, [ "fetch", "delete:leftover", "route:" + WEBHOOK_PATH ]);
});

// The registration a controller configured at 9.9.9.9 held at this install's own authority, before the user re-addressed it to the 1.2.3.4 under test.
const ABANDONED_PATH = "/unifi-access/9.9.9.9";
const ABANDONED_NAME = "Homebridge UniFi Access (9.9.9.9)";

function abandonedRecord(): AccessOfficialWebhookEndpoint {

  return endpointRecord({ endpoint: "http://10.0.0.7:10120" + ABANDONED_PATH, id: "abandoned", name: ABANDONED_NAME });
}

test("a registration this plugin holds at an address no configured controller answers for is removed once the route is live", async (t) => {

  const harness = makeWebhookController({ endpoints: [abandonedRecord()] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  /* The sweep reads the listing this attempt already took, so reconciling still costs one read, and it runs last - after the route is live - so a refusal can
   * never cost the user the registration this attempt just made.
   */
  assert.deepEqual(harness.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH, "delete:abandoned" ]);
  assert.ok(harness.lines.some(line => line.includes("Removed a leftover webhook registration: " + ABANDONED_NAME +
    ". It points at an address this plugin is no longer configured for.")), "the removal must name the registration it removed");
});

/* A leftover registration named for an address that carried credentials, at the path that address claimed. The name is the controller's copy of whatever registered
 * the record, so the password in it is what a removal line would print were the name quoted as the controller holds it.
 */
const CREDENTIALED_ADDRESS = "admin:hunter2@9.9.9.9";

function credentialedRecord(): AccessOfficialWebhookEndpoint {

  return endpointRecord({ endpoint: "http://10.0.0.7:10120/unifi-access/" + encodeURIComponent(CREDENTIALED_ADDRESS), id: "credentialed",
    name: "Homebridge UniFi Access (" + CREDENTIALED_ADDRESS + ")" });
}

test("a leftover registration whose name carries credentials is removed under that name masked through its last @", async (t) => {

  const harness = makeWebhookController({ endpoints: [credentialedRecord()] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  assert.deepEqual(harness.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH, "delete:credentialed" ]);
  assert.ok(harness.lines.some(line => line.startsWith("info: ") && line.includes("Removed a leftover webhook registration: ***@9.9.9.9). It points at an " +
    "address this plugin is no longer configured for.")), "the removal names the registration as unifi-access masks it, which cuts through the last @");
  assert.ok(!harness.lines.some(line => line.includes("hunter2")), "and the password reaches no line");
});

test("a refused removal of a leftover registration whose name carries credentials says so at debug under the masked name", async (t) => {

  // Debug is turned on because the line this arm is about is a debug line, which arrives on the warn channel the harness captures.
  const harness = makeWebhookController({ endpoints: [credentialedRecord()],
    failures: { delete: new AccessApiError("The controller refused the request.", { code: "CODE_OPERATION_FORBIDDEN" }) }, options: ["Enable.Log.Debug"] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  assert.deepEqual(harness.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH, "delete:credentialed" ]);
  assert.ok(harness.lines.some(line => line.includes("Unable to remove the webhook registration ***@9.9.9.9): ")), "the refusal names the registration masked");
  assert.ok(!harness.lines.some(line => line.includes("hunter2")), "and the password reaches no line at any level");
});

test("a registration at a sibling controller's own path is left where it is", async (t) => {

  const harness = makeWebhookController({ controllers: [ { address: "1.2.3.4" }, { address: "5.6.7.8" } ],
    endpoints: [endpointRecord({ endpoint: "http://10.0.0.7:10120/unifi-access/5.6.7.8", id: "sibling", name: "Homebridge UniFi Access (5.6.7.8)" })] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  // A path another configured controller answers for is that controller's own, and a sweep that reached it would have one controller deleting its sibling's work.
  assert.deepEqual(harness.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH ]);
});

test("the sweep reads the platform's list, so a repeated spelling's registration is removed and an entry that is not an object costs nothing", async (t) => {

  /* The configuration lists this controller twice, the second time padded with space, beside an entry a hand edit left as null. The platform reads the padded
   * spelling as the same controller and skips it, and passes over the null, so the list it acts on holds one entry, and that list is what the sweep reads: the
   * path only the skipped spelling would claim is claimed by nothing, and nothing in the list is read as an address that is not there.
   */
  const api = makeTestApi();
  const log = silentLog();
  const platform = new AccessPlatform(log as unknown as Logging, { controllers: [ null, { address: "1.2.3.4", tokens: { access: "t" } },
    { address: " 1.2.3.4 ", tokens: { access: "t" } } ] as unknown as AccessControllerOptions[], platform: "UniFi Access" }, api as unknown as API);

  t.after(() => void api.emit(APIEvent.SHUTDOWN));

  const padded = "/unifi-access/" + encodeURIComponent(" 1.2.3.4 ");
  const harness = makeWebhookController({ controllers: platform.config.controllers,
    endpoints: [endpointRecord({ endpoint: "http://10.0.0.7:10120" + padded, id: "padded", name: "Homebridge UniFi Access ( 1.2.3.4 )" })] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  assert.deepEqual(platform.config.controllers.map((entry) => entry.address), ["1.2.3.4"], "the platform acts on the first entry at the address alone");
  assert.deepEqual(harness.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH, "delete:padded" ], "and the repeated spelling's registration is an orphan");
});

test("a controller that refuses the sweep keeps the webhooks it just configured", async (t) => {

  const harness = makeWebhookController({ endpoints: [abandonedRecord()],
    failures: { delete: new AccessApiError("The controller refused the request.", { code: "CODE_OPERATION_FORBIDDEN" }) } });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  /* The refusal costs the orphan and nothing else: the route is live, the registration is reported, and the deletion says why at debug alone - a controller that
   * will not clean up after a re-addressing is not something to put an error in front of the user about.
   */
  assert.deepEqual(harness.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH, "delete:abandoned" ]);
  assert.ok(harness.listener.routes.has(WEBHOOK_PATH), "the route must survive a sweep the controller refused");
  assert.ok(harness.lines.some(line => line.includes("Registered for Access webhook deliveries at " + WEBHOOK_URL + ".")), "the registration must still be reported");
  assert.ok(!harness.lines.some(line => line.startsWith("error: ") || line.startsWith("warn: ")), "a refused sweep must not raise its voice");
});

test("a controller refused its route removes the registration its own attempt created", async (t) => {

  // The path is already routed when this controller asks for it, which is the refusal this arm stands for.
  const harness = makeWebhookController({ duplicatePath: true });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  assert.deepEqual(harness.calls, [ "fetch", "create", "delete:minted" ]);
  assert.ok(harness.lines.some(line => line.startsWith("error: ") && line.includes("already routes")), "the refusing condition must be named");
  assert.ok(!harness.lines.some(line => line.includes("Registered for Access webhook deliveries")), "a controller that never routed must not claim it registered");
});

test("a controller that meets a listener whose lifetime already ended reports it and holds no registration", async (t) => {

  const harness = makeWebhookController({ listenerFailed: true });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  /* The plugin's own sentence carries the library's message, composed here rather than retyped, so a change to the library's wording reddens this arm instead
   * of a stale literal quietly agreeing with nothing.
   */
  assert.deepEqual(harness.calls, [ "fetch", "create", "delete:minted" ]);
  assert.ok(harness.lines.some(line => line.startsWith("error: ") && line.includes("Unable to receive Access webhook deliveries. " +
    new HbpuAbortError("failed").message)), "the refusing condition must be named");
  assert.ok(!harness.lines.some(line => line.includes("Registered for Access webhook deliveries")));
});

test("a host that does not resolve fails the registration and leaves nothing behind", async (t) => {

  const harness = makeWebhookController({ hostResolution: async (): Promise<string> => {

    throw new Error("getaddrinfo ENOTFOUND access.local");
  } });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  /* The probe reports a lookup it could not answer rather than handing back an address that means nothing, so the attempt stops before it asks the controller
   * for anything at all and no endpoint is ever composed against a host this plugin cannot be reached at.
   */
  assert.deepEqual(harness.calls, []);
  assert.ok(harness.lines.some(line => line.startsWith("error: ") && line.includes("Unable to determine the address the Access controller can reach this " +
    "plugin on: getaddrinfo ENOTFOUND access.local.")), "the failure must name what could not be resolved");
  assert.equal(harness.listener.routes.size, 0, "a controller that never learned its address must route nothing");
});

test("a shutdown landing while the address lookup is pending is the teardown it is rather than a failure to report", async (t) => {

  /* A lookup left pending, which is what one looks like while a resolver is not answering, and the arm below is what ends it. Debug is turned on because the
   * line this arm is about is a debug line: an orderly teardown is not something the user is told about at any louder level.
   */
  let refuse: (reason: unknown) => void = (): void => undefined;
  const harness = makeWebhookController({ hostResolution: async (): Promise<string> => new Promise<string>((_resolve, reject) => { refuse = reject; }),
    options: ["Enable.Log.Debug"] });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  /* The plugin's lifetime is what ends a lookup still in flight, because the platform hands its own signal to the library's probe and the probe rejects with that
   * signal's reason. Both halves of that happen here: the signal fires, and the wait it was handed to refuses exactly as the probe would.
   */
  harness.shutdown.abort();
  refuse(new HbpuAbortError("shutdown"));

  await settle(DISPATCH_SETTLE_TURNS);

  // An orderly teardown is not something to put an error in front of the user about, so the shutdown line stands in for the one the failure path would write.
  assert.ok(!harness.lines.some(line => line.includes("Unable to determine the address")), "an orderly teardown must not read as a host that could not be reached");
  assert.ok(harness.lines.some(line => line.includes("The webhook configuration ended with a shutdown in progress: shutdown.")), "the teardown must say so at debug");
  assert.equal(harness.listener.routes.size, 0, "and nothing may be routed against a controller that is going away");
});

test("a shutdown arriving mid-configuration removes the registration the attempt had just minted", async (t) => {

  /* The plugin goes away in the window between minting a registration and routing it. Nothing would ever retire that record, so the attempt undoes its own rather
   * than leaving the controller delivering to a plugin that is not there.
   */
  let interrupt: () => void = (): void => undefined;
  const harness = makeWebhookController({ onCreate: (): void => interrupt() });

  interrupt = (): void => harness.shutdown.abort();

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  assert.ok(harness.calls.includes("delete:minted"), "a registration minted into a shutdown must be undone");
  assert.equal(harness.listener.routes.size, 0, "and nothing may be routed against a controller that is going away");
});

test("a token that cannot manage endpoints is told what to grant, whichever way the controller refuses", async (t) => {

  const refused = async (failure: Error): Promise<readonly string[]> => {

    const harness = makeWebhookController({ failures: { fetch: failure } });

    t.after(() => harness.shutdown.abort());

    await harness.run();

    return harness.lines;
  };

  const permissions = await refused(new AccessAuthorizationError("The account lacks the privileges this operation requires on the UniFi Access controller."));
  const envelope = await refused(new AccessApiError("The controller refused the request.", { code: "CODE_OPERATION_FORBIDDEN" }));

  // Both refusal classes reach the same remediation, because both mean the same thing to the person who has to act on it.
  for(const lines of [ permissions, envelope ]) {

    assert.ok(lines.some(line => line.startsWith("warn: ") && line.includes("The API token cannot manage webhook endpoints") && line.includes(WEBHOOK_URL)),
      "the remediation must name the URL to register by hand");
  }
});

// The permissions warn exactly as the controller composes it, so an arm about the rendered failure reads the whole sentence rather than a fragment of it.
const permissionsWarn = (name: string, rendered: string): string => "warn: " + name + ": The API token cannot manage webhook endpoints (" + rendered +
  "). Grant it permission to view and edit webhooks, or register " + WEBHOOK_URL + " with the ufa command line tool and the plugin will use it.";

test("a webhook refusal carries the controller's own diagnostic, says nothing twice, and reads as one sentence without one", async (t) => {

  const refused = async (failure: Error): Promise<WebhookHarness> => {

    const harness = makeWebhookController({ failures: { fetch: failure } });

    t.after(() => harness.shutdown.abort());

    await harness.run();

    return harness;
  };

  const message = "The controller refused the request.";
  const bare = await refused(new AccessApiError(message, { code: "CODE_OPERATION_FORBIDDEN" }));
  const diagnosed = await refused(new AccessApiError(message, { code: "CODE_OPERATION_FORBIDDEN", detail: "the token lacks the webhook scope" }));
  const repeated = await refused(new AccessApiError(message, { code: "CODE_OPERATION_FORBIDDEN", detail: message }));

  // The diagnostic is what names the permission that is missing, so it follows the message it explains rather than staying in a place only debug would show it.
  assert.ok(diagnosed.lines.includes(permissionsWarn(diagnosed.controller.name, "The controller refused the request: the token lacks the webhook scope")),
    "the diagnostic must follow the message it explains");

  // A controller that answers with its message repeated as its diagnostic has said one thing, and the user reads it once.
  assert.ok(repeated.lines.includes(permissionsWarn(repeated.controller.name, "The controller refused the request")),
    "a diagnostic the message already carries must not be printed a second time");

  // With nothing to add, the rendering is the message alone, without the terminal period that would otherwise close the sentence early.
  assert.ok(bare.lines.includes(permissionsWarn(bare.controller.name, "The controller refused the request")),
    "a refusal carrying no diagnostic must read as its message alone");
});

test("a refusal on any ground but privilege reads as a configuration failure rather than a permissions remedy", async (t) => {

  const harness = makeWebhookController({ failures: { fetch: new AccessApiError("The controller refused the request.",
    { code: "CODE_PARAMS_INVALID", detail: "the endpoint URL is malformed" }) } });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  /* The result code is what separates them: a forbidden refusal names a permission the user can grant, and every other code names a failure the remediation would
   * only mislead them about. Each arm renders through the one renderer, so the diagnostic reads the same whichever reports it.
   */
  assert.ok(harness.lines.includes("error: " + harness.controller.name + ": Unable to configure Access webhook deliveries: The controller refused the request: " +
    "the endpoint URL is malformed."), "the generic arm must report it with its diagnostic");
  assert.ok(!harness.lines.some(line => line.includes("The API token cannot manage webhook endpoints")), "and no permissions remedy may be offered for it");
});

test("turning a controller off in HomeKit retires the registration the option left behind", async (t) => {

  // The controller's own scope disables it, which is the gate that runs after connect rather than the global one before it.
  const harness = makeWebhookController({ endpoints: [endpointRecord({ id: "stale" })], options: ["Disable.Device." + serialForm(CONTROLLER_MAC)] });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  // The retirement runs while the client is still alive, because deleting a registration is an official call like any other.
  assert.deepEqual(harness.calls, [ "fetch", "delete:stale", "dispose" ]);
});

test("teardown retires the registration before the client goes away, and does nothing when none was held", async (t) => {

  const holding = makeWebhookController();

  t.after(() => holding.shutdown.abort());

  await holding.run();

  assert.deepEqual(holding.calls, [ "fetch", "create", "route:" + WEBHOOK_PATH ]);

  holding.shutdown.abort();
  await settle(DISPATCH_SETTLE_TURNS);

  // The delete needs the client alive, so it must precede the disposal rather than race it.
  assert.deepEqual(holding.calls.slice(3), [ "fetch", "delete:minted", "dispose" ]);

  const empty = makeWebhookController({ enabled: false });

  t.after(() => empty.shutdown.abort());

  await empty.run();
  empty.shutdown.abort();
  await settle(DISPATCH_SETTLE_TURNS);

  // A controller holding no registration owes teardown nothing beyond disposing its client.
  assert.deepEqual(empty.calls, [ "fetch", "dispose" ]);
});

test("a signed body that is not JSON answers 401, and its debug line says so without carrying any of the body", async (t) => {

  const harness = makeWebhookController({ options: ["Enable.Log.Debug"] });

  t.after(() => harness.shutdown.abort());

  await harness.run();

  const body = "secret-body";

  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body),
    headers: { signature: signWebhookDelivery({ body, secret: "minted-secret", timestamp: Math.floor(harness.clock.now() / 1000) }) } }).status, 401);
  assert.deepEqual(harness.lines.filter((line) => line.includes(body)), [], "no line at any level carries the body");
  assert.ok(harness.lines.some((line) => line.includes("A webhook delivery's body is not valid JSON.")), "and the debug line names what failed");
});

test("the route admits a genuine delivery once and refuses everything else about it", async (t) => {

  const harness = makeWebhookController();

  t.after(() => harness.shutdown.abort());

  await harness.run();

  assert.ok(harness.listener.routes.has(WEBHOOK_PATH), "the controller should have routed its own path");

  const body = JSON.stringify({ data: { actor: null, device: null, location: { id: "door1", name: "Front Door" }, object: {} },
    event: ACCESS_WEBHOOK_EVENTS.doorUnlock, event_object_id: "delivery1" });
  /* The moment a delivery is stamped with, read from the same clock the controller judges its age against and re-read after each advance below. A header composed
   * from the wall clock would be judged against virtual time and come out arbitrarily old.
   */
  const now = (): number => Math.floor(harness.clock.now() / 1000);

  // Nothing to verify against.
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: {} }).status, 401);

  /* A well-formed header that fails the code is a secret mismatch or a forgery, and the first is worth one breadcrumb per registration. A second failure must not
   * add a second line, or a forger could fill the log at will.
   */
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body),
    headers: { signature: signWebhookDelivery({ body, secret: "the-wrong-secret", timestamp: now() }) } }).status, 401);
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body),
    headers: { signature: signWebhookDelivery({ body, secret: "the-wrong-secret", timestamp: now() }) } }).status, 401);
  assert.equal(harness.lines.filter(line => line.includes("failed signature verification")).length, 1, "the breadcrumb is once per registration");

  /* A `signature` header a sender wrote twice, in the comma-joined form Node hands a consumer for an ordinary repeated header rather than the array a test could
   * compose by hand. It reaches verification as the one string it arrived as, and the property that has to hold is that repeating a header never makes a code
   * valid over this body: the first carries no valid code at all, and the second appends a forgery after an authentic value, which is the pair the parse reads.
   */
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: { signature: "t=1,v1=aa, t=2,v1=bb" } }).status, 401);
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: { signature:
    signWebhookDelivery({ body, secret: "minted-secret", timestamp: now() }) + ", " + signWebhookDelivery({ body, secret: "the-wrong-secret", timestamp: now() })
  } }).status, 401);

  /* Authentic, and fresh when it was signed - but the host's own clock moves past the window before it arrives, which is the age the check is about. Moving time
   * rather than backdating the header is what proves the judgment reads this clock at all.
   */
  const dated = signWebhookDelivery({ body, secret: "minted-secret", timestamp: now() });

  harness.clock.advance(ACCESS_WEBHOOK_FRESHNESS_WINDOW_MS + 1000);

  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: { signature: dated } }).status, 401);

  // Authentic and fresh, but not JSON at all.
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from("not json"),
    headers: { signature: signWebhookDelivery({ body: "not json", secret: "minted-secret", timestamp: now() }) } }).status, 401);

  const genuine = signWebhookDelivery({ body, secret: "minted-secret", timestamp: now() });

  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: { signature: genuine } }).status, 200);
  assert.equal(harness.deliveries.length, 1, "an admitted delivery reaches the accessories");

  // The same delivery again inside the window is a replay, and the ledger refuses it.
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: { signature: genuine } }).status, 401);
  assert.equal(harness.deliveries.length, 1);
});

test("a forged delivery after a genuine one does not warn again", async (t) => {

  const harness = makeWebhookController();

  t.after(() => harness.shutdown.abort());

  await harness.run();

  const body = JSON.stringify({ data: { actor: null, device: null, location: { id: "door1", name: "Front Door" }, object: {} },
    event: ACCESS_WEBHOOK_EVENTS.doorUnlock, event_object_id: "delivery1" });
  const signed = (secret: string): string => signWebhookDelivery({ body, secret, timestamp: Math.floor(harness.clock.now() / 1000) });
  const forge = (): number => harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: { signature: signed("the-wrong-secret") } }).status;

  assert.equal(forge(), 401);
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body), headers: { signature: signed("minted-secret") } }).status, 200);
  assert.equal(forge(), 401);
  assert.equal(harness.lines.filter(line => line.includes("failed signature verification")).length, 1, "a genuine delivery between them resets nothing");
});

test("a request the route does not claim is answered before the controller ever judges it", async (t) => {

  const harness = makeWebhookController();

  t.after(() => harness.shutdown.abort());

  await harness.run();

  const body = JSON.stringify({ data: { actor: null, device: null, location: { id: "door1", name: "Front Door" }, object: {} },
    event: ACCESS_WEBHOOK_EVENTS.doorUnlock, event_object_id: "unclaimed1" });
  const request = { body: Buffer.from(body),
    headers: { signature: signWebhookDelivery({ body, secret: "minted-secret", timestamp: Math.floor(harness.clock.now() / 1000) }) } };

  /* Both answers are the listener's, and neither costs the controller a verdict: a path this controller never claimed is nobody's, and the route accepts POST
   * alone because that is how a delivery arrives. An authentic body is used for both, so what makes each one refuse is the addressing and not the payload.
   */
  assert.equal(harness.listener.deliver("/unifi-access/9.9.9.9", request).status, 404);
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, request, "GET").status, 405);
  assert.equal(harness.deliveries.length, 0, "neither may reach the accessories");
});

test("an authentic delivery this plugin does not model is answered without being emitted", async (t) => {

  const harness = makeWebhookController();

  t.after(() => harness.shutdown.abort());

  await harness.run();

  const body = JSON.stringify({ event: "something.the.plugin.never.modeled", event_object_id: "other1" });

  /* The controller is told the delivery was taken, so it stops retrying something this plugin is simply not interested in - and nothing is emitted, because there
   * is nothing here that could read it.
   */
  assert.equal(harness.listener.deliver(WEBHOOK_PATH, { body: Buffer.from(body),
    headers: { signature: signWebhookDelivery({ body, secret: "minted-secret", timestamp: Math.floor(harness.clock.now() / 1000) }) } }).status, 200);
  assert.equal(harness.deliveries.length, 0);
});

// A configuration naming no broker resolves to MQTT off, so the factory is never asked and nothing stands for the devices to publish through.
test("a controller logged in with no broker asks its platform's factory for nothing and holds no client", async (t) => {

  const harness = makeController();

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  assert.deepEqual(harness.mqttCalls, [], "the factory was never asked");
  assert.equal(harness.controller.mqtt, null, "and the controller holds no client");
});

// The client prefixes every topic, writes on the log it is handed and ends with the signal it is handed, so the factory is handed each of the controller's own.
test("a controller logged in with a broker builds one client through its platform's factory, on its own log and signal", async (t) => {

  const harness = makeController({ mqtt: {} });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const { config, init } = expectAt(harness.mqttCalls, 0, "the controller's MQTT client");

  assert.equal(harness.mqttCalls.length, 1, "login builds one client");
  assert.deepEqual(config, { brokerUrl: "mqtt://127.0.0.1:1", log: harness.controller.log, topicPrefix: ACCESS_MQTT_TOPIC },
    "the resolved settings, with the controller's own log");
  assert.equal(init?.signal, harness.controller.signal, "on the controller's own signal");
  assert.equal(harness.controller.mqtt, harness.mqtt(), "and the controller holds the client the factory answered");
});

test("the publish chokepoint forwards the caller's own per-publish options to the client", async (t) => {

  const harness = makeController({ mqtt: {}, options: ["Enable.Log.Debug"] });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const mqtt = harness.mqtt();

  harness.controller.mqttPublish("AABBCCDDEEFF/lock", "true");
  harness.controller.mqttPublish("AABBCCDDEEFF/lock", "false", { signal: AbortSignal.abort() });

  await settle(DISPATCH_SETTLE_TURNS);

  // A publish with no options lands; one carrying an already-aborted signal is refused on that signal, which proves the options reached the client.
  assert.deepEqual(mqtt.published, [{ payload: "true", retain: false, topic: "AABBCCDDEEFF/lock" }]);

  // The client logs on the controller's own log, so its refusal is a debug line under the controller's prefix, on the channel Log.Debug sends debug lines to.
  assert.deepEqual(harness.warnings, ["Test Controller: MQTT publish aborted: AABBCCDDEEFF/lock."]);
});

/* The library's connection-lost sentence, split at the period a composed reason attaches in place of. Both halves are spelled out rather than derived from one
 * another, so an arm reads the text the user would rather than recomputing the composition it is checking.
 */
const LOST_OPENING = "The UniFi Access controller appears unreachable; the connection is lost and recovery is polling";
const LOST_SENTENCE = LOST_OPENING + ".";

// A controller taken far enough to have handed the library its logger, which is the object these arms write through.
const loggedIn = async (options: string[] = []): Promise<WebhookHarness> => {

  const harness = makeWebhookController({ options });

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  return harness;
};

test("a library line whose context carries a reason reaches the user with it, at every level the router serves", async (t) => {

  const harness = await loggedIn();

  t.after(() => harness.shutdown.abort());

  const context = { reason: "fetch failed: connect ECONNREFUSED 1.2.3.4:443" };
  const composed = harness.controller.name + ": " + LOST_OPENING + ": fetch failed: connect ECONNREFUSED 1.2.3.4:443.";

  harness.clientLog.error(LOST_SENTENCE, context);
  harness.clientLog.info(LOST_SENTENCE, context);
  harness.clientLog.warn(LOST_SENTENCE, context);

  // Colons inside a reason are text the library already composed, so they reach the user untouched rather than being read as structure.
  assert.ok(harness.lines.includes("error: " + composed), "the error level must carry the reason while the controller still reports errors");
  assert.ok(harness.lines.includes("info: " + composed), "as must the info level");
  assert.ok(harness.lines.includes("warn: " + composed), "as must the warn level, which is where the loss is announced");

  // Teardown is the one state that closes the error channel, and it closes a composed line exactly as it closes any other.
  harness.shutdown.abort();

  const settled = harness.lines.length;

  harness.clientLog.error(LOST_SENTENCE, context);

  assert.equal(harness.lines.length, settled, "a controller going away must not report an error its own teardown caused");
});

test("a library line with nothing a user could read arrives as its sentence alone", async (t) => {

  const harness = await loggedIn();

  t.after(() => harness.shutdown.abort());

  const before = harness.lines.length;

  harness.clientLog.warn(LOST_SENTENCE);
  harness.clientLog.warn(LOST_SENTENCE, { reason: "" });
  harness.clientLog.warn(LOST_SENTENCE, { reason: new Error("the socket closed") });
  harness.clientLog.warn(LOST_SENTENCE, { attempts: 3 });

  /* A context is debug material unless it holds words: an empty reason has nothing to say, and one carrying an object would reach the user as a type name rather
   * than a sentence. Each of these arrives as the library's own sentence and nothing more.
   */
  const alone = "warn: " + harness.controller.name + ": " + LOST_SENTENCE;

  assert.deepEqual(harness.lines.slice(before).filter(line => line.includes("recovery is polling")), [ alone, alone, alone, alone ],
    "a line with no readable reason must arrive exactly as the library wrote it");
});

test("the composed line ends in one period and finds a reason wherever the library attached it", async (t) => {

  const harness = await loggedIn();

  t.after(() => harness.shutdown.abort());

  const prefix = harness.controller.name + ": ";
  const before = harness.lines.length;

  // A sentence the library sent without a terminal period of its own, which must end with exactly one rather than none.
  harness.clientLog.warn("The controller stopped answering", { reason: "the request timed out" });

  // A context sitting behind a parameter carrying no reason at all, which is what a line with details of its own looks like.
  harness.clientLog.warn(LOST_SENTENCE, { attempts: 3 }, { reason: "the request timed out" });

  assert.deepEqual(harness.lines.slice(before).filter(line => line.includes("the request timed out")),
    [ "warn: " + prefix + "The controller stopped answering: the request timed out.", "warn: " + prefix + LOST_OPENING + ": the request timed out." ],
    "the sentence must end in one period whichever parameter carried the reason");
});

test("the debug echo carries the library's own sentence and its whole context, and only where debug is on", async (t) => {

  const loud = await loggedIn(["Enable.Log.Debug"]);
  const quiet = await loggedIn();

  t.after(() => loud.shutdown.abort());
  t.after(() => quiet.shutdown.abort());

  const context = { reason: "the request timed out" };
  const loudBefore = loud.lines.length;
  const quietBefore = quiet.lines.length;

  loud.clientLog.warn(LOST_SENTENCE, context);
  quiet.clientLog.warn(LOST_SENTENCE, context);

  const written = loud.lines.slice(loudBefore).filter(line => line.includes("recovery is polling"));
  const [ userLine, echo ] = written;

  /* The echo is the forensic record, so it carries the sentence as the library sent it with the context the user's line left out. It lands on the warn channel
   * because that is where the gated logger emits debug, and the platform double records no debug level of its own.
   */
  assert.equal(written.length, 2, "debug logging must add the echo beside the user's line");
  assert.equal(userLine, "warn: " + loud.controller.name + ": " + LOST_OPENING + ": the request timed out.", "the user's line is the composed one");
  assert.ok(echo?.startsWith("warn: " + loud.controller.name + ": " + LOST_SENTENCE), "the echo must open with the sentence the library wrote");
  assert.ok(echo?.includes("reason"), "and must carry the context the composed line left out");

  assert.deepEqual(quiet.lines.slice(quietBefore).filter(line => line.includes("recovery is polling")),
    ["warn: " + quiet.controller.name + ": " + LOST_OPENING + ": the request timed out."], "with debug off the user's line is the whole of it");
});

// The topic the plugin's own statement goes on, and those of the controller and the hub the rows below stand up.
const PLUGIN_TOPIC = "availability";
const CONTROLLER_TOPIC = "112233445566/availability";
const HUB_TOPIC = "AABBCCDDEE01/availability";

// The user's setting that retires a departing accessory at once rather than after the delay.
const DELAY_OFF = "Disable.Controller.DelayDeviceRemoval";

// One retained statement, as the client double records it.
function stated(topic: string, payload: "offline" | "online"): TestMqttPublish {

  return { payload, retain: true, topic };
}

// The accessory a previous run left for the hub the rows below name, carrying the identity an orphan's statement goes out under.
function restoredHub(): AccessAccessory {

  return accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, id: "AABBCCDDEE01", mac: "AABBCCDDEE01" }, "Restored Hub");
}

/* A real controller naming the refused local broker, over a hub whose record reads every flag available, or over no record at all for an arm about an accessory no
 * device answers for. Its login builds its MQTT client through the platform's factory, which answers a recording double reading connected unless the arm asks for
 * none, so its login has no session edge to cross and an arm drives each session itself. login() answers the double the factory built, so a login that built none
 * fails where the arm logs in.
 *
 * @param options - What the arm varies: whether the double holds a broker session, the connection it moves, the controller document, the user's settings, and
 *                  whether the hub's record stands.
 *
 * @returns The controller's harness, its login, its store, and the way to read and to establish a session.
 */
function availabilityController(options: { connected?: boolean; connection?: unknown; controllerInfo?: { host: { mac: string } } | null; options?: string[];
  recordless?: boolean; } = {}): { harness: ControllerHarness; login: () => Promise<TestMqttClient>; newSession: () => void; statements: () => TestMqttPublish[];
  store: ReturnType<typeof createStateStore>; } {

  const record = hubRecord({ alias: "", is_adopted: true, is_connected: true, is_online: true, name: "Plain Hub", unique_id: "plain" });
  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: (options.controllerInfo === null) ? null : LONG_UP_CONTROLLER,
    topology: doorTopology(options.recordless ? [] : [record]) });

  const harness = makeController({ connection: options.connection,
    controllerInfo: (options.controllerInfo === undefined) ? { host: { mac: CONTROLLER_MAC } } : options.controllerInfo,
    handles: new Map([[ "plain", deviceHandle(record) ]]), mqtt: { connected: options.connected }, options: options.options, store });

  return {

    harness,
    login: async (): Promise<TestMqttClient> => {

      await harness.controller.login();

      return harness.mqtt();
    },
    newSession: (): void => {

      const double = harness.mqtt();

      double.connected = false;
      double.connected = true;
    },
    // Every availability statement since the last reading, in the order the client took them, so each arm reads only what its own step caused.
    statements: (): TestMqttPublish[] => harness.mqtt().published.splice(0).filter(({ topic }) => topic.endsWith(PLUGIN_TOPIC)),
    store
  };
}

test("a session states the plugin's availability, the controller's, then the device's, and a moved verdict states the controller's then the device's", async (t) => {

  const { connection, drive } = connectionDouble();
  const { harness, login, newSession, statements } = availabilityController({ connection });

  t.after(() => harness.shutdown.abort());

  const mqtt = await login();

  assert.deepEqual(statements(), [stated(HUB_TOPIC, "online")], "an adoption states the device's own, and the login crossed no session to state the other");

  newSession();

  assert.deepEqual(statements(), [ stated(PLUGIN_TOPIC, "online"), stated(CONTROLLER_TOPIC, "online"), stated(HUB_TOPIC, "online") ],
    "each session opens on the plugin's statement, then the controller's, ahead of every device's");

  mqtt.published.length = 0;
  connection.isHealthy = false;
  await drive("healthy", "degraded");
  await drive("degraded", "throttled");

  assert.deepEqual(mqtt.published, [], "a blip moves no verdict, so it publishes nothing at all");

  connection.isLost = true;
  await drive("degraded", "lost");

  assert.deepEqual(statements(), [ stated(CONTROLLER_TOPIC, "offline"), stated(HUB_TOPIC, "offline") ], "a loss states the controller, then the device");

  await drive("lost", "reconnecting");

  assert.deepEqual(statements(), [], "and reconnecting repeats nothing while the loss holds");

  connection.isLost = false;
  connection.isHealthy = true;
  await drive("reconnecting", "healthy");

  assert.deepEqual(statements(), [ stated(CONTROLLER_TOPIC, "online"), stated(HUB_TOPIC, "online") ], "a recovery states each online");

  await mqtt.end();

  assert.deepEqual(statements(), [ stated(CONTROLLER_TOPIC, "offline"), stated(HUB_TOPIC, "offline") ], "and a clean end states each offline, once");
});

test("a clean end states its offline whatever was stated last, because the broker has to hold it", async (t) => {

  const monitor = connectionDouble();
  const { harness, login, statements } = availabilityController({ connection: monitor.connection });

  t.after(() => harness.shutdown.abort());

  const mqtt = await login();

  monitor.connection.isLost = true;
  await monitor.drive("degraded", "lost");
  statements();

  await mqtt.end();

  assert.deepEqual(statements(), [ stated(CONTROLLER_TOPIC, "offline"), stated(HUB_TOPIC, "offline") ], "offline already standing is stated again");
});

test("a controller reached with an API token alone states its availability under its address identity", async (t) => {

  const { harness, login, newSession, statements } = availabilityController({ controllerInfo: null });

  t.after(() => harness.shutdown.abort());

  await login();
  statements();
  newSession();

  assert.deepEqual(statements().map(({ topic }) => topic), [ PLUGIN_TOPIC, "1-2-3-4/availability", HUB_TOPIC ]);
});

// A disabled device publishes and subscribes nothing, the removal of its restored accessory included, and each road to that removal is a row of its own, so a defect on
// a later road is read rather than cut short by an earlier one.
for(const { label, recordless } of [ { label: "its adoption gate, its record standing", recordless: false },
  { label: "the orphan sweep's timer, its record gone", recordless: true } ]) {

  test("a disabled device's removal by " + label + " publishes and subscribes nothing", async (t) => {

    const { harness, login, newSession, statements } = availabilityController({ options: ["Disable.Device.AABBCCDDEE01"], recordless });

    t.after(() => harness.shutdown.abort());

    harness.restore(restoredHub());

    const mqtt = await login();

    harness.clock.advance(0);

    harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

    assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "the accessory is gone");
    assert.deepEqual(mqtt.published, [], "with nothing published");
    assert.deepEqual(mqtt.subscriptions, [], "and nothing subscribed");

    newSession();

    assert.deepEqual(statements().map(({ topic }) => topic), [ PLUGIN_TOPIC, CONTROLLER_TOPIC ], "and a later session says nothing of it");
  });
}

test("a device removed while running states one offline, and no later session repeats it", async (t) => {

  const { harness, login, newSession, statements, store } = availabilityController({ options: [DELAY_OFF] });

  t.after(() => harness.shutdown.abort());

  await login();
  statements();

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "the device is removed");
  assert.deepEqual(statements(), [stated(HUB_TOPIC, "offline")], "stating one offline");

  newSession();

  assert.deepEqual(statements().map(({ topic }) => topic), [ PLUGIN_TOPIC, CONTROLLER_TOPIC ], "and the next session says nothing of it");
});

test("an orphan's retirement states one retained offline, once its delay is served, and no later session repeats it", async (t) => {

  const { harness, login, newSession, statements } = availabilityController({ recordless: true });

  t.after(() => harness.shutdown.abort());

  harness.restore(restoredHub());

  await login();
  harness.clock.advance(0);

  assert.deepEqual(statements(), [], "serving the delay states nothing");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "the orphan is retired");
  assert.deepEqual(statements(), [stated(HUB_TOPIC, "offline")], "stating its one offline, retained");

  newSession();

  assert.deepEqual(statements().map(({ topic }) => topic), [ PLUGIN_TOPIC, CONTROLLER_TOPIC ], "and the next session says nothing of it");
});

test("an accessory recording no identity retires with a broker client and states nothing, because there is no topic to state it on", async (t) => {

  const { harness, login, statements } = availabilityController({ options: [DELAY_OFF], recordless: true });

  t.after(() => harness.shutdown.abort());

  harness.restore(accessory("AABBCCDDEE01", { controller: CONTROLLER_MAC, mac: "AABBCCDDEE01" }, "Restored Hub"));

  await login();
  harness.clock.advance(0);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "the accessory is retired at the gate's sweep");
  assert.deepEqual(statements(), [], "with nothing stated, because it records no identity to state it under");
});

test("an orphan retired with no broker session states nothing, then or on the next session, which is the ruled limit of a statement with no session", async (t) => {

  const { harness, login, statements } = availabilityController({ connected: false, options: [DELAY_OFF], recordless: true });

  t.after(() => harness.shutdown.abort());

  harness.restore(restoredHub());

  const mqtt = await login();

  harness.clock.advance(0);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "the orphan is retired at the gate's sweep");
  assert.deepEqual(mqtt.published, [], "with no session to take its statement");

  mqtt.connected = true;

  assert.deepEqual(statements().map(({ topic }) => topic), [ PLUGIN_TOPIC, CONTROLLER_TOPIC ], "and the session that follows says nothing of it");
});

// How many times this controller has said it is serving a removal's delay, which is the first thing a sweep that finds a departure does.
function delayLines(harness: ControllerHarness): number {

  return harness.logged.filter((line) => line.includes("Delaying device removal")).length;
}

/* A first connect over a host up past the window trusts it at once, and the sweep that push arms runs on the next timer turn rather than inside the login. The seed pass
 * configures what the first list names ahead of it, and only then does anything read the cache as an orphan.
 */
test("a first connect over a long-up controller is stable at once, and its sweep runs behind the login's own pass", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  t.after(() => harness.shutdown.abort());

  harness.restore(restoredHub());

  await harness.controller.login();

  assert.equal(harness.controller.removals.removalStable, true, "a host up as long as the window is trusted on its first connect");
  assert.equal(harness.clock.nextDeadline, harness.clock.monotonic(), "with its sweep armed at no delay");
  assert.equal(delayLines(harness), 0, "and the login's own pass arms no removal, so a seed keeping the sweep reddens here");

  harness.clock.advance(0);

  assert.equal(delayLines(harness), 1, "the sweep arms the orphan's removal");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "which leaves once the delay is served");
});

/* The reboot this gate exists for: a host two minutes up answers a first list that omits everything it has. The accessories are one of each departure a sweep tells
 * apart, and each is read a millisecond ahead of the window's remainder and at it, so a seed or a reconcile acting on the first list's word reddens the row ahead of the
 * sweep. The returning device lands before the sweep does, which is what proves the sweep re-derives each departure rather than keeping a list.
 */
test("a start during a controller's reboot holds what the first list omits until the window's remainder, then re-derives each departure", async (t) => {

  const store = createStateStore({});
  const returning = plainHubRecord();
  const uptimeSeconds = 120;

  store.applyRefreshDocuments({ controller: { host: { mac: CONTROLLER_MAC, uptime: uptimeSeconds } } as unknown as AccessControllerConfig,
    topology: doorTopology([]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles: new Map([[ "plain", deviceHandle(returning) ]]), store });

  t.after(() => harness.shutdown.abort());

  const back = restoredHub();
  const gone = accessory("AABBCCDDEE98", { controller: CONTROLLER_MAC, id: "AABBCCDDEE98", mac: "AABBCCDDEE98" });
  const earlier = accessory("aa:bb:cc:dd:ee:97", { controller: CONTROLLER_MAC, mac: "aa:bb:cc:dd:ee:97" });

  harness.restore(back, gone, earlier);

  await harness.controller.login();

  const remainder = ACCESS_REMOVAL_STABILITY_WINDOW - (uptimeSeconds * 1000);

  assert.equal(harness.clock.nextDeadline, harness.clock.monotonic() + remainder, "the sweep comes due when the window measured from the host's boot ends");
  assert.deepEqual(harness.unregistered, [], "nothing leaves on the first list's word, the accessory recording no identity included");
  assert.equal(delayLines(harness), 0, "and no delay starts on it");

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([returning]) });
  await settle(DISPATCH_SETTLE_TURNS);
  harness.clock.advance(remainder - 1);

  assert.deepEqual(harness.unregistered, [], "one millisecond short of the remainder, nothing has left");

  harness.clock.advance(1);

  assert.deepEqual(harness.unregistered, [accessoryUuid("aa:bb:cc:dd:ee:97")], "the sweep retires the accessory recording no identity at once");
  assert.equal(delayLines(harness), 1, "and arms the one departure its re-read still finds gone");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [ accessoryUuid("aa:bb:cc:dd:ee:97"), accessoryUuid("AABBCCDDEE98") ], "which leaves one delay later");
  assert.ok(harness.controller.configuredDevices.has(back.UUID), "and the device that came back is adopted");
});

// A client that read no controller document has no uptime to backdate from, so every start serves the whole window, where a host's uptime would have spared it.
test("a controller reached with an API token alone serves a full window at every start", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([]) });

  const harness = makeController({ controllerInfo: null, store });
  const orphan = accessory("AABBCCDDEE98", { controller: "1.2.3.4", id: "AABBCCDDEE98", mac: "AABBCCDDEE98" });

  t.after(() => harness.shutdown.abort());

  harness.restore(orphan);

  await harness.controller.login();

  assert.equal(harness.clock.nextDeadline, harness.clock.monotonic() + ACCESS_REMOVAL_STABILITY_WINDOW, "the sweep waits out the whole window");

  harness.clock.advance(ACCESS_REMOVAL_STABILITY_WINDOW - 1);

  assert.equal(delayLines(harness), 0, "one millisecond short of it, nothing has armed");

  harness.clock.advance(1);

  assert.equal(delayLines(harness), 1, "and the sweep arms the orphan's removal at it");

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [orphan.UUID], "which leaves one delay later");
});

/* A fault closes the gate whichever road the connection takes through it, and each road is a row of its own. The first holds isLost false the whole way, which is the
 * input that tells isHealthy from isLost: a good state reading isLost keeps the removal armed through a socket drop that a restart can answer. A real hub stands behind
 * every step, its restore included, so a hub read that assumes a record it no longer has reddens here rather than in the field.
 */
for(const { edges, isLost, label } of [

  { edges: [ { from: "healthy", to: "degraded" }, { from: "degraded", to: "reconnecting" } ], isLost: false, label: "a socket drop with no state loss" },
  { edges: [ { from: "healthy", to: "degraded" }, { from: "degraded", to: "lost" }, { from: "lost", to: "reconnecting" } ], isLost: true,
    label: "a refused sign-in mid-session" }
]) {

  test(label + " drops an armed removal, which returns through the sweep a full window after the recovery", async (t) => {

    const monitor = connectionDouble();
    const { harness, login, store } = availabilityController({ connection: monitor.connection });

    t.after(() => harness.shutdown.abort());

    await login();

    // The adopted hub's own save window shares the timeline, so it is spent first and the removal timers below are what is left on it.
    harness.clock.advance(ACCESSORY_SAVE_WINDOW_MS);

    store.applyRefreshDocuments({ controller: null, topology: doorTopology([]) });
    await settle(DISPATCH_SETTLE_TURNS);

    assert.equal(delayLines(harness), 1, "the departure arms its removal while the controller is stable");
    assert.equal(harness.clock.nextDeadline, harness.clock.monotonic() + DEVICE_REMOVAL_DELAY_MS, "and the timer stands on the timeline");

    monitor.connection.isHealthy = false;
    monitor.connection.isLost = isLost;

    for(const { from, to } of edges) {

      // eslint-disable-next-line no-await-in-loop
      await monitor.drive(from, to);
    }

    assert.equal(harness.controller.removals.removalStable, false, "the fault closes the gate");
    assert.equal(harness.clock.nextDeadline, null, "and the reset dropped the removal rather than leaving it for its fire to refuse");

    harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

    assert.deepEqual(harness.unregistered, [], "so the outage removes nothing");

    monitor.connection.isHealthy = true;
    monitor.connection.isLost = false;
    await monitor.drive("reconnecting", "healthy");

    assert.equal(harness.clock.nextDeadline, harness.clock.monotonic() + ACCESS_REMOVAL_STABILITY_WINDOW,
      "the recovery counts from now, whatever the host's uptime says");

    harness.clock.advance(ACCESS_REMOVAL_STABILITY_WINDOW - 1);

    assert.equal(delayLines(harness), 1, "one millisecond short of the window, the gate is still closed");

    harness.clock.advance(1);

    assert.equal(delayLines(harness), 2, "and the sweep re-derives the departure at it, saying the delay again");

    harness.clock.advance(DEVICE_REMOVAL_DELAY_MS - 1);

    assert.deepEqual(harness.unregistered, [], "one millisecond short of the new delay, the accessory stays");

    harness.clock.advance(1);

    assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "and it leaves a window plus a delay after the recovery");
  });
}

// A recovery that exits to throttled has finished its stream work and still reads unhealthy, so nothing stamps until the throttle's own edge to healthy.
test("a recovery ending throttled starts its window only when the throttle ends", async (t) => {

  const monitor = connectionDouble();
  const { harness, login } = availabilityController({ connection: monitor.connection });

  t.after(() => harness.shutdown.abort());

  await login();
  harness.clock.advance(ACCESSORY_SAVE_WINDOW_MS);

  monitor.connection.isHealthy = false;
  await monitor.drive("healthy", "degraded");
  await monitor.drive("reconnecting", "throttled");

  assert.equal(harness.clock.nextDeadline, null, "a throttled connection is not healthy, so nothing is stamped");

  monitor.connection.isHealthy = true;
  await monitor.drive("throttled", "healthy");

  assert.equal(harness.clock.nextDeadline, harness.clock.monotonic() + ACCESS_REMOVAL_STABILITY_WINDOW, "and the edge to healthy starts the window");
});

// Adds are never gated, because a device a closed gate kept out of HomeKit would cost the user a device the controller plainly has.
test("a device added while the gate is closed is adopted at once", async (t) => {

  const monitor = connectionDouble();
  const { harness, login, store } = availabilityController({ connection: monitor.connection, recordless: true });
  const late = plainHubRecord();

  t.after(() => harness.shutdown.abort());

  await login();

  monitor.connection.isHealthy = false;
  await monitor.drive("healthy", "degraded");

  assert.equal(harness.controller.removals.removalStable, false, "the fault has closed the gate");

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([late]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.deepEqual(harness.registered, [accessoryUuid("AABBCCDDEE01")], "and the device is added regardless");
});

// A configured device that returns sits in neither half of the delta, so nothing cancels its timer and the fire's own re-read of membership is all that spares it.
test("a configured device that returns during its delay stays configured, and the fire no-ops", async (t) => {

  const { harness, login, store } = availabilityController({});
  const record = store.snapshot().devices.get("plain");

  t.after(() => harness.shutdown.abort());

  await login();
  harness.clock.advance(0);

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.equal(delayLines(harness), 1, "the departure arms its removal");

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([record as unknown as Record<string, unknown>]) });
  await settle(DISPATCH_SETTLE_TURNS);
  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [], "the fire finds the device back and removes nothing");
  assert.ok(harness.controller.configuredDevices.has(accessoryUuid("AABBCCDDEE01")), "so the device stays configured");
  assert.equal(harness.clock.nextDeadline, null, "and nothing arms in its place");
});

/* The recovery's topology lands while the state is reconnecting, ahead of the stream relaunch, which is the list most likely to under-list. With the delay off, a removal
 * that the gate did not hold would leave inside that pass, so the row reads no removal and no line until the sweep, where it leaves at once.
 */
test("a departure landing while the connection is recovering is held silently, and with the delay off leaves on the sweep itself", async (t) => {

  const monitor = connectionDouble();
  const { harness, login, store } = availabilityController({ connection: monitor.connection, options: [DELAY_OFF] });

  t.after(() => harness.shutdown.abort());

  await login();
  harness.clock.advance(0);

  monitor.connection.isHealthy = false;
  await monitor.drive("healthy", "degraded");
  await monitor.drive("degraded", "reconnecting");

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.deepEqual(harness.unregistered, [], "a delay of zero removes nothing while the gate is closed");
  assert.equal(harness.logged.filter((line) => line.includes("Removing")).length, 0, "and says nothing");

  monitor.connection.isHealthy = true;
  await monitor.drive("reconnecting", "healthy");
  harness.clock.advance(ACCESS_REMOVAL_STABILITY_WINDOW - 1);

  assert.deepEqual(harness.unregistered, [], "one millisecond short of the window, the accessory stays");

  harness.clock.advance(1);

  assert.deepEqual(harness.unregistered, [accessoryUuid("AABBCCDDEE01")], "and it leaves on the sweep itself, with no delay to serve");
});

/* The sweep runs from a timer the registry fires with no catch around it. A configured device whose identity cannot be read throws from the membership delta, ahead
 * of every per-item catch, so with no catch of the sweep's own the throw leaves the advance here as it would leave the timer for Homebridge's process handler.
 */
test("a throw out of the sweep's passes is said once and goes no further", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const unreadable = { get id(): never {

    throw new Error("The record cannot be read");
  } };

  harness.controller.configuredDevices.set("unreadable", unreadable as unknown as AccessDevice);

  assert.doesNotThrow(() => harness.clock.advance(0), "the throw stops at the sweep's catch");
  assert.deepEqual(harness.errors, ["Test Controller: Unable to finish checking the UniFi Access controller's devices: The record cannot be read."],
    "and is said once at error");
});

test("a throw out of the orphan pass is said once and goes no further", async (t) => {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, store });

  t.after(() => harness.shutdown.abort());

  harness.restore(accessory("AABBCCDDEE98", { controller: "FOREIGN", id: "AABBCCDDEE98", mac: 7 as unknown as string }));

  await harness.controller.login();

  assert.doesNotThrow(() => harness.clock.advance(0), "the throw from the orphan pass's filter stops at the sweep's catch");
  assert.equal(harness.errors.length, 1, "and is said once");
});

// The clock reads a millisecond short at the sweep's fire, as a platform timer can, so this row reads the sweep's own guard rather than the verdict after it.
test("a recovery sweep whose timer fires a millisecond short still re-derives the departure", async (t) => {

  const monitor = connectionDouble();
  const { harness, login, store } = availabilityController({ connection: monitor.connection });

  t.after(() => harness.shutdown.abort());

  await login();
  harness.clock.advance(ACCESSORY_SAVE_WINDOW_MS);

  monitor.connection.isHealthy = false;
  await monitor.drive("healthy", "degraded");
  await monitor.drive("degraded", "reconnecting");

  store.applyRefreshDocuments({ controller: null, topology: doorTopology([]) });
  await settle(DISPATCH_SETTLE_TURNS);

  monitor.connection.isHealthy = true;
  await monitor.drive("reconnecting", "healthy");

  const read = harness.clock.now.bind(harness.clock);

  harness.clock.now = (): number => read() - 1;
  harness.clock.advance(ACCESS_REMOVAL_STABILITY_WINDOW);

  assert.equal(delayLines(harness), 1, "the sweep reads the window it waited out as complete, so the held departure arms");
});

/* Whichever caller asks first runs the sequence and the other reads that one run, so what it ends is ended once. Each order is a row of its own, because the signal's
 * listener and the platform's rejection arm reach the stop from different turns.
 */
for(const { label, stopFirst } of [ { label: "a stop and then the plugin's shutdown", stopFirst: true },
  { label: "the plugin's shutdown and then a stop", stopFirst: false } ]) {

  test(label + " run the sequence once", async (t) => {

    const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } } });

    let disposals = 0;

    harness.controller.client[Symbol.asyncDispose] = async (): Promise<void> => {

      disposals++;
    };

    t.after(() => harness.shutdown.abort());

    if(stopFirst) {

      await harness.controller.shutdown();

      harness.shutdown.abort();
    } else {

      harness.shutdown.abort();

      await harness.controller.shutdown();
    }

    await settle(DISPATCH_SETTLE_TURNS);

    assert.equal(harness.controller.signal.aborted, true, "the sequence reached its terminal phase");
    assert.equal(disposals, 1, "and disposed the client once, whichever caller asked first");
  });
}

/* A controller up past the window has its sweep armed and due the moment it reaches running, on a macrotask the held end gives it. Only the reset ahead of the end keeps
 * it out, because the transition's own push waits behind the same hold. The word held mid-flight is what holds the end, and the advances land inside that hold. The
 * reads inside the hold come once the turns an end nothing holds takes to finish have passed, so they read what the hold keeps back.
 */
test("a long-up controller stopped with an orphan, its end held and the clock advanced, fires no sweep and removes nothing", async (t) => {

  const { harness, login } = availabilityController({ recordless: true });

  t.after(() => harness.shutdown.abort());

  harness.restore(restoredHub());

  const mqtt = await login();

  assert.equal(harness.controller.removals.removalStable, true, "the controller is past the window");
  assert.equal(harness.clock.nextDeadline, harness.clock.monotonic(), "so its sweep is armed and due");

  const release = mqtt.holdPublishes();

  t.after(release);

  const stopping = harness.controller.shutdown();

  harness.clock.advance(0);
  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  await settlePastMqttEnd();

  assert.equal(harness.controller.signal.aborted, false, "the end still holds");
  assert.equal(delayLines(harness), 0, "the sweep did not run inside the hold");
  assert.deepEqual(harness.unregistered, [], "and the orphan stays");

  release();

  await stopping;

  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.equal(harness.controller.signal.aborted, true, "the stop finished");
  assert.equal(delayLines(harness), 0, "with no sweep behind it");
  assert.deepEqual(harness.unregistered, [], "and the orphan still stays");
});

/* The control for the held stop above: with nothing holding it, the end a stop begins has finished once settlePastMqttEnd resolves, so the held row's reads measure
 * its hold. The settle starts ahead of the stop, in the same turn, so its turns count from the moment the stop is asked for: a sequence that waited a turn before
 * beginning the end would leave it unfinished when the settle resolves, a delay that a settle started after the stop would absorb.
 */
test("a stop with nothing holding its MQTT end finishes the end within the turns an unheld end takes", async (t) => {

  const harness = makeController({ mqtt: {} });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();

  const mqtt = harness.mqtt();
  const past = settlePastMqttEnd();
  const stopping = harness.controller.shutdown();

  await past;

  assert.equal(mqtt.signal.aborted, true, "the client's end has finished");

  await stopping;
});

// A disposed client's connection goes on reading healthy, so the signal is the one fact left telling an accessory its controller is gone. No device exists on the stop's
// own path, so the row reads the getter, beside a controller that was not stopped as the control.
test("a stopped controller reads unavailable though its connection reads healthy, while another controller's verdict stands", async (t) => {

  const connection = { isHealthy: true, isLost: false };
  const stopped = makeController({ connection });
  const other = makeController({ connection });

  t.after(() => {

    stopped.shutdown.abort();
    other.shutdown.abort();
  });

  assert.equal(stopped.controller.isAvailable, true, "a controller whose signal holds is available");

  await stopped.controller.shutdown();

  assert.equal(connection.isLost, false, "the connection levers have not moved");
  assert.equal(stopped.controller.isAvailable, false, "a controller whose signal has aborted is unavailable");
  assert.equal(other.controller.isAvailable, true, "and the other controller's verdict stands");
});

// A door that moves between records.

// The UA Gate the rows below move between doors: its vehicle gate on port 1, its pedestrian door on port 2, each bound or not as the arm asks.
const GATE_MAC = "AABBCCDDEE04";

// The gate's record as Access places it, at the building and online, with whatever an arm layers over it.
function gateHub(overrides: Record<string, unknown> = {}): Record<string, unknown> {

  return hubRecord({ alias: "", device_type: "UGT", display_model: "UA Gate", is_adopted: true, is_connected: true, is_online: true, location_id: ROOT_ID,
    mac: GATE_MAC, name: "Gate", unique_id: "gate", ...overrides });
}

// The reader an arm adds beside the gate when it needs membership itself to move.
function bystander(): Record<string, unknown> {

  return readerRecord({ alias: "", unique_id: "reader1" });
}

/* The gate binding the doors an arm names: none, the vehicle gate alone, or both. A topology carrying it carries its two doors, so a binding always names a door the
 * topology holds, and whatever else an arm places at the first door.
 */
function gateTopology(doors: 0 | 1 | 2, extra: Record<string, unknown>[] = []): AccessBootstrapConfig {

  const ports = [ gatePort({ deviceId: "gate", doorId: "door1", name: "Driveway", port: "port1" }), gatePort({ deviceId: "gate", doorId: "door2", name: "Walkway",
    port: "port2" }) ].slice(0, doors);

  return doorsTopology([ { devices: [ gateHub({ extensions: ports }), ...extra ], id: "door1" }, { devices: [], id: "door2" } ]);
}

/* A handle reading the arm's store by unifi-access's own registry rule, for the rows about a door moving between records: its record reads through the lookup the
 * library answers it through and reads nothing once that lookup would answer no handle, which is how the library's own handle goes dead, its door is the one door
 * its record drives, and its record loop wakes on every move of that record until the lifetime it was handed ends.
 */
function storeHandle(store: ReturnType<typeof createStateStore>, id: string, view: "accessPoint" | "hub"): unknown {

  const select = (state: ReturnType<typeof store.snapshot>): AccessStateDevice | undefined => handleRecord(state, id, view);
  const read = (): AccessStateDevice | undefined => select(store.snapshot());

  const handle = {

    get config(): AccessStateDevice | undefined {

      return read();
    },
    get doorId(): string {

      const record = read();
      const [scope] = (record === undefined) ? [] : [...hubDoorScopes(record, store.snapshot().doors).take(1)];

      if(scope === undefined) {

        throw new ReferenceError("The device no longer drives exactly one door.");
      }

      return scope.doorId;
    },
    doorState: undefined,
    hubId: "gate",
    observe: async function *(opts: { signal: AbortSignal }): AsyncGenerator {

      for await(const _record of store.observe(select, opts)) {

        yield handle;
      }
    },
    peek: read
  };

  return handle;
}

/* Stand a controller up over the gate, logged in and settled, every handle answering by the library's rule: the gate's own and each door's. The store's controller
 * document reads long-up unless the arm asks for an unsettled controller, and the removal delay is the default unless the arm turns it off.
 */
async function gateController(t: { after: (fn: () => void) => void }, options: { doors: 0 | 1 | 2; options?: string[]; restored?: AccessAccessory[];
  unsettled?: boolean; }): Promise<{ harness: ControllerHarness; statements: (identity: string) => string[]; store: ReturnType<typeof createStateStore> }> {

  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: options.unsettled ? null : LONG_UP_CONTROLLER, topology: gateTopology(options.doors) });

  const handles = new Map([ [ "gate", storeHandle(store, "gate", "hub") ], [ "ext-port1", storeHandle(store, "ext-port1", "accessPoint") ],
    [ "ext-port2", storeHandle(store, "ext-port2", "accessPoint") ] ]);
  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles, mqtt: {}, options: options.options, store });

  t.after(() => harness.shutdown.abort());
  harness.restore(...(options.restored ?? []));

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  // Every availability payload stated for one identity, in the order the client took them.
  const statements = (identity: string): string[] => harness.mqtt().published.filter(({ topic }) => topic === identity + "/availability")
    .map(({ payload }) => payload.toString());

  return { harness, statements, store };
}

// The configured device standing behind an identity's accessory.
function deviceFor(harness: ControllerHarness, identity: string): AccessDevice {

  const device = harness.controller.configuredDevices.get(accessoryUuid(identity));

  assert.ok(device, "the device behind " + identity + " is configured");

  return device;
}

for(const delay of [ "the default removal delay", "no removal delay" ]) {

  test("a door whose hub drops to one door follows it onto the hub's own record, keeping its accessory, while the door that left departs, under " + delay,
    async (t) => {

      const { harness, statements, store } = await gateController(t, { doors: 2, options: (delay === "no removal delay") ? [DELAY_OFF] : [] });
      const vehicle = deviceFor(harness, GATE_MAC + "-PORT1");
      const accessory = vehicle.accessory;

      assert.equal(vehicle.uda.unique_id, "ext-port1", "with two doors the vehicle gate stands on its own door's record");

      // Access unassigns the pedestrian door, so the gate drives one door and unifi-access answers it as the whole hub, under the hub's own record.
      store.applyRefreshDocuments({ controller: null, topology: gateTopology(1) });
      await settle(DISPATCH_SETTLE_TURNS);

      const followed = deviceFor(harness, GATE_MAC + "-PORT1");

      assert.notEqual(followed, vehicle, "the door is adopted again under its new record");
      assert.equal(followed.accessory, accessory, "on the very accessory it had");
      assert.equal(followed.uda.unique_id, "gate", "standing on the hub's own record");
      assert.equal(followed.isAvailable, true, "through a handle that answers");
      assert.equal(vehicle.signal.aborted, true, "and the instance it left is cleaned up");
      assert.equal(statements(GATE_MAC + "-PORT1").at(-1), "online", "so the door's availability ends online");
      assert.ok(!harness.unregistered.includes(accessoryUuid(GATE_MAC + "-PORT1")), "and its accessory never leaves HomeKit");

      // The record the old instance stood on moving again wakes nothing of it, so no stale loop states the door offline over the instance that replaced it.
      store.applyRefreshDocuments({ controller: null, topology: gateTopology(1, [bystander()]) });
      await settle(DISPATCH_SETTLE_TURNS);

      assert.equal(statements(GATE_MAC + "-PORT1").at(-1), "online");

      // The pedestrian door's accessory departs, at once with no delay and once the delay is served otherwise.
      harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

      assert.deepEqual(harness.unregistered, [accessoryUuid(GATE_MAC + "-PORT2")]);
    });

  test("doors going from two to one and back keep the door that stayed on its accessory, and the door that came back under its own identity, under " + delay,
    async (t) => {

      const { harness, store } = await gateController(t, { doors: 2, options: (delay === "no removal delay") ? [DELAY_OFF] : [] });
      const pedestrian = harness.accessories.find(candidate => candidate.UUID === accessoryUuid(GATE_MAC + "-PORT2"));

      store.applyRefreshDocuments({ controller: null, topology: gateTopology(1) });
      await settle(DISPATCH_SETTLE_TURNS);

      // Back to two doors inside the delay, which the pedestrian door's pending removal is still serving where one applies.
      harness.clock.advance(DEVICE_REMOVAL_DELAY_MS / 2);
      store.applyRefreshDocuments({ controller: null, topology: gateTopology(2) });
      await settle(DISPATCH_SETTLE_TURNS);
      harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

      const vehicle = deviceFor(harness, GATE_MAC + "-PORT1");
      const walkway = deviceFor(harness, GATE_MAC + "-PORT2");

      assert.equal(vehicle.uda.unique_id, "ext-port1", "the vehicle gate follows its door back onto the door's own record");
      assert.equal(vehicle.isAvailable, true);
      assert.equal(walkway.isAvailable, true, "and the pedestrian door answers again");
      assert.ok(!harness.unregistered.includes(accessoryUuid(GATE_MAC + "-PORT1")), "the door that stayed never leaves HomeKit");

      if(delay === "no removal delay") {

        // With no delay to serve, the door that left was removed at once and returns as an accessory of its own, under the identity it always had.
        assert.deepEqual(harness.unregistered, [accessoryUuid(GATE_MAC + "-PORT2")]);
        assert.notEqual(walkway.accessory, pedestrian);
      } else {

        // The removal re-checks membership when it fires and finds the door claimed again, so its accessory stays.
        assert.deepEqual(harness.unregistered, []);
        assert.equal(walkway.accessory, pedestrian);
      }
    });
}

test("a door follows its record while the controller is still settling, though nothing departs until it settles", async (t) => {

  const { harness, store } = await gateController(t, { doors: 2, unsettled: true });
  const vehicle = deviceFor(harness, GATE_MAC + "-PORT1");

  assert.equal(harness.controller.removals.removalStable, false, "the controller has not settled");

  store.applyRefreshDocuments({ controller: null, topology: gateTopology(1) });
  await settle(DISPATCH_SETTLE_TURNS);

  const followed = deviceFor(harness, GATE_MAC + "-PORT1");

  assert.notEqual(followed, vehicle, "the follow runs with the additions, ahead of the stability gate");
  assert.equal(followed.accessory, vehicle.accessory);
  assert.equal(followed.isAvailable, true);
  assert.deepEqual(harness.unregistered, [], "and the door that left is not marked while the controller settles");
});

test("a record that comes to stand for another door adds that door's accessory, and the door it stood for departs though its record is still a member",
  async (t) => {

    const { harness, store } = await gateController(t, { doors: 1 });

    assert.equal(deviceFor(harness, GATE_MAC + "-PORT1").uda.unique_id, "gate", "the gate driving one door stands on its own record");

    // Access moves the gate's one door to port 2, so the gate's own record comes to compose the pedestrian door's identity.
    store.applyRefreshDocuments({ controller: null, topology: doorsTopology([ { devices: [gateHub({ extensions: [gatePort({ deviceId: "gate", doorId: "door2",
      name: "Walkway", port: "port2" })] })], id: "door1" }, { devices: [], id: "door2" } ]) });
    await settle(DISPATCH_SETTLE_TURNS);
    harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

    assert.equal(deviceFor(harness, GATE_MAC + "-PORT2").uda.unique_id, "gate", "the door the record comes to stand for is added on that record");
    assert.deepEqual(harness.unregistered, [accessoryUuid(GATE_MAC + "-PORT1")], "and the door it stood for departs, because removal reads the identity");
  });

test("a door two records name stays on the record it stands on until that record leaves membership, and then follows the other", async (t) => {

  // Two records composing one identity, as a hub the controller lists under a second record while it still lists the first.
  const twin = (id: string): Record<string, unknown> => hubRecord({ alias: "", is_adopted: true, is_connected: true, is_online: true, mac: "AABBCCDDEE05",
    name: "Front", unique_id: id });
  const topology = (devices: Record<string, unknown>[]): AccessBootstrapConfig => doorsTopology([{ devices, id: "door1" }]);
  const store = createStateStore({});

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: topology([ twin("hub-a"), twin("hub-b") ]) });

  const handles = new Map([ [ "hub-a", storeHandle(store, "hub-a", "hub") ], [ "hub-b", storeHandle(store, "hub-b", "hub") ] ]);
  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles, mqtt: {}, store });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  const held = deviceFor(harness, "AABBCCDDEE05");

  // The device stands on the record it was adopted on rather than trading its accessory between the two at every wake.
  assert.equal(held.uda.unique_id, "hub-a", "the seed adopts the first record and leaves the second alone");

  store.applyRefreshDocuments({ controller: null, topology: topology([ twin("hub-a"), twin("hub-b"), bystander() ]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.equal(deviceFor(harness, "AABBCCDDEE05"), held, "a membership wake leaves it where it stands");

  // Its own record leaving membership is what lets it follow the other, on the very accessory it had.
  store.applyRefreshDocuments({ controller: null, topology: topology([twin("hub-b")]) });
  await settle(DISPATCH_SETTLE_TURNS);

  const followed = deviceFor(harness, "AABBCCDDEE05");

  assert.notEqual(followed, held, "the device is adopted again under the record that remains");
  assert.equal(followed.uda.unique_id, "hub-b");
  assert.equal(followed.accessory, held.accessory);
  assert.equal(held.signal.aborted, true, "and the instance it left is cleaned up");
});

test("a gate's doors are minted as accessories of their own, and the whole gate's accessory departs named by the gate it was minted for", async (t) => {

  const whole = accessory(GATE_MAC, { controller: CONTROLLER_MAC, id: GATE_MAC, mac: GATE_MAC }, "Gate");
  const { harness } = await gateController(t, { doors: 2, restored: [whole] });

  // Neither door seeds the identity the whole gate's accessory carries, so both are minted new beside it.
  assert.deepEqual([...harness.registered].sort(), [ accessoryUuid(GATE_MAC + "-PORT1"), accessoryUuid(GATE_MAC + "-PORT2") ].sort());
  assert.ok(!harness.controller.configuredDevices.has(whole.UUID), "the whole gate's accessory is adopted by neither door");

  // The first sweep finds it unclaimed and arms its departure, which then serves the delay.
  harness.clock.advance(0);
  harness.clock.advance(DEVICE_REMOVAL_DELAY_MS);

  assert.deepEqual(harness.unregistered, [whole.UUID], "it takes the departure path");
  assert.ok(harness.logged.includes("Test Controller: Gate [UA Gate]: Removing UA Gate from HomeKit."), "named by the record its identity is composed from");
});

test("an orphaned door's accessory is named by its own identity, never by its hub", async (t) => {

  const orphan = accessory(GATE_MAC + "-PORT2", { controller: CONTROLLER_MAC, id: GATE_MAC + "-PORT2", mac: GATE_MAC }, "Walkway");
  const { harness } = await gateController(t, { doors: 1, options: [DELAY_OFF], restored: [orphan] });

  harness.clock.advance(0);

  // The door's record has gone, and its hub's record composes another identity, so the line falls back to the accessory's own name.
  assert.deepEqual(harness.unregistered, [orphan.UUID]);
  assert.ok(harness.logged.includes("Test Controller: Walkway: Removing device from HomeKit."), "the line names the door, not its hub");
});

// The lines the controller says for a hub it leaves out of HomeKit.
const NO_DOOR_LINE = "Test Controller: Gate [UA Gate]: This hub is not added to HomeKit because UniFi Access assigns it no door.";
const CREDENTIALS_LINE = "Test Controller: Gate [UA Gate]: This hub is not added to HomeKit because its doors can be seen only with a username and password " +
  "configured for this controller.";

test("a hub Access assigns no door is said once, at the seed and at each wake that takes its doors away, and again only once it has driven a door", async (t) => {

  const { harness, store } = await gateController(t, { doors: 0 });
  const said = (): number => harness.logged.filter(line => line === NO_DOOR_LINE).length;

  assert.equal(said(), 1, "the seed reconcile says it");
  assert.equal(harness.controller.configuredDevices.size, 0, "and nothing is added to HomeKit for it");

  // A membership wake that leaves the hub without a door says nothing more.
  store.applyRefreshDocuments({ controller: null, topology: gateTopology(0, [bystander()]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.equal(said(), 1, "a hub still without a door is not said again");

  // Driving two doors re-arms the line, and losing them says it again at the wake that takes them away.
  store.applyRefreshDocuments({ controller: null, topology: gateTopology(2) });
  await settle(DISPATCH_SETTLE_TURNS);
  store.applyRefreshDocuments({ controller: null, topology: gateTopology(0) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.equal(said(), 2, "a hub that drove doors and lost them is said afresh");

  // Driving one door re-arms it the same way.
  store.applyRefreshDocuments({ controller: null, topology: gateTopology(1) });
  await settle(DISPATCH_SETTLE_TURNS);
  store.applyRefreshDocuments({ controller: null, topology: gateTopology(0) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.equal(said(), 3);
  assert.ok(!harness.logged.includes(CREDENTIALS_LINE), "and a hub in a topology is never sent for credentials");
});

test("a hub adopted mid-run with no door is said at the next membership wake", async (t) => {

  const store = createStateStore({});
  const plain = plainHubRecord();

  store.applyRefreshDocuments({ controller: LONG_UP_CONTROLLER, topology: doorTopology([plain]) });

  const harness = makeController({ controllerInfo: { host: { mac: CONTROLLER_MAC } }, handles: new Map([[ "plain", deviceHandle(plain) ]]), store });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  // The gate arriving with no door changes no member, so nothing wakes for it.
  store.applyRefreshDocuments({ controller: null, topology: doorsTopology([ { devices: [plain], id: "door1" }, { devices: [gateHub()], id: "door2" } ]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.ok(!harness.logged.includes(NO_DOOR_LINE), "a hub that moves no member is not said at once");

  // The next change to membership is the wake that says it.
  store.applyRefreshDocuments({ controller: null, topology: doorsTopology([ { devices: [ plain, bystander() ], id: "door1" }, { devices: [gateHub()],
    id: "door2" } ]) });
  await settle(DISPATCH_SETTLE_TURNS);

  assert.equal(harness.logged.filter(line => line === NO_DOOR_LINE).length, 1);
});

test("a multi-door hub reached through an API token alone is said once to need a username and password, wherever it is placed", async (t) => {

  const store = createStateStore({});

  // A census carries no port bindings, so a gate placed at a door is still a hub whose doors this connection cannot address.
  store.applyCensus({

    devices: [ gateHub({ location_id: "door1" }) as AccessStateDevice, hubRecord({ alias: "", location_id: "door1" }) ],
    doorStates: [],
    doors: [{ full_name: "Door door1", location_type: "door", name: "Door door1", unique_id: "door1", up_id: "floor1" }]
  });

  const harness = makeController({ controllerInfo: null, store });

  t.after(() => harness.shutdown.abort());

  await harness.controller.login();
  await settle(DISPATCH_SETTLE_TURNS);

  assert.deepEqual(harness.logged.filter(line => line.includes("not added to HomeKit")), [CREDENTIALS_LINE]);
});
