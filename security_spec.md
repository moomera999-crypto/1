# ZecPulse Firestore Security Specification (Phase 0)

## Data Invariants
1. Every document in `users/{userId}` belongs strictly to `request.auth.uid == userId`, carries `role == 'member'`, and can never be read or listed by other non-admin users.
2. Every document in `subscriptions/{userId}` belongs strictly to `request.auth.uid == userId`. Clients may only assign `planId` in `['FREE', 'FAST_SCALP', 'PRO_INSTITUTIONAL']` and non-verified billing status in `['FREE_ACTIVE', 'TRIAL_ACTIVE', 'PENDING_ACTIVATION']`.
3. `createdAt` and `uid` fields are immutable after creation and `createdAt`/`updatedAt` must equal `request.time`.
4. `contactMessages/{messageId}` accepts validated creates (anonymous or signed-in) with `status == 'NEW'` and optional `uid == request.auth.uid`. Public read, list, update, and delete are strictly denied; only verified admins may read/list.
5. `admins/{userId}` is locked (`allow read, write: if false;`) on client SDKs. Admin bootstrap strictly checks `request.auth.token.email_verified == true`.
6. No unvalidated shadow/ghost fields are allowed (`hasOnly`).

## Dirty Dozen Adversarial Payloads (Expected: PERMISSION_DENIED)
1. **Self-assigned admin role on user create:** `users/u1` with `{ uid: "u1", role: "admin", ... }`
2. **Cross-user profile read:** Signed in as `u2`, `get users/u1`
3. **Blanket user directory scraping:** Signed in as `u2`, `list users`
4. **Shadow/ghost field on user update:** `users/u1` update adding `{ isVerified: true }`
5. **Immutable `createdAt` tamper on user update:** `users/u1` update changing `createdAt`
6. **Fake paid subscription status:** `subscriptions/u1` create with `{ status: "PAID_VERIFIED" }`
7. **Cross-user subscription hijack:** Signed in as `u2`, `update subscriptions/u1`
8. **Spoofed timestamp on contact create:** `contactMessages/m1` with client timestamp `createdAt: "2020-01-01T00:00:00Z"`
9. **UID spoofing on contact create:** Signed in as `u2`, `contactMessages/m1` with `uid: "u1"`
10. **Oversized poison payload on contact message:** `contactMessages/m1` with 50,000-character `message`
11. **Public scraping of contact inquiries:** Unauthenticated or `member` `list contactMessages`
12. **Client-side admin document creation:** Signed in as `u1`, `set admins/u1 { granted: true }`
