import { useCallback, useEffect, useRef, useState } from 'react';
import type { NotificationRecord } from '../notifications.ts';
import { Icon } from './icons.tsx';
import { api, formatCompactDateTime, jsonRequest } from './model.ts';

export function NotificationCenter({
  unreadCount,
  onOpenRun,
  onOpenBatch,
}: {
  unreadCount: number;
  onOpenRun: (runId: string) => void;
  onOpenBatch: (batchId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationRecord[]>([]);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ notifications: NotificationRecord[] }>('/api/notifications');
      setItems(res.notifications);
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void load();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onClick = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open, load]);

  async function markRead(id: string) {
    await api(`/api/notifications/${id}/read`, jsonRequest('POST', {}));
    await load();
  }

  async function markAllRead() {
    await api('/api/notifications/read-all', jsonRequest('POST', {}));
    await load();
  }

  return (
    <div className="notif-wrap" ref={panelRef}>
      <button
        type="button"
        className="btn btn-ghost btn-icon notif-bell-btn"
        aria-label={`Notifications (${unreadCount} unread)`}
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <Icon name="bell" size={16} />
        {unreadCount > 0 && <span className="notif-dot tabular">{unreadCount > 99 ? '99+' : unreadCount}</span>}
      </button>

      {open && (
        <div className="notif-popover" role="dialog" aria-label="Notification center">
          <div className="notif-popover-head">
            <strong>Notifications</strong>
            {items.some(i => !i.readAt) && (
              <button type="button" className="text-btn" onClick={() => void markAllRead()}>
                Mark all read
              </button>
            )}
          </div>
          {items.length === 0 ? (
            <div className="notif-empty muted-sm">No notifications yet.</div>
          ) : (
            <ul className="notif-list">
              {items.slice(0, 30).map(n => (
                <li key={n.id} className={`notif-item ${!n.readAt ? 'is-unread' : ''}`}>
                  <div className="notif-item-head">
                    <span className={`badge tone-${n.severity}`}>{n.kind.replace(/-/g, ' ')}</span>
                    <span className="muted-sm tabular">{formatCompactDateTime(n.createdAt)}</span>
                  </div>
                  <p className="notif-title">{n.title}</p>
                  <p className="muted-sm">{n.message}</p>
                  {n.emailStatus !== 'not-applicable' && (
                    <p className="muted-sm mono">Email: {n.emailStatus}</p>
                  )}
                  <div className="notif-actions">
                    {n.runId && (
                      <button
                        type="button"
                        className="text-btn"
                        onClick={() => { void markRead(n.id); setOpen(false); onOpenRun(n.runId!); }}
                      >
                        Open execution
                      </button>
                    )}
                    {n.batchId && (
                      <button
                        type="button"
                        className="text-btn"
                        onClick={() => { void markRead(n.id); setOpen(false); onOpenBatch(n.batchId!); }}
                      >
                        Open batch
                      </button>
                    )}
                    {!n.readAt && (
                      <button type="button" className="text-btn" onClick={() => void markRead(n.id)}>
                        Mark read
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
