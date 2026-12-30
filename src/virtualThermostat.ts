import { VIRTUAL_THERMOSTAT_INDEX, type VirtualThermostatConfig } from './deviceConfig.js';
import type { ShellyDevice } from './shelly/shellyDevice.js';
import { ShellyComponent } from './shelly/shellyComponent.js';
import { shellyFetch } from './shelly/shellyFetch.js';
import type { ShellyData, ShellyDataType } from './shelly/shellyTypes.js';
import { isValidNumber, isValidObject } from './shelly/utils/index.js';

/**
 * A thermostat made of a device's virtual components (#32): a script on the
 * Shelly does the heating control and exposes an on/off boolean and the
 * current and target temperature as numbers; the device entry's
 * `virtualThermostat` names which is which. It is a component of its own on
 * the device, so mapping, updates and reachability work as for any other.
 */
export const VIRTUAL_THERMOSTAT_ID = `virtualthermostat:${VIRTUAL_THERMOSTAT_INDEX}`;

/** Setpoint limits when the target component declares none that make sense (°C). */
const DEFAULT_MIN_C = 5;
const DEFAULT_MAX_C = 30;

type Role = keyof VirtualThermostatConfig;
/** The property each part feeds, and the virtual component type it must be. */
const ROLES: Record<Role, { property: string; type: 'boolean' | 'number' }> = {
  power: { property: 'on', type: 'boolean' },
  current: { property: 'current_C', type: 'number' },
  target: { property: 'target_C', type: 'number' },
  heating: { property: 'heating', type: 'boolean' },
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

/** Whether a component shows its value in °F (not supported: it is not exposed). */
const isFahrenheit = ({ config }: DynamicComponent): boolean => {
  const unit = ((config?.meta as ShellyData | undefined)?.ui as ShellyData | undefined)?.unit;
  return typeof unit === 'string' && /F$/i.test(unit.trim());
};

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

  constructor(
    device: ShellyDevice,
    private readonly config: VirtualThermostatConfig,
  ) {
    super(device, VIRTUAL_THERMOSTAT_ID, 'VirtualThermostat', { on: null, current_C: null, target_C: null, heating: null, min_C: DEFAULT_MIN_C, max_C: DEFAULT_MAX_C });
    this.resolve();
    device.on('virtual_update', (key, status) => {
      if (![...this.keys.values()].includes(key)) this.resolve();
      this.report(key, status);
    });
  }

  /** The configured components that cannot be used: missing, of the wrong type, or in °F. */
  problems(): string[] {
    return ROLE_NAMES.filter((role) => this.config[role] !== undefined && !this.keys.has(role)).map(
      (role) => `${role} component "${this.config[role]}" ${this.componentOf(role) ? 'is in °F, only °C is supported' : 'not found'}`,
    );
  }

  setTarget(celsius: number): void {
    this.command('target', 'Number.Set', Math.round(celsius * 10) / 10);
  }

  setOn(on: boolean): void {
    this.command('power', 'Boolean.Set', on);
  }

  private command(role: Role, method: string, value: ShellyDataType): void {
    const key = this.keys.get(role);
    if (key === undefined) {
      this.device.log.warn(`Shelly ${this.device.id}: the virtual thermostat's ${role} component "${this.config[role]}" was not found - cannot set it.`);
      return;
    }
    void shellyFetch(this.device.shelly, this.device.log, this.device.host, this.device.port, method, { id: Number(key.split(':')[1]), value: value as number | boolean });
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
      if (!component || component.key === this.keys.get(role) || isFahrenheit(component)) continue;
      this.keys.set(role, component.key);
      if (role === 'target') {
        const { min, max } = component.config ?? {};
        const usable = isValidNumber(min, 0, 100) && isValidNumber(max, 0, 100) && min < max && isValidNumber(component.status?.value, min, max);
        if (usable) {
          this.setValue('min_C', min);
          this.setValue('max_C', max);
        }
      }
      if (isValidObject(component.status)) this.report(component.key, component.status);
    }
  }

  /** Applies a component's status. */
  private report(key: string, status: ShellyData): void {
    const { value } = status;
    if (value === undefined || value === null) return;
    for (const [role, roleKey] of this.keys) if (roleKey === key) this.setValue(ROLES[role].property, value);
    // Without a component that tells, it heats while it is on and below the target.
    if (this.config.heating === undefined) {
      const [current, target] = [this.getValue('current_C'), this.getValue('target_C')];
      this.setValue('heating', this.getValue('on') === true && isValidNumber(current) && isValidNumber(target) && current < target);
    }
  }
}
