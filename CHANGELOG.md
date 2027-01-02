# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.12.0-beta.4] - 2027-01-02

### Fixed

- Empty rows in the device list are ignored, and removed when the settings are saved.
- A device added by hand with its id in lower case gets its settings, and is no longer listed twice after saving.
- "Scan network" listens for 10 seconds instead of 5, so it misses fewer devices on larger networks.

## [0.12.0-beta.3] - 2027-01-01

### Fixed

- A command the Shelly refuses (for example because of its overtemperature protection, or a wrong password) or does not answer no longer looks done in Apple Home. The plugin now waits for the Shelly's answer: a switch, light or cover keeps its real state and the failure is reported to Home; a thermostat or a light's color goes back to its real value. The reason is in the log.
- Smoke, gas, leak and door/window sensors are shown as "No Response" while the Shelly does not report their state, instead of as "all clear". An alarm state the plugin does not know is no longer shown as "no gas".
- A device that lost power is noticed sooner when it is back (checked every 10 seconds instead of 30).
- Gen 2+ battery smoke and leak sensors (Plus Smoke, Flood Gen4) are shown as "No Response" instead of "all clear" while their reports cannot reach the plugin: they need RPC over UDP, which is off by default. The log now explains how to set it up.
- A UDP port 8585 that is already in use no longer stops the bridge; it is logged.
- A BLU device that had no values yet when its gateway connected is set up once its first values arrive.
- After two Shellys swap addresses, no command goes to the wrong one: the device is shown as "No Response" until it is found at its address again.
- With a wrong password, the login was repeated without a pause on an open connection. It is now tried once per connection.
- Debug logging no longer includes the login data (a hash, not the password itself) sent over WebSocket and UDP.

## [0.12.0-beta.2] - 2027-01-01

### Changed

- Shelly protocol layer updated to matterbridge-shelly 2.9.0: device discovery and the live updates of Gen 1 devices are rewritten, and recover on their own after a network change. The `coap` and `multicast-dns` packages are no longer needed.

### Fixed

- The "Network interface" setting did not work with an interface name such as `eth0`: devices were not discovered. A name or an IP address can be used, and an unknown one is reported in the log.
- "Scan network" ignored the "Network interface" setting, so it found nothing when the Shellys are on another network of the Homebridge host, such as a VLAN ([#32](https://github.com/keremerkan/homebridge-shelly-matter/issues/32)).
- Shelly Smoke (Gen 1): the alarm is read the same way from the device's status and its live updates.
- Color lights: after a light was set to white, a command that only changes the saturation turned it red instead of the color it had before.
- RGBW lights: a color picked right after the Shelly reported a white color temperature could briefly be shown as white.

## [0.12.0-beta.1] - 2026-12-30

### Added

- **Virtual thermostat** ([#32](https://github.com/keremerkan/homebridge-shelly-matter/issues/32)): a heating or cooling script on a Gen 2+ Shelly that is controlled through virtual components can be shown as one thermostat in Apple Home, with its mode, the current and the target temperature. Open "Virtual thermostat" under the device in the plugin settings and choose the components. Nothing is exposed unless you set it up.

## [0.11.3-beta.2] - 2026-12-30

### Fixed

- Energy sent back through a metered relay, plug or PM Mini (such as a balcony solar system) was also counted as consumed. Shelly includes returned energy in its total counter, so the plugin now subtracts it. If a channel has ever sent energy back, its consumed total drops once after this update; channels that never did are unchanged.

## [0.11.3-beta.1] - 2026-12-30

### Fixed

- Gen 1 EM and 3EM: normal consumption could be marked as power sent to the grid ([#31](https://github.com/keremerkan/homebridge-shelly-matter/issues/31)). These meters report a negative power factor for capacitive loads (such as an induction stove), whatever the direction. The power factor now follows the direction of the measured power, so power really sent to the grid is still reported as such.

## [0.11.2] - 2026-12-22

### Fixed

- Covers stayed at "Closing..." or "Opening..." in Apple Home although they had stopped ([#30](https://github.com/keremerkan/homebridge-shelly-matter/issues/30)): moving a cover with its wall switch or the Shelly app never updated the position Home expects it to reach, and neither did stopping it on the way.
- Gen 1 rollers (Shelly 2.5) were never shown as moving.
- The plugin could crash when a Shelly got a new IP address while the plugin was still trying to connect to the old one.
- A device configured only by its hostname (without a device id) could be re-created in Apple Home at every restart, once it was also discovered on the network.
- A change made while Homebridge was starting could be missing in Apple Home until the device's next change.
- Gen 1 devices configured by hostname instead of IP address only showed changes made at the device (such as its wall switch) at the hourly refresh.
- Power fed back through a relay, plug or PM Mini (a negative reading, such as a balcony solar system) was ignored, so the last positive reading stayed.

### Changed

- The Shelly 2PM Gen4 in cover mode is confirmed by field testing ([#30](https://github.com/keremerkan/homebridge-shelly-matter/issues/30)).

## [0.11.1] - 2026-12-19

### Fixed

- Water leaks detected by the Shelly Flood Gen4 and Flood S Gen4 were never reported ([#27](https://github.com/keremerkan/homebridge-shelly-matter/pull/27), thanks @lioramsalem): the sensor appeared in Apple Home but always showed no leak. If you rely on one of these sensors, please update.

### Changed

- The Shelly Flood Gen4 and Flood S Gen4 are confirmed by field testing ([#27](https://github.com/keremerkan/homebridge-shelly-matter/pull/27)).

## [0.11.0] - 2026-12-10

### Changed

- The Shelly protocol layer is updated to matterbridge-shelly 2.8.3: a device that reports no firmware version no longer fails to load, and a device without RPC over UDP settings (such as the Wall Display) logs a warning instead of an error.

## [0.10.2] - 2026-12-06

### Fixed

- A Shelly firmware update or rename made Apple Home treat the accessory as a new one, in the bridge's room, after the next restart ([#25](https://github.com/keremerkan/homebridge-shelly-matter/issues/25)). The plugin re-added the accessory to pass on the new firmware version, and since Homebridge 2.5.1 a re-added accessory gets a new identity. The new firmware version and name are now written to the existing accessory, which stays where it is.

## [0.10.1] - 2026-10-18

### Fixed

- Dimmable lights did not switch on when their brightness was set while they were off ([#24](https://github.com/keremerkan/homebridge-shelly-matter/issues/24)): the Shelly only received the new brightness and stayed off, while Home showed it on. This hit the light tile in the Homebridge UI, which turns a light on by setting its brightness, and any controller that does the same. The brightness and the on state now go to the Shelly together (off when the brightness is set to the minimum).
- Apple Home showed a dimmer's brightness 1 % lower than the Shelly in some cases (1 % for 2 %), because it rounds down; the brightness is now passed so that Home shows the Shelly's value.
- Settings form: the accessory type fields now say that they apply to relays and meters only; covers and dimmers keep their fixed type whatever is selected there.

### Changed

- The Shelly Pro Dimmer 1PM and the Shelly Dimmer Gen4 are confirmed by field testing ([#24](https://github.com/keremerkan/homebridge-shelly-matter/issues/24)).

## [0.10.0] - 2026-10-13

### Upgrade note

Some accessories are re-created once, on the first restart after updating: they reappear in Apple Home's default room, so move them back to their rooms (and check automations that use them). Which ones:

- **Battery-powered sensors** (H&T, Flood, Door/Window 2 and Smoke, plus the Plus H&T, H&T Gen3, Flood Gen4 and Plus Smoke): their battery level is now reported on their accessories, where Apple Home shows it.
- **Energy meters with a relay** (Pro EM-50, EM Gen4, Gen 1 EM / 3EM): each clamp becomes its own channel.
- **Power strips whose type was never chosen**: their sockets become outlets.
- **Devices with Plus Add-on probes** on a single relay or light: the probes move to their own "Sensors" accessory. A Plus i4 that showed add-on sensors is re-created too.

Everything else keeps its identity, rooms and automations.

### Changed

- **Battery levels now show in Apple Home** ([#19](https://github.com/keremerkan/homebridge-shelly-matter/issues/19)): Home shows no battery level on a battery-powered device itself, only on its accessories. The level is now reported on each accessory (for example the temperature and the humidity of an H&T), so it shows there. This applies to the Gen 1 H&T, Flood, Door/Window 2 and Smoke, the Button1 and BLU devices; before, Home showed no battery level for them (a placeholder 100 % on thermostats). The Plus H&T, H&T Gen3, Flood Gen4 and Plus Smoke, which report their battery differently, had no battery level at all and now have one too. Existing accessories of these battery devices are re-created once on the first restart after updating; reassign their rooms afterwards.
- Power strips (Power Strip 4 Gen4) default to outlets like plugs, so their sockets show the wattage on the tile ([#21](https://github.com/keremerkan/homebridge-shelly-matter/issues/21)). Strips whose type was never chosen are re-created once as outlets; set `accessoryType` to keep another type.
- **Energy meter clamps are their own channels** ([#14](https://github.com/keremerkan/homebridge-shelly-matter/issues/14)): on EM devices with a relay (Pro EM-50, EM Gen4, Gen 1 EM / 3EM), the first clamp was merged onto the relay's accessory, so the relay showed that clamp's power although the relay (a contactor output) is not what the clamp measures. Every clamp is now its own meter channel (an electrical sensor, or a virtual outlet with tile wattage) that can be named, hidden and typed, and the relay is a plain relay. These devices' accessories are re-created once, on the first restart after updating; reassign their rooms afterwards. To keep the first clamp's wattage on the relay's tile, turn on the new `clampOnRelay` option (below).
- Meter channels are addressed with `meter` in a device's `channels` (`{ "meter": 0, "accessoryType": "outlet" }`), since the relay and the first clamp are both 0 on EM devices. Existing `channel` entries for meters keep working on devices without a relay (3EM, PM Mini); saving the settings table rewrites them.

### Added

- **Unreachable devices show "No Response"** ([#22](https://github.com/keremerkan/homebridge-shelly-matter/issues/22)): when the plugin loses a Shelly (for example it loses power) and cannot reach it again for 90 seconds, its accessories show "No Response" in Home instead of appearing to work while changes never reach the device; they recover as soon as it is back. Devices without a WebSocket (RPC over UDP, Gen 1) are checked every 30 seconds for this. Using a device in Home also checks it: one that does not answer shows "No Response" within seconds, and a change sent to a device that is not connected at all fails (Home reports it and keeps the old state). When a device is back (or reconnects), it is read anew and Home shows its real state, replacing a change Home sent while it was away. Battery devices that sleep between reports are never marked, and BLU devices follow their gateway.
- **Color lights** ([#16](https://github.com/keremerkan/homebridge-shelly-matter/issues/16)): the Plus RGBW PM in RGB or RGBW mode (and the Pro RGBWW PM's RGB channel) is exposed as a Matter color light with brightness, color and white temperature, plus power metering. In RGBW mode whites use the white channel, tinted with the color channels for warmer temperatures, and pale colors move their white part to the white channel too; in RGB mode whites are mixed from the color channels. A white chosen in Home stays a white temperature (also after a restart), and color or white changes made in the Shelly app show up in Home (with thanks to @tomo2403, #17).
- **BLU devices** ([#19](https://github.com/keremerkan/homebridge-shelly-matter/issues/19)): devices paired to a Shelly BLU gateway are accessories of their own, each with its battery level: BLU TRV as a heating thermostat (Off sets its frost-protection minimum, Heat restores the previous setpoint), BLU Motion as motion + light level, BLU H&T as temperature + humidity, BLU Door/Window as contact + light level. Each can be named and hidden in the settings like any device.
- **Forget** (settings table): removes a device that is gone (or unwanted) completely - its table row, its configuration entry, its bridge accessories and its saved state - after Save and a restart. Deleting the config entry alone never worked, because the bridge re-registers every cached accessory at startup. A device that is still on the network is found again; use Hide for those (with thanks to @tomo2403, [#20](https://github.com/keremerkan/homebridge-shelly-matter/pull/20)).
- **Buttons** ([#15](https://github.com/keremerkan/homebridge-shelly-matter/issues/15)): input-only devices (i3, Plus i4, i4 Gen3/Gen4, Button1) expose their inputs in button (momentary) mode as Matter buttons, usable in Apple Home automations with single, double and long press. Triple presses are not passed on, since Apple Home has no trigger for them. Inputs in toggle mode and the inputs of devices with an output (relays, covers, lights, including RGB/RGBW lights not mapped yet) are not mapped. A Plus i4 that already showed add-on sensors is re-created once.
- **`clampOnRelay`** (EM devices with a relay; settings table: "first clamp on the relay"): shows the first clamp's power and energy on the relay's accessory, so the relay tile shows the wattage and still switches. Use it when that clamp measures the circuit the relay switches. Off by default; changing it re-creates the device's accessories.
- **Meter channels as virtual outlets** ([#13](https://github.com/keremerkan/homebridge-shelly-matter/issues/13)): a meter channel (3EM phase, EM clamp, PM Mini) can be shown as an outlet, so Apple Home displays its live wattage on the tile (it shows tile wattage only for outlet types). Choose "Outlet" in the meter row's type dropdown, or set `accessoryType: "outlet"` on the channel (or on the device when it has no relay channels). The switch on such a tile does nothing. Changing it re-creates the accessory once.

### Fixed

- Add-on probes on a device with a single output (a relay or a light) are now their own "Sensors" accessory, as on split devices ([#16](https://github.com/keremerkan/homebridge-shelly-matter/issues/16)). Grouped with the output, Apple Home showed the device as a thermometer and its output could only be switched from inside the accessory. Affected devices are re-created once.
- Settings table: the RPC-over-UDP hint no longer claims a device's destination is "not this host" when it may only be waiting for a restart or have a different listen port; it now says what to check.
- Settings form: the device's "Accessory type" help text started with a stray ". " and lacked its first sentence.
- The Shelly protocol layer is updated to matterbridge-shelly 2.7.0, which includes the Range Extender fix this plugin carried locally (#5). Gen 2+ devices on port 443 are reached over HTTPS and secure WebSocket.
- Settings table: a BLU gateway, or a device with nothing to expose yet, no longer offers a type, name and hide control (it was offered "Light"); a gateway row says how many paired devices it has, which are listed separately ([#19](https://github.com/keremerkan/homebridge-shelly-matter/issues/19)).
- A device that changed while Homebridge was down (a firmware update or a rename) could fail to re-register at startup with "already registered" and drop off the bridge for a while ([#5](https://github.com/keremerkan/homebridge-shelly-matter/issues/5)): the old registration is now fully removed before the new one is added.
- A device whose name is longer than 32 characters failed to register (Matter limits accessory names to 32 characters); the name is now shortened instead.
- Hardening against misbehaving hosts on the local network (with thanks to @tomo2403, #18): a device id that is not a plain file name is rejected before it names a cache file, response bodies are size- and time-limited, `Shelly.GetComponents` paging stops when a page makes no progress, UDP reports cannot create unlimited components or refreshes, the Gen 1 password no longer appears in the debug log, and a device reporting a non-string name or model no longer empties the settings table.
- Settings table: rows are labelled by what they are (`ch N` for relays, `meter N` for meters, `total`/`phase A–C` on three-phase meters, the probe kind for add-on sensors) instead of by table position, so a label no longer changes meaning when the row set changes, e.g. when the first clamp moves onto the relay ([#7](https://github.com/keremerkan/homebridge-shelly-matter/issues/7)).

## [0.9.1] - 2026-09-12

### Added

- **Shelly Plus Add-on probes** ([#12](https://github.com/keremerkan/homebridge-shelly-matter/issues/12), confirmed on hardware): temperature and humidity probes attached to a Gen 2+ relay are exposed as sensor parts. On a single-channel device they join the device's accessory; on a device whose channels are split they form one extra "Sensors" accessory, so the split channels keep their identities and rooms. Two probes of the same kind are numbered. Devices with probes get their accessories re-created once (the probes are a composition change).

### Fixed

- A device that gains an accessory (add-on probes appearing on a device with split channels) no longer has its existing accessories re-created: only the new accessory is added, the others keep their identity and rooms.
- Gen 2+ humidity components (H&T Gen3, add-on probes) report `rh`; the plugin only read Gen 1's `value`, so their humidity never updated.
- Settings table: channel numbers written to the config are the device's component indices (add-on probes are 100+), so hiding or naming an add-on row applies to the right part.

## [0.9.0] - 2026-09-06

### Added

- **Sleeping battery devices survive restarts**: a device that is asleep when Homebridge starts (H&T, Flood, Door/Window, ...) is now restored from the state it reported when it was last awake, so its reports are picked up as soon as it wakes. Previously such a device had to be reachable at startup, and until then its reports were dropped. A device the plugin has never reached is set up the first time it reports over CoIoT, and "could not reach" is logged once instead of every minute.
- Settings table: each device shows its transport (CoIoT, WebSocket, RPC over UDP; whether it sleeps) and its host links to the device's web page; a device configured for UDP while the plugin option is off (or the reverse) is flagged.
- **RPC over UDP** for Gen 2+ devices (`rpcOverUdp`, off by default): devices configured to send their updates to `<homebridge-ip>:8585` report over UDP instead of a WebSocket, the simplest transport for Gen 2+ battery devices (verified on a Plus Plug S).
- Shelly protocol layer synced to matterbridge-shelly 2.6.0: BLU devices on gateway firmware 2.0.0+ are no longer rejected (needed for the upcoming BLU support), Gen 1 temperatures reported in Fahrenheit are converted correctly, BLU Motion ZB recognized.
- **Smoke sensors** (Shelly Plus Smoke, Shelly Smoke Gen 1): exposed as a Matter smoke alarm with battery level (mapped, not yet hardware-confirmed).
- **Shelly Gas** ([#10](https://github.com/keremerkan/homebridge-shelly-matter/issues/10), confirmed on hardware as a CO alarm): Matter has no gas detector type, so the new per-device `gasAlarm` option exposes the detector's alarm as a smoke alarm or a carbon monoxide alarm (mild gas = warning, heavy gas = critical, self-test shown as testing). Not exposed by default.
- **Shelly Door/Window 2** ([#10](https://github.com/keremerkan/homebridge-shelly-matter/issues/10), confirmed on hardware): contact (open/closed), light level, temperature and battery. The vibration (impact) detection can be exposed as a motion sensor with the new per-device `vibrationAsMotion` option (off by default: Matter has no vibration sensor type, so it is a deliberate re-mapping); an impact shows as motion for 10 seconds (each new impact restarts the window), since the sleeping sensor never reports the end of it. The Door/Window 1 follows the same paths.

### Fixed

- Covers (Shelly 2.5 / Plus 2PM / Pro 2PM in roller mode) failed to register - confirmed working on a Shelly 2.5 in roller mode after the fix, which moves covers into the tested tier: Homebridge composed the Matter window covering without its position-aware feature and rejected the position attributes, after which every retry logged an "endpoint IDs must be unique" conflict ([#11](https://github.com/keremerkan/homebridge-shelly-matter/issues/11)). The cover now declares its configuration status so the feature is composed, and a registration rejected for a reason other than "Matter server not ready" is no longer retried - the real cause is logged once instead.
- Structural changes to an already registered accessory (an update mapping new measurements, as 0.8.0 did for Gen 1 meters) are no longer applied by re-registering the accessory in place - Apple Home can corrupt the accessory's record when a known accessory reappears with a different structure ("unable to change settings", [#8](https://github.com/keremerkan/homebridge-shelly-matter/issues/8)). The plugin now detects the change, keeps the current shape for the running session (with a log line saying so), and at the next restart of Homebridge or the child bridge removes the old accessory before the bridge is visible and adds the device back as a new accessory when it connects. The accessory lands in the bridge's default room that one time; renaming and room assignment keep working normally. Renames and firmware updates still apply immediately, in place.
- Turning power metering off for a device now re-creates its accessory cleanly at the next restart (it lands in the default room once) instead of changing the registered accessory's structure in place, for the same reason.
- Accessory identities can no longer land on a previously used identity after the accessory cache was lost or a device was hidden and un-hidden: the current identity generation is recorded in the plugin's device list and every new registration goes above it.
- Devices not seen on the network during a session (sleeping battery sensors, unplugged devices) no longer lose their row in the settings UI's device list when the device list is saved; a save pending at shutdown is flushed.
- Config entries that identify a device only by a hostname (`host` without `device`) keep applying after mDNS reports the device's IP address.
- Meters without a same-index relay were composed differently by the startup rebuild than by the live registration when power metering was off (a needless re-registration on every restart for Pro 3EM / EM class devices with metering disabled); startup rebuilds and live registrations now go through one composition engine, which also fixes a differing part order for devices whose channel numbers are not sequential (Switch Add-on).
- At startup a device reachable both from its config entry and from mDNS could be created twice, leaving one orphaned WebSocket connection per device for the process lifetime.
- Settings UI: values edited in the schema form (Shelly password, debug, network interface) are no longer reverted by a later change in the device table; the network scan applies the same device id filter as the plugin; a device the plugin has not connected to yet keeps its hand-written channel settings when the table is saved.

### Changed

- Live measurement updates that arrive together (power, voltage, current of one status report) are written to Matter as one update per cluster instead of one per property - fewer transactions per report on the bridge.
- Internal cleanup: the settings UI now imports the kind and channel rules from the plugin instead of keeping copies.

## [0.8.0] - 2026-08-23

### Added

- **Gen 1 power metering** ([#4](https://github.com/keremerkan/homebridge-shelly-matter/issues/4)): the meters of Gen 1 relays, plugs and dimmers (1PM, 2.5, Plug S, Dimmer 2, ...) and the `emeters` of the Gen 1 EM/3EM now feed the same electrical clusters as Gen 2+ devices - live power (plus voltage, current and power factor where the device measures them) and cumulative energy. Gen 1 relay/dimmer meters report energy in watt-minutes; it is converted. Note that those counters reset when the device reboots (device behavior).
  Upgrade note: the endpoints of Gen 1 metered devices gain these clusters on their first connect after the update, and Apple Home moves changed accessories back into the bridge's room once. Move them back; later restarts keep the rooms.

### Fixed

- Gen 1 relays without metering (Shelly 1) no longer get a dummy 0 W power cluster - only meters that report an energy counter are mapped.
- The settings page's "untested" badge was per component kind, so it marked every dimmer and sensor untested although the Dimmer 2, H&T and Flood are confirmed. It now only marks covers, the one kind with no hardware confirmation yet; per-model status lives in the README device table.

## [0.7.0] - 2026-08-18

### Added

- **Energy meter support** ([#7](https://github.com/keremerkan/homebridge-shelly-matter/issues/7)): Shelly EM-family measurement channels (`em1`/`em`/`pm1` components, with their energy counters) are now mapped to Matter. A measurement channel with a same-numbered relay merges onto that relay's endpoint - the shape Apple Home fully supports, live tile wattage included; channels without a relay become their own electrical sensor endpoints (fully rendered by e.g. Home Assistant; Apple Home shows the accessory but no measurement tile). Exposes active/apparent power, voltage, current, frequency, power factor, and imported/returned energy. Three-phase meters (Pro 3EM, 3EM-63 Gen3) expose one endpoint per phase; the total channel is **hidden by default** because the phases already sum to it and exposing both double-counts energy in Apple Home's Energy tab (`{ "channel": 0, "hidden": false }` opts it in). A meter device's internal temperature is not mapped (it is device temperature, not ambient).
- **EM-family devices default to the outlet accessory type** (their whole point is metering, and Apple Home shows tile wattage only on outlets). This applies to new devices; existing configurations are untouched.

### Changed

- The `node-ansi-logger` dependency is replaced by a minimal local logger with the same output format and palette (see NOTICE for attribution). One less dependency to audit; its published package carried an `npm-shrinkwrap.json` that dependency scanners flag (harmless here - it locked nothing - but now moot).

- The settings UI now says that saved changes take effect after a Homebridge (or child bridge) restart - two field reports started as "the change did not work" when only a restart was missing.

### Fixed

- **Gen 1 dual-mode devices (Shelly 2, 2.5) no longer expose the inactive mode's components** ([#8](https://github.com/keremerkan/homebridge-shelly-matter/issues/8)): the protocol layer reports both the relays and the roller regardless of the configured mode, so a relay-mode 2.5 also produced a phantom cover accessory - one sharing its display name and serial with a real switch, which Apple Home's record matching can confuse across restarts (rooms shuffle between the two). Only the active mode's components are mapped now; in cover mode the roller also carries the device's power metering.
- The settings page now normalizes the configuration entries when it opens, so a config written by the raw schema form (materialized defaults, channel items without numbers) regenerates in clean form - pressing Save persists it and clears the validation warning.
- The config schema no longer requires `channel` inside channel entries: the raw schema form creates channel items without it, which failed validation despite being harmless.

- **Accessories no longer rotate on every restart for host-keyed configurations** ([#8](https://github.com/keremerkan/homebridge-shelly-matter/issues/8)): the pre-online cache rebuild resolved config entries without the device's host, so an entry that only matches by host (or a per-channel deviation on one) produced a different accessory identity than live registration - Apple Home then saw a new device on every restart, losing the room and automations each time. The rebuild now resolves with the device's last known host (from devices.json).

### Upgrade note

- On an EM device that was already exposed as a bare relay, the accessory keeps its identity and gains the measurement clusters in place. If readings do not appear right after the update, restart Homebridge once more - the bridge's accessory cache picks up new cluster shapes on the following restart.

## [0.6.0] - 2026-08-15

### Added

- **Battery sensor support** ([#6](https://github.com/keremerkan/homebridge-shelly-matter/issues/6)): Shelly H&T (temperature + humidity) and Shelly Flood (water leak + temperature) are now exposed as Matter sensor accessories, with battery level on the accessory (Matter PowerSource cluster). Environment sensors map only on sensor-only devices - relays report their internal device temperature under the same component names, and nobody wants that as a Home sensor. Sensor accessories never split (one physical unit) and have no accessory type choice. Battery sensors sleep between reports; readings update when the device wakes.

## [0.5.2] - 2026-08-10

### Fixed

- Devices reached through a **Shelly Range Extender** (host of the form `extender-ip:port`) no longer fail their WebSocket connection with "Invalid URL: ws://ip:port:80/rpc" ([#5](https://github.com/keremerkan/homebridge-shelly-matter/issues/5)): the default port is only appended when the host does not already carry one. The same fix was reported to the upstream protocol layer.

## [0.5.1] - 2026-08-09

### Fixed

- **Gen 1 devices now receive state pushes** ([#4](https://github.com/keremerkan/homebridge-shelly-matter/issues/4)): the CoIoT (CoAP) listener was never started, so a change made at the wall switch (or in the Shelly app) never reached Matter controllers - and the resulting stale tiles made the first Home app tap command the state the device was already in, appearing to do nothing. The listener now starts whenever a Gen 1 device is known: at startup when one is recorded in devices.json, on a Gen 1 mDNS discovery, or on a Gen 1 device add. Gen 2/3-only setups never bind the CoAP port (their devices use WebSocket notifications).
- **Shelly 1 and Dimmer 2 are now field-tested** (thanks to the reporter of [#4](https://github.com/keremerkan/homebridge-shelly-matter/issues/4)): Gen 1 relays and the Dimmer 2 move to the tested tier, and the README gains a "Gen 1 devices and CoIoT" note explaining the same-network requirement of CoIoT multicast and the routed-unicast alternative (CoIoT peer set to the Homebridge machine).
- The mDNS scanner's per-packet parse warnings ("Cannot decode name (bad label)" and similar) are logged at debug level now ([#4](https://github.com/keremerkan/homebridge-shelly-matter/issues/4)). They fire for malformed multicast DNS packets from any device on the network, not just Shellys, and dropping such a packet is harmless.

## [0.5.0] - 2026-08-08

### Changed

- Homebridge **v2.3.0** (stable) is now the minimum version — the first stable release containing all the Matter fixes this plugin depends on. The beta-install instructions are gone from the README and the startup version check.
- The bridged accessories' firmware version and the `AlternatingCurrent` power-measurement feature, previously carried as local patches, ship in Homebridge 2.3.0 proper ([#3976](https://github.com/homebridge/homebridge/pull/3976), [#3977](https://github.com/homebridge/homebridge/pull/3977)).
- README: commissioned controllers (fabrics) are shown in Homebridge UI v5.27.1+; the UI also auto-creates Matter-only child bridges for this plugin (Matter on, HAP off) from that version.

## [0.4.0] - 2026-07-26

### Added

- **Periodic energy reporting**: metering devices now publish Matter PeriodicEnergy measurements (per-minute energy from Shelly's `aenergy.by_minute`, with the minute window timestamps) alongside the cumulative totals — richer, spec-complete data for any Matter controller. Note: this does not change Apple's Energy view, which lists per-device usage only for certified accessories (see the README's Apple Home behaviours).
- Declared the `supports-matter` transport keyword ([homebridge#3975](https://github.com/homebridge/homebridge/issues/3975)): current Homebridge UI betas now create new child bridges for this plugin with Matter on and HAP off by default, so the misleading HAP QR code no longer appears.
- The device firmware version is part of the accessory registration signature: a Shelly firmware update now re-registers the accessory in place, keeping the reported firmware current for controllers (surfaced once Homebridge ships bridged firmware support, [homebridge#3976](https://github.com/homebridge/homebridge/pull/3976)).

## [0.3.0] - 2026-07-25

### Added

- `splitChannels` ([#2](https://github.com/keremerkan/homebridge-shelly-matter/issues/2)): multi-channel devices can expose each channel as its own accessory, so channels can be assigned to different rooms in Apple Home (rooms are per accessory — even "separate tiles" of one accessory always move rooms together). Toggle per device in the settings UI; changing it re-creates the device's accessories.
- Per-channel `name` is back — used in the Home app only when the device's channels are split (grouped devices keep using the device name plus channel number).
- Composition changes (split, type, hidden) are now applied during the bridge restart **before the Matter node comes online**, so paired controllers see a clean transition instead of a live structure mutation — the latter can desync Apple Home until the hub is rebooted.
- **Splitting is the default for multi-channel devices**: their channels usually switch unrelated loads in different rooms, so each channel now arrives as its own accessory unless `splitChannels: false` is set. **Upgrade note:** a multi-channel device that was grouped (the old default) will be re-created as split accessories on update — set `splitChannels: false` (or untick Split in the settings) before updating to keep it grouped, and expect a one-time room reassignment either way.
- Rotated accessories always get a **never previously used identity** (a rotation generation is embedded in the identity seed): reverting a change no longer resurrects endpoints controllers recently deleted, which Apple Home mishandles. Existing accessories keep their identities.

## [0.2.2] - 2026-07-25

### Changed

- Clearer startup messages ([#1](https://github.com/keremerkan/homebridge-shelly-matter/issues/1)): the version check now names the actual minimum Homebridge version (v2.2.2-beta.7), shows the version you are running, and gives the beta install command; the Matter-not-enabled warning walks through the Homebridge UI toggles ("Enable Matter", optionally disabling "Enable HAP") and points users who want classic HAP exposure to homebridge-shelly-ng.
- README states the Matter-only positioning up front, with the same pointers.

## [0.2.1] - 2026-07-25

### Changed

- Requires Homebridge **v2.2.2-beta.7 or later** (`engines.homebridge` now enforces it). The Homebridge core Matter fixes this plugin depended on ([homebridge#3972](https://github.com/homebridge/homebridge/pull/3972), [homebridge#3973](https://github.com/homebridge/homebridge/pull/3973)) are merged and published, so the custom Homebridge build is no longer needed — the README's workaround section is gone, replaced by a plain version requirement.

## [0.2.0] - 2026-07-24

### Added

- **Cover / roller support** (untested tier): Shelly covers (2PM in cover profile, Plus Shutter, Gen 1 rollers) are exposed as Matter window coverings with open/close/stop, target position, live position and movement state, and power metering where the device measures it.
- **Dimmer support** (untested tier): Shelly dimmers (Dimmer/Dimmer 2, Plus Wall Dimmer, 0-10V, Dimmer Gen3, Pro Dimmer) are exposed as Matter dimmable lights with on/off and brightness.
- Three-tier device support matrix in the README (tested / supported-untested / could-be-supported) with an issue-tracker call for reports from owners of untested devices.
- The settings UI marks cover and dimmer channels with their fixed kind and an "untested" badge, and links to the issue tracker.

### Changed

- The settings UI computes all configuration rules server-side (`/device-view` and `/apply-view`); the browser page is pure presentation, so the UI can never disagree with what the plugin registers.
- The config schema no longer forces an accessory type with a `light` default; an unset type now correctly means the kind-based default (outlet for plugs, light otherwise).
- Power-metering gating, property mapping, and unregistration bookkeeping consolidated after a code-quality review; the state-update hot path got cheaper (O(1) property lookup, energy conversions skipped while throttled).

### Fixed

- A `{ "host": ..., "hidden": true }` entry now hides its device on the mDNS discovery path too; previously the hidden flag was only honored when the device was added by IP.

### Known issues

- Still requires the pending Homebridge core Matter fixes (see the README's "Known issues"). A prebuilt Homebridge package containing them is available from [keremerkan/homebridge releases](https://github.com/keremerkan/homebridge/releases), with install instructions in the README.

## [0.1.1] - 2026-07-24

### Changed

- A device's name now applies to the whole device only; per-channel names were removed from the settings UI, config schema, and documentation. Individual channel tiles are renamed in the Home app.

## [0.1.0] - 2026-07-24

Initial release.

### Added

- Expose Shelly Gen 2/3 relays and plugs to Apple Home over Matter via the Homebridge 2.2 Matter API.
- Live power, voltage, current and cumulative energy through the Matter ElectricalPowerMeasurement / ElectricalEnergyMeasurement clusters, shown on Apple Home tiles and in the Energy view on iOS/tvOS 27+.
- Per-device and per-channel accessory types (light / outlet / switch) with kind-based defaults, friendly names, and hide toggles — all in a single `devices` configuration array.
- Multi-channel devices exposed as composed Matter bridged nodes, one endpoint per channel; accessory identity rotates cleanly when a type or composition changes.
- Settings GUI with mDNS auto-discovery, manual host entry for devices mDNS cannot reach, and a "Connected controllers" list showing the Matter fabrics (e.g. Apple Home, Apple Keychain) commissioned on the bridge.
- Shelly protocol layer (CoIoT for Gen 1, WebSocket RPC for Gen 2+, mDNS discovery, password-protected device support) vendored from [matterbridge-shelly](https://github.com/Luligu/matterbridge-shelly) by Luca Liguori (Apache-2.0) — see `NOTICE`.

### Known issues

- Requires Homebridge core Matter fixes that are not yet in a released Homebridge (composed-accessory FixedLabel/PowerSource, deferred node start). Without them, Apple Home stops responding to controls ~30 seconds after pairing. See the "Known issues" section in the README for the tracking pull requests.
