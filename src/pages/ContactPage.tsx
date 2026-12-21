import React, { useState } from 'react';
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { CheckCircle2, Clock, Mail, MessageSquare, Send, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { LIMITS, validateContactForm } from '../lib/validation';
import type { AppRoute } from './PublicLayout';

interface ContactPageProps {
  onNavigate: (route: AppRoute) => void;
}

export const ContactPage: React.FC<ContactPageProps> = ({ onNavigate }) => {
  const { user, profile } = useAuth();
  const [name, setName] = useState(profile?.displayName || user?.displayName || '');
  const [email, setEmail] = useState(user?.email || '');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const validation = validateContactForm({ name, email, subject, message });
    if (!validation.valid) {
      setError(validation.errorAr);
      return;
    }

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        email: email.trim(),
        subject: subject.trim(),
        message: message.trim(),
        status: 'NEW',
        createdAt: serverTimestamp(),
      };
      if (user?.uid) payload.uid = user.uid;

      const docRef = await addDoc(collection(db, 'contactMessages'), payload);
      setSubmittedId(docRef.id);
      setSubject('');
      setMessage('');
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, 'contactMessages');
      } catch {
        setError('تعذّر إرسال الرسالة حالياً. يرجى المحاولة مرة أخرى بعد قليل.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-[1280px] mx-auto px-4 sm:px-6 py-10 sm:py-12 space-y-8">
      <header className="space-y-1.5 border-b border-[#2B3139] pb-6">
        <p className="text-xs text-[#F0B90B]">مركز المساعدة · ZecPulse Support</p>
        <h1 className="text-2xl sm:text-3xl font-bold text-[#EAECEF]">تواصل معنا وافتح تذكرة دعم</h1>
        <p className="text-sm text-[#929AA5]">
          فريقنا يراجع طلبات الإيداع، اشتراكات VIP، واستفسارات ربط بوت التليجرام يومياً.
        </p>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Support Channels Rail */}
        <aside className="lg:col-span-4 bg-[#181A20] border border-[#2B3139] rounded-md divide-y divide-[#2B3139]">
          <div className="p-5 flex items-start gap-3">
            <Mail className="w-4 h-4 text-[#F0B90B] mt-1 shrink-0" />
            <div className="space-y-1">
              <div className="text-sm font-semibold text-[#EAECEF]">الدعم الفني والباقات</div>
              <p className="text-xs text-[#929AA5] leading-relaxed">
                للاستفسارات حول اشتراكات VIP، مراجعة الإيداعات، أو طلبات تعديل البيانات.
              </p>
            </div>
          </div>
          <div className="p-5 flex items-start gap-3">
            <MessageSquare className="w-4 h-4 text-[#0ECB81] mt-1 shrink-0" />
            <div className="space-y-1">
              <div className="text-sm font-semibold text-[#EAECEF]">ربط Telegram و Webhook</div>
              <p className="text-xs text-[#929AA5] leading-relaxed">
                للحصول على إعدادات الربط التلقائي، راجع أيضاً قسم Bot Integration داخل لوحة التداول.
              </p>
            </div>
          </div>
          <div className="p-5 flex items-start gap-3">
            <Clock className="w-4 h-4 text-[#FCD535] mt-1 shrink-0" />
            <div className="space-y-1">
              <div className="text-sm font-semibold text-[#EAECEF]">متوسط سرعة الرد</div>
              <p className="text-xs text-[#929AA5]">خلال 1 إلى 6 ساعات عمل يومياً.</p>
            </div>
          </div>
          <div className="p-5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-[#929AA5]">
              <ShieldCheck className="w-4 h-4 text-[#0ECB81]" />
              <span>رسائلك محمية وخاصة</span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('privacy')}
              className="text-xs text-[#F0B90B] hover:text-[#FCD535] cursor-pointer"
            >
              الخصوصية ←
            </button>
          </div>
        </aside>

        {/* Ticket Submission Panel */}
        <div className="lg:col-span-8 bg-[#181A20] border border-[#2B3139] rounded-md p-6 sm:p-8">
          {submittedId ? (
            <div className="py-10 text-center space-y-4">
              <CheckCircle2 className="w-11 h-11 text-[#0ECB81] mx-auto" />
              <h2 className="text-xl font-bold text-[#EAECEF]">تم استلام تذكرتك بنجاح</h2>
              <p className="text-sm text-[#929AA5] max-w-md mx-auto leading-relaxed">
                تم حفظ رسالتك بأمان وسيتم الرد عليك عبر البريد الإلكتروني المدخل في أقرب وقت.
              </p>
              <div dir="ltr" className="text-xs font-mono text-[#707A8A]">
                Ticket ID: {submittedId}
              </div>
              <div className="pt-2 flex justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setSubmittedId(null)}
                  className="px-4 py-2 rounded bg-[#2B3139] hover:bg-[#363C45] text-[#EAECEF] text-xs font-semibold cursor-pointer"
                >
                  إرسال رسالة جديدة
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('index')}
                  className="px-4 py-2 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-xs font-bold cursor-pointer"
                >
                  العودة للرئيسية
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-5" noValidate>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="contact-name" className="block text-xs font-medium text-[#B7BDC6]">
                    الاسم الكامل
                  </label>
                  <input
                    id="contact-name"
                    type="text"
                    required
                    maxLength={LIMITS.CONTACT_NAME_MAX}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="مثال: أحمد محمد"
                    className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF] placeholder:text-[#474D57]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="contact-email" className="block text-xs font-medium text-[#B7BDC6]">
                    البريد الإلكتروني
                  </label>
                  <input
                    id="contact-email"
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
              </div>

              <div className="space-y-1.5">
                <label htmlFor="contact-subject" className="block text-xs font-medium text-[#B7BDC6]">
                  موضوع التذكرة
                </label>
                <input
                  id="contact-subject"
                  type="text"
                  required
                  maxLength={LIMITS.CONTACT_SUBJECT_MAX}
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="مثال: استفسار حول إيداع فودافون كاش أو باقة VIP"
                  className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF] placeholder:text-[#474D57]"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="contact-message" className="block text-xs font-medium text-[#B7BDC6]">
                    تفاصيل الرسالة
                  </label>
                  <span dir="ltr" className="text-[11px] font-mono text-[#707A8A]">
                    {message.length}/{LIMITS.CONTACT_MESSAGE_MAX}
                  </span>
                </div>
                <textarea
                  id="contact-message"
                  rows={5}
                  required
                  maxLength={LIMITS.CONTACT_MESSAGE_MAX}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder="اكتب تفاصيل سؤالك أو رقم العملية هنا..."
                  className="w-full px-3.5 py-2.5 rounded bg-[#0B0E11] border border-[#2B3139] focus:border-[#F0B90B] focus:outline-none text-sm text-[#EAECEF] placeholder:text-[#474D57] resize-y"
                />
              </div>

              {error && (
                <div className="px-3.5 py-2.5 rounded bg-[#F6465D]/10 border border-[#F6465D]/35 text-xs text-[#FECDD3]">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center justify-center gap-2 px-7 py-2.5 rounded bg-[#F0B90B] hover:bg-[#FCD535] text-[#181A20] text-sm font-bold transition-colors cursor-pointer disabled:opacity-60"
              >
                <Send className="w-4 h-4" />
                <span>{submitting ? 'جارٍ الإرسال...' : 'إرسال التذكرة'}</span>
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
