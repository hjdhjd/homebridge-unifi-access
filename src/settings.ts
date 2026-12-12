/* Copyright(C) 2022-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * settings.ts: Settings and constants for homebridge-unifi-access.
 */
import type { AccessOfficialDoorUnlockActor, AccessOfficialWebhookEventName } from "unifi-access";

// The name of our plugin.
export const PLUGIN_NAME = "homebridge-unifi-access";

// The platform the plugin creates.
export const PLATFORM_NAME = "UniFi Access";

// Default delay, in seconds, before removing Access devices that no longer exist.
export const ACCESS_DEVICE_REMOVAL_DELAY_INTERVAL = 60;

// What we say when a removal is held for that delay, taking the accessory's name, the delay, and its plural suffix. The controller's departure path and the
// platform's reclaim of a stranded accessory both hold a removal this way, so the user reads one sentence for one behavior whichever of them armed the timer.
export const ACCESS_DEVICE_REMOVAL_DELAY_MESSAGE = "%s: Delaying device removal for at least %s second%s.";

// Default delay, in minutes, before locking an unlocked door relay.
export const ACCESS_DEVICE_UNLOCK_INTERVAL = 0;

// Default travel time, in seconds, a door is given to open or close. It is the value the duration option offers when a user turns the option on without saying how
// long their own door takes, and the travel and unlock window a UA Gate's vehicle gate is given when no duration is set for it, so it is a plausible middle for a
// residential door or a gate rather than a measurement of any particular one.
export const ACCESS_GARAGE_TRANSITION_DURATION = 15;

// Default MQTT topic root for published events. A published topic is this root, the device identity, and one of the tails the MQTT catalog declares.
export const ACCESS_MQTT_TOPIC = "unifi/access";

// Minimum duration, in milliseconds, that the controller must be continuously healthy before any device is removed. A fixed safety floor rather than an option: a
// freshly-recovered or freshly-restarted controller triggers no removal while it may still be settling and listing its devices again.
export const ACCESS_REMOVAL_STABILITY_WINDOW = 600000;

// Who the controller's activity history names as the actor behind an unlock this plugin sent. An unlock naming no actor is recorded against whatever account the
// client authenticated with, which reads as a person having opened the door rather than as the automation that actually did.
export const ACCESS_UNLOCK_ACTOR = { id: "homebridge-unifi-access", name: "Homebridge" } as const satisfies AccessOfficialDoorUnlockActor;

// The port the webhook listener binds to by default. One listener serves every controller configured in the plugin, routed by path.
export const ACCESS_WEBHOOK_PORT = 10120;

// How far a delivery's signed timestamp may sit from this host's clock before the delivery is refused as stale or replayed. Generous enough to absorb ordinary
// clock skew between a controller and a Homebridge host, and far shorter than any replay an attacker could make use of. The replay ledger forgets a delivery's
// identifier on the same horizon, because a delivery older than this is refused before the ledger is consulted.
export const ACCESS_WEBHOOK_FRESHNESS_WINDOW_MS = 300000;

// The path prefix every controller's endpoint registers under; the controller's configured address follows it, percent-encoded.
export const ACCESS_WEBHOOK_PATH_PREFIX = "/unifi-access/";

// The deliveries the plugin consumes, by name, and the registration list derived from them. The names are stated here once: the hub's handlers and the
// registration both read these members, so the set a controller is asked to deliver and the set the plugin listens for cannot drift apart.
export const ACCESS_WEBHOOK_EVENTS = { doorUnlock: "access.door.unlock", doorbellCompleted: "access.doorbell.completed" } as const satisfies
  Record<string, AccessOfficialWebhookEventName>;
export const ACCESS_WEBHOOK_EVENT_LIST: readonly AccessOfficialWebhookEventName[] = Object.values(ACCESS_WEBHOOK_EVENTS);
