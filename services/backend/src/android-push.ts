import { readFileSync } from 'node:fs';
import { JWT } from 'google-auth-library';
import { z } from 'zod';

import type { Message } from '@replybot/core';

export type Preview = {title:string;body:string};
export type PushSender = (token: string, alertId: string, tag:string, preview:Preview) => Promise<void>;

export function firebaseSender(file: string): PushSender {
  const account = z.object({
    type: z.literal('service_account'),
    project_id: z.string().regex(/^[a-z0-9-]+$/),
    client_email: z.string().email(),
    private_key: z.string().min(1),
  }).parse(JSON.parse(readFileSync(file, 'utf8')));
  const auth = new JWT({email:account.client_email, key:account.private_key,
    scopes:['https://www.googleapis.com/auth/firebase.messaging']});
  return async (token, alertId, tag, preview) => {
    const {token:access} = await auth.getAccessToken();
    if (!access) throw new Error('Missing Firebase access token');
    const result = await fetch('https://fcm.googleapis.com/v1/projects/'+account.project_id+'/messages:send', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
      body:JSON.stringify({message:notification(token,alertId,tag,preview)}),
    });
    await result.body?.cancel();
    if (!result.ok) throw new Error('Firebase notification failed');
  };
}

export function messagePreview(name:string | undefined, message:Pick<Message,'text'|'media'|'deleted'>):Preview {
  const clean=(text:string,limit:number)=>Array.from(text.replace(/\s+/gu,' ').trim()).slice(0,limit).join('');
  const title=clean(name ?? '',60) || 'Otherme';
  const media=message.media;
  if(message.deleted || media?.viewOnce || media?.access==='expired' || (media?.expiresAt!=null && media.expiresAt<=Date.now()))return {title,body:'New message'};
  const body=clean(message.text,180) || (media?.kind==='audio' ? 'Voice message'
    : media?.kind==='sticker' || media?.kind==='animated_sticker' ? 'Sticker'
    : media?.kind==='image' ? 'Photo' : media?.kind==='video' ? 'Video' : 'New message');
  return {title,body};
}

export function notification(token: string, alertId: string, tag:string, preview:Preview) {
  return {
    token,
    notification:preview,
    data:{alertId,tag,body:JSON.stringify({alertId})},
    android:{priority:'high',ttl:'3600s',notification:{tag,channel_id:'messages',sound:'default',visibility:'PRIVATE'}},
  };
}
