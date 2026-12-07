'use client';

import { Alert, Drawer, Grid, Layout, Menu, Spin } from 'antd';
import type { ItemType } from 'antd/es/menu/interface';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { isEmployeeRole, SYSTEM_CONFIG, type Permission } from '@umbm/shared';
import { api } from '@/lib/api';
import { canAccessPath, isUnauthorized, loginPath, resolveLandingRoute, useLogout, useMe } from '@/lib/auth';
import { useRealtime } from '@/lib/realtime';
import { AhrBrandLockup } from './components/AhrBrandLogo';
import { ForcePinChangeModal } from './components/ForcePinChangeModal';
import { RealtimeToastBridge } from './components/RealtimeToastBridge';
import { SiderFooterHelpAndVersion } from './components/SiderFooterHelpAndVersion';
import { TopHeaderBar } from './components/TopHeaderBar';
import { BACKOFFICE_NAV } from './nav-config';
import { BRAND } from './theme';

export function BackofficeShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.lg;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const { data, isLoading, error } = useMe();
  const logout = useLogout('backoffice');
  const mntQ = useQuery({ queryKey: ['maintenance'], queryFn: () => api.get<{ enabled?: boolean; message?: string }[]>('/admin/maintenance'), enabled: !!data, retry: false });
  const activeMaint = mntQ.data?.[0]?.enabled ? mntQ.data[0] : null;

  useRealtime('backoffice', !!data && !data.user.mustChangePin, data?.socketToken, data?.user.id);

  useEffect(() => {
    if (isUnauthorized(error) || (!isLoading && !data)) {
      router.replace(loginPath('backoffice'));
      return;
    }
    if (data && isEmployeeRole(data.user.role)) {
      const nvTarget = pathname.includes('tickets') ? '/nv/ho-tro' : pathname.includes('my-attendance') ? '/nv/cong' : pathname.includes('payroll') ? '/nv/phieu-luong' : pathname.includes('schedules') ? '/nv/lich' : pathname.includes('notifications') ? '/nv/thong-bao' : '/nv';
      router.replace(nvTarget);
      return;
    }
    if (data && !canAccessPath(data.user, pathname, searchParams.get('section'))) {
      router.replace(resolveLandingRoute(data.user, 'backoffice'));
    }
  }, [data, error, isLoading, pathname, router, searchParams]);

  useEffect(() => setDrawerOpen(false), [pathname, searchParams]);

  const isCompactSider = collapsed && !isMobile;

  const menuItems = useMemo<ItemType[]>(() => {
    if (!data) return [];
    const has = (perms: Permission[], roles?: string[]) =>
      (!roles || roles.length === 0 || roles.includes(data.user.role)) &&
      (perms.length === 0 || perms.some((p) => data.user.permissions.includes(p)));
    const groups = BACKOFFICE_NAV.map((g) => ({
      ...g,
      visibleItems: g.items.filter((i) => has(i.perms, i.roles)),
    })).filter((g) => g.visibleItems.length > 0);

    if (isCompactSider) {
      const flat: ItemType[] = [];
      groups.forEach((g, idx) => {
        if (idx > 0) flat.push({ type: 'divider', key: `div-${g.key}` });
        g.visibleItems.forEach((i) => {
          flat.push({
            key: i.key,
            icon: i.icon,
            title: `${i.label} (${g.label})`,
            label: <Link href={i.key}>{i.label}</Link>,
          });
        });
      });
      return flat;
    }

    return groups.map((g) => ({
      key: g.key,
      label: <span style={{ fontSize: 12, fontWeight: 600, color: '#64748B' }}>{g.label}</span>,
      children: g.visibleItems.map((i) => ({
        key: i.key,
        icon: i.icon,
        title: i.label,
        label: <Link href={i.key}>{i.label}</Link>,
      })),
    }));
  }, [data, isCompactSider]);

  const activeNav = useMemo(() => {
    const section = searchParams.get('section');
    const fullKey = section ? `${pathname}?section=${section}` : pathname;
    for (const g of BACKOFFICE_NAV) {
      for (const item of g.items) {
        if (fullKey === item.key) return { group: g.label, item };
      }
    }
    for (const g of BACKOFFICE_NAV) {
      for (const item of g.items) {
        if (pathname === item.key || pathname.startsWith(`${item.key}/`)) return { group: g.label, item };
      }
    }
    return { group: 'Bàn làm việc', item: BACKOFFICE_NAV[0]!.items[0]! };
  }, [pathname, searchParams]);

  if (isLoading || !data || isEmployeeRole(data.user.role) || !canAccessPath(data.user, pathname, searchParams.get('section'))) {
    return (
      <div style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center' }}>
        <Spin tip="Đang tải phiên làm việc..." size="large"><div style={{ width: 120, height: 48 }} /></Spin>
      </div>
    );
  }

  const versionLabel = SYSTEM_CONFIG.version.startsWith('v') ? SYSTEM_CONFIG.version : `v${SYSTEM_CONFIG.version}`;

  const brand = (
    <AhrBrandLockup
      collapsed={isCompactSider}
      subtitle={SYSTEM_CONFIG.brandSubtitle}
      onClick={() => router.push('/dashboard')}
    />
  );

  const menu = (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', padding: isCompactSider ? '8px 0' : '6px 4px' }}>
      <Menu
        className="umbm-sider-menu"
        mode="inline"
        inlineIndent={10}
        inlineCollapsed={isCompactSider}
        defaultOpenKeys={BACKOFFICE_NAV.map((g) => g.key)}
        items={menuItems}
        selectedKeys={[activeNav.item.key]}
        style={{ borderInlineEnd: 'none' }}
      />
    </div>
  );

  const versionFooter = <SiderFooterHelpAndVersion collapsed={isCompactSider} versionLabel={versionLabel} />;

  return (
    <Layout style={{ minHeight: '100dvh' }}>
      <RealtimeToastBridge userId={data.user.id} portal="backoffice" enabled={!data.user.mustChangePin} />
      {!isMobile && (
        <Layout.Sider
          className="umbm-fixed-sider"
          width={260}
          collapsedWidth={68}
          collapsed={collapsed}
          style={{ borderRight: `1px solid ${BRAND.border}`, position: 'fixed', top: 0, left: 0, bottom: 0, height: '100dvh', maxHeight: '100dvh', overflow: 'hidden', zIndex: 100 }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%', maxHeight: '100dvh', overflow: 'hidden' }}>
            {brand}
            {menu}
            {versionFooter}
          </div>
        </Layout.Sider>
      )}

      {isMobile && (
        <Drawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          placement="left"
          width={264}
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column' }, header: { display: 'none' } }}
        >
          {brand}
          {menu}
          {versionFooter}
        </Drawer>
      )}

      <Layout style={{ minWidth: 0, flex: 1, marginLeft: isMobile ? 0 : isCompactSider ? 68 : 260, transition: 'margin-left 0.2s ease' }}>
        <TopHeaderBar
          isMobile={isMobile}
          collapsed={collapsed}
          onToggleNav={() => (isMobile ? setDrawerOpen(true) : setCollapsed((c) => !c))}
          breadcrumbGroup={activeNav.group}
          breadcrumbTitle={activeNav.item.breadcrumbTitle}
          user={data.user}
          onLogout={logout}
        />
        <Layout.Content style={{ padding: isMobile ? '8px 6px' : 20, width: '100%', maxWidth: '100%', overflowX: 'clip' }}>
          {activeMaint && (
            <Alert
              type="warning"
              banner
              showIcon
              style={{ marginBottom: 14, borderRadius: 4, border: '1px solid #F59E0B' }}
              message={`CHẾ ĐỘ BẢO TRÌ ĐANG BẬT: ${activeMaint.message || 'Hệ thống đang bảo trì nâng cấp định kỳ'}`}
            />
          )}
          {children}
        </Layout.Content>
      </Layout>
      <ForcePinChangeModal app="backoffice" />
    </Layout>
  );
}
