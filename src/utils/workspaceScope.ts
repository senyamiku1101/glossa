/**
 * Pure data structures and helpers for Glossa's multi-paper / collection /
 * library research workspace scopes. Zero Zotero runtime globals so Node
 * check scripts can verify scope keys, deduplication, and filenames directly.
 */

export type ScopeItemRef = {
  itemKey: string;
  libraryID: number;
  title: string;
  authors?: string;
  year?: number;
};

export type PinnedCollectionRef = {
  libraryID: number;
  collectionKey: string;
  name: string;
  itemCount?: number;
};

export type PinnedLibraryRef = {
  libraryID: number;
  name: string;
};

export type SessionContextMeta = {
  pinnedItems?: ScopeItemRef[];
  pinnedCollections?: PinnedCollectionRef[];
  pinnedLibraries?: PinnedLibraryRef[];
  /** Legacy singular fields kept for backwards-compatible reads only. */
  pinnedCollection?: PinnedCollectionRef;
  pinnedLibrary?: PinnedLibraryRef;
  /** Papers automatically linked to this session (asked, excerpted, or inspected). */
  relatedItems?: ScopeItemRef[];
};

export type LiveViewDescriptor =
  | {
      kind: "reader";
      libraryID: number;
      itemKey: string;
      title: string;
      authors?: string;
      year?: number;
      /** 1-based page number currently shown in the PDF reader, when known. */
      page?: number;
    }
  | {
      kind: "library-items";
      libraryID: number;
      items: ScopeItemRef[];
      collectionKey?: string;
      collectionName?: string;
    }
  | {
      kind: "collection";
      libraryID: number;
      collectionKey: string;
      name: string;
      itemCount?: number;
    }
  | {
      kind: "collections";
      libraryID: number;
      collections: PinnedCollectionRef[];
    }
  | {
      kind: "library";
      libraryID: number;
      name: string;
    }
  | {
      kind: "libraries";
      libraryID: number;
      libraries: PinnedLibraryRef[];
    }
  | { kind: "none" };

export type ResearchScope =
  | { kind: "item"; libraryID: number; itemKey: string; title: string }
  | {
      kind: "selection";
      libraryID: number;
      items: ScopeItemRef[];
      collections?: PinnedCollectionRef[];
      libraries?: PinnedLibraryRef[];
      /** Legacy single-collection alias mirroring `collections[0]` when present. */
      collection?: PinnedCollectionRef;
    }
  | {
      kind: "collection";
      libraryID: number;
      collectionKey: string;
      name: string;
      itemCount?: number;
    }
  | {
      kind: "collections";
      libraryID: number;
      collections: PinnedCollectionRef[];
      libraries?: PinnedLibraryRef[];
    }
  | { kind: "library"; libraryID: number; name: string; itemCount?: number }
  | {
      kind: "libraries";
      libraryID: number;
      libraries: PinnedLibraryRef[];
    };

/**
 * Immutable context anchor captured on each user turn so multi-turn cross-paper
 * conversations always remember which paper/scope a turn was asked about.
 */
export type TurnContextAnchor = {
  scopeKind: ResearchScope["kind"] | "none";
  /** Primary active paper in view when this turn was sent (if focused on one). */
  activeItem?: ScopeItemRef & { page?: number };
  /** Multi-paper cohort active during this turn (when >1 paper or mixed). */
  items?: ScopeItemRef[];
  /** Collections active or pinned during this turn. */
  collections?: PinnedCollectionRef[];
  /** Libraries active or pinned during this turn. */
  libraries?: PinnedLibraryRef[];
};

export const GLOBAL_CONVERSATION_KEY = "ws:global";
export const MAX_COHORT_ITEMS = 30;
export const MAX_PINNED_COLLECTIONS = 16;
export const MAX_PINNED_LIBRARIES = 12;

export function scopeConversationKey(scope: ResearchScope): string {
  switch (scope.kind) {
    case "item":
      return `${scope.libraryID}/${scope.itemKey}`;
    case "selection":
      return `ws:multi:${scope.libraryID}`;
    case "collection":
      return `ws:col:${scope.libraryID}/${scope.collectionKey}`;
    case "collections":
      return `ws:cols:${scope.libraryID}`;
    case "library":
      return `ws:lib:${scope.libraryID}`;
    case "libraries":
      return `ws:libs:${scope.libraryID}`;
  }
}

export function scopeLabel(scope: ResearchScope): string {
  switch (scope.kind) {
    case "item":
      return scope.title;
    case "selection":
      return scope.items.length === 1
        ? scope.items[0].title
        : `${scope.items.length} papers`;
    case "collection":
      return scope.name;
    case "collections":
      return scope.collections.length === 1
        ? scope.collections[0].name
        : `${scope.collections.length} collections`;
    case "library":
      return scope.name;
    case "libraries":
      return scope.libraries.length === 1
        ? scope.libraries[0].name
        : `${scope.libraries.length} libraries`;
  }
}

export function mergeCohortItems(
  existing: readonly ScopeItemRef[],
  incoming: readonly ScopeItemRef[],
  maxItems = MAX_COHORT_ITEMS,
): ScopeItemRef[] {
  const out: ScopeItemRef[] = [];
  const indexById = new Map<string, number>();
  const push = (ref: ScopeItemRef) => {
    const id = `${ref.libraryID}/${ref.itemKey}`;
    if (!ref.itemKey) return;
    const prevIdx = indexById.get(id);
    if (prevIdx !== undefined) {
      // Enrich missing metadata (authors/year/better title) on existing entry.
      const prev = out[prevIdx];
      out[prevIdx] = {
        ...prev,
        title:
          prev.title && prev.title !== prev.itemKey
            ? prev.title
            : ref.title || prev.title,
        ...(prev.authors || ref.authors
          ? { authors: prev.authors || ref.authors }
          : {}),
        ...(prev.year !== undefined
          ? { year: prev.year }
          : ref.year !== undefined
            ? { year: ref.year }
            : {}),
      };
      return;
    }
    if (out.length >= maxItems) return;
    indexById.set(id, out.length);
    out.push({
      itemKey: ref.itemKey,
      libraryID: ref.libraryID,
      title: ref.title || ref.itemKey,
      ...(ref.authors ? { authors: ref.authors } : {}),
      ...(ref.year !== undefined ? { year: ref.year } : {}),
    });
  };
  for (const item of existing) push(item);
  for (const item of incoming) push(item);
  return out;
}

export function removeCohortItem(
  existing: readonly ScopeItemRef[],
  libraryID: number,
  itemKey: string,
): ScopeItemRef[] {
  return existing.filter(
    (entry) => !(entry.libraryID === libraryID && entry.itemKey === itemKey),
  );
}

export function getPinnedCollections(
  meta?: SessionContextMeta,
): PinnedCollectionRef[] {
  if (!meta) return [];
  const base = meta.pinnedCollections || [];
  return meta.pinnedCollection
    ? mergePinnedCollections(base, [meta.pinnedCollection])
    : mergePinnedCollections(base, []);
}

export function getPinnedLibraries(
  meta?: SessionContextMeta,
): PinnedLibraryRef[] {
  if (!meta) return [];
  const base = meta.pinnedLibraries || [];
  return meta.pinnedLibrary
    ? mergePinnedLibraries(base, [meta.pinnedLibrary])
    : mergePinnedLibraries(base, []);
}

export function mergePinnedCollections(
  existing: readonly PinnedCollectionRef[],
  incoming: readonly PinnedCollectionRef[],
  max = MAX_PINNED_COLLECTIONS,
): PinnedCollectionRef[] {
  const out: PinnedCollectionRef[] = [];
  const seen = new Set<string>();
  const push = (col: PinnedCollectionRef) => {
    const id = `${col.libraryID}/${col.collectionKey}`;
    if (!col.collectionKey || seen.has(id) || out.length >= max) return;
    seen.add(id);
    out.push({
      libraryID: col.libraryID,
      collectionKey: col.collectionKey,
      name: col.name || col.collectionKey,
      ...(col.itemCount !== undefined ? { itemCount: col.itemCount } : {}),
    });
  };
  for (const c of existing) push(c);
  for (const c of incoming) push(c);
  return out;
}

export function removePinnedCollection(
  existing: readonly PinnedCollectionRef[],
  libraryID: number,
  collectionKey: string,
): PinnedCollectionRef[] {
  return existing.filter(
    (entry) =>
      !(entry.libraryID === libraryID && entry.collectionKey === collectionKey),
  );
}

export function mergePinnedLibraries(
  existing: readonly PinnedLibraryRef[],
  incoming: readonly PinnedLibraryRef[],
  max = MAX_PINNED_LIBRARIES,
): PinnedLibraryRef[] {
  const out: PinnedLibraryRef[] = [];
  const seen = new Set<number>();
  const push = (lib: PinnedLibraryRef) => {
    if (!Number.isInteger(lib.libraryID) || lib.libraryID <= 0) return;
    if (seen.has(lib.libraryID) || out.length >= max) return;
    seen.add(lib.libraryID);
    out.push({
      libraryID: lib.libraryID,
      name: lib.name || `Library ${lib.libraryID}`,
    });
  };
  for (const l of existing) push(l);
  for (const l of incoming) push(l);
  return out;
}

export function removePinnedLibrary(
  existing: readonly PinnedLibraryRef[],
  libraryID: number,
): PinnedLibraryRef[] {
  return existing.filter((entry) => entry.libraryID !== libraryID);
}

/**
 * Parse a workspace conversation key (`ws:global`, `ws:multi:<lib>`,
 * `ws:col:<lib>/<key>`, `ws:lib:<lib>`) into a deterministic safe filename.
 */
export function workspaceConversationFileName(
  key: string,
  resolveLibraryScope: (
    libraryID: number,
  ) => { type: "user" } | { type: "group"; groupID: number } | undefined,
): string | undefined {
  if (key === GLOBAL_CONVERSATION_KEY) {
    return "ws_global.json";
  }
  const colMatch = /^ws:col:(\d+)\/([A-Za-z0-9]+)$/.exec(key);
  if (colMatch) {
    const lib = resolveLibraryScope(Number(colMatch[1]));
    if (!lib) return undefined;
    const prefix = lib.type === "user" ? "u" : `g${lib.groupID}`;
    return `ws_col_${prefix}_${colMatch[2]}.json`;
  }
  const multiMatch = /^ws:multi:(\d+)$/.exec(key);
  if (multiMatch) {
    const lib = resolveLibraryScope(Number(multiMatch[1]));
    if (!lib) return undefined;
    const prefix = lib.type === "user" ? "u" : `g${lib.groupID}`;
    return `ws_multi_${prefix}.json`;
  }
  const libMatch = /^ws:lib:(\d+)$/.exec(key);
  if (libMatch) {
    const lib = resolveLibraryScope(Number(libMatch[1]));
    if (!lib) return undefined;
    const prefix = lib.type === "user" ? "u" : `g${lib.groupID}`;
    return `ws_lib_${prefix}.json`;
  }
  return undefined;
}

/** Extract paper references implied by a live view descriptor. */
export function liveViewItems(live: LiveViewDescriptor): ScopeItemRef[] {
  if (live.kind === "reader") {
    return [
      {
        itemKey: live.itemKey,
        libraryID: live.libraryID,
        title: live.title,
        ...(live.authors ? { authors: live.authors } : {}),
        ...(live.year !== undefined ? { year: live.year } : {}),
      },
    ];
  }
  if (live.kind === "library-items") {
    return live.items;
  }
  return [];
}

/** Extract collection references implied by a live view descriptor. */
export function liveViewCollections(
  live: LiveViewDescriptor,
): PinnedCollectionRef[] {
  if (live.kind === "collection") {
    return [
      {
        libraryID: live.libraryID,
        collectionKey: live.collectionKey,
        name: live.name,
        ...(live.itemCount !== undefined ? { itemCount: live.itemCount } : {}),
      },
    ];
  }
  if (live.kind === "collections") {
    return live.collections;
  }
  return [];
}

/** Extract library references implied by a live view descriptor. */
export function liveViewLibraries(
  live: LiveViewDescriptor,
): PinnedLibraryRef[] {
  if (live.kind === "library") {
    return [{ libraryID: live.libraryID, name: live.name }];
  }
  if (live.kind === "libraries") {
    return live.libraries;
  }
  return [];
}

/**
 * Resolve the effective ResearchScope for a single turn from:
 * 1. Explicit pinned items/collections/libraries on the current session, plus
 * 2. The user's live active Zotero view when `followLive` is enabled.
 */
export function resolveEffectiveScope(
  pinned: SessionContextMeta | undefined,
  live: LiveViewDescriptor,
  followLive: boolean,
  defaultLibraryID: number,
  defaultLibraryName = "Library",
): ResearchScope {
  const pinnedItems = pinned?.pinnedItems || [];
  const pinnedCollections = getPinnedCollections(pinned);
  const pinnedLibraries = getPinnedLibraries(pinned);

  const livePapers = followLive ? liveViewItems(live) : [];
  const liveCols = followLive ? liveViewCollections(live) : [];
  // Only include explicit multi-library live selection alongside pinned scopes;
  // a single passive library root only acts as fallback when nothing else is scoped.
  const liveExplicitLibs =
    followLive && live.kind === "libraries" ? live.libraries : [];

  const mergedItems = mergeCohortItems(pinnedItems, livePapers);
  const effectiveCollections = mergePinnedCollections(
    pinnedCollections,
    liveCols,
  );
  const effectiveLibraries = mergePinnedLibraries(
    pinnedLibraries,
    liveExplicitLibs,
  );

  if (
    mergedItems.length === 1 &&
    effectiveCollections.length === 0 &&
    effectiveLibraries.length === 0
  ) {
    const only = mergedItems[0];
    return {
      kind: "item",
      libraryID: only.libraryID,
      itemKey: only.itemKey,
      title: only.title,
    };
  }
  if (mergedItems.length >= 1) {
    return {
      kind: "selection",
      libraryID: mergedItems[0].libraryID,
      items: mergedItems,
      ...(effectiveCollections.length
        ? {
            collections: effectiveCollections,
            collection: effectiveCollections[0],
          }
        : {}),
      ...(effectiveLibraries.length ? { libraries: effectiveLibraries } : {}),
    };
  }
  if (effectiveCollections.length === 1 && effectiveLibraries.length === 0) {
    const only = effectiveCollections[0];
    return {
      kind: "collection",
      libraryID: only.libraryID,
      collectionKey: only.collectionKey,
      name: only.name,
      ...(only.itemCount !== undefined ? { itemCount: only.itemCount } : {}),
    };
  }
  if (effectiveCollections.length >= 1) {
    return {
      kind: "collections",
      libraryID: effectiveCollections[0].libraryID,
      collections: effectiveCollections,
      ...(effectiveLibraries.length ? { libraries: effectiveLibraries } : {}),
    };
  }
  if (effectiveLibraries.length === 1) {
    const only = effectiveLibraries[0];
    return {
      kind: "library",
      libraryID: only.libraryID,
      name: only.name,
    };
  }
  if (effectiveLibraries.length > 1) {
    return {
      kind: "libraries",
      libraryID: effectiveLibraries[0].libraryID,
      libraries: effectiveLibraries,
    };
  }
  if (followLive && live.kind === "library") {
    return {
      kind: "library",
      libraryID: live.libraryID,
      name: live.name,
    };
  }
  return {
    kind: "library",
    libraryID: defaultLibraryID,
    name: defaultLibraryName,
  };
}

/** Build a compact immutable anchor representing what the user was viewing on a turn. */
export function buildTurnContextAnchor(
  scope: ResearchScope | undefined,
  live?: LiveViewDescriptor,
  followLive = true,
): TurnContextAnchor | undefined {
  if (!scope) return undefined;
  let activeItem: (ScopeItemRef & { page?: number }) | undefined;
  if (scope.kind === "item") {
    const fromLive =
      followLive &&
      live?.kind === "reader" &&
      live.libraryID === scope.libraryID &&
      live.itemKey === scope.itemKey
        ? live
        : undefined;
    activeItem = {
      libraryID: scope.libraryID,
      itemKey: scope.itemKey,
      title: fromLive?.title || scope.title,
      ...(fromLive?.authors ? { authors: fromLive.authors } : {}),
      ...(fromLive?.year !== undefined ? { year: fromLive.year } : {}),
      ...(fromLive?.page !== undefined ? { page: fromLive.page } : {}),
    };
  } else if (followLive && live?.kind === "reader") {
    activeItem = {
      libraryID: live.libraryID,
      itemKey: live.itemKey,
      title: live.title,
      ...(live.authors ? { authors: live.authors } : {}),
      ...(live.year !== undefined ? { year: live.year } : {}),
      ...(live.page !== undefined ? { page: live.page } : {}),
    };
  }

  if (scope.kind === "item") {
    return { scopeKind: "item", activeItem };
  }
  if (scope.kind === "selection") {
    return {
      scopeKind: "selection",
      ...(activeItem ? { activeItem } : {}),
      items: scope.items.slice(0, 12),
      ...(scope.collections?.length
        ? { collections: scope.collections.slice(0, 8) }
        : {}),
      ...(scope.libraries?.length
        ? { libraries: scope.libraries.slice(0, 6) }
        : {}),
    };
  }
  if (scope.kind === "collection") {
    return {
      scopeKind: "collection",
      collections: [
        {
          libraryID: scope.libraryID,
          collectionKey: scope.collectionKey,
          name: scope.name,
          ...(scope.itemCount !== undefined
            ? { itemCount: scope.itemCount }
            : {}),
        },
      ],
    };
  }
  if (scope.kind === "collections") {
    return {
      scopeKind: "collections",
      collections: scope.collections.slice(0, 8),
      ...(scope.libraries?.length
        ? { libraries: scope.libraries.slice(0, 6) }
        : {}),
    };
  }
  if (scope.kind === "library") {
    return {
      scopeKind: "library",
      libraries: [{ libraryID: scope.libraryID, name: scope.name }],
    };
  }
  return {
    scopeKind: "libraries",
    libraries: scope.libraries.slice(0, 6),
  };
}

/**
 * Identity signature for detecting when the user switched papers/scopes
 * between turns (ignores page changes within the same paper).
 */
export function turnContextSignature(anchor?: TurnContextAnchor): string {
  if (!anchor) return "";
  const parts: string[] = [anchor.scopeKind];
  if (anchor.activeItem) {
    parts.push(`a:${anchor.activeItem.libraryID}/${anchor.activeItem.itemKey}`);
  }
  if (anchor.items?.length) {
    parts.push(
      `i:${anchor.items
        .map((it) => `${it.libraryID}/${it.itemKey}`)
        .sort()
        .join(",")}`,
    );
  }
  if (anchor.collections?.length) {
    parts.push(
      `c:${anchor.collections
        .map((c) => `${c.libraryID}/${c.collectionKey}`)
        .sort()
        .join(",")}`,
    );
  }
  if (anchor.libraries?.length) {
    parts.push(
      `l:${anchor.libraries
        .map((l) => String(l.libraryID))
        .sort()
        .join(",")}`,
    );
  }
  return parts.join("|");
}

/** Check whether a global session is associated with a specific paper. */
export function sessionMatchesItem(
  meta: SessionContextMeta | undefined,
  libraryID: number,
  itemKey: string,
): boolean {
  if (!meta || !itemKey) return false;
  const match = (ref: ScopeItemRef) =>
    ref.libraryID === libraryID && ref.itemKey === itemKey;
  return Boolean(
    meta.pinnedItems?.some(match) || meta.relatedItems?.some(match),
  );
}

/** Record papers touched during a session for history filtering & auto-linking. */
export function recordRelatedItems(
  existing: readonly ScopeItemRef[] | undefined,
  incoming: readonly ScopeItemRef[],
): ScopeItemRef[] {
  return mergeCohortItems(existing || [], incoming, MAX_COHORT_ITEMS);
}

/** Compact paper/collection title for scope chips. */
export function shortScopeTitle(title: string, maxLen = 22): string {
  const flat = String(title || "")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, Math.max(4, maxLen - 1)).trimEnd()}…`;
}
