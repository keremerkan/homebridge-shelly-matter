import { ACCESSORY_TYPES, ADDON_INDEX_MIN, channelConfig, channelHidden, clampOnRelayEnabled, configForDevice, defaultAccessoryType, deviceConfigs, deviceHidden, GAS_ALARM_MODES, gasAlarmMode, isSensorKind, isSplittableKind, METER_PHASES, METER_TOTAL_KIND, METER_TYPES, meterConfig, powerMeteringEnabled, resolveAccessoryType, resolveMeterType, sameDevice, splitChannelsEnabled, vibrationAsMotionEnabled, VIRTUAL_THERMOSTAT_INDEX, virtualThermostatConfig } from '../dist/deviceConfig.js';

/**
 * The settings table's view/apply logic, computed with the plugin's own config
 * rules (dist/deviceConfig.js) so the UI can never drift from what the
 * platform registers. Pure functions - server.js wires them to requests, and
 * they are importable for tests without starting the UI server.
 */

/** Component kinds with no hardware confirmation yet (per-model status lives in the README device table). */
const UNTESTED_KINDS = ['smoke', 'motion', 'thermostat'];

/**
 * Everything the settings table needs per device. Takes the UI's current
 * (possibly unsaved) config so edits resolve live. Switch channels carry a
 * configurable type; cover/dimmer channels have a fixed kind (no dropdown).
 */
const isMeterKind = (kind) => kind === 'meter' || kind === METER_TOTAL_KIND;
const platformConfigOf = (config) => (config && typeof config === 'object' ? config : {});
const listedDevices = (devices) => (Array.isArray(devices) ? devices : []).filter((device) => typeof device?.id === 'string');

/**
 * The device with the thermostat its config makes of its virtual components
 * as a last channel. devices.json never lists it, so the table follows the
 * config right away (the relay gets its own Hide box before the restart).
 */
const withVirtualThermostat = (device, entry) => {
  if (!Array.isArray(device.kinds) || virtualThermostatConfig(entry) === undefined) return device;
  return {
    ...device,
    channels: device.kinds.length + 1,
    kinds: [...device.kinds, 'thermostat'],
    indexes: [...device.kinds.map((_, position) => device.indexes?.[position] ?? position), VIRTUAL_THERMOSTAT_INDEX],
  };
};

/** The virtual thermostat's choices, for a device that has the components for one (or is configured for one). */
function virtualThermostatOptions(device, entry) {
  const components = (Array.isArray(device.virtualComponents) ? device.virtualComponents : []).filter((component) => typeof component?.ref === 'string');
  const of = (type) => components.filter((component) => component.type === type).map(({ ref, name }) => ({ ref, name: String(name ?? ref) }));
  const [booleans, numbers] = [of('boolean'), of('number')];
  if ((booleans.length === 0 || numbers.length < 2) && !entry?.virtualThermostat) return {};
  const { power = '', current = '', target = '', running = '', cooling = '' } = entry?.virtualThermostat ?? {};
  return { virtualThermostat: { chosen: { power, current, target, running, cooling }, booleans, numbers } };
}

export function deviceView({ config, devices } = {}) {
  const platformConfig = platformConfigOf(config);
  const rows = listedDevices(devices).map((listed) => {
    const entry = configForDevice(platformConfig, listed.id, listed.host);
    const device = withVirtualThermostat(listed, entry);
    const kinds = Array.isArray(device.kinds) ? device.kinds : null;
    // Sensor devices (every kind a sensor kind) are one row with a fixed
    // measurement cell: no channel rows, so no channel arrays.
    const sensor = kinds !== null && kinds.length > 0 && kinds.every(isSensorKind);
    const channelCount = !sensor && Number(device.channels) > 1 ? Number(device.channels) : 0;
    const kindOf = (channel) => kinds?.[channel] ?? 'switch';
    // Config `channel` numbers are component indices (add-on probes are 100+), not table positions.
    const indexOf = (channel) => (Array.isArray(device.indexes) ? device.indexes[channel] : undefined) ?? channel;
    const actuatorIndexes = (kinds ?? []).flatMap((kind, channel) => (isSplittableKind(kind) ? [indexOf(channel)] : []));
    // Meters are addressed by `meter`, everything else by `channel`.
    const configOf = (channel) => (isMeterKind(kindOf(channel)) ? meterConfig(entry, indexOf(channel), actuatorIndexes) : channelConfig(entry, indexOf(channel)));
    // Rows are labelled by what they are, never by table position, so a label
    // keeps its meaning when the row set changes (the first clamp moving onto
    // the relay, a hidden row). Same naming as the accessories' parts.
    const triphase = kinds?.includes(METER_TOTAL_KIND) ?? false;
    const labelOf = (channel) => {
      const kind = kindOf(channel);
      const index = indexOf(channel);
      if (isMeterKind(kind)) return triphase && index < METER_PHASES.length ? METER_PHASES[index].replace(/^./, (c) => c.toLowerCase()) : `meter ${index + 1}`;
      if (isSensorKind(kind)) return kinds.filter((k) => k === kind).length > 1 && index >= ADDON_INDEX_MIN ? `${kind} ${index - ADDON_INDEX_MIN + 1}` : kind;
      if (kind === 'button') return `button ${index + 1}`;
      if (kind === 'thermostat') return 'thermostat';
      return `ch ${index + 1}`;
    };
    const typeOf = (channel) => {
      const kind = kindOf(channel ?? 0);
      const index = channel === undefined ? undefined : indexOf(channel);
      if (kind === 'switch') return resolveAccessoryType(entry, device.id, index);
      // Meter channels: electrical sensor, or a virtual outlet showing the wattage on its tile.
      if (isMeterKind(kind)) return resolveMeterType(entry, index ?? indexOf(0), actuatorIndexes);
      return kind;
    };
    return {
      id: device.id,
      kind: kindOf(0),
      defaultType: defaultAccessoryType(device.id),
      type: typeOf(undefined),
      channelKinds: Array.from({ length: channelCount }, (_, i) => kindOf(i)),
      channelLabels: Array.from({ length: channelCount }, (_, i) => labelOf(i)),
      channelTypes: Array.from({ length: channelCount }, (_, i) => typeOf(i)),
      channelNames: Array.from({ length: channelCount }, (_, i) => configOf(i)?.name ?? ''),
      channelsHidden: Array.from({ length: channelCount }, (_, i) => channelHidden(configOf(i), kindOf(i) === METER_TOTAL_KIND)),
      name: entry?.name ?? '',
      hidden: deviceHidden(entry),
      split: splitChannelsEnabled(entry),
      sensor,
      // The virtual thermostat is always an accessory of its own.
      splittable: listed.kinds == null || (listed.kinds.every(isSplittableKind) && (channelCount === 0 || listed.kinds.length > 1)),
      sensorKinds: kinds?.filter(isSensorKind) ?? [],
      // Connected, but nothing to expose (a BLU gateway, or a model not mapped
      // yet): no name, type or hide control. A gateway's BLU devices are rows of their own.
      ...(kinds !== null && kinds.length === 0 ? { empty: true, bluDevices: listedDevices(devices).filter((other) => other.gateway === device.id).length } : {}),
      // Per-kind options, present only when the device has the kind (the
      // page renders a control for each present option).
      ...(kinds?.includes('vibration') ? { vibrationAsMotion: vibrationAsMotionEnabled(entry) } : {}),
      ...(kinds?.includes('gas') ? { gasAlarm: gasAlarmMode(entry) ?? 'off' } : {}),
      // EM devices: a relay next to clamps.
      ...(actuatorIndexes.length > 0 && kinds.some(isMeterKind) ? { clampOnRelay: clampOnRelayEnabled(entry) } : {}),
      ...virtualThermostatOptions(listed, entry),
    };
  });
  return { types: [...ACCESSORY_TYPES], meterTypes: [...METER_TYPES], gasAlarmModes: [...GAS_ALARM_MODES], untested: UNTESTED_KINDS, rows };
}

/**
 * Rebuilds the config's devices array from the settings table's selections.
 * The entry-shape policy (host auto-fill, explicit types, nested channels,
 * powerMetering carry-over) lives here with the rest of the config rules;
 * the browser page only harvests neutral DOM values.
 */
export function applyView({ config, devices, selections, forgotten } = {}) {
  const platformConfig = platformConfigOf(config);
  const list = listedDevices(devices);
  const chosen = new Map((Array.isArray(selections) ? selections : []).map((sel) => [sel.id, sel]));
  // Preserve entries for devices not in this listing.
  const listedIds = new Set(list.map((device) => device.id));
  const listedHosts = new Set(list.map((device) => device.host));
  // Forgotten devices are not listed any more, but their entries must go too.
  const forgottenList = (Array.isArray(forgotten) ? forgotten : []).filter((device) => typeof device?.id === 'string');
  const forgottenIds = new Set(forgottenList.map((device) => device.id));
  const forgottenHosts = new Set(forgottenList.map((device) => device.host).filter(Boolean));
  const rebuilt = deviceConfigs(platformConfig).filter((e) => {
    if (e.device && [...listedIds, ...forgottenIds].some((id) => sameDevice(e.device, id))) return false;
    if (!e.device && e.host && forgottenHosts.has(e.host)) return false;
    if (!e.device && e.host && listedHosts.has(e.host)) return false;
    return true;
  });

  for (const listed of list) {
    const prior = configForDevice(platformConfig, listed.id, listed.host);
    // The table was rendered from the prior config.
    const device = withVirtualThermostat(listed, prior);
    const sel = chosen.get(device.id);
    // Always record the current IP so the plugin keeps working if mDNS
    // discovery is disabled later; with mDNS on it is harmlessly redundant.
    const host = device.host || prior?.host;
    const entry = { device: device.id, ...(host && { host }) };
    if (sel?.name) entry.name = sel.name;
    // Write the type explicitly (even when it matches the default) so the
    // devices list in the schema form shows the effective value, not blank.
    // Multi-channel devices carry no parent type - each channel has its own.
    // 'meter' is a meter channel's default, not a config value.
    if (sel?.type && sel.type !== 'meter') entry.accessoryType = sel.type;
    // Power metering is configured in the schema form, not the table - carry it over.
    if (!powerMeteringEnabled(prior)) entry.powerMetering = false;
    // Sensor options come from the table where the row has the kind; a row
    // without the control (kinds not known yet) keeps the prior value.
    const vibration = sel?.vibrationAsMotion ?? vibrationAsMotionEnabled(prior);
    if (vibration === true) entry.vibrationAsMotion = true;
    const gas = gasAlarmMode(sel?.gasAlarm !== undefined ? sel : prior);
    if (gas !== undefined) entry.gasAlarm = gas;
    if (sel?.clampOnRelay ?? clampOnRelayEnabled(prior)) entry.clampOnRelay = true;
    const thermostat = Object.fromEntries(Object.entries(sel?.virtualThermostat ?? prior?.virtualThermostat ?? {}).filter(([, ref]) => typeof ref === 'string' && ref !== ''));
    if (Object.keys(thermostat).length > 0) entry.virtualThermostat = thermostat;
    if (sel?.hidden === true) entry.hidden = true;
    // Split is the default; only the grouped choice is a deviation worth recording.
    if (sel?.split === false) entry.splitChannels = false;
    // Cover/dimmer channels have no type dropdown, so their selections carry
    // no type; record a channel only when something is actually set.
    const kinds = Array.isArray(device.kinds) ? device.kinds : [];
    const indexOf = (position) => (Array.isArray(device.indexes) ? device.indexes[position] : undefined) ?? position;
    const channels = (Array.isArray(sel?.channels) ? sel.channels : [])
      .map(({ channel, name, type, hidden }) => {
        const channelEntry = isMeterKind(kinds[channel]) ? { meter: indexOf(channel) } : { channel: indexOf(channel) };
        if (name) channelEntry.name = name;
        if (type && type !== 'meter') channelEntry.accessoryType = type;
        // The triphase total channel is hidden by DEFAULT, so only the
        // opt-in (unchecking hide) is a deviation worth recording.
        if (kinds[channel] === METER_TOTAL_KIND) {
          if (hidden === false) channelEntry.hidden = false;
        } else if (hidden === true) {
          channelEntry.hidden = true;
        }
        return channelEntry;
      })
      .filter((channelEntry) => Object.keys(channelEntry).length > 1) // more than just the address = a recorded deviation
      .filter((channelEntry) => channelEntry.channel !== VIRTUAL_THERMOSTAT_INDEX || virtualThermostatConfig(entry) !== undefined);
    if (channels.length > 0) entry.channels = channels;
    // A device the plugin has not connected to yet (no kinds recorded) shows
    // no channel rows, so its hand-written channel settings must survive.
    else if (!Array.isArray(device.kinds) && Array.isArray(prior?.channels) && prior.channels.length > 0) entry.channels = prior.channels;
    rebuilt.push(entry);
  }
  return rebuilt;
}
