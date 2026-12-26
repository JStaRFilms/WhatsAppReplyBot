import { useEffect, useRef, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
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
const amount = z.number().positive().nullable();
const thresholds = z.object({ warningUsd: amount, stopUsd: amount });
const limits = thresholds.extend({
  warningReached: z.boolean(),
  blockedReason: z.enum(['ai_monthly_limit', 'ai_cost_unknown']).nullable(),
});
const timestamp = z.number().int().min(0).max(8640000000000000);
const periods = z.object({
  dayStart: timestamp, dayEnd: timestamp, monthStart: timestamp, monthEnd: timestamp,
  today: usage, month: usage, lifetime: usage,
});
const accountPeriods = periods.extend({ limits });
type Result = z.infer<typeof periods> & { limits?: z.infer<typeof limits> };
const ranges = ['today', 'month', 'lifetime'] as const;
const names = { today: 'Today', month: 'This month', lifetime: 'Lifetime' };
const labels = { reply: 'Replies', summary: 'Summaries', asr: 'Voice transcription' };
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function summary({ calls, knownCostUsd, unknownCostCalls }: z.infer<typeof totals>) {
  const cost = knownCostUsd === null ? 'No reported cost'
    : knownCostUsd > 0 && knownCostUsd < 0.000001 ? 'Under $0.000001 reported'
    : `${usd.format(knownCostUsd)} reported`;
  return `${calls} ${calls === 1 ? 'call' : 'calls'} · ${cost} · ${unknownCostCalls} with unknown cost`;
}

// Only an explicit disable action sets null. Clearing the input is not consent to remove a stop.
function parseAmount(value: string | null) {
  if (value === null) return null;
  return /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
}

export function AiUsage({ conversationId, colors }: { conversationId?: string; colors: Palette }) {
  const { client, status } = useApp();
  const [result, setResult] = useState<Result>();
  const [range, setRange] = useState<typeof ranges[number]>('lifetime');
  const [busy, setBusy] = useState<'loading' | 'saving' | null>(null);
  const [notice, setNotice] = useState('');
  const [warning, setWarning] = useState<string | null>(null);
  const [stop, setStop] = useState<string | null>(null);
  const pending = useRef(false);
  // Both parents key this panel by session and chat. Never refresh a departed session after a save.
  useEffect(() => () => { pending.current = false; }, []);
  const account = conversationId === undefined;
  const current = result?.limits;
  const warningUsd = parseAmount(warning), stopUsd = parseAmount(stop);
  const invalid = !thresholds.safeParse({ warningUsd, stopUsd }).success ? 'Enter a positive USD amount or choose Disable.'
    : warningUsd !== null && stopUsd !== null && warningUsd > stopUsd ? 'Warning cannot exceed the stop amount.' : '';
  const changed = warningUsd !== current?.warningUsd || stopUsd !== current?.stopUsd;

  async function load(save: boolean) {
    if (pending.current || (save && (!current || invalid || !changed))) return;
    pending.current = true;
    setBusy(save ? 'saving' : 'loading');
    setNotice('');
    let saved = false;
    try {
      if (save && current) {
        const expected = { warningUsd: current.warningUsd, stopUsd: current.stopUsd };
        await client.request('/v1/ai-usage/limits', thresholds, { warningUsd, stopUsd, expected });
        if (!pending.current) return;
        saved = true;
      }
      const data: Result = account ? await client.request('/v1/ai-usage/periods', accountPeriods)
        : await client.request(`/v1/conversations/${encodeURIComponent(conversationId)}/ai-usage/periods`, periods);
      if (!pending.current) return;
      setResult(data);
      if (data.limits) {
        setWarning(data.limits.warningUsd?.toString() ?? null);
        setStop(data.limits.stopUsd?.toString() ?? null);
      }
      if (saved) setNotice('Settings saved. Showing current limits.');
    } catch (error) {
      if (!pending.current) return;
      setResult(undefined);
      if (error instanceof Error && 'code' in error && error.code === 'ai_limits_changed') {
        setNotice('Limits changed elsewhere. Your changes weren’t saved. Refresh usage, then enter your changes again.');
        return;
      }
      setNotice(saved ? 'Settings saved. Refresh to check current usage.' : save ? 'Save not confirmed. Refresh before trying again.'
        : 'AI usage is unavailable. Check your connection and service version.');
    } finally {
      if (pending.current) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  const detail = { fontFamily: fonts.regular, fontSize: 13, lineHeight: 20, color: colors.muted };
  const title = { fontFamily: fonts.medium, fontSize: 14, color: colors.text };
  const alert = { ...detail, color: colors.danger };
  function field(label: string, value: string | null, update: (next: string | null) => void) {
    const edit = (next: string | null) => { update(next); setNotice(''); };
    return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Text style={{ ...title, width: 68 }}>{label}</Text>
      <TextInput accessibilityLabel={`${label} in USD`} keyboardType="decimal-pad" editable={!busy}
        style={{ ...title, flex: 1, minWidth: 0, borderColor: colors.border, borderWidth: 1, padding: 8, borderRadius: 8 }}
        placeholder={value === null ? 'Off' : 'USD'} placeholderTextColor={colors.muted} value={value ?? ''} onChangeText={edit}/>
      <Button secondary compact colors={colors} label={`Disable ${label.toLowerCase()}`} disabled={!!busy || value === null} onPress={() => edit(null)}/>
    </View>;
  }
  return <View style={{ gap: 8 }}>
    <Text accessibilityRole="header" style={{ ...title, fontFamily: fonts.semibold, fontSize: 16 }}>
      {account ? 'AI usage for this account' : 'AI usage for this chat'}
    </Text>
    {status !== 'online' ? <Text style={detail}>Connect to Otherme to see AI usage.</Text> : <>
      {result && <>
        <Text style={detail}>OpenRouter since tracking began. USD totals exclude unknown costs. Periods start and end at 00:00 UTC, excluding the end date.</Text>
        {ranges.map(key => <View key={key} style={{ gap: 2 }}>
          <Text style={title}>{names[key]}{key === 'today' ? ` · ${date(result.dayStart)} to ${date(result.dayEnd)}`
            : key === 'month' ? ` · ${date(result.monthStart)} to ${date(result.monthEnd)}` : ''}</Text>
          <Text style={detail}>{result[key].calls ? summary(result[key]) : 'No calls recorded.'}</Text>
        </View>)}
        {current && <>
          <Text style={title}>Monthly spending controls in USD</Text>
          {current.warningReached && <Text style={alert}>Monthly warning reached. A warning alone does not stop calls.</Text>}
          {current.blockedReason === 'ai_monthly_limit' && <Text style={alert}>New calls blocked. Monthly stop reached. Raise or disable the stop, or wait until {date(result.monthEnd)} UTC.</Text>}
          {current.blockedReason === 'ai_cost_unknown' && <Text style={alert}>New calls blocked by unknown cost. Wait for pending calls and refresh. Raising the stop cannot clear missing costs. Wait until {date(result.monthEnd)} UTC or disable the stop and save to accept the risk.</Text>}
          <Text style={detail}>The stop blocks new calls at the limit or while any cost this month is unknown. The last call can exceed the stop because its price arrives later.</Text>
          {field('Warning', warning, setWarning)}
          {field('Stop', stop, setStop)}
          {invalid ? <Text style={alert}>{invalid}</Text> : changed && <Text style={detail}>Save to apply changes. Refresh discards edits.</Text>}
          <Button compact colors={colors} disabled={!!busy || !!invalid || !changed} label={busy === 'saving' ? 'Saving…' : 'Save limits'} onPress={() => load(true)}/>
        </>}
      </>}
      {!!notice && <Text accessibilityRole="alert" style={detail}>{notice}</Text>}
      <Button secondary colors={colors} disabled={!!busy} onPress={() => load(false)}
        label={busy === 'loading' ? 'Loading usage…' : result || notice ? 'Refresh usage' : 'Show usage'}/>
      {result && <>
        <Text style={title}>Calls by purpose</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {ranges.map(key => <Button key={key} compact colors={colors} secondary={range !== key} label={names[key]} onPress={() => setRange(key)}/>)}
        </View>
        {result[range].byPurpose.map(row => <View key={row.purpose} style={{ gap: 2 }}>
          <Text style={title}>{labels[row.purpose]}</Text>
          <Text style={detail}>{summary(row)}</Text>
          <Text style={detail}>{row.reportedTokens === null ? 'Tokens not reported' : `Reported tokens: ${row.reportedTokens}`}</Text>
        </View>)}
        {!result[range].calls && <Text style={detail}>No calls recorded.</Text>}
      </>}
    </>}
  </View>;
}
