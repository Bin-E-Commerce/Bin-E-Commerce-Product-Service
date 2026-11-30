// Contract nội bộ của storefront image search; giá/tồn kho luôn được hydrate lại từ Product DB.
import type { StorefrontSort } from '@/database/catalog/enums/storefront-sort.enum';

export interface StorefrontImageSearchCandidate {
    productId: string;
    catalogRevision: string;
    imageFingerprint: string;
    rank: number;
    similarityScore?: number;
    detailScores?: [number, number];
    // Bằng chứng cụm từ Recommendation, chỉ dùng sau khi catalog xác minh sản phẩm.
    inSimilarImageCluster?: true;
    // Mốc keycap đã được dùng để đối chiếu hai vùng khi ưu tiên bàn phím.
    keyboardLayoutReferenceId?: string;
}

export interface StorefrontImageEmbedding {
    modelVersion: string;
    dimensions: number;
    preprocessVersion: string;
    vector: number[];
    detailVectors?: [number[], number[]];
    rotationVectors?: [number[], number[]];
    strongMatchRequired?: boolean;
}

export interface StorefrontImageCandidateName {
    id: string;
    name: string;
}

// Product bổ sung ý định vùng chọn sau khi nhận embedding, độc lập với bằng chứng của model.
export type StorefrontImageCandidateQuery = StorefrontImageEmbedding & {
    focusedRegion?: true;
};

export type KeyboardVisualIntent =
    'confident' | 'close-candidate' | 'detail-confirmed' | 'layout-confirmed';

export interface StorefrontImageSearchFilters {
    imageScope?: 'region';
    search?: string;
    categoryId?: string;
    sellerShopId?: string;
    minPrice?: number;
    maxPrice?: number;
    minRating?: number;
    inStock?: boolean;
    sort?: StorefrontSort;
    page: number;
    pageSize: number;
}

export type StorefrontImageSearchMode =
    'IMAGE' | 'IMAGE_AND_TEXT' | 'TEXT_FALLBACK';

export interface StorefrontImageSearchResponse<TProduct> {
    searchId: string | null;
    mode: StorefrontImageSearchMode;
    items: TProduct[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
}
