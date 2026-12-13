import {initializeVaultControls} from './vault-controls';
import { bindPasswordVisibility } from '../lib/password-visibility';
import { send, currentGeneration, setGeneration } from '../lib/messaging';
import { GENERATION_KEY, isImportPayload, isProfile, MAX_IMPORT } from '../lib/storage-schema';
import { normalizeOrigin } from '../lib/origin';
import type { Profile, LoginProfile, IdentityProfile, ExportPayload, FieldToken } from '../lib/types';
import { ALL_TOKENS, TOKEN_LABEL, isIdentityToken } from '../lib/tokens';

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;
let stateRevision = 0;
let latestRead = 0;
const maskPassword = bindPasswordVisibility($('#edit-login-password'), $('#edit-login-reveal'), '密码');
let editingLogin: LoginProfile | undefined;
let editingIdentity: IdentityProfile | undefined;
let loginGeneration: string;
let identityGeneration: string;

function errorMessage(error: unknown): void {
  $('#error').textContent = error instanceof Error ? error.message : '操作失败，请重试';
  $('#error').hidden = false;
}
async function run(action: () => Promise<void>, button?: HTMLButtonElement): Promise<void> {
  if (button?.disabled) return;
  $('#error').hidden = true;
  if (button) button.disabled = true;
  try { await action(); } catch (error) { errorMessage(error); }
  finally { if (button) button.disabled = false; }
}
function setEditorBusy(kind: Profile['kind'], busy: boolean): void {
  const table = kind === 'login' ? '#logins-tbody' : '#identities-tbody';
  const controls = document.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>(
    `#${kind}-editor :is(input, textarea, button), ${table} button`,
  );
  for (const control of controls) control.disabled = busy;
}

async function runEditor(kind: Profile['kind'], action: () => Promise<void>): Promise<void> {
  if ($<HTMLButtonElement>(`#edit-${kind}-save`).disabled) return;
  const revision = stateRevision;
  setEditorBusy(kind, true);
  $('#error').hidden = true;
  try { await action(); }
  catch (error) { if (revision === stateRevision) errorMessage(error); }
  finally { if (revision === stateRevision) setEditorBusy(kind, false); }
}

async function getData(): Promise<{ profiles: Profile[]; blacklist: string[]; generation: string }> {
  const res = await send({ type: 'qf.get_profiles' });
  if (res && typeof res === 'object' && 'profiles' in res && Array.isArray(res.profiles)) {
    return {
      profiles: res.profiles,
      generation: 'generation' in res && typeof res.generation === 'string' ? res.generation : currentGeneration(),
      blacklist: 'blacklist' in res && Array.isArray(res.blacklist) ? res.blacklist : [],
    };
  }
  throw new Error('无法读取保存的记录，请重试');
}
function render(profiles: Profile[], generation: string): void {
  const logins = profiles.filter((p): p is LoginProfile => p.kind === 'login').sort((a, b) => (b.lastUsedAt ?? b.updatedAt) - (a.lastUsedAt ?? a.updatedAt));
  const identities = profiles.filter((p): p is IdentityProfile => p.kind === 'identity').sort((a, b) => (b.lastUsedAt ?? b.updatedAt) - (a.lastUsedAt ?? a.updatedAt));
  for (const [selector, rows] of [
    ['#logins-tbody', logins.map(p => loginRow(p, generation))], ['#identities-tbody', identities.map(p => identRow(p, generation))],
  ] as const) {
    const tbody = $(selector);
    tbody.replaceChildren(...rows);
    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.setAttribute('colspan', '4');
      td.className = 'muted';
      td.textContent = '暂无记录';
      tr.append(td);
      tbody.append(tr);
    }
  }
}
function loginRow(p: LoginProfile, generation: string): HTMLTableRowElement {
  const tr = document.createElement('tr');
  tr.innerHTML = `<td>${esc(p.url)}</td><td>${esc(p.username)}</td><td><code>•••••••</code></td>
    <td class="actions"><button data-act="edit">编辑</button><button data-act="del">删除</button></td>`;
  tr.querySelector('[data-act="edit"]')!.addEventListener('click', () => editLogin(p, generation));
  bindDelete(tr, p, generation, `删除登录 ${p.url} / ${p.username}?`);
  return tr;
}
function identRow(p: IdentityProfile, generation: string): HTMLTableRowElement {
  const tr = document.createElement('tr');
  tr.innerHTML = `<td>${esc(p.label)}</td><td>${Object.keys(p.fields).length}</td><td class="muted">${esc(Object.keys(p.fields).join(', '))}</td>
    <td class="actions"><button data-act="edit">编辑</button><button data-act="del">删除</button></td>`;
  tr.querySelector('[data-act="edit"]')!.addEventListener('click', () => editIdentity(p, generation));
  bindDelete(tr, p, generation, `删除身份 ${p.label}?`);
  return tr;
}
function bindDelete(row: HTMLTableRowElement, profile: Profile, generation: string, message: string): void {
  // A refresh can replace the table while a save is waiting for its reply.
  if ($<HTMLButtonElement>(`#edit-${profile.kind}-save`).disabled)
    for (const control of row.querySelectorAll('button')) control.disabled = true;
  const button = row.querySelector<HTMLButtonElement>('[data-act="del"]')!;
  button.addEventListener('click', () => { void runEditor(profile.kind, async () => {
    if (!confirm(message)) return;
    const revision = stateRevision;
    await send({ type: 'qf.delete_profile', id: profile.id, generation, expectedUpdatedAt: profile.updatedAt });
    if (revision !== stateRevision) return;
    if (editingLogin?.id === profile.id) closeLogin();
    if (editingIdentity?.id === profile.id) closeIdentity();
    await refresh();
  }); });
}
function editLogin(p: LoginProfile, generation: string): void {
  closeLogin();
  editingLogin = p;
  loginGeneration = generation;
  $('#login-editor').hidden = false;
  $<HTMLInputElement>('#edit-login-origin').value = p.url;
  $<HTMLInputElement>('#edit-login-username').value = p.username;
  $<HTMLInputElement>('#edit-login-password').value = p.password;
  $<HTMLInputElement>('#edit-login-origin').focus();
}
function closeLogin(): void {
  editingLogin = undefined;
  $('#login-editor').hidden = true;
  $<HTMLFormElement>('#login-editor').reset();
  maskPassword();
}
function editIdentity(p: IdentityProfile, generation: string): void {
  editingIdentity = p;
  identityGeneration = generation;
  $('#identity-editor').hidden = false;
  $<HTMLInputElement>('#edit-identity-label').value = p.label;
  // Keep legacy credential fields out of the editable JSON. The worker
  // preserves them when applying the supported identity-token patch.
  const fields = Object.fromEntries(Object.entries(p.fields).filter(([token]) => isIdentityToken(token as FieldToken)));
  $<HTMLTextAreaElement>('#edit-identity-fields').value = JSON.stringify(fields, null, 2);
  $<HTMLInputElement>('#edit-identity-label').focus();
}
function closeIdentity(): void {
  editingIdentity = undefined;
  $('#identity-editor').hidden = true;
  $<HTMLFormElement>('#identity-editor').reset();
}
function esc(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
function renderBlacklist(origins: string[]): void {
  const list = $('#blacklist');
  list.replaceChildren();
  if (!origins.length) list.textContent = '暂无黑名单网站';
  for (const origin of origins) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = origin;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '恢复保存提示';
    button.setAttribute('aria-label', `恢复 ${origin} 的保存提示`);
    button.addEventListener('click', () => { void run(async () => {
      await send({ type: 'qf.remove_blacklist', origin });
      await refresh();
    }, button); });
    li.append(label, button);
    list.append(li);
  }
}
async function refresh(): Promise<void> {
  const revision = stateRevision;
  const read = ++latestRead;
  const data = await getData();
  if (revision !== stateRevision || read !== latestRead) return;
  render(data.profiles, data.generation);
  renderBlacklist(data.blacklist);
}
function downloadJSON(value: unknown, prefix = ''): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  try {
    a.href = url;
    a.download = `quickfill-${prefix}${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
async function doExport(): Promise<void> {
  if (!confirm('导出文件含明文密码，请妥善保管。继续导出?')) return;
  const { profiles } = await getData();
  const payload: ExportPayload = { version: 1, exportedAt: Date.now(), profiles };
  downloadJSON(payload);
}
async function doExportRaw(): Promise<void> {
  if (!confirm('原始备份可能含明文密码与损坏的数据，请妥善保管。继续导出?')) return;
  const response = await send({ type: 'qf.export_raw' });
  if (!response || typeof response !== 'object' || !('raw' in response)) throw new Error('无法读取原始数据备份，请重试');
  downloadJSON(response.raw, 'raw-');
}
async function doImport(file: File): Promise<void> {
  if (file.size > 10 * 1024 * 1024) throw new Error('导入文件不能超过 10 MB');
  let parsed: unknown;
  try { parsed = JSON.parse(await file.text()); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('JSON 解析失败，请检查文件');
    throw error;
  }
  if (!isImportPayload(parsed)) throw new Error('文件格式不正确，请检查版本、profiles 和导出字段');
  const { profiles, generation } = await getData();
  const existing = new Set(profiles.map(profile => profile.id));
  const accepted: Profile[] = [];
  let rejected = 0;
  for (const row of parsed.profiles) {
    if (accepted.length >= MAX_IMPORT || !isProfile(row)) rejected++;
    else accepted.push(row);
  }
  const ids = new Set(accepted.map(profile => profile.id));
  const overwritten = [...ids].filter(id => existing.has(id)).length;
  const added = ids.size - overwritten;
  if (!confirm(`导入预览：新增 ${added} 条，覆盖 ${overwritten} 条，跳过 ${rejected} 条无效或超限记录。\n同 id 以文件中最后一条有效记录为准。确认合并?`)) return;
  const res = await send({ type: 'qf.import', generation, payload: parsed as ExportPayload });
  const counts = res as { imported?: number; rejected?: number };
  $('#notice').textContent = `导入完成：接受 ${counts.imported ?? accepted.length} 条，跳过 ${counts.rejected ?? rejected} 条。`;
  await refresh();
}
async function doClear(): Promise<void> {
  if (!confirm('清空所有登录、身份、黑名单及内部恢复副本? 外部导出文件不会删除。')) return;
  if (!confirm('再次确认: 这会删除当前记录及内部恢复副本。继续?')) return;
  await send({ type: 'qf.clear_all' });
  closeLogin();
  closeIdentity();
  await refresh();
}
async function init(): Promise<void> {
  $('#export-raw').addEventListener('click', () => { void run(doExportRaw, $<HTMLButtonElement>('#export-raw')); });
  $('#export').addEventListener('click', () => { void run(doExport, $<HTMLButtonElement>('#export')); });
  $('#import-file').addEventListener('change', event => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) void run(async () => { try { await doImport(file); } finally { input.value = ''; } });
  });
  $('#clear').addEventListener('click', () => { void run(doClear, $<HTMLButtonElement>('#clear')); });
  $('#retry').addEventListener('click', () => { void run(refresh, $<HTMLButtonElement>('#retry')); });
  $('#edit-login-cancel').addEventListener('click', closeLogin);
  $('#login-editor').addEventListener('submit', event => {
    event.preventDefault();
    void runEditor('login', async () => {
      const revision = stateRevision;
      const profile = editingLogin;
      if (!profile) return;
      const url = normalizeOrigin($<HTMLInputElement>('#edit-login-origin').value.trim());
      if (!url) throw new Error('请输入有效的 http(s) 网站地址');
      await send({ type: 'qf.update_profile', create: false, generation: loginGeneration, expectedUpdatedAt: profile.updatedAt,
        profile: { kind: 'login', id: profile.id, url, username: $<HTMLInputElement>('#edit-login-username').value,
          password: $<HTMLInputElement>('#edit-login-password').value, updatedAt: Date.now() } });
      if (revision !== stateRevision || editingLogin !== profile) return;
      closeLogin();
      await refresh();
    });
  });
  $('#edit-identity-cancel').addEventListener('click', closeIdentity);
  $('#identity-editor').addEventListener('submit', event => {
    event.preventDefault();
    void runEditor('identity', async () => {
      const revision = stateRevision;
      const profile = editingIdentity;
      if (!profile) return;
      const label = $<HTMLInputElement>('#edit-identity-label').value.trim();
      if (!label) throw new Error('请输入身份名称');
      let parsed: unknown;
      try { parsed = JSON.parse($<HTMLTextAreaElement>('#edit-identity-fields').value); }
      catch { throw new Error('字段 JSON 解析失败，请检查后重试'); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          Object.entries(parsed).some(([key, value]) => !ALL_TOKENS.includes(key as FieldToken) || !isIdentityToken(key as FieldToken) || typeof value !== 'string')) {
        throw new Error('字段必须是支持的身份 token 与字符串值组成的 JSON 对象');
      }
      const fields: IdentityProfile['fields'] = {};
      for (const token of ALL_TOKENS.filter(isIdentityToken)) fields[token] = (parsed as IdentityProfile['fields'])[token] ?? '';
      await send({ type: 'qf.update_profile', patch: true, create: false, generation: identityGeneration, expectedUpdatedAt: profile.updatedAt,
        profile: { kind: 'identity', id: profile.id, label, fields, updatedAt: Date.now() } });
      if (revision !== stateRevision || editingIdentity !== profile) return;
      closeIdentity();
      await refresh();
    });
  });
  $('#token-legend').innerHTML = ALL_TOKENS.filter(isIdentityToken).map(token => `<li><code>${token}</code> — ${TOKEN_LABEL[token]}</li>`).join('');
  await run(refresh);
}
initializeVaultControls();
window.addEventListener('qf-vault-changed', () => { void run(refresh); });
chrome.storage?.onChanged?.addListener((changes,area) => {
  const change = changes[GENERATION_KEY];
  if (area === 'local' && change && change.newValue !== change.oldValue) {
    stateRevision++;
    setGeneration(typeof change.newValue === 'string' ? change.newValue : '0');
    setEditorBusy('login', false);
    setEditorBusy('identity', false);
    closeLogin(); closeIdentity(); render([], ''); renderBlacklist([]);
    $('#notice').textContent='密码库状态已改变，未保存草稿已清除；请解锁后刷新。';
  }
});
void init();
