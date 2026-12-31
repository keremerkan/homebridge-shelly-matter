import { VIRTUAL_THERMOSTAT_INDEX, type VirtualThermostatConfig } from './deviceConfig.js';
import type { ShellyDevice } from './shelly/shellyDevice.js';
import { ShellyComponent } from './shelly/shellyComponent.js';
import { shellyCommand } from './shelly/shellyFetch.js';
import type { ShellyData, ShellyDataType } from './shelly/shellyTypes.js';
import { isValidNumber, isValidObject } from './shelly/utils/index.js';

/**
 * A thermostat made of a device's virtual components (#32): a script on the
 * Shelly does the control and exposes an on/off boolean and the
 * current and target temperature as numbers; the device entry's
 * `virtualThermostat` names which is which. It is a component of its own on
 * the device, so mapping, updates and reachability work as for any other.
 */
export const VIRTUAL_THERMOSTAT_ID = `virtualthermostat:${VIRTUAL_THERMOSTAT_INDEX}`;

/** Setpoint limits when the target component declares none that make sense (°C). */
const DEFAULT_MIN_C = 5;
const DEFAULT_MAX_C = 30;

/** Matter Thermostat SystemMode values. */
export const SYSTEM_MODE_OFF = 0;
export const SYSTEM_MODE_COOL = 3;
export const SYSTEM_MODE_HEAT = 4;

/** Home may set both setpoints for one change of the target: the repeat is dropped. */
const REPEAT_MS = 2000;

type Role = keyof VirtualThermostatConfig;
/** The property each part feeds, and the virtual component type it must be. */
const ROLES: Record<Role, { property: string; type: 'boolean' | 'number' }> = {
  power: { property: 'on', type: 'boolean' },
  current: { property: 'current_C', type: 'number' },
  target: { property: 'target_C', type: 'number' },
  running: { property: 'active', type: 'boolean' },
  cooling: { property: 'cooling', type: 'boolean' },
};
const ROLE_NAMES = Object.keys(ROLES) as Role[];

/** A virtual component as the settings UI lists it; `ref` is what the config stores. */
export interface VirtualComponentInfo {
  ref: string;
  type: 'boolean' | 'number';
  name: string;
}

interface DynamicComponent {
  key: string;
  status?: ShellyData;
  config?: ShellyData;
  attrs?: ShellyData;
}

const VIRTUAL_KEY = /^(boolean|number):\d+$/;
const virtualComponentsOf = (device: ShellyDevice): DynamicComponent[] => {
  const list = device.componentsPayload?.components;
  return Array.isArray(list) ? (list as unknown as DynamicComponent[]).filter((component) => typeof component?.key === 'string' && VIRTUAL_KEY.test(component.key)) : [];
};
const roleOf = ({ attrs }: DynamicComponent): string | undefined => (typeof attrs?.role === 'string' && attrs.role !== '' ? attrs.role : undefined);

/** A number's scale: Matter is always °C, the component is in the unit it is labelled with (°C without one). */
interface Scale {
  toCelsius: (value: number) => number;
  /** Back to the component's unit, rounded to its step. */
  fromCelsius: (celsius: number) => number;
}
function scaleOf({ config }: DynamicComponent): Scale {
  const { unit, step } = ((config?.meta as ShellyData | undefined)?.ui as ShellyData | undefined) ?? {};
  const fahrenheit = typeof unit === 'string' && /F$/i.test(unit.trim());
  const resolution = isValidNumber(step, 0.01) ? step : fahrenheit ? 1 : 0.1;
  return {
    toCelsius: (value) => (fahrenheit ? ((value - 32) * 5) / 9 : value),
    fromCelsius: (celsius) => Number((Math.round((fahrenheit ? (celsius * 9) / 5 + 32 : celsius) / resolution) * resolution).toFixed(2)),
  };
}

/**
 * The device's booleans and numbers. A script-managed component is referred to
 * by its role, which the script fixes (the device assigns the ids, so they
 * change when the script is installed again); any other one by its key.
 */
export function listVirtualComponents(device: ShellyDevice): VirtualComponentInfo[] {
  const components = virtualComponentsOf(device);
  return components.map((component) => {
    const role = roleOf(component);
    const unique = role !== undefined && components.filter((other) => roleOf(other) === role).length === 1;
    return {
      ref: unique ? role : component.key,
      type: component.key.startsWith('boolean:') ? 'boolean' : 'number',
      name: typeof component.config?.name === 'string' && component.config.name !== '' ? component.config.name : component.key,
    };
  });
}

export class VirtualThermostat extends ShellyComponent {
  /** The component key behind each role, as last seen (a failed refresh must not lose it). */
  private readonly keys = new Map<Role, string>();
  private readonly scales = new Map<Role, Scale>();
  private lastTarget = { value: Number.NaN, at: 0 };

  constructor(
    device: ShellyDevice,
    private readonly config: VirtualThermostatConfig,
  ) {
    super(device, VIRTUAL_THERMOSTAT_ID, 'VirtualThermostat', { on: null, current_C: null, target_C: null, active: null, cooling: null, mode: null, running: null, min_C: DEFAULT_MIN_C, max_C: DEFAULT_MAX_C });
    this.resolve();
    device.on('virtual_update', (key, status) => {
      if (![...this.keys.values()].includes(key)) this.resolve();
      this.report(key, status);
    });
  }

  /** The configured components the device does not have (or that are of the wrong type). */
  problems(): string[] {
    return ROLE_NAMES.filter((role) => this.config[role] !== undefined && !this.keys.has(role)).map((role) => `${role} component "${this.config[role]}" not found`);
  }

  /** Rejects when the device did not take it. */
  async setTarget(celsius: number): Promise<void> {
    const value = this.scales.get('target')?.fromCelsius(celsius) ?? celsius;
    if (value === this.lastTarget.value && Date.now() - this.lastTarget.at < REPEAT_MS) return;
    this.lastTarget = { value, at: Date.now() };
    try {
      await this.command('target', 'Number.Set', value);
    } catch (error) {
      this.lastTarget = { value: Number.NaN, at: 0 }; // not set: trying again is no repeat
      throw error;
    }
  }

  hasMode(mode: number): boolean {
    return mode === SYSTEM_MODE_OFF || mode === SYSTEM_MODE_HEAT || (mode === SYSTEM_MODE_COOL && this.config.cooling !== undefined);
  }

  /** Rejects when the device did not take it. */
  async setMode(mode: number): Promise<void> {
    const cooling = mode === SYSTEM_MODE_COOL;
    // The mode before the power (and only if it was accepted), so it never starts in the wrong one.
    if (mode !== SYSTEM_MODE_OFF && this.config.cooling !== undefined && this.getValue('cooling') !== cooling) await this.command('cooling', 'Boolean.Set', cooling);
    if (this.getValue('on') !== (mode !== SYSTEM_MODE_OFF)) await this.command('power', 'Boolean.Set', mode !== SYSTEM_MODE_OFF);
  }

  private async command(role: Role, method: string, value: ShellyDataType): Promise<void> {
    const key = this.keys.get(role);
    if (key === undefined) throw new Error(`its ${role} component "${this.config[role]}" was not found`);
    await shellyCommand(this.device, method, { id: Number(key.split(':')[1]), value: value as number | boolean });
  }

  private componentOf(role: Role): DynamicComponent | undefined {
    const ref = this.config[role];
    if (ref === undefined) return undefined;
    const ofType = virtualComponentsOf(this.device).filter(({ key }) => key.startsWith(`${ROLES[role].type}:`));
    return ofType.find(({ key }) => key === ref) ?? ofType.find((component) => roleOf(component) === ref);
  }

  /** Finds the components not found yet (or found under a new id), and takes their values and the target's limits. */
  private resolve(): void {
    for (const role of ROLE_NAMES) {
      const component = this.componentOf(role);
      // A known one keeps its live value: the status here is from the last full read.
      if (!component || component.key === this.keys.get(role)) continue;
      this.keys.set(role, component.key);
      const scale = scaleOf(component);
      if (ROLES[role].type === 'number') this.scales.set(role, scale);
      if (role === 'target') {
        const { min, max } = component.config ?? {};
        if (isValidNumber(min) && isValidNumber(max) && min < max && isValidNumber(component.status?.value, min, max)) {
          const [min_C, max_C] = [scale.toCelsius(min), scale.toCelsius(max)];
          if (min_C >= 0 && max_C <= 100) {
            this.setValue('min_C', min_C);
            this.setValue('max_C', max_C);
          }
        }
      }
      if (isValidObject(component.status)) this.report(component.key, component.status);
    }
  }

  /** Applies a component's status. */
  private report(key: string, status: ShellyData): void {
    const { value } = status;
    if (value === undefined || value === null) return;
    for (const [role, roleKey] of this.keys) if (roleKey === key) this.setValue(ROLES[role].property, isValidNumber(value) ? (this.scales.get(role)?.toCelsius(value) ?? value) : value);
    const on = this.getValue('on');
    const cooling = this.getValue('cooling') === true;
    if (typeof on === 'boolean') this.setValue('mode', !on ? SYSTEM_MODE_OFF : cooling ? SYSTEM_MODE_COOL : SYSTEM_MODE_HEAT);
    // Without a component that tells, it runs while it is on and short of the target.
    let active = this.getValue('active') === true;
    if (this.config.running === undefined) {
      const [current, target] = [this.getValue('current_C'), this.getValue('target_C')];
      active = on === true && isValidNumber(current) && isValidNumber(target) && (cooling ? current > target : current < target);
    }
    this.setValue('running', { heat: active && !cooling, cool: active && cooling });
  }
}
