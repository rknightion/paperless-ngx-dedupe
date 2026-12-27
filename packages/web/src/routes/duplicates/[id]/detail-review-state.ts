export interface SecondaryMemberRef {
  documentId: string;
}

export interface ResolvedSecondarySelection<T extends SecondaryMemberRef> {
  index: number;
  documentId: string | null;
  member: T | undefined;
}

/**
 * Resolve the active comparison secondary document by ID, clamping to a valid
 * index within the current group if the previously selected document is no
 * longer present (for example after removal or promotion to primary).
 */
export function resolveSecondarySelection<T extends SecondaryMemberRef>(
  secondaryMembers: readonly T[],
  selectedDocumentId: string | null,
  fallbackIndex: number,
): ResolvedSecondarySelection<T> {
  if (secondaryMembers.length === 0) {
    return { index: 0, documentId: null, member: undefined };
  }

  if (selectedDocumentId !== null) {
    const matchIndex = secondaryMembers.findIndex(
      (member) => member.documentId === selectedDocumentId,
    );
    if (matchIndex !== -1) {
      return {
        index: matchIndex,
        documentId: selectedDocumentId,
        member: secondaryMembers[matchIndex],
      };
    }
  }

  const normalizedFallback = Number.isFinite(fallbackIndex) ? Math.trunc(fallbackIndex) : 0;
  const clampedIndex = Math.min(Math.max(0, normalizedFallback), secondaryMembers.length - 1);
  const member = secondaryMembers[clampedIndex];
  return {
    index: clampedIndex,
    documentId: member.documentId,
    member,
  };
}

/** Clamp an index selection against the current secondary list and capture its document ID. */
export function selectSecondaryByIndex<T extends SecondaryMemberRef>(
  secondaryMembers: readonly T[],
  index: number,
): { index: number; documentId: string | null } {
  if (secondaryMembers.length === 0) {
    return { index: 0, documentId: null };
  }
  const normalized = Number.isFinite(index) ? Math.trunc(index) : 0;
  const clampedIndex = Math.min(Math.max(0, normalized), secondaryMembers.length - 1);
  return {
    index: clampedIndex,
    documentId: secondaryMembers[clampedIndex].documentId,
  };
}
