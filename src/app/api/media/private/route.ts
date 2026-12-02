import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { withApi, ApiError } from "@/lib/server/http";
import { consumeRateLimit } from "@/lib/server/rate-limit";
import {
  getTrustedClientIp,
  redactErrorMessage,
  rejectDuplicateQueryParams,
} from "@/lib/server/request-utils";
import {
  fetchPrivateCloudinaryImage,
  verifyPrivateMediaToken,
} from "@/lib/server/storage-provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withApi(async (req: NextRequest) => {
  const sp = new URL(req.url).searchParams;
  rejectDuplicateQueryParams(sp, ["t"]);
  const token = sp.get("t") || "";

  const verified = verifyPrivateMediaToken(token);
  if (!verified.valid) {
    return NextResponse.json(
      { error: "Liên kết ảnh riêng tư không hợp lệ hoặc đã hết hạn.", code: verified.reason },
      {
        status: 403,
        headers: {
          "Cache-Control": "no-store, private",
          "X-Content-Type-Options": "nosniff",
        },
      }
    );
  }

  const clientIp = getTrustedClientIp(req);
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
  await consumeRateLimit({
    scope: "private_media_read",
    key: `${clientIp}_${tokenHash}`,
    limit: 60,
    windowSec: 300,
    customMessage: "Bạn tải ảnh riêng tư quá nhiều lần. Vui lòng thử lại sau ít phút.",
  });

  try {
    const media = await fetchPrivateCloudinaryImage(verified.path);
    if (!media) {
      return NextResponse.json(
        { error: "Không tìm thấy tệp ảnh riêng tư." },
        {
          status: 404,
          headers: {
            "Cache-Control": "no-store, private",
            "X-Content-Type-Options": "nosniff",
          },
        }
      );
    }

    const headers: Record<string, string> = {
      "Content-Type": media.contentType,
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
    if (media.contentLength) {
      headers["Content-Length"] = String(media.contentLength);
    }

    return new NextResponse(media.body, {
      status: 200,
      headers,
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error("[PRIVATE_MEDIA_PROXY] fetch failed:", redactErrorMessage(err));
    return NextResponse.json(
      { error: "Không thể tải tệp ảnh riêng tư lúc này." },
      {
        status: 502,
        headers: {
          "Cache-Control": "no-store, private",
          "X-Content-Type-Options": "nosniff",
        },
      }
    );
  }
});
