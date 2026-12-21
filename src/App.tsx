import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  Clock,
  Code2,
  Crown,
  LayoutDashboard,
  Lock,
  Menu,
  RefreshCw,
  ShieldAlert,
  Wallet,
  X,
} from 'lucide-react';
import { ActiveTradeCard } from './components/ActiveTradeCard';
import { AlertsPanel } from './components/AlertsPanel';
import { BehaviorIntelligencePanel } from './components/BehaviorIntelligencePanel';
import { BotWebhookView } from './components/BotWebhookView';
import { FastScalpWorkbench } from './components/FastScalpWorkbench';
import { IndicatorMatrix } from './components/IndicatorMatrix';
import { ShadowQualityStrip } from './components/ShadowQualityStrip';
import { ZecChartSuite } from './components/ZecChartSuite';
import { ZecRadarPanel } from './components/ZecRadarPanel';
import { useAuth } from './context/AuthContext';
import { formatRemainingCountdown, type PlanId } from './lib/validation';
import { AboutPage } from './pages/AboutPage';
import { AdminPage } from './pages/AdminPage';
import { AuthSubscriptionPage } from './pages/AuthSubscriptionPage';
import { ContactPage } from './pages/ContactPage';
import { DepositPage } from './pages/DepositPage';
import { LandingPage } from './pages/LandingPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { ProfilePage } from './pages/ProfilePage';
import { PublicLayout, type AppRoute } from './pages/PublicLayout';
import { VipPage } from './pages/VipPage';
import type {
  DashboardPayload,
  SignalDirection,
  TelegramAlert,
  Timeframe,
  TradeMode,
} from './types/trading';

type NavSection = 'overview' | 'indicators' | 'alerts' | 'webhook';

function parseRouteFromPath(pathname: string): AppRoute {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/dashboard') return 'dashboard';
  if (clean === '/about') return 'about';
  if (clean === '/profile') return 'profile';
  if (clean === '/vip') return 'vip';
  if (clean === '/deposit') return 'deposit';
  if (clean === '/admin') return 'admin';
  if (clean === '/auth' || clean === '/login' || clean === '/signup' || clean === '/pricing') {
    return 'auth';
  }
  if (clean === '/privacy') return 'privacy';
  if (clean === '/contact') return 'contact';
  return 'index';
}

function pathForRoute(route: AppRoute): string {
  if (route === 'index') return '/';
  return `/${route}`;
}

export default function App() {
  const { user, profile, subscription, access, authReady } = useAuth();
  const [route, setRoute] = useState<AppRoute>(() =>
    typeof window !== 'undefined' ? parseRouteFromPath(window.location.pathname) : 'index'
  );
  const [selectedSignupPlan, setSelectedSignupPlan] = useState<PlanId | undefined>(undefined);

  const navigate = useCallback((next: AppRoute, options?: { plan?: PlanId }) => {
    setSelectedSignupPlan(options?.plan);
    setRoute(next);
    if (typeof window !== 'undefined') {
      const targetPath = pathForRoute(next);
      if (window.location.pathname !== targetPath) {
        window.history.pushState({}, '', targetPath);
      }
      window.scrollTo({ top: 0 });
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setRoute(parseRouteFromPath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeNav, setActiveNav] = useState<NavSection>('overview');
  const [timeframe, setTimeframe] = useState<Timeframe>('15m');
  const [selectedAlert, setSelectedAlert] = useState<TelegramAlert | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [updatingTradeMode, setUpdatingTradeMode] = useState(false);
  const [telegramPulse, setTelegramPulse] = useState<{
    active: boolean;
    signal: SignalDirection | null;
  }>({ active: false, signal: null });
  const seenTelegramIdRef = useRef<string | null>(null);
  const pulseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerTelegramPulse = useCallback((signal: SignalDirection | null) => {
    if (pulseTimeoutRef.current) {
      clearTimeout(pulseTimeoutRef.current);
    }
    setTelegramPulse({ active: true, signal });
    pulseTimeoutRef.current = setTimeout(() => {
      setTelegramPulse({ active: false, signal: null });
    }, 15_000);
  }, []);

  useEffect(() => {
    return () => {
      if (pulseTimeoutRef.current) clearTimeout(pulseTimeoutRef.current);
    };
  }, []);

  const loadDashboard = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await fetch('/api/dashboard');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to fetch market telemetry');
      setData(json as DashboardPayload);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to connect to market data server');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (route !== 'dashboard' || !authReady || !access.hasAccess) return;
    loadDashboard(false);
  }, [access.hasAccess, authReady, loadDashboard, route]);

  useEffect(() => {
    if (route !== 'dashboard' || !authReady || !access.hasAccess || !autoRefresh) return;
    const timer = setInterval(() => {
      loadDashboard(false);
    }, 15000);
    return () => clearInterval(timer);
  }, [access.hasAccess, authReady, autoRefresh, loadDashboard, route]);

  const activeBaseScore =
    (data?.botStatus.tradeMode ?? 'FAST') === 'FAST'
      ? (data?.botStatus.fastMinScore ?? 70)
      : 88;

  useEffect(() => {
    if (!data) return;
    const latestVerified = data.alerts.find(
      (a) => a.telegramForwarded && a.score >= (a.adaptiveMinScore ?? activeBaseScore)
    );
    if (!latestVerified) {
      if (seenTelegramIdRef.current === null) {
        seenTelegramIdRef.current = '__NONE__';
      }
      return;
    }
    const isInitialLoad = seenTelegramIdRef.current === null;
    const isFreshDispatch =
      Date.now() - Date.parse(latestVerified.sentAt) <= 30_000;
    if (
      (isInitialLoad && isFreshDispatch) ||
      (!isInitialLoad && seenTelegramIdRef.current !== latestVerified.id)
    ) {
      triggerTelegramPulse(latestVerified.signal);
    }
    seenTelegramIdRef.current = latestVerified.id;
  }, [data, triggerTelegramPulse, activeBaseScore]);

  const handleAlertCreated = (newAlert: TelegramAlert) => {
    if (newAlert.telegramForwarded && newAlert.score >= (newAlert.adaptiveMinScore ?? activeBaseScore)) {
      seenTelegramIdRef.current = newAlert.id;
      triggerTelegramPulse(newAlert.signal);
    }
    setData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        alerts: [newAlert, ...prev.alerts.filter((a) => a.id !== newAlert.id)],
      };
    });
    loadDashboard(false);
  };

  const handleToggleAutoDispatch = async () => {
    try {
      const res = await fetch('/api/bot/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !(data?.botStatus.autoDispatchEnabled ?? true) }),
      });
      if (res.ok) {
        const nextStatus = await res.json();
        setData((prev) => (prev ? { ...prev, botStatus: nextStatus } : prev));
      }
    } catch {
      // ignore transient error
    }
  };

  const handleToggleTradeMode = async (requestedMode?: TradeMode) => {
    const currentMode: TradeMode = data?.botStatus.tradeMode ?? 'FAST';
    const nextMode: TradeMode =
      requestedMode ?? (currentMode === 'FAST' ? 'STRICT' : 'FAST');
    if (updatingTradeMode || (requestedMode && requestedMode === currentMode)) {
      return;
    }
    setUpdatingTradeMode(true);
    try {
      const res = await fetch('/api/bot/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: nextMode }),
      });
      if (res.ok) {
        const nextStatus = await res.json();
        setData((prev) => (prev ? { ...prev, botStatus: nextStatus } : prev));
        loadDashboard(false);
      }
    } catch {
      // ignore transient error
    } finally {
      setUpdatingTradeMode(false);
    }
  };

  const handleSaveFastConfig = async (config: { fastMinScore: number; fastRiskPct: number }) => {
    const res = await fetch('/api/bot/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: data?.botStatus.tradeMode ?? 'FAST',
        fastMinScore: config.fastMinScore,
        fastRiskPct: config.fastRiskPct,
      }),
    });
    if (!res.ok) {
      throw new Error('Failed to save Fast Scalp settings');
    }
    const nextStatus = await res.json();
    setData((prev) => (prev ? { ...prev, botStatus: nextStatus } : prev));
    await loadDashboard(false);
  };

  const handleForceScan = async (): Promise<{ confirmed: boolean; note: string } | null> => {
    const res = await fetch('/api/bot/scan-now', { method: 'POST' });
    const json = await res.json();
    if (!res.ok) {
      throw new Error(json.error || 'Live scan failed');
    }
    if (json.alert) {
      handleAlertCreated(json.alert as TelegramAlert);
    } else {
      await loadDashboard(false);
    }
    return {
      confirmed: Boolean(json.confirmed),
      note: String(json.note ?? json.botStatus?.lastScanNote ?? ''),
    };
  };

  const navItems: { id: NavSection; label: string; icon: React.ReactNode }[] = [
    { id: 'overview', label: 'Trading Desk', icon: <LayoutDashboard className="w-4 h-4" /> },
    { id: 'indicators', label: 'SMC & MTF Matrix', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'alerts', label: 'Telegram Alerts', icon: <Bell className="w-4 h-4" /> },
    { id: 'webhook', label: 'Bot Integration', icon: <Code2 className="w-4 h-4" /> },
  ];

  const activeSnapshot = data
    ? timeframe === '15m'
      ? data.m15
      : timeframe === '1h'
        ? data.h1
        : timeframe === '4h'
          ? data.h4
          : data.d1
    : null;

  const c15 = data?.m15.latestClosed;
  const c1h = data?.h1.latestClosed;
  const c4h = data?.h4.latestClosed;

  const adxValue = c15?.adx14 ?? null;
  const adxStateLabel =
    adxValue === null
      ? 'Calculating'
      : adxValue < 20
        ? 'Ranging (< 20)'
        : adxValue > 22
          ? 'Trending (> 22)'
          : 'Weak (20–22)';

  const rsiValue = c15?.rsi14 ?? null;
  const rsiLabel =
    rsiValue === null
      ? 'Calculating'
      : rsiValue <= 35
        ? 'Oversold Watch'
        : rsiValue >= 65
          ? 'Overbought Watch'
          : 'Neutral';

  const sectionTitleMap: Record<NavSection, string> = {
    overview: 'Institutional SMC Desk',
    indicators: 'SMC & MTF Matrix',
    alerts: 'Telegram Alerts',
    webhook: 'Bot Integration',
  };

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full">
      <div className="h-14 px-5 flex items-center justify-between border-b border-slate-800/80">
        <button
          type="button"
          onClick={() => navigate('index')}
          className="font-[family-name:var(--font-display)] text-lg font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0 cursor-pointer hover:text-amber-300 transition-colors"
        >
          ZecPulse
        </button>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="lg:hidden p-1.5 text-slate-400 hover:text-slate-100 cursor-pointer"
          aria-label="Close navigation menu"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav aria-label="Dashboard sections" className="px-3 py-4 space-y-1">
        {navItems.map((item) => {
          const isActive = activeNav === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveNav(item.id);
                setMobileMenuOpen(false);
              }}
              className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isActive
                  ? 'bg-slate-800/90 text-amber-400'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/40'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {data && (
        <div className="mt-auto px-5 py-5 border-t border-slate-800/80 space-y-3 text-xs">
          <div className="font-medium text-slate-300">SMC & Account Context</div>
          <div className="divide-y divide-slate-800/70 font-mono tabular-nums">
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Radar State</span>
              <span className="text-sky-300 text-[11px] font-semibold">
                {data.zecRadar.opportunityState} (v{data.zecRadar.futuresPlan.version})
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Behavior Regime</span>
              <span className="text-amber-300 text-[11px]">
                {data.behaviorIntelligence.regime.replace(/_/g, ' ')}
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">4H / 1D Macro</span>
              <span
                className={
                  data.h4.trendBias === 'BULLISH'
                    ? 'text-emerald-400'
                    : data.h4.trendBias === 'BEARISH'
                      ? 'text-rose-400'
                      : 'text-slate-300'
                }
              >
                {data.h4.trendBias.slice(0, 4)} · {data.d1.trendBias.slice(0, 4)}
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">BTC Leader (1h)</span>
              <span
                className={
                  data.marketIntelligence.btcTrend1h === 'BULLISH'
                    ? 'text-emerald-400'
                    : data.marketIntelligence.btcTrend1h === 'BEARISH'
                      ? 'text-rose-400'
                      : 'text-slate-300'
                }
              >
                {data.marketIntelligence.btcTrend1h} ({data.marketIntelligence.btcChange15mPct >= 0 ? '+' : ''}
                {data.marketIntelligence.btcChange15mPct}%)
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Volatility Regime</span>
              <span className="text-slate-200">
                {data.marketIntelligence.volatilityRegime}
                {data.marketIntelligence.isSqueeze ? ' · SQUEEZE' : ''}
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">15m Sweep</span>
              <span className="text-amber-300">
                {data.m15.liquiditySweep.type === 'NONE'
                  ? 'None'
                  : data.m15.liquiditySweep.type === 'SWEEP_REJECTION'
                    ? 'Rejection'
                    : data.m15.liquiditySweep.type.replace('_SWEEP', '')}
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Win Rate · Risk</span>
              <span className="text-emerald-400">
                {data.performance.winRate.toFixed(1)}% · {data.performance.effectiveRiskPct.toFixed(2)}%
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Trade Mode</span>
              <button
                type="button"
                onClick={() => handleToggleTradeMode()}
                disabled={updatingTradeMode}
                aria-label="Toggle between FAST scalp mode and STRICT institutional mode"
                className={`cursor-pointer font-mono font-semibold disabled:opacity-60 ${
                  (data.botStatus.tradeMode ?? 'FAST') === 'FAST'
                    ? 'text-amber-300'
                    : 'text-sky-300'
                }`}
              >
                {(data.botStatus.tradeMode ?? 'FAST') === 'FAST'
                  ? `FAST (${data.botStatus.fastMinScore ?? 70}+)`
                  : 'STRICT (88+)'}
              </button>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Adaptive Gate</span>
              <span
                className={
                  data.performance.adaptiveMinScore > activeBaseScore
                    ? 'text-amber-300'
                    : 'text-slate-200'
                }
              >
                {data.performance.adaptiveMinScore}/100
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Hard Gate</span>
              <span
                className={`px-1.5 py-0.5 rounded transition-all ${
                  telegramPulse.active
                    ? 'dispatch-glow-gate text-emerald-300 border border-emerald-400/70'
                    : data.hardFilter.passed
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                }`}
              >
                {data.hardFilter.passed ? 'OPEN' : 'BLOCKED'}
              </span>
            </div>
            <div className="py-2 flex items-center justify-between gap-2">
              <span className="text-slate-500 font-sans">Auto Telegram</span>
              <button
                type="button"
                onClick={handleToggleAutoDispatch}
                className={`cursor-pointer font-mono ${
                  !data.botStatus.telegramConfigured
                    ? 'text-amber-300'
                    : data.botStatus.autoDispatchEnabled
                      ? 'text-emerald-400'
                      : 'text-slate-500'
                }`}
              >
                {!data.botStatus.telegramConfigured
                  ? 'SET SECRETS'
                  : data.botStatus.autoDispatchEnabled
                    ? 'ACTIVE'
                    : 'PAUSED'}
              </button>
            </div>
          </div>
          <div className="text-[11px] text-slate-400 leading-relaxed">
            {data.botStatus.lastScanNote}
          </div>
          <div className="text-[11px] text-slate-500">Feed: {data.ticker.source}</div>

          <div className="pt-3 border-t border-slate-800/70 space-y-2">
            {user && (
              <div className="space-y-1">
                <div className="text-[11px] text-slate-300 truncate">
                  {profile?.displayName || user.email}
                  {subscription ? ` · ${subscription.planId}` : ''}
                </div>
                {(access.mode === 'TRIAL' || access.mode === 'VIP') && (
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                    <span className="inline-flex items-center gap-1 text-slate-400 font-sans">
                      <Clock className="w-3 h-3 text-amber-400" />
                      {access.mode === 'VIP' ? 'VIP' : 'Trial'}
                    </span>
                    <span className={access.mode === 'VIP' ? 'text-emerald-400' : 'text-amber-300'}>
                      {formatRemainingCountdown(access.remainingMs)}
                    </span>
                  </div>
                )}
                {access.mode === 'ADMIN' && (
                  <div className="text-[11px] font-mono text-amber-300">ADMIN ACCESS</div>
                )}
              </div>
            )}
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
              <button
                type="button"
                onClick={() => navigate('index')}
                className="hover:text-amber-300 cursor-pointer"
              >
                Home
              </button>
              <button
                type="button"
                onClick={() => navigate('profile')}
                className="hover:text-amber-300 cursor-pointer"
              >
                Profile
              </button>
              <button
                type="button"
                onClick={() => navigate('vip')}
                className="hover:text-amber-300 cursor-pointer"
              >
                VIP
              </button>
              <button
                type="button"
                onClick={() => navigate('deposit')}
                className="hover:text-amber-300 cursor-pointer"
              >
                Deposit
              </button>
              <button
                type="button"
                onClick={() => navigate('contact')}
                className="hover:text-amber-300 cursor-pointer"
              >
                Contact
              </button>
              <button
                type="button"
                onClick={() => navigate('privacy')}
                className="hover:text-amber-300 cursor-pointer"
              >
                Privacy
              </button>
              {access.isFirebaseAdmin && (
                <button
                  type="button"
                  onClick={() => navigate('admin')}
                  className="text-amber-300 hover:text-amber-200 cursor-pointer"
                >
                  Admin
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (route !== 'dashboard') {
    return (
      <PublicLayout currentRoute={route} onNavigate={navigate}>
        {route === 'index' && <LandingPage onNavigate={navigate} />}
        {route === 'about' && <AboutPage onNavigate={navigate} />}
        {route === 'auth' && (
          <AuthSubscriptionPage initialPlan={selectedSignupPlan} onNavigate={navigate} />
        )}
        {route === 'profile' && <ProfilePage onNavigate={navigate} />}
        {route === 'vip' && <VipPage onNavigate={navigate} />}
        {route === 'deposit' && <DepositPage onNavigate={navigate} />}
        {route === 'admin' && <AdminPage onNavigate={navigate} />}
        {route === 'privacy' && <PrivacyPage onNavigate={navigate} />}
        {route === 'contact' && <ContactPage onNavigate={navigate} />}
      </PublicLayout>
    );
  }

  // 24-Hour Free Trial / VIP / Account Access Gate on /dashboard
  if (!authReady) {
    return (
      <PublicLayout currentRoute="dashboard" onNavigate={navigate}>
        <div className="max-w-[760px] mx-auto px-4 py-24 text-center text-sm text-slate-400">
          جارٍ التحقق من صلاحية الدخول للوحة التداول...
        </div>
      </PublicLayout>
    );
  }

  if (!user) {
    return (
      <PublicLayout currentRoute="dashboard" onNavigate={navigate}>
        <div className="max-w-[560px] mx-auto px-4 py-20">
          <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-8 text-center space-y-5">
            <div className="w-12 h-12 mx-auto rounded-lg bg-amber-500/15 border border-amber-500/35 flex items-center justify-center text-amber-300">
              <Lock className="w-6 h-6" />
            </div>
            <div className="space-y-2">
              <h1 className="text-2xl font-bold text-slate-50">سجّل دخولك لفتح لوحة التداول</h1>
              <p className="text-sm text-slate-400 leading-relaxed">
                يحصل كل عضو جديد على أول 24 ساعة تجربة مجانية كاملة لجميع أدوات ZecPulse فور
                التسجيل، وبعد انتهاء التجربة يمكنك الترقية إلى إحدى باقات VIP.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => navigate('auth')}
                className="px-5 py-2.5 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-semibold transition-colors cursor-pointer"
              >
                دخول / إنشاء حساب مجاني (24 ساعة)
              </button>
              <button
                type="button"
                onClick={() => navigate('vip')}
                className="px-5 py-2.5 rounded-md border border-slate-700 hover:border-slate-500 text-slate-200 text-sm font-medium transition-colors cursor-pointer"
              >
                استعراض باقات VIP
              </button>
            </div>
          </div>
        </div>
      </PublicLayout>
    );
  }

  if (!access.hasAccess) {
    const isBanned = access.mode === 'BANNED';
    return (
      <PublicLayout currentRoute="dashboard" onNavigate={navigate}>
        <div className="max-w-[600px] mx-auto px-4 py-20">
          <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-8 text-center space-y-5">
            <div
              className={`w-12 h-12 mx-auto rounded-lg border flex items-center justify-center ${
                isBanned
                  ? 'bg-rose-500/15 border-rose-500/35 text-rose-300'
                  : 'bg-amber-500/15 border-amber-500/35 text-amber-300'
              }`}
            >
              {isBanned ? <ShieldAlert className="w-6 h-6" /> : <Clock className="w-6 h-6" />}
            </div>
            <div className="space-y-2">
              <h1 className="text-2xl font-bold text-slate-50">
                {isBanned ? 'تم إيقاف هذا الحساب مؤقتاً' : 'انتهت الفترة المجانية (24 ساعة)'}
              </h1>
              <p className="text-sm text-slate-400 leading-relaxed">
                {isBanned
                  ? 'تم تقييد الوصول إلى لوحة التداول لهذا الحساب. يرجى التواصل مع الإدارة عبر صفحة تواصل معنا لمراجعة حالة حسابك.'
                  : 'شكراً لتجربة ZecPulse خلال أول 24 ساعة. لمتابعة الدخول إلى لوحة التداول السريع وتنبيهات السوق الحية، يرجى تفعيل اشتراك VIP.'}
              </p>
            </div>
            {!isBanned && (
              <div className="bg-[#0B0E11] border border-slate-800 rounded-md px-4 py-3 inline-flex items-center gap-3 text-xs">
                <span className="text-slate-400">رصيد المحفظة الحالي:</span>
                <span dir="ltr" className="font-mono font-semibold text-slate-100">
                  ${(profile?.walletBalanceUsd ?? 0).toFixed(2)}
                </span>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              {!isBanned ? (
                <>
                  <button
                    type="button"
                    onClick={() => navigate('vip')}
                    className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-semibold transition-colors cursor-pointer"
                  >
                    <Crown className="w-4 h-4" />
                    اشترك في VIP الآن
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('deposit')}
                    className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-md border border-slate-700 hover:border-slate-500 text-slate-200 text-sm font-medium transition-colors cursor-pointer"
                  >
                    <Wallet className="w-4 h-4" />
                    إيداع رصيد
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => navigate('contact')}
                  className="px-5 py-2.5 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-semibold transition-colors cursor-pointer"
                >
                  تواصل مع الإدارة
                </button>
              )}
              <button
                type="button"
                onClick={() => navigate('profile')}
                className="px-5 py-2.5 rounded-md border border-slate-800 hover:border-slate-600 text-slate-300 text-sm font-medium transition-colors cursor-pointer"
              >
                الملف الشخصي
              </button>
            </div>
          </div>
        </div>
      </PublicLayout>
    );
  }

  return (
    <div className="min-h-screen bg-[#0B0E11] text-slate-100 flex">
      <aside className="hidden lg:block w-[248px] shrink-0 bg-[#121417] border-r border-slate-800/80 sticky top-0 h-screen">
        {renderSidebarContent()}
      </aside>

      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-black/60" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative z-10 w-[260px] bg-[#121417] border-r border-slate-800 h-full">
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 px-4 sm:px-6 border-b border-[#2B3139] bg-[#181A20]/95 backdrop-blur-sm sticky top-0 z-30 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-400 hover:text-slate-100 cursor-pointer"
              aria-label="Open navigation menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2.5 text-sm truncate">
              <span className="font-[family-name:var(--font-display)] font-bold text-[#F0B90B] hidden sm:inline">
                ZEC/USDT
              </span>
              {data && (
                <>
                  <span className="font-mono tabular-nums font-bold text-[#EAECEF] hidden sm:inline">
                    ${data.ticker.lastPrice.toFixed(2)}
                  </span>
                  <span
                    className={`font-mono tabular-nums text-xs font-semibold hidden sm:inline ${
                      data.ticker.priceChangePercent >= 0 ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                    }`}
                  >
                    {data.ticker.priceChangePercent >= 0 ? '+' : ''}
                    {data.ticker.priceChangePercent.toFixed(2)}%
                  </span>
                  <span className="text-[#2B3139] hidden md:inline" aria-hidden="true">|</span>
                </>
              )}
              <span className="font-medium text-[#B7BDC6] truncate">
                {sectionTitleMap[activeNav]}
              </span>
              {data && (
                <>
                  <span className="text-[#2B3139] hidden xl:inline" aria-hidden="true">·</span>
                  <span className="text-xs font-mono tabular-nums text-[#FCD535] hidden xl:inline">
                    {data.behaviorIntelligence.regime.replace(/_/g, ' ')}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setAutoRefresh((v) => !v)}
              className={`px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                autoRefresh
                  ? 'bg-[#2B3139] border-[#363C45] text-[#EAECEF]'
                  : 'bg-transparent border-[#2B3139] text-[#848E9C] hover:text-[#EAECEF]'
              }`}
            >
              {autoRefresh ? 'Auto 15s On' : 'Auto Off'}
            </button>
            <button
              type="button"
              onClick={() => loadDashboard(true)}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-3 sm:p-5 pb-20 lg:pb-6 max-w-[1440px] w-full mx-auto space-y-4 sm:space-y-5">
          {error && (
            <div className="bg-rose-500/10 border border-rose-500/30 rounded-lg px-5 py-4 flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-rose-200">
                  Market Data Connection Interrupted
                </p>
                <p className="text-xs text-rose-300/80 mt-0.5">{error}</p>
              </div>
              <button
                type="button"
                onClick={() => loadDashboard(true)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-md bg-rose-500 text-white hover:bg-rose-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Retry Feed
              </button>
            </div>
          )}

          {loading && !data ? (
            <div className="space-y-6 animate-pulse">
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                {[0, 1, 2, 3].map((idx) => (
                  <div key={idx} className="h-28 bg-[#181A20] border border-slate-800/90 rounded-lg" />
                ))}
              </div>
              <div className="h-44 bg-[#181A20] border border-slate-800/90 rounded-lg" />
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
                <div className="xl:col-span-8 h-[560px] bg-[#181A20] border border-slate-800/90 rounded-lg" />
                <div className="xl:col-span-4 h-[560px] bg-[#181A20] border border-slate-800/90 rounded-lg" />
              </div>
            </div>
          ) : null}

          {data && activeSnapshot && (
            <>
              {/* Unified Binance-Style Market Ticker & Telemetry Strip */}
              <section
                aria-label="Institutional ZEC/USDT telemetry metrics"
                className="grid grid-cols-2 xl:grid-cols-4 bg-[#181A20] border border-[#2B3139] rounded-md divide-y xl:divide-y-0 xl:divide-x divide-[#2B3139]"
              >
                <div className="px-4 py-3.5">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[#848E9C]">
                    <span className="truncate">ZEC / USDT Spot</span>
                    <span
                      className={`font-mono tabular-nums font-semibold shrink-0 ${
                        data.ticker.priceChangePercent >= 0 ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                      }`}
                    >
                      {data.ticker.priceChangePercent >= 0 ? '+' : ''}
                      {data.ticker.priceChangePercent.toFixed(2)}%
                    </span>
                  </div>
                  <div className="mt-1 font-mono tabular-nums text-xl sm:text-2xl font-bold text-[#EAECEF]">
                    ${data.ticker.lastPrice.toFixed(2)}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[10px] sm:text-xs font-mono tabular-nums text-[#707A8A]">
                    <span>VWAP ${data.marketIntelligence.vwap15m.toFixed(2)}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {data.marketIntelligence.vwapDistancePct >= 0 ? '+' : ''}
                      {data.marketIntelligence.vwapDistancePct}%
                    </span>
                  </div>
                </div>

                <div className="px-4 py-3.5">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[#848E9C]">
                    <span className="truncate">ADX (14)</span>
                    <span
                      className={`font-medium truncate ${
                        (adxValue ?? 0) > 22
                          ? 'text-[#0ECB81]'
                          : (adxValue ?? 0) < 20
                            ? 'text-[#F6465D]'
                            : 'text-[#FCD535]'
                      }`}
                    >
                      {adxStateLabel}
                    </span>
                  </div>
                  <div className="mt-1 font-mono tabular-nums text-xl sm:text-2xl font-bold text-[#EAECEF]">
                    {adxValue !== null ? adxValue.toFixed(1) : '—'}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[10px] sm:text-xs font-mono tabular-nums text-[#707A8A]">
                    <span>RVOL {c15 ? `${c15.volumeRatio.toFixed(2)}x` : '—'}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {data.marketIntelligence.volatilityRegime}
                      {data.marketIntelligence.isSqueeze ? ' · SQZ' : ''}
                    </span>
                  </div>
                </div>

                <div className="px-4 py-3.5">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[#848E9C]">
                    <span className="truncate">RSI (14)</span>
                    <span
                      className={`font-medium truncate ${
                        data.m15.divergence === 'BULLISH'
                          ? 'text-[#0ECB81]'
                          : data.m15.divergence === 'BEARISH'
                            ? 'text-[#F6465D]'
                            : 'text-[#B7BDC6]'
                      }`}
                    >
                      {data.m15.divergence !== 'NONE' ? `${data.m15.divergence} Div` : rsiLabel}
                    </span>
                  </div>
                  <div className="mt-1 font-mono tabular-nums text-xl sm:text-2xl font-bold text-[#EAECEF]">
                    {rsiValue !== null ? rsiValue.toFixed(2) : '—'}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[10px] sm:text-xs font-mono tabular-nums text-[#707A8A]">
                    <span>1H {c1h?.rsi14?.toFixed(1) ?? '—'}</span>
                    <span aria-hidden="true">·</span>
                    <span>4H {c4h?.rsi14?.toFixed(1) ?? '—'}</span>
                  </div>
                </div>

                <div className="px-4 py-3.5">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-[#848E9C]">
                    <span className="truncate">SMC Gate</span>
                    <span
                      className={`font-medium inline-flex items-center gap-1 px-1.5 py-0.5 rounded transition-all shrink-0 ${
                        telegramPulse.active
                          ? 'dispatch-glow-gate text-[#2EE59D] border border-[#0ECB81]/70'
                          : data.hardFilter.passed
                            ? 'text-[#0ECB81]'
                            : 'text-[#F6465D]'
                      }`}
                    >
                      <Activity className="w-3 h-3" />
                      {data.hardFilter.passed ? 'Open' : 'Blocked'}
                    </span>
                  </div>
                  <div className="mt-1 font-mono tabular-nums text-xl sm:text-2xl font-bold text-[#EAECEF]">
                    {data.m15.orderBlocks.length} OB · {data.m15.fvgs.length} FVG
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[10px] sm:text-xs font-mono tabular-nums text-[#707A8A]">
                    <span>
                      {data.marketIntelligence.structure15m === 'CONSOLIDATION'
                        ? 'RANGE'
                        : data.marketIntelligence.structure15m.replace('_', ' ')}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>BTC {data.marketIntelligence.btcTrend1h}</span>
                  </div>
                </div>
              </section>

              {/* Active Trade, Position Sizing & Win Rate Summary */}
              {(activeNav === 'overview' || activeNav === 'alerts') && (
                <ActiveTradeCard
                  activeTrade={data.activeTrade}
                  tradesHistory={data.tradesHistory}
                  performance={data.performance}
                  marketIntelligence={data.marketIntelligence}
                  livePrice={data.ticker.lastPrice}
                  selectedAlert={selectedAlert}
                  telegramPulse={telegramPulse}
                  onTradeUpdated={() => loadDashboard(true)}
                />
              )}

              {activeNav === 'overview' && (
                <>
                  <FastScalpWorkbench
                    radar={data.zecRadar}
                    hardFilter={data.hardFilter}
                    dataIntegrity={data.dataIntegrity}
                    activeTrade={data.activeTrade}
                    performance={data.performance}
                    botStatus={data.botStatus}
                    livePrice={data.ticker.lastPrice}
                    tradeModeUpdating={updatingTradeMode}
                    onTradeModeChange={(mode) => handleToggleTradeMode(mode)}
                    onSaveFastConfig={handleSaveFastConfig}
                    onForceScan={handleForceScan}
                  />

                  <ShadowQualityStrip refreshSignal={data.updatedAt} />

                  <ZecRadarPanel
                    radar={data.zecRadar}
                    tradeMode={data.botStatus.tradeMode ?? 'FAST'}
                    adaptiveMinScore={data.performance.adaptiveMinScore}
                    tradeModeUpdating={updatingTradeMode}
                    onTradeModeChange={(mode) => handleToggleTradeMode(mode)}
                  />

                  <BehaviorIntelligencePanel
                    behavior={data.behaviorIntelligence}
                    ticker={data.ticker}
                  />

                  <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch">
                    <div className="xl:col-span-8">
                      <ZecChartSuite
                        snapshot={activeSnapshot}
                        activeTimeframe={timeframe}
                        onTimeframeChange={setTimeframe}
                        selectedAlert={selectedAlert}
                        onClearAlert={() => setSelectedAlert(null)}
                      />
                    </div>
                    <div className="xl:col-span-4">
                      <AlertsPanel
                        alerts={data.alerts}
                        selectedAlertId={selectedAlert?.id ?? null}
                        onSelectAlert={(alert) =>
                          setSelectedAlert((curr) => (curr?.id === alert.id ? null : alert))
                        }
                        m15={data.m15}
                        h1={data.h1}
                        h4={data.h4}
                        adaptiveMinScore={data.performance.adaptiveMinScore}
                        onAlertCreated={handleAlertCreated}
                        onScanCompleted={() => loadDashboard(false)}
                      />
                    </div>
                  </div>

                  <IndicatorMatrix
                    m15={data.m15}
                    h1={data.h1}
                    h4={data.h4}
                    d1={data.d1}
                    hardFilter={data.hardFilter}
                    marketIntelligence={data.marketIntelligence}
                    telegramPulse={telegramPulse}
                  />
                </>
              )}

              {activeNav === 'indicators' && (
                <div className="space-y-6">
                  <ZecRadarPanel
                    radar={data.zecRadar}
                    tradeMode={data.botStatus.tradeMode ?? 'FAST'}
                    adaptiveMinScore={data.performance.adaptiveMinScore}
                    tradeModeUpdating={updatingTradeMode}
                    onTradeModeChange={(mode) => handleToggleTradeMode(mode)}
                  />
                  <BehaviorIntelligencePanel
                    behavior={data.behaviorIntelligence}
                    ticker={data.ticker}
                  />
                  <IndicatorMatrix
                    m15={data.m15}
                    h1={data.h1}
                    h4={data.h4}
                    d1={data.d1}
                    hardFilter={data.hardFilter}
                    marketIntelligence={data.marketIntelligence}
                    telegramPulse={telegramPulse}
                  />
                  <ZecChartSuite
                    snapshot={activeSnapshot}
                    activeTimeframe={timeframe}
                    onTimeframeChange={setTimeframe}
                    selectedAlert={selectedAlert}
                    onClearAlert={() => setSelectedAlert(null)}
                  />
                </div>
              )}

              {activeNav === 'alerts' && (
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                  <div className="xl:col-span-5">
                    <AlertsPanel
                      alerts={data.alerts}
                      selectedAlertId={selectedAlert?.id ?? null}
                      onSelectAlert={(alert) =>
                        setSelectedAlert((curr) => (curr?.id === alert.id ? null : alert))
                      }
                      m15={data.m15}
                      h1={data.h1}
                      h4={data.h4}
                      adaptiveMinScore={data.performance.adaptiveMinScore}
                      onAlertCreated={handleAlertCreated}
                      onScanCompleted={() => loadDashboard(false)}
                    />
                  </div>
                  <div className="xl:col-span-7">
                    <ZecChartSuite
                      snapshot={activeSnapshot}
                      activeTimeframe={timeframe}
                      onTimeframeChange={setTimeframe}
                      selectedAlert={selectedAlert}
                      onClearAlert={() => setSelectedAlert(null)}
                    />
                  </div>
                </div>
              )}

              {activeNav === 'webhook' && <BotWebhookView />}
            </>
          )}
        </main>
      </div>

      {/* Compact Mobile Bottom Quick Navigation */}
      <nav
        aria-label="Mobile quick navigation"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-[#121417]/95 backdrop-blur-sm border-t border-slate-800/90 grid grid-cols-4 px-1 py-1"
      >
        {navItems.map((item) => {
          const isActive = activeNav === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveNav(item.id)}
              className={`flex flex-col items-center justify-center gap-0.5 py-1.5 rounded text-[10px] font-medium transition-colors cursor-pointer ${
                isActive ? 'text-amber-400 bg-slate-800/70' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {item.icon}
              <span className="truncate max-w-full px-1">
                {item.id === 'overview'
                  ? 'Desk'
                  : item.id === 'indicators'
                    ? 'Matrix'
                    : item.id === 'alerts'
                      ? 'Alerts'
                      : 'Bot'}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
