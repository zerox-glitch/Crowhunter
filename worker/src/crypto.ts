// WebCrypto replacement for server/src/crypto.ts (Node crypto).
// Stored format is identical: `plain:…` or `enc:v1:<base64(iv+tag+ciphertext)>`
// so existing local DBs can be migrated.

function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function parseKey(raw: string | undefined): Uint8Array | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return hexToBytes(trimmed);
  // base64 (padded or not)
  try {
    const bytes = b64decode(trimmed);
    if (bytes.length === 32) return bytes;
    // try base64url → base64
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const bytes2 = b64decode(padded);
    if (bytes2.length === 32) return bytes2;
  } catch {}
  throw new Error("TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (base64 or hex)");
}

export function makeCrypto(env: { TOKEN_ENCRYPTION_KEY?: string }) {
  const rawKey = parseKey(env.TOKEN_ENCRYPTION_KEY);
  let cryptoKey: CryptoKey | null = null;
  let keyPromise: Promise<CryptoKey | null> | null = null;

  async function getKey(): Promise<CryptoKey | null> {
    if (cryptoKey) return cryptoKey;
    if (!rawKey) return null;
    if (!keyPromise) {
      keyPromise = crypto.subtle.importKey("raw", rawKey as unknown as ArrayBuffer, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    }
    cryptoKey = await keyPromise;
    return cryptoKey;
  }

  return {
    async seal(value: string): Promise<string> {
      const key = await getKey();
      if (!key) return `plain:${value}`;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encoded = new TextEncoder().encode(value);
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded));
      const combined = new Uint8Array(iv.length + ciphertext.length);
      combined.set(iv, 0);
      combined.set(ciphertext, iv.length);
      return `enc:v1:${b64encode(combined)}`;
    },

    async open(value: string): Promise<string> {
      if (value.startsWith("plain:")) return value.slice(6);
      if (!value.startsWith("enc:v1:")) throw new Error("Unknown encrypted token format");
      const key = await getKey();
      if (!key) throw new Error("TOKEN_ENCRYPTION_KEY is required to decrypt stored OAuth tokens");
      const data = b64decode(value.slice(7));
      const iv = data.slice(0, 12);
      const ciphertext = data.slice(12);
      const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext as unknown as ArrayBuffer);
      return new TextDecoder().decode(decrypted);
    },
  };
}
