import "server-only";
import crypto from "crypto";
import { adminDb } from "@/lib/firebase/admin";

export function sellerListingStatsRef(uid: string) {
  return adminDb.collection("sellerListingStats").doc(uid);
}

export function computeTitleLockId(uid: string, titleNormalized: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(titleNormalized.trim().toLowerCase())
    .digest("hex")
    .slice(0, 32);
  return `${uid}_${hash}`;
}

export function sellerTitleLockRef(uid: string, titleNormalized: string) {
  return adminDb.collection("sellerTitleLocks").doc(computeTitleLockId(uid, titleNormalized));
}

export function listingReservationStatsRef(listingId: string) {
  return adminDb.collection("listingReservationStats").doc(listingId);
}

export function userReservationStatsRef(uid: string) {
  return adminDb.collection("userReservationStats").doc(uid);
}

export function activeReservationLockRef(listingId: string, buyerId: string) {
  return adminDb.collection("activeReservationLocks").doc(`${listingId}_${buyerId}`);
}

export function appealPendingLockRef(userId: string, targetType: string, targetId: string) {
  const key = crypto
    .createHash("sha256")
    .update(`${userId}|${targetType}|${targetId}`)
    .digest("hex")
    .slice(0, 40);
  return adminDb.collection("appealPendingLocks").doc(key);
}

export interface ReconcileReport {
  truncated: boolean;
  sellerListingMismatches: Array<{ uid: string; stored: number; actual: number }>;
  listingReservationMismatches: Array<{ listingId: string; stored: number; actual: number }>;
  userReservationMismatches: Array<{ uid: string; stored: number; actual: number }>;
}

async function fetchPaginatedDocs(
  baseQuery: FirebaseFirestore.Query<FirebaseFirestore.DocumentData>,
  maxDocs: number,
  pageSize = 500
): Promise<{
  docs: FirebaseFirestore.QueryDocumentSnapshot<FirebaseFirestore.DocumentData>[];
  truncated: boolean;
}> {
  const allDocs: FirebaseFirestore.QueryDocumentSnapshot<FirebaseFirestore.DocumentData>[] = [];
  let cursor: FirebaseFirestore.QueryDocumentSnapshot<FirebaseFirestore.DocumentData> | null = null;

  while (allDocs.length < maxDocs) {
    const remaining = maxDocs - allDocs.length;
    const take = Math.min(pageSize, remaining + 1);
    let q = baseQuery.limit(take);
    if (cursor) {
      q = q.startAfter(cursor);
    }
    const snap = await q.get();
    if (snap.empty) {
      return { docs: allDocs, truncated: false };
    }
    if (allDocs.length + snap.docs.length > maxDocs) {
      allDocs.push(...snap.docs.slice(0, remaining));
      return { docs: allDocs, truncated: true };
    }
    allDocs.push(...snap.docs);
    if (snap.docs.length < take) {
      return { docs: allDocs, truncated: false };
    }
    cursor = snap.docs[snap.docs.length - 1];
  }

  return { docs: allDocs, truncated: true };
}

/**
 * Đối chiếu và hiệu chỉnh các bộ đếm aggregate so với dữ liệu gốc (chạy qua ops/cron hoặc kiểm thử).
 * Tự phân trang và hủy ghi sửa (abort applyFix) nếu tập dữ liệu bị cắt bởi maxDocs để tránh ghi số 0 sai lệch.
 */
export async function reconcileReservationAndListingStats(
  applyFix = false,
  maxDocs = 5000
): Promise<ReconcileReport> {
  const report: ReconcileReport = {
    truncated: false,
    sellerListingMismatches: [],
    listingReservationMismatches: [],
    userReservationMismatches: [],
  };

  const [activeListingsRes, pendingResRes, sellerStatsRes, listingResStatsRes, userResStatsRes] =
    await Promise.all([
      fetchPaginatedDocs(adminDb.collection("listings").where("status", "in", ["active", "reserved"]), maxDocs),
      fetchPaginatedDocs(adminDb.collection("reservations").where("status", "==", "pending"), maxDocs),
      fetchPaginatedDocs(adminDb.collection("sellerListingStats"), maxDocs),
      fetchPaginatedDocs(adminDb.collection("listingReservationStats"), maxDocs),
      fetchPaginatedDocs(adminDb.collection("userReservationStats"), maxDocs),
    ]);

  report.truncated =
    activeListingsRes.truncated ||
    pendingResRes.truncated ||
    sellerStatsRes.truncated ||
    listingResStatsRes.truncated ||
    userResStatsRes.truncated;

  const safeApplyFix = applyFix && !report.truncated;

  const actualSellerCounts = new Map<string, number>();
  for (const doc of activeListingsRes.docs) {
    const sellerId = doc.data().sellerId as string;
    if (sellerId) actualSellerCounts.set(sellerId, (actualSellerCounts.get(sellerId) || 0) + 1);
  }

  const storedSellerMap = new Map<string, number>();
  for (const d of sellerStatsRes.docs) {
    storedSellerMap.set(d.id, Number(d.data()?.activeCount ?? 0));
  }

  const allSellerIds = new Set<string>([
    ...Array.from(actualSellerCounts.keys()),
    ...Array.from(storedSellerMap.keys()),
  ]);
  for (const uid of Array.from(allSellerIds)) {
    const stored = storedSellerMap.get(uid) ?? 0;
    const actual = actualSellerCounts.get(uid) ?? 0;
    if (stored !== actual) {
      report.sellerListingMismatches.push({ uid, stored, actual });
      if (safeApplyFix) {
        await sellerListingStatsRef(uid).set({ activeCount: actual, reconciledAt: new Date() }, { merge: true });
      }
    }
  }

  const actualListingPending = new Map<string, number>();
  const actualUserPending = new Map<string, number>();
  for (const doc of pendingResRes.docs) {
    const data = doc.data();
    if (data.listingId) {
      actualListingPending.set(data.listingId, (actualListingPending.get(data.listingId) || 0) + 1);
    }
    if (data.buyerId) {
      actualUserPending.set(data.buyerId, (actualUserPending.get(data.buyerId) || 0) + 1);
    }
  }

  const storedListingMap = new Map<string, number>();
  for (const d of listingResStatsRes.docs) {
    storedListingMap.set(d.id, Number(d.data()?.pendingCount ?? 0));
  }
  const allListingIds = new Set<string>([
    ...Array.from(actualListingPending.keys()),
    ...Array.from(storedListingMap.keys()),
  ]);
  for (const listingId of Array.from(allListingIds)) {
    const stored = storedListingMap.get(listingId) ?? 0;
    const actual = actualListingPending.get(listingId) ?? 0;
    if (stored !== actual) {
      report.listingReservationMismatches.push({ listingId, stored, actual });
      if (safeApplyFix) {
        await listingReservationStatsRef(listingId).set(
          { pendingCount: actual, reconciledAt: new Date() },
          { merge: true }
        );
      }
    }
  }

  const storedUserMap = new Map<string, number>();
  for (const d of userResStatsRes.docs) {
    storedUserMap.set(d.id, Number(d.data()?.pendingCount ?? 0));
  }
  const allBuyerIds = new Set<string>([
    ...Array.from(actualUserPending.keys()),
    ...Array.from(storedUserMap.keys()),
  ]);
  for (const uid of Array.from(allBuyerIds)) {
    const stored = storedUserMap.get(uid) ?? 0;
    const actual = actualUserPending.get(uid) ?? 0;
    if (stored !== actual) {
      report.userReservationMismatches.push({ uid, stored, actual });
      if (safeApplyFix) {
        await userReservationStatsRef(uid).set(
          { pendingCount: actual, reconciledAt: new Date() },
          { merge: true }
        );
      }
    }
  }

  return report;
}
