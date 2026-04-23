import type {
    BeanCollection,
    IServerSideGetRowsParams,
    IServerSideGetRowsRequest,
    LoadSuccessParams,
    NamedBean,
    RowNode,
    RowRenderer,
} from 'ag-grid-community';
import { BeanStub, _addGridCommonParams, _getMaxConcurrentDatasourceRequests } from 'ag-grid-community';

import type { ServerSideRowModel } from '../../serverSideRowModel';
import type { LazyCache } from './lazyCache';
import type { LazyStore } from './lazyStore';

export class LazyBlockLoadingService extends BeanStub implements NamedBean {
    beanName = 'lazyBlockLoadingSvc' as const;

    private outboundRequests: number = 0;
    private maxOutboundRequests: number | undefined;

    private rowRenderer: RowRenderer;
    private rowModel: ServerSideRowModel;

    public wireBeans(beans: BeanCollection) {
        this.rowRenderer = beans.rowRenderer;
        this.rowModel = beans.rowModel as ServerSideRowModel;
    }

    // a map of caches to loading nodes
    private readonly cacheLoadingNodesMap: Map<LazyCache, Set<number>> = new Map();

    // opaque integer assigned to each executeLoad call, incremented each time
    private nextBlockId = 0;

    // per-cache map of blockId → AbortController; blockId is stable even if row indexes shift
    private readonly cacheBlockControllerMap: Map<LazyCache, Map<number, AbortController>> = new Map();

    // secondary index: blockStart → blockId, used only to abort the previous controller when
    // getRows is re-issued for the same block (soft refresh). May become stale after transactions
    // shift row indexes, but that is harmless — the lookup either finds the right controller or
    // finds nothing.
    private readonly cacheBlockStartIdMap: Map<LazyCache, Map<number, number>> = new Map();

    // associates each loaded RowNode with the blockId of the getRows call that populated it.
    // Uses WeakMap so entries are garbage-collected with the node, and — crucially — node object
    // identity is stable across index shifts caused by transactions, making this a reliable key
    // even after insertRowNodes/removeRowNodes reorder the nodeMap.
    private readonly nodeBlockIdMap: WeakMap<RowNode, number> = new WeakMap();

    // if a check is queued to happen this cycle
    private isCheckQueued = false;

    // this is cached for blockLoadDebounce
    private nextBlockToLoad?: { cache: LazyCache; index: number } = undefined;
    private loaderTimeout?: number;

    public postConstruct() {
        this.maxOutboundRequests = _getMaxConcurrentDatasourceRequests(this.gos);
    }

    public subscribe(cache: LazyCache) {
        this.cacheLoadingNodesMap.set(cache, new Set());
        this.cacheBlockControllerMap.set(cache, new Map());
        this.cacheBlockStartIdMap.set(cache, new Map());
    }

    public unsubscribe(cache: LazyCache) {
        // Abort all live block signals when the whole cache is destroyed
        this.cacheBlockControllerMap.get(cache)?.forEach((controller) => controller.abort());
        this.cacheLoadingNodesMap.delete(cache);
        this.cacheBlockControllerMap.delete(cache);
        this.cacheBlockStartIdMap.delete(cache);
    }

    /**
     * Aborts the signals for any blocks represented by the given nodes.
     * Uses the nodeBlockIdMap WeakMap so lookups are correct even when transactions
     * have shifted nodes to different block-start indexes since they were loaded.
     */
    public abortBlocksForNodes(cache: LazyCache, nodes: RowNode[]): void {
        const blockControllers = this.cacheBlockControllerMap.get(cache);
        if (!blockControllers) return;
        const abortedIds = new Set<number>();
        for (const node of nodes) {
            const blockId = this.nodeBlockIdMap.get(node);
            if (blockId != null && !abortedIds.has(blockId)) {
                blockControllers.get(blockId)?.abort();
                blockControllers.delete(blockId);
                abortedIds.add(blockId);
            }
        }
    }

    /**
     * Queues a microtask to check if any blocks need to be loaded.
     */
    public queueLoadCheck() {
        if (this.isCheckQueued) {
            return;
        }
        this.isCheckQueued = true;
        setTimeout(() => {
            this.queueLoadAction();
            this.isCheckQueued = false;
        });
    }

    private onLoadComplete(): void {
        this.outboundRequests -= 1;
        this.queueLoadCheck();
    }

    private hasAvailableLoadBandwidth() {
        if (this.maxOutboundRequests === undefined) {
            return true;
        }
        return this.outboundRequests < this.maxOutboundRequests;
    }

    private queueLoadAction() {
        const nextBlockToLoad = this.getBlockToLoad();
        if (!nextBlockToLoad) {
            return;
        }

        // for blockLoadDebounceMillis, if the next block to load is the same as the last block to load, ignore
        // otherwise cancel existing timeout and requeue
        const isSameBlock =
            this.nextBlockToLoad &&
            this.nextBlockToLoad.cache === nextBlockToLoad.cache &&
            this.nextBlockToLoad.index === nextBlockToLoad.index;
        if (isSameBlock) {
            return;
        }

        if (!this.nextBlockToLoad || !isSameBlock) {
            this.nextBlockToLoad = nextBlockToLoad;
            window.clearTimeout(this.loaderTimeout);

            const startRow = Number(this.nextBlockToLoad.index);
            const cache = this.nextBlockToLoad.cache;
            const endRow = nextBlockToLoad.index + nextBlockToLoad.cache.getBlockSize();
            this.loaderTimeout = window.setTimeout(() => {
                if (!cache.isAlive()) {
                    return;
                }
                this.loaderTimeout = undefined;
                this.attemptLoad(cache, startRow, endRow);
                this.nextBlockToLoad = undefined;
            }, this.gos.get('blockLoadDebounceMillis'));
        }
    }

    private attemptLoad(cache: LazyCache, start: number, end: number) {
        const hasBandwidth = this.hasAvailableLoadBandwidth();
        // too many loads already, ignore the request as a successful request will requeue itself anyway
        if (!hasBandwidth) {
            return;
        }

        this.executeLoad(cache, start, end);

        // requeue a load action before waiting for a response, this is to enable
        // more than one block to load simultaneously due to maxConcurrentDatasourceRequests
        this.queueLoadCheck();
    }

    private executeLoad(cache: LazyCache, startRow: number, endRow: number) {
        const ssrmParams = cache.getSsrmParams();
        const request: IServerSideGetRowsRequest = {
            startRow,
            endRow,
            rowGroupCols: ssrmParams.rowGroupCols,
            valueCols: ssrmParams.valueCols,
            pivotCols: ssrmParams.pivotCols,
            pivotMode: ssrmParams.pivotMode,
            groupKeys: (cache as any).store.getParentNode().getRoute() ?? [],
            filterModel: ssrmParams.filterModel,
            sortModel: ssrmParams.sortModel,
        };

        const blockStartIdMap = this.cacheBlockStartIdMap.get(cache)!;
        const blockControllers = this.cacheBlockControllerMap.get(cache)!;

        // If getRows is called again for the same block (e.g. soft refresh), abort the previous
        // signal. We use cacheBlockStartIdMap as a secondary index for this lookup — it may be
        // stale if transactions have shifted row indexes, but in the soft-refresh case the
        // startRow is re-derived from current node positions, so it remains correct.
        const oldBlockId = blockStartIdMap.get(startRow);
        if (oldBlockId != null) {
            blockControllers.get(oldBlockId)?.abort();
            blockControllers.delete(oldBlockId);
        }

        const blockId = this.nextBlockId++;
        blockStartIdMap.set(startRow, blockId);
        const controller = new AbortController();
        blockControllers.set(blockId, controller);

        const loadingNodes = this.cacheLoadingNodesMap.get(cache)!;
        const removeNodesFromLoadingMap = () => {
            for (let i = 0; i < endRow - startRow; i++) {
                loadingNodes.delete(startRow + i);
            }
        };

        const addNodesToLoadingMap = () => {
            for (let i = 0; i < endRow - startRow; i++) {
                loadingNodes.add(startRow + i);
            }
        };

        const success = (params: LoadSuccessParams) => {
            this.onLoadComplete();
            cache.onLoadSuccess(startRow, endRow - startRow, params);
            // Tag each loaded node with this blockId so that purgeExcessRows can resolve the
            // right AbortController via the WeakMap even if transactions later shift row indexes.
            const nodes = cache.getNodes();
            for (let i = startRow; i < endRow; i++) {
                const lazyNode = nodes.getBy('index', i);
                if (lazyNode) {
                    this.nodeBlockIdMap.set(lazyNode.node, blockId);
                }
            }
            removeNodesFromLoadingMap();
        };

        const fail = () => {
            this.onLoadComplete();
            cache.onLoadFailed(startRow, endRow - startRow);
            removeNodesFromLoadingMap();
        };

        const params: IServerSideGetRowsParams = _addGridCommonParams(this.gos, {
            request,
            signal: controller.signal,
            success,
            fail,
            parentNode: (cache as any).store.getParentNode(),
        });

        addNodesToLoadingMap();
        this.outboundRequests += 1;
        cache.getSsrmParams().datasource?.getRows(params);
    }

    private getBlockToLoad() {
        const firstRowInViewport = this.rowRenderer.firstRenderedRow;
        const lastRowInViewport = this.rowRenderer.lastRenderedRow;

        // quick look-up for priority rows needing loading in viewport.
        for (let i = firstRowInViewport; i <= lastRowInViewport; i++) {
            const row = this.rowModel.getRow(i);
            if (!row) {
                continue;
            }

            const store = row.parent?.childStore as LazyStore | undefined;
            if (!store) {
                continue;
            }

            const cache: LazyCache = store.getCache();
            const lazyNode = cache.getNodes().getBy('node', row);
            if (!lazyNode) {
                continue;
            }

            const loadingNodes = this.cacheLoadingNodesMap.get(cache);
            if (loadingNodes?.has(lazyNode.index)) {
                continue;
            }

            if (row.__needsRefreshWhenVisible || (row.stub && !row.failedLoad)) {
                return {
                    cache: cache,
                    index: cache.getBlockStartIndex(lazyNode.index),
                };
            }
        }

        let cacheToRefresh: LazyCache | null = null;
        let nodeToRefresh: RowNode | null = null;
        let nodeToRefreshDist: number = Number.MAX_SAFE_INTEGER;

        for (const cache of this.cacheLoadingNodesMap.keys()) {
            const nodesToRefresh = cache.getNodesToRefresh();
            nodesToRefresh.forEach((node) => {
                if (node.rowIndex == null) {
                    nodeToRefresh = node;
                    cacheToRefresh = cache;
                    return;
                }

                const lazyNode = cache.getNodes().getBy('node', node);
                if (!lazyNode) {
                    return;
                }

                const loadingNodes = this.cacheLoadingNodesMap.get(cache);
                if (loadingNodes?.has(lazyNode.index)) {
                    return;
                }

                const distToViewportTop = Math.abs(firstRowInViewport - node.rowIndex);
                const distToViewportBottom = Math.abs(node.rowIndex - lastRowInViewport);
                if (distToViewportTop < nodeToRefreshDist) {
                    nodeToRefresh = node;
                    nodeToRefreshDist = distToViewportTop;
                    cacheToRefresh = cache;
                }

                if (distToViewportBottom < nodeToRefreshDist) {
                    nodeToRefresh = node;
                    nodeToRefreshDist = distToViewportBottom;
                    cacheToRefresh = cache;
                }
            });
        }

        if (!cacheToRefresh) {
            return undefined;
        }

        const lazyCache = cacheToRefresh as LazyCache;

        const lazyIndex = lazyCache.getNodes().getBy('node', nodeToRefresh)?.index;
        return lazyIndex == null
            ? undefined
            : {
                  cache: lazyCache,
                  index: lazyCache.getBlockStartIndex(lazyIndex),
              };
    }

    public isRowLoading(cache: LazyCache, index: number) {
        return this.cacheLoadingNodesMap.get(cache)?.has(index) ?? false;
    }
}
