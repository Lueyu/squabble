import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useResearchStream } from '@/features/research-workspace/use-research-stream';
import { teamKeys } from '@/api/teams';
import type { TeamCommissionDetail } from '@shared/team-workspace.interface';

/** Subscription and cache refresh only: a reconnect can never dispatch or recover work. */
export function TeamCommissionProgress({ teamId, commission, zh }: { teamId: string; commission: TeamCommissionDetail; zh: boolean }) {
  const client = useQueryClient();
  const [summary, setSummary] = useState('');
  const active = Boolean(commission.sessionId && !['completed', 'cancelled', 'failed'].includes(commission.state));
  const previews = useResearchStream(commission.sessionId, active, {
    onProgress: event => setSummary(event.summary),
    onSnapshot: () => {
      void client.invalidateQueries({ queryKey: teamKeys.commission(teamId, commission.id) });
      void client.invalidateQueries({ queryKey: teamKeys.commissions(teamId) });
    },
  });
  if (!active) return null;
  return <section aria-label={zh ? '委托实时进度' : 'Live commission progress'} className="space-y-3" aria-live="polite">
    {summary && <p role="status" className="team-muted">{summary}</p>}
    {Object.entries(previews).map(([streamId, item]) => <article key={streamId} className="rounded-xl border p-4">
      <p className="team-muted team-small">{zh ? '正在生成 · 未经核验的预览' : 'Generating · Unverified preview'}</p>
      <p className="whitespace-pre-wrap">{item.text}</p>
    </article>)}
  </section>;
}
