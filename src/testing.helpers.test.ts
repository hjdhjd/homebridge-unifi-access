/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * testing.helpers.test.ts: Tests for the shared fixture builders.
 *
 * A builder is code, and a defect in one would corrupt every arm that seeds a document or a record through it without any of them going red for a reason a reader
 * could trace. So each builder is held to what production code is held to: the populated set it answers with, the precedence an override takes over a default, and
 * a distinguishing input per arm that a builder ignoring the option could not coincide with.
 */
/* eslint-disable camelcase */
import { ACCESSORY_SAVE_WINDOW_MS, FeatureOptions } from "homebridge-plugin-utils";
import { ACCESS_WEBHOOK_PORT, PLATFORM_NAME, PLUGIN_NAME } from "./settings.ts";
import type { AccessBootstrapConfig, AccessDoorConfig, OfficialApi } from "unifi-access";
import { ROOT_ID, buildingTopology, configRows, doorsTopology, gatePort, gatePorts, hubRecord, labeledLines, makeClientDouble, makeControllerDouble,
  makePlatformDouble, makeTestAccessory, makeTestApi, readerRecord, savesOn } from "./testing.helpers.ts";
import { TestClock, TestMqttClient, TestMqttClientFactory, capturingLog, silentLog } from "homebridge-plugin-utils/testing";
import { createStateStore, gateSetup } from "unifi-access";
import type { AccessAccessory } from "./types.ts";
import assert from "node:assert/strict";
import { controllerIdentity } from "./policy.ts";
import test from "node:test";

// A broker configuration as a controller hands it to its factory: the refused local broker, the plugin's topic prefix, and a log that says nothing.
function brokerConfig(): { brokerUrl: string; log: ReturnType<typeof silentLog>; topicPrefix: string } {

  return { brokerUrl: "mqtt://127.0.0.1:1", log: silentLog(), topicPrefix: "unifi/access" };
}

// The doors a topology document carries, read off the one floor doorsTopology builds them on.
function doorsOf(topology: AccessBootstrapConfig): AccessDoorConfig[] {

  return topology.floors?.[0]?.doors ?? [];
}

test("buildingTopology places every device it is handed in the building's own device group, under the shared root", () => {

  const devices = [ { unique_id: "device1" }, { unique_id: "device2" } ];
  const topology = buildingTopology(devices);

  // Two devices rather than one: a builder that took only the first, or that gave each device a group of its own, would read differently here.
  assert.deepEqual(topology.device_groups, [devices], "every device belongs to the building's one device group, in the order it was given");

  // A building document that grew a floor would seed doors nothing asked for, and the arms that read this shape are about hardware serving no door at all.
  assert.deepEqual(topology.floors, [], "a building document carries no floors");
  assert.equal(topology.unique_id, ROOT_ID, "the document roots at the shared building identity");
});

test("doorsTopology gives each door its own device group rather than one shared slot", () => {

  const first = [{ unique_id: "device1" }];
  const second = [{ unique_id: "device2" }];

  /* Two doors, with distinct identities and distinct device lists. A single door cannot tell a per-door map from a hardcoded slot: a builder that put every
   * device under the first door, or that gave both doors the same group, passes a one-door arm and fails this one.
   */
  const doors = doorsOf(doorsTopology([ { devices: first, id: "door1" }, { devices: second, id: "door2" } ]));

  assert.deepEqual(doors.map(door => door.unique_id), [ "door1", "door2" ], "each entry becomes its own door, in the order it was given");
  assert.deepEqual(doors[0]?.device_groups, [[{ location_id: "door1", unique_id: "device1" }]], "the first door serves only the hardware handed to it");
  assert.deepEqual(doors[1]?.device_groups, [[{ location_id: "door2", unique_id: "device2" }]], "and the second serves only its own");
});

test("doorsTopology places each record at the door it hangs off, unless the record names a location of its own", () => {

  const doors = doorsOf(doorsTopology([{ devices: [ { unique_id: "device1" }, { location_id: ROOT_ID, unique_id: "device2" } ], id: "door1" }]));

  // A captured record under a door names that door, which is what a hub binding no port drives, while a record placed elsewhere keeps the location it names.
  assert.deepEqual(doors[0]?.device_groups, [[ { location_id: "door1", unique_id: "device1" }, { location_id: ROOT_ID, unique_id: "device2" } ]]);
});

test("doorsTopology names a door after its identity by default and carries a supplied name into both names a door has", () => {

  const doors = doorsOf(doorsTopology([ { devices: [], id: "door1" }, { devices: [], id: "door2", name: "Side Gate" } ]));
  const [ first, second ] = doors;

  assert.ok(first, "the first entry must become a door");
  assert.equal(first.name, "Door door1", "a door with no name of its own is named after its identity");
  assert.equal(first.full_name, "Door door1", "and its full name reads the same");

  // "Side Gate" is a spelling the default cannot produce, so a builder that ignored the option would read "Door door2" on both members below.
  assert.ok(second, "the second entry must become a door");
  assert.equal(second.name, "Side Gate", "a supplied name is what the door carries");
  assert.equal(second.full_name, "Side Gate", "and its full name reads the same");
});

test("configRows yields one row per entry, addressed to the default device under the default tag", () => {

  // The two entries report different readings, so a builder that carried one value onto every row would go red rather than coincide with the expectation.
  assert.deepEqual(configRows({ entries: { "input_state_rel": "on", "input_state_rex": "off" } }), [

    { device_id: "device1", key: "input_state_rel", tag: "input_state", value: "on" },
    { device_id: "device1", key: "input_state_rex", tag: "input_state", value: "off" }
  ], "each entry becomes one whole row, in the order it was given");
});

test("configRows honors a supplied device and tag on every row it yields", () => {

  /* The tag is deliberately something other than the default, so an assertion expecting it can never pass by coinciding with what the builder falls back to, and
   * the device identity is likewise not the one the shared hub record carries.
   */
  assert.deepEqual(configRows({ deviceId: "74acb9d55b9c", entries: { "wiring_state_rel-neg": "on", "wiring_state_rel-pos": "on" }, tag: "wiring" }), [

    { device_id: "74acb9d55b9c", key: "wiring_state_rel-neg", tag: "wiring", value: "on" },
    { device_id: "74acb9d55b9c", key: "wiring_state_rel-pos", tag: "wiring", value: "on" }
  ], "both options reach every row");
});

test("configRows yields nothing at all for an empty set of entries", () => {

  assert.deepEqual(configRows({ entries: {} }), [], "a census that mentioned nothing is an empty row list");
});

test("hubRecord with no overrides carries exactly the members every suite that seeds one agrees on", () => {

  /* Whole-object equality rather than a member-by-member read. The point of the default is that it is the smallest set, so a default that carried one member more
   * would silently change what an arm reads in a suite that deliberately left that member out, and only a bounded comparison catches that.
   */
  assert.deepEqual(hubRecord(), { capabilities: ["is_hub"], device_type: "UAH", is_managed: true, mac: "aabbccddee01", name: "Test Hub",
    unique_id: "device1" }, "the shared hub default is the agreed set and nothing besides");
});

test("readerRecord with no overrides carries exactly the members every suite that seeds one agrees on", () => {

  assert.deepEqual(readerRecord(), { capabilities: ["is_reader"], device_type: "UA-G2-PRO", is_managed: true, mac: "aabbccddee02", name: "Test Reader",
    unique_id: "reader1" }, "the shared reader default is the agreed set and nothing besides");

  // Absence stated as precisely as presence: a reader that carried a hub identity by default would hang every suite's readers off a hub none of them named.
  assert.ok(!("connected_uah_id" in readerRecord()), "the hub a reader hangs off is a caller's override rather than a default");
});

test("an override restates a defaulted member's value rather than being buried under the default", () => {

  /* A spelling no default carries. A builder that spread its defaults over the overrides instead of under them would answer "Test Hub" and "Test Reader" here
   * while still carrying the right number of members, so a key count could not tell the two orders apart and a value read can.
   */
  assert.equal(hubRecord({ name: "Plain Hub" }).name, "Plain Hub", "the hub record reads the name it was handed");
  assert.equal(readerRecord({ name: "Side Reader" }).name, "Side Reader", "and the reader record reads its own");
});

test("an override for a member no default carries lands on the record as a new member", () => {

  const hub = hubRecord({ connected_uah_id: "device1" });

  assert.equal(hub.connected_uah_id, "device1", "a member outside the agreed set is added rather than dropped");
  assert.equal(hub.name, "Test Hub", "and the members the default does carry are left where they were");
});

test("gatePort writes a gate's button setup as the rows unifi-access reads it from, beside the relay, and writes no row an arm did not name", () => {

  // Each setup the controller's device definition names, read back through the library's own reader, so a builder writing a row under any other name reads as none.
  const setups = [

    { expected: { mode: "1_1" }, setup: { closeAction: "by_operator", driveway: "single" } },
    { expected: { mode: "1_2" }, setup: { closeAction: "by_operator", driveway: "double" } },
    { expected: { mode: "2_1" }, setup: { closeAction: "by_gate" } },
    { expected: { buttons: 3, mode: "2_2" }, setup: { buttons: 3, closeAction: "by_user" } },
    { expected: { mode: "not_setup" }, setup: { closeAction: "" } }
  ];

  for(const { expected, setup } of setups) {

    assert.deepEqual(gateSetup(hubRecord({ device_type: "UGT", extensions: [gatePort({ doorId: "door1", port: "port1", relayKey: "output_oper1_relay", setup })] })),
      expected, JSON.stringify(setup));
  }

  // The relay row keeps its own tag ahead of the setup rows, and a binding naming no setup carries the relay alone, or no rows at all without a relay.
  assert.deepEqual(gatePort({ doorId: "door1", relayKey: "output_oper1_relay", setup: { buttons: "2" } })["target_config"], [
    { config_key: "relay_key", config_tag: "device_info", config_value: "output_oper1_relay" },
    { config_key: "manually_action_button_number", config_tag: "device_setting", config_value: "2" } ]);
  assert.deepEqual(gatePort({ doorId: "door1", relayKey: "output_oper1_relay" })["target_config"],
    [{ config_key: "relay_key", config_tag: "device_info", config_value: "output_oper1_relay" }]);
  assert.equal("target_config" in gatePort({ doorId: "door1" }), false);
});

test("every call builds its own document and record, so no two callers share nested state", () => {

  const records = [ hubRecord(), hubRecord() ];
  const topologies = [ buildingTopology([]), buildingTopology([]) ];

  /* Reference inequality, which is what a module-level default spread into every result would fail. Two callers holding one array is the defect that would let an
   * arm mutating its own fixture move a fixture in a file it never reads.
   */
  assert.notEqual(records[0]?.capabilities, records[1]?.capabilities, "two records must not share one capabilities array");
  assert.notEqual(topologies[0]?.device_groups, topologies[1]?.device_groups, "and two documents must not share one device group");
});

test("makePlatformDouble with no options answers every member a suite stands its devices up over", async () => {

  const platform = makePlatformDouble();

  /* The whole defaulted set rather than the members one arm happens to name. A device suite states only what its own question is about and inherits everything
   * else from here, so a default drifting would redden an arm in a suite three files away, for a reason that file gives its reader no sign of.
   */
  assert.deepEqual(platform.accessories, [], "a bare platform has adopted nothing");
  assert.ok(platform.clock instanceof TestClock, "its clock is the virtual one every deadline an arm advances is armed on");
  assert.equal(platform.clock.now(), 0, "seeded at the clock double's own start, so an arm's cadence arithmetic begins at zero");
  assert.deepEqual(platform.config, { controllers: [], options: [] }, "the configuration names no controller and carries no option entry");
  assert.ok(platform.featureOptions instanceof FeatureOptions, "the feature engine is the plugin's own rather than a stub answering a fixed verdict");
  assert.equal(platform.featureOptions.test("Device.SyncName"), false, "and an engine seeded with nothing resolves the catalog default");
  assert.equal(await platform.localAddressFor("any host"), "10.0.0.7", "the local address answers one string whatever host it is asked about");

  /* Each channel is read through a local whose type says nothing about the answer, so what the assertion below compares is the value the default hands back
   * rather than the void the platform's own log type states.
   */
  const channels: ((message: string) => unknown)[] = [ platform.log.error, platform.log.info, platform.log.warn ];

  for(const channel of channels) {

    assert.equal(channel("swallowed"), undefined, "each of the three channels the logging composition reads swallows what it is handed and answers nothing");
  }

  assert.equal(platform.signal.aborted, false, "the plugin's lifetime is live, so nothing an arm stands up is torn down before it runs");

  /* The MQTT factory is homebridge-plugin-utils' test factory, so a controller naming a broker over a bare double builds a recording double and reaches no broker.
   * The signal handed here has already aborted, so the double answered has already ended, with nothing left open behind the row.
   */
  assert.ok(platform.mqttFactory(brokerConfig(), { signal: AbortSignal.abort() }) instanceof TestMqttClient,
    "a broker configuration over the default factory answers a recording double rather than a client of its own");

  // Asking for a webhook listener says there is none rather than answering a silent one.
  assert.throws((): void => {

    platform.webhookListener();
  }, { message: "This platform double carries no webhook listener." });
  assert.equal(platform.webhookPort, ACCESS_WEBHOOK_PORT, "and the webhook port is the plugin's own, whatever that constant is set to");
});

test("every option given to makePlatformDouble reaches the member it names, over the default that member would otherwise carry", async () => {

  const aborted = new AbortController();
  const clock = new TestClock(5);
  const engine = makePlatformDouble().featureOptions;
  const handed = makeTestApi();
  const held: AccessAccessory[] = [makeTestAccessory("Held")];
  const listener = (): never => {

    throw new Error("This arm's listener.");
  };
  const log = capturingLog();
  const mqttFactory = new TestMqttClientFactory().create;

  aborted.abort();

  /* Every value here differs from the default its member would otherwise carry, so a factory that dropped any one option could not coincide with the reading
   * below. The engine and the entries are handed over together because the one rule between them is which of the two wins.
   */
  const platform = makePlatformDouble({ accessories: held, api: handed, clock,
    config: { controllers: [{ address: "5.6.7.8" }], options: ["Enable.Device.SyncName"] }, entries: ["Enable.Device.SyncName"], featureOptions: engine,
    localAddressFor: async (): Promise<string> => "192.0.2.9", log, mqttFactory, signal: aborted.signal, webhookListener: listener, webhookPort: 4242 });

  platform.log.warn("w");

  assert.equal(platform.accessories, held, "the accessory list is the arm's own object rather than a copy, so an entry made here is one the arm can read");
  assert.equal(platform.api, handed, "and the Homebridge api is that arm's object whole, so whatever it hangs a device's reads off reaches that device");
  assert.equal(platform.clock, clock, "the clock is the one the arm holds, which is what lets an advance here reach a deadline armed there");
  assert.equal(platform.clock.now(), 5, "seeded where the arm seeded it");
  assert.deepEqual(platform.config, { controllers: [{ address: "5.6.7.8" }], options: ["Enable.Device.SyncName"] }, "the configuration reads back as it was given");
  assert.equal(platform.featureOptions, engine, "an engine handed over is the engine the platform answers by");
  assert.equal(platform.featureOptions.test("Device.SyncName"), false, "and it outranks the entries beside it, which would have resolved this option true");
  assert.equal(makePlatformDouble({ entries: ["Enable.Device.SyncName"] }).featureOptions.test("Device.SyncName"), true,
    "while entries with no engine beside them reach the engine the factory builds");
  assert.equal(await platform.localAddressFor("any host"), "192.0.2.9", "the local address answers what the arm resolves rather than the default one");
  assert.deepEqual(log.entries, [{ level: "warn", message: "w", params: [] }], "a line said at warning level reaches the arm's logger, on the channel it was said on");
  assert.equal(platform.mqttFactory, mqttFactory, "the MQTT factory is the arm's own, so the controllers over this double build their clients through it");
  assert.equal(platform.signal, aborted.signal, "the lifetime is the arm's own signal");
  assert.equal(platform.signal.aborted, true, "torn down already, which no freshly built default could answer");

  // The webhook listener is the arm's factory rather than the one that says there is none.
  assert.throws((): void => {

    platform.webhookListener();
  }, { message: "This arm's listener." });
  assert.equal(platform.webhookPort, 4242, "the webhook port is the number the arm named");
});

test("the accessory entry and exit of makePlatformDouble reach the api calls and the list the arm holds, and neither saves the cache on its own account", () => {

  const a = makeTestAccessory("A");
  const b = makeTestAccessory("B");
  const api = makeTestApi();
  const held: AccessAccessory[] = [];

  // Every entry and exit Homebridge accepted, in the order it accepted them: the names each was made under, the accessories it named, and which way it went.
  const calls = (): { platformName: string; pluginName: string; targets: string[]; verb: string }[] => api.calls.flatMap((call) => {

    if((call.kind !== "register") && (call.kind !== "unregister")) {

      return [];
    }

    return [{ platformName: call.platformName, pluginName: call.pluginIdentifier, targets: call.accessories.map((target): string => target.UUID), verb: call.kind }];
  });
  const platform = makePlatformDouble({ accessories: held, api });

  platform.registerAccessory(a);

  assert.deepEqual(calls(), [{ platformName: PLATFORM_NAME, pluginName: PLUGIN_NAME, targets: [a.UUID], verb: "register" }],
    "an adoption announces exactly the arriving accessory, under the plugin's own names");
  assert.deepEqual(held, [a], "which is the list the arm reads afterward");

  platform.registerAccessory(b);

  assert.deepEqual(held, [ a, b ], "a second adoption joins the list in the order they arrived");

  platform.unregisterAccessory(a);

  assert.deepEqual(calls().at(-1), { platformName: PLATFORM_NAME, pluginName: PLUGIN_NAME, targets: [a.UUID], verb: "unregister" },
    "a retirement names the accessory it was handed rather than the one that arrived last");
  assert.equal(calls().length, 3, "one api call per entry and per exit, and none besides");
  assert.deepEqual(held, [b], "so the arm's list holds the one that stayed");

  platform.unregisterAccessory(a);

  assert.equal(calls().length, 3, "retiring an accessory the list does not hold reaches no api call at all, which is what makes a repeated retirement harmless");
  assert.deepEqual(held, [b], "with the list left where it was");

  /* Homebridge writes its cache as it handles a registration or an unregister, so the real platform saves nothing of its own on an entry or an exit, and the double
   * may not. The persistence is flushed first, so a save an entry or an exit had only marked shows here as surely as one it made at once.
   */
  platform.persistence.flush();

  assert.deepEqual(savesOn(api), [], "neither an entry nor an exit saves the cache itself");

  const bare = makePlatformDouble();

  bare.registerAccessory(a);

  assert.deepEqual(bare.accessories, [a], "a double given no api and no list of its own adopts into the list it built");

  bare.unregisterAccessory(a);

  assert.deepEqual(bare.accessories, [], "and retires from that one, through the API double it built for itself");
});

test("the persistence of makePlatformDouble saves on the arm's api once a window closes on the arm's clock, and an exit inside the window drops its save", () => {

  const api = makeTestApi();
  const clock = new TestClock();
  const kept = makeTestAccessory("Kept");
  const leaving = makeTestAccessory("Leaving");
  const platform = makePlatformDouble({ api, clock });

  platform.registerAccessory(kept);
  platform.registerAccessory(leaving);
  platform.persistence.persist(kept);
  platform.persistence.persist(leaving);

  assert.equal(clock.nextDeadline, clock.monotonic() + ACCESSORY_SAVE_WINDOW_MS,
    "the first mark opens a window on the clock the arm holds, which is what an advance there reaches");

  // The accessory leaves inside the window, the moment a save could otherwise return it to the cache once it had gone.
  platform.unregisterAccessory(leaving);
  clock.advance(ACCESSORY_SAVE_WINDOW_MS);

  assert.deepEqual(savesOn(api), [[kept.UUID]], "the window's one save reaches the arm's api, naming the accessory that stayed and not the one that left");
});

test("makeControllerDouble with no options answers the members the plugin reads from a token-only controller", async () => {

  const controller = makeControllerDouble();

  /* The default double stands in for a controller reached with an API token alone, which never learns a serial and answers by its configured address repaired
   * into a scope identifier. Reading the derived members rather than the address alone is what proves the factory derives them the way the controller does.
   */
  assert.equal(controller.id, "1-2-3-4", "the default double answers by its configured address in the scope form, as a token-only controller does");
  assert.equal(controller.ownershipKey, "1.2.3.4", "while the key it stamps its accessories with is that same address raw");
  assert.deepEqual(controller.reclaimKeys, { currentKey: "1.2.3.4", priorKey: undefined }, "with no prior key, because it has answered by no other one");
  assert.equal(controller.reclaimClaims(), undefined, "a controller with no live client claims nothing");
  assert.equal(await controller.login(), "reporting", "and it logs in as one that serves its membership");
  assert.equal(controller.name, "Test Controller", "the name every suite's log prefix is composed from");
  assert.equal(controller.mqtt, null, "and there is no broker until an arm hands one over");

  /* The members a device reads on its own paths, which no arm names because every arm inherits them. The model derivation is read against inputs a default
   * answering one fixed thing could not coincide with, and the loop spawner check asserts the default's no-op behavior.
   */
  assert.equal(controller.signal.aborted, false, "the controller's own lifetime is live");
  assert.equal(controller.client.connection.isLost, false, "its client reports a connection it has not lost");
  assert.equal(controller.isAvailable, true, "which is the half of a device's availability its controller answers for");
  assert.equal(controller.client.doorStates.size, 0, "and it knows no door state until an arm seeds one");
  assert.equal(controller.platform.webhookPort, ACCESS_WEBHOOK_PORT, "the platform underneath is a default double of the plugin's own shape");
  assert.deepEqual(controller.config, { address: "1.2.3.4" }, "and the configuration a device composes its own requests from carries the default address");
  assert.equal(controller.resolveDeviceModel(hubRecord()), "UA Hub", "the model is the plugin's own derivation");
  assert.equal(controller.resolveDeviceModel(readerRecord()), "UA-G2-PRO", "which two records of different hardware prove and one could not");

  let ran = false;

  controller.spawnLoop("a loop", async (): Promise<void> => {

    ran = true;
  });

  assert.equal(ran, false, "a loop handed to the default spawner never runs, so no arm that asked for none has state moved under it");

  /* The device name is the same string whatever record it is handed, which is the point of the default: an Enterprise hub resolves to another model entirely
   * through the real derivation, and every arm reading a log prefix expects this one string for the record its device was stood up on.
   */
  assert.equal(controller.getDeviceName(hubRecord({ device_type: "UAH-Ent" })), "Test Hub [UA Hub]", "the device name ignores the record and answers the fixed one");
});

test("an identity and an address given to makeControllerDouble reach the members derived from them", () => {

  const controller = makeControllerDouble({ config: { address: "5.6.7.8" }, id: controllerIdentity({ address: "5.6.7.8", mac: "aa:bb:cc:dd:ee:ff" }) });

  // An address no default carries and an identity beside it, so a factory ignoring either option could not coincide with both readings.
  assert.equal(controller.id, "AABBCCDDEEFF", "a MAC address given to the identity composition wins over the address, as the real controller resolves it");
  assert.equal(controller.ownershipKey, "5.6.7.8", "while the ownership key is the configured address whatever the identity says");
  assert.equal(controller.config.address, "5.6.7.8", "and the configuration it carries is the one handed over rather than a literal it composed");
  assert.equal(controller.reclaimKeys.currentKey, "5.6.7.8", "and the key it answers by now is that address rather than the default one");

  /* The feature test reads the platform double's own engine rather than an answer the factory decided, so one option reads both ways: the catalog default against a
   * bare platform, and the enabled answer against a platform seeded with the entry that enables it.
   */
  assert.equal(controller.hasFeature("Device.SyncName"), false, "a controller over a bare platform answers the catalog default");
  assert.equal(makeControllerDouble({ platform: makePlatformDouble({ entries: ["Enable.Device.SyncName"] }) }).hasFeature("Device.SyncName"), true,
    "and one over a seeded platform answers what that engine resolves");
});

test("a publish through makeControllerDouble reaches the broker it was given and nothing when it has none", () => {

  const mqtt = new TestMqttClient();
  const controller = makeControllerDouble({ mqtt });

  controller.mqttPublish("t", "p");

  assert.deepEqual(mqtt.published, [{ payload: "p", retain: false, topic: "t" }], "the publish chokepoint hands the broker exactly what it was called with");

  // A double standing up without a broker publishes into nothing rather than throwing, which is what lets every arm that never mentions MQTT build one bare.
  makeControllerDouble().mqttPublish("t", "p");
});

test("makeClientDouble answers a healthy client over the store it is handed, inert unless an arm hands it more", async () => {

  const store = createStateStore({});
  const client = makeClientDouble({ controllerInfo: null, store });

  assert.equal(client.state, store, "the state is the arm's own store, so what the arm dispatches is what a login reads");
  assert.equal(client.connection.isHealthy, true, "its connection reads healthy");
  assert.equal(client.connection.isLost, false, "and not lost");
  assert.deepEqual(await client.connection.observe().next(), { done: true, value: undefined }, "and yields no transition, so an observer over it stays inert");
  assert.equal(client.controllerInfo, null, "it carries the controller document it was handed, here none");
  assert.equal(client.controllerName, "Test Controller", "and the controller name every suite's log prefix is composed from");
  assert.equal(client.official, null, "it offers no published API an arm did not hand over");
  assert.equal(client.hub("device1"), undefined, "and answers no handle for an identity no arm named");

  await assert.doesNotReject(client[Symbol.asyncDispose](), "its disposal is a no-op");

  /* Every member an arm can hand over, each a value no default could coincide with: a connection reading lost, a controller document, a handle under one identity, a
   * published API, and a disposal the arm counts.
   */
  const connection = { isHealthy: false, isLost: true };
  const controllerInfo = { host: { mac: "112233445566" } };
  const handle = { config: hubRecord() };
  const official = { webhooks: {} } as unknown as OfficialApi;

  let disposals = 0;

  // The handle's hub drives a door, which is what the hub lookup answers by.
  store.applyRefreshDocuments({ controller: null, topology: doorsTopology([{ devices: [hubRecord({ location_id: "door1" })], id: "door1" }]) });

  const handed = makeClientDouble({ connection, controllerInfo, handles: new Map([[ "device1", handle ]]), official, onDispose: (): void => { disposals++; }, store });

  assert.equal(handed.connection, connection, "a connection the arm hands over is the one the client answers with");
  assert.equal(handed.controllerInfo, controllerInfo, "as is its controller document");
  assert.equal(handed.hub("device1"), handle, "and the handle it named, under the identity it named it by");
  assert.equal(handed.official, official, "and the published API");

  await handed[Symbol.asyncDispose]();

  assert.equal(disposals, 1, "and a disposal reaches the arm's own count, once");
});

test("makeClientDouble answers a handle only through the lookup unifi-access answers it through, and goes dead where the library's handle would", () => {

  const store = createStateStore({});
  const handles = new Map<string, unknown>([ [ "device1", { view: "hub" } ], [ "ext-port1", { view: "port 1" } ], [ "ext-port2", { view: "port 2" } ],
    [ "reader1", { view: "reader" } ] ]);
  const client = makeClientDouble({ controllerInfo: null, handles, store });
  const seed = (extensions: Record<string, unknown>[]): void => store.applyRefreshDocuments({ controller: null, topology: doorsTopology([
    { devices: [ hubRecord({ device_type: "UGT", extensions, location_id: ROOT_ID }), readerRecord({ location_id: "door1" }) ], id: "door1" },
    { devices: [], id: "door2" } ]) });

  // A hub driving one door answers through the hub lookup alone, and a reader through the device lookup alone.
  seed([gatePort({ doorId: "door1", port: "port1" })]);

  assert.equal(client.hub("device1"), handles.get("device1"));
  assert.equal(client.accessPoint("device1"), undefined);
  assert.equal(client.hub("reader1"), undefined);
  assert.equal(client.device("reader1"), handles.get("reader1"));

  // Driving two doors, the hub's own view goes dead and each door answers through the access-point lookup by its own identity.
  seed(gatePorts({ pedestrian: { name: "Walkway", unique_id: "door2" }, vehicle: { name: "Driveway", unique_id: "door1" } }));

  assert.equal(client.hub("device1"), undefined);
  assert.equal(client.accessPoint("ext-port1"), handles.get("ext-port1"));
  assert.equal(client.accessPoint("ext-port2"), handles.get("ext-port2"));

  // Driving none, nothing answers for the hub or for either of its doors.
  seed([]);

  assert.equal(client.hub("device1"), undefined);
  assert.equal(client.accessPoint("ext-port1"), undefined);
});

test("labeledLines renders every captured line after the level it was said at, in the order the lines were said", () => {

  const log = capturingLog();

  log.warn("Retrying in %d seconds.", 30);
  log.error("Unable to reach %s.", "the controller");
  log.debug("Raw.");

  assert.deepEqual(labeledLines(log.entries), [ "warn: Retrying in 30 seconds.", "error: Unable to reach the controller.", "debug: Raw." ],
    "each line carries its level and its rendered parameters, and the levels interleave as they were said");
  assert.deepEqual(labeledLines(log.entries.slice(1)), [ "error: Unable to reach the controller.", "debug: Raw." ], "and a slice renders only what it holds");
  assert.deepEqual(labeledLines([]), [], "while nothing captured renders nothing");
});
