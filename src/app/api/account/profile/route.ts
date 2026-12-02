import { NextRequest, NextResponse } from "next/server";
import { requireActiveUser } from "@/lib/server/auth-guard";
import { readJson, withApi, ApiError } from "@/lib/server/http";
import { consumeRateLimit } from "@/lib/server/rate-limit";
import { redactErrorMessage } from "@/lib/server/request-utils";
import { adminDb, adminAuth, FieldValue } from "@/lib/firebase/admin";
import {
  deleteStorageObject,
  extractCloudinaryPublicObjectPath,
  getStorageObjectMetadata,
} from "@/lib/server/storage-provider";
import { validateDisplayName } from "@/lib/utils/contact-filter";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function noStore(res: NextResponse): NextResponse {
  res.headers.set("Cache-Control", "no-store, private");
  return res;
}

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const profileUpdateSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(2, "Tên hiển thị tối thiểu 2 ký tự")
      .max(60, "Tên hiển thị tối đa 60 ký tự")
      .optional(),
    photoURL: z
      .string()
      .trim()
      .max(500, "Đường dẫn ảnh đại diện quá dài")
      .nullable()
      .optional(),
    avatarSessionId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,64}$/, "Mã phiên ảnh đại diện không hợp lệ")
      .optional(),
    notifyApp: z.boolean().optional(),
    notifyEmail: z.boolean().optional(),
  })
  .strict();

function getAllowedStorageBuckets(): string[] {
  const projectId =
    process.env.FIREBASE_PROJECT_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
    "cho-pass-sv";
  return Array.from(
    new Set(
      [
        process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
        process.env.FIREBASE_STORAGE_BUCKET,
        `${projectId}.firebasestorage.app`,
        `${projectId}.appspot.com`,
      ].filter((b): b is string => Boolean(b && b.trim()))
    )
  );
}

function extractOwnStorageAvatarPath(url: string, userId: string): string | null {
  const escapedUid = escapeRegex(userId);
  const avatarPathRe = new RegExp(
    `^public/avatars/${escapedUid}/(avatar|[A-Za-z0-9_-]{8,64})\\.(webp|jpg)$`
  );

  const cloudPath = extractCloudinaryPublicObjectPath(url, avatarPathRe);
  if (cloudPath) return cloudPath;

  const buckets = new Set(getAllowedStorageBuckets());
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.hostname !== "firebasestorage.googleapis.com") {
      return null;
    }
    const m = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(u.pathname);
    if (!m || (buckets.size > 0 && !buckets.has(m[1]))) return null;
    const objectPath = decodeURIComponent(m[2]);
    return avatarPathRe.test(objectPath) ? objectPath : null;
  } catch {
    return null;
  }
}

function isAllowedGooglePhotoUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      /^lh[3-6]\.googleusercontent\.com$/i.test(u.hostname) &&
      u.port === ""
    );
  } catch {
    return false;
  }
}

export const GET = withApi(async (req: NextRequest) => {
  const auth = await requireActiveUser(req);
  const userId = auth.uid;

  const [userSnap, privateSnap] = await Promise.all([
    adminDb.collection("users").doc(userId).get(),
    adminDb.collection("usersPrivate").doc(userId).get(),
  ]);

  const userData = userSnap.exists ? userSnap.data() || {} : {};
  const privData = privateSnap.exists ? privateSnap.data() || {} : {};

  return noStore(
    NextResponse.json({
      displayName: (userData.displayName as string) || auth.name || "",
      photoURL: (userData.photoURL as string | null) ?? null,
      notifyApp: typeof privData.notifyApp === "boolean" ? privData.notifyApp : true,
      notifyEmail: typeof privData.notifyEmail === "boolean" ? privData.notifyEmail : true,
    })
  );
});

export const POST = withApi(async (req: NextRequest) => {
  const auth = await requireActiveUser(req);
  const userId = auth.uid;

  await consumeRateLimit({
    scope: "profile_update",
    key: userId,
    limit: 10,
    windowSec: 60,
    customMessage: "Bạn thao tác quá thường xuyên. Vui lòng thử lại sau 1 phút.",
  });

  const body = await readJson(req, 16 * 1024);
  const data = profileUpdateSchema.parse(body);

  if (data.displayName !== undefined) {
    const nameCheck = validateDisplayName(data.displayName);
    if (!nameCheck.valid) {
      throw new ApiError(400, "INVALID_DISPLAY_NAME", nameCheck.error!);
    }
  }

  let storageAvatarPath: string | null = null;
  if (data.photoURL) {
    storageAvatarPath = extractOwnStorageAvatarPath(data.photoURL, userId);
    if (!storageAvatarPath && !isAllowedGooglePhotoUrl(data.photoURL)) {
      throw new ApiError(
        400,
        "INVALID_PHOTO_URL",
        "Ảnh đại diện chỉ chấp nhận từ Google hoặc tệp avatar hợp lệ trong hệ thống."
      );
    }
  }

  // Xác minh tệp ảnh đại diện mới thực sự tồn tại & đã finalize trước khi lưu vào hồ sơ
  let avatarSessionRef: FirebaseFirestore.DocumentReference | null = null;
  if (storageAvatarPath) {
    if (data.avatarSessionId) {
      avatarSessionRef = adminDb.collection("uploadSessions").doc(data.avatarSessionId);
      const sSnap = await avatarSessionRef.get();
      const sData = sSnap.exists ? sSnap.data() || {} : null;
      const uploadedPaths = Array.isArray(sData?.uploadedPaths)
        ? (sData!.uploadedPaths as string[])
        : [];
      if (
        !sData ||
        sData.ownerUid !== userId ||
        sData.kind !== "avatar" ||
        (sData.status !== "finalized" && sData.status !== "claimed") ||
        !uploadedPaths.includes(storageAvatarPath)
      ) {
        throw new ApiError(
          400,
          "AVATAR_UPLOAD_NOT_FINALIZED",
          "Ảnh đại diện chưa hoàn tất xác minh tải lên. Vui lòng thử tải lại ảnh."
        );
      }
    } else {
      const meta = await getStorageObjectMetadata(storageAvatarPath).catch(() => null);
      if (!meta || meta.sizeBytes <= 0) {
        throw new ApiError(
          400,
          "AVATAR_NOT_FOUND",
          "Không tìm thấy tệp ảnh đại diện trên hệ thống lưu trữ."
        );
      }
    }
  }

  // Đọc photoURL cũ để dọn tệp avatar cũ (theo sessionId) nếu người dùng thay/xóa ảnh đại diện
  let previousStorageAvatarPath: string | null = null;
  if (data.photoURL !== undefined) {
    const existingUserSnap = await adminDb.collection("users").doc(userId).get();
    const prevPhoto = existingUserSnap.exists ? existingUserSnap.data()?.photoURL : null;
    if (typeof prevPhoto === "string" && prevPhoto) {
      previousStorageAvatarPath = extractOwnStorageAvatarPath(prevPhoto, userId);
    }
  }

  const updates: Record<string, unknown> = {
    updatedAt: FieldValue.serverTimestamp(),
  };

  const privateUpdates: Record<string, unknown> = {};
  const authUpdates: { displayName?: string; photoURL?: string | null } = {};

  if (data.displayName !== undefined) {
    updates.displayName = data.displayName;
    authUpdates.displayName = data.displayName;
  }

  if (data.photoURL !== undefined) {
    updates.photoURL = data.photoURL || null;
    authUpdates.photoURL = data.photoURL ? data.photoURL : null;
  }

  if (data.notifyApp !== undefined) {
    privateUpdates.notifyApp = data.notifyApp;
  }
  if (data.notifyEmail !== undefined) {
    privateUpdates.notifyEmail = data.notifyEmail;
  }

  const writes: Array<Promise<unknown>> = [];
  if (data.displayName !== undefined || data.photoURL !== undefined) {
    writes.push(adminDb.collection("users").doc(userId).set(updates, { merge: true }));
  }
  if (Object.keys(privateUpdates).length > 0) {
    privateUpdates.updatedAt = FieldValue.serverTimestamp();
    writes.push(adminDb.collection("usersPrivate").doc(userId).set(privateUpdates, { merge: true }));
  }

  // Đánh dấu claimed cho uploadSession avatar để cron Phase 9 không xóa nhầm ảnh đại diện đang dùng
  if (storageAvatarPath) {
    if (avatarSessionRef) {
      writes.push(
        avatarSessionRef
          .update({
            claimed: true,
            status: "claimed",
            updatedAt: FieldValue.serverTimestamp(),
          })
          .catch(() => undefined)
      );
    } else {
      writes.push(
        adminDb
          .collection("uploadSessions")
          .where("ownerUid", "==", userId)
          .where("kind", "==", "avatar")
          .where("status", "in", ["pending", "finalized"])
          .limit(5)
          .get()
          .then(async (snap) => {
            if (snap.empty) return;
            const batch = adminDb.batch();
            for (const doc of snap.docs) {
              const allowed = Array.isArray(doc.data()?.allowedPaths)
                ? (doc.data()!.allowedPaths as string[])
                : [];
              if (allowed.includes(storageAvatarPath!)) {
                batch.update(doc.ref, {
                  claimed: true,
                  status: "claimed",
                  updatedAt: FieldValue.serverTimestamp(),
                });
              }
            }
            await batch.commit();
          })
          .catch(() => undefined)
      );
    }
  }

  await Promise.all(writes);

  // Best-effort xóa tệp ảnh đại diện cũ nếu khác tệp mới (tránh tích tụ rác Cloudinary/Storage)
  if (
    previousStorageAvatarPath &&
    previousStorageAvatarPath !== storageAvatarPath
  ) {
    await deleteStorageObject(previousStorageAvatarPath).catch(() => undefined);
  }

  let authSynced = true;
  if (Object.keys(authUpdates).length > 0) {
    try {
      await adminAuth.updateUser(userId, authUpdates);
    } catch (authErr) {
      authSynced = false;
      console.warn("Không thể đồng bộ profile sang Firebase Auth:", redactErrorMessage(authErr));
    }
  }

  return noStore(
    NextResponse.json({
      success: true,
      authSynced,
      photoURL: data.photoURL !== undefined ? data.photoURL || null : undefined,
      message: authSynced
        ? "Cập nhật hồ sơ thành công."
        : "Đã cập nhật hồ sơ công khai, đồng bộ Firebase Auth sẽ thử lại sau.",
    })
  );
});
