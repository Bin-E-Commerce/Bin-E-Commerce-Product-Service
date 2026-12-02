// Port đọc catalog nội bộ; application chỉ yêu cầu snapshot theo shop và không biết TypeORM.

import type {
    InternalSellerProductCatalogSnapshot,
    SellerActiveVariantResult,
} from '@/modules/internal/application/types/internal-seller-product-catalog.type';

export const INTERNAL_SELLER_PRODUCT_CATALOG_REPOSITORY = Symbol(
    'INTERNAL_SELLER_PRODUCT_CATALOG_REPOSITORY',
);

export interface InternalSellerProductCatalogRepositoryPort {
    // Trang chỉ chứa SKU đang bán thuộc đúng shop và owner, kèm ảnh đại diện khi có.
    listActiveVariants(input: {
        shopId: string;
        ownerUserId: string;
        offset: number;
        limit: number;
    }): Promise<{ items: SellerActiveVariantResult[]; hasMore: boolean }>;
    // Repository chịu trách nhiệm scope shop, lọc sản phẩm bán được và giới hạn lượng dữ liệu tải.
    getSellerCatalog(
        shopId: string,
        ownerUserId: string,
        productLimit: number,
        variantLimit: number,
        offset?: number,
    ): Promise<InternalSellerProductCatalogSnapshot>;
}
