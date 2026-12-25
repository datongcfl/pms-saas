// Run before uploading artifacts: inspect text, reject unexpected binaries, and
// accept only screenshots deliberately emitted from synthetic, role-tested pages.
import {readdir,readFile,writeFile} from 'node:fs/promises';
import {join,extname,relative} from 'node:path';
import {createHash} from 'node:crypto';
const dir=process.env.PMS_B07_EVIDENCE_DIR;if(!dir)throw new Error('B07 evidence path required');
const files=[];async function walk(folder){for(const ent of await readdir(folder,{withFileTypes:true})){
 const path=join(folder,ent.name);if(ent.isDirectory())await walk(path);else if(ent.isFile())files.push(path);else throw new Error('unexpected artifact entry');
}}await walk(dir);
if(!files.some(path=>path.endsWith('B07-environment.json')))throw new Error('B07 environment manifest missing');
let textFiles=0,screenshots=0;const sha256={};
const patterns=[/postgres(?:ql)?:\/\/[^\s"']+/i,/Bearer\s+[A-Za-z0-9._~+\/-]{16,}/i,/(?:pms_session|pms_saas_session|session_token|access_token|refresh_token)\s*[=:]\s*["']?[A-Za-z0-9._~+\/-]{16,}/i,/"(?:password|ticket|rawToken|sessionToken|refreshToken|accessToken)"\s*:\s*"[^"\s]{4,}"/i,/synthetic[-_]b0[234567][-_](?:employee|[a-f0-9]{20,})/i,/(?<![a-f0-9])1[3-9][0-9]{9}(?![a-f0-9])/i,/(?<![a-f0-9])[1-9][0-9]{16}[0-9X](?![a-f0-9])/i,/B07_PRIVATE_(?:GUEST|CONTACT)/];
for(const path of files.sort()){
 if(path===join(dir,'B07-evidence-scan.json'))continue; // never hash the previous generated manifest as its own input
 const bytes=await readFile(path);sha256[relative(dir,path).split('\\').join('/')]=createHash('sha256').update(bytes).digest('hex');
 if(extname(path)==='.png'){if(!/B07-ui-(?:admin|manager|frontdesk|housekeeping)-(?:1440|1024|390)\.png$/.test(path))throw new Error('unexpected binary');screenshots++;continue;}
 if(!['.json','.tap','.txt','.log'].includes(extname(path)))throw new Error('unexpected artifact format');
 textFiles++;
 const text=bytes.toString('utf8');if(patterns.some(pattern=>pattern.test(text)))throw new Error('Possible private data; upload blocked (content suppressed)');
}
await writeFile(join(dir,'B07-evidence-scan.json'),JSON.stringify({textFiles,screenshots,sha256,credentialOrPiiMatches:0,screenshotsScope:'synthetic UI captures; no OCR claimed'},null,2)+'\n');
