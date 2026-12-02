// Repository TypeORM dựng catalog nội bộ từ product/variant/inventory; chỉ trả snapshot thuộc shop được yêu cầu.
// Query lọc sản phẩm chưa xóa theo shop hoặc owner đã xác thực; ảnh lấy từ biến thể/thumbnail catalog.

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { Product } from '@/database/catalog/entities/product.entity';
import { ProductStatus } from '@/database/catalog/enums/product-status.enum';
import { ProductVariantStatus } from '@/database/catalog/enums/product-variant-status.enum';
import type { InternalSellerProductCatalogRepositoryPort } from '@/modules/internal/application/ports/internal-seller-product-catalog.repository.port';
import type {
    InternalSellerProductCatalogItem,
    InternalSellerProductCatalogSnapshot,
    SellerActiveVariantResult,
} from '@/modules/internal/application/types/internal-seller-product-catalog.type';

// Adapter sở hữu toàn bộ relation load, tenant filter và projection từ entity sang read model.
@Injectable()
export class TypeOrmInternalSellerProductCatalogRepository
    implements InternalSellerProductCatalogRepositoryPort
{
    constructor(
        @InjectRepository(Product)
        private readonly productRepository: Repository<Product>,
    ) {}

    // Nạp payload có giới hạn; OR theo owner chỉ khôi phục record legacy thiếu seller_shop_id.
    // Cả hai nhánh đều giữ tenant boundary để owner không đọc được sản phẩm shop khác.
    async getSellerCatalog(
        shopId: string,
        ownerUserId: string,
        productLimit: number,
        variantLimit: number,
        offset = 0,
    ): Promise<InternalSellerProductCatalogSnapshot> {
        // Đếm và phân trang trước khi nạp collection: phân trang trên join ảnh/variant làm TypeORM bỏ sót product.
        const [page, totalCount] = await this.productRepository.findAndCount({
            where: [
                {
                    sellerShopId: shopId,
                    status: Not(ProductStatus.DELETED),
                },
                {
                    sellerShopId: IsNull(),
                    sellerOwnerId: ownerUserId,
                    status: Not(ProductStatus.DELETED),
                },
            ],
            order: { updatedAt: 'DESC', id: 'ASC' },
            skip: offset,
            take: productLimit,
        });
        const pageIds = page.map((product) => product.id);
        if (!pageIds.length) {
            // Offset đã chạm/vượt tổng số dòng thì trang rỗng là kết thúc, không lặp hasMore vô hạn.
            return { items: [], totalCount, hasMore: offset < totalCount };
        }

        // Nạp relation chỉ cho ID đã phân trang và áp lại tenant/status để không mở rộng phạm vi đọc.
        const loadedProducts = await this.productRepository.find({
            where: [
                {
                    id: In(pageIds),
                    sellerShopId: shopId,
                    status: Not(ProductStatus.DELETED),
                },
                {
                    id: In(pageIds),
                    sellerShopId: IsNull(),
                    sellerOwnerId: ownerUserId,
                    status: Not(ProductStatus.DELETED),
                },
            ],
            relations: {
                images: true,
                variants: {
                    inventory: true,
                    images: true,
                    optionChoices: {
                        optionValue: {
                            option: true,
                        },
                    },
                },
            },
            order: {
                images: { sortOrder: 'ASC' },
                variants: { name: 'ASC' },
            },
        });
        // Giai đoạn nạp relation không có take; khôi phục thứ tự ổn định từ trang ID để card không đảo vị trí.
        const productById = new Map(
            loadedProducts.map((product) => [product.id, product]),
        );
        const products = pageIds
            .map((id) => productById.get(id))
            .filter((product): product is Product => product !== undefined);

        // Chọn thumbnail ổn định theo cờ chính; ảnh đầu tiên chỉ là fallback khi catalog chưa đánh dấu ảnh đại diện.
        const items: InternalSellerProductCatalogItem[] = products.map(
            (product) => {
                const productThumbnail =
                    product.images.find((image) => image.isThumbnail)
                        ?.imageUrl ??
                    product.images[0]?.imageUrl ??
                    null;
                const activeVariants = product.variants.filter(
                    (variant) => variant.status === ProductVariantStatus.ACTIVE,
                );
                const visibleVariants = activeVariants.slice(0, variantLimit);

                return {
                    productId: product.id,
                    isShopLinked: product.sellerShopId === shopId,
                    name: product.name,
                    shortDescription: product.shortDescription,
                    fullDescription: product.description,
                    description:
                        product.shortDescription?.trim() ||
                        product.description?.trim().slice(0, 400) ||
                        null,
                    thumbnailUrl: productThumbnail,
                    imageCount: product.images.length,
                    hasThumbnail: product.images.some(
                        (image) => image.isThumbnail,
                    ),
                    status: product.status,
                    totalSold: product.totalSold,
                    // Tổng lấy từ mọi variant ACTIVE trước khi cắt payload, để số tổng không bị thấp giả khi danh sách bị giới hạn.
                    availableTotal: activeVariants.reduce(
                        (total, variant) =>
                            total +
                            (variant.inventory?.quantityAvailable ??
                                variant.stockQuantity),
                        0,
                    ),
                    variants: visibleVariants.map((variant) => ({
                        variantId: variant.id,
                        name: variant.name,
                        sku: variant.sku,
                        sellerSku: variant.sellerSku,
                        options: variant.optionChoices
                            .map((choice) => ({
                                name: choice.optionValue.option.name,
                                value: choice.optionValue.value,
                                position: choice.optionValue.option.position,
                            }))
                            .sort(
                                (left, right) => left.position - right.position,
                            )
                            .map(({ name, value }) => ({ name, value })),
                        price: Number(variant.price),
                        originalPrice: variant.originalPrice
                            ? Number(variant.originalPrice)
                            : null,
                        available:
                            variant.inventory?.quantityAvailable ??
                            variant.stockQuantity,
                        reserved: variant.inventory?.quantityReserved ?? 0,
                        quantitySold: variant.inventory?.quantitySold ?? 0,
                        lowStockThreshold:
                            variant.inventory?.lowStockThreshold ?? 5,
                        thumbnailUrl:
                            variant.imageUrl ??
                            variant.images.find((image) => image.isThumbnail)
                                ?.imageUrl ??
                            productThumbnail,
                    })),
                    variantCount: activeVariants.length,
                    hasMoreVariants:
                        activeVariants.length > visibleVariants.length,
                };
            },
        );

        // findAndCount giới hạn product, nhưng variant cap là tổng cho cả payload để chặn dữ liệu quá lớn từ một shop.
        let variantsRemaining = variantLimit;
        for (const item of items) {
            const permittedCount = Math.min(
                item.variants.length,
                variantsRemaining,
            );
            item.variants = item.variants.slice(0, permittedCount);
            item.hasMoreVariants ||= permittedCount < item.variantCount;
            variantsRemaining -= permittedCount;
        }

        return {
            items,
            totalCount,
            // So sánh với vị trí cuối trang, không so tổng shop với riêng số dòng của trang hiện tại.
            hasMore: offset + items.length < totalCount,
        };
    }

    // Trả từng trang biến thể đang bán để Agent rà toàn shop mà không bị catalog insight giới hạn tổng variant.
    // Chỉ lấy record có cả shop lẫn owner khớp; legacy không gắn shop bị loại vì Order Service không thể gán sale cho shop đó.
    async listActiveVariants(input: {
        shopId: string;
        ownerUserId: string;
        offset: number;
        limit: number;
    }): Promise<{ items: SellerActiveVariantResult[]; hasMore: boolean }> {
        const rows = await this.productRepository
            .createQueryBuilder('product')
            .innerJoin('product.variants', 'variant')
            .leftJoin('variant.inventory', 'inventory')
            .select('product.id', 'productId')
            .addSelect('product.name', 'productName')
            .addSelect('variant.id', 'variantId')
            .addSelect('variant.name', 'variantName')
            .addSelect('variant.sku', 'sku')
            .addSelect('variant.sellerSku', 'sellerSku')
            .addSelect('variant.price', 'price')
            // Lấy một thumbnail theo thứ tự ưu tiên trong subquery để join ảnh không nhân đôi dòng SKU trước LIMIT.
            .addSelect(
                `COALESCE(NULLIF(variant.image_url, ''), (
                    SELECT pic.image_url FROM product_images pic
                    WHERE pic.product_id = product.id
                      AND (pic.variant_id = variant.id OR pic.variant_id IS NULL)
                    ORDER BY (pic.variant_id IS NOT NULL) DESC, pic.is_thumbnail DESC, pic.sort_order ASC, pic.id ASC
                    LIMIT 1
                ))`,
                'thumbnailUrl',
            )
            .addSelect(
                'COALESCE(inventory.quantityAvailable, variant.stockQuantity, 0)',
                'available',
            )
            .where('product.seller_shop_id = :shopId', {
                shopId: input.shopId,
            })
            .andWhere('product.seller_owner_id = :ownerUserId', {
                ownerUserId: input.ownerUserId,
            })
            .andWhere('product.status = :productStatus', {
                productStatus: ProductStatus.ACTIVE,
            })
            .andWhere('variant.status = :variantStatus', {
                variantStatus: ProductVariantStatus.ACTIVE,
            })
            .orderBy('product.id', 'ASC')
            .addOrderBy('variant.id', 'ASC')
            .offset(input.offset)
            .limit(input.limit + 1)
            .getRawMany<Record<string, string>>();
        const hasMore = rows.length > input.limit;
        const items = rows.slice(0, input.limit).flatMap((row) => {
            if (
                !row.productId ||
                !row.productName ||
                !row.variantId ||
                !row.variantName ||
                !row.sku
            ) {
                return [];
            }
            return [
                {
                    productId: row.productId,
                    productName: row.productName,
                    variantId: row.variantId,
                    variantName: row.variantName,
                    sku: row.sku,
                    sellerSku: row.sellerSku || null,
                    price: Number(row.price),
                    thumbnailUrl: row.thumbnailUrl ?? null,
                    available: Number(row.available),
                },
            ];
        });
        return { items, hasMore };
    }
}
