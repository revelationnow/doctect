import type { AppNode, AppState, TemplateElement } from '../types';
import { MAX_NODES, MAX_REFERENCE_DEPTH } from '../shared/projectLimits.js';

// Page order and link resolution, shared by the PDF export and the view-only viewer so both lead to the same pages.

// Helper: Evaluate simple arithmetic expression or look up field
const evaluateMath = (expr: string | number, data: Record<string, string>): number => {
    const str = String(expr).trim();
    if (!str) return 0;

    // Simple integer
    if (/^-?\d+$/.test(str)) return parseInt(str, 10);

    // Addition
    const plusIdx = str.indexOf('+');
    if (plusIdx > -1) {
        const l = str.substring(0, plusIdx).trim();
        const r = str.substring(plusIdx + 1).trim();
        return evaluateMath(l, data) + evaluateMath(r, data);
    }

    // Subtraction (Right-most minus that isn't start)
    const minusIdx = str.lastIndexOf('-');
    if (minusIdx > 0) {
        // Check if preceding char is operator
        const prevChar = str.charAt(minusIdx - 1);
        if (prevChar !== '+' && prevChar !== '-') {
            const l = str.substring(0, minusIdx).trim();
            const r = str.substring(minusIdx + 1).trim();
            return evaluateMath(l, data) - evaluateMath(r, data);
        }
    }

    // Variable lookup
    const val = data[str];
    if (val !== undefined && val !== "") return parseInt(val, 10);

    return 0;
};

// Helper: Find a node that refers to a specific child of the current node
// Used for "child_referrer" linking and text resolution
export const findChildReferrerNode = (
    currentNode: AppNode,
    allNodes: Record<string, AppNode>,
    startIndexVal: string | number,
    countVal: string | number,
    typeFilter?: string
): AppNode | undefined => {
    // 1. Resolve Start Index & Count with arithmetic
    const start = evaluateMath(startIndexVal, currentNode.data || {});
    const count = evaluateMath(countVal, currentNode.data || {});

    // Default count to 1 if 0 provided (unless explicitly 0 meant no search, but usually implies 1 attempt)
    // Actually, count 0 means loop runs 0 times. 
    // If user provides count=0, nothing happens.
    // However, for single link, usually count is at least 1 or -1.
    const direction = count >= 0 ? 1 : -1;
    const absCount = Math.abs(count);

    // 3. Iterate
    for (let i = 0; i < absCount; i++) {
        const idx = start + (i * direction);
        if (idx < 0) continue;

        let targetChildId = (currentNode.children && currentNode.children[idx]) ? currentNode.children[idx] : undefined;
        if (!targetChildId) continue;

        const allReferrers = Object.values(allNodes).filter(n => n.referenceId === targetChildId);
        let bestReferrer: AppNode | undefined;

        if (typeFilter && typeFilter.trim() !== '') {
            bestReferrer = allReferrers.find(ref => {
                const parent = ref.parentId ? allNodes[ref.parentId] : null;
                return parent && parent.type === typeFilter;
            });
        }

        if (!bestReferrer && allReferrers.length > 0) {
            bestReferrer = allReferrers[0];
        }

        if (bestReferrer && bestReferrer.parentId) {
            return allNodes[bestReferrer.parentId];
        }
    }
    return undefined;
};

export const resolveReferenceNode = (
    startNode: AppNode,
    nodes: Record<string, AppNode>,
): AppNode | undefined => {
    const visited = new Set<string>();
    let current = startNode;
    for (let depth = 0; depth <= MAX_REFERENCE_DEPTH; depth += 1) {
        if (visited.has(current.id)) return undefined;
        visited.add(current.id);
        if (!current.referenceId) return current;
        const target = nodes[current.referenceId];
        if (!target) return undefined;
        current = target;
    }
    return undefined;
};

export const computePageOrder = (state: Pick<AppState, 'nodes' | 'rootId'>): string[] => {
    const pageNodes: string[] = [];
    const visited = new Set<string>();
    const pending = state.rootId ? [state.rootId] : [];
    while (pending.length > 0 && visited.size < MAX_NODES) {
        const nodeId = pending.pop()!;
        if (visited.has(nodeId) || !Object.hasOwn(state.nodes, nodeId)) continue;
        visited.add(nodeId);
        const node = state.nodes[nodeId];
        if (node.referenceId) continue;
        pageNodes.push(nodeId);
        const children = Array.isArray(node.children) ? node.children : [];
        for (let index = Math.min(children.length, MAX_NODES) - 1; index >= 0; index -= 1) {
            pending.push(children[index]);
        }
    }
    return pageNodes;
};

/** The node an element's internal link points at, before following references to a page. Undefined for no link, a URL
 * link, or a target that does not exist from this page (a "next" button on the last page). */
export const resolveLinkTargetId = (
    el: Pick<TemplateElement, 'linkTarget' | 'linkValue' | 'linkSecondaryValue' | 'linkReferrerParentType'>,
    node: AppNode,
    nodes: Record<string, AppNode>,
): string | undefined => {
    switch (el.linkTarget) {
        case 'parent':
            return node.parentId || undefined;
        case 'child_index': {
            const index = parseInt(el.linkValue || '0');
            return isNaN(index) ? undefined : node.children?.[index] || undefined;
        }
        case 'specific_node':
            return el.linkValue || undefined;
        case 'sibling':
            return resolveSiblingId(node, parseInt(el.linkValue || '1'), nodes);
        case 'ancestor': {
            const levels = Math.max(1, parseInt(el.linkValue || '1'));
            let current: AppNode | undefined = node;
            for (let i = 0; i < levels; i++) {
                if (!current?.parentId) return undefined;
                current = nodes[current.parentId];
            }
            return current?.id;
        }
        case 'referrer': {
            const id = resolveReferenceNode(node, nodes)?.id || node.id;
            return Object.values(nodes).find(candidate => candidate.referenceId === id)?.parentId || undefined;
        }
        case 'child_referrer':
            return findChildReferrerNode(node, nodes, el.linkValue || '0', el.linkValue ? (el.linkSecondaryValue || '1') : '1',
                el.linkReferrerParentType)?.id;
        default:
            return undefined;
    }
};

const resolveSiblingId = (node: AppNode, offset: number, nodes: Record<string, AppNode>): string | undefined => {
    const parent = node.parentId ? nodes[node.parentId] : undefined;
    if (!parent) return undefined;
    const position = parent.children.indexOf(node.id);
    if (position === -1) return undefined;
    const target = position + offset;
    if (target >= 0 && target < parent.children.length) return parent.children[target];
    // Past the end of this parent: continue into the nearest uncle that has children of the same template type.
    const grandparent = parent.parentId ? nodes[parent.parentId] : undefined;
    const parentPosition = grandparent ? grandparent.children.indexOf(parent.id) : -1;
    if (!grandparent || parentPosition === -1) return undefined;
    const direction = offset > 0 ? 1 : -1;
    for (let i = parentPosition + direction; i >= 0 && i < grandparent.children.length; i += direction) {
        const cousins = (nodes[grandparent.children[i]]?.children ?? []).map(id => nodes[id]).filter(child => child && child.type === node.type);
        if (cousins.length > 0) return (direction > 0 ? cousins[0] : cousins[cousins.length - 1]).id;
    }
    return undefined;
};
