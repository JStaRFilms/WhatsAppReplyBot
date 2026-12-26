import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { useLayoutEffect, useState } from 'react';
import { Text } from 'react-native';
import type { TaskSource } from '@replybot/core/api';
import type { Message } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { isForeground } from '../lib/foreground';
import { fonts, type Palette } from '../lib/theme';
import { TaskEditor } from './task-editor';
import { Button } from './ui';

// A reaction badge on ordinary text doesn't change its author. Raw transport
// restrictions that aren't in the history window are checked by taskSource.
export function taskMessage(m: Message) {
  return m.editedAt===undefined && !m.editedLocally && !m.deleted && !m.media && !m.statusReply && !m.statusContext && m.source !== 'unknown'
    && m.contentState !== 'partial' && !!m.transportId && !!m.id && !!m.text.trim()
    && m.text !== '[Source unavailable]' && m.text !== '[Unsupported attachment]'
    && m.authorship === (m.direction === 'inbound' ? 'contact_written' : 'owner_written');
}

export function sameTaskMessage(m: Message, selected: Message) {
  return m.id === selected.id && m.accountId === selected.accountId && m.conversationId === selected.conversationId
    && m.transportId === selected.transportId && m.direction === selected.direction && m.authorship === selected.authorship
    && m.occurredAt === selected.occurredAt && m.editedAt === selected.editedAt && m.text === selected.text && taskMessage(m);
}

export function TaskSourceForm({ message, conversationId, contactId, colors, canSave, onClose }: {
  message: Message; conversationId: string; contactId: string; colors: Palette; canSave: () => boolean; onClose: () => void;
}) {
  const { client } = useApp();
  const [source, setSource] = useState<TaskSource | 'failed'>();
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { id, text, editedAt, occurredAt, direction, authorship } = message;
    const displayVersion = bytesToHex(sha256(JSON.stringify([id, text, editedAt ?? null, occurredAt, direction, authorship])));
    const input = { conversationId, contactId, messageId: id, memberId: message.conversationId, displayVersion };
    void client.taskSource(input, controller.signal).then(result => {
      if (controller.signal.aborted || !isForeground()) return;
      client.assertActive();
      setSource(result.conversationId === conversationId && result.contactId === contactId && result.messageId === id
        && result.memberId === input.memberId && result.displayVersion === displayVersion ? result : 'failed');
    }).catch(() => {
      if (!controller.signal.aborted) setSource('failed');
    });
    return () => controller.abort();
  }, [client, message, conversationId, contactId]);

  if (source && source !== 'failed') return <TaskEditor target={{source}} canSave={canSave} onCancel={onClose} onSaved={onClose}/>;
  return <>
    <Text accessibilityRole={source ? 'alert' : undefined} style={{color:source ? colors.danger : colors.muted,fontFamily:fonts.regular}}>
      {source ? 'Could not verify this message. Close and check the chat before trying again.' : 'Checking message…'}
    </Text>
    <Button label="Cancel" secondary colors={colors} onPress={onClose}/>
  </>;
}
