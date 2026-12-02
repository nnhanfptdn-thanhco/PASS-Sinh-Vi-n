"use client";

import * as React from "react";
import { useAuth } from "@/lib/auth/AuthContext";
import { authFetch } from "@/lib/firebase/client";
import { extractApiError } from "@/lib/client/api-error";
import {
  uploadMediaBlobWithTimeout,
  type IssuedIntentFile,
} from "@/lib/client/upload-media";
import { compressListingImage } from "@/lib/image/compress";
import { RequireAuth } from "@/components/auth/RequireAuth";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import {
  User,
  Bell,
  Download,
  Trash2,
  AlertTriangle,
  Lock,
  Check,
  Camera,
  X,
  RefreshCw,
} from "lucide-react";
import { useRouter } from "next/navigation";

export default function SettingsPage() {
  const router = useRouter();
  const {
    user,
    profile,
    isVerificationLoaded,
    logout,
    reauthenticateWithGoogle,
    errorMessage: authErrorMessage,
    clearError: clearAuthError,
  } = useAuth();

  const [displayName, setDisplayName] = React.useState(
    profile?.displayName || "Sinh viên"
  );
  const [photoURL, setPhotoURL] = React.useState<string | null>(
    profile?.photoURL ?? null
  );
  const [avatarImgError, setAvatarImgError] = React.useState(false);
  const [isUploadingAvatar, setIsUploadingAvatar] = React.useState(false);
  const avatarInputRef = React.useRef<HTMLInputElement>(null);

  const [zaloPhone] = React.useState("Được quản lý qua hồ sơ xác minh riêng tư");
  const [notifyApp, setNotifyApp] = React.useState(true);
  const [notifyEmail, setNotifyEmail] = React.useState(true);
  const [isSavingProfile, setIsSavingProfile] = React.useState(false);
  const [isSavingNotif, setIsSavingNotif] = React.useState(false);
  const [isExporting, setIsExporting] = React.useState(false);
  const [saveSuccess, setSaveSuccess] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [needsReauthFor, setNeedsReauthFor] = React.useState<"export" | "delete" | null>(null);
  const [isReauthing, setIsReauthing] = React.useState(false);

  const canUploadAvatar = Boolean(
    profile?.verified || profile?.verificationStatus === "approved" || profile?.isAdmin
  );

  React.useEffect(() => {
    if (profile?.displayName) {
      setDisplayName(profile.displayName);
    }
    if (profile && profile.photoURL !== undefined) {
      setPhotoURL(profile.photoURL ?? null);
    }
  }, [profile]);

  React.useEffect(() => {
    setAvatarImgError(false);
  }, [photoURL]);

  // Tải cấu hình thông báo & ảnh đại diện thực tế từ server
  React.useEffect(() => {
    if (!user?.uid) return;
    let active = true;
    authFetch("/api/account/profile")
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!active || !json) return;
        if (typeof json.displayName === "string" && json.displayName.trim()) {
          setDisplayName(json.displayName);
        }
        if (json.photoURL !== undefined) {
          setPhotoURL(typeof json.photoURL === "string" ? json.photoURL : null);
        }
        if (typeof json.notifyApp === "boolean") setNotifyApp(json.notifyApp);
        if (typeof json.notifyEmail === "boolean") setNotifyEmail(json.notifyEmail);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [user?.uid]);

  // Modal Xóa tài khoản
  const [isDeleteModalOpen, setIsDeleteModalOpen] = React.useState(false);
  const [confirmText, setConfirmText] = React.useState("");
  const [isDeleting, setIsDeleting] = React.useState(false);
  const [deleteModalError, setDeleteModalError] = React.useState<string | null>(null);

  const flashSuccess = (msg: string) => {
    setSaveSuccess(msg);
    setTimeout(() => setSaveSuccess((cur) => (cur === msg ? null : cur)), 3500);
  };

  const handleAvatarFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setSaveError(null);
    setSaveSuccess(null);
    setIsUploadingAvatar(true);

    let createdSessionId: string | null = null;
    try {
      const compressed = await compressListingImage(file);
      if (compressed.blob.size > 2 * 1024 * 1024) {
        setSaveError("Ảnh đại diện sau nén vượt quá giới hạn 2MB. Vui lòng chọn ảnh nhẹ hơn.");
        return;
      }

      const intentRes = await authFetch("/api/uploads/intent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "avatar",
          files: [
            {
              name: `avatar.${compressed.extension}`,
              contentType: compressed.mimeType,
              sizeBytes: compressed.blob.size,
            },
          ],
        }),
      });
      const intentJson = await intentRes.json().catch(() => null);
      if (!intentRes.ok || !Array.isArray(intentJson?.files) || !intentJson.files[0]) {
        setSaveError(
          extractApiError(intentJson, "Không thể tạo phiên tải ảnh đại diện.", intentRes.status)
        );
        return;
      }

      const sessionId = String(intentJson.sessionId || "");
      const issuedFile = intentJson.files[0] as IssuedIntentFile;
      createdSessionId = sessionId;

      const uploaded = await uploadMediaBlobWithTimeout({
        file: issuedFile,
        blob: compressed.blob,
        contentType: compressed.mimeType,
        sessionId,
        needPublicUrl: true,
      });

      if (!uploaded.publicUrl) {
        throw new Error("Không nhận được đường dẫn ảnh đại diện từ máy chủ lưu trữ.");
      }

      const finalizeRes = await authFetch("/api/uploads/finalize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          paths: [issuedFile.path],
        }),
      });
      const finalizeJson = await finalizeRes.json().catch(() => null);
      if (!finalizeRes.ok) {
        throw new Error(
          extractApiError(finalizeJson, "Không thể xác nhận ảnh đại diện tải lên.", finalizeRes.status)
        );
      }

      const profileRes = await authFetch("/api/account/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          photoURL: uploaded.publicUrl,
          avatarSessionId: sessionId,
        }),
      });
      const profileJson = await profileRes.json().catch(() => null);
      if (!profileRes.ok) {
        throw new Error(
          extractApiError(profileJson, "Không thể lưu ảnh đại diện mới.", profileRes.status)
        );
      }

      createdSessionId = null; // Đã claimed thành công
      setPhotoURL(uploaded.publicUrl);
      flashSuccess("Đã cập nhật ảnh đại diện mới!");
    } catch (err: unknown) {
      if (createdSessionId) {
        void authFetch("/api/uploads/cleanup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: createdSessionId }),
        }).catch(() => undefined);
      }
      setSaveError(
        err instanceof Error ? err.message : "Không thể tải ảnh đại diện lên lúc này."
      );
    } finally {
      setIsUploadingAvatar(false);
    }
  };

  const handleRemoveAvatar = async () => {
    setSaveError(null);
    setSaveSuccess(null);
    setIsUploadingAvatar(true);
    try {
      const res = await authFetch("/api/account/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ photoURL: null }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setSaveError(extractApiError(json, "Không thể gỡ ảnh đại diện.", res.status));
        return;
      }
      setPhotoURL(null);
      flashSuccess("Đã gỡ ảnh đại diện.");
    } catch {
      setSaveError("Lỗi kết nối máy chủ khi gỡ ảnh đại diện.");
    } finally {
      setIsUploadingAvatar(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveError(null);
    setSaveSuccess(null);
    setIsSavingProfile(true);
    try {
      const res = await authFetch("/api/account/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: displayName.trim() }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setSaveError(extractApiError(json, "Không thể lưu tên hiển thị mới.", res.status));
        return;
      }
      flashSuccess("Đã lưu tên hiển thị mới thành công!");
    } catch {
      setSaveError("Lỗi kết nối máy chủ khi lưu hồ sơ.");
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleToggleNotification = async (
    field: "notifyApp" | "notifyEmail",
    nextValue: boolean
  ) => {
    const prevValue = field === "notifyApp" ? notifyApp : notifyEmail;
    if (field === "notifyApp") setNotifyApp(nextValue);
    else setNotifyEmail(nextValue);

    setSaveError(null);
    setIsSavingNotif(true);
    try {
      const res = await authFetch("/api/account/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: nextValue }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        if (field === "notifyApp") setNotifyApp(prevValue);
        else setNotifyEmail(prevValue);
        setSaveError(
          extractApiError(json, "Không thể cập nhật cài đặt thông báo.", res.status)
        );
        return;
      }
      flashSuccess("Đã cập nhật cài đặt thông báo!");
    } catch {
      if (field === "notifyApp") setNotifyApp(prevValue);
      else setNotifyEmail(prevValue);
      setSaveError("Lỗi kết nối khi lưu cài đặt thông báo.");
    } finally {
      setIsSavingNotif(false);
    }
  };

  const handleExportData = async () => {
    setSaveError(null);
    setNeedsReauthFor(null);
    setIsExporting(true);
    try {
      const res = await authFetch("/api/account/export");
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        if (res.status === 403 && err?.code === "REAUTH_REQUIRED") {
          setNeedsReauthFor("export");
          setSaveError(
            "Phiên đăng nhập đã cũ hơn 5 phút. Bấm nút 'Xác thực lại Google' bên dưới rồi tải về lại."
          );
          return;
        }
        setSaveError(extractApiError(err, "Không thể xuất dữ liệu cá nhân.", res.status));
        return;
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `chopass-data-${user?.uid || "me"}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Trì hoãn thu hồi ObjectURL đủ lâu cho iOS/iPadOS Safari kịp mở trình tải xuống
      setTimeout(() => window.URL.revokeObjectURL(url), 60_000);
      flashSuccess("Đã tạo tệp xuất dữ liệu cá nhân (.JSON)!");
    } catch {
      setSaveError("Đã xảy ra lỗi khi xuất dữ liệu.");
    } finally {
      setIsExporting(false);
    }
  };

  const handleManualReauth = () => {
    const target = needsReauthFor;
    setIsReauthing(true);
    void reauthenticateWithGoogle()
      .then((reauthed) => {
        if (!reauthed) {
          const msg =
            "Xác thực lại Google chưa hoàn tất. Vui lòng thử lại hoặc cho phép cửa sổ bật lên.";
          if (target === "delete") setDeleteModalError(msg);
          else setSaveError(msg);
          return;
        }
        setNeedsReauthFor(null);
        setSaveError(null);
        setDeleteModalError(null);
        if (target === "export") {
          void handleExportData();
        } else {
          flashSuccess("Xác thực lại thành công! Bạn có thể thực hiện tiếp thao tác.");
        }
      })
      .finally(() => {
        setIsReauthing(false);
      });
  };

  const handleDeleteAccount = async () => {
    if (confirmText !== "XÓA TÀI KHOẢN") {
      setDeleteModalError("Vui lòng gõ chính xác cụm từ 'XÓA TÀI KHOẢN' để xác nhận.");
      return;
    }

    setDeleteModalError(null);
    setNeedsReauthFor(null);
    setIsDeleting(true);
    try {
      const res = await authFetch("/api/account/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 403 && data?.code === "REAUTH_REQUIRED") {
          setNeedsReauthFor("delete");
          setDeleteModalError(
            "Phiên đăng nhập đã cũ hơn 5 phút. Bấm 'Xác thực lại Google' bên dưới rồi xác nhận xóa lại."
          );
          return;
        }
        setDeleteModalError(
          extractApiError(data, "Không thể xóa tài khoản.", res.status)
        );
        return;
      }

      alert(
        data?.message ||
          (res.status === 202
            ? "Tài khoản đã được khóa và đang trong hàng đợi dọn dữ liệu tự động."
            : "Tài khoản và dữ liệu cá nhân của bạn đã được xóa thành công.")
      );
      await logout();
      router.push("/");
    } catch {
      setDeleteModalError("Đã xảy ra lỗi kết nối máy chủ. Vui lòng thử lại.");
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <RequireAuth>
      <div className="max-w-3xl mx-auto px-4 py-8 space-y-8">
      <div className="border-b border-surface-border pb-5">
        <h1 className="text-2xl font-heading font-extrabold text-text-main">
          Cài Đặt Tài Khoản & Quyền Riêng Tư
        </h1>
        <p className="text-xs text-text-secondary mt-0.5">
          Quản lý thông tin hồ sơ, thông báo và quyền dữ liệu theo Luật Bảo vệ dữ liệu cá nhân 2025.
        </p>
      </div>

      {authErrorMessage && (
        <div className="p-3 bg-amber-50 border border-amber-200 text-xs text-amber-800 rounded-xl flex items-center justify-between gap-2 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>{authErrorMessage}</span>
          </div>
          <button
            type="button"
            onClick={clearAuthError}
            className="font-bold underline shrink-0"
          >
            Đóng
          </button>
        </div>
      )}

      {saveSuccess && (
        <div className="p-3 bg-green-50 border border-green-200 text-xs text-green-800 rounded-xl flex items-center gap-2 dark:bg-green-950/40 dark:border-green-800 dark:text-green-200">
          <Check className="w-4 h-4 text-green-600 shrink-0" />
          <span>{saveSuccess}</span>
        </div>
      )}

      {saveError && (
        <div className="p-3 bg-red-50 border border-red-200 text-xs text-red-700 rounded-xl space-y-2 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{saveError}</span>
          </div>
          {needsReauthFor === "export" && (
            <div className="pl-6">
              <Button
                type="button"
                variant="outline"
                size="sm"
                isLoading={isReauthing}
                disabled={isReauthing}
                leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                onClick={handleManualReauth}
              >
                Xác thực lại Google
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 1. SỬA HỒ SƠ */}
      <form onSubmit={handleSaveProfile} className="bg-surface border border-surface-border rounded-2xl p-6 shadow-card space-y-4">
        <div className="flex items-center gap-2 border-b border-surface-border pb-3">
          <User className="w-4 h-4 text-primary" />
          <h2 className="text-sm font-bold text-text-main">Hồ Sơ Hiển Thị</h2>
        </div>

        {/* Ảnh đại diện */}
        <div className="flex flex-wrap items-center gap-4 pb-2">
          <div className="w-16 h-16 rounded-full overflow-hidden border border-surface-border bg-primary-light flex items-center justify-center shrink-0">
            {photoURL && !avatarImgError ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={photoURL}
                alt={displayName || "Ảnh đại diện"}
                referrerPolicy="no-referrer"
                onError={() => setAvatarImgError(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <span className="text-xl font-bold text-primary">
                {(displayName.trim()[0] || user?.email?.[0] || "S").toUpperCase()}
              </span>
            )}
          </div>
          <div className="space-y-1.5">
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
              onChange={(e) => void handleAvatarFileChange(e)}
              className="hidden"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                isLoading={isUploadingAvatar}
                disabled={isUploadingAvatar || (isVerificationLoaded && !canUploadAvatar)}
                leftIcon={<Camera className="w-3.5 h-3.5" />}
                onClick={() => avatarInputRef.current?.click()}
              >
                Đổi ảnh đại diện
              </Button>
              {photoURL && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isUploadingAvatar}
                  leftIcon={<X className="w-3.5 h-3.5" />}
                  onClick={() => void handleRemoveAvatar()}
                >
                  Gỡ ảnh
                </Button>
              )}
            </div>
            <p className="text-[11px] text-text-muted">
              {isVerificationLoaded && !canUploadAvatar
                ? "Cần duyệt thẻ sinh viên để tải lên ảnh đại diện tùy chỉnh."
                : "Hỗ trợ JPG, PNG, WebP (tối đa 2MB sau nén)."}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Input
            label="Tên hiển thị công khai *"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            maxLength={60}
            helperText="Tên này sẽ hiện trên tin đăng và trong chat (được lọc thông tin liên hệ)"
          />
          <Input
            label="Số Zalo liên hệ riêng tư"
            value={zaloPhone}
            readOnly
            disabled
            helperText="Chỉ cung cấp cho người mua đã được chốt giữ chỗ qua luồng bảo mật Option A"
          />
        </div>

        <div className="flex justify-end pt-2">
          <Button type="submit" variant="primary" size="sm" isLoading={isSavingProfile} disabled={isSavingProfile}>
            Lưu Thay Đổi
          </Button>
        </div>
      </form>

      {/* 2. CÀI ĐẶT THÔNG BÁO */}
      <div className="bg-surface border border-surface-border rounded-2xl p-6 shadow-card space-y-4">
        <div className="flex items-center gap-2 border-b border-surface-border pb-3">
          <Bell className="w-4 h-4 text-primary" />
          <h2 className="text-sm font-bold text-text-main">Cài Đặt Thông Báo</h2>
        </div>

        <div className="space-y-3 text-xs">
          <label className="flex items-center justify-between p-3 rounded-xl border border-surface-border hover:bg-surface-muted/40 cursor-pointer">
            <div>
              <span className="font-bold text-text-main block">
                Thông báo trong ứng dụng
              </span>
              <span className="text-text-muted">
                Nhận tin khi có người giữ chỗ, tin nhắn mới, kết quả xác minh thẻ.
              </span>
            </div>
            <input
              type="checkbox"
              checked={notifyApp}
              disabled={isSavingNotif}
              onChange={(e) => void handleToggleNotification("notifyApp", e.target.checked)}
              className="w-4 h-4 rounded text-primary focus:ring-primary"
            />
          </label>

          <label className="flex items-center justify-between p-3 rounded-xl border border-surface-border hover:bg-surface-muted/40 cursor-pointer">
            <div>
              <span className="font-bold text-text-main block">
                Thông báo qua Email
              </span>
              <span className="text-text-muted">
                Nhắc nhở khi tin đăng sắp hết hạn trước 2 ngày và tóm tắt giao dịch.
              </span>
            </div>
            <input
              type="checkbox"
              checked={notifyEmail}
              disabled={isSavingNotif}
              onChange={(e) => void handleToggleNotification("notifyEmail", e.target.checked)}
              className="w-4 h-4 rounded text-primary focus:ring-primary"
            />
          </label>
        </div>
      </div>

      {/* 3. QUYỀN DỮ LIỆU CÁ NHÂN (EXPORT & DELETE) */}
      <div className="bg-surface border border-surface-border rounded-2xl p-6 shadow-card space-y-4">
        <div className="flex items-center gap-2 border-b border-surface-border pb-3">
          <Lock className="w-4 h-4 text-primary" />
          <h2 className="text-sm font-bold text-text-main">Quyền Dữ Liệu Cá Nhân</h2>
        </div>

        <div className="space-y-4 text-xs text-text-secondary leading-relaxed">
          <div className="p-3.5 bg-surface-muted rounded-xl flex items-start justify-between gap-4">
            <div>
              <span className="font-bold text-text-main block">
                Tải về dữ liệu cá nhân của bạn (.JSON)
              </span>
              <span className="text-text-muted text-[11px]">
                Xuất tin đăng, giữ chỗ, đánh giá, chat và lịch sử NnhanAI tách biệt (hỗ trợ phân trang nếu hội thoại dài; không gồm ảnh thẻ gốc và bí mật hệ thống).
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              isLoading={isExporting}
              disabled={isExporting}
              leftIcon={<Download className="w-3.5 h-3.5" />}
              onClick={() => void handleExportData()}
            >
              Tải Về
            </Button>
          </div>

          <div className="p-3.5 bg-red-50/60 border border-red-200 rounded-xl flex items-start justify-between gap-4 dark:bg-red-950/20 dark:border-red-900">
            <div>
              <span className="font-bold text-red-700 dark:text-red-300 block">
                Xóa tài khoản & Quyền riêng tư
              </span>
              <span className="text-red-600/80 dark:text-red-400 text-[11px]">
                Xóa hồ sơ, tin đăng, ảnh, tin nhắn & studentIdHash và khóa Auth. Các bản ghi giao dịch/báo cáo đã ẩn danh (không còn PII trực tiếp) được lưu tối đa 90 ngày để phòng gian lận trước khi tự hủy.
              </span>
            </div>
            <Button
              variant="danger"
              size="sm"
              leftIcon={<Trash2 className="w-3.5 h-3.5" />}
              onClick={() => {
                setDeleteModalError(null);
                setNeedsReauthFor(null);
                setConfirmText("");
                setIsDeleteModalOpen(true);
              }}
            >
              Xóa Tài Khoản
            </Button>
          </div>
        </div>
      </div>

      {/* Modal xác nhận Xóa tài khoản */}
      <Modal
        isOpen={isDeleteModalOpen}
        onClose={() => {
          if (!isDeleting) {
            setIsDeleteModalOpen(false);
            setDeleteModalError(null);
            setNeedsReauthFor(null);
          }
        }}
        title="Xác nhận xóa tài khoản vĩnh viễn"
        description="Hành động này không thể khôi phục lại. Toàn bộ tin đăng và hình ảnh của bạn sẽ bị xóa sạch."
      >
        <div className="space-y-4 text-xs">
          {deleteModalError && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200 space-y-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{deleteModalError}</span>
              </div>
              {needsReauthFor === "delete" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  isLoading={isReauthing}
                  disabled={isReauthing}
                  leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                  onClick={handleManualReauth}
                >
                  Xác thực lại Google
                </Button>
              )}
            </div>
          )}

          <div className="p-3 bg-red-50 text-red-800 rounded-xl border border-red-200 dark:bg-red-950/40 dark:border-red-800 dark:text-red-200 space-y-1">
            <p className="font-bold flex items-center gap-1.5">
              <AlertTriangle className="w-4 h-4 text-red-600" />
              <span>Cảnh báo dữ liệu:</span>
            </p>
            <p>• Nếu bạn còn giao dịch đang giữ chỗ, bạn cần hủy hoặc hoàn tất trước.</p>
            <p>• Mã băm studentIdHash sẽ được xóa để bạn có thể đăng ký lại sau này nếu có nhu cầu.</p>
            <p>• Nếu hệ thống đang dọn dữ liệu nền, tài khoản sẽ khóa ngay ở trạng thái chờ xử lý (202) và không thể đăng nhập lại.</p>
          </div>

          <div className="space-y-1.5">
            <label className="font-bold text-text-main block">
              Gõ chính xác cụm từ <span className="text-red-600 font-mono">XÓA TÀI KHOẢN</span> để xác nhận:
            </label>
            <input
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="XÓA TÀI KHOẢN"
              className="w-full h-11 px-3 bg-surface border border-surface-border rounded-lg text-text-main focus:outline-none focus:ring-2 focus:ring-red-500 font-bold"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={isDeleting}
              onClick={() => {
                setIsDeleteModalOpen(false);
                setDeleteModalError(null);
                setNeedsReauthFor(null);
              }}
            >
              Hủy
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={confirmText !== "XÓA TÀI KHOẢN" || isDeleting}
              isLoading={isDeleting}
              onClick={() => void handleDeleteAccount()}
            >
              Xác Nhận Xóa Vĩnh Viễn
            </Button>
          </div>
        </div>
      </Modal>
    </div>
    </RequireAuth>
  );
}
