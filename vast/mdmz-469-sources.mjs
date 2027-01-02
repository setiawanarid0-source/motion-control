// Static release assets, never fetched by the web process or stored in a
// user's job directory. Mirrors worker.ARCHIVES for this one profile.
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

export const pins = [
  ['ComfyUI', 13161178, '09393335936a5e309645c51d247aba44cf6178c309c7c340233a1e53046643fa'],
  ['ComfyUI/custom_nodes/VideoHelperSuite', 90884, 'd1b92d0503d7225bff1565a7b53a967c18fcc24cfd34b1000ac5a9e56565b9bb'],
  ['ComfyUI/custom_nodes/ComfyUI-VFI', 291024, '6fc05bf4034700e4fb35ec8daa1d34abf62c9243f59c1b8d08be3ad9d27e645d']
];
const packaged = fileURLToPath(new URL('./mdmz-469-pack/', import.meta.url));

export class SourcePackError extends Error {}

export function sourcePack(directory=packaged, files=pins) {
  const paths = new Map(files.map(([, , sha])=>[sha,join(directory,sha+'.tar.gz')]));
  return {
    digests: [...paths.keys()],
    file: sha=>paths.get(sha),
    async verify() {
      for (const [name, size, sha] of files) {
        const file=paths.get(sha);
        const label=name.split('/').at(-1);
        try {
          const meta=await lstat(file);
          if (!meta.isFile() || meta.size!==size) throw new SourcePackError(label+' tidak lengkap');
          const hash=createHash('sha256');
          for await (const chunk of createReadStream(file)) hash.update(chunk);
          if (hash.digest('hex')!==sha) throw new SourcePackError(label+' gagal verifikasi isi');
        } catch (err) {
          if(err instanceof SourcePackError) throw err;
          throw new SourcePackError(label+(err.code==='ENOENT'?' tidak ditemukan':' tidak dapat dibaca'));
        }
      }
    }
  };
}

// Only the image build runs this function. A failed download cannot replace
// the current release. Keep the original archives, including their licenses.
export async function stageSources(directory=packaged, request=fetch) {
  const {repos}=JSON.parse(await readFile(new URL('./runtime/deps.json',import.meta.url),'utf8'));
  const pack=sourcePack(directory);
  await mkdir(directory,{recursive:true});
  for (const [name,size,sha] of pins) {
    const [repo,rev]=repos[name];
    const file=pack.file(sha), partial=file+'.part';
    for (let attempt=0;attempt<3;attempt++) {
      try {
        const response=await request('https://codeload.github.com/'+repo+'/tar.gz/'+rev,{
          redirect:'error',signal:AbortSignal.timeout(60000),headers:{'Accept-Encoding':'identity'}
        });
        if (response.status!==200) {
          await response.body?.cancel();
          throw Error('HTTP '+response.status);
        }
        const data=Buffer.alloc(size);
        let offset=0;
        for await (const chunk of response.body) {
          if (offset+chunk.length>size) throw Error('Unexpected archive size');
          data.set(chunk,offset);
          offset+=chunk.length;
        }
        if (offset!==size || createHash('sha256').update(data).digest('hex')!==sha)
          throw Error('Archive does not match the pinned source');
        await writeFile(partial,data);
        await rename(partial,file);
        console.log('MDMZ 469 packaged',name,rev,size);
        break;
      } catch (err) {
        await rm(partial,{force:true});
        if (attempt===2) throw err;
        await wait(1000*(attempt+1));
      }
    }
  }
  await pack.verify();
}
