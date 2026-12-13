import {isImportPayload} from '../lib/storage-schema';
import {requireEncryptedCredentials} from './credential-policy';
import { handleCaptureTrace } from './capture-trace';
import { handleInlineUnlock, isInlineUnlockMessage } from './inline-unlock';
import { vaultStatus, setupVault, unlockVault, lockVault, changeVaultPassword, exportVault, protectVault, restoreVault } from './vault';
import { authorizePageMessage, classifyMessage, contentContext, summarizeForContent } from '../lib/message-policy';
import {
  getStored,
  upsertProfile,
  deleteProfile,
  addBlacklist,
  removeBlacklist,
  importProfiles,
  clearAll,
  getGeneration,
  touchProfile, recordUsage, USAGE_MARKER, type Usage,
  PENDING_KEY,
  KEY,
  GENERATION_KEY,
} from '../lib/storage';
import { cleanupPending, handlePending } from './pending';
import type { Message } from '../lib/types';

let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
};

// Register listeners below synchronously, while all handlers wait for storage
// isolation. Only old test doubles omit these Chrome 120+ methods.
const storageReady = Promise.all([chrome.storage.local, chrome.storage.session].map(async area => {
  if (typeof area.setAccessLevel === 'function') await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}));
void storageReady.catch(() => {});

const recent = new Map<string, Usage>();
function scheduleUsage(id: string, version: number, generation: string): void {
  const enqueue = recent.size === 0;
  recent.set(id, { generation, version, time: Date.now() });
  if (!enqueue) return;
  // The worker queue runs this after the response is prepared. Persist only
  // metadata, re-reading the latest records so unrelated edits cannot be lost.
  void serial(async () => {
    const batch = new Map(recent);
    recent.clear();
    await recordUsage(batch);
  }).catch(() => { /* Optional recency must never prevent filling. */ });
}

async function authorizeResponse(generation: string): Promise<void> {
  const status = await vaultStatus();
  if (await getGeneration() !== generation) throw Error('数据已清空或更新，请刷新后重试');
  if (!status.unlocked || (status.enabled && (status.expiresAt === null || Date.now() >= status.expiresAt)))
    throw Error('密码库已锁定，请重新解锁');
}

async function profilesResponse(
  extra: Record<string, unknown> = {},
): Promise<unknown> {
  const generation = await getGeneration();
  const s = await getStored();
  await authorizeResponse(generation);
  return {
    type: 'qf.profiles',
    profiles: s.profiles,
    blacklist: s.blacklist,
    generation,
    ...extra,
  };
}
async function handle(
  msg: Message,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  await storageReady;
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string')
    throw Error('消息格式不正确');
  if (isInlineUnlockMessage(msg.type)) return handleInlineUnlock(msg, sender, broadcastDataChanged);
  if (msg.type === 'qf.trace_status' || msg.type === 'qf.trace_read' || msg.type === 'qf.trace_set' || msg.type === 'qf.trace_event')
    return handleCaptureTrace(msg, sender);
  const realm = classifyMessage(msg.type);
  if (realm === 'page') authorizePageMessage(sender, msg.type);
  else if (realm === 'content') contentContext(sender);
  else throw Error('不支持的消息类型');
  const generation = await getGeneration();
  const reads = new Set([
    'qf.get_profiles',
    'qf.content_profiles',
    'qf.export',
    'qf.export_raw',
    'qf.pending_get',
    'qf.pending_drop',
    'qf.capture_begin',
    'qf.pending_put',
    'qf.vault_status', 'qf.vault_setup', 'qf.vault_unlock', 'qf.vault_lock',
    'qf.vault_change', 'qf.vault_export', 'qf.vault_protect', 'qf.vault_restore',
  ]);
  if (!reads.has(msg.type) && msg.generation !== generation)
    throw Error('数据已清空或更新，请刷新后重试');
  switch (msg.type) {
    case 'qf.vault_status':
      return { type: 'qf.vault_status', ...await vaultStatus(), generation: await getGeneration() };
    case 'qf.vault_setup':
      await setupVault(msg.password);
      return { type: 'qf.vault_status', ...await vaultStatus(), generation: await getGeneration() };
    case 'qf.vault_unlock':
      await unlockVault(msg.password);
      await broadcastDataChanged();
      return { type: 'qf.vault_status', ...await vaultStatus(), generation: await getGeneration() };
    case 'qf.vault_lock':
      await lockVault();
      return { type: 'qf.vault_status', ...await vaultStatus(), generation: await getGeneration() };
    case 'qf.vault_change': {
      const warning = await changeVaultPassword(msg.oldPassword, msg.newPassword);
      return { type: 'qf.vault_status', ...await vaultStatus(), generation: await getGeneration(), warning };
    }
    case 'qf.vault_protect':
      return { type: 'qf.vault_export', envelope: await protectVault(msg.envelope, msg.password), generation };
    case 'qf.vault_export':
      return { type: 'qf.vault_export', envelope: await exportVault(msg.recovery === true, msg.forensic === true), generation };
    case 'qf.vault_restore':
      await restoreVault(msg.envelope, msg.password, {protection:msg.protection, confirmed:msg.confirmed === true});
      return { type: 'qf.vault_status', ...await vaultStatus(), generation: await getGeneration() };
    case 'qf.get_profiles':
      return profilesResponse();
    case 'qf.content_profiles': {
      const { origin } = contentContext(sender);
      const summary = summarizeForContent(await getStored(), origin);
      await authorizeResponse(generation);
      return { type: 'qf.profiles', ...summary, generation };
    }
    case 'qf.fill_profile': {
      const { origin } = contentContext(sender);
      if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 256) throw Error('记录 ID 不正确');
      const profile = (await getStored()).profiles.find(p => p.id === msg.id);
      if (!profile || (profile.kind === 'login' && profile.url !== origin)) throw Error('记录不存在或不属于此页面');
      await authorizeResponse(generation);
      scheduleUsage(profile.id, profile.updatedAt, generation);
      return { type: 'qf.profile', profile, generation };
    }
    case 'qf.export_raw':
      return {
        type: 'qf.raw',
        raw: (await chrome.storage.local.get(KEY))[KEY] ?? null,
        generation,
      };
    case 'qf.capture_begin':
    case 'qf.pending_put':
    case 'qf.pending_get': {
      const response = await handlePending(msg, sender, generation);
      await authorizeResponse(generation);
      return response;
    }
    case 'qf.pending_drop':
    case 'qf.pending_save':
    case 'qf.pending_blacklist':
      return handlePending(msg, sender, generation);
    case 'qf.update_profile':
      await requireEncryptedCredentials([msg.profile]);
      if (msg.create !== true && !(msg.create === false && Number.isFinite(msg.expectedUpdatedAt)))
        throw Error('缺少编辑版本，请刷新后重试');
      await upsertProfile(msg.profile, msg);
      return profilesResponse();
    case 'qf.touch_profile':
      await touchProfile(msg.id);
      return { type: 'qf.ok', generation };
    case 'qf.delete_profile':
      await deleteProfile(msg.id, msg.expectedUpdatedAt);
      return profilesResponse();
    case 'qf.add_blacklist':
      await addBlacklist(msg.origin);
      return profilesResponse();
    case 'qf.remove_blacklist':
      await removeBlacklist(msg.origin);
      return profilesResponse();
    case 'qf.clear_all':
      await clearAll();
      return profilesResponse();
    case 'qf.export': {
      const { profiles } = await getStored();
      await authorizeResponse(generation);
      return {
        version: 1,
        exportedAt: Date.now(),
        profiles,
        generation,
      };
    }
    case 'qf.import': {
      if (!isImportPayload(msg.payload))
        throw Error('导入格式不正确');
      await requireEncryptedCredentials(msg.payload.profiles);
      const { imported, rejected } = await importProfiles(msg.payload.profiles);
      return profilesResponse({ imported, rejected });
    }
    default:
      throw Error('不支持的消息类型');
  }
}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  serial(() => handle(msg as Message, sender))
    .then(sendResponse)
    .catch((err) =>
      sendResponse({
        type: 'qf.error',
        message: err instanceof Error ? err.message : '操作失败',
      }),
    );
  return true;
});
chrome.runtime.onInstalled.addListener(() => {
  void serial(async () => {
    await storageReady;
    await chrome.storage.local.remove(PENDING_KEY);
    await cleanupPending();
  }).catch(() => {});
});
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === 'qf.vault-lock')
    void serial(async () => { await storageReady; await vaultStatus(); }).catch(() => {});
  if (alarm.name.startsWith('qf.pending:'))
    void serial(async () => { await storageReady; await cleanupPending(); }).catch(
      () => {},
    );
});
async function broadcastDataChanged(): Promise<void> {
  await storageReady;
  if (typeof chrome.tabs?.query !== 'function' || typeof chrome.tabs.sendMessage !== 'function') return;
  const status = await vaultStatus();
  const message = { type: 'qf.data_changed', generation: await getGeneration(), locked: !status.unlocked };
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter(tab => Number.isSafeInteger(tab.id) && tab.id! >= 0).map(async tab => {
    try { await chrome.tabs.sendMessage(tab.id!, message, { frameId: 0 }); } catch { /* A tab may have no content script. */ }
  }));
}
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes[GENERATION_KEY])
    void serial(async () => { await storageReady; await cleanupPending(); }).catch(() => {});
  if (area === 'local' && ((changes[KEY] && !changes[USAGE_MARKER]) || changes[GENERATION_KEY]))
    void serial(broadcastDataChanged).catch(() => {});
});
chrome.tabs?.onRemoved.addListener((tabId) => {
  void serial(async () => {
    await storageReady;
    await cleanupPending(tabId);
  }).catch(() => {});
});
