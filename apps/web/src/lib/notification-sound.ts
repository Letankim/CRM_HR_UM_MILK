'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export const NOTIFICATION_SOUND_STORAGE_KEY = 'umbm_notification_sound_enabled';
const SOUND_CHANGE_EVENT = 'umbm:notification-sound-change';
const CROSS_TAB_CHIME_KEY = 'umbm_last_chime_at';
const SOUND_SRC = '/thong_bao.mp3';
const AUTO_CHIME_COOLDOWN_MS = 4000;
const CROSS_TAB_CHIME_DEDUP_MS = 2500;
const SELF_ACTION_SUPPRESS_MS = 6000;

let sharedAudio: HTMLAudioElement | null = null;
let lastPlayedAt = 0;
let lastSelfActionAt = 0;
const sessionBaselineUsers = new Set<string>();
const tabSeenByUser = new Map<string, Set<string>>();

/** Đánh dấu tab hiện tại vừa thực hiện thao tác gửi dữ liệu để không tự phát chuông thông báo cho chính người tạo */
export function markSelfAction(): void {
  lastSelfActionAt = Date.now();
}

export function isInSelfActionWindow(): boolean {
  return lastSelfActionAt > 0 && Date.now() - lastSelfActionAt < SELF_ACTION_SUPPRESS_MS;
}

function getAudioInstance(): HTMLAudioElement | null {
  if (typeof window === 'undefined') return null;
  if (!sharedAudio) {
    sharedAudio = new Audio(SOUND_SRC);
    sharedAudio.preload = 'auto';
  }
  return sharedAudio;
}

export function getNotificationSoundEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(NOTIFICATION_SOUND_STORAGE_KEY);
    return raw === null ? true : raw !== 'false' && raw !== '0';
  } catch {
    return true;
  }
}

export function setNotificationSoundEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(NOTIFICATION_SOUND_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  window.dispatchEvent(new CustomEvent<boolean>(SOUND_CHANGE_EVENT, { detail: enabled }));
  if (enabled) {
    playNotificationSound({ force: true });
  }
}

export function playNotificationSound(options?: { force?: boolean }): void {
  if (typeof window === 'undefined') return;
  if (!options?.force && !getNotificationSoundEnabled()) return;

  const now = Date.now();
  if (!options?.force && now - lastPlayedAt < AUTO_CHIME_COOLDOWN_MS) return;
  if (!options?.force) {
    try {
      const prevCrossTab = Number(window.localStorage.getItem(CROSS_TAB_CHIME_KEY) ?? '0');
      if (prevCrossTab > 0 && now - prevCrossTab < CROSS_TAB_CHIME_DEDUP_MS) return;
      window.localStorage.setItem(CROSS_TAB_CHIME_KEY, String(now));
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }
  lastPlayedAt = now;

  try {
    const audio = getAudioInstance();
    if (!audio) return;
    audio.volume = 1;
    audio.currentTime = 0;
    const playPromise = audio.play();
    if (playPromise !== undefined) {
      playPromise.catch(() => {
        const fallback = new Audio(SOUND_SRC);
        fallback.volume = 1;
        void fallback.play().catch(() => {});
      });
    }
  } catch {
    // Ignore audio playback errors if browser blocks autoplay before interaction
  }
}

export function useNotificationSound() {
  const [soundEnabled, setSoundEnabledState] = useState<boolean>(true);

  useEffect(() => {
    setSoundEnabledState(getNotificationSoundEnabled());

    const onCustomChange = (e: Event) => {
      const custom = e as CustomEvent<boolean>;
      setSoundEnabledState(typeof custom.detail === 'boolean' ? custom.detail : getNotificationSoundEnabled());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === NOTIFICATION_SOUND_STORAGE_KEY) {
        setSoundEnabledState(getNotificationSoundEnabled());
      }
    };

    window.addEventListener(SOUND_CHANGE_EVENT, onCustomChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SOUND_CHANGE_EVENT, onCustomChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setSoundEnabled = useCallback((next: boolean) => {
    setSoundEnabledState(next);
    setNotificationSoundEnabled(next);
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled(!getNotificationSoundEnabled());
  }, [setSoundEnabled]);

  const playTestSound = useCallback(() => {
    playNotificationSound({ force: true });
  }, []);

  return { soundEnabled, setSoundEnabled, toggleSound, playTestSound };
}

export function useTrackUnreadNotifications(
  userId: string | undefined,
  unreadKeys: string[],
  ready: boolean,
  onNewKeys?: (newKeys: string[]) => void,
): void {
  const initializedUserRef = useRef<string | null>(null);
  const onNewKeysRef = useRef(onNewKeys);
  onNewKeysRef.current = onNewKeys;

  useEffect(() => {
    if (!userId || !ready || typeof window === 'undefined') return;
    const storageKey = `umbm_tab_seen_notifs_${userId}`;
    let seenSet = tabSeenByUser.get(userId);
    if (!seenSet) {
      seenSet = new Set<string>();
      try {
        const raw = window.sessionStorage.getItem(storageKey);
        if (raw) {
          for (const item of JSON.parse(raw) as string[]) seenSet.add(item);
        }
      } catch {
        // Ignore storage errors
      }
      tabSeenByUser.set(userId, seenSet);
    }

    const persistSeen = () => {
      try {
        const serialized = JSON.stringify(Array.from(seenSet).slice(-400));
        window.sessionStorage.setItem(storageKey, serialized);
      } catch {
        // Ignore storage errors
      }
    };

    // Khi vừa tải trang / reload (F5) hoặc lần đầu mount, chỉ ghi nhận danh sách thông báo hiện có làm mốc chuẩn,
    // tuyệt đối không tự phát chuông cho các thông báo cũ đã có sẵn trước khi tải trang.
    if (initializedUserRef.current !== userId || !sessionBaselineUsers.has(userId)) {
      initializedUserRef.current = userId;
      sessionBaselineUsers.add(userId);
      unreadKeys.forEach((k) => seenSet.add(k));
      persistSeen();
      return;
    }

    const newKeys = unreadKeys.filter((k) => !seenSet.has(k));
    if (newKeys.length > 0) {
      newKeys.forEach((k) => seenSet.add(k));
      persistSeen();
      playNotificationSound();
      onNewKeysRef.current?.(newKeys);
    }
  }, [userId, unreadKeys, ready]);
}
