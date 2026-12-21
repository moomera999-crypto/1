import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Timestamp,
} from 'firebase/firestore';
import {
  CheckCircle2,
  Crown,
  Inbox,
  LogOut,
  RefreshCw,
  Save,
  Settings,
  ShieldCheck,
  Users,
  Wallet,
  XCircle,
} from 'lucide-react';
import { useAuth, type UserProfileDoc } from '../context/AuthContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  ADMIN_EMAIL,
  DEFAULT_SITE_SETTINGS,
  DEPOSIT_METHOD_LABELS,
  formatRemainingCountdown,
  VIP_PLANS,
  type DepositMethod,
  type SiteSettingsDoc,
  type VipPlanId,
} from '../lib/validation';
import type { AppRoute } from './PublicLayout';

type AdminTab = 'overview' | 'deposits' | 'vip' | 'users' | 'messages' | 'settings';

interface AdminDepositDoc {
  id: string;
  uid: string;
  email: string;
  userName: string;
  amountUsd: number;
  method: DepositMethod;
  reference: string;
  notes?: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  adminNote?: string;
  createdAt?: Timestamp;
}

interface AdminVipReqDoc {
  id: string;
  uid: string;
  email: string;
  userName: string;
  planId: VipPlanId;
  durationDays: number;
  priceUsd: number;
  paymentSource: 'WALLET_BALANCE' | 'DIRECT_DEPOSIT';
  reference?: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  adminNote?: string;
  createdAt?: Timestamp;
}

interface AdminContactDoc {
  id: string;
  name: string;
  email: string;
  subject: string;
  message: string;
  status: 'NEW' | 'READ' | 'RESOLVED';
  createdAt?: Timestamp;
}

interface ServerAdminStatus {
  envConfigured: boolean;
  claimed: boolean;
  authenticated: boolean;
  username: string | null;
}

interface AdminPageProps {
  onNavigate: (route: AppRoute) => void;
}

export const AdminPage: React.FC<AdminPageProps> = ({ onNavigate }) => {
  const {
    user,
    access,
    siteSettings,
    nowMs,
    signInWithGoogle,
    refreshSiteSettings,
    refreshAccountDocs,
  } = useAuth();

  // Server-side username/password session held strictly in React state (never localStorage)
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [serverStatus, setServerStatus] = useState<ServerAdminStatus | null>(null);
  const [loginUser, setLoginUser] = useState('moomera999');
  const [loginPass, setLoginPass] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [tab, setTab] = useState<AdminTab>('overview');
  const [usersList, setUsersList] = useState<UserProfileDoc[]>([]);
  const [deposits, setDeposits] = useState<AdminDepositDoc[]>([]);
  const [vipRequests, setVipRequests] = useState<AdminVipReqDoc[]>([]);
  const [messages, setMessages] = useState<AdminContactDoc[]>([]);
  const [settingsDraft, setSettingsDraft] = useState<SiteSettingsDoc>(DEFAULT_SITE_SETTINGS);

  const [loadingData, setLoadingData] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [userSearch, setUserSearch] = useState('');
  const [depositFilter, setDepositFilter] = useState<'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED'>('ALL');
  const [balanceDeltaMap, setBalanceDeltaMap] = useState<Record<string, string>>({});

  const checkServerAdminStatus = useCallback(async (token?: string | null) => {
    try {
      const res = await fetch('/api/admin/status', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.ok) {
        const json = (await res.json()) as ServerAdminStatus;
        setServerStatus(json);
      }
    } catch {
      // ignore transient network failure
    }
  }, []);

  useEffect(() => {
    void checkServerAdminStatus(adminToken);
  }, [checkServerAdminStatus, adminToken]);

  useEffect(() => {
    setSettingsDraft(siteSettings);
  }, [siteSettings]);

  const handleServerAdminAuth = async (e: React.FormEvent, mode: 'login' | 'setup') => {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const res = await fetch(`/api/admin/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: loginUser.trim(), password: loginPass }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || 'فشل تسجيل الدخول');
      }
      setAdminToken(json.token as string);
      setLoginPass('');
      await checkServerAdminStatus(json.token as string);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'تعذّر التحقق من بيانات الأدمن');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleAdminGoogleConnect = async () => {
    setAuthError(null);
    setAuthBusy(true);
    try {
      await signInWithGoogle();
    } catch {
      setAuthError('تعذّر الاتصال بحساب Google الأدمن.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleAdminLogout = async () => {
    if (adminToken) {
      try {
        await fetch('/api/admin/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        });
      } catch {
        // ignore
      }
    }
    setAdminToken(null);
    setServerStatus((prev) => (prev ? { ...prev, authenticated: false, username: null } : prev));
  };

  const canQueryFirestoreAsAdmin = access.isFirebaseAdmin;

  const loadAllAdminData = useCallback(async () => {
    if (!canQueryFirestoreAsAdmin) return;
    setLoadingData(true);
    setError(null);
    try {
      const [usersSnap, depsSnap, vipsSnap, msgsSnap] = await Promise.all([
        getDocs(query(collection(db, 'users'), limit(100))),
        getDocs(query(collection(db, 'deposits'), limit(100))),
        getDocs(query(collection(db, 'vipRequests'), limit(100))),
        getDocs(query(collection(db, 'contactMessages'), limit(100))),
      ]);
      setUsersList(
        usersSnap.docs
          .map((d) => d.data() as UserProfileDoc)
          .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
      );
      setDeposits(
        depsSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<AdminDepositDoc, 'id'>) }))
          .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
      );
      setVipRequests(
        vipsSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<AdminVipReqDoc, 'id'>) }))
          .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
      );
      setMessages(
        msgsSnap.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<AdminContactDoc, 'id'>) }))
          .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
      );
      await refreshSiteSettings();
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'admin_dashboard');
      } catch {
        setError('تعذّر تحميل بيانات لوحة الأدمن. تأكد من تسجيل الدخول بحساب الأدمن الموثّق.');
      }
    } finally {
      setLoadingData(false);
    }
  }, [canQueryFirestoreAsAdmin, refreshSiteSettings]);

  useEffect(() => {
    if (canQueryFirestoreAsAdmin) {
      void loadAllAdminData();
    }
  }, [canQueryFirestoreAsAdmin, loadAllAdminData]);

  // KPI metrics
  const kpis = useMemo(() => {
    const activeVips = usersList.filter(
      (u) => (u.vipPlan ?? 'NONE') !== 'NONE' && (u.vipExpiresAtMs ?? 0) > nowMs
    ).length;
    const inTrial = usersList.filter((u) => {
      const trialEnd = u.trialEndsAtMs ?? ((u.createdAt?.toMillis?.() ?? 0) + 24 * 3600 * 1000);
      return (u.vipExpiresAtMs ?? 0) <= nowMs && trialEnd > nowMs;
    }).length;
    const pendingDeposits = deposits.filter((d) => d.status === 'PENDING');
    const approvedDepositSum = deposits
      .filter((d) => d.status === 'APPROVED')
      .reduce((acc, d) => acc + (d.amountUsd || 0), 0);
    const pendingVipCount = vipRequests.filter((v) => v.status === 'PENDING').length;
    const unreadMsgs = messages.filter((m) => m.status === 'NEW').length;

    return {
      totalUsers: usersList.length,
      activeVips,
      inTrial,
      pendingDepositsCount: pendingDeposits.length,
      pendingDepositsSum: pendingDeposits.reduce((acc, d) => acc + d.amountUsd, 0),
      approvedDepositSum,
      pendingVipCount,
      unreadMsgs,
    };
  }, [usersList, deposits, vipRequests, messages, nowMs]);

  const handleReviewDeposit = async (dep: AdminDepositDoc, decision: 'APPROVED' | 'REJECTED') => {
    setActionBusyId(dep.id);
    setError(null);
    setNotice(null);
    try {
      await runTransaction(db, async (tx) => {
        const depRef = doc(db, 'deposits', dep.id);
        const userRef = doc(db, 'users', dep.uid);
        const depSnap = await tx.get(depRef);
        const userSnap = await tx.get(userRef);
        if (!depSnap.exists()) throw new Error('طلب الإيداع غير موجود.');
        const currentDep = depSnap.data() as Omit<AdminDepositDoc, 'id'>;
        if (currentDep.status !== 'PENDING') {
          throw new Error('تمت مراجعة هذا الطلب مسبقاً.');
        }

        tx.update(depRef, {
          status: decision,
          adminNote:
            decision === 'APPROVED'
              ? 'تم التحقق وإضافة الرصيد للمحفظة.'
              : 'تعذّر مطابقة التحويل. تواصل مع الدعم.',
          reviewedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        if (decision === 'APPROVED' && userSnap.exists()) {
          const userData = userSnap.data() as UserProfileDoc;
          const nextBalance = Number(((userData.walletBalanceUsd ?? 0) + dep.amountUsd).toFixed(2));
          tx.update(userRef, {
            walletBalanceUsd: nextBalance,
            updatedAt: serverTimestamp(),
          });
        }
      });

      setNotice(
        decision === 'APPROVED'
          ? `تم اعتماد إيداع $${dep.amountUsd.toFixed(2)} وإضافته لمحفظة ${dep.userName}.`
          : `تم رفض طلب الإيداع (${dep.userName}).`
      );
      await loadAllAdminData();
      await refreshAccountDocs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل تحديث طلب الإيداع.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleReviewVipRequest = async (req: AdminVipReqDoc, decision: 'APPROVED' | 'REJECTED') => {
    setActionBusyId(req.id);
    setError(null);
    setNotice(null);
    try {
      await runTransaction(db, async (tx) => {
        const reqRef = doc(db, 'vipRequests', req.id);
        const userRef = doc(db, 'users', req.uid);
        const subRef = doc(db, 'subscriptions', req.uid);

        const [reqSnap, userSnap, subSnap] = await Promise.all([
          tx.get(reqRef),
          tx.get(userRef),
          tx.get(subRef),
        ]);

        if (!reqSnap.exists()) throw new Error('طلب VIP غير موجود.');
        const curr = reqSnap.data() as Omit<AdminVipReqDoc, 'id'>;
        if (curr.status !== 'PENDING') throw new Error('تمت معالجة هذا الطلب مسبقاً.');

        if (decision === 'APPROVED') {
          if (!userSnap.exists()) throw new Error('حساب المستخدم غير موجود.');
          const u = userSnap.data() as UserProfileDoc;
          let nextBalance = u.walletBalanceUsd ?? 0;
          if (req.paymentSource === 'WALLET_BALANCE') {
            if (nextBalance < req.priceUsd) {
              throw new Error('رصيد محفظة العضو غير كافٍ للخصم.');
            }
            nextBalance = Number((nextBalance - req.priceUsd).toFixed(2));
          }
          const baseTime = Math.max(Date.now(), u.vipExpiresAtMs ?? 0);
          const nextExpiry = baseTime + req.durationDays * 24 * 60 * 60 * 1000;

          tx.update(userRef, {
            walletBalanceUsd: nextBalance,
            vipPlan: req.planId,
            vipExpiresAtMs: nextExpiry,
            updatedAt: serverTimestamp(),
          });

          if (subSnap.exists()) {
            tx.update(subRef, {
              planId: req.planId,
              billingCycle: req.durationDays >= 365 ? 'ANNUAL' : 'MONTHLY',
              status: 'VIP_ACTIVE',
              updatedAt: serverTimestamp(),
            });
          } else {
            tx.set(subRef, {
              uid: req.uid,
              email: req.email,
              planId: req.planId,
              billingCycle: req.durationDays >= 365 ? 'ANNUAL' : 'MONTHLY',
              status: 'VIP_ACTIVE',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        }

        tx.update(reqRef, {
          status: decision,
          adminNote:
            decision === 'APPROVED' ? 'تم تفعيل اشتراك VIP بنجاح.' : 'تم رفض طلب الاشتراك.',
          updatedAt: serverTimestamp(),
        });
      });

      setNotice(
        decision === 'APPROVED'
          ? `تم تفعيل باقة ${req.planId} للعضو ${req.userName} لمدة ${req.durationDays} يوم.`
          : `تم رفض طلب VIP للعضو ${req.userName}.`
      );
      await loadAllAdminData();
      await refreshAccountDocs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل معالجة طلب VIP.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleGrantVip = async (u: UserProfileDoc, planId: VipPlanId, days: number) => {
    setActionBusyId(u.uid);
    setError(null);
    setNotice(null);
    try {
      const baseTime = Math.max(Date.now(), u.vipExpiresAtMs ?? 0);
      const nextExpiry = days === 0 ? 0 : baseTime + days * 24 * 60 * 60 * 1000;
      await updateDoc(doc(db, 'users', u.uid), {
        vipPlan: days === 0 ? 'NONE' : planId,
        vipExpiresAtMs: nextExpiry,
        updatedAt: serverTimestamp(),
      });
      setNotice(
        days === 0
          ? `تم إلغاء اشتراك VIP للعضو ${u.displayName}.`
          : `تم منح ${days} يوم (${planId}) للعضو ${u.displayName}.`
      );
      await loadAllAdminData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تحديث صلاحية العضو.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleAdjustBalance = async (u: UserProfileDoc) => {
    const raw = balanceDeltaMap[u.uid] ?? '';
    const delta = Number(raw);
    if (!Number.isFinite(delta) || delta === 0) {
      setError('أدخل مبلغاً صحيحاً (موجب للإضافة أو سالب للخصم).');
      return;
    }
    const nextBalance = Math.max(0, Number(((u.walletBalanceUsd ?? 0) + delta).toFixed(2)));
    setActionBusyId(u.uid);
    setError(null);
    setNotice(null);
    try {
      await updateDoc(doc(db, 'users', u.uid), {
        walletBalanceUsd: nextBalance,
        updatedAt: serverTimestamp(),
      });
      setBalanceDeltaMap((prev) => ({ ...prev, [u.uid]: '' }));
      setNotice(`تم تعديل رصيد ${u.displayName} إلى $${nextBalance.toFixed(2)}.`);
      await loadAllAdminData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تعديل الرصيد.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleToggleBan = async (u: UserProfileDoc) => {
    setActionBusyId(u.uid);
    setError(null);
    try {
      await updateDoc(doc(db, 'users', u.uid), {
        isBanned: !u.isBanned,
        updatedAt: serverTimestamp(),
      });
      await loadAllAdminData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تحديث حالة الحظر.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleUpdateMessageStatus = async (m: AdminContactDoc, status: 'READ' | 'RESOLVED') => {
    setActionBusyId(m.id);
    try {
      await updateDoc(doc(db, 'contactMessages', m.id), { status });
      await loadAllAdminData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تحديث حالة الرسالة.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleDeleteMessage = async (id: string) => {
    setActionBusyId(id);
    try {
      await deleteDoc(doc(db, 'contactMessages', id));
      await loadAllAdminData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر حذف الرسالة.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionBusyId('settings');
    setError(null);
    setNotice(null);
    try {
      await setDoc(doc(db, 'siteSettings', 'config'), {
        trialHours: Math.min(168, Math.max(1, Number(settingsDraft.trialHours) || 24)),
        usdtTrc20Address: settingsDraft.usdtTrc20Address.trim().slice(0, 120),
        usdtBep20Address: settingsDraft.usdtBep20Address.trim().slice(0, 120),
        vodafoneCashNumber: settingsDraft.vodafoneCashNumber.trim().slice(0, 64),
        instaPayHandle: settingsDraft.instaPayHandle.trim().slice(0, 100),
        bankInstructions: settingsDraft.bankInstructions.trim().slice(0, 500),
        announcementAr: settingsDraft.announcementAr.trim().slice(0, 300),
        maintenanceMode: Boolean(settingsDraft.maintenanceMode),
        vipSilverMonthlyUsd: Math.max(1, Number(settingsDraft.vipSilverMonthlyUsd) || 29),
        vipGoldMonthlyUsd: Math.max(1, Number(settingsDraft.vipGoldMonthlyUsd) || 59),
        vipPlatinumMonthlyUsd: Math.max(1, Number(settingsDraft.vipPlatinumMonthlyUsd) || 99),
        updatedAt: serverTimestamp(),
      });
      await refreshSiteSettings();
      setNotice('تم حفظ إعدادات المنصة ووسائل الإيداع والأسعار في Firestore بنجاح.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر حفظ الإعدادات.');
    } finally {
      setActionBusyId(null);
    }
  };

  const filteredDeposits = useMemo(() => {
    return deposits.filter((d) => depositFilter === 'ALL' || d.status === depositFilter);
  }, [deposits, depositFilter]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return usersList;
    return usersList.filter(
      (u) =>
        u.displayName.toLowerCase().includes(q) || u.email.toLowerCase().includes(q)
    );
  }, [usersList, userSearch]);

  // ---------------------------------------------------------------------------
  // Gate View: Requires Server Admin Login OR Verified Firebase Admin Google
  // ---------------------------------------------------------------------------
  const isUnlocked = Boolean(canQueryFirestoreAsAdmin || serverStatus?.authenticated);

  if (!isUnlocked) {
    const needsSetup = Boolean(serverStatus && !serverStatus.envConfigured && !serverStatus.claimed);
    return (
      <div className="max-w-[520px] mx-auto px-4 sm:px-6 py-16">
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-6 sm:p-8 space-y-6">
          <div className="space-y-1.5 text-center">
            <ShieldCheck className="w-9 h-9 text-amber-400 mx-auto" />
            <h1 className="text-2xl font-bold text-slate-50">دخول لوحة تحكم الأدمن</h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              محمية بالكامل لإدارة الأعضاء، الإيداعات، اشتراكات VIP، الرسائل، وإعدادات المنصة.
            </p>
          </div>

          {authError && (
            <div className="px-3.5 py-2.5 rounded-md bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200">
              {authError}
            </div>
          )}

          {/* Direct Firebase Verified Admin Google Sign-In */}
          <button
            type="button"
            disabled={authBusy}
            onClick={handleAdminGoogleConnect}
            className="w-full py-2.5 px-4 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
          >
            الدخول الفوري بحساب الأدمن ({ADMIN_EMAIL})
          </button>

          <div className="relative flex items-center">
            <div className="flex-grow border-t border-slate-800" />
            <span className="px-3 text-[11px] text-slate-500">أو باسم المستخدم وكلمة المرور</span>
            <div className="flex-grow border-t border-slate-800" />
          </div>

          <form
            onSubmit={(e) => void handleServerAdminAuth(e, needsSetup ? 'setup' : 'login')}
            className="space-y-4"
          >
            {needsSetup && (
              <div className="px-3 py-2 rounded bg-sky-500/10 border border-sky-500/30 text-[11px] text-sky-200 leading-relaxed">
                أول تشغيل: لم يتم ضبط <code>ADMIN_PASSWORD</code> في Secrets بعد. يمكنك تعيين كلمة
                مرور الأدمن الآن لحماية الجلسة (8 أحرف على الأقل)، أو استخدام زر Google بالأعلى.
              </div>
            )}
            <div className="space-y-1.5">
              <label htmlFor="adm-user" className="block text-xs font-medium text-slate-300">
                اسم المستخدم
              </label>
              <input
                id="adm-user"
                type="text"
                dir="ltr"
                required
                value={loginUser}
                onChange={(e) => setLoginUser(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 focus:border-amber-500 focus:outline-none text-sm font-mono text-slate-100 text-left"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="adm-pass" className="block text-xs font-medium text-slate-300">
                {needsSetup ? 'تعيين كلمة المرور (8 أحرف فأكثر)' : 'كلمة المرور'}
              </label>
              <input
                id="adm-pass"
                type="password"
                dir="ltr"
                required
                value={loginPass}
                onChange={(e) => setLoginPass(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 focus:border-amber-500 focus:outline-none text-sm font-mono text-slate-100 text-left"
              />
            </div>
            <button
              type="submit"
              disabled={authBusy}
              className="w-full py-2.5 px-4 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
            >
              {authBusy ? 'جارٍ التحقق...' : needsSetup ? 'حفظ كلمة المرور والدخول' : 'دخول الأدمن'}
            </button>
          </form>

          <button
            type="button"
            onClick={() => onNavigate('index')}
            className="w-full text-xs text-slate-500 hover:text-slate-300 cursor-pointer"
          >
            العودة إلى الصفحة الرئيسية
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-[1320px] mx-auto px-4 sm:px-6 py-10 space-y-6">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 pb-5">
        <div className="space-y-1">
          <p className="text-xs text-amber-400 font-medium">لوحة تحكم الإدارة · ZecPulse Admin</p>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-50">
            إدارة الموقع والإيداعات واشتراكات VIP
          </h1>
          <p className="text-xs text-slate-400">
            {serverStatus?.authenticated ? `جلسة الأدمن: ${serverStatus.username}` : ''}{' '}
            {canQueryFirestoreAsAdmin ? `· قاعدة البيانات متصلة (${user?.email})` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadAllAdminData()}
            disabled={loadingData || !canQueryFirestoreAsAdmin}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-700 hover:border-slate-500 text-xs text-slate-200 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingData ? 'animate-spin' : ''}`} />
            تحديث البيانات
          </button>
          <button
            type="button"
            onClick={() => onNavigate('dashboard')}
            className="px-3 py-2 rounded-md bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 font-medium cursor-pointer"
          >
            لوحة التداول
          </button>
          <button
            type="button"
            onClick={() => void handleAdminLogout()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-700 hover:border-rose-500/50 text-xs text-slate-300 hover:text-rose-200 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            قفل الجلسة
          </button>
        </div>
      </header>

      {/* Prompt to connect Google Admin if only username/password session is active */}
      {!canQueryFirestoreAsAdmin && (
        <div className="bg-amber-500/10 border border-amber-500/40 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-amber-200">
              اربط حساب Google الموثّق ({ADMIN_EMAIL}) لفتح صلاحيات قاعدة بيانات Firestore
            </h2>
            <p className="text-xs text-amber-100/80">
              قواعد الأمان تتحقق من بريد المدير الموثّق قبل قراءة الأعضاء أو اعتماد الإيداعات وتفعيل
              VIP.
            </p>
          </div>
          <button
            type="button"
            disabled={authBusy}
            onClick={handleAdminGoogleConnect}
            className="px-4 py-2 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold cursor-pointer whitespace-nowrap"
          >
            ربط Google الأدمن الآن
          </button>
        </div>
      )}

      {error && (
        <div className="px-4 py-3 rounded-md bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="px-4 py-3 rounded-md bg-emerald-500/10 border border-emerald-500/35 text-xs text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* Admin Tabs */}
      <nav aria-label="أقسام الإدارة" className="flex flex-wrap gap-1.5 border-b border-slate-800 pb-3">
        {[
          { id: 'overview' as AdminTab, label: 'نظرة عامة', icon: ShieldCheck },
          { id: 'deposits' as AdminTab, label: `الإيداعات (${kpis.pendingDepositsCount})`, icon: Wallet },
          { id: 'vip' as AdminTab, label: `طلبات VIP (${kpis.pendingVipCount})`, icon: Crown },
          { id: 'users' as AdminTab, label: `الأعضاء (${kpis.totalUsers})`, icon: Users },
          { id: 'messages' as AdminTab, label: `الرسائل (${kpis.unreadMsgs})`, icon: Inbox },
          { id: 'settings' as AdminTab, label: 'إعدادات الموقع', icon: Settings },
        ].map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'bg-amber-500 text-slate-950'
                  : 'bg-[#181A20] text-slate-300 border border-slate-800 hover:border-slate-700'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {item.label}
            </button>
          );
        })}
      </nav>

      {/* Tab Content */}
      {tab === 'overview' && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            { label: 'إجمالي الأعضاء', val: String(kpis.totalUsers), sub: `${kpis.inTrial} في الفترة المجانية` },
            { label: 'اشتراكات VIP النشطة', val: String(kpis.activeVips), sub: `${kpis.pendingVipCount} طلب معلق` },
            { label: 'إيداعات قيد المراجعة', val: String(kpis.pendingDepositsCount), sub: `$${kpis.pendingDepositsSum.toFixed(2)} معلّق` },
            { label: 'إجمالي الإيداعات المعتمدة', val: `$${kpis.approvedDepositSum.toFixed(2)}`, sub: `${kpis.unreadMsgs} رسالة جديدة` },
          ].map((card) => (
            <div key={card.label} className="bg-[#181A20] border border-slate-800/90 rounded-lg p-5 space-y-1.5">
              <div className="text-xs text-slate-400">{card.label}</div>
              <div dir="ltr" className="font-mono tabular-nums text-2xl font-bold text-slate-50 text-right">
                {card.val}
              </div>
              <div className="text-xs text-slate-500">{card.sub}</div>
            </div>
          ))}
        </div>
      )}

      {tab === 'deposits' && (
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-slate-100">مراجعة طلبات الإيداع</h2>
            <div className="inline-flex p-0.5 bg-[#0B0E11] border border-slate-800 rounded text-xs">
              {(['ALL', 'PENDING', 'APPROVED', 'REJECTED'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setDepositFilter(st)}
                  className={`px-2.5 py-1 rounded cursor-pointer ${
                    depositFilter === st ? 'bg-slate-800 text-slate-100 font-semibold' : 'text-slate-400'
                  }`}
                >
                  {st === 'ALL' ? 'الكل' : st === 'PENDING' ? 'معلق' : st === 'APPROVED' ? 'معتمد' : 'مرفوض'}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-xs font-mono tabular-nums border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-500 font-sans text-[11px]">
                  <th className="py-2 text-right font-medium">العضو</th>
                  <th className="py-2 text-right font-medium">المبلغ</th>
                  <th className="py-2 text-right font-medium">الطريقة</th>
                  <th className="py-2 text-right font-medium">رقم العملية</th>
                  <th className="py-2 text-right font-medium">الحالة</th>
                  <th className="py-2 text-right font-medium">إجراء</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredDeposits.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-slate-500 font-sans">
                      لا توجد طلبات إيداع مطابقة.
                    </td>
                  </tr>
                ) : (
                  filteredDeposits.map((d) => (
                    <tr key={d.id}>
                      <td className="py-3 font-sans">
                        <div className="text-slate-100 font-medium">{d.userName}</div>
                        <div className="text-[11px] text-slate-500" dir="ltr">{d.email}</div>
                      </td>
                      <td className="py-3 font-semibold text-emerald-400">
                        <div>${d.amountUsd.toFixed(2)}</div>
                        {d.notes?.match(/\[EGP:\s*([^\]]+)\]/)?.[1] && (
                          <div className="text-[11px] font-sans font-normal text-[#FCD535] mt-0.5">
                            {d.notes.match(/\[EGP:\s*([^\]]+)\]/)?.[1]}
                          </div>
                        )}
                      </td>
                      <td className="py-3 font-sans text-slate-300">{DEPOSIT_METHOD_LABELS[d.method]?.ar}</td>
                      <td className="py-3 text-slate-400 break-all max-w-[180px]" dir="ltr">{d.reference}</td>
                      <td className="py-3 font-sans text-slate-300">{d.status}</td>
                      <td className="py-3 font-sans">
                        {d.status === 'PENDING' ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={actionBusyId === d.id}
                              onClick={() => void handleReviewDeposit(d, 'APPROVED')}
                              className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 text-[11px] font-semibold cursor-pointer"
                            >
                              اعتماد + إضافة
                            </button>
                            <button
                              type="button"
                              disabled={actionBusyId === d.id}
                              onClick={() => void handleReviewDeposit(d, 'REJECTED')}
                              className="px-2.5 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/35 text-[11px] font-semibold cursor-pointer"
                            >
                              رفض
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-500">مكتمل</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'vip' && (
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-5 space-y-4">
          <h2 className="text-base font-semibold text-slate-100">طلبات اشتراكات VIP</h2>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-xs font-mono tabular-nums border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-500 font-sans text-[11px]">
                  <th className="py-2 text-right font-medium">العضو</th>
                  <th className="py-2 text-right font-medium">الباقة</th>
                  <th className="py-2 text-right font-medium">المدة</th>
                  <th className="py-2 text-right font-medium">السعر</th>
                  <th className="py-2 text-right font-medium">الدفع</th>
                  <th className="py-2 text-right font-medium">الحالة</th>
                  <th className="py-2 text-right font-medium">إجراء</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {vipRequests.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-500 font-sans">
                      لا توجد طلبات اشتراك VIP حالياً.
                    </td>
                  </tr>
                ) : (
                  vipRequests.map((v) => (
                    <tr key={v.id}>
                      <td className="py-3 font-sans">
                        <div className="text-slate-100 font-medium">{v.userName}</div>
                        <div className="text-[11px] text-slate-500" dir="ltr">{v.email}</div>
                      </td>
                      <td className="py-3 font-sans text-amber-300 font-semibold">
                        {VIP_PLANS.find((p) => p.id === v.planId)?.nameAr || v.planId}
                      </td>
                      <td className="py-3 text-slate-300">{v.durationDays} يوم</td>
                      <td className="py-3 text-slate-100">${v.priceUsd}</td>
                      <td className="py-3 font-sans text-slate-400">
                        {v.paymentSource === 'WALLET_BALANCE' ? 'رصيد المحفظة' : 'إيداع مباشر'}
                      </td>
                      <td className="py-3 font-sans text-slate-300">{v.status}</td>
                      <td className="py-3 font-sans">
                        {v.status === 'PENDING' ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={actionBusyId === v.id}
                              onClick={() => void handleReviewVipRequest(v, 'APPROVED')}
                              className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 text-[11px] font-semibold cursor-pointer"
                            >
                              تفعيل VIP
                            </button>
                            <button
                              type="button"
                              disabled={actionBusyId === v.id}
                              onClick={() => void handleReviewVipRequest(v, 'REJECTED')}
                              className="px-2.5 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/35 text-[11px] font-semibold cursor-pointer"
                            >
                              رفض
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-500">مكتمل</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'users' && (
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-slate-100">إدارة الأعضاء والمحافظ</h2>
            <input
              type="text"
              value={userSearch}
              onChange={(e) => setUserSearch(e.target.value)}
              placeholder="ابحث بالاسم أو البريد..."
              className="px-3 py-1.5 rounded-md bg-[#0B0E11] border border-slate-800 focus:border-amber-500 focus:outline-none text-xs text-slate-100 placeholder:text-slate-600 w-60"
            />
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-xs font-mono tabular-nums border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-500 font-sans text-[11px]">
                  <th className="py-2 text-right font-medium">العضو</th>
                  <th className="py-2 text-right font-medium">الرصيد</th>
                  <th className="py-2 text-right font-medium">حالة VIP / التجربة</th>
                  <th className="py-2 text-right font-medium">تعديل رصيد (±$)</th>
                  <th className="py-2 text-right font-medium">إجراءات سريعة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredUsers.map((u) => {
                  const vipActive = (u.vipPlan ?? 'NONE') !== 'NONE' && (u.vipExpiresAtMs ?? 0) > nowMs;
                  const trialEnd = u.trialEndsAtMs ?? ((u.createdAt?.toMillis?.() ?? 0) + 24 * 3600 * 1000);
                  const trialLeft = Math.max(0, trialEnd - nowMs);
                  return (
                    <tr key={u.uid}>
                      <td className="py-3 font-sans">
                        <div className="text-slate-100 font-medium">
                          {u.displayName}{' '}
                          {u.isBanned && <span className="text-rose-400 text-[10px]">(محظور)</span>}
                        </div>
                        <div className="text-[11px] text-slate-500" dir="ltr">{u.email}</div>
                      </td>
                      <td className="py-3 text-emerald-400 font-semibold">
                        ${(u.walletBalanceUsd ?? 0).toFixed(2)}
                      </td>
                      <td className="py-3 font-sans">
                        {vipActive ? (
                          <span className="text-amber-300">
                            {u.vipPlan} · {formatRemainingCountdown((u.vipExpiresAtMs ?? 0) - nowMs)}
                          </span>
                        ) : trialLeft > 0 ? (
                          <span className="text-sky-300">
                            تجربة: {formatRemainingCountdown(trialLeft)}
                          </span>
                        ) : (
                          <span className="text-rose-400">منتهي</span>
                        )}
                      </td>
                      <td className="py-3">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            step="1"
                            dir="ltr"
                            placeholder="+50"
                            value={balanceDeltaMap[u.uid] ?? ''}
                            onChange={(e) =>
                              setBalanceDeltaMap((prev) => ({ ...prev, [u.uid]: e.target.value }))
                            }
                            className="w-20 px-2 py-1 rounded bg-[#0B0E11] border border-slate-800 text-xs text-slate-100"
                          />
                          <button
                            type="button"
                            disabled={actionBusyId === u.uid}
                            onClick={() => void handleAdjustBalance(u)}
                            className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] font-sans text-slate-200 cursor-pointer"
                          >
                            تطبيق
                          </button>
                        </div>
                      </td>
                      <td className="py-3 font-sans">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={actionBusyId === u.uid}
                            onClick={() => void handleGrantVip(u, 'VIP_GOLD', 30)}
                            className="px-2 py-1 rounded bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/35 text-[11px] cursor-pointer"
                          >
                            +30 يوم Gold
                          </button>
                          {vipActive && (
                            <button
                              type="button"
                              disabled={actionBusyId === u.uid}
                              onClick={() => void handleGrantVip(u, 'VIP_SILVER', 0)}
                              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] cursor-pointer"
                            >
                              إلغاء VIP
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={actionBusyId === u.uid}
                            onClick={() => void handleToggleBan(u)}
                            className="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-[11px] cursor-pointer"
                          >
                            {u.isBanned ? 'فك الحظر' : 'حظر'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'messages' && (
        <div className="space-y-3">
          {messages.length === 0 ? (
            <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-8 text-center text-sm text-slate-500">
              لا توجد رسائل تواصل حالياً.
            </div>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                className="bg-[#181A20] border border-slate-800/90 rounded-lg p-5 space-y-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-100">{m.subject}</h3>
                    <div className="text-xs text-slate-400">
                      {m.name} · <span dir="ltr" className="font-mono">{m.email}</span> · {m.status}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {m.status !== 'RESOLVED' && (
                      <button
                        type="button"
                        disabled={actionBusyId === m.id}
                        onClick={() => void handleUpdateMessageStatus(m, 'RESOLVED')}
                        className="px-2.5 py-1 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 text-[11px] cursor-pointer"
                      >
                        تم الحل
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={actionBusyId === m.id}
                      onClick={() => void handleDeleteMessage(m.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-rose-500/15 text-rose-300 text-[11px] cursor-pointer"
                    >
                      <XCircle className="w-3 h-3" />
                      حذف
                    </button>
                  </div>
                </div>
                <p className="text-sm text-slate-300 leading-relaxed whitespace-pre-line">
                  {m.message}
                </p>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'settings' && (
        <form
          onSubmit={handleSaveSettings}
          className="bg-[#181A20] border border-slate-800/90 rounded-lg p-6 space-y-6"
        >
          <h2 className="text-base font-semibold text-slate-100">
            إعدادات الموقع ووسائل الإيداع وأسعار VIP
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">
                عنوان محفظة USDT (TRC20)
              </label>
              <input
                type="text"
                dir="ltr"
                value={settingsDraft.usdtTrc20Address}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, usdtTrc20Address: e.target.value }))}
                className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 text-xs font-mono text-slate-100 text-left"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">
                عنوان محفظة USDT (BEP20)
              </label>
              <input
                type="text"
                dir="ltr"
                value={settingsDraft.usdtBep20Address}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, usdtBep20Address: e.target.value }))}
                className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 text-xs font-mono text-slate-100 text-left"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">رقم فودافون كاش</label>
              <input
                type="text"
                dir="ltr"
                value={settingsDraft.vodafoneCashNumber}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, vodafoneCashNumber: e.target.value }))}
                className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 text-xs font-mono text-slate-100 text-left"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">معرّف InstaPay</label>
              <input
                type="text"
                dir="ltr"
                value={settingsDraft.instaPayHandle}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, instaPayHandle: e.target.value }))}
                className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 text-xs font-mono text-slate-100 text-left"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">ساعات التجربة المجانية</label>
              <input
                type="number"
                min={1}
                max={168}
                dir="ltr"
                value={settingsDraft.trialHours}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, trialHours: Number(e.target.value) }))}
                className="w-full px-3 py-2 rounded-md bg-[#0B0E11] border border-slate-800 text-sm font-mono text-slate-100"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">سعر VIP Silver ($)</label>
              <input
                type="number"
                min={1}
                dir="ltr"
                value={settingsDraft.vipSilverMonthlyUsd}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, vipSilverMonthlyUsd: Number(e.target.value) }))}
                className="w-full px-3 py-2 rounded-md bg-[#0B0E11] border border-slate-800 text-sm font-mono text-slate-100"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">سعر VIP Gold ($)</label>
              <input
                type="number"
                min={1}
                dir="ltr"
                value={settingsDraft.vipGoldMonthlyUsd}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, vipGoldMonthlyUsd: Number(e.target.value) }))}
                className="w-full px-3 py-2 rounded-md bg-[#0B0E11] border border-slate-800 text-sm font-mono text-slate-100"
              />
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">سعر VIP Platinum ($)</label>
              <input
                type="number"
                min={1}
                dir="ltr"
                value={settingsDraft.vipPlatinumMonthlyUsd}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, vipPlatinumMonthlyUsd: Number(e.target.value) }))}
                className="w-full px-3 py-2 rounded-md bg-[#0B0E11] border border-slate-800 text-sm font-mono text-slate-100"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">تعليمات التحويل البنكي</label>
            <textarea
              rows={3}
              value={settingsDraft.bankInstructions}
              onChange={(e) => setSettingsDraft((s) => ({ ...s, bankInstructions: e.target.value }))}
              className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 text-xs text-slate-100"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300">شريط الإعلان أعلى الموقع</label>
            <input
              type="text"
              maxLength={300}
              value={settingsDraft.announcementAr}
              onChange={(e) => setSettingsDraft((s) => ({ ...s, announcementAr: e.target.value }))}
              className="w-full px-3.5 py-2.5 rounded-md bg-[#0B0E11] border border-slate-800 text-xs text-slate-100"
            />
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={settingsDraft.maintenanceMode}
              onChange={(e) => setSettingsDraft((s) => ({ ...s, maintenanceMode: e.target.checked }))}
              className="accent-amber-500"
            />
            تفعيل وضع الصيانة (إشعار الزوار)
          </label>

          <div>
            <button
              type="submit"
              disabled={actionBusyId === 'settings' || !canQueryFirestoreAsAdmin}
              className="inline-flex items-center gap-2 px-6 py-2.5 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-semibold cursor-pointer disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              {actionBusyId === 'settings' ? 'جارٍ الحفظ...' : 'حفظ جميع الإعدادات'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
