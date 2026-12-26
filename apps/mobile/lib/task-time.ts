type TaskTimeResult = { kind: 'invalid' } | { kind: 'ambiguous' } | { kind: 'valid'; dueAt: number };

function twoDigits(value: number) {
  return String(value).padStart(2, '0');
}

export function taskTimeFields(dueAt: number) {
  const local = new Date(dueAt);
  const year = String(local.getFullYear()).padStart(4, '0');
  return {
    date: `${year}-${twoDigits(local.getMonth() + 1)}-${twoDigits(local.getDate())}`,
    time: `${twoDigits(local.getHours())}:${twoDigits(local.getMinutes())}`,
  };
}

export function parseTaskTime(date: string, time: string): TaskTimeResult {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return { kind: 'invalid' };

  const local = new Date(`${date}T${time}:00`);
  const dueAt = local.getTime();
  if (!Number.isFinite(dueAt) || dueAt < 0 || dueAt >= Date.UTC(10000, 0, 1)) return { kind: 'invalid' };

  // Date can normalize impossible calendar dates and skipped clock times.
  const fields = taskTimeFields(dueAt);
  if (fields.date !== date || fields.time !== time) return { kind: 'invalid' };

  // Try the offsets on either side of a clock change, including non-hour shifts.
  const day = 86_400_000;
  for (const nearby of [dueAt - day, dueAt + day]) {
    const shift = new Date(nearby).getTimezoneOffset() - local.getTimezoneOffset();
    if (!shift) continue;
    const other = taskTimeFields(dueAt + shift * 60_000);
    if (other.date === date && other.time === time) return { kind: 'ambiguous' };
  }
  return { kind: 'valid', dueAt };
}

export function formatTaskTime(dueAt: number): string {
  const { date, time } = taskTimeFields(dueAt);
  const offset = -new Date(dueAt).getTimezoneOffset();
  const minutes = Math.abs(offset);
  return `${date} ${time} UTC${offset < 0 ? '-' : '+'}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;
}
