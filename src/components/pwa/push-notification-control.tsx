'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { BellRing, BellOff, Send, Smartphone, AlertCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

function urlBase64ToUint8Array(base64String: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return buffer;
}

export function PushNotificationControl() {
  const [supported, setSupported] = useState(true);
  const [isIOSNotInstalled, setIsIOSNotInstalled] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [permission, setPermission] = useState<NotificationPermission>('default');
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const checkStatus = useCallback(async () => {
    if (typeof window === 'undefined') return;

    const ua = navigator.userAgent.toLowerCase();
    const isIOS = /iphone|ipad|ipod/.test(ua) && !(window as any).MSStream;
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true;

    if (isIOS && !isStandalone) {
      setIsIOSNotInstalled(true);
    }

    const pushSupported =
      'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    setSupported(pushSupported);
    if (!pushSupported) return;

    setPermission(Notification.permission);

    try {
      const reg = await navigator.serviceWorker.ready;
      const existingSub = await reg.pushManager.getSubscription();
      const query = existingSub?.endpoint
        ? `?endpoint=${encodeURIComponent(existingSub.endpoint)}`
        : '';
      const res = await fetch(`/api/push/subscribe${query}`);
      if (res.ok) {
        const data = await res.json();
        setConfigured(Boolean(data.configured));
        setPublicKey(data.publicKey || null);
        setSubscribed(Boolean(existingSub && data.subscribed));
      }
    } catch (err) {
      console.warn('[Push] Failed checking status:', err);
    }
  }, []);

  useEffect(() => {
    checkStatus();
  }, [checkStatus]);

  const handleEnable = async () => {
    setStatusMsg(null);
    if (!publicKey) {
      setStatusMsg('Server VAPID keys not configured yet.');
      return;
    }

    setBusy(true);
    try {
      const perm = await Notification.requestPermission();
      setPermission(perm);

      if (perm !== 'granted') {
        setStatusMsg(
          perm === 'denied'
            ? 'Blocked in browser settings. Enable notifications for this site.'
            : 'Permission dismissed.'
        );
        return;
      }

      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }

      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sub.toJSON()),
      });

      if (res.ok) {
        setSubscribed(true);
        setStatusMsg('Push alerts enabled on this device!');
      } else {
        const data = await res.json().catch(() => ({}));
        setStatusMsg(data.error || 'Failed to save subscription.');
      }
    } catch (err: any) {
      console.error('[Push] Subscribe error:', err);
      setStatusMsg(err?.message || 'Could not enable push alerts.');
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await fetch('/api/push/subscribe', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        await sub.unsubscribe().catch(() => {});
      }
      setSubscribed(false);
      setStatusMsg('Push alerts disabled on this device.');
    } catch (err) {
      console.error('[Push] Unsubscribe error:', err);
      setStatusMsg('Could not disable push alerts.');
    } finally {
      setBusy(false);
    }
  };

  const handleSendTest = async () => {
    setTesting(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/push/test', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setStatusMsg('Test notification sent! Check your device.');
      } else {
        setStatusMsg(data.error || 'No active device received the test alert.');
      }
    } catch {
      setStatusMsg('Network error sending test push.');
    } finally {
      setTesting(false);
    }
  };

  if (isIOSNotInstalled) {
    return (
      <div className="px-3 py-2 bg-amber-50 dark:bg-amber-950/30 border-b border-amber-200/70 dark:border-amber-900/50 text-[11px] text-amber-800 dark:text-amber-300 flex items-start gap-2">
        <Smartphone className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        <span>
          On iPhone/iPad, tap <strong>Share → Add to Home Screen</strong> to enable PWA push alerts for new leads.
        </span>
      </div>
    );
  }

  if (!supported || configured === false) {
    return (
      <div className="px-3 py-2 bg-slate-50 dark:bg-slate-900/60 border-b border-slate-100 dark:border-slate-800 text-[10px] text-slate-500 flex items-center gap-1.5">
        <AlertCircle className="w-3 h-3 text-amber-500 shrink-0" />
        <span>
          {!supported
            ? 'Device push alerts are not supported in this browser.'
            : 'PWA push requires VAPID keys configured on the server.'}
        </span>
      </div>
    );
  }

  if (configured === null) return null;

  return (
    <div className="px-3 py-2 bg-slate-50/90 dark:bg-slate-900/70 border-b border-slate-100 dark:border-slate-800 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {subscribed ? (
            <BellRing className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
          ) : (
            <BellOff className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 truncate">
            {subscribed ? 'PWA Push Alerts: On' : 'PWA Push Alerts: Off'}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {subscribed ? (
            <>
              <button
                type="button"
                onClick={handleSendTest}
                disabled={testing || busy}
                className="px-2 py-1 rounded-md text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 disabled:opacity-50 flex items-center gap-1"
              >
                <Send className="w-2.5 h-2.5" />
                {testing ? 'Sending...' : 'Test'}
              </button>
              <button
                type="button"
                onClick={handleDisable}
                disabled={busy}
                className="px-2 py-1 rounded-md text-[10px] font-semibold text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50"
              >
                Disable
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={handleEnable}
              disabled={busy || permission === 'denied'}
              className={cn(
                'px-2.5 py-1 rounded-md text-[10px] font-bold transition-colors disabled:opacity-50',
                permission === 'denied'
                  ? 'bg-slate-200 dark:bg-slate-800 text-slate-500 cursor-not-allowed'
                  : 'bg-brand-600 hover:bg-brand-500 text-white shadow-xs'
              )}
            >
              {busy ? 'Enabling...' : permission === 'denied' ? 'Blocked' : 'Enable Alerts'}
            </button>
          )}
        </div>
      </div>

      {statusMsg && (
        <p className="text-[10px] text-slate-500 dark:text-slate-400 leading-tight">{statusMsg}</p>
      )}
    </div>
  );
}
