import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** AES-256-GCM. A fresh 12-byte IV per encryption; the 16-byte tag authenticates the data. */
export interface SealedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
}

/**
 * Encrypts provider keys with the master key. Master keys are indexed by version so a future
 * rotation can add v2 while still decrypting v1 rows. Only v1 exists today.
 *
 * `context` is bound as additional authenticated data (e.g. "openai:global"), so a ciphertext
 * copied into another row (another provider or tenant) fails to decrypt.
 */
export class SecretBox {
  private readonly keys: Map<number, Buffer>;

  constructor(
    masterKeys: Record<number, Buffer>,
    private readonly currentVersion: number,
  ) {
    this.keys = new Map(Object.entries(masterKeys).map(([v, k]) => [Number(v), k]));
    for (const key of this.keys.values()) {
      if (key.length !== 32) throw new Error('master keys must be 32 bytes');
    }
    if (!this.keys.has(currentVersion)) throw new Error('current master key version is missing');
  }

  seal(plaintext: string, context: string): SealedSecret {
    const key = this.keys.get(this.currentVersion)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { ciphertext, iv, authTag: cipher.getAuthTag(), keyVersion: this.currentVersion };
  }

  /** Throws if the data, IV, tag, context or key version do not match. */
  open(sealed: SealedSecret, context: string): string {
    const key = this.keys.get(sealed.keyVersion);
    if (!key) throw new Error(`no master key for version ${sealed.keyVersion}`);
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.iv);
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(sealed.authTag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
  }
}

export function credentialContext(provider: string, tenantId: string | null): string {
  return `${provider}:${tenantId ?? 'global'}`;
}
