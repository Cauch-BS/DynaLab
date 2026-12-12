/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
  readonly VITE_BASE_PATH?: string;
  readonly VITE_CLOUD_WORKERS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Minimal typing for jsfive (pure-JS HDF5 reader, public domain); only what bgWorker uses. */
declare module "jsfive" {
  export interface Dataset {
    shape: number[];
    dtype: string;
    value: ArrayLike<number>;
  }
  export class File {
    constructor(buffer: ArrayBuffer, filename?: string);
    keys: string[];
    get(path: string): Dataset | null;
  }
}
