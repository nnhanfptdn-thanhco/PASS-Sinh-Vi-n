import { NextRequest, NextResponse } from "next/server";
import { requireActiveUser } from "@/lib/server/auth-guard";
import { readJson, withApi, ApiError } from "@/lib/server/http";
import { consumeRateLimit } from "@/lib/server/rate-limit";
import { FIRESTORE_ID_SCHEMA } from "@/lib/server/schemas";
import { adminDb, FieldValue } from "@/lib/firebase/admin";
import { containsContactInfo } from "@/lib/utils/contact-filter";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v instanceof Date) {
    const ms = v.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof v === "string" && v.trim()) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  const ts = v as { toMillis?: () => number } | null | undefined;
  if (typeof ts?.toMillis === "function") {
    const ms = ts.toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

const reviewSchema = z
  .object({
    reservationId: FIRESTORE_ID_SCHEMA,
    rating: z
      .number()
      .int("Đánh giá phải là số sao nguyên")
      .min(1, "Đánh giá tối thiểu 1 sao")
      .max(5, "Đánh giá tối đa 5 sao"),
    comment: z.string().max(500, "Bình luận tối đa 500 ký tự").optional(),
  })
  .strict();

export const POST = withApi(async (req: NextRequest) => {
  const auth = await requireActiveUser(req);
  const reviewerId = auth.uid;

  const body = await readJson(req);
  const { reservationId, rating, comment } = reviewSchema.parse(body);

  const trimmedComment = comment?.trim() || "";
  if (trimmedComment && containsContactInfo(trimmedComment)) {
    throw new ApiError(
      400,
      "CONTACT_INFO_FORBIDDEN",
      "Nội dung đánh giá không được chứa số điện thoại, Zalo hoặc liên kết liên hệ bên ngoài."
    );
  }

  await consumeRateLimit({
    scope: "review",
    key: reviewerId,
    limit: 10,
    windowSec: 3600,
    customMessage: "Bạn gửi đánh giá quá nhanh. Vui lòng chờ một chút.",
  });

  const resRef = adminDb.collection("reservations").doc(reservationId);
  const reviewRef = adminDb.collection("reviews").doc(`${reservationId}_${reviewerId}`);
  const reviewerRef = adminDb.collection("users").doc(reviewerId);

  // Đọc trạng thái completed của reservation NGAY TRONG transaction cùng review và target/reviewer docs
  await adminDb.runTransaction(async (tx) => {
    const resSnap = await tx.get(resRef);
    if (!resSnap.exists) {
      throw new ApiError(404, "RESERVATION_NOT_FOUND", "Không tìm thấy giao dịch.");
    }

    const resData = resSnap.data();
    if (resData?.status !== "completed") {
      throw new ApiError(
        403,
        "FORBIDDEN_NOT_COMPLETED",
        "Chỉ được gửi đánh giá sau khi giao dịch đã hoàn tất thành công."
      );
    }

    const completedAtMs = toMs(resData?.completedAt);
    if (completedAtMs === null) {
      throw new ApiError(
        400,
        "REVIEW_WINDOW_UNAVAILABLE",
        "Không xác định được thời điểm hoàn tất giao dịch để mở đánh giá."
      );
    }
    if (Date.now() - completedAtMs > 30 * 24 * 3600 * 1000) {
      throw new ApiError(
        400,
        "REVIEW_WINDOW_EXPIRED",
        "Đã quá thời hạn 30 ngày để gửi đánh giá cho giao dịch này."
      );
    }

    const isBuyer = resData?.buyerId === reviewerId;
    const isSeller = resData?.sellerId === reviewerId;
    if (!isBuyer && !isSeller) {
      throw new ApiError(403, "FORBIDDEN_NOT_PARTICIPANT", "Bạn không tham gia vào giao dịch này.");
    }

    const targetUserId = isBuyer ? (resData?.sellerId as string) : (resData?.buyerId as string);
    if (!targetUserId) {
      throw new ApiError(400, "INVALID_TARGET_USER", "Không xác định được đối phương cần đánh giá.");
    }

    const targetRef = adminDb.collection("users").doc(targetUserId);
    const [rSnap, tSnap, revSnap] = await Promise.all([
      tx.get(reviewRef),
      tx.get(targetRef),
      tx.get(reviewerRef),
    ]);

    if (rSnap.exists) {
      throw new ApiError(409, "ALREADY_REVIEWED", "Bạn đã gửi đánh giá cho giao dịch này rồi.");
    }

    const reviewerDisplayName =
      (revSnap.data()?.displayName as string | undefined)?.trim() || "Sinh viên";

    const t = tSnap.data() ?? {};
    const count = (Number(t.reviewsCount) || 0) + 1;
    const prevSum =
      Number(t.ratingSum) ||
      (Number(t.rating) || 0) * (Number(t.reviewsCount) || 0);
    const sum = prevSum + rating;

    tx.create(reviewRef, {
      reservationId,
      listingId: resData?.listingId,
      reviewerId,
      reviewerName: reviewerDisplayName,
      targetUserId,
      rating,
      comment: trimmedComment,
      createdAt: FieldValue.serverTimestamp(),
    });

    if (tSnap.exists && !targetUserId.startsWith("deleted_")) {
      tx.set(
        targetRef,
        {
          ratingSum: sum,
          reviewsCount: count,
          rating: Number((sum / count).toFixed(1)),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
  });

  return NextResponse.json({
    success: true,
    message: "Cảm ơn bạn đã gửi đánh giá! Nhận xét của bạn giúp cộng đồng sinh viên an tâm hơn.",
  });
});
