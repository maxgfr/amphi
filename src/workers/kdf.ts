// Argon2id off the page's thread (src/cryptography.ts `deriveKey`): one
// derivation per worker, which the page then terminates.

import { passwordDeriveKey } from "pqbox";
import type { KdfCosts, KdfReply } from "../cryptography.ts";

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (e: MessageEvent<{ password: string; salt: Uint8Array; costs: KdfCosts }>) => {
  const { password, salt, costs } = e.data;
  let reply: KdfReply;
  try {
    reply = { key: passwordDeriveKey(password, salt, { mCost: costs.m, tCost: costs.t, pCost: costs.p }) };
  } catch (err) {
    reply = { error: err instanceof Error ? err.message : String(err) };
  }
  scope.postMessage(reply, "key" in reply ? [reply.key.buffer] : []);
};
