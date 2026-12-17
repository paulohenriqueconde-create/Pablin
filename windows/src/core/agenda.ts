export interface AgendaItem {
  id: string;
  title: string;
  dueAt: number;
  note: string;
  completedAt: number | null;
}

export interface AgendaInput {
  id?: string;
  title: string;
  dueAt: number;
  note: string;
}

export function dueAgendaItems(items: readonly AgendaItem[], now: number): AgendaItem[] {
  return items.filter((entry) => entry.completedAt === null && entry.dueAt <= now)
    .sort((first, second) => first.dueAt - second.dueAt);
}

/** Form values represent the Windows wall clock, while persisted deadlines are Unix milliseconds. */
export function agendaDateInput(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function parseAgendaDateInput(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && agendaDateInput(timestamp) === value ? timestamp : null;
}
