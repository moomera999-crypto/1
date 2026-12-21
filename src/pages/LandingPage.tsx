import React, { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import heroImage from '../assets/images/hero_zecpulse_terminal_1797801665101.jpg';
import { useAuth } from '../context/AuthContext';
import { VIP_PLANS, type PlanId } from '../lib/validation';
import type { DashboardPayload } from '../types/trading';
import type { AppRoute } from './PublicLayout';

interface LandingPageProps {
  onNavigate: (route: AppRoute, options?: { plan?: PlanId }) => void;
}

const CAPABILITIES = [
  {
    num: '01',
    title: 'رادار التقاطع Spot و Futures',
    body: 'مقارنة لحظية لتدفقات السيولة الفورية مع العقود المفتوحة Open Interest ومعدلات التمويل لرصد التجميع أو التوزيع قبل الحركة السعرية.',
  },
  {
    num: '02',
    title: 'مصفوفة SMC متعددة الفريمات',
    body: 'تحليل متكامل لفريمات 15m و 1H و 4H و 1D يشمل مناطق Order Blocks و FVG وسحب السيولة ومؤشرات ADX و RSI و VWAP.',
  },
  {
    num: '03',
    title: 'محرك السكالب السريع بضبط شفاف',
    body: 'تحكم مباشر في الحد الأدنى للنقاط ونسبة المخاطرة لكل صفقة، مع فحص يدوي فوري وقائمة عوائق توضح المسافة الفعلية لمنطقة الدخول.',
  },
  {
    num: '04',
    title: 'مختبر تقييم وصفي مستقل',
    body: 'تتبع منضبط لأداء الملاحظات الخفية مع فصل كامل بين صفقات Spot و Futures وعرض فجوات البيانات وتأثير العمولات والانزلاق.',
  },
];

export const LandingPage: React.FC<LandingPageProps> = ({ onNavigate }) => {
  const { user } = useAuth();
  const [live, setLive] = useState<DashboardPayload | null>(null);

  useEffect(() => {
    let mounted = true;
    fetch('/api/dashboard')
      .then((res) => (res.ok ? res.json() : null))
      .then((json: DashboardPayload | null) => {
        if (mounted && json) setLive(json);
      })
      .catch(() => {
        // Public landing renders gracefully even if telemetry is temporarily delayed
      });
    return () => {
      mounted = false;
    };
  }, []);

  return (
    <div className="space-y-20 pb-20">
      {/* Global Exchange Hero */}
      <section className="bg-[#0B0E11] border-b border-[#2B3139]">
        <div className="max-w-[1320px] mx-auto px-4 sm:px-6 pt-12 pb-16 lg:py-20">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-stretch">
            <div className="lg:col-span-6 flex flex-col justify-center space-y-6">
              <p className="text-xs font-medium text-[#F0B90B]">
                منصة تحليل مؤسسي · ZEC/USDT Spot &amp; Futures
              </p>
              <h1 className="text-[clamp(2.2rem,4.2vw,3.6rem)] font-bold leading-[1.15] tracking-tight text-[#EAECEF] [text-wrap:balance]">
                تداول بقراءة دقيقة لهيكل السيولة وليس بالتخمين
              </h1>
              <p className="text-base text-[#929AA5] leading-relaxed max-w-xl">
                لوحة تداول ومراقبة احترافية تجمع بيانات Binance الفورية والآجلة، رادار التدفقات،
                إدارة المخاطر، وشحن المحفظة بالجنيه المصري والعملات الرقمية في مكان واحد.
              </p>
              <div className="flex flex-wrap items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => onNavigate(user ? 'dashboard' : 'auth')}
                  className="inline-flex items-center gap-2 px-7 py-3.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <span>{user ? 'دخول لوحة التداول' : 'ابدأ تجربتك المجانية (24 ساعة)'}</span>
                  <ArrowLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('deposit')}
                  className="px-6 py-3.5 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  شحن المحفظة (USDT / فودافون كاش)
                </button>
              </div>
            </div>

            <div className="lg:col-span-6 flex">
              <div className="relative w-full min-h-[260px] lg:h-full rounded-md overflow-hidden border border-[#2B3139] bg-[#181A20]">
                <img
                  src={heroImage}
                  alt="تصور احترافي لمنصة تحليل السوق ZecPulse"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-[#0B0E11]/80 via-transparent to-transparent pointer-events-none" />
              </div>
            </div>
          </div>

          {/* Exchange Live Market Data Strip */}
          <div className="mt-12 grid grid-cols-2 lg:grid-cols-4 bg-[#181A20] border border-[#2B3139] rounded-md divide-y lg:divide-y-0 lg:divide-x lg:divide-x-reverse divide-[#2B3139]">
            <div className="p-4 sm:p-5 space-y-1">
              <div className="text-xs text-[#848E9C]">ZEC / USDT الفوري</div>
              <div dir="ltr" className="font-mono tabular-nums text-xl sm:text-2xl font-bold text-[#EAECEF] text-right">
                {live ? `$${live.ticker.lastPrice.toFixed(2)}` : '—'}
              </div>
              <div
                dir="ltr"
                className={`text-xs font-mono tabular-nums text-right ${
                  !live
                    ? 'text-[#707A8A]'
                    : live.ticker.priceChangePercent >= 0
                      ? 'text-[#0ECB81]'
                      : 'text-[#F6465D]'
                }`}
              >
                {live
                  ? `${live.ticker.priceChangePercent >= 0 ? '+' : ''}${live.ticker.priceChangePercent.toFixed(2)}% (24h)`
                  : 'قيد التحديث'}
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-1">
              <div className="text-xs text-[#848E9C]">حالة الرادار</div>
              <div dir="ltr" className="font-mono text-xl sm:text-2xl font-bold text-[#FCD535] text-right">
                {live ? live.zecRadar.opportunityState : '—'}
              </div>
              <div className="text-xs text-[#929AA5]">
                {live ? live.behaviorIntelligence.regime.replace(/_/g, ' ') : 'مراقبة لحظية'}
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-1">
              <div className="text-xs text-[#848E9C]">الاتجاه 4H / 1D</div>
              <div dir="ltr" className="font-mono text-lg sm:text-xl font-bold text-[#EAECEF] text-right">
                {live ? `${live.h4.trendBias.slice(0, 4)} / ${live.d1.trendBias.slice(0, 4)}` : '—'}
              </div>
              <div className="text-xs text-[#929AA5]">
                {live ? `BTC 1H: ${live.marketIntelligence.btcTrend1h}` : 'تحليل متعدد الفريمات'}
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-1">
              <div className="text-xs text-[#848E9C]">بوابة السكالب النشطة</div>
              <div dir="ltr" className="font-mono tabular-nums text-xl sm:text-2xl font-bold text-[#EAECEF] text-right">
                {live ? `${live.performance.adaptiveMinScore}/100` : '70/100'}
              </div>
              <div className="text-xs text-[#929AA5]">
                {live
                  ? `وضع ${live.botStatus.tradeMode ?? 'FAST'} · مخاطرة ${live.performance.effectiveRiskPct.toFixed(2)}%`
                  : 'تكيّف تلقائي مع التذبذب'}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Institutional Features Grid */}
      <section className="max-w-[1320px] mx-auto px-4 sm:px-6 space-y-10">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div className="space-y-2 max-w-2xl">
            <h2 className="text-2xl sm:text-3xl font-bold text-[#EAECEF] [text-wrap:balance]">
              بنية تحليلية على مستوى المنصات الكبرى
            </h2>
            <p className="text-sm text-[#929AA5] leading-relaxed">
              تعتمد المنصة على تدفقات بيانات حقيقية من السوق الفوري والعقود الآجلة مع فصل صارم بين
              الملاحظات الوصفية وشروط الدخول.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('about')}
            className="text-sm font-medium text-[#F0B90B] hover:text-[#FCD535] transition-colors whitespace-nowrap shrink-0 cursor-pointer w-fit"
          >
            منهجية المنصة ←
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 border border-[#2B3139] rounded-md divide-y md:divide-y-0 md:divide-x md:divide-x-reverse divide-[#2B3139] bg-[#181A20]">
          {CAPABILITIES.map((cap) => (
            <div key={cap.num} className="p-6 space-y-3 hover:bg-[#1E2329]/60 transition-colors">
              <div dir="ltr" className="text-xs font-mono font-semibold text-[#F0B90B] w-fit">
                {cap.num}.
              </div>
              <h3 className="text-base font-semibold text-[#EAECEF]">{cap.title}</h3>
              <p className="text-sm text-[#929AA5] leading-relaxed">{cap.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* VIP Tiers Overview */}
      <section className="max-w-[1320px] mx-auto px-4 sm:px-6 space-y-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-2 max-w-2xl">
            <h2 className="text-2xl sm:text-3xl font-bold text-[#EAECEF]">عضويات VIP</h2>
            <p className="text-sm text-[#929AA5] leading-relaxed">
              أول 24 ساعة مجانية لكل حساب جديد. بعدها اختر باقتك واشحن محفظتك بـ USDT أو فودافون كاش أو InstaPay بسعر الدولار المباشر.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('vip')}
            className="text-sm font-medium text-[#F0B90B] hover:text-[#FCD535] whitespace-nowrap cursor-pointer"
          >
            مقارنة كاملة لباقات VIP ←
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-stretch">
          {VIP_PLANS.map((plan) => (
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
                  </div>
                  <h3 className="text-xl font-bold text-[#EAECEF]">{plan.nameAr}</h3>
                </div>

                <div dir="ltr" className="flex items-baseline gap-1.5 font-mono tabular-nums justify-end">
                  <span className="text-3xl font-bold text-[#EAECEF]">${plan.defaultMonthlyUsd}</span>
                  <span className="text-xs text-[#848E9C]">/ شهر</span>
                </div>

                <p className="text-sm text-[#929AA5] leading-relaxed">{plan.summaryAr}</p>

                <ul className="space-y-2.5 pt-3 border-t border-[#2B3139] text-sm text-[#B7BDC6]">
                  {plan.featuresAr.map((feat) => (
                    <li key={feat} className="leading-snug">
                      • {feat}
                    </li>
                  ))}
                </ul>
              </div>

              <button
                type="button"
                onClick={() => onNavigate('vip')}
                className={`w-full py-2.5 px-4 rounded text-sm font-bold transition-colors cursor-pointer ${
                  plan.recommended
                    ? 'bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20]'
                    : 'bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF]'
                }`}
              >
                اختيار {plan.nameAr}
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Final Action Band */}
      <section className="max-w-[1320px] mx-auto px-4 sm:px-6">
        <div className="bg-[#181A20] border border-[#2B3139] rounded-md p-8 sm:p-10 flex flex-col md:flex-row md:items-center md:justify-between gap-6">
          <div className="space-y-2 max-w-xl">
            <h2 className="text-2xl font-bold text-[#EAECEF]">ابدأ التداول المنظّم الآن</h2>
            <p className="text-sm text-[#929AA5] leading-relaxed">
              سجّل دخولك خلال ثوانٍ واحصل على 24 ساعة مجانية كاملة، واشحن محفظتك في أي وقت بسعر
              صرف الدولار المباشر.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate('auth')}
              className="px-6 py-3 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              إنشاء حساب / دخول
            </button>
            <button
              type="button"
              onClick={() => onNavigate('contact')}
              className="px-5 py-3 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              تواصل معنا
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};
