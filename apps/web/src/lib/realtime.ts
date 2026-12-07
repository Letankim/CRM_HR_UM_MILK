'use client';

import { App } from 'antd';
import { useEffect } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { io, type Socket } from 'socket.io-client';
import { markSessionActive, refreshSession } from './api';
import { loginPath, type AppKind } from './auth';
import { isInSelfActionWindow } from './notification-sound';

let socket: Socket | null = null;
let currentToken: string | null = null;
let localSwitchTarget: { monthKey: string; at: number } | null = null;

type RtPayload = {
  id?: string; actorId?: string; branchId?: string; entityId?: string; kind?: string;
  code?: string; title?: string; body?: string; summary?: string; message?: string; link?: string; severity?: string;
};

const ATT_KEYS: QueryKey[] = [['notifications'], ['my-attendance'], ['my-earnings'], ['attendance-sessions'], ['attendance-sessions-count'], ['attendance-adjustments'], ['dashboard-attendance-adjustments'], ['schedules'], ['dashboard-schedules'], ['dashboard-shifts-full'], ['dashboard-employees'], ['payroll-periods'], ['payroll-periods-report'], ['payroll-snapshots'], ['payroll-reconcile']];
const SCHED_KEYS: QueryKey[] = [['notifications'], ['schedules'], ['branches'], ['shift-templates'], ['my-attendance'], ['my-earnings'], ['leave-requests'], ['leave-requests-matrix'], ['shift-swaps'], ['shift-registrations'], ['employees'], ['dashboard-employees'], ['attendance-adjustments'], ['attendance-sessions'], ['attendance-sessions-count'], ['nv-swaps'], ['dashboard-schedules'], ['dashboard-leaves'], ['dashboard-swaps'], ['dashboard-attendance-adjustments'], ['schedule-planner-week'], ['schedule-planner-probation'], ['payroll-periods'], ['payroll-periods-report'], ['payroll-snapshots'], ['payroll-reconcile']];
const PAYROLL_KEYS: QueryKey[] = [['salary-profiles'], ['salary-history'], ['employees'], ['dashboard-employees'], ['payroll-periods'], ['payroll-periods-report'], ['payroll-snapshots'], ['payroll-reconcile'], ['payroll-items'], ['notifications'], ['tickets'], ['me', 'payslips'], ['my-earnings']];

/** Đánh dấu tab hiện tại vừa chủ động chuyển kỳ dữ liệu để tránh hiện trùng 2 thông báo trên cùng 1 tab. */
export function markLocalPartitionSwitch(monthKey: string): void {
  localSwitchTarget = { monthKey, at: Date.now() };
}

function resolveWsOrigin(): string | undefined {
  const configured = process.env.NEXT_PUBLIC_WS_URL?.trim();
  if (configured) return configured;
  if (typeof window !== 'undefined' && window.location.hostname.endsWith('.vercel.app')) {
    return 'https://crm-hr-um-milk-api.onrender.com';
  }
  return undefined;
}

function getSocket(socketToken?: string | null): Socket {
  const wsUrl = resolveWsOrigin();
  if (socket && socketToken && socketToken !== currentToken) {
    currentToken = socketToken;
    socket.auth = { token: socketToken };
    if (socket.connected) socket.disconnect().connect();
  }
  if (!socket) {
    currentToken = socketToken ?? null;
    socket = io(wsUrl, {
      path: '/socket.io',
      withCredentials: true,
      auth: socketToken ? { token: socketToken } : undefined,
      transports: ['polling', 'websocket'],
      reconnectionAttempts: Infinity,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 15000,
    });
  }
  return socket;
}

export function useRealtime(app: AppKind, enabled: boolean, socketToken?: string | null, userId?: string) {
  const router = useRouter();
  const qc = useQueryClient();
  const { message, notification } = App.useApp();

  useEffect(() => {
    const wsUrl = resolveWsOrigin();
    if (!enabled || (wsUrl && !socketToken)) {
      if (socket) { socket.disconnect(); socket = null; currentToken = null; }
      return;
    }
    const s = getSocket(socketToken);
    let hasConnectedOnce = s.connected;
    let lastRefreshTryAt = 0;
    let fallbackDelayTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackPollInterval: ReturnType<typeof setInterval> | null = null;

    const clearFallbackPolling = () => {
      if (fallbackDelayTimer) { clearTimeout(fallbackDelayTimer); fallbackDelayTimer = null; }
      if (fallbackPollInterval) { clearInterval(fallbackPollInterval); fallbackPollInterval = null; }
    };
    const scheduleFallbackPolling = () => {
      if (s.connected || fallbackPollInterval || fallbackDelayTimer) return;
      fallbackDelayTimer = setTimeout(() => {
        fallbackDelayTimer = null;
        if (!s.connected && !fallbackPollInterval) {
          fallbackPollInterval = setInterval(() => {
            if (!s.connected) void qc.invalidateQueries({ queryKey: ['notifications'] });
          }, 45_000);
        }
      }, 5_000);
    };

    const onTokenRefreshed = (e: Event) => {
      const token = (e as CustomEvent<string>).detail;
      if (!token) return;
      currentToken = token;
      qc.setQueryData<{ user: unknown; app: AppKind; socketToken?: string | null }>(['me'], (old) => (old ? { ...old, socketToken: token } : old));
      if (socket) { socket.auth = { token }; if (!socket.connected) socket.connect(); }
    };

    let lastSig = '';
    let lastAt = 0;
    const isOutOfBranchOrDup = (eventKey: string, payload?: RtPayload) => {
      const meUser = qc.getQueryData<{ user?: { role?: string; branchScope?: 'ALL' | string[] } }>(['me'])?.user;
      const outOfBranch = Boolean(
        meUser?.role === 'STORE' && payload?.branchId && payload.branchId !== 'ALL' &&
        (!Array.isArray(meUser.branchScope) || !meUser.branchScope.includes(payload.branchId)),
      );
      const sig = `${eventKey}:${payload?.kind || ''}:${payload?.entityId || ''}:${payload?.code || ''}:${payload?.title || ''}:${payload?.message || ''}`;
      const now = Date.now();
      const isDup = outOfBranch || (sig === lastSig && now - lastAt < 800);
      if (!outOfBranch) { lastSig = sig; lastAt = now; }
      return isDup;
    };

    const pendingKeys = new Map<string, QueryKey>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const queueInvalidate = (keys: QueryKey[]) => {
      for (const k of keys) pendingKeys.set(JSON.stringify(k), k);
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = setTimeout(() => {
        const batch = Array.from(pendingKeys.values());
        pendingKeys.clear();
        const selfAction = isInSelfActionWindow();
        const now = Date.now();
        for (const queryKey of batch) {
          if (selfAction && queryKey[0] !== 'notifications') {
            const activeMatched = qc.getQueryCache().findAll({ queryKey }).filter((q) => q.getObserversCount() > 0);
            if (activeMatched.length > 0 && activeMatched.every((q) => q.state.fetchStatus === 'fetching' || now - q.state.dataUpdatedAt < 1200)) {
              void qc.invalidateQueries({ queryKey, refetchType: 'none' });
              continue;
            }
          }
          void qc.invalidateQueries({ queryKey });
        }
      }, 250);
    };

    let lastPartitionSig = '';
    const onSchedule = (p?: RtPayload) => { if (!isOutOfBranchOrDup('sched', p)) queueInvalidate(SCHED_KEYS); };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const listeners: Record<string, (...args: any[]) => void> = {
      connect: () => {
        clearFallbackPolling();
        if (hasConnectedOnce) void qc.invalidateQueries({ queryKey: ['notifications'] });
        hasConnectedOnce = true;
      },
      disconnect: () => scheduleFallbackPolling(),
      connect_error: (err: Error) => {
        if (err?.message?.includes('UNAUTHORIZED')) {
          const now = Date.now();
          if (now - lastRefreshTryAt >= 10_000) { lastRefreshTryAt = now; void refreshSession(); }
        }
        scheduleFallbackPolling();
      },
      'auth:forceLogout': (p?: { reason?: string }) => {
        message.warning(p?.reason ?? 'Phiên đăng nhập đã bị thu hồi');
        markSessionActive(false);
        const apiBase = process.env.NEXT_PUBLIC_API_BASE || '/api';
        void fetch(`${apiBase}/auth/logout`, { method: 'POST', credentials: 'include', headers: { 'x-umbm-client': 'web' } }).catch(() => {});
        qc.clear();
        s.disconnect();
        socket = null;
        currentToken = null;
        router.replace(loginPath(app));
      },
      'system:maintenance': (p?: { enabled?: boolean; message?: string }) => {
        qc.setQueryData(['maintenance'], [p]);
        if (p?.enabled) message.warning(p.message || 'Hệ thống đang chuyển sang chế độ bảo trì');
        else message.success('Hệ thống đã hoàn tất bảo trì và hoạt động bình thường trở lại');
      },
      'system:partitionChanged': (p?: { activeMonth?: string; activeLabel?: string; switchedAt?: string; message?: string }) => {
        const sig = `${p?.activeMonth ?? ''}:${p?.switchedAt ?? ''}`;
        if (sig && sig === lastPartitionSig) return;
        lastPartitionSig = sig;
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        pendingKeys.clear();
        const isInit = Boolean(localSwitchTarget && localSwitchTarget.monthKey === (p?.activeMonth ?? '') && Date.now() - localSwitchTarget.at < 10_000);
        if (isInit) localSwitchTarget = null;
        void qc.invalidateQueries();
        if (!isInit) {
          const label = p?.activeLabel || 'kỳ dữ liệu mới';
          notification.info({ message: `Đã chuyển sang ${label}`, description: p?.message || `Hệ thống vừa chuyển sang dữ liệu ${label} — Đã tự động tải lại dữ liệu mới nhất.`, placement: 'topRight', duration: 5 });
        }
      },
      'notification:new': (p?: RtPayload) => {
        if (isOutOfBranchOrDup('ntf', p)) return;
        if (p?.title && p?.actorId !== userId && typeof window !== 'undefined') {
          const detail = { id: p.id || p.entityId || `rt:${p.code || ''}:${p.title}`, code: p.code, title: p.title, body: p.body || p.summary || '', link: p.link, severity: p.severity };
          window.dispatchEvent(new CustomEvent('umbm:rt-toast', { detail }));
        }
        queueInvalidate([['notifications'], ['mkt-comms'], ['nv-comms'], ['me', 'payslips']]);
      },
      'attendance:event': (p?: RtPayload) => { if (!isOutOfBranchOrDup('att', p)) queueInvalidate(ATT_KEYS); },
      'schedule:published': onSchedule,
      'swap:updated': onSchedule,
      'account:pending': () => queueInvalidate([['accounts'], ['notifications']]),
      'payroll:updated': () => queueInvalidate(PAYROLL_KEYS),
      'ticket:updated': (p?: RtPayload) => { if (!isOutOfBranchOrDup('tck', p)) queueInvalidate([['tickets'], ['ticket-detail'], ['notifications'], ['payroll-snapshots'], ['me', 'payslips']]); },
    };

    for (const [ev, fn] of Object.entries(listeners)) s.on(ev, fn);
    if (typeof window !== 'undefined') window.addEventListener('umbm:socket-token-refreshed', onTokenRefreshed);
    if (!s.connected) { scheduleFallbackPolling(); s.connect(); }
    return () => {
      clearFallbackPolling();
      if (flushTimer) clearTimeout(flushTimer);
      if (typeof window !== 'undefined') window.removeEventListener('umbm:socket-token-refreshed', onTokenRefreshed);
      for (const [ev, fn] of Object.entries(listeners)) s.off(ev, fn);
    };
  }, [app, enabled, message, notification, qc, router, socketToken, userId]);
}
