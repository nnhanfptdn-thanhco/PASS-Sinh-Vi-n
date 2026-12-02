import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/server/auth-guard";
import { withApi, readJson, ApiError } from "@/lib/server/http";
import { assertAdminSdkReady } from "@/lib/server/admin-ready";
import { consumeRateLimit } from "@/lib/server/rate-limit";
import { FIRESTORE_ID_SCHEMA } from "@/lib/server/schemas";
import { rejectDuplicateQueryParams } from "@/lib/server/request-utils";
import { sellerListingStatsRef, sellerTitleLockRef } from "@/lib/server/stats";
import { normalizeVi } from "@/lib/search/normalize";
import { adminDb, FieldValue } from "@/lib/firebase/admin";

function toLeaseMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const ts = v as { toMillis?: () => number } | null | undefined;
  return typeof ts?.toMillis === "function" ? ts.toMillis() : 0;
}

function sanitizeQueueDocData(col: DlqCollection, raw: Record<string, unknown>): Record<string, unknown> {
  if (col === "pendingDeletions" && "studentIdHash" in raw) {
    const rest = { ...raw };
    const hasHash = Boolean(rest.studentIdHash);
    delete rest.studentIdHash;
    return { ...rest, hasStudentIdHash: hasHash };
  }
  return raw;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DLQ_COLLECTIONS = [
  "pendingDeletions",
  "claimsSyncJobs",
  "storageCleanupJobs",
  "listingOperationJobs",
] as const;

type DlqCollection = (typeof DLQ_COLLECTIONS)[number];

const dlqActionSchema = z
  .object({
    collection: z.enum(DLQ_COLLECTIONS),
    docId: FIRESTORE_ID_SCHEMA,
    action: z.enum(["replay", "quarantine"]),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

function noStore(res: NextResponse): NextResponse {
  res.headers.set("Cache-Control", "no-store, private");
  return res;
}

export const GET = withApi(async (req: NextRequest) => {
  assertAdminSdkReady();
  const admin = await requireAdmin(req);
  await consumeRateLimit({
    scope: "admin_dlq_read",
    key: admin.uid,
    limit: 60,
    windowSec: 600,
  });

  const sp = new URL(req.url).searchParams;
  rejectDuplicateQueryParams(sp, ["limit", "collection"]);
  const limit = Math.min(50, Math.max(1, Number.parseInt(sp.get("limit") || "25", 10) || 25));
  const filterCol = sp.get("collection") as DlqCollection | null;

  if (filterCol && !DLQ_COLLECTIONS.includes(filterCol)) {
    throw new ApiError(400, "INVALID_COLLECTION", "Tên hàng đợi DLQ không hợp lệ.");
  }

  const targetCollections = filterCol ? [filterCol] : [...DLQ_COLLECTIONS];

  const [alertsSnap, ...queueSnaps] = await Promise.all([
    adminDb.collection("deadLetterAlerts").where("status", "==", "open").limit(limit).get(),
    ...targetCollections.map((col) =>
      adminDb.collection(col).where("deadLetter", "==", true).limit(limit).get()
    ),
  ]);

  const queues: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = {};
  targetCollections.forEach((col, i) => {
    queues[col] = queueSnaps[i].docs.map((d) => ({
      id: d.id,
      data: sanitizeQueueDocData(col, (d.data() || {}) as Record<string, unknown>),
    }));
  });

  return noStore(
    NextResponse.json({
      success: true,
      openAlerts: alertsSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      queues,
    })
  );
});

export const POST = withApi(async (req: NextRequest) => {
  assertAdminSdkReady();
  const admin = await requireAdmin(req);
  await consumeRateLimit({
    scope: "admin_dlq_action",
    key: admin.uid,
    limit: 30,
    windowSec: 600,
  });

  const body = await readJson(req, 16 * 1024);
  const data = dlqActionSchema.parse(body);

  const jobRef = adminDb.collection(data.collection).doc(data.docId);
  const alertId = `${data.collection}_${data.docId}`.slice(0, 120);
  const alertRef = adminDb.collection("deadLetterAlerts").doc(alertId);

  await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(jobRef);
    if (!snap.exists) {
      throw new ApiError(404, "DLQ_JOB_NOT_FOUND", "Không tìm thấy job trong hàng đợi.");
    }

    const jobData = (snap.data() || {}) as Record<string, unknown>;
    const nowMs = Date.now();
    const leaseMs = toLeaseMs(jobData.leaseUntil);

    if (data.action === "replay") {
      if (jobData.status === "completed") {
        throw new ApiError(
          409,
          "JOB_ALREADY_COMPLETED",
          "Job này đã hoàn tất thành công và không thể replay lại."
        );
      }
      if (jobData.deadLetter !== true && jobData.status !== "quarantined") {
        throw new ApiError(
          409,
          "JOB_NOT_IN_DLQ",
          "Chỉ có thể replay các job đang nằm trong dead-letter hoặc đã bị cách ly (quarantined)."
        );
      }
      if (leaseMs > nowMs) {
        throw new ApiError(
          409,
          "JOB_LEASE_ACTIVE",
          "Job này đang được một worker khác xử lý (lease còn hiệu lực). Vui lòng thử lại sau."
        );
      }

      tx.update(jobRef, {
        deadLetter: false,
        status: "pending",
        attempts: 0,
        nextAttemptAt: new Date(),
        leaseOwner: null,
        leaseUntil: null,
        replayedBy: admin.uid,
        replayedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.set(
        alertRef,
        {
          status: "replayed",
          resolvedBy: admin.uid,
          resolvedNote: data.note || null,
          resolvedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return;
    }

    // action === "quarantine"
    if (jobData.status === "completed") {
      throw new ApiError(
        409,
        "JOB_ALREADY_COMPLETED",
        "Job này đã hoàn tất thành công và không cần cách ly."
      );
    }

    // Nếu cách ly một listingOperationJob, đọc listing (+ stats/titleLock nếu cần chốt sold) trước khi ghi
    let listingSnap: FirebaseFirestore.DocumentSnapshot | null = null;
    let sellerStatsSnap: FirebaseFirestore.DocumentSnapshot | null = null;
    let titleLockSnap: FirebaseFirestore.DocumentSnapshot | null = null;
    let listingRef: FirebaseFirestore.DocumentReference | null = null;
    let sellerStatsRef: FirebaseFirestore.DocumentReference | null = null;
    let titleLockRef: FirebaseFirestore.DocumentReference | null = null;

    if (
      data.collection === "listingOperationJobs" &&
      typeof jobData.listingId === "string" &&
      jobData.listingId
    ) {
      listingRef = adminDb.collection("listings").doc(jobData.listingId);
      listingSnap = await tx.get(listingRef);
      if (
        listingSnap.exists &&
        listingSnap.data()?.activeJobId === data.docId &&
        jobData.type === "complete" &&
        listingSnap.data()?.status === "reserved"
      ) {
        const sellerId = String(jobData.sellerId || listingSnap.data()?.sellerId || "");
        const titleNorm =
          String(jobData.titleNormalized || listingSnap.data()?.titleNormalized || "") ||
          normalizeVi(String(listingSnap.data()?.title || ""));
        if (sellerId) {
          sellerStatsRef = sellerListingStatsRef(sellerId);
          titleLockRef = titleNorm ? sellerTitleLockRef(sellerId, titleNorm) : null;
          const [sSnap, lockSnap] = await Promise.all([
            tx.get(sellerStatsRef),
            titleLockRef ? tx.get(titleLockRef) : Promise.resolve(null),
          ]);
          sellerStatsSnap = sSnap;
          titleLockSnap = lockSnap;
        }
      }
    }

    tx.update(jobRef, {
      deadLetter: true,
      status: "quarantined",
      nextAttemptAt: null,
      leaseOwner: null,
      leaseUntil: null,
      quarantinedBy: admin.uid,
      quarantineNote: data.note || null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.set(
      alertRef,
      {
        status: "quarantined",
        resolvedBy: admin.uid,
        resolvedNote: data.note || null,
        resolvedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (listingRef && listingSnap?.exists && listingSnap.data()?.activeJobId === data.docId) {
      const lstUpdate: Record<string, unknown> = {
        operationStatus: FieldValue.delete(),
        activeJobId: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      // Nếu job là `complete` (reservation đã chốt completed & xóa confirmedBuyerId) mà listing vẫn là `reserved`,
      // chuyển thẳng sang `sold` và giải phóng slot/titleLock để tránh deadlock vĩnh viễn ở trạng thái `reserved`.
      if (jobData.type === "complete" && listingSnap.data()?.status === "reserved") {
        lstUpdate.status = "sold";
        lstUpdate.soldAt = FieldValue.serverTimestamp();
        if (sellerStatsRef) {
          const curActive = sellerStatsSnap?.exists
            ? Math.max(0, Number(sellerStatsSnap.data()?.activeCount ?? 0))
            : 0;
          tx.set(
            sellerStatsRef,
            {
              activeCount: Math.max(0, curActive - 1),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
        if (
          titleLockRef &&
          titleLockSnap?.exists &&
          titleLockSnap.data()?.listingId === jobData.listingId
        ) {
          tx.delete(titleLockRef);
        }
      }
      tx.update(listingRef, lstUpdate);
    }
  });

  await adminDb.collection("adminLogs").add({
    action: data.action === "replay" ? "DLQ_REPLAY_JOB" : "DLQ_QUARANTINE_JOB",
    adminUid: admin.uid,
    adminEmail: admin.email || "admin",
    targetCollection: data.collection,
    targetDocId: data.docId,
    note: data.note || null,
    timestamp: FieldValue.serverTimestamp(),
  });

  return noStore(
    NextResponse.json({
      success: true,
      collection: data.collection,
      docId: data.docId,
      action: data.action,
      message:
        data.action === "replay"
          ? "Đã đưa job trở lại hàng đợi thực thi."
          : "Đã cách ly job vào trạng thái quarantined.",
    })
  );
});
