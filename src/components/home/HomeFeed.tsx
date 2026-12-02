"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ListingCard } from "@/components/ui/ListingCard";
import { SkeletonListingCard } from "@/components/ui/Skeleton";
import { EmptyState } from "@/components/ui/EmptyState";
import { Button } from "@/components/ui/Button";
import { Loader2, RefreshCw } from "lucide-react";
import type { PublicListingDTO } from "@/lib/services/listings";
import { formatDeadlineVN } from "@/lib/utils/date";
import { useAuth } from "@/lib/auth/AuthContext";
import { authFetch } from "@/lib/firebase/client";

export function HomeFeed({
  initialItems = [],
  initialCursor,
}: {
  initialItems?: PublicListingDTO[];
  initialCursor?: string;
}) {
  const router = useRouter();
  const { user, profile } = useAuth();
  const [items, setItems] = React.useState<PublicListingDTO[]>(initialItems);
  const [nextCursor, setNextCursor] = React.useState<string | undefined>(initialCursor);
  const [isInitialLoading, setIsInitialLoading] = React.useState(initialItems.length === 0);
  const [isLoadingMore, setIsLoadingMore] = React.useState(false);
  const [fetchError, setFetchError] = React.useState<string | null>(null);
  const [favoriteIds, setFavoriteIds] = React.useState<Set<string>>(new Set());
  const favInFlightRef = React.useRef<Set<string>>(new Set());

  const loadInitialFeed = React.useCallback(async (signal?: AbortSignal) => {
    setIsInitialLoading(true);
    setFetchError(null);
    try {
      const res = await fetch("/api/listings/search?sort=newest&limit=12", { signal });
      if (!res.ok) {
        throw new Error("Không thể tải danh sách tin đăng.");
      }
      const data = await res.json();
      if (data && Array.isArray(data.items)) {
        setItems(data.items);
        setNextCursor(data.nextCursor);
      }
    } catch (err: unknown) {
      if ((err as Error)?.name !== "AbortError") {
        setFetchError("Không thể tải danh sách tin đăng lúc này. Vui lòng kiểm tra mạng và thử lại.");
      }
    } finally {
      if (!signal?.aborted) {
        setIsInitialLoading(false);
      }
    }
  }, []);

  React.useEffect(() => {
    if (initialItems.length > 0) {
      setIsInitialLoading(false);
      return;
    }
    const controller = new AbortController();
    loadInitialFeed(controller.signal);
    return () => {
      controller.abort();
    };
  }, [initialItems.length, loadInitialFeed]);

  React.useEffect(() => {
    if (!user) {
      setFavoriteIds(new Set());
      return;
    }
    let cancelled = false;
    authFetch("/api/favorites/toggle")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && Array.isArray(data?.listingIds)) {
          setFavoriteIds(new Set(data.listingIds));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [user]);

  const handleToggleFavorite = React.useCallback(
    async (listingId: string) => {
      if (!user) {
        router.push(`/auth/login?next=${encodeURIComponent(`/listings/${listingId}`)}`);
        return;
      }
      if (favInFlightRef.current.has(listingId)) return;
      favInFlightRef.current.add(listingId);

      const wasFav = favoriteIds.has(listingId);
      setFavoriteIds((prev) => {
        const next = new Set(prev);
        if (wasFav) next.delete(listingId);
        else next.add(listingId);
        return next;
      });

      try {
        const res = await authFetch("/api/favorites/toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ listingId }),
        });
        if (!res.ok) {
          setFavoriteIds((prev) => {
            const next = new Set(prev);
            if (wasFav) next.add(listingId);
            else next.delete(listingId);
            return next;
          });
        }
      } catch {
        setFavoriteIds((prev) => {
          const next = new Set(prev);
          if (wasFav) next.add(listingId);
          else next.delete(listingId);
          return next;
        });
      } finally {
        favInFlightRef.current.delete(listingId);
      }
    },
    [user, favoriteIds, router]
  );

  const handleLoadMore = async () => {
    if (!nextCursor || isLoadingMore) return;
    setIsLoadingMore(true);
    setFetchError(null);

    try {
      const res = await fetch(
        `/api/listings/search?sort=newest&limit=12&cursor=${encodeURIComponent(nextCursor)}`
      );
      if (!res.ok) {
        throw new Error("Không thể tải thêm tin đăng.");
      }
      const data = await res.json();
      if (Array.isArray(data.items)) {
        setItems((prev) => {
          const seen = new Set(prev.map((i) => i.id));
          return [...prev, ...data.items.filter((i: PublicListingDTO) => !seen.has(i.id))];
        });
      }
      setNextCursor(data.nextCursor);
    } catch (err) {
      console.error("Lỗi tải thêm tin đăng:", err);
      setFetchError("Không thể tải thêm tin đăng. Vui lòng thử lại.");
    } finally {
      setIsLoadingMore(false);
    }
  };

  const getProximity = (item: PublicListingDTO): "sameSchool" | "sameCity" | "nationwide" => {
    if (profile?.schoolCode && item.schoolCode === profile.schoolCode) return "sameSchool";
    if (profile?.provinceCode && item.provinceCode === profile.provinceCode) return "sameCity";
    return "nationwide";
  };

  if (isInitialLoading) {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
        <SkeletonListingCard />
        <SkeletonListingCard />
        <SkeletonListingCard />
        <SkeletonListingCard />
      </div>
    );
  }

  if (items.length === 0 && fetchError) {
    return (
      <div className="p-6 bg-surface border border-surface-border rounded-2xl text-center space-y-3 max-w-md mx-auto my-6">
        <p className="text-sm font-semibold text-text-main">{fetchError}</p>
        <Button
          variant="primary"
          size="md"
          onClick={() => loadInitialFeed()}
          leftIcon={<RefreshCw className="w-4 h-4" />}
        >
          Thử tải lại
        </Button>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <EmptyState
        title="Chưa có món đồ nào đang pass"
        description="Hãy là người đầu tiên đăng món đồ cần pass để tiếp cận các bạn sinh viên xung quanh bạn!"
        actionLabel="Đăng tin ngay"
        actionHref="/listings/new"
      />
    );
  }

  return (
    <div className="space-y-6">
      {fetchError && (
        <div className="p-3 bg-danger-bg border border-danger-solid/30 rounded-xl text-xs text-danger-text flex items-center justify-between gap-3">
          <span>{fetchError}</span>
          <Button
            variant="secondary"
            size="sm"
            onClick={handleLoadMore}
            leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
          >
            Thử lại
          </Button>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
        {items.map((item) => (
          <ListingCard
            key={item.id}
            id={item.id}
            title={item.title}
            price={item.price}
            originalPrice={item.originalPrice}
            imageUrl={item.coverThumb || item.coverImage}
            urgent={item.urgentPass}
            hasShipping={
              item.shippingMethods?.sellerDelivery ||
              item.shippingMethods?.carrierShipping
            }
            schoolName={item.schoolName || "Sinh viên"}
            passDeadline={formatDeadlineVN(item.passDeadline)}
            proximity={getProximity(item)}
            campusDelivery={item.shippingMethods?.campusDelivery}
            condition={item.condition}
            isFavorite={favoriteIds.has(item.id)}
            onToggleFavorite={handleToggleFavorite}
          />
        ))}
      </div>

      {nextCursor && (
        <div className="flex justify-center pt-2">
          <Button
            variant="secondary"
            size="md"
            disabled={isLoadingMore}
            onClick={handleLoadMore}
            className="w-full sm:w-auto px-8"
          >
            {isLoadingMore ? (
              <span className="flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                Đang tải...
              </span>
            ) : (
              "Xem thêm tin đăng khác"
            )}
          </Button>
        </div>
      )}
    </div>
  );
}
