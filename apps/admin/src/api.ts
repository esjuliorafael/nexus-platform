import axios from "axios";
import {
  Order,
  OrderReplacementQuote,
  Product,
  Media,
  User,
  Category,
  StateZone,
  SalesChannel,
  WhatsAppChannel,
  DashboardStats,
  SalesOverview,
  DashboardCommercialOverview,
  DashboardCommercialSource,
  SalesOverviewPeriod,
  SalesOverviewPaymentMethod,
  SalesOverviewProductType,
  AnnualService,
  ExtraCharge,
  Raffle,
  RaffleParticipation,
  RaffleFinancialStatus,
  RaffleParticipationOrigin,
  RaffleFinancialReason,
  RafflePaidCancellationReason,
  RaffleOperationalOverview,
  RaffleResultAdmin,
  RaffleResultPreview,
  RaffleResultCommunicationOverview,
  RaffleResultCampaignAudience,
  RafflePrizeFulfillmentStatus,
  BillingPayment,
  RaffleIntelligenceOverview,
  RaffleIntelligenceSegment,
  RaffleParticipantIntelligence,
  RaffleAudience,
  RaffleAudiencePreview,
  RaffleAudienceRules,
  RaffleInvitationOverview,
  RaffleCommunicationTestTarget,
  RaffleParticipantCouponPurpose,
  ChannelsOverview,
  HomeSlide,
  StoreHero,
  StoreHeroScope,
  StorefrontAnnouncement,
  StorefrontCampaign,
  StorefrontCampaignCoupon,
  Coupon,
  OwnProfile,
  WhatsAppMessageLog,
} from "./types";

// Derive API URL dynamically based on current domain if not explicitly provided via ENV
// Pattern: admin.domain.com -> api.domain.com
const getDynamicApiUrl = () => {
  if (typeof window === "undefined") return "http://localhost:3001/api/v1";

  const { hostname, protocol, port } = window.location;

  // Local development fallback
  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return import.meta.env.VITE_API_URL || `http://${hostname}:3001/api/v1`;
  }

  // Multi-tenant production pattern: admin.[client-domain] -> api.[client-domain]
  if (hostname.startsWith("admin.")) {
    const rootDomain = hostname.replace("admin.", "");
    return `${protocol}//api.${rootDomain}/api/v1`;
  }

  // Fallback to Env or relative path (risky for different subdomains but useful as last resort)
  return (
    import.meta.env.VITE_API_URL ||
    `${protocol}//${hostname}${port ? `:${port}` : ""}/api/v1`
  );
};

const API_BASE_URL = import.meta.env.VITE_API_URL || getDynamicApiUrl();

// Media assets base URL - Derived from API URL by default
const getDynamicAssetUrl = () => {
  return API_BASE_URL.replace("/api/v1", "/");
};

export const ASSET_BASE_URL =
  import.meta.env.VITE_ASSET_BASE_URL || getDynamicAssetUrl();

export const api = axios.create({
  baseURL: API_BASE_URL,
});

export const apiMercadoPago = {
  getAuthUrl: async (channelId?: string | number): Promise<string> => {
    const query = channelId
      ? `?channelId=${encodeURIComponent(String(channelId))}`
      : "";
    const res = await api.get(`/mp/auth-url${query}`);
    return res.data.url;
  },
  disconnectMain: async (): Promise<{ success: boolean }> => {
    const res = await api.post("/mp/disconnect-main");
    return res.data;
  },
};

export interface MediaUploadResult {
  assetId: string;
  status: "UPLOADING" | "PROCESSING" | "READY" | "FAILED";
  type: "PHOTO" | "VIDEO";
  mimeType: string;
  url: string | null;
  posterUrl: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  error: string | null;
}

export interface DirectUploadResult {
  asset: MediaUploadResult;
  uploadUrl: string;
  expiresInSeconds: number;
}

api.interceptors.request.use((config) => {
  try {
    const session = localStorage.getItem("admin_session");
    if (session) {
      const { token } = JSON.parse(session);
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    }
  } catch (e) {
    // ignore parse errors
  }
  return config;
});

export const apiUpload = {
  createDirectVideoUpload: async (file: File): Promise<DirectUploadResult> => {
    const res = await api.post("/admin/uploads/direct", {
      fileName: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    });
    return {
      ...res.data,
      asset: normalizeUploadResult(res.data.asset),
    } as DirectUploadResult;
  },
  uploadToSignedUrl: async (
    uploadUrl: string,
    file: File,
    onProgress?: (progress: number) => void,
    contentType = file.type,
  ) => {
    await axios.put(uploadUrl, file, {
      headers: {
        "Content-Type": contentType,
      },
      onUploadProgress: (event) => {
        if (!event.total) return;
        onProgress?.(Math.round((event.loaded / event.total) * 100));
      },
    });
  },
  completeDirectUpload: async (assetId: string): Promise<MediaUploadResult> => {
    const res = await api.post(`/admin/uploads/${assetId}/complete`);
    return normalizeUploadResult(res.data);
  },
  getAsset: async (assetId: string): Promise<MediaUploadResult> => {
    const res = await api.get(`/admin/uploads/${assetId}`);
    return normalizeUploadResult(res.data);
  },
  reprocessVideo: async (assetId: string): Promise<MediaUploadResult> => {
    const res = await api.post(`/admin/uploads/${assetId}/reprocess`);
    return normalizeUploadResult(res.data);
  },
  waitForAsset: async (
    assetId: string,
    timeoutMs = 15 * 60 * 1000,
  ): Promise<MediaUploadResult> => {
    const deadline = Date.now() + timeoutMs;
    let asset = await apiUpload.getAsset(assetId);

    while (
      (asset.status === "UPLOADING" || asset.status === "PROCESSING") &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => window.setTimeout(resolve, 1500));
      asset = await apiUpload.getAsset(assetId);
    }

    return asset;
  },
  upload: async (file: File): Promise<MediaUploadResult> => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await api.post("/admin/uploads", formData, {
      headers: {
        "Content-Type": "multipart/form-data",
      },
    });
    let asset = normalizeUploadResult(res.data);
    const deadline = Date.now() + 5 * 60 * 1000;

    while (
      (asset.status === "PROCESSING" ||
        (asset.type === "VIDEO" &&
          asset.status === "READY" &&
          !asset.posterUrl)) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
      const statusResponse = await api.get(`/admin/uploads/${asset.assetId}`);
      asset = normalizeUploadResult(statusResponse.data);
    }

    if (asset.status === "FAILED") {
      await api
        .delete(`/admin/uploads/${asset.assetId}`)
        .catch(() => undefined);
      throw new Error(asset.error || "No se pudo procesar el video.");
    }
    if (asset.status !== "READY" || !asset.url) {
      throw new Error(
        "El procesamiento del medio excedio el tiempo permitido.",
      );
    }

    return asset;
  },
  remove: async (assetId: string) => api.delete(`/admin/uploads/${assetId}`),
};

function normalizeUploadResult(data: any): MediaUploadResult {
  return {
    assetId: data.assetId || data.id,
    status: data.status,
    type: data.type || data.mediaType,
    mimeType: data.mimeType,
    url: data.url ?? data.mediaUrl ?? null,
    posterUrl: data.posterUrl ?? null,
    durationMs: data.durationMs ?? null,
    width: data.width ?? null,
    height: data.height ?? null,
    error: data.error ?? data.errorMessage ?? null,
  };
}

export const apiDashboard = {
  getStats: async (): Promise<DashboardStats> => {
    const res = await api.get("/admin/dashboard/stats");
    return res.data;
  },
  acknowledgeMilestone: async (milestoneId: string) => {
    const res = await api.post(
      `/admin/dashboard/milestones/${encodeURIComponent(milestoneId)}/acknowledge`,
    );
    return res.data;
  },
  getCommercialOverview: async (
    period: SalesOverviewPeriod = "7D",
    source: DashboardCommercialSource = "ALL",
    paymentMethod: SalesOverviewPaymentMethod = "ALL",
  ): Promise<DashboardCommercialOverview> => {
    const res = await api.get("/admin/dashboard/commercial-overview", {
      params: { period, source, paymentMethod },
    });
    return res.data;
  },
  getSalesOverview: async (
    period: SalesOverviewPeriod,
    productType: SalesOverviewProductType = "ALL",
    paymentMethod: SalesOverviewPaymentMethod = "ALL",
    search = "",
    page = 1,
    pageSize = 8,
  ): Promise<SalesOverview> => {
    const res = await api.get("/admin/dashboard/sales-overview", {
      params: { period, productType, paymentMethod, search, page, pageSize },
    });
    return res.data;
  },
};

export const apiAuth = {
  login: async (credentials: { username: string; password: string }) => {
    const res = await api.post("/auth/login", credentials);
    return res.data;
  },
  me: async () => {
    const res = await api.get("/auth/me");
    return res.data;
  },
  setupAccount: async (password: string) => {
    const res = await api.post("/auth/setup-account", { password });
    return res.data;
  },
  getProfile: async (): Promise<OwnProfile> => {
    const res = await api.get("/auth/me/profile");
    return { ...res.data, id: res.data.id.toString() };
  },
  updateProfile: async (data: {
    name: string;
    username: string;
    email?: string | null;
    phone?: string | null;
  }): Promise<OwnProfile> => {
    const res = await api.put("/auth/me/profile", data);
    return { ...res.data, id: res.data.id.toString() };
  },
  updateNotifications: async (data: {
    receiveNotifications: boolean;
    notificationEmail?: string | null;
  }): Promise<OwnProfile> => {
    const res = await api.put("/auth/me/notifications", data);
    return { ...res.data, id: res.data.id.toString() };
  },
  updateContact: async (data: any): Promise<OwnProfile> => {
    const res = await api.put("/auth/me/contact", data);
    return { ...res.data, id: res.data.id.toString() };
  },
  changePassword: async (currentPassword: string, newPassword: string) => {
    const res = await api.put("/auth/me/password", {
      currentPassword,
      newPassword,
    });
    return res.data;
  },
};

const mapApiProduct = (item: any): Product => ({
  id: item.id.toString(),
  name: item.name,
  price: parseFloat(item.price),
  status: mapStatusDBtoFront(item.stock, item.saleStatus, item.type),
  type: mapProductType(item.type),
  stock: item.stock,
  ringNumber: item.ringNumber || undefined,
  age: item.age || undefined,
  purpose: item.purpose || undefined,
  featured: Boolean(item.featured),
  featuredOrder: item.featuredOrder ?? null,
  active: item.active !== false,
  published: item.published !== false,
  description: item.description || "",
  imageUrl: item.thumbnail || "",
  thumbnail: item.thumbnail || "",
  coverAssetId: item.coverAssetId,
  coverMediaUrl: item.coverMediaUrl,
  coverPosterUrl: item.coverPosterUrl,
  coverMediaType: item.coverMediaType,
  coverAssetStatus: item.coverAssetStatus,
  coverAssetError: item.coverAssetError,
  gallery: item.gallery
    ? item.gallery.map((g: any) => ({
        id: g.id?.toString(),
        assetId: g.assetId,
        mediaUrl: g.mediaUrl,
        posterUrl: g.posterUrl,
        assetStatus: g.assetStatus,
        assetError: g.assetError,
        mediaType: g.mediaType,
        mimeType: g.mimeType,
      }))
    : [],
  createdAt: item.createdAt,
});

export const apiProducts = {
  getAll: async (): Promise<Product[]> => {
    const res = await api.get("/admin/products");
    return res.data.map(mapApiProduct);
  },
  getAssistedCheckoutOptions: async (): Promise<Product[]> => {
    const res = await api.get("/admin/products/assisted-checkout-options");
    return res.data.map(mapApiProduct);
  },
  getById: async (id: string): Promise<Product> => {
    const res = await api.get(`/admin/products/${id}`);
    return mapApiProduct(res.data);
  },
  getOverview: async (
    id: string,
  ): Promise<import("./types").ProductOverview> => {
    const res = await api.get(`/admin/products/${id}/overview`);
    return {
      ...res.data,
      product: mapApiProduct(res.data.product),
      finalSale: res.data.finalSale || null,
      recentSales: res.data.recentSales || [],
      activityEvents: res.data.activityEvents || [],
    };
  },
  create: async (data: any) => {
    return api.post("/admin/products", data);
  },
  update: async (id: string, data: any) => {
    return api.put(`/admin/products/${id}`, data);
  },
  updateStatus: async (id: string, status: string) => {
    return api.patch(`/admin/products/${id}/status`, {
      saleStatus: status.toUpperCase(),
    });
  },
  delete: async (id: string) => {
    return api.delete(`/admin/products/${id}`);
  },
};

export type AssistedCheckoutLinkStatus =
  | "ACTIVE"
  | "IN_PAYMENT"
  | "PAID"
  | "EXPIRED"
  | "REVOKED";

export interface AssistedCheckoutLink {
  id: string;
  status: AssistedCheckoutLinkStatus;
  quantity: number;
  expiresAt: string;
  createdAt: string;
  openedAt: string | null;
  usedAt: string | null;
  revokedAt: string | null;
  product: {
    id: number;
    name: string;
    ringNumber: string | null;
    type: "BIRD" | "ITEM";
    price: number;
    saleStatus: string;
    stock: number;
    thumbnail: string | null;
  };
  createdBy: { id: number; name: string; username: string } | null;
  revokedBy: { id: number; name: string; username: string } | null;
  paymentHold: {
    id: string;
    status: string;
    customerName: string;
    customerPhone: string;
    expiresAt: string;
    promotedOrderId: number | null;
    mpPaymentStatus: string | null;
  } | null;
  items: Array<{
    id: number;
    name: string;
    ringNumber: string | null;
    type: "BIRD" | "ITEM";
    price: number;
    saleStatus: string;
    stock: number;
    thumbnail: string | null;
    quantity: number;
  }>;
}

export interface AssistedCheckoutLinkGeneration {
  id?: string;
  previousId?: string;
  url: string;
  expiresAt: string;
  product: { name: string; quantity: number };
  items: Array<{ name: string; quantity: number; price: number }>;
}

const mapAssistedCheckoutLink = (item: any): AssistedCheckoutLink => ({
  ...item,
  id: String(item.id),
  quantity: Number(item.quantity || 1),
  product: {
    ...item.product,
    id: Number(item.product?.id),
    price: Number(item.product?.price || 0),
    stock: Number(item.product?.stock || 0),
  },
  items: (Array.isArray(item.items) ? item.items : [
    {
      ...item.product,
      quantity: item.quantity,
    },
  ]).map((product: any) => ({
    ...product,
    id: Number(product.id),
    price: Number(product.price || 0),
    stock: Number(product.stock || 0),
    quantity: Number(product.quantity || 1),
  })),
});

export const apiStorePaymentAssistance = {
  createLink: async (items: Array<{ productId: string | number; quantity: number }>) => {
    const res = await api.post("/store/orders/admin/assisted-checkout-links", {
      items: items.map((item) => ({
        productId: Number(item.productId),
        quantity: item.quantity,
      })),
    });
    return res.data as {
      url: string;
      expiresAt: string;
      product: { name: string; quantity: number };
      items: Array<{ name: string; quantity: number; price: number }>;
    };
  },
  getAll: async (params?: {
    status?: AssistedCheckoutLinkStatus;
    search?: string;
  }): Promise<{ items: AssistedCheckoutLink[]; total: number }> => {
    const res = await api.get("/store/orders/admin/assisted-checkout-links", {
      params,
    });
    return {
      total: Number(res.data.total || 0),
      items: (res.data.items || []).map(mapAssistedCheckoutLink),
    };
  },
  revoke: async (id: string): Promise<AssistedCheckoutLink> => {
    const res = await api.post(`/store/orders/admin/assisted-checkout-links/${id}/revoke`);
    return mapAssistedCheckoutLink(res.data);
  },
  regenerate: async (id: string) => {
    const res = await api.post(`/store/orders/admin/assisted-checkout-links/${id}/regenerate`);
    return {
      ...res.data,
      product: res.data.product,
      items: res.data.items || [res.data.product],
      expiresAt: res.data.expiresAt,
      url: res.data.url,
    } as AssistedCheckoutLinkGeneration;
  },
};

const mapApiMedia = (
  item: any,
): Media & { assetStatus?: "UPLOADING" | "PROCESSING" | "READY" | "FAILED" | null } => {
  const subcategories = Array.isArray(item.subcategories)
    ? item.subcategories
    : item.subcategory
      ? [item.subcategory]
      : [];
  return {
    id: item.id.toString(),
    title: item.title,
    description: item.description,
    type: item.mediaType === "PHOTO" ? "image" : "video",
    assetId: item.assetId,
    mediaUrl: item.mediaUrl,
    posterUrl: item.posterUrl,
    assetStatus: item.assetStatus,
    mediaType: item.mediaType,
    url: item.mediaUrl,
    thumbnail: item.posterUrl || undefined,
    category: item.category?.name,
    categoryId: item.categoryId,
    subcategory: subcategories.map((sub: any) => sub.name).join(", "),
    subcategoryId: subcategories[0]?.id,
    subcategories: subcategories.map((sub: any) => ({
      id: sub.id.toString(),
      name: sub.name,
      categoryId: sub.categoryId.toString(),
    })),
    subcategoryIds: subcategories.map((sub: any) => sub.id.toString()),
    location: item.location || "",
    likes: item.likes || 0,
    isFavorite: Boolean(item.isFavorite),
    createdAt: item.mediaDate || item.createdAt,
  };
};

export const apiGallery = {
  getAll: async (): Promise<Media[]> => {
    const res = await api.get("/admin/media");
    return res.data.map(mapApiMedia);
  },
  getPublicAll: async (): Promise<Media[]> => {
    const res = await api.get("/store/media");
    return res.data.map(mapApiMedia);
  },
  create: async (data: any) => {
    return api.post("/admin/media", data);
  },
  update: async (id: string, data: any) => {
    return api.put(`/admin/media/${id}`, data);
  },
  delete: async (id: string) => {
    return api.delete(`/admin/media/${id}`);
  },
};

const mapHomeSlide = (item: any): HomeSlide => ({
  ...item,
  id: item.id.toString(),
  sortOrder: Number(item.sortOrder || 0),
  displayDurationMs: Number(item.displayDurationMs || 8000),
});

export const apiHomeSlides = {
  getAll: async (): Promise<HomeSlide[]> => {
    const res = await api.get("/admin/home-slides");
    return res.data.map(mapHomeSlide);
  },
  create: async (data: Partial<HomeSlide>) => {
    const res = await api.post("/admin/home-slides", data);
    return mapHomeSlide(res.data);
  },
  update: async (id: string, data: Partial<HomeSlide>) => {
    const res = await api.put(`/admin/home-slides/${id}`, data);
    return mapHomeSlide(res.data);
  },
  reorder: async (ids: string[]): Promise<HomeSlide[]> => {
    const res = await api.put("/admin/home-slides/reorder", { ids });
    return res.data.map(mapHomeSlide);
  },
  delete: async (id: string) => {
    return api.delete(`/admin/home-slides/${id}`);
  },
};

const mapStoreHero = (item: any): StoreHero => ({
  ...item,
  id: item.id.toString(),
  sortOrder: Number(item.sortOrder || 0),
});

export const apiStoreHeroes = {
  getAll: async (scope?: StoreHeroScope): Promise<StoreHero[]> => {
    const res = await api.get("/admin/store-heroes", {
      params: scope ? { scope } : undefined,
    });
    return res.data.map(mapStoreHero);
  },
  create: async (data: Partial<StoreHero>) => {
    const res = await api.post("/admin/store-heroes", data);
    return mapStoreHero(res.data);
  },
  update: async (id: string, data: Partial<StoreHero>) => {
    const res = await api.put(`/admin/store-heroes/${id}`, data);
    return mapStoreHero(res.data);
  },
  reorder: async (
    scope: StoreHeroScope,
    ids: string[],
  ): Promise<StoreHero[]> => {
    const res = await api.put("/admin/store-heroes/reorder", { scope, ids });
    return res.data.map(mapStoreHero);
  },
  delete: async (id: string) => {
    return api.delete(`/admin/store-heroes/${id}`);
  },
};

const mapStorefrontAnnouncement = (item: any): StorefrontAnnouncement => ({
  ...item,
  id: String(item.id),
  targetId: item.targetId == null ? null : Number(item.targetId),
  priority: Number(item.priority || 0),
  version: Number(item.version || 1),
});

export const apiStorefrontAnnouncements = {
  getAll: async (): Promise<StorefrontAnnouncement[]> => {
    const res = await api.get("/admin/storefront-announcements");
    return res.data.map(mapStorefrontAnnouncement);
  },
  create: async (
    data: Omit<
      StorefrontAnnouncement,
      "id" | "version" | "createdAt" | "updatedAt"
    >,
  ) => {
    const res = await api.post("/admin/storefront-announcements", data);
    return mapStorefrontAnnouncement(res.data);
  },
  update: async (id: string, data: Partial<StorefrontAnnouncement>) => {
    const res = await api.put(`/admin/storefront-announcements/${id}`, data);
    return mapStorefrontAnnouncement(res.data);
  },
  updateStatus: async (id: string, active: boolean) => {
    const res = await api.patch(
      `/admin/storefront-announcements/${id}/status`,
      { active },
    );
    return mapStorefrontAnnouncement(res.data);
  },
  delete: async (id: string) =>
    api.delete(`/admin/storefront-announcements/${id}`),
};

const mapStorefrontCampaignCoupon = (item: any): StorefrontCampaignCoupon => ({
  ...mapCoupon(item),
  id: String(item.id),
  discountType: item.discountType,
});

const mapStorefrontCampaign = (item: any): StorefrontCampaign => ({
  ...item,
  id: String(item.id),
  couponId: Number(item.couponId),
  coupon: mapStorefrontCampaignCoupon(item.coupon),
});

export const apiStorefrontCampaigns = {
  getAll: async (): Promise<StorefrontCampaign[]> => {
    const res = await api.get("/admin/storefront-campaigns");
    return res.data.map(mapStorefrontCampaign);
  },
  getAvailableCoupons: async (
    campaignId?: string,
  ): Promise<StorefrontCampaignCoupon[]> => {
    const res = await api.get("/admin/storefront-campaigns/available-coupons", {
      params: campaignId ? { campaignId } : undefined,
    });
    return res.data.map(mapStorefrontCampaignCoupon);
  },
  create: async (data: Partial<StorefrontCampaign>) => {
    const res = await api.post("/admin/storefront-campaigns", data);
    return mapStorefrontCampaign(res.data);
  },
  update: async (id: string, data: Partial<StorefrontCampaign>) => {
    const res = await api.put(`/admin/storefront-campaigns/${id}`, data);
    return mapStorefrontCampaign(res.data);
  },
  updateActive: async (id: string, active: boolean) => {
    const res = await api.patch(`/admin/storefront-campaigns/${id}/active`, {
      active,
    });
    return mapStorefrontCampaign(res.data);
  },
  delete: async (id: string) => api.delete(`/admin/storefront-campaigns/${id}`),
};

const mapNullableNumber = (value: any) =>
  value === null || value === undefined || value === "" ? null : Number(value);

const mapCoupon = (item: any): Coupon => ({
  ...item,
  id: item.id.toString(),
  discountValue: Number(item.discountValue || 0),
  minSubtotal: mapNullableNumber(item.minSubtotal),
  maxDiscount: mapNullableNumber(item.maxDiscount),
  usageLimit: item.usageLimit ?? null,
  usedCount: Number(item.usedCount || 0),
  active: item.active !== false,
});

export const apiCoupons = {
  getAll: async (): Promise<Coupon[]> => {
    const res = await api.get("/admin/coupons");
    return res.data.map(mapCoupon);
  },
  create: async (data: Partial<Coupon>) => {
    const res = await api.post("/admin/coupons", data);
    return mapCoupon(res.data);
  },
  update: async (id: string, data: Partial<Coupon>) => {
    const res = await api.put(`/admin/coupons/${id}`, data);
    return mapCoupon(res.data);
  },
  delete: async (id: string) => {
    return api.delete(`/admin/coupons/${id}`);
  },
};

export interface RaffleCouponRecord {
  id: string;
  code: string;
  name: string | null;
  discountType: "PERCENTAGE" | "FIXED";
  discountValue: number;
  raffleId: string | null;
  minTickets: number | null;
  maxDiscount: number | null;
  usageLimit: number | null;
  usedCount: number;
  active: boolean;
  startsAt: string | null;
  expiresAt: string | null;
  raffle?: { id: number; title: string } | null;
}

export interface RaffleCouponValidationResponse {
  code: string;
  name?: string | null;
  discountType: "PERCENTAGE" | "FIXED";
  discountValue: number;
  subtotal: number;
  discountTotal: number;
  total: number;
}

export interface RaffleTicketAssignment {
  mainTicketNumber: string;
  extraOpportunities: string[];
}

const mapRaffleCoupon = (item: any): RaffleCouponRecord => ({
  ...item,
  id: String(item.id),
  raffleId: item.raffleId == null ? null : String(item.raffleId),
  discountValue: Number(item.discountValue || 0),
  minTickets: mapNullableNumber(item.minTickets),
  maxDiscount: mapNullableNumber(item.maxDiscount),
  usageLimit: mapNullableNumber(item.usageLimit),
  usedCount: Number(item.usedCount || 0),
  active: item.active !== false,
});

export const apiRaffleCoupons = {
  getRaffleOptions: async (): Promise<Array<{ id: string; title: string }>> =>
    (await api.get("/admin/raffle-coupons/raffle-options")).data.map((item: any) => ({
      id: String(item.id),
      title: item.title,
    })),
  getAll: async (): Promise<RaffleCouponRecord[]> =>
    (await api.get("/admin/raffle-coupons")).data.map(mapRaffleCoupon),
  create: async (data: Partial<RaffleCouponRecord>) =>
    mapRaffleCoupon((await api.post("/admin/raffle-coupons", data)).data),
  update: async (id: string, data: Partial<RaffleCouponRecord>) =>
    mapRaffleCoupon((await api.put(`/admin/raffle-coupons/${id}`, data)).data),
  delete: (id: string) => api.delete(`/admin/raffle-coupons/${id}`),
  validate: async (
    code: string,
    raffleId: string | number,
    tickets: string[],
  ): Promise<RaffleCouponValidationResponse> =>
    (
      await api.post("/raffle-coupons/validate", {
        code,
        raffleId: Number(raffleId),
        tickets,
      })
    ).data,
};

export const apiCategories = {
  getAll: async (): Promise<Category[]> => {
    const res = await api.get("/admin/categories");
    return res.data.map((item: any) => ({
      id: item.id.toString(),
      name: item.name,
      icon: item.icon || "folder",
      subcategories: item.subcategories
        ? item.subcategories.map((s: any) => ({
            id: s.id.toString(),
            name: s.name,
            categoryId: s.categoryId.toString(),
          }))
        : [],
      count: 0,
    }));
  },
  create: async (data: any) => api.post("/admin/categories", data),
  update: async (id: string, data: any) =>
    api.put(`/admin/categories/${id}`, data),
  delete: async (id: string) => api.delete(`/admin/categories/${id}`),
  deleteSubcategory: async (id: string) => api.delete(`/admin/subcategories/${id}`),
};

export const apiOrders = {
  getAll: async (): Promise<Order[]> => {
    const res = await api.get("/store/orders/admin");
    return res.data.map((item: any) => mapOrderResponse(item));
  },
  getById: async (id: string): Promise<Order> => {
    const res = await api.get(`/store/orders/admin/${id}`);
    return mapOrderResponse(res.data);
  },
  updateStatus: async (id: string, status: string): Promise<Order> => {
    const res = await api.patch(`/store/orders/admin/${id}/status`, { status });
    return mapOrderResponse(res.data);
  },
  cancel: async (id: string) => {
    return api.delete(`/store/orders/admin/${id}`);
  },
  restore: async (id: string): Promise<Order> => {
    const res = await api.post(`/store/orders/admin/${id}/restore`);
    return mapOrderResponse(res.data);
  },
  delete: async (id: string) => {
    return api.delete(`/store/orders/admin/${id}`);
  },
  resendWhatsApp: async (id: string) => {
    return api.post(`/store/orders/admin/${id}/resend-whatsapp`);
  },
  refundMercadoPago: async (id: string): Promise<Order> => {
    const res = await api.post(`/store/orders/admin/${id}/refund`);
    return mapOrderResponse(res.data);
  },
  updateCustomer: async (
    id: string,
    data: {
      customerName: string;
      customerPhone: string;
      shippingState?: string | null;
    },
  ): Promise<Order> => {
    const res = await api.patch(`/store/orders/admin/${id}/customer`, data);
    return mapOrderResponse(res.data);
  },
  replaceItem: async (
    id: string,
    data: {
      sourceProductId: number;
      replacementProductId: number;
      reason: string;
      customerAuthorized: true;
      deliveryConfirmed: true;
      expectedCurrentTotal: number;
      expectedNewTotal: number;
      expectedNewSubtotal: number;
      expectedNewDiscount: number;
      expectedPaidAmount: number;
    },
  ): Promise<Order> => {
    const res = await api.post(`/store/orders/admin/${id}/replace-item`, data);
    return mapOrderResponse(res.data);
  },
  previewItemReplacement: async (
    id: string,
    data: { sourceProductId: number; replacementProductId: number },
  ): Promise<OrderReplacementQuote> => {
    const res = await api.post(`/store/orders/admin/${id}/replace-item/preview`, data);
    return res.data;
  },
  getWhatsAppLogs: async (id: string): Promise<WhatsAppMessageLog[]> => {
    const res = await api.get(`/store/orders/admin/${id}/whatsapp-logs`);
    return res.data.map((item: any) => ({
      id: item.id.toString(),
      status: item.status,
      errorMessage: item.errorMessage,
      instanceName: item.instanceName,
      orderId: item.orderId,
      recipientPhone: item.recipientPhone,
      sentAt: item.sentAt,
      templateUsed: item.templateUsed,
      ticketSaleId: item.ticketSaleId,
      attempt: item.attempt ?? 1,
      jobId: item.jobId,
      lastStatusAt: item.lastStatusAt,
      messageId: item.messageId,
      providerStatus: item.providerStatus,
    }));
  },
  markRead: async (ids: string[]) => {
    return api.post("/store/orders/admin/read", {
      ids: ids.map((id) => Number(id)),
    });
  },
};

export const apiBilling = {
  getAll: async (): Promise<{
    services: AnnualService[];
    charges: ExtraCharge[];
    payments: BillingPayment[];
  }> => {
    const [services, charges, payments] = await Promise.all([
      api.get("/admin/billing/annual-services"),
      api.get("/admin/billing/extra-charges"),
      api.get("/admin/billing/payments"),
    ]);

    return {
      services: services.data.map((s: any) => ({
        id: s.id.toString(),
        concept: s.concept,
        description: s.description || "",
        amount: parseFloat(s.amount),
        isPaid: s.isPaid,
        contractDate: s.contractDate || "",
        dueDate: s.expirationDate || "",
        iconType: s.iconType,
        displayOrder: s.displayOrder ?? 0,
      })),
      charges: charges.data.map((c: any) => ({
        id: c.id.toString(),
        concept: c.concept,
        amount: parseFloat(c.amount),
        status: c.isPaid ? "paid" : "pending",
        date: c.chargeDate,
        displayOrder: c.displayOrder ?? 0,
      })),
      payments: payments.data.map((p: any) => ({
        id: p.id.toString(),
        amount: parseFloat(p.amount),
        paymentDate: p.paymentDate,
        concept: p.concept,
        notes: p.notes || "",
        createdAt: p.createdAt,
        displayOrder: p.displayOrder ?? 0,
      })),
    };
  },

  createService: async (data: any) =>
    api.post("/admin/billing/annual-services", data),
  updateService: async (id: string, data: any) =>
    api.put(`/admin/billing/annual-services/${id}`, data),
  deleteService: async (id: string) =>
    api.delete(`/admin/billing/annual-services/${id}`),
  toggleService: async (id: string, isPaid: boolean) =>
    api.put(`/admin/billing/annual-services/${id}`, { isPaid }),
  reorderServices: async (ids: string[]) =>
    api.put("/admin/billing/annual-services/reorder", { ids }),

  createCharge: async (data: any) =>
    api.post("/admin/billing/extra-charges", data),
  updateCharge: async (id: string, data: any) =>
    api.put(`/admin/billing/extra-charges/${id}`, data),
  deleteCharge: async (id: string) =>
    api.delete(`/admin/billing/extra-charges/${id}`),
  toggleCharge: async (id: string, isPaid: boolean) =>
    api.put(`/admin/billing/extra-charges/${id}`, { isPaid }),
  reorderCharges: async (ids: string[]) =>
    api.put("/admin/billing/extra-charges/reorder", { ids }),

  createPayment: async (data: any) => api.post("/admin/billing/payments", data),
  updatePayment: async (id: string, data: any) =>
    api.put(`/admin/billing/payments/${id}`, data),
  deletePayment: async (id: string) =>
    api.delete(`/admin/billing/payments/${id}`),
  reorderPayments: async (ids: string[]) =>
    api.put("/admin/billing/payments/reorder", { ids }),
};

export const apiPayments = {
  getAll: async (): Promise<SalesChannel[]> => {
    const res = await api.get("/admin/payment-channels");
    return res.data.map((item: any) => ({
      id: item.id.toString(),
      name: item.name,
      purpose: item.purpose,
      bank: item.bank,
      beneficiary: item.beneficiary,
      account: item.accountNumber || "",
      clabe: item.clabe || "",
      card: item.card || "",
    }));
  },
  create: async (data: any) => api.post("/admin/payment-channels", data),
  update: async (id: string, data: any) =>
    api.put(`/admin/payment-channels/${id}`, data),
  delete: async (id: string) => api.delete(`/admin/payment-channels/${id}`),
};

export const apiWhatsApp = {
  getAll: async (): Promise<WhatsAppChannel[]> => {
    const res = await api.get("/admin/whatsapp-channels");
    return res.data.map((item: any) => ({
      id: item.id.toString(),
      name: item.name,
      purpose: item.purpose,
      phone: item.phone,
      template: item.template,
      active: item.active,
      provider: item.provider || "EVOLUTION",
      deliveryStrategy: item.deliveryStrategy || "STANDARD",
      instanceName: item.instanceName,
      kapsoPhoneNumberId: item.kapsoPhoneNumberId,
      kapsoBusinessAccountId: item.kapsoBusinessAccountId,
      templates: item.templates || [],
    }));
  },
  create: async (data: any) => api.post("/admin/whatsapp-channels", data),
  update: async (id: string, data: any) =>
    api.put(`/admin/whatsapp-channels/${id}`, data),
  delete: async (id: string) => api.delete(`/admin/whatsapp-channels/${id}`),
  toggleStatus: async (id: string, active: boolean) =>
    api.put(`/admin/whatsapp-channels/${id}`, { active }),

  // Evolution Proxy
  getStatus: async (instanceName: string) =>
    api.get(`/admin/whatsapp/status/${instanceName}`),
  connect: async (
    instanceName: string,
    method: "qr" | "pairing_code",
    phone?: string,
  ) =>
    api.post(`/admin/whatsapp/connect/${instanceName}`, {
      method,
      ...(method === "pairing_code" ? { phone } : {}),
    }),
  disconnect: async (instanceName: string) =>
    api.post(`/admin/whatsapp/disconnect/${instanceName}`),
  configureWebhook: async (instanceName: string) =>
    api.post(`/admin/whatsapp/webhook/${instanceName}`),
  getKapsoStatus: async (phoneNumberId: string, businessAccountId?: string) =>
    api.post("/admin/whatsapp/kapso/channel-diagnostics", {
      phoneNumberId,
      businessAccountId,
    }),
  syncKapsoTemplates: async (
    channelId?: string,
    variant: "LEGACY" | "SIMPLIFIED" | "SIMPLIFIED_TICKET" = "LEGACY",
    target?: { scope?: "STORE" | "RAFFLES"; type?: string },
  ) =>
    api.post("/admin/whatsapp/kapso/sync-templates", {
      ...(channelId ? { channelId: Number(channelId) } : {}),
      variant,
      ...target,
    }),
  activateKapsoTemplate: async (data: {
    channelId?: number;
    variant: "LEGACY" | "SIMPLIFIED" | "SIMPLIFIED_TICKET";
    scope: "STORE" | "RAFFLES";
    type: string;
  }) => api.post("/admin/whatsapp/kapso/activate-template", data),
  deleteKapsoTemplate: async (data: {
    channelId?: number;
    variant: "LEGACY" | "SIMPLIFIED" | "SIMPLIFIED_TICKET";
    scope: "STORE" | "RAFFLES";
    type: string;
    templateName: string;
    contentHash: string;
    confirmationName: string;
  }) => api.post("/admin/whatsapp/kapso/delete-template", data),
  getKapsoTemplateReadiness: async (
    channelId?: string,
    variant: "LEGACY" | "SIMPLIFIED" | "SIMPLIFIED_TICKET" = "LEGACY",
    target?: { scope: "STORE" | "RAFFLES"; type: string },
  ) =>
    api.get("/admin/whatsapp/kapso/template-readiness", {
      params: {
        ...(channelId ? { channelId: Number(channelId) } : {}),
        variant,
        ...target,
      },
    }),
  createKapsoSetupLink: async (data: {
    target: "PRINCIPAL" | "SPECIALIZED";
    channelId?: number;
    returnUrl: string;
  }) => api.post("/admin/whatsapp/kapso/onboarding/setup-link", data),
  getKapsoOnboardingSession: async (sessionId: string) =>
    api.get(`/admin/whatsapp/kapso/onboarding/sessions/${sessionId}`),
  disconnectKapso: async (data: {
    target: "PRINCIPAL" | "SPECIALIZED";
    channelId?: number;
  }) => api.post("/admin/whatsapp/kapso/onboarding/disconnect", data),
};

export const apiChannels = {
  getOverview: async (): Promise<ChannelsOverview> => {
    const res = await api.get("/admin/channels/overview");
    return res.data;
  },
  createSpecialized: async (data: any) => api.post("/admin/channels", data),
  deleteSpecialized: async (purpose: string) =>
    api.delete(`/admin/channels/${encodeURIComponent(purpose)}`),
};

export const apiUsers = {
  getAll: async (): Promise<User[]> => {
    const res = await api.get("/admin/users");
    return res.data.map((item: any) => ({
      id: item.id.toString(),
      name: item.name,
      username: item.username,
      email: item.email || "",
      phone: item.phone,
      isActive: item.active,
      createdAt: item.createdAt,
      receiveNotifications: item.receiveNotifications,
      notificationEmail: item.notificationEmail || item.email,
      contactProfile: item.contactProfile,
      role: item.role.toLowerCase(),
      permissions: item.permissions || [],
    }));
  },
  create: async (data: any) => api.post("/admin/users", data),
  update: async (id: string, data: any) => api.put(`/admin/users/${id}`, data),
  updateContact: async (id: string, data: any) =>
    api.put(`/admin/users/${id}/contact`, data),
  delete: async (id: string) => api.delete(`/admin/users/${id}`),
  toggleStatus: async (id: string, active: boolean) =>
    api.put(`/admin/users/${id}`, { active }),
};

export const apiSystem = {
  getConfig: async (): Promise<Record<string, string>> => {
    const res = await api.get("/admin/settings");
    const flat: Record<string, string> = {};
    Object.values(res.data).forEach((group: any) => {
      Object.entries(group).forEach(([k, v]) => {
        flat[k] = v as string;
      });
    });
    return flat;
  },

  getPublicConfig: async (): Promise<Record<string, string>> => {
    const res = await api.get("/store/settings");
    const flat: Record<string, string> = {};
    Object.values(res.data).forEach((group: any) => {
      Object.entries(group).forEach(([key, value]) => {
        flat[key] = value as string;
      });
    });
    return flat;
  },

  updateConfig: async (
    configData: Record<string, string | number | boolean>,
  ) => {
    const settings = Object.entries(configData).map(([key, value]) => ({
      key,
      value: String(value),
      group: key.startsWith("storage_r2_")
        ? "storage"
        : key.startsWith("storefront_")
          ? "storefront"
          : "general",
    }));
    return api.put("/admin/settings", { settings });
  },

  getShippingZones: async (): Promise<StateZone[]> => {
    const res = await api.get("/admin/shipping-zones");
    return res.data.map((item: any) => ({
      id: item.id.toString(),
      name: item.name,
      zone: item.zoneType,
      active: item.active,
    }));
  },

  updateShippingZone: async (
    id: string,
    data: { zoneType?: string; active?: boolean },
  ) => {
    return api.put(`/admin/shipping-zones/${id}`, data);
  },

  updateShippingZones: async (zones: any[]) => {
    const promises = zones.map((z) =>
      api.put(`/admin/shipping-zones/${z.id}`, {
        zoneType: z.zone,
        active: z.active,
      }),
    );
    return Promise.all(promises);
  },

  updateLogo: async (logoUrl: string) => {
    return api.post("/admin/settings/logo", { logoUrl });
  },
};

export interface InventoryIntegrityIssue {
  productId: number;
  productName: string;
  issueType: "ORPHAN_RESERVED_BIRD" | "COMPLETED_ORDER_RESERVED_BIRD";
  message: string;
  canRelease: boolean;
  orderReferences: Array<{
    id: number;
    status: string;
    customerName: string;
    createdAt: string;
  }>;
  paymentHoldReferences: Array<{
    id: string;
    status: string;
    expiresAt: string;
  }>;
}

export const apiInventoryIntegrity = {
  audit: async (): Promise<{
    checkedAt: string;
    count: number;
    issues: InventoryIntegrityIssue[];
  }> => {
    const res = await api.get("/admin/inventory-integrity");
    return res.data;
  },
  releaseOrphanReservation: async (productId: number) => {
    const res = await api.post(
      `/admin/inventory-integrity/${productId}/release`,
    );
    return res.data as { productId: number; productName: string };
  },
};

export const apiRaffles = {
  getAll: async (): Promise<Raffle[]> => {
    const res = await api.get("/raffles/admin");
    return res.data.map((item: any) => ({
      ...item,
      id: item.id.toString(),
      editionNumber:
        item.editionNumber == null ? null : Number(item.editionNumber),
      ticketPrice: parseFloat(item.ticketPrice),
      published: item.published !== false,
      featured: item.featured === true,
      featuredOrder:
        item.featuredOrder == null ? null : Number(item.featuredOrder),
      earlyAccessEnabled: item.earlyAccessEnabled === true,
      earlyAccessConfigured: item.earlyAccessConfigured === true,
      earlyAccessCodeAvailable: item.earlyAccessCodeAvailable === true,
    }));
  },
  create: async (data: any) => api.post("/raffles", data),
  update: async (id: string, data: any) => api.put(`/raffles/${id}`, data),
  updatePublication: async (id: string, published: boolean) =>
    api.patch(`/raffles/${id}/publication`, { published }),
  updateFeatured: async (
    id: string,
    featured: boolean,
    featuredOrder?: number | null,
  ) => api.patch(`/raffles/${id}/featured`, { featured, featuredOrder }),
  getTicketAssignments: async (
    id: string | number,
  ): Promise<RaffleTicketAssignment[]> =>
    (
      await api.get(
        `/raffles/admin/${encodeURIComponent(String(id))}/ticket-assignments`,
      )
    ).data,
  getResult: async (id: string): Promise<RaffleResultAdmin> => {
    const response = await api.get(
      `/raffles/admin/${encodeURIComponent(id)}/result`,
    );
    return response.data;
  },
  previewResult: async (
    id: string,
    results: Array<{ prizeId: number; referenceNumber: string }>,
  ): Promise<RaffleResultPreview> => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/result/preview`,
      { results },
    );
    return response.data;
  },
  saveResultDraft: async (
    id: string,
    prizeId: number,
    referenceNumber: string,
  ): Promise<{
    id: number;
    draftReferenceNumber: string;
    updatedAt: string;
  }> => {
    const response = await api.patch(
      `/raffles/admin/${encodeURIComponent(id)}/result/drafts/${prizeId}`,
      { referenceNumber },
    );
    return response.data;
  },
  publishResult: async (
    id: string,
    results: Array<{ prizeId: number; referenceNumber: string }>,
  ): Promise<{
    raffle: Raffle;
    preview: RaffleResultPreview;
    resultPublishedAt: string;
  }> => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/result`,
      { results },
    );
    return {
      ...response.data,
      raffle: {
        ...response.data.raffle,
        id: String(response.data.raffle.id),
        ticketPrice: Number(response.data.raffle.ticketPrice),
      },
    };
  },
  getCommunicationTestTarget: async (
    id: string,
  ): Promise<RaffleCommunicationTestTarget> => {
    const response = await api.get(
      `/raffles/admin/${encodeURIComponent(id)}/communication-test-target`,
    );
    return response.data;
  },
  sendCommunicationTest: async (
    id: string,
    kind:
      | "DRAW_REMINDER"
      | "DATE_CHANGE"
      | "RAFFLE_INVITATION"
      | "PARTICIPANT_COUPON",
    data: {
      couponId?: number;
      purpose?: RaffleParticipantCouponPurpose;
      message?: string;
      instructions?: string;
    } = {},
  ) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/communication-test/${kind}`,
      data,
    );
    return response.data;
  },
  getResultCommunication: async (
    id: string,
  ): Promise<RaffleResultCommunicationOverview> => {
    const response = await api.get(
      `/raffles/admin/${encodeURIComponent(id)}/result/communication`,
    );
    return response.data;
  },
  getDrawReminder: async (
    id: string,
  ): Promise<import("./types").RaffleDrawReminderOverview> => {
    const response = await api.get(
      `/raffles/admin/${encodeURIComponent(id)}/draw-reminder`,
    );
    return response.data;
  },
  createDrawReminderCampaign: async (id: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/draw-reminder/campaign`,
    );
    return response.data;
  },
  scheduleDrawReminderCampaign: async (id: string, scheduledFor: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/draw-reminder/schedule`,
      { scheduledFor },
    );
    return response.data;
  },
  cancelDrawReminderSchedule: async (id: string) => {
    const response = await api.delete(
      `/raffles/admin/${encodeURIComponent(id)}/draw-reminder/schedule`,
    );
    return response.data;
  },
  getDateChange: async (
    id: string,
  ): Promise<import("./types").RaffleDateChangeOverview> => {
    const response = await api.get(
      `/raffles/admin/${encodeURIComponent(id)}/date-change`,
    );
    return response.data;
  },
  createDateChangeCampaign: async (id: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/date-change/campaign`,
    );
    return response.data;
  },
  scheduleDateChangeCampaign: async (id: string, scheduledFor: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/date-change/schedule`,
      { scheduledFor },
    );
    return response.data;
  },
  closeDateChangeCampaign: async (id: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/date-change/close`,
    );
    return response.data;
  },
  getParticipantCouponOverview: async (
    id: string,
  ): Promise<import("./types").RaffleParticipantCouponOverview> => {
    const response = await api.get(
      `/raffles/admin/${encodeURIComponent(id)}/participant-coupon`,
    );
    return response.data;
  },
  createParticipantCouponCampaign: async (
    id: string,
    data: {
      couponId: number;
      purpose: import("./types").RaffleParticipantCouponPurpose;
      message: string;
      instructions?: string;
    },
  ) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/participant-coupon/campaign`,
      data,
    );
    return response.data;
  },
  retryParticipantCouponCampaign: async (id: string, campaignId: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/participant-coupon/campaigns/${encodeURIComponent(campaignId)}/retry`,
    );
    return response.data;
  },
  createResultCampaign: async (
    id: string,
    audience: RaffleResultCampaignAudience,
  ) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/result/campaigns`,
      { audience },
    );
    return response.data;
  },
  retryResultCampaign: async (id: string, campaignId: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/result/campaigns/${encodeURIComponent(campaignId)}/retry`,
    );
    return response.data;
  },
  getInvitationOverview: async (
    id: string,
    params: {
      audienceId?: string;
      audiencePreset?: "PAID_PARTICIPANTS" | "AUTHORIZED_PARTICIPANTS";
      frequencyWindowDays?: number;
    } = {},
  ): Promise<RaffleInvitationOverview> => {
    const response = await api.get(
      `/raffles/admin/${encodeURIComponent(id)}/invitations`,
      { params },
    );
    return response.data;
  },
  createInvitationCampaign: async (
    id: string,
    data: {
      audienceId?: string | null;
      audiencePreset?: "PAID_PARTICIPANTS" | "AUTHORIZED_PARTICIPANTS";
      frequencyWindowDays: number;
    },
  ) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/invitations`,
      data,
    );
    return response.data;
  },
  retryInvitationCampaign: async (id: string, campaignId: string) => {
    const response = await api.post(
      `/raffles/admin/${encodeURIComponent(id)}/invitations/${encodeURIComponent(campaignId)}/retry`,
    );
    return response.data;
  },
  updatePrizeFulfillment: async (
    id: string,
    prizeId: number,
    data: {
      status: RafflePrizeFulfillmentStatus;
      notes?: string | null;
    },
  ) => {
    const response = await api.patch(
      `/raffles/admin/${encodeURIComponent(id)}/result/prizes/${prizeId}/fulfillment`,
      data,
    );
    return response.data;
  },
  reorderFeatured: async (ids: string[]): Promise<Raffle[]> => {
    const res = await api.put("/raffles/featured/reorder", {
      ids: ids.map((id) => Number(id)),
    });
    return res.data.map((item: any) => ({
      ...item,
      id: item.id.toString(),
      ticketPrice: parseFloat(item.ticketPrice),
      published: item.published !== false,
      featured: item.featured === true,
      featuredOrder:
        item.featuredOrder == null ? null : Number(item.featuredOrder),
      earlyAccessEnabled: item.earlyAccessEnabled === true,
      earlyAccessConfigured: item.earlyAccessConfigured === true,
      earlyAccessCodeAvailable: item.earlyAccessCodeAvailable === true,
    }));
  },
  remove: async (id: string) => api.delete(`/raffles/${id}`),
};

export const apiRaffleParticipations = {
  getAll: async (): Promise<RaffleParticipation[]> => {
    const response = await api.get("/ticket-sales/admin/participations");
    return response.data;
  },
  getById: async (id: string): Promise<RaffleParticipation> => {
    const response = await api.get(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}`,
    );
    return response.data;
  },
  downloadTicket: async (id: string): Promise<Blob> => {
    const response = await api.get(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/ticket`,
      { responseType: "blob" },
    );
    return response.data;
  },
  getRaffleOverview: async (
    raffleId: string | number,
  ): Promise<RaffleOperationalOverview> => {
    const response = await api.get(
      `/ticket-sales/admin/raffles/${encodeURIComponent(String(raffleId))}/overview`,
    );
    return response.data;
  },
  createAdminParticipation: async (
    raffleId: string | number,
    data: {
      tickets: string[];
      customerName: string;
      customerPhone: string;
      customerState?: string | null;
      couponCode?: string | null;
      origin?: Exclude<RaffleParticipationOrigin, "MIXED">;
    },
  ): Promise<RaffleParticipation> => {
    const response = await api.post(
      `/ticket-sales/admin/raffles/${encodeURIComponent(String(raffleId))}/participations`,
      data,
    );
    return response.data;
  },
  getAvailabilityEventsUrl: () =>
    `${API_BASE_URL}/raffles/ticket-availability/events`,
  updateStatus: async (id: string, paymentStatus: "PAID" | "CANCELLED") => {
    const response = await api.patch(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/status`,
      { paymentStatus },
    );
    return response.data as RaffleParticipation;
  },
  updateFinancialDisposition: async (
    id: string,
    data: {
      financialStatus: Exclude<RaffleFinancialStatus, "MIXED">;
      origin: Exclude<RaffleParticipationOrigin, "MIXED">;
      reason?: RaffleFinancialReason | null;
      note?: string | null;
    },
  ): Promise<RaffleParticipation> => {
    const response = await api.patch(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/financial-disposition`,
      data,
    );
    return response.data;
  },
  restore: async (id: string): Promise<RaffleParticipation> => {
    const response = await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/restore`,
    );
    return response.data;
  },
  restoreAndConfirmPayment: async (
    id: string,
  ): Promise<RaffleParticipation> => {
    const response = await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/restore-paid`,
    );
    return response.data;
  },
  revertPaymentConfirmation: async (
    id: string,
  ): Promise<RaffleParticipation> => {
    const response = await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/revert-payment-confirmation`,
    );
    return response.data;
  },
  cancelPaidParticipation: async (
    id: string,
    data: {
      reason: RafflePaidCancellationReason;
      note?: string | null;
    },
  ): Promise<RaffleParticipation> => {
    const response = await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/cancel-paid`,
      data,
    );
    return response.data;
  },
  updateParticipant: async (
    id: string,
    data: {
      customerName: string;
      customerPhone: string;
      customerState?: string | null;
    },
  ): Promise<RaffleParticipation> => {
    const response = await api.patch(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/participant`,
      data,
    );
    return response.data;
  },
  resendWhatsApp: async (id: string): Promise<void> => {
    await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/resend-whatsapp`,
    );
  },
  generatePrivateLink: async (
    id: string,
    scope?: "PARTICIPATION" | "CONSOLIDATED",
  ): Promise<{
    url: string;
    expiresAt: string;
    scope: "PARTICIPATION" | "CONSOLIDATED" | "STATUS_ONLY";
  }> => {
    const response = await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/private-link`,
      scope ? { scope } : {},
    );
    return response.data;
  },
  sendPrivateLink: async (
    id: string,
    scope?: "PARTICIPATION" | "CONSOLIDATED",
  ): Promise<{
    success: boolean;
    status: "queued";
    expiresAt: string;
    scope: "PARTICIPATION" | "CONSOLIDATED" | "STATUS_ONLY";
  }> => {
    const response = await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/private-link/send`,
      scope ? { scope } : {},
    );
    return response.data;
  },
  refundMercadoPago: async (id: string): Promise<RaffleParticipation> => {
    const response = await api.post(
      `/ticket-sales/admin/participations/${encodeURIComponent(id)}/refund`,
    );
    return response.data;
  },
};

export const apiRaffleIntelligence = {
  getOverview: async (
    params: Record<string, any> = {},
  ): Promise<RaffleIntelligenceOverview> => {
    const res = await api.get("/admin/raffle-intelligence/overview", {
      params,
    });
    return res.data;
  },
  getSegments: async (
    params: Record<string, any> = {},
  ): Promise<RaffleIntelligenceSegment[]> => {
    const res = await api.get("/admin/raffle-intelligence/segments", {
      params,
    });
    return res.data;
  },
  getParticipants: async (
    params: Record<string, any> = {},
  ): Promise<{
    data: RaffleParticipantIntelligence[];
    meta: { total: number; page: number; pageSize: number; totalPages: number };
  }> => {
    const res = await api.get("/admin/raffle-intelligence/participants", {
      params,
    });
    return res.data;
  },
  exportParticipants: async (params: Record<string, any> = {}) => {
    const res = await api.get("/admin/raffle-intelligence/export", {
      params,
      responseType: "blob",
    });
    const url = window.URL.createObjectURL(
      new Blob([res.data], { type: "text/csv;charset=utf-8;" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute(
      "download",
      `raffle-intelligence-${new Date().toISOString().slice(0, 10)}.csv`,
    );
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
  },
  getAudiences: async (): Promise<RaffleAudience[]> => {
    const res = await api.get("/admin/raffle-intelligence/audiences");
    return res.data;
  },
  getAudienceOptions: async (): Promise<{
    raffles: Array<{ id: number; title: string; status: string }>;
    states: string[];
  }> => {
    const res = await api.get("/admin/raffle-intelligence/audiences/options");
    return res.data;
  },
  previewAudience: async (data: {
    rules?: RaffleAudienceRules;
    audienceId?: string;
    targetRaffleId?: number;
    frequencyWindowDays?: number;
  }): Promise<RaffleAudiencePreview> => {
    const res = await api.post(
      "/admin/raffle-intelligence/audiences/preview",
      data,
    );
    return res.data;
  },
  createAudience: async (data: {
    name: string;
    description?: string | null;
    rules: RaffleAudienceRules;
    active?: boolean;
  }): Promise<RaffleAudience> => {
    const res = await api.post("/admin/raffle-intelligence/audiences", data);
    return res.data;
  },
  updateAudience: async (
    id: string,
    data: Partial<{
      name: string;
      description: string | null;
      rules: RaffleAudienceRules;
      active: boolean;
    }>,
  ): Promise<RaffleAudience> => {
    const res = await api.patch(
      `/admin/raffle-intelligence/audiences/${encodeURIComponent(id)}`,
      data,
    );
    return res.data;
  },
  deleteAudience: async (id: string): Promise<void> => {
    await api.delete(
      `/admin/raffle-intelligence/audiences/${encodeURIComponent(id)}`,
    );
  },
};

export interface MediaVaultItem {
  id: string;
  assetId: string;
  uploadedByName: string;
  downloadName: string;
  expiresAt: string;
  downloadedAt: string | null;
  downloadCount: number;
  createdAt: string;
  mediaType: "PHOTO" | "VIDEO";
  mimeType: string;
  status: "UPLOADING" | "PROCESSING" | "READY" | "FAILED";
  mediaUrl: string | null;
  posterUrl: string | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  error: string | null;
}

export interface MediaVaultPage {
  items: MediaVaultItem[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

export const apiMediaVault = {
  list: async (
    params: {
      page?: number;
      pageSize?: number;
      type?: "PHOTO" | "VIDEO";
      search?: string;
    } = {},
  ): Promise<MediaVaultPage> => {
    const res = await api.get("/admin/media-vault", { params });
    return res.data;
  },
  beginUpload: async (file: File) => {
    const res = await api.post("/admin/media-vault/uploads", {
      fileName: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    });
    return res.data as {
      item: MediaVaultItem;
      uploadUrl: string;
      expiresInSeconds: number;
    };
  },
  completeUpload: async (id: string): Promise<MediaVaultItem> => {
    const res = await api.post(`/admin/media-vault/${id}/complete`);
    return res.data;
  },
  getDownload: async (
    id: string,
  ): Promise<{ url: string; fileName: string }> => {
    const res = await api.post(`/admin/media-vault/${id}/download`);
    return res.data;
  },
  extend: async (id: string): Promise<MediaVaultItem> => {
    const res = await api.post(`/admin/media-vault/${id}/extend`);
    return res.data;
  },
  delete: async (id: string): Promise<void> => {
    await api.delete(`/admin/media-vault/${id}`);
  },
};

/* --- UTILIDADES DE MAPEO --- */
function mapStatusDBtoFront(
  stock: number,
  saleStatus: string,
  type: string,
): "available" | "reserved" | "sold" {
  if (type.toLowerCase() === "bird" || type.toLowerCase() === "ave") {
    if (saleStatus === "SOLD") return "sold";
    if (saleStatus === "RESERVED") return "reserved";
    return "available";
  }
  return stock > 0 ? "available" : "sold";
}

function mapProductType(type?: string): "BIRD" | "ITEM" {
  const normalized = type?.toUpperCase();
  return normalized === "BIRD" || normalized === "AVE" ? "BIRD" : "ITEM";
}

function mapOrderResponse(item: any): Order {
  return {
    id: item.id.toString(),
    ...(typeof item.whatsappNotificationQueued === "boolean"
      ? { whatsappNotificationQueued: item.whatsappNotificationQueued }
      : {}),
    recordType: item.recordType || "ORDER",
    paymentHoldId: item.paymentHoldId || null,
    customer: item.customerName,
    customerPhone: item.customerPhone,
    receiverName: item.receiverName,
    receiverPhone: item.receiverPhone,
    customerState: item.shippingState || "N/A",
    customerAddress: item.shippingAddress,
    deliveryMethod: item.deliveryMethod,
    deliveryType: item.deliveryType ?? null,
    couponCode: item.couponCode ?? null,
    shippingStreet: item.shippingStreet,
    shippingNeighborhood: item.shippingNeighborhood,
    shippingPostalCode: item.shippingPostalCode,
    shippingCity: item.shippingCity,
    total: parseFloat(item.total),
    subtotal: item.subtotal != null ? parseFloat(item.subtotal) : undefined,
    discountTotal: item.discountTotal != null ? parseFloat(item.discountTotal) : undefined,
    shippingCost: item.shippingCost != null ? parseFloat(item.shippingCost) : undefined,
    paidAmount: item.paidAmount != null ? parseFloat(item.paidAmount) : 0,
    balanceDue: item.balanceDue != null
      ? parseFloat(item.balanceDue)
      : Math.max(0, parseFloat(item.total) - Number(item.paidAmount || 0)),
    status: mapOrderStatus(item.status),
    fulfillmentStatus: String(item.status || "").toUpperCase() as Order["fulfillmentStatus"],
    holdStatus: item.holdStatus || null,
    expiresAt: item.expiresAt || null,
    paymentMethod: item.paymentMethod,
    paymentStatus: item.paymentStatus,
    paymentExpiresAt: item.paymentExpiresAt,
    mpPaymentId: item.mpPaymentId,
    mpSellerUserId: item.mpSellerUserId,
    mpPaymentStatus: item.mpPaymentStatus,
    mpPaymentStatusDetail: item.mpPaymentStatusDetail,
    mpPaymentMethodId: item.mpPaymentMethodId,
    mpPaymentTypeId: item.mpPaymentTypeId,
    mpPaidAmount:
      item.mpPaidAmount != null ? parseFloat(item.mpPaidAmount) : null,
    mpRefundId: item.mpRefundId,
    mpRefundedAmount:
      item.mpRefundedAmount != null ? parseFloat(item.mpRefundedAmount) : null,
    mpRefundedAt: item.mpRefundedAt,
    date: item.createdAt,
    isRead: Boolean(item.isRead),
    readAt: item.readAt || undefined,
    paymentAttempts: (item.paymentAttempts || []).map((attempt: any) => ({
      id: attempt.id,
      status: attempt.status,
      statusDetail: attempt.statusDetail,
      mpPaymentId: attempt.mpPaymentId,
      retryable: Boolean(attempt.retryable),
      uncertain: Boolean(attempt.uncertain),
      customerMessage: attempt.customerMessage,
      createdAt: attempt.createdAt,
      updatedAt: attempt.updatedAt,
    })),
    activityEvents: (item.events || item.activityEvents || []).map(
      (event: any) => ({
        ...event,
        id: String(event.id),
      }),
    ),
    items: (item.items || []).map((i: any) => ({
      id: i.id.toString(),
      productId: i.productId.toString(),
      name: i.productName || "Producto",
      price: parseFloat(i.unitPrice),
      quantity: i.quantity,
      type: mapProductType(i.productType),
      ringNumber: i.productRingNumber ?? null,
      imageUrl: i.product?.thumbnail,
    })),
  };
}

function mapOrderStatus(status: string): Order["status"] {
  const s = status.toUpperCase();
  if (s === "PAYMENT_REVIEW") return "payment_review";
  if (s === "NOT_COMPLETED") return "not_completed";
  if (s === "PAID" || s === "SHIPPED" || s === "DELIVERED") return "paid";
  if (s === "CANCELLED") return "cancelled";
  return "pending";
}
