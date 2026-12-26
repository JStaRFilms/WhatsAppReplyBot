import { createHash } from 'node:crypto';
import { proto, normalizeMessageContent, jidNormalizedUser, type WAMessage, type WAMessageContent } from '@whiskeysockets/baileys';
import { type Message, type RawHistoryEvidence } from '@replybot/core';
export function decodeStoredMessage(payload: string | undefined): WAMessage | undefined {
  if (!payload) return undefined;
  try {
    const value: unknown = JSON.parse(payload);
    if (!value || typeof value !== 'object' || !('protobuf' in value) || typeof value.protobuf !== 'string') return undefined;
    const raw = proto.WebMessageInfo.decode(Buffer.from(value.protobuf,'base64'));
    return raw.key ? {...raw,key:raw.key} : undefined;
  } catch { return undefined; }
}
export function attachmentIdentity(raw: WAMessage): string | null {
  const content = normalizeMessageContent(raw.message);
  const item = content?.imageMessage ?? content?.stickerMessage ?? content?.videoMessage ?? content?.audioMessage;
  if (item?.fileSha256?.length !== 32 || item.mediaKey?.length !== 32) return null;
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  return createHash('sha256').update(JSON.stringify([digest(item.fileSha256),digest(item.mediaKey),Number(item.fileLength ?? 0),
    item.mimetype ?? null,'width' in item ? item.width : null,'height' in item ? item.height : null,'seconds' in item ? item.seconds : null,
    content?.imageMessage ? 'image' : content?.stickerMessage ? 'sticker' : content?.videoMessage ? 'video' : 'audio'])).digest('hex');
}
export function hasReplayRestriction(raw: WAMessage): boolean {
  // Inspect the original envelope even when normalization yields no body.
  const message = raw.message;
  // A ciphertext stub requests a retry; only independent markers restrict a missing body.
  if (message?.ephemeralMessage || raw.messageStubType != null && raw.messageStubType !== proto.WebMessageInfo.StubType.CIPHERTEXT
    || raw.revokeMessageTimestamp
    || raw.ephemeralDuration || Number(raw.ephemeralStartTimestamp) > 0 || raw.keepInChat
    || raw.statusPsa || raw.isMentionedInStatus || raw.statusMentionMessageInfo || raw.statusMentions?.length
    || raw.statusMentionSources?.length || raw.statusAlreadyViewed || raw.quarantinedMessage) return true;
  const metadata=message?.messageContextInfo;
  const association=metadata?.messageAssociation;
  const type=association?.associationType;
  if (metadata?.messageAddOnDurationInSecs != null || metadata?.messageAddOnExpiryType != null
    || association?.parentMessageKey?.remoteJid==='status@broadcast'
    || type != null && proto.MessageAssociation.AssociationType[type]?.startsWith('STATUS_')) return true;
  const extended = message?.extendedTextMessage;
  const media = message?.imageMessage ?? message?.audioMessage;
  const context = media?.contextInfo ?? extended?.contextInfo;
  return !!(extended?.viewOnce || media?.viewOnce || context?.expiration || context?.disappearingMode || context?.ephemeralSharedSecret
    || context?.remoteJid === 'status@broadcast' || context?.forwardOrigin === proto.ContextInfo.ForwardOrigin.STATUS
    || context?.statusAttributionType || context?.statusSourceType != null || context?.statusAttributions?.length
    || context?.isGroupStatus || context?.statusAudienceMetadata);
}
function ordinaryContent(raw: WAMessage, protobuf: unknown): boolean {
  const message = raw.message;
  if (!message || raw.messageStubType != null || !raw.key.id || !/^\d+(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/.test(raw.key.remoteJid ?? '')
    || !(Number(raw.messageTimestamp) > 0) || hasReplayRestriction(raw)) return false;
  const field = message.imageMessage ? 'imageMessage' : message.audioMessage ? 'audioMessage' : message.extendedTextMessage ? 'extendedTextMessage' : 'conversation';
  if (Object.keys(message).some(key => key !== 'messageContextInfo' && key !== field)) return false;
  // The adapter stores canonical encodings. Decoding alone silently skips unknown fields and invalid base64.
  return Buffer.from(proto.WebMessageInfo.encode(raw).finish()).toString('base64') === protobuf;
}
export function inspectHistoryRaw(payload: string, forTask = false): RawHistoryEvidence {
  const value:unknown=JSON.parse(payload);
  const record=!!value && typeof value==='object' ? value : {};
  const conflict='historyConflict' in record && record.historyConflict===true;
  const viewOnce='historyViewOnce' in record && record.historyViewOnce===true;
  const expiresAt='historyExpiresAt' in record && typeof record.historyExpiresAt==='number' ? record.historyExpiresAt : null;
  const malformed = 'historyExpiresAt' in record && !Number.isSafeInteger(record.historyExpiresAt)
    || 'historyConflict' in record && typeof record.historyConflict!=='boolean'
    || 'historyViewOnce' in record && typeof record.historyViewOnce!=='boolean'
    || 'deleted' in record && typeof record.deleted!=='boolean';
  const raw = decodeStoredMessage(payload);
  if (!raw) {
    return {conflict,deleted:!!value && typeof value === 'object' && 'deleted' in value && value.deleted === true,
      ...(malformed || 'protobuf' in record ? {searchRestricted:true} : {}),viewOnce,expiresAt,mediaIdentity:null};
  }
  const content=normalizeMessageContent(raw.message);
  const context=content?.extendedTextMessage?.contextInfo ?? content?.imageMessage?.contextInfo ?? content?.videoMessage?.contextInfo
    ?? content?.stickerMessage?.contextInfo ?? content?.audioMessage?.contextInfo;
  const seconds=Number(raw.messageTimestamp ?? 0);
  const rawExpiry=context?.expiration && seconds>0 ? (seconds+context.expiration)*1000 : null;
  const restrictedView = viewOnce || isViewOnce(raw);
  const restricted = malformed || restrictedView || expiresAt !== null || conflict || ('deleted' in record && record.deleted === true)
    || !('protobuf' in record && ordinaryContent(raw,record.protobuf));
  const kind = raw.message?.imageMessage ? 'image' : raw.message?.audioMessage ? 'audio' : null;
  const blank = !kind && !(raw.message?.conversation ?? raw.message?.extendedTextMessage?.text)?.trim();
  const quote = raw.message?.extendedTextMessage?.contextInfo;
  const plainPlaceholder = blank && !restricted && !('historySearchRestricted' in record)
    && !raw.message?.messageContextInfo && (!quote || !!quote.stanzaId);
  const activityMedia:RawHistoryEvidence['activityMedia'] = !restricted && kind && raw.key.id && raw.key.remoteJid
    && !('historySearchRestricted' in record && record.historySearchRestricted !== false)
    ? {kind,transportId:raw.key.id,chat:jidNormalizedUser(raw.key.remoteJid),direction:raw.key.fromMe ? 'outbound' : 'inbound',
      caption:raw.message?.imageMessage?.caption ?? '',timestamp:seconds} : undefined;
  // Keep the text out of ordinary history/search evidence and its version hashes.
  const taskText:RawHistoryEvidence['taskText'] = forTask && !restricted && !blank && !kind && raw.key.id && raw.key.remoteJid
    && typeof raw.key.fromMe==='boolean' && !raw.message?.messageContextInfo?.botMetadata
    && !('historySearchRestricted' in record && record.historySearchRestricted !== false)
    ? {transportId:raw.key.id,chat:jidNormalizedUser(raw.key.remoteJid),direction:raw.key.fromMe ? 'outbound' : 'inbound',
      text:raw.message?.conversation ?? raw.message?.extendedTextMessage?.text ?? '',occurredAt:seconds*1000} : undefined;
  return {conflict,deleted:false,viewOnce:restrictedView,searchRestricted:restricted || blank || kind!==null,
    ...(taskText ? {taskText} : {}),
    ...(plainPlaceholder ? {plainPlaceholder:true} : {}),
    ...(activityMedia ? {activityMedia} : {}),
    expiresAt:rawExpiry===null ? expiresAt : Math.min(rawExpiry,expiresAt ?? Infinity),mediaIdentity:attachmentIdentity(raw)};
}
export function directJid(jid: string): boolean {
  return /^(\d+)@(s\.whatsapp\.net|lid)$/.test(jid);
}
export function messageId(chat: string, id: string): string { return 'wa:'+chat+':'+id; }
export function isViewOnce(raw: WAMessage): boolean {
  if (raw.key.isViewOnce) return true;
  let content: WAMessageContent | null | undefined = raw.message;
  for (let depth = 0; content && depth < 10; depth++) {
    if (content.viewOnceMessage || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension || content.audioMessage?.viewOnce) return true;
    content = content.ephemeralMessage?.message ?? content.documentWithCaptionMessage?.message ?? content.editedMessage?.message ?? content.deviceSentMessage?.message;
  }
  return false;
}
export function normalizeWhatsApp(raw: WAMessage, accountId: string, chat: string, source: Message['source'], verifiedQuoteChat = (id:string) => id === chat, canonicalQuoteChat = (id:string) => id): Message | null {
  if (!raw.key.id || !raw.message || !directJid(chat)) return null;
  const original = raw.message;
  const viewOnce = isViewOnce(raw);
  const content = normalizeMessageContent(original);
  if (!content || content.protocolMessage || content.reactionMessage || content.secretEncryptedMessage || original.secretEncryptedMessage) return null;
  if (viewOnce && !content.imageMessage && !content.stickerMessage && !content.videoMessage && !content.audioMessage && !content.documentMessage) return null;
  const photo = content.imageMessage;
  const sticker = content.stickerMessage;
  const video = content.videoMessage;
  const extended = content.extendedTextMessage;
  const media = photo ? { kind: 'image' as const, access: 'available' as const }
    : sticker ? { kind: sticker.isAnimated ? 'animated_sticker' as const : 'sticker' as const, access: 'available' as const }
    : video ? video.gifPlayback ? { kind:'gif' as const,access:'available' as const } : {kind:'video' as const,access:'unsupported' as const}
    : content.audioMessage ? { kind: 'audio' as const, access: 'available' as const }
    : content.documentMessage ? { kind: 'document' as const, access: 'unsupported' as const } : null;
  const context = extended?.contextInfo ?? photo?.contextInfo ?? sticker?.contextInfo ?? video?.contextInfo ?? content.audioMessage?.contextInfo;
  const rawQuoteChat = context?.remoteJid ? jidNormalizedUser(context.remoteJid) : chat;
  const quoteChat = verifiedQuoteChat(rawQuoteChat) ? rawQuoteChat : canonicalQuoteChat(rawQuoteChat);
  const quoted = context?.stanzaId && directJid(quoteChat) && verifiedQuoteChat(quoteChat) ? messageId(quoteChat, context.stanzaId) : null;
  const seconds = Number(raw.messageTimestamp ?? 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const unsupported = !!(content.documentMessage || video && !video.gifPlayback);
  return {
    id: messageId(chat, raw.key.id), transportId: raw.key.id, accountId, conversationId: chat,
    contentState: !media && !(content.conversation ?? extended?.text ?? '').trim()
      && Object.keys(content).every(key=>key==='conversation' || key==='extendedTextMessage') ? 'partial' : 'complete',
    direction: raw.key.fromMe ? 'outbound' : 'inbound',
    authorship: raw.key.fromMe ? 'owner_written' : 'contact_written',
    text: viewOnce ? '' : (content.conversation ?? extended?.text ?? photo?.caption ?? video?.caption ?? (unsupported ? '[Unsupported attachment]' : '')),
    occurredAt: seconds*1000, source, quotedMessageId: quoted,
    statusReply: context?.remoteJid === 'status@broadcast', statusContext: null, reaction: null,
    media: media ? { ...media, fixture: null, description: 'WhatsApp '+media.kind, viewOnce,
      ...((photo ?? sticker ?? video) ? {mime:(photo ?? sticker ?? video)?.mimetype ?? undefined,
        width:(photo ?? sticker ?? video)?.width || undefined,height:(photo ?? sticker ?? video)?.height || undefined,
        ...(video ? {duration:Number(video.seconds ?? 0)} : {})} : {}),
      ...(content.audioMessage ? {mime:content.audioMessage.mimetype ?? 'audio/ogg',duration:Number(content.audioMessage.seconds ?? 0)} : {}),
      expiresAt: context?.expiration && context.expiration > 0 ? (seconds+context.expiration)*1000 : null } : null,
  };
}
