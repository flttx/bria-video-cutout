import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from 'node:timers/promises';
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AppError } from "./errors.js";
import { validId } from "./model.js";
export type StoreKind = "videos" | "jobs" | "exports" | "images" | "image-jobs" | "image-videos" | "turntable-drafts" | "turntable-jobs" | "turntable-ops";

export class Store {
  private readonly locks = new Map<string, Promise<void>>();
  constructor(readonly root: string) {}
  path(kind: StoreKind, id: string, file = "record.json"): string {
    return join(this.root, kind, validId(id), file);
  }
  private async withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.locks.set(key, tail);
    await previous;
    try { return await fn(); }
    finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
  async save<T extends {id:string}>(kind: StoreKind, value:T): Promise<void> {
    const id = validId(value.id);
    await this.withKeyLock(`${kind}:${id}`, async () => {
      const dir = this.path(kind,id,"");
      const target = this.path(kind,id);
      const serialized = JSON.stringify(value);
      await mkdir(dir,{recursive:true});
      const temp = join(dir,`${randomUUID()}.tmp`);
      await writeFile(temp,serialized,{mode:0o600});
      try {
        // Windows readers/AV scanners may briefly deny rename replacement (needs DELETE access).
        // Retry atomic rename first; on persistent win32 EPERM/EBUSY fallback to direct overwrite.
        for(let attempt=0;;attempt++) {
          try {await rename(temp,target);break;}
          catch(error) {
            const code=(error as NodeJS.ErrnoException).code??'';
            if(process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(code))throw error;
            if(attempt>=8) {
              await writeFile(target,serialized,{mode:0o600});
              break;
            }
            await delay(Math.min(60,10*(attempt+1)));
          }
        }
      }finally{await rm(temp,{force:true});}
    });
  }
  async get<T>(kind:StoreKind, id:string):Promise<T> {
    const valid = validId(id);
    return this.withKeyLock(`${kind}:${valid}`, async () => {
      const file = this.path(kind,valid);
      for (let attempt = 0; ; attempt++) {
        try { return JSON.parse(await readFile(file,"utf8")) as T; }
        catch (e) {
          if (e instanceof AppError) throw e;
          const code = (e as NodeJS.ErrnoException).code ?? "";
          if (code === "ENOENT") throw new AppError("NOT_FOUND","未找到本地记录。",404);
          if (process.platform === "win32" && attempt < 8 && ["EPERM", "EACCES", "EBUSY"].includes(code)) {
            await delay(Math.min(60, 10 * (attempt + 1)));
            continue;
          }
          throw new AppError("STORE_ERROR","本地记录无法读取，请检查数据目录。",500);
        }
      }
    });
  }
  async list<T>(kind:"jobs"|"exports"|"image-jobs"|"image-videos"|"turntable-drafts"|"turntable-jobs"|"turntable-ops"):Promise<T[]> {
    await mkdir(join(this.root,kind),{recursive:true});
    const ids = (await readdir(join(this.root,kind))).filter(x=>/^[a-f0-9-]{36}$/.test(x));
    return Promise.all(ids.map(id=>this.get<T>(kind,id)));
  }
}
