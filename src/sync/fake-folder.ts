// For tests only, never imported by the app: a folder in memory, as the File
// System Access API hands one out (`FileSystemDirectoryHandle`), with just
// what src/sync/local.ts uses.

const enc = new TextEncoder();
const dec = new TextDecoder();

class FakeFile {
  readonly kind = "file";
  constructor(
    readonly name: string,
    public bytes: Uint8Array = new Uint8Array(),
  ) {}
  async getFile() {
    const bytes = this.bytes;
    return { size: bytes.length, arrayBuffer: async () => bytes.slice().buffer };
  }
  async createWritable() {
    const parts: Uint8Array[] = [];
    return {
      write: async (b: Uint8Array) => void parts.push(b.slice()),
      close: async () => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let i = 0;
        for (const p of parts) {
          out.set(p, i);
          i += p.length;
        }
        this.bytes = out;
      },
    };
  }
}

class FakeDir {
  readonly kind = "directory";
  readonly entries = new Map<string, FakeDir | FakeFile>();
  constructor(readonly name: string) {}
  async *values() {
    yield* this.entries.values();
  }
  async getDirectoryHandle(name: string, o?: { create?: boolean }) {
    let d = this.entries.get(name);
    if (!d && o?.create) this.entries.set(name, (d = new FakeDir(name)));
    if (!(d instanceof FakeDir)) throw new DOMException(name, "NotFoundError");
    return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }) {
    let f = this.entries.get(name);
    if (!f && o?.create) this.entries.set(name, (f = new FakeFile(name)));
    if (!(f instanceof FakeFile)) throw new DOMException(name, "NotFoundError");
    return f;
  }
  async removeEntry(name: string) {
    if (!this.entries.delete(name)) throw new DOMException(name, "NotFoundError");
  }
}

/** A folder in memory, filled with `files` (path → text or bytes). */
export function fakeFolder(files: Record<string, string | Uint8Array> = {}) {
  const root = new FakeDir("folder");
  const put = (path: string, v: string | Uint8Array) => {
    const segs = path.split("/");
    let d = root;
    for (const s of segs.slice(0, -1)) {
      let next = d.entries.get(s);
      if (!(next instanceof FakeDir)) d.entries.set(s, (next = new FakeDir(s)));
      d = next;
    }
    d.entries.set(segs.at(-1) ?? "", new FakeFile(segs.at(-1) ?? "", typeof v === "string" ? enc.encode(v) : v));
  };
  for (const [p, v] of Object.entries(files)) put(p, v);
  /** Every file, path → text. */
  const list = (): Map<string, string> => {
    const out = new Map<string, string>();
    const walk = (d: FakeDir, base: string) => {
      for (const e of d.entries.values()) {
        if (e instanceof FakeFile) out.set(base + e.name, dec.decode(e.bytes));
        else walk(e, `${base}${e.name}/`);
      }
    };
    walk(root, "");
    return out;
  };
  return { handle: root as unknown as FileSystemDirectoryHandle, put, list };
}
