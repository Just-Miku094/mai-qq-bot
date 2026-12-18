import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { decodeReport } from '../preview/shape.mjs';
import {jsFiles,cssFiles,portraits} from '../preview/catalog.mjs';

const asset=file=>readFileSync(new URL('../preview/'+file,import.meta.url),'utf8').replace(/\r\n?/g,'\n');
export function renderOffline(bytes) {
  const report=decodeReport(bytes);
  const data=JSON.stringify(report).replaceAll('<','\\u003c');
  const js=['window.STARDUST_SNAPSHOT='+data+';',...jsFiles.map(asset),asset('pulse.js'),asset('console.js')].join('\n;\n');
  let css=cssFiles.map(asset).join('\n');
  for(const file of portraits){
    const uri='data:image/png;base64,'+readFileSync(new URL('../preview/'+file,import.meta.url)).toString('base64');
    css=css.replaceAll('./'+file,uri);
  }
  if(/<\/script/i.test(js)||/<\/style/i.test(css))throw new Error('Invalid embedded asset');
  const digest=createHash('sha256').update(js).digest('base64');
  const csp="default-src 'none'; script-src 'sha256-"+digest+"'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
  const page=asset('index.html')
    .replace('<meta charset="utf-8">',m=>m+'\n  <meta http-equiv="Content-Security-Policy" content="'+csp+'">')
    .replace('<link rel="stylesheet" href="./theme.css">',()=>'<style>'+css+'</style>')
    .replace(/<link rel="stylesheet" href="\.\/(?:glass|palette|letter)\.css">/g,'')
    .replace(/<script src="\.\/(console|scene|pour|letter|appearance|pulse)\.js" defer><\/script>/g,'')
    .replace('</body>',()=>'<script>'+js+'</script>\n</body>');
  if(!page.includes(csp)||!page.includes(js)||!page.includes(css)||/<script[^>]*\bsrc=|<link[^>]*\brel="stylesheet"|url\(["']?\.\/art\//i.test(page))
    throw new Error('Unexpected preview template');
  return page;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const [input='state/demo/overview.json',target='state/demo/stardust.html']=process.argv.slice(2);
    if(!target.toLowerCase().endsWith('.html'))throw new Error();
    writeFileSync(target,renderOffline(readFileSync(input)),{mode:0o600,flag:'wx'});
    console.log('Offline copy ready. No key, no network access.');
  }catch{
    console.error('Cannot package preview. Check input and choose an unused .html destination.');
    process.exitCode=1;
  }
}
