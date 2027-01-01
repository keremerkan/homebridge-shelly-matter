import type { MatterAccessory } from 'homebridge';

// Not re-exported from 'homebridge', so derive the part type from MatterAccessory.
type MatterAccessoryPart = NonNullable<MatterAccessory['parts']>[number];

import { ADDON_INDEX_MIN, type AccessoryType, channelConfig, channelHidden, clampOnRelayEnabled, type ComponentKind, configForDevice, GAS_ALARM_MODES, type GasAlarmMode, gasAlarmMode, isSensorKind, isSplittableKind, METER_PHASES, meterConfig, powerMeteringEnabled, resolveAccessoryType, resolveMeterType, type SensorKind, splitChannelsEnabled, vibrationAsMotionEnabled, virtualThermostatConfig } from './deviceConfig.js';
import type { ShellyMatterPlatform } from './platform.js';
import { type BluDevice, TRV_MAX_C, TRV_MIN_C } from './blu.js';
import { hueSatToRgb, MIREDS_MAX, MIREDS_MIN, miredsFromRgbw, miredsToRgb, miredsToRgbw, type Rgb, rgbToHueSat, rgbToRgbw, rgbToXy, rgbwToRgb, xyToRgb } from './color.js';
import { isCoverComponent, isLightComponent, isSwitchComponent, type ShellyComponent, type ShellyCoverComponent } from './shelly/shellyComponent.js';
import { shellyCommand } from './shelly/shellyFetch.js';
import type { ShellyDevice } from './shelly/shellyDevice.js';
import type { ShellyData, ShellyDataType } from './shelly/shellyTypes.js';
import { deepEqual, getErrorMessage, isValidNumber, isValidObject } from './shelly/utils/index.js';
import { SYSTEM_MODE_COOL, SYSTEM_MODE_HEAT, SYSTEM_MODE_OFF, VIRTUAL_THERMOSTAT_ID, VirtualThermostat } from './virtualThermostat.js';

/** A gas detector's part token names the alarm it is shown as ('smokealarm' | 'coalarm'), distinct from a real smoke sensor's 'smoke'. */
type GasToken = `${GasAlarmMode}alarm`;
const gasTokenOf = (mode: GasAlarmMode): GasToken => `${mode}alarm`;
/**
 * A part's identity token: the accessory type for switches, the chosen alarm
 * for gas detectors, the kind for everything else. Tokens are embedded in
 * part ids and identity seeds - never rename one.
 */
type PartToken = Exclude<ComponentKind, 'switch' | 'gas'> | AccessoryType | GasToken | 'meteroutlet' | 'virtualthermostat';

/** Part name suffix per sensor kind (identity-bearing: cached display names must keep matching). */
const SENSOR_PART_LABEL: Record<SensorKind, string> = { temperature: 'Temperature', humidity: 'Humidity', flood: 'Water Leak', contact: 'Contact', illuminance: 'Light', vibration: 'Vibration', motion: 'Motion', smoke: 'Smoke', gas: 'Gas' };

/** The triphase total channel (em:0 only exists on three-phase meters): hidden by default, the phases already sum to it. */
const isTriphaseTotal = (componentId: string): boolean => componentId === 'em:0';

// Matter electrical measurement attributes use milli-units: mV, mA, mW, mWh.
const milli = (value: number): number => Math.round(value * 1000);

// Energy updates are pushed to controllers unthrottled (CumulativeEnergyMeasured
// events), so Homebridge documents a 30-60s cadence. Shelly notifies more often.
const ENERGY_PUSH_MIN_INTERVAL_MS = 30_000;
/**
 * How long a momentary event (an impact on a Door/Window sensor) stays "on"
 * in Matter before the plugin clears it. Every new report restarts the hold;
 * impacts inside the window merge into one detection.
 */
const MOMENTARY_HOLD_MS = 10_000;

type ClusterState = Record<string, unknown>;

// Shelly covers report 100 = fully open; Matter lift percent100ths uses
// 0 = fully open, 10000 = fully closed.
const liftFromPosition = (pos: number): number => Math.round((100 - pos) * 100);
const positionFromLift = (lift: number): number => Math.round(100 - lift / 100);

// Matter WindowCovering MovementStatus: 0 stopped, 1 opening, 2 closing.
const OPERATIONAL_STOPPED = { global: 0, lift: 0 };
const OPENING = { status: { global: 1, lift: 1 }, end: 0 };
const CLOSING = { status: { global: 2, lift: 2 }, end: 10_000 };
/**
 * The cover states that mean movement (`end` = the lift it moves toward), per
 * generation: a Gen 1 roller is "open" / "close" WHILE it moves and "stop" at
 * rest; a Gen 2+ cover at rest is "open" / "closed" / "stopped".
 */
const COVER_MOVEMENT_GEN1: Record<string, typeof OPENING> = { open: OPENING, close: CLOSING };
const COVER_MOVEMENT_GEN2: Record<string, typeof OPENING> = { opening: OPENING, closing: CLOSING };
/** The lift a controller asked a cover to go to, until the cover rests: the device does not report every target. */
const commandedLift = new WeakMap<ShellyComponent, number>();

/**
 * A cover's whole Matter state, recomputed when its position or state changes.
 * Apple Home shows "Opening..." / "Closing..." for as long as the target
 * differs from the current position, and nothing but this moves the target
 * when the cover is moved by its wall switch or the Shelly app, or stops short
 * of the requested position (#30): at rest it targets where it is.
 * `changed` just updated with `value`, which `setValue` emits before storing.
 */
function coverFragment(component: ShellyComponent | undefined, changed: 'current_pos' | 'state', value: ShellyDataType): ClusterState {
  const valueOf = (property: string): ShellyDataType => (property === changed ? value : component?.hasProperty(property) ? component.getValue(property) : undefined);
  const movement = (component?.device.gen === 1 ? COVER_MOVEMENT_GEN1 : COVER_MOVEMENT_GEN2)[String(valueOf('state'))];
  if (component && !movement) commandedLift.delete(component);
  const operationalStatus = movement?.status ?? OPERATIONAL_STOPPED;
  const position = valueOf('current_pos');
  // Not calibrated: the position is missing or out of range.
  if (!isValidNumber(position, 0, 100)) return { operationalStatus };
  const lift = liftFromPosition(position);
  const target = movement ? (component && commandedLift.get(component)) ?? movement.end : lift;
  return { operationalStatus, currentPositionLiftPercent100ths: lift, targetPositionLiftPercent100ths: target };
}

/**
 * WindowCovering ConfigStatus for a position-aware lift: Homebridge composes
 * the cluster's Lift feature from the position attributes but adds
 * PositionAwareLift ONLY when `configStatus.liftPositionAware` is declared -
 * without it matter.js rejects the position attributes ("LF & PA_LF") and
 * the registration fails (#11).
 */
const LIFT_CONFIG_STATUS = { operational: true, onlineReserved: false, liftMovementReversed: false, liftPositionAware: true, tiltPositionAware: false, liftEncoderControlled: false, tiltEncoderControlled: false };

// Shelly brightness is 1-100; Matter LevelControl (Lighting) levels are 1-254.
// Rounded UP: Apple Home rounds a level DOWN to its percentage (level 5 = 1 %
// for a Shelly at 2 %, #24), and the nearest level is often just below it.
const levelFromBrightness = (brightness: number): number => Math.max(1, Math.ceil((brightness * 254) / 100));

/**
 * The RGB(W) mix last written for a color temperature, per light. The device
 * echoes it back as `rgb` (and `white`); mapping the echo to hue/saturation
 * would switch Home from the chosen white to a color, so it is skipped. The
 * channels match separately, so the echo is dropped whichever arrives first,
 * and the first event that differs (a change in the Shelly app) drops the record.
 */
const colorTempWrites = new WeakMap<ShellyComponent, { rgb: string; white: number }>();
/** Last known hue/saturation per light (device reports and commands): single-axis commands keep the other axis. */
const knownHueSat = new WeakMap<ShellyComponent, { hue: number; saturation: number }>();

/**
 * Brightness plus on in ONE request (the vendored Level only sets the
 * brightness, which leaves an off light off; Level then On would flash the
 * old brightness). Gen 1: `light/0?turn=on&brightness=`, Gen 2+: `<Light|RGB|RGBW>.Set`.
 */
function turnOnAtLevel(component: ShellyComponent, brightness: number): Promise<void> {
  const { device } = component;
  const [method, params] = device.gen === 1
    ? [`${component.id.slice(0, component.id.indexOf(':'))}/${component.index}`, { turn: 'on', brightness }]
    : [`${component.name === 'Light' ? 'Light' : component.name.toUpperCase()}.Set`, { id: component.index, on: true, brightness }];
  return shellyCommand(device, method, params);
}

/**
 * Gen 2+ RGB/RGBW color in one RGB.Set / RGBW.Set call (the vendored ColorRGB
 * cannot set the RGBW white channel). `white` given = a color temperature,
 * sent as its own mix; without it an RGBW color moves its white part to the
 * white channel.
 */
async function setLightColor(component: ShellyComponent, color: Rgb, colorTempWhite?: number): Promise<void> {
  const { rgb, white } = colorTempWhite !== undefined || component.name !== 'Rgbw' ? { rgb: color, white: colorTempWhite ?? 0 } : rgbToRgbw(color);
  if (colorTempWhite !== undefined) colorTempWrites.set(component, { rgb: JSON.stringify(rgb), white });
  else colorTempWrites.delete(component);
  const params = { id: component.index, rgb, ...(component.name === 'Rgbw' ? { white } : {}) };
  try {
    await shellyCommand(component.device, `${component.name.toUpperCase()}.Set`, params);
  } catch (error) {
    colorTempWrites.delete(component); // nothing was written
    throw error;
  }
}

/**
 * The device's color as Matter hue/saturation and x/y (colorMode 0 = hue/saturation;
 * enhancedColorMode goes with it, matter.js decides on it whether a command switches the mode).
 * `changed` is the property that just updated with `value` (the vendored `setValue`
 * emits before it stores); the other channel is read from the component.
 */
function colorFragment(component: ShellyComponent | undefined, changed: 'rgb' | 'white', value: ShellyDataType): ClusterState | undefined {
  const sent = component && colorTempWrites.get(component);
  if (sent) {
    if (changed === 'rgb' ? JSON.stringify(value) === sent.rgb : value === sent.white) return undefined;
    colorTempWrites.delete(component);
  }
  const rgbValue = changed === 'rgb' ? value : component?.getValue('rgb');
  const whiteValue = changed === 'white' ? value : component?.name === 'Rgbw' && component.hasProperty('white') ? component.getValue('white') : 0;
  if (!Array.isArray(rgbValue) || rgbValue.length !== 3 || !rgbValue.every((c) => isValidNumber(c, 0, 255))) return undefined;
  const white = isValidNumber(whiteValue, 0, 255) ? whiteValue : 0;
  // A restart forgets the color-temperature write: a full white plus a matching tint is that white, not a color.
  const mireds = component?.name === 'Rgbw' ? miredsFromRgbw(rgbValue as Rgb, white) : undefined;
  if (mireds !== undefined) return { colorMode: 2, enhancedColorMode: 2, colorTemperatureMireds: mireds };
  const rgb = rgbwToRgb(rgbValue as Rgb, white);
  const { hue: shown, saturation } = rgbToHueSat(rgb);
  // White has no hue: the last one stays, or a following saturation-only command would start from red.
  const hue = saturation === 0 ? ((component && knownHueSat.get(component)?.hue) ?? shown) : shown;
  if (component) knownHueSat.set(component, { hue, saturation });
  const { x, y } = rgbToXy(rgb);
  return { colorMode: 0, enhancedColorMode: 0, currentHue: hue, currentSaturation: saturation, currentX: x, currentY: y };
}
const brightnessFromLevel = (level: number): number => Math.max(1, Math.min(100, Math.round((level / 254) * 100)));

// matter.js epoch-s fields take UNIX seconds and validate them against the
// Matter epoch floor (2000-01-01 = 946684800); the wire conversion is its job.
const EPOCH_S_MINIMUM = 946_684_800;

/**
 * Cumulative + periodic energy of a Gen 2+ switch/cover/light/pm1, both
 * directions. `total` is the lifetime energy (Wh) and `by_minute` (mWh per
 * minute, [0] = most recent) goes with `minute_ts` - per-minute periodic
 * energy is exactly what Apple Home's per-device energy attribution wants, and
 * the PeriodicEnergy feature is enabled by these attributes being present at
 * registration.
 *
 * Shelly adds returned energy to `aenergy` as well as to `ret_aenergy`, so the
 * imported energy is the difference of the two.
 */
const energyFragment = (component?: ShellyComponent): ClusterState | undefined => {
  const counter = (property: string) => {
    const value = component?.hasProperty(property) ? component.getValue(property) : undefined;
    if (!isValidObject(value) || !isValidNumber((value as ShellyData).total, 0)) return undefined;
    const { total, by_minute, minute_ts } = value as ShellyData;
    const energy = (by_minute as unknown[] | undefined)?.[0];
    return { total: total as number, minute: isValidNumber(energy, 0) && isValidNumber(minute_ts, EPOCH_S_MINIMUM) ? { energy, start: minute_ts } : undefined };
  };
  const all = counter('aenergy');
  const returned = counter('ret_aenergy');
  const fragment: ClusterState = {};
  const add = (direction: 'Imported' | 'Exported', total: number, minute?: { energy: number; start: number }) => {
    fragment[`cumulativeEnergy${direction}`] = { energy: Math.max(0, milli(total)) };
    // by_minute is already in mWh - Matter's energy unit.
    if (minute) fragment[`periodicEnergy${direction}`] = { energy: Math.max(0, Math.round(minute.energy)), startTimestamp: minute.start, endTimestamp: minute.start + 60 };
  };
  if (all) {
    const returnedInMinute = returned?.minute && returned.minute.start === all.minute?.start ? returned.minute.energy : 0;
    add('Imported', all.total - (returned?.total ?? 0), all.minute && { ...all.minute, energy: all.minute.energy - returnedInMinute });
  }
  if (returned) add('Exported', returned.total, returned.minute);
  return all || returned ? fragment : undefined;
};

/**
 * The Shelly-property -> Matter-attribute map, used both to build the initial
 * cluster snapshot at registration and to forward live updates - one table so
 * the two can never disagree about what is metered and how it converts.
 * `convert` returns a fragment of the cluster's attributes (one property can
 * feed several attributes, e.g. `aenergy` -> cumulative + periodic energy).
 * `kinds` restricts a row to specific component kinds (unset = all kinds);
 * the same property name can map differently per kind (a switch's `state` is
 * a boolean, a cover's is a movement string).
 */
interface PropertyRow {
  property: string;
  cluster: string;
  /** The source component is passed so a row can pick unit math per component family (Gen 1 meter vs emeter). */
  convert: (value: ShellyDataType, component?: ShellyComponent) => ClusterState | undefined;
  /** The kinds this row applies to (unset = all); rows whose shape depends on the part token use `tokens` instead. */
  kinds?: ComponentKind[];
  tokens?: PartToken[];
  /** Only forwarded when the device's power metering is enabled. */
  metered?: boolean;
  throttled?: boolean;
  /** Converted once the whole report is stored, because `convert` reads sibling properties (updates are emitted before the component stores them). */
  settled?: boolean;
  /** A pulse, not a state: never part of a snapshot, and cleared back to the part's rest state MOMENTARY_HOLD_MS after it fires (the sensor sleeps right after reporting it, so no "0" follows). */
  momentary?: boolean;
}

/** The virtual thermostat's limits, the same for heating and cooling. */
const setpointLimits = (bound: 'Min' | 'Max', celsius: number): ClusterState =>
  Object.fromEntries(['Heat', 'Cool'].flatMap((mode) => [`abs${bound}`, bound.toLowerCase()].map((prefix) => [`${prefix}${mode}SetpointLimit`, Math.round(celsius * 100)])));

const smokeFragment = (v: ShellyDataType): ClusterState | undefined => (typeof v === 'boolean' ? { smokeState: v ? 2 : 0, expressedState: v ? 1 : 0 } : undefined);
// Gas detectors: Matter has no gas detector type, so the alarm is exposed as
// the user's choice of smoke or CO alarm (the part token). Shelly reports
// none/mild/heavy/test; Matter's AlarmState is Normal/Warning/Critical and
// ExpressedState names the alarm (1 smoke, 2 CO, 4 testing).
const GAS_LEVELS: Record<string, number> = { none: 0, test: 0, mild: 1, heavy: 2 };
const gasAlarmFragment = (mode: GasAlarmMode) => (v: ShellyDataType): ClusterState | undefined => {
  const level = typeof v === 'string' ? GAS_LEVELS[v] : undefined;
  if (level === undefined) return undefined; // "unknown": not the same as no gas
  return { [mode === 'co' ? 'coState' : 'smokeState']: level, expressedState: v === 'test' ? 4 : level ? (mode === 'co' ? 2 : 1) : 0, testInProgress: v === 'test' };
};

/**
 * On Gen 1 EM/3EM the sign of `pf` tells an inductive load from a capacitive
 * one, not the energy direction, and `pf` only refreshes about hourly (it is
 * not in the CoIoT reports): the sign sent follows the live power instead
 * (#31). `value` is the new value of `property`: updates are emitted before
 * the component stores them.
 */
const gen1PowerFactor = (meter: ShellyComponent | undefined, property: 'pf' | 'power', value: ShellyDataType): ClusterState | undefined => {
  if (!meter?.hasProperty('pf')) return undefined;
  const pf = property === 'pf' ? value : meter.getValue('pf');
  const power = property === 'power' ? value : meter.getValue('power');
  if (!isValidNumber(pf, -1, 1)) return undefined;
  const magnitude = Math.round(Math.abs(pf) * 10000);
  return { powerFactor: isValidNumber(power) && power < 0 ? -magnitude : magnitude };
};

const PROPERTY_MAP: PropertyRow[] = [
  { property: 'state', cluster: 'onOff', convert: (v) => (typeof v === 'boolean' ? { onOff: v } : undefined), kinds: ['switch', 'dimmer', 'color'] },
  { property: 'brightness', cluster: 'levelControl', convert: (v) => (isValidNumber(v, 0, 100) ? { currentLevel: levelFromBrightness(v) } : undefined), kinds: ['dimmer', 'color'] },
  // RGBW: the color shown is rgb + white, so either channel changing recomputes it.
  { property: 'rgb', cluster: 'colorControl', convert: (v, c) => colorFragment(c, 'rgb', v), kinds: ['color'] },
  { property: 'white', cluster: 'colorControl', convert: (v, c) => (c?.hasProperty('rgb') ? colorFragment(c, 'white', v) : undefined), kinds: ['color'] },
  { property: 'current_pos', cluster: 'windowCovering', convert: (v, c) => coverFragment(c, 'current_pos', v), kinds: ['cover'] },
  { property: 'state', cluster: 'windowCovering', convert: (v, c) => coverFragment(c, 'state', v), kinds: ['cover'] },
  // Negative while the load feeds power back (balcony solar, PM Mini on an inverter).
  { property: 'apower', cluster: 'electricalPowerMeasurement', convert: (v) => (isValidNumber(v) ? { activePower: milli(v) } : undefined), metered: true },
  { property: 'voltage', cluster: 'electricalPowerMeasurement', convert: (v) => (isValidNumber(v, 0) ? { voltage: milli(v) } : undefined), metered: true },
  { property: 'current', cluster: 'electricalPowerMeasurement', convert: (v) => (isValidNumber(v, 0) ? { activeCurrent: milli(v) } : undefined), metered: true },
  { property: 'aenergy', cluster: 'electricalEnergyMeasurement', convert: (_v, c) => energyFragment(c), metered: true, throttled: true, settled: true },
  { property: 'ret_aenergy', cluster: 'electricalEnergyMeasurement', convert: (_v, c) => energyFragment(c), metered: true, throttled: true, settled: true },
  // Sensor kinds. Matter measures temperature and humidity in 0.01 units;
  // BooleanState's stateValue is TRUE when a leak is detected.
  { property: 'tC', cluster: 'temperatureMeasurement', convert: (v) => (isValidNumber(v, -273, 350) ? { measuredValue: Math.round(v * 100) } : undefined), kinds: ['temperature'] },
  { property: 'value', cluster: 'relativeHumidityMeasurement', convert: (v) => (isValidNumber(v, 0, 100) ? { measuredValue: Math.round(v * 100) } : undefined), kinds: ['humidity'] },
  // Gen 2+ humidity components (H&T Gen3, add-on probes) report `rh`.
  { property: 'rh', cluster: 'relativeHumidityMeasurement', convert: (v) => (isValidNumber(v, 0, 100) ? { measuredValue: Math.round(v * 100) } : undefined), kinds: ['humidity'] },
  { property: 'flood', cluster: 'booleanState', convert: (v) => (typeof v === 'boolean' ? { stateValue: v } : undefined), kinds: ['flood'] },
  // Gen 2+ Flood components report leak state as alarm (Gen 1 uses flood).
  { property: 'alarm', cluster: 'booleanState', convert: (v) => (typeof v === 'boolean' ? { stateValue: v } : undefined), kinds: ['flood'] },
  // Door/Window: the protocol layer keeps the magnet state on the 'sensor'
  // component as contact_open; Matter's ContactSensor is true when CLOSED.
  { property: 'contact_open', cluster: 'booleanState', convert: (v) => (typeof v === 'boolean' ? { stateValue: !v } : undefined), kinds: ['contact'] },
  // Matter encodes illuminance as 10000 * log10(lux) + 1 (0 = too dark to measure).
  { property: 'value', cluster: 'illuminanceMeasurement', convert: (v) => (isValidNumber(v, 0) ? { measuredValue: v <= 0 ? 0 : Math.min(0xfffe, Math.round(10000 * Math.log10(v) + 1)) } : undefined), kinds: ['illuminance'] },
  // Matter has no vibration sensor: an impact is exposed as an occupancy (motion)
  // sensor, which controllers can alert and automate on (#10). Gen 1 reports it
  // as a boolean (HTTP status) or 0/1 (CoIoT).
  { property: 'vibration', cluster: 'occupancySensing', convert: (v) => (typeof v === 'boolean' || typeof v === 'number' ? { occupancy: { occupied: v === true || v === 1 } } : undefined), kinds: ['vibration'], momentary: true },
  // BLU Motion reports motion and its own clear (no hold needed).
  { property: 'motion', cluster: 'occupancySensing', convert: (v) => (typeof v === 'boolean' || typeof v === 'number' ? { occupancy: { occupied: v === true || v === 1 } } : undefined), kinds: ['motion'] },
  // BLU TRV (°C; Matter 0.01 °C). It has no off: its frost-protection minimum is shown as Off (see handlersFor).
  { property: 'current_C', cluster: 'thermostat', convert: (v) => (isValidNumber(v, -50, 100) ? { localTemperature: Math.round(v * 100) } : undefined), kinds: ['thermostat'] },
  { property: 'target_C', cluster: 'thermostat', convert: (v) => (isValidNumber(v, TRV_MIN_C, TRV_MAX_C) ? { occupiedHeatingSetpoint: Math.round(v * 100), systemMode: v <= TRV_MIN_C ? SYSTEM_MODE_OFF : SYSTEM_MODE_HEAT } : undefined), tokens: ['thermostat'] },
  // Virtual thermostat: one target for heating and cooling, limits from its component, mode, and whether it runs.
  { property: 'min_C', cluster: 'thermostat', convert: (v) => (isValidNumber(v) ? setpointLimits('Min', v) : undefined), tokens: ['virtualthermostat'] },
  { property: 'max_C', cluster: 'thermostat', convert: (v) => (isValidNumber(v) ? setpointLimits('Max', v) : undefined), tokens: ['virtualthermostat'] },
  { property: 'target_C', cluster: 'thermostat', convert: (v, c) => (isValidNumber(v, Number(c?.getValue('min_C')), Number(c?.getValue('max_C'))) ? { occupiedHeatingSetpoint: Math.round(v * 100), occupiedCoolingSetpoint: Math.round(v * 100) } : undefined), tokens: ['virtualthermostat'] },
  { property: 'mode', cluster: 'thermostat', convert: (v) => (typeof v === 'number' ? { systemMode: v } : undefined), tokens: ['virtualthermostat'] },
  { property: 'running', cluster: 'thermostat', convert: (v) => (isValidObject(v) ? { thermostatRunningState: v } : undefined), tokens: ['virtualthermostat'] },
  // Smoke sensors: Gen 2+ report smoke:N.alarm, Gen 1 a bare smoke flag. Matter AlarmState Critical (2) while alarming.
  { property: 'alarm', cluster: 'smokeCoAlarm', convert: smokeFragment, kinds: ['smoke'] },
  { property: 'smoke', cluster: 'smokeCoAlarm', convert: smokeFragment, kinds: ['smoke'] },
  ...GAS_ALARM_MODES.map((mode): PropertyRow => ({ property: 'alarm_state', cluster: 'smokeCoAlarm', convert: gasAlarmFragment(mode), tokens: [gasTokenOf(mode)] })),
  { property: 'sensor_state', cluster: 'smokeCoAlarm', convert: (v) => (typeof v === 'string' ? { hardwareFaultAlert: v === 'fault' } : undefined), kinds: ['gas'] },
  // Meter (PowerMeter) components: em1/em/pm1 report plain W/V/A/Wh; the
  // vendored layer folds the em1data/emdata energy counters into the same
  // component. powerFactor is hundredths of a percent, frequency is mHz.
  { property: 'act_power', cluster: 'electricalPowerMeasurement', convert: (v) => (isValidNumber(v) ? { activePower: milli(v) } : undefined), kinds: ['meter'], metered: true },
  { property: 'aprt_power', cluster: 'electricalPowerMeasurement', convert: (v) => (isValidNumber(v, 0) ? { apparentPower: milli(v) } : undefined), kinds: ['meter'], metered: true },
  { property: 'freq', cluster: 'electricalPowerMeasurement', convert: (v) => (isValidNumber(v, 0) ? { frequency: milli(v) } : undefined), kinds: ['meter'], metered: true },
  { property: 'pf', cluster: 'electricalPowerMeasurement', convert: (v, c) => (c?.id.startsWith('emeter:') ? gen1PowerFactor(c, 'pf', v) : isValidNumber(v, -1, 1) ? { powerFactor: Math.round(v * 10000) } : undefined), kinds: ['meter'], metered: true },
  { property: 'total_act_energy', cluster: 'electricalEnergyMeasurement', convert: (v) => (isValidNumber(v, 0) ? { cumulativeEnergyImported: { energy: milli(v) } } : undefined), kinds: ['meter'], metered: true, throttled: true },
  { property: 'total_act_ret_energy', cluster: 'electricalEnergyMeasurement', convert: (v) => (isValidNumber(v, 0) ? { cumulativeEnergyExported: { energy: milli(v) } } : undefined), kinds: ['meter'], metered: true, throttled: true },
  // Gen 1 meters: relay/dimmer/plug `meters` (meter:N) report energy in
  // WATT-MINUTES, EM/3EM `emeters` (emeter:N) in Wh - both under `total`.
  // (Gen 1 relay/dimmer totals also reset when the device reboots - device
  // behavior, not ours.)
  { property: 'power', cluster: 'electricalPowerMeasurement', convert: (v, c) => (isValidNumber(v) ? { activePower: milli(v), ...gen1PowerFactor(c, 'power', v) } : undefined), kinds: ['meter'], metered: true },
  { property: 'total', cluster: 'electricalEnergyMeasurement', convert: (v, c) => (isValidNumber(v, 0) ? { cumulativeEnergyImported: { energy: c?.id.startsWith('emeter:') ? milli(v) : Math.round((v * 1000) / 60) } } : undefined), kinds: ['meter'], metered: true, throttled: true },
  { property: 'total_returned', cluster: 'electricalEnergyMeasurement', convert: (v) => (isValidNumber(v, 0) ? { cumulativeEnergyExported: { energy: milli(v) } } : undefined), kinds: ['meter'], metered: true, throttled: true },
];

/**
 * Part ids must avoid ':' and embed the identity token: a type change then
 * rotates the endpoint identity (id, uniqueId, endpoint number), so
 * controllers see a clean remove+add instead of a half-updated device -
 * Apple Home leaves accessories in an uneditable state when a device
 * reappears with the same uniqueId but a different device type.
 */
const partIdFor = (componentId: string, token: PartToken): string => `${componentId.replace(':', '-')}-${token}`;

const BATTERY_CRITICAL_PCT = 10;
const BATTERY_WARNING_PCT = 20;

/** batPercentRemaining is in half-percent units; batChargeLevel 0=Ok 1=Warning 2=Critical. */
const powerSourceFragment = (level: ShellyDataType): ClusterState | undefined =>
  isValidNumber(level, 0, 100)
    ? { batPercentRemaining: Math.round(level * 2), batChargeLevel: level <= BATTERY_CRITICAL_PCT ? 2 : level <= BATTERY_WARNING_PCT ? 1 : 0 }
    : undefined;

/** Full PowerSource (Battery) state for the parts of a battery device. */
const powerSourceClusterFor = (level: ShellyDataType): ClusterState => ({
  status: 1, // Active
  order: 0,
  description: 'Battery',
  batReplaceability: 1, // UserReplaceable
  batReplacementNeeded: false,
  ...(powerSourceFragment(level) ?? { batChargeLevel: 0 }),
});

/**
 * Where a device reports its battery: Gen 1 and BLU as `battery.level`, Gen 2+
 * as `devicepower:0.battery.percent` (null on external power).
 */
type BatterySource = { component: ShellyComponent; property: string; level: (value: ShellyDataType) => ShellyDataType };
const batterySourceOf = (device: ShellyDevice | BluDevice): BatterySource | undefined => {
  const battery = device.getComponent('battery');
  if (battery) return { component: battery, property: 'level', level: (value) => value };
  const power = device.getComponent('devicepower:0');
  if (power?.hasProperty('battery')) return { component: power, property: 'battery', level: (value) => (isValidObject(value) ? (value as ShellyData).percent : undefined) };
  return undefined;
};
const batteryLevel = (source: BatterySource): ShellyDataType => source.level(source.component.getValue(source.property));

/** Applies a component's current property values (per its kind's map) onto a cluster snapshot. */
function applySnapshot(clusters: Record<string, ClusterState>, component: ShellyComponent, token: PartToken, metering: boolean): Record<string, ClusterState> {
  for (const entry of PROPERTY_MAPS[token].values()) {
    if ((entry.metered && !metering) || entry.momentary || !component.hasProperty(entry.property)) continue;
    const fragment = entry.convert(component.getValue(entry.property), component);
    if (fragment === undefined) continue;
    Object.assign((clusters[entry.cluster] ??= {}), fragment);
  }
  return clusters;
}

/** Initial electrical cluster state contributed by a merged meter component. */
const meterClustersFor = (meter: ShellyComponent, metering: boolean): Record<string, ClusterState> => applySnapshot({}, meter, 'meter', metering);

/**
 * Meter part label: triphase 'em:' components are the total (index 0) and
 * phases A/B/C (1-3); every other meter family is numbered per channel.
 */
const meterPartLabel = (componentId: string, index: number): string =>
  (componentId.startsWith('em:') && index >= 0 && index < METER_PHASES.length ? METER_PHASES[index] : `Meter ${index + 1}`);

/** The parent-level clusters of an accessory (the MatterAccessory type does not declare them). */
const accessoryClusters = (accessory: MatterAccessory): Record<string, ClusterState> => (accessory as { clusters?: Record<string, ClusterState> }).clusters ?? {};
/** The parent-level powerSource state of an accessory (shells registered before the battery moved to the parts). */
const accessoryPowerSource = (accessory: MatterAccessory): ClusterState | undefined => accessoryClusters(accessory).powerSource;
/** The battery state an accessory carries, wherever it is registered. */
const batteryOf = (accessory: MatterAccessory): ClusterState | undefined =>
  accessoryPowerSource(accessory) ?? accessory.parts?.find((part) => part.clusters.powerSource !== undefined)?.clusters.powerSource as ClusterState | undefined;
/**
 * Where an accessory's battery is registered: every part (the parent of a
 * shell kept at its old structure while its rotation is pending).
 */
const batteryTargets = (accessory: MatterAccessory): (string | undefined)[] => [
  ...(accessoryPowerSource(accessory) ? [undefined] : []),
  ...(accessory.parts ?? []).filter((part) => part.clusters.powerSource !== undefined).map((part) => part.id),
];
const pushBattery = (platform: ShellyMatterPlatform, accessory: MatterAccessory, level: ShellyDataType): void => {
  const fragment = powerSourceFragment(level);
  if (fragment) for (const partId of batteryTargets(accessory)) void platform.matter.updateAccessoryState(accessory.UUID, 'powerSource', fragment, partId);
};
/** The UUIDs of a list of accessories. */
export const uuidsOf = (accessories: MatterAccessory[]): Set<string> => new Set(accessories.map((accessory) => accessory.UUID));

interface MappedComponent {
  component: ShellyComponent;
  kind: ComponentKind;
  /** A same-index PowerMeter component whose measurements merge onto this actuator's endpoint. */
  meter?: ShellyComponent;
  /** Triphase total channel (em:0): hidden by default, since the phases already sum to it. */
  total?: boolean;
}

/**
 * Sensor kind by the protocol layer's component NAME (live path). The layer
 * always names a sensor component by its lowercased id, so the cache path's
 * id-prefix table (KIND_BY_COMPONENT_PREFIX) is derived from this one.
 */
const SENSOR_KIND_BY_NAME: Record<string, SensorKind> = { Temperature: 'temperature', Humidity: 'humidity', Flood: 'flood', Sensor: 'contact', Lux: 'illuminance', Vibration: 'vibration', BluMotion: 'motion', Smoke: 'smoke', Gas: 'gas' };

/** The components this plugin can expose, in device order (`clampOnRelay`: the device entry's option). */
export function mappedComponents(device: ShellyDevice, clampOnRelay = false): MappedComponent[] {
  const mapped: MappedComponent[] = [];
  for (const [, component] of device) {
    // Gen 1 dual-mode devices (2.5, Shelly 2) expose BOTH relay and roller
    // components regardless of the configured mode - the vendored layer adds
    // them unconditionally. Map only the active profile's side: the inactive
    // one is a phantom that in Apple Home even collides with the real
    // accessory's name and serial (record fights, rooms shuffle).
    if (isSwitchComponent(component)) {
      if (device.profile !== 'cover') mapped.push({ component, kind: 'switch' });
    } else if (isCoverComponent(component)) {
      if (device.profile !== 'switch') mapped.push({ component, kind: 'cover' });
    }
    // Light components without brightness, Cct channels and Gen 1 color
    // modes are not mapped yet - see the README support matrix.
    else if (isLightComponent(component) && component.name === 'Light' && component.hasProperty('brightness')) mapped.push({ component, kind: 'dimmer' });
    // Gen 2+ color lights (Plus RGBW PM in RGB/RGBW mode, Pro RGBWW PM's RGB channel).
    else if ((component.name === 'Rgb' || component.name === 'Rgbw') && component.hasProperty('rgb')) mapped.push({ component, kind: 'color' });
    // BLU TRV (see blu.ts).
    else if (component.name === 'BluTrv') mapped.push({ component, kind: 'thermostat' });
  }
  // PowerMeter components (em1/em/pm1, with the emdata counters folded in by
  // the protocol layer). A Gen 1 relay/roller/dimmer meter (meter:N)
  // measures its same-index actuator and merges its measurements onto that
  // endpoint. An EM clamp measures whatever it is clamped around (the relay
  // on EM devices is an independent contactor output), so it is a channel of
  // its own unless the entry's `clampOnRelay` puts the first one on the relay.
  for (const [, component] of device) {
    if (component.name !== 'PowerMeter') continue;
    // Gen 1 relays without metering still report a dummy meter (Shelly 1:
    // {power: 0, is_valid: true}); real Gen 1 meters carry a 'total' counter.
    if (component.id.startsWith('meter:') && !component.hasProperty('total')) continue;
    const actuator = component.id.startsWith('meter:') || clampOnRelay ? mapped.find((m) => isSplittableKind(m.kind) && m.component.index === component.index && !m.meter) : undefined;
    if (actuator) actuator.meter = component;
    else mapped.push({ component, kind: 'meter', ...(isTriphaseTotal(component.id) ? { total: true } : {}) });
  }
  // Environment sensors map only on sensor PRODUCTS (H&T, Flood, ...).
  // Relays and meters expose their INTERNAL device temperature under the
  // same component names - mapping those would sprout unwanted sensor
  // parts (and rotate identities). A device with meters is never empty here.
  if (mapped.length === 0) {
    for (const [, component] of device) {
      const kind = SENSOR_KIND_BY_NAME[component.name];
      // The Door/Window magnet lives on the generic 'Sensor' component; other devices' 'Sensor' components carry nothing we map.
      if (kind !== undefined && (kind !== 'contact' || component.hasProperty('contact_open'))) mapped.push({ component, kind });
    }
  } else {
    // Shelly Plus Add-on probes (components 100+) ride along on relays and
    // meters as extra sensor parts; the internal device temperature never
    // lives in that range.
    for (const [, component] of device) {
      const kind = SENSOR_KIND_BY_NAME[component.name];
      if ((kind === 'temperature' || kind === 'humidity') && component.index >= ADDON_INDEX_MIN) mapped.push({ component, kind });
    }
  }
  // Buttons map only on input PRODUCTS (i3, i4, Button1): any output's inputs
  // drive that output - including outputs not mapped yet (RGB/RGBW lights).
  if (![...device].some(([, component]) => isSwitchComponent(component) || isCoverComponent(component) || isLightComponent(component))) {
    for (const [, component] of device) if (isButtonInput(component)) mapped.push({ component, kind: 'button' });
  }
  // Last: it is configured on top of whatever the device is.
  const virtual = device.getComponent(VIRTUAL_THERMOSTAT_ID);
  if (virtual) mapped.push({ component: virtual, kind: 'thermostat' });
  return mapped;
}

/**
 * An input that works as a push button: Gen 1 momentary inputs (the Button1
 * has no mode at all) and enabled Gen 2+ inputs of type 'button'. Toggle-mode
 * inputs report a state rather than presses and are not mapped, nor are
 * add-on inputs (100+).
 */
function isButtonInput(component: ShellyComponent): boolean {
  if (component.name !== 'Input' || component.index >= ADDON_INDEX_MIN) return false;
  if (component.hasProperty('type')) return component.getValue('type') === 'button' && !(component.hasProperty('enable') && component.getValue('enable') === false);
  if (!component.hasProperty('event_cnt')) return false;
  const mode = component.hasProperty('btn_type') ? component.getValue('btn_type') : undefined;
  return mode === undefined || (typeof mode === 'string' && mode.startsWith('momentary'));
}

function meteringEnabled(platform: ShellyMatterPlatform, device: ShellyDevice): boolean {
  return powerMeteringEnabled(configForDevice(platform.config, device.id, platform.configHost(device)));
}

/**
 * THE per-token part table: the kind a token belongs to, its Matter device
 * type, and its clusters at rest. The FIRST cluster is the primary one - it
 * must always exist (it is the registration-verify probe and carries the
 * mandatory attributes); the rest state doubles as the value a momentary
 * event is cleared back to. Every token-dependent shape (a gas detector shown
 * as smoke vs CO alarm) is just another row here.
 */
interface PartShape {
  kind: ComponentKind;
  deviceType: keyof ShellyMatterPlatform['matter']['deviceTypes'];
  clusters: Record<string, ClusterState>;
}
const ON_OFF_AT_REST: ClusterState = { onOff: false };
const smokeCoAtRest = (state: 'smokeState' | 'coState'): ClusterState => ({ [state]: 0, expressedState: 0, testInProgress: false });
/** Heating only (Homebridge picks the Heating feature from occupiedHeatingSetpoint). */
const thermostatAtRest = (minC: number, maxC: number): ClusterState => ({
  localTemperature: null,
  occupiedHeatingSetpoint: 2000,
  systemMode: SYSTEM_MODE_HEAT,
  controlSequenceOfOperation: 2, // HeatingOnly
  absMinHeatSetpointLimit: minC * 100,
  absMaxHeatSetpointLimit: maxC * 100,
  minHeatSetpointLimit: minC * 100,
  maxHeatSetpointLimit: maxC * 100,
});
const PART_SHAPES: Record<PartToken, PartShape> = {
  light: { kind: 'switch', deviceType: 'OnOffLight', clusters: { onOff: ON_OFF_AT_REST } },
  outlet: { kind: 'switch', deviceType: 'OnOffOutlet', clusters: { onOff: ON_OFF_AT_REST } },
  switch: { kind: 'switch', deviceType: 'OnOffSwitch', clusters: { onOff: ON_OFF_AT_REST } },
  cover: {
    kind: 'cover',
    deviceType: 'WindowCovering',
    clusters: { windowCovering: { configStatus: LIFT_CONFIG_STATUS, currentPositionLiftPercent100ths: 0, targetPositionLiftPercent100ths: 0, operationalStatus: OPERATIONAL_STOPPED } },
  },
  dimmer: { kind: 'dimmer', deviceType: 'DimmableLight', clusters: { onOff: ON_OFF_AT_REST, levelControl: { currentLevel: 254 } } },
  color: {
    kind: 'color',
    deviceType: 'ExtendedColorLight',
    clusters: {
      onOff: ON_OFF_AT_REST,
      levelControl: { currentLevel: 254 },
      // colorMode 0 = hue/saturation; the color temperature range is what the RGB(W) mix can approximate
      // (coupleColorTempToLevelMinMireds is mandatory with the ColorTemperature feature).
      colorControl: { colorMode: 0, currentHue: 0, currentSaturation: 0, currentX: 20493, currentY: 21561, colorTemperatureMireds: 250, colorTempPhysicalMinMireds: MIREDS_MIN, colorTempPhysicalMaxMireds: MIREDS_MAX, coupleColorTempToLevelMinMireds: MIREDS_MIN },
    },
  },
  temperature: { kind: 'temperature', deviceType: 'TemperatureSensor', clusters: { temperatureMeasurement: { measuredValue: null } } },
  humidity: { kind: 'humidity', deviceType: 'HumiditySensor', clusters: { relativeHumidityMeasurement: { measuredValue: null } } },
  flood: { kind: 'flood', deviceType: 'LeakSensor', clusters: { booleanState: { stateValue: false } } },
  contact: { kind: 'contact', deviceType: 'ContactSensor', clusters: { booleanState: { stateValue: true } } },
  illuminance: { kind: 'illuminance', deviceType: 'LightSensor', clusters: { illuminanceMeasurement: { measuredValue: null } } },
  vibration: { kind: 'vibration', deviceType: 'MotionSensor', clusters: { occupancySensing: { occupancy: { occupied: false } } } },
  motion: { kind: 'motion', deviceType: 'MotionSensor', clusters: { occupancySensing: { occupancy: { occupied: false } } } },
  thermostat: { kind: 'thermostat', deviceType: 'Thermostat', clusters: { thermostat: thermostatAtRest(TRV_MIN_C, TRV_MAX_C) } },
  // Made of virtual components (#32), see virtualThermostat.ts.
  // Always registered for heating AND cooling (Homebridge then adds AutoMode), so
  // that a script can gain cooling without its thermostat being re-created; what
  // it can really do is controlSequenceOfOperation, see composeAccessories. One
  // target serves both setpoints, hence no dead band.
  virtualthermostat: {
    kind: 'thermostat',
    deviceType: 'Thermostat',
    clusters: {
      thermostat: { ...thermostatAtRest(5, 30), ...setpointLimits('Min', 5), ...setpointLimits('Max', 30), occupiedCoolingSetpoint: 2000, minSetpointDeadBand: 0, systemMode: SYSTEM_MODE_OFF, thermostatRunningState: { heat: false, cool: false } },
    },
  },
  smoke: { kind: 'smoke', deviceType: 'SmokeSensor', clusters: { smokeCoAlarm: smokeCoAtRest('smokeState') } },
  smokealarm: { kind: 'gas', deviceType: 'SmokeSensor', clusters: { smokeCoAlarm: smokeCoAtRest('smokeState') } },
  coalarm: { kind: 'gas', deviceType: 'SmokeSensor', clusters: { smokeCoAlarm: smokeCoAtRest('coState') } },
  meter: { kind: 'meter', deviceType: 'ElectricalSensor', clusters: { electricalPowerMeasurement: { activePower: 0 } } },
  // A push button: stateless, presses arrive as Matter switch events (see attachButton).
  button: { kind: 'button', deviceType: 'GenericSwitch', clusters: { switch: { numberOfPositions: 2, currentPosition: 0, multiPressMax: 2 } } },
  // A meter channel shown as a virtual plug (#13): Apple Home shows live
  // wattage only on outlet tiles. Its switch has nothing to switch and is
  // kept "on" (see handlersFor).
  meteroutlet: { kind: 'meter', deviceType: 'OnOffOutlet', clusters: { onOff: { onOff: true }, electricalPowerMeasurement: { activePower: 0 } } },
};
const PART_TOKENS = Object.keys(PART_SHAPES) as PartToken[];
/** The component kind a part identity token belongs to (unknown tokens from foreign caches read as switches). */
const kindOfToken = (token: PartToken): ComponentKind => PART_SHAPES[token]?.kind ?? 'switch';
const matterDeviceTypeFor = (platform: ShellyMatterPlatform, token: PartToken) => platform.matter.deviceTypes[PART_SHAPES[token].deviceType];
/** A fresh copy of a token's clusters at rest (the table's objects are shared and must not be mutated). */
const clustersAtRest = (token: PartToken): Record<string, ClusterState> =>
  Object.fromEntries(Object.entries(PART_SHAPES[token].clusters).map(([cluster, attributes]) => [cluster, structuredClone(attributes)]));

/** Per-token property lookup, so a part only ever sees its own rows. */
const PROPERTY_MAPS = Object.fromEntries(PART_TOKENS.map((token) => [token, new Map<string, PropertyRow>()])) as Record<PartToken, Map<string, PropertyRow>>;
for (const row of PROPERTY_MAP) {
  const tokens = row.tokens ?? PART_TOKENS.filter((token) => !row.kinds || row.kinds.includes(PART_SHAPES[token].kind));
  for (const token of tokens) PROPERTY_MAPS[token].set(row.property, row);
}

function clustersFor(component: ShellyComponent, token: PartToken, metering: boolean): Record<string, ClusterState> {
  // Seed the clusters at rest and let the map's own rows overwrite when the device reports.
  const clusters = clustersAtRest(token);
  applySnapshot(clusters, component, token, metering);
  return clusters;
}

/**
 * Handlers resolve the component at invocation time so they also work on
 * accessories re-registered from the cache before the device has connected.
 */
function handlersFor(platform: ShellyMatterPlatform, uuid: string, deviceId: string, componentId: string, partId: string, token: PartToken) {
  const kind = kindOfToken(token);
  if (token === 'meteroutlet') {
    // Nothing to switch: whatever a controller sends, the plug stays on.
    const keepOn = (): void => void platform.matter.updateAccessoryState(uuid, 'onOff', { onOff: true }, partId);
    return { onOff: { on: keepOn, off: keepOn } };
  }
  // Sensors, meters and buttons accept no commands: no handlers.
  if (isSensorKind(kind) || kind === 'meter' || kind === 'button') return undefined;
  /**
   * The live component, or the command FAILS: a command for a device that is
   * not connected must not look done in Home (#22). Homebridge runs the
   * handler before it updates Matter state, so a throw leaves the state as it
   * was and reports the failure; the device is shown unreachable right away.
   * Called synchronously at the start of each handler, never in a deferred
   * callback (a throw there would be uncaught).
   */
  const lookup = (action: string): ShellyComponent | undefined => {
    const component = platform.shellyComponent(deviceId, componentId);
    if (component && !platform.isOtherDevice(deviceId)) return component;
    platform.log.warn(`Shelly ${deviceId} is not connected - cannot ${action} ${componentId}.`);
    platform.markUnreachable(deviceId);
    return undefined;
  };
  /** For a command: also checks right away that the device is there (platform.commandSent). */
  const resolve = (action: string): ShellyComponent => {
    const component = lookup(action);
    if (!component) throw new Error(`Shelly ${deviceId} is not connected`);
    platform.commandSent(deviceId);
    return component;
  };
  /**
   * For a change Matter has already accepted (thermostats, colors), where a
   * throw no longer refuses it: when the device did not take it, Home gets the
   * real state back.
   */
  const orRestore = (action: string, command: Promise<void>): void => {
    platform.commandSent(deviceId);
    command.catch((error: unknown) => platform.commandFailed(deviceId, action, error));
  };

  if (token === 'virtualthermostat') {
    // Like the TRV below: these run on every change and after the write was
    // accepted, so only a value the device does not have yet is sent.
    const thermostat = () => {
      const component = lookup('set the virtual thermostat of');
      return component instanceof VirtualThermostat ? component : undefined;
    };
    const setTarget = (celsius: number) => {
      const component = thermostat();
      const current = component?.getValue('target_C');
      if (!component || (isValidNumber(current) && Math.abs(current - celsius) < 0.05)) return;
      orRestore('set the temperature', component.setTarget(celsius));
    };
    return {
      thermostat: {
        occupiedHeatingSetpointChange: ((request: { occupiedHeatingSetpoint: number }) => setTarget(request.occupiedHeatingSetpoint / 100)) as never,
        occupiedCoolingSetpointChange: ((request: { occupiedCoolingSetpoint: number }) => setTarget(request.occupiedCoolingSetpoint / 100)) as never,
        systemModeChange: (({ systemMode }: { systemMode: number }) => {
          const component = thermostat();
          const current = component?.getValue('mode');
          if (!component || systemMode === current) return;
          if (component.hasMode(systemMode)) orRestore('set the mode', component.setMode(systemMode));
          // A mode it does not have (Auto; Cool without a cooling component): back to the real one, once the write is through.
          else if (typeof current === 'number') setImmediate(() => void platform.matter.updateAccessoryState(uuid, 'thermostat', { systemMode: current }, partId));
        }) as never,
      },
    };
  }
  if (kind === 'thermostat') {
    // Homebridge runs these on EVERY change, including the device's own
    // reports pushed by the plugin - so only a value the TRV does not have yet
    // is sent. The TRV has no off: Off sets its frost-protection minimum and
    // Heat restores the setpoint it had.
    // Thermostat handlers run in a matter.js reactor AFTER the attribute write
    // was accepted: a throw cannot reject it (only logs an unhandled reactor
    // error), so a missing device is just shown unreachable.
    const trv = () => {
      const component = lookup('set the temperature of');
      return component?.name === 'BluTrv' ? component : undefined;
    };
    const targetOf = (component: ShellyComponent): number | undefined => {
      const value = component.getValue('target_C');
      return isValidNumber(value) ? value : undefined;
    };
    let heatTarget = 21;
    return {
      thermostat: {
        occupiedHeatingSetpointChange: ((request: { occupiedHeatingSetpoint: number }) => {
          const component = trv();
          const celsius = request.occupiedHeatingSetpoint / 100;
          const current = component && targetOf(component);
          if (component && (current === undefined || Math.abs(current - celsius) >= 0.05)) {
            orRestore('set the temperature', (component.device as unknown as BluDevice).setTrvTarget(celsius));
          }
        }) as never,
        systemModeChange: ((request: { systemMode: number }) => {
          const component = trv();
          const current = component && targetOf(component);
          if (!component || current === undefined) return;
          const blu = component.device as unknown as BluDevice;
          if (request.systemMode === SYSTEM_MODE_OFF && current > TRV_MIN_C) {
            heatTarget = current;
            orRestore('switch off', blu.setTrvTarget(TRV_MIN_C));
          } else if (request.systemMode === SYSTEM_MODE_HEAT && current <= TRV_MIN_C) {
            orRestore('switch on', blu.setTrvTarget(heatTarget));
          }
        }) as never,
      },
    };
  }
  if (kind === 'cover') {
    /** Commands the cover, with the lift it is asked to go to (none = the end it moves toward, or a stop). */
    const cover = async (action: string, command: (component: ShellyCoverComponent) => void, lift?: number): Promise<void> => {
      const component = resolve(action);
      if (!isCoverComponent(component)) return;
      if (lift === undefined) commandedLift.delete(component);
      else commandedLift.set(component, lift);
      command(component);
      try {
        await component.commandResult();
      } catch (error) {
        commandedLift.delete(component);
        throw error;
      }
    };
    // The WindowCovering behavior updates Matter state itself after a handler
    // succeeds, so no optimistic push is needed here.
    return {
      windowCovering: {
        upOrOpen: () => cover('open', (c) => c.Open()),
        downOrClose: () => cover('close', (c) => c.Close()),
        stopMotion: () => cover('stop', (c) => c.Stop()),
        goToLiftPercentage: ({ liftPercent100thsValue: lift }: { liftPercent100thsValue: number }) => cover('position', (c) => c.GoToPosition(positionFromLift(lift)), lift),
      },
    };
  }

  const setOnOff = async (on: boolean): Promise<void> => {
    const component = resolve(`switch ${on ? 'on' : 'off'}`);
    if (!isSwitchComponent(component) && !isLightComponent(component)) return;
    // Homebridge updates Matter state itself once the handler succeeded.
    if (on) component.On();
    else component.Off();
    await component.commandResult();
  };
  const handlers: Record<string, Record<string, (request?: never) => void | Promise<void>>> = {
    onOff: {
      on: () => setOnOff(true),
      off: () => setOnOff(false),
    },
  };
  if (kind === 'dimmer' || kind === 'color') {
    // The LevelControl behavior updates Matter state itself after the handler,
    // including the on/off of a WithOnOff command (matter.js couples them:
    // on above the minimum level, off at it) - without calling the onOff
    // handler, so the Shelly is switched here (the Homebridge UI tile turns a
    // light on this way, #24).
    const setLevel = async (request: { level: number }, withOnOff = false): Promise<void> => {
      const component = resolve('dim');
      if (!isLightComponent(component)) return;
      if (!withOnOff) component.Level(brightnessFromLevel(request.level));
      else if (request.level <= 1) component.Off();
      else return turnOnAtLevel(component, brightnessFromLevel(request.level));
      await component.commandResult();
    };
    handlers.levelControl = {
      moveToLevel: ((request: { level: number }) => setLevel(request)) as never,
      moveToLevelWithOnOff: ((request: { level: number }) => setLevel(request, true)) as never,
    };
  }
  if (kind === 'color') {
    // matter.js runs a hue/saturation command as hue, then saturation, and
    // Homebridge hands every step to a handler. The steps only update a
    // target; one Set goes out once the command has run. Handlers never read
    // Matter state back - that would wait on the command's own transaction.
    // The commanded values are then re-asserted: on a color-mode switch
    // matter.js converts the OLD color into the new mode without awaiting
    // Homebridge's async stopAllColorMovement, so the conversion lands after
    // the command and overwrites it (a white picked after a color showed the
    // color's temperature).
    const target: { rgb: Rgb; white?: number; state: ClusterState } = { rgb: [255, 255, 255], state: {} };
    let scheduled = false;
    const send = (rgb: Rgb, state: ClusterState, white?: number): void => {
      Object.assign(target, { rgb, white, state });
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        // The handler already checked the connection.
        const component = platform.shellyComponent(deviceId, componentId);
        if (!isLightComponent(component)) return;
        orRestore('set the color', setLightColor(component, target.rgb, target.white));
        void platform.matter.updateAccessoryState(uuid, 'colorControl', target.state, partId);
      });
    };
    const hueSat = (change: { hue?: number; saturation?: number }): void => {
      const component = resolve('set the color of');
      const next = { ...(knownHueSat.get(component) ?? { hue: 0, saturation: 254 }), ...change };
      knownHueSat.set(component, next);
      send(hueSatToRgb(next.hue, next.saturation), { currentHue: Math.round(next.hue), currentSaturation: Math.round(next.saturation) });
    };
    const colorTemp = (mireds: number): void => {
      const state = { colorTemperatureMireds: mireds };
      if (resolve('set the color of').name === 'Rgbw') {
        const { rgb, white } = miredsToRgbw(mireds);
        send(rgb, state, white);
      } else send(miredsToRgb(mireds), state, 0);
    };
    handlers.colorControl = {
      moveToHueAndSaturationLogic: ((request: { hue: number; saturation: number }) => hueSat({ hue: request.hue, saturation: request.saturation })) as never,
      moveToHueLogic: ((request: { targetHue: number; isEnhancedHue?: boolean }) => hueSat({ hue: request.isEnhancedHue ? (request.targetHue / 65535) * 254 : request.targetHue })) as never,
      moveToSaturationLogic: ((request: { targetSaturation: number }) => hueSat({ saturation: request.targetSaturation })) as never,
      moveToColorLogic: ((request: { targetX: number; targetY: number }) => {
        resolve('set the color of');
        send(xyToRgb(request.targetX, request.targetY), { currentX: request.targetX, currentY: request.targetY });
      }) as never,
      moveToColorTemperatureLogic: ((request: { colorTemperatureMireds: number }) => colorTemp(request.colorTemperatureMireds)) as never,
      // matter.js calls this on every color-mode switch, and Homebridge throws
      // (crashing the child bridge) without a handler. The Shelly runs its own
      // transitions, so there is nothing to stop.
      stopAllColorMovement: (() => undefined) as never,
    };
  }
  return handlers;
}

/** Serializable context stored with the accessory; enough to rebuild it from the cache. */
interface ShellyAccessoryContext {
  deviceId: string;
  /** The device-level display name (split accessories carry channel names in displayName). */
  deviceName?: string;
  /**
   * Rotation generation, embedded in the identity seed and bumped on every
   * composition change. Guarantees a rotation NEVER lands on a previously
   * used identity: matter.js persists endpoint numbers per endpoint id, so a
   * reverted composition would otherwise resurrect endpoints a controller
   * recently deleted - Apple Home stalls on such reappearances. Generation 0
   * adds no seed suffix, so pre-generation identities are unchanged.
   */
  generation?: number;
  partTypes: Record<string, PartToken>;
  /**
   * Indexes of ALL the device's actuators, hidden ones included (absent when
   * it has none): meter config lookups depend on them, and a cache rebuild
   * cannot see a hidden relay.
   */
  actuatorIndexes?: number[];
  /** Meter component merged onto a part's endpoint, by part id (Gen 1 relay meters). */
  partMeters?: Record<string, string>;
  partComponents: Record<string, string>;
}

const MATTER_LABEL_MAX = 32;

/** The seed suffix for a rotation generation (empty for generation 0 - legacy identities stay stable). */
const generationSuffix = (generation: number): string => (generation > 0 ? `|g${generation}` : '');

/**
 * A component as the composition engine sees it - built from a live device
 * (buildShellyAccessories) or from a cached shell (expectedShellsFromCache),
 * so both paths compose through the SAME rules and cannot drift.
 */
interface Composable {
  componentId: string;
  index: number;
  kind: ComponentKind;
  /** Meter component merged onto this part's endpoint (same-index actuator + meter). */
  meterId?: string;
  /** The part's initial cluster state for its resolved token, metering already applied. */
  clustersFor: (token: PartToken) => Record<string, ClusterState>;
}

/** The indexes of the actuators (relays, covers, dimmers) among the given components. */
const actuatorIndexesOf = (components: Composable[]): number[] => components.filter(({ kind }) => isSplittableKind(kind)).map(({ index }) => index);

interface TypedComposable extends Composable {
  token: PartToken;
}

/** The identification fields every accessory of a device shares. */
type AccessoryTemplate = Pick<MatterAccessory, 'serialNumber' | 'manufacturer' | 'model' | 'firmwareRevision'>;

/** One composed accessory (BridgedNode parent + one part per given component); parts are named after the accessory unless told otherwise. */
function composeOne(
  platform: ShellyMatterPlatform,
  base: Pick<ShellyAccessoryContext, 'deviceId' | 'deviceName' | 'generation' | 'actuatorIndexes'>,
  typed: TypedComposable[],
  seed: string,
  displayName: string,
  template: AccessoryTemplate,
  battery?: ClusterState,
  partNameFor: (component: Composable) => string = () => displayName,
): MatterAccessory {
  const { deviceId } = base;
  const uuid = platform.matter.uuid.generate(seed);
  const partTypes: Record<string, PartToken> = {};
  const partComponents: Record<string, string> = {};
  const partMeters: Record<string, string> = {};
  const parts: MatterAccessoryPart[] = typed.map((component) => {
    const partId = partIdFor(component.componentId, component.token);
    partTypes[partId] = component.token;
    partComponents[partId] = component.componentId;
    if (component.meterId !== undefined) partMeters[partId] = component.meterId;
    return {
      id: partId,
      displayName: partNameFor(component),
      deviceType: matterDeviceTypeFor(platform, component.token),
      // Apple Home reads a battery from the device endpoints and ignores it on
      // the bridged parent, so every part carries it (each tile shows it, #19).
      clusters: { ...component.clustersFor(component.token), ...(battery ? { powerSource: structuredClone(battery) } : {}) },
      handlers: handlersFor(platform, uuid, deviceId, component.componentId, partId, component.token),
    };
  });
  const context: ShellyAccessoryContext = { ...base, partTypes, partComponents, ...(Object.keys(partMeters).length ? { partMeters } : {}) };
  return {
    UUID: uuid,
    // Matter's NodeLabel holds 32 characters; a longer name fails the registration.
    displayName: displayName.length > MATTER_LABEL_MAX ? displayName.slice(0, MATTER_LABEL_MAX).trimEnd() : displayName,
    ...template,
    context,
    deviceType: platform.matter.deviceTypes.BridgedNode,
    parts,
  };
}

/**
 * THE composition engine: visibility (hidden channels, metering off, the
 * triphase total's inverted default), canonical part order, names, tokens
 * and identity seeds - for live devices and cache rebuilds alike.
 *
 * EVERY accessory is a BridgedNode parent with parts - matching how
 * matterbridge exposes devices (single-channel included); Apple hubs are
 * only known to behave with this composed shape. By default a device is ONE
 * accessory with a part per visible channel; with `splitChannels`, each
 * channel becomes its own accessory (Apple Home assigns rooms per accessory).
 *
 * Identity embeds the effective composition (visible channels and their
 * types) so ANY composition change - retyping a channel, hiding one,
 * toggling splitChannels - rotates the accessory identity, parent included.
 * Controllers then see a clean remove+add; a parent that keeps its identity
 * while its children change becomes an uneditable "Not Supported" husk in
 * Apple Home.
 */
function composeAccessories(
  platform: ShellyMatterPlatform,
  deviceId: string,
  host: string | undefined,
  fallbackName: string,
  generation: number,
  all: Composable[],
  actuatorIndexes: number[],
  template: AccessoryTemplate,
  battery?: ClusterState,
): MatterAccessory[] {
  const entry = configForDevice(platform.config, deviceId, host);
  // The virtual thermostat is always an accessory of its own with its own
  // identity: adding it leaves the device's other accessories untouched.
  const virtual = all.find(({ componentId }) => componentId === VIRTUAL_THERMOSTAT_ID);
  if (virtual) {
    const others = composeAccessories(platform, deviceId, host, fallbackName, generation, all.filter((component) => component !== virtual), actuatorIndexes, template, battery);
    const own = channelConfig(entry, virtual.index);
    const config = virtualThermostatConfig(entry);
    if (config === undefined || channelHidden(own)) return others;
    const deviceName = entry?.name ?? fallbackName;
    const base = { deviceId, deviceName, generation, ...(actuatorIndexes.length > 0 ? { actuatorIndexes } : {}) };
    // Fixed at registration and taken from the config here, so it is right for a
    // cache rebuild too: CoolingAndHeating, or HeatingOnly (Matter then refuses Cool).
    const clustersFor = (token: PartToken) => {
      const { thermostat, ...rest } = virtual.clustersFor(token);
      const heatingOnly = config.cooling === undefined;
      return { ...rest, thermostat: { ...thermostat, controlSequenceOfOperation: heatingOnly ? 2 : 4, ...(heatingOnly && thermostat.systemMode === SYSTEM_MODE_COOL ? { systemMode: SYSTEM_MODE_HEAT } : {}) } };
    };
    return [...others, composeOne(platform, base, [{ ...virtual, token: 'virtualthermostat', clustersFor }], `${deviceId}|virtualthermostat${generationSuffix(generation)}`, own?.name ?? `${deviceName} Thermostat`, template)];
  }
  const configOf = ({ kind, index }: Composable) => (kind === 'meter' ? meterConfig(entry, index, actuatorIndexes) : channelConfig(entry, index));
  const metering = powerMeteringEnabled(entry);
  const vibration = vibrationAsMotionEnabled(entry);
  const gas = gasAlarmMode(entry);
  const rank = (component: Composable): number => (isSplittableKind(component.kind) ? 0 : 1);
  const visible = all
    .filter((component) => {
      const { kind } = component;
      return (kind !== 'meter' || metering) && (kind !== 'vibration' || vibration) && (kind !== 'gas' || gas !== undefined) && !channelHidden(configOf(component), isTriphaseTotal(component.componentId));
    })
    // Canonical order - actuators first, then measurement parts, each by
    // index (stable sort) - so live builds and cache rebuilds seed the
    // same identity whatever order the components arrived in.
    .sort((a, b) => rank(a) - rank(b) || a.index - b.index);
  if (visible.length === 0) return [];

  const displayName = entry?.name ?? fallbackName;
  // Each component's token is resolved exactly once and feeds both the
  // identity seed and the part construction, so the two cannot drift.
  const tokenFor = (component: Composable): PartToken => {
    if (component.kind === 'switch') return resolveAccessoryType(entry, deviceId, component.index);
    if (component.kind === 'gas') return gasTokenOf(gas ?? 'smoke'); // gas parts are only visible with a chosen alarm
    if (component.kind === 'meter') return resolveMeterType(entry, component.index, actuatorIndexes) === 'outlet' ? 'meteroutlet' : 'meter';
    return component.kind;
  };
  const typed: TypedComposable[] = visible.map((component) => ({ ...component, token: tokenFor(component) }));
  // Multi-channel names get an index suffix (tiles are renamed in the Home app);
  // sensor and meter parts get their measurement label instead.
  const actuators = typed.filter(({ kind }) => isSplittableKind(kind));
  const sensors = typed.filter(({ kind }) => isSensorKind(kind));
  const countOfKind = (kind: ComponentKind): number => typed.filter((component) => component.kind === kind).length;
  const channelName = ({ componentId, index, kind }: Composable): string => {
    if (kind === 'meter') return `${displayName} ${meterPartLabel(componentId, index)}`;
    if (kind === 'button') return countOfKind('button') > 1 ? `${displayName} Button ${index + 1}` : displayName;
    // Two add-on probes of the same kind get numbered (probe 1, probe 2).
    if (isSensorKind(kind)) return `${displayName} ${SENSOR_PART_LABEL[kind]}${countOfKind(kind) > 1 && index >= ADDON_INDEX_MIN ? ` ${index - ADDON_INDEX_MIN + 1}` : ''}`;
    return actuators.length <= 1 ? displayName : `${displayName} ${index + 1}`;
  };
  const groupedSeed = (parts: TypedComposable[]): string => `${deviceId}|bridge|${parts.map(({ index, token }) => `${index}:${token}`).join(',')}${generationSuffix(generation)}`;

  // Sensor and meter parts never split into separate accessories (one
  // physical unit / measurement channels of one meter). A multi-channel
  // device with meters stays one grouped accessory; without meters its
  // channels split. Add-on sensors on a device with outputs always form one
  // accessory of their own: grouped with an output, Apple Home makes the
  // sensor the tile and the output loses its tap-to-toggle (#16).
  const base = { deviceId, deviceName: displayName, generation, ...(actuatorIndexes.length > 0 ? { actuatorIndexes } : {}) };
  if (splitChannelsEnabled(entry) && actuators.length > 1 && !typed.some(({ kind }) => kind === 'meter')) {
    const split = actuators.map((one) => {
      // Split accessories can carry a per-channel name (grouped parts cannot
      // reach the Home app with one, so channel names only apply here).
      const name = channelConfig(entry, one.index)?.name ?? channelName(one);
      return composeOne(platform, base, [one], `${deviceId}|split|${one.index}:${one.token}${generationSuffix(generation)}`, name, template);
    });
    if (sensors.length > 0) split.push(composeOne(platform, base, sensors, groupedSeed(sensors), `${displayName} Sensors`, template, battery, channelName));
    return split;
  }
  if (actuators.length > 0 && sensors.length > 0) {
    const outputs = typed.filter(({ kind }) => !isSensorKind(kind));
    return [
      composeOne(platform, base, outputs, groupedSeed(outputs), displayName, template, undefined, channelName),
      composeOne(platform, base, sensors, groupedSeed(sensors), `${displayName} Sensors`, template, battery, channelName),
    ];
  }
  return [composeOne(platform, base, typed, groupedSeed(typed), displayName, template, battery, channelName)];
}

/** Builds the MatterAccessories for a live Shelly device (empty if it has no visible supported components). */
export function buildShellyAccessories(platform: ShellyMatterPlatform, device: ShellyDevice, generation = 0): MatterAccessory[] {
  const metering = meteringEnabled(platform, device);
  const clampOnRelay = clampOnRelayEnabled(configForDevice(platform.config, device.id, platform.configHost(device)));
  const all: Composable[] = mappedComponents(device, clampOnRelay).map(({ component, kind, meter }) => ({
    componentId: component.id,
    index: component.index,
    kind,
    meterId: meter?.id,
    // A merged meter contributes its electrical clusters to the actuator's
    // own endpoint - the shape controllers (Apple Home included) support.
    clustersFor: (token) => ({ ...clustersFor(component, token, metering), ...(meter ? meterClustersFor(meter, metering) : {}) }),
  }));
  // Battery state (H&T, Flood, BLU, ...): a PowerSource cluster on the parts -
  // the core composes the Battery feature from these attributes.
  const batterySource = batterySourceOf(device);
  const battery = batterySource && all.some(({ kind }) => isSensorKind(kind) || kind === 'button' || kind === 'thermostat') ? powerSourceClusterFor(batteryLevel(batterySource)) : undefined;
  const template: AccessoryTemplate = { serialNumber: device.mac, manufacturer: 'Shelly', model: device.model, firmwareRevision: device.firmware };
  return composeAccessories(platform, device.id, platform.configHost(device), device.name, generation, all, actuatorIndexesOf(all), template, battery);
}

/** The device id a cached accessory belongs to, if it is one of ours. */
export function cachedAccessoryDeviceId(cached: MatterAccessory): string | undefined {
  const context = cached.context as Partial<ShellyAccessoryContext> | undefined;
  return typeof context?.deviceId === 'string' ? context.deviceId : undefined;
}

/** The component kind implied by a component id ('switch:0', 'cover:0', ...). */
const KIND_BY_COMPONENT_PREFIX: Record<string, ComponentKind> = {
  switch: 'switch',
  relay: 'switch',
  cover: 'cover',
  roller: 'cover',
  light: 'dimmer',
  ...Object.fromEntries(Object.entries(SENSOR_KIND_BY_NAME).map(([name, kind]) => [name.toLowerCase(), kind])),
  em1: 'meter',
  em: 'meter',
  pm1: 'meter',
  meter: 'meter',
  emeter: 'meter',
  input: 'button',
  rgb: 'color',
  rgbw: 'color',
  blutrv: 'thermostat',
  virtualthermostat: 'thermostat',
};

const isElectrical = (cluster: string): boolean => cluster === 'electricalPowerMeasurement' || cluster === 'electricalEnergyMeasurement';

/** The electrical (power/energy) clusters of a snapshot, or everything else. */
const electricalPart = (clusters: Record<string, ClusterState>, electrical: boolean): Record<string, ClusterState> =>
  Object.fromEntries(Object.entries(clusters).filter(([cluster]) => isElectrical(cluster) === electrical));

/**
 * The carried cluster snapshot for a shell: strips metering clusters when
 * metering is off, and seeds periodic-energy attributes alongside carried
 * cumulative ones - features compose at registration time, so PeriodicEnergy
 * must be present in the (pre-online) shell for the live per-minute updates
 * to apply. Never mutates the cached objects.
 */
function clustersForMetering(clusters: Record<string, ClusterState>, metering: boolean): Record<string, ClusterState> {
  const result: Record<string, ClusterState> = {};
  for (const [cluster, attributes] of Object.entries(clusters)) {
    if (!metering && isElectrical(cluster)) continue;
    result[cluster] = attributes;
  }
  const eem = result.electricalEnergyMeasurement;
  if (eem !== undefined) {
    const seeded = { ...eem };
    if ('cumulativeEnergyImported' in seeded && !('periodicEnergyImported' in seeded)) seeded.periodicEnergyImported = { energy: 0 };
    if ('cumulativeEnergyExported' in seeded && !('periodicEnergyExported' in seeded)) seeded.periodicEnergyExported = { energy: 0 };
    result.electricalEnergyMeasurement = seeded;
  }
  return result;
}

/**
 * Re-shapes cached components to the current `clampOnRelay` setting (the
 * cache holds the shape it was registered with), so toggling it applies
 * pre-online like any composition change: the first EM clamp moves onto its
 * relay's endpoint, or back out into a meter channel, with its carried
 * power/energy snapshot. Gen 1 relay meters (meter:N) always stay merged.
 */
function reshapeClampOnRelay(components: Map<string, Composable>, carriedById: Map<string, Record<string, ClusterState>>, clampOnRelay: boolean): void {
  const isClamp = (id: string | undefined): id is string => id !== undefined && !id.startsWith('meter:');
  for (const relay of [...components.values()].filter(({ kind }) => isSplittableKind(kind))) {
    const own = relay.clustersFor;
    if (!clampOnRelay && isClamp(relay.meterId)) {
      const clampId = relay.meterId;
      const electrical = electricalPart(carriedById.get(relay.componentId) ?? {}, true);
      components.set(relay.componentId, { ...relay, meterId: undefined, clustersFor: (token) => electricalPart(own(token), false) });
      components.set(clampId, { componentId: clampId, index: relay.index, kind: 'meter', clustersFor: (token) => ({ ...clustersAtRest(token), ...electrical }) });
    }
    const clamp = [...components.values()].find(({ componentId, index, kind }) => kind === 'meter' && index === relay.index && isClamp(componentId));
    if (clampOnRelay && relay.meterId === undefined && clamp) {
      const electrical = electricalPart(carriedById.get(clamp.componentId) ?? {}, true);
      components.set(relay.componentId, { ...relay, meterId: clamp.componentId, clustersFor: (token) => ({ ...own(token), ...electrical }) });
      components.delete(clamp.componentId);
    }
  }
}

/** The highest rotation generation recorded in a device's cached accessories. */
export const cachedGenerationOf = (cachedList: MatterAccessory[]): number =>
  Math.max(0, ...cachedList.map((cached) => (cached.context as Partial<ShellyAccessoryContext> | undefined)?.generation ?? 0));

/**
 * Rebuilds a device's EXPECTED accessories from its cached accessories plus
 * the current config - through the same composition engine as live builds,
 * with components reconstructed from the cached contexts and cluster
 * snapshots carried over. This lets the platform apply composition changes
 * (splitChannels, type changes, hidden channels, metering off) at startup,
 * BEFORE the Matter node goes online: paired controllers then only ever see
 * the final structure. Rotating live on a commissioned bridge desyncs Apple
 * Home (the bridge record is rebuilt, devices vanish until the hub reboots).
 *
 * `minGeneration` is the generation persisted in devices.json - a floor, so
 * a rotation never lands on an identity used before the cache was lost.
 * Returns undefined for foreign/corrupt cache entries.
 */
export function expectedShellsFromCache(
  platform: ShellyMatterPlatform,
  deviceId: string,
  cachedList: MatterAccessory[],
  host?: string,
  minGeneration = 0,
  sleeping = false,
  recorded: { name?: string | null; firmware?: string } = {},
): { shells: MatterAccessory[]; generation: number } | undefined {
  const entry = configForDevice(platform.config, deviceId, host);
  const metering = powerMeteringEnabled(entry);

  const components = new Map<string, Composable>();
  const carriedById = new Map<string, Record<string, ClusterState>>();
  let template: MatterAccessory | undefined;
  let cachedDeviceName: string | undefined;
  let cachedActuatorIndexes: number[] | undefined;
  const cachedGeneration = cachedGenerationOf(cachedList);
  // A structural change on parts that keep their identity (metering switched
  // off strips clusters; a battery still on the parent moves to the parts)
  // must rotate (here, pre-online) rather than reappear on a uniqueId
  // controllers know.
  let restructured = false;
  for (const cached of cachedList) {
    const context = cached.context as Partial<ShellyAccessoryContext> | undefined;
    if (!context?.partComponents || !context.partTypes) continue;
    template ??= cached;
    cachedDeviceName ??= context.deviceName;
    cachedActuatorIndexes ??= context.actuatorIndexes;
    for (const part of cached.parts ?? []) {
      const componentId = context.partComponents[part.id];
      if (componentId === undefined || components.has(componentId)) continue;
      const match = componentId.match(/^(.+?):(\d+)$/) ?? componentId.match(/^([a-z_]+)$/i);
      const kind = match ? KIND_BY_COMPONENT_PREFIX[match[1].toLowerCase()] : undefined;
      if (!match || !kind) continue;
      const index = match[2] !== undefined ? Number(match[2]) : -1;
      if (!metering && Object.keys(part.clusters).some(isElectrical)) restructured = true;
      // The carried snapshot keeps the registered shape (metering-filtered);
      // it is only reused for a token whose clusters at rest match the
      // registered token's (a retyped switch keeps them, a gas alarm switched
      // from smoke to CO does not).
      const carried = clustersForMetering(part.clusters, metering);
      delete carried.powerSource; // re-added to every part by the composition
      const registeredToken = context.partTypes[part.id] as PartToken | undefined;
      const sameShape = (token: PartToken): boolean => registeredToken !== undefined && deepEqual(PART_SHAPES[token]?.clusters, PART_SHAPES[registeredToken]?.clusters);
      components.set(componentId, { componentId, index, kind, meterId: context.partMeters?.[part.id], clustersFor: (token) => (sameShape(token) ? carried : clustersAtRest(token)) });
      carriedById.set(componentId, carried);
    }
  }
  if (!template || components.size === 0) return undefined;
  reshapeClampOnRelay(components, carriedById, clampOnRelayEnabled(entry));

  const shell = template;
  let powerSource = batteryOf(shell);
  // A battery on the parent (registered before it moved to the parts) is a
  // structural change: it rotates pre-online like metering off.
  if (cachedList.some((cached) => accessoryPowerSource(cached) !== undefined)) restructured = true;
  // So is a sleeping (battery) device cached without one: Gen 2+ battery
  // levels (devicepower) were not mapped before 0.10.
  if (!powerSource && sleeping) {
    powerSource = powerSourceClusterFor(undefined);
    restructured = true;
  }
  const buildAt = (generation: number): MatterAccessory[] =>
    composeAccessories(
      platform,
      deviceId,
      host,
      // The device's name as last seen (devices.json), else the one recorded
      // in the cache, else a grouped accessory's own display name (pre-deviceName
      // caches are always grouped); the config name wins inside. The live name
      // and firmware win over the cache's, which Homebridge keeps from the
      // registration: a rename or update applied in place stays applied.
      recorded.name ?? cachedDeviceName ?? shell.displayName,
      generation,
      [...components.values()],
      // Caches written before actuatorIndexes existed: the cached (visible) actuators.
      cachedActuatorIndexes ?? actuatorIndexesOf([...components.values()]),
      { serialNumber: shell.serialNumber, manufacturer: shell.manufacturer, model: shell.model, firmwareRevision: recorded.firmware ?? shell.firmwareRevision },
      powerSource,
    );

  const atCachedGeneration = buildAt(cachedGeneration);
  if (atCachedGeneration.length === 0) return { shells: [], generation: cachedGeneration };
  const cachedUuids = uuidsOf(cachedList);
  const unchanged = !restructured && atCachedGeneration.length === cachedUuids.size && atCachedGeneration.every((expected) => cachedUuids.has(expected.UUID));
  // A composition change rebuilds one generation up so the rotation lands on
  // a NEVER previously used identity (a revert would otherwise resurrect
  // endpoints controllers just deleted); the persisted floor wins when higher.
  const target = Math.max(unchanged ? cachedGeneration : cachedGeneration + 1, minGeneration);
  if (target === cachedGeneration) return { shells: atCachedGeneration, generation: cachedGeneration };
  return { shells: buildAt(target), generation: target };
}

/** The comparable shape of an accessory: metadata (name, firmware) plus the structure (device types and cluster sets). */
function signatureOf(accessory: MatterAccessory) {
  const typeName = (deviceType: unknown): string => (deviceType as { name?: string })?.name ?? String(deviceType);
  return {
    name: accessory.displayName,
    firmware: accessory.firmwareRevision,
    clusters: Object.keys(accessoryClusters(accessory)).sort(),
    parts: (accessory.parts ?? []).map((part) => ({
      id: part.id,
      name: part.displayName,
      type: typeName(part.deviceType),
      clusters: Object.keys(part.clusters).sort(),
    })),
  };
}

/**
 * Signatures to decide whether a live device matches its cached registration
 * (compared only in-memory within one process, never persisted):
 * - `signature`: everything, name and firmware included, so a rename or a
 *   Shelly OTA updates the registered endpoint's BasicInformation in place
 *   and controllers see the new values;
 * - `structure`: device types and cluster sets only. A structural change on
 *   an identity a controller already knows must NOT re-register in place -
 *   Apple Home breaks the accessory's record when a known uniqueId reappears
 *   with a different structure ("unable to change settings", #8) - so the
 *   platform defers those to a pre-online rotation at the next startup.
 */
export function accessorySignatures(accessory: MatterAccessory): { signature: string; structure: string } {
  const full = signatureOf(accessory);
  return {
    signature: JSON.stringify(full),
    structure: JSON.stringify({ clusters: full.clusters, parts: full.parts.map(({ id, type, clusters }) => ({ id, type, clusters })) }),
  };
}

/**
 * The accessory's own parts resolved to live components. Driven by the
 * registered shape (context), not by re-deriving from config, so a split
 * accessory only ever touches its own channel.
 */
interface ResolvedPart {
  partId: string;
  component: ShellyComponent;
  kind: ComponentKind;
  token: PartToken;
  meter?: ShellyComponent;
  /** The clusters the registered part actually declares - updates for any other cluster would throw in matter.js. */
  declared: Set<string>;
}

function accessoryParts(device: ShellyDevice, accessory: MatterAccessory): ResolvedPart[] {
  const context = accessory.context as Partial<ShellyAccessoryContext> | undefined;
  const resolved: ResolvedPart[] = [];
  for (const part of accessory.parts ?? []) {
    const componentId = context?.partComponents?.[part.id];
    const component = componentId !== undefined ? device.getComponent(componentId) : undefined;
    if (!component) continue;
    const token = context?.partTypes?.[part.id];
    const meterId = context?.partMeters?.[part.id];
    const meter = meterId !== undefined ? device.getComponent(meterId) : undefined;
    const resolvedToken = (token ?? 'light') as PartToken;
    resolved.push({ partId: part.id, component, kind: kindOfToken(resolvedToken), token: resolvedToken, meter, declared: new Set(Object.keys(part.clusters)) });
  }
  return resolved;
}

/**
 * Pushes the device's current state into an already-registered accessory -
 * only into clusters the registered parts declare (a shell kept at its old
 * structure while a rotation is pending lacks the newer ones).
 */
export function pushCurrentState(platform: ShellyMatterPlatform, device: ShellyDevice, accessory: MatterAccessory): void {
  const metering = meteringEnabled(platform, device);
  for (const { partId, component, kind, token, meter, declared } of accessoryParts(device, accessory)) {
    if (kind === 'button') continue; // stateless: presses are events, nothing to push
    const push = (clusters: Record<string, ClusterState>) => {
      for (const [cluster, attributes] of Object.entries(clusters)) {
        if (declared.has(cluster)) void platform.matter.updateAccessoryState(accessory.UUID, cluster, attributes, partId);
      }
    };
    push(clustersFor(component, token, metering));
    if (meter) push(meterClustersFor(meter, metering));
  }
  const batterySource = batterySourceOf(device);
  if (batterySource) pushBattery(platform, accessory, batteryLevel(batterySource));
}

/** The clusters of alarms and safety sensors: Matter has no "unknown" for them, only all clear or not. */
const ALARM_CLUSTERS = new Set(['smokeCoAlarm', 'booleanState']);

/**
 * Whether the state of every alarm of the accessory is known: the device has told it and its next report would arrive (`reporting`).
 * At rest they read as "all clear", which nobody measured.
 */
export function alarmsKnown(device: ShellyDevice, accessory: MatterAccessory, reporting: boolean): boolean {
  return accessoryParts(device, accessory).every(({ component, token }) => {
    const rows = [...PROPERTY_MAPS[token].values()].filter((row) => ALARM_CLUSTERS.has(row.cluster) && row.property !== 'sensor_state');
    return rows.length === 0 || (reporting && rows.some((row) => component.hasProperty(row.property) && row.convert(component.getValue(row.property), component) !== undefined));
  });
}

type Gesture = 'singlePress' | 'doublePress' | 'longPress';
const GEN1_GESTURES: Record<string, Gesture> = { S: 'singlePress', SS: 'doublePress', L: 'longPress' };
const GEN2_GESTURES: Record<string, Gesture> = { single_push: 'singlePress', double_push: 'doublePress', long_push: 'longPress' };

/**
 * Forwards an input's presses as Matter switch gestures. Gen 2+ devices send
 * press events; Gen 1 devices bump `event_cnt` and put the press type in
 * `event`, so a press is a change of a counter already seen (a status refresh
 * never replays an old press). Triple presses and short/long combinations
 * have no Matter gesture (multi-press is capped at 2) and are dropped.
 * Gestures on one button play out in order: the helper takes 2.5 s for a
 * long press.
 */
function attachButton(platform: ShellyMatterPlatform, uuid: string, partId: string, component: ShellyComponent): void {
  let queue = Promise.resolve();
  // `event` is the Shelly press as reported. The device's own logger follows
  // the plugin's "Debug logging" option (Homebridge's log.debug needs
  // Homebridge itself in debug mode), so each press shows how far it got.
  const emit = (event: string, gesture: Gesture | undefined): void => {
    component.device.log.debug(`Button ${component.id}: press "${event}" -> ${gesture ?? 'no Matter gesture, ignored'}`);
    if (!gesture) return;
    queue = queue
      .then(() => platform.matter.switch.emitGesture(uuid, gesture, { partId }))
      .catch((error) => platform.log.warn(`Shelly ${component.device.id} ${component.id}: could not send the ${gesture} to Matter: ${getErrorMessage(error)}`));
  };
  component.on('event', (_componentId: string, event: string) => emit(event, GEN2_GESTURES[event]));
  let count = component.hasProperty('event_cnt') ? component.getValue('event_cnt') : undefined;
  component.on('update', (_componentId: string, property: string, value: ShellyDataType) => {
    if (property !== 'event_cnt') return;
    const previous = count;
    count = value;
    // `event` arrives in the same report; read it once the report is applied.
    if (typeof previous === 'number' && value !== previous) {
      setImmediate(() => {
        const event = String(component.getValue('event'));
        emit(event, GEN1_GESTURES[event]);
      });
    }
  });
}

/** Subscribes to component updates and forwards them to the Matter accessory state. */
export function attachComponentUpdates(platform: ShellyMatterPlatform, device: ShellyDevice, accessory: MatterAccessory): void {
  const metering = meteringEnabled(platform, device);
  const lastEnergyPush = new Map<string, number>();
  // A status notification updates several properties of one cluster in one
  // synchronous burst (apower/voltage/current): coalesce per (part, cluster)
  // and flush once, so it costs one matter.js transaction instead of three.
  const pending = new Map<string, { partId: string; cluster: string; state: ClusterState }>();
  const holdTimers = new Map<string, NodeJS.Timeout>();
  const flush = () => {
    for (const { partId, cluster, state } of pending.values()) void platform.matter.updateAccessoryState(accessory.UUID, cluster, state, partId);
    pending.clear();
  };
  const queue = (partId: string, cluster: string, fragment: ClusterState) => {
    const key = `${partId}|${cluster}`;
    const slot = pending.get(key);
    if (slot) {
      Object.assign(slot.state, fragment);
      return;
    }
    if (pending.size === 0) queueMicrotask(flush);
    pending.set(key, { partId, cluster, state: { ...fragment } });
  };

  for (const { partId, component, token, meter, declared } of accessoryParts(device, accessory)) {
    if (token === 'button') {
      attachButton(platform, accessory.UUID, partId, component);
      continue;
    }
    const forward = (source: ShellyComponent, propertyMap: Map<string, PropertyRow>) => {
      source.on('update', (_componentId: string, property: string, value: ShellyDataType) => {
        const entry = propertyMap.get(property);
        if (!entry || (entry.metered && !metering) || !declared.has(entry.cluster)) return;
        // Check the throttle window before converting so suppressed energy
        // updates cost nothing; stamp only after a successful conversion.
        const throttleKey = entry.throttled ? `${source.id}:${property}` : undefined;
        if (throttleKey !== undefined && Date.now() - (lastEnergyPush.get(throttleKey) ?? 0) < ENERGY_PUSH_MIN_INTERVAL_MS) return;
        if (entry.settled) {
          queueMicrotask(() => {
            const fragment = entry.convert(source.getValue(property), source);
            if (fragment === undefined) return;
            if (throttleKey !== undefined) lastEnergyPush.set(throttleKey, Date.now());
            queue(partId, entry.cluster, fragment);
          });
          return;
        }
        const fragment = entry.convert(value, source);
        if (fragment === undefined) return;
        if (throttleKey !== undefined) lastEnergyPush.set(throttleKey, Date.now());
        queue(partId, entry.cluster, fragment);
        if (entry.momentary) {
          // Re-arm the clear on every pulse; the part's cluster at rest is
          // what it is cleared back to.
          const holdKey = `${partId}|${entry.property}`;
          clearTimeout(holdTimers.get(holdKey));
          const rest = PART_SHAPES[token].clusters[entry.cluster];
          if (rest !== undefined && !deepEqual(rest, fragment)) {
            holdTimers.set(holdKey, setTimeout(() => { holdTimers.delete(holdKey); queue(partId, entry.cluster, structuredClone(rest)); }, MOMENTARY_HOLD_MS));
          }
        }
      });
    };
    forward(component, PROPERTY_MAPS[token]);
    // A merged meter's updates land on the actuator's endpoint.
    if (meter) forward(meter, PROPERTY_MAPS.meter);
  }

  const alarms = accessoryParts(device, accessory).filter(({ declared }) => [...ALARM_CLUSTERS].some((cluster) => declared.has(cluster)));
  if (alarms.length > 0) {
    const check = (): void => platform.setAlarmsKnown(device.id, accessory.UUID, alarmsKnown(device, accessory, platform.reportsArrive(device)));
    check();
    // Updates are emitted before the component stores the value.
    for (const { component } of alarms) component.on('update', () => queueMicrotask(check));
  }

  const batterySource = batterySourceOf(device);
  if (batterySource && batteryTargets(accessory).length > 0) {
    batterySource.component.on('update', (_componentId: string, property: string, value: ShellyDataType) => {
      if (property === batterySource.property) pushBattery(platform, accessory, batterySource.level(value));
    });
  }
}
