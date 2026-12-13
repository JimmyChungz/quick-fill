import {beforeEach,expect,it,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {readFileSync} from 'node:fs';
let sent:any[],enabled:boolean,unlocked:boolean,fail:boolean,changed:((c:any,a:string)=>void)|undefined;
const drain=async()=>{for(let i=0;i<60;i++)await Promise.resolve();};
const field=(id:string,value:string)=>(document.getElementById(id) as HTMLInputElement).value=value;
const submit=async(id:string)=>{document.getElementById(id)!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await drain();};
beforeEach(async()=>{
 vi.resetModules();document.documentElement.innerHTML=readFileSync('public/options.html','utf8');sent=[];enabled=false;unlocked=true;fail=false;
 vi.stubGlobal('confirm',vi.fn(()=>true));
 vi.stubGlobal('chrome',{storage:{onChanged:{addListener:(fn:any)=>{changed=fn;}}},runtime:{sendMessage:(m:any,cb:any)=>{
  sent.push(m);if(m.type==='qf.get_profiles'){queueMicrotask(()=>cb({type:'qf.profiles',profiles:[{id:'synthetic-legacy',kind:'login',url:'https://example.test',username:'synthetic',password:'Synthetic-legacy',updatedAt:1}]}));return;}if(fail&&m.type!=='qf.vault_status'){queueMicrotask(()=>cb({type:'qf.error',message:'synthetic failure'}));return;}
  if(m.type==='qf.vault_setup')enabled=true;if(m.type==='qf.vault_lock')unlocked=false;if(m.type==='qf.vault_unlock')unlocked=true;
  queueMicrotask(()=>cb({type:'qf.vault_status',enabled,unlocked,expiresAt:null}));
 }}});
 (await import('../src/options/vault-controls')).initializeVaultControls();await drain();
});
it('reads status without migrating until explicit matched master password and risk acknowledgment',async()=>{
 expect(sent.map(x=>x.type)).toEqual(['qf.vault_status','qf.get_profiles']);field('vault-new','Synthetic-Master-42!');field('vault-confirm','Synthetic-Master-42!');
 await submit('vault-setup');expect(sent.some(x=>x.type==='qf.vault_setup')).toBe(false);
 field('vault-new','Synthetic-Master-42!');field('vault-confirm','Synthetic-Master-42!');(document.getElementById('vault-ack') as HTMLInputElement).checked=true;
 await submit('vault-setup');expect(sent).toContainEqual(expect.objectContaining({type:'qf.vault_setup',password:'Synthetic-Master-42!'}));
 expect((document.getElementById('vault-new') as HTMLInputElement).value).toBe('');expect(document.body.textContent).not.toContain('Synthetic-Master-42!');
});
it('requires matching new passwords and never replaces data after a cancelled setup',async()=>{
 field('vault-new','Synthetic-Master-42!');field('vault-confirm','different');(document.getElementById('vault-ack') as HTMLInputElement).checked=true;
 await submit('vault-setup');expect(sent.some(x=>x.type==='qf.vault_setup')).toBe(false);
 field('vault-new','Synthetic-Master-42!');field('vault-confirm','Synthetic-Master-42!');vi.mocked(confirm).mockReturnValue(false);
 await submit('vault-setup');expect(sent.some(x=>x.type==='qf.vault_setup')).toBe(false);
});
it('reports a failed unlock without retaining the entered master password',async()=>{
 enabled=true;unlocked=false;fail=true;field('vault-password','Synthetic-Master-42!');await submit('vault-unlock');
 expect(document.getElementById('vault-error')!.textContent).toContain('synthetic failure');expect((document.getElementById('vault-password') as HTMLInputElement).value).toBe('');
});

it('clears typed master passwords and refreshes lock state on a generation change',async()=>{
 enabled=true;unlocked=true;document.getElementById('vault-refresh')!.click();await drain();
 field('vault-change-old','Synthetic-Master-42!');field('vault-change-new','Synthetic-New-Master!');
 unlocked=false;changed!({'qf.generation':{newValue:'new'}},'local');await drain();
 expect((document.getElementById('vault-change-old') as HTMLInputElement).value).toBe('');
 expect((document.getElementById('vault-change-new') as HTMLInputElement).value).toBe('');
 expect(document.getElementById('vault-unlock')!.hidden).toBe(false);
 expect(document.getElementById('vault-status')!.textContent).toContain('已加密并锁定');
});
it('masks the management unlock input before typing and clears it even if it was revealed',async()=>{
 enabled=true;unlocked=false;document.getElementById('vault-refresh')!.click();await drain();field('vault-password','Synthetic8!');const input=document.getElementById('vault-password') as HTMLInputElement;const eye=document.getElementById('vault-password-reveal')!;
 eye.click();expect(input.type).toBe('text');input.dispatchEvent(new Event('input'));expect(input.type).toBe('password');eye.click();await submit('vault-unlock');expect(input.value).toBe('');expect(input.type).toBe('password');
});
it('shows legacy password count and focuses explicit setup without migrating automatically',async()=>{
 expect(document.getElementById('legacy-vault-warning')!.hidden).toBe(false);
 expect(document.getElementById('legacy-vault-count')!.textContent).toContain('1');
 document.getElementById('legacy-vault-migrate')!.click();expect(document.activeElement?.id).toBe('vault-new');expect(sent.some(x=>x.type==='qf.vault_setup')).toBe(false);
});

function select(id:string,text:string):void{
 const bytes=new TextEncoder().encode(text);
 const file={size:bytes.length,text:async()=>text,arrayBuffer:async()=>bytes.buffer};
 Object.defineProperty(document.getElementById(id)!,'files',{value:[file],configurable:true});
}
async function waitIdle(){
 await vi.waitFor(()=>expect(document.querySelector('#vault-controls [data-busy]')).toBeNull(),{timeout:3000});
}
async function simulateRecovery(){
 vi.stubGlobal('crypto',webcrypto);
 const {createVault,encryptVault}=await import('../src/lib/vault-crypto');
 const incoming=await createVault({version:1,profiles:[],blacklist:[]},'Synthetic-Import!');
 const protectedFile=await encryptVault(incoming.envelope,incoming.key,incoming.envelope.kdf.salt);
 const downloads:string[]=[];
 vi.stubGlobal('URL',Object.assign(class extends URL {},{createObjectURL:()=> 'blob:synthetic',revokeObjectURL:()=>{}}));
 vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(function(this:HTMLAnchorElement){downloads.push(this.download);});
 const response:{envelope:unknown}={envelope:protectedFile};
 (chrome.runtime as any).sendMessage=(m:any,cb:any)=>{
  sent.push(m);
  if(m.type==='qf.vault_protect'||m.type==='qf.vault_export')cb(response);
  else cb({type:'qf.vault_status',enabled:true,unlocked:true,warning:'取证副本已保留'});
 };
 select('vault-file',JSON.stringify(incoming.envelope));
 return {downloads,protectedFile,incoming,response};
}
it('requires reselecting exact exported bytes and confirming before restoring unverifiable data',async()=>{
 const {protectedFile,downloads}=await simulateRecovery();
 const restore=async()=>{field('vault-restore-password','Synthetic-Import!');await submit('vault-restore');await waitIdle();};
 await restore();
 expect(downloads[0]).toContain('quickfill-protection');
 expect(document.getElementById('vault-protection')!.hidden).toBe(false);
 expect((document.getElementById('vault-restore-password') as HTMLInputElement).value).toBe('');
 select('vault-protection-file',JSON.stringify(protectedFile));
 await restore();
 expect(document.getElementById('vault-error')!.textContent).toContain('不一致');
 select('vault-protection-file',JSON.stringify(protectedFile,null,2));
 vi.mocked(confirm).mockReturnValueOnce(false);
 await restore();
 expect(sent.some(m=>m.type==='qf.vault_restore')).toBe(false);
 await restore();
 expect(sent.filter(m=>m.type==='qf.vault_restore')).toEqual([expect.objectContaining({confirmed:true,protection:protectedFile})]);
 expect(document.getElementById('vault-protection')!.hidden).toBe(true);
});
it('exports only encrypted forensic data and extracts the old envelope with the outer password',async()=>{
 const {protectedFile,downloads}=await simulateRecovery();
 document.getElementById('vault-forensic-backup')!.click();await waitIdle();
 expect(sent).toContainEqual(expect.objectContaining({type:'qf.vault_export',forensic:true}));
 expect(downloads[0]).toContain('quickfill-forensic');
 select('vault-extract-file',JSON.stringify(protectedFile));
 field('vault-extract-password','Synthetic-Wrong!');await submit('vault-extract');await waitIdle();
 expect(downloads).toHaveLength(1);expect(document.getElementById('vault-error')!.textContent).toContain('外层密码');
 field('vault-extract-password','Synthetic-Import!');await submit('vault-extract');await waitIdle();
 expect(downloads[1]).toContain('quickfill-recovered');
 expect(sent.some(m=>m.type==='qf.vault_restore')).toBe(false);
 expect((document.getElementById('vault-extract-password') as HTMLInputElement).value).toBe('');
});
it('confirms normal restoration and displays a password-change warning for protected older copies',async()=>{
 const {response,downloads}=await simulateRecovery();
 response.envelope=null;
 field('vault-restore-password','Synthetic-Import!');await submit('vault-restore');await waitIdle();
 expect(sent.some(m=>m.type==='qf.vault_restore')).toBe(true);expect(downloads).toHaveLength(0);
 field('vault-change-old','Synthetic-Import!');field('vault-change-new','Synthetic-New!');field('vault-change-confirm','Synthetic-New!');
 await submit('vault-change');await waitIdle();
 expect(document.getElementById('vault-notice')!.textContent).toContain('取证副本已保留');
});
