import { join } from 'node:path';
import { readFileSync,lstatSync,existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { open } from '../src/storage.mjs';
import { overview } from '../src/review.mjs';
import { check, fingerprint } from '../src/foundation.mjs';
import { validateReport } from '../preview/shape.mjs';
import { fileHash } from './receipt.mjs';

function verified(folder,inspect) {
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
    inspect?.(db,actual);
    check(fileHash(file)===receipt.database,'Verification failed: database changed');
    return actual;
  } finally {db.close();}
}
export const verify=folder=>verified(folder);

// Only the anonymous report may leave this path. No runtime workspace is
// created, and the old delivery records remain in the sealed evidence.
export function verifyPreview(folder,{statisticsOnly=false}={}){
  return verified(folder,(db,report)=>{
    check(typeof statisticsOnly==='boolean'&&!report.demo&&
      Object.values(report.integrations).every(v=>v===false),'Expected an isolated report');
    const row=db.prepare(`SELECT
      count(*) AS total,
      count(*) FILTER (WHERE state='unknown') AS uncertain,
      count(*) FILTER (WHERE state IS NULL OR state NOT IN ('sent','failed','unknown')) AS unsafe
      FROM (SELECT json_extract(payload,'$.state') AS state FROM archive WHERE family='outbox')`).get();
    check(!row.unsafe&&row.total===report.byCategory.outbox&&row.uncertain===report.totals.ackRequired&&
      (statisticsOnly||!row.uncertain),'Review legacy output before publishing');
    if(row.uncertain){
      const work=db.prepare(`SELECT EXISTS(SELECT 1 FROM ledger)
        OR EXISTS(SELECT 1 FROM schedule)
        OR EXISTS(SELECT 1 FROM service_notes WHERE key LIKE 'runtime:%') AS active`).get();
      check(!work.active,'A working store cannot publish statistics');
    }
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const x=verify(process.argv[2]);
    console.log('Stardust verified',x.verification.checks,'sections.',x.totals.events,'events.',
      x.totals.ackRequired,'unresolved legacy outputs. Replay disabled.');
  }catch{console.error('Stardust verification failed. Do not promote this directory.');process.exitCode=1;}
}
