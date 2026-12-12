import { api, ApiError } from '../api';
import { useApi } from '../hooks';
import { Icon } from './Icon';
import { ErrorBox, Skeleton, useToast } from './ui';

type BotsRead = 'accepted' | 'newest';

/** Settings → Project briefs: what bots read once you accept a project's brief (J, docs/briefs.md). */
export function BriefSettingsCard() {
  const q = useApi<{ bots_read: BotsRead }>('/brief-settings');
  const toast = useToast();
  const choose = async (v: BotsRead) => {
    try {
      q.setData(await api.put<{ bots_read: BotsRead }>('/brief-settings', { bots_read: v }));
      toast('ok', 'Saved');
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    }
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="file" /> Project briefs
        </h2>
      </div>
      <p className="muted small">
        Once you accept a project's brief (on its page in Projects), newer ones wait for you to accept or reject them. Your own apps see both; bots read:
      </p>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={2} /> : null}
      {q.data ? (
        <div className="stack small">
          <label className="row-gap">
            <input type="radio" name="bots-read" checked={q.data.bots_read === 'accepted'} onChange={() => void choose('accepted')} />
            the brief you accepted (recommended)
          </label>
          <label className="row-gap">
            <input type="radio" name="bots-read" checked={q.data.bots_read === 'newest'} onChange={() => void choose('newest')} />
            the newest brief, reviewed or not
          </label>
        </div>
      ) : null}
    </section>
  );
}
