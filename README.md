# amphi

Follow your courses with AI, in your browser. Record or import your lectures (PDF, notes, audio, video), then get summaries, study guides, mind maps, quizzes, flashcards for Anki and [Cursus](https://github.com/maxgfr/cursus), slides, infographics, podcasts and video summaries, all grounded in your own sources and cited down to the page or the minute. Discover a new topic with your AI provider's web search, and see what to work on next.

[![Demo: the slides of a geology lecture become a quiz whose answers point to the page, then a mind map](docs/demo.webp)](https://amphi.maxgfr.fr/)

**https://amphi.maxgfr.fr/**

- **No server, no account.** Everything lives in your browser (IndexedDB). Sync is your own GitHub repository (readable Markdown and JSON, or end-to-end encrypted with a passphrase: Argon2id and XChaCha20-Poly1305, via [pqbox](https://github.com/maxgfr/pqbox)) or a folder on your computer.
- **Your own AI.** Bring a key for OpenAI, Anthropic, Google, Mistral, Groq, OpenRouter or xAI, or run a model locally (Ollama, LM Studio), through [llm-connect](https://github.com/maxgfr/llm-models/tree/main/packages/llm-connect). Keys are encrypted on the device (XChaCha20-Poly1305, via [pqbox](https://github.com/maxgfr/pqbox)). Without a passphrase their key sits in the same browser, so anyone who can read its storage can read them; with one (Argon2id), they open only when you type it.
- **Speech on the device.** Lectures are transcribed in the page (NVIDIA Parakeet, Canary or Whisper); voices for podcasts can run in the page too. Your provider's models are an explicit option.
- **One cryptography library.** amphi's own encryption, key derivation and integrity checks go through [pqbox](https://github.com/maxgfr/pqbox); see [Cryptography](#cryptography).
- **Strict by default.** A Content-Security-Policy with Trusted Types, no third-party script, and a build gate that fails if the bundle could reach an unlisted origin.

Interface in English, French and German.

## Cryptography

Everything amphi does itself goes through [pqbox](https://github.com/maxgfr/pqbox) (npm `pqbox`, Rust compiled to WebAssembly and bundled with the site), following its [integration guide](https://github.com/maxgfr/pqbox/blob/main/docs/INTEGRATION.md). The labels live in [`src/cryptography.ts`](src/cryptography.ts). All of it is symmetric: none of it is a post-quantum key exchange, and it needs none.

- **Encrypted sync** (`amphi/2`, [`src/sync/crypto.ts`](src/sync/crypto.ts)): Argon2id (64 MiB, 3 passes, 1 lane, constants of the format; a random salt in `amphi.json`) turns the passphrase into a key, HKDF-SHA-256 splits it into a content key and a naming key, every object is XChaCha20-Poly1305 with its name and path as associated data, and objects are named by HMAC-SHA-256. Objects start with version byte 2; anything else is refused. A device connected to an encrypted repository never writes to it in clear, whatever `amphi.json` says later.
- **Key vault** (format 1, [`src/vault.ts`](src/vault.ts)): AI keys, the GitHub token and the sync passphrase are XChaCha20-Poly1305 under a random 32-byte key. Without a passphrase that key is kept in the browser's IndexedDB, so anyone who can read this browser's storage can read the secrets. With one, the key is stored only encrypted under an Argon2id key and the vault locks after 15 idle minutes.
- **Downloaded voice models**: checked against their pinned SHA-256 with pqbox's SHA-256, on the raw file, because the expected value is the published hash of that file.

Kept outside pqbox, on purpose:

- **Git blob ids** (SHA-1, `@noble/hashes`): GitHub's API names files by them ([`src/sync/github.ts`](src/sync/github.ts)).
- **Anki packages** (SHA-1, `@noble/hashes`): the `.apkg` format's note checksums ([`src/export/apkg.ts`](src/export/apkg.ts)).
- **File ids** (WebCrypto SHA-256): the content address of stored files (`blobs/<sha256>` in sync, Cursus's file ids), not a security check. Lecture videos of several hundred MB would otherwise be copied whole into WebAssembly memory, which never shrinks.
- **Transport**: HTTPS to GitHub, Hugging Face and the AI providers, from the browser.
- `crypto.randomUUID` for record ids, which are identifiers, not secrets.

## Develop

```bash
bun install
bun run dev        # http://localhost:4173/
bun run typecheck && bun run lint && bun test src scripts
bun run build && bun run check:network
bun run e2e
AMPHI_LIVE_KEY=… bun run e2e:live   # the whole path against a real provider, never in CI
```

## License

amphi's source code is under the [MIT licence](LICENSE).

The published site also ships [eSpeak NG](https://github.com/rhasspy/espeak-ng), compiled to WebAssembly, which the voices of the device use to turn text into phonemes. eSpeak NG is under the GPL, version 3 or later, so the site taken as a whole is distributed under GPL-3.0-or-later. [public/licenses/NOTICE.txt](public/licenses/NOTICE.txt) lists what is shipped, where its source is and the licences of the other parts. The site serves that file and the [GPL text](public/licenses/GPL-3.0.txt) under `licenses/`.
