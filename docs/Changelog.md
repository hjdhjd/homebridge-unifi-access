# Changelog

All notable changes to this project will be documented in this file.

## 2.2.0 (2026-12-13)
  * **Note: this release realigns HBUA with how UniFi Access itself thinks about your doors.** Recent versions of Access are built around the door...a hub is simply what drives one or more doors, each wired to its own port. HBUA now works the same way: each door your hardware runs is its own accessory, and HBUA takes its cues from the choices you make in Access, like your gate's button setup and the Keep Locked rule. The breaking changes below follow from that realignment, and it keeps HBUA in step with Access going forward.
  * **Note for UA Gate, UA Retrofit Hub, and Enterprise hub owners: I'd love to hear how this release works with your hardware.** I don't have any of these to test with, so please share what you see on the #unifi-access channel on the Homebridge Discord, or open an issue if you prefer...in particular, let me know if your UA Gate's side door doesn't show Locked again in HomeKit after it relocks.
  * **Breaking change: each door of a UA Gate, UA Retrofit Hub, or Enterprise hub is now its own accessory in HomeKit.** These doors are now identified by their hub's MAC address and the port the door is connected to, so HomeKit sees each one as a new accessory...room assignments, scenes, and automations that reference them need to be set up again after the upgrade. An Enterprise hub at a single door is recreated the same way. If HBUA already showed your Enterprise hub door by door, those accessories stay as they are...only ones for ports with nothing connected go away. Feature options and MQTT topics for one of these doors now use the new identity, which HBUA shows at startup and HomeKit shows as the serial number.
  * **Breaking change: UA Gate side doors are now their own door accessories, each with its own lock, sensors, and MQTT topics.** A side door now has the same settings in the HBUA webUI and the same MQTT topics as any other door, in place of the side door settings and `sidedoor` topics.
  * **Behavior change: UA Gate travel time now defaults to 15 seconds instead of 5.** If your gate is quicker or slower than that, set its transition duration in the Hub section of the HBUA webUI.
  * **Behavior change: UA Gates, UA Retrofit Hubs, and Enterprise hubs now need a username and password.** An API token alone doesn't tell HBUA which doors a hub runs, so HBUA leaves the hub out and tells you in the log until you add them.
  * Behavior change: HBUA no longer adds a hub that UniFi Access hasn't assigned to a door, and tells you in the log when it leaves one out.
  * New feature: Keep Locked switches for each door. Turn on the Keep Locked option in the Hub section of the HBUA webUI and HomeKit gets a switch that holds the door locked in Access...turn it off and the door goes back to its schedule. While it's on, Access refuses badge, PIN, and remote unlocks at that door, except by admins and the door's guards.
  * New feature: wired doorbells connected to your hub now ring in HomeKit, on the door they serve.
  * Improvement: HomeKit now shows each door's last known lock, Keep Locked, and door position when Homebridge restarts, until Access reports them, rather than assuming the door is locked and closed. A lock HomeKit has never seen shows Unknown, and MQTT reports `unknown` until Access weighs in.
  * Improvement: UA Gate commands now follow the button setup you've chosen in Access. Two- and three-button gates open the way the Access app does, a two-button gate reverses when you tap it while it's moving, and a double driveway gate opens on the entry side.
  * Improvement: UA Gates shown as a lock now read Locked except while they're open, and relock after their travel time. With webhooks on, a badge or PIN unlock at the gate shows up in HomeKit too. The lock delay option, which never applied to a gate, no longer appears for one.
  * Improvement: locking a door from HomeKit now locks it right away, even when the door is on its default settings, instead of logging an error.
  * Improvement: when a controller refuses HBUA's sign-in for a new reason, the log now tells you what changed.
  * Housekeeping.

## 2.1.1 (2026-11-19)
  * Improvement: when a controller's TLS certificate fails verification, the settings webUI and the log now tell you what to change.
  * Fix: opening a UA Gate from HomeKit now shows Opening for the full transition duration you've set, with no brief Closed or closed notification along the way. Hubs you present as a garage door opener get the same fix. Thanks to @tdabasinskas for the detailed report.
  * Fix: hubs presented as a garage door opener with a door position sensor no longer act on a command for the position the door is already in...so an automation that closes your garage can't open it when it's already closed.
  * Housekeeping.

## 2.1.0 (2026-11-06)
  * **Note for UA Gate owners: I'd love your help finishing UA Gate support.** I don't have a UA Gate to test with, so please share what you see on the #unifi-access channel on the Homebridge Discord, or open an issue if you prefer: whether the main and side doors HBUA names at startup match your gate, whether HomeKit shows your gate's lock state and its opening and closing correctly (including when you use a remote), roughly how long your gate takes to fully open, and, on a double driveway gate, whether opening it from HomeKit moves both sides.
  * **Behavior change: HBUA now tells a UA Gate's main and side doors apart by the port each one is connected to: port 1 is the main door and port 2 is the side door.** On some gates the two doors trade places after you upgrade. Your accessories keep their names and places in the Home app, but each one controls the other door, and the same goes for the `lock` and `sidedoor` MQTT topics. HBUA names each door in the log at startup and warns you if it has to guess...if you have a UA Gate, please check its controls, scenes, and automations after upgrading.
  * Behavior change: MQTT now follows what you've enabled. A feature you've turned off in HBUA no longer publishes, answers, or accepts commands over MQTT, so `dps` and `tamper` go quiet once you turn off their sensors...if an automation relies on one of those topics, turn that sensor back on.
  * New feature: give any device its own HomeKit name with the new `Device.Name` feature option. The name carries through to the device's parts, like its side door lock or contact sensors, and `Device.SyncName` now does the same using the device's Access name, with a custom name taking precedence. While either is set, HBUA puts back a rename made in the Home app. The settings webUI now lists each device by its HomeKit name.
  * Improvement: HomeKit now shows No Response whenever HBUA can't vouch for an accessory...its controller is lost, the device is offline, or it's on its way out after you removed it from Access. A brief blip no longer counts, so door commands keep working through one. A restored accessory refuses commands until HBUA has finished setting it up, so HomeKit no longer tells you something worked when nothing happened.
  * Improvement: devices you remove from Access now leave HomeKit only once the controller has been healthy for 10 minutes, followed by your removal delay, so a controller recovering from an outage can't take your accessories with it.
  * Improvement: the settings webUI is more forgiving with controllers. It tells you clearly when a controller doesn't accept your API token or can't be checked, a save you've pressed always completes, your selection survives an address change, an address another controller already uses is refused, and a connection check gives up after 30 seconds instead of spinning forever. A controller listed twice in your configuration is used once.
  * Improvement: quieter, clearer logs. Each feature option you've set is stated once rather than once for every device, problems that should fix themselves are logged as warnings rather than errors, and a recurring problem is logged once rather than on every retry.
  * Fix: a UA Gate no longer picks up another hub's door, its side door lock no longer reconfigures itself repeatedly, and turning off the side door now removes its position sensor too. A gate you've removed from Access also stops reacting to door events while your removal delay runs.
  * Fix: changes you make in HomeKit are now saved right away...a crash or power loss no longer brings back a sensor you turned off or forgets a setting you changed.
  * Fix: a hub with a doorbell now keeps its door as the main control in the Home app.
  * Fix: for a door with no guards assigned, the doorbell's door guard filter now offers every active user.
  * Fix: controllers with more than ten devices no longer log a MaxListenersExceededWarning.
  * Fix: feature options from earlier versions of HBUA now carry over at startup, and the settings webUI no longer overwrites a hub sensor selection you've made yourself when it updates older settings. If you've customized your hub sensors, please double-check them after upgrading.
  * Housekeeping.

## 2.0.1 (2026-09-22)
  * Fix: HBUA now connects to controllers that have a floor with no doors on it, which failed in 2.0.0 with "doors is not iterable".
  * Improvement: when HBUA cannot complete a connection to a controller, the log now tells you why - once when the failures begin, and again if the reason changes - instead of retrying silently.
  * Housekeeping.

## 2.0.0 (2026-09-19)
  * **HBUA 2 is a ground-up redesign of the plugin, rebuilt from first principles on the unifi-access v2 client, homebridge-plugin-utils v2, and a Homebridge 2.0 base. The goal was a plugin that is futureproof, scalable, and maintainable, with room for more capabilities and deeper integration across the UniFi plugin family, Protect included. A modern Node baseline let me build entirely on modern JavaScript and Node runtime features. This is a major version bump, so please read through the notes below before you upgrade.**
  * **Breaking change: Homebridge 2.0 and Node 22.20 (or better) are now required.** HBUA 2 no longer supports Homebridge 1.x.
  * **Breaking change: every HBUA accessory is recreated in HomeKit on upgrade.** Devices are now identified by their serial number, so HomeKit sees each one as a new accessory. Room assignments, scenes, and automations that reference an HBUA accessory need to be set up again after the upgrade.
  * **Breaking change: the MQTT `lock/set` topic now means what it says.** Publishing `true` locks the door and `false` unlocks it. In 1.x, `true` unlocked the door momentarily and `false` unlocked it indefinitely, so any automation that publishes `true` to unlock a door needs to publish `false` instead. On hubs other than the UA Gate, locking requires a lock delay interval to be configured - a door on the default momentary unlock has nothing to relock, and the request is refused with an error in the log.
  * New feature: API token support. You can now configure a controller with just a UniFi Access API token - no local account required - and HBUA will project your door hardware into HomeKit from the official Access API, including access method switches on readers. Tokens also unlock the webhook and attribution features below. As always, configure this through the HBUA webUI.
  * New feature: an all-new webUI for v2, rebuilt on the same framework as HBUP. Everything is configured there now, including MQTT. Your existing settings migrate automatically the first time you open it - no action needed - and devices are now addressed by one identity format shared across the plugin family, aligning HBUA with HBUP for the future. If you have automations built on device-specific MQTT topics, they now use that same identity - the device serial, in uppercase, as shown in the webUI - so a topic built on the lowercase MAC address from 1.x needs updating.
  * New feature: a live device status panel in the webUI. Selecting a device shows its lock, door position, tamper, and availability state streaming in real time, a reader's access methods and which are enabled, and which API surfaces your controller connection is running with.
  * New feature: webhook support. When enabled, HBUA listens for webhook deliveries from your Access controller and tells you who unlocked a door and how - in the log and over MQTT - along with how doorbell calls ended. Requires an API token.
  * New feature: unlock attribution. Doors unlocked through HomeKit now show as "Homebridge" in the Access activity history, wherever your controller can record it.
  * New feature: garage door openers now show real opening, closing, and stopped states backed by the door position sensor, with a configurable travel duration. Look for the transition duration option in the Hub section of the HBUA webUI.
  * New feature: live tamper status on hub contact sensors. Hubs whose hardware detects tampering now show a tamper status on every contact sensor they expose, reading normal until the hardware reports otherwise, and switching the tampering alert off in the UniFi Access console clears a raised status rather than leaving a stale reading standing in HomeKit. A tamper-capable hub also publishes its tamper status over MQTT on the `tamper` topic: `true` when tampering is detected, `false` when it is no longer detected, and `unknown` while tampering alerts are turned off on the controller.
  * New feature: the doorbell trigger switch can now ring and cancel the doorbell through the official Access API when a token is configured, and you can filter doorbell rings by door guard so only the calls assigned to you ring in HomeKit.
  * New feature: accessories left behind by a replaced or removed controller are now reclaimed automatically once every configured controller has connected - no more orphaned accessories lingering in HomeKit after a hardware swap.
  * Behavior change: two settings have a new home in the HBUA webUI. How a door is presented in HomeKit is now one choice - Automatic, Lock, or GarageDoorOpener - in the Hub section, with Automatic giving the same defaults as before: a UA Gate as a garage door opener and every other hub as a lock. Access method switches on readers are now chosen from a list in the Access Method section, offering only the methods each reader supports, and none are selected until you pick them. If you had customized either in 1.x, make your selection again there.
  * Improvement: availability is now honest. Sensors reflect controller reachability alongside the device's own state, answered live on every read, and door commands during an outage tell you plainly why they can't be carried out.
  * Improvement: accessories now show as Not Responding in HomeKit while the controller or the device cannot be reached. Every readable characteristic - locks, door states, switches, contact sensors, tamper status - refuses a read during an outage instead of answering the last value it heard, and answers again on the next read once the device is back.
  * Improvement: door position and lock state now come from the controller's live door-state model, and the UA Gate's unlock goes through the controller's native routing - both directions of a gate now work with API tokens.
  * Improvement: when the plugin cannot work out the address your Access controller should deliver webhooks to - a hostname that does not resolve, for instance - it now says so and skips the registration, rather than quietly registering an endpoint that could never receive anything.
  * Fix: MQTT subscriptions and publishes now end with the device they belong to. A door removed from Access mid-run stops answering its MQTT topics and publishes nothing further on them, a device re-added under the same identity no longer answers twice, and a door command that a removal overtakes while it's still in flight announces nothing on the removed device's behalf.
  * Housekeeping.

## 1.12.1 (2026-01-23)
  * Fix: address a potential issue where removed devices could cause an error during the device removal delay period.
  * Housekeeping.

## 1.12.0 (2026-01-23)
  * New feature: G6 Entry reader support. HBUA now fully supports access method switches on G6 Entry camera-based readers, allowing you to toggle Face, Mobile, NFC, and TouchPass unlock methods directly from HomeKit.
  * New feature: TouchPass access method support for devices with Apple Pass capability.
  * Fix: access method switches now correctly appear and disappear based on feature option settings in the HBUA webUI.
  * Housekeeping.

## 1.11.0 (2026-01-11)
  * New feature: UniFi Access Gate support. HBUA now supports the UA Gate with full support for both the main gate and side door (pedestrian gate). The main gate defaults to a garage door opener service to match typical gate behavior, while the side door is exposed as a lock. Both doors have their own door position sensors exposed as contact sensors in HomeKit. As always, you can adjust these through the HBUA webUI. Thank you to @mickael-palma-wttj for the initial plumbing - I appreciate your contribution to the community! **Note: UA Gate support should be considered experimental as I don't have access to the hardware to fully test it. If you encounter issues, please reach out on the #unifi-access channel on the Homebridge Discord so we can troubleshoot together.**
  * New feature: you can now choose whether to expose your door as a lock or garage door opener accessory in HomeKit. UA Gate defaults to garage door opener, while other hubs default to lock. This is purely a visual preference for how the accessory appears in HomeKit - the underlying behavior remains the same. Look for the door service type options in the Hub section of the HBUA webUI.
  * Housekeeping.

## 1.10.1 (2025-11-24)
  * Housekeeping.

## 1.10.0 (2025-11-10)
  * New feature: UniFi Access Gate Hub support. Thank you to @tdabasinskas for the plumbing tidbits - I appreciate your contribution to the community!
  * New feature: UniFi Access readers are now supported. Readers, and hubs with reader functionality, now expose access-method switches that let you selectively enable or disable individual methods. Depending on device capabilities, HBUA can now toggle face, hand-wave, mobile, NFC, PIN, or QR access. Credit to @master-nevi for the suggestion. Thank you for your contributions to the community!
  * New feature: all dry contact sensors that are available to Hub, Hub Mini, and Ultra devices. The dry contacts that are available are: DPS, REL, REN, REX. They will appear as contact sensors in HomeKit and are enabled by default. As always, you can adjust their availability in HomeKit through the HBUA webUI. For the Ultra, given it has a configurable dry contact, HBUA will autodetect which one is enabled and make that available dynamically.
  * Behavior change: by default device delay interval is on.
  * Housekeeping.

## 1.9.2 (2025-05-27)
  * Housekeeping.

## 1.9.1 (2025-05-27)
  * Improvement: refinements to MQTT status updates for DPS. It will return `unknown` when the DPS isn't wired.
  * Fix: address a regression to ensure automation triggers are created and managed correctly.
  * Housekeeping.

## 1.9.0 (2025-05-27)
  * New feature: MQTT support for door position sensors.
  * Fix: address a regression in MQTT status updates.
  * Housekeeping.

## 1.8.0 (2025-05-26)
  * New feature: door position sensor support on Access hubs that have them.
  * Housekeeping.

## 1.7.2 (2025-05-26)
  * Fix: correctly interpret the lock state of Door Hub Mini devices.
  * Housekeeping.

## 1.7.1 (2025-05-15)
  * Fix: correctly interpret the lock state of Ultra devices.
  * Fix: recent Access controller firmwares seem to have quirks that interfered with how HBUA detects new devices and device removals, causing constant add/remove cycles.
  * Housekeeping.

## 1.7.0 (2025-05-04)
  * New feature: add support for UniFi Access Ultra.
  * Housekeeping.

## 1.6.0 (2025-04-27)
  * New feature: add support for UniFi Access Hub Mini.
  * Housekeeping.

## 1.5.0 (2024-10-02)
  * Behavior change: HBUA will now ensure HomeKit accessory names are compliant with [HomeKit's naming guidelines](https://developer.apple.com/design/human-interface-guidelines/homekit#Help-people-choose-useful-names). Invalid characters will be replaced with a space, and multiple spaces will be squashed.
  * Improvement: support for UniFi Access v2.3.
  * Housekeeping.

## 1.4.0 (2024-08-04)
  * Improvement: now fully supporting UniFi Access v2, including all Access hubs.
  * Housekeeping.

## 1.3.0 (2024-04-20)
  * New feature: add support for the latest generation of UniFi Access hubs.

## 1.2.2 (2024-03-31)
  * Fix: disconnected devices could appear as no longer belonging to a given Access controller.
  * Housekeeping.

## 1.2.1 (2024-03-16)
  * Housekeeping.

## 1.2.0 (2024-03-15)
  * New feature: automation switch support for locks, primarily intended for automation scenarios.
  * Housekeeping.

## 1.1.0 (2024-03-13)
  * Improvement: MQTT support for doorbell status.
  * Housekeeping.

## 1.0.0 (2024-03-12)
  * Initial release.
  * New feature: support for door relay lock devices.
  * New feature: support for doorbells on hubs.
  * New feature: automation switches for doorbells.
  * New feature: MQTT support.
