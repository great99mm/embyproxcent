import {
  Activity,
  BarChart3,
  Globe,
  LayoutDashboard,
  LogOut,
  Moon,
  Route,
  Server,
  Settings,
  Sun,
} from 'lucide-react';
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { useToast } from '../contexts/ToastContext';

const NAV_ITEMS = [
  { to: '/', label: '总览', icon: LayoutDashboard, end: true },
  { to: '/sites', label: '源站', icon: Globe, end: false },
  { to: '/nodes', label: '推流机', icon: Server, end: false },
  { to: '/routing', label: '地区调度', icon: Route, end: false },
  { to: '/analytics', label: '播放分析', icon: BarChart3, end: false },
  { to: '/settings', label: '系统设置', icon: Settings, end: false },
] as const;

/**
 * 响应式主应用框架：
 * - 桌面端采用左侧磨砂侧边栏；
 * - 移动端自动切换为顶部精简栏 + 底部悬浮导航栏。
 */
export function AppShell() {
  const { theme, toggleTheme } = useTheme();
  const { authInfo, logout } = useAuth();
  const toast = useToast();

  const handleLogout = async () => {
    await logout();
    toast.info('已安全退出登录');
  };

  return (
    <div className="min-h-screen lg:flex">
      {/* 桌面端固定侧边栏 */}
      <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:z-30 lg:flex lg:w-64 lg:flex-col lg:border-r lg:border-line lg:bg-card/85 lg:backdrop-blur-2xl">
        <div className="flex h-16 items-center gap-3 px-6">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/15 text-accent">
            <Activity className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold tracking-tight text-ink">
              Emby Proxy Center
            </div>
            <div className="truncate text-xs text-ink-muted">分布式反代控制中心</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-4">
          {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-all ${
                  isActive
                    ? 'bg-accent/14 text-accent shadow-xs'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                }`
              }
            >
              <Icon className="h-4.5 w-4.5 shrink-0" />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="border-t border-line p-3">
          <div className="mb-2 flex items-center justify-between px-2.5 text-xs text-ink-muted">
            <span>当前角色</span>
            <span className="font-medium text-ink-secondary">
              {authInfo?.role === 'readonly' ? '只读观察者' : '管理员'}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={toggleTheme}
              className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-line bg-subtle px-3 py-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="h-3.5 w-3.5" />
                  浅色
                </>
              ) : (
                <>
                  <Moon className="h-3.5 w-3.5" />
                  深色
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-line bg-subtle px-3 py-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-danger/12 hover:text-danger"
            >
              <LogOut className="h-3.5 w-3.5" />
              退出
            </button>
          </div>
        </div>
      </aside>

      {/* 移动端顶部栏 */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-line bg-card/85 px-4 backdrop-blur-xl lg:hidden">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-accent/15 text-accent">
            <Activity className="h-4.5 w-4.5" />
          </div>
          <span className="text-sm font-semibold text-ink">Emby Proxy Center</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={toggleTheme}
            className="rounded-xl p-2 text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
            aria-label="切换明暗主题"
          >
            {theme === 'dark' ? <Sun className="h-4.5 w-4.5" /> : <Moon className="h-4.5 w-4.5" />}
          </button>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="rounded-xl p-2 text-ink-secondary transition-colors hover:bg-danger/12 hover:text-danger"
            aria-label="退出登录"
          >
            <LogOut className="h-4.5 w-4.5" />
          </button>
        </div>
      </header>

      {/* 主内容区域 */}
      <main className="min-w-0 flex-1 pb-24 lg:pb-10 lg:pl-64">
        <div className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          <Outlet />
        </div>
      </main>

      {/* 移动端底部导航栏 */}
      <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-elevated/92 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1.5 backdrop-blur-2xl lg:hidden">
        <div className="grid grid-cols-6 gap-1">
          {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `flex flex-col items-center justify-center gap-1 rounded-xl py-1.5 text-[11px] font-medium transition-colors ${
                  isActive ? 'text-accent' : 'text-ink-muted hover:text-ink'
                }`
              }
            >
              <Icon className="h-4.5 w-4.5" />
              <span className="truncate">{label}</span>
            </NavLink>
          ))}
        </div>
      </nav>
    </div>
  );
}
