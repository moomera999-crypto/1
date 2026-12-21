import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addDoc,
  collection,
  getDocs,
  limit,
  query,
  serverTimestamp,
  where,
  type Timestamp,
} from 'firebase/firestore';
import {
  ArrowLeftRight,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Wallet,
  Zap,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  DEPOSIT_METHOD_LABELS,
  LIMITS,
  validateDepositForm,
  type DepositMethod,
} from '../lib/validation';
import type { AppRoute } from './PublicLayout';

interface DepositPageProps {
  onNavigate: (route: AppRoute) => void;
}

interface DepositRecord {
  id: string;
  amountUsd: number;
  method: DepositMethod;
  reference: string;
  notes?: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  adminNote?: string;
  createdAt?: Timestamp;
}

interface FxRatePayload {
  base: 'USD';
  quote: 'EGP';
  rate: number;
  source: string;
  updatedAt: string;
  stale: boolean;
}

type StatusFilter = 'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED';

const EGP_METHODS = new Set<DepositMethod>(['VODAFONE_CASH', 'INSTAPAY']);

const PRESET_USD_AMOUNTS: { value: number; tag?: string }[] = [
  { value: 15 },
  { value: 29, tag: 'Silver' },
  { value: 59, tag: 'Gold' },
  { value: 99, tag: 'Platinum' },
  { value: 250 },
  { value: 500 },
];

const METHOD_META: Record<
  DepositMethod,
  {
    short: string;
    network: string;
    currency: 'USDT' | 'EGP' | 'USD';
    arrival: string;
    refLabel: string;
    refPlaceholder: string;
    warning: string;
  }
> = {
  USDT_TRC20: {
    short: 'TRC20',
    network: 'TRON Network',
    currency: 'USDT',
    arrival: '5–15 دقيقة',
    refLabel: 'TX Hash / معرّف المعاملة على شبكة TRON',
    refPlaceholder: 'مثال: 7f9a...c2e4',
    warning: 'أرسل USDT عبر شبكة TRC20 فقط. الإرسال عبر شبكة مختلفة قد يؤدي إلى فقدان التحويل.',
  },
  USDT_BEP20: {
    short: 'BEP20',
    network: 'BNB Smart Chain',
    currency: 'USDT',
    arrival: '5–15 دقيقة',
    refLabel: 'TX Hash / معرّف المعاملة على شبكة BSC',
    refPlaceholder: 'مثال: 0x9b4f...a12d',
    warning: 'تأكد من اختيار شبكة BEP20 (BNB Smart Chain) قبل تنفيذ التحويل.',
  },
  VODAFONE_CASH: {
    short: 'VFC',
    network: 'محفظة محلية · جنيه مصري',
    currency: 'EGP',
    arrival: '5–20 دقيقة',
    refLabel: 'رقم المحفظة المرسِل + آخر أرقام رسالة التأكيد',
    refPlaceholder: 'مثال: 010xxxxxxxx - Ref 4829',
    warning: 'يُحوّل المبلغ بالجنيه المصري حسب سعر الصرف المباشر الظاهر بالأعلى ويُضاف الرصيد لمحفظتك بالدولار.',
  },
  INSTAPAY: {
    short: 'IPN',
    network: 'تحويل فوري · جنيه مصري',
    currency: 'EGP',
    arrival: '5–15 دقيقة',
    refLabel: 'معرّف InstaPay المرسِل أو رقم مرجع العملية',
    refPlaceholder: 'مثال: name@instapay - Ref 91402',
    warning: 'أرسل نفس القيمة بالجنيه المصري المحسوبة تلقائياً وأدخل رقم المرجع لتسريع المراجعة.',
  },
  BANK_TRANSFER: {
    short: 'BANK',
    network: 'تحويل بنكي مباشر',
    currency: 'USD',
    arrival: '1–12 ساعة',
    refLabel: 'رقم المرجع البنكي واسم صاحب الحساب المرسِل',
    refPlaceholder: 'مثال: SWIFT/IBAN Ref - الاسم',
    warning: 'أرفق رقم المرجع البنكي واضحاً لمطابقة التحويل مع حسابك بسرعة.',
  },
};

const STATUS_STYLE: Record<'PENDING' | 'APPROVED' | 'REJECTED', { ar: string; cls: string }> = {
  PENDING: { ar: 'قيد المراجعة', cls: 'text-[#FCD535]' },
  APPROVED: { ar: 'مكتمل ومضاف', cls: 'text-[#0ECB81]' },
  REJECTED: { ar: 'مرفوض', cls: 'text-[#F6465D]' },
};

function parseEgpFromNotes(notes?: string): string | null {
  if (!notes) return null;
  const match = notes.match(/\[EGP:\s*([^\]]+)\]/);
  return match ? match[1].trim() : null;
}

function renderMethodIcon(method: DepositMethod) {
  if (method === 'VODAFONE_CASH') return <Smartphone className="w-4 h-4" />;
  if (method === 'INSTAPAY') return <Zap className="w-4 h-4" />;
  if (method === 'BANK_TRANSFER') return <Building2 className="w-4 h-4" />;
  return <Wallet className="w-4 h-4" />;
}

function formatDateAr(ts?: Timestamp): string {
  if (!ts?.toDate) return '—';
  return ts.toDate().toLocaleString('ar-EG', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const DepositPage: React.FC<DepositPageProps> = ({ onNavigate }) => {
  const { user, profile, siteSettings, authReady } = useAuth();
  const [method, setMethod] = useState<DepositMethod>('VODAFONE_CASH');
  const [usdInput, setUsdInput] = useState('29');
  const [egpInput, setEgpInput] = useState('');
  const [lastEdited, setLastEdited] = useState<'USD' | 'EGP'>('USD');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [fx, setFx] = useState<FxRatePayload | null>(null);
  const [fxLoading, setFxLoading] = useState(false);
  const [fxError, setFxError] = useState<string | null>(null);

  const [history, setHistory] = useState<DepositRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');

  const isEgpMethod = EGP_METHODS.has(method);
  const meta = METHOD_META[method];

  const loadFxRate = useCallback(async (forceRefresh = false) => {
    setFxLoading(true);
    setFxError(null);
    try {
      const url = forceRefresh ? '/api/fx/usd-egp?refresh=1' : '/api/fx/usd-egp';
      const res = await fetch(url);
      const json = await res.json();
      if (!res.ok || !Number.isFinite(Number(json?.rate))) {
        throw new Error(json?.error || 'تعذّر تحديث سعر الصرف حالياً');
      }
      setFx(json as FxRatePayload);
    } catch (err) {
      setFxError(err instanceof Error ? err.message : 'تعذّر الاتصال بخدمة سعر الصرف');
    } finally {
      setFxLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFxRate(false);
  }, [loadFxRate]);

  // Keep synchronized USD <-> EGP inputs in lockstep when rate loads or changes
  useEffect(() => {
    if (!fx?.rate) return;
    if (lastEdited === 'USD') {
      const numUsd = Number(usdInput);
      if (Number.isFinite(numUsd) && numUsd > 0) {
        setEgpInput((numUsd * fx.rate).toFixed(2));
      } else {
        setEgpInput('');
      }
    } else {
      const numEgp = Number(egpInput);
      if (Number.isFinite(numEgp) && numEgp > 0) {
        setUsdInput((numEgp / fx.rate).toFixed(2));
      } else {
        setUsdInput('');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fx?.rate]);

  const handleUsdChange = (val: string) => {
    setLastEdited('USD');
    setUsdInput(val);
    const numUsd = Number(val);
    if (fx?.rate && Number.isFinite(numUsd) && numUsd > 0) {
      setEgpInput((numUsd * fx.rate).toFixed(2));
    } else if (!val) {
      setEgpInput('');
    }
  };

  const handleEgpChange = (val: string) => {
    setLastEdited('EGP');
    setEgpInput(val);
    const numEgp = Number(val);
    if (fx?.rate && Number.isFinite(numEgp) && numEgp > 0) {
      setUsdInput((numEgp / fx.rate).toFixed(2));
    } else if (!val) {
      setUsdInput('');
    }
  };

  const handlePresetClick = (presetUsd: number) => {
    setLastEdited('USD');
    setUsdInput(String(presetUsd));
    if (fx?.rate) {
      setEgpInput((presetUsd * fx.rate).toFixed(2));
    }
  };

  const loadMyDeposits = useCallback(async () => {
    if (!user) return;
    setHistoryLoading(true);
    try {
      const snap = await getDocs(
        query(collection(db, 'deposits'), where('uid', '==', user.uid), limit(40))
      );
      const list = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as Omit<DepositRecord, 'id'>) }))
        .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
      setHistory(list);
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
      void loadMyDeposits();
    }
  }, [authReady, user, loadMyDeposits]);

  const activeAddress = useMemo(() => {
    if (method === 'USDT_TRC20') return siteSettings.usdtTrc20Address;
    if (method === 'USDT_BEP20') return siteSettings.usdtBep20Address;
    if (method === 'VODAFONE_CASH') return siteSettings.vodafoneCashNumber;
    if (method === 'INSTAPAY') return siteSettings.instaPayHandle;
    return siteSettings.bankInstructions;
  }, [method, siteSettings]);

  const depositStats = useMemo(() => {
    let pendingSum = 0;
    let pendingCount = 0;
    let approvedSum = 0;
    for (const row of history) {
      if (row.status === 'PENDING') {
        pendingCount += 1;
        pendingSum += row.amountUsd;
      } else if (row.status === 'APPROVED') {
        approvedSum += row.amountUsd;
      }
    }
    return { pendingSum, pendingCount, approvedSum };
  }, [history]);

  const filteredHistory = useMemo(
    () => (statusFilter === 'ALL' ? history : history.filter((r) => r.status === statusFilter)),
    [history, statusFilter]
  );

  const numericUsd = Number(usdInput);
  const validUsd = Number.isFinite(numericUsd) && numericUsd > 0 ? numericUsd : 0;
  const computedEgp = fx?.rate && validUsd > 0 ? validUsd * fx.rate : 0;

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard may be restricted in sandboxed iframes
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    if (!user) {
      onNavigate('auth');
      return;
    }

    if (isEgpMethod && !fx?.rate) {
      setError('انتظر تحميل سعر الدولار مقابل الجنيه المصري أو اضغط تحديث السعر أولاً.');
      return;
    }

    const amountUsd = Number(usdInput);
    let finalNotes = notes.trim();
    if (isEgpMethod && fx?.rate && Number.isFinite(amountUsd) && amountUsd > 0) {
      const egpTag = `[EGP: ${(amountUsd * fx.rate).toFixed(2)} ج.م @ ${fx.rate.toFixed(2)}]`;
      finalNotes = finalNotes ? `${egpTag} ${finalNotes}` : egpTag;
      if (finalNotes.length > LIMITS.DEPOSIT_NOTES_MAX) {
        finalNotes = finalNotes.slice(0, LIMITS.DEPOSIT_NOTES_MAX);
      }
    }

    const check = validateDepositForm({ amountUsd, reference, notes: finalNotes });
    if (!check.valid) {
      setError(check.errorAr);
      return;
    }

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        uid: user.uid,
        email: user.email || '',
        userName: (profile?.displayName || user.displayName || 'Trader').slice(0, 100),
        amountUsd: Number(amountUsd.toFixed(2)),
        method,
        reference: reference.trim(),
        status: 'PENDING',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (finalNotes) {
        payload.notes = finalNotes;
      }
      await addDoc(collection(db, 'deposits'), payload);
      setNotice(
        isEgpMethod && fx?.rate
          ? `تم تسجيل طلب إيداع بقيمة $${amountUsd.toFixed(2)} (${(amountUsd * fx.rate).toFixed(2)} ج.م). ستتم المراجعة وإضافة الرصيد لمحفظتك قريباً.`
          : `تم تسجيل طلب إيداع بقيمة $${amountUsd.toFixed(2)}. ستتم المراجعة وإضافة الرصيد لمحفظتك قريباً.`
      );
      setReference('');
      setNotes('');
      await loadMyDeposits();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, 'deposits');
      } catch {
        setError('تعذّر إرسال طلب الإيداع حالياً. تأكد من صحة البيانات والمحاولة لاحقاً.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!authReady) {
    return (
      <div className="max-w-[1280px] mx-auto px-4 sm:px-6 py-24 text-center text-sm text-[#929AA5]">
        جارٍ التحقق من حالة الحساب...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="max-w-[560px] mx-auto px-4 sm:px-6 py-24">
        <div className="bg-[#181A20] border border-[#2B3139] rounded-md p-8 text-center space-y-5">
          <div className="w-12 h-12 mx-auto rounded-md bg-[#F0B90B]/10 border border-[#F0B90B]/30 flex items-center justify-center text-[#F0B90B]">
            <Wallet className="w-6 h-6" />
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-bold text-[#EAECEF]">بوابة الإيداع وشحن المحفظة</h1>
            <p className="text-sm text-[#929AA5] leading-relaxed">
              سجّل دخولك للوصول إلى بيانات الدفع الرسمية (USDT و Vodafone Cash و InstaPay) وحساب
              سعر الدولار مقابل الجنيه المصري لحظياً.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('auth')}
            className="px-6 py-2.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-semibold transition-colors cursor-pointer"
          >
            تسجيل الدخول / إنشاء حساب
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-[1280px] mx-auto px-4 sm:px-6 py-8 sm:py-10 space-y-8">
      {/* Institutional Cashier Header + Balance Strip */}
      <header className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1">
            <p className="text-xs text-[#929AA5]">المحفظة · بوابة الإيداع الرسمية</p>
            <h1 className="text-2xl sm:text-3xl font-bold text-[#EAECEF] tracking-tight">
              شحن المحفظة (Deposit)
            </h1>
          </div>

          {/* Live USD/EGP Market Rate Indicator */}
          <div className="flex items-center gap-3 bg-[#181A20] border border-[#2B3139] rounded px-4 py-2.5">
            <div className="space-y-0.5">
              <div className="text-[11px] text-[#848E9C]">سعر الصرف المباشر USD / EGP</div>
              <div dir="ltr" className="font-mono tabular-nums text-sm font-bold text-[#EAECEF] text-right">
                {fx ? (
                  <>
                    1 USD = <span className="text-[#FCD535]">{fx.rate.toFixed(2)} EGP</span>
                  </>
                ) : fxLoading ? (
                  'جارٍ التحديث...'
                ) : (
                  <span className="text-[#F6465D]">غير متاح</span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadFxRate(true)}
              disabled={fxLoading}
              aria-label="تحديث سعر الدولار مقابل الجنيه المصري"
              className="p-2 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${fxLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Flat Single-Row Exchange Balance Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-3 bg-[#181A20] border border-[#2B3139] rounded-md divide-y sm:divide-y-0 sm:divide-x sm:divide-x-reverse divide-[#2B3139]">
          <div className="px-5 py-4 flex items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-xs text-[#929AA5]">الرصيد المتاح للتفعيل</div>
              <div dir="ltr" className="font-mono tabular-nums text-2xl font-bold text-[#0ECB81] text-right">
                ${(profile?.walletBalanceUsd ?? 0).toFixed(2)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('vip')}
              className="px-3 py-1.5 rounded bg-[#2B3139] hover:bg-[#363C45] text-xs font-medium text-[#EAECEF] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              ترقية VIP
            </button>
          </div>

          <div className="px-5 py-4 space-y-1">
            <div className="text-xs text-[#929AA5]">طلبات قيد المراجعة</div>
            <div dir="ltr" className="font-mono tabular-nums text-2xl font-bold text-[#FCD535] text-right">
              ${depositStats.pendingSum.toFixed(2)}
            </div>
            <div className="text-[11px] text-[#707A8A]">
              {depositStats.pendingCount} طلب معلق
            </div>
          </div>

          <div className="px-5 py-4 space-y-1">
            <div className="text-xs text-[#929AA5]">إجمالي الإيداعات المعتمدة</div>
            <div dir="ltr" className="font-mono tabular-nums text-2xl font-bold text-[#EAECEF] text-right">
              ${depositStats.approvedSum.toFixed(2)}
            </div>
            <div className="text-[11px] text-[#707A8A]">
              إجمالي العمليات: {history.length}
            </div>
          </div>
        </div>
      </header>

      {/* Main Two-Column Cashier Desk */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Main Cashier Workflow (8 cols) */}
        <form
          onSubmit={handleSubmit}
          noValidate
          className="lg:col-span-8 bg-[#181A20] border border-[#2B3139] rounded-md p-5 sm:p-7 space-y-7"
        >
          {/* Step 01: Visual Payment Method Grid */}
          <div className="space-y-3">
            <div className="flex items-center gap-2.5">
              <span className="w-6 h-6 rounded bg-[#F0B90B] text-[#181A20] font-mono text-xs font-bold flex items-center justify-center shrink-0">
                1
              </span>
              <h2 className="text-sm sm:text-base font-semibold text-[#EAECEF]">اختر وسيلة الإيداع والشبكة</h2>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
              {(Object.keys(DEPOSIT_METHOD_LABELS) as DepositMethod[]).map((key) => {
                const active = method === key;
                const m = METHOD_META[key];
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setMethod(key);
                      setError(null);
                    }}
                    className={`relative text-right rounded p-3 border transition-colors cursor-pointer space-y-2 ${
                      active
                        ? 'bg-[#2B3139]/70 border-[#F0B90B] text-[#EAECEF]'
                        : 'bg-[#121417] border-[#2B3139] hover:border-[#474D57] text-[#B7BDC6]'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className={active ? 'text-[#F0B90B]' : 'text-[#929AA5]'}>
                        {renderMethodIcon(key)}
                      </span>
                      <span className="font-mono text-[10px] text-[#848E9C]">{m.currency}</span>
                    </div>
                    <div>
                      <div className="text-xs font-semibold truncate">
                        {key === 'VODAFONE_CASH'
                          ? 'فودافون كاش'
                          : key === 'INSTAPAY'
                            ? 'InstaPay'
                            : key === 'BANK_TRANSFER'
                              ? 'تحويل بنكي'
                              : `USDT ${m.short}`}
                      </div>
                      <div className="text-[10px] text-[#707A8A] truncate mt-0.5">{m.network}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="border-t border-[#2B3139]" />

          {/* Step 02: Amount & Live USD <-> EGP Converter */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="w-6 h-6 rounded bg-[#F0B90B] text-[#181A20] font-mono text-xs font-bold flex items-center justify-center shrink-0">
                  2
                </span>
                <h2 className="text-sm sm:text-base font-semibold text-[#EAECEF]">
                  {isEgpMethod ? 'حدد المبلغ (تحويل تلقائي بين الدولار والجنيه المصري)' : 'حدد مبلغ الإيداع بالدولار'}
                </h2>
              </div>
              {isEgpMethod && fx && (
                <span className="text-[11px] text-[#929AA5] font-mono tabular-nums">
                  {fx.source} · {fx.stale ? 'مخزّن مؤقتاً' : 'مباشر'}
                </span>
              )}
            </div>

            {fxError && isEgpMethod && (
              <div className="px-3.5 py-2.5 rounded bg-[#F6465D]/10 border border-[#F6465D]/35 text-xs text-[#FECDD3] flex items-center justify-between gap-3">
                <span>{fxError}</span>
                <button
                  type="button"
                  onClick={() => void loadFxRate(true)}
                  className="underline text-[#EAECEF] whitespace-nowrap cursor-pointer"
                >
                  إعادة المحاولة
                </button>
              </div>
            )}

            {/* Quick Amount Presets */}
            <div className="flex flex-wrap gap-2">
              {PRESET_USD_AMOUNTS.map((preset) => {
                const selected = Math.abs(validUsd - preset.value) < 0.01;
                return (
                  <button
                    key={preset.value}
                    type="button"
                    onClick={() => handlePresetClick(preset.value)}
                    className={`px-3 py-1.5 rounded text-xs font-mono tabular-nums border transition-colors cursor-pointer ${
                      selected
                        ? 'bg-[#F0B90B]/15 border-[#F0B90B] text-[#FCD535] font-semibold'
                        : 'bg-[#121417] border-[#2B3139] text-[#B7BDC6] hover:border-[#474D57]'
                    }`}
                  >
                    ${preset.value}
                    {preset.tag ? ` · ${preset.tag}` : ''}
                  </button>
                );
              })}
            </div>

            {isEgpMethod ? (
              <div className="grid grid-cols-1 sm:grid-cols-11 gap-3 items-end">
                <div className="sm:col-span-5 space-y-1.5">
                  <label htmlFor="dep-amount-usd" className="flex items-center justify-between text-xs text-[#B7BDC6]">
                    <span>الرصيد المضاف لحسابك (USD)</span>
                    <span className="font-mono text-[#707A8A]">USDT / USD</span>
                  </label>
                  <div className="relative">
                    <input
                      id="dep-amount-usd"
                      type="number"
                      min={LIMITS.DEPOSIT_MIN_USD}
                      max={LIMITS.DEPOSIT_MAX_USD}
                      step="0.01"
                      dir="ltr"
                      value={usdInput}
                      onChange={(e) => handleUsdChange(e.target.value)}
                      placeholder="29.00"
                      className="w-full px-3.5 py-3 pl-12 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-base font-mono font-bold tabular-nums text-[#EAECEF] text-left"
                    />
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-xs font-mono text-[#929AA5]">
                      USD
                    </span>
                  </div>
                </div>

                <div className="sm:col-span-1 flex items-center justify-center py-2 text-[#F0B90B]">
                  <ArrowLeftRight className="w-4 h-4" />
                </div>

                <div className="sm:col-span-5 space-y-1.5">
                  <label htmlFor="dep-amount-egp" className="flex items-center justify-between text-xs text-[#B7BDC6]">
                    <span>المبلغ المطلوب تحويله (جنيه مصري)</span>
                    <span className="font-mono text-[#FCD535]">EGP</span>
                  </label>
                  <div className="relative">
                    <input
                      id="dep-amount-egp"
                      type="number"
                      min={1}
                      step="0.01"
                      dir="ltr"
                      disabled={!fx?.rate}
                      value={egpInput}
                      onChange={(e) => handleEgpChange(e.target.value)}
                      placeholder={fx ? (29 * fx.rate).toFixed(2) : '...'}
                      className="w-full px-3.5 py-3 pl-12 rounded bg-[#0B0E11] border border-[#F0B90B]/50 focus:border-[#F0B90B] focus:outline-none text-base font-mono font-bold tabular-nums text-[#FCD535] text-left disabled:opacity-50"
                    />
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-xs font-mono text-[#929AA5]">
                      EGP
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-1.5 max-w-sm">
                <label htmlFor="dep-amount-usd" className="flex items-center justify-between text-xs text-[#B7BDC6]">
                  <span>مبلغ الإيداع</span>
                  <span className="font-mono text-[#707A8A]">{meta.currency}</span>
                </label>
                <div className="relative">
                  <input
                    id="dep-amount-usd"
                    type="number"
                    min={LIMITS.DEPOSIT_MIN_USD}
                    max={LIMITS.DEPOSIT_MAX_USD}
                    step="0.01"
                    dir="ltr"
                    value={usdInput}
                    onChange={(e) => handleUsdChange(e.target.value)}
                    className="w-full px-3.5 py-3 pl-14 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-base font-mono font-bold tabular-nums text-[#EAECEF] text-left"
                  />
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-xs font-mono text-[#929AA5]">
                    {meta.currency}
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="border-t border-[#2B3139]" />

          {/* Step 03: Official Transfer Address Box */}
          <div className="space-y-3">
            <div className="flex items-center gap-2.5">
              <span className="w-6 h-6 rounded bg-[#F0B90B] text-[#181A20] font-mono text-xs font-bold flex items-center justify-center shrink-0">
                3
              </span>
              <h2 className="text-sm sm:text-base font-semibold text-[#EAECEF]">
                بيانات التحويل الرسمية ({DEPOSIT_METHOD_LABELS[method].ar})
              </h2>
            </div>

            <div className="bg-[#0B0E11] border border-[#2B3139] rounded-md p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#929AA5]">
                <span>{meta.network}</span>
                <button
                  type="button"
                  onClick={() => handleCopy(method, activeAddress)}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] font-medium transition-colors cursor-pointer"
                >
                  {copiedKey === method ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#0ECB81]" />
                      <span className="text-[#0ECB81]">تم النسخ</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>نسخ البيانات</span>
                    </>
                  )}
                </button>
              </div>
              <div
                dir="ltr"
                className="font-mono text-sm font-semibold text-[#FCD535] break-all select-all text-left leading-relaxed"
              >
                {activeAddress}
              </div>
              <p className="text-xs text-[#929AA5] leading-relaxed border-t border-[#2B3139]/70 pt-2.5">
                {meta.warning}
              </p>
            </div>
          </div>

          <div className="border-t border-[#2B3139]" />

          {/* Step 04: Reference & Submit */}
          <div className="space-y-4">
            <div className="flex items-center gap-2.5">
              <span className="w-6 h-6 rounded bg-[#F0B90B] text-[#181A20] font-mono text-xs font-bold flex items-center justify-center shrink-0">
                4
              </span>
              <h2 className="text-sm sm:text-base font-semibold text-[#EAECEF]">أرسل إثبات العملية للتأكيد</h2>
            </div>

            {error && (
              <div className="px-4 py-3 rounded bg-[#F6465D]/10 border border-[#F6465D]/35 text-xs text-[#FECDD3]">
                {error}
              </div>
            )}
            {notice && (
              <div className="px-4 py-3 rounded bg-[#0ECB81]/10 border border-[#0ECB81]/35 text-xs text-[#A7F3D0] flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-[#0ECB81]" />
                <span>{notice}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="dep-ref" className="block text-xs font-medium text-[#B7BDC6]">
                {meta.refLabel}
              </label>
              <input
                id="dep-ref"
                type="text"
                required
                dir="ltr"
                maxLength={LIMITS.DEPOSIT_REF_MAX}
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder={meta.refPlaceholder}
                className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm font-mono text-[#EAECEF] text-left placeholder:text-[#474D57]"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="dep-notes" className="block text-xs font-medium text-[#B7BDC6]">
                ملاحظات إضافية (اختياري)
              </label>
              <textarea
                id="dep-notes"
                rows={2}
                maxLength={LIMITS.DEPOSIT_NOTES_MAX - 50}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="مثال: لتفعيل باقة VIP الذهبية..."
                className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF] placeholder:text-[#474D57]"
              />
            </div>

            <button
              type="submit"
              disabled={submitting || (isEgpMethod && !fx?.rate)}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-8 py-3 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold transition-colors cursor-pointer disabled:opacity-50"
            >
              <Send className="w-4 h-4" />
              <span>
                {submitting
                  ? 'جارٍ إرسال طلب الإيداع...'
                  : isEgpMethod && computedEgp > 0
                    ? `تأكيد إيداع ${computedEgp.toFixed(0)} ج.م ($${validUsd.toFixed(2)})`
                    : `تأكيد إيداع $${validUsd.toFixed(2)}`}
              </span>
            </button>
          </div>
        </form>

        {/* Right Summary Rail (4 cols) */}
        <aside className="lg:col-span-4 space-y-5">
          {/* Live Receipt Summary */}
          <div className="bg-[#181A20] border border-[#2B3139] rounded-md p-5 space-y-4">
            <h3 className="text-sm font-semibold text-[#EAECEF]">ملخص عملية الإيداع</h3>

            <dl className="divide-y divide-[#2B3139] text-xs">
              <div className="py-2.5 flex items-center justify-between gap-2">
                <dt className="text-[#929AA5]">الوسيلة</dt>
                <dd className="text-[#EAECEF] font-medium">{DEPOSIT_METHOD_LABELS[method].ar}</dd>
              </div>
              <div className="py-2.5 flex items-center justify-between gap-2">
                <dt className="text-[#929AA5]">الشبكة / العملة</dt>
                <dd className="font-mono text-[#EAECEF]">{meta.short} · {meta.currency}</dd>
              </div>
              {isEgpMethod && (
                <>
                  <div className="py-2.5 flex items-center justify-between gap-2">
                    <dt className="text-[#929AA5]">سعر الدولار المباشر</dt>
                    <dd dir="ltr" className="font-mono tabular-nums text-[#FCD535]">
                      {fx ? `1$ = ${fx.rate.toFixed(2)} EGP` : '—'}
                    </dd>
                  </div>
                  <div className="py-2.5 flex items-center justify-between gap-2">
                    <dt className="text-[#929AA5]">المبلغ المطلوب إرساله</dt>
                    <dd dir="ltr" className="font-mono tabular-nums font-bold text-[#FCD535]">
                      {computedEgp > 0 ? `${computedEgp.toFixed(2)} EGP` : '—'}
                    </dd>
                  </div>
                </>
              )}
              <div className="py-2.5 flex items-center justify-between gap-2">
                <dt className="text-[#929AA5]">رسوم المنصة</dt>
                <dd dir="ltr" className="font-mono text-[#0ECB81]">0.00%</dd>
              </div>
              <div className="py-2.5 flex items-center justify-between gap-2">
                <dt className="text-[#929AA5]">وقت المراجعة المتوقع</dt>
                <dd className="text-[#EAECEF]">{meta.arrival}</dd>
              </div>
              <div className="pt-3.5 flex items-center justify-between gap-2">
                <dt className="text-[#EAECEF] font-semibold">صافي الرصيد المضاف</dt>
                <dd dir="ltr" className="font-mono tabular-nums text-xl font-bold text-[#0ECB81]">
                  ${validUsd.toFixed(2)}
                </dd>
              </div>
            </dl>
          </div>

          {/* 3-Step Verification Guide */}
          <div className="bg-[#181A20] border border-[#2B3139] rounded-md p-5 space-y-4">
            <h3 className="text-sm font-semibold text-[#EAECEF]">كيف تتم عملية الشحن؟</h3>
            <ol className="space-y-3 text-xs text-[#929AA5] leading-relaxed">
              <li className="flex gap-2.5">
                <span className="font-mono text-[#F0B90B] shrink-0">01.</span>
                <span>انسخ رقم المحفظة أو العنوان وحوّل القيمة المحددة بدقة.</span>
              </li>
              <li className="flex gap-2.5">
                <span className="font-mono text-[#F0B90B] shrink-0">02.</span>
                <span>أدخل رقم العملية أو رقم المرسِل واضغط زر تأكيد الإيداع.</span>
              </li>
              <li className="flex gap-2.5">
                <span className="font-mono text-[#F0B90B] shrink-0">03.</span>
                <span>يتم التحقق وإضافة الرصيد بالدولار مباشرة لاستخدامه في باقات VIP.</span>
              </li>
            </ol>
            <div className="pt-3 border-t border-[#2B3139] flex items-start gap-2 text-[11px] text-[#707A8A] leading-relaxed">
              <ShieldCheck className="w-4 h-4 text-[#0ECB81] shrink-0 mt-0.5" />
              <span>جميع طلبات الإيداع مسجّلة وموثّقة في قاعدة بيانات الحساب وتُراجع يدوياً من الإدارة لضمان الدقة.</span>
            </div>
          </div>
        </aside>
      </div>

      {/* High-Density Exchange Deposit Ledger */}
      <section className="bg-[#181A20] border border-[#2B3139] rounded-md overflow-hidden">
        <div className="px-5 py-4 border-b border-[#2B3139] flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <h2 className="text-sm sm:text-base font-semibold text-[#EAECEF]">سجل عمليات الإيداع</h2>
            <p className="text-[11px] text-[#707A8A]">تحديث مباشر لآخر 40 عملية في حسابك</p>
          </div>
          <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0B0E11] border border-[#2B3139] rounded text-xs">
            {(
              [
                { id: 'ALL', label: 'الكل' },
                { id: 'PENDING', label: 'معلق' },
                { id: 'APPROVED', label: 'مقبول' },
                { id: 'REJECTED', label: 'مرفوض' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`px-3 py-1 rounded font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  statusFilter === tab.id
                    ? 'bg-[#2B3139] text-[#EAECEF]'
                    : 'text-[#929AA5] hover:text-[#EAECEF]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {historyLoading ? (
          <div className="p-8 text-center text-xs text-[#929AA5]">جارٍ تحميل سجل الإيداعات...</div>
        ) : filteredHistory.length === 0 ? (
          <div className="p-10 text-center space-y-1">
            <div className="text-sm text-[#B7BDC6]">لا توجد عمليات إيداع في هذا التصنيف</div>
            <div className="text-xs text-[#707A8A]">ستظهر تفاصيل كل طلب وحالته فور إرساله بالأعلى.</div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-xs font-mono tabular-nums border-collapse">
              <thead>
                <tr className="bg-[#121417] border-b border-[#2B3139] text-[#848E9C] font-sans text-[11px]">
                  <th className="px-5 py-3 text-right font-medium">التاريخ</th>
                  <th className="px-4 py-3 text-right font-medium">الوسيلة</th>
                  <th className="px-4 py-3 text-right font-medium">المبلغ (USD)</th>
                  <th className="px-4 py-3 text-right font-medium">المقابل بالجنيه</th>
                  <th className="px-4 py-3 text-right font-medium">رقم العملية</th>
                  <th className="px-4 py-3 text-right font-medium">الحالة</th>
                  <th className="px-5 py-3 text-right font-medium">ملاحظة الإدارة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2B3139]/70">
                {filteredHistory.map((row) => {
                  const egpTag = parseEgpFromNotes(row.notes);
                  return (
                    <tr key={row.id} className="hover:bg-[#1E2329]/60 transition-colors">
                      <td className="px-5 py-3.5 text-[#929AA5] font-sans whitespace-nowrap">
                        {formatDateAr(row.createdAt)}
                      </td>
                      <td className="px-4 py-3.5 text-[#EAECEF] font-sans whitespace-nowrap">
                        {DEPOSIT_METHOD_LABELS[row.method]?.ar || row.method}
                      </td>
                      <td className="px-4 py-3.5 text-[#EAECEF] font-bold whitespace-nowrap">
                        ${row.amountUsd.toFixed(2)}
                      </td>
                      <td className="px-4 py-3.5 text-[#FCD535] font-sans whitespace-nowrap">
                        {egpTag || '—'}
                      </td>
                      <td className="px-4 py-3.5 text-[#929AA5] max-w-[200px]">
                        <div className="flex items-center gap-1.5" dir="ltr">
                          <span className="truncate">{row.reference}</span>
                          <button
                            type="button"
                            onClick={() => handleCopy(row.id, row.reference)}
                            aria-label="نسخ رقم العملية"
                            className="text-[#707A8A] hover:text-[#EAECEF] shrink-0 cursor-pointer"
                          >
                            {copiedKey === row.id ? (
                              <Check className="w-3 h-3 text-[#0ECB81]" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                        </div>
                      </td>
                      <td className={`px-4 py-3.5 font-sans font-semibold whitespace-nowrap ${STATUS_STYLE[row.status].cls}`}>
                        {STATUS_STYLE[row.status].ar}
                      </td>
                      <td className="px-5 py-3.5 text-[#929AA5] font-sans">
                        {row.adminNote || '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
