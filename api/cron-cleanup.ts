import {
    VercelRequest,
    VercelResponse,
    getSupabaseServerClient,
    getEfiClient,
    reconcileEfiWithDatabase,
} from './_lib/efi-core.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const cronSecret = (process.env.CRON_SECRET || '').trim();
    const querySecret = typeof req.query?.secret === 'string' ? req.query.secret.trim() : '';
    if (cronSecret && req.headers?.authorization !== `Bearer ${cronSecret}` && querySecret !== cronSecret) {
        return res.status(401).json({ error: 'Unauthorized cron invocation' });
    }

    try {
        const supabase = getSupabaseServerClient(true);
        const efipay = getEfiClient();

        // 1. Reconciliar diretamente com a Efí (cobranças CONCLUIDA nas últimas 2h + reservas prestes a expirar)
        const reconcile = await reconcileEfiWithDatabase(supabase, efipay, {
            lookbackHours: 2,
            checkExpiringReservations: true,
            checkAllActiveInDb: false,
        });

        // 2. Expirar seleções sem PIX vencidas e cancelar PIX vencidos NÃO pagos
        const { data: expiredData, error: expError } = await supabase.rpc('expire_old_reservations');

        if (expError) {
            console.error('❌ [Cron] Erro ao expirar reservas:', expError);
            return res.status(500).json({
                error: expError.message,
                reconcile,
            });
        }

        const expiredCount = Array.isArray(expiredData)
            ? Number(expiredData[0]?.expired_count ?? 0)
            : Number(expiredData ?? 0);

        return res.status(200).json({
            success: true,
            timestamp: new Date().toISOString(),
            reconcile: {
                checkedEfiConcluidas: reconcile.checkedEfiConcluidas,
                checkedExpiringReservations: reconcile.checkedExpiringReservations,
                confirmedCount: reconcile.confirmedCount,
                recoveredCount: reconcile.recoveredCount,
                conflictsCount: reconcile.conflictsCount,
                errors: reconcile.errors,
            },
            expiredCount,
        });
    } catch (error: any) {
        console.error('❌ [Cron] Exceção:', error?.message || error);
        return res.status(500).json({ error: error?.message || 'Unknown error' });
    }
}
