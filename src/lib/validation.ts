// Verbatim synchronized constraints from firebase-blueprint.json
export const ID_PATTERN = /^[a-zA-Z0-9_\-]+$/;
export const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const LIMITS = {
  UID_MAX: 128,
  EMAIL_MIN: 3,
  EMAIL_MAX: 200,
  DISPLAY_NAME_MIN: 1,
  DISPLAY_NAME_MAX: 100,
  PHOTO_URL_MAX: 500,
  TELEGRAM_HANDLE_MAX: 64,
  CONTACT_NAME_MIN: 2,
  CONTACT_NAME_MAX: 100,
  CONTACT_SUBJECT_MIN: 3,
  CONTACT_SUBJECT_MAX: 140,
  CONTACT_MESSAGE_MIN: 10,
  CONTACT_MESSAGE_MAX: 2000,
  DEPOSIT_MIN_USD: 1,
  DEPOSIT_MAX_USD: 100000,
  DEPOSIT_REF_MIN: 4,
  DEPOSIT_REF_MAX: 160,
  DEPOSIT_NOTES_MAX: 500,
  ADMIN_NOTE_MAX: 400,
} as const;

export const TRIAL_DURATION_MS = 24 * 60 * 60 * 1000;
export const ADMIN_EMAIL = 'moomera999@gmail.com';

export type PlanId =
  | 'FREE'
  | 'FAST_SCALP'
  | 'PRO_INSTITUTIONAL'
  | 'VIP_SILVER'
  | 'VIP_GOLD'
  | 'VIP_PLATINUM';
export type VipPlanId = 'VIP_SILVER' | 'VIP_GOLD' | 'VIP_PLATINUM';
export type BillingCycle = 'MONTHLY' | 'ANNUAL';
export type SubscriptionStatus =
  | 'FREE_ACTIVE'
  | 'TRIAL_ACTIVE'
  | 'PENDING_ACTIVATION'
  | 'VIP_ACTIVE'
  | 'EXPIRED';

export type DepositMethod =
  | 'USDT_TRC20'
  | 'USDT_BEP20'
  | 'VODAFONE_CASH'
  | 'INSTAPAY'
  | 'BANK_TRANSFER';

export const DEPOSIT_METHOD_LABELS: Record<DepositMethod, { ar: string; en: string }> = {
  USDT_TRC20: { ar: 'USDT شبكة TRC20', en: 'USDT (TRC20)' },
  USDT_BEP20: { ar: 'USDT شبكة BEP20', en: 'USDT (BEP20)' },
  VODAFONE_CASH: { ar: 'فودافون كاش', en: 'Vodafone Cash' },
  INSTAPAY: { ar: 'إنستاباي InstaPay', en: 'InstaPay' },
  BANK_TRANSFER: { ar: 'تحويل بنكي', en: 'Bank Transfer' },
};

export interface PlanDefinition {
  id: PlanId;
  nameAr: string;
  nameEn: string;
  monthlyPriceUsd: number;
  annualPriceUsd: number;
  summaryAr: string;
  featuresAr: string[];
  recommended?: boolean;
}

export interface VipPlanDefinition {
  id: VipPlanId;
  nameAr: string;
  nameEn: string;
  defaultMonthlyUsd: number;
  summaryAr: string;
  featuresAr: string[];
  recommended?: boolean;
}

export interface SiteSettingsDoc {
  trialHours: number;
  usdtTrc20Address: string;
  usdtBep20Address: string;
  vodafoneCashNumber: string;
  instaPayHandle: string;
  bankInstructions: string;
  announcementAr: string;
  maintenanceMode: boolean;
  vipSilverMonthlyUsd: number;
  vipGoldMonthlyUsd: number;
  vipPlatinumMonthlyUsd: number;
}

export const DEFAULT_SITE_SETTINGS: SiteSettingsDoc = {
  trialHours: 24,
  usdtTrc20Address: 'يُضبط من لوحة الأدمن (USDT TRC20)',
  usdtBep20Address: 'يُضبط من لوحة الأدمن (USDT BEP20)',
  vodafoneCashNumber: 'يُضبط من لوحة الأدمن',
  instaPayHandle: 'يُضبط من لوحة الأدمن',
  bankInstructions: 'يمكنك إضافة تفاصيل التحويل البنكي من لوحة تحكم الأدمن.',
  announcementAr: 'كل عضو جديد يحصل على أول 24 ساعة تجربة مجانية كاملة قبل الحاجة لاشتراك VIP.',
  maintenanceMode: false,
  vipSilverMonthlyUsd: 29,
  vipGoldMonthlyUsd: 59,
  vipPlatinumMonthlyUsd: 99,
};

export const VIP_PLANS: VipPlanDefinition[] = [
  {
    id: 'VIP_SILVER',
    nameAr: 'VIP الفضية',
    nameEn: 'VIP Silver',
    defaultMonthlyUsd: 29,
    summaryAr: 'وصول كامل للوحة التداول السريع بعد انتهاء الـ 24 ساعة المجانية.',
    featuresAr: [
      'دخول غير محدود للوحة ZecPulse الحية',
      'لوحة السكالب السريع + سلايدر السكور والمخاطرة',
      'فحص يدوي فوري (Force Scan) وقائمة العوائق',
      'تصدير تقارير الأداء والتنبيهات إلى CSV',
    ],
  },
  {
    id: 'VIP_GOLD',
    nameAr: 'VIP الذهبية',
    nameEn: 'VIP Gold',
    defaultMonthlyUsd: 59,
    recommended: true,
    summaryAr: 'الأكثر اختياراً لمتداولي السكالب والصفقات المتوسطة عبر Spot & Futures.',
    featuresAr: [
      'كل مزايا باقة VIP الفضية',
      'رادار التقاطع الكامل Spot vs Futures و OI',
      'تنبيهات Telegram التلقائية وإشعارات تغير السلوك',
      'أولوية في مراجعة طلبات الإيداع والدعم الفني',
    ],
  },
  {
    id: 'VIP_PLATINUM',
    nameAr: 'VIP البلاتينية',
    nameEn: 'VIP Platinum',
    defaultMonthlyUsd: 99,
    summaryAr: 'للمحترفين الذين يريدون كامل القدرات التحليلية ومختبر Shadow Quality.',
    featuresAr: [
      'كل مزايا باقة VIP الذهبية',
      'الوصول الكامل لمقارنات Shadow Quality التفصيلية',
      'إعداد Webhook مخصص لربط البوتات الخارجية',
      'دعم مباشر ومراجعة مخصصة لإعدادات المخاطرة',
    ],
  },
];

export const SUBSCRIPTION_PLANS: PlanDefinition[] = [
  {
    id: 'FREE',
    nameAr: 'تجربة مجانية 24 ساعة',
    nameEn: '24h Free Trial',
    monthlyPriceUsd: 0,
    annualPriceUsd: 0,
    summaryAr: 'جرّب المنصة كاملة لمدة 24 ساعة مجاناً فور التسجيل.',
    featuresAr: [
      'وصول كامل للوحة ZEC/USDT لمدة 24 ساعة',
      'مصفوفة المؤشرات 15m و 1H و 4H و 1D',
      'ملخص جودة الملاحظات الخفية (Shadow Quality)',
      'الترقية إلى VIP في أي وقت من رصيد المحفظة',
    ],
  },
  {
    id: 'VIP_SILVER',
    nameAr: 'VIP الفضية',
    nameEn: 'VIP Silver',
    monthlyPriceUsd: 29,
    annualPriceUsd: 24,
    recommended: true,
    summaryAr: 'مصممة لاقتناص الفرص القصيرة مع فلاتر مرنة وتنبيهات فورية.',
    featuresAr: [
      'تحكم كامل في سلايدر السكور (60–85) والمخاطرة',
      'فحص يدوي فوري (Force Scan) مع قائمة العوائق الحية',
      'تتبع المسافة إلى مناطق الدخول FUTURES و SPOT',
      'تصدير تقارير التداول والتنبيهات إلى CSV',
    ],
  },
  {
    id: 'VIP_GOLD',
    nameAr: 'VIP الذهبية',
    nameEn: 'VIP Gold',
    monthlyPriceUsd: 59,
    annualPriceUsd: 49,
    summaryAr: 'للتحليل العميق عبر الأسواق الفورية والعقود الآجلة وتنبيهات Telegram.',
    featuresAr: [
      'الوضع الصارم (88+) مع توافق BTC والسيولة',
      'رادار التقاطع الكامل Spot vs Futures و Open Interest',
      'دعم ربط بوت التليجرام و Webhook المخصص',
      'أولوية في الدعم الفني والتحديثات التحليلية',
    ],
  },
];

export function computeVipPriceUsd(
  planId: VipPlanId,
  durationDays: 30 | 90 | 365,
  settings: SiteSettingsDoc
): number {
  const baseMonthly =
    planId === 'VIP_SILVER'
      ? settings.vipSilverMonthlyUsd
      : planId === 'VIP_GOLD'
        ? settings.vipGoldMonthlyUsd
        : settings.vipPlatinumMonthlyUsd;
  if (durationDays === 30) return Math.round(baseMonthly);
  if (durationDays === 90) return Math.round(baseMonthly * 3 * 0.9); // 10% off
  return Math.round(baseMonthly * 12 * 0.8); // 20% off
}

export function validateContactForm(input: {
  name: string;
  email: string;
  subject: string;
  message: string;
}): { valid: boolean; errorAr: string | null } {
  const name = input.name.trim();
  const email = input.email.trim();
  const subject = input.subject.trim();
  const message = input.message.trim();

  if (name.length < LIMITS.CONTACT_NAME_MIN || name.length > LIMITS.CONTACT_NAME_MAX) {
    return {
      valid: false,
      errorAr: `الاسم يجب أن يكون بين ${LIMITS.CONTACT_NAME_MIN} و ${LIMITS.CONTACT_NAME_MAX} حرفاً.`,
    };
  }
  if (email.length < LIMITS.EMAIL_MIN || email.length > LIMITS.EMAIL_MAX || !EMAIL_PATTERN.test(email)) {
    return { valid: false, errorAr: 'يرجى إدخال بريد إلكتروني صحيح.' };
  }
  if (subject.length < LIMITS.CONTACT_SUBJECT_MIN || subject.length > LIMITS.CONTACT_SUBJECT_MAX) {
    return {
      valid: false,
      errorAr: `عنوان الرسالة يجب أن يكون بين ${LIMITS.CONTACT_SUBJECT_MIN} و ${LIMITS.CONTACT_SUBJECT_MAX} حرفاً.`,
    };
  }
  if (message.length < LIMITS.CONTACT_MESSAGE_MIN || message.length > LIMITS.CONTACT_MESSAGE_MAX) {
    return {
      valid: false,
      errorAr: `نص الرسالة يجب أن يكون بين ${LIMITS.CONTACT_MESSAGE_MIN} و ${LIMITS.CONTACT_MESSAGE_MAX} حرفاً.`,
    };
  }
  return { valid: true, errorAr: null };
}

export function validateDepositForm(input: {
  amountUsd: number;
  reference: string;
  notes?: string;
}): { valid: boolean; errorAr: string | null } {
  if (
    !Number.isFinite(input.amountUsd) ||
    input.amountUsd < LIMITS.DEPOSIT_MIN_USD ||
    input.amountUsd > LIMITS.DEPOSIT_MAX_USD
  ) {
    return {
      valid: false,
      errorAr: `مبلغ الإيداع يجب أن يكون بين $${LIMITS.DEPOSIT_MIN_USD} و $${LIMITS.DEPOSIT_MAX_USD}.`,
    };
  }
  const ref = input.reference.trim();
  if (ref.length < LIMITS.DEPOSIT_REF_MIN || ref.length > LIMITS.DEPOSIT_REF_MAX) {
    return {
      valid: false,
      errorAr: `يرجى إدخال رقم العملية / المحفظة المرسلة (${LIMITS.DEPOSIT_REF_MIN}–${LIMITS.DEPOSIT_REF_MAX} حرفاً).`,
    };
  }
  if ((input.notes ?? '').length > LIMITS.DEPOSIT_NOTES_MAX) {
    return {
      valid: false,
      errorAr: `الملاحظات يجب ألا تتجاوز ${LIMITS.DEPOSIT_NOTES_MAX} حرفاً.`,
    };
  }
  return { valid: true, errorAr: null };
}

export function deriveSubscriptionStatus(planId: PlanId): SubscriptionStatus {
  if (planId === 'FREE') return 'TRIAL_ACTIVE';
  return 'PENDING_ACTIVATION';
}

export function sanitizeDisplayName(raw: string | null | undefined, email: string): string {
  const trimmed = (raw ?? '').trim().slice(0, LIMITS.DISPLAY_NAME_MAX);
  if (trimmed.length >= LIMITS.DISPLAY_NAME_MIN) return trimmed;
  const fromEmail = email.split('@')[0]?.trim().slice(0, LIMITS.DISPLAY_NAME_MAX) || 'Trader';
  return fromEmail;
}

export function formatRemainingCountdown(ms: number): string {
  if (ms <= 0) return '00:00:00';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return days > 0 ? `${days}d ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}
