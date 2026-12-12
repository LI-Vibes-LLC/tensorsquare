import { useState } from 'react';
import { api, ApiError } from '../api';
import { Link } from '../router';
import { Button, useToast } from './ui';

/**
 * "Make this repeatable" (E, docs/jobs.md): saves a run (a question asked, a project's brief) as a repeatable job. It
 * runs only once you give it a standing grant, in Operations → Jobs.
 */
export function MakeRepeatable({ from }: { from: { kind: 'ask'; work_id: string } | { kind: 'brief'; project: string } }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(false);
  const make = async () => {
    setBusy(true);
    try {
      await api.post('/jobs', { from });
      setMade(true);
      toast('ok', 'Saved as a repeatable job. Give it runs in Operations › Jobs.');
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return made ? (
    <Link to="/operations?tab=jobs" className="link-btn small">
      Repeatable job saved
    </Link>
  ) : (
    <Button size="sm" variant="ghost" icon="history" busy={busy} onClick={() => void make()}>
      Make this repeatable
    </Button>
  );
}
