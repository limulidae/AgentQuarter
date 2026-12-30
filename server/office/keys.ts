import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEY_ABILITIES, type Ability } from '../../protocol/v1.js';

/**
 * Office keys: how an office that someone else made gets in.
 *
 * The owner makes one key for each office on the management page and
 * says what that office may do. The key is shown once; only its hash is
 * kept (data/office-keys.json, 0600). It opens the office protocol and
 * nothing else: no /api route takes it, so it cannot change employees,
 * keys or settings, and cannot approve anything. Taking a key back ends
 * the office's open connections at once.
 *
 * Like paired devices, keys live outside the company state: a backup
 * must never carry the ability to sign in.
 */

export type KeyAbility = (typeof KEY_ABILITIES)[number];

export interface OfficeKey {
  id: string;
  name: string;
  abilities: KeyAbility[];
  createdAt: string;
  lastSeenAt: string | null;
  /** Where it last came from: a page's origin, or "app" for a program. */
  lastFrom: string | null;
  secretHash: string;
}

export type OfficeKeyInfo = Omit<OfficeKey, 'secretHash'>;

export const MAX_OFFICE_KEYS = 20;
const PREFIX = 'aqo_';

const hash = (secret: string): string => createHash('sha256').update(secret).digest('hex');

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const isAbility = (value: unknown): value is KeyAbility => KEY_ABILITIES.includes(value as KeyAbility);

/** `see` always, plus what the owner ticked. */
export const abilitiesOf = (key: Pick<OfficeKey, 'abilities'>): Ability[] => ['see', ...key.abilities];

export class OfficeKeys {
  private keys: OfficeKey[] = [];
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'office-keys.json');
    try {
      if (!existsSync(this.file)) return;
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return;
      // Field by field: a hand-edited or torn file must not make a key
      // that opens more than it should, or one without a secret.
      this.keys = parsed.flatMap((raw: unknown): OfficeKey[] => {
        if (typeof raw !== 'object' || raw === null) return [];
        const k = raw as Record<string, unknown>;
        if (typeof k.id !== 'string' || typeof k.name !== 'string') return [];
        if (typeof k.secretHash !== 'string' || !/^[0-9a-f]{64}$/.test(k.secretHash)) return [];
        return [
          {
            id: k.id,
            name: k.name.slice(0, 60),
            abilities: Array.isArray(k.abilities) ? k.abilities.filter(isAbility) : [],
            createdAt: typeof k.createdAt === 'string' ? k.createdAt : '',
            lastSeenAt: typeof k.lastSeenAt === 'string' ? k.lastSeenAt : null,
            lastFrom: typeof k.lastFrom === 'string' ? k.lastFrom : null,
            secretHash: k.secretHash,
          },
        ];
      });
    } catch {
      /* unreadable: no office key works; the owner makes new ones */
    }
  }

  private save(): void {
    mkdirSync(join(this.file, '..'), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.keys, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* Windows: mode bits are best-effort */
    }
  }

  list(): OfficeKeyInfo[] {
    return this.keys.map(({ secretHash: _hash, ...info }) => info);
  }

  /** Makes a key. The secret is in the answer and nowhere else. */
  create(
    name: string,
    abilities: readonly string[],
  ): { key: string; office: OfficeKeyInfo } | { error: string } {
    const clean = name.trim().slice(0, 60);
    if (!clean) return { error: 'Give the office a name, so that you know later which one it is.' };
    if (!abilities.every(isAbility)) return { error: 'An office can only get: read, assign.' };
    if (this.keys.length >= MAX_OFFICE_KEYS) {
      return { error: `There are already ${MAX_OFFICE_KEYS} office keys. Take one back first.` };
    }
    const key = `${PREFIX}${randomBytes(32).toString('base64url')}`;
    const record: OfficeKey = {
      id: `office-${randomBytes(6).toString('hex')}`,
      name: clean,
      abilities: KEY_ABILITIES.filter((a) => abilities.includes(a)),
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      lastFrom: null,
      secretHash: hash(key),
    };
    this.keys.unshift(record);
    this.save();
    const { secretHash: _hash, ...office } = record;
    return { key, office };
  }

  find(key: string): OfficeKey | null {
    if (!key.startsWith(PREFIX) || key.length > 200) return null;
    const presented = hash(key);
    return this.keys.find((k) => sameHash(k.secretHash, presented)) ?? null;
  }

  /** Remember when and from where a key was used, at most once a minute. */
  touch(id: string, from: string): void {
    const key = this.keys.find((k) => k.id === id);
    if (!key) return;
    const now = Date.now();
    const recent = key.lastSeenAt !== null && now - Date.parse(key.lastSeenAt) < 60_000;
    if (recent && key.lastFrom === from) return;
    key.lastSeenAt = new Date(now).toISOString();
    key.lastFrom = from.slice(0, 200);
    try {
      this.save();
    } catch {
      /* a failed note must not lock the office out */
    }
  }

  remove(id: string): OfficeKeyInfo | null {
    const index = this.keys.findIndex((k) => k.id === id);
    if (index < 0) return null;
    const [{ secretHash: _hash, ...info }] = this.keys.splice(index, 1);
    this.save();
    return info;
  }
}
