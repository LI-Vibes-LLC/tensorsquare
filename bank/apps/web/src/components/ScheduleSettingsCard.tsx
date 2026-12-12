import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { useApi } from '../hooks';
import { Icon } from './Icon';
import { Button, ErrorBox, Skeleton, useToast } from './ui';
import { SQUARE, SquareZone, squareZoneChange } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)

interface ScheduleSettings {
  time_zone: string;
  quiet: { start: string; end: string } | null;
}

/** The time zones the browser knows, for the list (a name can be typed too). */
function zones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}

/** Settings → Time and quiet hours: the bank's time zone (schedules keep wall-clock times in it) and quiet hours for wakes. */
export function ScheduleSettingsCard() {
  const q = useApi<ScheduleSettings>('/schedule-settings');
  const toast = useToast();
  const [tz, setTz] = useState('');
  const [quietOn, setQuietOn] = useState(true);
  const [start, setStart] = useState('22:00');
  const [end, setEnd] = useState('07:00');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!q.data) return;
    setTz(q.data.time_zone);
    setQuietOn(!!q.data.quiet);
    if (q.data.quiet) {
      setStart(q.data.quiet.start);
      setEnd(q.data.quiet.end);
    }
  }, [q.data]);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.put<ScheduleSettings>('/schedule-settings', { ...squareZoneChange(tz.trim()), quiet: quietOn ? { start, end } : null }); // TensorSquare fork (docs/fork-ledger.md)
      q.setData(r);
      toast('ok', 'Saved');
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="moon" /> Time and quiet hours
        </h2>
      </div>
      <p className="muted small">
        Schedules keep their times in this time zone (a 06:00 briefing stays at 06:00 when the clocks change). During quiet hours, scheduled wakes wait until they end; TensorBank's own
        jobs still run.
      </p>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={3} /> : null}
      {q.data ? (
        <div className="form-grid">
          <label className="small span-all">
            <span className="muted">Time zone</span>
            <input list="tb-time-zones" value={tz} maxLength={64} onChange={(e) => setTz(e.target.value)} placeholder="UTC" readOnly={SQUARE} /> {/* TensorSquare fork (docs/fork-ledger.md) */}
            <datalist id="tb-time-zones">
              {zones().map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
          </label>
          {SQUARE ? <SquareZone /> : null} {/* TensorSquare fork (docs/fork-ledger.md) */}
          {!SQUARE && browserZone && browserZone !== tz ? ( /* TensorSquare fork (docs/fork-ledger.md) */
            <div className="span-all">
              <Button size="sm" variant="ghost" onClick={() => setTz(browserZone)}>
                Use this browser's: {browserZone}
              </Button>
            </div>
          ) : null}
          <label className="row-gap small span-all">
            <input type="checkbox" checked={quietOn} onChange={(e) => setQuietOn(e.target.checked)} />
            Quiet hours for wakes
          </label>
          {quietOn ? (
            <>
              <label className="small">
                <span className="muted">From</span>
                <input type="time" value={start} onChange={(e) => setStart(e.target.value)} />
              </label>
              <label className="small">
                <span className="muted">Until</span>
                <input type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
              </label>
            </>
          ) : null}
          <div className="row-gap span-all">
            <Button size="sm" variant="primary" busy={busy} disabled={!tz.trim()} onClick={() => void save()}>
              Save
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
