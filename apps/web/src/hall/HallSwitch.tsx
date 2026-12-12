import { useState } from 'react';
import { navigate } from '@tensorsquare/shell';
import { Badge, Button, Dialog, ErrorBox, Icon, Skeleton, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { refreshSession } from '../features';
import { useAction, useApi } from '../hooks';

// TensorHall's switch: in the Square's Settings and in the Hall's own Settings, the same card. Turning it on is
// a widening (the Square asks you to confirm it is you first, as for other widening changes); turning it off says first
// exactly what it does and doesn't do, then takes effect at once.

interface HallSwitchState {
  on: boolean;
  choice: 'on' | 'off';
  off_words: string;
}

export function HallSwitchCard({ inHall = false }: { inHall?: boolean }) {
  const q = useApi<HallSwitchState>('/settings/hall');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [asking, setAsking] = useState(false);
  const set = (on: boolean) =>
    run(
      'hall',
      async () => {
        const out = await api.put<HallSwitchState>('/settings/hall', { on });
        q.setData((d) => (d ? { ...d, on: out.on, choice: out.choice } : d));
        setAsking(false);
        refreshSession();
        // Its screens go with it: back to the Square's Settings, where it can be turned on again.
        if (!on && inHall) navigate('/settings?show=hall');
      },
      on ? 'TensorHall is on: it is in the top bar, after TensorBank.' : 'TensorHall is off. It keeps recording numbers only, so it has history if you turn it on again.',
    );
  return (
    <section className="card hall-switch" id="hall" aria-labelledby="hall-switch-h">
      <div className="card-head">
        <h2 id="hall-switch-h">
          <Icon name="graph" /> TensorHall
        </h2>
        {q.data ? q.data.on ? <Badge tone="ok">On</Badge> : <Badge tone="neutral">Off</Badge> : null}
      </div>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="TensorHall’s switch" />
      ) : !q.data ? (
        <Skeleton lines={2} />
      ) : (
        <>
          <p className="muted small">
            {inHall
              ? 'Where you see how your agents work together, from the numbers of their traffic. Turning it off takes away its screens.'
              : 'The third app beside TensorSquare and TensorBank: it shows how your agents work together, from the numbers of their traffic (never what they say), and tests changes under a strict budget.'}
          </p>
          {q.data.on ? (
            <Button variant="secondary" icon="pause" busy={busy === 'hall'} onClick={() => setAsking(true)}>
              Turn off TensorHall…
            </Button>
          ) : (
            <Button variant="primary" icon="play" busy={busy === 'hall'} onClick={() => void set(true)}>
              Turn on TensorHall
            </Button>
          )}
          <Dialog
            open={asking}
            onClose={() => setAsking(false)}
            title="Turn off TensorHall?"
            footer={
              <>
                <Button variant="ghost" onClick={() => setAsking(false)}>
                  Keep it on
                </Button>
                <Button variant="danger" busy={busy === 'hall'} onClick={() => void set(false)}>
                  Turn off TensorHall
                </Button>
              </>
            }
          >
            <p>{q.data.off_words}</p>
            <p className="muted small">You can turn it on again here, or in your Square’s Settings.</p>
          </Dialog>
        </>
      )}
    </section>
  );
}
