import { lookup } from 'node:dns/promises';
import { promises as fs, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';

import type { API, DynamicPlatformPlugin, Logging, MatterAccessory, MatterAPI, PlatformConfig } from 'homebridge';
import { AnsiLogger, LogLevel, TimestampFormat } from './shelly/utils/logger.js';

import { clampOnRelayEnabled, configForDevice, deviceConfigs, deviceHidden, isSplittableKind, METER_TOTAL_KIND, meterConfig, virtualThermostatConfig } from './deviceConfig.js';
import { BluDevice, bluDevicesOf } from './blu.js';
import { listVirtualComponents, VIRTUAL_THERMOSTAT_ID, type VirtualComponentInfo, VirtualThermostat } from './virtualThermostat.js';
import { DATA_DIR, DEVICES_FILE, FORGET_FILE, interfaceNameOf, MIN_HOMEBRIDGE, PLATFORM_NAME, PLUGIN_NAME, SHELLY_ID_PATTERN, UNOFFICIAL_FIRMWARE_PORT } from './settings.js';
import { accessorySignatures, alarmsKnown, attachComponentUpdates, buildShellyAccessories, cachedAccessoryDeviceId, cachedGenerationOf, expectedShellsFromCache, mappedComponents, pushCurrentState, uuidsOf } from './shellyAccessory.js';
import type { DiscoveredDevice } from './shelly/mdnsScanner.js';
import { Shelly } from './shelly/shelly.js';
import { shellyFetch } from './shelly/shellyFetch.js';
import type { ShellyComponent } from './shelly/shellyComponent.js';
import { deepEqual, getErrorMessage } from './shelly/utils/index.js';
import { WsClient } from './shelly/wsClient.js';
import { ShellyDevice } from './shelly/shellyDevice.js';

/** Snapshot of a seen device, persisted for the settings UI device picker. */
interface KnownDevice {
  id: string;
  host: string;
  gen: number;
  model: string | null;
  name: string | null;
  channels: number | null;
  /** Component kind per channel (a ComponentKind, or 'meter-total' for the hidden-by-default triphase total), once the device has connected. */
  kinds: string[] | null;
  /** The component index behind each channel position (config `channel` numbers) - add-on probes are 100+, not their table position. */
  indexes?: number[] | null;
  /** Current identity rotation generation - persisted so a rotation never lands on a used identity even when the accessory cache is gone. */
  generation?: number;
  /** A structural change was detected on a live, registered identity; the rotation applying it runs pre-online at the next startup. */
  pendingRotation?: boolean;
  /** Forgotten via the settings UI: no longer listed, its accessories are dropped pre-online. Kept as a tombstone for `generation`; any later sighting clears it (rememberDevice rebuilds the row without it). */
  forgotten?: boolean;
  /** Battery device that sleeps between reports (restored from its saved payload when unreachable at startup). */
  sleeping?: boolean;
  /** How the device reports state changes to the plugin (recorded at connect time; shown in the settings UI). */
  transport?: 'coiot' | 'websocket' | 'udp' | 'blu';
  /** BLU devices: the id of the Shelly gateway they report through. */
  gateway?: string;
  /** The device's own RPC-over-UDP destination (Gen 2+), so the UI can point out a device configured for UDP while the option is off, or the reverse. */
  udpDestination?: string | null;
  /** Firmware version at the last connect: cache shells carry it, so a firmware update applied live is not reverted by Homebridge at the next startup. */
  firmware?: string;
  /** The device's virtual booleans and numbers, offered by the settings UI for the virtual thermostat. */
  virtualComponents?: VirtualComponentInfo[];
}

const HOST_RETRY_MS = 60_000;
const ATTACH_SETTLE_MS = 1000;
/**
 * How long a device stays offline before its accessories show "No Response"
 * in Home (#22). A Gen 2+ device that loses power is only noticed as a closed
 * WebSocket (pong timeout); the protocol layer reconnects every 60 s, so a
 * routine close-and-reconnect always ends inside the grace.
 */
const OFFLINE_GRACE_MS = 90_000;
/** How often a device without a WebSocket (RPC over UDP, Gen 1) is probed for reachability. */
const PROBE_INTERVAL_MS = 30_000;
/** An unreachable device is probed more often: someone may be waiting for it to come back. */
const RECOVERY_INTERVAL_MS = 10_000;
/** A probe is a GET /shelly (no password needed, tiny); no answer within this means unreachable. */
const PROBE_TIMEOUT_MS = 5_000;
/** BLU devices send one reading at a time: how long a new one collects them before it is set up. */
const BLU_SETTLE_MS = 3_000;
/** How long a registration keeps waiting for the Matter server to come up. */
const REGISTER_DEADLINE_MS = 80_000;
const OPTIONAL_DEVICE_FIELDS = ['generation', 'pendingRotation', 'sleeping', 'transport', 'udpDestination', 'gateway', 'firmware', 'virtualComponents'] as const;

/** Cuts a string to at most `max` UTF-8 bytes (Matter's string limits), never inside a character. */
function truncateUtf8(value: string, max: number): string {
  const chars = [...value];
  while (Buffer.byteLength(chars.join('')) > max) chars.pop();
  return chars.join('');
}

/** The device's RPC-over-UDP destination, or null when it has none (the value is peer-supplied: anything but a string counts as none). */
function udpDestinationOf(device: ShellyDevice): string | null {
  const destination = (device.getComponent('sys')?.getValue('rpc_udp') as { dst_addr?: unknown } | undefined)?.dst_addr;
  return typeof destination === 'string' ? destination : null;
}

/**
 * Device addresses as the plugin stores them: `host`, or `host:port` for a
 * device behind a Shelly Range Extender (#5). The Shelly layer takes the two
 * separately.
 */
function splitAddress(address: string): { host: string; port: number } {
  const match = /^([^:]+):(\d+)$/.exec(address);
  return match ? { host: match[1], port: Number(match[2]) } : { host: address, port: 80 };
}

function addressOf(device: { host: string; port: number }): string {
  return device.port === 80 ? device.host : `${device.host}:${device.port}`;
}

/** The first external IPv4 address of the given interface, or of the first interface that has one. */
function localIpv4(interfaceName?: string): string | undefined {
  const all = networkInterfaces();
  const names = interfaceName ? [interfaceName] : Object.keys(all);
  for (const name of names) {
    const address = all[name]?.find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
    if (address) return address;
  }
  return undefined;
}

export class ShellyMatterPlatform implements DynamicPlatformPlugin {
  private readonly matterAccessories = new Map<string, MatterAccessory>();
  readonly matter!: MatterAPI;
  private readonly shelly?: Shelly;
  private readonly shellyLog!: AnsiLogger;
  private readonly hostRetryTimers = new Map<string, NodeJS.Timeout>();
  /** BLU devices by id (see blu.ts); their components are not in the protocol layer's device list. */
  private readonly bluDevices = new Map<string, BluDevice>();
  /** Devices whose accessories are shown unreachable, and the grace timers that lead there. */
  private readonly unreachable = new Set<string>();
  /** Accessories (uuid) with an alarm whose state the device has not told: "No Response" instead of "all clear". */
  private readonly alarmsUnknown = new Set<string>();
  /** Where devices must send their UDP reports (`ip:port`), while the plugin listens. */
  private udpAddress?: string;
  /** Addresses that asked for the password without being in the settings (logged once each). */
  private readonly passwordWithheld = new Set<string>();
  /** Devices that have reported over UDP. */
  private readonly reported = new Set<string>();
  /** Devices whose address answers as another Shelly: no command may go there. */
  private readonly otherDevice = new Set<string>();
  /** BLU devices with nothing to expose yet, waiting for their first values. */
  private readonly bluWaiting = new Set<string>();
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  /** OFFLINE_GRACE_MS (a field so tests can shorten it). */
  offlineGraceMs = OFFLINE_GRACE_MS;
  probeIntervalMs = PROBE_INTERVAL_MS;
  /** Devices with a reachability probe in flight, and the periodic probes of devices without a WebSocket. */
  private readonly probing = new Set<string>();
  private readonly probeTimers = new Map<string, NodeJS.Timeout>();
  /** Probes that bring an unreachable device back as soon as it answers. */
  private readonly recoveryTimers = new Map<string, NodeJS.Timeout>();
  /** Devices being re-read after coming back. */
  private readonly refreshing = new Set<string>();
  private registrationQueue: Promise<void> = Promise.resolve();
  private readonly pendingUpdateAttach: { device: ShellyDevice; accessory: MatterAccessory }[] = [];
  private attachTimer?: NodeJS.Timeout;
  private readonly knownDevices = new Map<string, KnownDevice>();
  private saveQueue: Promise<void> = Promise.resolve();
  private saveTimer?: NodeJS.Timeout;
  /** Full + structural signatures of every registered accessory (see accessorySignatures). */
  private readonly registeredSignatures = new Map<string, { signature: string; structure: string }>();
  /** Hosts with a ShellyDevice.create in flight - the config loop and mDNS discovery race for the same device at startup. */
  private readonly creatingHosts = new Set<string>();
  /**
   * Devices added from a HOST-ONLY config entry, keyed by device id: config
   * lookups must keep using the entry's host string (a hostname, say) even
   * after mDNS reports the device's IP, or the entry stops resolving. Also
   * holds the hostname of Gen 1 devices, which are connected by IP (see
   * connectByIp).
   */
  private readonly configuredHostById = new Map<string, string>();
  /** Hosts already reported unreachable once - later failures log at debug (sleeping sensors are unreachable most of the time). */
  private readonly unreachableWarned = new Set<string>();
  /** Last ShellyDevice.create attempt per host, so one-shot wake-up attempts are rate limited. */
  private readonly lastCreateAttempt = new Map<string, number>();
  /** The accessory UUIDs currently registered for a device - one entry grouped, several when splitChannels is on. */
  private readonly uuidsByDevice = new Map<string, string[]>();
  /** The current rotation generation per device (see ShellyAccessoryContext.generation). */
  private readonly generationByDevice = new Map<string, number>();
  private dataPath = '';
  private stopped = false;

  constructor(
    readonly log: Logging,
    readonly config: PlatformConfig,
    readonly api: API,
  ) {
    if (!api.versionGreaterOrEqual?.(MIN_HOMEBRIDGE)) {
      log.error(
        `This plugin requires Homebridge v${MIN_HOMEBRIDGE} or later - you are running v${api.serverVersion}, `
        + 'whose Matter support is missing fixes the plugin depends on (Apple Home would stop responding ~30s after pairing). '
        + 'Update Homebridge: sudo npm install -g homebridge (or update from the Homebridge UI).',
      );
      return;
    }
    if (!api.isMatterAvailable?.() || !api.matter || !api.isMatterEnabled?.()) {
      log.warn(
        'Matter is not enabled on this bridge. This is a Matter-only plugin (it publishes no HAP accessories) - '
        + 'in the Homebridge UI, open this plugin\'s bridge settings and turn on "Enable Matter" '
        + '(you can also turn off "Enable HAP", which this plugin does not use). '
        + 'If you want classic HAP exposure without energy metering, use one of the HAP Shelly plugins instead.',
      );
      return;
    }
    this.matter = api.matter;

    // A child bridge with HAP still enabled advertises a HAP QR code that
    // pairs an EMPTY bridge (this plugin publishes no HAP accessories) -
    // users have paired it and seen no devices. Point them at the Matter
    // code. Homebridge strips `_bridge` from the config it hands to plugins
    // (childBridgeFork), so the bridge's HAP setting is only visible in the
    // raw config file.
    try {
      const raw = JSON.parse(readFileSync(api.user.configPath(), 'utf8')) as { platforms?: { platform?: string; _bridge?: { hap?: { enabled?: boolean } } }[] };
      const block = raw.platforms?.find((platform) => platform.platform === PLATFORM_NAME);
      if (block?._bridge && block._bridge.hap?.enabled !== false) {
        log.warn(
          'This bridge has HAP enabled, but this plugin publishes no HAP accessories - pairing the HAP QR code adds an empty bridge with no devices. '
          + 'Pair Apple Home with the MATTER pairing code instead (shown earlier in this startup log), and consider turning off "Enable HAP" in the bridge settings to remove the misleading QR code.',
        );
      }
    } catch {
      // Config unreadable from this process - skip the hint.
    }

    this.shellyLog = new AnsiLogger({
      logName: 'ShellyMatter',
      logTimestampFormat: TimestampFormat.TIME_MILLIS,
      logLevel: this.config.debug === true ? LogLevel.DEBUG : LogLevel.INFO,
    });
    this.shelly = new Shelly(this.shellyLog, (this.config.username as string) ?? 'admin', this.config.password as string | undefined);
    this.shelly.allowsBasicLogin = (host, port) => {
      const address = addressOf({ host, port });
      if (this.isConfigured(address)) return true;
      if (!this.passwordWithheld.has(address)) {
        this.passwordWithheld.add(address);
        this.log.warn(`The device at ${address} asks for the password in a readable form, and it is not in the plugin settings, so the password was not sent. If it is your Shelly, open the plugin settings, check that it is listed and save.`);
      }
      return false;
    };

    // Shelly devices routinely close idle WebSockets and the client reconnects
    // transparently - connection cycling is routine noise, so the transport
    // loggers only speak up for warnings unless debug logging is enabled.
    const transportLevel = this.config.debug === true ? LogLevel.DEBUG : LogLevel.WARN;
    WsClient.logLevel = transportLevel;
    this.shelly.wsServer.log.logLevel = transportLevel;
    this.shelly.udpServer.log.logLevel = transportLevel;

    api.on('didFinishLaunching', () => void this.start());
    api.on('shutdown', () => this.stop());
  }

  /** HAP accessories are not used by this plugin. */
  configureAccessory(): void {}

  /**
   * Appends work to the serialized registration queue. The queue must never
   * reject (a rejected tail would wedge every later registration), so every
   * append routes its error into the log here.
   */
  private enqueue(errorLabel: string, task: () => Promise<void> | void): void {
    this.registrationQueue = this.registrationQueue
      .then(task)
      .catch((error: unknown) => this.log.error(`${errorLabel}: ${getErrorMessage(error)}`));
  }

  /** Whether the bridge has the accessory: its first part's first (primary) cluster reads back. */
  private async isRegistered(accessory: MatterAccessory): Promise<boolean> {
    const part = accessory.parts?.[0];
    if (!part) return false;
    try {
      return (await this.matter.getAccessoryState(accessory.UUID, Object.keys(part.clusters)[0], part.id)) !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * The unregister mirror of registerVerified's bookkeeping: drops every
   * record of the accessory. On child bridges the removal completes
   * asynchronously, like a registration - so wait until it has before the
   * next registration changes the bridge's parts list (#5).
   */
  private async unregisterAccessory(accessory: MatterAccessory): Promise<void> {
    await this.matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    for (let poll = 0; poll < 40 && !this.stopped && (await this.isRegistered(accessory)); poll++) await sleep(250);
    this.matterAccessories.delete(accessory.UUID);
    this.registeredSignatures.delete(accessory.UUID);
  }

  /**
   * Puts an accessory's current name and firmware on its registered endpoint
   * (the BridgedDeviceBasicInformation Homebridge composed at registration).
   * The rest (product label) follows at the next startup, where Homebridge
   * updates a restored endpoint from the cache shell - which carries the
   * recorded name and firmware (devices.json).
   */
  private async updateBridgedInformation(accessory: MatterAccessory): Promise<void> {
    const firmware = accessory.firmwareRevision ?? '';
    // Same encoding as Homebridge's: major<<16 | minor<<8 | patch, only when it fits.
    const [major, minor, patch] = (firmware.match(/^(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
    const fits = major !== undefined && major <= 0xFFFF && minor <= 0xFF && patch <= 0xFF;
    try {
      await this.matter.updateAccessoryState(accessory.UUID, 'bridgedDeviceBasicInformation', {
        nodeLabel: truncateUtf8(accessory.displayName, 32),
        ...(firmware ? { softwareVersionString: truncateUtf8(firmware, 64) } : {}),
        ...(fits ? { softwareVersion: ((major << 16) | (minor << 8) | patch) >>> 0 } : {}),
      });
    } catch (error) {
      this.log.warn(`Could not update the name and firmware of ${accessory.displayName} (they update at the next restart): ${getErrorMessage(error)}`);
    }
  }

  /**
   * Applies the settings UI's "Forget" requests (`forget.json`) and returns
   * every forgotten id: the requested ones plus tombstones from an earlier
   * start whose cache removal may not have completed. A requested device
   * moves to a fresh identity generation (a re-add must not land on the
   * identity just deleted), keeps its devices.json row as a tombstone for
   * that generation, and loses its saved sleeping payload.
   */
  private async applyForgetRequests(cachedByDevice: Map<string, MatterAccessory[]>): Promise<Set<string>> {
    const forgetFile = path.join(this.dataPath, FORGET_FILE);
    let requested: string[] = [];
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(forgetFile, 'utf8'));
      requested = (Array.isArray(parsed) ? parsed : []).filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id));
    } catch {
      // No (or unreadable) request file.
    }
    // Save is what removes a forgotten device's config entry: a request whose
    // entry is still there was never saved, and applying it would bring a
    // live device back as a NEW accessory (room and automations lost).
    const unsaved = requested.filter((id) => configForDevice(this.config, id, this.knownDevices.get(id)?.host) !== undefined);
    for (const id of unsaved) this.log.info(`Not forgetting Shelly ${id}: it is still in the plugin settings (they were not saved after Forget).`);
    const applied = requested.filter((id) => !unsaved.includes(id));
    for (const id of applied) {
      const known = this.knownDevices.get(id);
      const generation = Math.max(known?.generation ?? 0, cachedGenerationOf(cachedByDevice.get(id) ?? [])) + 1;
      this.generationByDevice.set(id, generation);
      if (known) this.knownDevices.set(id, { ...known, forgotten: true, generation });
      await fs.rm(path.join(this.dataPath, `${id}.json`), { force: true });
      this.log.info(`Shelly ${id} forgotten - removing it from the bridge before it goes online.`);
    }
    if (requested.length > 0) {
      // Persist the tombstones BEFORE dropping the request, so a crash repeats the forget instead of losing it.
      try {
        await fs.writeFile(`${this.devicesFile}.tmp`, this.serializeKnownDevices());
        await fs.rename(`${this.devicesFile}.tmp`, this.devicesFile);
        await fs.rm(forgetFile, { force: true });
      } catch (error) {
        this.log.error(`Failed to record forgotten devices: ${getErrorMessage(error)}`);
      }
    }
    return new Set([...applied, ...[...this.knownDevices.values()].filter((known) => known.forgotten === true).map((known) => known.id)]);
  }

  /** The host string config entries are matched against for a device (its host-only entry's host when added from one). */
  configHost(device: { id: string; host: string; port: number }): string {
    return this.configuredHostById.get(device.id) ?? addressOf(device);
  }

  /** A component of a connected device, or undefined while it is offline. */
  shellyComponent(deviceId: string, componentId: string): ShellyComponent | undefined {
    return (this.shelly?.getDevice(deviceId) ?? this.bluDevices.get(deviceId))?.getComponent(componentId);
  }

  configureMatterAccessory(accessory: MatterAccessory): void {
    this.log.debug(`Restored cached Matter accessory ${accessory.displayName} (${accessory.UUID})`);
    this.matterAccessories.set(accessory.UUID, accessory);
  }

  private async start(): Promise<void> {
    if (!this.shelly) return;

    const dataPath = path.join(this.api.user.storagePath(), DATA_DIR);
    await fs.mkdir(dataPath, { recursive: true });
    this.shelly.dataPath = dataPath;
    this.dataPath = dataPath;

    // Gen 1 devices push state changes over CoIoT (CoAP on UDP 5683) - a
    // passive listener that must be running or wall-switch changes never
    // reach Matter, and stale tiles make the first Home app tap a no-op (#4).
    // Started from three idempotent triggers so Gen 2/3-only setups never
    // bind the port: any Gen 1 device in devices.json (here, before any
    // network activity), a Gen 1 mDNS discovery, or a Gen 1 device add.
    // devices.json also supplies each device's last known HOST for the cache
    // reconciliation below (via knownDevices): config entries keyed by host (or per-channel
    // deviations on them) must resolve identically in the pre-online rebuild
    // and in live registration, or the rebuilt shells get a different
    // identity and the accessory rotates (room + automations lost) on every
    // restart (#8).
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.devicesFile, 'utf8'));
      const known = (Array.isArray(parsed) ? parsed : []).filter((row): row is KnownDevice => row !== null && typeof row === 'object' && typeof (row as KnownDevice).id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test((row as KnownDevice).id));
      if (known.some((device) => device.gen === 1)) this.shelly.coapServer.start();
      for (const device of known) {
        // Seed the in-memory list so a save never drops devices that have
        // not been re-sighted this session (e.g. sleeping battery sensors).
        this.knownDevices.set(device.id, device);
        // Added from a host-only entry before: it keeps that entry's settings
        // even if mDNS finds the device first, by its IP.
        if (deviceConfigs(this.config).some((entry) => entry.device === undefined && entry.host !== undefined && entry.host === device.host)) this.configuredHostById.set(device.id, device.host);
        // The persisted generation is the floor for every identity built
        // this session - a rotation must never land on a used identity,
        // even when the accessory cache that recorded it is gone.
        if (typeof device.generation === 'number') this.generationByDevice.set(device.id, device.generation);
      }
    } catch {
      // No devices.json yet - the discovery/add triggers below cover it.
    }

    // Re-register cached accessories so the bridge comes up with a complete
    // parts list - and reconcile them against the CURRENT config while the
    // Matter node is still offline (Homebridge defers online until these
    // registrations settle). Composition changes made in the settings
    // (splitChannels, type changes, hidden channels) are therefore applied
    // before paired controllers can see the structure: a live rotation on a
    // commissioned bridge desyncs Apple Home (the bridge record is rebuilt
    // and devices vanish until the hub reboots), while an offline transition
    // is handled like any reboot. Registering immediately is what keeps the
    // node offline until we are done.
    const cachedByDevice = new Map<string, MatterAccessory[]>();
    for (const cached of this.matterAccessories.values()) {
      const deviceId = cachedAccessoryDeviceId(cached);
      if (deviceId === undefined) continue;
      const list = cachedByDevice.get(deviceId) ?? [];
      list.push(cached);
      cachedByDevice.set(deviceId, list);
    }
    const forgotten = await this.applyForgetRequests(cachedByDevice);
    for (const [deviceId, cachedList] of cachedByDevice) {
      const known = this.knownDevices.get(deviceId);
      const host = typeof known?.host === 'string' ? known.host : undefined;
      if (forgotten.has(deviceId) || this.isHidden(deviceId, host)) {
        // Remove hidden devices from bridge and cache.
        for (const cached of cachedList) {
          this.enqueue(`Failed to unregister hidden Shelly ${deviceId}`, () => this.unregisterAccessory(cached));
        }
        continue;
      }
      if (known?.pendingRotation === true) {
        // A structural change (e.g. an update mapping new measurements) was
        // detected live last session and deferred to here: drop the old
        // identity entirely while the node is still offline - the device
        // registers with a fresh identity when it connects. Never re-register
        // a known uniqueId with a different structure (Apple breaks the
        // record, #8) and never rotate live (desyncs the bridge).
        this.generationByDevice.set(deviceId, Math.max(known.generation ?? 0, cachedGenerationOf(cachedList) + 1));
        for (const cached of cachedList) {
          this.enqueue(`Failed to unregister rotated Shelly ${deviceId}`, async () => {
            this.log.info(`Shelly ${deviceId} structure changed - removing ${cached.displayName} before the bridge goes online; it returns with a fresh identity when the device connects.`);
            await this.unregisterAccessory(cached);
          });
        }
        continue;
      }
      const reconciled = expectedShellsFromCache(this, deviceId, cachedList, host, known?.generation ?? 0, known?.sleeping === true, { name: known?.name, firmware: known?.firmware });
      if (!reconciled) continue;
      const expected = reconciled.shells;
      this.generationByDevice.set(deviceId, reconciled.generation);
      const expectedUuids = new Set(expected.map((shell) => shell.UUID));
      for (const cached of cachedList) {
        if (expectedUuids.has(cached.UUID)) continue;
        this.enqueue(`Failed to unregister stale Shelly ${deviceId}`, async () => {
          this.log.info(`Shelly ${deviceId} composition changed while offline - removing ${cached.displayName} before the bridge goes online.`);
          await this.unregisterAccessory(cached);
        });
      }
      for (const shell of expected) {
        this.enqueue(`Failed to register cached Shelly ${deviceId}`, async () => {
          this.log.info(`Registering ${shell.displayName} from cache.`);
          if (await this.registerVerified(shell)) {
            const uuids = this.uuidsByDevice.get(deviceId) ?? [];
            if (!uuids.includes(shell.UUID)) uuids.push(shell.UUID);
            this.uuidsByDevice.set(deviceId, uuids);
          }
        });
      }
      // Registered from the cache: unreachable unless the device connects in
      // time (sleeping battery devices are offline most of the time by design).
      if (known?.sleeping !== true) this.scheduleUnreachable(deviceId);
    }

    // A device that registered before but has no cache shells now (cache
    // wiped, or hidden and about to be un-hidden): controllers may still know
    // its recorded identity, so its next registration takes a FRESH one.
    for (const [deviceId, known] of this.knownDevices) {
      if (typeof known.generation !== 'number' || cachedByDevice.has(deviceId) || known.pendingRotation === true) continue;
      this.generationByDevice.set(deviceId, known.generation + 1);
    }

    this.shelly.on('discovered', (discovered: DiscoveredDevice) => {
      if (discovered.port === UNOFFICIAL_FIRMWARE_PORT) {
        this.log.warn(`Shelly ${discovered.id} at ${discovered.host} runs unofficial firmware (port 9000) - skipping.`);
        return;
      }
      // The scanner matches any mDNS name starting with 'shelly' - real device
      // ids end in a MAC fragment of at least 6 hex chars. Filters name-alikes
      // (e.g. a HAP bridge someone named "Shelly...").
      if (!SHELLY_ID_PATTERN.test(discovered.id)) {
        this.log.debug(`Ignoring mDNS entry ${discovered.id} at ${discovered.host} - not a Shelly device id.`);
        return;
      }
      // Record every sighting - including hidden devices, so the
      // settings UI can list them for un-hiding.
      if (discovered.gen === 1) this.shelly?.coapServer.start();
      // A host-only entry's host is what gets recorded, not the sighted IP: the
      // next startup resolves the entry by it, and a miss rotates the identity.
      const host = this.configHost(discovered);
      this.rememberDevice({ id: discovered.id, host, gen: discovered.gen });
      if (this.isHidden(discovered.id, host)) {
        this.log.debug(`Shelly ${discovered.id} is configured as hidden - skipping.`);
        return;
      }
      const existing = this.shelly?.getDevice(discovered.id);
      if (existing) {
        // A device connected through its host-only entry's host stays on it
        // (a hostname keeps resolving to the device's current IP).
        if (addressOf(existing) !== addressOf(discovered) && this.configuredHostById.get(existing.id) !== addressOf(existing)) {
          this.log.warn(`Shelly ${discovered.id} moved from ${addressOf(existing)} to ${addressOf(discovered)} - reconnecting.`);
          existing.wsClient?.stop();
          existing.setHost(discovered.host, discovered.port);
          if (existing.gen === 1) void this.shelly?.coapServer.registerDevice(existing.host, existing.id, existing.sleepMode);
          else existing.wsClient?.start();
        }
        return;
      }
      void this.addHost(addressOf(discovered));
    });

    this.shelly.on('add', (device: ShellyDevice) => {
      if (device.gen === 1) this.shelly?.coapServer.start();
      // A sleeping device is unreachable most of the time: keep its payloads
      // on disk so the next startup can restore it (see restoreSleepingDevice).
      if (device.sleepMode && !device.cached && this.shelly) void device.saveDevicePayloads(this.shelly.dataPath);
      this.addVirtualThermostat(device);
      // Serialize registrations: concurrent parts-list changes race matter.js
      // endpoint locks ("Cannot lock ... synchronously") when devices come
      // online together, and controllers can miss the dropped notification.
      this.enqueue(`Failed to register Shelly ${device.id}`, () => this.registerDevice(device));
      // BLU devices paired to this device (a BLU gateway, or a Gen 2+ device acting as one).
      for (const blu of bluDevicesOf(device)) {
        const other = this.bluDevices.get(blu.id)?.gateway;
        if (other && other.id !== device.id) continue; // paired to two gateways: the first one serves it
        this.bluDevices.set(blu.id, blu);
        let settle: NodeJS.Timeout | undefined;
        blu.on('first_value', () => {
          if (!this.bluWaiting.has(blu.id)) return;
          clearTimeout(settle);
          settle = setTimeout(() => {
            if (!this.stopped) this.enqueue(`Failed to register BLU ${blu.id}`, () => this.registerDevice(blu as unknown as ShellyDevice));
          }, BLU_SETTLE_MS);
        });
        this.enqueue(`Failed to register BLU ${blu.id}`, () => this.registerDevice(blu as unknown as ShellyDevice));
      }
      this.watchWebSocket(device);
      this.watchByProbing(device.id);
      if (!this.reportsArrive(device)) {
        this.log.warn(
          `Shelly ${device.id} is a battery device and its reports do not reach the plugin. Turn on "RPC over UDP" in the plugin settings, then on the device's web page `
          + `set Settings > RPC over UDP to destination ${this.udpAddress ?? '<homebridge-ip>:8585'} and listening port 8585.`,
        );
      }
    });

    // A CoIoT report from a host without a device object (a sleeping sensor
    // that was unreachable at startup and has no saved payload yet) means the
    // device is awake right now - the one moment it can be fetched.
    this.shelly.coapServer.on('coapupdate', (host: string) => {
      if (this.shelly?.getDeviceByHost(host) || this.isHiddenHost(host)) return;
      void this.addHost(host, false, false);
    });

    // RPC over UDP (Gen 2+): devices configured to push to <homebridge-ip>:8585
    // report over UDP instead of a WebSocket the plugin has to keep open -
    // the simplest transport for Gen 2+ battery devices. Opt-in: the device
    // detection in the protocol layer only runs while this server listens.
    if (this.config.rpcOverUdp === true) {
      // The protocol layer recognizes a device as UDP-configured by comparing
      // its destination with THIS host's IPv4 (it is only set by mDNS
      // discovery upstream, which may be off here).
      const ipv4 = localIpv4(interfaceNameOf(this.config.interfaceName));
      if (ipv4 === undefined) {
        this.log.warn('RPC over UDP enabled, but no external IPv4 address was found on this host - devices cannot be matched to it; leaving UDP off.');
      } else {
        this.shelly.ipv4Address = ipv4;
        this.udpAddress = `${ipv4}:8585`;
        this.shelly.udpServer.on('error', (error) => {
          this.log.error(`RPC over UDP does not work: ${getErrorMessage(error)}. If port 8585 is in use, another program on this host listens on it.`);
          this.udpAddress = undefined;
          this.checkAlarms();
        });
        for (const event of ['udpupdate', 'udpevent'] as const) {
          this.shelly.udpServer.on(event, (deviceId: string) => {
            if (this.reported.has(deviceId)) return;
            this.reported.add(deviceId);
            this.checkAlarms();
          });
        }
        this.shelly.udpServer.start();
        this.log.info(`RPC over UDP enabled - devices configured with destination ${ipv4}:8585 (listening port 8585) report over UDP.`);
      }
    }

    for (const entry of deviceConfigs(this.config)) {
      if (entry.host && entry.hidden !== true) void this.addHost(entry.host, entry.device === undefined);
    }

    if (this.config.mdnsDiscover !== false) {
      const interfaceName = interfaceNameOf(this.config.interfaceName);
      if (interfaceName && !networkInterfaces()[interfaceName]) this.log.warn(`Network interface "${interfaceName}" not found - devices are not discovered. Available: ${Object.keys(networkInterfaces()).join(', ')}.`);
      this.shelly.mdnsScanner.start(0, 10 * 60 * 1000, interfaceName, 'udp4', this.config.debug === true);
    }
  }

  /**
   * Shows a device's accessories as reachable or not: Home shows an
   * unreachable bridged accessory as "No Response" instead of accepting
   * changes that never reach the device (#22).
   */
  private setReachable(deviceId: string, reachable: boolean): void {
    clearTimeout(this.offlineTimers.get(deviceId));
    this.offlineTimers.delete(deviceId);
    if (!this.uuidsByDevice.get(deviceId)?.length) return; // nothing exposed (a BLU gateway)
    if (reachable !== this.unreachable.has(deviceId)) return;
    if (reachable) {
      this.unreachable.delete(deviceId);
      this.refreshState(deviceId);
    } else {
      this.unreachable.add(deviceId);
      this.watchRecovery(deviceId);
    }
    if (reachable) this.log.info(`Shelly ${deviceId} is reachable again.`);
    else this.log.warn(`Shelly ${deviceId} is unreachable - Home shows it as "No Response" until it is back.`);
    for (const uuid of this.uuidsByDevice.get(deviceId) ?? []) this.publishReachable(deviceId, uuid);
  }

  private publishReachable(deviceId: string, uuid: string): void {
    const reachable = !this.unreachable.has(deviceId) && !this.alarmsUnknown.has(uuid);
    this.matter.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', { reachable })
      .catch((error: unknown) => this.log.debug(`Could not update the reachability of ${uuid}: ${getErrorMessage(error)}`));
  }

  /** Whether a device's reports can reach the plugin: a Gen 2+ battery device has only UDP for them. */
  reportsArrive(device: ShellyDevice): boolean {
    return device.gen < 2 || !device.sleepMode || this.reported.has(device.id) || (this.udpAddress !== undefined && udpDestinationOf(device) === this.udpAddress);
  }

  private checkAlarms(): void {
    for (const [deviceId, uuids] of this.uuidsByDevice) {
      const device = this.shelly?.getDevice(deviceId);
      if (!device) continue;
      for (const uuid of uuids) {
        const accessory = this.matterAccessories.get(uuid);
        if (accessory) this.setAlarmsKnown(deviceId, uuid, alarmsKnown(device, accessory, this.reportsArrive(device)));
      }
    }
  }

  /** An accessory whose alarm state is not known is not shown as "all clear". */
  setAlarmsKnown(deviceId: string, uuid: string, known: boolean): void {
    if (known !== this.alarmsUnknown.has(uuid)) return;
    if (known) this.alarmsUnknown.delete(uuid);
    else {
      this.alarmsUnknown.add(uuid);
      this.log.warn(`Shelly ${deviceId} does not report the state of its alarm to the plugin - Home shows it as "No Response" until it does.`);
    }
    this.publishReachable(deviceId, uuid);
  }

  /** A change Matter had already accepted did not reach the device: Home gets the real state back. */
  commandFailed(deviceId: string, action: string, error: unknown): void {
    this.log.warn(`Shelly ${deviceId} did not ${action}: ${getErrorMessage(error)}. Home shows its real state again.`);
    const device = this.shelly?.getDevice(deviceId) ?? this.bluDevices.get(deviceId)?.gateway;
    if (device) this.pushStateOf(device);
    this.refreshState(deviceId);
  }

  /** A command just failed because the device is not connected: unreachable now, no grace. */
  markUnreachable(deviceId: string): void {
    this.setReachable(deviceId, false);
  }

  /**
   * Gen 2+ over WebSocket: a device that loses power never reports offline -
   * its socket just closes after an unanswered ping, and the reconnect hangs
   * instead of failing. So a close starts the grace, and any sign of life (a
   * reconnect, a response, a status update or event) ends it. Covers the BLU
   * devices behind a gateway too.
   */
  private watchWebSocket(device: ShellyDevice): void {
    const ws = device.wsClient;
    if (!ws || device.sleepMode) return;
    ws.on('close', () => {
      for (const id of this.idsBehind(device)) this.scheduleUnreachable(id);
    });
    ws.on('mismatch', (other: string) => {
      this.foundOtherDevice(device, other);
      for (const id of this.idsBehind(device)) this.setReachable(id, false);
    });
    const alive = (event: string): void => {
      if (event === 'response') this.otherDevice.delete(device.id); // the WebSocket client checked who answers
      if (this.otherDevice.has(device.id)) return;
      for (const id of this.idsBehind(device)) this.setReachable(id, true);
    };
    for (const event of ['open', 'response', 'update', 'event'] as const) ws.on(event, () => alive(event));
    // Every (re)connect asks the device for its full status; the protocol
    // layer only notes the answer, so apply it and show it in Home - whatever
    // Home assumed while the device was away is replaced by its real state.
    ws.on('response', (status: unknown) => {
      if (status !== null && typeof status === 'object') device.onUpdate(status as Parameters<ShellyDevice['onUpdate']>[0]);
      this.pushStateOf(device);
    });
  }

  /** Pushes a device's current state (and that of the BLU devices behind it) into all its registered accessories. */
  private pushStateOf(device: ShellyDevice): void {
    for (const id of this.idsBehind(device)) {
      const owner = id === device.id ? device : (this.bluDevices.get(id) as unknown as ShellyDevice | undefined);
      if (!owner) continue;
      for (const uuid of this.uuidsByDevice.get(id) ?? []) {
        const accessory = this.matterAccessories.get(uuid);
        if (accessory) pushCurrentState(this, owner, accessory);
      }
    }
  }

  /**
   * A device that is reachable again is read anew and its real state shown in
   * Home (#22): a change Home sent while it was unreachable never reached it,
   * and a device that lost power comes back in its own power-on state.
   */
  private refreshState(deviceId: string): void {
    const device = this.shelly?.getDevice(deviceId) ?? this.bluDevices.get(deviceId)?.gateway;
    if (!device || device.sleepMode || this.refreshing.has(device.id)) return;
    this.refreshing.add(device.id);
    device
      .fetchUpdate()
      .then(() => this.pushStateOf(device))
      .catch((error: unknown) => this.log.debug(`Could not re-read Shelly ${device.id}: ${getErrorMessage(error)}`))
      .finally(() => this.refreshing.delete(device.id));
  }

  /** A device's own id plus the BLU devices it is the gateway for. */
  private idsBehind(device: ShellyDevice): string[] {
    return [device.id, ...[...this.bluDevices.values()].filter((blu) => blu.gateway === device).map((blu) => blu.id)];
  }

  /** Whether the device answers a GET /shelly. HTTPS devices are not probed: a certificate problem would look like an outage. */
  async probe(device: ShellyDevice): Promise<boolean> {
    if (device.port === 443 || device.host.endsWith('.json')) return !this.otherDevice.has(device.id);
    try {
      const response = await fetch(`http://${device.host}:${device.port}/shelly`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!response.ok) return false;
      const { mac } = (await response.json()) as { mac?: unknown };
      if (mac !== undefined && mac !== device.mac) {
        this.foundOtherDevice(device, String(mac));
        return false;
      }
      this.otherDevice.delete(device.id);
      return true;
    } catch {
      return false;
    }
  }

  private foundOtherDevice(device: ShellyDevice, other: string): void {
    if (this.otherDevice.has(device.id)) return;
    this.otherDevice.add(device.id);
    this.log.warn(`Another device (${other}) answers at ${addressOf(device)}, the address of Shelly ${device.id}. No commands are sent there until the address is right again; check it in the plugin settings.`);
  }

  /** Whether the address of a device (for a BLU device: of its gateway) belongs to another one now. */
  isOtherDevice(deviceId: string): boolean {
    return this.otherDevice.has(this.bluDevices.get(deviceId)?.gateway.id ?? deviceId);
  }

  /** Probes a device (one probe at a time) and hands the result to `done`. */
  private probeOnce(device: ShellyDevice, done: (reachable: boolean) => void): void {
    if (this.probing.has(device.id)) return;
    this.probing.add(device.id);
    void this.probe(device)
      .then(done)
      .finally(() => this.probing.delete(device.id));
  }

  /**
   * A command just went to a device: check that it is there, so a command
   * sent to a device that lost power shows "No Response" at once instead of
   * after the grace (#22). BLU commands go through their gateway.
   */
  commandSent(deviceId: string): void {
    const device = this.shelly?.getDevice(deviceId) ?? this.bluDevices.get(deviceId)?.gateway;
    if (!device) return;
    this.probeOnce(device, (reachable) => {
      if (!reachable) for (const id of this.idsBehind(device)) this.setReachable(id, false);
    });
  }

  /**
   * While a device is unreachable it is probed until it answers: a device
   * that comes back over a WebSocket that never closed (it was only marked by
   * a command probe) sends nothing on its own until its state changes.
   */
  private watchRecovery(deviceId: string): void {
    if (this.recoveryTimers.has(deviceId)) return;
    const timer = setInterval(() => {
      if (!this.unreachable.has(deviceId)) {
        clearInterval(timer);
        this.recoveryTimers.delete(deviceId);
        return;
      }
      const device = this.shelly?.getDevice(deviceId) ?? this.bluDevices.get(deviceId)?.gateway;
      if (!device) return; // never connected: its registration marks it reachable
      // A hostname may point to a new IP by now.
      void this.connectByIp(device).then(() => this.probeOnce(device, (reachable) => {
        if (reachable) for (const id of this.idsBehind(device)) this.setReachable(id, true);
      }));
    }, Math.min(this.probeIntervalMs, RECOVERY_INTERVAL_MS));
    this.recoveryTimers.set(deviceId, timer);
  }

  /**
   * Devices without a WebSocket (RPC over UDP, Gen 1 over CoIoT) give no sign
   * when they lose power, so they are probed regularly: a failed probe starts
   * the grace, an answer ends it. Sleeping devices are offline by design.
   */
  private watchByProbing(deviceId: string): void {
    const device = this.shelly?.getDevice(deviceId);
    if (!device || device.wsClient || device.sleepMode || this.probeTimers.has(deviceId)) return;
    this.probeTimers.set(deviceId, setInterval(() => {
      const current = this.shelly?.getDevice(deviceId);
      if (!current) return;
      this.probeOnce(current, (reachable) => {
        for (const id of this.idsBehind(current)) {
          if (reachable) this.setReachable(id, true);
          else this.scheduleUnreachable(id);
        }
      });
    }, this.probeIntervalMs));
  }

  private scheduleUnreachable(deviceId: string): void {
    if (this.offlineTimers.has(deviceId) || this.unreachable.has(deviceId)) return;
    this.offlineTimers.set(deviceId, setTimeout(() => this.setReachable(deviceId, false), this.offlineGraceMs));
  }

  private stop(): void {
    this.stopped = true;
    if (this.saveTimer) {
      // A debounced save must not be lost to the shutdown (e.g. the
      // pendingRotation flag written seconds before a restart).
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      try {
        writeFileSync(this.devicesFile, this.serializeKnownDevices());
      } catch (error) {
        this.log.error(`Failed to save devices.json on shutdown: ${getErrorMessage(error)}`);
      }
    }
    if (this.attachTimer) clearTimeout(this.attachTimer);
    for (const timer of [...this.hostRetryTimers.values(), ...this.offlineTimers.values(), ...this.probeTimers.values(), ...this.recoveryTimers.values()]) clearTimeout(timer);
    this.hostRetryTimers.clear();
    this.shelly?.destroy();
  }

  /**
   * Creates and adds the device at a host. `hostOnlyEntry` marks a host-only
   * config entry's host (see configuredHostById); `retry` schedules another
   * attempt when the host is unreachable (off for one-shot wake-up attempts).
   */
  private async addHost(host: string, hostOnlyEntry = false, retry = true): Promise<void> {
    if (!this.shelly || this.shelly.devices.some((device) => addressOf(device) === host) || this.creatingHosts.has(host)) return;
    // One retry chain per host (config entry and mDNS sighting both arrive
    // here), and one-shot attempts (a CoIoT report) no more often than the
    // retry cadence - every attempt is a full fetch sequence with timeouts.
    if (this.hostRetryTimers.has(host)) return;
    if (!retry && Date.now() - (this.lastCreateAttempt.get(host) ?? 0) < HOST_RETRY_MS) return;
    this.lastCreateAttempt.set(host, Date.now());
    this.creatingHosts.add(host);
    const { host: name, port } = splitAddress(host);
    const device = await ShellyDevice.create(this.shelly, this.shellyLog, name, port)
      .catch((error: unknown) => {
        this.log.error(`Error creating Shelly device at ${host}: ${getErrorMessage(error)}`);
        return undefined;
      })
      .finally(() => this.creatingHosts.delete(host));
    if (!device) {
      if (await this.restoreSleepingDevice(host)) return;
      const hint = this.knownByHost(host)?.sleeping ? ' (a sleeping battery device - it is set up when it next reports)' : '';
      if (this.unreachableWarned.has(host)) this.log.debug(`Could not reach Shelly at ${host}${hint}.`);
      else this.log.warn(`Could not reach Shelly at ${host}${hint}${retry ? `, retrying every ${HOST_RETRY_MS / 1000}s` : ''}.`);
      this.unreachableWarned.add(host);
      if (!retry) return;
      const timer = setTimeout(() => {
        this.hostRetryTimers.delete(host);
        void this.addHost(host, hostOnlyEntry);
      }, HOST_RETRY_MS);
      this.hostRetryTimers.set(host, timer);
      return;
    }
    this.unreachableWarned.delete(host);
    if (hostOnlyEntry) this.configuredHostById.set(device.id, host);
    // The same device reached through two host strings (config hostname vs
    // mDNS IP) - keep the first; the loser's transport must not linger.
    if (this.shelly.getDevice(device.id)) {
      device.destroy();
      return;
    }
    if (device.gen === 1 && !isIP(name) && !name.endsWith('.json')) this.configuredHostById.set(device.id, host);
    await this.connectByIp(device);
    await this.shelly.addDevice(device);
  }

  /**
   * Gen 1 reports (CoIoT) arrive from the device's IP and are matched to a
   * device by it, so a device configured by hostname is connected by the IP
   * the name resolves to; config and devices.json keep the hostname. The
   * address must answer as this device (a stale DNS entry must not replace a
   * working address) - except for a sleeping device, which rarely answers.
   */
  private async connectByIp(device: ShellyDevice): Promise<void> {
    const { host: name, port } = splitAddress(this.configuredHostById.get(device.id) ?? '');
    if (!this.shelly || device.gen !== 1 || name === '' || isIP(name) || name.endsWith('.json')) return;
    try {
      const { address } = await lookup(name, { family: 4 });
      if (address === device.host) return;
      if (!device.sleepMode && (await shellyFetch(this.shelly, this.shellyLog, address, port, 'shelly'))?.mac !== device.mac) return;
      device.setHost(address, port);
      this.log.debug(`Shelly ${device.id}: ${name} is ${address}.`);
      if (this.shelly.getDevice(device.id) === device) void this.shelly.coapServer.registerDevice(address, device.id, device.sleepMode);
    } catch (error) {
      this.log.debug(`Could not resolve ${name}: ${getErrorMessage(error)}`);
    }
  }

  /**
   * A sleeping battery device (H&T, Flood, Door/Window, ...) is unreachable
   * most of the time, and a CoIoT report from a host without a device object
   * is dropped by the protocol layer. So an unreachable host whose device
   * devices.json knows is rebuilt from the payloads saved when it was last
   * awake (`<dataPath>/<id>.json`, the file-host form ShellyDevice.create
   * understands), pointed at its real host, and added as a cached device:
   * its accessory comes up with the last known values and the live report
   * that wakes it refreshes everything (the protocol layer re-fetches and
   * re-saves on 'awake'). Only devices that sleep are restored this way.
   */
  private async restoreSleepingDevice(host: string): Promise<boolean> {
    if (!this.shelly) return false;
    const known = this.knownByHost(host);
    if (!known || path.basename(known.id) !== known.id) return false;
    const file = path.join(this.dataPath, `${known.id}.json`);
    try {
      await fs.access(file);
    } catch {
      return false;
    }
    const device = await ShellyDevice.create(this.shelly, this.shellyLog, file).catch(() => undefined);
    if (!device) return false;
    if (!device.sleepMode || this.shelly.getDevice(device.id)) {
      device.destroy();
      return false;
    }
    const { host: name, port } = splitAddress(host);
    device.setHost(name, port);
    if (device.gen === 1 && !isIP(name)) this.configuredHostById.set(device.id, host);
    await this.connectByIp(device);
    device.cached = true;
    device.online = false;
    this.log.info(`Shelly ${device.id} at ${host} is a sleeping device - restored from its last saved state; live values arrive when it next reports.`);
    await this.shelly.addDevice(device);
    return true;
  }

  /**
   * Registers and verifies. Homebridge swallows registrations that arrive
   * before the Matter server finished starting ("Matter server not started"
   * is logged but not thrown), so registration is confirmed by reading state
   * back and retried until the server is ready.
   */
  private async registerVerified(accessory: MatterAccessory): Promise<boolean> {
    const label = accessory.displayName;
    // Registration is confirmed by reading the primary cluster back (isRegistered), so a part is required.
    const part = accessory.parts?.[0];
    if (!part) {
      this.log.error(`Could not register ${label}: it has no parts.`);
      return false;
    }

    const deadline = Date.now() + REGISTER_DEADLINE_MS;
    let warned = false;
    const notReady = (): void => {
      if (!warned) this.log.warn(`Matter server not ready yet - retrying registration of ${label} until it is.`);
      warned = true;
    };
    while (!this.stopped && Date.now() < deadline) {
      try {
        await this.matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } catch (error) {
        // Homebridge >= 2.2.2 rejects registrations that arrive before the
        // Matter server is running (previously they were silently dropped).
        // Any OTHER rejection (invalid cluster state, ...) is final: Homebridge
        // keeps the half-built endpoint, so a retry only adds identity-conflict
        // noise on top of the real cause (#11).
        const message = getErrorMessage(error);
        if (!/not (started|ready|running)/i.test(message)) {
          this.log.error(`Could not register ${label}: ${message}`);
          return false;
        }
        notReady();
        await sleep(500);
        continue;
      }
      // On child bridges registration is dispatched through an event and
      // completes asynchronously - poll for a while before assuming it was
      // dropped (which happens when the Matter server is not started yet)
      // and re-registering.
      for (let poll = 0; poll < 40 && !this.stopped; poll++) {
        if (await this.isRegistered(accessory)) {
          this.registeredSignatures.set(accessory.UUID, accessorySignatures(accessory));
          this.matterAccessories.set(accessory.UUID, accessory);
          return true;
        }
        await sleep(250);
      }
      notReady();
    }
    if (!this.stopped) this.log.error(`Could not register ${label}: the Matter server never became ready.`);
    return false;
  }

  /** Merges a device sighting (or a partial update) into the known-device list and persists it for the settings UI. */
  private rememberDevice(entry: Pick<KnownDevice, 'id' | 'host' | 'gen'> & Partial<KnownDevice>): void {
    const existing = this.knownDevices.get(entry.id);
    const merged: KnownDevice = {
      ...entry,
      model: entry.model ?? existing?.model ?? null,
      name: entry.name ?? existing?.name ?? null,
      channels: entry.channels ?? existing?.channels ?? null,
      kinds: entry.kinds ?? existing?.kinds ?? null,
      indexes: entry.indexes ?? existing?.indexes ?? null,
    };
    // Optional fields are only materialized when known - an `undefined` key
    // would make every comparison below fail and rewrite an identical file.
    // `!== undefined` rather than `??`: udpDestination's null means "cleared
    // on the device" and must replace an older value.
    for (const key of OPTIONAL_DEVICE_FIELDS) {
      const value = entry[key] !== undefined ? entry[key] : existing?.[key];
      if (value === undefined) delete merged[key];
      else Object.assign(merged, { [key]: value });
    }
    if (existing && deepEqual(existing, merged)) return;
    this.knownDevices.set(entry.id, merged);
    this.persistKnownDevices();
  }

  /**
   * Debounced + serialized save: discovery bursts update many devices in the
   * same second, and concurrent write/rename pairs on the same tmp file race
   * each other. Write-then-rename keeps the file crash-safe.
   */
  private get devicesFile(): string {
    return path.join(this.dataPath, DEVICES_FILE);
  }

  private serializeKnownDevices(): string {
    return JSON.stringify([...this.knownDevices.values()], null, 2);
  }

  private persistKnownDevices(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.saveQueue = this.saveQueue
        .then(async () => {
          await fs.writeFile(`${this.devicesFile}.tmp`, this.serializeKnownDevices());
          await fs.rename(`${this.devicesFile}.tmp`, this.devicesFile);
        })
        .catch((error: unknown) => {
          this.log.error(`Failed to save devices.json: ${getErrorMessage(error)}`);
        });
    }, 500);
  }

  /**
   * Attaches update forwarding only after registrations settle. On a
   * commissioned bridge (every restart once paired), live state transactions
   * from already-registered devices race the next registration's parts-list
   * notify on matter.js endpoint locks ("Cannot lock ... synchronously").
   */
  private scheduleUpdateAttach(): void {
    if (this.attachTimer) clearTimeout(this.attachTimer);
    this.attachTimer = setTimeout(() => {
      this.attachTimer = undefined;
      for (const { device, accessory } of this.pendingUpdateAttach.splice(0)) {
        attachComponentUpdates(this, device, accessory);
        // Whatever changed since the registration was not forwarded.
        pushCurrentState(this, device, accessory);
      }
    }, ATTACH_SETTLE_MS);
  }

  /** Passes host through so host-only entries hide their device on every discovery path. */
  private isHidden(deviceId: string, host?: string): boolean {
    return deviceHidden(configForDevice(this.config, deviceId, host));
  }

  /** The devices.json row recorded at a host, if any. */
  private knownByHost(host: string): KnownDevice | undefined {
    return [...this.knownDevices.values()].find((row) => row.host === host);
  }

  /** Whether the user has the device at an address in the settings: by address, or by the id known there. */
  private isConfigured(address: string): boolean {
    const ids = new Set([...this.knownDevices.values()].filter((known) => known.host === address).map((known) => known.id));
    for (const device of this.shelly?.devices ?? []) if (addressOf(device) === address) ids.add(device.id);
    const hosts = new Set([address, ...[...ids].map((id) => this.configuredHostById.get(id))]);
    return deviceConfigs(this.config).some((entry) => entry.host === address || (entry.device !== undefined ? ids.has(entry.device) : hosts.has(entry.host)));
  }

  /** Hidden by the entry a host resolves to (by the id devices.json recorded for it, else host-only). */
  private isHiddenHost(host: string): boolean {
    return this.isHidden(this.knownByHost(host)?.id ?? '', host);
  }

  /** Adds the thermostat the device's entry makes of its virtual components (#32). */
  private addVirtualThermostat(device: ShellyDevice): void {
    const config = virtualThermostatConfig(configForDevice(this.config, device.id, this.configHost(device)));
    if (!config || device.gen < 2) return;
    // Added even when a component is missing: the accessory keeps its identity while a script is being reinstalled.
    const thermostat = new VirtualThermostat(device, config);
    device.addComponent(thermostat);
    for (const problem of thermostat.problems()) this.log.warn(`Shelly ${device.id} virtual thermostat: ${problem}. Check its selection in the plugin settings.`);
  }

  private async registerDevice(device: ShellyDevice): Promise<void> {
    // BLU devices ride the same path (see blu.ts).
    const blu = (device as unknown) instanceof BluDevice ? (device as unknown as BluDevice) : undefined;
    const host = this.configHost(device);
    const mapped = mappedComponents(device, clampOnRelayEnabled(configForDevice(this.config, device.id, host)));
    // The settings UI adds the virtual thermostat's row itself, from the config.
    const own = mapped.filter(({ component }) => component.id !== VIRTUAL_THERMOSTAT_ID);
    const virtualComponents = blu ? [] : listVirtualComponents(device);
    this.rememberDevice({
      id: device.id,
      host,
      gen: device.gen,
      // Peer-supplied: only strings are persisted (the settings page renders them).
      model: typeof device.model === 'string' ? device.model : undefined,
      name: typeof device.name === 'string' ? device.name : undefined,
      firmware: typeof device.firmware === 'string' && device.firmware !== '' ? device.firmware : undefined,
      channels: own.length,
      kinds: own.map(({ kind, total }) => (total === true ? METER_TOTAL_KIND : kind)),
      indexes: own.map(({ component }) => component.index),
      ...(device.sleepMode ? { sleeping: true } : {}),
      transport: blu ? 'blu' : device.gen === 1 ? 'coiot' : device.udp ? 'udp' : 'websocket',
      ...(blu ? { gateway: blu.gateway.id } : {}),
      ...(virtualComponents.length > 0 ? { virtualComponents } : {}),
      ...(device.gen >= 2 ? { udpDestination: udpDestinationOf(device) } : {}),
    });
    if (this.isHidden(device.id, host)) {
      this.log.info(`Shelly ${device.id} is configured as hidden - not registering.`);
      return;
    }
    // Explain the inverted default so a "missing" channel is not a mystery:
    // on three-phase meters the total channel stays hidden unless opted in.
    const hiddenTotal = mapped.find(({ total }) => total === true);
    const actuatorIndexes = mapped.filter(({ kind }) => isSplittableKind(kind)).map(({ component }) => component.index);
    if (hiddenTotal && meterConfig(configForDevice(this.config, device.id, host), hiddenTotal.component.index, actuatorIndexes)?.hidden === undefined) {
      this.log.info(
        `Shelly ${device.id}: the three-phase total channel is hidden by default - the phases already sum to it, `
        + 'and exposing both would double-count energy in Apple Home. Untick its Hide box in the plugin settings '
        + '(or set { "meter": 0, "hidden": false }) to expose it.',
      );
    }
    let generation = this.generationByDevice.get(device.id) ?? 0;
    let accessories = buildShellyAccessories(this, device, generation);
    if (blu && accessories.length === 0) this.bluWaiting.add(device.id);
    else this.bluWaiting.delete(device.id);
    if (accessories.length === 0) {
      if (mapped.some(({ kind }) => kind === 'gas')) {
        this.log.info(`Shelly ${device.id} (${device.model}) at ${device.host} is a gas detector - Matter has no gas detector type; set its "Gas alarm shown as" option to expose the alarm as a smoke or CO alarm.`);
      } else if (blu || device.bthomeDevices.size === 0) {
        // A BLU gateway has nothing of its own to expose; its paired devices register separately.
        this.log.info(`Shelly ${device.id} (${device.model})${device.host ? ` at ${device.host}` : ''} has no supported components yet - skipping.`);
      }
      return;
    }
    // A composition change (type, splitChannels, live device shape) rotates
    // accessory identity: bump the generation so the rotation lands on a
    // NEVER previously used identity, and unregister the previous identities
    // first so controllers see a clean remove+add (Apple Home breaks on
    // reappearances of identities it has seen before).
    const previous = this.uuidsByDevice.get(device.id) ?? [];
    let newUuids = uuidsOf(accessories);
    // A composition change is a previous identity going away. A device merely
    // GAINING an accessory (add-on probes appearing on a split device, #12)
    // keeps its existing identities and registers the new one like any new
    // device - rotating the whole device for that would re-register the
    // existing accessories live on a commissioned bridge.
    const rotated = previous.some((uuid) => !newUuids.has(uuid));
    if (rotated) {
      generation += 1;
      this.generationByDevice.set(device.id, generation);
      accessories = buildShellyAccessories(this, device, generation);
      newUuids = uuidsOf(accessories);
      for (const previousUuid of previous) {
        const stale = this.matterAccessories.get(previousUuid);
        if (stale) {
          this.log.info(`Shelly ${device.id} identity rotated (composition changed) - removing previous registration ${stale.displayName}.`);
          await this.unregisterAccessory(stale);
        }
      }
    }
    this.uuidsByDevice.set(device.id, [...newUuids]);

    let deferred = false;
    // Whether at least one identity of this device is confirmed live this
    // session - only then may a pending rotation count as completed.
    let settled = false;
    for (const accessory of accessories) {
      const { signature, structure } = accessorySignatures(accessory);
      const registered = this.registeredSignatures.get(accessory.UUID);
      let attach = accessory;
      if (registered?.signature === signature) {
        // Already registered from the cache with the same structure - just feed it.
        this.log.info(`Shelly ${device.id} (${accessory.displayName}) matches its cached registration - pushing current state.`);
        pushCurrentState(this, device, accessory);
        settled = true;
      } else if (registered !== undefined && registered.structure !== structure) {
        // Structural change on an identity a controller already knows (e.g.
        // an update maps new measurements): re-registering the same uniqueId
        // in place breaks the accessory's record in Apple Home ("unable to
        // change settings", #8), and rotating live desyncs the whole bridge -
        // keep serving the registered shape and defer the rotation to the
        // next startup, where it runs before the node goes online.
        const shell = this.matterAccessories.get(accessory.UUID);
        if (!shell) continue;
        if (!deferred) {
          deferred = true;
          this.rememberDevice({ id: device.id, host, gen: device.gen, generation: generation + 1, pendingRotation: true });
          this.log.warn(
            `Shelly ${device.id} (${accessory.displayName}) changed structure since it was registered (measurements or components added/removed). `
            + 'To keep Apple Home stable, the new structure is applied at the next restart of Homebridge (or this child bridge) - until then the accessory keeps its current shape.',
          );
        }
        pushCurrentState(this, device, shell);
        attach = shell;
      } else if (registered !== undefined) {
        // Metadata-only difference (rename, firmware update): write the new
        // name and firmware onto the registered endpoint. Never unregister:
        // since Homebridge 2.5.1 that erases the endpoint's stored identity
        // (number, uniqueId), and Apple Home re-adds it as a new accessory in
        // the bridge's room (#25).
        this.log.info(`Shelly ${device.id} (${accessory.displayName}) has a new name or firmware - updating it in place.`);
        await this.updateBridgedInformation(accessory);
        this.registeredSignatures.set(accessory.UUID, { signature, structure });
        pushCurrentState(this, device, accessory);
        settled = true;
      } else {
        const origin = blu ? `(${device.model}) via ${blu.gateway.id}` : `(${device.model}, gen ${device.gen}) at ${device.host}`;
        this.log.info(`Registering ${accessory.displayName} ${origin} as Matter accessory.`);
        if (!(await this.registerVerified(accessory))) continue;
        settled = true;
      }
      // Homebridge registers every accessory as reachable: an unknown alarm must not read as all clear until the updates are attached.
      this.setAlarmsKnown(device.id, attach.UUID, alarmsKnown(device, attach, this.reportsArrive(device)));
      this.pendingUpdateAttach.push({ device, accessory: attach });
    }
    // Persist the identity generation (so rotations survive a lost accessory
    // cache); a pending rotation counts as completed only once an identity is
    // confirmed live - and never right after the deferred branch set it.
    if (!deferred) {
      this.rememberDevice({ id: device.id, host, gen: device.gen, generation, ...(settled ? { pendingRotation: false } : {}) });
    }
    this.scheduleUpdateAttach();

    // Connected (again): reachable. A registration starts reachable anyway.
    this.setReachable(device.id, true);
    device.on('online', () => {
      this.log.info(`Shelly ${device.id} is online.`);
      this.setReachable(device.id, true);
    });
    device.on('offline', () => {
      this.log.warn(`Shelly ${device.id} is offline.`);
      if (!device.sleepMode) this.scheduleUnreachable(device.id);
    });
  }
}
