import { NextRequest, NextResponse } from "next/server";
import { ZodError, type ZodIssue } from "zod";
import { redactErrorMessage } from "@/lib/server/request-utils";

function formatZodIssueMessage(issue: ZodIssue): string {
  const code = String(issue.code || "");
  if (code === "unrecognized_keys") {
    return "Dữ liệu chứa trường không được phép.";
  }
  if (code === "invalid_type") {
    return "Kiểu dữ liệu gửi lên không hợp lệ.";
  }
  if (/^Invalid (input|enum|value|option)/i.test(issue.message)) {
    return "Giá trị nhập vào không hợp lệ.";
  }
  return issue.message;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Đọc body JSON an toàn và giới hạn kích thước (mặc định tối đa 64KB để chống DoS)
 */
export async function readJson<T = unknown>(
  req: NextRequest,
  maxBytes: number = 64 * 1024
): Promise<T> {
  const contentType = req.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Yêu cầu Content-Type application/json");
  }

  const contentLength = Number(req.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    throw new ApiError(
      413,
      "PAYLOAD_TOO_LARGE",
      `Dung lượng dữ liệu vượt quá giới hạn cho phép (${Math.round(maxBytes / 1024)}KB)`
    );
  }

  const reader = req.body?.getReader();
  if (!reader) {
    throw new ApiError(400, "EMPTY_BODY", "Thiếu nội dung yêu cầu");
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Dữ liệu gửi lên vượt quá giới hạn");
    }
    chunks.push(value);
  }

  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Định dạng JSON không hợp lệ");
  }
}

/**
 * Higher-Order Function chuẩn hóa xử lý lỗi cho Next.js Route Handlers
 */
export function withApi(
  handler: (req: NextRequest, context?: unknown) => Promise<NextResponse>
) {
  return async (req: NextRequest, context?: unknown): Promise<NextResponse> => {
    try {
      return await handler(req, context);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        const headers: Record<string, string> = {};
        if (err.status === 429 && typeof err.details === "object" && err.details && "retryAfter" in err.details) {
          headers["Retry-After"] = String((err.details as { retryAfter: number }).retryAfter);
        }
        return NextResponse.json(
          {
            error: err.message,
            code: err.code,
            details: err.details,
          },
          { status: err.status, headers }
        );
      }

      if (err instanceof ZodError) {
        const formattedErrors = err.issues.map((i) => ({
          path: i.path.join("."),
          message: formatZodIssueMessage(i),
        }));
        const primaryMessage = formattedErrors[0]?.message || "Dữ liệu không hợp lệ";
        return NextResponse.json(
          {
            error: primaryMessage,
            code: "VALIDATION_ERROR",
            issues: formattedErrors,
            details: formattedErrors,
          },
          { status: 400 }
        );
      }

      // Log server error an toàn không kèm PII / bí mật
      console.error("[API_ERROR]", redactErrorMessage(err));

      return NextResponse.json(
        {
          error: "Đã xảy ra lỗi nội bộ máy chủ. Vui lòng thử lại sau.",
          code: "INTERNAL_SERVER_ERROR",
        },
        { status: 500 }
      );
    }
  };
}
