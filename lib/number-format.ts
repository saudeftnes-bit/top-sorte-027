/**
 * Padrão global e único de identificação das cotas em todo o sistema
 * (Frontend, Checkout, Reserva Manual, Backend API e SQL).
 */

export function getPadLength(totalNumbers?: number | null): number {
    const total = Number(totalNumbers || 0);
    if (total > 1000) return 4;
    if (total > 100) return 3;
    return 2;
}

export function formatRaffleNumber(
    raw: string | number,
    totalNumbers?: number | null
): string {
    const padLength = getPadLength(totalNumbers);
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return '';

    if (/^\d+$/.test(trimmed)) {
        const parsed = parseInt(trimmed, 10);
        return String(parsed).padStart(padLength, '0');
    }

    return trimmed;
}

export function isValidRaffleNumber(
    formatted: string,
    totalNumbers?: number | null
): boolean {
    const total = Number(totalNumbers || 0);
    if (!formatted) return false;
    if (!total || total <= 0) return /^\d+$/.test(formatted);

    const padLength = getPadLength(total);
    if (!/^\d+$/.test(formatted) || formatted.length !== padLength) {
        return false;
    }

    const parsed = parseInt(formatted, 10);
    return !isNaN(parsed) && parsed >= 0 && parsed < total;
}

export function normalizeRaffleNumbers(
    rawNumbers: Array<string | number>,
    totalNumbers?: number | null
): string[] {
    const seen = new Set<string>();
    for (const raw of rawNumbers || []) {
        const formatted = formatRaffleNumber(raw, totalNumbers);
        if (formatted) {
            seen.add(formatted);
        }
    }
    return Array.from(seen);
}

export function generateOfficialGridNumbers(totalNumbers?: number | null): string[] {
    const total = Number(totalNumbers || 100);
    const padLength = getPadLength(total);
    return Array.from({ length: total }, (_, i) => i.toString().padStart(padLength, '0'));
}
