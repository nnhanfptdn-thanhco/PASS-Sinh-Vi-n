import { describe, it, expect } from "vitest";
import { extractApiError } from "@/lib/client/api-error";
import { createListingSchema } from "@/lib/server/schemas";
import { MAX_PASS_DEADLINE_DAYS } from "@/lib/constants/listing";
import { addDaysVN, todayVN } from "@/lib/utils/date";
import { validateDisplayName } from "@/lib/utils/contact-filter";
import { buildGeminiGenerationConfig } from "@/lib/ai/provider";
import { createRollingSecretRedactor } from "@/lib/ai/prompt";
import { validateManageListingAction } from "@/lib/domain/listing-status";

describe("Full Audit Fixes Regressions", () => {
  it("extractApiError ưu tiên issues[0].message thay vì error chung chung và hỗ trợ các định dạng lỗi", () => {
    expect(
      extractApiError(
        {
          error: "Dữ liệu không hợp lệ",
          issues: [{ message: "Hạn pass phải nằm trong khoảng từ hôm nay đến tối đa 60 ngày tới" }],
        },
        "Lỗi mặc định",
        400
      )
    ).toBe("Hạn pass phải nằm trong khoảng từ hôm nay đến tối đa 60 ngày tới");

    expect(extractApiError({ error: "Lỗi nghiệp vụ cụ thể" }, "Mặc định", 409)).toBe(
      "Lỗi nghiệp vụ cụ thể"
    );

    expect(extractApiError({ error: { message: "Nested error msg" } }, "Mặc định", 500)).toBe(
      "Nested error msg"
    );

    expect(extractApiError({ message: "Top-level message" }, "Mặc định", 400)).toBe(
      "Top-level message"
    );

    expect(extractApiError(null, "Thao tác thất bại.", 503)).toBe(
      "Thao tác thất bại. (HTTP 503)"
    );
  });

  it("createListingSchema đồng bộ MAX_PASS_DEADLINE_DAYS = 60, shippingMethods >= 1 và originalPrice >= price", () => {
    expect(MAX_PASS_DEADLINE_DAYS).toBe(60);
    const today = todayVN();

    const basePayload = {
      title: "Bàn phím cơ Logitech còn bảo hành chính hãng",
      categoryId: "do-cong-nghe",
      condition: "like_new",
      price: 500_000,
      originalPrice: 1_200_000,
      passDeadline: addDaysVN(today, 60),
      shippingMethods: { pickup: true },
      images: ["https://res.cloudinary.com/edlaa8go/image/upload/v1/public/listings/u/d/i_1.webp"],
    };

    expect(() => createListingSchema.parse(basePayload)).not.toThrow();

    expect(() =>
      createListingSchema.parse({
        ...basePayload,
        passDeadline: addDaysVN(today, 61),
      })
    ).toThrow();

    expect(() =>
      createListingSchema.parse({
        ...basePayload,
        shippingMethods: {
          pickup: false,
          sellerDelivery: false,
          carrierShipping: false,
          campusDelivery: false,
        },
      })
    ).toThrow();

    expect(() =>
      createListingSchema.parse({
        ...basePayload,
        originalPrice: 400_000,
      })
    ).toThrow();
  });

  it("validateDisplayName không chặn oan tên tiếng Việt như 'Hồ Trọng Nhân' nhưng vẫn chặn tên giả mạo BQT", () => {
    expect(validateDisplayName("Hồ Trọng Nhân")).toEqual({ valid: true });
    expect(validateDisplayName("Hồ Trọng")).toEqual({ valid: true });

    const spoof = validateDisplayName("Hỗ trợ viên Chợ Pass");
    expect(spoof.valid).toBe(false);
  });

  it("buildGeminiGenerationConfig cấu hình maxOutputTokens = 1500 và tắt thinkingBudget cho Gemini 2.5", () => {
    const cfg25 = buildGeminiGenerationConfig("gemini-2.5-flash");
    expect(cfg25.maxOutputTokens).toBe(1500);
    expect(cfg25.thinkingConfig).toEqual({ thinkingBudget: 0 });

    const cfg20 = buildGeminiGenerationConfig("gemini-2.0-flash");
    expect(cfg20.maxOutputTokens).toBe(1500);
    expect(cfg20.thinkingConfig).toBeUndefined();
  });

  it("createRollingSecretRedactor che toàn bộ khối PEM PRIVATE KEY bị tách qua nhiều chunk và token sk-*", () => {
    const redactor = createRollingSecretRedactor(48);
    const out1 = redactor.push("Header text -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqh");
    const out2 = redactor.push("kiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQSecretMiddleLine\n");
    const out3 = redactor.push("-----END PRIVATE KEY----- và token sk-projAbCdEfGhIjKlMnOpQrStUvWx");
    const out4 = redactor.flush();
    const combined = `${out1}${out2}${out3}${out4}`;

    expect(combined).not.toContain("MIIEvQIBADANBgkqh");
    expect(combined).not.toContain("SecretMiddleLine");
    expect(combined).not.toContain("sk-projAbCdEfGhIjKlMnOpQrStUvWx");
    expect(combined).toContain("[PRIVATE_KEY_REDACTED]");
    expect(combined).toContain("[KEY_REDACTED]");
  });

  it("validateManageListingAction cho phép Admin renew tin hidden_by_admin và từ chối seller thường", () => {
    const future = addDaysVN(todayVN(), 10);

    expect(
      validateManageListingAction("renew", {
        currentStatus: "hidden_by_admin",
        passDeadline: future,
        isAdmin: true,
      })
    ).toEqual({ valid: true });

    const nonAdminRes = validateManageListingAction("renew", {
      currentStatus: "hidden_by_admin",
      passDeadline: future,
      isAdmin: false,
    });
    expect(nonAdminRes.valid).toBe(false);
    expect(nonAdminRes.statusCode).toBe(403);
  });
});
