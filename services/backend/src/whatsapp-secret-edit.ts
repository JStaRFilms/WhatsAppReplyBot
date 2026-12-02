import { aesDecryptGCM, hmacSign, jidNormalizedUser, proto } from '@whiskeysockets/baileys';
import { directJid } from './whatsapp-normalize.ts';

export function decryptSecretEdit(encPayload: Uint8Array, encIv: Uint8Array, secret: Uint8Array,
  targetId: string, candidates: (string | null | undefined)[]): proto.Message | undefined {
  const jids = new Set<string>();
  for (const candidate of candidates) {
    const jid = jidNormalizedUser(candidate ?? undefined);
    if (directJid(jid)) jids.add(jid);
    if (jids.size === 8) break;
  }
  const key0 = hmacSign(Buffer.from(secret), new Uint8Array(32));
  const ciphertext = Buffer.from(encPayload), iv = Buffer.from(encIv);
  const emptyAAD = Buffer.alloc(0);
  // Most edits use the same address for both roles. Try those before PN/LID pairs.
  for (const sameJid of [true,false]) {
    for (const sender of jids) for (const editor of jids) {
      if ((sender === editor) !== sameJid) continue;
      const sign = Buffer.concat([Buffer.from(targetId),Buffer.from(sender),Buffer.from(editor),
        Buffer.from('Message Edit'),Buffer.from([1])]);
      const key = hmacSign(sign,key0);
      for (const aad of [emptyAAD,Buffer.from(`${targetId}\u0000${editor}`)]) {
        try { return proto.Message.decode(aesDecryptGCM(ciphertext,key,iv,aad)); }
        catch { /* Wrong key/AAD or invalid protobuf. Never log payloads or addresses. */ }
      }
    }
  }
}
