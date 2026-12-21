import React from 'react';
import aboutImage from '../assets/images/about_cross_market_1797801665753.jpg';
import type { AppRoute } from './PublicLayout';

interface AboutPageProps {
  onNavigate: (route: AppRoute) => void;
}

const PILLARS = [
  {
    num: '01',
    title: 'تكامل السوق الفوري والآجل',
    desc: 'قراءة متزامنة لأسعار ZEC/USDT وبيانات Open Interest ومعدلات التمويل ومؤشر BTC القائد لمنع بناء إشارات معزولة.',
  },
  {
    num: '02',
    title: 'سلامة البيانات قبل الإشارة',
    desc: 'حظر تلقائي لأي إشارة عند تقادم البيانات أو تعارض ترتيب وقف الخسارة والأهداف، مع منع تداخل الإشارات على نفس الشمعة.',
  },
  {
    num: '03',
    title: 'تحكم شفاف بين السرعة والدقة',
    desc: 'مرونة كاملة في وضع Fast Scalp لضبط السكور والمخاطرة مع الحفاظ على حدود إدارة رأس المال التكيفية.',
  },
  {
    num: '04',
    title: 'تقييم وصفي مستقل',
    desc: 'مختبر Shadow Quality يعرض عدد الصفقات المحسومة، صافي R، وتأثير العمولات والانزلاق بشكل منفصل لكل سوق وفئة.',
  },
];

export const AboutPage: React.FC<AboutPageProps> = ({ onNavigate }) => {
  return (
    <div className="max-w-[1320px] mx-auto px-4 sm:px-6 py-12 space-y-16">
      {/* Intro Split */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
        <div className="lg:col-span-6 flex flex-col justify-center space-y-5">
          <p className="text-xs font-medium text-[#F0B90B]">عن المنصة · ZecPulse</p>
          <h1 className="text-3xl sm:text-4xl font-bold leading-tight text-[#EAECEF] [text-wrap:balance]">
            بنية تحليل مؤسسية مصممة لقراءة سوق ZEC/USDT بدقة وانضباط
          </h1>
          <p className="text-sm sm:text-base text-[#929AA5] leading-relaxed">
            طُوّرت ZecPulse لتوحيد قراءة السعر، تدفقات السيولة، الفريمات الكبرى، وإدارة المخاطر
            في واجهة واحدة سريعة وواضحة على الحاسوب والجوال بمستوى المنصات العالمية.
          </p>
          <div className="pt-2 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => onNavigate('auth')}
              className="px-6 py-2.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold transition-colors cursor-pointer"
            >
              ابدأ تجربتك المجانية (24 ساعة)
            </button>
            <button
              type="button"
              onClick={() => onNavigate('vip')}
              className="px-5 py-2.5 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-sm font-medium transition-colors cursor-pointer"
            >
              استعراض باقات VIP
            </button>
          </div>
        </div>

        <div className="lg:col-span-6 flex">
          <div className="w-full min-h-[260px] lg:h-full rounded-md overflow-hidden border border-[#2B3139] bg-[#181A20]">
            <img
              src={aboutImage}
              alt="مزامنة بيانات السوق الفوري والعقود الآجلة في منصة ZecPulse"
              referrerPolicy="no-referrer"
              className="w-full h-full object-cover"
            />
          </div>
        </div>
      </section>

      {/* Horizontal Hairline Pillars Strip */}
      <section className="space-y-6">
        <div className="space-y-1">
          <h2 className="text-2xl font-bold text-[#EAECEF]">الركائز الهندسية للمنصة</h2>
          <p className="text-sm text-[#929AA5]">أربعة مبادئ ثابتة تحكم كل قراءة وكل إشارة داخل النظام.</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 bg-[#181A20] border border-[#2B3139] rounded-md divide-y md:divide-y-0 md:divide-x md:divide-x-reverse divide-[#2B3139]">
          {PILLARS.map((item) => (
            <div key={item.num} className="p-6 space-y-2.5 hover:bg-[#1E2329]/50 transition-colors">
              <div dir="ltr" className="text-xs font-mono font-semibold text-[#F0B90B] w-fit">
                {item.num}.
              </div>
              <h3 className="text-base font-semibold text-[#EAECEF]">{item.title}</h3>
              <p className="text-sm text-[#929AA5] leading-relaxed">{item.desc}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Risk & Transparency Band */}
      <section className="bg-[#181A20] border border-[#2B3139] rounded-md p-6 sm:p-8 flex flex-col md:flex-row md:items-center md:justify-between gap-6">
        <div className="space-y-2 max-w-3xl">
          <h2 className="text-lg font-semibold text-[#EAECEF]">إخلاء المسؤولية والتحذير من المخاطر</h2>
          <p className="text-sm text-[#929AA5] leading-relaxed">
            تقدم ZecPulse أدوات تحليل فني وبيانات وصفية لأغراض تعليمية وتنظيمية فقط، ولا تُعد توصية
            مالية أو ضماناً لتحقيق أرباح. تداول العملات الرقمية والعقود الآجلة ينطوي على مخاطر
            مرتفعة ويظل القرار وإدارة رأس المال مسؤولية المستخدم بالكامل.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('contact')}
          className="px-5 py-2.5 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
        >
          تواصل مع الفريق
        </button>
      </section>
    </div>
  );
};
