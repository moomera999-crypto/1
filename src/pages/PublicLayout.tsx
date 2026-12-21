import React, { useState } from 'react';
import { Menu, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

export type AppRoute =
  | 'index'
  | 'about'
  | 'auth'
  | 'profile'
  | 'vip'
  | 'deposit'
  | 'admin'
  | 'privacy'
  | 'contact'
  | 'dashboard';

interface PublicLayoutProps {
  currentRoute: AppRoute;
  onNavigate: (route: AppRoute) => void;
  children: React.ReactNode;
}

const NAV_LINKS: { id: AppRoute; label: string }[] = [
  { id: 'index', label: 'الرئيسية' },
  { id: 'vip', label: 'باقات VIP' },
  { id: 'deposit', label: 'الإيداع' },
  { id: 'about', label: 'عن المنصة' },
  { id: 'contact', label: 'تواصل معنا' },
];

const MOBILE_EXTRA_LINKS: { id: AppRoute; label: string }[] = [
  { id: 'profile', label: 'الملف الشخصي' },
  { id: 'dashboard', label: 'لوحة التداول' },
  { id: 'privacy', label: 'سياسة الخصوصية' },
  { id: 'admin', label: 'لوحة الأدمن' },
];

const FOOTER_COLUMNS: { title: string; links: { id: AppRoute; label: string }[] }[] = [
  {
    title: 'المنصة والتداول',
    links: [
      { id: 'index', label: 'الصفحة الرئيسية' },
      { id: 'dashboard', label: 'لوحة التداول الحية' },
      { id: 'about', label: 'عن ZecPulse' },
    ],
  },
  {
    title: 'الاشتراكات والمحفظة',
    links: [
      { id: 'vip', label: 'باقات VIP' },
      { id: 'deposit', label: 'إيداع رصيد (USDT / EGP)' },
      { id: 'profile', label: 'الملف الشخصي' },
    ],
  },
  {
    title: 'الدعم والسياسات',
    links: [
      { id: 'contact', label: 'تواصل معنا' },
      { id: 'privacy', label: 'سياسة الخصوصية' },
      { id: 'admin', label: 'لوحة الإدارة' },
    ],
  },
];

export const PublicLayout: React.FC<PublicLayoutProps> = ({
  currentRoute,
  onNavigate,
  children,
}) => {
  const { user, siteSettings } = useAuth();
  const [mobileOpen, setMobileOpen] = useState(false);

  const handleNavClick = (route: AppRoute) => {
    onNavigate(route);
    setMobileOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div dir="rtl" className="min-h-screen bg-[#0B0E11] text-[#EAECEF] flex flex-col">
      {/* Strict 3-Zone Exchange Top Bar */}
      <header className="sticky top-0 z-40 h-16 bg-[#181A20]/95 backdrop-blur-sm border-b border-[#2B3139]">
        <div className="max-w-[1360px] mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <button
            type="button"
            onClick={() => handleNavClick('index')}
            dir="ltr"
            className="font-[family-name:var(--font-display)] text-xl font-bold tracking-tight text-[#F0B90B] whitespace-nowrap shrink-0 cursor-pointer hover:text-[#FCD535] transition-colors"
          >
            ZecPulse
          </button>

          {/* Zone 2: 5 concise single-line navigation links */}
          <nav
            aria-label="التنقل الرئيسي"
            className="hidden md:flex items-center gap-7 h-full text-sm font-medium text-[#B7BDC6]"
          >
            {NAV_LINKS.map((link) => {
              const active = currentRoute === link.id;
              return (
                <button
                  key={link.id}
                  type="button"
                  onClick={() => handleNavClick(link.id)}
                  className={`h-full px-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'text-[#EAECEF] border-[#F0B90B]'
                      : 'border-transparent hover:text-[#FCD535]'
                  }`}
                >
                  {link.label}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Single primary action */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => handleNavClick(user ? 'profile' : 'auth')}
              className="px-4 py-2 text-xs font-bold rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {user ? 'الملف الشخصي' : 'دخول / اشتراك'}
            </button>
            <button
              type="button"
              onClick={() => setMobileOpen((v) => !v)}
              aria-label="فتح القائمة"
              className="md:hidden p-2 text-[#B7BDC6] hover:text-[#EAECEF] cursor-pointer"
            >
              {mobileOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {/* Mobile Drawer */}
        {mobileOpen && (
          <nav
            aria-label="قائمة الجوال"
            className="md:hidden bg-[#181A20] border-b border-[#2B3139] px-4 py-3 space-y-1"
          >
            {NAV_LINKS.map((link) => {
              const active = currentRoute === link.id;
              return (
                <button
                  key={link.id}
                  type="button"
                  onClick={() => handleNavClick(link.id)}
                  className={`w-full text-right px-3 py-2.5 rounded text-sm font-medium transition-colors cursor-pointer ${
                    active
                      ? 'bg-[#2B3139] text-[#FCD535]'
                      : 'text-[#B7BDC6] hover:bg-[#2B3139]/50'
                  }`}
                >
                  {link.label}
                </button>
              );
            })}
            <div className="pt-2 mt-2 border-t border-[#2B3139] space-y-1">
              {MOBILE_EXTRA_LINKS.map((link) => {
                const active = currentRoute === link.id;
                return (
                  <button
                    key={link.id}
                    type="button"
                    onClick={() => handleNavClick(link.id)}
                    className={`w-full text-right px-3 py-2 rounded text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#2B3139] text-[#FCD535]'
                        : 'text-[#929AA5] hover:bg-[#2B3139]/40 hover:text-[#EAECEF]'
                    }`}
                  >
                    {link.label}
                  </button>
                );
              })}
            </div>
          </nav>
        )}
      </header>

      {siteSettings.maintenanceMode && currentRoute !== 'admin' && (
        <div className="bg-[#F0B90B]/15 border-b border-[#F0B90B]/40 px-4 py-2 text-center text-xs text-[#FCD535]">
          المنصة في وضع الصيانة المؤقتة حالياً. قد تكون بعض الخدمات محدودة مؤقتاً.
        </div>
      )}

      <main className="flex-1">{children}</main>

      {/* Multi-Column Global Exchange Footer */}
      <footer className="border-t border-[#2B3139] bg-[#121417]">
        <div className="max-w-[1360px] mx-auto px-4 sm:px-6 py-12">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-10">
            <div className="lg:col-span-5 space-y-3">
              <div
                dir="ltr"
                className="font-[family-name:var(--font-display)] text-lg font-bold text-[#F0B90B] w-fit"
              >
                ZecPulse
              </div>
              <p className="text-xs text-[#848E9C] leading-relaxed max-w-sm">
                منصة تحليل ومراقبة مؤسسية لزوج ZEC/USDT عبر بيانات Binance الفورية والآجلة، مع
                تقييم وصفي موضوعي لإدارة المخاطر ونظام إيداع مباشر بـ USDT والجنيه المصري.
              </p>
              <p className="text-[11px] text-[#707A8A]">
                تنبيه المخاطر: البيانات المقدمة لأغراض التحليل والمراقبة فقط ولا تُعد نصيحة مالية.
              </p>
            </div>

            {FOOTER_COLUMNS.map((col) => (
              <div key={col.title} className="lg:col-span-2 space-y-3">
                <h3 className="text-xs font-semibold text-[#EAECEF]">{col.title}</h3>
                <ul className="space-y-2.5 text-xs text-[#929AA5]">
                  {col.links.map((link) => (
                    <li key={link.id}>
                      <button
                        type="button"
                        onClick={() => handleNavClick(link.id)}
                        className="hover:text-[#FCD535] transition-colors cursor-pointer"
                      >
                        {link.label}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          <div className="mt-10 pt-5 border-t border-[#2B3139] flex flex-wrap items-center justify-between gap-2 text-xs text-[#707A8A]">
            <span>© {new Date().getFullYear()} ZecPulse. جميع الحقوق محفوظة.</span>
            <span>تحليل كمي ومراقبة لحظية · ZEC/USDT</span>
          </div>
        </div>
      </footer>
    </div>
  );
};
