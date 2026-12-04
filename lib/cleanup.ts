import { supabase } from './supabase';

/**
 * Chama /api/pre-cleanup (serverless Node.js) para:
 * 1) Limpar seleções temporárias sem PIX.
 * 2) Verificar/cancelar na Efí reservas PIX expiradas antes de liberar na grade.
 * 3) Confirmar pagamentos CONCLUIDA cujo webhook ainda não chegou.
 */
async function runPreCleanup(txid?: string): Promise<{ ok: boolean; confirmed: number; released: number }> {
    try {
        const qs = txid ? `?txid=${encodeURIComponent(txid)}` : '';
        const res = await fetch(`/api/pre-cleanup${qs}`, { method: 'GET' });
        if (res.ok) {
            const data = await res.json();
            if (data.confirmed > 0) {
                console.log(`✅ [Cleanup] Pre-cleanup confirmou ${data.confirmed} pagamento(s) Efí.`);
            }
            return {
                ok: true,
                confirmed: Number(data.confirmed || 0),
                released: Number(data.released || 0),
            };
        }
    } catch (e) {
        console.warn('⚠️ [Cleanup] Pre-cleanup falhou (não bloqueante):', e);
    }
    return { ok: false, confirmed: 0, released: 0 };
}

let lastCleanupRunAt = 0;
const CLIENT_CLEANUP_COOLDOWN_MS = 10_000;

function extractExpiredCount(data: unknown): number {
    if (typeof data === 'number') return data;
    if (Array.isArray(data) && data.length > 0) {
        const first = data[0] as Record<string, unknown>;
        return Number(first?.expired_count ?? first?.deleted_count ?? 0);
    }
    return 0;
}

/**
 * Libera seleções expiradas via servidor (/api/pre-cleanup).
 * Em caso de falha de rede do endpoint, a RPC expire_old_reservations() limpa
 * apenas seleções temporárias sem PIX (efi_txid IS NULL).
 */
export async function cleanupExpiredReservations(txid?: string): Promise<number> {
    try {
        const now = Date.now();
        if (!txid && now - lastCleanupRunAt < CLIENT_CLEANUP_COOLDOWN_MS) {
            return 0;
        }
        lastCleanupRunAt = now;

        const pre = await runPreCleanup(txid);
        if (pre.ok) {
            return pre.released + pre.confirmed;
        }

        let { data, error } = await supabase.rpc('expire_old_reservations');

        if (error) {
            console.warn('⚠️ [Cleanup] expire_old_reservations falhou, tentando delete_expired_reservations:', error.message);
            const retry = await supabase.rpc('delete_expired_reservations');
            data = retry.data;
            error = retry.error;
        }

        if (error) {
            console.error('❌ [Cleanup] Erro ao executar cleanup via RPC:', error.message);
            return 0;
        }

        return extractExpiredCount(data);
    } catch (error) {
        console.error('❌ [Cleanup] Exceção geral no cleanup:', error);
        return 0;
    }
}
