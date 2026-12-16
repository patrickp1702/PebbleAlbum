/**
 * agentRows.ts — turns the agent's flat entry list into transcript rows: a
 * tool_call and its tool_result (same callId) become ONE row.
 */
import type { AgentEntry } from '@shared/agent.types';

export type AgentRow =
  | { key: string; type: 'entry'; entry: AgentEntry }
  | { key: string; type: 'tool'; call: AgentEntry | null; result: AgentEntry | null };

export function buildRows(entries: AgentEntry[]): AgentRow[] {
  const rows: AgentRow[] = [];
  const open = new Map<string, Extract<AgentRow, { type: 'tool' }>>();
  for (const e of entries) {
    if (e.kind === 'tool_call') {
      const row = { key: e.id, type: 'tool' as const, call: e, result: null };
      rows.push(row);
      if (e.callId) open.set(e.callId, row);
    } else if (e.kind === 'tool_result') {
      const row = e.callId ? open.get(e.callId) : undefined;
      if (row && !row.result) { row.result = e; open.delete(e.callId!); }
      else rows.push({ key: e.id, type: 'tool', call: null, result: e });
    } else rows.push({ key: e.id, type: 'entry', entry: e });
  }
  return rows;
}
