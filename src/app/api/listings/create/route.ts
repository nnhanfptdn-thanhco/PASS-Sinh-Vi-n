import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { requireApprovedStudent } from "@/lib/server/auth-guard";
import { readJson, withApi, ApiError } from "@/lib/server/http";
import { consumeRateLimit } from "@/lib/server/rate-limit";
import { createListingSchema } from "@/lib/server/schemas";
import { adminDb, FieldValue } from "@/lib/firebase/admin";
import { extractCloudinaryPublicObjectPath } from "@/lib/server/storage-provider";
import { normalizeVi, buildSearchTokens } from "@/lib/search/normalize";
import { containsContactInfo } from "@/lib/utils/contact-filter";
import { toPublicListingDTO } from "@/lib/services/listings";
import { sellerListingStatsRef, sellerTitleLockRef } from "@/lib/server/stats";
import { MAX_ACTIVE_LISTINGS_PER_SELLER } from "@/lib/constants/listing";
import universitiesData from "@/data/universities_vietnam.json";
import categoriesData from "@/data/categories.json";

const VALID_CATEGORY_IDS = new Set(
  (categoriesData as Array<{ id: string }>).map((c) => c.id)
);

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withApi(async (req: NextRequest) => {
  // 1. Xác thực sinh viên đã duyệt thẻ (Canonical guard + live Firestore)
  const { token, verification, userDoc } = await requireApprovedStudent(req);
  const sellerId = token.uid;

  // 2. Đọc và xác thực dữ liệu gửi lên (giới hạn 64KB vì ảnh tải trực tiếp lên Cloudinary/Storage)
  const body = await readJson(req, 64 * 1024);
  const data = createListingSchema.parse(body);

  // 3. Xử lý Idempotency
  const rawKey =
    req.headers.get("idempotency-key") ||
    data.clientRequestId ||
    data.draftId ||
    "";
  const idempotencyKey = /^[A-Za-z0-9_-]{8,100}$/.test(rawKey) ? rawKey : "";
  const idemRef = idempotencyKey
    ? adminDb.collection("idempotency").doc(`${sellerId}_${idempotencyKey}`)
    : null;

  if (idemRef) {
    const s = await idemRef.get();
    if (s.exists) {
      return NextResponse.json(s.data()?.responseBody || { success: true }, {
        status: 200,
      });
    }
  }

  // 4. Chặn số điện thoại, Zalo, link mạng xã hội trong các trường văn bản công khai (trước khi trừ rate limit)
  const publicTextFields = [
    data.title,
    data.categoryId,
    data.subcategory,
    data.condition,
    data.description,
    data.defects,
    data.brandModel,
    data.usageTime,
    data.publicMeetingPoint,
    data.shippingMethods.shipFeeNote,
    data.itemDimensions?.dimensions,
    data.itemDimensions?.weight !== undefined ? String(data.itemDimensions.weight) : undefined,
  ];

  for (const text of publicTextFields) {
    if (text && containsContactInfo(text)) {
      throw new ApiError(
        400,
        "CONTACT_INFO_IN_PUBLIC_TEXT",
        "Nội dung không được chứa số điện thoại, Zalo hoặc liên kết. Thông tin liên hệ sẽ hiện cho người mua đã xác minh."
      );
    }
  }

  const combinedPublicText = publicTextFields.filter(Boolean).join(" | ");
  if (containsContactInfo(combinedPublicText)) {
    throw new ApiError(
      400,
      "CONTACT_INFO_IN_PUBLIC_TEXT",
      "Phát hiện thông tin liên hệ được chia nhỏ giữa các trường thông tin. Vui lòng xóa trước khi đăng."
    );
  }

  // 5. Xác thực danh mục hợp lệ trước khi tiêu thụ rate limit
  if (!VALID_CATEGORY_IDS.has(data.categoryId)) {
    throw new ApiError(
      400,
      "INVALID_CATEGORY",
      "Danh mục sản phẩm không hợp lệ. Vui lòng chọn một danh mục có sẵn."
    );
  }

  // 6. Kiểm tra tính hợp lệ của ảnh (chỉ nhận URL https:// Cloudinary/Firebase của chính người bán, trích xuất logical path & draftId)
  const projectId =
    process.env.FIREBASE_PROJECT_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
    "cho-pass-sv";
  const ALLOWED_BUCKETS = new Set(
    [
      process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
      process.env.FIREBASE_STORAGE_BUCKET,
      `${projectId}.firebasestorage.app`,
      `${projectId}.appspot.com`,
    ].filter((b): b is string => Boolean(b && b.trim()))
  );
  const escapedSellerId = escapeRegex(sellerId);
  const expectedObjRe = new RegExp(
    `^public/listings/${escapedSellerId}/([A-Za-z0-9_-]{4,64})/[A-Za-z0-9_-]{4,64}\\.(webp|jpg)$`
  );

  function extractOwnListingImagePath(url: string): { path: string; draftId: string } | null {
    if (!url || typeof url !== "string") return null;
    if (url.startsWith("data:image/")) return null;

    const cloudinaryPath = extractCloudinaryPublicObjectPath(url, expectedObjRe);
    if (cloudinaryPath) {
      const m = expectedObjRe.exec(cloudinaryPath);
      if (m) return { path: cloudinaryPath, draftId: m[1] };
    }

    try {
      const u = new URL(url);
      if (u.protocol !== "https:" || u.hostname !== "firebasestorage.googleapis.com") {
        return null;
      }
      const m = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(u.pathname);
      if (!m || (ALLOWED_BUCKETS.size > 0 && !ALLOWED_BUCKETS.has(m[1]))) return null;
      const objectPath = decodeURIComponent(m[2]);
      const objMatch = expectedObjRe.exec(objectPath);
      if (!objMatch) return null;
      return { path: objectPath, draftId: objMatch[1] };
    } catch {
      return null;
    }
  }

  // Lọc trùng ảnh đồng bộ với mảng thumbs để giữ đúng thứ tự 1-1
  const seenImages = new Set<string>();
  const uniqueImages: string[] = [];
  const uniqueThumbs: string[] = [];
  const requiredUploadedPaths = new Set<string>();
  let inferredDraftId: string | null = null;

  for (let i = 0; i < data.images.length; i++) {
    const imgUrl = data.images[i];
    const parsedImg = extractOwnListingImagePath(imgUrl);
    if (!parsedImg) {
      throw new ApiError(
        400,
        "INVALID_IMAGE_URL",
        "Ảnh phải được tải lên qua hệ thống của Chợ Pass."
      );
    }
    if (inferredDraftId && inferredDraftId !== parsedImg.draftId) {
      throw new ApiError(
        400,
        "INCONSISTENT_DRAFT_ID",
        "Tất cả ảnh tin đăng phải thuộc cùng một phiên tải ảnh."
      );
    }
    inferredDraftId = parsedImg.draftId;

    const thumbUrl = data.thumbs?.[i];
    let parsedThumb: { path: string; draftId: string } | null = null;
    if (thumbUrl) {
      parsedThumb = extractOwnListingImagePath(thumbUrl);
      if (!parsedThumb || parsedThumb.draftId !== inferredDraftId) {
        throw new ApiError(
          400,
          "INVALID_IMAGE_URL",
          "Ảnh thu nhỏ phải được tải lên cùng phiên với ảnh gốc trên hệ thống của Chợ Pass."
        );
      }
    }

    if (!seenImages.has(imgUrl)) {
      seenImages.add(imgUrl);
      uniqueImages.push(imgUrl);
      requiredUploadedPaths.add(parsedImg.path);
      if (thumbUrl && parsedThumb) {
        uniqueThumbs.push(thumbUrl);
        requiredUploadedPaths.add(parsedThumb.path);
      }
    }
  }

  if (data.thumbs && data.thumbs.length > data.images.length) {
    for (let i = data.images.length; i < data.thumbs.length; i++) {
      const extraThumb = extractOwnListingImagePath(data.thumbs[i]);
      if (!extraThumb || (inferredDraftId && extraThumb.draftId !== inferredDraftId)) {
        throw new ApiError(
          400,
          "INVALID_IMAGE_URL",
          "Ảnh thu nhỏ không hợp lệ hoặc không thuộc cùng phiên tải ảnh."
        );
      }
    }
  }

  if (uniqueImages.length < 1 || !inferredDraftId) {
    throw new ApiError(
      400,
      "MIN_IMAGES_REQUIRED",
      "Tin đăng phải có tối thiểu 1 ảnh thực tế."
    );
  }

  if (data.draftId && data.draftId !== inferredDraftId) {
    throw new ApiError(
      400,
      "DRAFT_ID_MISMATCH",
      "Mã phiên tải ảnh không khớp với danh sách ảnh đã gửi."
    );
  }
  const effectiveDraftId = data.draftId || inferredDraftId;

  // 7. Rate limiting: SAU khi đã vượt qua các kiểm tra hợp lệ và idempotency
  await consumeRateLimit({
    scope: "create_listing",
    key: sellerId,
    limit: 5,
    windowSec: 3600,
    customMessage:
      "Bạn đã đăng 5 tin trong vòng 1 giờ. Vui lòng quay lại sau để đăng thêm.",
  });

  // 8. Trường học và địa phương ép buộc từ hồ sơ đã duyệt ở server
  const verifiedSchoolCode =
    (verification.schoolCode as string) ||
    (userDoc?.schoolCode as string) ||
    data.schoolCode ||
    "";

  const matchedSchool = (
    universitiesData as Array<{
      code: string;
      name: string;
      provinceCode: string;
      wardCode: string;
      campuses: Array<{ id: string; name: string }>;
    }>
  ).find((u) => u.code === verifiedSchoolCode);

  const schoolCode = verifiedSchoolCode;
  const schoolName =
    matchedSchool?.name || (verification.schoolName as string) || "";
  const provinceCode = matchedSchool?.provinceCode || data.provinceCode || "";
  const wardCode = matchedSchool?.wardCode || data.wardCode || "";
  const matchedCampus =
    (data.campusId && matchedSchool?.campuses.find((c) => c.id === data.campusId)) ||
    matchedSchool?.campuses[0];
  const campusId = matchedCampus?.id || data.campusId || "c1";
  const campusName = matchedCampus?.name || "";

  // 9. ID xác định theo (seller, draft) -> không ai squat được draftId của người khác
  const listingId = effectiveDraftId
    ? `${sellerId}_${effectiveDraftId}`
    : `l_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const listingRef = adminDb.collection("listings").doc(listingId);
  const listingPrivateRef = adminDb.collection("listingsPrivate").doc(listingId);
  const statsRef = sellerListingStatsRef(sellerId);

  const titleNormalized = normalizeVi(data.title);
  const searchTokens = buildSearchTokens(data.title, [
    data.brandModel,
    data.subcategory,
  ]);
  const titleLockRef = sellerTitleLockRef(sellerId, titleNormalized);
  const uploadSessionRef = adminDb.collection("uploadSessions").doc(effectiveDraftId);

  // 10. Thực thi Transaction nguyên tử + aggregate counter lock + đối chiếu uploadSessions
  const result = await adminDb.runTransaction(async (transaction) => {
    // ===== READ PHASE =====
    const [txIdemSnap, existingSnap, titleLockSnap, activeListingsSnap, sessionSnap] =
      await Promise.all([
        idemRef ? transaction.get(idemRef) : Promise.resolve(null),
        transaction.get(listingRef),
        transaction.get(titleLockRef),
        transaction.get(
          adminDb
            .collection("listings")
            .where("sellerId", "==", sellerId)
            .where("status", "in", ["active", "reserved"])
        ),
        transaction.get(uploadSessionRef),
      ]);

    if (txIdemSnap && txIdemSnap.exists) {
      return txIdemSnap.data()?.responseBody;
    }

    if (existingSnap.exists) {
      throw new ApiError(
        409,
        "LISTING_EXISTS",
        "Mã tin đăng này đã tồn tại trên hệ thống."
      );
    }

    // Xác minh phiên tải ảnh đã hoàn tất finalize và chứa đầy đủ đường dẫn ảnh/thumbnail gửi lên
    if (!sessionSnap.exists) {
      throw new ApiError(
        400,
        "UPLOAD_SESSION_NOT_FOUND",
        "Phiên tải ảnh không tồn tại hoặc đã hết hạn. Vui lòng tải ảnh lại trước khi đăng tin."
      );
    }
    const sessionData = sessionSnap.data() || {};
    if (sessionData.ownerUid !== sellerId || sessionData.kind !== "listing") {
      throw new ApiError(
        403,
        "UPLOAD_SESSION_FORBIDDEN",
        "Phiên tải ảnh không thuộc tài khoản của bạn hoặc không hợp lệ."
      );
    }
    if (sessionData.claimed === true || sessionData.status === "claimed") {
      throw new ApiError(
        409,
        "UPLOAD_SESSION_ALREADY_USED",
        "Phiên tải ảnh này đã được sử dụng cho một tin đăng khác."
      );
    }
    if (sessionData.status !== "finalized") {
      throw new ApiError(
        400,
        "UPLOAD_SESSION_NOT_FINALIZED",
        "Ảnh chưa hoàn tất xác nhận tải lên máy chủ. Vui lòng chờ tải ảnh xong rồi thử lại."
      );
    }
    const uploadedPaths = new Set<string>(
      Array.isArray(sessionData.uploadedPaths) ? (sessionData.uploadedPaths as string[]) : []
    );
    for (const reqPath of Array.from(requiredUploadedPaths)) {
      if (!uploadedPaths.has(reqPath)) {
        throw new ApiError(
          400,
          "IMAGE_NOT_FINALIZED",
          "Một hoặc nhiều ảnh chưa được xác minh trong phiên tải lên. Vui lòng tải lại ảnh."
        );
      }
    }

    // Tự phục hồi bộ đếm activeCount dựa trên truy vấn thực tế trong transaction
    const currentActiveCount = activeListingsSnap.size;

    if (currentActiveCount >= MAX_ACTIVE_LISTINGS_PER_SELLER) {
      throw new ApiError(
        429,
        "MAX_SLOTS_REACHED",
        `Bạn đang có ${currentActiveCount} tin đang hoạt động. Mỗi tài khoản chỉ được mở tối đa ${MAX_ACTIVE_LISTINGS_PER_SELLER} tin cùng lúc.`
      );
    }

    if (titleLockSnap.exists) {
      throw new ApiError(
        409,
        "DUPLICATE_TITLE",
        "Bạn đã có một tin đăng tương tự đang hoạt động. Vui lòng không đăng tin trùng lặp."
      );
    }

    for (const doc of activeListingsSnap.docs) {
      const activeData = doc.data();
      const existingTitleNorm = normalizeVi(activeData.title as string);

      const isExactDuplicate = existingTitleNorm === titleNormalized;
      const isSubDuplicate =
        titleNormalized.length >= 15 &&
        existingTitleNorm.length >= 15 &&
        (existingTitleNorm.includes(titleNormalized) ||
          titleNormalized.includes(existingTitleNorm));

      if (isExactDuplicate || isSubDuplicate) {
        throw new ApiError(
          409,
          "DUPLICATE_TITLE",
          "Bạn đã có một tin đăng tương tự đang hoạt động. Vui lòng không đăng tin trùng lặp."
        );
      }
    }

    // ===== WRITE PHASE =====
    const coverImage = uniqueImages[0];
    const thumbs =
      uniqueThumbs.length === uniqueImages.length && uniqueThumbs.length > 0
        ? uniqueThumbs
        : undefined;
    const coverThumb = thumbs?.[0] || coverImage;

    const publicListingData: Record<string, unknown> = {
      id: listingId,
      sellerId,
      title: data.title,
      titleNormalized,
      searchTokens,
      categoryId: data.categoryId,
      subcategory: data.subcategory || null,
      condition: data.condition,
      brandModel: data.brandModel || null,
      usageTime: data.usageTime || null,
      defects: data.defects || null,
      noDefects: Boolean(data.noDefects),
      description: data.description || "",
      price: data.price,
      originalPrice: data.originalPrice || null,
      negotiationType: data.negotiationType,
      urgentPass: Boolean(data.urgentPass),
      passDeadline: data.passDeadline,
      schoolCode,
      schoolName,
      campusId,
      campusName,
      provinceCode,
      wardCode,
      publicMeetingPoint: data.publicMeetingPoint,
      shippingMethods: data.shippingMethods,
      itemDimensions: data.itemDimensions || null,
      images: uniqueImages,
      thumbs: thumbs || null,
      coverImage,
      coverThumb,
      status: "active",
      viewsCount: 0,
      favoritesCount: 0,
      chatsCount: 0,
      clientRequestId: idempotencyKey || null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };

    const privateListingData = {
      listingId,
      sellerId,
      exactAddress: data.exactAddress || "",
      detailedSchedule: data.detailedSchedule || "",
      confirmedBuyerId: null,
      confirmedReservationId: null,
      confirmedUntil: null,
      createdAt: FieldValue.serverTimestamp(),
    };

    transaction.set(listingRef, publicListingData);
    transaction.set(listingPrivateRef, privateListingData);
    transaction.set(
      statsRef,
      {
        activeCount: currentActiveCount + 1,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    transaction.create(titleLockRef, {
      listingId,
      sellerId,
      titleNormalized,
      createdAt: FieldValue.serverTimestamp(),
    });

    transaction.update(uploadSessionRef, {
      claimed: true,
      listingId,
      status: "claimed",
      updatedAt: FieldValue.serverTimestamp(),
    });

    const rawDto = toPublicListingDTO(publicListingData, listingId);
    const dto = JSON.parse(JSON.stringify(rawDto));
    const responsePayload = {
      success: true,
      listingId,
      listing: dto,
    };

    if (idemRef) {
      transaction.create(idemRef, {
        responseBody: responsePayload,
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
      });
    }

    return responsePayload;
  });

  return NextResponse.json(result, { status: 200 });
});
