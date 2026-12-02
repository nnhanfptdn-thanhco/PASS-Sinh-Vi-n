"use client";

import * as React from "react";
import Link from "next/link";
import { AlertTriangle, RefreshCw, Home } from "lucide-react";
import { Button } from "@/components/ui/Button";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  React.useEffect(() => {
    console.error("Ứng dụng gặp lỗi không mong muốn:", error?.message || "unknown");
  }, [error]);

  return (
    <div className="min-h-[65dvh] flex items-center justify-center px-4 py-12">
      <div className="max-w-md w-full bg-surface border border-surface-border rounded-2xl p-6 sm:p-8 text-center space-y-5 shadow-card">
        <div className="w-14 h-14 rounded-2xl bg-danger-bg text-danger-solid flex items-center justify-center mx-auto">
          <AlertTriangle className="w-7 h-7" />
        </div>
        <div className="space-y-2">
          <h1 className="text-xl font-heading font-extrabold text-text-main">
            Rất tiếc, đã có sự cố xảy ra
          </h1>
          <p className="text-xs sm:text-sm text-text-secondary leading-relaxed">
            Trang hiện tại gặp lỗi ngoài ý muốn. Bạn hãy thử tải lại trang hoặc quay về trang chủ.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
          <Button
            variant="primary"
            className="flex-1"
            onClick={() => reset()}
            leftIcon={<RefreshCw className="w-4 h-4" />}
          >
            Thử tải lại
          </Button>
          <Link href="/" className="flex-1">
            <Button
              variant="outline"
              className="w-full"
              leftIcon={<Home className="w-4 h-4" />}
            >
              Về trang chủ
            </Button>
          </Link>
        </div>
      </div>
    </div>
  );
}
