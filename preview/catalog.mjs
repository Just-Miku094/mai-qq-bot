// Both front ends share visual assets only. Never enumerate a directory here.
export const jsFiles=['scene.js','pour.js','letter.js','appearance.js'];
export const cssFiles=['theme.css','glass.css','palette.css','letter.css'];
export const portraits=['gemini','kimi','claude','qwen','glm','grok','minimax'].map(id=>'art/'+id+'.png');
export const sharedFiles=Object.freeze(Object.fromEntries([
  ...jsFiles.map(file=>[file,'text/javascript; charset=utf-8']),
  ...cssFiles.map(file=>[file,'text/css; charset=utf-8']),
  ...portraits.map(file=>[file,'image/png'])
]));
export const previewFiles=Object.freeze({
  ...sharedFiles,'index.html':'text/html; charset=utf-8',
  'pulse.js':'text/javascript; charset=utf-8','console.js':'text/javascript; charset=utf-8'
});
