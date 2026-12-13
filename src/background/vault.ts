import {createVault, decryptVault, deriveVaultMaterial, encryptVault, importVaultKey, isVaultEnvelope, type VaultEnvelope} from '../lib/vault-crypto';
import {KEY, GENERATION_KEY, validateStored} from '../lib/storage-schema';
import {ensureLocalCapacity, StorageCapacityError} from '../lib/storage-quota';

const SESSION='qf.vault.unlock.v1';
export const VAULT_BACKUP_KEY='qf.vault.backup.v1';
export const VAULT_FORENSIC_KEY='qf.vault.corrupt-backup.v1';
const recovery=async(key:string)=>(await chrome.storage.local.get(key))[key] as unknown;
export const VAULT_UNLOCK_MS=15*60*1000;
type Unlock={salt:string;material:string;expiresAt:number};
const raw=async()=> (await chrome.storage.local.get(KEY))[KEY] as unknown;
const encrypted=(value:unknown):boolean => !!value && typeof value==='object' && 'format' in value && value.format==='qf-vault';
function envelope(value:unknown):VaultEnvelope {
 if(!isVaultEnvelope(value))throw Error('密码库密文格式异常，已保留原数据');
 return value as VaultEnvelope;
}
async function forgetUnlock():Promise<void> {
 await chrome.storage.session.remove([SESSION,'qf.pending.v2','qf.capture-permits','qf.receipts']);
 await chrome.storage.local.set({[GENERATION_KEY]:crypto.randomUUID()});
}
async function sessionKey(value:VaultEnvelope):Promise<CryptoKey> {
 const state=(await chrome.storage.session.get(SESSION))[SESSION] as Unlock|undefined;
 if(!state || state.salt!==value.kdf.salt || !Number.isFinite(state.expiresAt) || state.expiresAt<=Date.now() || state.expiresAt>Date.now()+VAULT_UNLOCK_MS){
  if(state)await forgetUnlock();
  throw Error('密码库已锁定，请在网页解锁框或管理页解锁');
 }
 return importVaultKey(state.material);
}
async function remember(value:VaultEnvelope,material:string):Promise<void> {
 const expiresAt=Date.now()+VAULT_UNLOCK_MS;
 try {
  await chrome.alarms.create('qf.vault-lock',{when:expiresAt});
  await chrome.storage.session.set({[SESSION]:{salt:value.kdf.salt,material,expiresAt}});
 } catch(error) {
  await forgetUnlock();
  throw error;
 }
}
export async function readVaultData():Promise<unknown> {
 const value=await raw();
 if(!encrypted(value))return value;
 const box=envelope(value);
 try{return await decryptVault(box,await sessionKey(box));}
 catch(error){if(error instanceof Error && error.message.includes('锁定'))throw error;throw Error('密码库无法解密，已保留原数据');}
}
type WriteOptions={rotateBackup?:boolean};
export async function prepareVaultWrite(value:unknown,{rotateBackup=true}:WriteOptions={}):Promise<Record<string,unknown>> {
 const previous=await raw();
 if(!encrypted(previous)){
  const updates={[KEY]:value};
  await ensureLocalCapacity(updates);
  return updates;
 }
 const box=envelope(previous),key=await sessionKey(box);
 // A direct write must never promote unauthenticated or invalid old bytes.
 const before=validateStored(await decryptVault(box,key));
 const next=await encryptVault(value,key,box.kdf.salt);
 const after=validateStored(await decryptVault(next,key));
 const primary={[KEY]:next};
 if(rotateBackup && JSON.stringify(before)!==JSON.stringify(after)){
  const existing=await recovery(VAULT_BACKUP_KEY);
  // A restore can leave an older key's only usable recovery copy here.
  if(!isVaultEnvelope(existing) || existing.kdf.salt===box.kdf.salt){
   const both={...primary,[VAULT_BACKUP_KEY]:box};
   try{await ensureLocalCapacity(both);return both;}
   catch(error){if(!(error instanceof StorageCapacityError))throw error;}
  }
 }
 // If rotation would exceed the reserve, retain the existing copy unchanged.
 await ensureLocalCapacity(primary);
 return primary;
}
export async function writeVaultData(value:unknown,options?:WriteOptions):Promise<void> {
 const updates=await prepareVaultWrite(value,options);
 await chrome.storage.local.set(updates);
}
export async function vaultStatus():Promise<{enabled:boolean;unlocked:boolean;expiresAt:number|null}> {
 const value=await raw();
 if(!encrypted(value))return {enabled:false,unlocked:true,expiresAt:null};
 const box=envelope(value);
 try{await sessionKey(box);const state=(await chrome.storage.session.get(SESSION))[SESSION] as Unlock;return {enabled:true,unlocked:true,expiresAt:state.expiresAt};}
 catch{return {enabled:true,unlocked:false,expiresAt:null};}
}
// Chrome may reorder object keys during storage serialization. Compare the
// validated envelope's values, never JSON property insertion order.
function sameEnvelope(value:unknown, expected:VaultEnvelope):boolean {
 return isVaultEnvelope(value) && value.kdf.salt===expected.kdf.salt
  && value.cipher.iv===expected.cipher.iv && value.cipher.data===expected.cipher.data;
}
async function install(next:VaultEnvelope,key:CryptoKey,material:string,backup:VaultEnvelope|undefined,forensic?:VaultEnvelope):Promise<void> {
 validateStored(await decryptVault(next,key));
 const recoveryUpdates:Record<string,VaultEnvelope>={};
 if(backup)recoveryUpdates[VAULT_BACKUP_KEY]=backup;
 if(forensic)recoveryUpdates[VAULT_FORENSIC_KEY]=forensic;
 const primaryUpdates={[KEY]:next,[GENERATION_KEY]:crypto.randomUUID()};
 // The backup stage retains the old primary; the final stage retains every
 // recovery copy. Both peaks must fit before any local or session mutation.
 await ensureLocalCapacity(recoveryUpdates);
 await ensureLocalCapacity({...recoveryUpdates,...primaryUpdates});
 // A private recovery copy is encrypted too. Never write a new plaintext backup.
 if(Object.keys(recoveryUpdates).length){
  await chrome.storage.local.set(recoveryUpdates);
  for(const [name,expected] of Object.entries(recoveryUpdates)){
   if(!sameEnvelope(await recovery(name),expected))throw Error('加密副本写入校验失败，未切换密码库');
  }
 }
 await chrome.storage.local.set(primaryUpdates);
 const written=await raw();
 if(!sameEnvelope(written,next))throw Error('密码库写入校验失败，请使用加密恢复副本');
 validateStored(await decryptVault(written,key));
 try {
  await chrome.storage.session.remove(['qf.pending.v2','qf.capture-permits','qf.receipts','qf.inline-unlock.v1']);
  await remember(next,material);
 } catch {
  throw Error('密码库已写入，但未能开启解锁会话。请使用该密码库的主密码重新解锁。');
 }
}
export async function setupVault(password:string):Promise<void> {
 if(encrypted(await raw()))throw Error('密码库已启用加密，请使用解锁或更改主密码');
 const stored=validateStored(await readVaultData());
 const {envelope:next,key,material}=await createVault(stored,password);
 await install(next,key,material,next);
}
export async function unlockVault(password:string):Promise<void> {
 const box=envelope(await raw());
 try{
  const material=await deriveVaultMaterial(password,box.kdf.salt),key=await importVaultKey(material);
  validateStored(await decryptVault(box,key));
  try { await remember(box,material); }
  catch { throw Error('无法开启解锁会话，请重试'); }
 }catch(error){
  if(error instanceof Error && error.message === '无法开启解锁会话，请重试')throw error;
  throw Error('主密码不正确、密文认证失败或记录格式异常。原数据已保留。');
 }
}
export async function lockVault():Promise<void> {await forgetUnlock();}
export async function changeVaultPassword(oldPassword:string,newPassword:string):Promise<string> {
 const old=envelope(await raw());
 let data:unknown,oldKey:CryptoKey;
 try{
  oldKey=await importVaultKey(await deriveVaultMaterial(oldPassword,old.kdf.salt));
  data=await decryptVault(old,oldKey);
 }catch{throw Error('原主密码不正确或主库已损坏，密码库未修改');}
 const next=await createVault(validateStored(data),newPassword);
 const warnings:string[]=[];
 async function rekey(name:string,label:string):Promise<VaultEnvelope|undefined>{
  const previous=await recovery(name);
  if(previous===undefined)return name===VAULT_BACKUP_KEY ? next.envelope : undefined;
  let original:unknown;
  try{
   const box=envelope(previous);
   const key=box.kdf.salt===old.kdf.salt ? oldKey : await importVaultKey(await deriveVaultMaterial(oldPassword,box.kdf.salt));
   original=await decryptVault(box,key);
   if(name===VAULT_BACKUP_KEY)validateStored(original);
  }catch{
   warnings.push(label+'无法用原主密码验证，已原样保留，可能仍需更早的密码。');
   return undefined;
  }
  // Preserve forensic bytes, including any inner envelope with its own key.
  if(name===VAULT_FORENSIC_KEY && isVaultEnvelope(original))warnings.push('取证副本中的旧库仍需对应的旧密码。');
  const changed=await encryptVault(original,next.key,next.envelope.kdf.salt);
  await decryptVault(changed,next.key);
  return changed;
 }
 const backup=await rekey(VAULT_BACKUP_KEY,'恢复副本');
 const forensic=await rekey(VAULT_FORENSIC_KEY,'取证副本');
 await install(next.envelope,next.key,next.material,backup,forensic);
 return warnings.join('');
}
export async function exportVault(backup=false,forensic=false):Promise<VaultEnvelope> {
 if(!backup && !forensic)return envelope(await raw());
 const value=await recovery(forensic?VAULT_FORENSIC_KEY:VAULT_BACKUP_KEY);
 if(!isVaultEnvelope(value))throw Error(forensic?'没有可导出的加密取证副本':'没有可导出的加密恢复副本');
 return value;
}
// Recovery promotion requires authenticated, schema-valid contents. This probe
// must stay read-only: an expired session must not mutate generation or secrets
// before the compound operation has passed its quota preflight.
async function authenticPrevious(value:VaultEnvelope,restored:VaultEnvelope,key:CryptoKey):Promise<boolean> {
 if(value.kdf.salt===restored.kdf.salt){
  try{validateStored(await decryptVault(value,key));return true;}catch{/* Try the trusted current session too. */}
 }
 try{
  const state=(await chrome.storage.session.get(SESSION))[SESSION] as Unlock|undefined;
  const now=Date.now();
  if(!state || state.salt!==value.kdf.salt || !Number.isFinite(state.expiresAt)
   || state.expiresAt<=now || state.expiresAt>now+VAULT_UNLOCK_MS)return false;
  validateStored(await decryptVault(value,await importVaultKey(state.material)));
  return true;
 }catch{return false;}
}
async function inspectRestore(value:unknown,password:string){
 const box=envelope(value);
 let key:CryptoKey, material:string, stored:ReturnType<typeof validateStored>;
 try{
  material=await deriveVaultMaterial(password,box.kdf.salt);
  key=await importVaultKey(material);
  stored=validateStored(await decryptVault(box,key));
 }catch{throw Error('备份密码不正确、文件已损坏或内容无效，当前密码库未修改。取证文件内含旧密文时请先提取旧库。');}
 const previous=await raw();
 const authenticated=isVaultEnvelope(previous) && await authenticPrevious(previous,box,key)?previous:undefined;
 return {box,key,material,stored,previous,authenticated};
}

// Read-only. No proof or password is kept in extension storage between steps.
export async function protectVault(value:unknown,password:string):Promise<VaultEnvelope|null> {
 const {box,key,previous,authenticated}=await inspectRestore(value,password);
 if(previous===undefined || authenticated)return null;
 return encryptVault(previous,key,box.kdf.salt);
}
type RestoreProof={protection?:unknown;confirmed?:boolean};
export async function restoreVault(value:unknown,password:string,proof:RestoreProof={}):Promise<void> {
 const {box,key,material,stored,previous,authenticated}=await inspectRestore(value,password);
 let backup=authenticated,forensic:VaultEnvelope|undefined;
 if(!authenticated){
  if(previous!==undefined){
   const copy=proof.protection;
   if(proof.confirmed!==true || !isVaultEnvelope(copy) || copy.kdf.salt!==box.kdf.salt)
    throw Error('当前主库无法验证。请先导出加密保护文件，重新选择该文件并确认恢复。');
   // Recheck the exact live record even if the worker restarted or a page
   // changed the data between the download and the final confirmation.
   try{
    if(JSON.stringify(await decryptVault(copy,key))!==JSON.stringify(previous))throw Error();
   }catch{throw Error('保护文件与当前主库不匹配，请重新导出并验证。原数据未修改。');}
   // Never evict an older forensic record. The newly verified external copy
   // remains available even when this bounded private slot is occupied.
   if(await recovery(VAULT_FORENSIC_KEY)===undefined)forensic=copy;
  }
  const existing=await recovery(VAULT_BACKUP_KEY);
  backup=isVaultEnvelope(existing)?existing:box;
 }
 const next=await encryptVault(stored,key,box.kdf.salt);
 await install(next,key,material,backup,forensic);
}
