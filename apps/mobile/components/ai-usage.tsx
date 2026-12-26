import { useState } from 'react';
import { Text, View } from 'react-native';
import { z } from 'zod';
import { useApp } from '../lib/app-state';
import { fonts, type Palette } from '../lib/theme';
import { Button } from './ui';

const count = z.number().int().nonnegative();
const totals = z.object({
  calls: count,
  knownCostUsd: z.number().nonnegative().nullable(),
  unknownCostCalls: count,
});
const usage = totals.extend({
  byPurpose: z.array(totals.extend({
    purpose: z.enum(['reply', 'summary', 'asr']),
    reportedTokens: count.nullable(),
  })),
});
const labels = { reply: 'Replies', summary: 'Summaries', asr: 'Voice transcription' };
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });

function summary({ calls, knownCostUsd, unknownCostCalls }: z.infer<typeof totals>) {
  const cost = knownCostUsd === null ? 'No reported cost'
    : knownCostUsd > 0 && knownCostUsd < 0.000001 ? 'Under $0.000001 reported'
    : `${usd.format(knownCostUsd)} reported`;
  return `${calls} ${calls === 1 ? 'call' : 'calls'} · ${cost} · ${unknownCostCalls} with unknown cost`;
}

export function AiUsage({ conversationId, colors }: { conversationId?: string; colors: Palette }) {
  const { client, status } = useApp();
  const [result, setResult] = useState<z.infer<typeof usage> | 'loading' | 'unavailable' | null>(null);
  const account = conversationId === undefined;
  const load = async () => {
    setResult('loading');
    try {
      const path = account ? '/v1/ai-usage' : `/v1/conversations/${encodeURIComponent(conversationId)}/ai-usage`;
      setResult(await client.request(path, usage));
    } catch {
      setResult('unavailable');
    }
  };
  const detail = { fontFamily: fonts.regular, fontSize: 13, lineHeight: 20, color: colors.muted };
  const title = { fontFamily: fonts.medium, fontSize: 14, color: colors.text };
  return <View style={{ gap: 8 }}>
    <Text accessibilityRole="header" style={{ ...title, fontFamily: fonts.semibold, fontSize: 16 }}>
      {account ? 'AI usage for this account' : 'AI usage for this chat'}
    </Text>
    {status !== 'online' ? <Text style={detail}>Connect to Otherme to see AI usage.</Text> : <>
      {result === 'unavailable' && <Text style={detail}>AI usage is unavailable. Check your connection and service version.</Text>}
      {result && typeof result === 'object' && <>
        <Text style={detail}>OpenRouter calls since tracking began. Costs in USD exclude calls with unknown cost.</Text>
        <Text style={title}>{result.calls ? summary(result) : 'No calls recorded.'}</Text>
        {result.byPurpose.map(row => <View key={row.purpose} style={{ gap: 2 }}>
          <Text style={title}>{labels[row.purpose]}</Text>
          <Text style={detail}>{summary(row)}</Text>
          <Text style={detail}>{row.reportedTokens === null ? 'Tokens not reported' : `Reported tokens: ${row.reportedTokens}`}</Text>
        </View>)}
      </>}
      <Button secondary colors={colors} disabled={result === 'loading'} onPress={load}
        label={result === 'loading' ? 'Loading usage…' : result ? 'Refresh usage' : 'Show usage'}/>
    </>}
  </View>;
}
