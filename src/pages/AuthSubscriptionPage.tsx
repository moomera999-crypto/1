import React, { useState } from 'react';
import { Check, CheckCircle2, Clock, Crown, LayoutDashboard, LogOut, Wallet } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { EMAIL_PATTERN, formatRemainingCountdown, LIMITS, type PlanId } from '../lib/validation';
import type { AppRoute } from './PublicLayout';

interface AuthSubscriptionPageProps {
  initialPlan?: PlanId;
  onNavigate: (route: AppRoute) => void;
}

function mapAuthErrorToArabic(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('auth/popup-closed-by-user')) {
    return 'تم إغلاق نافذة تسجيل الدخول قبل إتمام العملية.';
  }
  if (raw.includes('auth/popup-blocked')) {
    return 'قام المتصفح بحظر النافذة المنبثقة. يرجى السماح بها والمحاولة مجدداً.';
  }
  if (raw.includes('auth/operation-not-allowed')) {
    return 'تسجيل الدخول بالبريد وكلمة المرور غير مفعّل بعد في Firebase Console. استخدم Google الآن أو فعّل Email/Password من لوحة Firebase.';
  }
  if (raw.includes('auth/email-already-in-use')) {
    return 'هذا البريد الإلكتروني مسجّل بالفعل. بدّل إلى تبويب تسجيل الدخول.';
  }
  if (raw.includes('auth/invalid-credential') || raw.includes('auth/wrong-password') || raw.includes('auth/user-not-found')) {
    return 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
  }
  if (raw.includes('auth/weak-password')) {
    return 'كلمة المرور ضعيفة. يرجى استخدام 6 أحرف على الأقل.';
  }
  if (raw.includes('auth/too-many-requests')) {
    return 'تم إجراء محاولات كثيرة. يرجى الانتظار قليلاً ثم إعادة المحاولة.';
  }
  return 'تعذّر إتمام العملية حالياً. يرجى التحقق من البيانات والمحاولة مجدداً.';
}

const BENEFITS = [
  'أول 24 ساعة تجربة مجانية كاملة لجميع أدوات لوحة ZEC/USDT فور التسجيل.',
  'محرك السكالب السريع + رادار Spot & Futures + قائمة العوائق الحية.',
  'محفظة مدمجة تدعم الإيداع بـ USDT و فودافون كاش و InstaPay بسعر الدولار المباشر.',
  'حماية كاملة لبياناتك بقواعد أمان صارمة داخل Cloud Firestore.',
];

export const AuthSubscriptionPage: React.FC<AuthSubscriptionPageProps> = ({
  initialPlan,
  onNavigate,
}) => {
  const {
    user,
    profile,
    access,
    authReady,
    signInWithGoogle,
    signInWithEmail,
    signUpWithEmail,
    logout,
  } = useAuth();

  const [tab, setTab] = useState<'signup' | 'login'>(initialPlan ? 'signup' : 'login');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handleGoogleAuth = async () => {
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await signInWithGoogle();
      setNotice('تم تسجيل الدخول بنجاح وتفعيل صلاحية حسابك.');
    } catch (err) {
      setError(mapAuthErrorToArabic(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    const cleanEmail = email.trim();
    if (!EMAIL_PATTERN.test(cleanEmail) || cleanEmail.length > LIMITS.EMAIL_MAX) {
      setError('يرجى إدخال بريد إلكتروني صحيح.');
      return;
    }
    if (password.length < 6) {
      setError('كلمة المرور يجب أن تكون 6 أحرف على الأقل.');
      return;
    }
    if (tab === 'signup' && displayName.trim().length < LIMITS.DISPLAY_NAME_MIN) {
      setError('يرجى إدخال الاسم الظاهر.');
      return;
    }

    setSubmitting(true);
    try {
      if (tab === 'signup') {
        await signUpWithEmail({
          email: cleanEmail,
          password,
          displayName: displayName.trim(),
          planId: initialPlan ?? 'FREE',
          billingCycle: 'MONTHLY',
        });
        setNotice('تم إنشاء الحساب وتفعيل فترة الـ 24 ساعة المجانية بنجاح.');
      } else {
        await signInWithEmail(cleanEmail, password);
        setNotice('تم تسجيل الدخول بنجاح.');
      }
      setPassword('');
    } catch (err) {
      setError(mapAuthErrorToArabic(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (!authReady) {
    return (
      <div className="max-w-[1040px] mx-auto px-4 py-24 text-center text-sm text-[#929AA5]">
        جارٍ التحقق من حالة الحساب...
      </div>
    );
  }

  if (user) {
    return (
      <div className="max-w-[780px] mx-auto px-4 sm:px-6 py-16 space-y-6">
        <div className="bg-[#181A20] border border-[#2B3139] rounded-md p-7 sm:p-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#2B3139] pb-5">
            <div className="space-y-1">
              <div className="text-xs text-[#0ECB81] font-medium">جلسة نشطة</div>
              <h1 className="text-2xl font-bold text-[#EAECEF]">
                مرحباً، {profile?.displayName || user.displayName || 'متداول'}
              </h1>
              <div dir="ltr" className="text-xs font-mono text-[#929AA5] text-right">
                {user.email}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void logout()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded border border-[#2B3139] hover:border-[#F6465D]/60 text-xs text-[#929AA5] hover:text-[#F6465D] cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              تسجيل الخروج
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="bg-[#0B0E11] border border-[#2B3139] rounded p-4 space-y-1">
              <div className="text-xs text-[#848E9C]">رصيد المحفظة</div>
              <div dir="ltr" className="font-mono tabular-nums text-2xl font-bold text-[#0ECB81] text-right">
                ${(profile?.walletBalanceUsd ?? 0).toFixed(2)}
              </div>
            </div>
            <div className="bg-[#0B0E11] border border-[#2B3139] rounded p-4 space-y-1">
              <div className="text-xs text-[#848E9C] flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-[#F0B90B]" />
                <span>الوقت المتبقي</span>
              </div>
              <div dir="ltr" className="font-mono tabular-nums text-2xl font-bold text-[#FCD535] text-right">
                {access.mode === 'ADMIN'
                  ? 'UNLIMITED'
                  : access.mode === 'EXPIRED'
                    ? 'EXPIRED'
                    : formatRemainingCountdown(access.remainingMs)}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
            <button
              type="button"
              onClick={() => onNavigate('dashboard')}
              className="inline-flex flex-col items-center gap-1.5 p-3.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-xs font-bold cursor-pointer"
            >
              <LayoutDashboard className="w-4 h-4" />
              لوحة التداول
            </button>
            <button
              type="button"
              onClick={() => onNavigate('profile')}
              className="inline-flex flex-col items-center gap-1.5 p-3.5 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-xs font-semibold cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4 text-[#0ECB81]" />
              الملف الشخصي
            </button>
            <button
              type="button"
              onClick={() => onNavigate('deposit')}
              className="inline-flex flex-col items-center gap-1.5 p-3.5 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-xs font-semibold cursor-pointer"
            >
              <Wallet className="w-4 h-4 text-[#FCD535]" />
              إيداع رصيد
            </button>
            <button
              type="button"
              onClick={() => onNavigate('vip')}
              className="inline-flex flex-col items-center gap-1.5 p-3.5 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-xs font-semibold cursor-pointer"
            >
              <Crown className="w-4 h-4 text-[#F0B90B]" />
              باقات VIP
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-[1080px] mx-auto px-4 sm:px-6 py-12 sm:py-16">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
        {/* Login / Register Terminal Card */}
        <div className="lg:col-span-6 bg-[#181A20] border border-[#2B3139] rounded-md p-6 sm:p-8 space-y-6">
          <div className="space-y-1.5">
            <h1 className="text-2xl font-bold text-[#EAECEF]">
              {tab === 'login' ? 'تسجيل الدخول إلى ZecPulse' : 'إنشاء حساب جديد'}
            </h1>
            <p className="text-xs text-[#929AA5]">
              {tab === 'login'
                ? 'ادخل إلى محفظتك ولوحة التداول الحية.'
                : 'احصل على 24 ساعة تجربة مجانية كاملة تلقائياً فور التسجيل.'}
            </p>
          </div>

          <div className="grid grid-cols-2 p-1 bg-[#0B0E11] border border-[#2B3139] rounded">
            <button
              type="button"
              onClick={() => {
                setTab('login');
                setError(null);
              }}
              className={`py-2 text-xs font-semibold rounded transition-colors cursor-pointer ${
                tab === 'login' ? 'bg-[#2B3139] text-[#EAECEF]' : 'text-[#929AA5] hover:text-[#EAECEF]'
              }`}
            >
              تسجيل الدخول
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('signup');
                setError(null);
              }}
              className={`py-2 text-xs font-semibold rounded transition-colors cursor-pointer ${
                tab === 'signup' ? 'bg-[#2B3139] text-[#EAECEF]' : 'text-[#929AA5] hover:text-[#EAECEF]'
              }`}
            >
              إنشاء حساب (24h مجاني)
            </button>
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

          <button
            type="button"
            onClick={handleGoogleAuth}
            disabled={submitting}
            className="w-full py-2.5 px-4 rounded bg-[#EAECEF] hover:bg-white text-[#181A20] text-sm font-bold transition-colors cursor-pointer disabled:opacity-60"
          >
            المتابعة باستخدام Google
          </button>

          <div className="relative flex items-center">
            <div className="flex-grow border-t border-[#2B3139]" />
            <span className="px-3 text-[11px] text-[#707A8A]">أو بالبريد الإلكتروني</span>
            <div className="flex-grow border-t border-[#2B3139]" />
          </div>

          <form onSubmit={handleEmailSubmit} className="space-y-4" noValidate>
            {tab === 'signup' && (
              <div className="space-y-1.5">
                <label htmlFor="auth-name" className="block text-xs font-medium text-[#B7BDC6]">
                  الاسم الكامل
                </label>
                <input
                  id="auth-name"
                  type="text"
                  required
                  maxLength={LIMITS.DISPLAY_NAME_MAX}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="مثال: كريم علي"
                  className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF] placeholder:text-[#474D57]"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="auth-email" className="block text-xs font-medium text-[#B7BDC6]">
                البريد الإلكتروني
              </label>
              <input
                id="auth-email"
                type="email"
                required
                dir="ltr"
                maxLength={LIMITS.EMAIL_MAX}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF] placeholder:text-[#474D57] text-left"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="auth-password" className="block text-xs font-medium text-[#B7BDC6]">
                كلمة المرور
              </label>
              <input
                id="auth-password"
                type="password"
                required
                dir="ltr"
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF] placeholder:text-[#474D57] text-left"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 px-4 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold transition-colors cursor-pointer disabled:opacity-60"
            >
              {submitting
                ? 'جارٍ المعالجة...'
                : tab === 'signup'
                  ? 'إنشاء الحساب وتفعيل الـ 24 ساعة'
                  : 'تسجيل الدخول'}
            </button>
          </form>

          <p className="text-[11px] text-[#707A8A] leading-relaxed">
            بالمتابعة فإنك توافق على{' '}
            <button
              type="button"
              onClick={() => onNavigate('privacy')}
              className="text-[#B7BDC6] underline hover:text-[#FCD535] cursor-pointer"
            >
              سياسة الخصوصية
            </button>
            .
          </p>
        </div>

        {/* Right Institutional Onboarding Column */}
        <aside className="lg:col-span-6 bg-[#121417] border border-[#2B3139] rounded-md p-6 sm:p-8 flex flex-col justify-between gap-8">
          <div className="space-y-5">
            <div className="text-xs font-mono text-[#F0B90B]">ZecPulse Account</div>
            <h2 className="text-2xl sm:text-3xl font-bold text-[#EAECEF] leading-snug [text-wrap:balance]">
              حساب واحد للوصول الكامل إلى أدوات التحليل والمحفظة
            </h2>
            <ul className="space-y-3.5 text-sm text-[#B7BDC6] leading-relaxed">
              {BENEFITS.map((item) => (
                <li key={item} className="flex items-start gap-2.5">
                  <Check className="w-4 h-4 text-[#0ECB81] shrink-0 mt-1" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="border-t border-[#2B3139] pt-5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <span className="text-[#848E9C]">هل تريد الاطلاع على الباقات أولاً؟</span>
            <button
              type="button"
              onClick={() => onNavigate('vip')}
              className="font-semibold text-[#F0B90B] hover:text-[#FCD535] cursor-pointer"
            >
              مقارنة باقات VIP ←
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
};
