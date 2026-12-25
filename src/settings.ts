import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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
const EPOCH_RE = /^[0-9a-f]{0,32}$/;

export function settingsMacKey(stateKey: Uint8Array | undefined): Buffer {
  return stateKey ? createHmac('sha256', stateKey).update('oswiki-sign/settings-mac/v1').digest() : UNKEYED;
}

export function settingsFile(stateDir: string): string {
  return join(stateDir, 'settings.json');
}

/** `rev` counts the approved changes; `epoch` is new with every reset in setup, so no running signer holds the one of a reset file. */
type Stamp = { rev: number; epoch: string };

/** With a stamp the text the second MAC covers; without, the text of the first, which versions before the stamp check too. */
function body(overrides: Overrides, stamp?: Stamp): string {
  const sorted = Object.fromEntries(OVERRIDABLE.filter(key => overrides[key] !== undefined).map(key => [key, overrides[key]]));
  return JSON.stringify(stamp === undefined ? { v: SETTINGS_VERSION, env: sorted } : { v: SETTINGS_VERSION, rev: stamp.rev, epoch: stamp.epoch, env: sorted });
}

function mac(key: Uint8Array, text: string): string {
  return createHmac('sha256', key).update(text).digest('hex');
}

/** `rev` 0 and no `epoch` stand for no file and for a file from before the stamp. */
export type ReadResult = Stamp & { overrides: Overrides; warning: string | null; missing: boolean };

/** A file whose MAC does not verify (edited by hand, or written for another wallet) is ignored, never trusted. */
export function readOverrides(stateDir: string, macKey: Uint8Array): ReadResult {
  let raw: string;
  try {
    raw = readFileSync(settingsFile(stateDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { overrides: {}, warning: null, rev: 0, epoch: '', missing: true };
    return { overrides: {}, warning: 'WARNING: ~/.oswiki-sign/settings.json could not be read, so the limits changed from the chat are ignored; the setup/env values apply.', rev: 0, epoch: '', missing: false };
  }
  const ignored: ReadResult = { overrides: {}, warning: 'WARNING: ~/.oswiki-sign/settings.json failed its integrity check, so the limits changed from the chat are ignored; the setup/env values apply.', rev: 0, epoch: '', missing: false };
  let parsed: { v?: unknown; env?: unknown; mac?: unknown; rev?: unknown; epoch?: unknown; mac2?: unknown };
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
  if (parsed.rev === undefined && parsed.epoch === undefined && parsed.mac2 === undefined) return { overrides, warning: null, rev: 0, epoch: '', missing: false };
  const { rev, epoch } = parsed;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || typeof epoch !== 'string' || !EPOCH_RE.test(epoch)) return ignored;
  if (typeof parsed.mac2 !== 'string' || !sameMac(parsed.mac2, mac(macKey, body(overrides, { rev, epoch })))) return ignored;
  return { overrides, warning: null, rev, epoch, missing: false };
}

function sameMac(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `rev` is one above the file it replaces; a running signer never goes back to a lower one. */
export function writeOverrides(stateDir: string, macKey: Uint8Array, overrides: Overrides, rev = 1, epoch = ''): void {
  const text = body(overrides);
  atomicWrite(stateDir, settingsFile(stateDir), `${text.slice(0, -1)},"mac":"${mac(macKey, text)}","rev":${rev},"epoch":"${epoch}","mac2":"${mac(macKey, body(overrides, { rev, epoch }))}"}`);
}

/** For a wallet that was replaced: its file is signed with a key no signer started from now on holds. */
export function clearOverrides(stateDir: string): void {
  rmSync(settingsFile(stateDir), { force: true });
}

const lockFileOf = (stateDir: string) => join(stateDir, 'settings.lock');

/**
 * Setup's reset: a signed file without changes under a new epoch. A signer that is running holds another epoch and keeps the
 * settings it runs with, since the setup values it started with can be looser than both; it takes the reset at its next start.
 * `shown` is what setup showed the user: a file an AI client changed since then is left alone.
 */
export function resetOverrides(stateDir: string, macKey: Uint8Array, shown: Overrides): void {
  withFileLock(stateDir, lockFileOf(stateDir), () => {
    const read = readOverrides(stateDir, macKey);
    if (read.warning === null && !read.missing && body(read.overrides) !== body(shown)) throw new SettingsChangedError();
    writeOverrides(stateDir, macKey, {}, read.rev + 1, randomBytes(8).toString('hex'));
  });
}

export const SETTINGS_RESET_WARNING = 'WARNING: setup reset the settings changed from the chat. Until the AI client is restarted this oswiki-sign trades and sends nothing: it only shows the wallet and its orders, and cancels them.';

/** Why a trade is refused after a reset: the settings this process runs with are no longer the ones on file, and it cannot tell which of the two is stricter. */
export const SETTINGS_RESET_REFUSAL = 'Setup reset the settings changed from the chat while this oswiki-sign was running, so it trades and sends nothing until the AI client is restarted. Cancelling still works. Nothing was signed or sent. Tell the user to restart this AI client.';

export const SETTINGS_KEPT_WARNING = 'WARNING: ~/.oswiki-sign/settings.json is gone, older than the one this signer last read, could not be read or failed its integrity check, so it is ignored and the settings that were in force before it changed stay in force. An approved update_limits change writes it anew.';

export class SettingsRestartError extends Error {
  constructor() {
    super('~/.oswiki-sign/settings.json was reset by setup, or is older than the settings this oswiki-sign runs with (an old copy was put back, or the file was deleted and written again), so this change was not applied and the file was left as it is. Nothing was changed. Restart the AI client to take the file as it is now, check the values with wallet_status, then make the change again.');
    this.name = 'SettingsRestartError';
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
  /** Set by a reset in setup, for the rest of this process. */
  restartRequired = false;
  private rev = 0;
  private epoch = '';

  constructor(private readonly baseEnv: NodeJS.ProcessEnv, private readonly stateDir: string, private readonly macKey: Uint8Array) {
    this.lockFile = lockFileOf(stateDir);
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
      this.epoch = read.epoch;
      return config;
    } catch {
      this.overrides = {};
      this.warning = 'WARNING: ~/.oswiki-sign/settings.json holds a value that is no longer valid, so the limits changed from the chat are ignored; the setup/env values apply.';
      return base;
    }
  }

  /**
   * Reads the file again in a running process. Only a newer approved change replaces the settings in force: a file that fails
   * its check, an older one put back or the file taken away while it held changes keeps them, so none of these can loosen a limit.
   * After a reset by setup neither the settings in force nor the ones on file can be taken as the stricter, so `restartRequired` is set.
   */
  reload(inForce: Config): Config {
    const read = readOverrides(this.stateDir, this.macKey);
    if (this.restartRequired || this.wasReset(read)) {
      this.restartRequired = true;
      this.warning = SETTINGS_RESET_WARNING;
      return inForce;
    }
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

  /** A signed file of another epoch than the one this signer started with: setup reset the chat changes since. */
  private wasReset(read: ReadResult): boolean {
    return read.warning === null && !read.missing && read.epoch !== this.epoch;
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
      const signed = read.warning === null && !read.missing;
      if (signed && (read.epoch !== this.epoch || read.rev < this.rev)) throw new SettingsRestartError();
      if (signed && body(read.overrides) !== body(base)) throw new SettingsChangedError();
      const rev = Math.max(read.rev, this.rev) + 1;
      writeOverrides(this.stateDir, this.macKey, next, rev, this.epoch);
      this.overrides = next;
      this.rev = rev;
      this.warning = null;
      return config;
    });
  }
}

