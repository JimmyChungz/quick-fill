import { contentContext } from '../lib/message-policy';
import { PENDING_TTL_MS, type PendingResponse } from '../lib/pending';
import { addBlacklist, getGeneration, getStored, isProfile, upsertProfile } from '../lib/storage';
import type { LoginProfile, Message, PendingCredential, Stored } from '../lib/types';
import { requireEncryptedCredentials } from './credential-policy';

const RECORDS = 'qf.pending.v2', PERMITS = 'qf.capture-permits', RECEIPTS = 'qf.receipts';
const CLEANUP = 'qf.pending:cleanup';
type PendingMessage = Extract<Message, { type: 'qf.capture_begin' | `qf.pending_${string}` }>;
type Permit = Pick<PendingCredential, 'id' | 'tabId' | 'origin' | 'generation' | 'createdAt'>;
type Receipt = Permit & (
  | { action: 'qf.pending_drop' | 'qf.pending_save' | 'qf.pending_blacklist' }
  | { action: 'qf.pending_put'; reason: NonNullable<PendingResponse['reason']> }
);
type State = {
  records: Record<string, PendingCredential>;
  permits: Record<string, Permit>;
  receipts: Record<string, Receipt>;
};

function validId(id: string): boolean {
  return typeof id === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(id);
}

function validCandidate(id: string, c: Pick<PendingCredential, 'origin' | 'username' | 'password'>): boolean {
  return !!c.password && isProfile({
    id, kind: 'login', url: c.origin, username: c.username, password: c.password, updatedAt: Date.now(),
  });
}

// One alarm covers focus-only permits, candidates and credential-free receipts.
// All transitions (including alarm and tab events) share the worker's serial queue.
async function commit({ records, permits, receipts }: State): Promise<void> {
  const entries = [...Object.values(records), ...Object.values(permits), ...Object.values(receipts)];
  if (!entries.length) {
    await chrome.storage.session.remove([RECORDS, PERMITS, RECEIPTS]);
    await chrome.alarms.clear?.(CLEANUP);
    return;
  }
  const when = entries.reduce((time, item) => Math.min(time, item.createdAt + PENDING_TTL_MS), Infinity);
  await chrome.alarms.create(CLEANUP, { when });
  // Consume the permit and replace the candidate with its receipt in the
  // same write. Removing empty containers afterwards is only housekeeping.
  await chrome.storage.session.set({ [RECORDS]: records, [PERMITS]: permits, [RECEIPTS]: receipts });
  const empty = [!Object.keys(records).length && RECORDS, !Object.keys(permits).length && PERMITS,
    !Object.keys(receipts).length && RECEIPTS].filter((key): key is string => !!key);
  if (empty.length) await chrome.storage.session.remove(empty);
}

async function load(generation: string, removedTab?: number, reschedule = false): Promise<State> {
  let dirty = false;
  const now = Date.now();
  async function read<T extends Permit>(key: string, valid: (id: string, item: T) => boolean): Promise<Record<string, T>> {
    const raw = (await chrome.storage.session.get(key))[key];
    const map: Record<string, T> = Object.create(null);
    for (const [id, item] of Object.entries(raw ?? {}) as [string, T][]) {
      if (item && validId(item.id) && Number.isSafeInteger(item.tabId) && item.tabId >= 0 &&
          item.tabId !== removedTab && item.generation === generation && Number.isFinite(item.createdAt) &&
          item.createdAt <= now && now - item.createdAt < PENDING_TTL_MS && valid(id, item))
        map[id] = item;
      else dirty = true;
    }
    return map;
  }
  const [records, permits, receipts] = await Promise.all([
    read<PendingCredential>(RECORDS, (id, p) => id === p.id && validCandidate(id, p)),
    read<Permit>(PERMITS, (key, p) => key === String(p.tabId)),
    read<Receipt>(RECEIPTS, (id, r) => id === r.id),
  ]);
  const state = { records, permits, receipts };
  if (dirty || reschedule) await commit(state);
  return state;
}

export async function cleanupPending(removedTab?: number): Promise<void> {
  await load(await getGeneration(), removedTab, removedTab === undefined);
}

function decide(stored: Stored, candidate: Pick<PendingCredential, 'origin' | 'username' | 'password'>):
    { reason?: PendingResponse['reason']; existing?: LoginProfile } {
  if (stored.blacklist.includes(candidate.origin)) return { reason: 'blacklisted' };
  const logins = stored.profiles.filter((p): p is LoginProfile => p.kind === 'login' && p.url === candidate.origin);
  if (logins.some(p => p.username === candidate.username && p.password === candidate.password)) return { reason: 'unchanged' };
  const same = logins.filter(p => candidate.username !== '' && p.username === candidate.username);
  return { existing: same.length === 1 ? same[0] : undefined };
}

function describe(generation: string, p?: PendingCredential, reason?: PendingResponse['reason']): PendingResponse {
  if (!p) return { type: 'qf.pending', pending: null, generation, reason };
  const { id, origin, username, createdAt } = p;
  return {
    type: 'qf.pending', generation, pending: { id, origin, username, generation, createdAt },
    existing: p.targetId ? { id: p.targetId } : undefined,
  };
}

async function save(p: PendingCredential, stored: Stored): Promise<void> {
  const { origin, username, password } = p;
  const profile: LoginProfile = {
    id: p.targetId ?? `capture-${p.id}`, kind: 'login', url: origin, username, password, updatedAt: Date.now(),
  };
  await requireEncryptedCredentials([profile]);
  if (stored.blacklist.includes(origin)) throw Error('此站已设置为永不保存，未保存此候选');
  const logins = stored.profiles.filter((x): x is LoginProfile => x.kind === 'login' && x.url === origin);
  if (logins.some(x => x.username === username && x.password === password)) return;
  if (p.targetId && !logins.some(x => x.id === p.targetId && x.updatedAt === p.targetUpdatedAt))
    throw Error('账号已在其他页面修改，请重新提交以确认更新');
  if (!p.targetId && username !== '' && logins.some(x => x.username === username))
    throw Error('同名账号已变化，请重新提交以确认');
  await upsertProfile(profile, { create: !p.targetId, expectedUpdatedAt: p.targetUpdatedAt });
}

export async function handlePending(msg: PendingMessage, sender: chrome.runtime.MessageSender, generation: string) {
  const { tabId, origin } = contentContext(sender);
  const owns = (item: Permit) => item.tabId === tabId && item.origin === origin;
  const ack = { type: 'qf.ok', generation };
  if (msg.type !== 'qf.pending_get' && !validId(msg.id)) throw Error('候选 ID 不正确');
  // A close can safely acknowledge absence after expiry, lock or replacement.
  // It must never revoke a live operation belonging to another sender.
  const stored = msg.type === 'qf.pending_drop' ? undefined : await getStored();
  const state = await load(generation);
  const { records, permits, receipts } = state;
  if (msg.type === 'qf.pending_get') {
    const p = Object.values(records).find(owns);
    if (!p) return describe(generation);
    const { reason } = decide(stored!, p);
    if (!reason) return describe(generation, p);
    delete records[p.id];
    await commit(state);
    return describe(generation, undefined, reason);
  }
  const { id } = msg;
  const prior = records[id], receipt = receipts[id], permit = permits[tabId];
  if ((prior && !owns(prior)) || (receipt && !owns(receipt))) throw Error('候选 ID 冲突');
  if (receipt) {
    if (receipt.action === 'qf.pending_put' && msg.type === 'qf.pending_put')
      return describe(generation, undefined, receipt.reason);
    if (receipt.action === msg.type || msg.type === 'qf.pending_drop') return ack;
    throw Error('此候选已处理，请重新提交登录');
  }
  // An early focus can precede the initial generation read. Bind it here;
  // clearing the vault removes the permit before any subsequent put.
  if (msg.type === 'qf.capture_begin') {
    if (msg.generation !== '0' && msg.generation !== generation) throw Error('数据已更新，请重新聚焦');
    if (prior || (permit?.id === id && owns(permit))) return ack;
    permits[tabId] = { id, tabId, origin, generation, createdAt: Date.now() };
    await commit(state);
    return ack;
  }
  const permitted = permit?.id === id && owns(permit);
  if (msg.type === 'qf.pending_put') {
    const c = msg.candidate;
    if (c?.origin !== origin || !validCandidate(id, c)) throw Error('候选格式不正确');
    if (!prior && !permitted) throw Error('捕获已过期或数据已清空，请重新聚焦并提交');
    if (prior && (prior.username !== c.username || prior.password !== c.password)) throw Error('候选 ID 冲突');
    if (permitted) delete permits[tabId];
    const { reason, existing } = decide(stored!, c);
    for (const p of Object.values(records)) if (p.tabId === tabId) delete records[p.id];
    if (reason) {
      receipts[id] = {id, tabId, origin, generation, createdAt:Date.now(), action:'qf.pending_put', reason};
      await commit(state);
      return describe(generation, undefined, reason);
    }
    const p = prior ?? {
      id, tabId, origin, generation, createdAt: Date.now(), username: c.username, password: c.password,
      targetId: existing?.id, targetUpdatedAt: existing?.updatedAt,
    };
    records[id] = p;
    await commit(state);
    return describe(generation, p);
  }
  if (msg.type === 'qf.pending_drop') {
    if (!prior && !permitted) return ack;
  } else {
    if (!prior) throw Error('候选已过期、已清空或不属于此页面');
    if (msg.type === 'qf.pending_save') await save(prior, stored!);
    else await addBlacklist(origin);
  }
  if (permitted) {
    delete permits[tabId];
    // Closing the failed preparation of a newer submission in this tab
    // also closes the previous same-origin card it superseded.
    if (msg.type === 'qf.pending_drop' && !prior)
      for (const candidate of Object.values(records)) if (owns(candidate)) delete records[candidate.id];
  }
  delete records[id];
  receipts[id] = { id, tabId, origin, generation, createdAt: Date.now(), action: msg.type };
  await commit(state);
  return ack;
}
