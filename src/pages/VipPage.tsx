import React, { useEffect, useState } from 'react';
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { Check, CheckCircle2, Clock, Crown, Wallet } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  computeVipPriceUsd,
  formatRemainingCountdown,
  VIP_PLANS,
  type VipPlanId,
} from '../lib/validation';
import type { AppRoute } from './PublicLayout';

interface VipPageProps {
  onNavigate: (route: AppRoute) => void;
}

const COMPARISON_ROWS: { feature: string; silver: string; gold: string; platinum: string }[] = [
  { feature: 'لوحة ZEC/USDT الحية', silver: 'كامل', gold: 'كامل', platinum: 'كامل' },
  { feature: 'وضع Fast Scalp وسلايدر السكور', silver: '✓', gold: '✓', platinum: '✓' },
  { feature: 'الفحص اليدوي الفوري (Force Scan)', silver: '✓', gold: '✓', platinum: '✓' },
  { feature: 'رادار التقاطع Spot & Futures + OI', silver: 'أساسي', gold: 'كامل', platinum: 'كامل' },
  { feature: 'تنبيهات Telegram التلقائية', silver: '—', gold: '✓', platinum: '✓' },
  { feature: 'مقارنات Shadow Quality التفصيلية', silver: 'ملخص', gold: 'كامل', platinum: 'كامل + تصدير' },
  { feature: 'ربط Webhook مخصص للبوتات', silver: '—', gold: '—', platinum: '✓' },
  { feature: 'أولوية مراجعة الإيداع والدعم', silver: 'قياسي', gold: 'أولوية', platinum: 'مباشر' },
];

export const VipPage: React.FC<VipPageProps> = ({ onNavigate }) => {
  const { user, profile, siteSettings, access } = useAuth();
  const [durationDays, setDurationDays] = useState<30 | 90 | 365>(30);
  const [submittingPlan, setSubmittingPlan] = useState<VipPlanId | null>(null);
  const [usdEgpRate, setUsdEgpRate] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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
        // Optional EGP conversion helper
      });
    return () => {
      mounted = false;
    };
  }, []);

  const walletBalance = profile?.walletBalanceUsd ?? 0;

  const handleSubscribe = async (planId: VipPlanId) => {
    setError(null);
    setNotice(null);

    if (!user) {
      onNavigate('auth');
      return;
    }

    const priceUsd = computeVipPriceUsd(planId, durationDays, siteSettings);
    const paymentSource = walletBalance >= priceUsd ? 'WALLET_BALANCE' : 'DIRECT_DEPOSIT';

    setSubmittingPlan(planId);
    try {
      await addDoc(collection(db, 'vipRequests'), {
        uid: user.uid,
        email: user.email || '',
        userName: (profile?.displayName || user.displayName || 'Trader').slice(0, 100),
        planId,
        durationDays,
        priceUsd,
        paymentSource,
        reference:
          paymentSource === 'WALLET_BALANCE' ? `WALLET-${Date.now()}` : 'PENDING-DEPOSIT',
        status: 'PENDING',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setNotice(
        paymentSource === 'WALLET_BALANCE'
          ? `تم إرسال طلب تفعيل ${VIP_PLANS.find((p) => p.id === planId)?.nameAr} من رصيد المحفظة ($${priceUsd}). سيتم التفعيل من الإدارة قريباً.`
          : `تم تسجيل طلب ${VIP_PLANS.find((p) => p.id === planId)?.nameAr} بقيمة $${priceUsd}. انتقل لصفحة الإيداع لإتمام الدفع وتسريع التفعيل.`
      );
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, 'vipRequests');
      } catch {
        setError('تعذّر تسجيل طلب الاشتراك حالياً. يرجى المحاولة لاحقاً.');
      }
    } finally {
      setSubmittingPlan(null);
    }
  };

  return (
    <div className="max-w-[1320px] mx-auto px-4 sm:px-6 py-8 sm:py-10 space-y-10">
      {/* Header & Live 24h Trial Status Strip */}
      <header className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5 max-w-2xl">
            <p className="text-xs text-[#F0B90B]">برنامج العضويات · ZecPulse VIP</p>
            <h1 className="text-2xl sm:text-4xl font-bold text-[#EAECEF] tracking-tight">
              خطط الاشتراك والوصول المؤسسي
            </h1>
            <p className="text-sm text-[#929AA5] leading-relaxed">
              كل حساب جديد يحصل على أول <strong className="text-[#EAECEF]">{siteSettings.trialHours} ساعة مجاناً</strong>.
              الأسعار بالدولار مع عرض المعادل المباشر بالجنيه المصري لعملاء فودافون كاش و InstaPay.
            </p>
          </div>

          <div className="inline-flex items-center p-1 bg-[#181A20] border border-[#2B3139] rounded text-xs">
            {[
              { days: 30 as const, label: '30 يوم' },
              { days: 90 as const, label: '90 يوم (-10%)' },
              { days: 365 as const, label: 'سنة (-20%)' },
            ].map((opt) => (
              <button
                key={opt.days}
                type="button"
                onClick={() => setDurationDays(opt.days)}
                className={`px-3.5 py-1.5 rounded font-semibold cursor-pointer transition-colors whitespace-nowrap ${
                  durationDays === opt.days
                    ? 'bg-[#F0B90B] text-[#181A20]'
                    : 'text-[#929AA5] hover:text-[#EAECEF]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Status Bar */}
        <div className="bg-[#181A20] border border-[#2B3139] rounded-md px-5 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {access.mode === 'VIP' || access.mode === 'ADMIN' ? (
              <Crown className="w-5 h-5 text-[#0ECB81] shrink-0" />
            ) : (
              <Clock className="w-5 h-5 text-[#F0B90B] shrink-0" />
            )}
            <div className="space-y-0.5">
              <div className="text-sm font-semibold text-[#EAECEF]">
                {access.mode === 'GUEST' && 'سجّل الآن واحصل على 24 ساعة مجانية كاملة'}
                {access.mode === 'TRIAL' && 'الفترة التجريبية المجانية (24 ساعة) نشطة'}
                {access.mode === 'VIP' && `عضوية VIP نشطة · ${VIP_PLANS.find((p) => p.id === access.vipPlan)?.nameAr}`}
                {access.mode === 'ADMIN' && 'حساب مدير المنصة — وصول مفتوح'}
                {access.mode === 'EXPIRED' && 'انتهت الفترة المجانية — فعّل VIP للاستمرار'}
                {access.mode === 'BANNED' && 'تم إيقاف هذا الحساب مؤقتاً'}
              </div>
              {user && (
                <div className="text-xs text-[#929AA5] flex items-center gap-2 font-mono tabular-nums">
                  <Wallet className="w-3.5 h-3.5" />
                  <span>الرصيد المتاح: ${walletBalance.toFixed(2)}</span>
                  {usdEgpRate && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>1 USD = {usdEgpRate.toFixed(2)} EGP</span>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3">
            {(access.mode === 'TRIAL' || access.mode === 'VIP') && (
              <div dir="ltr" className="font-mono tabular-nums text-lg font-bold text-[#FCD535]">
                {formatRemainingCountdown(access.remainingMs)}
              </div>
            )}
            <button
              type="button"
              onClick={() => onNavigate(user ? 'deposit' : 'auth')}
              className="px-4 py-2 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-xs font-semibold cursor-pointer whitespace-nowrap"
            >
              {user ? 'شحن المحفظة' : 'إنشاء حساب'}
            </button>
          </div>
        </div>
      </header>

      {error && (
        <div className="px-4 py-3 rounded bg-[#F6465D]/10 border border-[#F6465D]/35 text-sm text-[#FECDD3]">
          {error}
        </div>
      )}
      {notice && (
        <div className="px-4 py-3 rounded bg-[#0ECB81]/10 border border-[#0ECB81]/35 text-sm text-[#A7F3D0] flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-[#0ECB81]" />
          <span>{notice}</span>
        </div>
      )}

      {/* 3-Column Tier Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-stretch">
        {VIP_PLANS.map((plan) => {
          const price = computeVipPriceUsd(plan.id, durationDays, siteSettings);
          const egpPrice = usdEgpRate ? Math.round(price * usdEgpRate) : null;
          const hasBalance = walletBalance >= price;
          const isCurrentActive = access.mode === 'VIP' && access.vipPlan === plan.id;

          return (
            <div
              key={plan.id}
              className={`bg-[#181A20] rounded-md p-6 flex flex-col justify-between gap-6 border ${
                plan.recommended ? 'border-[#F0B90B]' : 'border-[#2B3139]'
              }`}
            >
              <div className="space-y-4">
                <div className="space-y-1">
                  <div className="text-xs text-[#929AA5]">
                    {plan.nameEn}
                    {plan.recommended ? ' · الأكثر طلباً' : ''}
                    {isCurrentActive ? ' · نشطة الآن' : ''}
                  </div>
                  <h2 className="text-xl font-bold text-[#EAECEF]">{plan.nameAr}</h2>
                </div>

                <div className="space-y-1">
                  <div dir="ltr" className="flex items-baseline gap-1.5 font-mono tabular-nums justify-end">
                    <span className="text-3xl font-bold text-[#EAECEF]">${price}</span>
                    <span className="text-xs text-[#848E9C]">/ {durationDays} يوم</span>
                  </div>
                  {egpPrice !== null && (
                    <div className="text-xs font-mono tabular-nums text-[#FCD535]">
                      ≈ {egpPrice.toLocaleString('en-US')} ج.م (فودافون كاش / InstaPay)
                    </div>
                  )}
                </div>

                <p className="text-sm text-[#929AA5] leading-relaxed">{plan.summaryAr}</p>

                <ul className="space-y-2.5 pt-3 border-t border-[#2B3139] text-sm text-[#B7BDC6]">
                  {plan.featuresAr.map((f) => (
                    <li key={f} className="flex items-start gap-2">
                      <Check className="w-4 h-4 text-[#0ECB81] shrink-0 mt-0.5" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="space-y-2">
                <button
                  type="button"
                  disabled={submittingPlan === plan.id}
                  onClick={() => handleSubscribe(plan.id)}
                  className={`w-full py-2.5 px-4 rounded text-sm font-bold transition-colors cursor-pointer disabled:opacity-60 ${
                    plan.recommended
                      ? 'bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20]'
                      : 'bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF]'
                  }`}
                >
                  {submittingPlan === plan.id
                    ? 'جارٍ الإرسال...'
                    : !user
                      ? 'سجّل الدخول للاشتراك'
                      : hasBalance
                        ? `تفعيل من المحفظة ($${price})`
                        : `طلب اشتراك ($${price})`}
                </button>
                {user && !hasBalance && (
                  <button
                    type="button"
                    onClick={() => onNavigate('deposit')}
                    className="w-full py-1.5 text-xs text-[#929AA5] hover:text-[#FCD535] cursor-pointer"
                  >
                    الرصيد غير كافٍ — انتقل لصفحة الإيداع
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Institutional Comparison Table */}
      <section className="bg-[#181A20] border border-[#2B3139] rounded-md overflow-hidden">
        <div className="px-5 py-4 border-b border-[#2B3139]">
          <h2 className="text-base font-semibold text-[#EAECEF]">مقارنة المزايا والصلاحيات</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[600px] text-xs sm:text-sm border-collapse">
            <thead>
              <tr className="bg-[#121417] border-b border-[#2B3139] text-[#848E9C] text-xs">
                <th className="px-5 py-3 text-right font-medium">الميزة</th>
                <th className="px-4 py-3 text-center font-medium">VIP الفضية</th>
                <th className="px-4 py-3 text-center font-semibold text-[#FCD535]">VIP الذهبية</th>
                <th className="px-5 py-3 text-center font-medium">VIP البلاتينية</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#2B3139]/70">
              {COMPARISON_ROWS.map((row) => (
                <tr key={row.feature} className="hover:bg-[#1E2329]/50">
                  <td className="px-5 py-3 text-[#EAECEF] font-medium">{row.feature}</td>
                  <td className="px-4 py-3 text-center text-[#B7BDC6]">{row.silver}</td>
                  <td className="px-4 py-3 text-center text-[#FCD535] font-medium">{row.gold}</td>
                  <td className="px-5 py-3 text-center text-[#0ECB81] font-medium">{row.platinum}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
