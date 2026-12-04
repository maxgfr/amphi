import { describe, expect, test } from "bun:test";
import { ctx, LABELS } from "../cryptography.ts";
import { checkMatches, checkValue, CryptoError, decryptFile, deriveKeys, encryptFile, KDF_COSTS, newSalt, objectName, open, seal, toBase64 } from "./crypto.ts";

const enc = new TextEncoder();
const salt = newSalt();
// Small Argon2id costs: the real ones are checked once, below.
const CHEAP = { m: 1024, t: 1, p: 1 };
const keys = await deriveKeys("correct horse battery staple", salt, CHEAP);

async function rejects(p: Promise<unknown>) {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(CryptoError);
}

describe("crypto", () => {
  test("a file round trip, as bytes and as base64 text; names are opaque and stable", async () => {
    const path = "courses/thermo-1234/course.json";
    const a = await encryptFile(keys, path, enc.encode('{"title":"Thermo"}'));
    const b = await encryptFile(keys, path, enc.encode('{"title":"Thermo"}'));
    expect(a.name).toBe(b.name);
    expect(a.name).toMatch(/^objects\/[0-9a-f]{64}$/);
    expect(a.bytes).not.toEqual(b.bytes); // fresh nonces
    expect(a.bytes[0]).toBe(2); // the format version
    expect(new TextDecoder().decode(a.bytes)).not.toContain("Thermo");
    const back = await decryptFile(keys, a.name, a.bytes);
    expect(back.path).toBe(path);
    expect(new TextDecoder().decode(back.bytes)).toBe('{"title":"Thermo"}');
    const text = await decryptFile(keys, a.name, enc.encode(toBase64(a.bytes)));
    expect(text.path).toBe(path);
    // Media are named by hash alone, apart from records.
    expect(await objectName(keys, `blobs/${"a".repeat(64)}.pdf`)).toBe(await objectName(keys, `blobs/${"a".repeat(64)}`));
    expect(await objectName(keys, `blobs/${"a".repeat(64)}.pdf`)).toMatch(/^media\//);
  });

  test("tampering, a wrong passphrase, a moved object, a wrong AAD and another format are refused", async () => {
    const path = "courses/a/course.json";
    const f = await encryptFile(keys, path, enc.encode("secret"));
    const flipped = f.bytes.slice();
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
    await rejects(decryptFile(keys, f.name, flipped));
    const other = await deriveKeys("wrong passphrase!", salt, CHEAP);
    await rejects(decryptFile(other, f.name, f.bytes));
    expect(await checkValue(other)).not.toBe(await checkValue(keys));
    expect(checkMatches(keys, await checkValue(keys))).toBe(true);
    expect(checkMatches(other, await checkValue(keys))).toBe(false);
    expect(checkMatches(keys, "not hex")).toBe(false);
    expect(await checkValue(await deriveKeys("correct horse battery staple", salt, CHEAP))).toBe(await checkValue(keys));
    // Another salt or other costs: another key.
    expect(await checkValue(await deriveKeys("correct horse battery staple", newSalt(), CHEAP))).not.toBe(await checkValue(keys));
    expect(await checkValue(await deriveKeys("correct horse battery staple", salt, { ...CHEAP, t: 2 }))).not.toBe(await checkValue(keys));
    // Moved to another object's name.
    const g = await encryptFile(keys, "courses/b/course.json", enc.encode("other"));
    await rejects(decryptFile(keys, g.name, f.bytes));
    // AAD = the logical path.
    const sealed = await seal(keys, ctx(LABELS.syncObjectBody, path), enc.encode("x"));
    expect(new TextDecoder().decode(await open(keys, ctx(LABELS.syncObjectBody, path), sealed))).toBe("x");
    await rejects(open(keys, ctx(LABELS.syncObjectBody, "courses/b/course.json"), sealed));
    await rejects(open(keys, ctx(LABELS.syncObjectPath, path), sealed));
    await rejects(decryptFile(keys, f.name, enc.encode("not an object")));
    // An object of another version is not read, whatever follows.
    for (const version of [0, 1, 3, 0xff]) {
      const other = f.bytes.slice();
      other[0] = version;
      await rejects(decryptFile(keys, f.name, other));
    }
  });

  test("costs out of pqbox's limits are refused before deriving", async () => {
    await rejects(deriveKeys("passphrase", salt, { m: 1 << 30, t: 3, p: 1 }));
    await rejects(deriveKeys("passphrase", new Uint8Array(4), CHEAP));
  });

  test("the real key derivation: Argon2id, 64 MiB, 3 passes, 1 lane", async () => {
    expect(KDF_COSTS).toEqual({ m: 65_536, t: 3, p: 1 });
    const k = await deriveKeys("passphrase", salt);
    const f = await encryptFile(k, "a.json", enc.encode("1"));
    expect((await decryptFile(k, f.name, f.bytes)).path).toBe("a.json");
  });
});
