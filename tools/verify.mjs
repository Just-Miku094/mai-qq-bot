import { join } from 'node:path';
import { readFileSync,lstatSync,existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { open } from '../src/storage.mjs';
import { overview } from '../src/review.mjs';
import { check, fingerprint } from '../src/foundation.mjs';
import { validateReport } from '../preview/shape.mjs';
import { fileHash } from './receipt.mjs';

export function verify(folder) {
  const file=join(folder,'stardust.sqlite');
  for(const name of ['receipt.json','overview.json'])check(lstatSync(join(folder,name)).isFile(),'Unexpected receipt file');
  for(const suffix of ['-wal','-shm','-journal'])check(!existsSync(file+suffix),'Unsealed database');
  const receipt=JSON.parse(readFileSync(join(folder,'receipt.json'),'utf8'));
  check([1,2].includes(receipt.format)&&fileHash(file)===receipt.database,'Verification failed: database digest');
  const db=open(file,{readOnly:true});
  try{
    const actual=validateReport(overview(db,{format:receipt.format}));
    const expected=JSON.parse(readFileSync(join(folder,'overview.json'),'utf8'));
    check(actual.at===receipt.at&&Object.keys(receipt.hashes).length===actual.verification.checks,'Receipt mismatch');
    check(receipt.checkIndex.memory===actual.notes.impression && receipt.checkIndex.searchCount===actual.verification.indexCount &&
      receipt.checkIndex.indexMatches===actual.verification.indexMatches,'Index receipt mismatch');
    for(const r of db.prepare('SELECT section,destination_digest FROM checks').all()){
      check(receipt.hashes[r.section]===r.destination_digest,'Receipt mismatch');
    }
    check(fingerprint(actual)===fingerprint(expected)&&fingerprint(actual)===receipt.summary,'Preview mismatch');
    check(fileHash(file)===receipt.database,'Verification failed: database changed');
    return actual;
  } finally {db.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const x=verify(process.argv[2]);
    console.log('Stardust verified',x.verification.checks,'sections.',x.totals.events,'events.',
      x.totals.ackRequired,'unresolved legacy outputs. Replay disabled.');
  }catch{console.error('Stardust verification failed. Do not promote this directory.');process.exitCode=1;}
}
