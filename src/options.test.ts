/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * options.test.ts: Tests for the feature option catalog's metadata channel and its documentation scope hooks.
 *
 * The completeness sweep drives the REAL catalog rather than a fixture of its own, which is what makes it meaningful: a capability flag added to an option
 * without prose to describe it fails this suite rather than surfacing in the published reference as a raw wire key. The model vocabulary needs no such sweep
 * because it is a closed union the compiler already holds the map to.
 */
import { ALL_CHOICES, FeatureOptions, buildCatalogIndex } from "homebridge-plugin-utils";
import { accessMethodChoices, doorServiceChoices, hubSensorChoices, hubSensorModels, logEventChoices } from "./policy.ts";
import { describeCategoryScope, describeOptionScope, featureOptionCategories, featureOptions } from "./options.ts";
import { ACCESS_WEBHOOK_PORT } from "./settings.ts";
import type { AccessFeatureOption } from "./options.ts";
import assert from "node:assert/strict";
import test from "node:test";

// The catalog entry a category and option name address, asserted to exist so each check below reads an entry rather than a nullable one.
function entryFor(category: string, name: string): AccessFeatureOption {

  const entry = (featureOptions[category] ?? []).find(option => option.name === name);

  assert.ok(entry, "the catalog should declare " + category + "." + name);

  return entry;
}

// Every capability flag the live catalog gates anything on, options and categories alike, deduplicated.
function configuredCapabilities(): string[] {

  const flags = new Set<string>();

  for(const category of featureOptionCategories) {

    for(const flag of category.meta?.hasCapability ?? []) {

      flags.add(flag);
    }
  }

  for(const entries of Object.values(featureOptions)) {

    for(const entry of entries) {

      for(const flag of entry.meta?.hasCapability ?? []) {

        flags.add(flag);
      }
    }
  }

  return [...flags];
}

test("every capability the catalog gates on has documentation prose", () => {

  const flags = configuredCapabilities();

  assert.ok(flags.length > 0, "the sweep is only meaningful against a catalog that actually gates on capabilities");

  for(const flag of flags) {

    // The hook falls back to the raw key for a flag the map does not carry, so the suffix rendering the key verbatim is exactly what an unmapped flag looks like.
    const rendered = describeOptionScope({ default: true, description: "", meta: { hasCapability: [flag] }, name: "Probe" });

    assert.ok(rendered, flag + " should render a scope suffix");
    assert.ok(!rendered.includes(" <BR>*Supported on " + flag + ".*"), flag + " should resolve to prose rather than surfacing as a raw capability key");
  }
});

test("the doorbell family is gated on the doorbell capability", () => {

  for(const name of [ "Doorbell", "Doorbell.DoorGuards", "Doorbell.Trigger" ]) {

    assert.deepEqual(entryFor("Hub", name).meta, { hasCapability: ["door_bell"] }, "Hub." + name + " declares the doorbell capability and nothing else");
  }
});

test("a UA Gate's doors are each a hub of their own, so no option addresses one door of a gate from the other", () => {

  // Each door of a gate is its own accessory, carrying every hub option under its own identity, so the options that reached the second door through the first are gone.
  for(const name of [ "SideDoor", "SideDoor.Lock.Trigger" ]) {

    assert.equal((featureOptions["Hub"] ?? []).find(option => option.name === name), undefined, "Hub." + name + " is not a catalog entry");
  }
});

test("a capability-gated option renders its own prose suffix", () => {

  assert.equal(describeOptionScope(entryFor("AccessMethod", "Switches")), " <BR>*Supported on UniFi Access readers.*",
    "the capability gate is what the suffix names");
  assert.equal(describeOptionScope({ default: true, description: "", meta: { modelKey: ["UA Gate"] }, name: "Probe" }), " <BR>*Supported on UniFi Access Gate.*",
    "an option gated on a model alone names the model instead");
  assert.equal(describeOptionScope(entryFor("Hub", "Lock.Trigger")), undefined, "an option gated on nothing at all gets no suffix");
});

test("an option scoped by door role names the roles it leaves out in a sentence of its own, and a scope naming every role says nothing", () => {

  // The lock delay applies to every door but a UA Gate's vehicle gate, which relocks on the plugin's own window.
  assert.equal(describeOptionScope(entryFor("Hub", "LockDelayInterval")), " <BR>*Not supported on a UniFi Access Gate's vehicle gate.*");
  assert.deepEqual(entryFor("Hub", "LockDelayInterval").meta, { doorRole: ["door"] }, "the lock delay is scoped to the door role and nothing else");

  const probe = (meta: AccessFeatureOption["meta"]): string | undefined => describeOptionScope({ default: true, description: "", meta, name: "Probe" });

  assert.equal(probe({ doorRole: ["vehicleGate"] }), " <BR>*Not supported on doors other than a UniFi Access Gate's vehicle gate.*");
  assert.equal(probe({ doorRole: [ "door", "vehicleGate" ] }), undefined, "a scope naming every role leaves nothing out");

  // A role scope narrows the devices a capability or model scope names, so each reads as a sentence of its own in one suffix.
  assert.equal(probe({ doorRole: ["door"], hasCapability: ["is_hub"] }), " <BR>*Supported on UniFi Access hubs. Not supported on a UniFi Access Gate's vehicle gate.*");
});

test("the Keep Locked switch is off by default and scoped to the door role, so the page never offers it on a vehicle gate", () => {

  const keepLocked = entryFor("Hub", "Lock.KeepLocked");

  assert.equal(keepLocked.default, false);
  assert.deepEqual(keepLocked.meta, { doorRole: ["door"] });
  assert.equal(describeOptionScope(keepLocked), " <BR>*Not supported on a UniFi Access Gate's vehicle gate.*");
});

test("a category scoped to every device type renders no scope sentence", () => {

  for(const name of [ "Device", "Hub", "AccessMethod", "Log" ]) {

    const category = featureOptionCategories.find(entry => entry.name === name);

    assert.ok(category, "the catalog should declare the " + name + " category");
    assert.deepEqual(category.meta?.modelKey, ["all"], name + " is scoped to every device type");
    assert.equal(describeCategoryScope(category), undefined, "the sentinel says every device type, so there is no scope worth naming");
  }
});

test("a controller-scoped category names the controller in its scope sentence", () => {

  const category = featureOptionCategories.find(entry => entry.name === "Controller");

  assert.ok(category, "the catalog should declare the Controller category");
  assert.equal(describeCategoryScope(category), "These option(s) apply to: Access controllers.", "controller scope is prose a reader gains something from");
});

test("the generated MQTT options carry no meta and document unconditionally", () => {

  // The generated category is located by its controller scope rather than by its name, because the name belongs to homebridge-plugin-utils.
  const category = featureOptionCategories.find(entry => (entry.name !== "Controller") && (entry.meta?.modelKey?.[0] === "controller"));

  assert.ok(category, "the generated MQTT category should be present and scoped to the controller");

  const entries = featureOptions[category.name] ?? [];

  assert.ok(entries.length > 0, "the generated category should carry its options");

  for(const entry of entries) {

    assert.equal(entry.meta, undefined, category.name + "." + entry.name + " comes from the shared generator, which declares no meta channel of its own");
    assert.equal(describeOptionScope(entry), undefined, "an entry with no meta is documented without any scope qualification");
  }
});

test("the webhook options declare the defaults and the scope the listener and the webUI both read", () => {

  const webhooks = entryFor("Controller", "Webhooks");

  // The feature is off until a user turns it on, and it carries no value of its own.
  assert.equal(webhooks.default, false);
  assert.equal(webhooks.defaultValue, undefined);
  assert.equal(webhooks.scopes, undefined, "an entry declaring no scopes is offered at every scope its category allows");

  const port = entryFor("Controller", "Webhooks.Port");

  /* One listener serves every controller, so the port is a plugin-wide deployment decision rather than a per-controller one and the entry is declared
   * global-only. The framework renders an option only on views its scopes tuple admits, and a tuple naming only global admits neither a controller's view nor a
   * device's, which is what keeps this one off a controller's own view while the option that turns the feature on stays there.
   */
  assert.equal(port.default, true);
  assert.equal(port.defaultValue, ACCESS_WEBHOOK_PORT);
  assert.deepEqual(port.scopes, ["global"]);
  assert.equal(port.group, "Webhooks", "the port renders beneath the option that turns the feature on");
});

test("the door guard filter is a device-scoped picker over a page-registered source", () => {

  const guards = entryFor("Hub", "Doorbell.DoorGuards");

  // A picker over the guards the door in view lists, or over every user the census carries who is not deactivated where the door's guards are unknown, storing the
  // selection as a list, offered only where a door is in view.
  assert.equal(guards.choices, "doorGuards");
  assert.equal(guards.multiple, true);
  assert.deepEqual(guards.scopes, ["device"]);

  // Offered as soon as the row renders, with nothing selected, which the filter reads as no filtering.
  assert.equal(guards.default, true);
  assert.equal(guards.defaultValue, "");
});

test("the custom device name is a device-scoped value option that names nothing until it is set", () => {

  const name = entryFor("Device", "Name");

  // A custom HomeKit name belongs to one device, so it declares device scope alone: the engine skips a configured entry at any level the option does not declare,
  // which is what keeps a controller-wide or global value from naming every device the same.
  assert.deepEqual(name.scopes, ["device"]);

  // The option carries a value, which is what makes the engine read it as one, and the value pre-filled when a user turns it on is empty, which names nothing.
  assert.equal(name.default, false, "no custom name applies until the user sets one");
  assert.equal(name.defaultValue, "");
  assert.equal(name.inputSize, 30);

  // It sits beside the device's own enable entry, ahead of the synchronization it takes precedence over.
  assert.deepEqual((featureOptions["Device"] ?? []).map(option => option.name).slice(0, 3), [ "", "Name", "SyncName" ]);

  // The engine reads the value a device's own entry stores, interior spaces and all, and an entry written at the controller's scope names nothing.
  const engine = new FeatureOptions(featureOptionCategories, featureOptions, [ "Enable.Device.Name.AABBCCDDEE01=Front Porch", "Enable.Device.Name.112233445566=Every" ]);

  assert.equal(engine.value("Device.Name", "AABBCCDDEE01", "112233445566"), "Front Porch");
  assert.equal(engine.value("Device.Name", "AABBCCDDEE02", "112233445566") ?? null, null,
    "a sibling device under the same controller is named by nothing, the entry at the controller's own scope included");
});

test("the catalog builds: every picker declaration is one the engine honors", () => {

  assert.doesNotThrow(() => buildCatalogIndex(featureOptionCategories, featureOptions));
});

test("the door service is one inline choice whose default is the automatic one, offered on every hub", () => {

  const service = entryFor("Hub", "Door.Service");

  assert.equal(service.choices, doorServiceChoices, "the catalog offers the policy's own list, never a copy of it");
  assert.equal(service.default, true);
  assert.equal(service.defaultValue, "Automatic");
  assert.equal(service.meta, undefined, "every hub model has a door, so nothing narrows where the choice is offered");
  assert.equal(service.scopes, undefined);

  for(const name of [ "Door.UseLock", "Door.UseGarageOpener" ]) {

    assert.equal(featureOptions["Hub"]?.find(option => option.name === name), undefined, "Hub." + name + " is not a catalog entry");
  }
});

test("the access methods are one selection over a page-registered source, none selected by default, offered on readers", () => {

  const entries = featureOptions["AccessMethod"] ?? [];

  assert.deepEqual(entries.map(entry => entry.name), ["Switches"], "one selection stands for every method");

  const switches = entryFor("AccessMethod", "Switches");

  assert.equal(switches.choices, "accessMethods");
  assert.equal(switches.multiple, true);
  assert.equal(switches.default, true);
  assert.equal(switches.defaultValue, "");

  const switchesMeta = switches.meta;

  assert.ok(switchesMeta, "the access method selection should carry its metadata");
  assert.deepEqual(switchesMeta.hasCapability, ["is_reader"]);

  // The domain the page offers where no reader is in view is the catalog's own list, so the two can never disagree about a method's spelling.
  assert.deepEqual(switchesMeta.choiceDomain, accessMethodChoices());
});

test("the hub's sensors and its logging categories are each one all-members selection over a page-registered source", () => {

  const sensors = entryFor("Hub", "Sensors");

  assert.equal(sensors.choices, "hubSensors");
  assert.equal(sensors.multiple, true);
  assert.equal(sensors.default, true);
  assert.equal(sensors.defaultValue, ALL_CHOICES, "an unconfigured hub selects every sensor, which is what keeps a 1.x hub carrying the ones it always had");

  const sensorsMeta = sensors.meta;

  assert.ok(sensorsMeta, "the sensor selection should carry its metadata");
  assert.deepEqual(sensorsMeta.choiceDomain, hubSensorChoices(), "the domain offered where no hub is in view is the whole member table");

  /* The row's page visibility follows the table rather than a hand-spelled union, and the union the table answers is the scope this option is published under, so
   * both readings are held: a member added to the table brings its model with it, and the published scope is asserted as the literal a reader sees.
   */
  assert.deepEqual(sensorsMeta.modelKey, hubSensorModels());
  assert.deepEqual(sensorsMeta.modelKey, [ "UA Ultra", "UA Hub", "UA Hub Door Mini", "UA Gate", "UA Retrofit Hub 2" ]);

  const events = entryFor("Log", "Events");

  assert.equal(events.choices, "logEvents");
  assert.equal(events.multiple, true);
  assert.equal(events.default, true);
  assert.equal(events.defaultValue, ALL_CHOICES, "and every category is logged until a user narrows the list");

  const eventsMeta = events.meta;

  assert.ok(eventsMeta, "the logging selection should carry its metadata");
  assert.deepEqual(eventsMeta.choiceDomain, logEventChoices());
  assert.deepEqual(eventsMeta.hasCapability, ["is_hub"], "the categories are a hub's own events, so the row is offered on hubs alone");
});

test("no per-sensor or per-category boolean survives in the catalog", () => {

  // Each name a 1.x configuration addressed a single sensor or a single logged category by. The lists supersede all of them, and the startup translation and the
  // settings migration are what carry a user's choices across, so a name still declared here would be a second home for a setting that has one.
  const retired = { Hub: [ "DPS", "REL", "REN", "REX", "SideDoor.DPS" ], Log: [ "Doorbell", "DPS", "Lock", "REL", "REN", "REX" ] };

  for(const [ category, names ] of Object.entries(retired)) {

    for(const name of names) {

      assert.equal((featureOptions[category] ?? []).find(option => option.name === name), undefined, category + "." + name + " is not a catalog entry");
    }
  }
});

test("an option scoped to several models or several flags names every one in its suffix, and repeated prose is named once", () => {

  assert.equal(describeOptionScope(entryFor("Hub", "Sensors")),
    " <BR>*Supported on UniFi Access Ultra, UniFi Access Hub, UniFi Access Hub Door Mini, UniFi Access Gate, and UniFi Access Retrofit Hub 2.*",
    "every model the option is scoped to is named, the UA Retrofit Hub by its Access type alias");

  // Two capability flags that share one description are named once, and a capability list outranks a model list beside it.
  const probe: AccessFeatureOption = { default: true, description: "", meta: { hasCapability: [ "mobile_unlock_ver2", "support_mobile_unlock" ], modelKey: ["UA Hub"] },
    name: "Probe" };

  assert.equal(describeOptionScope(probe), " <BR>*Supported on UniFi Access readers that support mobile authentication.*");

  // A model list carrying only the every-device sentinel names nothing.
  assert.equal(describeOptionScope({ default: true, description: "", meta: { modelKey: ["all"] }, name: "Probe" }), undefined);
});
