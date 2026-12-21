import React, { useCallback, useEffect, useState } from 'react';
import {
  collection,
  getDocs,
  limit,
  query,
  where,
  type Timestamp,
} from 'firebase/firestore';
import {
  ArrowLeft,
  Clock,
  Crown,
  LayoutDashboard,
  LogOut,
  RefreshCw,
  Save,
  Settings,
  Wallet,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  DEPOSIT_METHOD_LABELS,
  formatRemainingCountdown,
  LIMITS,
  VIP_PLANS,
  type DepositMethod,
  type VipPlanId,
} from '../lib/validation';
import type { TradeMode } from '../types/trading';
import type { AppRoute } from './PublicLayout';

interface ProfilePageProps {
  onNavigate: (route: AppRoute) => void;
}

type AccountTab = 'overview' | 'deposits' | 'vip' | 'settings';

interface DepositRow {
  id: string;
  amountUsd: number;
  method: DepositMethod;
  reference: string;
  notes?: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  adminNote?: string;
  createdAt?: Timestamp;
}

interface VipReqRow {
  id: string;
  planId: VipPlanId;
  durationDays: number;
  priceUsd: number;
  paymentSource: 'WALLET_BALANCE' | 'DIRECT_DEPOSIT';
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  adminNote?: string;
  createdAt?: Timestamp;
}

const STATUS_AR: Record<'PENDING' | 'APPROVED' | 'REJECTED', { label: string; cls: string }> = {
  PENDING: { label: 'قيد المراجعة', cls: 'text-[#FCD535]' },
  APPROVED: { label: 'مقبول', cls: 'text-[#0ECB81]' },
  REJECTED: { label: 'مرفوض', cls: 'text-[#F6465D]' },
};

function parseEgpFromNotes(notes?: string): string | null {
  if (!notes) return null;
  return notes.match(/\[EGP:\s*([^\]]+)\]/)?.[1]?.trim() ?? null;
}

export const ProfilePage: React.FC<ProfilePageProps> = ({ onNavigate }) => {
  const {
    user,
    profile,
    access,
    authReady,
    updatePreferences,
    refreshAccountDocs,
    logout,
  } = useAuth();

  const [tab, setTab] = useState<AccountTab>('overview');
  const [displayName, setDisplayName] = useState('');
  const [preferredMode, setPreferredMode] = useState<TradeMode>('FAST');
  const [telegramHandle, setTelegramHandle] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usdEgpRate, setUsdEgpRate] = useState<number | null>(null);

  const [deposits, setDeposits] = useState<DepositRow[]>([]);
  const [vipRequests, setVipRequests] = useState<VipReqRow[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  useEffect(() => {
    if (profile) {
      setDisplayName(profile.displayName || '');
      setPreferredMode(profile.preferredMode || 'FAST');
      setTelegramHandle(profile.telegramHandle || '');
    } else if (user) {
      setDisplayName(user.displayName || '');
    }
  }, [profile, user]);

  useEffect(() => {
    let mounted = true;
    fetch('/api/fx/usd-egp')
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { rate?: number } | null) => {
        if (mounted && Number.isFinite(Number(json?.rate))) {
          setUsdEgpRate(Number(json?.rate));
        }
      })
      .catch(() => {
        // Optional display helper
      });
    return () => {
      mounted = false;
    };
  }, []);

  const loadHistory = useCallback(async () => {
    if (!user) return;
    setHistoryLoading(true);
    try {
      const [depSnap, vipSnap] = await Promise.all([
        getDocs(query(collection(db, 'deposits'), where('uid', '==', user.uid), limit(25))),
        getDocs(query(collection(db, 'vipRequests'), where('uid', '==', user.uid), limit(25))),
      ]);
      setDeposits(
        depSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<DepositRow, 'id'>) }))
          .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
      );
      setVipRequests(
        vipSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<VipReqRow, 'id'>) }))
          .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'deposits');
      } catch {
        // Logged cleanly
      }
    } finally {
      setHistoryLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (authReady && user) {
      void loadHistory();
    }
  }, [authReady, user, loadHistory]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      await updatePreferences({ displayName, preferredMode, telegramHandle });
      setNotice('تم تحديث إعدادات الحساب بنجاح.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر حفظ التعديلات.');
    } finally {
      setSaving(false);
    }
  };

  if (!authReady) {
    return (
      <div className="max-w-[1320px] mx-auto px-4 sm:px-6 py-24 text-center text-sm text-[#929AA5]">
        جارٍ التحقق من الحساب...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="max-w-[560px] mx-auto px-4 sm:px-6 py-24">
        <div className="bg-[#181A20] border border-[#2B3139] rounded-md p-8 text-center space-y-5">
          <h1 className="text-2xl font-bold text-[#EAECEF]">مركز الحساب والمحفظة</h1>
          <p className="text-sm text-[#929AA5] leading-relaxed">
            سجّل دخولك لمتابعة رصيد المحفظة، الوقت المتبقي من الفترة المجانية (24 ساعة)، حالة عضوية
            VIP، وسجل الإيداعات.
          </p>
          <button
            type="button"
            onClick={() => onNavigate('auth')}
            className="px-6 py-2.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold cursor-pointer"
          >
            تسجيل الدخول / إنشاء حساب
          </button>
        </div>
      </div>
    );
  }

  const walletBalance = profile?.walletBalanceUsd ?? 0;
  const initials = (profile?.displayName || user.displayName || user.email || 'Z')
    .trim()
    .slice(0, 2)
    .toUpperCase();

  const activePlanName =
    access.mode === 'ADMIN'
      ? 'مدير المنصة'
      : access.mode === 'VIP'
        ? VIP_PLANS.find((p) => p.id === access.vipPlan)?.nameAr || 'VIP'
        : access.mode === 'TRIAL'
          ? 'تجربة مجانية 24 ساعة'
          : access.mode === 'BANNED'
            ? 'حساب موقوف'
            : 'منتهية';

  const navTabs: { id: AccountTab; label: string; icon: React.ReactNode }[] = [
    { id: 'overview', label: 'نظرة عامة والأصول', icon: <Wallet className="w-4 h-4" /> },
    { id: 'deposits', label: 'سجل الإيداعات', icon: <RefreshCw className="w-4 h-4" /> },
    { id: 'vip', label: 'طلبات VIP', icon: <Crown className="w-4 h-4" /> },
    { id: 'settings', label: 'إعدادات الحساب', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <div className="max-w-[1360px] mx-auto px-4 sm:px-6 py-8 space-y-6">
      {/* Exchange Account Identity Bar */}
      <header className="bg-[#181A20] border border-[#2B3139] rounded-md p-5 sm:p-6 flex flex-wrap items-center justify-between gap-5">
        <div className="flex items-center gap-4 min-w-0">
          <div className="w-12 h-12 rounded bg-[#F0B90B]/15 border border-[#F0B90B]/40 text-[#F0B90B] font-mono font-bold text-base flex items-center justify-center shrink-0">
            {initials}
          </div>
          <div className="min-w-0 space-y-0.5">
            <h1 className="text-xl sm:text-2xl font-bold text-[#EAECEF] truncate">
              {profile?.displayName || user.displayName || 'حساب المتداول'}
            </h1>
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-[#929AA5]">
              <span dir="ltr" className="font-mono truncate">{user.email}</span>
              <span aria-hidden="true">·</span>
              <span className="text-[#FCD535] font-medium">{activePlanName}</span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('deposit')}
            className="px-4 py-2 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-xs font-bold transition-colors cursor-pointer"
          >
            إيداع رصيد
          </button>
          <button
            type="button"
            onClick={() => onNavigate(access.hasAccess ? 'dashboard' : 'vip')}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-xs font-semibold transition-colors cursor-pointer"
          >
            <LayoutDashboard className="w-3.5 h-3.5" />
            {access.hasAccess ? 'لوحة التداول' : 'تفعيل VIP'}
          </button>
          <button
            type="button"
            onClick={() => void logout().then(() => onNavigate('index'))}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded border border-[#2B3139] hover:border-[#F6465D]/60 text-xs text-[#929AA5] hover:text-[#F6465D] transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            خروج
          </button>
        </div>
      </header>

      {/* Main Left-Rail Exchange Account Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Account Navigation Rail */}
        <aside className="lg:col-span-3 bg-[#181A20] border border-[#2B3139] rounded-md p-2 space-y-1 lg:sticky lg:top-20">
          {navTabs.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 rounded text-sm font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#2B3139] text-[#FCD535]'
                    : 'text-[#929AA5] hover:bg-[#1E2329] hover:text-[#EAECEF]'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
          {access.isFirebaseAdmin && (
            <button
              type="button"
              onClick={() => onNavigate('admin')}
              className="w-full flex items-center justify-between px-3.5 py-2.5 rounded text-sm font-medium text-[#F0B90B] hover:bg-[#2B3139]/60 transition-colors cursor-pointer border-t border-[#2B3139] mt-2 pt-3"
            >
              <span>لوحة تحكم الأدمن</span>
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
          )}
        </aside>

        {/* Main Workspace Panel */}
        <div className="lg:col-span-9 space-y-6">
          {tab === 'overview' && (
            <>
              {/* Flat Exchange Wallet & Trial Strip */}
              <div className="grid grid-cols-1 md:grid-cols-3 bg-[#181A20] border border-[#2B3139] rounded-md divide-y md:divide-y-0 md:divide-x md:divide-x-reverse divide-[#2B3139]">
                <div className="p-5 space-y-1.5">
                  <div className="text-xs text-[#848E9C]">إجمالي الرصيد المتاح</div>
                  <div dir="ltr" className="font-mono tabular-nums text-3xl font-bold text-[#0ECB81] text-right">
                    ${walletBalance.toFixed(2)}
                  </div>
                  <div className="text-xs font-mono text-[#707A8A]">
                    {usdEgpRate ? `≈ ${(walletBalance * usdEgpRate).toFixed(0)} ج.م` : 'USD Wallet'}
                  </div>
                </div>

                <div className="p-5 space-y-1.5">
                  <div className="text-xs text-[#848E9C]">حالة الاشتراك الحالية</div>
                  <div className="text-xl font-bold text-[#EAECEF]">{activePlanName}</div>
                  <button
                    type="button"
                    onClick={() => onNavigate('vip')}
                    className="text-xs text-[#F0B90B] hover:text-[#FCD535] cursor-pointer"
                  >
                    عرض الباقات والترقية ←
                  </button>
                </div>

                <div className="p-5 space-y-1.5">
                  <div className="text-xs text-[#848E9C] flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-[#F0B90B]" />
                    <span>
                      {access.mode === 'VIP'
                        ? 'الوقت المتبقي في VIP'
                        : access.mode === 'TRIAL'
                          ? 'المتبقي من 24 ساعة مجانية'
                          : 'حالة الصلاحية'}
                    </span>
                  </div>
                  <div
                    dir="ltr"
                    className={`font-mono tabular-nums text-2xl sm:text-3xl font-bold text-right ${
                      access.mode === 'EXPIRED' || access.mode === 'BANNED'
                        ? 'text-[#F6465D]'
                        : access.mode === 'VIP' || access.mode === 'ADMIN'
                          ? 'text-[#0ECB81]'
                          : 'text-[#FCD535]'
                    }`}
                  >
                    {access.mode === 'ADMIN'
                      ? 'UNLIMITED'
                      : access.mode === 'EXPIRED'
                        ? 'EXPIRED'
                        : access.mode === 'BANNED'
                          ? 'LOCKED'
                          : formatRemainingCountdown(access.remainingMs)}
                  </div>
                  <div className="text-[11px] text-[#707A8A]">تحديث تلقائي كل ثانية</div>
                </div>
              </div>

              {/* Recent Deposits Preview */}
              <section className="bg-[#181A20] border border-[#2B3139] rounded-md overflow-hidden">
                <div className="px-5 py-4 border-b border-[#2B3139] flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-[#EAECEF]">آخر طلبات الإيداع</h2>
                  <div className="flex items-center gap-3 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        void refreshAccountDocs();
                        void loadHistory();
                      }}
                      className="text-[#929AA5] hover:text-[#EAECEF] cursor-pointer"
                    >
                      تحديث
                    </button>
                    <button
                      type="button"
                      onClick={() => setTab('deposits')}
                      className="text-[#F0B90B] hover:text-[#FCD535] cursor-pointer"
                    >
                      عرض الكل ←
                    </button>
                  </div>
                </div>
                {deposits.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[#848E9C]">
                    لا توجد طلبات إيداع حتى الآن.{' '}
                    <button
                      type="button"
                      onClick={() => onNavigate('deposit')}
                      className="text-[#F0B90B] underline cursor-pointer"
                    >
                      ابدأ أول إيداع
                    </button>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[540px] text-xs font-mono tabular-nums border-collapse">
                      <thead>
                        <tr className="bg-[#121417] border-b border-[#2B3139] text-[#848E9C] font-sans text-[11px]">
                          <th className="px-5 py-2.5 text-right font-medium">المبلغ</th>
                          <th className="px-4 py-2.5 text-right font-medium">الطريقة</th>
                          <th className="px-4 py-2.5 text-right font-medium">المرجع</th>
                          <th className="px-5 py-2.5 text-right font-medium">الحالة</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#2B3139]/70">
                        {deposits.slice(0, 5).map((d) => (
                          <tr key={d.id} className="hover:bg-[#1E2329]/60">
                            <td className="px-5 py-3 text-[#EAECEF] font-semibold">
                              <div>${d.amountUsd.toFixed(2)}</div>
                              {parseEgpFromNotes(d.notes) && (
                                <div className="text-[10px] font-sans font-normal text-[#FCD535]">
                                  {parseEgpFromNotes(d.notes)}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-[#B7BDC6] font-sans">
                              {DEPOSIT_METHOD_LABELS[d.method]?.ar || d.method}
                            </td>
                            <td className="px-4 py-3 text-[#929AA5] truncate max-w-[180px]" dir="ltr">
                              {d.reference}
                            </td>
                            <td className={`px-5 py-3 font-sans font-semibold ${STATUS_AR[d.status].cls}`}>
                              {STATUS_AR[d.status].label}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}

          {tab === 'deposits' && (
            <section className="bg-[#181A20] border border-[#2B3139] rounded-md overflow-hidden">
              <div className="px-5 py-4 border-b border-[#2B3139] flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[#EAECEF]">سجل طلبات الإيداع الكامل</h2>
                <button
                  type="button"
                  onClick={() => onNavigate('deposit')}
                  className="px-3 py-1.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-xs font-bold cursor-pointer"
                >
                  + إيداع جديد
                </button>
              </div>
              {historyLoading ? (
                <div className="p-8 text-center text-xs text-[#929AA5]">جارٍ التحميل...</div>
              ) : deposits.length === 0 ? (
                <div className="p-8 text-center text-xs text-[#848E9C]">لا توجد طلبات إيداع بعد.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] text-xs font-mono tabular-nums border-collapse">
                    <thead>
                      <tr className="bg-[#121417] border-b border-[#2B3139] text-[#848E9C] font-sans text-[11px]">
                        <th className="px-5 py-3 text-right font-medium">المبلغ (USD)</th>
                        <th className="px-4 py-3 text-right font-medium">المقابل بالجنيه</th>
                        <th className="px-4 py-3 text-right font-medium">الوسيلة</th>
                        <th className="px-4 py-3 text-right font-medium">رقم العملية</th>
                        <th className="px-4 py-3 text-right font-medium">الحالة</th>
                        <th className="px-5 py-3 text-right font-medium">ملاحظة الإدارة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#2B3139]/70">
                      {deposits.map((d) => (
                        <tr key={d.id} className="hover:bg-[#1E2329]/60">
                          <td className="px-5 py-3 text-[#EAECEF] font-bold">${d.amountUsd.toFixed(2)}</td>
                          <td className="px-4 py-3 text-[#FCD535] font-sans">
                            {parseEgpFromNotes(d.notes) || '—'}
                          </td>
                          <td className="px-4 py-3 text-[#B7BDC6] font-sans">
                            {DEPOSIT_METHOD_LABELS[d.method]?.ar || d.method}
                          </td>
                          <td className="px-4 py-3 text-[#929AA5] truncate max-w-[180px]" dir="ltr">
                            {d.reference}
                          </td>
                          <td className={`px-4 py-3 font-sans font-semibold ${STATUS_AR[d.status].cls}`}>
                            {STATUS_AR[d.status].label}
                          </td>
                          <td className="px-5 py-3 text-[#929AA5] font-sans">{d.adminNote || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {tab === 'vip' && (
            <section className="bg-[#181A20] border border-[#2B3139] rounded-md overflow-hidden">
              <div className="px-5 py-4 border-b border-[#2B3139] flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[#EAECEF]">سجل طلبات اشتراك VIP</h2>
                <button
                  type="button"
                  onClick={() => onNavigate('vip')}
                  className="px-3 py-1.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-xs font-bold cursor-pointer"
                >
                  + طلب VIP
                </button>
              </div>
              {vipRequests.length === 0 ? (
                <div className="p-8 text-center text-xs text-[#848E9C]">لا توجد طلبات اشتراك VIP بعد.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[560px] text-xs font-mono tabular-nums border-collapse">
                    <thead>
                      <tr className="bg-[#121417] border-b border-[#2B3139] text-[#848E9C] font-sans text-[11px]">
                        <th className="px-5 py-3 text-right font-medium">الباقة</th>
                        <th className="px-4 py-3 text-right font-medium">المدة</th>
                        <th className="px-4 py-3 text-right font-medium">السعر</th>
                        <th className="px-4 py-3 text-right font-medium">مصدر الدفع</th>
                        <th className="px-5 py-3 text-right font-medium">الحالة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#2B3139]/70">
                      {vipRequests.map((v) => (
                        <tr key={v.id} className="hover:bg-[#1E2329]/60">
                          <td className="px-5 py-3 text-[#EAECEF] font-sans font-medium">
                            {VIP_PLANS.find((p) => p.id === v.planId)?.nameAr || v.planId}
                          </td>
                          <td className="px-4 py-3 text-[#B7BDC6]">{v.durationDays} يوم</td>
                          <td className="px-4 py-3 text-[#EAECEF] font-bold">${v.priceUsd}</td>
                          <td className="px-4 py-3 text-[#929AA5] font-sans">
                            {v.paymentSource === 'WALLET_BALANCE' ? 'رصيد المحفظة' : 'تحويل مباشر'}
                          </td>
                          <td className={`px-5 py-3 font-sans font-semibold ${STATUS_AR[v.status].cls}`}>
                            {STATUS_AR[v.status].label}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {tab === 'settings' && (
            <form
              onSubmit={handleSave}
              className="bg-[#181A20] border border-[#2B3139] rounded-md p-6 sm:p-7 space-y-5 max-w-xl"
            >
              <div className="border-b border-[#2B3139] pb-3">
                <h2 className="text-base font-semibold text-[#EAECEF]">تعديل البيانات وتفضيلات التداول</h2>
                <p className="text-xs text-[#848E9C] mt-0.5">تُحفظ التعديلات مباشرة داخل حسابك الآمن في Firebase.</p>
              </div>

              {error && (
                <div className="px-3.5 py-2.5 rounded bg-[#F6465D]/10 border border-[#F6465D]/35 text-xs text-[#FECDD3]">
                  {error}
                </div>
              )}
              {notice && (
                <div className="px-3.5 py-2.5 rounded bg-[#0ECB81]/10 border border-[#0ECB81]/35 text-xs text-[#A7F3D0]">
                  {notice}
                </div>
              )}

              <div className="space-y-1.5">
                <label htmlFor="profile-name" className="block text-xs font-medium text-[#B7BDC6]">
                  الاسم الظاهر
                </label>
                <input
                  id="profile-name"
                  type="text"
                  maxLength={LIMITS.DISPLAY_NAME_MAX}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF]"
                />
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-[#B7BDC6]">وضع التداول المفضل</span>
                <div className="grid grid-cols-2 gap-1 p-1 bg-[#0B0E11] border border-[#2B3139] rounded">
                  {(['FAST', 'STRICT'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setPreferredMode(m)}
                      className={`py-2 text-xs font-mono font-semibold rounded cursor-pointer transition-colors ${
                        preferredMode === m
                          ? m === 'FAST'
                            ? 'bg-[#F0B90B]/20 text-[#FCD535]'
                            : 'bg-[#2563EB]/25 text-[#60A5FA]'
                          : 'text-[#929AA5] hover:text-[#EAECEF]'
                      }`}
                    >
                      {m === 'FAST' ? 'FAST SCALP' : 'STRICT 88+'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="profile-tg" className="block text-xs font-medium text-[#B7BDC6]">
                  معرّف Telegram (اختياري)
                </label>
                <input
                  id="profile-tg"
                  type="text"
                  dir="ltr"
                  maxLength={LIMITS.TELEGRAM_HANDLE_MAX}
                  value={telegramHandle}
                  onChange={(e) => setTelegramHandle(e.target.value)}
                  placeholder="@username"
                  className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm font-mono text-[#EAECEF] text-left placeholder:text-[#474D57]"
                />
              </div>

              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold transition-colors cursor-pointer disabled:opacity-60"
              >
                <Save className="w-4 h-4" />
                {saving ? 'جارٍ الحفظ...' : 'حفظ التغييرات'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
