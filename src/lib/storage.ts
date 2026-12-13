import {readVaultData, writeVaultData, prepareVaultWrite, vaultStatus} from '../background/vault';
import type { Stored, Profile, LoginProfile } from './types';
import { normalizeOrigin } from './origin';
import {PENDING_KEY, GENERATION_KEY, MAX_IMPORT, emptyStored, isProfile, validateStored, validOrigin, sanitizeProfile} from './storage-schema';
export {KEY, PENDING_KEY, GENERATION_KEY, MAX_IMPORT, emptyStored, isProfile, validateStored} from './storage-schema';

/** Reject damaged local records, and return fresh, normalized objects. */
export async function getStored(): Promise<Stored> {
  return validateStored(await readVaultData());
}

export async function setStored(s: Stored): Promise<void> {
  await writeVaultData(s);
}

/**
 * Every mutation runs through this chain.
 *
 * Four surfaces write through the same store (content script, popup, options,
 * service worker) and every mutation is a read-modify-write, so two overlapping
 * cycles used to lose one of the writes outright. Serialising costs nothing:
 * the service worker is single-threaded anyway.
 */
let writeChain: Promise<unknown> = Promise.resolve();
function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => undefined);
  return run;
}

export async function getProfiles(): Promise<Profile[]> {
  return (await getStored()).profiles;
}

/** Keep normal content versions increasing without trapping legacy huge timestamps. */
function nextContentTime(previous: number, incoming: number): number {
  const next = Math.max(Date.now(), previous + 1, incoming);
  // Some old valid finite numbers cannot represent +1. A current timestamp
  // still invalidates their old edit token without rejecting the whole store.
  return next === previous ? Date.now() : next;
}

export function upsertProfile(
  profile: Profile,
  options: {
    patch?: boolean;
    create?: boolean;
    expectedUpdatedAt?: number;
  } = {},
): Promise<Stored> {
  return withWriteLock(async () => {
    if (!isProfile(profile)) {
      throw new Error('记录格式不正确');
    }
    const s = await getStored();
    const next = sanitizeProfile(profile);
    const i = s.profiles.findIndex((p) => p.id === next.id);
    const previous = s.profiles[i];
    if (!previous && (options.create === false || options.expectedUpdatedAt !== undefined))
      throw new Error('记录已删除，请刷新后重试');
    if (previous && (options.create === false || options.expectedUpdatedAt !== undefined) &&
        previous.updatedAt !== options.expectedUpdatedAt)
      throw new Error('记录已在其他页面更新，请刷新后重试');
    // A create retry is a full draft, never a patch against a newer record.
    if (!options.create && options.patch && next.kind === 'identity' && previous?.kind === 'identity')
      next.fields = { ...previous.fields, ...next.fields };
    if (next.kind === 'identity') {
      for (const k of Object.keys(next.fields) as Array<
        keyof typeof next.fields
      >)
        if (next.fields[k] === '') delete next.fields[k];
    }
    if (i < 0 && s.profiles.length >= MAX_IMPORT)
      throw new Error('记录数量已达上限');
    if (previous) {
      if (options.create) {
        if (sameContent(previous, next)) return s;
        throw new Error('此 ID 的记录已存在且内容不同，请刷新后重试');
      }
      if (next.kind !== previous.kind) throw new Error('记录类型不匹配，请刷新后重试');
      // The worker owns content versions; same-millisecond edits must differ.
      next.updatedAt = nextContentTime(previous.updatedAt, next.updatedAt);
      if (previous.lastUsedAt === undefined) delete next.lastUsedAt;
      else next.lastUsedAt = previous.lastUsedAt;
      s.profiles[i] = next;
    }
    else s.profiles.push(next);
    await setStored(s);
    return s;
  });
}

export function deleteProfile(id: string, expectedUpdatedAt?: number): Promise<Stored> {
  return withWriteLock(async () => {
    const s = await getStored();
    const index = s.profiles.findIndex(p => p.id === id);
    if (index < 0) throw new Error('记录已删除，请刷新后重试');
    if (s.profiles[index]!.updatedAt !== expectedUpdatedAt)
      throw new Error('记录已在其他页面更新，请刷新后重试');
    s.profiles.splice(index, 1);
    await setStored(s);
    return s;
  });
}

export function addBlacklist(origin: string): Promise<Stored> {
  return withWriteLock(async () => {
    const key = normalizeOrigin(origin) || origin;
    if (!validOrigin(key)) throw new Error('站点地址不正确');
    const s = await getStored();
    if (!s.blacklist.includes(key)) s.blacklist.push(key);
    await setStored(s);
    return s;
  });
}

export async function isBlacklisted(origin: string): Promise<boolean> {
  const key = normalizeOrigin(origin) || origin;
  const { blacklist } = await getStored();
  return blacklist.includes(key);
}

export function clearAll(): Promise<void> {
  return withWriteLock(async () => {
    // Reject a locked/unreadable encrypted primary before touching its backups.
    // Legacy raw data remains explicitly clearable without implicit migration.
    await readVaultData();
    const updates = await prepareVaultWrite(emptyStored(), {rotateBackup:false});
    // Revoke stale callers before cleanup. Empty-primary commit is the final
    // await: a crash after it must not leave old recovery/capture secrets.
    // An interrupted earlier clear may retain the old primary and require retry.
    await chrome.storage.local.set({[GENERATION_KEY]:crypto.randomUUID(), 'qf.clear-interrupted': true});
    await chrome.storage.session?.remove(['qf.pending.v2','qf.capture-permits','qf.receipts','qf.inline-unlock.v1']);
    await chrome.storage.local.remove(['qf.vault.backup.v1','qf.vault.corrupt-backup.v1',PENDING_KEY]);
    await chrome.storage.local.set({...updates, 'qf.clear-interrupted': false});
  });
}

export async function getGeneration(): Promise<string> {
  const value = (await chrome.storage.local.get(GENERATION_KEY))[
    GENERATION_KEY
  ];
  if (value === undefined) return '0';
  if (typeof value !== 'string') throw new Error('数据代次损坏，已停止写入');
  return value;
}

export function touchProfile(id: string): Promise<void> {
  return withWriteLock(async () => {
    const s = await getStored();
    const p = s.profiles.find((p) => p.id === id);
    if (!p) return;
    p.lastUsedAt = Date.now();
    await writeVaultData(s, {rotateBackup:false});
  });
}

export const USAGE_MARKER = 'qf.usage-update';
export type Usage = {generation: string; version: number; time: number};

export function recordUsage(batch: Map<string, Usage>): Promise<void> {
  return withWriteLock(async () => {
    const generation = await getGeneration();
    const stored = await getStored();
    let changed = false;
    for (const profile of stored.profiles) {
      const use = batch.get(profile.id);
      if (!use || use.generation !== generation || use.version !== profile.updatedAt) continue;
      profile.lastUsedAt = use.time;
      changed = true;
    }
    if (!changed) return;
    const updates = await prepareVaultWrite(stored, {rotateBackup:false});
    if (generation !== await getGeneration()) return;
    const status = await vaultStatus();
    if (!status.unlocked || (status.expiresAt !== null && Date.now() >= status.expiresAt)) return;
    // A random marker identifies a metadata-only write without persisting any record ID.
    await chrome.storage.local.set({...updates, [USAGE_MARKER]:crypto.randomUUID()});
  });
}

export function removeBlacklist(origin: string): Promise<Stored> {
  return withWriteLock(async () => {
    const s = await getStored();
    s.blacklist = s.blacklist.filter((x) => x !== normalizeOrigin(origin));
    await setStored(s);
    return s;
  });
}

export type ImportResult = {
  stored: Stored;
  imported: number;
  rejected: number;
};

/** Compare editable content, excluding timestamps and use metadata. */
function sameContent(a: Profile, b: Profile): boolean {
  if (a.kind === 'login' && b.kind === 'login')
    return a.url === b.url && a.username === b.username && a.password === b.password;
  if (a.kind === 'identity' && b.kind === 'identity')
    return a.label === b.label &&
      Object.keys(a.fields).length === Object.keys(b.fields).length &&
      Object.entries(a.fields).every(([key, value]) => b.fields[key as keyof typeof b.fields] === value);
  return false;
}

/**
 * Merges an export file in, last accepted row per id wins. Rows failing `isProfile` are
 * rejected and reported instead of stored.
 */
export function importProfiles(
  profiles: readonly unknown[],
): Promise<ImportResult> {
  return withWriteLock(async () => {
    const accepted: Profile[] = [];
    let rejected = 0;
    for (const p of profiles) {
      if (accepted.length >= MAX_IMPORT) {
        rejected++;
        continue;
      }
      if (!isProfile(p)) {
        rejected++;
        continue;
      }
      accepted.push(sanitizeProfile(p));
    }

    const s = await getStored();
    if (!accepted.length) return { stored: s, imported: 0, rejected };
    // A superseded row must not affect the winning row's version or recency.
    const incoming = new Map(accepted.map(p => [p.id, p] as const));
    const byId = new Map(s.profiles.map((p) => [p.id, p] as const));
    for (const p of incoming.values()) {
      const previous = byId.get(p.id);
      if (previous) {
        p.updatedAt = sameContent(previous, p)
          ? previous.updatedAt
          : nextContentTime(previous.updatedAt, p.updatedAt);
        if (previous.lastUsedAt !== undefined)
          p.lastUsedAt = Math.max(previous.lastUsedAt, p.lastUsedAt ?? 0);
      }
      byId.set(p.id, p);
    }
    if (byId.size > MAX_IMPORT) throw new Error('合并后记录数量超过上限');
    s.profiles = Array.from(byId.values());
    await setStored(s);
    return { stored: s, imported: accepted.length, rejected };
  });
}

/** Convenience for the capture pipeline. */
export function findLogin(
  stored: Stored,
  origin: string,
  username: string,
): LoginProfile | undefined {
  return stored.profiles.find(
    (p): p is LoginProfile =>
      p.kind === 'login' && p.url === origin && p.username === username,
  );
}
