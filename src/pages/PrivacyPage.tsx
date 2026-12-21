import React from 'react';
import type { AppRoute } from './PublicLayout';

interface PrivacyPageProps {
  onNavigate: (route: AppRoute) => void;
}

const SECTIONS = [
  {
    id: 'sec-01',
    num: '01',
    title: 'البيانات التي نجمعها',
    paragraphs: [
      'عند إنشاء حساب أو تسجيل الدخول عبر Google أو البريد الإلكتروني، نحتفظ بالمعلومات الأساسية اللازمة لإدارة حسابك داخل Firebase Authentication و Cloud Firestore: المعرّف الفريد (UID)، البريد الإلكتروني، الاسم الظاهر، والصورة الشخصية إن وجدت.',
      'عند تسجيل طلب إيداع أو اختيار باقة VIP أو حفظ تفضيلات التداول، يتم حفظ البيانات المرتبطة بها فقط لتقديم الخدمة ومطابقة العمليات المالية.',
    ],
  },
  {
    id: 'sec-02',
    num: '02',
    title: 'كيفية استخدام البيانات',
    paragraphs: [
      'تُستخدم البيانات حصرياً للمصادقة الآمنة، إدارة المحفظة وفترة التجربة المجانية (24 ساعة)، تفعيل باقات VIP، والرد على تذاكر الدعم الفني.',
      'لا نبيع بيانات المستخدمين الشخصية ولا نشاركها مع أي جهات إعلانية أو أطراف ثالثة خارج البنية السحابية اللازمة لتشغيل Firebase.',
    ],
  },
  {
    id: 'sec-03',
    num: '03',
    title: 'الأمان وعزل الحسابات',
    paragraphs: [
      'تُطبّق قواعد أمان صارمة في Firestore Rules تضمن أن كل مستخدم يقرأ بياناته الخاصة فقط، وتمنع تعديل الرصيد أو مدة التجربة المجانية أو حالة VIP إلا من خلال حساب الإدارة الموثّق.',
      'رسائل صفحة "تواصل معنا" محمية كسجلات كتابة فقط (Write-only) ولا يمكن لأي زائر استعراض رسائل الآخرين.',
    ],
  },
  {
    id: 'sec-04',
    num: '04',
    title: 'الجلسات والتخزين المؤقت',
    paragraphs: [
      'تعتمد الواجهة على جلسات المصادقة الأساسية وتخزين المتصفح المحدود لتسريع الاستخدام اليومي. لا نستخدم ملفات تتبع إعلانية عبر المواقع.',
    ],
  },
  {
    id: 'sec-05',
    num: '05',
    title: 'حقوق المستخدم وحذف الحساب',
    paragraphs: [
      'يحق لك في أي وقت طلب مراجعة بياناتك أو تصحيحها أو حذف حسابك عبر إرسال تذكرة من صفحة "تواصل معنا" باستخدام نفس البريد الإلكتروني المسجّل.',
    ],
  },
  {
    id: 'sec-06',
    num: '06',
    title: 'تحديثات السياسة',
    paragraphs: [
      'قد نقوم بتحديث هذه السياسة مستقبلاً لتعكس التحسينات الفنية أو المتطلبات التنظيمية، مع تحديث التاريخ الظاهر أعلى الصفحة.',
    ],
  },
];

export const PrivacyPage: React.FC<PrivacyPageProps> = ({ onNavigate }) => {
  return (
    <div className="max-w-[1280px] mx-auto px-4 sm:px-6 py-10 sm:py-12">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Sticky Table of Contents Rail */}
        <aside className="lg:col-span-3 bg-[#181A20] border border-[#2B3139] rounded-md p-4 space-y-3 lg:sticky lg:top-20">
          <div className="text-xs font-semibold text-[#EAECEF] px-2">محتويات السياسة</div>
          <nav aria-label="فهرس سياسة الخصوصية" className="space-y-1">
            {SECTIONS.map((sec) => (
              <a
                key={sec.id}
                href={`#${sec.id}`}
                className="flex items-center gap-2 px-2 py-1.5 rounded text-xs text-[#929AA5] hover:bg-[#2B3139]/60 hover:text-[#FCD535] transition-colors"
              >
                <span dir="ltr" className="font-mono text-[#F0B90B]">
                  {sec.num}
                </span>
                <span className="truncate">{sec.title}</span>
              </a>
            ))}
          </nav>
        </aside>

        {/* Main Legal Document */}
        <article className="lg:col-span-9 bg-[#181A20] border border-[#2B3139] rounded-md p-6 sm:p-10 space-y-8">
          <header className="space-y-2 border-b border-[#2B3139] pb-6">
            <p className="text-xs text-[#F0B90B]">المركز القانوني · آخر تحديث: ديسمبر 2026</p>
            <h1 className="text-2xl sm:text-3xl font-bold text-[#EAECEF]">سياسة الخصوصية وحماية البيانات</h1>
            <p className="text-sm text-[#929AA5] leading-relaxed">
              توضح هذه الوثيقة كيفية جمع وحماية واستخدام بياناتك الشخصية في منصة ZecPulse.
            </p>
          </header>

          <div className="divide-y divide-[#2B3139]">
            {SECTIONS.map((sec) => (
              <section key={sec.id} id={sec.id} className="py-6 first:pt-0 space-y-2.5 scroll-mt-24">
                <h2 className="text-base sm:text-lg font-semibold text-[#EAECEF]">
                  <span dir="ltr" className="font-mono text-sm text-[#F0B90B] ml-2">
                    {sec.num}.
                  </span>
                  {sec.title}
                </h2>
                {sec.paragraphs.map((p, idx) => (
                  <p key={idx} className="text-sm text-[#929AA5] leading-relaxed">
                    {p}
                  </p>
                ))}
              </section>
            ))}
          </div>

          <div className="bg-[#121417] border border-[#2B3139] rounded p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-[#EAECEF]">هل لديك استفسار حول بياناتك؟</h3>
              <p className="text-xs text-[#929AA5]">أرسل طلبك مباشرة عبر مركز الدعم الفني.</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('contact')}
              className="px-4 py-2 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-xs font-bold whitespace-nowrap shrink-0 cursor-pointer"
            >
              تواصل معنا
            </button>
          </div>
        </article>
      </div>
    </div>
  );
};
