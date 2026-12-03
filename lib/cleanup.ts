import { supabase } from './supabase';

/**
 * Chama /api/pre-cleanup (serverless Node.js) para verificar pagamentos na Efí
 * antes de rodar expire_old_reservations(). Evita expirar qualquer número pago
 * cujo webhook ainda esteja em trânsito.
 */
async function runPreCleanup(): Promise<void> {
    try {
        const res = await fetch('/api/pre-cleanup', { method: 'GET' });
        if (res.ok) {
            const data = await res.json();
            if (data.confirmed > 0) {
                console.log(`✅ [Cleanup] Pre-cleanup confirmou ${data.confirmed} pagamento(s) Efí antes de expirar.`);
            }
        }
    } catch (e) {
        console.warn('⚠️ [Cleanup] Pre-cleanup falhou (não bloqueante):', e);
    }
}

let lastCleanupRunAt = 0;
const CLIENT_CLEANUP_COOLDOWN_MS = 25_000;

function extractExpiredCount(data: unknown): number {
    if (typeof data === 'number') return data;
    if (Array.isArray(data) && data.length > 0) {
        const first = data[0] as Record<string, unknown>;
        return Number(first?.expired_count ?? first?.deleted_count ?? 0);
    }
    return 0;
}

/**
 * Libera seleções expiradas do banco via RPC SECURITY DEFINER.
 * Antes de expirar, aciona /api/pre-cleanup para conciliar pagamentos Efí.
 */
export async function cleanupExpiredReservations(): Promise<number> {
    try {
        const now = Date.now();
        if (now - lastCleanupRunAt < CLIENT_CLEANUP_COOLDOWN_MS) {
            return 0;
        }
        lastCleanupRunAt = now;

        await runPreCleanup();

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
