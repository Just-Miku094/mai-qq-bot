import { join,resolve,relative,isAbsolute,sep,dirname } from 'node:path';
import { copyFileSync,existsSync,mkdtempSync,realpathSync,rmSync,chmodSync,renameSync,constants,writeFileSync } from 'node:fs';
import { check } from '../src/foundation.mjs';
import { open } from '../src/storage.mjs';
import { bindAccount } from '../src/runtime.mjs';
import { verify } from './verify.mjs';
import { fileHash } from './receipt.mjs';
import { restoreApprovedStickers } from './sticker-vault.mjs';

// Make a new, separately writable store from a verified snapshot. Never bind the original.
// No CLI, sockets, credentials or scheduler live here.
export function prepareWorkspace({folder,target,selfId,offline=false,now=Date.now(),stickerVault}){
  const snapshot=realpathSync(folder);
  const dest=resolve(target);
  const parent=realpathSync(dirname(dest));
  const route=relative(snapshot,parent);
  check(route==='..'||route.startsWith('..'+sep)||isAbsolute(route),'Keep workspace separate');
  check(!existsSync(dest)&&!existsSync(join(parent,'preview.key'))&&parent===dirname(dest),'Select a new workspace');
  const verified=verify(snapshot);
  check(typeof offline==='boolean' && (!offline||selfId==null),'Offline workspaces have no QQ identity');
  check(!offline||stickerVault===undefined,'Offline workspaces cannot load private media');
  check(verified.at<=now+5000 && verified.preferences.hasPersona && verified.preferences.privateSource &&
    verified.totals.ackRequired===0,'Review unresolved state before preparing a workspace');
  const source=join(snapshot,'stardust.sqlite');
  const work=mkdtempSync(join(parent,'.working-'));
  const dbPath=join(work,'data.sqlite');
  let db;
  try{
    const original=fileHash(source);
    copyFileSync(source,dbPath,constants.COPYFILE_EXCL);
    chmodSync(dbPath,0o600);
    check(fileHash(dbPath)===original,'Copy mismatch');
    db=open(dbPath);
    db.prepare("INSERT INTO service_notes VALUES('runtime:workspace',?)").run(JSON.stringify({offline,created:now}));
    if(!offline)bindAccount(db,{selfId,now});
    if(stickerVault!==undefined)restoreApprovedStickers(db,stickerVault,selfId,now);
    db.close();db=null;
    check(fileHash(source)===original,'Snapshot changed during staging');
    writeFileSync(join(work,'origin.json'),JSON.stringify({source:original,at:verified.at,prepared:now})+'\n',{mode:0o600,flag:'wx'});
    check(!existsSync(dest),'Destination already exists');
    renameSync(work,dest);
    return join(dest,'data.sqlite');
  }finally{
    db?.close();
    if(existsSync(work))rmSync(work,{recursive:true,force:true});
  }
}
