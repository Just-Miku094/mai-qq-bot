import { readFileSync, lstatSync, openSync, fstatSync, closeSync, constants } from 'node:fs';
export const securityHeaders=Object.freeze({
  'X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY',
  'Cross-Origin-Opener-Policy':'same-origin',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=()',
  'Referrer-Policy':'no-referrer',
  'Cache-Control':'private, no-store',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; worker-src 'none'"
});
export function secureRead(file, limit, restricted) {
  if(!lstatSync(file).isFile())throw new Error('Invalid console file');
  const fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
  try{
    const meta=fstatSync(fd);
    if(!meta.isFile() || meta.size>limit || (restricted && (meta.nlink!==1 ||
        (process.platform!=='win32' && (meta.mode&0o077)))))
      throw new Error('Invalid console file permissions');
    return readFileSync(fd);
  }finally{closeSync(fd);}
}
