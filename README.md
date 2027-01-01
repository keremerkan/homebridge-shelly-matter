# homebridge-shelly-matter

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

[![npm version](https://img.shields.io/npm/v/homebridge-shelly-matter)](https://www.npmjs.com/package/homebridge-shelly-matter)
[![node](https://img.shields.io/node/v/homebridge-shelly-matter)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/homebridge-shelly-matter)](LICENSE)

Expose [Shelly](https://www.shelly.com) devices to Apple Home (and other Matter controllers) through [Homebridge](https://homebridge.io) 2.x — **including live power and cumulative energy metering**, which Apple Home displays starting with iOS/tvOS 27.

HomeKit's own accessory protocol (HAP) has no energy characteristics; Matter has. Homebridge v2.2.0 added the Matter `ElectricalPowerMeasurement` and `ElectricalEnergyMeasurement` clusters to its plugin API, and this plugin bridges Shelly's native metering onto them.

**This is a Matter-only plugin** — it publishes no HAP accessories, so a Matter-enabled bridge is required: in the Homebridge UI, open the plugin's bridge settings and turn on **"Enable Matter"** (optionally turning off **"Enable HAP"**, which this plugin does not use). If you want classic HAP exposure and don't need energy metering, use one of the HAP Shelly plugins instead.

## Requirements

- Homebridge **v2.3.0 or later** with [Matter enabled](https://github.com/homebridge/homebridge/wiki/Updating-To-Homebridge-v2.0) on the bridge. Earlier versions are missing the composed-accessory Matter fixes this plugin depends on — on them, Apple Home stops responding to controls ~30 seconds after pairing.
- Node.js 22.12+
- iOS/tvOS 27+ to see energy data in Apple Home (the accessories themselves work on earlier versions)

## Pairing with Apple Home

Pair using the bridge's **Matter pairing code — not the HAP QR code**. A child
bridge with HAP enabled advertises both, and since this plugin publishes no
HAP accessories, pairing the HAP QR code adds an **empty bridge with no
devices**. The Matter pairing code and QR are printed in the Homebridge log at
startup. Turning off **"Enable HAP"** in the bridge settings removes the
misleading HAP QR code entirely — recommended, since this plugin does not use
HAP at all. Homebridge UI **v5.28.0+** does all of this automatically: it
recognizes this plugin as Matter-only and creates its child bridges with
Matter on and HAP off.

## Apple Home behaviours

- **Tile wattage follows the Matter device type: only outlet-typed accessories
  show it.** Power metering works for every accessory type this plugin exposes,
  but lights and switches — even though they publish identical power and energy
  data — show no consumption on their own tiles. To get live wattage, set the
  channel's accessory type to **outlet**. Prefer a light look? Use the Home
  app's **"Show As" → Light** on the outlet afterwards — the display override
  does not affect wattage (verified against certified hardware as well), and
  "Show As" is only offered on outlet-typed accessories in the first place.
- **Before iOS 27.3, Apple's Energy view listed individual devices only for
  accessories paired with Apple Home directly, not for accessories behind a
  bridge.** Bridged accessories' consumption was counted in the whole-home
  total, but they were not listed in the power breakdown, regardless of
  accessory type, reporting shape, power topology or endpoint structure.
  Homebridge exposes every plugin accessory behind its bridge, so this was an
  Apple limitation, not a plugin gap. We reported it to Apple and it is fixed
  in iOS 27.3 (since beta 2): update to list bridged devices. The per-device usage history ("Usages"
  tiles) is a separate feature that requires a connected electricity
  account, currently offered with participating US utilities only; no
  accessory, bridged or direct, gets it without one.
- **A device the plugin cannot reach shows "No Response".** About 2 minutes
  after a device loses power, or within seconds when you use it in Home, its
  accessories show "No Response" until it is back (within seconds to half a
  minute), so a change in Home never looks done when it did not reach the
  device. Once it is back, Home shows its real state. Apple Home only refreshes an accessory you are not using when you
  open or use it. Battery devices that sleep between reports are exempt (that
  is normal for them).
- **Battery level is shown on a device's accessories, not on the device.**
  For a battery-powered device, such as an H&T, a Door/Window or a BLU TRV,
  Apple Home shows no battery level on the device itself, but each of its
  accessories (for example the temperature and the humidity of an H&T) shows
  the correct one. Open one of them to see it.
- Commissioned controllers (fabrics) are shown in the Homebridge UI starting
  with v5.28.0 (plugin menu > Bridge Settings); this plugin also lists them in
  its own settings page ("Connected controllers").

## Device support

Support comes in three tiers. "Tested" means validated against real devices on
a live Apple Home installation; "untested" means the mapping is implemented by
faithfully following the same protocol layer the tested devices use, but no
real device of that kind has been on our bench yet. **If you run an untested
device, please [report whether it works](https://github.com/keremerkan/homebridge-shelly-matter/issues)** —
one confirmation moves it to tested.

### Supported and tested

- **Shelly Gen 2/3 relays and plugs** (Plus/Pro 1, 1PM, 2PM in switch profile, Pro 4PM, Plus Plug S, …)
  - On/off control (as light, outlet, or switch — configurable per channel)
  - Live power (W), voltage, current
  - Cumulative energy (kWh), including returned energy where the device measures it
- Multi-channel devices appear as **independent accessories per channel by default**, so each channel can live in its own room; set `splitChannels: false` to group them into a single accessory with a control per channel.
- **Shelly Gen 1 relays and the Dimmer 2** (Shelly 1, 1PM, 2.5 in relay mode, Dimmer 2 — confirmed by field
  testing, [#4](https://github.com/keremerkan/homebridge-shelly-matter/issues/4), [#8](https://github.com/keremerkan/homebridge-shelly-matter/issues/8), [#28](https://github.com/keremerkan/homebridge-shelly-matter/issues/28)): on/off, dimmer brightness,
  and live state updates from the wall switch over CoIoT (see the Gen 1 note below).
  Gen 1 power metering (1PM, 2.5, Plug S, Dimmer 2, EM/3EM meters) is mapped as of 0.8.0 -
  note that Gen 1 relay/dimmer energy counters reset when the device reboots (device behavior).
- **Shelly Pro Dimmer 1PM and Dimmer Gen4** — confirmed by field testing,
  [#24](https://github.com/keremerkan/homebridge-shelly-matter/issues/24): on/off, brightness
  and power metering.
- **Shelly 2.5 in roller mode and 2PM Gen4 in cover mode** — confirmed by field testing,
  [#11](https://github.com/keremerkan/homebridge-shelly-matter/issues/11), [#30](https://github.com/keremerkan/homebridge-shelly-matter/issues/30): open/close/stop,
  target position, position and movement state, power metering.
- **Battery sensors: Shelly H&T (SHHT-1) and Shelly Flood (SHWT-1)** — confirmed by field
  testing, [#6](https://github.com/keremerkan/homebridge-shelly-matter/issues/6): temperature,
  humidity, water leak, and battery level. Battery sensors sleep between reports, so readings
  update when the device wakes (periodically or on change), not continuously. The Shelly Flood
  Gen4 and Flood S Gen4 are confirmed by field testing as of 0.11.1 ([#27](https://github.com/keremerkan/homebridge-shelly-matter/pull/27)).
  The newer H&T generations (Plus H&T, H&T Gen3) are implemented but not hardware-confirmed.
  The Shelly Door/Window 2 (contact, light level, temperature, battery) is confirmed by
  field testing as of 0.9.0 ([#10](https://github.com/keremerkan/homebridge-shelly-matter/issues/10));
  its vibration detection can be exposed as a motion sensor with `vibrationAsMotion`
  (confirmed too; raise the sensor's "Vibration sensitivity" in the Shelly app if impacts
  do not register, the factory default of 50 is often too low).
  **Shelly Plus Add-on probes** (temperature/humidity sensors on a Gen 2+ relay) are confirmed
  by field testing ([#12](https://github.com/keremerkan/homebridge-shelly-matter/issues/12)):
  the probes form one extra "Sensors" accessory next to the device's own accessories, so the
  outputs keep a normal tile (tap to switch) and their rooms.
  The Shelly Gas has no Matter equivalent; its alarm is exposed as a smoke or CO alarm of
  your choice with `gasAlarm`, confirmed as a CO alarm by field testing
  ([#10](https://github.com/keremerkan/homebridge-shelly-matter/issues/10)).
  Battery sensors that are asleep when Homebridge starts are restored from their last
  reported state (once the plugin has seen them awake once) and refresh when they next report.
  Gen 1 sensor models report over CoIoT — the note below applies.
- **BLU devices** ([#19](https://github.com/keremerkan/homebridge-shelly-matter/issues/19)):
  devices paired to a Shelly BLU gateway (BLU Gateway Gen3, or a Gen 2+ device acting
  as one) appear as accessories of their own, each with its battery level. The BLU TRV
  (a heating thermostat) and the BLU Motion (motion + light sensor) are confirmed by
  field testing; the BLU H&T (temperature + humidity) and BLU Door/Window (contact +
  light level) are implemented but not hardware-confirmed. Add the BLU device on the
  gateway itself (its web page, as a Bluetooth/BTHome device): a device linked only
  through the Shelly cloud is not visible to the plugin. They are named after their name
  in the Shelly app (or model + last address digits) and can be renamed or hidden in the
  settings like any device. The BLU TRV has no off: Off in Home sets its frost-protection
  minimum (4 °C), and Heat restores the setpoint it had.

### Supported, not yet tested on real hardware

- **Other covers / rollers** (other 2PM models in cover profile, Pro Dual Cover, Shutter): same cover
  mapping as the confirmed Shelly 2.5 and 2PM Gen4, but no hardware confirmation yet.
- **Other Gen 2+ dimmers** (Plus Wall Dimmer, 0-10V Dimmer, Dimmer Gen3, Pro Dimmer 2PM):
  on/off and brightness.
- **Other Gen 1 models** (1L, 2, 4Pro, Gen 1 plugs): same protocol paths as the
  tested Gen 1 devices, but no hardware confirmation yet.
- **Smoke sensors** (Plus Smoke, Shelly Smoke Gen 1): smoke alarm and battery level.


### Gen 1 devices and CoIoT

Gen 1 devices report state changes (wall switch, Shelly app) over **CoIoT**, a
multicast protocol that does not cross network boundaries. If your Shellys are
on a different network or VLAN than Homebridge, commands from the Home app will
work (those travel over routed HTTP) but state changes will not appear. Either
keep Gen 1 devices on the same network as Homebridge, or set each device's
**CoIoT peer** (device web page > Internet & Security > Advanced Developer
Settings) to `<homebridge-ip>:5683`, which sends updates as routed unicast and
works across networks (allow UDP port 5683 through any firewall between them).
"Enable CoIoT" must be on either way.

### Could be supported — ask for it

The vendored protocol layer already parses these; they need (and will get) a
Matter mapping. [Open an issue](https://github.com/keremerkan/homebridge-shelly-matter/issues)
if you own one and want it prioritized — we can usually provide a beta build to test:

- Gen 1 color lights (RGBW2 in color mode, Color Bulb) and CCT (tunable white) channels
- Sensors: Motion (Gen 1 Shelly Motion), BLU buttons
- Inputs in toggle mode, and the wall inputs of relays
- TRV / thermostats (Gen 1 Shelly TRV, Gen 2+ thermostat components). A script-based thermostat
  made of virtual components can be exposed with `virtualThermostat` (see the options below)

Not mappable to Matter as what they are: gas detectors (no Matter device type; exposed as a smoke or CO alarm with `gasAlarm`), tilt.

### Device table

The device id (shown in the plugin's log and settings page, e.g. `shellyplus1-A1B2C3`)
identifies the model. Statuses: ✅ tested on real hardware · 🧪 in beta with a field
tester · 🟡 implemented, awaiting a hardware confirmation · ⏳ planned, [ask for it](https://github.com/keremerkan/homebridge-shelly-matter/issues) · ❌ not mappable to Matter.

| Device | Device id starts with | Exposed as | Status |
|---|---|---|---|
| Shelly 1 | `shelly1` | light / outlet / switch | ✅ [#4](https://github.com/keremerkan/homebridge-shelly-matter/issues/4) |
| Shelly 1PM (Gen 1) | `shelly1pm` | light / outlet / switch + power/energy | ✅ [#28](https://github.com/keremerkan/homebridge-shelly-matter/issues/28) |
| Shelly Plus 1 | `shellyplus1` | light / outlet / switch | ✅ |
| Shelly Plus Plug S | `shellyplusplugs` | outlet + power/energy | ✅ |
| Shelly Plug S MTR Gen3, Power Strip 4 Gen4 | `shellyplugsg3`, `shellypstripg4` | light / outlet / switch + power/energy (the strip: 4 channels) | ✅ [#21](https://github.com/keremerkan/homebridge-shelly-matter/issues/21) |
| Shelly Pro 2PM (switch profile) | `shellypro2pm` | 2× light / outlet / switch + power/energy | ✅ |
| Shelly Pro 4PM | `shellypro4pm` | 4× light / outlet / switch + power/energy | ✅ [#2](https://github.com/keremerkan/homebridge-shelly-matter/issues/2) |
| Shelly Dimmer 2 | `shellydimmer2` | dimmable light + power/energy | ✅ [#4](https://github.com/keremerkan/homebridge-shelly-matter/issues/4) |
| Shelly Pro Dimmer 1PM, Shelly Dimmer Gen4 | `shellyprodm1pm`, `shellydimmerg4` | dimmable light + power/energy | ✅ [#24](https://github.com/keremerkan/homebridge-shelly-matter/issues/24) |
| Shelly H&T (SHHT-1) | `shellyht` | temperature + humidity + battery | ✅ [#6](https://github.com/keremerkan/homebridge-shelly-matter/issues/6) |
| Shelly Flood (SHWT-1) | `shellyflood` | water leak + temperature + battery | ✅ [#6](https://github.com/keremerkan/homebridge-shelly-matter/issues/6) |
| Shelly Flood Gen4, Shelly Flood S Gen4 | `shellyfloodg4`, `shellyfloodsg4` | water leak + battery | ✅ [#27](https://github.com/keremerkan/homebridge-shelly-matter/pull/27) |
| Shelly 2.5 (relay mode) | `shellyswitch25` | 2× light / outlet / switch | ✅ [#8](https://github.com/keremerkan/homebridge-shelly-matter/issues/8) |
| Shelly 2.5 (roller mode) | `shellyswitch25` | window covering + power/energy | ✅ [#11](https://github.com/keremerkan/homebridge-shelly-matter/issues/11) |
| Other Gen 1 relays/plugs (1L, 2, 4Pro, Plug, Plug S) | `shelly1l`, `shellyplug` … | light / outlet / switch + power/energy where the device meters | 🟡 |
| Gen 2+ relays (Plus 1PM, Plus 2PM switch, Pro 1/1PM/2/3, Minis, Gen3/Gen4 models, outdoor plugs) | `shellyplus1pm`, `shellyplus2pm`, `shellypro1pm`, `shellypro3`, `shelly1g3`, `shelly1mini`, `shellyplugsg3` … | light / outlet / switch + power/energy where measured | 🟡 |
| Shelly 2PM Gen4 (cover profile) | `shelly2pmg4` | window covering + power/energy | ✅ [#30](https://github.com/keremerkan/homebridge-shelly-matter/issues/30) |
| Other covers / rollers (Plus/Pro/Gen3 2PM cover profile, Pro Dual Cover, Shutter) | `shellyplus2pm`, `shellypro2cover`, `shellyshutter` … | window covering + power/energy where measured | 🟡 |
| Other dimmers (Dimmer 1, Plus Wall Dimmer, 0-10V/DALI dimmers, Dimmer Gen3, Pro Dimmer 2PM, Duo, Vintage) | `shellydimmer`, `shellypluswdus`, `shellyplus010v`, `shellyddimmerg3`, `shellydimmerg3`, `shellyprodm2pm`, `shellybulbduo`, `shellyvintage` … | dimmable light | 🟡 |
| Newer H&T generations (Plus H&T, H&T Gen3) | `shellyplusht`, `shellyhtg3` | temperature + humidity + battery | 🟡 |
| Shelly Door/Window 2 | `shellydw2` | contact + light level + temperature + battery (vibration as motion, opt-in) | ✅ [#10](https://github.com/keremerkan/homebridge-shelly-matter/issues/10) |
| Shelly Door/Window 1 | `shellydw` | contact + light level + battery (vibration as motion, opt-in) | 🟡 |
| Shelly Plus Smoke, Shelly Smoke (Gen 1) | `shellyplussmoke`, `shellysmoke` | smoke alarm + battery | 🟡 |
| Shelly Plus Add-on probes (on any Gen 2+ relay) | `temperature:100`, `humidity:100` components | temperature / humidity parts in a separate "Sensors" accessory | ✅ [#12](https://github.com/keremerkan/homebridge-shelly-matter/issues/12) |
| Shelly Gas | `shellygas` | alarm as smoke or CO alarm (opt-in `gasAlarm`; no Matter gas type) | ✅ [#10](https://github.com/keremerkan/homebridge-shelly-matter/issues/10) (CO alarm mode) |
| Motion sensors | `shellymotionsensor`, `shellymotion2` | motion + battery | ⏳ |
| Buttons and inputs (Button1, i3, Plus i4, i4 Gen3/Gen4) | `shellybutton1`, `shellyix3`, `shellyplusi4`, `shellyi4g3` … | inputs in button (momentary) mode as Matter buttons: single, double and long press for Home automations (Apple Home has no triple-press trigger); toggle-mode inputs are not mapped yet | ✅ i3 ([#15](https://github.com/keremerkan/homebridge-shelly-matter/issues/15)), Button1 ([#29](https://github.com/keremerkan/homebridge-shelly-matter/issues/29)), 🟡 others |
| Plus RGBW PM in RGB / RGBW mode, Pro RGBWW PM (its RGB channel) | `shellyplusrgbwpm`, `shellyprorgbwwpm` | color light with brightness, color and white temperature (in RGBW mode the white channel makes the whites and the white part of pale colors), power metering; in light mode the Plus RGBW PM is four dimmable lights | ✅ Plus RGBW PM ([#16](https://github.com/keremerkan/homebridge-shelly-matter/issues/16)), 🟡 Pro RGBWW PM |
| Gen 1 color lights and CCT (RGBW2 in color mode, Color Bulb, Pro RGBWW PM's CCT channel) | `shellyrgbw2`, `shellycolorbulb` … | color / tunable white lights | ⏳ |
| Shelly EM Gen4 | `shellyemg4` | relay as outlet, plus each clamp as its own meter channel: electrical sensor, or virtual outlet with tile wattage (`{ "meter": 0, "accessoryType": "outlet" }`); `clampOnRelay` shows the first clamp on the relay tile instead | ✅ [#7](https://github.com/keremerkan/homebridge-shelly-matter/issues/7) |
| Shelly Pro 3EM / 3EM-63 Gen3 | `shellypro3em`, `shelly3em63g3` | phase A/B/C electrical sensor endpoints, or virtual outlets with tile wattage (`accessoryType: "outlet"` per phase) (the total channel is hidden by default - the phases already sum to it, and exposing both double-counts in Apple Home's Energy tab; `{ "meter": 0, "hidden": false }` opts it in) | ✅ [#3](https://github.com/keremerkan/homebridge-shelly-matter/issues/3) |
| Other energy meters (Gen 1 EM / 3EM, Pro EM-50, PM Mini) | `shellyem`, `shellyem3`, `shellyproem50`, `shellypmmini` … | each clamp/channel as its own meter channel: electrical sensor, or virtual outlet with tile wattage; the relay, where one exists, is exposed on its own as an outlet (it drives a contactor, the clamps measure independently; `clampOnRelay` shows the first clamp on it); Apple shows no tile for an electrical sensor | 🟡 [#14](https://github.com/keremerkan/homebridge-shelly-matter/issues/14) |
| TRV / thermostats (Gen 1) | `shellytrv` … | thermostat | ⏳ |
| BLU TRV, BLU Motion | `shellyblu-<address>`, via a Shelly BLU gateway | thermostat / motion + light, each with battery | ✅ [#19](https://github.com/keremerkan/homebridge-shelly-matter/issues/19) |
| BLU H&T, BLU Door/Window | `shellyblu-<address>`, via a Shelly BLU gateway | temperature + humidity / contact + light, each with battery | 🟡 |
| BLU buttons and remotes | via a Shelly BLU gateway | buttons | ⏳ |
| Shelly Wall Display | `shellywalldisplay` | — (it is a controller, not an accessory) | ❌ |

Devices without supported components are discovered but skipped with a log message.

## Configuration

Most configuration happens in the plugin settings UI: discovered devices appear in a table where each device gets a friendly name, and each device (or each channel of a multi-channel device) gets an accessory type and a hide toggle. Everything is stored in a single `devices` array:

```json
{
  "platform": "ShellyMatter",
  "name": "ShellyMatter",
  "mdnsDiscover": true,
  "devices": [
    { "device": "shellyplus1-441793AABBCC", "name": "Office Ceiling" },
    { "device": "shellyplus1-441793DDEEFF", "accessoryType": "switch" },
    {
      "device": "shellypro2pm-EC62AABBCC",
      "name": "Garage",
      "channels": [
        { "channel": 0, "name": "Garage Light" },
        { "channel": 1, "name": "Garage Door", "accessoryType": "switch" }
      ]
    },
    {
      "device": "shellypro2pm-EC62DDEEFF",
      "name": "Cinema",
      "splitChannels": false,
      "channels": [
        { "channel": 1, "accessoryType": "switch", "hidden": true }
      ]
    },
    { "host": "192.168.1.50", "powerMetering": false },
    { "device": "shellydw2-483FDAAABBCC", "name": "Package Box", "vibrationAsMotion": true },
    { "device": "shellygas-7C87CEAABBCC", "gasAlarm": "smoke" },
    {
      "device": "shelly1minig3-543204AABBCC",
      "virtualThermostat": { "power": "thermostat_control", "current": "measured_t", "target": "target_t", "running": "heating" },
      "channels": [{ "channel": 0, "hidden": true }]
    }
  ]
}
```

- `device` — the device id. One entry per physical device.
- `host` — IP address/hostname, optionally with a port (`ip:port`, e.g. a device behind a Shelly Range Extender); needed for devices mDNS cannot find, or for every device when mDNS discovery is disabled (they are added directly).
- `name` — the name shown in the Home app.
- `accessoryType` — `light`, `outlet`, or `switch` for relay/switch channels (covers and dimmers have a fixed type). Defaults: plugs and power strips are outlets, wired relay devices are lights. On a **meter channel** (EM/3EM clamps, PM Mini), `outlet` shows the channel as a virtual outlet so Apple Home displays its live wattage on the tile (Apple shows tile wattage only for outlet types); the switch on that tile does nothing. Set it on the meter's `channels` entry (`{ "meter": 0, "accessoryType": "outlet" }`), or on the device when the device has no relay channels.
- `hidden` — set `true` to not expose the device (or a channel) to Matter at all. One inverted default: on three-phase meters the total channel (meter 0) is hidden unless you set `"hidden": false` on it — the phases already sum to the total, and exposing both would double-count energy in Apple Home.
- **Forget** (button in the settings table) — for a device that is gone: removes its row, its configuration entry and its bridge accessories after you press Save and restart the child bridge. Deleting the entry by hand in the JSON does not remove the accessory (the bridge re-registers every cached accessory at startup); use Forget, or `hidden: true`. A device that is still on the network is found again by mDNS, so use `hidden` for those.
- `channels` — per-channel settings for multi-channel devices: `name`, `accessoryType`, `hidden`. An entry addresses a relay, cover or dimmer channel with `channel` and an energy meter channel (EM/3EM clamp or phase, PM Mini) with `meter`, both 0-based as on the device (on EM devices the relay and the first clamp are both 0). Older configs that address a meter by `channel` keep working on devices without a relay; the settings table rewrites them to `meter` when saved. A channel `name` is only used in the Home app when the device's channels are **split** into separate accessories (the default) — grouped devices always use the device `name` plus the channel number, and their tiles are renamed in the Home app. Channels without an entry use the device settings.
- `splitChannels` — multi-channel devices only, **on by default**: each channel is its own accessory, so channels can be assigned to different rooms (Apple Home assigns rooms per accessory — even "separate tiles" of one accessory always move rooms together). Set `false` to expose the device as one grouped accessory. Changing this re-creates the device's accessories with fresh identities — reassign rooms after.
- `powerMetering` — set `false` to drop the power/energy clusters on a metering device.
- `vibrationAsMotion` — Door/Window sensors only (in the settings table: "impact as motion"): set `true` to expose the vibration (impact) detection as a motion sensor; an impact shows as motion for 10 seconds, each new impact restarts that window (Matter has no vibration sensor type, so Apple Home shows it as motion; off by default).
- `gasAlarm` — Shelly Gas only (in the settings table: "alarm shown as"): `smoke` or `co` exposes the detector's alarm as a smoke or carbon monoxide alarm (mild gas = warning, heavy gas = critical; the ppm value is not shown). Matter has no gas detector type, so this is a deliberate re-mapping; not exposed by default. The detection itself is a device setting: enable vibration and raise "Vibration sensitivity" in the Shelly app (the factory default of 50 is often too low; 100 works).
- `virtualThermostat` — Gen 2+ devices whose heating or cooling is controlled by a script through [virtual components](https://shelly-api-docs.shelly.cloud/gen2/DynamicComponents/Virtual/) (in the settings table: "Virtual thermostat", with a dropdown per component): shows them as one thermostat with its mode, the current and the target temperature. `power` (boolean), `current` and `target` (numbers) are required, in °C unless the component's unit is set to °F; `running` (boolean, optional) tells whether it is heating or cooling right now. `cooling` (boolean, optional) is on in cooling mode and off in heating mode, and can be switched by the script and from Home; without it the thermostat only heats, and a script can gain cooling later without the thermostat being re-created. Each is the component's role (`target_t`, for components managed by a script) or its key (`number:201`). The thermostat is an accessory of its own; its name can be set with `{ "channel": 200, "name": "..." }`. Hide the relay the script switches, so it is not switched from Home by accident. Off by default, not hardware-confirmed yet.
- `clampOnRelay` — EM devices with a relay (Pro EM-50, EM Gen4, Gen 1 EM / 3EM; in the settings table: "first clamp on the relay"): set `true` to show the first clamp's power and energy on the relay's accessory instead of as a meter channel of its own, so the relay tile shows the wattage (as an outlet) and still switches. Use it when that clamp measures the circuit the relay switches; the relay itself measures nothing. Off by default.

Devices need no entry at all when the defaults fit — entries only record deviations.

The platform also accepts `rpcOverUdp` (default `false`): see [RPC over UDP](#rpc-over-udp-gen-2) below. It also accepts `mdnsDiscover` (default `true`). Set it to `false` to turn off background mDNS discovery — devices with a configured `host` still connect directly, so this is safe once every device has a fixed IP. New devices are then added by IP in this list, or via the settings UI's **Scan network** button (which runs a one-off scan regardless of this setting).

## RPC over UDP (Gen 2+)

Gen 2+ devices normally report state changes over a WebSocket the plugin keeps
open to each device. `rpcOverUdp: true` (settings form: "RPC over UDP") makes
the plugin also listen on UDP port 8585, and devices you configure for it push
their reports there instead:

1. On the device's web page open **Settings > RPC over UDP**, enable it, set the
   destination to `<homebridge-ip>:8585` and the listening port to `8585`.
2. Reboot the device (the setting only takes effect after a restart).
3. Restart Homebridge (or the child bridge). The settings table then shows
   "RPC over UDP" under the device; devices without the setting stay on
   "WebSocket", and a device configured for UDP while the plugin option is off
   (or pointing at another host) is flagged there.

Which transport for which device:

- **Battery devices (Plus H&T, H&T Gen3, Flood Gen4, Flood S Gen4, Plus Smoke): use UDP.** They
  sleep and cannot hold a WebSocket, so this is the simplest way to receive
  their reports (not hardware-confirmed yet). Until it is set up, smoke and leak
  sensors are shown as "No Response", because an alarm could not reach Apple Home.
- **Always-connected devices: WebSocket is the better default.** It is
  reliable and ordered, and the plugin notices immediately when a device
  drops. UDP is fire-and-forget (a lost packet is a missed update until the
  device's next periodic report) and offers no such signal. Use it on mains
  devices only if you prefer push, e.g. on large installations. Verified on a
  Plus Plug S and two Plus 1 (Home app and wall switch both reflected immediately).
- A device has a **single** UDP destination, so it cannot also feed another
  integration over UDP; the Homebridge host needs a stable IP.

## Changing a device's accessory type or split setting

Changing the accessory type of a device or channel, hiding channels, toggling
`splitChannels`, `powerMetering`, `vibrationAsMotion`, `gasAlarm`, `virtualThermostat` or `clampOnRelay` — all
composition changes are applied when the bridge restarts, so **restart
Homebridge (or this child bridge) after saving**. Such changes deliberately
re-create the device's Matter accessories with fresh identities (Apple Home mishandles devices that reappear with the same identity
but a different structure, leaving them uneditable). The change is applied
while the bridge restarts, before it comes back online, so paired controllers
see a clean transition. Apple Home processes the change asynchronously — the
re-created accessories typically appear after **2–3 minutes**, in the room the
bridge itself is assigned to; move them to their rooms once after the change.

Make all structural changes in **one settings pass** rather than several in a
row: Apple Home ingests structure changes slowly, and back-to-back changes can
make the second one take considerably longer to appear.

Troubleshooting: Apple Home's ingestion of structure changes can stall — if a
re-created accessory has not appeared after ~5 minutes, **reboot your Apple
TV/HomePod hub** and give it a few minutes; the pending change then processes
(existing accessories keep their rooms). In the worst case the bridge may
briefly show as "Matter Accessory" with devices missing — the same hub reboot
heals it, though the bridge tile's own name/room may need to be set again.

## Uninstalling / reinstalling

If the Homebridge UI option to remove plugin data on uninstall is enabled, uninstalling this plugin also deletes the bridge's **Matter commissioning storage** — which un-pairs it from Apple Home and discards room assignments. To move or reinstall the plugin without re-pairing, keep that option off (or back up `<storage>/matter/<bridge-id>/` first); the pairing survives a plain reinstall.

## Attribution

The Shelly protocol and device layer (`src/shelly/`) is derived from [matterbridge-shelly](https://github.com/Luligu/matterbridge-shelly) by Luca Liguori, licensed under Apache-2.0 — see `NOTICE`. This plugin is an independent port to the Homebridge Matter plugin API and is not affiliated with Matterbridge or Allterco Robotics. This is not an official Shelly product.
