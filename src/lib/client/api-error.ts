/**
 * Trích xuất thông báo lỗi tiếng Việt rõ ràng nhất từ phản hồi JSON của API.
 * Ưu tiên chi tiết trường bị lỗi trong `issues[0].message` (từ ZodError của withApi)
 * thay vì chỉ hiện chuỗi chung chung "Dữ liệu không hợp lệ".
 */
export function extractApiError(
  json: unknown,
  fallback = "Thao tác thất bại. Vui lòng thử lại.",
  status?: number
): string {
  const obj = json as {
    issues?: Array<{ message?: unknown; path?: unknown }>;
    error?: unknown;
    message?: unknown;
    details?: unknown;
  } | null;

  if (Array.isArray(obj?.issues) && obj.issues.length > 0) {
    const firstMsg = obj.issues
      .map((i) => (typeof i?.message === "string" ? i.message.trim() : ""))
      .find(Boolean);
    if (firstMsg) return firstMsg;
  }

  if (typeof obj?.error === "string" && obj.error.trim()) {
    return obj.error.trim();
  }

  const nestedErr = obj?.error as { message?: unknown } | undefined;
  if (typeof nestedErr?.message === "string" && nestedErr.message.trim()) {
    return nestedErr.message.trim();
  }

  if (typeof obj?.message === "string" && obj.message.trim()) {
    return obj.message.trim();
  }

  if (typeof status === "number" && status > 0) {
    return `${fallback} (HTTP ${status})`;
  }
  return fallback;
}
