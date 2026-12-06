'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';

// Browser calls the API directly (published on localhost:3001 by docker compose).
const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

type Attempt = {
  attempt_number: number;
  worker_id: string;
  started_at: string;
  finished_at: string | null;
  result: string;
  error: string | null;
};

type EventRow = {
  event_id: string;
  type: string;
  status: 'pending' | 'processing' | 'succeeded' | 'failed';
  attempt_count: number;
  next_run_at: string;
  locked_by: string | null;
  last_error: string | null;
  received_at: string;
  processed: boolean;
  attempts: Attempt[];
};

const COLORS: Record<string, string> = {
  pending: '#b8860b',
  processing: '#1d6fd1',
  succeeded: '#2e7d32',
  failed: '#c62828',
};

const fmt = (s: string | null) => (s ? new Date(s).toLocaleTimeString() : '-');

export default function Page() {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [e, s] = await Promise.all([
        fetch(`${API}/events?limit=300`).then((r) => r.json()),
        fetch(`${API}/stats`).then((r) => r.json()),
      ]);
      setEvents(e);
      setStats(s);
      setError(null);
    } catch (err) {
      setError(`Cannot reach API at ${API}`);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [load]);

  const retry = async (id: string) => {
    await fetch(`${API}/events/${encodeURIComponent(id)}/retry`, { method: 'POST' });
    load();
  };

  return (
    <main>
      <h1>Webhook Processor</h1>
      <p>
        {Object.entries(stats).map(([k, v]) => (
          <span key={k} style={{ marginRight: 16, color: COLORS[k] }}>
            <b>{k}</b>: {v}
          </span>
        ))}
        <span style={{ color: '#666' }}>(refreshes every 2s)</span>
      </p>
      {error && <p style={{ color: COLORS.failed }}>{error}</p>}

      <table cellPadding={6} style={{ borderCollapse: 'collapse', width: '100%' }}>
        <thead>
          <tr style={{ textAlign: 'left', borderBottom: '2px solid #ccc' }}>
            <th>Event</th>
            <th>Type</th>
            <th>State</th>
            <th>Attempts</th>
            <th>Worker</th>
            <th>Received</th>
            <th>Last error</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <Fragment key={e.event_id}>
              <tr style={{ borderBottom: '1px solid #eee' }}>
                <td>
                  <a href="#" onClick={(ev) => { ev.preventDefault(); setOpen(open === e.event_id ? null : e.event_id); }}>
                    {e.event_id}
                  </a>
                </td>
                <td>{e.type}</td>
                <td style={{ color: COLORS[e.status], fontWeight: 600 }}>{e.status}</td>
                <td>{e.attempt_count}</td>
                <td>{e.locked_by ?? '-'}</td>
                <td>{fmt(e.received_at)}</td>
                <td style={{ color: COLORS.failed, maxWidth: 320 }}>{e.last_error ?? ''}</td>
                <td>{e.status === 'failed' && <button onClick={() => retry(e.event_id)}>Retry</button>}</td>
              </tr>
              {open === e.event_id && (
                <tr>
                  <td colSpan={8} style={{ background: '#f7f7f7' }}>
                    <b>Processing history</b> (business row written: {e.processed ? 'yes' : 'no'})
                    <table cellPadding={4} style={{ marginTop: 6 }}>
                      <thead>
                        <tr style={{ textAlign: 'left' }}>
                          <th>#</th><th>Worker</th><th>Started</th><th>Finished</th><th>Result</th><th>Error</th>
                        </tr>
                      </thead>
                      <tbody>
                        {e.attempts.map((a) => (
                          <tr key={a.attempt_number}>
                            <td>{a.attempt_number}</td>
                            <td>{a.worker_id}</td>
                            <td>{fmt(a.started_at)}</td>
                            <td>{fmt(a.finished_at)}</td>
                            <td>{a.result}</td>
                            <td>{a.error ?? ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
      {events.length === 0 && !error && <p>No events yet. Send one with scripts/demo.sh.</p>}
    </main>
  );
}
