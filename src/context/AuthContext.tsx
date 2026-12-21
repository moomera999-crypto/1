import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Timestamp,
} from 'firebase/firestore';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from '../lib/firebase';
import {
  ADMIN_EMAIL,
  DEFAULT_SITE_SETTINGS,
  deriveSubscriptionStatus,
  LIMITS,
  sanitizeDisplayName,
  TRIAL_DURATION_MS,
  type BillingCycle,
  type PlanId,
  type SiteSettingsDoc,
  type SubscriptionStatus,
  type VipPlanId,
} from '../lib/validation';
import type { TradeMode } from '../types/trading';

export interface UserProfileDoc {
  uid: string;
  email: string;
  displayName: string;
  role: 'member';
  photoURL?: string;
  preferredMode?: TradeMode;
  telegramHandle?: string;
  walletBalanceUsd?: number;
  vipPlan?: 'NONE' | VipPlanId;
  vipExpiresAtMs?: number;
  trialEndsAtMs?: number;
  isBanned?: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface SubscriptionDoc {
  uid: string;
  email: string;
  planId: PlanId;
  billingCycle: BillingCycle;
  status: SubscriptionStatus;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface AccessState {
  hasAccess: boolean;
  mode: 'ADMIN' | 'VIP' | 'TRIAL' | 'EXPIRED' | 'BANNED' | 'GUEST';
  remainingMs: number;
  trialEndsAtMs: number;
  vipExpiresAtMs: number;
  vipPlan: 'NONE' | VipPlanId;
  isFirebaseAdmin: boolean;
}

interface AuthContextValue {
  user: User | null;
  profile: UserProfileDoc | null;
  subscription: SubscriptionDoc | null;
  siteSettings: SiteSettingsDoc;
  access: AccessState;
  authReady: boolean;
  dataLoading: boolean;
  nowMs: number;
  signInWithGoogle: () => Promise<User>;
  signInWithEmail: (email: string, password: string) => Promise<User>;
  signUpWithEmail: (params: {
    email: string;
    password: string;
    displayName: string;
    planId: PlanId;
    billingCycle: BillingCycle;
  }) => Promise<User>;
  logout: () => Promise<void>;
  saveSubscription: (planId: PlanId, billingCycle: BillingCycle) => Promise<void>;
  updatePreferences: (patch: {
    displayName?: string;
    preferredMode?: TradeMode;
    telegramHandle?: string;
  }) => Promise<void>;
  refreshAccountDocs: () => Promise<void>;
  refreshSiteSettings: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const FirebaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfileDoc | null>(null);
  const [subscription, setSubscription] = useState<SubscriptionDoc | null>(null);
  const [siteSettings, setSiteSettings] = useState<SiteSettingsDoc>(DEFAULT_SITE_SETTINGS);
  const [authReady, setAuthReady] = useState(false);
  const [dataLoading, setDataLoading] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Live 1-second ticker for 24h trial / VIP countdown displays
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const refreshSiteSettings = useCallback(async () => {
    if (!auth.currentUser) {
      setSiteSettings(DEFAULT_SITE_SETTINGS);
      return;
    }
    try {
      const snap = await getDoc(doc(db, 'siteSettings', 'config'));
      if (snap.exists()) {
        const d = snap.data() as Partial<SiteSettingsDoc>;
        setSiteSettings({ ...DEFAULT_SITE_SETTINGS, ...d });
      } else {
        setSiteSettings(DEFAULT_SITE_SETTINGS);
      }
    } catch {
      setSiteSettings(DEFAULT_SITE_SETTINGS);
    }
  }, []);

  const ensureUserDocs = useCallback(
    async (
      firebaseUser: User,
      overrides?: { displayName?: string; planId?: PlanId; billingCycle?: BillingCycle }
    ) => {
      const uid = firebaseUser.uid;
      const email = (firebaseUser.email || '').trim().slice(0, LIMITS.EMAIL_MAX);
      if (!email) return;

      const userPath = `users/${uid}`;
      const subPath = `subscriptions/${uid}`;

      setDataLoading(true);
      try {
        let nextProfile: UserProfileDoc | null = null;
        try {
          const userSnap = await getDoc(doc(db, 'users', uid));
          if (userSnap.exists()) {
            nextProfile = userSnap.data() as UserProfileDoc;
          } else {
            const payload: Record<string, unknown> = {
              uid,
              email,
              displayName: sanitizeDisplayName(
                overrides?.displayName ?? firebaseUser.displayName,
                email
              ),
              role: 'member',
              preferredMode: 'FAST',
              walletBalanceUsd: 0,
              vipPlan: 'NONE',
              vipExpiresAtMs: 0,
              trialEndsAtMs: Date.now() + TRIAL_DURATION_MS,
              isBanned: false,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            };
            if (firebaseUser.photoURL) {
              payload.photoURL = firebaseUser.photoURL.slice(0, LIMITS.PHOTO_URL_MAX);
            }
            await setDoc(doc(db, 'users', uid), payload);
            const created = await getDoc(doc(db, 'users', uid));
            if (created.exists()) nextProfile = created.data() as UserProfileDoc;
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, userPath);
        }
        setProfile(nextProfile);

        let nextSub: SubscriptionDoc | null = null;
        try {
          const subSnap = await getDoc(doc(db, 'subscriptions', uid));
          if (subSnap.exists()) {
            nextSub = subSnap.data() as SubscriptionDoc;
            if (overrides?.planId) {
              const targetCycle = overrides.billingCycle ?? nextSub.billingCycle;
              const targetStatus = deriveSubscriptionStatus(overrides.planId);
              await updateDoc(doc(db, 'subscriptions', uid), {
                planId: overrides.planId,
                billingCycle: targetCycle,
                status: targetStatus,
                updatedAt: serverTimestamp(),
              });
              const updated = await getDoc(doc(db, 'subscriptions', uid));
              if (updated.exists()) nextSub = updated.data() as SubscriptionDoc;
            }
          } else {
            const initialPlan: PlanId = overrides?.planId ?? 'FREE';
            const initialCycle: BillingCycle = overrides?.billingCycle ?? 'MONTHLY';
            await setDoc(doc(db, 'subscriptions', uid), {
              uid,
              email,
              planId: initialPlan,
              billingCycle: initialCycle,
              status: deriveSubscriptionStatus(initialPlan),
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
            const createdSub = await getDoc(doc(db, 'subscriptions', uid));
            if (createdSub.exists()) nextSub = createdSub.data() as SubscriptionDoc;
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, subPath);
        }
        setSubscription(nextSub);
        await refreshSiteSettings();
      } finally {
        setDataLoading(false);
      }
    },
    [refreshSiteSettings]
  );

  const loadExistingDocs = useCallback(
    async (firebaseUser: User) => {
      const uid = firebaseUser.uid;
      setDataLoading(true);
      try {
        const [userSnap, subSnap] = await Promise.all([
          getDoc(doc(db, 'users', uid)),
          getDoc(doc(db, 'subscriptions', uid)),
        ]);
        setProfile(userSnap.exists() ? (userSnap.data() as UserProfileDoc) : null);
        setSubscription(subSnap.exists() ? (subSnap.data() as SubscriptionDoc) : null);
        await refreshSiteSettings();
      } catch (err) {
        handleFirestoreError(err, OperationType.GET, `users/${uid}`);
      } finally {
        setDataLoading(false);
      }
    },
    [refreshSiteSettings]
  );

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      if (currentUser) {
        try {
          await loadExistingDocs(currentUser);
        } catch {
          // Logged inside handleFirestoreError
        }
      } else {
        setProfile(null);
        setSubscription(null);
        setSiteSettings(DEFAULT_SITE_SETTINGS);
      }
      setAuthReady(true);
    });
    return unsubscribe;
  }, [loadExistingDocs]);

  const access: AccessState = useMemo(() => {
    if (!user) {
      return {
        hasAccess: false,
        mode: 'GUEST',
        remainingMs: 0,
        trialEndsAtMs: 0,
        vipExpiresAtMs: 0,
        vipPlan: 'NONE',
        isFirebaseAdmin: false,
      };
    }
    const isFirebaseAdmin =
      user.email?.toLowerCase() === ADMIN_EMAIL && user.emailVerified === true;

    const createdMs = profile?.createdAt?.toMillis?.() ?? nowMs;
    const trialEndsAtMs = profile?.trialEndsAtMs ?? createdMs + TRIAL_DURATION_MS;
    const vipExpiresAtMs = profile?.vipExpiresAtMs ?? 0;
    const vipPlan = profile?.vipPlan ?? 'NONE';

    if (isFirebaseAdmin) {
      return {
        hasAccess: true,
        mode: 'ADMIN',
        remainingMs: 0,
        trialEndsAtMs,
        vipExpiresAtMs,
        vipPlan,
        isFirebaseAdmin: true,
      };
    }

    if (profile?.isBanned) {
      return {
        hasAccess: false,
        mode: 'BANNED',
        remainingMs: 0,
        trialEndsAtMs,
        vipExpiresAtMs,
        vipPlan,
        isFirebaseAdmin: false,
      };
    }

    if (vipPlan !== 'NONE' && vipExpiresAtMs > nowMs) {
      return {
        hasAccess: true,
        mode: 'VIP',
        remainingMs: vipExpiresAtMs - nowMs,
        trialEndsAtMs,
        vipExpiresAtMs,
        vipPlan,
        isFirebaseAdmin: false,
      };
    }

    if (trialEndsAtMs > nowMs) {
      return {
        hasAccess: true,
        mode: 'TRIAL',
        remainingMs: trialEndsAtMs - nowMs,
        trialEndsAtMs,
        vipExpiresAtMs,
        vipPlan,
        isFirebaseAdmin: false,
      };
    }

    return {
      hasAccess: false,
      mode: 'EXPIRED',
      remainingMs: 0,
      trialEndsAtMs,
      vipExpiresAtMs,
      vipPlan,
      isFirebaseAdmin: false,
    };
  }, [user, profile, nowMs]);

  const signInWithGoogle = useCallback(async (): Promise<User> => {
    const cred = await signInWithPopup(auth, googleProvider);
    await ensureUserDocs(cred.user);
    return cred.user;
  }, [ensureUserDocs]);

  const signInWithEmail = useCallback(
    async (email: string, password: string): Promise<User> => {
      const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
      await ensureUserDocs(cred.user);
      return cred.user;
    },
    [ensureUserDocs]
  );

  const signUpWithEmail = useCallback(
    async ({
      email,
      password,
      displayName,
      planId,
      billingCycle,
    }: {
      email: string;
      password: string;
      displayName: string;
      planId: PlanId;
      billingCycle: BillingCycle;
    }): Promise<User> => {
      const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
      const safeName = sanitizeDisplayName(displayName, email);
      await updateProfile(cred.user, { displayName: safeName });
      await ensureUserDocs(cred.user, {
        displayName: safeName,
        planId,
        billingCycle,
      });
      return cred.user;
    },
    [ensureUserDocs]
  );

  const logout = useCallback(async () => {
    await signOut(auth);
    setProfile(null);
    setSubscription(null);
    setSiteSettings(DEFAULT_SITE_SETTINGS);
  }, []);

  const saveSubscription = useCallback(
    async (planId: PlanId, billingCycle: BillingCycle) => {
      const current = auth.currentUser;
      if (!current) {
        throw new Error('يجب تسجيل الدخول أولاً لحفظ خطة الاشتراك.');
      }
      const uid = current.uid;
      const email = (current.email || '').trim().slice(0, LIMITS.EMAIL_MAX);
      const path = `subscriptions/${uid}`;
      const status = deriveSubscriptionStatus(planId);
      try {
        const snap = await getDoc(doc(db, 'subscriptions', uid));
        if (snap.exists()) {
          await updateDoc(doc(db, 'subscriptions', uid), {
            planId,
            billingCycle,
            status,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(doc(db, 'subscriptions', uid), {
            uid,
            email,
            planId,
            billingCycle,
            status,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        const refreshed = await getDoc(doc(db, 'subscriptions', uid));
        if (refreshed.exists()) {
          setSubscription(refreshed.data() as SubscriptionDoc);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, path);
      }
    },
    []
  );

  const updatePreferences = useCallback(
    async (patch: {
      displayName?: string;
      preferredMode?: TradeMode;
      telegramHandle?: string;
    }) => {
      const current = auth.currentUser;
      if (!current) throw new Error('يجب تسجيل الدخول أولاً.');
      const uid = current.uid;
      const path = `users/${uid}`;
      const updatePayload: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      if (patch.displayName !== undefined) {
        updatePayload.displayName = sanitizeDisplayName(
          patch.displayName,
          current.email || 'user@example.com'
        );
      }
      if (patch.preferredMode !== undefined) {
        updatePayload.preferredMode = patch.preferredMode;
      }
      if (patch.telegramHandle !== undefined) {
        updatePayload.telegramHandle = patch.telegramHandle
          .trim()
          .slice(0, LIMITS.TELEGRAM_HANDLE_MAX);
      }
      try {
        await updateDoc(doc(db, 'users', uid), updatePayload);
        const refreshed = await getDoc(doc(db, 'users', uid));
        if (refreshed.exists()) {
          setProfile(refreshed.data() as UserProfileDoc);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    []
  );

  const refreshAccountDocs = useCallback(async () => {
    if (auth.currentUser) {
      await loadExistingDocs(auth.currentUser);
    }
  }, [loadExistingDocs]);

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        subscription,
        siteSettings,
        access,
        authReady,
        dataLoading,
        nowMs,
        signInWithGoogle,
        signInWithEmail,
        signUpWithEmail,
        logout,
        saveSubscription,
        updatePreferences,
        refreshAccountDocs,
        refreshSiteSettings,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside FirebaseProvider');
  }
  return ctx;
}
