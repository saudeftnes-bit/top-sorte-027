import {
    VercelRequest,
    VercelResponse,
    getSupabaseServerClient,
    getEfiClient,
    reconcileEfiWithDatabase,
} from './_lib/efi-core.js';

let lastPreCleanupAt = 0;
const PRE_CLEANUP_COOLDOWN_MS = 30_000;

/**
 * GET /api/pre-cleanup
 * Chamado antes de expire_old_reservations() para confirmar na Efí qualquer pagamento
 * liquidado antes que o banco marque a reserva como expirada/cancelada.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        const now = Date.now();
        if (now - lastPreCleanupAt < PRE_CLEANUP_COOLDOWN_MS) {
            return res.status(200).json({ confirmed: 0, checked: 0, skipped: 'cooldown' });
        }
        lastPreCleanupAt = now;

        const supabase = getSupabaseServerClient(true);
        const efipay = getEfiClient();

        const summary = await reconcileEfiWithDatabase(supabase, efipay, {
            lookbackHours: 1,
            checkExpiringReservations: true,
            checkAllActiveInDb: false,
        });

        return res.status(200).json({
            confirmed: summary.confirmedCount + summary.recoveredCount,
            checked: summary.checkedExpiringReservations + summary.checkedEfiConcluidas,
            conflicts: summary.conflictsCount,
        });
    } catch (err: any) {
        console.error('❌ [PreCleanup] Erro geral:', err?.message || err);
        return res.status(500).json({ error: 'Erro interno no pre-cleanup', confirmed: 0 });
    }
}
