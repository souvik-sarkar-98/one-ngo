/** The onboarding form in progress. It holds the administrator's name and email, so it stays with this tab and ends at sign-out. */
export const DRAFT_KEY = 'onengo.operator.onboard-draft';

export function saveDraft(draft: unknown): void {
  try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* A full or blocked store only costs the draft. */ }
}

/** The stored draft, as text. A draft an earlier console left in localStorage, where it outlived sign-out, is dropped. */
export function readDraft(): string | null {
  try {
    localStorage.removeItem(DRAFT_KEY);
    return sessionStorage.getItem(DRAFT_KEY);
  } catch {
    return null;
  }
}

export function clearDraft(): void {
  try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* Nothing to remove. */ }
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* Nothing to remove. */ }
}
