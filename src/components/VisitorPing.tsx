import { useEffect } from 'react';
import { api } from '../lib/api';

const KEY = 'qdn_visitor_id';
const PING_EVERY_MS = 30_000;

// Anonymous id for this browser, so a visitor is counted once however many
// pages they open. Holds no personal data.
function visitorId() {
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(KEY, id);
  }
  return id;
}

// Tells the server "someone is on the store right now" while the tab is visible.
// Feeds the live / total visitor counter in the admin portal.
export default function VisitorPing() {
  useEffect(() => {
    let id: string;
    try {
      id = visitorId();
    } catch {
      return; // storage blocked (private mode etc.) — skip counting
    }
    const ping = () => {
      if (document.visibilityState === 'visible') api.visitPing(id).catch(() => {});
    };
    ping();
    const timer = window.setInterval(ping, PING_EVERY_MS);
    document.addEventListener('visibilitychange', ping);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', ping);
    };
  }, []);
  return null;
}
