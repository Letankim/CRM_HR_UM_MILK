'use client';

import { App } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo } from 'react';
import { api } from '@/lib/api';
import {
  buildNotificationCenterUrl,
  claimInTabToast,
  dispatchOsDesktopNotification,
  isTabVisible,
  isUserOutsideCurrentTab,
  shouldTriggerFloatingPopup,
  type FloatingNotifPayload,
} from '@/lib/desktop-notification';
import { playNotificationSound, useTrackUnreadNotifications } from '@/lib/notification-sound';

interface BridgeNotifItem extends FloatingNotifPayload {
  id: string;
  code?: string;
  title: string;
  body?: string;
  targetLabel?: string;
  readStatus?: string;
  created_at?: string;
  link?: string;
  severity?: string;
}

export interface RealtimeToastBridgeProps {
  userId?: string;
  portal: 'backoffice' | 'employee';
  enabled: boolean;
}

export function RealtimeToastBridge({ userId, portal, enabled }: RealtimeToastBridgeProps) {
  const { notification } = App.useApp();
  const qc = useQueryClient();
  const router = useRouter();

  const notifsQ = useQuery({
    queryKey: ['notifications', portal === 'backoffice' ? 'header-bell' : 'nv-bell'],
    queryFn: () => api.list<BridgeNotifItem>('/notifications?per_page=12&sort_by=created_at&sort_order=desc'),
    enabled: enabled && Boolean(userId),
  });

  const navigateNotif = useCallback(
    (id: string, link?: string) => {
      notification.destroy(`ntf-${id}`);
      const isRealId = Boolean(id) && !id.startsWith('rt:');
      if (isRealId) {
        void api
          .post(`/notifications/${id}/read`, {})
          .then(() => qc.invalidateQueries({ queryKey: ['notifications'] }))
          .catch(() => {});
      }
      router.push(link || buildNotificationCenterUrl(portal, isRealId ? id : undefined));
    },
    [notification, portal, qc, router],
  );

  const presentNotifications = useCallback(
    (items: BridgeNotifItem[]) => {
      if (items.length === 0) return;

      if (isTabVisible()) {
        let shown = 0;
        for (const item of items) {
          if (shown >= 3) break;
          if (!claimInTabToast(item.id)) continue;
          shown += 1;
          notification.open({
            key: `ntf-${item.id}`,
            message: item.title,
            description: item.body || 'Bấm để xem chi tiết thông báo',
            placement: 'topRight',
            duration: 6,
            style: { cursor: 'pointer' },
            onClick: () => navigateNotif(item.id, item.link),
          });
        }
      }

      if (isUserOutsideCurrentTab()) {
        for (const item of items.slice(0, 3)) {
          if (shouldTriggerFloatingPopup(item.id)) {
            void dispatchOsDesktopNotification(item, portal, navigateNotif);
          }
        }
      }
    },
    [navigateNotif, notification, portal],
  );

  useEffect(() => {
    if (!enabled || !userId || typeof window === 'undefined') return;
    const onRtToast = (e: Event) => {
      const detail = (e as CustomEvent<BridgeNotifItem>).detail;
      if (!detail?.id || !detail?.title) return;
      playNotificationSound();
      presentNotifications([detail]);
    };
    window.addEventListener('umbm:rt-toast', onRtToast);
    return () => window.removeEventListener('umbm:rt-toast', onRtToast);
  }, [enabled, presentNotifications, userId]);

  const notifItems = notifsQ.data?.data ?? [];
  const unreadKeys = useMemo(
    () => notifItems.filter((n) => n.readStatus === 'UNREAD').map((n) => `ntf:${n.id}`),
    [notifItems],
  );

  useTrackUnreadNotifications(
    enabled ? userId : undefined,
    unreadKeys,
    enabled && notifsQ.isSuccess,
    (newKeys) => {
      const newlyArrived = notifItems.filter((n) => newKeys.includes(`ntf:${n.id}`));
      presentNotifications(newlyArrived);
    },
  );

  return null;
}
