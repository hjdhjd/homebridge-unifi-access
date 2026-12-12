/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * server.js: homebridge-unifi-access webUI server API.
 *
 * This module is heavily inspired by, and borrows from, the homebridge-config-ui-x source code.
 * Thank you oznu for your contributions to the HomeKit world.
 */
"use strict";

import { ACCESS_STATUS_CONTEXT_ROUTE, AccessStatusFeed, narrowStatusContextRequest } from "../dist/webui-status.js";
import { AccessCertificateError, AccessClient, isHub, noopLog } from "unifi-access";
import { STATUS_EVENT, STATUS_VIEW_ROUTE, consoleLog, narrowStatusViewRequest } from "homebridge-plugin-utils";
import { accessMethodChoices, composeConnectIdentity, controllerIdentity, deviceDisplayName, deviceSerial, doorGuardChoices, doorRole, hubSensorChoices,
  logEventChoices, membershipRecords, membershipVerdict, officialDeviceModel, serialForm } from "../dist/policy.js";
import { featureOptionCategories, featureOptions } from "../dist/options.js";
import { HomebridgePluginUiServer } from "@homebridge/plugin-ui-utils";
import { composeMigrationPatch } from "../dist/options-retired.js";
import { officialUsers } from "../dist/users-census.js";
import util from "node:util";

// The adapter's process generation: an opaque per-process value whose only requirement is uniqueness across this plugin's helper processes, so a panel that outlived
// a helper restart can tell a fresh helper from the one it was talking to. The boot-time millisecond timestamp serves - the frontend compares generations by
// equality alone and claims no ordering.
const generation = Date.now();

/* Name a decorated device row as HomeKit names its accessory with no custom name applied, in a field of its own beside the controller's name, through the plugin's
 * own rule, read from the compiled module the runtime names accessories with. The row is the decorated one rather than the raw record, because a record the
 * official API answers with carries a hardware type and no model, and the decoration is what gives it the model the rule falls back to. The page applies only the
 * custom name being edited, which it reads from the configuration it already holds, so an edit shows before anything is saved.
 */
const withHomeKitName = (row) => ({ ...row, homeKitName: deviceDisplayName(row).name });

// Sort by the name HomeKit carries. The emitted order IS the sidebar's order - the webUI framework never re-sorts a list a plugin supplied - so the collation
// belongs here, once, and serves every surface a device can be listed from, each sorting its rows once they carry that name.
const byName = (a, b) => {

  const aCase = a.homeKitName.toLowerCase();
  const bCase = b.homeKitName.toLowerCase();

  return (aCase > bCase) ? 1 : ((bCase > aCase) ? -1 : 0);
};

/* The adopted devices as the OFFICIAL API answers them, decorated into the same shape a topology device carries so the browser renders both through one path.
 *
 * The payload arrives grouped by the door each device serves. That grouping is real information the library deliberately preserves, and it is not information this
 * page uses, so it is flattened here rather than upstream. The official record carries a hardware type and no display model at all, so the display model comes from
 * the plugin's own policy mapping - reached through the same dist import that carries the identity composition - and a type the mapping does not name answers itself.
 * The door guard picker's list, the access methods the reader supports, and the two hub pick lists are attached here too, from the users census and the record's own
 * hardware alone, because this surface names no door's guards. Each row is named as HomeKit names it once decorated, and the list is sorted by that name.
 *
 * A hub the runtime leaves out of HomeKit is left off this list as well, read from the runtime's own membership verdict over the record the client's state holds
 * for it: a hub Access assigns no door, and a multi-door hub, whose doors a connection reaching this surface alone cannot see.
 *
 * There is no address on this surface, so the rendered IP row is empty for these devices. That is the honest answer: the official API does not report one.
 */
const officialDevices = (grouped, users, state) => grouped.flat().filter(device => {

  const record = state.devices.get(device.id);

  return device.is_managed && ((record === undefined) || (membershipVerdict(record, state) === "member"));
}).map(device => {

  /* A record arriving without a capability list is stored carrying an empty one, which is the same accommodation the library's own reducer makes for the topology
   * path. The browser reads this array to group the sidebar and to gate options, so an absent one would throw rather than degrade.
   *
   * The hardware type and the capabilities are what narrow a hub's pick lists, and the row publishes the capabilities and the model the type names, so they are
   * derived once here and read below rather than recomputed per list.
   */
  /* eslint-disable-next-line camelcase */
  const hardware = { capabilities: [...(device.capabilities ?? [])], device_type: device.type, display_model: officialDeviceModel(device.type) };

  return withHomeKitName({

    // The methods this reader supports, as the settings page offers them, from the one catalog the switches themselves read.
    accessMethods: accessMethodChoices(device),
    alias: device.alias,
    capabilities: hardware.capabilities,
    /* eslint-disable-next-line camelcase */
    connected_uah_id: device.connected_uah_id,
    /* eslint-disable-next-line camelcase */
    display_model: hardware.display_model,
    // The official listing carries no door guards, so the picker offers the whole census; a guard the ring names is always among them.
    doorGuards: doorGuardChoices({ guardIds: undefined, users }),
    /* The role a hub's door plays, which the page scopes options on, read through the predicate the runtime branches on. A record this surface answers carries no
     * port bindings, so every hub it lists reads as a door.
     */
    ...(isHub(hardware) && { doorRole: doorRole(hardware) }),
    // The hardware model the page scopes options on, which this surface's display model already is.
    hardwareModel: hardware.display_model,
    // The sensors and the logging categories this hub's model carries, as the two lists offer them.
    hubSensors: hubSensorChoices(hardware),
    /* eslint-disable-next-line camelcase */
    is_online: device.is_online,
    logEvents: logEventChoices(hardware),
    name: device.name,
    serialNumber: serialForm(device.id),
    /* eslint-disable-next-line camelcase */
    unique_id: device.id
  });
}).sort(byName);

class PluginUiServer extends HomebridgePluginUiServer {

  constructor() {

    super();

    this.#registerGetDevices();

    this.#registerGetOptions();

    this.#registerTranslateOptions();

    this.#registerStatusFeed();

    this.ready();

    // Introduce this fresh adapter process to any surviving panel: a hello carrying this process's generation lets a page that outlived a helper restart clear its
    // stale token floors and re-elicit its context and view. Delivery is advisory - it goes through the same push relay every status event does. Placed after ready() so
    // the bridge channel is as established as the adapter can make it before the introduction goes out.
    this.pushEvent(STATUS_EVENT, { generation, kind: "hello" });
  }

  #registerStatusFeed() {

    /* One status feed for the lifetime of this custom-UI child process. push routes every status event to the iframe over the sanctioned plugin-ui-utils channel,
     * and the feed and its client log through the shared console-backed adapter, which carries its own account of why the console is the transport at this
     * boundary and why its debug channel stays silent.
     *
     * The one-shot probe below keeps a capturing shim of its own rather than reaching for this adapter, because it serves a different purpose: returning a failure
     * with the response it belongs to.
     */
    const feed = new AccessStatusFeed({ log: consoleLog, push: (payload) => this.pushEvent(STATUS_EVENT, payload) });

    // Replace the feed's controller context. We narrow the untrusted body in the tested module and drop a malformed body without dispatching. feed.context is
    // synchronous and total by the feed's contract, so we call it and return null; connection progress flows over push events.
    this.onRequest(ACCESS_STATUS_CONTEXT_ROUTE, (body) => {

      const request = narrowStatusContextRequest(body);

      if(request === null) {

        return null;
      }

      feed.context(request);

      return null;
    });

    // Switch the panel's view to one selected device. We narrow the untrusted body through the shared homebridge-plugin-utils narrowing and drop a malformed body
    // without dispatching. The view route is fire-and-forget by the shared contract - results flow over push events - so the async view is voided and null answers
    // the bridge at once.
    this.onRequest(STATUS_VIEW_ROUTE, (body) => {

      const request = narrowStatusViewRequest(body);

      if(request === null) {

        return null;
      }

      void feed.view(request.serialNumber);

      return null;
    });
  }

  #registerGetDevices() {

    /* Retrieve the list of devices from an Access controller to populate the feature options device picker.
     *
     * The answer is a KIND-TAGGED union rather than a bare list, because the two successful outcomes differ in what the user can do with them rather than in what
     * they look like. A credentialed connect reads the topology document and answers the controller itself followed by its devices. A token-only connect reads the
     * official API's adopted inventory and answers those devices with no console identity to lead with, since the topology and the controller document both live
     * behind the Access application's own endpoints, which a token never reaches. A failure answers its reason, under a tag of its own when the controller's TLS
     * certificate did not verify, so the page can name what to change rather than only repeating unifi-access's sentence. Tagging the outcome is what lets the
     * browser explain what credentials add to a token-only controller without ever presenting a working controller as broken.
     *
     * Every success also says whether the controller refused an API token supplied beside the credentials, read from the capability map the library established at
     * connect: a client holding both identities connects on the credentials alone when the controller will not honor the token, and the settings panel is where the
     * user learns that. A token-only connect answers false, because a client holding a token alone has nothing else to connect on.
     */
    this.onRequest("/getDevices", async (controller) => {

      // The connection outcome is probe-local state that travels back with the response: a failed probe fills this with a user-facing message and the response returns
      // it, so the webUI reads the failure from the answer it belongs to.
      let errorInfo = "";

      // A quiet logging shim for the short-lived client: debug/info/warn stay silent (noopLog), while error captures the message so the probe can return the most
      // recent failure reason to the user. The unifi-access AccessLogging signature is (message, ...parameters), so we spread the rest parameters into util.format.
      const log = { ...noopLog, error: (message, ...parameters) => {

        errorInfo = util.format(message, ...parameters);

        // eslint-disable-next-line no-console
        console.error(errorInfo);
      } };

      /* What counts as an identity the client can connect with is the plugin's own policy, and this probe consumes the very function the platform's configuration
       * gate consumes, so the two cannot drift apart on it. A body the composition rejects is answered with the composition's own sentence, which is the same text
       * the user would read in the Homebridge log, and nothing here ever hand-builds an identity object of its own.
       */
      const identity = composeConnectIdentity(controller ?? {});

      if(identity.error !== undefined) {

        return { kind: "error", message: identity.error };
      }

      /* The address is read trimmed, because the plugin reads a listed controller's address trimmed: the connect below and the token-only row's identity name the
       * controller the plugin connects to, and the options the page writes under that identity are the ones the runtime reads. A hand edit can leave the address
       * something other than a string, which is passed on as it stands so the client refuses it inside the try and the page reads the failure as an answer.
       */
      const address = (typeof controller.address === "string") ? controller.address.trim() : controller.address;

      try {

        /* Connect to the controller. AccessClient.connect() authenticates, fetches what the identity can reach, and seeds the state model as one ready-or-throws
         * operation. This file ships as raw JavaScript executed directly by the host's Node runtime with no transpile step, so an `await using` declaration cannot
         * appear here while the package's engines floor is below the release that provides it. The inner try/finally is the equivalent: it guarantees the client and
         * its realtime connection are released on every exit path, success or throw. The periodic refresh failsafe is disabled since this is a one-shot probe.
         *
         * The composed identity is spread first so the connection facts stated here cannot be overwritten by it.
         */
        const client = await AccessClient.connect({ ...identity.identity, host: address, log: log, refreshIntervalMs: false,
          verifyTls: controller.verifyTls === true });

        try {

          const controllerInfo = client.controllerInfo;

          // The users census, read once per probe and only where a token reaches it, so every record below labels its guards from one list.
          const users = client.official ? await officialUsers(client.official) : [];

          /* No controller information document means a token-only client: that document and the device topology both live behind the Access application's own
           * endpoints, which a token never reaches. The official API answers the adopted inventory regardless, so this arm lists the REAL devices rather than an
           * empty set - which is what lets a token-only user configure per-device options in the very keyspace the runtime resolves.
           *
           * The controller leads the list here exactly as it does below, keyed by the same function the runtime keys its controller-scope reads by, so an option
           * the user sets on this page's controller entry is read back at runtime under the name it was written under. The official surface answers no console
           * document, so the row carries the configured address as its name and honest empty values wherever a credentialed row carries the host's own.
           */
          if(!controllerInfo) {

            /* eslint-disable camelcase */
            const controllerRecord = {

              alias: address,
              capabilities: [],
              device_type: "",
              display_model: "controller",
              ip: "",
              is_online: true,
              mac: "",
              model: "",
              name: address,
              serialNumber: controllerIdentity({ address }),
              unique_id: address
            };
            /* eslint-enable camelcase */

            // The controller is element 0 - the controller-as-device entry the feature options webUI selects on initial load.
            return { devices: [ controllerRecord, ...officialDevices(await client.official.devices.fetchAll(), users, client.state.snapshot()) ], kind: "token-only",
              tokenRefused: false };
          }

          const host = controllerInfo.host;

          /* The controller itself, projected into the shape a device record carries so the browser renders it through the same path as everything else. The serial is
           * the controller's MAC in the exact spelling the plugin's runtime keys controller-scoped option entries by, which is what makes an option edited on the
           * controller's own page resolve at runtime. It is spelled through serialForm rather than through the identity composition above because the two answer
           * the same string for a known MAC, and this arm has the host document in hand.
           */
          /* eslint-disable camelcase */
          const controllerRecord = {

            alias: host.hostname,
            capabilities: [],
            device_type: host.device_type,
            display_model: "controller",
            ip: host.ip,
            is_online: true,
            mac: host.mac,
            model: host.device_type,
            name: host.hostname,
            serialNumber: serialForm(host.mac),
            unique_id: host.mac
          };
          /* eslint-enable camelcase */

          /* The devices this plugin projects into HomeKit, listed through the same statement the runtime's own membership comes from: each door of a hub driving
           * several is listed as the device it becomes, and a hub that never becomes an accessory of its own - one driving several doors, or one Access assigns no
           * door - is not. Each is decorated with the plugin's device identity, computed by the function the runtime keys every read on, so what the webUI writes an
           * option entry against is what the plugin reads it back by...the browser can reach neither statement to derive one for itself. Each record also carries
           * the hardware model the page scopes options on, read from its hardware type because a door's display model names its port, a hub's door role read
           * through the predicate the runtime branches on, the door guard picker's list, the access methods the reader supports, and the hub pick lists, joined here
           * from the door the device serves, the users census, and the record's own hardware, because the browser can reach none of them. Each is named as HomeKit
           * names it once decorated, and the list is sorted by that name.
           */
          const doors = client.state.snapshot().doors;
          const devices = [...membershipRecords(client.state.snapshot())].map(device => withHomeKitName({ ...device,
            accessMethods: accessMethodChoices(device), doorGuards: doorGuardChoices({ guardIds: doors.get(device.location_id)?.door_guard, users }),
            ...(isHub(device) && { doorRole: doorRole(device) }), hardwareModel: officialDeviceModel(device.device_type), hubSensors: hubSensorChoices(device),
            logEvents: logEventChoices(device), serialNumber: deviceSerial(device) })).sort(byName);

          // The controller is element 0 - the controller-as-device entry the feature options webUI selects on initial load.
          return { devices: [ controllerRecord, ...devices ], kind: "connected", tokenRefused: (client.capabilities.mode === "dual") && !client.capabilities.official };
        } finally {

          // Release the client and its realtime connection on every exit path... the raw-JavaScript equivalent of an `await using` declaration's scope-bound disposal.
          await client[Symbol.asyncDispose]();
        }
      } catch(error) {

        // The library reports failures through the log shim above, which captured a friendly message into errorInfo and already logged it. The typed transport errors,
        // however, propagate WITHOUT logging - so when errorInfo is still empty we capture the thrown error's friendly .message and log that single clean sentence here.
        // We never log the raw error object, which would dump its stack and chained cause into the log; and the empty-errorInfo guard avoids logging the same failure
        // twice when the shim already reported it.
        if(!errorInfo) {

          errorInfo = (error instanceof Error) ? error.message : String(error);

          // eslint-disable-next-line no-console
          console.error(errorInfo);
        }

        // The class is read off the thrown error, which the transport raises as it is and the connect does not wrap, rather than off errorInfo, which is text.
        return { kind: (error instanceof AccessCertificateError) ? "certificate" : "error", message: errorInfo };
      }
    });
  }

  #registerGetOptions() {

    // Return the full feature-option category and option catalog the webUI renders; per-device filtering happens client-side.
    this.onRequest("/getOptions", () => ({ categories: featureOptionCategories, options: featureOptions }));
  }

  #registerTranslateOptions() {

    /* Rewrite a configuration's retired feature option entries into the current grammar, permanently, and answer the single patch the page should commit. The whole of
     * the decision lives in the composed leaf this calls, so it is exercised under node against the real catalog rather than only in the browser: which array the
     * translation runs over, whether the result is worth writing, and how it composes with the patch the page's own controller migration produced.
     *
     * A request carrying no topology is the cheap detector and the topology-free rewrite in one round trip. What it reports as remaining is what the caller widens its
     * controller probes to resolve before asking again.
     */
    this.onRequest("/translateOptions", (request) => composeMigrationPatch({

      controllers: Array.isArray(request?.topology) ? request.topology : undefined,
      migratePatch: request?.migratePatch ?? null,
      platformOptions: Array.isArray(request?.platformOptions) ? request.platformOptions : []
    }));
  }
}

(() => new PluginUiServer())();
