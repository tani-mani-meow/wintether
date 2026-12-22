// Best-effort clipboard restore after a host clipboard_write: if the
// clipboard still holds exactly what was written, put the prior text back.
// All failures are silent — a restore must never fail the original write.
//
// Ownership is checked at restoration time, not write time. Text equality
// alone cannot distinguish "still our write" from "someone copied the same
// text again afterwards", so where the caller can supply the Windows
// clipboard sequence number captured right after its write
// (GetClipboardSequenceNumber increments on every clipboard change),
// restoration requires the current sequence to still equal it. Without a
// sequence number the legacy text-equality check is the fallback; a
// sequence that was captured but cannot be re-read never restores.

const isSequence = value => typeof value === "number" && Number.isFinite(value) && value >= 0;

function normalizeRead(raw) {
  if (typeof raw === "string") return { text: raw, sequence: undefined };
  if (raw && typeof raw === "object") {
    const text = [raw.text, raw.content, raw.clipboard_text, raw.value].find(value => typeof value === "string");
    const sequence = [raw.sequence, raw.clipboard_sequence, raw.sequence_number, raw.clipboard_sequence_number].find(isSequence);
    return { text, sequence };
  }
  return { text: undefined, sequence: undefined };
}

export function hasNonTextClipboardFormats(raw) {
  if (!raw || typeof raw !== "object") return false;
  const types = Array.isArray(raw.types) ? raw.types : [];
  return types.some(type => !["text/plain", "CF_TEXT", "CF_OEMTEXT", "CF_UNICODETEXT", "CF_LOCALE"].includes(type));
}

export function shouldRestoreClipboard(prior, written, current, { writtenSequence, currentSequence } = {}) {
  if (typeof prior !== "string" || typeof written !== "string" ||
    typeof current !== "string" || current !== written || prior === written) return false;
  if (writtenSequence !== undefined) {
    // A newer copy of the same text bumps the sequence, even though the
    // text still matches: only our own unchanged write may be replaced.
    return isSequence(currentSequence) && currentSequence === writtenSequence;
  }
  return true;
}

function waitAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      const error = new Error("Clipboard restore cancelled.");
      error.name = "AbortError";
      reject(error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", abort);
      resolve();
    }, ms);
    if (signal?.aborted) return abort();
    signal?.addEventListener?.("abort", abort, { once: true });
  });
}

export async function restoreClipboardIfUnchanged({
  read, write, prior, written, sequence, writtenSequence, signal, delayMs = 0,
} = {}) {
  if (typeof read !== "function" || typeof write !== "function") return false;
  if (typeof prior !== "string" || typeof written !== "string") return false;
  try {
    if (signal?.aborted) return false;
    if (delayMs > 0) await waitAbortable(delayMs, signal);
    const { text: current, sequence: readSequence } = normalizeRead(await read());
    let currentSequence = isSequence(readSequence) ? readSequence : undefined;
    if (currentSequence === undefined && typeof sequence === "function") {
      const value = await sequence();
      currentSequence = isSequence(value) ? value : undefined;
    }
    if (signal?.aborted) return false;
    if (!shouldRestoreClipboard(prior, written, current, { writtenSequence, currentSequence })) return false;
    if (signal?.aborted) return false;
    await write(prior, writtenSequence);
    return true;
  } catch {
    return false;
  }
}
