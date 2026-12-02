import { adminDb } from "@/lib/firebase/admin";
import { ApiError } from "./http";
import { redactErrorMessage } from "./request-utils";

export interface RateLimitOptions {
  scope:
    | "contact_view"
    | "create_listing"
    | "submit_verification"
    | "create_conversation"
    | "auth_bootstrap"
    | "report"
    | "appeal"
    | "favorite_toggle"
    | "review"
    | "search_listings"
    | "profile_update"
    | "export_data"
    | (string & {});
  key: string;
  limit: number;
  windowSec: number;
  customMessage?: string;
}

/**
 * Giới hạn tần suất lưu bền bằng Firestore Transaction (An toàn 100% trên Vercel Serverless)
 * Tránh hoàn toàn việc mất cache in-memory khi cold-start.
 */
export async function consumeRateLimit({
  scope,
  key,
  limit,
  windowSec,
  customMessage,
}: RateLimitOptions): Promise<{ count: number; remaining: number; resetAt: number }> {
  const now = Date.now();
  const windowMs = windowSec * 1000;
  const windowIndex = Math.floor(now / windowMs);
  const safeScope = String(scope || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
  const safeKey = String(key || "unknown").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120);
  const docId = `${safeScope}_${safeKey}_${windowIndex}`;

  const windowExpiresAt = new Date((windowIndex + 1) * windowMs);
  const retryAfter = Math.max(1, Math.ceil(((windowIndex + 1) * windowMs - now) / 1000));

  const runTx = async () => {
    const rateLimitRef = adminDb.collection("rateLimits").doc(docId);

    return await adminDb.runTransaction(async (transaction) => {
      const snap = await transaction.get(rateLimitRef);

      let count = 0;
      if (snap.exists) {
        count = (snap.data()?.count as number) || 0;
      }

      if (count >= limit) {
        const msg =
          customMessage ||
          `Bạn đã thao tác quá nhanh. Giới hạn tối đa ${limit} lần mỗi chu kỳ. Vui lòng thử lại sau ${retryAfter} giây.`;
        throw new ApiError(429, "RATE_LIMIT_EXCEEDED", msg, { retryAfter });
      }

      const nextCount = count + 1;
      transaction.set(
        rateLimitRef,
        {
          scope: safeScope,
          key: safeKey,
          count: nextCount,
          expiresAt: windowExpiresAt,
          windowExpiresAt,
          updatedAt: new Date(),
        },
        { merge: true }
      );

      return {
        count: nextCount,
        remaining: Math.max(0, limit - nextCount),
        resetAt: windowExpiresAt.getTime(),
      };
    });
  };

  try {
    if (
      !adminDb ||
      typeof adminDb.collection !== "function" ||
      typeof adminDb.runTransaction !== "function"
    ) {
      throw new Error("adminDb is not configured or missing runTransaction");
    }

    try {
      return await runTx();
    } catch (firstErr: unknown) {
      if (firstErr instanceof ApiError) throw firstErr;
      const errCode = (firstErr as { code?: number | string })?.code;
      const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr || "");
      // Thử lại 1 lần ngắn khi gặp tranh chấp transaction Firestore (ABORTED / code 10)
      if (errCode === 10 || errCode === "aborted" || /ABORTED|contention/i.test(errMsg)) {
        return await runTx();
      }
      throw firstErr;
    }
  } catch (err: unknown) {
    if (err instanceof ApiError) {
      throw err;
    }
    console.error("[RATE_LIMIT_ERROR] Lỗi hệ thống rate limit (Fail-Closed):", redactErrorMessage(err));
    throw new ApiError(
      503,
      "RATE_LIMIT_UNAVAILABLE",
      "Dịch vụ giới hạn tần suất tạm thời không khả dụng. Vui lòng thử lại sau."
    );
  }
}
