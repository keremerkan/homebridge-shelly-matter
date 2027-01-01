# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

`homebridge-shelly-matter` exposes Shelly devices to Apple Home (and other
Matter controllers) through Homebridge 2.3+'s Matter API (`api.matter`),
including live power and cumulative energy metering (surfaced by iOS/tvOS 27+).
No HAP accessories are published; the plugin runs best in a child bridge with
`hap.enabled: false` and `matter: {}`.

## Layout and provenance

- `src/shelly/` — **vendored** Shelly protocol layer from
  [Luligu/matterbridge-shelly](https://github.com/Luligu/matterbridge-shelly)
  **release 2.9.0** (Apache-2.0, see `NOTICE`). Keep diffs against upstream
  MINIMAL so future syncs stay easy: the only local changes are import
  rewrites (`matterbridge/logger` and `node-ansi-logger` → the local
  `./utils/logger.js` shim, `matterbridge/utils` → `./utils/index.js`,
  `matterbridge/dgram` → `./utils/network.js`, our index of the vendored parts),
  `src/shelly/utils/` vendored from Luligu/matterbridge 3.11.9 (`dgram.ts`,
  `multicast.ts`, `mdns.ts`, `coap.ts`, `unicast.ts` from its `packages/dgram`,
  with the CLI-flag `hasParameter` lookups replaced by plain `false`,
  `isFirstOnPort` removed, the "Error decoding CoAP message" log demoted to
  debug, and in `multicast.ts` a given outgoing address kept (0.0.0.0 = the
  system's route; upstream moves to the first interface after 30 s).
  `mdnsScanner.ts` and `coiotServer.ts` set `NO_INTERFACE` so that they listen
  on every interface: upstream skips VPN/Docker/bridge ones; plus
  our own `utils/logger.ts` - a minimal node-ansi-logger replacement with a
  Homebridge-blending standard-color palette), the RPC-over-UDP detection in
  `shellyDevice.ts` `create()` gated on `shelly.udpServer.isListening` (the
  platform only starts the UDP server with `rpcOverUdp: true`; without the
  gate a device configured for UDP would lose its WebSocket and get no updates,
  and every other device would log the upstream "not configured" warning),
  two reconnect log lines downgraded `log.info` → `log.debug`
  (`shellyDevice.ts` "is not connected. Starting connection..." and the same
  message in `shelly.ts`) — Gen2 idle-socket reconnect cycling is normal and
  was too noisy at info, plus
  hardening from PR #18 (each marked `local change:` in the code): device ids
  must be plain file names before they name files in the data directory
  (`shellyDevice.ts` `create`/`saveDevicePayloads`, `mdnsScanner.ts` and
  `coiotServer.ts` `saveResponse`); the `Shelly.GetComponents` paging loops stop
  without progress or past a bound (`shellyDevice.ts`); `shellyFetch.ts`
  redacts the Authorization header in its debug log, caps bodies at 8 MiB in
  its `fetch` wrapper and keeps the abort timer armed through the 401 retry
  and the body read; `devicepower:N` components
  limited to 0-15 and one sleeping-device refresh at a time, every 30 s
  (`shellyDevice.ts`); `wsClient.ts` `stop()` keeps a no-op 'error' listener (a
  socket stopped while connecting emits 'error' later, which crashed the process);
  `onUpdate` emits `virtual_update` for `boolean:N`/`number:N` and
  `componentsPayload` is public (`shellyDevice.ts`, both for the virtual
  thermostat); commands report their outcome (0.12.0-beta.3): `shellyCommand` in
  `shellyFetch.ts` rejects on an RPC error (Gen 2+ answers those with HTTP 200),
  an HTTP error, a wrong password or no answer within 5 s (null cannot tell: it
  is also what many commands answer on success), and `shellyComponent.ts` sends
  its commands with `this.send` and offers `commandResult()`; `wsClient.ts` tries
  a login once per connection (`loginSent`) and keeps it out of the log, as does
  `udpServer.ts`. Do not refactor or "improve" this layer. Since 2.7.0
  the layer takes host and port separately (`ShellyDevice.create`,
  `shellyFetch`, `setHost`; port 443 = https/wss); the plugin keeps addresses
  as `host` or `host:port` (Range Extender, issue #5) in config and
  devices.json and splits them in `platform.ts` (`splitAddress`/`addressOf`).
- `src/virtualThermostat.ts` — the opt-in virtual thermostat (#32): a
  `ShellyComponent` subclass (`virtualthermostat:200`) added to the device when
  its entry has a complete `virtualThermostat`. Always an accessory of its own
  (own seed), so adding it never rotates the device's other accessories; it is
  added even when its components are missing, so a script being reinstalled
  does not rotate it. Config refs are the component's role, else its key.
  devices.json lists `virtualComponents`, never the thermostat: `view.js` adds
  its row from the config. Registered for Heating + Cooling (+ AutoMode, which
  Homebridge adds) even when it only heats, so gaining cooling never changes
  the structure; `controlSequenceOfOperation` says what it can do, and
  matter.js refuses Cool under HeatingOnly. Not hardware-confirmed yet.
- Component updates are emitted BEFORE the component stores the value: a
  `convert` that reads a sibling property needs `settled: true` (energy,
  `ret_aenergy` is included in `aenergy`) or the new value passed in (#31).
- `src/*.ts` (top level) — the plugin proper: `platform.ts` (lifecycle),
  `shellyAccessory.ts` (device→Matter mapping), `deviceConfig.ts` (config model).
- `homebridge-ui/` — custom settings UI (`@homebridge/plugin-ui-utils`).
  `server.js` imports the compiled `dist/` and owns the config rules in BOTH
  directions: `/device-view` computes the settings table rows (effective/
  default types, entry name/hidden) and `/apply-view` rebuilds the `devices`
  array from the table's neutral selections (entry shape, host auto-fill,
  channel nesting, powerMetering carry-over). The browser page only renders
  rows and harvests DOM values. The UI needs `dist/` built to work.

## Config model

Single `devices` array; one entry per physical device:
`{device: id, host?, name?, accessoryType?: light|outlet|switch, hidden?,
powerMetering?, channels?: [{channel | meter (0-based), name?, accessoryType?, hidden?}]}`.
Meters are addressed by `meter` (`meterConfig`), everything else by `channel`:
on EM devices the relay and the first clamp are both index 0. Legacy `channel`
entries still reach a meter unless an actuator (hidden ones included) owns the
index; the actuator indexes ride in the accessory context (`actuatorIndexes`)
because a cache rebuild cannot see a hidden relay.
Resolution: channel setting → device setting → kind default (id contains
'plug' or 'pstrip' → outlet, else light). Entries record deviations, EXCEPT `host` which
the settings UI always auto-fills so mDNS can be disabled later. The settings
table is the primary editor; it rewrites entries wholesale on change.
`accessoryType` applies to switch components only — every other kind is fixed
(`ComponentKind` in deviceConfig.ts: switch/cover/dimmer plus the read-only
temperature/humidity/flood/contact/illuminance/vibration/motion/smoke/gas/meter, plus thermostat (BLU TRV); the kind predicates, `channelHidden`,
`powerMeteringEnabled` and `resolveAccessoryType` live there too so the
settings UI imports them from dist instead of keeping copies). Sensor and meter parts never split and have
no type choice; a Gen 1 relay/roller/dimmer meter (`meter:N`) merges onto its
same-index actuator's endpoint (`context.partMeters`). EM clamps measure
whatever they are clamped around, so each is its own meter channel (#14)
unless the device's `clampOnRelay` merges the first one onto the relay;
`reshapeClampOnRelay` re-shapes cache rebuilds to the current setting so a
toggle (or a pre-#14 merged cache) applies pre-online. Tested/untested status per model lives in the README
device table. devices.json records per-channel `kinds` for the UI.

## Hard-won constraints (do not silently change)

- **Serialized registrations** (`registrationQueue`): concurrent
  `registerPlatformAccessories` calls race matter.js endpoint locks.
- **Pre-online reconciliation** (`expectedShellsFromCache`): composition
  changes (splitChannels, type changes, hidden channels) are applied at
  startup from cache+config, BEFORE the deferred Matter node goes online.
  A live rotation on a commissioned bridge desyncs Apple Home: the bridge
  record is rebuilt ("Matter Accessory" name, devices vanish) and only a hub
  reboot + a few minutes heals it (validated 2026-07-25). Offline transitions
  are handled like reboots. Register immediately, with no settle delay:
  that is what keeps the deferred node offline until reconciliation is done
  (a delay pushes registrations past the online point, and the hub
  resubscribes before the rotation). Live
  rotations remain only for genuine device-shape changes (e.g. a 2PM
  switching profile while Homebridge runs).
- **`registerVerified()` — register, then POLL before re-registering**: on
  child bridges the registration is dispatched through an event bus and
  completes asynchronously 1-3s later; the API call resolves at emit. Homebridge
  also SWALLOWS registrations that arrive before its Matter server is ready
  (logs `Matter server not started` but resolves), so verification reads state
  back (`getAccessoryState` on an attribute the accessory actually declares)
  and retries up to ~80s. Re-registering too early hits the duplicate-UUID
  error; polling first prevents it. UNREGISTERING is just as asynchronous:
  `unregisterAccessory` polls until the accessory is gone (#5, rig-reproduced
  2026-10-09).
- **Unregister = new identity (Homebridge 2.5.1+)**: since homebridge
  f090e721 (2.5.1) a plugin unregister ERASES what matter.js stored for the
  endpoint (endpoint number, BDBI uniqueId), so re-registering the same UUID
  gives a NEW endpoint number + random uniqueId and Apple Home re-adds it as
  a new accessory in the bridge's room - pre-online and live alike
  (prod-reproduced 2026-12-06, #25: an OTA re-register cost 4 accessories
  their rooms within minutes). Only unregister when a new identity is meant
  (rotations, hide, Forget); NEVER to refresh an accessory.
- **Cache-shell registration at `didFinishLaunching`**: accessories are
  re-registered from `configureMatterAccessory` shells BEFORE discovery, using
  the serializable `context` ({deviceId, partTypes, partComponents}).
  Handlers bind lazily (component resolved at command time).
  On device connect, `accessorySignatures` decides: match → `pushCurrentState`
  only; metadata-only difference (name/firmware - rename or Shelly OTA) →
  `updateBridgedInformation` writes nodeLabel + softwareVersion(String) onto
  the registered endpoint (never unregister, see above); devices.json records
  `firmware` and `expectedShellsFromCache` prefers the recorded name/firmware
  over the cache's (Homebridge keeps the registration's values in its cache;
  its restore path then updates the BDBI from our shell, so a live update is
  not reverted at the next startup). Part labels (descriptor tagList of
  grouped devices) are not updated in place; STRUCTURAL difference (`accessoryStructure`:
  device types + cluster sets, names/firmware stripped) → NEVER in place
  (Apple corrupts the record of a known uniqueId reappearing with a different
  structure - #8's "unable to change settings") and never live-rotated
  (bridge desync): the platform keeps serving the registered shape (pushes
  and update forwarding are filtered to the clusters the registered part
  declares), persists `pendingRotation` + bumped `generation` in
  devices.json, and the NEXT startup drops the old identity pre-online; the
  device comes back as a NEW accessory (fresh identity) when it connects
  (`fixtures/deferred-rotation.mjs` covers the whole lifecycle). This keeps
  the bridge parts list complete across restarts.
- **ONE composition engine** (`composeAccessories` in shellyAccessory.ts):
  live builds and cache rebuilds both feed it an abstract component list
  (`Composable`), so visibility rules, the canonical part order (actuators
  first, then measurement parts, each by index), names, tokens and identity
  seeds cannot drift between the two paths - a drift means a rotation on
  every restart. `fixtures/identity-baseline.mjs` + `fixtures/identity-before.txt`
  are the identity regression: run it after ANY change here and diff.
- **1s update-attach delay** (`ATTACH_SETTLE_MS`): live state transactions
  racing a registration's parts-list notify trip matter.js locks
  ("Cannot lock ... synchronously") on commissioned bridges.
- **Energy push throttle 30s** (`ENERGY_PUSH_MIN_INTERVAL_MS`): Homebridge
  documents that energy updates reach controllers unthrottled via
  CumulativeEnergyMeasured events.
- **`PART_SHAPES` + `PROPERTY_MAP` are the single source** of the Matter
  mapping. `PART_SHAPES` is keyed by part TOKEN (light/outlet/switch, cover,
  dimmer, the sensor kinds, `smokealarm`/`coalarm` for gas, meter) and gives
  the kind, the Matter device type and the clusters at rest (FIRST cluster =
  primary = registration-verify probe; rest state = what a `momentary` row is
  cleared back to). `PROPERTY_MAP` rows apply by `kinds` (expanded to the
  kind's tokens) or by `tokens` when the shape depends on the token; the same
  rows feed snapshots AND live updates. Adding a kind = one PART_SHAPES row,
  rows, a `SENSOR_KIND_BY_NAME` entry (live classifier; the cache prefix table
  derives from it), `SENSOR_PART_LABEL`, and the deviceConfig kind lists.
  Matter wants milli-units (mV/mA/mW/mWh); energy attributes are nested
  `{energy: n}`.
- **Identity rotation**: accessory identity embeds the effective composition —
  every device (single-channel included) is composed:
  `uuid(deviceId|bridge|<idx:token,...>[|gN])` (split:
  `deviceId|split|idx:token[|gN]`) with part ids `componentId-token`,
  where token = accessoryType for switches, 'cover'/'dimmer' otherwise.
  `gN` is the rotation generation (context.generation, bumped on every
  composition change, no suffix at 0): rotations must NEVER land on a
  previously used identity - matter.js persists endpoint numbers per
  endpoint id, and Apple stalls when recently-deleted endpoints reappear
  (validated 2026-07-25: a split->revert resurrecting the original grouped
  identity left a No Response ghost + missing accessory until hub reboot).
  The generation is ALSO persisted in devices.json as a floor: a device that
  registered before but has no cache shells now (cache wiped, hidden then
  un-hidden) registers at floor+1, and metering-off (which strips clusters
  from parts that keep their seed) rotates pre-online like any composition
  change.
  ANY composition change (retype, hide)
  rotates the WHOLE accessory (parent included) and the platform unregisters
  the previous identity first. Rationale: Apple Home breaks on same-uniqueId
  reappearances — uneditable settings pane, or an undeletable "Not Supported"
  parent if only children rotate. Never rotate halves; never reuse identity
  across structural change. Changing the seed scheme rotates EVERY accessory
  once (rooms reset) — avoid unless necessary.
- **`devices.json`** (`<storage>/shelly-matter/`): platform persists device
  sightings (id/host/gen/model/name/channels) for the settings UI, plus the
  per-device identity `generation` and the `pendingRotation` flag; written
  debounced + atomically (tmp+rename), flushed synchronously on shutdown. The
  in-memory list is SEEDED from disk at startup - without that, a save would
  drop the rows of devices not re-sighted this session (sleeping battery
  sensors). `host` is the CONFIG host for devices added from a host-only
  entry (`configuredHostById`): a hostname entry must keep resolving after
  mDNS reports the IP, in the pre-online rebuild and live alike. A Gen 1 device
  configured by hostname is recorded the same way but CONNECTED by IP
  (`connectByIp`): CoIoT reports are matched by source IP. The UI must NOT run its own short mDNS
  scans as primary discovery (scanner's first query races its socket bind and
  re-queries only at 60s; responders rate-limit) — `/devices` from this file is
  primary, `/scan` (with 1s re-query loop) is fallback only.
- **Forget** (settings table button): the UI server must NOT write
  `devices.json` (the platform rewrites it from memory) or touch the Matter
  cache, so `/forget` appends the id to `<storage>/shelly-matter/forget.json`
  and `applyForgetRequests` (platform startup, before the cache loop) applies
  it pre-online: cached parts unregistered like `hidden`, generation =
  max(known, cached)+1 (a re-add must not land on the deleted identity), row
  kept as a `forgotten: true` tombstone for that floor (any later sighting
  drops the flag via `rememberDevice`; tombstones keep the removal repeatable
  after a crash), sleeping payload `<id>.json` deleted. `/devices` hides
  forgotten and pending ids; `/scan` cancels a pending forget for devices
  that answer; `applyView` takes `forgotten: [{id, host}]` to drop their
  config entries. A request whose device still has a config entry is skipped and
  dropped (Forget clicked but the settings never saved: applying it would bring
  a live device back as a new accessory). A live device just comes back (Hide
  is for those). `fixtures/forget.mjs` + `fixtures/forget-unsaved.mjs` cover it.
- **Sleeping devices** (`restoreSleepingDevice`): a CoIoT report from a host
  with no device object is DROPPED by the vendored layer, and battery sensors
  are unreachable at startup - so the platform saves their payloads
  (`device.saveDevicePayloads` → `<dataPath>/<id>.json`, the file-host form)
  on add, restores them from that file when unreachable (`setHost` to the
  real host, `cached = true`), and on a CoIoT report from an unknown host
  runs a one-shot `addHost` while the device is awake. Never restore
  non-sleeping devices from a file. `fixtures/sleeping-device.mjs` covers it.
- **Button presses** (`attachButton`): Gen 1 reports a press as an
  `event_cnt` change with the type in `event`, and the vendored `setValue`
  emits `update` BEFORE storing the new value - so the handler fires on the
  counter change and reads `event` after `setImmediate`. An unchanged counter
  (status refresh) never fires. Gestures per button are queued: Homebridge's
  `emitGesture` plays a long press out over 2.5 s.
- **Color lights** (`src/color.ts`, kind `color`): Gen 2+ `Rgb`/`Rgbw`
  components with an `rgb` array -> ExtendedColorLight. Homebridge picks the
  ColorControl features FROM THE HANDLERS (HueSaturation / Xy /
  ColorTemperature), so all three handlers must exist. Colors go out as
  `RGB.Set` / `RGBW.Set` via `setLightColor` (the vendored `ColorRGB` cannot
  set RGBW's `white`; method names are the documented upper case). A color
  temperature is an RGB(W) mix; RGBW colors move their shared part to the
  white channel (`rgbToRgbw`) and are read back as rgb + white
  (`rgbwToRgb`, with a `white` row so either channel recomputes); its echo is skipped
  (`colorTempWrites`, matched per channel - rgb vs white - so event order does not
  matter and a later change from the Shelly app clears it) so Home stays on the
  chosen white instead of a color; with the record gone (restart) a full white
  plus a matching tint reads back as that color temperature (`miredsFromRgbw`).
  Rig-verified (HB 2.4.0 / matter.js 0.17.9), do not undo:
  `coupleColorTempToLevelMinMireds` is mandatory with ColorTemperature;
  a `stopAllColorMovement` handler must exist (matter.js calls it on every
  color-mode switch and Homebridge throws without one - an UNHANDLED error
  that crashes the child bridge); matter.js runs hue/saturation as hue, then
  saturation, so handlers only update a target and ONE Set goes out on
  `setImmediate`; handlers never read Matter state (deadlocks on the
  command's transaction); and after each command the commanded values are
  re-asserted, because `switchColorMode` converts the OLD color into the new
  mode without awaiting Homebridge's async stop and overwrites the command.
- **BLU devices** (`src/blu.ts`): each device paired to a gateway (bthomeDevices
  of ANY Gen 2+ device) is a `BluDevice` (id `shellyblu-<ADDRESS>`) that quacks
  like a ShellyDevice and holds real protocol-layer `ShellyComponent`s, named
  like the components of Shelly sensor products so the existing mapping applies
  (`temperature:N`/tC, `humidity:N`/rh, `lux:N`/value, `sensor:N`/contact_open,
  `battery`/level); motion is `blumotion:N` (Gen 1 Shelly Motion has a `Motion`
  component fed differently - mapping that name would give it a dead tile), the
  TRV is `blutrv:0` (temperature 0 = target_C, 1 = current_C). It registers
  through the normal registerDevice path (own identity, config entry, settings
  row; devices.json `transport: 'blu'` + `gateway`, empty host) and its
  components are fed from the gateway's `bthomesensor_update`. Components
  iterate in id order: every BLU reading is index 0, so report order must not
  decide part order (identity). Homebridge runs thermostat handlers on EVERY
  change including our own pushes, so a setpoint/mode is only sent when the TRV
  does not have it yet; the TRV has no off (Off = 4 °C, Heat restores).
  `fixtures/blu.mjs` + `fixtures/blu-platform.mjs` cover it; rig-verified on
  HB 2.4.1-beta.11 (registration, Heating feature, setpoint/mode writes).
- **Battery on the PARTS, never the bridged parent** (#19, verified in Apple
  Home 2026-10-09 on HB 2.4.0 with a paired throwaway bridge): with the
  PowerSource on the parent, Apple reads `batPercentRemaining` (the bridge log
  shows the reads) but shows nothing for sensors and a placeholder 100 % on
  thermostats; with a PowerSource on every part (Homebridge composes it and
  advertises the PowerSource device type per part since 2.3.0) each accessory
  shows the right level, while the device itself shows none. composeOne adds the
  battery to every part; `batteryTargets`/`pushBattery` update every part (and
  the parent of a shell kept at its old structure while a rotation is pending);
  a cache with a parent battery is `restructured` and rotates pre-online.
  Sources (`batterySourceOf`): `battery`/level (Gen 1, BLU) or
  `devicepower:0`/battery.percent (Gen 2+: Plus H&T, H&T Gen3, Flood Gen4,
  Plus Smoke; null on external power). A device devices.json records as
  `sleeping` whose cache has no battery anywhere (0.9.1 never mapped
  devicepower) is `restructured` too, so it rotates on the first restart
  instead of a deferred one on the second (`fixtures/battery.mjs`;
  `fixtures/battery-upgrade.mjs <0.9.1 dist>` runs the real 0.9.1 platform,
  then this one).
  Expected Apple behavior, not bugs: until Home has read a thermostat's own
  battery (after pairing, or after a change) it shows ANOTHER accessory's
  battery on it, then corrects itself; percentage changes are not pushed in
  subscription reports (matter.js, homebridge#3958) and reach Home when it
  re-reads (~3 min), while batChargeLevel (the low-battery warning) is
  immediate. Release notes must carry the 0.10.0 Upgrade note (battery
  devices are re-created once).
- **Reachability** (#22): three signals. `probe` = GET /shelly (no auth,
  5 s timeout; skipped for port 443 and .json fixtures). `commandSent` (called
  by every real command: `resolve`, TRV sends) probes the device (BLU: its
  gateway) and marks it unreachable AT ONCE on failure; `watchByProbing`
  probes devices without a WebSocket (UDP, Gen 1; not sleeping) every 30 s
  (failure starts the grace, answer ends it); `watchRecovery` probes every
  unreachable device every 10 s until it answers - REQUIRED: a device marked
  by a command probe while its WebSocket stayed up sends nothing on its own
  (ping replies are not events), so without it an idle device stayed "No
  Response" (rig-caught 2026-10-12). A device that turns reachable again is
  re-read (`refreshState`: `fetchUpdate`, BLU: the gateway) and its state
  pushed (`pushStateOf` -> pushCurrentState), and every WebSocket `response`
  (the full status each (re)connect brings, which the vendored layer only
  notes) is applied via `device.onUpdate` and pushed - so Home drops what it
  assumed while the device was away (#22; rig: on=true assumed -> off after
  recovery). Plus the two grace signals: (1) The vendored
  layer's `offline` (Gen 2+: a WebSocket reconnect that FAILS; Gen 1 / UDP:
  the hourly fetch). (2) `watchWebSocket`: a WebSocket `close` - a device that
  loses power never errors: the socket closes on an unanswered ping (30-60 s)
  and the reconnect HANGS (silent host), so `offline` may never fire
  (rig-reproduced 2026-10-11 with `fixtures/rig/fake-shelly.mjs` frozen by
  SIGSTOP; tomo's unplugged RGBW PM). Any sign of life (`open`, `response`,
  `update`, `event`, or `online`) ends it; a gateway's socket covers its BLU
  devices. After `OFFLINE_GRACE_MS` (90 s: the layer reconnects every 60 s, so a
  routine close-and-reconnect always ends inside it; `offlineGraceMs` field
  for tests) the
  platform sets `bridgedDeviceBasicInformation.reachable = false` on all the
  device's accessories (Home: "No Response"), and back to true on `online` or a
  (re)registration. Cache-registered shells whose device never connects get
  the same timer at startup. Never for `sleepMode` / `sleeping` devices; BLU
  devices re-emit their gateway's online/offline. Prod's log (4 days, 11 Gen 2+
  devices) showed zero offline events, so routine idle-socket cycling does not
  trigger it. Verified in Apple Home 2026-10-10 (HB 2.4.0, paired probe):
  unreachable accessories show "No Response" within seconds, recover ~10 s
  after `reachable` returns, the sleeping H&T stays normal.
  Commands for a device with no live object FAIL (`resolve` throws at the
  start of the handler; Homebridge runs handlers before it updates Matter
  state, so the state stays and Home reports the failure) and mark it
  unreachable at once (`platform.markUnreachable`, no grace). NOT for
  thermostat handlers: Homebridge runs them in a matter.js reactor after the
  write is accepted, so a throw cannot reject it and only logs "Unhandled
  [failure] Error in reactor" - they use the non-throwing `lookup` (rig-checked
  2026-10-10). Never throw in a deferred callback (color `send`).
- **Command results** (0.12.0-beta.3; Homebridge Certified asks for it): on/off,
  level and cover handlers AWAIT the Shelly (`commandResult()`), so a refused or
  unanswered command fails and Matter keeps the old state; no optimistic push.
  Thermostats and colors are already accepted by Matter at that point: `orRestore`
  -> `platform.commandFailed` logs the reason and pushes the real state back.
  Apple Home (iOS 27.3, 2027-01-01) ignores `reachable` on open screens: the hub
  acknowledged the report (debug log) 0.5 s before AND after the command failure,
  yet the iPhone flashed No Response then Off and the iPad never showed it. Do not
  juggle the order of the two; it was tried and removed.
  Colors stay deferred (one Set per hue+saturation command). Homebridge runs
  commands of ONE invoke request in sequence, separate requests in parallel.
  `fixtures/command-results.mjs`; `fixtures/rig/command-rig.sh <homebridge> <n>`
  runs it with a real controller (status report before a slow HTTP answer).
- **Review findings** (Homebridge Certified, 0.12.0-beta.3; `fixtures/review-findings.mjs`):
  a Gen 2+ battery
  alarm is only "known" while its UDP reports can arrive (`reportsArrive`). A device
  whose address answers with another MAC (`otherDevice`: WebSocket `mismatch` event,
  or the `/shelly` probe) gets no commands. A BLU device without values waits for
  them (`bluWaiting`). Vendored: the `mismatch` check in
  `wsClient.ts`, and the outbound WebSocket warnings of battery devices removed.
- **Unknown alarms**: Matter has no "unknown" for smoke/CO/leak/contact, only all
  clear, so an accessory whose alarm the device has not reported is unreachable
  (`alarmsKnown` -> `platform.setAlarmsKnown`), independent of the device's own
  reachability. A gas `alarm_state` outside none/mild/heavy/test counts as unknown.
  `fixtures/reachability.mjs` covers it (fixture file hosts emit
  `offline` at startup because their WebSocket fails - the suite resets that).
- **Dimmer level commands** (#24): Homebridge runs `moveToLevelWithOnOff`'s
  handler, then matter.js couples OnOff (on above the minimum level, off at
  it) WITHOUT calling the onOff handler, so the handler switches the Shelly
  itself: on + brightness in one request (`turnOnAtLevel`), Off at level 1.
  The Homebridge UI's light tile turns a light on with exactly this command
  (level, then an `on` that Homebridge rejects with "Cannot lock ... onOff.state
  synchronously" because the two overlap - a Homebridge issue, harmless once
  the level command switches the Shelly). Brightness -> level rounds UP: Apple
  Home rounds a level down to its percentage. `fixtures/dimmer.mjs`;
  `fixtures/rig/ui-trigger.mjs` replays UI control requests over IPC.
- **Matter labels hold 32 characters**: a longer accessory displayName fails
  the registration (NodeLabel constraint), so composeOne truncates it.
- **WebSocket transport logs at warn** unless `debug`: Gen2+ Shellys close
  idle WebSockets by design; reconnect cycling is normal.

## Homebridge/Matter operational knowledge

- **matter.js storage lock**: a quick restart where the old process still
  lives → Matter server fails to init for the process lifetime (no retry).
  Restart again. Reboots are safe (stale lock detected via dead PID).
- **Uninstalling the plugin with the UI's "remove data" option deletes the
  Matter commissioning storage** → un-pairs from Apple Home, rooms lost
  (README warns).
- Homebridge processes rename their title to literally `homebridge` — kill
  test instances by `/proc/PID/cwd` (Linux) / `lsof -a -p PID -d cwd` (macOS),
  NEVER by name pattern (self-match + production-match hazards).
- Stranded fabrics: aborted commissionings leave orphan fabrics keeping the
  bridge `commissioned: true`, refusing new pairings; only remedy is wiping
  `<storage>/matter/<bridge-id>/`. Controller-initiated removal only lands if
  the bridge is reachable at that moment.
- The Homebridge UI Accessories tab never shows Matter accessories (HAP-only).

## Apple Home behavioral findings (iOS/tvOS 27 beta)

- Tile wattage follows the MATTER DEVICE TYPE (On/Off Plug-in Unit): only
  outlet-typed accessories show it; light/switch types with identical
  ElectricalPowerMeasurement data show nothing (totals still correct). The
  Home-app "Show As" display override does NOT affect wattage (an outlet
  shown as Light keeps it — verified on Eve Energy AND our bridged outlets),
  and "Show As" is only offered on outlet-typed accessories. Bridged tiles
  read power ONLY from the outlet's own endpoint (a sibling ElectricalSensor
  part shows 0W).
- Apple's Energy view (iOS 27) has TWO separate gates. (1) The per-device
  POWER BREAKDOWN lists only accessories paired DIRECTLY (not behind a
  bridge); certification is NOT the gate: a natively paired UNCERTIFIED
  Shelly 1PM Mini Gen4 is listed (#13, 2026-09-17) and so were our own
  standalone matter.js test nodes (test VID 0xFFF1) within minutes, while
  bridged devices are counted in the whole-home total but never listed
  (2026-07-25 elimination: not fixable by periodic energy, NodeTopology, or
  Eve-parity dedicated sensor endpoints). FIXED BY APPLE in iOS 27.3 beta 2
  (FB24008327, user-verified and closed 2026-11-18): bridged accessories are
  now listed; the gate only applies to iOS < 27.3. (2) The USAGES history tiles need a connected electricity
  account (US utilities only, 2026-09-22 conclusion): no accessory in a home
  without one gets a tile, not even certified Eve Energy, and a test node
  reproducing the Gen4's full cluster tree (matter-survey.org) plus its root
  Wi-Fi/OTA clusters did not either after days. Do not chase cluster shapes
  for the Usages tile again.
- Removing a bridge routinely strands 2-3 bridged accessories as unremovable
  ghosts (survive Remove Anyway, room-deletion trick, macOS app, hub reboots).
- Same-uniqueId reappearance after structural change → broken accessory records
  (see identity rotation above).
- Mixed-version hub fleets (tvOS 26 + 27) cause inconsistent Matter/energy
  behavior; isolate to a single tvOS 27 hub when debugging.
- Feedback Assistant reports for the above are FILED (FB IDs + drafts:
  `~/Developer/Homebridge/apple-feedback/apple-feedback-drafts.md`).

## Testing

- **Fixtures** (`fixtures/`, gitignored, never in the npm tarball): real-device
  payloads in the cache-file shape; a `host` ending in `.json` makes the
  vendored `shellyFetch` read the file instead of the network, so the whole
  plugin (or a full Homebridge rig) runs on fake devices. `fixtures/smoke.mjs`
  maps every fixture, prints parts/clusters and checks the cache round trip;
  `fixtures/fetch.sh` re-downloads the upstream mocks (see `fixtures/README.md`;
  the EM Gen4 fixture is hand-assembled from issue #7 and cannot be re-fetched).
  `fixtures/harness.mjs` holds the shared stubs (fake Matter api/platform, hb
  log, fixture loop) the scripts import; `fixtures/sleeping-device.mjs` covers
  the sleeping-device paths; `fixtures/meter-config.mjs` covers meter
  addressing (`meter` vs legacy `channel`, settings UI round trip, upgrade
  from a merged-clamp cache); `fixtures/buttons.mjs` covers button mapping
  and press forwarding (Gen 1 counters, Gen 2+ events); `fixtures/color.mjs`
  covers color conversions, mapping, handlers and the color-temperature echo;
  `fixtures/blu.mjs` / `fixtures/blu-platform.mjs` cover BLU devices (mapping,
  handlers, cache round trip; real platform restart + devices.json rows);
  `fixtures/cover.mjs` runs covers against a real matter.js endpoint (#30:
  target must equal current at rest);
  `fixtures/regressions.mjs` holds one-off bugs (socket stop crash, hostname-only
  entries vs mDNS sightings, changes before updates are attached, negative power,
  Gen 1 by hostname);
  `fixtures/coiot.mjs` sends every Gen 1 model's recorded CoIoT packets over the
  real socket and `fixtures/discovery.mjs` discovers on the LAN (both take a dist
  folder, to compare two builds);
  `fixtures/virtual-thermostat.mjs` runs the virtual thermostat (#32) through
  the real platform on a fake device over HTTP/WebSocket
  (`fixtures/rig/fake-virtual.mjs` + `thermostat-controller.mjs` do the same in the rig);
  `fixtures/port-loopback.mjs` runs the protocol layer against a fake Gen 2
  device on a non-default port over real HTTP/WebSocket (Range Extender);
  `fixtures/deferred-rotation.mjs` runs a real platform instance against a
  stub api through 8 simulated restarts (upgrade detect → rotation → stable →
  OTA in place + restart after it → metering off → cache loss). Keep new device payloads there,
  NOT in the session scratchpad (it gets wiped).
- Smoke pattern: stub `api` object (registerPlatform capture, `api.matter` stub
  with uuid/deviceTypes-proxy/register/unregister/update/getAccessoryState
  backed by a Set of registered UUIDs), real platform instance, real LAN
  devices (read-only; NEVER invoke On/Off against the user's devices).
  Two-phase runs simulate restarts: serialize run-1 registrations the way the
  homebridge cache does (strip handlers, deviceType → {name}) and feed them to
  `configureMatterAccessory` in run 2.
- Full-stack rig (`fixtures/rig/`): throwaway Homebridge install + a storage
  dir per scenario; `run.sh <storage-dir> <log>` starts it, and
  `controller.mjs commission <passcode> <discriminator>` / `inspect` pairs a
  matter.js controller and prints the bridge's accessories, parts and wattage
  (the controller stack ships inside Homebridge's node_modules). Restart the
  whole rig to apply config edits: a killed child bridge is respawned with
  the parent's in-memory config (only the UI's child restart re-reads it). On this
  Mac, mDNS same-host discovery fails when the bridge binds an interface
  (`bind: [en0]`); leave unbound for rig tests. en0 IS Wi-Fi here.
- Real-device data points: 5× Plus 1 (no metering), 5× Plus Plug S (metering),
  1× Pro 2PM (2 channels, ch0 has exported energy). Gen2 metering props:
  `apower` W, `voltage` V, `current` A, `aenergy.total` Wh.

## Release checklist (pre-publish)

- Check upstream Luligu/matterbridge-shelly for new releases (`gh release list`); if the vendored `src/shelly/` layer is behind, sync it: `git archive <tag> src` into a scratch dir, copy the vendored files over, re-apply every local change listed under "Layout and provenance" (`diff -u` of our tree against the previously vendored tag gives the patch set), diff, then build + all fixture suites + identity diff + rig
- Test on live server + real devices before any npm publish (user publishes)
- GitHub repo public + issues on, releases per version (Verified requirements;
  auto-discovery is allowed; plugin must not start unless configured — already
  satisfied since the platform only constructs with a config block)
- README: uninstall warning present; example config English-only; device table statuses current (new tested confirmations, new mappings)
