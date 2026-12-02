import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/server/auth-guard";
import { readJson, withApi, ApiError } from "@/lib/server/http";
import { consumeRateLimit } from "@/lib/server/rate-limit";
import { FIRESTORE_ID_SCHEMA } from "@/lib/server/schemas";
import { isPastDeadline } from "@/lib/utils/date";
import { adminDb, FieldValue } from "@/lib/firebase/admin";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const favoriteToggleSchema = z
  .object({
    listingId: FIRESTORE_ID_SCHEMA,
  })
  .strict();

const MAX_FAVORITES_PER_USER = 200;

export const GET = withApi(async (req: NextRequest) => {
  const auth = await requireAuth(req);
  await consumeRateLimit({
    scope: "favorites_read",
    key: auth.uid,
    limit: 120,
    windowSec: 60,
    customMessage: "Bạn tải danh sách yêu thích quá nhanh. Vui lòng thử lại sau giây lát.",
  });

  let docs: FirebaseFirestore.QueryDocumentSnapshot[];
  try {
    const snap = await adminDb
      .collection("favorites")
      .where("userId", "==", auth.uid)
      .orderBy("createdAt", "desc")
      .limit(MAX_FAVORITES_PER_USER)
      .get();
    docs = snap.docs;
  } catch (err: unknown) {
    const msg = String(err || "");
    if (msg.includes("requires an index") || msg.includes("FAILED_PRECONDITION")) {
      const snap = await adminDb
        .collection("favorites")
        .where("userId", "==", auth.uid)
        .limit(MAX_FAVORITES_PER_USER)
        .get();
      docs = snap.docs;
    } else {
      throw err;
    }
  }

  const listingIds = docs
    .map((d) => String(d.data()?.listingId || ""))
    .filter(Boolean);

  return NextResponse.json(
    {
      success: true,
      listingIds,
    },
    {
      headers: {
        "Cache-Control": "no-store, private",
      },
    }
  );
});

export const POST = withApi(async (req: NextRequest) => {
  const auth = await requireAuth(req);
  const userId = auth.uid;

  const body = await readJson(req);
  const { listingId } = favoriteToggleSchema.parse(body);

  await consumeRateLimit({
    scope: "favorite_toggle",
    key: userId,
    limit: 60,
    windowSec: 60,
    customMessage: "Thao tác quá nhanh, vui lòng chờ trong giây lát.",
  });

  const favDocId = `${userId}_${listingId}`;
  const favRef = adminDb.collection("favorites").doc(favDocId);
  const listingRef = adminDb.collection("listings").doc(listingId);

  const result = await adminDb.runTransaction(async (transaction) => {
    const listingSnap = await transaction.get(listingRef);
    if (!listingSnap.exists) {
      throw new ApiError(404, "LISTING_NOT_FOUND", "Tin đăng không tồn tại.");
    }

    const listingData = listingSnap.data() || {};
    const favSnap = await transaction.get(favRef);
    const isCurrentlyFavorited = favSnap.exists;

    if (isCurrentlyFavorited) {
      // Luôn cho phép hủy yêu thích kể cả khi tin đã hết hạn hay bị ẩn
      transaction.delete(favRef);
      const currentCount = Number(listingData.favoritesCount) || 0;
      if (currentCount > 0) {
        transaction.update(listingRef, {
          favoritesCount: FieldValue.increment(-1),
        });
      }
      return { favorited: false, message: "Đã xóa khỏi danh sách yêu thích." };
    } else {
      // Chỉ cho yêu thích tin active hoặc reserved, còn hạn và không đang xử lý operationStatus
      const passDeadline = String(listingData.passDeadline || "");
      if (
        (listingData.status !== "active" && listingData.status !== "reserved") ||
        Boolean(listingData.operationStatus) ||
        (passDeadline && isPastDeadline(passDeadline))
      ) {
        throw new ApiError(
          400,
          "LISTING_NOT_AVAILABLE",
          "Chỉ có thể lưu yêu thích tin đăng đang hiển thị hoặc đang giữ chỗ còn hiệu lực."
        );
      }

      // Kiểm tra trần 200 tin yêu thích mỗi tài khoản để đồng bộ với GET limit(200)
      const existingFavsSnap = await transaction.get(
        adminDb.collection("favorites").where("userId", "==", userId).limit(MAX_FAVORITES_PER_USER)
      );
      if (existingFavsSnap.size >= MAX_FAVORITES_PER_USER) {
        throw new ApiError(
          429,
          "FAVORITES_LIMIT_REACHED",
          `Bạn đã đạt giới hạn tối đa ${MAX_FAVORITES_PER_USER} tin yêu thích. Vui lòng bỏ bớt tin cũ trước khi lưu thêm.`
        );
      }

      transaction.set(favRef, {
        id: favDocId,
        userId,
        listingId,
        createdAt: FieldValue.serverTimestamp(),
      });
      transaction.update(listingRef, {
        favoritesCount: FieldValue.increment(1),
      });
      return { favorited: true, message: "Đã lưu vào danh sách yêu thích!" };
    }
  });

  return NextResponse.json({
    success: true,
    ...result,
  });
});
