import { expect, test } from "bun:test";
import { ctx, deriveKey, KDF_COSTS, LABELS } from "./cryptography.ts";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

test("ctx matches pqbox's integration guide test vector", () => {
  expect(hex(ctx("demo/v1/record", "id-42"))).toBe("64656d6f2f76312f7265636f7264000000000569642d3432");
  expect(hex(ctx("a/v1/b"))).toBe(`${hex(new TextEncoder().encode("a/v1/b"))}00`);
  // Field boundaries are part of the bytes.
  expect(ctx("a/v1/b", "xy", "z")).not.toEqual(ctx("a/v1/b", "x", "yz"));
});

test("labels: amphi/v<N>/<purpose>, one purpose each", () => {
  const all = Object.values(LABELS);
  expect(new Set(all).size).toBe(all.length);
  for (const l of all) expect(l).toMatch(/^amphi\/v[0-9]+\/[a-z0-9-]+$/);
});

test("Argon2id: pqbox's default costs, the same key for the same inputs, another for another salt or password", async () => {
  expect(KDF_COSTS).toEqual({ m: 65_536, t: 3, p: 1 });
  const cheap = { m: 1024, t: 1, p: 1 };
  const salt = new Uint8Array(16).fill(7);
  const k = await deriveKey("correct horse", salt, cheap);
  expect(k).toHaveLength(32);
  expect(await deriveKey("correct horse", salt, cheap)).toEqual(k);
  expect(await deriveKey("correct horsf", salt, cheap)).not.toEqual(k);
  expect(await deriveKey("correct horse", new Uint8Array(16).fill(8), cheap)).not.toEqual(k);
  await expect(deriveKey("correct horse", new Uint8Array(8), cheap)).rejects.toThrow();
});
