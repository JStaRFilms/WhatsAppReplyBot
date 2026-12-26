import type { Message } from './contracts.ts';
import { historyDigest } from './history.ts';

// Provisional offline threshold. Repeated lines do not count as independent evidence.
const minWords = 6;
const minLetters = 24;

type Evidence = { message:Message; key:string; fingerprint:string };

export function proposalEligibility(sources:Evidence[], completedDigest?:string) {
  const lines = sources.map(({message}) => message.text.toLowerCase().match(/[\p{L}\p{M}]+/gu)?.join(' ') ?? '');
  const counts = new Map<string,number>();
  for (const line of lines) counts.set(line,(counts.get(line) ?? 0)+1);
  const substantive = sources.some(({message},i) => {
    const line = lines[i] ?? '';
    if (message.direction !== 'inbound' || message.authorship !== 'contact_written'
      || counts.get(line) !== 1) return false;
    const words = new Set(line.split(' ').filter(word => !/^(?:hi|hey|hello|good|morning|evening|thanks|thank|you|ok|okay|yes|no|sure|bye|welcome|please|great|got|it)$/.test(word)));
    return words.size >= minWords && [...words].join('').length >= minLetters;
  });
  if (!substantive) return {state:'insufficient'} as const;
  const digest = historyDigest(sources.map(({key,fingerprint}) => [key,fingerprint]));
  if (digest === completedDigest) return {state:'unchanged'} as const;
  return {state:'eligible',digest,sourceIds:sources.map(({message}) => message.id)} as const;
}
