import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig, type Config } from './config.js';
import { atomicWrite, withFileLock } from './state.js';

export const OVERRIDABLE = [
  'OSWIKI_MAX_BUY_ETH',
  'OSWIKI_MAX_BUY_APE',
  'OSWIKI_DAILY_MAX_ETH',
  'OSWIKI_DAILY_MAX_APE',
  'OSWIKI_DAILY_MAX_SEND_ETH',
  'OSWIKI_DAILY_MAX_SEND_APE',
  'OSWIKI_DAILY_MAX_SELL_ETH',
  'OSWIKI_DAILY_MAX_SELL_APE',
  'OSWIKI_DAILY_MAX_BELOW_FLOOR_ETH',
  'OSWIKI_DAILY_MAX_BELOW_FLOOR_APE',
  'OSWIKI_MIN_LIST_FLOOR_PCT',
  'OSWIKI_MAX_TRADES_PER_DAY',
  'OSWIKI_MAX_CANCELS_PER_DAY',
  'OSWIKI_DRY_RUN',
  'OSWIKI_CONFIRM_MODE',
  'OSWIKI_ALLOWED_COLLECTIONS',
  'OSWIKI_BLOCKED_COLLECTIONS',
  'OSWIKI_TRUSTED_COLLECTIONS',
] as const;

export type OverridableKey = typeof OVERRIDABLE[number];
export type Overrides = Partial<Record<OverridableKey, string>>;

const SETTINGS_VERSION = 1;
const UNKEYED = createHash('sha256').update('oswiki-sign/settings/unkeyed').digest();
const VALUE_RE = /^[0-9A-Za-z.,]{0,8000}$/;

export function settingsMacKey(stateKey: Uint8Array | undefined): Buffer {
  return stateKey ? createHmac('sha256', stateKey).update('oswiki-sign/settings-mac/v1').digest() : UNKEYED;
}

export function settingsFile(stateDir: string): string {
  return join(stateDir, 'settings.json');
}

/** With `rev` the text the second MAC covers; without, the text of the first, which versions before the revision count check too. */
function body(overrides: Overrides, rev?: number): string {
  const sorted = Object.fromEntries(OVERRIDABLE.filter(key => overrides[key] !== undefined).map(key => [key, overrides[key]]));
  return JSON.stringify(rev === undefined ? { v: SETTINGS_VERSION, env: sorted } : { v: SETTINGS_VERSION, rev, env: sorted });
}

function mac(key: Uint8Array, text: string): string {
  return createHmac('sha256', key).update(text).digest('hex');
}

/** `rev` counts the approved changes: 0 for no file and for a file from before the count. */
export type ReadResult = { overrides: Overrides; warning: string | null; rev: number; missing: boolean };

/** A file whose MAC does not verify (edited by hand, or written for another wallet) is ignored, never trusted. */
export function readOverrides(stateDir: string, macKey: Uint8Array): ReadResult {
  let raw: string;
  try {
    raw = readFileSync(settingsFile(stateDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { overrides: {}, warning: null, rev: 0, missing: true };
    return { overrides: {}, warning: 'WARNING: ~/.oswiki-sign/settings.json could not be read, so the limits changed from the chat are ignored; the setup/env values apply.', rev: 0, missing: false };
  }
  const ignored: ReadResult = { overrides: {}, warning: 'WARNING: ~/.oswiki-sign/settings.json failed its integrity check, so the limits changed from the chat are ignored; the setup/env values apply.', rev: 0, missing: false };
  let parsed: { v?: unknown; env?: unknown; mac?: unknown; rev?: unknown; mac2?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return ignored;
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.v !== SETTINGS_VERSION || typeof parsed.mac !== 'string' || parsed.env === null || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) return ignored;
  const env = parsed.env as Record<string, unknown>;
  const overrides: Overrides = {};
  for (const [key, value] of Object.entries(env)) {
    if (!(OVERRIDABLE as readonly string[]).includes(key) || typeof value !== 'string' || !VALUE_RE.test(value)) return ignored;
    overrides[key as OverridableKey] = value;
  }
  if (!sameMac(parsed.mac, mac(macKey, body(overrides)))) return ignored;
  if (parsed.rev === undefined && parsed.mac2 === undefined) return { overrides, warning: null, rev: 0, missing: false };
  const rev = parsed.rev;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || typeof parsed.mac2 !== 'string' || !sameMac(parsed.mac2, mac(macKey, body(overrides, rev)))) return ignored;
  return { overrides, warning: null, rev, missing: false };
}

function sameMac(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `rev` is one above the file it replaces; a running signer never goes back to a lower one. */
export function writeOverrides(stateDir: string, macKey: Uint8Array, overrides: Overrides, rev = 1): void {
  const text = body(overrides);
  atomicWrite(stateDir, settingsFile(stateDir), `${text.slice(0, -1)},"mac":"${mac(macKey, text)}","rev":${rev},"mac2":"${mac(macKey, body(overrides, rev))}"}`);
}

/** For a wallet that was replaced: its file is signed with a key no signer started from now on holds. */
export function clearOverrides(stateDir: string): void {
  rmSync(settingsFile(stateDir), { force: true });
}

/** Setup's reset: a signed file without changes, one count above the one it replaces, so a running signer takes it as the newest. */
export function resetOverrides(stateDir: string, macKey: Uint8Array): void {
  writeOverrides(stateDir, macKey, {}, readOverrides(stateDir, macKey).rev + 1);
}

export const SETTINGS_KEPT_WARNING = 'WARNING: ~/.oswiki-sign/settings.json is gone, older than the one this signer last read, could not be read or failed its integrity check, so it is ignored and the settings that were in force before it changed stay in force. An approved update_limits change writes it anew.';

export class SettingsOlderError extends Error {
  constructor() {
    super('~/.oswiki-sign/settings.json is older than the settings this oswiki-sign runs with (an old copy was put back, or the file was deleted and written again), so this change was not applied and the file was left as it is. Nothing was changed. Restart the AI client to take the file as it is now, check the values with wallet_status, then make the change again.');
    this.name = 'SettingsOlderError';
  }
}

export class SettingsChangedError extends Error {
  constructor() {
    super('The settings were changed from another AI client or by setup while the dialog was open, so this change was not applied. Nothing was changed. Call update_limits again to see the values now in force.');
    this.name = 'SettingsChangedError';
  }
}

/** Effective config = env (setup) values overridden by the verified chat changes in settings.json. */
export class SettingsStore {
  private readonly lockFile: string;
  overrides: Overrides = {};
  warning: string | null = null;
  private rev = 0;

  constructor(private readonly baseEnv: NodeJS.ProcessEnv, private readonly stateDir: string, private readonly macKey: Uint8Array) {
    this.lockFile = join(stateDir, 'settings.lock');
  }

  static fromEnv(env: NodeJS.ProcessEnv, stateKey?: Uint8Array): SettingsStore {
    const base = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('OSWIKI_') && key !== 'OSWIKI_WALLET_KEY'));
    return new SettingsStore(base, loadConfig(base).stateDir, settingsMacKey(stateKey));
  }

  /** Loads the env config, then applies the overrides; overrides that no longer parse are dropped with a warning. */
  load(): Config {
    const base = loadConfig(this.baseEnv);
    const read = readOverrides(this.stateDir, this.macKey);
    this.warning = read.warning;
    try {
      const config = loadConfig({ ...this.baseEnv, ...read.overrides });
      this.overrides = read.overrides;
      this.rev = read.rev;
      return config;
    } catch {
      this.overrides = {};
      this.warning = 'WARNING: ~/.oswiki-sign/settings.json holds a value that is no longer valid, so the limits changed from the chat are ignored; the setup/env values apply.';
      return base;
    }
  }

  /**
   * Reads the file again in a running process. Only a newer approved change replaces the settings in force: a file that fails
   * its check, an older one put back, or the file taken away while it held changes keeps them, so none of these can loosen a limit.
   */
  reload(inForce: Config): Config {
    const read = readOverrides(this.stateDir, this.macKey);
    try {
      if (read.warning !== null) throw new Error(read.warning);
      if (this.wentBack(read)) throw new Error('older settings');
      const config = loadConfig({ ...this.baseEnv, ...read.overrides });
      this.overrides = read.overrides;
      this.rev = read.rev;
      this.warning = null;
      return config;
    } catch {
      this.warning ??= SETTINGS_KEPT_WARNING;
      return inForce;
    }
  }

  /** The file is gone although this signer holds changes from it, or holds fewer approved changes than this signer has read. */
  private wentBack(read: ReadResult): boolean {
    return read.missing ? this.rev > 0 || Object.keys(this.overrides).length > 0 : read.rev < this.rev;
  }

  preview(next: Overrides): Config {
    return loadConfig({ ...this.baseEnv, ...next });
  }

  envValue(key: OverridableKey): string | undefined {
    return this.overrides[key] ?? this.baseEnv[key];
  }

  /** `base` is what `next` was built on. A signed file is never written over unseen: not one another client changed since then, not an older one. One that fails its check is. */
  save(next: Overrides, base: Overrides): Config {
    return withFileLock(this.stateDir, this.lockFile, () => {
      const config = this.preview(next);
      const read = readOverrides(this.stateDir, this.macKey);
      if (read.warning === null && !read.missing && read.rev < this.rev) throw new SettingsOlderError();
      if (read.warning === null && !this.wentBack(read) && body(read.overrides) !== body(base)) throw new SettingsChangedError();
      const rev = Math.max(read.rev, this.rev) + 1;
      writeOverrides(this.stateDir, this.macKey, next, rev);
      this.overrides = next;
      this.rev = rev;
      this.warning = null;
      return config;
    });
  }
}

