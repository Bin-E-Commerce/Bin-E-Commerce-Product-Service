// Đối chiếu đặc điểm thấy rõ trong vùng ảnh với tên sản phẩm công khai trước khi giữ ứng viên.
import prototypes from '@/modules/storefront/application/services/storefront/image-search/focused-visual-traits/focused-visual-traits.prototypes.json';
import type {
    StorefrontImageCandidateName,
    StorefrontImageEmbedding,
} from '@/modules/storefront/application/types/image-search/image-search.type';
import { normalizeStorefrontSearchTerm } from '@/modules/storefront/application/utils/storefront-search.utils';

type ConflictingTrait =
    'bag' | 'exposed-shoulder' | 'short-sleeve' | 'high-heel';

// Hai vector đã chuẩn hóa cùng checkpoint, nên tích vô hướng là điểm cosine.
function scorePrototype(vector: number[], prototype: number[]): number {
    return vector.reduce(
        (score, component, index) => score + component * prototype[index]!,
        0,
    );
}

// Chỉ sinh bằng chứng phủ định khi dấu hiệu ảnh đủ mạnh và thắng dấu hiệu đối nghịch.
// Kiểu vai và độ dài tay chỉ xét sau khi xác nhận khung tập trung vào áo.
// Ảnh bị cắt thiếu ngữ cảnh hoặc khác phiên bản encoder đi qua đường tìm ảnh bình thường.
export function findConflictingVisualTraits(
    embedding: StorefrontImageEmbedding,
): ConflictingTrait[] {
    const templates = prototypes.prototypes;
    if (
        embedding.strongMatchRequired ||
        embedding.modelVersion !== prototypes.modelVersion ||
        embedding.preprocessVersion !== prototypes.preprocessVersion ||
        embedding.vector.length !== templates.clothingFocus.vector.length
    ) {
        return [];
    }

    // Chỉ chiếu các mẫu cần cho cùng một quyết định, không chạy thêm model.
    const score = (name: keyof typeof templates) =>
        scorePrototype(embedding.vector, templates[name].vector);
    const clothingFocus = score('clothingFocus');
    const handbag = score('handbag');
    const collar = score('structuredCollar');
    // Một ảnh mặc áo có thể chứa cả túi đeo. Chỉ xét áo nếu thân áo nổi bật,
    // hoặc cổ áo có cấu trúc cho một tín hiệu độc lập với chiếc túi trong ảnh.
    const focusedOnClothing =
        (clothingFocus >= 0.27 && clothingFocus - handbag >= 0.015) ||
        (collar >= 0.28 &&
            collar - handbag >= 0.008 &&
            collar - score('collarlessTop') >= 0.025);
    const conflicts: ConflictingTrait[] = [];

    if (focusedOnClothing) {
        conflicts.push('bag');
        const covered = score('coveredShoulders');
        if (covered >= 0.29 && covered - score('offShoulder') >= 0.012) {
            conflicts.push('exposed-shoulder');
        }
        const longSleeves = score('longSleeves');
        if (
            longSleeves >= 0.28 &&
            longSleeves - score('shortSleeves') >= 0.015
        ) {
            conflicts.push('short-sleeve');
        }
    }

    // Họa tiết có thể khớp giữa hai đôi khác dáng, chỉ loại cao gót khi ảnh rõ dáng đế thấp.
    const flatFootwear = score('flatFootwear');
    if (
        flatFootwear >= 0.3 &&
        flatFootwear - score('heeledOrOpenFootwear') >= 0.03
    ) {
        conflicts.push('high-heel');
    }
    return conflicts;
}

// Nhận đặc điểm nêu trực tiếp trong tiêu đề. Tên mơ hồ hoặc ghi cả hai biến thể không bị loại.
function hasConflictingCatalogTrait(
    name: string,
    traits: ReadonlySet<ConflictingTrait>,
): boolean {
    const primaryName = name.replace(
        /^(?:\s*(?:\[[^\]]{1,80}\]|\([^)]{1,80}\)))+\s*/,
        '',
    );
    const title =
        normalizeStorefrontSearchTerm(primaryName)?.normalizedTerm ?? '';
    const isTop = /\b(?:ao|top|shirt)\b/.test(title);
    if (
        traits.has('bag') &&
        /(?:^|\|\s*)tui\b/.test(title) &&
        !/^tui ao\b/.test(title)
    ) {
        return true;
    }
    if (
        traits.has('high-heel') &&
        /(?:^|\|\s*)(?:(?:giay|dep|sandal)\s+)?cao got\b/.test(title)
    ) {
        return true;
    }
    if (!isTop) return false;

    return (
        (traits.has('exposed-shoulder') &&
            /\b(?:lech vai|ho vai|tre vai)\b/.test(title) &&
            !/\bkhong (?:lech vai|ho vai|tre vai)\b/.test(title)) ||
        (traits.has('short-sleeve') &&
            /\btay ngan\b/.test(title) &&
            !/\btay dai\b/.test(title))
    );
}

// Metadata không đủ thì không phỏng đoán loại hàng của ứng viên từ ID hoặc thứ hạng vector.
export function findConflictingCatalogIds(
    names: StorefrontImageCandidateName[],
    traits: ConflictingTrait[],
): Set<string> {
    const knownTraits = new Set(traits);
    return new Set(
        names
            .filter(({ name }) => hasConflictingCatalogTrait(name, knownTraits))
            .map(({ id }) => id),
    );
}
