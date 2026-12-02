import { NextRequest, NextResponse } from "next/server";
import { requireActiveUser } from "@/lib/server/auth-guard";
import { readJson, withApi, ApiError } from "@/lib/server/http";
import { consumeRateLimit } from "@/lib/server/rate-limit";
import { adminDb, FieldValue } from "@/lib/firebase/admin";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const reportSchema = z
  .object({
    targetType: z.enum(["listing", "user", "conversation"]),
    targetId: z.string().regex(ID_RE, "targetId không hợp lệ"),
    reason: z.enum(["scam", "wrong_description", "banned_goods", "duplicate", "spam", "other"]),
    details: z.string().max(1000).optional(),
    // Tương thích client cũ: được chấp nhận nhưng BỊ BỎ QUA. Bằng chứng luôn do server lấy.
    attachedMessages: z.unknown().optional(),
  })
  .strict();

export const POST = withApi(async (req: NextRequest) => {
  const auth = await requireActiveUser(req);
  const reporterId = auth.uid;
  const { targetType, targetId, reason, details } = reportSchema.parse(await readJson(req));

  if (targetType === "user" && targetId === reporterId) {
    throw new ApiError(400, "CANNOT_REPORT_SELF", "Bạn không thể tự báo cáo chính mình.");
  }

  await consumeRateLimit({
    scope: "report",
    key: reporterId,
    limit: 10,
    windowSec: 3600,
    customMessage: "Bạn đã gửi báo cáo quá nhiều lần trong 1 giờ qua. Vui lòng thử lại sau.",
  });

  let reportedUserId: string | null = null;
  let evidence: Array<{
    id: string;
    senderId: string;
    type: string;
    text: string;
    attachmentPath: string | null;
    createdAtMs: number | null;
  }> = [];

  if (targetType === "listing") {
    const snap = await adminDb.collection("listings").doc(targetId).get();
    if (!snap.exists) throw new ApiError(404, "TARGET_NOT_FOUND", "Tin đăng được báo cáo không tồn tại.");
    reportedUserId = (snap.data()?.sellerId as string) || null;
    if (reportedUserId === reporterId) {
      throw new ApiError(400, "CANNOT_REPORT_SELF", "Bạn không thể báo cáo tin đăng của chính mình.");
    }
  } else if (targetType === "user") {
    const snap = await adminDb.collection("users").doc(targetId).get();
    if (!snap.exists) throw new ApiError(404, "TARGET_NOT_FOUND", "Người dùng được báo cáo không tồn tại.");
    reportedUserId = targetId;
  } else {
    const convRef = adminDb.collection("conversations").doc(targetId);
    const convSnap = await convRef.get();
    if (!convSnap.exists) throw new ApiError(404, "TARGET_NOT_FOUND", "Hội thoại được báo cáo không tồn tại.");
    const participantIds = (convSnap.data()?.participantIds as string[]) || [];
    if (!participantIds.includes(reporterId)) {
      throw new ApiError(403, "NOT_PARTICIPANT", "Bạn không thuộc hội thoại này nên không thể báo cáo.");
    }
    reportedUserId = participantIds.find((id) => id !== reporterId) ?? null;
    const msgSnap = await convRef.collection("messages").orderBy("createdAt", "desc").limit(20).get();
    evidence = msgSnap.docs
      .map((d) => {
        const m = d.data();
        return {
          id: d.id,
          senderId: String(m.senderId || ""),
          type: String(m.type || "text"),
          text: String(m.text || "").slice(0, 1000),
          attachmentPath: typeof m.attachmentPath === "string" ? m.attachmentPath : null,
          createdAtMs: m.createdAt?.toMillis?.() ?? null,
        };
      })
      .reverse();
  }

  // Cho phép báo cáo lại nếu báo cáo trước đó đã được xử lý xong, nhưng chặn spam khi đang có báo cáo pending
  const reportRef = adminDb.collection("reports").doc();
  const lockDocId = `${reporterId}_${targetType}_${targetId}`;
  const legacyReportRef = adminDb.collection("reports").doc(lockDocId);

  await adminDb.runTransaction(async (tx) => {
    const [existingPendingSnap, legacySnap] = await Promise.all([
      tx.get(
        adminDb
          .collection("reports")
          .where("reporterId", "==", reporterId)
          .where("targetType", "==", targetType)
          .where("targetId", "==", targetId)
          .where("status", "==", "pending")
          .limit(1)
      ),
      tx.get(legacyReportRef),
    ]);

    if (!existingPendingSnap.empty) {
      throw new ApiError(409, "ALREADY_REPORTED", "Bạn đã gửi báo cáo cho mục này và đang chờ xét duyệt.");
    }
    if (legacySnap.exists && legacySnap.data()?.status === "pending") {
      throw new ApiError(409, "ALREADY_REPORTED", "Bạn đã gửi báo cáo cho mục này và đang chờ xét duyệt.");
    }

    tx.create(reportRef, {
      id: reportRef.id,
      reporterId,
      reportedUserId,
      targetType,
      targetId,
      reason,
      details: details || "",
      evidence, // chuẩn tên trường `evidence` khớp với account-purge pseudonymization
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return NextResponse.json({
    success: true,
    message: "Cảm ơn bạn đã báo cáo. Đội ngũ quản trị viên sẽ kiểm tra và xử lý trong thời gian sớm nhất.",
  });
});
