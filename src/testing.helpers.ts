/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * testing.helpers.ts: The fixture builders more than one suite reads - the Homebridge runtime and the builder of every Homebridge API double, the accessories
 * built on that runtime and the readers of what HAP recorded on them, the line a name watch logs as it restores a name, the topology documents, the configuration
 * rows, a UA Gate's port bindings, the managed device records, the platform and controller doubles every suite stands its devices up over, the cast that reads a
 * real platform's plumbing, and the client double a real controller logs in over, with the registry rule its handles answer by.
 *
 * Every accessory, service and characteristic a suite touches is the real thing. This file loads the Homebridge runtime once, through homebridge-plugin-utils'
 * Homebridge double, and makeTestApi builds every API double a suite uses over it, so an accessory is Homebridge's own PlatformAccessory over the hap-nodejs copy
 * Homebridge loads, and the API the platform double hands production runs Homebridge's own bridge bookkeeping and records the calls Homebridge accepted. A suite's
 * assertion about HomeKit state therefore reads what production would leave there, and the harness restates no part of HAP or Homebridge to get it.
 *
 * Each record builder states one Access document or record shape, so every suite seeding that shape seeds the same one and a change to the shape is a change in one
 * place. A harness only one file reads stays in that file: the status feed's client stub is an instrument for one suite's questions rather than shared vocabulary,
 * and moving it here would buy nothing.
 *
 * The record builders default to the members every suite that spells one agrees on, and to nothing beyond that. Overrides can add a member or restate one but
 * cannot take a defaulted member away, so a default carrying more than the agreed set would change what an arm reads in a suite that deliberately left that member
 * out. Everything past the agreed set is the calling suite's own override.
 *
 * The reduced device type requires members the agreed set does not carry, so each record builder asserts its literal onto that type directly. One assertion is
 * enough, because the type is a superset of the literal...nothing here needs the wider trip through unknown.
 *
 * Co-located under src/ so the type-check pass covers this file alongside everything else, while tsconfig.build.json excludes every *.helpers.ts from the emitted
 * dist/, so none of it reaches the published package.
 */
/* eslint-disable camelcase */
import { ACCESS_WEBHOOK_PORT, PLATFORM_NAME, PLUGIN_NAME } from "./settings.ts";
import type { API, CharacteristicValue, Logging } from "homebridge";
import type { AccessAccessory, AccessAccessoryContext } from "./types.ts";
import type { AccessBootstrapConfig, AccessCapabilities, AccessClient, AccessDeviceEntryConfig, AccessDoorStateEntry, AccessEventPacket, AccessState,
  AccessStateDevice, OfficialApi, createStateStore } from "unifi-access";
import type { AccessControllerOptions, AccessOptions } from "./options.ts";
import type { AccessEvents, AccessListener } from "./controller/events.ts";
import type { AccessLoginOutcome, ControllerIdentity, ControllerOwnershipKeys, DecoratedSerial, MembershipClaims } from "./policy.ts";
import { AccessoryPersistence, ChangeReason, FeatureOptions } from "homebridge-plugin-utils";
import type { Clock, HomebridgePluginLogging, HttpListener, MqttClient, Nullable, RetiredTranslation, createMqttClient } from "homebridge-plugin-utils";
import { TestClock, TestMqttClientFactory, formatLogEntry, loadHomebridge, silentLog, watchServerWarnings } from "homebridge-plugin-utils/testing";
import type { TestHomebridgeApi, TestLogEntry, TestMqttClient, TestPlatformAccessory } from "homebridge-plugin-utils/testing";
import { controllerIdentity, deviceModel } from "./policy.ts";
import { featureOptionCategories, featureOptions } from "./options.ts";
import { hubDoorScopes, isHub, selectAccessPoints, selectDoorStates } from "unifi-access";
import type { AccessController } from "./controller/controller.ts";
import type { AccessPlatform } from "./platform.ts";
import { translateRetiredOptions } from "./options-retired.ts";

/**
 * The Homebridge runtime every suite runs on: the hap-nodejs copy and the classes Homebridge loads from this repository's tree, resolved once for the whole process.
 * Every API double makeTestApi builds runs on it, so every accessory a suite meets shares one HAP.
 */
export const runtime = await loadHomebridge(import.meta.url);

/**
 * The builder every Homebridge API double in the suites comes from: each call makes a TestHomebridgeApi over the runtime above and holds it for the check
 * homebridge-plugin-utils' watchServerWarnings runs after each test.
 *
 * This module evaluates once per process, before any suite creates its tests, and the test runner gives each file a process of its own, so the builder's one
 * after-each hook sits at the root of each file's test tree and checks every double built through it once each test's own cleanups have run. A warning Homebridge
 * logged on a double that the test left untaken fails the test it is checked after, and one a before hook or a timer logs lands on the next test, as
 * homebridge-plugin-utils documents for the check. A second builder in a file would lose its check in any test whose first check failed, so no suite calls
 * watchServerWarnings itself and every double, the platform double's default included, comes from here.
 */
export const makeTestApi = watchServerWarnings(runtime);

/**
 * The runtime's HAP namespace, the one production reaches as `api.hap`.
 */
export const hap = runtime.hap;

/**
 * HAP's own Characteristic and Service classes, the namespaces a suite names a kind by (`Characteristic.On`, `Service.Switch`), each exported as a value and, below,
 * as the instance type, the way the class itself serves as a value and a type.
 */
export const { Characteristic, Service } = hap;

export type Characteristic = InstanceType<typeof hap.Characteristic>;

export type Service = InstanceType<typeof hap.Service>;

/**
 * The accessory the accessory builder hands back: Homebridge's own PlatformAccessory over the runtime's HAP, carrying the plugin's typed context, made through an API
 * double so it records every value change and characteristic warning HAP raises on it.
 */
export type TestAccessAccessory = TestPlatformAccessory<AccessAccessoryContext>;

// The API double whose accessory class builds every accessory makeTestAccessory hands back. An accessory made here is placed on another API's bridge by that API's
// own restore or registration, because each API double runs on the one runtime above and accepts any accessory of its PlatformAccessory class.
const constructionApi = makeTestApi();

// The counter behind each default accessory identity, so accessories built without a seed, same-named or not, never share a UUID: Homebridge skips a registration
// whose UUID it already holds, which would leave a later accessory off the bridge in silence.
let accessorySeeds = 0;

// The next default seed, unique within the process.
function nextSeed(): string {

  accessorySeeds++;

  return "homebridge-unifi-access.test-accessory." + accessorySeeds.toString();
}

/**
 * The UUID an accessory seeded by `seed` carries, derived through HAP's own generator exactly as production derives each accessory's UUID, so a suite seeds a device's
 * accessory by the same identity production composes for it: the device's decorated serial.
 *
 * @param seed - The identity the accessory's UUID derives from.
 *
 * @returns The UUID HAP generates for that seed.
 */
export function accessoryUuid(seed: string): string {

  return hap.uuid.generate(seed);
}

/**
 * Build an accessory through the construction API: Homebridge's own PlatformAccessory, born off the bridge as every new accessory is, with the AccessoryInformation
 * service HAP gives it at construction and its Name set to the display name.
 *
 * @param displayName - The accessory's display name. Defaults to "Test Accessory".
 * @param seed        - The identity its UUID derives from through {@link accessoryUuid}. Defaults to a seed unique within the process, so accessories a row builds
 *                      without one never collide.
 *
 * @returns A fresh accessory, typed with the plugin's context.
 */
export function makeTestAccessory(displayName = "Test Accessory", seed = nextSeed()): TestAccessAccessory {

  return new constructionApi.platformAccessory<AccessAccessoryContext>(displayName, accessoryUuid(seed));
}

/**
 * The event notifications one characteristic sent HomeKit through HAP's `sendEventNotification`, in the order it sent them. HAP stores each notified value as the
 * characteristic's value and raises a change for it, so a row reads what HomeKit was told from this rather than from the final value, and a notification on another
 * instance of the same kind elsewhere on the accessory stays out. The reason it selects by is homebridge-plugin-utils' runtime mirror of HAP's own enum, the value
 * HAP stamps on each change an event notification raises.
 *
 * @param accessory      - The accessory whose recorded changes to read.
 * @param characteristic - The characteristic instance whose notifications to select.
 *
 * @returns The value of each notification the characteristic sent.
 */
export function eventsFrom(accessory: TestPlatformAccessory, characteristic: Characteristic): Nullable<CharacteristicValue>[] {

  return accessory.changes.filter((change) => (change.characteristic === characteristic) && (change.reason === ChangeReason.EVENT))
    .map((change) => change.newValue);
}

/**
 * The writes production made to one service through HAP's update path (`updateValue` and `updateCharacteristic`), each as the characteristic's UUID beside the
 * value written, in the order HAP raised them. HAP raises a change for every such write, a write of an unchanged value included, so a row proving production wrote
 * nothing reads this rather than the final values, and a row about the order one update reaches HomeKit in reads it across the service's characteristics. HomeKit's
 * own writes and reads and the event notifications the service sent carry other reasons and stay out, as does a write to another service of the same kind
 * elsewhere on the accessory. The service is selected by identity rather than its characteristics by kind, so a characteristic the service gains or loses inside
 * the window keeps the writes HAP raised on it there. A row opens the window it reads with the accessory's `clearObservations()`.
 *
 * @param accessory - The accessory whose recorded changes to read.
 * @param service   - The service instance whose writes to select.
 *
 * @returns Each update the service raised, as the characteristic's UUID and the value written.
 */
export function writesOn(accessory: TestPlatformAccessory, service: Service): { characteristic: string; value: Nullable<CharacteristicValue> }[] {

  return accessory.changes.filter((change) => (change.service === service) && (change.reason === ChangeReason.UPDATE))
    .map((change) => ({ characteristic: change.characteristic.UUID, value: change.newValue }));
}

/**
 * Render every captured line led by the level it was said at, in the order the lines were said. The linesAt finder homebridge-plugin-utils ships answers one level's
 * lines, which is what most assertions want; this answers a whole run as one list, for an arm whose assertion spans levels and reads the order they came in.
 *
 * @param entries - The captured entries to render, a capturing log's whole list or a slice of it.
 *
 * @returns Each line as its level, a colon, and the line as the user reads it.
 */
export function labeledLines(entries: readonly TestLogEntry[]): string[] {

  return entries.map((entry) => entry.level + ": " + formatLogEntry(entry));
}

/**
 * The line homebridge-plugin-utils logs at info each time a name watch puts the name the plugin owns back on a service after a rename in the Home app.
 */
export const RESTORED_LINE = "Restored the name the plugin owns for a service after the Home app renamed it.";

/**
 * The building every topology document below roots at, and the location a hub placed at the building rather than at one of its doors names.
 */
export const ROOT_ID = "root1";

/**
 * Build a minimal topology document carrying the given device records directly under the building, with no floors and no doors of its own.
 *
 * Only the members the library's reducer and its selectors read are meaningful; the rest satisfies the document's shape. Hardware hung straight off the building
 * serves no door, so a document from this builder establishes nothing about one.
 *
 * @param devices - The device records to place in the building's device group.
 *
 * @returns The topology document.
 */
export function buildingTopology(devices: Record<string, unknown>[]): AccessBootstrapConfig {

  return {

    device_groups: [devices],
    extra_type: "building",
    extras: {},
    floors: [],
    full_name: "Test Building",
    level: 0,
    location_type: "building",
    name: "Test Building",
    timezone: "UTC",
    unique_id: ROOT_ID,
    up_id: "",
    work_time: "",
    work_time_id: ""
  } as unknown as AccessBootstrapConfig;
}

/**
 * Build a minimal topology document whose doors each carry their own serving hardware, on a single floor under the building.
 *
 * A captured record placed under a door names that door as its location, and a hub binding no port drives the door its location names, so each record here is
 * placed at the door it hangs off unless the arm names another location for it. This is the document any arm about door state has to seed: hardware placed under
 * a door serves that door and seeds what the door establishes.
 *
 * @param doors - Each door's identity, the device records serving it, and the name it carries. The name defaults to the identity in prose form, and a door's full
 *                name always reads the same as its name.
 *
 * @returns The topology document.
 */
export function doorsTopology(doors: { devices: Record<string, unknown>[]; id: string; name?: string }[]): AccessBootstrapConfig {

  return {

    device_groups: [[]],
    extra_type: "building",
    extras: {},
    floors: [{

      doors: doors.map(({ devices, id, name = "Door " + id }) => ({ device_groups: [devices.map(device => ({ location_id: id, ...device }))], extras: {},
        full_name: name, level: 2, location_type: "door", name, unique_id: id, up_id: "floor1" })),
      floor_number: 1,
      level: 1,
      name: "Test Floor",
      unique_id: "floor1",
      up_id: ROOT_ID
    }],
    full_name: "Test Building",
    level: 0,
    location_type: "building",
    name: "Test Building",
    timezone: "UTC",
    unique_id: ROOT_ID,
    up_id: "",
    work_time: "",
    work_time_id: ""
  } as unknown as AccessBootstrapConfig;
}

/**
 * Build the configuration rows a device record carries, in the key/tag/value shape the controller writes them as.
 *
 * @param options - deviceId: the device the rows are addressed to, defaulting to the identity the shared hub record carries; entries: the key each row is read by
 *                  and the reading it reports; tag: the family the rows belong to, defaulting to the terminal input readings.
 *
 * @returns One row per entry, in the order the entries were given.
 */
export function configRows({ deviceId = "device1", entries, tag = "input_state" }: { deviceId?: string; entries: Record<string, string>;
  tag?: string; }): AccessDeviceEntryConfig[] {

  return Object.entries(entries).map(([ key, value ]) => ({ device_id: deviceId, key, tag, value }));
}

// The relay keys a captured UA Gate's ports name, written as literals so a binding carries what a capture carries rather than whatever a suite happens to agree on.
export const GATE_DOOR_LOCK_RELAY = "output_door_lock_relay";
export const GATE_OPERATOR_RELAY = "output_oper1_relay";

/**
 * Build one of a UA Gate's port-to-door bindings in the shape a captured gate record carries it: the port as the extension's source, the door it serves as its target,
 * and the port's relay as a configuration row. A delivery that carried no relay data has no configuration rows at all, so an arm leaving the relay key off reads as one.
 *
 * A gate's button setup lives in configuration rows of the same port, which no capture carries, so a setup is written as rows under the names the controller's own
 * device definition reads: what closes the gate, whether its driveway is single or double, and how many buttons drive it. The button count is written as given, so an
 * arm can hand it a value of any type the wire allows.
 *
 * @param options - deviceId: the device the binding is addressed to, defaulting to the identity the shared hub record carries; doorId: the door the port is bound to;
 *                  name: what the controller wrote beside the binding; port: the port it belongs to; relayKey: the key of the port's relay; setup: the gate's button
 *                  setup rows, each written only where the arm names it. An arm leaving the name or the port off gets a binding carrying none.
 *
 * @returns The extension.
 */
export function gatePort({ deviceId = "device1", doorId, name, port, relayKey, setup = {} }: { deviceId?: string; doorId: string; name?: string; port?: string;
  relayKey?: string; setup?: { buttons?: number | string; closeAction?: string; driveway?: string }; }): Record<string, unknown> {

  const rows = [ ...((relayKey !== undefined) ? [{ config_key: "relay_key", config_tag: "device_info", config_value: relayKey }] : []),
    ...Object.entries({ driveway: setup.driveway, gate_close_action: setup.closeAction, manually_action_button_number: setup.buttons })
      .filter(([ , value ]) => value !== undefined).map(([ key, value ]) => ({ config_key: key, config_tag: "device_setting", config_value: value })) ];

  return { device_id: deviceId, extension_name: "port_setting", ...((port !== undefined) && { source_id: port }), ...((rows.length > 0) && { target_config: rows }),
    ...((name !== undefined) && { target_name: name }), target_type: "door", target_value: doorId, unique_id: "ext-" + (port ?? doorId) };
}

/**
 * Build both of a UA Gate's port bindings as a captured gate record carries them, each under the name of the door it serves: port 1 on its operator relay, serving the
 * vehicle gate, and port 2 on its door-lock relay, serving the pedestrian door. Every identity is the calling arm's stand-in.
 *
 * @param options - deviceId: the device the bindings are addressed to, defaulting to the identity the shared hub record carries; pedestrian: the door port 2 serves;
 *                  vehicle: the door port 1 serves.
 *
 * @returns The extensions, port 1's first, as the capture delivers them.
 */
export function gatePorts({ deviceId, pedestrian, vehicle }: { deviceId?: string; pedestrian: { name: string; unique_id: string };
  vehicle: { name: string; unique_id: string }; }): Record<string, unknown>[] {

  return [ gatePort({ deviceId, doorId: vehicle.unique_id, name: vehicle.name, port: "port1", relayKey: GATE_OPERATOR_RELAY }),
    gatePort({ deviceId, doorId: pedestrian.unique_id, name: pedestrian.name, port: "port2", relayKey: GATE_DOOR_LOCK_RELAY }) ];
}

/**
 * Build a managed hub record: the members every suite that seeds one agrees on, with whatever the calling arm cares about layered over them.
 *
 * @param overrides - The members to add to the record or to restate on it.
 *
 * @returns The record.
 */
export function hubRecord(overrides: Record<string, unknown> = {}): AccessStateDevice & { mac: string } {

  return { capabilities: ["is_hub"], device_type: "UAH", is_managed: true, mac: "aabbccddee01", name: "Test Hub", unique_id: "device1",
    ...overrides } as AccessStateDevice & { mac: string };
}

/**
 * Build a managed reader record: the members every suite that seeds one agrees on, with whatever the calling arm cares about layered over them. The hub a reader
 * hangs off is a caller's override, because a reader's own record says nothing about one until a suite asks it to.
 *
 * @param overrides - The members to add to the record or to restate on it.
 *
 * @returns The record.
 */
export function readerRecord(overrides: Record<string, unknown> = {}): AccessStateDevice & { mac: string } {

  return { capabilities: ["is_reader"], device_type: "UA-G2-PRO", is_managed: true, mac: "aabbccddee02", name: "Test Reader", unique_id: "reader1",
    ...overrides } as AccessStateDevice & { mac: string };
}

// The platform double.

/* The platform members the plugin reads, which is what a double has to carry and all a double has to carry. The list is the receipt of a grep over the plugin's
 * reads of its platform, so a member the plugin starts reading enters here by the same grep, and a double missing a listed member is a compile error in this one
 * place rather than a silent fallback at every site that stands one up.
 */
type PlatformSurface = Pick<AccessPlatform, "accessories" | "api" | "clock" | "config" | "featureOptions" | "localAddressFor" | "log" | "mqttFactory" |
  "persistence" | "registerAccessory" | "retiredTranslation" | "signal" | "stopping" | "unregisterAccessory" | "webhookListener" | "webhookPort">;

// What an arm varies about the platform it stands up. Every member has a default, so an arm names only what it reads or records.
export interface PlatformDoubleOptions {

  accessories?: AccessAccessory[];
  // The Homebridge API double, for an arm that reads its calls or its events. An arm handing none gets one from makeTestApi, checked like every other.
  api?: TestHomebridgeApi;
  clock?: Clock;
  config?: AccessOptions;
  // The feature-option entries the retired-option translation and the engine are built from, when the arm hands over neither of its own.
  entries?: string[];
  featureOptions?: FeatureOptions;
  localAddressFor?: (host: string) => Promise<string>;
  log?: Pick<Logging, "error" | "info" | "warn">;
  // The factory a real controller over the double builds its MQTT client through. An arm handing none gets a fresh TestMqttClientFactory's, so no suite reaches a broker.
  mqttFactory?: typeof createMqttClient;
  // The retired-option translation the device layer's list reads consult ahead of the engine, when the arm builds its own rather than handing over entries.
  retiredTranslation?: RetiredTranslation;
  signal?: AbortSignal;
  webhookListener?: () => HttpListener;
  webhookPort?: number;
}

/* Stand up the platform as a controller or a device reads it: every member the plugin reads, defaulted, with the accessory entry and exit reaching the same api calls
 * and the same list the real ones do. The api is a Homebridge API double, so those calls run Homebridge's own checks and bridge bookkeeping, and an accessory the
 * list holds has to be registered or restored on that api before an exit or a save reaches it, as under Homebridge. The casts live here, stated once: the platform
 * class carries private fields nothing structural can satisfy, so a double typed against the members the plugin reads is widened to the class at this boundary and
 * nowhere else, and the API double answers only the part of Homebridge's API the plugin reaches, so it is widened to that API at the same boundary.
 *
 * @param options - What the arm varies; see {@link PlatformDoubleOptions}.
 *
 * @returns The platform double, typed as the platform.
 */
export function makePlatformDouble(options: PlatformDoubleOptions = {}): AccessPlatform {

  const accessories = options.accessories ?? [];
  const api = options.api ?? makeTestApi();
  const clock = options.clock ?? new TestClock();
  /* The real persistence, built over the double's api and on its clock as the platform builds its own over Homebridge's API and the plugin's clock, so every save
   * production asks for lands among the api's update calls once its window comes due on that clock, and the exit below drops a save still pending for the
   * accessory leaving. The persistence reaches only the part of the API homebridge-plugin-utils names for it, which the api double carries, so it takes the double
   * as it is.
   */
  const persistence = new AccessoryPersistence({ api, clock, platformName: PLATFORM_NAME, pluginIdentifier: PLUGIN_NAME });

  /* The retired-option translation and the engine travel together as they do in the platform constructor: the entries run through the translation, and the engine
   * is built on the translation's boot view, so the engine and the overlay always come from one entry list. A double that built its engine on the raw entries would
   * let a row about the retired grammar pass or fail for the wrong reason, because the engine would see the shapes the translation exists to keep away from it.
   */
  const retiredTranslation = options.retiredTranslation ?? translateRetiredOptions(options.entries ?? []);
  const surface: PlatformSurface = {

    accessories,
    api: api as unknown as API,
    clock,
    config: options.config ?? { controllers: [], options: [] },
    featureOptions: options.featureOptions ?? new FeatureOptions(featureOptionCategories, featureOptions, [...retiredTranslation.configuredOptions]),
    localAddressFor: options.localAddressFor ?? (async (): Promise<string> => "10.0.0.7"),
    log: (options.log ?? silentLog()) as Logging,
    mqttFactory: options.mqttFactory ?? new TestMqttClientFactory().create,
    persistence,
    registerAccessory: (accessory: AccessAccessory): void => {

      api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      accessories.push(accessory);
    },
    retiredTranslation,
    signal: options.signal ?? new AbortController().signal,
    // A double never begins a shutdown of its own, so an arm ends the platform it stands up by aborting the signal it handed over.
    stopping: false,
    unregisterAccessory: (accessory: AccessAccessory): void => {

      const index = accessories.indexOf(accessory);

      if(index < 0) {

        return;
      }

      persistence.unregister([accessory]);
      accessories.splice(index, 1);
    },
    webhookListener: options.webhookListener ?? ((): HttpListener => {

      throw new Error("This platform double carries no webhook listener.");
    }),
    webhookPort: options.webhookPort ?? ACCESS_WEBHOOK_PORT
  };

  return surface as unknown as AccessPlatform;
}

/* A real platform's own plumbing as an arm drives it: the controllers it constructed, the launch that starts them, and the reclaim that consumes their reports. All
 * three are private, which is right - nothing in the plugin reads them from outside - so this states the cast once for every arm that reaches in.
 */
export interface PlatformInternals {

  controllers: AccessController[];
  launchControllers: () => void;
  reclaimStranded: (reports: Promise<{ controller: AccessController; outcome: AccessLoginOutcome }>[]) => Promise<void>;
}

export function platformInternals(platform: AccessPlatform): PlatformInternals {

  return platform as unknown as PlatformInternals;
}

/**
 * The saves Homebridge accepted on an API double, in the order it accepted them, each read as the UUIDs of the accessories it named. A save is one update call, so
 * the accessories one save window gathered read as one entry however often each was marked, and an accessory off the bridge, which the persistence never hands
 * Homebridge, reads in none.
 *
 * @param api - The API double whose calls to read.
 *
 * @returns The UUIDs each save named.
 */
export function savesOn(api: TestHomebridgeApi): string[][] {

  return api.calls.flatMap((call) => (call.kind === "update") ? [call.accessories.map((accessory) => accessory.UUID)] : []);
}

// The controller double.

/* The controller members the plugin reads, which is what a double has to carry and all a double has to carry. The list is the receipt of a grep over the plugin's
 * reads of its controller, so a member the plugin starts reading enters here by the same grep, and a double missing a listed member is a compile error in this one
 * place rather than a silent fallback at every site that stands one up.
 */
type ControllerSurface = Pick<AccessController, "client" | "config" | "events" | "getDeviceName" | "hasFeature" | "id" | "isAvailable" | "log" | "login" | "mqtt" |
  "mqttPublish" | "name" | "ownershipKey" | "platform" | "reclaimClaims" | "reclaimKeys" | "resolveDeviceModel" | "shutdown" | "signal" | "spawnLoop">;

/* The client members the plugin reads, each optional because an arm supplies only the ones its path reaches: the official surface and the transport are whatever the
 * arm hands over, the connection and the state answer what a device composes its own availability and membership from, the capabilities say which kind of client
 * the arm stands up, and the subscription is a disposable.
 */
export interface ControllerClientDouble {

  capabilities?: Pick<AccessCapabilities, "mode">;
  connection?: { readonly isHealthy?: boolean; readonly isLost: boolean };
  doorStates?: ReadonlyMap<string, AccessDoorStateEntry>;
  official?: unknown;
  on?: (event: string, handler: (packet: AccessEventPacket) => void) => Disposable;
  state?: { snapshot: () => unknown };
  transport?: unknown;
}

// The event-rail members the plugin reads, each optional for the same reason the client's are: an arm records the half of the rail its own question is about.
export interface ControllerEventsDouble {

  emitPacket?: (packet: AccessEventPacket) => void;
  off?: (event: string, handler: AccessListener) => void;
  on?: (event: string, handler: AccessListener) => void;
}

// What an arm varies about the controller it stands up. Every member has a default, so an arm names only what it reads or records.
export interface ControllerDoubleOptions {

  client?: ControllerClientDouble;
  config?: AccessControllerOptions;
  events?: ControllerEventsDouble;
  getDeviceName?: AccessController["getDeviceName"];
  hasFeature?: AccessController["hasFeature"];
  id?: ControllerIdentity;
  // Merged over a silent log, so an arm names only the channel it reads and hears nothing from the rest.
  log?: Partial<HomebridgePluginLogging>;
  login?: () => Promise<AccessLoginOutcome>;
  mqtt?: TestMqttClient;
  mqttPublish?: AccessController["mqttPublish"];
  name?: string;
  platform?: AccessPlatform;
  reclaimClaims?: () => MembershipClaims | undefined;
  reclaimKeys?: ControllerOwnershipKeys;
  resolveDeviceModel?: (device: AccessStateDevice) => string;
  shutdown?: () => Promise<void>;
  signal?: AbortSignal;
  spawnLoop?: (title: string, loop: () => Promise<void>) => void;
}

/* Stand up the controller as a device or the platform reads it: every member the plugin reads, defaulted, with each derived member deriving from the same resolved
 * one the real controller derives it from - the identity comes from the same policy function the real controller answers by, so a double an arm gives no identity
 * to answers by its configured address exactly as a controller reached with an API token alone does, and the ownership key answers the reclaim keys. An arm's
 * override always wins, so an arm names the one fact its question is about and inherits the rest.
 *
 * Each double-typed dependency is widened once here, and the surface once at the return: the client, the event rail, and the broker are classes carrying
 * private state nothing structural satisfies, and so is the controller itself. Every cast this factory needs lives here and at no site that stands a
 * controller up.
 *
 * @param options - What the arm varies; see {@link ControllerDoubleOptions}.
 *
 * @returns The controller double, typed as the controller.
 */
export function makeControllerDouble(options: ControllerDoubleOptions = {}): AccessController {

  const config = options.config ?? { address: "1.2.3.4" };
  const id = options.id ?? controllerIdentity({ address: config.address });
  const mqtt = options.mqtt ?? null;
  const platform = options.platform ?? makePlatformDouble();
  const resolveDeviceModel = options.resolveDeviceModel ?? deviceModel;
  const surface: ControllerSurface = {

    client: { capabilities: { mode: "credential" }, connection: { isLost: false }, doorStates: new Map<string, AccessDoorStateEntry>(), official: null,
      on: (): Disposable => ({ [Symbol.dispose]: (): void => undefined }),
      state: { snapshot: (): unknown => ({ devices: new Map(), doors: new Map() }) }, transport: null,
      ...options.client } as unknown as AccessClient,
    config,
    events: { emitPacket: (): void => undefined, off: (): void => undefined, on: (): void => undefined, ...options.events } as unknown as AccessEvents,
    getDeviceName: options.getDeviceName ?? ((): string => "Test Hub [UA Hub]"),
    hasFeature: options.hasFeature ?? ((option: string, device?: DecoratedSerial): boolean => platform.featureOptions.test(option, device, id)),
    id,
    // The controller's verdict as the real getter reads it, so an arm moves it through the connection its client holds rather than by naming an answer of its own.
    get isAvailable(): boolean {

      return !this.signal.aborted && !this.client.connection.isLost;
    },
    log: { ...silentLog(), ...options.log },
    login: options.login ?? (async (): Promise<AccessLoginOutcome> => "reporting"),
    mqtt: mqtt as unknown as Nullable<MqttClient>,
    mqttPublish: options.mqttPublish ?? ((topic, payload, init): void => mqtt?.publishGuarded(topic, payload, init)),
    name: options.name ?? "Test Controller",
    ownershipKey: config.address,
    platform,
    reclaimClaims: options.reclaimClaims ?? ((): MembershipClaims | undefined => undefined),
    reclaimKeys: options.reclaimKeys ?? { currentKey: config.address, priorKey: undefined },
    resolveDeviceModel,
    shutdown: options.shutdown ?? (async (): Promise<void> => undefined),
    signal: options.signal ?? new AbortController().signal,
    spawnLoop: options.spawnLoop ?? ((): void => undefined)
  };

  return surface as unknown as AccessController;
}

// The client double.

/**
 * The record a client handle reads for an identity, by unifi-access's own registry rule over a state: a hub view answers a hub record driving exactly one door, an
 * access-point view answers a door the library splits out of a hub driving several, and a device view answers any record the state holds. A view whose rule no
 * longer holds answers nothing, which is how the library's own handle reads once its record has moved on, so a double built over this goes dead exactly when the
 * library's handle would.
 *
 * @param state - The state to read.
 * @param id    - The record identity the handle answers for.
 * @param view  - Which of the client's handle lookups is asked.
 *
 * @returns The record the view reads, or `undefined` where the library would answer no handle.
 */
export function handleRecord(state: AccessState, id: string, view: "accessPoint" | "device" | "hub"): AccessStateDevice | undefined {

  switch(view) {

    case "accessPoint":

      return selectAccessPoints(state).find(door => door.unique_id === id);

    case "device":

      return state.devices.get(id);

    default: {

      const record = state.devices.get(id);

      return ((record !== undefined) && isHub(record) && ([...hubDoorScopes(record, state.doors).take(2)].length === 1)) ? record : undefined;
    }
  }
}

/* The client double a controller is stood up over: the members the controller reads on a connected client, and the ones its login path touches - the event
 * bridge's subscription, the controller's name, the published API where an arm supplies one, the live door states a hub reads its door from, and the disposal a
 * disabled controller performs. What varies between harnesses is injected; everything else is the same inert stub, so an arm that drives a real login() reaches the
 * membership seed and the removal gate over the caller's own store.
 */
export function makeClientDouble(options: { connection?: unknown; controllerInfo: Record<string, unknown> | null; controllerName?: string;
  handles?: Map<string, unknown>; official?: OfficialApi | null; onDispose?: () => void; store: ReturnType<typeof createStateStore>; }): AccessClient {

  /* The handles an arm named, by the record identity each one answers for, each answered only through the lookup the library would answer it through at that
   * moment. An arm naming none answers no handle at all, which is what keeps every other arm's adoption stopping short of a constructed device - the state they are
   * about is the accessory list rather than what hangs off it.
   */
  const handled = (id: string, view: "accessPoint" | "device" | "hub"): unknown => {

    return (handleRecord(options.store.snapshot(), id, view) === undefined) ? undefined : options.handles?.get(id);
  };

  return {

    accessPoint: (id: string): unknown => handled(id, "accessPoint"),
    // A connection that reads healthy and yields nothing unless an arm supplies one it drives, which is what keeps every other arm's observer inert.
    connection: options.connection ?? { isHealthy: true, isLost: false, observe: async function *(): AsyncGenerator {

      // Nothing transitions in these arms.
    } },
    controllerInfo: options.controllerInfo,
    controllerName: options.controllerName ?? "Test Controller",
    device: (id: string): unknown => handled(id, "device"),
    get doorStates(): AccessState["doorStates"] {

      return selectDoorStates(options.store.snapshot());
    },
    hub: (id: string): unknown => handled(id, "hub"),
    official: options.official ?? null,
    on: (): Disposable => ({ [Symbol.dispose]: (): void => undefined }),
    state: options.store,
    [Symbol.asyncDispose]: async (): Promise<void> => options.onDispose?.()
  } as unknown as AccessClient;
}
