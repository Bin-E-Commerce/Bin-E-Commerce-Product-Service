// Ưu tiên bàn phím khi PE-Core nhận ra cả thiết bị và catalog xác nhận loại hàng.
import type {
    KeyboardVisualIntent,
    StorefrontImageCandidateName,
    StorefrontImageEmbedding,
    StorefrontImageSearchCandidate,
} from '@/modules/storefront/application/types/image-search/image-search.type';
import prototypes from '@/modules/storefront/application/services/storefront/image-search/keyboard-visual-intent.prototypes.json';
import { normalizeStorefrontSearchTerm } from '@/modules/storefront/application/utils/storefront-search.utils';

export const MAX_KEYBOARD_RERANK_CANDIDATES = 10;
const MIN_KEYBOARD_VISUAL_SCORE = 0.3;
const MIN_KEYBOARD_VISUAL_MARGIN = 0.012;
const HIGH_IMAGE_LEADER_SCORE = 0.8;
const MAX_REVIEWABLE_LEADER_SCORE = 0.83;
const MAX_ACCESSORY_LEAD = 0.05;
const MIN_CLOSE_KEYBOARD_VISUAL_SCORE = 0.335;
const MIN_CLOSE_KEYBOARD_VISUAL_MARGIN = 0.002;
const MIN_CLOSE_KEYBOARD_CANDIDATE_SCORE = 0.75;
const MAX_CLOSE_ACCESSORY_LEAD = 0.015;
const MAX_DETAIL_ACCESSORY_LEAD = 0.025;
const MAX_HIGH_LEADER_ACCESSORY_LEAD = 0.045;
const MIN_KEYBOARD_DETAIL_MARGIN = 0.008;
const MIN_HIGH_LEADER_DETAIL_MARGIN = 0.005;
const MAX_WHOLE_IMAGE_KEYCAP_MARGIN = 0.006;
const MIN_CANDIDATE_DETAIL_SCORE = 0.7;
const MAX_CANDIDATE_DETAIL_GAP = 0.035;
const MAX_HIGH_LEADER_DETAIL_GAP = 0.03;
const MAX_CLOSE_CANDIDATE_DETAIL_GAP = 0.005;
const MAX_LAYOUT_KEYCAP_MARGIN = 0.018;
const MIN_LAYOUT_KEYBOARD_SCORE = 0.325;
const MIN_LAYOUT_TRAY_MARGIN = 0.003;
const MAX_LAYOUT_ACCESSORY_LEAD = 0.055;
const MIN_CLUSTER_LAYOUT_IMAGE_SCORE = 0.73;
const MIN_CLUSTER_LAYOUT_DETAIL_SCORE = 0.72;
const MAX_CLUSTER_LAYOUT_ACCESSORY_LEAD = 0.06;
const MAX_CLUSTER_LAYOUT_DETAIL_GAP = 0.04;
const KEYBOARD_TITLE = /^(?:ban phim|keyboard)\b/;
const KEYCAP_TITLE =
    /^(?:(?:bo|tong hop|set) )?(?:key ?caps?|nut phim|mu phim)\b/;

// Đo tín hiệu bàn phím và keycap từ một góc nhìn đã chuẩn hóa trong cùng không gian PE-Core.
function getKeyboardViewScores(vector: number[], compareLayout = false) {
    const { keyboard, keycap, layout, tray } = prototypes.prototypes;
    let keyboardScore = 0;
    let keycapScore = 0;
    let layoutMargin = 0;
    for (const [index, value] of vector.entries()) {
        keyboardScore += value * keyboard.vector[index]!;
        keycapScore += value * keycap.vector[index]!;
        // Chỉ so bố cục với khay keycap ở nhánh ảnh cắt sát để tránh thêm phép chiếu ở ca thường.
        if (compareLayout) {
            layoutMargin +=
                value * (layout.vector[index]! - tray.vector[index]!);
        }
    }
    return { keyboardScore, margin: keyboardScore - keycapScore, layoutMargin };
}

// Ưu tiên bằng chứng toàn ảnh khi kết quả đầu chưa vượt 0,8. Khi kết quả đầu có điểm cao hơn,
// chỉ cho xét lại bằng hai vùng cùng nghiêng về bàn phím. Sản phẩm khớp mạnh từ 0,83 giữ thứ hạng ảnh.
// Từ chối embedding khác phiên bản hoặc ảnh bị cắt mép rõ trước khi tính cosine.
export function getKeyboardVisualIntent(
    embedding: StorefrontImageEmbedding,
    leadingScore: number,
): KeyboardVisualIntent | undefined {
    const dimensions = prototypes.prototypes.keyboard.vector.length;
    if (
        leadingScore >= MAX_REVIEWABLE_LEADER_SCORE ||
        embedding.strongMatchRequired ||
        embedding.modelVersion !== prototypes.modelVersion ||
        embedding.preprocessVersion !== prototypes.preprocessVersion ||
        embedding.vector.length !== dimensions
    ) {
        return undefined;
    }

    const highLeader = leadingScore >= HIGH_IMAGE_LEADER_SCORE;
    const { keyboardScore, margin } = getKeyboardViewScores(embedding.vector);
    if (
        !highLeader &&
        keyboardScore >= MIN_KEYBOARD_VISUAL_SCORE &&
        margin >= MIN_KEYBOARD_VISUAL_MARGIN
    ) {
        return 'confident';
    }

    // Ảnh mất ngữ cảnh chỉ được đổi hạng khi tín hiệu tuyệt đối còn đủ mạnh.
    if (
        keyboardScore < MIN_CLOSE_KEYBOARD_VISUAL_SCORE ||
        embedding.rotationVectors
    ) {
        return undefined;
    }
    if (
        !highLeader &&
        !embedding.detailVectors &&
        margin >= MIN_CLOSE_KEYBOARD_VISUAL_MARGIN
    ) {
        return 'close-candidate';
    }

    // Một vùng đơn lẻ có thể chỉ chứa cụm nút rời. Cần cả hai vùng cùng nghiêng về bàn phím.
    // Với kết quả đầu trên 0,8, chấp nhận tín hiệu tên loại sát hơn vì còn kiểm chặt
    // điểm khớp của chính sản phẩm ở cả hai vùng trước khi đổi thứ tự.
    const minimumDetailMargin = highLeader
        ? MIN_HIGH_LEADER_DETAIL_MARGIN
        : MIN_KEYBOARD_DETAIL_MARGIN;
    if (
        margin >= -MAX_WHOLE_IMAGE_KEYCAP_MARGIN &&
        embedding.detailVectors?.length === 2 &&
        embedding.detailVectors.every((vector) => {
            if (vector.length !== dimensions) return false;
            const detail = getKeyboardViewScores(vector);
            return (
                detail.keyboardScore >= MIN_CLOSE_KEYBOARD_VISUAL_SCORE &&
                detail.margin >= minimumDetailMargin
            );
        })
    ) {
        return 'detail-confirmed';
    }

    // Cụm phím giữa có thể thiếu vỏ máy. Hai vùng phải cùng có tín hiệu bàn phím
    // và nghiêng về bố cục thiết bị thay vì khay keycap. Gallery sẽ xác minh lại ứng viên cụ thể.
    if (
        margin >= -MAX_LAYOUT_KEYCAP_MARGIN &&
        embedding.detailVectors?.length === 2 &&
        embedding.detailVectors.every((vector) => {
            if (vector.length !== dimensions) return false;
            const detail = getKeyboardViewScores(vector, true);
            return (
                detail.keyboardScore >= MIN_LAYOUT_KEYBOARD_SCORE &&
                detail.layoutMargin >= MIN_LAYOUT_TRAY_MARGIN
            );
        })
    ) {
        return 'layout-confirmed';
    }

    return undefined;
}

// Bỏ nhãn khuyến mại trong ngoặc trước khi nhận diện cụm mở đầu tên catalog.
// Tên bàn phím có kèm keycap vẫn là bàn phím; tên keycap nêu bàn phím tương thích vẫn là phụ kiện.
function readCatalogProductTitle(name: string): string {
    const withoutTags = name.replace(
        /^(?:\s*(?:\[[^\]]{1,80}\]|\([^)]{1,80}\)))+\s*/,
        '',
    );
    return normalizeStorefrontSearchTerm(withoutTags)?.normalizedTerm ?? '';
}

// So cùng hai vùng trên gallery. Khi keycap dẫn đầu có điểm cao, từng vùng bàn phím
// phải vừa có điểm khớp tuyệt đối đủ mạnh vừa bám sát điểm của keycap.
function hasComparableCandidateDetails(
    leader: StorefrontImageSearchCandidate,
    candidate: StorefrontImageSearchCandidate,
    highLeader: boolean,
): boolean {
    if (!leader.detailScores || !candidate.detailScores) return false;

    const [first, last] = candidate.detailScores;
    const firstGap = leader.detailScores[0] - first;
    const lastGap = leader.detailScores[1] - last;
    if (highLeader) {
        return (
            Math.min(first, last) >= MIN_CANDIDATE_DETAIL_SCORE &&
            Math.max(firstGap, lastGap) <= MAX_HIGH_LEADER_DETAIL_GAP
        );
    }

    // Với kết quả đầu ít chắc hơn, một vùng có thể yếu nếu vùng còn lại gần ngang keycap.
    return (
        Math.max(first, last) >= MIN_CANDIDATE_DETAIL_SCORE &&
        Math.max(firstGap, lastGap) <= MAX_CANDIDATE_DETAIL_GAP &&
        Math.min(firstGap, lastGap) <= MAX_CLOSE_CANDIDATE_DETAIL_GAP
    );
}

// Ảnh cắt sát chỉ ưu tiên bàn phím đã khớp cả hai vùng, trong đó một vùng bám sát keycap.
// Nếu Recommendation đã xác nhận cụm ảnh, một vùng có thể suy giảm nhẹ nhưng vùng còn lại phải khớp chắc.
function matchesKeyboardLayoutCandidate(
    candidate: StorefrontImageSearchCandidate,
    reference: StorefrontImageSearchCandidate,
): boolean {
    if (
        candidate.similarityScore === undefined ||
        reference.similarityScore === undefined ||
        reference.similarityScore >= MAX_REVIEWABLE_LEADER_SCORE ||
        !candidate.detailScores ||
        !reference.detailScores
    ) {
        return false;
    }

    const [first, last] = candidate.detailScores;
    const wholeGap = reference.similarityScore - candidate.similarityScore;
    const firstGap = reference.detailScores[0] - first;
    const lastGap = reference.detailScores[1] - last;
    const weakestRegion = Math.min(first, last);
    const largestRegionGap = Math.max(firstGap, lastGap);
    // Cả nhánh thường và nhánh cụm đều cần ít nhất một vùng gần ngang mốc keycap.
    if (Math.min(firstGap, lastGap) > MAX_CLOSE_CANDIDATE_DETAIL_GAP) {
        return false;
    }
    if (
        candidate.similarityScore >= MIN_CLOSE_KEYBOARD_CANDIDATE_SCORE &&
        wholeGap <= MAX_LAYOUT_ACCESSORY_LEAD &&
        weakestRegion >= MIN_CLOSE_KEYBOARD_CANDIDATE_SCORE &&
        largestRegionGap <= MAX_HIGH_LEADER_DETAIL_GAP
    ) {
        return true;
    }

    // Chỉ nới điểm toàn ảnh và vùng yếu trong cùng cụm đã xác nhận, với keycap dẫn đầu dưới 0,8.
    // Vẫn buộc một vùng đạt sàn 0,75 nên hai vùng cùng yếu không thể đưa bàn phím lên trước.
    return (
        reference.inSimilarImageCluster === true &&
        candidate.inSimilarImageCluster === true &&
        reference.similarityScore < HIGH_IMAGE_LEADER_SCORE &&
        candidate.similarityScore >= MIN_CLUSTER_LAYOUT_IMAGE_SCORE &&
        wholeGap <= MAX_CLUSTER_LAYOUT_ACCESSORY_LEAD &&
        weakestRegion >= MIN_CLUSTER_LAYOUT_DETAIL_SCORE &&
        Math.max(first, last) >= MIN_CLOSE_KEYBOARD_CANDIDATE_SCORE &&
        largestRegionGap <= MAX_CLUSTER_LAYOUT_DETAIL_GAP
    );
}

// Kiểm lại điểm trên phiên đã lưu. Chỉ nới ngưỡng khi chính keycap dùng để xác minh
// vẫn là mốc sau bộ lọc catalog, tránh chuyển bằng chứng sang một sản phẩm khác.
export function canKeepKeyboardLayoutCandidate(
    candidate: StorefrontImageSearchCandidate,
    reference: StorefrontImageSearchCandidate,
): boolean {
    return (
        candidate.keyboardLayoutReferenceId === reference.productId &&
        matchesKeyboardLayoutCandidate(candidate, reference)
    );
}

// Chỉ đổi thứ tự khi sản phẩm đầu là keycap và có bàn phím đủ gần về ảnh để thay vị trí.
// Ảnh thiếu ngữ cảnh cần điểm ảnh sát hơn và chỉ ưu tiên từng ứng viên đủ điểm.
// Giữ mọi ứng viên cùng cosine thật để Product kiểm tra gallery, bộ lọc và phân trang.
export function prioritizeCompleteKeyboardCandidates(
    candidates: StorefrontImageSearchCandidate[],
    names: StorefrontImageCandidateName[],
    intent: KeyboardVisualIntent,
): StorefrontImageSearchCandidate[] {
    const leader = candidates[0];
    if (!leader || leader.similarityScore === undefined) return candidates;

    const titleById = new Map(
        names.map(({ id, name }) => [id, readCatalogProductTitle(name)]),
    );
    if (!KEYCAP_TITLE.test(titleById.get(leader.productId) ?? '')) {
        return candidates;
    }

    const confident = intent === 'confident';
    const detailConfirmed = intent === 'detail-confirmed';
    const layoutConfirmed = intent === 'layout-confirmed';
    const highLeader = leader.similarityScore >= HIGH_IMAGE_LEADER_SCORE;
    const maximumDetailLead = highLeader
        ? MAX_HIGH_LEADER_ACCESSORY_LEAD
        : MAX_DETAIL_ACCESSORY_LEAD;
    const floor = confident
        ? leader.similarityScore - MAX_ACCESSORY_LEAD
        : Math.max(
              MIN_CLOSE_KEYBOARD_CANDIDATE_SCORE,
              leader.similarityScore -
                  (detailConfirmed
                      ? maximumDetailLead
                      : MAX_CLOSE_ACCESSORY_LEAD),
          );
    const keyboards = candidates
        .slice(0, MAX_KEYBOARD_RERANK_CANDIDATES)
        .filter((candidate) => {
            if (
                !KEYBOARD_TITLE.test(titleById.get(candidate.productId) ?? '')
            ) {
                return false;
            }
            // Nhánh bố cục kiểm cả hai điểm vùng và dùng biên riêng, kể cả khi có cờ cụm ảnh.
            if (layoutConfirmed) {
                return matchesKeyboardLayoutCandidate(candidate, leader);
            }
            return (
                (!detailConfirmed ||
                    hasComparableCandidateDetails(
                        leader,
                        candidate,
                        highLeader,
                    )) &&
                ((candidate.similarityScore ?? -1) >= floor ||
                    (confident &&
                        leader.inSimilarImageCluster &&
                        candidate.inSimilarImageCluster))
            );
        });
    // Thành viên cụm xa chỉ được ưu tiên khi đã có một bàn phím đủ gần để làm mốc.
    if (
        keyboards.length === 0 ||
        (!layoutConfirmed && (keyboards[0]?.similarityScore ?? -1) < floor)
    ) {
        return candidates;
    }

    const keyboardIds = new Set(keyboards.map(({ productId }) => productId));
    // Lưu mốc xác minh cho các bàn phím đã được nâng hạng để lần đổi bộ lọc có thể kiểm lại.
    const promoted = layoutConfirmed
        ? keyboards.map((candidate) => ({
              ...candidate,
              keyboardLayoutReferenceId: leader.productId,
          }))
        : keyboards;
    return [
        ...promoted,
        ...candidates.filter(({ productId }) => !keyboardIds.has(productId)),
    ].map((candidate, index) => ({ ...candidate, rank: index + 1 }));
}
