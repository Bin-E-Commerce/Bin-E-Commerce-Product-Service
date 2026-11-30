// Unit tests cho ngưỡng tương đồng, lọc catalog, fallback và session; không gọi database, AI hoặc Recommendation thật.
import {
    BadRequestException,
    GoneException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { StorefrontSort } from '@/database/catalog/enums/storefront-sort.enum';
import type { StorefrontSearchRepositoryPort } from '@/modules/storefront/application/ports/storefront-search.repository.port';
import type { StorefrontImageEmbeddingPort } from '@/modules/storefront/application/ports/image-search/image-search-embedding.port';
import type { StorefrontImageRecommendationPort } from '@/modules/storefront/application/ports/image-search/image-search-recommendation.port';
import type { StorefrontProductsService } from '@/modules/storefront/application/services/storefront/products/storefront-products.service';
import { StorefrontImageSearchService } from '@/modules/storefront/application/services/storefront/image-search/storefront-image-search.service';
import type { StorefrontImageSearchCandidate } from '@/modules/storefront/application/types/image-search/image-search.type';
import prototypes from '@/modules/storefront/application/services/storefront/image-search/keyboard-visual-intent.prototypes.json';
import { prioritizeCompleteKeyboardCandidates } from '@/modules/storefront/application/services/storefront/image-search/keyboard-visual-intent';
import focusedPrototypes from '@/modules/storefront/application/services/storefront/image-search/focused-visual-traits/focused-visual-traits.prototypes.json';

describe('StorefrontImageSearchService', () => {
    const embedding = {
        modelVersion: 'pe-core-test-v1',
        dimensions: 512,
        preprocessVersion: 'pe-core-image-transform-v1',
        vector: new Array(512).fill(0),
    };
    const imageCandidates: StorefrontImageSearchCandidate[] = [
        {
            productId: 'image-first',
            catalogRevision: '3',
            imageFingerprint: 'a'.repeat(64),
            rank: 1,
        },
        {
            productId: 'both-sources',
            catalogRevision: '4',
            imageFingerprint: 'b'.repeat(64),
            rank: 2,
        },
    ];
    let imageEmbedding: jest.Mocked<StorefrontImageEmbeddingPort>;
    let recommendation: jest.Mocked<StorefrontImageRecommendationPort>;
    let repository: jest.Mocked<
        Pick<
            StorefrontSearchRepositoryPort,
            'findImageSearchProductIds' | 'findImageSearchCandidateNames'
        >
    >;
    let products: jest.Mocked<
        Pick<
            StorefrontProductsService,
            'getStorefrontProductsByIds' | 'listStorefrontProducts'
        >
    >;
    let target: StorefrontImageSearchService;

    // Mỗi test nhận dependency spies mới để không chia sẻ session hoặc query state.
    beforeEach(() => {
        imageEmbedding = {
            embedImage: jest.fn().mockResolvedValue(embedding),
        };
        recommendation = {
            findCandidates: jest.fn().mockResolvedValue(imageCandidates),
            createSession: jest.fn().mockResolvedValue('search-session'),
            getSession: jest.fn().mockResolvedValue(imageCandidates),
        };
        repository = {
            findImageSearchCandidateNames: jest.fn().mockResolvedValue([]),
            findImageSearchProductIds: jest
                .fn()
                .mockImplementation(
                    async (
                        _filters: Parameters<
                            StorefrontSearchRepositoryPort['findImageSearchProductIds']
                        >[0],
                        candidates: StorefrontImageSearchCandidate[],
                    ) => candidates.map((candidate) => candidate.productId),
                ),
        };
        products = {
            getStorefrontProductsByIds: jest.fn().mockResolvedValue([]),
            listStorefrontProducts: jest.fn().mockResolvedValue({
                items: [],
                total: 0,
                page: 1,
                pageSize: 20,
                totalPages: 0,
            }),
        };
        target = new StorefrontImageSearchService(
            imageEmbedding,
            recommendation,
            repository as unknown as StorefrontSearchRepositoryPort,
            products as unknown as StorefrontProductsService,
        );
    });

    // Loại nhãn cao gót trái với ảnh đế thấp khi khách chủ động khoanh vùng.
    // Mốc cũ sai gallery không được đặt sàn; khớp gần như trùng vẫn giữ khi tên có nhiều biến thể.
    it.each([
        [
            'a weak replacement behind a current gallery',
            0.82,
            0.78,
            true,
            true,
            [],
        ],
        [
            'a comparable flat replacement',
            0.82,
            0.805,
            true,
            true,
            ['both-sources'],
        ],
        [
            'a stale conflicting gallery',
            0.82,
            0.78,
            false,
            true,
            ['both-sources'],
        ],
        ['a nearly identical picture', 0.97, 0.78, true, true, ['image-first']],
        [
            'an uncropped image',
            0.82,
            0.78,
            true,
            false,
            ['image-first', 'both-sources'],
        ],
    ] as const)(
        'should handle explicit catalog trait conflicts for %s',
        async (
            _scenario,
            leadingScore,
            alternateScore,
            currentGallery,
            focusedRegion,
            expected,
        ) => {
            // Arrange
            const candidates = [
                { ...imageCandidates[0]!, similarityScore: leadingScore },
                { ...imageCandidates[1]!, similarityScore: alternateScore },
            ];
            imageEmbedding.embedImage.mockResolvedValue({
                ...embedding,
                modelVersion: focusedPrototypes.modelVersion,
                preprocessVersion: focusedPrototypes.preprocessVersion,
                vector: focusedPrototypes.prototypes.flatFootwear.vector,
            });
            recommendation.findCandidates.mockResolvedValue(candidates);
            repository.findImageSearchCandidateNames.mockResolvedValue([
                {
                    id: candidates[0]!.productId,
                    name: '[Hè] Giày cao gót chấm bi',
                },
                { id: candidates[1]!.productId, name: 'Giày búp bê đế thấp' },
            ]);
            if (!currentGallery)
                repository.findImageSearchProductIds.mockResolvedValueOnce([]);

            // Act
            const result = await target.createSearch(
                Buffer.from('fixture'),
                'image/png',
                {
                    page: 1,
                    pageSize: 20,
                    ...(focusedRegion ? { imageScope: 'region' } : {}),
                },
            );

            // Assert
            expect(result.total).toBe(expected.length);
            expect(
                products.getStorefrontProductsByIds,
            ).toHaveBeenLastCalledWith(expected, true);
        },
    );

    // Dựng vector thử có điểm hai mô tả gần nhau, để kiểm tra nhánh crop độc lập với ONNX.
    function makeCloseIntentVector(
        meanScore: number,
        margin = 0.004,
    ): number[] {
        const { keyboard, keycap } = prototypes.prototypes;
        const agreement = keyboard.vector.reduce(
            (sum, value, index) => sum + value * keycap.vector[index]!,
            0,
        );
        // Thành phần chung đặt mức cosine tuyệt đối, phần chênh nghiêng nhẹ về bàn phím.
        return keyboard.vector.map(
            (value, index) =>
                ((value + keycap.vector[index]!) * meanScore) /
                    (1 + agreement) +
                ((value - keycap.vector[index]!) * (margin / 2)) /
                    (1 - agreement),
        );
    }

    // Chỉ nâng thiết bị khi bằng chứng hình ảnh và catalog đồng thuận, giữ nguyên điểm và mọi keycap.
    it.each([
        { scenario: 'complete keyboard', kind: 'keyboard', promote: true },
        { scenario: 'loose keycaps', kind: 'keycap', promote: false },
        {
            scenario: 'tight crop with a close visual candidate',
            kind: 'keyboard',
            closeVisualScore: 0.34,
            boardScore: 0.77,
            promote: true,
        },
        {
            scenario: 'tight crop with a larger candidate gap',
            kind: 'keyboard',
            closeVisualScore: 0.34,
            boardScore: 0.759,
            promote: false,
        },
        {
            scenario: 'mounted keycaps with low absolute keyboard evidence',
            kind: 'keyboard',
            closeVisualScore: 0.32,
            boardScore: 0.77,
            promote: false,
        },
        {
            scenario: 'deep crop confirmed in both image regions',
            kind: 'keyboard',
            detailContext: 'matched',
            promote: true,
        },
        {
            scenario: 'deep crop with disagreement between the query regions',
            kind: 'keyboard',
            detailContext: 'query-disagreement',
            promote: false,
        },
        {
            scenario: 'deep crop with a candidate that disagrees on one region',
            kind: 'keyboard',
            detailContext: 'candidate-disagreement',
            promote: false,
        },
        {
            scenario: 'exact keycap lead',
            kind: 'keyboard',
            score: 0.9,
            promote: false,
        },
        {
            scenario: 'explicit keycap query',
            kind: 'keyboard',
            search: 'keycap',
            promote: false,
        },
        {
            scenario: 'distant keyboard',
            kind: 'keyboard',
            boardScore: 0.69,
            promote: false,
        },
        {
            scenario: 'unknown model',
            kind: 'keyboard',
            otherModel: true,
            promote: false,
        },
    ] as const)(
        'should keep the right first product for $scenario',
        async (testCase) => {
            // Arrange
            const detailContext = testCase.detailContext;
            const accessory = {
                ...imageCandidates[0]!,
                similarityScore: detailContext
                    ? 0.796
                    : (testCase.score ?? 0.779),
                inSimilarImageCluster: true as const,
                ...(detailContext
                    ? { detailScores: [0.738, 0.762] as [number, number] }
                    : {}),
            };
            const keyboard = {
                ...imageCandidates[1]!,
                similarityScore: detailContext
                    ? 0.782
                    : (testCase.boardScore ?? 0.747),
                inSimilarImageCluster: true as const,
                ...(detailContext
                    ? {
                          detailScores: [
                              0.741,
                              detailContext === 'candidate-disagreement'
                                  ? 0.707
                                  : 0.732,
                          ] as [number, number],
                      }
                    : {}),
            };
            const candidates = [accessory, keyboard];
            imageEmbedding.embedImage.mockResolvedValue({
                ...embedding,
                modelVersion:
                    'otherModel' in testCase
                        ? 'unrecognized'
                        : prototypes.modelVersion,
                preprocessVersion: prototypes.preprocessVersion,
                vector: detailContext
                    ? makeCloseIntentVector(0.353, -0.003)
                    : typeof testCase.closeVisualScore === 'number'
                      ? makeCloseIntentVector(testCase.closeVisualScore)
                      : prototypes.prototypes[testCase.kind].vector,
                ...(detailContext
                    ? {
                          detailVectors: [
                              makeCloseIntentVector(0.34, 0.01),
                              makeCloseIntentVector(
                                  0.348,
                                  detailContext === 'query-disagreement'
                                      ? -0.01
                                      : 0.012,
                              ),
                          ],
                      }
                    : {}),
            });
            recommendation.findCandidates.mockResolvedValue(candidates);
            repository.findImageSearchCandidateNames.mockResolvedValue([
                {
                    id: accessory.productId,
                    name: '(Ưu đãi) Tổng hợp Keycaps FSA',
                },
                {
                    id: keyboard.productId,
                    name: '[Sẵn] Bàn phím cơ AULA F75 kèm keycap PBT',
                },
            ]);

            // Act
            await target.createSearch(Buffer.from('fixture'), 'image/png', {
                page: 1,
                pageSize: 10,
                sort: StorefrontSort.RELEVANCE,
                ...('search' in testCase ? { search: testCase.search } : {}),
            });

            // Assert
            const expected = testCase.promote
                ? [
                      { ...keyboard, rank: 1 },
                      { ...accessory, rank: 2 },
                  ]
                : candidates;
            expect(recommendation.createSession).toHaveBeenCalledWith(expected);
            expect(repository.findImageSearchProductIds).toHaveBeenCalledWith(
                expect.objectContaining({ sort: StorefrontSort.RELEVANCE }),
                expected,
            );
        },
    );

    // Khi keycap đầu bảng có điểm cao, hai vùng phải cùng xác nhận. Khớp mạnh và ảnh mơ hồ giữ rank cũ.
    it.each([
        [
            'both regions support the keyboard',
            0.818,
            [0.776, 0.759],
            0.006,
            true,
        ],
        [
            'one candidate region is too far',
            0.818,
            [0.776, 0.749],
            0.006,
            false,
        ],
        [
            'one query region favors keycaps',
            0.818,
            [0.776, 0.759],
            -0.008,
            false,
        ],
        ['the keycap has a strong match', 0.83, [0.776, 0.759], 0.006, false],
    ] as const)(
        'should verify crop ranking when %s',
        async (_scenario, leadingScore, regionScores, lastMargin, promote) => {
            // Arrange
            const accessory: StorefrontImageSearchCandidate = {
                ...imageCandidates[0]!,
                similarityScore: leadingScore,
                detailScores: [0.788, 0.785],
            };
            const keyboard: StorefrontImageSearchCandidate = {
                ...imageCandidates[1]!,
                similarityScore: leadingScore - 0.04,
                detailScores: [...regionScores],
            };
            const candidates = [accessory, keyboard];
            imageEmbedding.embedImage.mockResolvedValue({
                ...embedding,
                modelVersion: prototypes.modelVersion,
                preprocessVersion: prototypes.preprocessVersion,
                vector: makeCloseIntentVector(0.349, -0.004),
                detailVectors: [
                    makeCloseIntentVector(0.342, 0.007),
                    makeCloseIntentVector(0.348, lastMargin),
                ],
            });
            recommendation.findCandidates.mockResolvedValue(candidates);
            repository.findImageSearchCandidateNames.mockResolvedValue([
                { id: accessory.productId, name: 'Bộ keycap FSA' },
                { id: keyboard.productId, name: 'Bàn phím cơ AULA F75' },
            ]);

            // Act
            const result = await target.createSearch(
                Buffer.from('fixture'),
                'image/png',
                {
                    page: 1,
                    pageSize: 20,
                    sort: StorefrontSort.RELEVANCE,
                },
            );

            // Assert
            expect(result.total).toBe(2);
            expect(recommendation.createSession).toHaveBeenCalledWith(
                promote
                    ? [
                          { ...keyboard, rank: 1 },
                          { ...accessory, rank: 2 },
                      ]
                    : candidates,
            );
        },
    );

    // Bố cục ở cả hai vùng chỉ cứu được bàn phím khi gallery thực sự khớp gần với keycap dẫn đầu.
    // GET dùng lại mốc đó; nếu bộ lọc thay mốc thì bằng chứng cũ không được nới ngưỡng cho mốc mới.
    it.each([
        [
            'both query regions and both gallery scores agree',
            true,
            0.7672,
            true,
        ],
        ['one query region resembles a tray', false, 0.7672, false],
        ['one gallery region is too far from the keycap', true, 0.751, false],
    ] as const)(
        'should verify a center-only crop when %s',
        async (_scenario, bothRegionsAgree, firstDetailScore, promote) => {
            const accessory: StorefrontImageSearchCandidate = {
                ...imageCandidates[0]!,
                similarityScore: 0.8176,
                detailScores: [0.793, 0.7807],
            };
            const keyboard: StorefrontImageSearchCandidate = {
                ...imageCandidates[1]!,
                similarityScore: 0.7646,
                detailScores: [firstDetailScore, 0.7794],
            };
            const { layout, keycap } = prototypes.prototypes;
            const layoutVector = layout.vector.map(
                (value, index) => value * 0.25 + keycap.vector[index]! * 0.1,
            );
            imageEmbedding.embedImage.mockResolvedValue({
                ...embedding,
                modelVersion: prototypes.modelVersion,
                preprocessVersion: prototypes.preprocessVersion,
                vector: makeCloseIntentVector(0.342, -0.012),
                detailVectors: [
                    layoutVector,
                    bothRegionsAgree
                        ? layoutVector
                        : makeCloseIntentVector(0.337, -0.015),
                ],
            });
            recommendation.findCandidates.mockResolvedValue([
                accessory,
                keyboard,
            ]);
            repository.findImageSearchCandidateNames.mockResolvedValue([
                { id: accessory.productId, name: 'Bộ keycap FSA' },
                { id: keyboard.productId, name: 'Bàn phím cơ AULA F75' },
            ]);
            const filters = {
                page: 1,
                pageSize: 20,
                sort: StorefrontSort.RELEVANCE,
            };

            const result = await target.createSearch(
                Buffer.from('fixture'),
                'image/png',
                filters,
            );

            expect(result.total).toBe(promote ? 2 : 1);
            expect(
                products.getStorefrontProductsByIds,
            ).toHaveBeenLastCalledWith(
                promote
                    ? [keyboard.productId, accessory.productId]
                    : [accessory.productId],
                true,
            );
            const saved = recommendation.createSession.mock.calls[0]![0];
            expect(
                saved.find(({ productId }) => productId === keyboard.productId),
            ).toMatchObject(
                promote
                    ? {
                          rank: 1,
                          keyboardLayoutReferenceId: accessory.productId,
                      }
                    : { rank: 2 },
            );
            if (!promote) return;

            recommendation.getSession.mockResolvedValue(saved);
            expect(
                (await target.getSearch('search-session', filters)).total,
            ).toBe(2);

            const otherReference: StorefrontImageSearchCandidate = {
                ...accessory,
                productId: 'other-keycap',
                rank: 3,
                similarityScore: 0.816,
            };
            recommendation.getSession.mockResolvedValue([
                ...saved,
                otherReference,
            ]);
            repository.findImageSearchProductIds.mockResolvedValue([
                keyboard.productId,
                otherReference.productId,
            ]);
            expect(
                (await target.getSearch('search-session', filters)).total,
            ).toBe(1);
            expect(
                products.getStorefrontProductsByIds,
            ).toHaveBeenLastCalledWith([otherReference.productId], true);
        },
    );

    // Cho phép một vùng suy giảm khi Recommendation đã xác nhận cả hai sản phẩm cùng cụm.
    // Các ca sát biên kiểm riêng điều kiện về cụm, điểm toàn ảnh và mức khớp ở hai vùng.
    it.each([
        [
            'the candidate and keycap share a confirmed cluster',
            true,
            true,
            0.7345,
            [0.7261, 0.7533],
            true,
        ],
        [
            'the candidate is outside the confirmed cluster',
            true,
            undefined,
            0.7345,
            [0.7261, 0.7533],
            false,
        ],
        [
            'the keycap is outside the confirmed cluster',
            undefined,
            true,
            0.7345,
            [0.7261, 0.7533],
            false,
        ],
        [
            'the candidate is too weak as a whole',
            true,
            true,
            0.729,
            [0.7261, 0.7533],
            false,
        ],
        [
            'neither region reaches the required score',
            true,
            true,
            0.7345,
            [0.7261, 0.7494],
            false,
        ],
        [
            'one region is too far behind the keycap',
            true,
            true,
            0.7345,
            [0.721, 0.7533],
            false,
        ],
        [
            'neither region closely matches the keycap',
            true,
            true,
            0.7345,
            [0.75, 0.747],
            false,
        ],
    ] as const)(
        'should rerank a compressed center crop only when it has enough evidence (%s)',
        (
            _scenario,
            referenceCluster,
            candidateCluster,
            score,
            detailScores,
            promote,
        ) => {
            // Arrange
            const reference: StorefrontImageSearchCandidate = {
                ...imageCandidates[0]!,
                inSimilarImageCluster: referenceCluster,
                similarityScore: 0.79135,
                detailScores: [0.76216, 0.75346],
            };
            const keyboard: StorefrontImageSearchCandidate = {
                ...imageCandidates[1]!,
                inSimilarImageCluster: candidateCluster,
                similarityScore: score,
                detailScores: [...detailScores],
            };
            const candidates = [reference, keyboard];

            // Act
            const ranked = prioritizeCompleteKeyboardCandidates(
                candidates,
                [
                    { id: reference.productId, name: 'Bộ keycap FSA' },
                    { id: keyboard.productId, name: 'Bàn phím cơ không dây' },
                ],
                'layout-confirmed',
            );

            // Assert
            expect(ranked).toEqual(
                promote
                    ? [
                          {
                              ...keyboard,
                              rank: 1,
                              keyboardLayoutReferenceId: reference.productId,
                          },
                          { ...reference, rank: 2 },
                      ]
                    : candidates,
            );
        },
    );

    // Mô tả chữ thu hẹp tập ảnh; nếu tập giao rỗng thì giữ trạng thái không có kết quả.
    it('should return an empty combined result when no image candidate matches the text', async () => {
        // Arrange
        repository.findImageSearchProductIds.mockResolvedValue([]);

        // Act
        const result = await target.createSearch(
            Buffer.from('image bytes'),
            'image/png',
            {
                search: 'túi xách',
                page: 1,
                pageSize: 2,
                sort: StorefrontSort.RELEVANCE,
            },
        );

        // Assert
        expect(repository.findImageSearchProductIds).toHaveBeenCalledWith(
            expect.objectContaining({ query: 'túi xách' }),
            imageCandidates,
        );
        expect(result).toMatchObject({
            mode: 'IMAGE_AND_TEXT',
            total: 0,
            items: [],
        });
        expect(products.listStorefrontProducts).not.toHaveBeenCalled();
    });

    // Điểm của sản phẩm bị loại bởi catalog không được nâng ngưỡng của kết quả còn lại.
    it('should trim weak visual matches after catalog filtering and before pagination', async () => {
        // Arrange
        const candidates = [
            { ...imageCandidates[0]!, similarityScore: 0.99 },
            { ...imageCandidates[1]!, similarityScore: 0.87 },
            {
                ...imageCandidates[1]!,
                productId: 'borderline',
                rank: 3,
                similarityScore: 0.82,
            },
            {
                ...imageCandidates[1]!,
                productId: 'weak-match',
                rank: 4,
                similarityScore: 0.81,
            },
        ];
        recommendation.getSession.mockResolvedValue(candidates);
        // Sort giá xếp điểm cao nhất xuống cuối; nó vẫn phải làm mốc tương đồng.
        repository.findImageSearchProductIds.mockResolvedValue([
            'weak-match',
            'borderline',
            'both-sources',
        ]);

        // Act
        const result = await target.getSearch('search-session', {
            inStock: true,
            sort: StorefrontSort.PRICE_ASC,
            page: 2,
            pageSize: 1,
        });

        // Assert
        expect(repository.findImageSearchProductIds).toHaveBeenCalledWith(
            expect.objectContaining({
                inStock: true,
                sort: StorefrontSort.PRICE_ASC,
            }),
            candidates,
        );
        expect(result).toMatchObject({
            mode: 'IMAGE',
            total: 2,
            totalPages: 2,
        });
        expect(products.getStorefrontProductsByIds).toHaveBeenCalledWith(
            ['both-sources'],
            true,
        );
        expect(recommendation.createSession).not.toHaveBeenCalled();
    });

    // Cụm ảnh chỉ giữ sản phẩm qua lọc catalog, kể cả khi mốc bị loại và khách mở trang sau.
    it('should preserve only eligible visual cluster members across pages', async () => {
        // Arrange
        const candidates: StorefrontImageSearchCandidate[] = [
            {
                ...imageCandidates[0]!,
                similarityScore: 0.779,
                inSimilarImageCluster: true,
            },
            {
                ...imageCandidates[1]!,
                similarityScore: 0.773,
                inSimilarImageCluster: true,
            },
            {
                ...imageCandidates[1]!,
                productId: 'weak-unconfirmed',
                rank: 3,
                similarityScore: 0.711,
            },
            {
                ...imageCandidates[1]!,
                productId: 'cluster-member',
                rank: 4,
                similarityScore: 0.707,
                inSimilarImageCluster: true,
            },
        ];
        recommendation.getSession.mockResolvedValue(candidates);
        repository.findImageSearchProductIds.mockResolvedValue([
            'both-sources',
            'weak-unconfirmed',
            'cluster-member',
        ]);

        // Act
        const result = await target.getSearch('search-session', {
            inStock: true,
            page: 2,
            pageSize: 1,
        });

        // Assert
        expect(result).toMatchObject({ total: 2, totalPages: 2, page: 2 });
        expect(repository.findImageSearchProductIds).toHaveBeenCalledWith(
            expect.objectContaining({ inStock: true }),
            candidates,
        );
        expect(products.getStorefrontProductsByIds).toHaveBeenCalledWith(
            ['cluster-member'],
            true,
        );
        expect(recommendation.createSession).not.toHaveBeenCalled();
    });

    // Đổi hướng ảnh hoán đổi hai vùng nhưng không được làm ứng viên khác dáng quay lại.
    it.each([
        [
            [0.788, 0.715],
            [0.738, 0.714],
        ],
        [
            [0.709, 0.791],
            [0.73, 0.731],
        ],
    ] as Array<[[number, number], [number, number]]>)(
        'should remove a close whole-image match that disagrees on a confident detail',
        async (closestDetails, otherDetails) => {
            recommendation.getSession.mockResolvedValue([
                {
                    ...imageCandidates[0]!,
                    similarityScore: 0.831,
                    detailScores: closestDetails,
                },
                {
                    ...imageCandidates[1]!,
                    similarityScore: 0.815,
                    detailScores: otherDetails,
                },
            ]);

            const result = await target.getSearch('search-session', {
                page: 1,
                pageSize: 20,
            });

            expect(result.total).toBe(1);
            expect(products.getStorefrontProductsByIds).toHaveBeenCalledWith(
                ['image-first'],
                true,
            );
        },
    );

    // Khi hai vùng trái chiều, chỉ loại ứng viên nếu mốc thắng rõ ở vùng chi tiết và cả toàn ảnh.
    it.each([
        { candidateScore: 0.82259, total: 1, ids: ['image-first'] },
        {
            candidateScore: 0.836,
            total: 2,
            ids: ['image-first', 'both-sources'],
        },
    ])(
        'should use the full-image margin to resolve conflicting details with score $candidateScore',
        async ({ candidateScore, total, ids }) => {
            // Arrange
            recommendation.getSession.mockResolvedValue([
                {
                    ...imageCandidates[0]!,
                    similarityScore: 0.84679,
                    detailScores: [0.85029, 0.76683],
                },
                {
                    ...imageCandidates[1]!,
                    similarityScore: candidateScore,
                    detailScores: [0.79997, 0.79696],
                },
            ]);

            // Act
            const result = await target.getSearch('search-session', {
                page: 1,
                pageSize: 2,
            });

            // Assert
            expect(result.total).toBe(total);
            expect(products.getStorefrontProductsByIds).toHaveBeenCalledWith(
                ids,
                true,
            );
        },
    );

    // Hai vùng mâu thuẫn gần ngang nhau thì giữ cả hai; khi lọc mất mốc cũ, ứng viên hợp catalog vẫn được trả.
    it('should preserve conflicting detail matches and use the current catalog filters', async () => {
        recommendation.getSession.mockResolvedValue([
            {
                ...imageCandidates[0]!,
                similarityScore: 0.87,
                detailScores: [0.83, 0.75],
            },
            {
                ...imageCandidates[1]!,
                similarityScore: 0.84,
                detailScores: [0.78, 0.79],
            },
        ]);
        const result = await target.getSearch('search-session', {
            page: 1,
            pageSize: 20,
        });
        expect(result.total).toBe(2);

        repository.findImageSearchProductIds.mockResolvedValue([
            'both-sources',
        ]);
        const filtered = await target.getSearch('search-session', {
            inStock: true,
            page: 1,
            pageSize: 20,
        });
        expect(filtered.total).toBe(1);
        expect(products.getStorefrontProductsByIds).toHaveBeenLastCalledWith(
            ['both-sources'],
            true,
        );
    });

    // Session từ bản cũ chỉ có rank vẫn đọc được đến hết TTL.
    it('should preserve legacy session ordering when similarity scores are unavailable', async () => {
        // Act
        const result = await target.getSearch('legacy-session', {
            page: 1,
            pageSize: 20,
        });

        // Assert
        expect(result.total).toBe(2);
        expect(products.getStorefrontProductsByIds).toHaveBeenCalledWith(
            ['image-first', 'both-sources'],
            true,
        );
    });

    // Query chữ cho phép fallback về listing hiện tại khi AI hoặc Recommendation không khả dụng.
    it('should return an explicit text fallback when image dependencies fail', async () => {
        imageEmbedding.embedImage.mockRejectedValue(
            new ServiceUnavailableException('model unavailable'),
        );

        const result = await target.createSearch(
            Buffer.from('image bytes'),
            'image/png',
            { search: 'red bag', inStock: true, page: 1, pageSize: 20 },
        );

        expect(result.mode).toBe('TEXT_FALLBACK');
        expect(result.searchId).toBeNull();
        expect(products.listStorefrontProducts).toHaveBeenCalledWith(
            expect.objectContaining({
                search: 'red bag',
                inStock: true,
                page: 1,
                pageSize: 20,
            }),
        );
    });

    // Ảnh bị AI từ chối là lỗi đầu vào, không được che bằng text fallback dù có query chữ.
    it('should preserve invalid-image errors instead of falling back to text', async () => {
        imageEmbedding.embedImage.mockRejectedValue(
            new BadRequestException('IMAGE_INVALID'),
        );

        await expect(
            target.createSearch(Buffer.from('image bytes'), 'image/png', {
                search: 'red bag',
                page: 1,
                pageSize: 20,
            }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(products.listStorefrontProducts).not.toHaveBeenCalled();
    });

    // Image-only không được âm thầm trả kết quả chữ hoặc danh sách rỗng khi vector service down.
    it('should return 503 for image-only dependency failure', async () => {
        imageEmbedding.embedImage.mockRejectedValue(
            new Error('dependency down'),
        );

        await expect(
            target.createSearch(Buffer.from('image bytes'), 'image/png', {
                page: 1,
                pageSize: 20,
            }),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    // MIME unsupported bị từ chối trước khi raw bytes được chuyển tới AI Service.
    it('should reject unsupported image type before calling the embedding client', async () => {
        await expect(
            target.createSearch(Buffer.from('not allowed'), 'image/gif', {
                page: 1,
                pageSize: 20,
            }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(imageEmbedding.embedImage).not.toHaveBeenCalled();
    });

    // Session hết hạn trả Gone cho image-only để client có thể yêu cầu người dùng chọn ảnh lại.
    it('should return 410 when an image-only session expires', async () => {
        recommendation.getSession.mockResolvedValue(null);

        await expect(
            target.getSearch('expired-session', { page: 1, pageSize: 20 }),
        ).rejects.toBeInstanceOf(GoneException);
    });
});
